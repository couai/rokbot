package dev.rokbot.app.ui.chat

import android.content.Context
import android.graphics.BitmapFactory
import android.media.ExifInterface
import android.media.MediaMetadataRetriever
import android.net.Uri
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import android.provider.OpenableColumns
import android.util.Base64
import android.webkit.MimeTypeMap
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.layout.LazyLayoutCacheWindow
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.rounded.Reply
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.zIndex
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.rokbot.app.BuildConfig
import dev.rokbot.app.NativeActivityLauncher
import dev.rokbot.app.data.local.DraftAttachment
import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.SearchConversationHit
import dev.rokbot.app.data.model.SessionProjection
import dev.rokbot.app.data.model.SessionProjectionBackgroundJob
import dev.rokbot.app.data.model.SessionProjectionSubagent
import dev.rokbot.app.data.model.SuggestionsResponse
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.model.VoiceCallNudgeEvent
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.remote.StreamConnectionState
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.data.repo.shouldShowForegroundSyncIndicator
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.plugins.PluginActionResultSheet
import dev.rokbot.app.ui.plugins.PluginSlotHost
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.LocalReducedMotion
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.TimeFormatter
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotMotion
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import dev.rokbot.app.live.TaskDescriptionFormatter
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.HostApiClient
import dev.rokbot.nativeapp.Localize
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TaskProgressModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.UUID
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

private const val STALE_OPEN_TASK_MS = 24L * 60L * 60L * 1000L
private const val STALE_IN_PROGRESS_TASK_MS = 6L * 60L * 60L * 1000L
private const val RECENT_SENT_TTL_MS = 10L * 60L * 1000L
private const val MESSAGE_GROUP_WINDOW_MS = 5L * 60L * 1000L
private const val MESSAGE_ACTIONS_LONG_PRESS_MS = 460L
private const val MESSAGE_PRESS_HIGHLIGHT_DELAY_MS = 180L
private const val LIVING_ACTIVITY_OPTIMISTIC_GRACE_MS = 220L

enum class ChatScrollMode {
    PINNED_BOTTOM,
    FREE
}

enum class LivingBotExpression {
    SPAWNING,
    THINKING,
    WORKING,
    TYPING,
    NEEDS_YOU,
    CELEBRATING,
    TURN_FAILED
}

data class SemanticActivityLabel(
    val key: String,
    val labelZh: String,
    val labelEn: String,
    val isSpecificTool: Boolean
)

/**
 * Pure count of active background / scheduled tasks for gating `TaskCapsule`.
 * Never counts ordinary single-turn `isRunning` chat streaming.
 */
fun computeActiveBackgroundTasks(
    prog: ActiveProgress?,
    snapshot: TaskProgressModel.AgentProgressSnapshot?,
    progressIsFresh: Boolean
): Int {
    val snapWorkers = snapshot?.workers?.count { w ->
        val st = w.status.orEmpty().lowercase(Locale.US)
        st == "running" || st == "in_progress" || w.stalled
    } ?: 0
    val progWorkers = maxOf(
        ((prog?.runningWorkers ?: 0) + (prog?.runningJobs ?: 0)).coerceAtLeast(0),
        prog?.workersPreview?.size ?: 0
    )
    val isActiveWorkerLane = prog != null &&
        prog.phase.equals("working", ignoreCase = true) &&
        (prog.lane.equals("worker", ignoreCase = true) || prog.kind.equals("workers", ignoreCase = true))
    val activeWorkers = maxOf(snapWorkers, progWorkers, if (isActiveWorkerLane) 1 else 0)

    val snapTasks = snapshot?.tasks?.count { t ->
        val st = t.status.orEmpty().lowercase(Locale.US)
        st == "in_progress" || st == "running" || st == "open" || st == "queued" || st == "pending" || st == "for_review" || st == "blocked"
    } ?: 0
    val progTasks = if (progressIsFresh && prog != null) {
        val total = prog.total ?: 0
        val done = prog.done ?: 0
        val openTasks = when {
            prog.open != null -> prog.open.coerceAtLeast(0)
            total > 0 -> (total - done).coerceAtLeast(0)
            else -> 0
        }
        val blockedTasks = (prog.blocked ?: 0).coerceAtLeast(0)
        val pendingApprovals = (prog.pendingApprovals ?: 0).coerceAtLeast(0)
        val isBlockedOrReview = prog.status.equals("for_review", true) ||
            prog.status.equals("blocked", true) ||
            prog.phase.equals("blocked", true) ||
            prog.planStatus == "awaiting_approval" ||
            prog.goalStatus == "blocked" ||
            pendingApprovals > 0 ||
            blockedTasks > 0
        val isScheduledOrBackground = prog.status.equals("scheduled", true) ||
            prog.phase.equals("background", true) ||
            prog.phase.equals("scheduled", true) ||
            prog.phase.equals("cron", true) ||
            prog.goalStatus == "active" ||
            prog.liveStep != null
        when {
            openTasks > 0 -> openTasks
            pendingApprovals > 0 -> pendingApprovals
            isBlockedOrReview || isScheduledOrBackground -> 1
            else -> 0
        }
    } else 0

    return activeWorkers + maxOf(snapTasks, progTasks)
}

internal fun resolveActiveTurnToolName(items: List<NormalizedChatItem>): String? {
    val activeStatuses = setOf("running", "pending", "in_progress", "starting")
    for (i in items.indices.reversed()) {
        val item = items[i]
        if (item is NormalizedChatItem.MessageBubble && item.isUser) break
        if (item is NormalizedChatItem.ToolGroup) {
            val runningItem = item.items.lastOrNull {
                it.status.lowercase(Locale.US) in activeStatuses
            }
            if (runningItem != null && runningItem.name.isNotBlank()) {
                return runningItem.name
            }
        }
    }
    return null
}

internal fun filterActivePopoverTasks(
    tasks: List<TaskProgressModel.TaskItem>,
    isEffectivelyActive: Boolean,
    nowMs: Long = System.currentTimeMillis()
): List<TaskProgressModel.TaskItem> {
    val activeStatuses = setOf(
        "in_progress", "running", "for_review", "blocked", "open", "queued", "pending"
    )
    return tasks.filter { t ->
        val st = t.status.orEmpty().lowercase(Locale.US)
        if (st !in activeStatuses) return@filter false
        val updated = t.updatedAtMs
        when {
            updated <= 0L -> true
            (st == "in_progress" || st == "running") && !isEffectivelyActive ->
                (nowMs - updated) < STALE_IN_PROGRESS_TASK_MS
            st == "open" || st == "queued" || st == "pending" ->
                (nowMs - updated) < STALE_OPEN_TASK_MS
            else -> true
        }
    }
}

private const val ACTIVITY_VERIFICATION_FRESHNESS_MS = 30L * 60L * 1000L

internal data class ActivityPopoverWorkerItem(
    val id: String,
    val title: String,
    val activity: String? = null,
    val model: String? = null,
    val steps: Int? = null,
    val startedAtMs: Long? = null,
    val kind: String = "subagent"
)

internal data class ActivityPopoverState(
    val workers: List<ActivityPopoverWorkerItem>,
    val jobs: List<SessionProjectionBackgroundJob>,
    val hasMainStep: Boolean,
    val planStatus: String?,
    val planTitle: String?,
    val hasPlan: Boolean,
    val goalStatus: String?,
    val goalObjective: String?,
    val goalRound: Int,
    val goalMaxRounds: Int?,
    val hasGoal: Boolean,
    val touchedFilesCount: Int,
    val freshVerificationPassed: Boolean?,
    val earliestStartedAtMs: Long?,
    val activeBgCount: Int,
    val needsAttention: Boolean,
    val hasAnySection: Boolean
)

internal fun isRunningSubagentStatus(status: String?): Boolean {
    if (status.isNullOrBlank()) return true
    return status.equals("running", ignoreCase = true) ||
        status.equals("in_progress", ignoreCase = true)
}

internal fun formatCompactElapsed(elapsedSec: Long): String {
    val safe = elapsedSec.coerceAtLeast(0L)
    if (safe < 60L) return "${safe}s"
    if (safe < 3600L) {
        val m = safe / 60L
        val s = safe % 60L
        return if (s == 0L) "${m}m" else "${m}m %02ds".format(Locale.US, s)
    }
    val h = safe / 3600L
    val m = (safe % 3600L) / 60L
    return "${h}h %02dm".format(Locale.US, m)
}

internal fun resolveActivityPopoverState(
    ap: ActiveProgress?,
    projection: SessionProjection?,
    isRunning: Boolean,
    activeToolName: String?,
    nowMs: Long,
    isZh: Boolean
): ActivityPopoverState {
    val fallbackTaskLabel = if (isZh) "后台任务" else "Background task"
    val previewWorkers = ap?.workersPreview.orEmpty()

    val workers: List<ActivityPopoverWorkerItem> = if (projection != null) {
        val liveSubs = projection.activeSubagents
            .filter { isRunningSubagentStatus(it.status) }
            .take(8)
            .map { sub ->
                ActivityPopoverWorkerItem(
                    id = sub.id,
                    title = sub.title?.takeIf { it.isNotBlank() }
                        ?: sub.prompt?.takeIf { it.isNotBlank() }?.take(60)
                        ?: fallbackTaskLabel,
                    activity = sub.currentActivity?.takeIf { it.isNotBlank() },
                    model = sub.model?.takeIf { it.isNotBlank() },
                    steps = sub.stepsCompleted?.takeIf { it > 0 },
                    startedAtMs = sub.startedAtMs?.takeIf { it > 0L },
                    kind = "subagent"
                )
            }
        val existingIds = liveSubs.map { it.id }.toSet()
        val acpPreview = previewWorkers
            .filter { it.kind.equals("acp", ignoreCase = true) && it.id !in existingIds }
            .map { w ->
                ActivityPopoverWorkerItem(
                    id = w.id,
                    title = w.title?.takeIf { it.isNotBlank() } ?: fallbackTaskLabel,
                    activity = w.activity?.takeIf { it.isNotBlank() },
                    model = w.model?.takeIf { it.isNotBlank() },
                    steps = w.steps?.takeIf { it > 0 },
                    startedAtMs = w.startedAtMs?.takeIf { it > 0L },
                    kind = "acp"
                )
            }
        (liveSubs + acpPreview).take(8)
    } else {
        previewWorkers
            .filter { !it.kind.equals("job", ignoreCase = true) }
            .take(8)
            .map { w ->
                ActivityPopoverWorkerItem(
                    id = w.id,
                    title = w.title?.takeIf { it.isNotBlank() } ?: fallbackTaskLabel,
                    activity = w.activity?.takeIf { it.isNotBlank() },
                    model = w.model?.takeIf { it.isNotBlank() },
                    steps = w.steps?.takeIf { it > 0 },
                    startedAtMs = w.startedAtMs?.takeIf { it > 0L },
                    kind = w.kind?.takeIf { it.isNotBlank() } ?: "subagent"
                )
            }
    }

    val jobs: List<SessionProjectionBackgroundJob> = if (projection != null) {
        projection.backgroundJobs
            .filter { it.status.equals("running", ignoreCase = true) }
            .take(6)
    } else {
        previewWorkers
            .filter { it.kind.equals("job", ignoreCase = true) }
            .take(6)
            .map { w ->
                SessionProjectionBackgroundJob(
                    jobId = w.id,
                    command = w.title,
                    label = w.title,
                    waitingFor = w.activity,
                    status = "running",
                    startedAtMs = w.startedAtMs
                )
            }
    }

    val planStatus = projection?.plan?.status ?: ap?.planStatus
    val planTitle = projection?.plan?.title?.takeIf { it.isNotBlank() } ?: ap?.planTitle
    val hasPlan = planStatus == "planning" || planStatus == "awaiting_approval"

    val goalStatus = projection?.goal?.status ?: ap?.goalStatus
    val goalObjective = projection?.goal?.objective?.takeIf { it.isNotBlank() } ?: ap?.goalObjective
    val goalRound = projection?.goal?.roundsCompleted ?: ap?.goalRound ?: 0
    val goalMaxRounds = projection?.goal?.maxRounds ?: ap?.goalMaxRounds
    val hasGoal = goalStatus in setOf("active", "paused", "blocked")

    val activeStartCandidates = buildList {
        workers.forEach { w -> w.startedAtMs?.takeIf { it > 0L }?.let(::add) }
        jobs.forEach { j -> j.startedAtMs?.takeIf { it > 0L }?.let(::add) }
        ap?.liveStep?.startedAtMs?.takeIf { it > 0L }?.let(::add)
    }
    val earliestStartedAtMs = activeStartCandidates.minOrNull()

    val touchedFilesCount = projection?.workingState?.touchedFiles?.size ?: ap?.touchedFilesCount ?: 0
    val lastVerif = projection?.workingState?.verifications?.lastOrNull()
    val freshVerificationPassed: Boolean? = when {
        lastVerif != null -> {
            val at = lastVerif.atMs
            if (at != null && at > 0L) {
                val withinWindow = (nowMs - at) <= ACTIVITY_VERIFICATION_FRESHNESS_MS
                val afterActiveStart = earliestStartedAtMs == null || at >= earliestStartedAtMs - 60_000L
                if (withinWindow && afterActiveStart) lastVerif.passed else null
            } else {
                lastVerif.passed
            }
        }
        projection == null -> ap?.lastVerificationPassed
        else -> null
    }

    val hasMainStep = isRunning && (!activeToolName.isNullOrBlank() || ap?.liveStep != null)
    val activeBgCount = workers.size + jobs.size
    val needsAttention = planStatus == "awaiting_approval" || goalStatus == "blocked"
    val hasAnySection = hasMainStep || workers.isNotEmpty() || jobs.isNotEmpty() || hasPlan || hasGoal

    return ActivityPopoverState(
        workers = workers,
        jobs = jobs,
        hasMainStep = hasMainStep,
        planStatus = planStatus,
        planTitle = planTitle,
        hasPlan = hasPlan,
        goalStatus = goalStatus,
        goalObjective = goalObjective,
        goalRound = goalRound,
        goalMaxRounds = goalMaxRounds,
        hasGoal = hasGoal,
        touchedFilesCount = touchedFilesCount,
        freshVerificationPassed = freshVerificationPassed,
        earliestStartedAtMs = earliestStartedAtMs,
        activeBgCount = activeBgCount,
        needsAttention = needsAttention,
        hasAnySection = hasAnySection
    )
}

internal data class TaskCapsulePresentation(
    val headline: String,
    val sublabel: String,
    val determinateProgress: Float?,
    val isWarning: Boolean
)

internal fun resolveTaskCapsulePresentation(
    prog: ActiveProgress?,
    projection: SessionProjection?,
    isRunning: Boolean,
    activeToolName: String?,
    isZh: Boolean
): TaskCapsulePresentation {
    val projSubagents = projection?.activeSubagents.orEmpty().filter {
        it.status.isNullOrBlank() || it.status == "running"
    }
    val projJobs = projection?.backgroundJobs.orEmpty().filter { it.status == "running" }
    val activeBgWorkers = maxOf(countActiveBackgroundWorkers(prog), projSubagents.size + projJobs.size)
    val pendingApprovals = maxOf(prog?.pendingApprovals ?: 0, projection?.pendingApprovalsCount ?: 0)
    val planStatus = projection?.plan?.status ?: prog?.planStatus
    val planTitle = projection?.plan?.title?.takeIf { it.isNotBlank() } ?: prog?.planTitle
    val goalStatus = projection?.goal?.status ?: prog?.goalStatus
    val goalRound = projection?.goal?.roundsCompleted ?: prog?.goalRound ?: 0
    val goalMaxRounds = projection?.goal?.maxRounds ?: prog?.goalMaxRounds ?: 0
    val openTasks = when {
        prog?.open != null -> prog.open.coerceAtLeast(0)
        (prog?.total ?: 0) > 0 -> ((prog?.total ?: 0) - (prog?.done ?: 0)).coerceAtLeast(0)
        else -> 0
    }
    val hasGenuineOpenTaskRatio = prog?.done != null &&
        prog.total != null &&
        prog.total > 0 &&
        openTasks > 0 &&
        prog.done < prog.total
    val isWarning = pendingApprovals > 0 ||
        planStatus == "awaiting_approval" ||
        goalStatus == "blocked" ||
        prog?.status.equals("for_review", ignoreCase = true) ||
        prog?.status.equals("blocked", ignoreCase = true) ||
        prog?.phase.equals("for_review", ignoreCase = true) ||
        prog?.phase.equals("blocked", ignoreCase = true) ||
        (prog?.blocked ?: 0) > 0

    fun cleanNonGeneric(raw: String?): String? {
        val t = raw?.trim().orEmpty()
        if (t.isEmpty()) return null
        if (t.equals("Working", ignoreCase = true) || t.equals("Idle", ignoreCase = true)) return null
        return humanizeTaskStep(t, isZh)
    }

    val liveWorkerHeadline = projSubagents.firstOrNull()?.let { sub ->
        cleanNonGeneric(sub.currentActivity) ?: cleanNonGeneric(sub.prompt)
    } ?: prog?.workersPreview?.firstOrNull()?.let { w ->
        cleanNonGeneric(w.activity) ?: cleanNonGeneric(w.title)
    } ?: projJobs.firstOrNull()?.let { job ->
        cleanNonGeneric(job.command)
    }

    val headline = when {
        planStatus == "awaiting_approval" ->
            planTitle?.let { if (isZh) "计划待确认 · $it" else "Review plan · $it" }
                ?: if (isZh) "计划待确认" else "Plan review"
        pendingApprovals > 0 ->
            if (isZh) "待确认操作 ($pendingApprovals)" else "Needs approval ($pendingApprovals)"
        goalStatus == "blocked" ->
            if (isZh) "目标受阻" else "Goal blocked"
        isRunning -> {
            resolveSemanticActivity(activeToolName, null)
                ?.takeIf { it.isSpecificTool }
                ?.let { if (isZh) it.labelZh else it.labelEn }
                ?: prog?.liveStep?.let { step ->
                    cleanNonGeneric(prog.currentStep)
                        ?: resolveSemanticActivity(step.toolName, null)
                            ?.takeIf { it.isSpecificTool }
                            ?.let { if (isZh) it.labelZh else it.labelEn }
                }
                ?: liveWorkerHeadline
                ?: cleanNonGeneric(prog?.currentStep)
                ?: cleanNonGeneric(prog?.title)
                ?: cleanNonGeneric(prog?.summary)
                ?: if (isZh) "正在努力推进…" else "Working hard on it…"
        }
        else -> {
            liveWorkerHeadline
                ?: cleanNonGeneric(prog?.currentStep)
                ?: cleanNonGeneric(prog?.title)
                ?: cleanNonGeneric(prog?.summary)
                ?: if (activeBgWorkers > 0) {
                    if (isZh) "$activeBgWorkers 个后台任务" else "$activeBgWorkers bg tasks"
                } else {
                    if (isZh) "正在努力推进…" else "Working on it…"
                }
        }
    }

    val sublabel = when {
        isWarning -> if (isZh) "• 等待确认" else "• Needs input"
        activeBgWorkers > 0 && !isRunning -> {
            if (activeBgWorkers == 1) {
                if (isZh) "• 后台执行中" else "• Background"
            } else {
                if (isZh) "• $activeBgWorkers 个后台任务" else "• $activeBgWorkers bg"
            }
        }
        activeBgWorkers > 0 && isRunning ->
            if (isZh) "• 主聊 + 后台协同" else "• Main + bg"
        isRunning ->
            if (isZh) "• 进行中" else "• Live"
        goalStatus == "active" && goalMaxRounds > 0 ->
            if (isZh) "• 推进目标" else "• Working on goal"
        hasGenuineOpenTaskRatio ->
            "• ${prog!!.done}/${prog.total}"
        else ->
            if (isZh) "• 推进中" else "• Active"
    }

    val determinateProgress: Float? = when {
        isWarning || isRunning || activeBgWorkers > 0 -> null
        hasGenuineOpenTaskRatio -> (prog!!.done!!.toFloat() / prog.total!!.toFloat()).coerceIn(0f, 1f)
        prog?.percent != null && prog.percent in 0..99 -> (prog.percent / 100f).coerceIn(0f, 1f)
        else -> null
    }

    return TaskCapsulePresentation(
        headline = headline,
        sublabel = sublabel,
        determinateProgress = determinateProgress,
        isWarning = isWarning
    )
}

/**
 * Maps 25+ semantic tool/activity names into localized shimmer labels.
 */
fun resolveSemanticActivity(toolName: String?, rawStep: String?): SemanticActivityLabel? {
    val trimmedTool = toolName?.trim().orEmpty()
    val trimmedStep = rawStep?.trim().orEmpty()
    if (trimmedStep.isNotEmpty() && TaskDescriptionFormatter.looksLikeCommandOrCode(trimmedStep)) {
        val zhCmd = TaskDescriptionFormatter.inferFriendlyCommandLabel(trimmedStep, true)
        val enCmd = TaskDescriptionFormatter.inferFriendlyCommandLabel(trimmedStep, false)
        if (zhCmd != null && enCmd != null) {
            return SemanticActivityLabel("shell_intent", zhCmd, enCmd, true)
        }
    }
    val raw = (trimmedTool.takeIf { it.isNotEmpty() } ?: trimmedStep)
    if (raw.isEmpty()) return null
    val lower = raw.lowercase(Locale.US)

    return when {
        lower.contains("web_search") || lower.contains("search_web") || lower.contains("tavily") || lower.contains("google_search") || lower == "search" ->
            SemanticActivityLabel("search", "正在搜索网络", "Searching the web", true)
        lower.contains("fetch_url") || lower.contains("web_fetch") || lower.contains("read_webpage") || lower.contains("open_url") || lower.contains("crawl") ->
            SemanticActivityLabel("webpage", "正在阅读网页", "Reading webpage", true)
        lower.contains("browser") || lower.contains("playwright") || lower.contains("navigate") ->
            SemanticActivityLabel("browser", "正在操作浏览器", "Using browser", true)
        lower.contains("screenshot") || lower.contains("screen_capture") ->
            SemanticActivityLabel("screenshot", "正在截取屏幕", "Capturing screen", true)
        lower.contains("read_file") || lower.contains("view_file") || lower == "read" || lower == "cat" ->
            SemanticActivityLabel("file_read", "正在读取文件", "Reading file", true)
        lower.contains("write_file") || lower.contains("edit_file") || lower.contains("replace_file") || lower.contains("create_file") || lower.contains("patch") ->
            SemanticActivityLabel("file_write", "正在编辑文件", "Editing file", true)
        lower.contains("list_dir") || lower.contains("find_files") || lower.contains("find_by_name") || lower.contains("glob") || lower.contains("grep") || lower.contains("search_files") || lower.contains("ripgrep") ->
            SemanticActivityLabel("file_search", "正在检索文件", "Searching files", true)
        lower.contains("move_file") || lower.contains("organize") || lower.contains("mkdir") || lower.contains("delete_file") || lower.contains("copy_file") ->
            SemanticActivityLabel("file_organize", "正在整理文件", "Organizing files", true)
        lower == "ssh" || lower.startsWith("ssh ") || lower == "scp" || lower == "rsync" ->
            SemanticActivityLabel("remote_ssh", "正在远程主机上执行命令", "Running command on remote host", true)
        lower == "box_exec" || lower == "await_shell" || lower == "bash" || lower == "shell" || lower == "sh" || lower == "zsh" || lower.contains("run_shell") || lower.contains("run_command") || lower.contains("exec") || lower.contains("terminal") ->
            SemanticActivityLabel("shell", "正在运行命令", "Running command", true)
        lower.contains("python") || lower.contains("node") || lower.contains("code_interpreter") || lower.contains("run_code") || lower == "eval" ->
            SemanticActivityLabel("code", "正在执行代码", "Running code", true)
        lower.contains("computer") || lower.contains("desktop") || lower.contains("mouse") || lower.contains("keyboard") || lower.contains("gui") || lower.contains("vnc") ->
            SemanticActivityLabel("computer", "正在操作电脑", "Controlling computer", true)
        lower.contains("generate_image") || lower.contains("image_gen") || lower.contains("dalle") || lower.contains("imagen") ->
            SemanticActivityLabel("image_gen", "正在生成图片", "Generating image", true)
        lower.contains("generate_video") || lower.contains("video_gen") || lower.contains("veo") ->
            SemanticActivityLabel("video_gen", "正在生成视频", "Generating video", true)
        lower.contains("analyze_image") || lower.contains("vision") || lower.contains("ocr") ->
            SemanticActivityLabel("vision", "正在识别图像", "Analyzing image", true)
        lower.contains("transcribe") || lower.contains("whisper") || lower.contains("speech_to_text") ->
            SemanticActivityLabel("audio_transcribe", "正在转录音频", "Transcribing audio", true)
        lower.contains("text_to_speech") || lower == "tts" || lower.contains("tts_") || lower.contains("synthesize") ->
            SemanticActivityLabel("tts", "正在合成语音", "Generating speech", true)
        lower.contains("sessions_spawn") || lower.contains("spawn_subagent") || lower.contains("delegate") || lower.contains("invoke_subagent") ->
            SemanticActivityLabel("delegate", "正在委派子任务", "Delegating task", true)
        lower.contains("deliveragentmessage") || lower.contains("agent_message") || lower.contains("contact_bot") || lower.contains("send_to_agent") ->
            SemanticActivityLabel("interbot", "正在联系其他 Bot", "Messaging another Bot", true)
        lower.contains("memory_search") || lower.contains("memory_read") || lower.contains("recall") ->
            SemanticActivityLabel("memory_read", "正在检索记忆", "Recalling memory", true)
        lower.contains("memory_save") || lower.contains("memory_write") || lower.contains("remember") ->
            SemanticActivityLabel("memory_save", "正在保存记忆", "Saving memory", true)
        lower.contains("calendar") || lower.contains("schedule") || lower.contains("cron") || lower.contains("reminder") ->
            SemanticActivityLabel("schedule", "正在安排日程", "Scheduling task", true)
        lower.contains("gmail") || lower.contains("email") || lower.contains("send_mail") ->
            SemanticActivityLabel("email", "正在处理邮件", "Handling email", true)
        lower.contains("slack") || lower.contains("discord") || lower.contains("telegram") || lower.contains("feishu") ->
            SemanticActivityLabel("messaging", "正在同步消息", "Syncing messages", true)
        lower.contains("github") || lower.contains("git_") || lower == "git" || lower.contains("pull_request") ->
            SemanticActivityLabel("git", "正在操作代码库", "Working with repository", true)
        lower.contains("sql") || lower.contains("database") || lower.contains("query_db") ->
            SemanticActivityLabel("database", "正在查询数据库", "Querying database", true)
        lower.contains("pdf") || lower.contains("docx") || lower.contains("xlsx") || lower.contains("spreadsheet") ->
            SemanticActivityLabel("document", "正在处理文档", "Processing document", true)
        lower.contains("install") || lower.contains("build") || lower.contains("test") || lower.contains("compile") ->
            SemanticActivityLabel("build", "正在构建与测试", "Building & testing", true)
        lower.startsWith("mcp_") || lower.contains("connector") ->
            SemanticActivityLabel("mcp", "正在调用扩展工具", "Calling extension tool", true)
        lower == "thinking" || lower == "reasoning" ->
            SemanticActivityLabel("thinking", "正在思考", "Thinking", false)
        else ->
            SemanticActivityLabel("working", "正在处理", "Working", false)
    }
}

/**
 * Formats [elapsedMs] ONLY once `>= 60_000L` (1m, 1h 5m — never 1s..59s).
 */
internal fun formatLivingActivityElapsed(elapsedMs: Long): String? {
    if (elapsedMs < 60_000L) return null
    val totalMin = elapsedMs / 60_000L
    val hours = totalMin / 60L
    val mins = totalMin % 60L
    return when {
        hours > 0L && mins > 0L -> "${hours}h ${mins}m"
        hours > 0L -> "${hours}h"
        else -> "${totalMin}m"
    }
}

/**
 * Pure pacing state machine for the in-transcript living Bot activity row:
 * - 5000ms quiet-onset grace for generic working
 * - 2500ms quiet-onset grace for thinking
 * - 0ms onset for specific tools / typing / spawning / needs-you
 * - 800ms minimum dwell across ALL transitions (toolA -> toolB AND tool -> generic)
 * - 260ms fade exit
 * - Suppressed when tail user message failed OR when any transcript entry has isStreaming == true
 */
class BotActivityPacingStateMachine {
    companion object {
        const val GENERIC_WORKING_GRACE_MS = 0L
        const val THINKING_GRACE_MS = 0L
        const val TOOL_REVERT_DEBOUNCE_MS = 800L
        const val TOOL_MIN_DWELL_MS = 800L
        const val FADE_EXIT_MS = 260L
    }

    data class Input(
        val nowMs: Long,
        val isRunning: Boolean,
        val isComposing: Boolean,
        val hasStreamingEntry: Boolean,
        val tailUserFailed: Boolean,
        val hasPendingAction: Boolean,
        val hasTurnErrorTail: Boolean,
        val activeSubagentSpawning: Boolean,
        val activeToolName: String?,
        val activeProgressStep: String?,
        val activeProgressPhase: String?,
        val activeBackgroundWorkers: Int = 0
    )

    data class Output(
        val visible: Boolean,
        val expression: LivingBotExpression,
        val semanticLabel: SemanticActivityLabel?,
        val elapsedSec: Long,
        val elapsedMs: Long = elapsedSec * 1000L
    )

    private var runStartMs: Long = 0L
    private var lastSpecificToolAtMs: Long = 0L
    private var lastSpecificToolLabel: SemanticActivityLabel? = null
    private var genericStartMs: Long = 0L
    private var thinkingStartMs: Long = 0L
    private var wasActiveRun: Boolean = false
    private var celebratingUntilMs: Long = 0L

    fun step(input: Input): Output {
        val now = input.nowMs
        if (input.tailUserFailed) {
            reset()
            return Output(
                visible = false,
                expression = LivingBotExpression.WORKING,
                semanticLabel = null,
                elapsedSec = 0L,
                elapsedMs = 0L
            )
        }

        if (input.hasTurnErrorTail && !input.isRunning) {
            val elapsedMs = if (runStartMs > 0L) (now - runStartMs).coerceAtLeast(0L) else 0L
            wasActiveRun = false
            return Output(
                visible = true,
                expression = LivingBotExpression.TURN_FAILED,
                semanticLabel = SemanticActivityLabel("turn_failed", "本轮出错", "Turn failed", true),
                elapsedSec = elapsedMs / 1000L,
                elapsedMs = elapsedMs
            )
        }

        if (input.hasPendingAction && !input.isRunning) {
            val elapsedMs = if (runStartMs > 0L) (now - runStartMs).coerceAtLeast(0L) else 0L
            return Output(
                visible = true,
                expression = LivingBotExpression.NEEDS_YOU,
                semanticLabel = SemanticActivityLabel("needs_you", "等待你的确认", "Needs your input", true),
                elapsedSec = elapsedMs / 1000L,
                elapsedMs = elapsedMs
            )
        }

        val active = input.isRunning ||
            input.isComposing ||
            input.hasStreamingEntry ||
            input.activeSubagentSpawning ||
            input.activeBackgroundWorkers > 0 ||
            !input.activeToolName.isNullOrBlank()
        if (active) {
            if (!wasActiveRun) {
                runStartMs = now
                genericStartMs = 0L
                thinkingStartMs = 0L
                lastSpecificToolAtMs = 0L
                lastSpecificToolLabel = null
            }
            wasActiveRun = true
            celebratingUntilMs = 0L
            val elapsedMs = (now - runStartMs).coerceAtLeast(0L)
            val elapsed = elapsedMs / 1000L

            if (input.isComposing) {
                return Output(
                    visible = true,
                    expression = LivingBotExpression.TYPING,
                    semanticLabel = SemanticActivityLabel("typing", "正在输入", "Typing", true),
                    elapsedSec = elapsed,
                    elapsedMs = elapsedMs
                )
            }

            if (input.activeSubagentSpawning) {
                return Output(
                    visible = true,
                    expression = LivingBotExpression.SPAWNING,
                    semanticLabel = SemanticActivityLabel("spawning", "正在处理", "Working", true),
                    elapsedSec = elapsed,
                    elapsedMs = elapsedMs
                )
            }

            val toolResolved = resolveSemanticActivity(input.activeToolName, null)
            if (toolResolved != null && toolResolved.isSpecificTool) {
                val prev = lastSpecificToolLabel
                // Enforce 800ms minimum dwell across toolA -> toolB transitions
                if (prev != null && prev.key != toolResolved.key && (now - lastSpecificToolAtMs) < TOOL_MIN_DWELL_MS) {
                    return Output(
                        visible = true,
                        expression = LivingBotExpression.WORKING,
                        semanticLabel = prev,
                        elapsedSec = elapsed,
                        elapsedMs = elapsedMs
                    )
                }
                if (prev == null || prev.key != toolResolved.key) {
                    lastSpecificToolAtMs = now
                    lastSpecificToolLabel = toolResolved
                }
                genericStartMs = 0L
                return Output(
                    visible = true,
                    expression = LivingBotExpression.WORKING,
                    semanticLabel = toolResolved,
                    elapsedSec = elapsed,
                    elapsedMs = elapsedMs
                )
            }

            // 800ms minimum dwell when reverting from a specific tool back to generic
            if (lastSpecificToolLabel != null && (now - lastSpecificToolAtMs) < TOOL_MIN_DWELL_MS) {
                return Output(
                    visible = true,
                    expression = LivingBotExpression.WORKING,
                    semanticLabel = lastSpecificToolLabel,
                    elapsedSec = elapsed,
                    elapsedMs = elapsedMs
                )
            }
            lastSpecificToolLabel = null

            val stepResolved = resolveSemanticActivity(null, input.activeProgressStep)
            if (stepResolved != null && stepResolved.isSpecificTool) {
                lastSpecificToolAtMs = now
                lastSpecificToolLabel = stepResolved
                return Output(
                    visible = true,
                    expression = LivingBotExpression.WORKING,
                    semanticLabel = stepResolved,
                    elapsedSec = elapsed,
                    elapsedMs = elapsedMs
                )
            }

            val isThinkingPhase = input.activeProgressPhase.equals("thinking", true) ||
                input.activeProgressStep.equals("thinking", true) ||
                input.activeProgressStep.equals("reasoning", true)
            if (isThinkingPhase) {
                if (thinkingStartMs == 0L) thinkingStartMs = now
                val visible = (now - thinkingStartMs) >= THINKING_GRACE_MS
                return Output(
                    visible = visible,
                    expression = LivingBotExpression.THINKING,
                    semanticLabel = SemanticActivityLabel("thinking", "正在思考", "Thinking", false),
                    elapsedSec = elapsed,
                    elapsedMs = elapsedMs
                )
            }

            if (input.hasStreamingEntry) {
                return Output(
                    visible = true,
                    expression = LivingBotExpression.TYPING,
                    semanticLabel = SemanticActivityLabel("typing", "正在回复", "Replying", false),
                    elapsedSec = elapsed,
                    elapsedMs = elapsedMs
                )
            }

            if (!input.isRunning && !input.isComposing && input.activeBackgroundWorkers > 0) {
                return Output(
                    visible = true,
                    expression = LivingBotExpression.WORKING,
                    semanticLabel = SemanticActivityLabel("bg_working", "正在处理中", "Working", false),
                    elapsedSec = elapsed,
                    elapsedMs = elapsedMs
                )
            }

            if (genericStartMs == 0L) genericStartMs = now
            val visible = (now - genericStartMs) >= GENERIC_WORKING_GRACE_MS
            return Output(
                visible = visible,
                expression = LivingBotExpression.WORKING,
                semanticLabel = null,
                elapsedSec = elapsed,
                elapsedMs = elapsedMs
            )
        }

        reset()
        return Output(
            visible = false,
            expression = LivingBotExpression.WORKING,
            semanticLabel = null,
            elapsedSec = 0L,
            elapsedMs = 0L
        )
    }

    /**
     * Returns the millisecond delay until the next time-driven state transition (pending 800ms
     * tool dwell expiry, onset grace, or next 60_000ms minute boundary), or `null` when idle.
     */
    fun nextUpdateDelayMs(nowMs: Long, input: Input): Long? {
        if (input.tailUserFailed || (input.hasTurnErrorTail && !input.isRunning) || (input.hasPendingAction && !input.isRunning)) {
            return null
        }
        val active = input.isRunning ||
            input.isComposing ||
            input.hasStreamingEntry ||
            input.activeSubagentSpawning ||
            input.activeBackgroundWorkers > 0 ||
            !input.activeToolName.isNullOrBlank()
        if (!active || runStartMs <= 0L) return null

        val elapsedMs = (nowMs - runStartMs).coerceAtLeast(0L)
        var nextDelay = (60_000L - (elapsedMs % 60_000L)).coerceAtLeast(1L)

        if (!input.isComposing && !input.activeSubagentSpawning) {
            val toolResolved = resolveSemanticActivity(input.activeToolName, null)
            val isSpecificTool = toolResolved != null && toolResolved.isSpecificTool
            if (lastSpecificToolLabel != null && (nowMs - lastSpecificToolAtMs) < TOOL_MIN_DWELL_MS) {
                val switchingTool = isSpecificTool && toolResolved!!.key != lastSpecificToolLabel!!.key
                val revertingToGeneric = !isSpecificTool
                if (switchingTool || revertingToGeneric) {
                    val dwellRemaining = (TOOL_MIN_DWELL_MS - (nowMs - lastSpecificToolAtMs)).coerceAtLeast(1L)
                    nextDelay = minOf(nextDelay, dwellRemaining)
                }
            } else if (!isSpecificTool) {
                val stepResolved = resolveSemanticActivity(null, input.activeProgressStep)
                if (stepResolved == null || !stepResolved.isSpecificTool) {
                    val isThinkingPhase = input.activeProgressPhase.equals("thinking", true) ||
                        input.activeProgressStep.equals("thinking", true) ||
                        input.activeProgressStep.equals("reasoning", true)
                    if (isThinkingPhase && THINKING_GRACE_MS > 0L && thinkingStartMs > 0L) {
                        val rem = THINKING_GRACE_MS - (nowMs - thinkingStartMs)
                        if (rem > 0L) nextDelay = minOf(nextDelay, rem)
                    } else if (!isThinkingPhase && !input.hasStreamingEntry && GENERIC_WORKING_GRACE_MS > 0L && genericStartMs > 0L) {
                        val rem = GENERIC_WORKING_GRACE_MS - (nowMs - genericStartMs)
                        if (rem > 0L) nextDelay = minOf(nextDelay, rem)
                    }
                }
            }
        }
        return nextDelay
    }

    private fun reset() {
        runStartMs = 0L
        lastSpecificToolAtMs = 0L
        lastSpecificToolLabel = null
        genericStartMs = 0L
        thinkingStartMs = 0L
        wasActiveRun = false
        celebratingUntilMs = 0L
    }
}

@Stable
internal class PendingArrivalAnimTracker {
    private val pending = HashSet<String>()
    private val done = HashSet<String>()

    fun markPending(entryId: String) {
        if (entryId.isNotBlank() && entryId !in done) {
            pending.add(entryId)
        }
    }

    fun consumeIfPending(entryId: String): Boolean {
        if (entryId.isBlank() || entryId in done) return false
        return pending.remove(entryId)
    }

    fun markDone(entryId: String) {
        pending.remove(entryId)
        done.add(entryId)
    }
}

@Stable
internal class ChatRowActionController {
    var agentId: String = ""
    var isZh: Boolean = false
    var latestAgent: AgentSummary = AgentSummary()
    var latestAgents: List<AgentSummary> = emptyList()
    var onOpenBotChat: (String) -> Unit = {}
    var onOpenAgentExchange: ((String, String, String) -> Unit)? = null
    var onOpenExchangeSheet: (String, AgentSummary?, String) -> Unit = { _, _, _ -> }
    var onClickGroupMember: (AgentSummary?, String) -> Unit = { _, _ -> }
    var onOpenVoiceReceipt: (NormalizedChatItem.VoiceCallReceipt) -> Unit = {}
    var onJumpToEntry: (String) -> Unit = {}
    var onToggleReaction: (String, String) -> Unit = { _, _ -> }
    var onDoubleTapLike: (NormalizedChatItem) -> Unit = {}
    var onRetryTurn: (NormalizedChatItem) -> Unit = {}
    var onToggleSelect: (NormalizedChatItem) -> Unit = {}
    var onLongPress: (ChatRowModel.EntryRow, Rect, RegisteredMediaTarget?, RegisteredCaptionTarget?) -> Unit = { _, _, _, _ -> }
    var onSwipeQuote: (NormalizedChatItem) -> Unit = {}
    var onRetryFailed: (String) -> Unit = {}
    var onOpenImage: (String) -> Unit = {}
    var onOpenImageGallery: (List<MediaLightboxItem>, Int) -> Unit = { _, _ -> }
    var onOpenComputer: (String?) -> Unit = {}
    var onClickBotChip: (AgentSummary) -> Unit = {}
    var onClickAgentAttribution: (String, AgentSummary?, String) -> Unit = { _, _, _ -> }
    var onPointerActiveChange: (Boolean) -> Unit = {}
    var isListScrolling: () -> Boolean = { false }
    var listScrollAnchor: () -> Pair<Int, Int> = { 0 to 0 }
}

@Stable
internal class RowBoundCallbacks(
    val onClickQuote: () -> Unit,
    val onToggleReaction: (String) -> Unit,
    val onDoubleTapLike: () -> Unit,
    val onRetryTurn: () -> Unit,
    val onToggleSelect: () -> Unit,
    val onLongPress: (Rect, RegisteredMediaTarget?, RegisteredCaptionTarget?) -> Unit,
    val onSwipeQuote: () -> Unit,
    val onRetryFailed: () -> Unit
)

@Stable
internal class StableRowCallbacks(private val controller: ChatRowActionController) {
    val onClickGroupMember: (AgentSummary?, String) -> Unit = { bot, name ->
        controller.onClickGroupMember(bot, name)
    }
    val onClickBotChip: (AgentSummary) -> Unit = { bot ->
        controller.onClickBotChip(bot)
    }
    val onClickAgentAttribution: (String, AgentSummary?, String) -> Unit = { peerId, peerBot, peerName ->
        controller.onClickAgentAttribution(peerId, peerBot, peerName)
    }
    val onOpenVoiceReceipt: (NormalizedChatItem.VoiceCallReceipt) -> Unit = { receipt ->
        controller.onOpenVoiceReceipt(receipt)
    }
    val onPointerActiveChange: (Boolean) -> Unit = { active ->
        controller.onPointerActiveChange(active)
    }
    val isListScrolling: () -> Boolean = { controller.isListScrolling() }
    val listScrollAnchor: () -> Pair<Int, Int> = { controller.listScrollAnchor() }
    val onOpenImage: (String) -> Unit = { src -> controller.onOpenImage(src) }
    val onOpenImageGallery: (List<MediaLightboxItem>, Int) -> Unit = { items, idx ->
        controller.onOpenImageGallery(items, idx)
    }
    val onOpenComputer: (String?) -> Unit = { reqId -> controller.onOpenComputer(reqId) }

    fun forRow(row: ChatRowModel.EntryRow): RowBoundCallbacks = RowBoundCallbacks(
        onClickQuote = {
            val targetId = (row.item as? NormalizedChatItem.MessageBubble)?.replyTo
            if (!targetId.isNullOrBlank()) {
                controller.onJumpToEntry(targetId)
            }
        },
        onToggleReaction = { emoji -> controller.onToggleReaction(row.item.entryId, emoji) },
        onDoubleTapLike = { controller.onDoubleTapLike(row.item) },
        onRetryTurn = { controller.onRetryTurn(row.item) },
        onToggleSelect = { controller.onToggleSelect(row.item) },
        onLongPress = { bounds, media, caption -> controller.onLongPress(row, bounds, media, caption) },
        onSwipeQuote = { controller.onSwipeQuote(row.item) },
        onRetryFailed = { controller.onRetryFailed(row.item.entryId) }
    )
}

internal object ChatTranscriptLayoutRules {
    fun shouldInsertNewDividerBeforeItem(
        item: NormalizedChatItem,
        unreadAnchorEntryId: String?,
        initialLastViewedAt: Long,
        windowReachesBoundary: Boolean,
        alreadyInserted: Boolean
    ): Boolean {
        if (alreadyInserted) return false
        if (!unreadAnchorEntryId.isNullOrBlank()) {
            return item.entryId == unreadAnchorEntryId
        }
        if (!windowReachesBoundary || initialLastViewedAt <= 0L) return false
        val ts = item.timestampMs
        val isUserBubble = item is NormalizedChatItem.MessageBubble && item.isUser
        return ts > initialLastViewedAt && !isUserBubble
    }

    fun isQueuedOutboxItem(item: NormalizedChatItem): Boolean = when (item) {
        is NormalizedChatItem.MessageBubble -> item.localStatus == "queued"
        is NormalizedChatItem.UserAttachmentTile -> item.localStatus == "queued"
        else -> false
    }

    /**
     * Stable LazyColumn key across optimistic local outbox entry -> server-confirmed entry reconciliation,
     * preventing unmount/remount layout jumps on fast replies.
     *
     * Note: [NormalizedChatItem.UserAttachmentTile] intentionally uses [NormalizedChatItem.key] (`uatt:<entryId>`)
     * rather than `clientNonce + fileName`, because a single multi-attachment prompt shares one `clientNonce`
     * across multiple `user-attachment` entries that may have identical filenames.
     */
    fun stableTranscriptRowKey(item: NormalizedChatItem): String = when (item) {
        is NormalizedChatItem.MessageBubble ->
            if (item.isUser && !item.clientNonce.isNullOrBlank()) "msg-nonce:${item.clientNonce}" else item.key
        else -> item.key
    }

    internal fun ensureUniqueRowKeys(rows: List<ChatRowModel>): List<ChatRowModel> {
        if (rows.size <= 1) return rows
        val seen = HashSet<String>(rows.size * 2)
        var hasDuplicate = false
        for (row in rows) {
            if (!seen.add(row.key)) {
                hasDuplicate = true
                break
            }
        }
        if (!hasDuplicate) return rows

        seen.clear()
        return rows.map { row ->
            val primary = row.key
            if (seen.add(primary)) {
                row
            } else {
                var candidate = when (row) {
                    is ChatRowModel.EntryRow -> row.item.key
                    else -> primary
                }
                if (!seen.add(candidate)) {
                    var suffix = 2
                    while (!seen.add("$candidate#$suffix")) {
                        suffix++
                    }
                    candidate = "$candidate#$suffix"
                }
                when (row) {
                    is ChatRowModel.EntryRow -> row.copy(rowKeyOverride = candidate)
                    is ChatRowModel.TimestampHeader -> row.copy(key = candidate)
                    is ChatRowModel.ApprovalStackRow -> row.copy(key = candidate)
                    is ChatRowModel.AgentCommRow -> row.copy(key = candidate)
                    is ChatRowModel.NewUnreadDivider -> row.copy(key = candidate)
                    is ChatRowModel.QueuedDivider -> row.copy(key = candidate)
                }
            }
        }
    }

    fun shouldCancelLongPress(
        localDisplacementPx: Float,
        windowDisplacementPx: Float,
        moveSlopPx: Float,
        isListScrolling: Boolean,
        anchorBefore: Pair<Int, Int>,
        anchorNow: Pair<Int, Int>,
        isPointerConsumed: Boolean,
        isSwipeActive: Boolean
    ): Boolean {
        if (isListScrolling || isPointerConsumed || isSwipeActive) return true
        if (anchorNow.first != anchorBefore.first || abs(anchorNow.second - anchorBefore.second) > 4) return true
        return localDisplacementPx > moveSlopPx || windowDisplacementPx > moveSlopPx
    }

    /**
     * Constant bottom clearance reserved above `bottom_dock` for the floating suggestions strip
     * (`36.dp` strip + `8.dp` breathing margin), matching Desktop's fixed `52px` transcript footer.
     * Because this clearance is invariant, toggling suggestions causes zero layout shift in any state.
     */
    const val FLOATING_BOTTOM_CLEARANCE_DP: Float = 44f

    /**
     * Normal conversation-flow height of `LivingBotActivityRow` (`28.dp` avatar + `6.dp` top +
     * `2.dp` bottom margin) when active directly above the reserved suggestions clearance.
     * Occupies `0.dp` when idle so the living Bot never shares or collides with the suggestions strip.
     */
    const val ACTIVITY_STATUS_SLOT_HEIGHT_DP: Float = 36f

    /** Total constant idle bottom reservation above `bottom_dock` (suggestions strip clearance only). */
    const val TOTAL_BOTTOM_RESERVED_DP: Float = FLOATING_BOTTOM_CLEARANCE_DP

    fun computeExtraBottomClearanceDp(
        hasFloatingOverlay: Boolean,
        isSendingOrReceiving: Boolean,
        hasActivityIndicator: Boolean = isSendingOrReceiving
    ): Float = FLOATING_BOTTOM_CLEARANCE_DP

    fun computeActivityFooterSlotHeightDp(
        isMultiSelect: Boolean,
        showActivityIndicator: Boolean
    ): Float = if (!isMultiSelect && showActivityIndicator) ACTIVITY_STATUS_SLOT_HEIGHT_DP else 0f

    fun computeJumpFabBottomPaddingDp(
        measuredDockHeightDp: Float,
        hasFloatingOverlay: Boolean
    ): Float = measuredDockHeightDp + if (hasFloatingOverlay) 44f else 12f

    fun isForwardListScrolledPastBottomThreshold(
        canScrollForward: Boolean,
        totalItemsCount: Int,
        lastVisibleIndex: Int,
        lastVisibleBottomOffset: Int,
        viewportEndContentOffset: Int,
        averageVisibleItemSizePx: Float,
        thresholdPx: Float,
        hasTailAnchor: Boolean = true
    ): Boolean {
        if (!canScrollForward || totalItemsCount <= 0 || lastVisibleIndex < 0) return false
        val lastContentIndex = (totalItemsCount - 1 - if (hasTailAnchor) 1 else 0).coerceAtLeast(0)
        val contentItemsBelow = (lastContentIndex - lastVisibleIndex).coerceAtLeast(0)
        if (contentItemsBelow >= 3) return true
        val hiddenTailPx = (lastVisibleBottomOffset - viewportEndContentOffset).coerceAtLeast(0)
        val estimatedDistPx = (contentItemsBelow * averageVisibleItemSizePx.coerceAtLeast(0f)) + hiddenTailPx
        return estimatedDistPx >= thresholdPx
    }
}

@Immutable
internal sealed interface ChatRowModel {
    val key: String

    @Immutable
    data class TimestampHeader(override val key: String, val label: String) : ChatRowModel
    @Immutable
    data class NewUnreadDivider(override val key: String = "new_divider") : ChatRowModel
    @Immutable
    data class QueuedDivider(override val key: String = "queued_divider") : ChatRowModel
    @Immutable
    data class ApprovalStackRow(
        override val key: String,
        val items: List<NormalizedChatItem.ApprovalCard>
    ) : ChatRowModel
    @Immutable
    data class AgentCommRow(
        override val key: String,
        val peers: List<AgentCommPeer>,
        val messageCount: Int,
        val primaryPeerId: String,
        val primaryPeerName: String,
        val timestampMs: Long
    ) : ChatRowModel
    @Immutable
    data class EntryRow(
        val item: NormalizedChatItem,
        val showGroupAuthor: Boolean,
        val isSameRunAsPrev: Boolean = false,
        val isSameRunAsNext: Boolean = false,
        val attributionPeersOverride: List<AgentCommPeer>? = null,
        val suppressAttribution: Boolean = false,
        val rowKeyOverride: String? = null
    ) : ChatRowModel {
        override val key: String get() = rowKeyOverride ?: ChatTranscriptLayoutRules.stableTranscriptRowKey(item)
    }
}

internal data class OlderPaginationSnapshot(
    val nearTop: Boolean,
    val beforeSeq: Long?,
    val isLoadingOlder: Boolean,
    val olderLoadError: String?
)

internal data class OlderPaginationStep(
    val nextLastAttemptedBeforeSeq: Long?,
    val shouldTriggerLoad: Boolean,
    val shouldClearError: Boolean
)

internal fun stepOlderPaginationTrigger(
    nearTop: Boolean,
    beforeSeq: Long?,
    isLoadingOlder: Boolean,
    olderLoadError: String?,
    lastAttemptedBeforeSeq: Long?
): OlderPaginationStep {
    if (!nearTop) {
        return OlderPaginationStep(
            nextLastAttemptedBeforeSeq = null,
            shouldTriggerLoad = false,
            shouldClearError = olderLoadError != null
        )
    }
    if (beforeSeq != null && !isLoadingOlder && olderLoadError == null && beforeSeq != lastAttemptedBeforeSeq) {
        return OlderPaginationStep(
            nextLastAttemptedBeforeSeq = beforeSeq,
            shouldTriggerLoad = true,
            shouldClearError = false
        )
    }
    return OlderPaginationStep(
        nextLastAttemptedBeforeSeq = lastAttemptedBeforeSeq,
        shouldTriggerLoad = false,
        shouldClearError = false
    )
}

internal fun resolveLazyUnreadDividerIndex(rowsReversed: List<ChatRowModel>): Int {
    val idx = rowsReversed.indexOfFirst { it is ChatRowModel.NewUnreadDivider }
    return if (idx >= 0) idx + 1 else -1
}

/**
 * In a `reverseLayout = true` LazyColumn, scrollOffset = 0 anchors the unread divider flush with
 * the very bottom edge (hiding new messages off-screen underneath). A negative offset lifts it
 * upward into the upper-middle portion of the viewport so the divider and first unread message
 * are immediately visible without manual scrolling.
 */
internal fun computeUnreadDividerScrollOffset(
    viewportHeightPx: Int,
    fallbackViewportHeightPx: Int = 0,
    topInsetPx: Int = 0,
    bottomInsetPx: Int = 0
): Int {
    val effectiveH = if (viewportHeightPx > 0) viewportHeightPx else fallbackViewportHeightPx
    if (effectiveH <= 0) return 0
    return if (topInsetPx > 0 || bottomInsetPx > 0) {
        val usableH = (effectiveH - topInsetPx - bottomInsetPx).coerceAtLeast(0)
        -(usableH * 0.72f).toInt()
    } else {
        -(effectiveH * 0.64f).toInt()
    }
}

internal fun isUnreadDividerAboveViewport(
    lazyDividerIdx: Int,
    lastVisibleIndex: Int?,
    isMultiSelect: Boolean,
    showFindBar: Boolean
): Boolean {
    if (isMultiSelect || showFindBar || lazyDividerIdx < 0) return false
    val lastVisible = lastVisibleIndex ?: return false
    return lazyDividerIdx > lastVisible
}

internal fun computeExpectsUnreadAnchorOnEntry(
    agent: AgentSummary?,
    chatState: dev.rokbot.app.data.repo.ChatSessionState,
    agentId: String,
    initialJumpEntryId: String?
): Boolean {
    if (!initialJumpEntryId.isNullOrBlank()) return false
    if (chatState.agentId == agentId && !chatState.unreadAnchorEntryId.isNullOrBlank()) return true
    if (agent == null) return false
    return agent.hasUnread ||
        agent.unreadCount > 0 ||
        (agent.lastViewedAt > 0L && (agent.lastMessageAt ?: 0L) > agent.lastViewedAt && agent.lastMessageAuthorId != "user")
}

internal fun shouldShowJumpToUnreadPill(
    lazyDividerIdx: Int,
    lastVisibleIndex: Int?,
    isMultiSelect: Boolean,
    showFindBar: Boolean,
    hasSeenUnreadDivider: Boolean,
    initialScrollSettled: Boolean = true
): Boolean {
    if (!initialScrollSettled || hasSeenUnreadDivider) return false
    return isUnreadDividerAboveViewport(
        lazyDividerIdx = lazyDividerIdx,
        lastVisibleIndex = lastVisibleIndex,
        isMultiSelect = isMultiSelect,
        showFindBar = showFindBar
    )
}

internal fun shouldMaskTranscriptForInitialScroll(
    expectsUnreadAnchorOnEntry: Boolean,
    initialScrollSettled: Boolean,
    isBackSwipePreview: Boolean,
    hasShownNonEmptyTranscript: Boolean,
    displayRowsCount: Int,
    lazyDividerIdx: Int
): Boolean {
    if (isBackSwipePreview || !expectsUnreadAnchorOnEntry || initialScrollSettled || hasShownNonEmptyTranscript) {
        return false
    }
    return displayRowsCount > 0 && lazyDividerIdx > 0
}

internal fun shouldShowInitialChatLoadingSpinner(
    chatAgentId: String,
    targetAgentId: String,
    isLoadingInitial: Boolean,
    hasLoadedServerWindow: Boolean,
    openChatFinished: Boolean,
    displayRowsCount: Int
): Boolean {
    if (displayRowsCount > 0) return false
    return chatAgentId != targetAgentId || isLoadingInitial || (!hasLoadedServerWindow && !openChatFinished)
}

internal fun resolveScrollModeAfterJumpToUnread(): ChatScrollMode = ChatScrollMode.FREE

internal sealed interface ChatLinkRoute {
    data class Bot(val agentId: String) : ChatLinkRoute
    data class Canvas(val canvasId: String) : ChatLinkRoute
    data class Skill(val agentId: String?, val skillId: String) : ChatLinkRoute
    data class MessageJump(val entryId: String) : ChatLinkRoute
    data class InAppOther(val url: String) : ChatLinkRoute
    data class ExternalWeb(val url: String) : ChatLinkRoute
}

internal fun classifyChatLinkRoute(url: String): ChatLinkRoute {
    val targetAgentId = extractAgentIdFromDeepLink(url)
    if (!targetAgentId.isNullOrBlank()) return ChatLinkRoute.Bot(targetAgentId)
    val skillTarget = extractSkillLinkTarget(url)
    if (skillTarget != null) return ChatLinkRoute.Skill(skillTarget.agentId, skillTarget.skillId)
    val msgEntryId = extractSandMessageId(url)
    if (!msgEntryId.isNullOrBlank()) return ChatLinkRoute.MessageJump(msgEntryId)
    val canvasId = extractCanvasIdFromLink(url)
    if (!canvasId.isNullOrBlank()) return ChatLinkRoute.Canvas(canvasId)
    if (isInAppDeepLinkUrl(url)) return ChatLinkRoute.InAppOther(url)
    return ChatLinkRoute.ExternalWeb(url)
}

internal enum class TranscriptSwipeMode {
    NONE,
    LEFT_PEEK,
    RIGHT_QUOTE
}

internal val TranscriptSwipeSettleSpring = spring<Float>(
    stiffness = 300f,
    dampingRatio = 1f
)

internal fun computeSwipePeekPx(rawDragPx: Float, density: Float, maxPeekPx: Float): Float {
    val visualDp = chatRubberBandDp((rawDragPx / density).coerceAtLeast(0f), 68f).coerceAtMost(88f)
    return -(visualDp * density).coerceAtMost(maxPeekPx)
}

internal fun computeSwipeQuotePx(rawDragPx: Float, density: Float, maxQuotePx: Float): Float {
    val visualDp = chatRubberBandDp((rawDragPx / density).coerceAtLeast(0f), 34f)
    return (visualDp * density).coerceAtMost(maxQuotePx)
}

/**
 * Unified dual-direction swipe controller merging per-row right-swipe quote-reply (`34.dp` / `54.dp`)
 * and whole-transcript left-swipe `ClockLane` timestamp peek (`68.dp` / `88.dp`).
 */
@Stable
internal class TranscriptSwipeController {
    var activeMode by mutableStateOf(TranscriptSwipeMode.NONE)
    var activeQuoteRowKey by mutableStateOf<String?>(null)
    var peekOffsetPx by mutableFloatStateOf(0f)
    var quoteDragPx by mutableFloatStateOf(0f)
    val peekSettleAnim = Animatable(0f)
    val quoteSettleAnim = Animatable(0f)
    var peekSettleJob: Job? = null
    var quoteSettleJob: Job? = null

    fun quoteOffsetFor(rowKey: String): Float =
        if (activeQuoteRowKey == rowKey) quoteDragPx else 0f

    fun resetActiveMode() {
        activeMode = TranscriptSwipeMode.NONE
    }
}

internal fun resolveLazyEntryIndex(rowIndex: Int): Int = rowIndex + 1

internal fun buildUnreadRestoreSignature(
    unreadAnchorEntryId: String?,
    initialLastViewedAt: Long,
    lazyDividerIdx: Int
): String? = if (lazyDividerIdx > 0) {
    "$unreadAnchorEntryId:$initialLastViewedAt"
} else null

private val VOICE_MEMO_AUDIO_EXTENSIONS = setOf("mp3", "wav", "m4a", "ogg", "aac", "flac", "opus")

internal fun isVoiceMemoAudioAttachment(ref: AttachmentRef): Boolean =
    ref.kind == "audio" ||
        ref.resolvedMime?.startsWith("audio/", ignoreCase = true) == true ||
        ref.resolvedName.substringAfterLast('.', "").lowercase() in VOICE_MEMO_AUDIO_EXTENSIONS

@Immutable
internal data class VoiceMemoPlaylistSignatureEntry(
    val entryId: String,
    val isUser: Boolean,
    val isTextOnly: Boolean,
    val ref: AttachmentRef?,
    val filePath: String? = null,
    val fileName: String? = null,
    val mimeType: String? = null,
    val durationMs: Long? = null,
    val peaks: List<Float>? = null,
    val tileTranscript: String? = null,
    val resolvedTranscript: String? = null,
    val attachmentIndex: Int = 0
)

internal fun extractVoiceMemoPlaylistSignature(
    items: List<NormalizedChatItem>
): List<VoiceMemoPlaylistSignatureEntry> {
    var result: MutableList<VoiceMemoPlaylistSignatureEntry>? = null
    for (item in items) {
        when (item) {
            is NormalizedChatItem.MessageBubble -> {
                if (!item.voiceMemo) continue
                var hasAudioRef = false
                var audioIndex = 0
                for (ref in item.attachments) {
                    if (!isImageAttachment(ref) && isVoiceMemoAudioAttachment(ref)) {
                        hasAudioRef = true
                        val out = result ?: ArrayList<VoiceMemoPlaylistSignatureEntry>().also { result = it }
                        val resolvedTranscript = ref.transcript?.takeIf { it.isNotBlank() }
                            ?: item.content.takeIf { it.isNotBlank() }
                        out.add(
                            VoiceMemoPlaylistSignatureEntry(
                                entryId = item.entryId,
                                isUser = item.isUser,
                                isTextOnly = false,
                                ref = ref,
                                resolvedTranscript = resolvedTranscript,
                                attachmentIndex = audioIndex++
                            )
                        )
                    }
                }
                if (!hasAudioRef && !item.isUser && item.content.isNotBlank()) {
                    val out = result ?: ArrayList<VoiceMemoPlaylistSignatureEntry>().also { result = it }
                    out.add(
                        VoiceMemoPlaylistSignatureEntry(
                            entryId = item.entryId,
                            isUser = false,
                            isTextOnly = true,
                            ref = null,
                            resolvedTranscript = item.content,
                            attachmentIndex = -1
                        )
                    )
                }
            }
            is NormalizedChatItem.UserAttachmentTile -> {
                if (!item.voiceMemo) continue
                val out = result ?: ArrayList<VoiceMemoPlaylistSignatureEntry>().also { result = it }
                if (item.attachments.isNotEmpty()) {
                    var audioIndex = 0
                    for (ref in item.attachments) {
                        val resolvedTranscript = ref.transcript?.takeIf { it.isNotBlank() }
                            ?: item.transcript?.takeIf { it.isNotBlank() }
                        val idx = if (!isImageAttachment(ref) && isVoiceMemoAudioAttachment(ref)) audioIndex++ else 0
                        out.add(
                            VoiceMemoPlaylistSignatureEntry(
                                entryId = item.entryId,
                                isUser = true,
                                isTextOnly = false,
                                ref = ref,
                                resolvedTranscript = resolvedTranscript,
                                attachmentIndex = idx
                            )
                        )
                    }
                } else {
                    val resolvedTranscript = item.transcript?.takeIf { it.isNotBlank() }
                    out.add(
                        VoiceMemoPlaylistSignatureEntry(
                            entryId = item.entryId,
                            isUser = true,
                            isTextOnly = false,
                            ref = null,
                            filePath = item.filePath,
                            fileName = item.fileName,
                            mimeType = item.mimeType,
                            durationMs = item.durationMs,
                            peaks = item.peaks,
                            tileTranscript = item.transcript,
                            resolvedTranscript = resolvedTranscript,
                            attachmentIndex = 0
                        )
                    )
                }
            }
            else -> Unit
        }
    }
    return result ?: emptyList()
}

internal fun buildOrderedVoiceMemoSources(
    signature: List<VoiceMemoPlaylistSignatureEntry>,
    agentId: String,
    isZh: Boolean,
    repository: ChatRepository
): List<VoiceMemoSource> {
    if (signature.isEmpty()) return emptyList()
    return buildList(signature.size) {
        for (entry in signature) {
            if (entry.isTextOnly) {
                val content = entry.resolvedTranscript.orEmpty()
                val textOnlyRef = AttachmentRef(
                    kind = "audio",
                    fileName = "voice_memo.mp3",
                    transcript = content,
                    durationMs = estimateSpokenDurationMs(content)
                )
                val fallbackMs = textOnlyRef.durationMs ?: 0L
                val memoKey = buildVoiceMemoKey(agentId, textOnlyRef, content, fallbackMs, entryId = entry.entryId)
                add(
                    VoiceMemoSource(
                        memoKey = memoKey,
                        agentId = agentId,
                        entryId = entry.entryId,
                        ref = textOnlyRef,
                        isUser = false,
                        transcript = content,
                        estimatedFallbackMs = fallbackMs,
                        isZh = isZh,
                        repository = repository,
                        attachmentIndex = entry.attachmentIndex
                    )
                )
            } else {
                val ref = entry.ref ?: AttachmentRef(
                    path = entry.filePath,
                    fileName = entry.fileName,
                    mimeType = entry.mimeType,
                    durationMs = entry.durationMs,
                    peaks = entry.peaks,
                    transcript = entry.tileTranscript
                )
                val fallbackMs = ref.resolvedDurationMs?.takeIf { it > 0L }
                    ?: estimateSpokenDurationMs(entry.resolvedTranscript)
                val memoKey = buildVoiceMemoKey(agentId, ref, entry.resolvedTranscript, fallbackMs, entryId = entry.entryId)
                add(
                    VoiceMemoSource(
                        memoKey = memoKey,
                        agentId = agentId,
                        entryId = entry.entryId,
                        ref = ref,
                        isUser = entry.isUser,
                        transcript = entry.resolvedTranscript,
                        estimatedFallbackMs = fallbackMs,
                        isZh = isZh,
                        repository = repository,
                        attachmentIndex = entry.attachmentIndex
                    )
                )
            }
        }
    }
}

@Composable
private fun ImePinToBottomEffect(
    scrollModeState: State<ChatScrollMode>,
    initialScrollSettled: Boolean,
    isRowPointerActive: () -> Boolean,
    hasRows: Boolean,
    composerDockHeightPx: Int = 0,
    listState: androidx.compose.foundation.lazy.LazyListState
) {
    val density = LocalDensity.current
    val imeBottomPx = WindowInsets.ime.getBottom(density)
    LaunchedEffect(imeBottomPx, composerDockHeightPx, initialScrollSettled) {
        if (initialScrollSettled &&
            scrollModeState.value == ChatScrollMode.PINNED_BOTTOM &&
            !isRowPointerActive() &&
            !listState.isScrollInProgress &&
            hasRows &&
            (listState.firstVisibleItemIndex != 0 || listState.firstVisibleItemScrollOffset != 0)
        ) {
            listState.scrollToItem(0, 0)
        }
    }
}

@Composable
private fun ChatJumpToUnreadPillSlot(
    lazyDividerIdx: Int,
    listState: androidx.compose.foundation.lazy.LazyListState,
    isMultiSelect: Boolean,
    showFindBar: Boolean,
    hasSeenUnreadDivider: Boolean,
    initialScrollSettled: Boolean,
    onJumpToUnread: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val isUnreadDividerAbove by remember(
        lazyDividerIdx, listState, isMultiSelect, showFindBar,
        hasSeenUnreadDivider, initialScrollSettled
    ) {
        derivedStateOf {
            shouldShowJumpToUnreadPill(
                lazyDividerIdx = lazyDividerIdx,
                lastVisibleIndex = listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index,
                isMultiSelect = isMultiSelect,
                showFindBar = showFindBar,
                hasSeenUnreadDivider = hasSeenUnreadDivider,
                initialScrollSettled = initialScrollSettled
            )
        }
    }
    androidx.compose.animation.AnimatedVisibility(
        visible = isUnreadDividerAbove,
        enter = fadeIn(tween(180)) + scaleIn(
            initialScale = 0.94f,
            animationSpec = RokBotMotion.dampedSpring()
        ),
        exit = fadeOut(tween(140)) + scaleOut(targetScale = 0.94f),
        modifier = modifier
    ) {
        Surface(
            onClick = onJumpToUnread,
            shape = RoundedCornerShape(RokBotRadius.pill),
            color = colors.bgCard.copy(alpha = 0.94f),
            border = BorderStroke(RokBotSize.border, colors.blueAccent.copy(alpha = 0.40f)),
            shadowElevation = 4.dp
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.ArrowUpward,
                    contentDescription = null,
                    tint = colors.blueAccent,
                    modifier = Modifier.size(15.dp)
                )
                Text(
                    text = tr("跳到未读消息", "Jump to unread"),
                    color = colors.blueAccent,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.SemiBold
                )
            }
        }
    }
}

/**
 * Extracts chronological IDs of rendered, user-visible arrival items from [displayRowsReversed].
 * Excludes non-rendered ToolGroups, reasoning/compaction metadata, subagent rows, and local echoes.
 */
internal fun extractTrackableVisibleArrivalIds(displayRowsReversed: List<ChatRowModel>): List<String> {
    val result = ArrayList<String>(displayRowsReversed.size)
    for (i in displayRowsReversed.indices.reversed()) {
        when (val row = displayRowsReversed[i]) {
            is ChatRowModel.ApprovalStackRow -> {
                row.items.firstOrNull()?.entryId?.takeIf { it.isNotBlank() }?.let { result.add(it) }
            }
            is ChatRowModel.EntryRow -> {
                val item = row.item
                val id = item.entryId
                if (id.isBlank()) continue
                val include = when (item) {
                    is NormalizedChatItem.MessageBubble -> !(item.isUser && id.startsWith("local-"))
                    is NormalizedChatItem.UserAttachmentTile -> !id.startsWith("local-")
                    is NormalizedChatItem.ApprovalCard,
                    is NormalizedChatItem.FormCard,
                    is NormalizedChatItem.HandoffBanner,
                    is NormalizedChatItem.TurnErrorChip,
                    is NormalizedChatItem.VoiceCallReceipt,
                    is NormalizedChatItem.RoutineSuggestionCard,
                    is NormalizedChatItem.RichCard -> true
                    is NormalizedChatItem.ToolGroup,
                    is NormalizedChatItem.ReasoningCard,
                    is NormalizedChatItem.CompactionDivider,
                    is NormalizedChatItem.SubagentRow -> false
                    else -> false
                }
                if (include) result.add(id)
            }
            else -> Unit
        }
    }
    return result
}

/**
 * Computes genuinely newly appended tail arrival IDs, ignoring any prepended older history.
 */
internal fun computeNewTailArrivals(
    visibleIdsChronological: List<String>,
    prevTailId: String?,
    knownIds: Set<String>
): List<String> {
    if (visibleIdsChronological.isEmpty()) return emptyList()
    if (prevTailId != null) {
        val prevIdx = visibleIdsChronological.lastIndexOf(prevTailId)
        if (prevIdx >= 0) {
            if (prevIdx >= visibleIdsChronological.lastIndex) return emptyList()
            return visibleIdsChronological
                .subList(prevIdx + 1, visibleIdsChronological.size)
                .filter { it !in knownIds }
        }
        // Tail was deleted or replaced; only treat items after the last known visible ID as new.
        val lastKnownIdx = visibleIdsChronological.indexOfLast { it in knownIds }
        if (lastKnownIdx < 0 || lastKnownIdx >= visibleIdsChronological.lastIndex) return emptyList()
        return visibleIdsChronological
            .subList(lastKnownIdx + 1, visibleIdsChronological.size)
            .filter { it !in knownIds }
    }
    return visibleIdsChronological.filter { it !in knownIds }
}

private fun countActiveBackgroundWorkers(prog: ActiveProgress?): Int {
    if (prog == null) return 0
    val explicit = ((prog.runningWorkers ?: 0) + (prog.runningJobs ?: 0)).coerceAtLeast(0)
    val previewCount = prog.workersPreview.size
    val laneFallback = if (
        prog.phase.equals("working", ignoreCase = true) &&
        (prog.lane.equals("worker", ignoreCase = true) || prog.kind.equals("workers", ignoreCase = true))
    ) 1 else 0
    return maxOf(explicit, previewCount, laneFallback)
}

internal fun shouldContinueProjectionPolling(
    isRunning: Boolean,
    activeBgWorkers: Int,
    proj: SessionProjection?
): Boolean {
    if (isRunning || activeBgWorkers > 0) return true
    if (proj == null) return true
    if (proj.status.isRunning) return true
    if (proj.activeSubagents.isNotEmpty()) return true
    if (proj.backgroundJobs.any { it.status.equals("running", ignoreCase = true) }) return true
    val planStatus = proj.plan?.status?.lowercase(java.util.Locale.US)
    if (planStatus == "planning" || planStatus == "awaiting_approval") return true
    val goalStatus = proj.goal?.status?.lowercase(java.util.Locale.US)
    if (goalStatus == "active" || goalStatus == "paused" || goalStatus == "blocked") return true
    return false
}

@Composable
private fun ChatLivingActivityFooterSlot(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    activeGroupMembers: List<AgentSummary>,
    isRunning: Boolean,
    hasStreamingEntry: Boolean,
    tailUserFailed: Boolean,
    hasPendingAction: Boolean,
    hasTurnErrorTail: Boolean,
    activeSubagentSpawning: Boolean,
    activeToolName: String?,
    isMultiSelect: Boolean,
    isCovered: Boolean,
    hapticsEnabled: Boolean,
    onToggleActivityPopover: (() -> Unit)? = null,
    onVisibilityChange: (Boolean) -> Unit = {}
) {
    val pacingStateMachine = remember(agent.id) { BotActivityPacingStateMachine() }
    var pacingTickMs by remember(agent.id) { mutableLongStateOf(System.currentTimeMillis()) }
    var syncedInputSignature by remember(agent.id) { mutableStateOf<Any?>(null) }
    val activeBgWorkers = countActiveBackgroundWorkers(agent.activeProgress)
    val pacingInput = remember(
        pacingTickMs,
        isRunning,
        agent.isComposingMessage,
        hasStreamingEntry,
        tailUserFailed,
        hasPendingAction,
        hasTurnErrorTail,
        activeSubagentSpawning,
        activeToolName,
        activeBgWorkers,
        agent.activeProgress
    ) {
        BotActivityPacingStateMachine.Input(
            nowMs = pacingTickMs,
            isRunning = isRunning,
            isComposing = agent.isComposingMessage,
            hasStreamingEntry = hasStreamingEntry,
            tailUserFailed = tailUserFailed,
            hasPendingAction = hasPendingAction,
            hasTurnErrorTail = hasTurnErrorTail,
            activeSubagentSpawning = activeSubagentSpawning,
            activeToolName = activeToolName,
            activeProgressStep = agent.activeProgress?.currentStep,
            activeProgressPhase = agent.activeProgress?.phase,
            activeBackgroundWorkers = activeBgWorkers
        )
    }
    val pacingOutput = remember(pacingInput) {
        pacingStateMachine.step(pacingInput)
    }
    val inputSignature = remember(
        isRunning,
        agent.isComposingMessage,
        hasStreamingEntry,
        tailUserFailed,
        hasPendingAction,
        hasTurnErrorTail,
        activeSubagentSpawning,
        activeToolName,
        activeBgWorkers,
        agent.activeProgress,
        isCovered
    ) {
        listOf(
            isRunning,
            agent.isComposingMessage,
            hasStreamingEntry,
            tailUserFailed,
            hasPendingAction,
            hasTurnErrorTail,
            activeSubagentSpawning,
            activeToolName,
            activeBgWorkers,
            agent.activeProgress,
            isCovered
        )
    }
    LaunchedEffect(agent.id, pacingTickMs, inputSignature) {
        if (isCovered) {
            syncedInputSignature = null
            return@LaunchedEffect
        }
        if (syncedInputSignature != inputSignature) {
            syncedInputSignature = inputSignature
            pacingTickMs = System.currentTimeMillis()
            return@LaunchedEffect
        }
        val waitMs = pacingStateMachine.nextUpdateDelayMs(pacingTickMs, pacingInput) ?: return@LaunchedEffect
        delay(waitMs)
        pacingTickMs = System.currentTimeMillis()
    }
    val showActivityIndicator = pacingOutput.visible && !isMultiSelect
    val reducedMotion = LocalReducedMotion.current
    LaunchedEffect(showActivityIndicator) {
        onVisibilityChange(showActivityIndicator)
    }
    AnimatedVisibility(
        visible = showActivityIndicator,
        enter = if (reducedMotion) {
            fadeIn(tween(120))
        } else {
            expandVertically(
                expandFrom = Alignment.Top,
                animationSpec = tween(180, easing = CubicBezierEasing(0.2f, 0f, 0f, 1f))
            ) + fadeIn(tween(180))
        },
        exit = if (reducedMotion) {
            fadeOut(tween(100))
        } else {
            shrinkVertically(
                shrinkTowards = Alignment.Top,
                animationSpec = tween(160, easing = CubicBezierEasing(0.4f, 0f, 1f, 1f))
            ) + fadeOut(tween(140))
        }
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .defaultMinSize(minHeight = ChatTranscriptLayoutRules.ACTIVITY_STATUS_SLOT_HEIGHT_DP.dp),
            contentAlignment = Alignment.CenterStart
        ) {
            LivingBotActivityRow(
                agent = agent,
                allAgents = allAgents,
                gatewayUrl = gatewayUrl,
                activeGroupMembers = activeGroupMembers,
                expression = pacingOutput.expression,
                semanticLabel = pacingOutput.semanticLabel,
                elapsedMs = pacingOutput.elapsedMs,
                activeBgWorkers = activeBgWorkers,
                isRunning = isRunning,
                isCovered = isCovered,
                hapticsEnabled = hapticsEnabled,
                onToggleActivityPopover = onToggleActivityPopover
            )
        }
    }
}

internal data class JumpFabScrollSample(
    val firstVisibleIndex: Int,
    val firstVisibleOffsetPx: Int
)

/**
 * Tracks whether the chat jump-to-bottom FAB should float into view.
 * In a `reverseLayout = true` LazyColumn, increasing index/offset means scrolling UP toward older
 * history (hide FAB), while decreasing index/offset means scrolling DOWN toward newest messages
 * (show FAB while still scrolled past threshold).
 */
internal fun computeJumpFabScrollDownState(
    previous: JumpFabScrollSample,
    current: JumpFabScrollSample,
    avgItemHeightPx: Float,
    wasShowingOnScrollDown: Boolean,
    isScrolledPastThreshold: Boolean,
    hysteresisPx: Float = 16f
): Boolean {
    if (!isScrolledPastThreshold) return false
    val safeItemHeight = avgItemHeightPx.coerceAtLeast(1f)
    val deltaPx = ((current.firstVisibleIndex - previous.firstVisibleIndex) * safeItemHeight) +
        (current.firstVisibleOffsetPx - previous.firstVisibleOffsetPx)
    return when {
        deltaPx > hysteresisPx -> false
        deltaPx < -hysteresisPx -> true
        else -> wasShowingOnScrollDown
    }
}

@Composable
private fun ChatJumpToBottomFabSlot(
    listState: androidx.compose.foundation.lazy.LazyListState,
    jumpThresholdPx: Float,
    arrivalCount: Int,
    unreadCount: Int,
    isMultiSelect: Boolean,
    isZh: Boolean,
    measuredDockHeightDp: Float,
    hasFloatingOverlay: Boolean,
    onJumpToFirstArrival: () -> Unit,
    onJumpToBottom: () -> Unit,
    modifier: Modifier = Modifier
) {
    val jumpFabBottomPad by animateDpAsState(
        targetValue = ChatTranscriptLayoutRules.computeJumpFabBottomPaddingDp(
            measuredDockHeightDp = measuredDockHeightDp,
            hasFloatingOverlay = hasFloatingOverlay
        ).dp,
        animationSpec = tween(170),
        label = "jump_fab_bottom_pad"
    )
    ChatJumpToBottomFab(
        listState = listState,
        jumpThresholdPx = jumpThresholdPx,
        arrivalCount = arrivalCount,
        unreadCount = unreadCount,
        isMultiSelect = isMultiSelect,
        isZh = isZh,
        onJumpToFirstArrival = onJumpToFirstArrival,
        onJumpToBottom = onJumpToBottom,
        modifier = modifier.padding(bottom = jumpFabBottomPad)
    )
}

@Composable
private fun ChatJumpToBottomFab(
    listState: androidx.compose.foundation.lazy.LazyListState,
    jumpThresholdPx: Float,
    arrivalCount: Int,
    unreadCount: Int,
    isMultiSelect: Boolean,
    isZh: Boolean,
    onJumpToFirstArrival: () -> Unit,
    onJumpToBottom: () -> Unit,
    modifier: Modifier = Modifier
) {
    val isScrolledPastThreshold by remember(listState, jumpThresholdPx) {
        derivedStateOf {
            if (!listState.canScrollBackward) {
                false
            } else if (listState.firstVisibleItemIndex >= 3) {
                true
            } else if (listState.firstVisibleItemIndex == 0) {
                listState.firstVisibleItemScrollOffset > jumpThresholdPx
            } else {
                val layout = listState.layoutInfo
                val avgItemHeight = if (layout.visibleItemsInfo.isNotEmpty()) {
                    layout.visibleItemsInfo.sumOf { it.size }.toFloat() / layout.visibleItemsInfo.size
                } else {
                    0f
                }
                val estimatedOffsetPx = (listState.firstVisibleItemIndex * avgItemHeight) + listState.firstVisibleItemScrollOffset
                estimatedOffsetPx >= jumpThresholdPx
            }
        }
    }
    val visible = !isMultiSelect && (arrivalCount > 0 || isScrolledPastThreshold)
    BackUnreadButton(
        visible = visible,
        arrivalCount = arrivalCount,
        unreadCount = unreadCount,
        isZh = isZh,
        onJumpToFirstArrival = onJumpToFirstArrival,
        onJumpToBottom = onJumpToBottom,
        modifier = modifier
    )
}

internal fun computeCenteredJumpScrollOffset(
    viewportHeightPx: Int,
    itemHeightPx: Int
): Int {
    if (viewportHeightPx <= 0) return 0
    return -((viewportHeightPx - itemHeightPx.coerceAtLeast(0)) / 2).coerceAtLeast(0)
}

internal fun shouldConsumeNavJump(
    jumpEntryId: String?,
    jumpToken: String?,
    consumedToken: String?
): Boolean {
    if (jumpEntryId.isNullOrBlank()) return false
    val effectiveToken = jumpToken?.takeIf { it.isNotBlank() } ?: jumpEntryId
    return effectiveToken != consumedToken
}

@Composable
fun ChatScreen(
    agentId: String,
    repository: ChatRepository,
    gatewayUrl: String?,
    onBack: () -> Unit,
    onOpenBotDetail: (String) -> Unit,
    onOpenBotChat: (String) -> Unit = onOpenBotDetail,
    onOpenSkillDetail: (agentId: String, skillId: String) -> Unit = { _, _ -> },
    onOpenAgentExchange: ((agentId: String, peerAgentId: String, peerName: String) -> Unit)? = null,
    initialJumpEntryId: String? = null,
    initialJumpToken: String? = null,
    onConsumeJump: (String) -> Unit = {},
    initialOpenSearch: Boolean = false,
    onOpenDiagnostics: () -> Unit = {}
) {
    val homeState by remember(repository, agentId) {
        repository.homeState.distinctUntilChanged { prev, next ->
            prev.isPaired == next.isPaired &&
                prev.isOffline == next.isOffline &&
                prev.isForegroundReconnecting == next.isForegroundReconnecting &&
                prev.connectionState == next.connectionState &&
                prev.isManualReconnecting == next.isManualReconnecting &&
                prev.reconnectErrorMessage == next.reconnectErrorMessage &&
                prev.streamingReplies == next.streamingReplies &&
                prev.hapticsEnabled == next.hapticsEnabled &&
                prev.botColorInChat == next.botColorInChat &&
                prev.hostSettings.userTimeZone == next.hostSettings.userTimeZone &&
                prev.hostSettings.userTimeZoneOverride == next.hostSettings.userTimeZoneOverride &&
                prev.suggestionSettings == next.suggestionSettings &&
                prev.voiceCallNudges[agentId] == next.voiceCallNudges[agentId] &&
                prev.pluginRuntime?.slashCommands == next.pluginRuntime?.slashCommands &&
                prev.agents.find { it.id == agentId } == next.agents.find { it.id == agentId } &&
                TranscriptNormalizer.countOtherUnreadAgents(prev.agents, agentId) ==
                TranscriptNormalizer.countOtherUnreadAgents(next.agents, agentId) &&
                prev.agents.size == next.agents.size &&
                prev.agents.indices.all { i ->
                    val a = prev.agents[i]
                    val b = next.agents[i]
                    a.id == b.id && a.name == b.name &&
                        a.avatarUrl == b.avatarUrl && a.avatarVersion == b.avatarVersion &&
                        a.avatarColor == b.avatarColor && a.avatarShape == b.avatarShape &&
                        a.avatarDataUrl == b.avatarDataUrl &&
                        a.isHiddenFromSidebar == b.isHiddenFromSidebar &&
                        a.isRunning == b.isRunning && a.isComposingMessage == b.isComposingMessage
                }
        }
    }.collectAsState(initial = repository.homeState.value)
    val chatState by repository.chatState.collectAsState()
    val accountSwitchEpoch by repository.accountSwitchEpoch.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val isBackSwipePreview = LocalIsBackSwipePreview.current
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val focusRequester = remember { FocusRequester() }
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    val hostView = LocalView.current
    val dismissKeyboardAndBack: () -> Unit = {
        runCatching { focusManager.clearFocus(force = true) }
        keyboardController?.hide()
        onBack()
    }

    LaunchedEffect(repository, isBackSwipePreview) {
        if (isBackSwipePreview) return@LaunchedEffect
        repository.reconnectFeedbackEvents.collect { fb ->
            if (!fb.connected) {
                RokBotHaptics.reject(hostView)
                val detail = fb.detail?.takeIf { it.isNotBlank() }
                val msg = if (detail != null) {
                    trZh(isZh, "未连接到服务器：$detail", "Could not connect: $detail")
                } else {
                    trZh(isZh, "仍未连接到服务器", "Still unable to connect to server")
                }
                Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
            } else {
                RokBotHaptics.confirm(hostView)
                Toast.makeText(context, trZh(isZh, "已重新连接到服务器", "Reconnected to server"), Toast.LENGTH_SHORT).show()
            }
        }
    }

    remember(agentId, isBackSwipePreview) {
        if (!isBackSwipePreview) {
            repository.primeChatFromMemoryCache(agentId)
        }
        Unit
    }

    fun focusComposerIme() {
        runCatching { focusRequester.requestFocus() }
        keyboardController?.show()
    }

    val agent = remember(homeState.agents, agentId) {
        homeState.agents.find { it.id == agentId } ?: AgentSummary(id = agentId, name = agentId)
    }
    val otherUnreadCount = remember(homeState.agents, agentId) {
        TranscriptNormalizer.countOtherUnreadAgents(homeState.agents, agentId)
    }
    val timeZone = homeState.hostSettings.userTimeZone.takeIf { homeState.hostSettings.userTimeZoneOverride }
    val isRunning = agent.isRunning || agent.isComposingMessage
    var taskCapsuleEnabled by remember(context) {
        mutableStateOf(runCatching { Storage.isTaskCapsuleEnabled(context) }.getOrDefault(false))
    }
    DisposableEffect(context, lifecycleOwner) {
        val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())
        val refreshPref = Runnable {
            val latest = runCatching { Storage.isTaskCapsuleEnabled(context) }.getOrDefault(false)
            if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
                taskCapsuleEnabled = latest
            } else {
                mainHandler.post { taskCapsuleEnabled = latest }
            }
        }
        Storage.addTaskCapsuleListener(refreshPref)
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                refreshPref.run()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        refreshPref.run()
        onDispose {
            Storage.removeTaskCapsuleListener(refreshPref)
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }

    // Composer, Edit Mode & Draft state
    var textValue by remember(agentId) { mutableStateOf(TextFieldValue("")) }
    var quoteState by remember(agentId) { mutableStateOf<QuoteState?>(null) }
    var editingState by remember(agentId) { mutableStateOf<EditingMessageState?>(null) }
    val composerAttachments = remember(agentId) { mutableStateListOf<ComposerAttachmentItem>() }
    val uploadJobs = remember(agentId) { mutableMapOf<String, Job>() }

    // Inline completion & real-time typing suggestion state (session-isolated & bounded 64-entry LRU caches)
    var inlineCompletion by remember(agentId, accountSwitchEpoch) { mutableStateOf("") }
    var activeCompletionFull by remember(agentId, accountSwitchEpoch) { mutableStateOf<String?>(null) }
    var acceptedCompletionFull by remember(agentId, accountSwitchEpoch) { mutableStateOf<String?>(null) }
    var dismissedCompletionDraft by remember(agentId, accountSwitchEpoch) { mutableStateOf<String?>(null) }
    var typingSuggestionsState by remember(agentId, accountSwitchEpoch) { mutableStateOf<SuggestionsResponse?>(null) }
    var isTypingSuggestionsLoading by remember(agentId, accountSwitchEpoch) { mutableStateOf(false) }
    var dismissedTypingDraft by remember(agentId, accountSwitchEpoch) { mutableStateOf<String?>(null) }
    var filledSuggestionDraft by remember(agentId, accountSwitchEpoch) { mutableStateOf<String?>(null) }
    var isComposerFocused by remember(agentId, accountSwitchEpoch) { mutableStateOf(false) }
    val completionLru = remember(agentId, accountSwitchEpoch) {
        object : LinkedHashMap<String, String>(64, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean = size > 64
        }
    }
    val typingSuggestionLru = remember(agentId, accountSwitchEpoch) {
        object : LinkedHashMap<String, SuggestionsResponse>(64, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, SuggestionsResponse>?): Boolean = size > 64
        }
    }
    var completionJob by remember(agentId, accountSwitchEpoch) { mutableStateOf<Job?>(null) }
    var typingSuggestionJob by remember(agentId, accountSwitchEpoch) { mutableStateOf<Job?>(null) }
    val completionSeq = remember(agentId, accountSwitchEpoch) { AtomicLong(0L) }
    val typingSuggestionSeq = remember(agentId, accountSwitchEpoch) { AtomicLong(0L) }
    var draftSaveJob by remember { mutableStateOf<Job?>(null) }

    // Recent sent texts (10-minute dedupe window for Smart Replies & Inline Completion)
    val recentSentMap = remember(agentId) { mutableStateMapOf<String, Long>() }
    val recentSentTexts = remember(recentSentMap.size, chatState.entries.size) {
        val now = System.currentTimeMillis()
        recentSentMap.keys.filter { (recentSentMap[it] ?: 0L) >= now - RECENT_SENT_TTL_MS }.toSet()
    }

    // UI overlays & dialogs
    var showStartFreshConfirm by remember { mutableStateOf(false) }
    var showFindBar by remember(agentId, initialOpenSearch) { mutableStateOf(initialOpenSearch) }
    var findQuery by remember(agentId) { mutableStateOf("") }
    var findRemoteHits by remember(agentId) { mutableStateOf<List<SearchConversationHit>>(emptyList()) }
    var findIsSearchingOlder by remember(agentId) { mutableStateOf(false) }
    var findCurrentIdx by remember(agentId) { mutableIntStateOf(0) }
    var findJob by remember { mutableStateOf<Job?>(null) }

    var longPressTarget by remember { mutableStateOf<LongPressTarget?>(null) }
    val liftBridge = remember { LiftGestureBridge() }
    val composerFloatingOverlayState = remember(agentId) { ComposerFloatingOverlayState() }
    var highlightEntryId by remember { mutableStateOf<String?>(null) }
    var openChatFinished by remember(agentId) { mutableStateOf(false) }
    var ttsState by remember { mutableStateOf<String?>(null) }
    var ttsProgress by remember { mutableFloatStateOf(0f) }
    var ttsJob by remember { mutableStateOf<Job?>(null) }
    var ttsPlayer by remember { mutableStateOf<ExoPlayer?>(null) }
    var ttsFallbackDurationMs by remember { mutableLongStateOf(0L) }
    var ttsTempFile by remember { mutableStateOf<File?>(null) }
    val currentUserId = remember(homeState.isPaired) { repository.currentUserId() }

    // Multi-select & single-message delete sheet (decoupled so single delete NEVER forces multi-select!)
    var isMultiSelect by remember { mutableStateOf(false) }
    val selectedIds = remember { mutableStateListOf<String>() }
    var pendingDeleteIds by remember { mutableStateOf<List<String>>(emptyList()) }
    var pendingDeletePreview by remember { mutableStateOf<String?>(null) }
    var pendingDeleteWasMultiSelect by remember { mutableStateOf(false) }
    var deleteInFlight by remember { mutableStateOf(false) }
    var deleteError by remember { mutableStateOf<String?>(null) }

    // Substring selection dialog & long-message full screen viewer & Voice Call transcript sheet & group member sheet
    var selectTextContent by remember { mutableStateOf<String?>(null) }
    var fullScreenMessageContent by remember { mutableStateOf<String?>(null) }
    var activeVoiceReceipt by remember { mutableStateOf<NormalizedChatItem.VoiceCallReceipt?>(null) }
    var activeVoiceMemoTarget by remember { mutableStateOf<VoiceMemoTranscriptTarget?>(null) }
    var activeGroupMemberTarget by remember { mutableStateOf<Pair<AgentSummary?, String>?>(null) }
    var activeAgentExchangeTarget by remember { mutableStateOf<Triple<String, AgentSummary?, String>?>(null) }

    var lightboxTarget by remember { mutableStateOf<Pair<List<MediaLightboxItem>, Int>?>(null) }
    var forwardingImageItem by remember { mutableStateOf<MediaLightboxItem?>(null) }
    var forwardingTextPrompt by remember { mutableStateOf<String?>(null) }
    val voiceCallController = LocalVoiceCallController.current
    var localShowVoiceCall by remember { mutableStateOf(false) }
    var voiceTurnSender by remember(agentId) { mutableStateOf<((String) -> Boolean)?>(null) }
    val isVoiceCallActiveHere = voiceCallController?.isCallActiveFor(agentId) == true || localShowVoiceCall
    val isVoiceSheetOpenHere = (voiceCallController?.isCallActiveFor(agentId) == true && voiceCallController.isSheetVisible) || localShowVoiceCall
    val openVoiceCall: () -> Unit = {
        if (voiceCallController != null) {
            voiceCallController.startOrExpandCall(agent, homeState.agents, gatewayUrl)
        } else {
            localShowVoiceCall = true
        }
    }
    var showTaskProgressPopover by remember(agentId) { mutableStateOf(false) }
    var showActivityPopover by remember(agentId) { mutableStateOf(false) }
    var sessionProjection by remember(agentId) { mutableStateOf<SessionProjection?>(null) }
    var activityActionBusy by remember(agentId) { mutableStateOf<String?>(null) }
    var taskProgressSnapshot by remember(agentId) { mutableStateOf<TaskProgressModel.AgentProgressSnapshot?>(null) }
    var loadingTaskProgress by remember { mutableStateOf(false) }
    var activePluginSlashSheet by remember { mutableStateOf<Triple<String, String, kotlinx.serialization.json.JsonObject>?>(null) }

    // Latest draft snapshot helper (used in non-cancellable DisposableEffect & ON_STOP flushes)
    fun currentDraftAttachments(): List<DraftAttachment> = composerAttachments.map {
        DraftAttachment(
            localUri = it.localUri,
            name = it.name,
            size = it.size,
            mimeType = it.mimeType,
            committedPath = it.committedPath,
            uploadId = it.id,
            durationMs = it.durationMs,
            width = it.width,
            height = it.height
        )
    }

    fun flushDraftNowAsync() {
        draftSaveJob?.cancel()
        repository.saveDraftAsync(
            agentId = agentId,
            text = textValue.text,
            quoteEntryId = quoteState?.entryId,
            quoteExcerpt = quoteState?.excerpt,
            attachments = currentDraftAttachments()
        )
    }

    fun triggerDraftSave() {
        draftSaveJob?.cancel()
        draftSaveJob = scope.launch {
            delay(300L)
            repository.saveDraft(
                agentId = agentId,
                text = textValue.text,
                quoteEntryId = quoteState?.entryId,
                quoteExcerpt = quoteState?.excerpt,
                attachments = currentDraftAttachments()
            )
        }
    }

    fun insertTextIntoComposer(snippet: String) {
        val cur = textValue.text
        val next = if (cur.isBlank()) snippet else "$cur\n$snippet"
        textValue = TextFieldValue(next, TextRange(next.length))
        triggerDraftSave()
        focusComposerIme()
    }

    // Attachment upload with 0 B / 25 MB / 200 MB validation, media dimension/duration extraction, mimeType capture, & retry
    fun startAttachmentUpload(itemId: String, uri: Uri) {
        uploadJobs[itemId]?.cancel()
        uploadJobs[itemId] = scope.launch {
            val uploadJobScope = this
            try {
                data class ExtractedAttachmentMeta(
                    val name: String,
                    val size: Long,
                    val mime: String?,
                    val durationMs: Long?,
                    val width: Int?,
                    val height: Int?
                )
                val meta = withContext(Dispatchers.IO) {
                    val cr = context.contentResolver
                    var name = resolveAttachmentDisplayName(context, uri)
                    var size = 0L
                    cr.query(uri, null, null, null, null)?.use { c ->
                        if (c.moveToFirst()) {
                            val nIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                            val sIdx = c.getColumnIndex(OpenableColumns.SIZE)
                            if (nIdx >= 0) {
                                val queried = c.getString(nIdx)?.trim()
                                if (!queried.isNullOrEmpty()) name = queried
                            }
                            if (sIdx >= 0) size = c.getLong(sIdx)
                        }
                    }
                    if (size <= 0L) {
                        cr.openAssetFileDescriptor(uri, "r")?.use { afd ->
                            if (afd.length > 0L) size = afd.length
                        }
                    }
                    val mime = cr.getType(uri)
                    val lower = name.lowercase(Locale.US)
                    val isImg = mime?.startsWith("image/", ignoreCase = true) == true ||
                        lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg") ||
                        lower.endsWith(".webp") || lower.endsWith(".gif")
                    val isAudOrVid = mime?.startsWith("audio/", ignoreCase = true) == true ||
                        mime?.startsWith("video/", ignoreCase = true) == true ||
                        listOf(".mp3", ".m4a", ".wav", ".ogg", ".aac", ".flac", ".opus", ".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v")
                            .any { lower.endsWith(it) }

                    var width: Int? = null
                    var height: Int? = null
                    if (isImg) {
                        runCatching {
                            val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                            cr.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) }
                            var w = opts.outWidth
                            var h = opts.outHeight
                            val orient = cr.openInputStream(uri)?.use { inp ->
                                ExifInterface(inp).getAttributeInt(
                                    ExifInterface.TAG_ORIENTATION,
                                    ExifInterface.ORIENTATION_NORMAL
                                )
                            } ?: ExifInterface.ORIENTATION_NORMAL
                            if (orient == ExifInterface.ORIENTATION_ROTATE_90 ||
                                orient == ExifInterface.ORIENTATION_ROTATE_270 ||
                                orient == ExifInterface.ORIENTATION_TRANSPOSE ||
                                orient == ExifInterface.ORIENTATION_TRANSVERSE
                            ) {
                                val tmp = w
                                w = h
                                h = tmp
                            }
                            if (w > 0 && h > 0) {
                                width = w
                                height = h
                            }
                        }
                    }

                    var durationMs: Long? = null
                    if (isAudOrVid) {
                        val retriever = MediaMetadataRetriever()
                        try {
                            retriever.setDataSource(context, uri)
                            durationMs = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
                                ?.toLongOrNull()
                                ?.takeIf { it > 0L }
                            if (width == null || height == null) {
                                val vw = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull()
                                val vh = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull()
                                val rot = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0
                                if (vw != null && vh != null && vw > 0 && vh > 0) {
                                    if (rot == 90 || rot == 270) {
                                        width = vh
                                        height = vw
                                    } else {
                                        width = vw
                                        height = vh
                                    }
                                }
                            }
                        } catch (_: Throwable) {
                        } finally {
                            runCatching { retriever.release() }
                        }
                    }

                    ExtractedAttachmentMeta(name, size, mime, durationMs, width, height)
                }

                val metaName = meta.name
                val metaSize = meta.size
                val metaMime = meta.mime

                // Update metadata immediately so chips render name/size/mime/duration before upload finishes
                val metaIdx = composerAttachments.indexOfFirst { it.id == itemId }
                if (metaIdx >= 0) {
                    composerAttachments[metaIdx] = composerAttachments[metaIdx].copy(
                        name = metaName,
                        size = metaSize,
                        mimeType = metaMime,
                        durationMs = meta.durationMs,
                        width = meta.width,
                        height = meta.height
                    )
                }

                if (metaSize == 0L) {
                    composerAttachments.removeAll { it.id == itemId }
                    triggerDraftSave()
                    RokBotHaptics.reject(hostView)
                    Toast.makeText(context, trZh(isZh, "无法发送空文件（0 B）", "Cannot attach an empty file (0 B)"), Toast.LENGTH_SHORT).show()
                    return@launch
                }

                val (committed, name, size) = repository.uploadUriAttachment(
                    agentId = agentId,
                    uri = uri,
                    uploadId = itemId
                ) { prog ->
                    uploadJobScope.launch(Dispatchers.Main.immediate) {
                        updateAttachmentUploadProgress(composerAttachments, itemId, prog)
                    }
                }
                val idx = composerAttachments.indexOfFirst { it.id == itemId }
                if (idx >= 0) {
                    composerAttachments[idx] = composerAttachments[idx].copy(
                        name = name,
                        size = size,
                        mimeType = metaMime,
                        progress = 1f,
                        committedPath = committed,
                        durationMs = meta.durationMs,
                        width = meta.width,
                        height = meta.height,
                        error = null
                    )
                    triggerDraftSave()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                val idx = composerAttachments.indexOfFirst { it.id == itemId }
                if (idx >= 0) {
                    composerAttachments[idx] = composerAttachments[idx].copy(
                        error = err.message ?: trZh(isZh, "上传失败", "Upload failed")
                    )
                }
                RokBotHaptics.reject(hostView)
            } finally {
                uploadJobs.remove(itemId)
            }
        }
    }

    LaunchedEffect(taskCapsuleEnabled) {
        if (!taskCapsuleEnabled) {
            showTaskProgressPopover = false
        }
    }

    // Load top task progress snapshot when capsule is enabled and active or popover opens
    LaunchedEffect(taskCapsuleEnabled, showTaskProgressPopover, agentId, isRunning, agent.activeProgress) {
        if (!taskCapsuleEnabled || (agent.activeProgress == null && !isRunning && !showTaskProgressPopover)) {
            taskProgressSnapshot = null
            loadingTaskProgress = false
            return@LaunchedEffect
        }
        if (showTaskProgressPopover && taskProgressSnapshot == null) loadingTaskProgress = true
        val snap = withContext(Dispatchers.IO) {
            runCatching {
                val json = HostApiClient.getAgentTaskProgress(context, agentId)
                TaskProgressModel.parseSnapshot(json)
            }.getOrNull()
        }
        if (snap != null) taskProgressSnapshot = snap
        loadingTaskProgress = false
    }

    // Desktop-parity SessionProjection polling for both top capsule popover and bottom-left activity popover (3s interval, ZERO loading flicker)
    val shouldPollProjection = showActivityPopover || (taskCapsuleEnabled && showTaskProgressPopover)
    LaunchedEffect(agentId, isRunning, agent.activeProgress, shouldPollProjection) {
        if (!shouldPollProjection && !isRunning && countActiveBackgroundWorkers(agent.activeProgress) == 0) {
            sessionProjection = null
        }
    }
    LaunchedEffect(shouldPollProjection, agentId, isRunning, agent.activeProgress) {
        if (!shouldPollProjection) return@LaunchedEffect
        var consecutiveNulls = 0
        while (isActive) {
            val proj = repository.api.getSessionProjection(agentId)
            if (proj != null) {
                sessionProjection = proj
                consecutiveNulls = 0
            } else {
                consecutiveNulls = (consecutiveNulls + 1).coerceAtMost(4)
            }
            val bgCount = countActiveBackgroundWorkers(agent.activeProgress)
            if (!shouldContinueProjectionPolling(isRunning, bgCount, proj)) break
            val delayMs = if (proj == null) {
                (3_000L * (1L shl (consecutiveNulls - 1).coerceAtLeast(0))).coerceAtMost(15_000L)
            } else {
                3_000L
            }
            delay(delayMs)
        }
    }

    val handlePlanDecision: (String) -> Unit = { decision ->
        if (activityActionBusy == null) {
            activityActionBusy = "plan-$decision"
            scope.launch {
                try {
                    val ok = repository.api.resolvePlanMode(agentId, decision)
                    if (!ok) {
                        Toast.makeText(
                            context,
                            trZh(isZh, "操作失败，请稍后重试", "Plan action failed, please try again"),
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                    repository.api.getSessionProjection(agentId)?.let { sessionProjection = it }
                } catch (t: Throwable) {
                    if (t !is kotlinx.coroutines.CancellationException) {
                        Toast.makeText(
                            context,
                            t.message?.takeIf { it.isNotBlank() } ?: trZh(isZh, "操作失败", "Action failed"),
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                } finally {
                    activityActionBusy = null
                }
            }
        }
    }
    val handleGoalAction: (String) -> Unit = { action ->
        if (activityActionBusy == null) {
            activityActionBusy = "goal-$action"
            scope.launch {
                try {
                    val ok = repository.api.controlAgentGoal(agentId, action)
                    if (!ok) {
                        Toast.makeText(
                            context,
                            trZh(isZh, "目标操作失败，请稍后重试", "Goal action failed, please try again"),
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                    repository.api.getSessionProjection(agentId)?.let { sessionProjection = it }
                } catch (t: Throwable) {
                    if (t !is kotlinx.coroutines.CancellationException) {
                        Toast.makeText(
                            context,
                            t.message?.takeIf { it.isNotBlank() } ?: trZh(isZh, "操作失败", "Action failed"),
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                } finally {
                    activityActionBusy = null
                }
            }
        }
    }

    // Unified dual-direction swipe controller + explicit non-snapshot scroll pinning ref
    val swipeController = remember { TranscriptSwipeController() }
    val rowPointerActiveRef = remember { AtomicBoolean(false) }
    var optimisticPendingSinceMs by remember(agentId) { mutableLongStateOf(0L) }
    var optimisticAwaitingReply by remember(agentId) { mutableStateOf(false) }
    var optimisticBaselineCount by remember(agentId) { mutableIntStateOf(0) }
    val effectiveIsRunning = isRunning || optimisticAwaitingReply
    val peekThresholdPx = with(density) { 68.dp.toPx() }
    val maxPeekPx = with(density) { 88.dp.toPx() }
    val edgeExclusionPx = with(density) { PaneEdgeSwipe.toPx() }
    var stagedPreviewRef by remember { mutableStateOf<AttachmentRef?>(null) }
    var markupTargetItem by remember { mutableStateOf<ComposerAttachmentItem?>(null) }
    val expectsUnreadAnchorOnEntry = remember(agentId) {
        computeExpectsUnreadAnchorOnEntry(
            agent = agent,
            chatState = chatState,
            agentId = agentId,
            initialJumpEntryId = initialJumpEntryId
        )
    }
    val chatCacheWindow = remember { LazyLayoutCacheWindow(ahead = 280.dp, behind = 200.dp) }
    val listState = rememberLazyListState(cacheWindow = chatCacheWindow)
    val scrollSignal = remember(agentId) { ChatScrollSignal() }
    LaunchedEffect(listState, scrollSignal) {
        snapshotFlow { listState.isScrollInProgress }
            .distinctUntilChanged()
            .collect { scrolling -> scrollSignal.setScrolling(scrolling) }
    }
    val scrollModeState = remember(agentId) {
        mutableStateOf(if (expectsUnreadAnchorOnEntry) ChatScrollMode.FREE else ChatScrollMode.PINNED_BOTTOM)
    }
    var initialScrollSettled by remember(agentId) { mutableStateOf(!expectsUnreadAnchorOnEntry) }
    var hasShownNonEmptyTranscript by remember(agentId) { mutableStateOf(false) }
    var userScrolledBeforeSettle by remember(agentId) { mutableStateOf(false) }
    var hasSeenUnreadDivider by remember(agentId, chatState.unreadAnchorEntryId, chatState.initialLastViewedAt) {
        mutableStateOf(false)
    }
    val unviewedArrivalIds = remember(agentId) { mutableStateListOf<String>() }
    val knownEntryIds = remember(agentId) { mutableSetOf<String>() }
    val knownClientNonces = remember(agentId) { mutableSetOf<String>() }
    var lastKnownTailVisibleId by remember(agentId) { mutableStateOf<String?>(null) }
    var seededKnownEntries by remember(agentId) { mutableStateOf(false) }
    var restoredScrollPosition by remember(agentId) { mutableStateOf(false) }

    // Open chat immediately on Frame 0 without awaiting Room draft I/O
    LaunchedEffect(agentId, isBackSwipePreview) {
        if (isBackSwipePreview) return@LaunchedEffect
        AppContextHolder.setViewingAgentId(agentId)
        try {
            repository.openChat(agentId)
        } finally {
            openChatFinished = true
        }
    }

    // Restore draft in parallel (preserving mimeType!)
    LaunchedEffect(agentId, isBackSwipePreview) {
        if (isBackSwipePreview) return@LaunchedEffect
        val (draft, decodedAttachments) = withContext(Dispatchers.IO) {
            val loaded = repository.loadDraft(agentId)
            val atts = if (loaded != null) {
                runCatching { HostEventDecoder.json.decodeFromString<List<DraftAttachment>>(loaded.attachmentsJson) }
                    .getOrDefault(emptyList())
            } else {
                emptyList()
            }
            loaded to atts
        }
        if (draft != null) {
            textValue = TextFieldValue(draft.text, TextRange(draft.text.length))
            if (!draft.quoteEntryId.isNullOrBlank()) {
                val resolvedExcerpt = draft.quoteExcerpt?.takeIf { it.isNotBlank() }
                    ?: repository.chatState.value.normalizedItems
                        .firstOrNull { it.entryId == draft.quoteEntryId }
                        ?.let { extractItemCopyText(it).lineSequence().firstOrNull { l -> l.isNotBlank() }?.take(120) }
                    ?: trZh(isZh, "引用消息", "Quoted message")
                quoteState = QuoteState(draft.quoteEntryId, resolvedExcerpt)
            }
            val restored = restoreDraftAttachments(
                decodedAttachments = decodedAttachments,
                composerAttachments = composerAttachments,
                unavailableErrorText = trZh(isZh, "附件不可用，请移除后重试", "Attachment unavailable")
            )
            restored.itemsToRestart.forEach { (itemId, localUri) ->
                startAttachmentUpload(itemId, Uri.parse(localUri))
            }
        }
    }

    // Zero-loss draft flush on Lifecycle.Event.ON_STOP + auto-sync new messages on foreground ON_RESUME
    var wasBackgrounded by remember(agentId) { mutableStateOf(false) }
    DisposableEffect(lifecycleOwner, agentId, isBackSwipePreview) {
        if (isBackSwipePreview) return@DisposableEffect onDispose {}
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_STOP -> {
                    wasBackgrounded = true
                    flushDraftNowAsync()
                    val firstIdx = listState.firstVisibleItemIndex
                    val firstOffset = listState.firstVisibleItemScrollOffset
                    val lastRead = chatState.normalizedItems.lastOrNull()?.entryId
                    repository.savePersistedChatPosition(
                        agentId = agentId,
                        lastReadEntryId = lastRead,
                        scrollItemIndex = firstIdx,
                        scrollItemOffset = firstOffset
                    )
                }
                Lifecycle.Event.ON_RESUME -> {
                    AppContextHolder.setViewingAgentId(agentId)
                    if (wasBackgrounded) {
                        wasBackgrounded = false
                        scope.launch { repository.refreshActiveChat(agentId) }
                        findStalledAttachmentUploads(
                            composerAttachments = composerAttachments,
                            activeJobIds = uploadJobs.keys,
                            unavailableErrorText = trZh(isZh, "附件不可用，请移除后重试", "Attachment unavailable")
                        ).forEach { (itemId, localUri) ->
                            startAttachmentUpload(itemId, Uri.parse(localUri))
                        }
                    }
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }

    // Zero-loss draft flush on screen dispose via repository's long-lived application scope!
    DisposableEffect(agentId, isBackSwipePreview) {
        if (isBackSwipePreview) return@DisposableEffect onDispose {}
        onDispose {
            runCatching { focusManager.clearFocus(force = true) }
            keyboardController?.hide()
            val firstIdx = listState.firstVisibleItemIndex
            val firstOffset = listState.firstVisibleItemScrollOffset
            val lastRead = chatState.normalizedItems.lastOrNull()?.entryId
            repository.savePersistedChatPosition(
                agentId = agentId,
                lastReadEntryId = lastRead,
                scrollItemIndex = firstIdx,
                scrollItemOffset = firstOffset
            )
            uploadJobs.values.forEach { it.cancel() }
            uploadJobs.clear()
            completionJob?.cancel()
            typingSuggestionJob?.cancel()
            repository.api.cancelInlineCompletion()
            repository.api.cancelTypingSuggestions()
            AppContextHolder.setViewingAgentId(null)
            repository.closeChat(agentId)
            AudioBubbleCoordinator.clearPlaylist(agentId)
            VoiceMemoPlaybackEngine.stopIfAgent(agentId)
            flushDraftNowAsync()
        }
    }

    // Close if agent deleted remotely
    LaunchedEffect(isBackSwipePreview) {
        if (isBackSwipePreview) return@LaunchedEffect
        repository.deletedAgentEvents.collect { deletedId ->
            if (deletedId == agentId) onBack()
        }
    }

    // Clear cached typing completions/suggestions whenever suggestion settings or host/session change
    LaunchedEffect(agentId, accountSwitchEpoch, homeState.suggestionSettings) {
        completionLru.clear()
        typingSuggestionLru.clear()
        if (!homeState.suggestionSettings.enabled || !homeState.suggestionSettings.completionEnabled) {
            completionJob?.cancel()
            repository.api.cancelInlineCompletion()
            inlineCompletion = ""
            activeCompletionFull = null
        }
        if (!homeState.suggestionSettings.enabled || !homeState.suggestionSettings.aiEnabled) {
            typingSuggestionJob?.cancel()
            repository.api.cancelTypingSuggestions()
            typingSuggestionsState = null
            isTypingSuggestionsLoading = false
        }
    }

    // Smart Replies: immediate prefetch on idle chat open, post-turn settle after Bot finishes, streaming/edit/quote-aware + busy retry
    val lastEntry = chatState.entries.lastOrNull()
    val lastEntryId = lastEntry?.id.orEmpty()
    val hasStreamingEntryEarly = remember(chatState.normalizedItems) {
        chatState.normalizedItems.any { item ->
            (item as? NormalizedChatItem.MessageBubble)?.isStreaming == true ||
                (item as? NormalizedChatItem.ReasoningCard)?.isStreaming == true
        }
    }
    val suggestionsBusy = effectiveIsRunning || hasStreamingEntryEarly
    val settledSuggestionKey = if (suggestionsBusy) {
        "$lastEntryId|busy"
    } else {
        "$lastEntryId|${lastEntry?.content?.length ?: 0}|${lastEntry?.editedAtMs ?: 0L}"
    }
    // Stable settled visible context snapshot for typing AI suggestions & completion:
    // completely decoupled from streaming deltas, tool-call entries, and main-turn busy transitions.
    val stableLastDialogueId = remember(chatState.entries) {
        resolveStableLastDialogueEntryId(chatState.entries)
    }
    val stableTurnKey = remember(chatState.entries, quoteState?.entryId, quoteState?.excerpt) {
        buildStableTypingTurnKey(chatState.entries, quoteState?.entryId, quoteState?.excerpt)
    }
    val latestAgentId by rememberUpdatedState(agentId)
    val latestEpoch by rememberUpdatedState(accountSwitchEpoch)
    val latestTurnKey by rememberUpdatedState(stableTurnKey)
    val latestTextValue by rememberUpdatedState(textValue)
    val latestEditingState by rememberUpdatedState(editingState)
    val latestComposerFocused by rememberUpdatedState(isComposerFocused)
    var wasRunningForSuggestions by remember(agentId) { mutableStateOf(suggestionsBusy) }
    var focusSuggestionJob by remember(agentId) { mutableStateOf<Job?>(null) }
    LaunchedEffect(agentId, settledSuggestionKey, quoteState?.entryId, quoteState?.excerpt, suggestionsBusy, isBackSwipePreview) {
        if (isBackSwipePreview) return@LaunchedEffect
        if (suggestionsBusy) {
            wasRunningForSuggestions = true
            return@LaunchedEffect
        }
        val settleDelayMs = if (wasRunningForSuggestions) 450L else 120L
        wasRunningForSuggestions = false
        delay(settleDelayMs)
        // Avoid redundant empty-draft auto-prefetch while user is actively typing and quickPhrases are already loaded
        if (latestTextValue.text.isNotBlank() && repository.chatState.value.suggestions != null) {
            return@LaunchedEffect
        }
        val quotes = quoteState?.let { listOf(it.entryId to it.excerpt) } ?: emptyList()
        repository.loadSuggestions(agentId, quotes = quotes, isPrefetch = true)
        var busyRetries = 0
        while (repository.chatState.value.suggestions?.source == "busy" && busyRetries < 10) {
            busyRetries++
            delay(2500L)
            if (effectiveIsRunning || hasStreamingEntryEarly) break
            repository.loadSuggestions(agentId, quotes = quotes, isPrefetch = true)
        }
    }

    // Inline Find Bar matches (instant local scan + 250ms debounced cancellable remote search)
    val findMatches = remember(findQuery, chatState.normalizedItems, findRemoteHits) {
        buildChatFindMatches(findQuery, chatState.normalizedItems, findRemoteHits)
    }
    LaunchedEffect(findMatches.size) {
        if (findCurrentIdx >= findMatches.size) {
            findCurrentIdx = 0
        }
    }
    val activeFindMatch = findMatches.getOrNull(findCurrentIdx)
    val findHighlights = remember(showFindBar, findQuery, activeFindMatch) {
        if (!showFindBar || findQuery.isBlank()) {
            ChatFindHighlights()
        } else {
            ChatFindHighlights(
                query = findQuery,
                activeEntryId = activeFindMatch?.entryId,
                activeOccurrenceIndex = activeFindMatch?.occurrenceInEntry ?: 0
            )
        }
    }

    // Entry lookup map for structured `replyTo` previews (including merged image gallery entry IDs)
    val entryById = remember(chatState.normalizedItems) {
        buildMap<String, NormalizedChatItem> {
            for (item in chatState.normalizedItems) {
                put(item.entryId, item)
                if (item is NormalizedChatItem.MessageBubble) {
                    for (mid in item.mergedEntryIds) {
                        put(mid, item)
                    }
                }
            }
        }
    }

    // Build a fresh conversation-wide image gallery hydrated from in-memory and disk caches
    fun buildConversationGallery(): List<MediaLightboxItem> = buildList {
        val latestItems = repository.chatState.value.normalizedItems
        latestItems.forEach { item ->
            when (item) {
                is NormalizedChatItem.MessageBubble -> item.attachments
                    .filter { isImageAttachment(it) }
                    .forEachIndexed { imgIdx, ref ->
                        val peeked = peekResolvedAttachmentImageSource(ref, agentId, context)
                        add(
                            MediaLightboxItem(
                                source = peeked?.first.orEmpty(),
                                name = ref.resolvedName,
                                caption = ref.caption,
                                mimeType = ref.resolvedMime ?: "image/png",
                                headers = peeked?.second ?: emptyMap(),
                                attachmentKey = makeAttachmentLightboxKey(ref.sourceEntryId ?: item.entryId, ref, imgIdx),
                                rawPath = ref.resolvedPath,
                                lazyResolver = {
                                    resolveAttachmentImageSource(ref, agentId, repository, context = context)
                                        ?: resolveAttachmentImageSource(ref, agentId, repository, forceRpcFallback = true, context = context)
                                },
                                fallbackResolver = {
                                    markImageStreamUnsupported(repository)
                                    evictResolvedAttachmentImageSource(agentId, ref)
                                    resolveAttachmentImageSource(ref, agentId, repository, forceRpcFallback = true, context = context)
                                }
                            )
                        )
                    }
                is NormalizedChatItem.UserAttachmentTile -> {
                    val refs = if (item.attachments.isNotEmpty()) {
                        item.attachments
                    } else {
                        listOf(
                            AttachmentRef(
                                path = item.filePath,
                                fileName = item.fileName,
                                mimeType = item.mimeType
                            )
                        )
                    }
                    refs.filter { isImageAttachment(it) }
                        .forEachIndexed { imgIdx, ref ->
                            val peeked = peekResolvedAttachmentImageSource(ref, agentId, context)
                            add(
                                MediaLightboxItem(
                                    source = peeked?.first.orEmpty(),
                                    name = ref.resolvedName,
                                    caption = ref.caption,
                                    mimeType = ref.resolvedMime ?: "image/png",
                                    headers = peeked?.second ?: emptyMap(),
                                    attachmentKey = makeAttachmentLightboxKey(ref.sourceEntryId ?: item.entryId, ref, imgIdx),
                                    rawPath = ref.resolvedPath,
                                    lazyResolver = {
                                        resolveAttachmentImageSource(ref, agentId, repository, context = context)
                                            ?: resolveAttachmentImageSource(ref, agentId, repository, forceRpcFallback = true, context = context)
                                    },
                                    fallbackResolver = {
                                        markImageStreamUnsupported(repository)
                                        evictResolvedAttachmentImageSource(agentId, ref)
                                        resolveAttachmentImageSource(ref, agentId, repository, forceRpcFallback = true, context = context)
                                    }
                                )
                            )
                        }
                }
                else -> Unit
            }
        }
    }

    fun openGalleryAtSource(src: String) {
        val freshGallery = buildConversationGallery()
        val idx = freshGallery.indexOfFirst {
            (src.isNotBlank() && it.source == src) || (src.isNotBlank() && it.rawPath == src)
        }
        if (idx >= 0) {
            val merged = freshGallery.toMutableList()
            if (isDirectlyLoadableMediaSource(src) && !isDirectlyLoadableMediaSource(merged[idx].source)) {
                merged[idx] = merged[idx].copy(source = src)
            }
            lightboxTarget = merged to idx
        } else {
            val resolvedName = src.substringAfterLast('/').substringBefore('?')
                .takeIf { it.isNotBlank() && !src.startsWith("data:", ignoreCase = true) }
                ?: "image.png"
            lightboxTarget = listOf(MediaLightboxItem(source = src, name = resolvedName)) to 0
        }
    }

    fun openGalleryFromItems(galleryItems: List<MediaLightboxItem>, localIdx: Int) {
        if (galleryItems.isEmpty()) return
        val freshGallery = buildConversationGallery()
        lightboxTarget = mergeGalleryItemsIntoConversation(freshGallery, galleryItems, localIdx)
    }

    // Failed outbox summary for sticky FailedSendsBanner
    val failedSendsSummary = remember(chatState.normalizedItems) {
        val failed = chatState.normalizedItems
            .filterIsInstance<NormalizedChatItem.MessageBubble>()
            .filter { it.localStatus == "failed" }
        if (failed.isEmpty()) null
        else FailedSendsSummary(
            count = failed.size,
            firstEntryId = failed.first().entryId,
            firstError = failed.first().localError
        )
    }

    // Active group members currently running/composing for multi-Bot typing attribution
    val activeGroupMembers = remember(agent.isGroup, agent.memberIds, homeState.agents) {
        if (!agent.isGroup) emptyList()
        else agent.memberIds.mapNotNull { id ->
            homeState.agents.find { it.id == id && (it.isRunning || it.isComposingMessage) }
        }
    }

    // Build chronological rows with 5-min Timestamp separators, queued & NEW dividers, approval stacks, and run-grouping
    val displayRowsReversed = remember(
        agentId,
        chatState.agentId,
        chatState.normalizedItems,
        chatState.initialLastViewedAt,
        chatState.windowReachesBoundary,
        chatState.nextBeforeSeq,
        chatState.unreadAnchorEntryId,
        isZh,
        timeZone,
        agent.isGroup,
        homeState.streamingReplies
    ) {
        if (chatState.agentId != agentId) return@remember emptyList()
        val chronological = mutableListOf<ChatRowModel>()
        var lastTs = 0L
        var lastDayKey = -1L
        var lastAuthorId: String? = null
        var insertedNewDivider = false
        var insertedQueuedDivider = false
        val items = if (homeState.streamingReplies) {
            chatState.normalizedItems
        } else {
            chatState.normalizedItems.filterNot { item ->
                item is NormalizedChatItem.MessageBubble && !item.isUser && item.isStreaming
            }
        }
        var idx = 0
        val cal = Calendar.getInstance()
        val cachedNowDate = TimeFormatter.currentDate(timeZone)

        while (idx < items.size) {
            val item = items[idx]
            // Suppress ToolGroup pills & raw JSON from chat transcript; retain ONLY CUA screenshot media items
            if (item is NormalizedChatItem.ToolGroup && TranscriptNormalizer.extractCuaScreenshots(item).isEmpty()) {
                idx++
                continue
            }

            val ts = item.timestampMs
            var separatedByHeader = false
            if (ts > 0L) {
                cal.timeInMillis = ts
                val dayKey = cal.get(Calendar.YEAR) * 1000L + cal.get(Calendar.DAY_OF_YEAR)
                if (dayKey != lastDayKey || (lastTs > 0L && ts - lastTs > MESSAGE_GROUP_WINDOW_MS)) {
                    chronological.add(
                        ChatRowModel.TimestampHeader(
                            key = "ts_${ChatTranscriptLayoutRules.stableTranscriptRowKey(item)}",
                            label = TimeFormatter.formatSeparatorTimestamp(ts, isZh, timeZone, nowDateOverride = cachedNowDate)
                        )
                    )
                    lastDayKey = dayKey
                    separatedByHeader = true
                }
                lastTs = ts
            }

            if (ChatTranscriptLayoutRules.shouldInsertNewDividerBeforeItem(
                    item = item,
                    unreadAnchorEntryId = chatState.unreadAnchorEntryId,
                    initialLastViewedAt = chatState.initialLastViewedAt,
                    windowReachesBoundary = chatState.windowReachesBoundary || chatState.nextBeforeSeq == null,
                    alreadyInserted = insertedNewDivider
                )
            ) {
                chronological.add(ChatRowModel.NewUnreadDivider())
                insertedNewDivider = true
                separatedByHeader = true
            }

            if (!insertedQueuedDivider && ChatTranscriptLayoutRules.isQueuedOutboxItem(item)) {
                chronological.add(ChatRowModel.QueuedDivider())
                insertedQueuedDivider = true
                separatedByHeader = true
            }

            // Group consecutive pending ApprovalCard runs into ApprovalStackRow
            if (item is NormalizedChatItem.ApprovalCard && item.status.equals("pending", ignoreCase = true)) {
                val run = mutableListOf(item)
                var j = idx + 1
                while (j < items.size) {
                    val nextItem = items[j]
                    if (nextItem is NormalizedChatItem.ApprovalCard && nextItem.status.equals("pending", ignoreCase = true)) {
                        run.add(nextItem)
                        j++
                    } else {
                        break
                    }
                }
                if (run.size >= 2) {
                    lastAuthorId = null
                    chronological.add(
                        ChatRowModel.ApprovalStackRow(
                            key = "appr_stack_${run.first().entryId}",
                            items = run
                        )
                    )
                    idx = j
                    continue
                }
            }

            val bubble = item as? NormalizedChatItem.MessageBubble
            if (bubble != null && TranscriptNormalizer.shouldDropHiddenOutboundBubble(bubble)) {
                idx++
                continue
            }
            val peerComm = bubble?.let { TranscriptNormalizer.resolveVisiblePeerComm(it) }
            if (peerComm != null) {
                val (isFrom, peerRef, peerNameRaw) = peerComm
                val peerBot = homeState.agents.find { it.id == peerRef.id || (!peerNameRaw.isNullOrBlank() && it.name == peerNameRaw) }
                val peerName = peerNameRaw?.takeIf { it.isNotBlank() } ?: peerBot?.name ?: peerRef.id
                val commPeer = AgentCommPeer(
                    isFrom = isFrom,
                    peerId = peerRef.id,
                    peerAgent = peerBot,
                    peerName = peerName
                )
                val prevCommRow = if (!separatedByHeader) chronological.lastOrNull() as? ChatRowModel.AgentCommRow else null
                if (prevCommRow != null) {
                    val mergedPeers = if (prevCommRow.peers.any { it.peerId == commPeer.peerId && it.isFrom == commPeer.isFrom }) {
                        prevCommRow.peers
                    } else {
                        prevCommRow.peers + commPeer
                    }
                    chronological[chronological.lastIndex] = prevCommRow.copy(
                        peers = mergedPeers,
                        messageCount = prevCommRow.messageCount + 1
                    )
                } else {
                    chronological.add(
                        ChatRowModel.AgentCommRow(
                            key = "comm_${ChatTranscriptLayoutRules.stableTranscriptRowKey(item)}",
                            peers = listOf(commPeer),
                            messageCount = 1,
                            primaryPeerId = peerRef.id,
                            primaryPeerName = peerName,
                            timestampMs = item.timestampMs
                        )
                    )
                }
                idx++
                continue
            }

            val authorKey = bubble?.takeIf { !it.isUser }?.let { b ->
                b.author?.id?.takeIf { it.isNotBlank() }
                    ?: b.fromAgent?.id?.takeIf { it.isNotBlank() }
                    ?: b.senderName?.takeIf { it.isNotBlank() }
            }
            val prevRow = if (!separatedByHeader) chronological.lastOrNull() as? ChatRowModel.EntryRow else null
            val prevBubble = prevRow?.item as? NormalizedChatItem.MessageBubble
            val sameRunAsPrev = if (bubble != null && prevBubble != null && bubble.isUser == prevBubble.isUser) {
                val withinWindow = bubble.timestampMs <= 0L || prevBubble.timestampMs <= 0L ||
                    (bubble.timestampMs - prevBubble.timestampMs) in 0L..MESSAGE_GROUP_WINDOW_MS
                val sameSender = bubble.isUser || run {
                    val prevKey = prevBubble.author?.id?.takeIf { it.isNotBlank() }
                        ?: prevBubble.fromAgent?.id?.takeIf { it.isNotBlank() }
                        ?: prevBubble.senderName?.takeIf { it.isNotBlank() }
                    prevKey == authorKey
                }
                withinWindow && sameSender
            } else {
                false
            }
            val showAuthor = agent.isGroup && bubble != null && !bubble.isUser && authorKey != null && !sameRunAsPrev
            lastAuthorId = if (bubble != null && !bubble.isUser) authorKey else null
            if (sameRunAsPrev && prevRow != null) {
                chronological[chronological.lastIndex] = prevRow.copy(isSameRunAsNext = true)
            }

            chronological.add(
                ChatRowModel.EntryRow(
                    item = item,
                    showGroupAuthor = showAuthor,
                    isSameRunAsPrev = sameRunAsPrev,
                    isSameRunAsNext = false,
                    attributionPeersOverride = null,
                    suppressAttribution = false
                )
            )
            idx++
        }
        ChatTranscriptLayoutRules.ensureUniqueRowKeys(chronological).asReversed()
    }

    val lazyDividerIdx = remember(displayRowsReversed) {
        resolveLazyUnreadDividerIndex(displayRowsReversed)
    }
    val shouldMaskTranscript = shouldMaskTranscriptForInitialScroll(
        expectsUnreadAnchorOnEntry = expectsUnreadAnchorOnEntry,
        initialScrollSettled = initialScrollSettled,
        isBackSwipePreview = isBackSwipePreview,
        hasShownNonEmptyTranscript = hasShownNonEmptyTranscript,
        displayRowsCount = displayRowsReversed.size,
        lazyDividerIdx = lazyDividerIdx
    )
    val effectiveTranscriptAlpha = if (shouldMaskTranscript) 0f else 1f
    LaunchedEffect(agentId, displayRowsReversed.isNotEmpty(), shouldMaskTranscript) {
        if (displayRowsReversed.isNotEmpty() && !shouldMaskTranscript) {
            hasShownNonEmptyTranscript = true
        }
    }
    LaunchedEffect(agentId, shouldMaskTranscript) {
        if (shouldMaskTranscript) {
            delay(180L)
            initialScrollSettled = true
        }
    }

    val rowsState = rememberUpdatedState(displayRowsReversed)
    var consumedJumpToken by rememberSaveable(agentId) { mutableStateOf<String?>(null) }
    suspend fun jumpToEntry(
        entryId: String,
        pulseHighlight: Boolean = true,
        allowLoadOlder: Boolean = true
    ): Boolean {
        var attempts = 0
        while (true) {
            val idx = rowsState.value.indexOfFirst { row ->
                (row is ChatRowModel.EntryRow && (
                    row.item.entryId == entryId ||
                        (row.item is NormalizedChatItem.MessageBubble && entryId in row.item.mergedEntryIds) ||
                        (row.item is NormalizedChatItem.ToolGroup && row.item.items.any { it.entryId == entryId })
                    )) ||
                    (row is ChatRowModel.ApprovalStackRow && row.items.any { it.entryId == entryId })
            }
            if (idx >= 0) {
                val lazyIdx = resolveLazyEntryIndex(idx)
                val layoutInfo = listState.layoutInfo
                val viewportH = layoutInfo.viewportSize.height
                val existingItemSize = layoutInfo.visibleItemsInfo.firstOrNull { it.index == lazyIdx }?.size
                    ?: layoutInfo.visibleItemsInfo.takeIf { it.isNotEmpty() }?.map { it.size }?.average()?.toInt()
                    ?: 0
                val centerOffset = computeCenteredJumpScrollOffset(viewportH, existingItemSize)
                listState.animateScrollToItem(lazyIdx, centerOffset)
                // Re-center once exact measured height of item lazyIdx is known if off by >24px
                val measuredItem = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.index == lazyIdx }
                if (measuredItem != null && viewportH > 0) {
                    val exactOffset = computeCenteredJumpScrollOffset(viewportH, measuredItem.size)
                    if (kotlin.math.abs(exactOffset - centerOffset) > 24) {
                        listState.animateScrollToItem(lazyIdx, exactOffset)
                    }
                }
                RokBotHaptics.tick(hostView)
                if (pulseHighlight) {
                    highlightEntryId = entryId
                    delay(1800L)
                    if (highlightEntryId == entryId) highlightEntryId = null
                }
                return true
            }
            if (!allowLoadOlder) return false
            if (repository.chatState.value.nextBeforeSeq == null || attempts >= 20) {
                Toast.makeText(context, trZh(isZh, "未在已加载的记录中找到该消息", "Message not found in loaded history"), Toast.LENGTH_SHORT).show()
                return false
            }
            attempts++
            val loaded = repository.loadOlderMessages()
            if (!loaded) {
                Toast.makeText(context, trZh(isZh, "加载更早记录失败，请稍后重试", "Failed to load older history"), Toast.LENGTH_SHORT).show()
                return false
            }
            delay(120L)
        }
    }

    // Consume pending search-jump from nav route / savedState (jumpEntryId + jumpToken)
    LaunchedEffect(
        agentId,
        chatState.agentId,
        chatState.isLoadingInitial,
        openChatFinished,
        initialJumpEntryId,
        initialJumpToken,
        isBackSwipePreview
    ) {
        if (isBackSwipePreview) return@LaunchedEffect
        val jumpEntry = initialJumpEntryId?.takeIf { it.isNotBlank() } ?: return@LaunchedEffect
        val effectiveToken = initialJumpToken?.takeIf { it.isNotBlank() } ?: jumpEntry
        if (!shouldConsumeNavJump(jumpEntry, effectiveToken, consumedJumpToken)) return@LaunchedEffect
        if (chatState.agentId == agentId && !chatState.isLoadingInitial) {
            val alreadyInLoadedRows = rowsState.value.any { row ->
                row is ChatRowModel.EntryRow && (
                    row.item.entryId == jumpEntry ||
                        (row.item is NormalizedChatItem.MessageBubble && jumpEntry in row.item.mergedEntryIds) ||
                        (row.item is NormalizedChatItem.ToolGroup && row.item.items.any { it.entryId == jumpEntry })
                    )
            }
            if (alreadyInLoadedRows || openChatFinished) {
                consumedJumpToken = effectiveToken
                onConsumeJump(effectiveToken)
                jumpToEntry(jumpEntry)
            }
        }
    }

    // Debounced Find Bar search query handler (250ms, cancellable)
    fun onFindQueryChanged(nextQuery: String) {
        findQuery = nextQuery
        findCurrentIdx = 0
        findJob?.cancel()
        val trimmed = nextQuery.trim()
        if (trimmed.isEmpty()) {
            findRemoteHits = emptyList()
            findIsSearchingOlder = false
            return
        }
        findJob = scope.launch {
            delay(250L)
            findIsSearchingOlder = true
            try {
                val res = repository.api.searchConversation(agentId, trimmed, limit = 50)
                if (findQuery.trim() == trimmed) {
                    findRemoteHits = res.resolvedMatches
                    val allNow = buildChatFindMatches(trimmed, repository.chatState.value.normalizedItems, res.resolvedMatches)
                    allNow.firstOrNull()?.let { first -> jumpToEntry(first.entryId, pulseHighlight = false) }
                }
            } catch (e: Throwable) {
                if (e is CancellationException) throw e
            } finally {
                if (findQuery.trim() == trimmed) {
                    findIsSearchingOlder = false
                }
            }
        }
    }

    fun stepFindMatch(delta: Int) {
        if (findMatches.isEmpty()) return
        val next = ((findCurrentIdx + delta) % findMatches.size + findMatches.size) % findMatches.size
        findCurrentIdx = next
        val target = findMatches[next]
        scope.launch { jumpToEntry(target.entryId, pulseHighlight = false) }
    }

    fun cancelAllTypingAssistRequests(clearUi: Boolean) {
        completionSeq.incrementAndGet()
        typingSuggestionSeq.incrementAndGet()
        completionJob?.cancel()
        typingSuggestionJob?.cancel()
        repository.api.cancelInlineCompletion()
        repository.api.cancelTypingSuggestions()
        isTypingSuggestionsLoading = false
        if (clearUi) {
            inlineCompletion = ""
            activeCompletionFull = null
            typingSuggestionsState = null
        }
    }

    fun scheduleInlineCompletionForValue(next: TextFieldValue, skipPrefixSlice: Boolean = false) {
        if (editingState != null || next.composition != null) {
            completionSeq.incrementAndGet()
            completionJob?.cancel()
            repository.api.cancelInlineCompletion()
            inlineCompletion = ""
            activeCompletionFull = null
            return
        }
        val caretAtEnd = next.selection.collapsed && next.selection.end == next.text.length
        if (!caretAtEnd) {
            completionSeq.incrementAndGet()
            completionJob?.cancel()
            repository.api.cancelInlineCompletion()
            inlineCompletion = ""
            activeCompletionFull = null
            return
        }
        val prevFull = activeCompletionFull
        if (!skipPrefixSlice &&
            prevFull != null &&
            next.text.isNotEmpty() &&
            prevFull.startsWith(next.text) &&
            next.text.length < prevFull.length
        ) {
            inlineCompletion = prevFull.substring(next.text.length)
            return
        }

        completionSeq.incrementAndGet()
        completionJob?.cancel()
        repository.api.cancelInlineCompletion()
        inlineCompletion = ""
        activeCompletionFull = null

        val allowed = isInlineCompletionAllowed(
            value = next,
            completionEnabled = homeState.suggestionSettings.enabled && homeState.suggestionSettings.completionEnabled,
            hasHistory = true,
            recentSentTexts = recentSentTexts
        )
        if (!allowed ||
            next.text == acceptedCompletionFull ||
            next.text == dismissedCompletionDraft ||
            next.text == filledSuggestionDraft
        ) {
            return
        }

        val targetAgentId = agentId
        val targetEpoch = accountSwitchEpoch
        val targetLastId = stableLastDialogueId
        val cacheKey = "$targetEpoch|$targetAgentId:$targetLastId\u0000${next.text}"
        val cached = completionLru[cacheKey]
        if (cached != null) {
            if (cached.isNotEmpty()) {
                inlineCompletion = cached
                activeCompletionFull = next.text + cached
            }
            return
        }

        val reqSeq = completionSeq.incrementAndGet()
        val locale = if (Localize.isChinese(context)) "zh" else "en"
        completionJob = scope.launch {
            delay(350L)
            if (!shouldApplyAsyncCompletionResponse(
                    requestSeq = reqSeq,
                    currentSeq = completionSeq.get(),
                    targetAgentId = targetAgentId,
                    activeAgentId = latestAgentId,
                    targetEpoch = targetEpoch,
                    currentEpoch = latestEpoch,
                    targetDraft = next.text,
                    currentValue = latestTextValue,
                    isEditing = latestEditingState != null,
                    isDictating = false,
                    responseText = ""
                )
            ) {
                return@launch
            }
            runCatching { repository.api.fetchInlineCompletion(targetAgentId, next.text, locale) }
                .onSuccess { res ->
                    if (!shouldApplyAsyncCompletionResponse(
                            requestSeq = reqSeq,
                            currentSeq = completionSeq.get(),
                            targetAgentId = targetAgentId,
                            activeAgentId = latestAgentId,
                            targetEpoch = targetEpoch,
                            currentEpoch = latestEpoch,
                            targetDraft = next.text,
                            currentValue = latestTextValue,
                            isEditing = latestEditingState != null,
                            isDictating = false,
                            responseText = res.text
                        )
                    ) {
                        return@onSuccess
                    }
                    val safe = if (res.enabled) sanitizeGhostCompletion(next.text, res.completion) else ""
                    if (isCompletionCacheable(res) && safe.isNotEmpty()) {
                        completionLru[cacheKey] = safe
                        inlineCompletion = safe
                        activeCompletionFull = next.text + safe
                    }
                }
        }
    }

    fun scheduleTypingSuggestionsForValue(
        next: TextFieldValue,
        forceRefresh: Boolean = false,
        excludeSuggestions: List<String> = emptyList()
    ) {
        val allowed = isTypingSuggestionsAllowed(
            value = next,
            enabled = homeState.suggestionSettings.enabled,
            aiEnabled = homeState.suggestionSettings.aiEnabled,
            isEditing = editingState != null,
            isDictating = false,
            recentSentTexts = recentSentTexts
        )
        if (!allowed) {
            typingSuggestionSeq.incrementAndGet()
            typingSuggestionJob?.cancel()
            repository.api.cancelTypingSuggestions()
            isTypingSuggestionsLoading = false
            typingSuggestionsState = null
            return
        }
        if (!forceRefresh &&
            (next.text == acceptedCompletionFull ||
                next.text == filledSuggestionDraft ||
                next.text == dismissedTypingDraft)
        ) {
            isTypingSuggestionsLoading = false
            return
        }

        val targetAgentId = agentId
        val targetEpoch = accountSwitchEpoch
        val targetTurnKey = stableTurnKey
        val targetLastId = stableLastDialogueId
        val quotes = quoteState?.let { listOf(it.entryId to it.excerpt) } ?: emptyList()
        val locale = if (Localize.isChinese(context)) "zh" else "en"
        val cacheKey = "$targetEpoch|$targetAgentId|$targetTurnKey|$locale\u0000${next.text}"

        if (!forceRefresh) {
            val cached = typingSuggestionLru[cacheKey]
            if (cached != null) {
                typingSuggestionSeq.incrementAndGet()
                typingSuggestionJob?.cancel()
                repository.api.cancelTypingSuggestions()
                isTypingSuggestionsLoading = false
                typingSuggestionsState = cached
                return
            }
        }

        val reqSeq = typingSuggestionSeq.incrementAndGet()
        typingSuggestionJob?.cancel()
        repository.api.cancelTypingSuggestions()
        isTypingSuggestionsLoading = true
        typingSuggestionJob = scope.launch {
            if (!forceRefresh) {
                delay(350L)
            }
            if (!shouldApplyAsyncTypingSuggestionsResponse(
                    requestSeq = reqSeq,
                    currentSeq = typingSuggestionSeq.get(),
                    targetAgentId = targetAgentId,
                    activeAgentId = latestAgentId,
                    targetEpoch = targetEpoch,
                    currentEpoch = latestEpoch,
                    targetDraft = next.text,
                    targetTurnKey = targetTurnKey,
                    currentTurnKey = latestTurnKey,
                    currentValue = latestTextValue,
                    isEditing = latestEditingState != null,
                    isDictating = false,
                    responseAgentId = null,
                    responseDraft = null
                )
            ) {
                if (reqSeq == typingSuggestionSeq.get()) isTypingSuggestionsLoading = false
                return@launch
            }
            runCatching {
                repository.api.fetchTypingSuggestions(
                    agentId = targetAgentId,
                    draft = next.text,
                    lastEntryId = targetLastId.ifBlank { null },
                    locale = locale,
                    quotes = quotes,
                    refresh = forceRefresh,
                    excludeSuggestions = excludeSuggestions
                )
            }.onSuccess { res ->
                if (!shouldApplyAsyncTypingSuggestionsResponse(
                        requestSeq = reqSeq,
                        currentSeq = typingSuggestionSeq.get(),
                        targetAgentId = targetAgentId,
                        activeAgentId = latestAgentId,
                        targetEpoch = targetEpoch,
                        currentEpoch = latestEpoch,
                        targetDraft = next.text,
                        targetTurnKey = targetTurnKey,
                        currentTurnKey = latestTurnKey,
                        currentValue = latestTextValue,
                        isEditing = latestEditingState != null,
                        isDictating = false,
                        responseAgentId = res.agentId,
                        responseDraft = res.draft
                    )
                ) {
                    return@onSuccess
                }
                isTypingSuggestionsLoading = false
                if (isTypingSuggestionsCacheable(res)) {
                    typingSuggestionLru[cacheKey] = res
                }
                typingSuggestionsState = res
            }.onFailure {
                if (reqSeq == typingSuggestionSeq.get() &&
                    targetAgentId == latestAgentId &&
                    targetEpoch == latestEpoch
                ) {
                    isTypingSuggestionsLoading = false
                    typingSuggestionsState = null
                }
            }
        }
    }

    // Inline completion + real-time typing AI suggestions handler with IME composition-end, caret, debounce & stale guards
    fun onComposerTextChanged(next: TextFieldValue) {
        val prev = textValue
        val transition = evaluateTypingAssistTransition(prev, next)
        textValue = next

        if (transition.isComposingNow) {
            if (transition.textChanged) triggerDraftSave()
            cancelAllTypingAssistRequests(clearUi = true)
            inlineCompletion = ""
            activeCompletionFull = null
            return
        }
        if (!transition.shouldEvaluateTyping) {
            return
        }

        if (transition.textChanged) {
            triggerDraftSave()
            if (dismissedCompletionDraft != null && next.text != dismissedCompletionDraft) {
                dismissedCompletionDraft = null
            }
            if (acceptedCompletionFull != null && next.text != acceptedCompletionFull) {
                acceptedCompletionFull = null
            }
            if (dismissedTypingDraft != null && next.text != dismissedTypingDraft) {
                dismissedTypingDraft = null
            }
            if (filledSuggestionDraft != null && next.text != filledSuggestionDraft) {
                filledSuggestionDraft = null
            }
        }

        if (editingState != null) {
            cancelAllTypingAssistRequests(clearUi = true)
            return
        }

        val caretAtEnd = next.selection.collapsed && next.selection.end == next.text.length
        if (transition.textChanged || transition.compositionJustEnded || !caretAtEnd || inlineCompletion.isEmpty()) {
            scheduleInlineCompletionForValue(next, skipPrefixSlice = transition.compositionJustEnded)
        }
        if (transition.textChanged || transition.compositionJustEnded || !next.selection.collapsed || typingSuggestionsState == null) {
            scheduleTypingSuggestionsForValue(next)
        }
    }

    // Refresh typing suggestions only when the stable visible dialogue snapshot or quote changes (never on streaming/tool chatter)
    LaunchedEffect(agentId, accountSwitchEpoch, stableTurnKey, isBackSwipePreview) {
        if (isBackSwipePreview) return@LaunchedEffect
        val cur = latestTextValue
        if (latestComposerFocused && cur.text.isNotBlank() && cur.composition == null) {
            scheduleInlineCompletionForValue(cur, skipPrefixSlice = true)
            scheduleTypingSuggestionsForValue(cur)
        }
    }

    // Upgrade only saturated/error fallback drafts once a main turn settles (skip if AI candidates already loaded)
    var prevSuggestionsBusy by remember(agentId, accountSwitchEpoch) { mutableStateOf(suggestionsBusy) }
    LaunchedEffect(agentId, accountSwitchEpoch, suggestionsBusy, isBackSwipePreview) {
        val wasBusy = prevSuggestionsBusy
        prevSuggestionsBusy = suggestionsBusy
        if (isBackSwipePreview || !wasBusy || suggestionsBusy) return@LaunchedEffect
        val cur = latestTextValue
        if (latestComposerFocused &&
            cur.text.isNotBlank() &&
            cur.composition == null &&
            shouldRefreshTypingOnSettle(typingSuggestionsState, inlineCompletion.isEmpty())
        ) {
            if (inlineCompletion.isEmpty()) {
                scheduleInlineCompletionForValue(cur, skipPrefixSlice = true)
            }
            if (typingSuggestionsState == null ||
                typingSuggestionsState?.source in setOf("busy", "saturated", "model-error", "model-unavailable")
            ) {
                scheduleTypingSuggestionsForValue(cur)
            }
        }
    }

    fun sendTextAndAttachments(rawText: String, sentAtts: List<DraftAttachment>, replyToEntryId: String?) {
        val trimmed = rawText.trim()
        if (trimmed.isEmpty() && sentAtts.isEmpty()) return

        // Handle local slash commands cleanly
        if (sentAtts.isEmpty() && replyToEntryId == null) {
            when (trimmed.lowercase(Locale.US)) {
                "/search" -> {
                    showFindBar = true
                    return
                }
                "/fresh" -> {
                    showStartFreshConfirm = true
                    return
                }
                "/computer" -> {
                    NativeActivityLauncher.launchComputerViewer(context, agentId, agent.name)
                    return
                }
                "/call" -> {
                    if (!agent.isGroup) {
                        openVoiceCall()
                    }
                    return
                }
                "/compact" -> {
                    scope.launch {
                        runCatching { repository.api.compactContext(agentId) }
                            .onSuccess {
                                Toast.makeText(context, trZh(isZh, "已压缩上下文", "Context compacted"), Toast.LENGTH_SHORT).show()
                            }
                            .onFailure { err ->
                                Toast.makeText(context, err.message ?: trZh(isZh, "压缩失败", "Compaction failed"), Toast.LENGTH_SHORT).show()
                            }
                    }
                    return
                }
            }
            val cmdToken = trimmed.substringBefore(' ').lowercase(Locale.US)
            val pluginCmd = homeState.pluginRuntime?.slashCommands?.firstOrNull {
                it.command.equals(cmdToken, ignoreCase = true)
            }
            if (pluginCmd != null) {
                if (!pluginCmd.insertText.isNullOrBlank()) {
                    insertTextIntoComposer(pluginCmd.insertText)
                    return
                }
                val actionId = pluginCmd.actionId
                if (!actionId.isNullOrBlank()) {
                    val argText = trimmed.substringAfter(' ', "").trim()
                    scope.launch {
                        val payload = if (argText.isNotEmpty()) {
                            kotlinx.serialization.json.buildJsonObject {
                                put("text", kotlinx.serialization.json.JsonPrimitive(argText))
                            }
                        } else null
                        runCatching {
                            repository.api.executePluginAction(
                                pluginId = pluginCmd.pluginId,
                                actionId = actionId,
                                agentId = agentId,
                                payload = payload
                            )
                        }.onSuccess { res ->
                            res.toast?.resolve(isZh)?.takeIf { it.isNotBlank() }?.let { msg ->
                                Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                            }
                            if (!res.insertText.isNullOrBlank()) {
                                insertTextIntoComposer(res.insertText)
                            }
                            if (res.widget != null) {
                                activePluginSlashSheet = Triple(
                                    pluginCmd.pluginId,
                                    pluginCmd.title.resolve(isZh).ifBlank { pluginCmd.command },
                                    res.widget
                                )
                            }
                            repository.refreshPluginRuntime(agentId)
                        }.onFailure { err ->
                            Toast.makeText(context, err.message ?: trZh(isZh, "插件命令失败", "Plugin command failed"), Toast.LENGTH_SHORT).show()
                        }
                    }
                    return
                }
            }
        }

        if (trimmed.isNotEmpty()) {
            val now = System.currentTimeMillis()
            recentSentMap.entries.removeAll { now - it.value > RECENT_SENT_TTL_MS }
            recentSentMap[trimmed] = now
        }
        // Force PINNED_BOTTOM immediately on user send and show bottom-left living bot at 0ms
        scrollModeState.value = ChatScrollMode.PINNED_BOTTOM
        unviewedArrivalIds.clear()
        if (!isVoiceSheetOpenHere) {
            optimisticBaselineCount = chatState.normalizedItems.size
            optimisticPendingSinceMs = System.currentTimeMillis()
        }
        if (isVoiceSheetOpenHere && sentAtts.isEmpty()) {
            scope.launch {
                val sentOverVoice = (voiceCallController?.isCallActiveFor(agentId) == true && voiceCallController.sendTextTurn(trimmed)) ||
                    (voiceTurnSender?.invoke(trimmed) == true)
                if (!sentOverVoice) {
                    repository.launchSendMessage(
                        agentId = agentId,
                        promptText = trimmed,
                        attachments = sentAtts,
                        replyTo = replyToEntryId,
                        onOptimisticInserted = {
                            scope.launch {
                                if (listState.firstVisibleItemIndex != 0 || listState.firstVisibleItemScrollOffset != 0) {
                                    listState.scrollToItem(0, 0)
                                }
                            }
                        }
                    )
                } else if (listState.firstVisibleItemIndex != 0 || listState.firstVisibleItemScrollOffset != 0) {
                    listState.scrollToItem(0, 0)
                }
            }
        } else {
            repository.launchSendMessage(
                agentId = agentId,
                promptText = trimmed,
                attachments = sentAtts,
                replyTo = replyToEntryId,
                onOptimisticInserted = {
                    scope.launch {
                        if (listState.firstVisibleItemIndex != 0 || listState.firstVisibleItemScrollOffset != 0) {
                            listState.scrollToItem(0, 0)
                        }
                    }
                }
            )
        }
    }

    LaunchedEffect(ttsState, ttsPlayer) {
        while (ttsState == "playing") {
            val mp = ttsPlayer
            if (mp != null) {
                val rawDur = runCatching { mp.duration }.getOrDefault(-1L)
                val dur = if (rawDur > 0L) rawDur else ttsFallbackDurationMs
                val pos = runCatching { mp.currentPosition }.getOrDefault(0L)
                if (dur > 0L) {
                    ttsProgress = (pos.toFloat() / dur.toFloat()).coerceIn(0f, 1f)
                }
            }
            delay(250L)
        }
    }

    fun stopTts() {
        ttsJob?.cancel()
        ttsJob = null
        runCatching { ttsPlayer?.stop() }
        runCatching { ttsPlayer?.release() }
        ttsPlayer = null
        runCatching { ttsTempFile?.delete() }
        ttsTempFile = null
        ttsFallbackDurationMs = 0L
        ttsState = null
        ttsProgress = 0f
    }

    DisposableEffect(agentId) {
        onDispose { stopTts() }
    }

    fun pauseOrResumeTts() {
        val mp = ttsPlayer ?: return
        runCatching {
            if (mp.isPlaying) {
                mp.pause()
                ttsState = "paused"
            } else {
                mp.play()
                ttsState = "playing"
            }
        }
    }

    fun readAloud(txt: String) {
        if (txt.isBlank()) return
        stopTts()
        ttsState = "loading"
        ttsProgress = 0f
        ttsFallbackDurationMs = estimateSpokenDurationMs(txt)
        ttsJob = scope.launch {
            var localTempFile: File? = null
            var createdPlayer: ExoPlayer? = null
            runCatching {
                val streamSpec = repository.api.createSpeechStreamSpec(txt, agentId = agentId)
                if (!isActive) throw CancellationException()
                val uriAndHeaders: Pair<Uri, Map<String, String>> = if (streamSpec != null) {
                    Uri.parse(streamSpec.url) to streamSpec.headers
                } else {
                    val (bytes, mime) = repository.api.synthesizeSpeech(txt, agentId = agentId)
                    val ext = if (mime.contains("mpeg", true) || mime.contains("mp3", true)) "mp3" else "wav"
                    val f = withContext(Dispatchers.IO) {
                        File(context.cacheDir, "tts_${System.currentTimeMillis()}.$ext").also { file ->
                            FileOutputStream(file).use { it.write(bytes) }
                        }
                    }
                    localTempFile = f
                    if (!isActive) {
                        runCatching { f.delete() }
                        localTempFile = null
                        throw CancellationException()
                    }
                    Uri.fromFile(f) to emptyMap()
                }
                // ExoPlayer must be instantiated and accessed on the Main thread.
                val player = createStreamingExoPlayer(
                    context = context,
                    uri = uriAndHeaders.first,
                    headers = uriAndHeaders.second,
                    useCache = false
                )
                createdPlayer = player
                if (!isActive) {
                    runCatching { player.release() }
                    runCatching { localTempFile?.delete() }
                    localTempFile = null
                    throw CancellationException()
                }
                val capturedFile = localTempFile
                player.addListener(object : Player.Listener {
                    override fun onIsPlayingChanged(isPlaying: Boolean) {
                        if (ttsPlayer === player && isPlaying) {
                            ttsState = "playing"
                        }
                    }

                    override fun onPlaybackStateChanged(playbackState: Int) {
                        if (playbackState == Player.STATE_READY && ttsPlayer === player && ttsState == "loading") {
                            ttsState = "playing"
                        } else if (playbackState == Player.STATE_ENDED) {
                            runCatching { player.release() }
                            runCatching { capturedFile?.delete() }
                            if (ttsPlayer === player) {
                                ttsPlayer = null
                                ttsTempFile = null
                                ttsFallbackDurationMs = 0L
                                ttsState = null
                                ttsProgress = 0f
                            }
                        }
                    }

                    override fun onPlayerError(error: PlaybackException) {
                        runCatching { player.release() }
                        runCatching { capturedFile?.delete() }
                        if (ttsPlayer === player) {
                            ttsPlayer = null
                            ttsTempFile = null
                            ttsFallbackDurationMs = 0L
                            ttsState = null
                            ttsProgress = 0f
                            RokBotHaptics.reject(hostView)
                            Toast.makeText(
                                context,
                                trZh(isZh, "朗读失败：${error.message ?: "未知错误"}", "Read aloud failed: ${error.message ?: "unknown error"}"),
                                Toast.LENGTH_SHORT
                            ).show()
                        }
                    }
                })
                ttsTempFile = capturedFile
                ttsPlayer = player
                player.playWhenReady = true
                player.play()
            }.onFailure { err ->
                runCatching { createdPlayer?.release() }
                runCatching { localTempFile?.delete() }
                if (err is CancellationException) return@onFailure
                ttsTempFile = null
                ttsFallbackDurationMs = 0L
                ttsState = null
                ttsProgress = 0f
                RokBotHaptics.reject(hostView)
                Toast.makeText(
                    context,
                    trZh(isZh, "朗读失败：${err.message ?: "未知错误"}", "Read aloud failed: ${err.message ?: "unknown error"}"),
                    Toast.LENGTH_SHORT
                ).show()
            }
        }
    }

    fun toggleReaction(entryId: String, emoji: String) {
        if (entryId.startsWith("local-")) return
        EmojiRecentsStore.record(context, emoji)
        scope.launch {
            repository.toggleReaction(agentId, entryId, emoji).onFailure { err ->
                RokBotHaptics.reject(hostView)
                Toast.makeText(
                    context,
                    trZh(isZh, "表情回应失败，已撤销：${err.message ?: ""}", "Reaction failed and was reverted: ${err.message ?: ""}"),
                    Toast.LENGTH_SHORT
                ).show()
            }
        }
    }

    fun retryTurn(anchor: NormalizedChatItem) {
        val items = repository.chatState.value.normalizedItems
        val idx = items.indexOfFirst { it.key == anchor.key }
        val head = if (idx >= 0) items.subList(0, idx + 1) else items
        val prevUser = head.lastOrNull { it is NormalizedChatItem.MessageBubble && it.isUser } as? NormalizedChatItem.MessageBubble
        when {
            prevUser == null || (prevUser.content.isBlank() && prevUser.localStatus != "failed") -> {
                RokBotHaptics.reject(hostView)
                Toast.makeText(context, trZh(isZh, "没有可重试的消息", "Nothing to retry"), Toast.LENGTH_SHORT).show()
            }
            prevUser.localStatus == "failed" -> {
                RokBotHaptics.confirm(hostView)
                scope.launch { repository.retryFailedMessage(prevUser.entryId) }
            }
            else -> {
                RokBotHaptics.confirm(hostView)
                Toast.makeText(context, trZh(isZh, "正在重新生成…", "Regenerating…"), Toast.LENGTH_SHORT).show()
                scope.launch {
                    val regenOk = runCatching {
                        repository.api.regenerateMessage(agentId, anchor.entryId)
                    }.isSuccess
                    if (!regenOk) {
                        repository.sendMessage(agentId, prevUser.content, emptyList())
                    }
                    listState.animateScrollToItem(0)
                }
            }
        }
    }

    fun firstMediaAttachment(item: NormalizedChatItem): AttachmentRef? = when (item) {
        is NormalizedChatItem.MessageBubble -> item.attachments.firstOrNull()
        is NormalizedChatItem.UserAttachmentTile -> AttachmentRef(
            path = item.filePath,
            fileName = item.fileName,
            mimeType = item.mimeType
        )
        else -> null
    }

    suspend fun resolveMediaBytes(ref: AttachmentRef): Pair<ByteArray, String>? = withContext(Dispatchers.IO) {
        runCatching {
            val dUrl = ref.dataUrl
            if (!dUrl.isNullOrBlank() && dUrl.contains("base64,")) {
                val mime = dUrl.substringAfter("data:").substringBefore(";").ifBlank { ref.resolvedMime ?: "image/png" }
                return@runCatching Base64.decode(dUrl.substringAfter("base64,"), Base64.DEFAULT) to mime
            }
            val p = ref.resolvedPath ?: return@runCatching null
            if (p.startsWith("content://")) {
                val uri = Uri.parse(p)
                val mime = context.contentResolver.getType(uri) ?: ref.resolvedMime ?: "application/octet-stream"
                val bytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: return@runCatching null
                return@runCatching bytes to mime
            }
            if (isImageAttachment(ref)) {
                val imgDataUrl = repository.api.readAttachmentImage(p)
                if (imgDataUrl.contains("base64,")) {
                    val mime = imgDataUrl.substringAfter("data:").substringBefore(";").ifBlank { "image/png" }
                    return@runCatching Base64.decode(imgDataUrl.substringAfter("base64,"), Base64.DEFAULT) to mime
                }
            }
            repository.api.readAttachmentBytes(agentId, p)
        }.getOrNull()
    }

    fun isReactable(item: NormalizedChatItem): Boolean =
        when (item) {
            is NormalizedChatItem.MessageBubble -> !item.entryId.startsWith("local-") && item.localStatus == null
            is NormalizedChatItem.UserAttachmentTile -> !item.entryId.startsWith("local-")
            else -> false
        }

    fun canLongPressItem(item: NormalizedChatItem): Boolean {
        if (isReactable(item)) return true
        if (item.isDeletable) return true
        val bubble = item as? NormalizedChatItem.MessageBubble ?: return false
        return !bubble.isUser ||
            bubble.content.isNotBlank() ||
            bubble.attachments.isNotEmpty() ||
            bubble.localStatus == "failed" ||
            (bubble.entryId.startsWith("local-") && (bubble.localStatus == "sending" || bubble.localStatus == "queued"))
    }

    // Priority Back-stack handling
    val actionMenuItem = longPressTarget
    BackHandler(enabled = !isBackSwipePreview && actionMenuItem != null) { longPressTarget = null }
    BackHandler(enabled = !isBackSwipePreview && actionMenuItem == null && showFindBar) {
        showFindBar = false
        findQuery = ""
        findRemoteHits = emptyList()
        keyboardController?.hide()
    }
    BackHandler(enabled = !isBackSwipePreview && actionMenuItem == null && !showFindBar && isMultiSelect) {
        isMultiSelect = false
        selectedIds.clear()
    }
    BackHandler(enabled = !isBackSwipePreview && actionMenuItem == null && !showFindBar && !isMultiSelect && editingState != null) {
        editingState = null
        textValue = TextFieldValue("")
    }
    BackHandler(enabled = !isBackSwipePreview && actionMenuItem == null && !showFindBar && !isMultiSelect && editingState == null && quoteState != null) {
        quoteState = null
        triggerDraftSave()
    }
    BackHandler(enabled = !isBackSwipePreview && actionMenuItem == null && !showFindBar && !isMultiSelect && (showTaskProgressPopover || showActivityPopover)) {
        showTaskProgressPopover = false
        showActivityPopover = false
    }
    BackHandler(
        enabled = !isBackSwipePreview && actionMenuItem == null && !showFindBar && !isMultiSelect && !showTaskProgressPopover && !showActivityPopover &&
            (pendingDeleteIds.isNotEmpty() || showStartFreshConfirm)
    ) {
        if (!deleteInFlight) {
            pendingDeleteIds = emptyList()
            pendingDeletePreview = null
            deleteError = null
        }
        showStartFreshConfirm = false
    }
    BackHandler(
        enabled = !isBackSwipePreview && actionMenuItem == null && !showFindBar && !isMultiSelect && !showTaskProgressPopover && !showActivityPopover &&
            pendingDeleteIds.isEmpty() && !showStartFreshConfirm && localShowVoiceCall && voiceCallController == null
    ) {
        localShowVoiceCall = false
    }

    // Trigger older page load early when approaching top (end of reversed LazyColumn) without recomposing ChatScreen.
    // Do NOT key on isLoadingOlder (mutating it cancels the in-flight load!).
    val latestNextBeforeSeq by rememberUpdatedState(chatState.nextBeforeSeq)
    val latestIsLoadingOlder by rememberUpdatedState(chatState.isLoadingOlder)
    val latestOlderLoadError by rememberUpdatedState(chatState.olderLoadError)
    LaunchedEffect(agentId, listState) {
        var lastAttemptedBeforeSeq: Long? = null
        snapshotFlow {
            val info = listState.layoutInfo
            val total = info.totalItemsCount
            val lastVisible = info.visibleItemsInfo.lastOrNull()?.index ?: 0
            val nearTop = total > 0 && lastVisible >= (total - 15).coerceAtLeast(0)
            OlderPaginationSnapshot(nearTop, latestNextBeforeSeq, latestIsLoadingOlder, latestOlderLoadError)
        }
            .distinctUntilChanged()
            .collect { (nearTop, beforeSeq, loading, loadError) ->
                val step = stepOlderPaginationTrigger(
                    nearTop = nearTop,
                    beforeSeq = beforeSeq,
                    isLoadingOlder = loading,
                    olderLoadError = loadError,
                    lastAttemptedBeforeSeq = lastAttemptedBeforeSeq
                )
                lastAttemptedBeforeSeq = step.nextLastAttemptedBeforeSeq
                if (step.shouldClearError) {
                    repository.clearOlderLoadError()
                }
                if (step.shouldTriggerLoad) {
                    repository.loadOlderMessages()
                }
            }
    }

    val hasStreamingEntry = remember(chatState.normalizedItems) {
        chatState.normalizedItems.any { item ->
            (item as? NormalizedChatItem.MessageBubble)?.isStreaming == true ||
                (item as? NormalizedChatItem.ReasoningCard)?.isStreaming == true
        }
    }
    val tailItem = chatState.normalizedItems.lastOrNull()
    val tailUserFailed = (tailItem as? NormalizedChatItem.MessageBubble)?.let { it.isUser && it.localStatus == "failed" } == true
    val hasTurnErrorTail = tailItem is NormalizedChatItem.TurnErrorChip
    val hasPendingAction = remember(chatState.normalizedItems) {
        computeHasPendingChatAction(chatState.normalizedItems)
    }
    val activeSubagentSpawning = remember(chatState.normalizedItems) {
        chatState.normalizedItems.any { item ->
            item is NormalizedChatItem.SubagentRow &&
                item.status.lowercase(Locale.US) in setOf("running", "starting", "spawning", "queued", "pending")
        }
    }
    val activeToolName = remember(chatState.normalizedItems) {
        resolveActiveTurnToolName(chatState.normalizedItems)
    }

    LaunchedEffect(
        agentId,
        isRunning,
        hasStreamingEntry,
        tailUserFailed,
        hasTurnErrorTail,
        hasPendingAction,
        chatState.normalizedItems.size,
        optimisticPendingSinceMs
    ) {
        val hasNewBotReply = chatState.normalizedItems.size > optimisticBaselineCount &&
            chatState.normalizedItems.drop(optimisticBaselineCount).any { item ->
                item is NormalizedChatItem.MessageBubble && !item.isUser
            }
        if (isRunning || hasStreamingEntry || tailUserFailed || hasTurnErrorTail || hasPendingAction || hasNewBotReply) {
            optimisticPendingSinceMs = 0L
            optimisticAwaitingReply = false
        } else if (optimisticPendingSinceMs > 0L && !optimisticAwaitingReply) {
            val remaining = LIVING_ACTIVITY_OPTIMISTIC_GRACE_MS - (System.currentTimeMillis() - optimisticPendingSinceMs)
            if (remaining > 0L) delay(remaining)
            optimisticAwaitingReply = true
        }
    }
    LaunchedEffect(agentId, optimisticAwaitingReply) {
        if (optimisticAwaitingReply) {
            delay(12_000L)
            optimisticAwaitingReply = false
            optimisticPendingSinceMs = 0L
        }
    }

    var finishedHeaderUntilMs by remember(agentId) { mutableLongStateOf(0L) }
    var prevIsRunning by remember(agentId) { mutableStateOf(false) }
    LaunchedEffect(agentId, isRunning, tailUserFailed, hasTurnErrorTail) {
        if (prevIsRunning && !isRunning && !tailUserFailed && !hasTurnErrorTail) {
            val until = System.currentTimeMillis() + 8000L
            finishedHeaderUntilMs = until
            delay(8000L)
            if (finishedHeaderUntilMs == until) {
                finishedHeaderUntilMs = 0L
            }
        } else if (isRunning) {
            finishedHeaderUntilMs = 0L
        }
        prevIsRunning = isRunning
    }
    val isThinkingHead = agent.activeProgress?.phase.equals("thinking", true) ||
        agent.activeProgress?.currentStep.equals("thinking", true) ||
        agent.activeProgress?.currentStep.equals("reasoning", true)
    val headerSemanticHead = remember(activeToolName, agent.activeProgress?.currentStep) {
        resolveSemanticActivity(activeToolName, agent.activeProgress?.currentStep)
    }
    val headerLivingState = when {
        hasTurnErrorTail && !effectiveIsRunning -> BotLivingState.FAILED
        hasPendingAction -> BotLivingState.BLOCKED
        hasStreamingEntry -> BotLivingState.STREAMING
        activeSubagentSpawning -> BotLivingState.SPAWNING
        isThinkingHead -> BotLivingState.THINKING
        headerSemanticHead?.key == "search" -> BotLivingState.SEARCHING
        effectiveIsRunning -> BotLivingState.WORKING
        finishedHeaderUntilMs > 0L -> BotLivingState.FINISHED
        else -> BotLivingState.IDLE
    }

    val arrivalAnimTracker = remember(agentId) { PendingArrivalAnimTracker() }

    // Register chronological voice-memo order with AudioBubbleCoordinator so auto-advance
    // always moves forward to the next voice memo regardless of LazyColumn composition order.
    val voiceMemoPlaylistSignature = remember(chatState.normalizedItems) {
        extractVoiceMemoPlaylistSignature(chatState.normalizedItems)
    }
    val orderedVoiceMemoSources = remember(voiceMemoPlaylistSignature, agentId, isZh, repository) {
        buildOrderedVoiceMemoSources(
            signature = voiceMemoPlaylistSignature,
            agentId = agentId,
            isZh = isZh,
            repository = repository
        )
    }
    val orderedVoiceMemos = remember(orderedVoiceMemoSources) {
        orderedVoiceMemoSources.map { it.memoKey to (it.entryId ?: "") }
    }
    LaunchedEffect(agentId, orderedVoiceMemoSources, isBackSwipePreview) {
        if (!isBackSwipePreview) {
            AudioBubbleCoordinator.updatePlaylistOrder(
                agentId = agentId,
                orderedMemos = orderedVoiceMemos,
                onScrollToEntry = { targetEntryId ->
                    scope.launch { jumpToEntry(targetEntryId, pulseHighlight = false) }
                }
            )
            VoiceMemoPlaybackEngine.updatePlaylistSources(context, agentId, orderedVoiceMemoSources)
        }
    }

    // Start pinned at bottom for already-read chats; only restore unread anchor or explicit search jump.
    val fallbackChatViewportPx = with(LocalDensity.current) {
        (LocalConfiguration.current.screenHeightDp.dp * 0.72f).roundToPx()
    }
    var jumpedToUnreadSignature by remember(agentId) { mutableStateOf<String?>(null) }
    LaunchedEffect(
        agentId,
        chatState.agentId,
        openChatFinished,
        chatState.hasLoadedServerWindow,
        chatState.unreadAnchorEntryId,
        chatState.initialLastViewedAt,
        lazyDividerIdx,
        displayRowsReversed.size,
        isBackSwipePreview
    ) {
        if (isBackSwipePreview || chatState.agentId != agentId) {
            return@LaunchedEffect
        }
        val unreadSignature = buildUnreadRestoreSignature(
            unreadAnchorEntryId = chatState.unreadAnchorEntryId,
            initialLastViewedAt = chatState.initialLastViewedAt,
            lazyDividerIdx = lazyDividerIdx
        )
        val canJumpToNewUnreadDivider = !userScrolledBeforeSettle &&
            initialJumpEntryId.isNullOrBlank() &&
            unreadSignature != null &&
            jumpedToUnreadSignature != unreadSignature
        if (restoredScrollPosition && !canJumpToNewUnreadDivider) {
            return@LaunchedEffect
        }
        if (!initialJumpEntryId.isNullOrBlank()) {
            restoredScrollPosition = true
            initialScrollSettled = true
            return@LaunchedEffect
        }
        if (lazyDividerIdx > 0 && unreadSignature != null) {
            jumpedToUnreadSignature = unreadSignature
            restoredScrollPosition = true
            if (!userScrolledBeforeSettle) {
                val dividerOffset = computeUnreadDividerScrollOffset(
                    viewportHeightPx = listState.layoutInfo.viewportSize.height,
                    fallbackViewportHeightPx = fallbackChatViewportPx,
                    topInsetPx = listState.layoutInfo.afterContentPadding,
                    bottomInsetPx = listState.layoutInfo.beforeContentPadding
                )
                scrollModeState.value = ChatScrollMode.FREE
                listState.scrollToItem(lazyDividerIdx, dividerOffset)
                withFrameNanos { }
                val measuredH = listState.layoutInfo.viewportSize.height
                if (measuredH > 0) {
                    val recomputedOffset = computeUnreadDividerScrollOffset(
                        viewportHeightPx = measuredH,
                        fallbackViewportHeightPx = fallbackChatViewportPx,
                        topInsetPx = listState.layoutInfo.afterContentPadding,
                        bottomInsetPx = listState.layoutInfo.beforeContentPadding
                    )
                    if (kotlin.math.abs(recomputedOffset - dividerOffset) > 16) {
                        listState.scrollToItem(lazyDividerIdx, recomputedOffset)
                    }
                }
                hasSeenUnreadDivider = true
            }
            initialScrollSettled = true
            return@LaunchedEffect
        }
        if (expectsUnreadAnchorOnEntry && !chatState.hasLoadedServerWindow && !openChatFinished) {
            // Cached messages (if any) are already visible at alpha=1f in FREE mode while we wait
            // for the server window to deliver the new unread messages.
            return@LaunchedEffect
        }
        if (displayRowsReversed.isEmpty()) {
            if (chatState.hasLoadedServerWindow || openChatFinished) {
                restoredScrollPosition = true
                initialScrollSettled = true
            }
            return@LaunchedEffect
        }
        restoredScrollPosition = true
        if (expectsUnreadAnchorOnEntry && !userScrolledBeforeSettle) {
            scrollModeState.value = ChatScrollMode.PINNED_BOTTOM
            if (listState.firstVisibleItemIndex != 0 || listState.firstVisibleItemScrollOffset != 0) {
                listState.scrollToItem(0, 0)
            }
            withFrameNanos { }
        }
        initialScrollSettled = true
    }

    // Persist scroll position ONLY when user scroll settles (never recomposes during active scroll)
    LaunchedEffect(agentId, listState, isBackSwipePreview) {
        if (isBackSwipePreview) return@LaunchedEffect
        snapshotFlow { listState.isScrollInProgress }
            .distinctUntilChanged()
            .collect { inProgress ->
                if (!inProgress && restoredScrollPosition) {
                    val idx = listState.firstVisibleItemIndex
                    val offset = listState.firstVisibleItemScrollOffset
                    val lastRead = chatState.normalizedItems.lastOrNull()?.entryId
                    repository.savePersistedChatPosition(
                        agentId = agentId,
                        lastReadEntryId = lastRead,
                        scrollItemIndex = idx,
                        scrollItemOffset = offset
                    )
                }
            }
    }

    // Track unviewed new tail arrivals while scrolled up in FREE mode + play arrival haptic.
    // Driven by displayRowsReversed so prepended older history and hidden ToolGroups never inflate unread counts.
    LaunchedEffect(agentId, chatState.agentId, openChatFinished, chatState.hasLoadedServerWindow, chatState.isLoadingOlder, displayRowsReversed) {
        if (chatState.agentId != agentId) return@LaunchedEffect
        val visibleIds = extractTrackableVisibleArrivalIds(displayRowsReversed)
        if (unviewedArrivalIds.isNotEmpty()) {
            val visibleIdSet = visibleIds.toSet()
            unviewedArrivalIds.removeAll { it !in visibleIdSet }
        }

        if (!openChatFinished || !chatState.hasLoadedServerWindow || !seededKnownEntries) {
            val itemsById = chatState.normalizedItems.associateBy { it.entryId }
            visibleIds.forEach { id ->
                knownEntryIds.add(id)
                val item = itemsById[id]
                val nonce = (item as? NormalizedChatItem.MessageBubble)?.clientNonce
                    ?: (item as? NormalizedChatItem.UserAttachmentTile)?.clientNonce
                if (!nonce.isNullOrBlank()) knownClientNonces.add(nonce)
            }
            lastKnownTailVisibleId = visibleIds.lastOrNull()
            if (openChatFinished && chatState.hasLoadedServerWindow) {
                seededKnownEntries = true
            }
            return@LaunchedEffect
        }
        if (chatState.isLoadingOlder) {
            visibleIds.forEach { knownEntryIds.add(it) }
            if (lastKnownTailVisibleId == null) lastKnownTailVisibleId = visibleIds.lastOrNull()
            return@LaunchedEffect
        }

        val tailNewIds = computeNewTailArrivals(visibleIds, lastKnownTailVisibleId, knownEntryIds)
        visibleIds.forEach { knownEntryIds.add(it) }
        if (visibleIds.isNotEmpty()) {
            lastKnownTailVisibleId = visibleIds.last()
        }
        if (tailNewIds.isNotEmpty()) {
            val itemsById = chatState.normalizedItems.associateBy { it.entryId }
            val newlyArrived = tailNewIds.mapNotNull { itemsById[it] }
            newlyArrived.forEach { arrival ->
                val nonce = (arrival as? NormalizedChatItem.MessageBubble)?.clientNonce
                    ?: (arrival as? NormalizedChatItem.UserAttachmentTile)?.clientNonce
                val alreadyAnimatedByNonce = !nonce.isNullOrBlank() && nonce in knownClientNonces
                if (!nonce.isNullOrBlank()) knownClientNonces.add(nonce)
                val isReconciledUserCopy = arrival is NormalizedChatItem.MessageBubble &&
                    arrival.isUser &&
                    !arrival.entryId.startsWith("local-") &&
                    recentSentMap.containsKey(arrival.content.trim())
                if (!alreadyAnimatedByNonce && !isReconciledUserCopy) {
                    arrivalAnimTracker.markPending(arrival.entryId)
                }
            }
            val hasAssistantOrPeerArrival = newlyArrived.any { arrival ->
                arrival is NormalizedChatItem.MessageBubble &&
                    !arrival.isUser &&
                    !arrival.entryId.startsWith("local-")
            }
            if (hasAssistantOrPeerArrival && !isBackSwipePreview) {
                RokBotHaptics.arrival(hostView, homeState.hapticsEnabled)
            }
            if (scrollModeState.value == ChatScrollMode.FREE) {
                tailNewIds.forEach { id ->
                    val arrival = itemsById[id]
                    val isUserEcho = arrival is NormalizedChatItem.MessageBubble &&
                        arrival.isUser &&
                        (id.startsWith("local-") || recentSentMap.containsKey(arrival.content.trim()))
                    if (!isUserEcho && id !in unviewedArrivalIds) {
                        unviewedArrivalIds.add(id)
                    }
                }
            }
        }
    }

    val jumpThresholdPx = with(density) { 320.dp.toPx() }

    // Auto-scroll synchronously whenever pinned to bottom (IME pinning is isolated in ImePinToBottomEffect below)
    val bottomStreamingLength = (displayRowsReversed.firstOrNull() as? ChatRowModel.EntryRow)?.item?.let { bottomItem ->
        when (bottomItem) {
            is NormalizedChatItem.MessageBubble -> if (bottomItem.isStreaming) bottomItem.content.length else 0
            is NormalizedChatItem.ReasoningCard -> if (bottomItem.isStreaming) bottomItem.text.length else 0
            else -> 0
        }
    } ?: 0
    LaunchedEffect(
        displayRowsReversed.firstOrNull()?.key,
        bottomStreamingLength,
        effectiveIsRunning,
        initialScrollSettled
    ) {
        if (initialScrollSettled &&
            scrollModeState.value == ChatScrollMode.PINNED_BOTTOM &&
            !rowPointerActiveRef.get() &&
            !listState.isScrollInProgress &&
            (displayRowsReversed.isNotEmpty() || effectiveIsRunning) &&
            (listState.firstVisibleItemIndex != 0 || listState.firstVisibleItemScrollOffset != 0)
        ) {
            listState.scrollToItem(0, 0)
        }
    }
    LaunchedEffect(agentId, listState, initialScrollSettled) {
        if (!initialScrollSettled) return@LaunchedEffect
        snapshotFlow { !listState.canScrollBackward && !listState.isScrollInProgress }
            .distinctUntilChanged()
            .collect { atBottomIdle ->
                if (atBottomIdle && scrollModeState.value == ChatScrollMode.FREE) {
                    scrollModeState.value = ChatScrollMode.PINNED_BOTTOM
                    unviewedArrivalIds.clear()
                }
            }
    }
    val scrollPinNestedConnection = remember(agentId, listState) {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && kotlin.math.abs(available.y) > 0.5f) {
                    userScrolledBeforeSettle = true
                    if (!initialScrollSettled) {
                        initialScrollSettled = true
                    }
                }
                if (source == NestedScrollSource.UserInput && available.y > 0.5f && listState.canScrollForward) {
                    scrollModeState.value = ChatScrollMode.FREE
                }
                return Offset.Zero
            }

            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && !listState.canScrollBackward) {
                    scrollModeState.value = ChatScrollMode.PINNED_BOTTOM
                    unviewedArrivalIds.clear()
                }
                return Offset.Zero
            }
        }
    }

    val allDeletableIds = remember(chatState.normalizedItems) {
        chatState.normalizedItems
            .filter { it.isDeletable && !it.entryId.startsWith("local-") }
            .map { it.entryId }
            .take(500)
    }

    val parentInAppLinkHandler = LocalInAppLinkHandler.current
    val suppressBubbleLongPress = remember { mutableStateOf(false) }
    val currentParentInAppLinkHandler by rememberUpdatedState(parentInAppLinkHandler)
    val currentOnOpenBotChat by rememberUpdatedState(onOpenBotChat)
    val currentOnOpenSkillDetail by rememberUpdatedState(onOpenSkillDetail)
    val currentOpenVoiceCall by rememberUpdatedState(openVoiceCall)
    val currentSendTextAndAttachments by rememberUpdatedState<(String, List<DraftAttachment>, String?) -> Unit> { text, atts, reply ->
        sendTextAndAttachments(text, atts, reply)
    }
    val currentJumpToEntry by rememberUpdatedState<suspend (String, Boolean) -> Unit> { id, pulse ->
        jumpToEntry(id, pulseHighlight = pulse)
    }
    val stableInAppLinkHandler = remember(agentId) {
        { url: String ->
            when (val route = classifyChatLinkRoute(url)) {
                is ChatLinkRoute.Bot -> {
                    RokBotHaptics.tick(hostView)
                    if (route.agentId != agentId) {
                        currentOnOpenBotChat(route.agentId)
                    }
                    true
                }
                is ChatLinkRoute.Canvas -> {
                    NativeActivityLauncher.launchCanvas(context, route.canvasId, null)
                    true
                }
                is ChatLinkRoute.Skill -> {
                    RokBotHaptics.tick(hostView)
                    currentOnOpenSkillDetail(route.agentId ?: agentId, route.skillId)
                    true
                }
                is ChatLinkRoute.MessageJump -> {
                    RokBotHaptics.tick(hostView)
                    scope.launch { currentJumpToEntry(route.entryId, true) }
                    true
                }
                is ChatLinkRoute.InAppOther -> {
                    RokBotHaptics.tick(hostView)
                    NativeActivityLauncher.launchSettingsDeepLink(context, route.url) ||
                        currentParentInAppLinkHandler?.invoke(route.url) == true
                }
                is ChatLinkRoute.ExternalWeb -> false
            }
        }
    }
    val stableLightboxActionBridge = remember(agentId) {
        LightboxActionBridge(
            onSendMessageAboutImage = { item, msg ->
                val label = item.caption?.takeIf { it.isNotBlank() } ?: item.name
                val prompt = if (label.isNotBlank()) {
                    trZh(isZh, "关于「$label」：$msg", "Regarding \"$label\": $msg")
                } else {
                    msg
                }
                currentSendTextAndAttachments(prompt, emptyList(), null)
            },
            onStartVoiceCall = { currentOpenVoiceCall() },
            onForwardImage = { item ->
                lightboxTarget = null
                forwardingImageItem = item
            }
        )
    }
    val stableFaviconFallbackFetcher = remember(repository) {
        val fn: suspend (String) -> String? = { url ->
            runCatching { repository.api.getLinkPreview(url).preview?.faviconDataUrl }.getOrNull()
        }
        fn
    }
    BotTintScope(agent = agent, enabled = homeState.botColorInChat) {
        CompositionLocalProvider(
            LocalChatFindHighlights provides findHighlights,
            LocalSuppressBubbleLongPress provides suppressBubbleLongPress,
            LocalInAppLinkHandler provides stableInAppLinkHandler,
            LocalLinkFaviconFallbackFetcher provides stableFaviconFallbackFetcher,
            LocalLightboxActionBridge provides stableLightboxActionBridge
        ) {
            val botTint = LocalBotTint.current
            val backSwipeAllowed = !isMultiSelect &&
                !showFindBar &&
                lightboxTarget == null &&
                longPressTarget == null &&
                !isVoiceSheetOpenHere
            val insideBackSwipe = LocalInsideBackSwipeContainer.current
            val backSwipeLock = LocalBackSwipeLock.current
            SideEffect {
                backSwipeLock?.suppressed = !backSwipeAllowed
            }

            @Composable
            fun ChatBackWrapper(body: @Composable () -> Unit) {
                if (insideBackSwipe) {
                    body()
                } else {
                    RokBotBackSwipeContainer(
                        onBack = onBack,
                        enabled = backSwipeAllowed,
                        hapticsEnabled = homeState.hapticsEnabled
                    ) {
                        body()
                    }
                }
            }

            val backdropScrimAlpha = animateFloatAsState(
                targetValue = if (longPressTarget != null) 1f else 0f,
                animationSpec = tween(220),
                label = "chat_backdrop_scrim"
            )
            var liftedItemKeyHeld by remember { mutableStateOf<String?>(null) }
            LaunchedEffect(longPressTarget?.itemKey) {
                val activeKey = longPressTarget?.itemKey
                if (activeKey != null) {
                    liftedItemKeyHeld = activeKey
                } else if (liftedItemKeyHeld != null) {
                    // 50ms source redraw hold prevents overlap flicker when overlay closes
                    delay(50L)
                    if (longPressTarget == null) {
                        liftedItemKeyHeld = null
                    }
                }
            }

            Box(modifier = Modifier.fillMaxSize()) {
            Box(modifier = Modifier.fillMaxSize()) {
            ChatBackWrapper {
                Scaffold(
                    containerColor = colors.bgPaper,
                    contentWindowInsets = WindowInsets(0, 0, 0, 0)
                ) { _ ->
                Column(
                    modifier = Modifier.fillMaxSize()
                ) {
                    val statusBarTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
                    val isTopBarFloating = !isMultiSelect
                    val activeVoiceNudge = homeState.voiceCallNudges[agentId]
                    val showVoiceNudgeBanner = !isMultiSelect && shouldShowVoiceCallNudge(
                        nudge = activeVoiceNudge,
                        currentAgentId = agentId,
                        isVoiceCallActiveForAgent = isVoiceCallActiveHere || localShowVoiceCall,
                        activeCallId = voiceCallController?.activeCallId
                    )
                    val floatingTopInset = (if (isTopBarFloating) statusBarTop + 64.dp else 0.dp) +
                        (if (isTopBarFloating && showFindBar) 56.dp else 0.dp) +
                        (if (isTopBarFloating && ttsState != null) 42.dp else 0.dp) +
                        (if (isTopBarFloating && showVoiceNudgeBanner) 48.dp else 0.dp)

                    @Composable
                    fun TopHeaderContent() {
                        if (!isMultiSelect) {
                            ChatTopBar(
                                agent = agent,
                                allAgents = homeState.agents,
                                gatewayUrl = gatewayUrl,
                                otherUnreadCount = otherUnreadCount,
                                isRunning = isRunning,
                                isSyncing = shouldShowForegroundSyncIndicator(
                                    isForegroundReconnecting = homeState.isForegroundReconnecting,
                                    isOffline = homeState.isOffline,
                                    isManualReconnecting = homeState.isManualReconnecting,
                                    reconnectErrorMessage = homeState.reconnectErrorMessage
                                ),
                                isStreamConnected = homeState.connectionState == StreamConnectionState.CONNECTED,
                                headerLivingState = headerLivingState,
                                taskCapsuleEnabled = taskCapsuleEnabled,
                                taskProgressSnapshot = taskProgressSnapshot,
                                activeToolName = activeToolName,
                                sessionProjection = sessionProjection,
                                showTaskPopover = showTaskProgressPopover,
                                onToggleTaskPopover = {
                                    RokBotHaptics.tick(hostView)
                                    showActivityPopover = false
                                    showTaskProgressPopover = !showTaskProgressPopover
                                },
                                onBack = dismissKeyboardAndBack,
                                onOpenDetail = { onOpenBotDetail(agentId) },
                                isVoiceCallActive = isVoiceCallActiveHere,
                                voiceCallController = voiceCallController,
                                onOpenMinimizedCall = {
                                    val callAgentId = voiceCallController?.activeAgent?.id
                                    if (!callAgentId.isNullOrBlank() && callAgentId != agentId) {
                                        onOpenBotChat(callAgentId)
                                    }
                                    voiceCallController?.expandSheet()
                                },
                                onOpenVoiceCall = {
                                    RokBotHaptics.tick(hostView)
                                    openVoiceCall()
                                }
                            )

                            AnimatedVisibility(visible = showFindBar) {
                                ChatFindBar(
                                    query = findQuery,
                                    onQueryChange = ::onFindQueryChanged,
                                    currentIndex = findCurrentIdx,
                                    totalMatches = findMatches.size,
                                    isSearchingOlder = findIsSearchingOlder,
                                    onStepPrevious = { stepFindMatch(+1) },
                                    onStepNext = { stepFindMatch(-1) },
                                    onClose = {
                                        showFindBar = false
                                        findQuery = ""
                                        findRemoteHits = emptyList()
                                        findJob?.cancel()
                                        keyboardController?.hide()
                                    }
                                )
                            }
                        }

                        if (voiceCallController == null) {
                            AnimatedVisibility(visible = localShowVoiceCall) {
                                VoiceCallOverlay(
                                    agent = agent,
                                    allAgents = homeState.agents,
                                    gatewayUrl = gatewayUrl,
                                    repository = repository,
                                    onDismiss = { localShowVoiceCall = false },
                                    onRegisterVoiceTurnSender = { sender -> voiceTurnSender = sender }
                                )
                            }
                        }

                        AnimatedVisibility(visible = ttsState != null) {
                            TtsSpeakingPill(
                                loading = ttsState == "loading",
                                paused = ttsState == "paused",
                                progress = ttsProgress,
                                onTogglePause = {
                                    RokBotHaptics.tick(hostView)
                                    pauseOrResumeTts()
                                },
                                onStop = {
                                    RokBotHaptics.tick(hostView)
                                    stopTts()
                                }
                            )
                        }

                        AnimatedVisibility(
                            visible = showVoiceNudgeBanner && activeVoiceNudge != null,
                            enter = expandVertically(
                                expandFrom = Alignment.Top,
                                animationSpec = RokBotMotion.dampedSpring()
                            ) + fadeIn(tween(180)),
                            exit = shrinkVertically(
                                shrinkTowards = Alignment.Top,
                                animationSpec = tween(160)
                            ) + fadeOut(tween(150))
                        ) {
                            activeVoiceNudge?.let { nudge ->
                                VoiceCallNudgePill(
                                    label = nudge.label ?: trZh(isZh, "加入语音通话", "Join Voice Call"),
                                    onJoin = {
                                        RokBotHaptics.confirm(hostView)
                                        repository.dismissVoiceCallNudge(agentId)
                                        openVoiceCall()
                                    },
                                    onDismiss = {
                                        RokBotHaptics.tick(hostView)
                                        repository.dismissVoiceCallNudge(agentId)
                                    }
                                )
                            }
                        }
                    }

                    if (isMultiSelect) {
                        MultiSelectTopBar(
                            selectedCount = selectedIds.size,
                            allSelected = allDeletableIds.isNotEmpty() && selectedIds.size >= allDeletableIds.size,
                            onCancel = {
                                isMultiSelect = false
                                selectedIds.clear()
                            },
                            onToggleSelectAll = {
                                if (selectedIds.size >= allDeletableIds.size && allDeletableIds.isNotEmpty()) {
                                    selectedIds.clear()
                                } else {
                                    selectedIds.clear()
                                    selectedIds.addAll(allDeletableIds)
                                }
                            },
                            onDeleteClick = {
                                if (selectedIds.isNotEmpty()) {
                                    pendingDeleteIds = selectedIds.toList()
                                    pendingDeletePreview = null
                                    pendingDeleteWasMultiSelect = true
                                    deleteError = null
                                }
                            }
                        )
                    }

                    // Transcript area (full-bleed immersive bottom behind transparent floating composer dock)
                    val tableDragLock = LocalTableHorizontalDragLock.current
    val suppressBubbleLongPress = LocalSuppressBubbleLongPress.current
                    val navBarBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
                    var composerDockHeightPx by remember { mutableIntStateOf(0) }
                    val measuredDockHeightDp = with(density) { composerDockHeightPx.toDp() }
                    val extraBottomClearanceDp = ChatTranscriptLayoutRules.FLOATING_BOTTOM_CLEARANCE_DP.dp
                    var hasBottomActivityIndicator by remember(agentId) { mutableStateOf(false) }
                    val isSendingOrReceiving = effectiveIsRunning ||
                        hasStreamingEntry ||
                        chatState.normalizedItems.any { (it as? NormalizedChatItem.MessageBubble)?.localStatus == "sending" }

                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                    ) {
                        // Bottom dock aligned at bottom; measured via onSizeChanged without subcomposition.
                        if (!isMultiSelect) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.BottomCenter)
                                    .zIndex(2f)
                                    .fillMaxWidth()
                                    .onSizeChanged { sz ->
                                        if (composerDockHeightPx != sz.height) {
                                            composerDockHeightPx = sz.height
                                        }
                                    }
                            ) {
                                    Box(
                                        modifier = Modifier
                                            .matchParentSize()
                                            .background(
                                                Brush.verticalGradient(
                                                    colorStops = arrayOf(
                                                        0.0f to Color.Transparent,
                                                        0.18f to colors.bgPaper.copy(alpha = if (colors.isDark) 0.58f else 0.62f),
                                                        0.46f to colors.bgPaper.copy(alpha = if (colors.isDark) 0.88f else 0.90f),
                                                        0.74f to colors.bgPaper.copy(alpha = if (colors.isDark) 0.97f else 0.98f),
                                                        1.0f to colors.bgPaper
                                                    )
                                                )
                                            )
                                    )
                                    Column(modifier = Modifier.fillMaxWidth()) {
                                        PluginSlotHost(
                                            slotName = "chat.composer.actions",
                                            repository = repository,
                                            agentId = agentId,
                                            onInsertText = ::insertTextIntoComposer
                                        )
                                        ComposerBar(
                                            agent = agent,
                                            allAgents = homeState.agents,
                                            gatewayUrl = gatewayUrl,
                                            isRunning = effectiveIsRunning || hasStreamingEntry,
                                            textValue = textValue,
                                            onTextChange = ::onComposerTextChanged,
                                            quote = quoteState,
                                            onClearQuote = {
                                                quoteState = null
                                                triggerDraftSave()
                                            },
                                            onClickQuote = {
                                                quoteState?.entryId?.let { targetId ->
                                                    scope.launch { jumpToEntry(targetId) }
                                                }
                                            },
                                            connectionState = homeState.connectionState,
                                            onReconnect = { repository.reconnectNow() },
                                            isManualReconnecting = homeState.isManualReconnecting,
                                            reconnectError = homeState.reconnectErrorMessage,
                                            onOpenDiagnostics = onOpenDiagnostics,
                                            floatingOverlayState = composerFloatingOverlayState,
                                            editingState = editingState,
                                            onCancelEdit = {
                                                editingState = null
                                                textValue = TextFieldValue("")
                                            },
                                            onConfirmEdit = {
                                                val ed = editingState ?: return@ComposerBar
                                                val updatedContent = textValue.text.trim()
                                                if (updatedContent.isEmpty()) return@ComposerBar
                                                editingState = null
                                                textValue = TextFieldValue("")
                                                scope.launch {
                                                    runCatching {
                                                        repository.api.editMessage(agentId, ed.entryId, updatedContent, rerun = true)
                                                    }.onSuccess {
                                                        RokBotHaptics.confirm(hostView)
                                                        Toast.makeText(context, trZh(isZh, "消息已更新", "Message updated"), Toast.LENGTH_SHORT).show()
                                                        repository.openChat(agentId)
                                                    }.onFailure { err ->
                                                        RokBotHaptics.reject(hostView)
                                                        Toast.makeText(context, err.message ?: trZh(isZh, "编辑失败", "Edit failed"), Toast.LENGTH_SHORT).show()
                                                    }
                                                }
                                            },
                                            failedSends = failedSendsSummary,
                                            onRetryAllFailed = {
                                                val ids = chatState.normalizedItems
                                                    .filterIsInstance<NormalizedChatItem.MessageBubble>()
                                                    .filter { it.localStatus == "failed" }
                                                    .map { it.entryId }
                                                scope.launch {
                                                    ids.forEach { repository.retryFailedMessage(it) }
                                                }
                                            },
                                            onDiscardAllFailed = {
                                                val ids = chatState.normalizedItems
                                                    .filterIsInstance<NormalizedChatItem.MessageBubble>()
                                                    .filter { it.localStatus == "failed" }
                                                    .map { it.entryId }
                                                scope.launch {
                                                    ids.forEach { repository.discardFailedMessage(it) }
                                                }
                                            },
                                            onJumpToFailed = { entryId ->
                                                scope.launch { jumpToEntry(entryId) }
                                            },
                                            attachments = composerAttachments,
                                            onAddAttachment = { uri ->
                                                val itemId = UUID.randomUUID().toString()
                                                val initial = ComposerAttachmentItem(
                                                    id = itemId,
                                                    localUri = uri.toString(),
                                                    name = resolveAttachmentDisplayName(context, uri),
                                                    mimeType = runCatching { context.contentResolver.getType(uri) }.getOrNull()
                                                )
                                                composerAttachments.add(initial)
                                                startAttachmentUpload(itemId, uri)
                                            },
                                            onRemoveAttachment = { id ->
                                                uploadJobs.remove(id)?.cancel()
                                                composerAttachments.removeAll { it.id == id }
                                                triggerDraftSave()
                                            },
                                            onRetryAttachment = { id ->
                                                val idx = composerAttachments.indexOfFirst { it.id == id }
                                                if (idx >= 0) {
                                                    val att = composerAttachments[idx]
                                                    if (att.localUri.isBlank()) {
                                                        composerAttachments[idx] = att.copy(
                                                            error = trZh(isZh, "附件不可用，请移除后重试", "Attachment unavailable")
                                                        )
                                                    } else {
                                                        composerAttachments[idx] = att.copy(error = null, progress = 0f, committedPath = null)
                                                        startAttachmentUpload(id, Uri.parse(att.localUri))
                                                    }
                                                }
                                            },
                                            onPreviewImage = { src -> openGalleryAtSource(src) },
                                            onMarkupAttachment = { att ->
                                                markupTargetItem = att
                                            },
                                            onPreviewAttachment = { att ->
                                                if (att.isImageOrVideo) {
                                                    openGalleryFromItems(
                                                        listOf(
                                                            MediaLightboxItem(
                                                                source = att.localUri,
                                                                name = att.name,
                                                                mimeType = att.mimeType ?: if (att.isVideo) "video/mp4" else "image/png",
                                                                isVideo = att.isVideo,
                                                                durationMs = att.durationMs
                                                            )
                                                        ),
                                                        0
                                                    )
                                                } else {
                                                    stagedPreviewRef = AttachmentRef(
                                                        path = att.committedPath ?: att.localUri,
                                                        fileName = att.name,
                                                        mimeType = att.mimeType,
                                                        sizeBytes = att.size
                                                    )
                                                }
                                            },
                                            suggestions = chatState.suggestions,
                                            typingSuggestions = typingSuggestionsState,
                                            suggestionSettings = homeState.suggestionSettings,
                                            recentSentTexts = recentSentTexts,
                                            isSuggestionsLoading = chatState.isSuggestionsLoading,
                                            isTypingSuggestionsLoading = isTypingSuggestionsLoading,
                                            suggestionsDismissed = chatState.suggestionsDismissed,
                                            onDismissSuggestions = {
                                                val shown = buildList {
                                                    chatState.suggestions?.let { res ->
                                                        addAll(res.aiSuggestions)
                                                        addAll(res.frequentSuggestions)
                                                    }
                                                }.distinct()
                                                repository.dismissSuggestions(agentId, "$lastEntryId|${quoteState?.entryId.orEmpty()}")
                                                if (shown.isNotEmpty()) {
                                                    scope.launch { repository.api.postSuggestionFeedback(agentId, "dismiss", "", shown) }
                                                }
                                            },
                                            onTapSuggestionSend = { chip, isPhrase, shown ->
                                                cancelAllTypingAssistRequests(clearUi = true)
                                                val q = quoteState
                                                quoteState = null
                                                if (!isPhrase) {
                                                    scope.launch { repository.api.postSuggestionFeedback(agentId, "tap", chip, shown) }
                                                }
                                                sendTextAndAttachments(chip, emptyList(), q?.entryId)
                                            },
                                            onTapSuggestionFill = { chip, isPhrase, shown ->
                                                cancelAllTypingAssistRequests(clearUi = false)
                                                inlineCompletion = ""
                                                activeCompletionFull = null
                                                filledSuggestionDraft = chip
                                                textValue = TextFieldValue(chip, TextRange(chip.length))
                                                triggerDraftSave()
                                                focusComposerIme()
                                                if (!isPhrase) {
                                                    scope.launch { repository.api.postSuggestionFeedback(agentId, "tap", chip, shown) }
                                                }
                                            },
                                            onRefreshSuggestions = { exclude ->
                                                val quotes = quoteState?.let { listOf(it.entryId to it.excerpt) } ?: emptyList()
                                                scope.launch {
                                                    repository.loadSuggestions(
                                                        agentId = agentId,
                                                        quotes = quotes,
                                                        force = true,
                                                        isPrefetch = false,
                                                        refresh = true,
                                                        excludeSuggestions = exclude
                                                    )
                                                }
                                            },
                                            onRefreshTypingSuggestions = { exclude ->
                                                scheduleTypingSuggestionsForValue(
                                                    next = textValue,
                                                    forceRefresh = true,
                                                    excludeSuggestions = exclude
                                                )
                                            },
                                            onDismissSingleSuggestion = { chip, shown ->
                                                scope.launch { repository.api.postSuggestionFeedback(agentId, "dismiss", chip, shown) }
                                            },
                                            onLongPressSuggestionInsert = { chip ->
                                                cancelAllTypingAssistRequests(clearUi = false)
                                                inlineCompletion = ""
                                                activeCompletionFull = null
                                                filledSuggestionDraft = chip
                                                textValue = TextFieldValue(chip, TextRange(chip.length))
                                                triggerDraftSave()
                                                focusComposerIme()
                                            },
                                            onTapLocalMatchFill = { chip ->
                                                cancelAllTypingAssistRequests(clearUi = false)
                                                inlineCompletion = ""
                                                activeCompletionFull = null
                                                filledSuggestionDraft = chip
                                                textValue = TextFieldValue(chip, TextRange(chip.length))
                                                triggerDraftSave()
                                                focusComposerIme()
                                            },
                                            inlineCompletion = inlineCompletion,
                                            onAcceptInlineCompletion = {
                                                if (inlineCompletion.isNotBlank()) {
                                                    val combined = textValue.text + inlineCompletion
                                                    acceptedCompletionFull = combined
                                                    cancelAllTypingAssistRequests(clearUi = false)
                                                    inlineCompletion = ""
                                                    activeCompletionFull = null
                                                    textValue = TextFieldValue(combined, TextRange(combined.length))
                                                    triggerDraftSave()
                                                    focusComposerIme()
                                                }
                                            },
                                            onDismissInlineCompletion = {
                                                dismissedCompletionDraft = textValue.text
                                                completionSeq.incrementAndGet()
                                                completionJob?.cancel()
                                                repository.api.cancelInlineCompletion()
                                                inlineCompletion = ""
                                                activeCompletionFull = null
                                            },
                                            onComposerFocusChanged = { focused ->
                                                isComposerFocused = focused
                                                if (!focused) {
                                                    cancelAllTypingAssistRequests(clearUi = false)
                                                    inlineCompletion = ""
                                                    activeCompletionFull = null
                                                } else if (textValue.text.isNotBlank() && textValue.composition == null) {
                                                    scheduleInlineCompletionForValue(textValue, skipPrefixSlice = true)
                                                    scheduleTypingSuggestionsForValue(textValue)
                                                }
                                            },
                                            onComposerFocused = {
                                                scope.launch { repository.refreshSuggestionSettingsIfStale() }
                                                val shouldFetch = shouldFetchSuggestionsOnFocus(
                                                    isRunning = effectiveIsRunning || hasStreamingEntry,
                                                    draftText = textValue.text,
                                                    isBackSwipePreview = isBackSwipePreview,
                                                    settingsEnabled = homeState.suggestionSettings.enabled,
                                                    aiEnabled = homeState.suggestionSettings.aiEnabled,
                                                    hasHistory = chatState.entries.isNotEmpty(),
                                                    suggestionsDismissed = chatState.suggestionsDismissed,
                                                    currentSuggestions = chatState.suggestions
                                                )
                                                if (shouldFetch) {
                                                    val quotes = quoteState?.let { listOf(it.entryId to it.excerpt) } ?: emptyList()
                                                    focusSuggestionJob?.cancel()
                                                    focusSuggestionJob = scope.launch {
                                                        repository.loadSuggestions(agentId, quotes = quotes, force = false, isPrefetch = false)
                                                        var busyRetries = 0
                                                        while (repository.chatState.value.suggestions?.source == "busy" && busyRetries < 6) {
                                                            busyRetries++
                                                            delay(2500L)
                                                            if (effectiveIsRunning || hasStreamingEntry) break
                                                            repository.loadSuggestions(agentId, quotes = quotes, force = false, isPrefetch = false)
                                                        }
                                                    }
                                                }
                                            },
                                            onSend = {
                                                val rawText = textValue.text.trim()
                                                val q = quoteState
                                                val sentAtts = currentDraftAttachments()
                                                textValue = TextFieldValue("")
                                                quoteState = null
                                                cancelAllTypingAssistRequests(clearUi = true)
                                                composerAttachments.clear()
                                                uploadJobs.values.forEach { it.cancel() }
                                                uploadJobs.clear()
                                                sendTextAndAttachments(rawText, sentAtts, q?.entryId)
                                            },
                                            onDirectSendText = { directText ->
                                                val q = quoteState
                                                textValue = TextFieldValue("")
                                                quoteState = null
                                                cancelAllTypingAssistRequests(clearUi = true)
                                                sendTextAndAttachments(directText, emptyList(), q?.entryId)
                                            },
                                            onStopRun = {
                                                scope.launch {
                                                    runCatching { repository.api.interruptAgentRun(agentId) }
                                                        .onFailure { err ->
                                                            Toast.makeText(context, err.message ?: trZh(isZh, "停止失败", "Stop failed"), Toast.LENGTH_SHORT).show()
                                                        }
                                                }
                                            },
                                            onOpenVoiceCall = openVoiceCall,
                                            focusRequester = focusRequester,
                                            repository = repository,
                                            imePaddingEnabled = !showFindBar,
                                            hasHistory = chatState.entries.isNotEmpty(),
                                            conversationTurnKey = "$lastEntryId|${quoteState?.entryId.orEmpty()}"
                                        )
                                    }
                            }
                        } else {
                            SideEffect {
                                if (composerDockHeightPx != 0) composerDockHeightPx = 0
                            }
                        }

                        // Floating suggestions / mention / emoji overlay measured separately from bottom_dock
                        // so showing or hiding suggestions never alters composerDockHeightPx or shifts LazyColumn.
                        if (!isMultiSelect) {
                            ComposerFloatingOverlayHost(
                                state = composerFloatingOverlayState,
                                modifier = Modifier
                                    .align(Alignment.BottomCenter)
                                    .zIndex(2.5f)
                                    .fillMaxWidth()
                                    .padding(start = 12.dp, end = 12.dp, bottom = measuredDockHeightDp)
                            )
                        }

                        run {
                            Box(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .zIndex(0f)
                                    .pointerInput(isMultiSelect, edgeExclusionPx, swipeController) {
                                    if (!isMultiSelect) {
                                        val activationPx = with(density) { 12.dp.toPx() }
                                        val verticalFailPx = with(density) { 12.dp.toPx() }
                                        awaitEachGesture {
                                            val down = awaitFirstDown(requireUnconsumed = false)
                                            if (down.position.x <= edgeExclusionPx ||
                                                down.position.x >= size.width - edgeExclusionPx ||
                                                (tableDragLock?.value == true)
                                            ) {
                                                return@awaitEachGesture
                                            }
                                            var totalDx = 0f
                                            var totalDy = 0f
                                            var peeking = false
                                            var peekDetentFired = false
                                            var rawPeek = 0f
                                            while (true) {
                                                val event = awaitPointerEvent()
                                                val change = event.changes.firstOrNull { it.id == down.id } ?: break
                                                if (!change.pressed) break
                                                if (tableDragLock?.value == true ||
                                                    swipeController.activeMode == TranscriptSwipeMode.RIGHT_QUOTE
                                                ) {
                                                    if (peeking) {
                                                        val start = swipeController.peekOffsetPx
                                                        swipeController.peekSettleJob?.cancel()
                                                        swipeController.peekSettleJob = scope.launch {
                                                            swipeController.peekSettleAnim.snapTo(start)
                                                            swipeController.peekSettleAnim.animateTo(0f, TranscriptSwipeSettleSpring) {
                                                                swipeController.peekOffsetPx = value
                                                            }
                                                        }
                                                    }
                                                    return@awaitEachGesture
                                                }
                                                if (!peeking && change.isConsumed) {
                                                    return@awaitEachGesture
                                                }
                                                val dx = change.position.x - change.previousPosition.x
                                                val dy = change.position.y - change.previousPosition.y
                                                if (!peeking) {
                                                    totalDx += dx
                                                    totalDy += dy
                                                    if (abs(totalDy) > verticalFailPx && abs(totalDy) >= abs(totalDx)) {
                                                        return@awaitEachGesture
                                                    }
                                                    if (totalDx > activationPx && totalDx > abs(totalDy)) {
                                                        return@awaitEachGesture
                                                    }
                                                    if (totalDx <= -activationPx && abs(totalDx) > abs(totalDy) * 1.35f) {
                                                        peeking = true
                                                        swipeController.activeMode = TranscriptSwipeMode.LEFT_PEEK
                                                        swipeController.peekSettleJob?.cancel()
                                                        if (homeState.hapticsEnabled) RokBotHaptics.tick(hostView)
                                                        change.consume()
                                                        rawPeek = (-totalDx - activationPx).coerceAtLeast(0f)
                                                        val peekPx = computeSwipePeekPx(rawPeek, density.density, maxPeekPx)
                                                        swipeController.peekOffsetPx = peekPx
                                                        if (!peekDetentFired && abs(peekPx) >= maxPeekPx * 0.65f) {
                                                            peekDetentFired = true
                                                            if (homeState.hapticsEnabled) RokBotHaptics.lightClick(hostView)
                                                        }
                                                    }
                                                } else {
                                                    change.consume()
                                                    rawPeek = (rawPeek - dx).coerceAtLeast(0f)
                                                    val peekPx = computeSwipePeekPx(rawPeek, density.density, maxPeekPx)
                                                    swipeController.peekOffsetPx = peekPx
                                                    if (!peekDetentFired && abs(peekPx) >= maxPeekPx * 0.65f) {
                                                        peekDetentFired = true
                                                        if (homeState.hapticsEnabled) RokBotHaptics.lightClick(hostView)
                                                    } else if (peekDetentFired && abs(peekPx) < maxPeekPx * 0.45f) {
                                                        peekDetentFired = false
                                                    }
                                                }
                                            }
                                            if (peeking) {
                                                swipeController.resetActiveMode()
                                                val start = swipeController.peekOffsetPx
                                                swipeController.peekSettleJob?.cancel()
                                                swipeController.peekSettleJob = scope.launch {
                                                    swipeController.peekSettleAnim.snapTo(start)
                                                    swipeController.peekSettleAnim.animateTo(0f, TranscriptSwipeSettleSpring) {
                                                        swipeController.peekOffsetPx = value
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            ) {
                                if (shouldShowInitialChatLoadingSpinner(
                                        chatAgentId = chatState.agentId,
                                        targetAgentId = agentId,
                                        isLoadingInitial = chatState.isLoadingInitial,
                                        hasLoadedServerWindow = chatState.hasLoadedServerWindow,
                                        openChatFinished = openChatFinished,
                                        displayRowsCount = displayRowsReversed.size
                                    )
                                ) {
                                    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                        CircularProgressIndicator()
                                    }
                                } else {
                                    val agentsAppearanceKey = remember(homeState.agents) {
                                        homeState.agents.map {
                                            AgentAppearanceSnapshot(
                                                id = it.id,
                                                name = it.name,
                                                avatarUrl = it.avatarUrl,
                                                avatarVersion = it.avatarVersion,
                                                avatarColor = it.avatarColor,
                                                avatarShape = it.avatarShape,
                                                avatarDataUrl = it.avatarDataUrl
                                            )
                                        }
                                    }
                                    val stableAgents = remember(agentsAppearanceKey) {
                                        homeState.agents
                                    }
                                    val agentNameById = remember(agentsAppearanceKey) {
                                        stableAgents.associate { it.id to it.name }
                                    }
                                    val hoistedMentionLookup = remember(agentsAppearanceKey) {
                                        AgentMentionLookup.fromAgents(stableAgents)
                                    }
                                    val rowActionController = remember(agentId, repository) {
                                        ChatRowActionController()
                                    }
                                    SideEffect {
                                        rowActionController.agentId = agentId
                                        rowActionController.isZh = isZh
                                        rowActionController.latestAgent = agent
                                        rowActionController.latestAgents = stableAgents
                                        rowActionController.onOpenBotChat = onOpenBotChat
                                        rowActionController.onOpenAgentExchange = onOpenAgentExchange
                                        rowActionController.onOpenExchangeSheet = { peerId, peerBot, peerName ->
                                            activeAgentExchangeTarget = Triple(peerId, peerBot, peerName)
                                        }
                                        rowActionController.onClickGroupMember = { memberBot, displayName ->
                                            RokBotHaptics.tick(hostView)
                                            activeGroupMemberTarget = memberBot to displayName
                                        }
                                        rowActionController.onOpenVoiceReceipt = { receipt ->
                                            RokBotHaptics.tick(hostView)
                                            activeVoiceReceipt = receipt
                                        }
                                        rowActionController.onJumpToEntry = { targetId ->
                                            scope.launch { jumpToEntry(targetId) }
                                        }
                                        rowActionController.onToggleReaction = { entryId, emoji ->
                                            toggleReaction(entryId, emoji)
                                        }
                                        rowActionController.onDoubleTapLike = { item ->
                                            if (isReactable(item)) {
                                                RokBotHaptics.emojiPop(hostView)
                                                toggleReaction(item.entryId, "❤️")
                                            }
                                        }
                                        rowActionController.onRetryTurn = { item -> retryTurn(item) }
                                        rowActionController.onToggleSelect = { item ->
                                            if (item.isDeletable && !item.entryId.startsWith("local-")) {
                                                if (item.entryId in selectedIds) {
                                                    selectedIds.remove(item.entryId)
                                                } else if (selectedIds.size >= 500) {
                                                    Toast.makeText(context, trCtxToast(isZh), Toast.LENGTH_SHORT).show()
                                                } else {
                                                    selectedIds.add(item.entryId)
                                                }
                                            }
                                        }
                                        rowActionController.onLongPress = { row, bounds, media, caption ->
                                            val isMultiImagePileOnly = (row.item as? NormalizedChatItem.MessageBubble)?.let { b ->
                                                b.content.isBlank() && b.attachments.count { isImageAttachment(it) } > 1
                                            } == true
                                            val targetShape = when {
                                                media != null -> RoundedCornerShape(16.dp)
                                                caption != null -> RoundedCornerShape(12.dp)
                                                else -> when (val chatItem = row.item) {
                                                    is NormalizedChatItem.MessageBubble -> {
                                                        val isVoiceMemoOnly = !chatItem.isUser && chatItem.voiceMemo &&
                                                            chatItem.attachments.none { isImageAttachment(it) }
                                                        if (isVoiceMemoOnly) RoundedCornerShape(26.dp)
                                                        else computeBubbleShape(chatItem.isUser, row.isSameRunAsPrev, row.isSameRunAsNext)
                                                    }
                                                    is NormalizedChatItem.UserAttachmentTile -> {
                                                        if (chatItem.voiceMemo) RoundedCornerShape(26.dp)
                                                        else RoundedCornerShape(18.dp)
                                                    }
                                                    else -> RoundedCornerShape(20.dp)
                                                }
                                            }
                                            longPressTarget = LongPressTarget(
                                                itemKey = row.item.key,
                                                entryId = row.item.entryId,
                                                isUser = (row.item as? NormalizedChatItem.MessageBubble)?.isUser
                                                    ?: (row.item is NormalizedChatItem.UserAttachmentTile),
                                                screenBounds = bounds,
                                                reactable = if (media != null) {
                                                    media.isMediaOnlyEntry && isReactable(row.item)
                                                } else {
                                                    isReactable(row.item)
                                                },
                                                bubbleShape = targetShape,
                                                isSameRunAsPrev = row.isSameRunAsPrev,
                                                isSameRunAsNext = row.isSameRunAsNext,
                                                applyOuterShadow = if (media != null || caption != null) true else !isMultiImagePileOnly,
                                                mediaAttachment = media?.ref,
                                                mediaTargetKey = media?.key,
                                                isMediaOnlyEntry = media?.isMediaOnlyEntry ?: false,
                                                captionText = caption?.text,
                                                captionTargetKey = caption?.key,
                                                captionSourceEntryId = caption?.entryId
                                            )
                                        }
                                        rowActionController.onSwipeQuote = { item ->
                                            val excerpt = resolveReplyExcerpt(item, isZh)
                                            if (excerpt.isNotBlank()) {
                                                val b = item as? NormalizedChatItem.MessageBubble
                                                val author = when {
                                                    b == null -> null
                                                    b.isUser -> trZh(isZh, "你", "You")
                                                    else -> {
                                                        val liveName = b.author?.id?.takeIf { it.isNotBlank() }
                                                            ?.let { aid -> stableAgents.find { it.id == aid }?.name?.takeIf { it.isNotBlank() } }
                                                        liveName ?: b.senderName?.takeIf { it.isNotBlank() } ?: b.author?.name?.takeIf { it.isNotBlank() } ?: agent.name
                                                    }
                                                }
                                                quoteState = QuoteState(item.entryId, excerpt, author)
                                                triggerDraftSave()
                                                focusComposerIme()
                                            }
                                        }
                                        rowActionController.onRetryFailed = { entryId ->
                                            scope.launch { repository.retryFailedMessage(entryId) }
                                        }
                                        rowActionController.onOpenImage = { src -> openGalleryAtSource(src) }
                                        rowActionController.onOpenImageGallery = { galleryItems, localIdx ->
                                            openGalleryFromItems(galleryItems, localIdx)
                                        }
                                        rowActionController.onOpenComputer = { reqId ->
                                            NativeActivityLauncher.launchComputerViewer(
                                                context = context,
                                                agentId = agentId,
                                                agentName = agent.name,
                                                interactive = true,
                                                handoffRequestId = reqId
                                            )
                                        }
                                        rowActionController.onClickBotChip = { targetBot ->
                                            RokBotHaptics.tick(hostView)
                                            if (targetBot.id != agentId) {
                                                onOpenBotChat(targetBot.id)
                                            }
                                        }
                                        rowActionController.onClickAgentAttribution = { peerId, peerBot, peerName ->
                                            RokBotHaptics.tick(hostView)
                                            val cb = onOpenAgentExchange
                                            if (cb != null) {
                                                cb(agentId, peerId, peerName)
                                            } else {
                                                activeAgentExchangeTarget = Triple(peerId, peerBot, peerName)
                                            }
                                        }
                                        rowActionController.onPointerActiveChange = { active -> rowPointerActiveRef.set(active) }
                                        rowActionController.isListScrolling = { listState.isScrollInProgress }
                                        rowActionController.listScrollAnchor = { listState.firstVisibleItemIndex to listState.firstVisibleItemScrollOffset }
                                    }
                                    val stableRowCallbacks = remember(rowActionController) {
                                        StableRowCallbacks(rowActionController)
                                    }
                                    CompositionLocalProvider(
                                        LocalChatScrollSignal provides scrollSignal,
                                        LocalAgentMentionLookup provides hoistedMentionLookup
                                    ) {
                                    LazyColumn(
                                        state = listState,
                                        reverseLayout = true,
                                        modifier = Modifier
                                            .fillMaxSize()
                                            .then(
                                                if (effectiveTranscriptAlpha < 1f) {
                                                    Modifier.graphicsLayer { alpha = effectiveTranscriptAlpha }
                                                } else {
                                                    Modifier
                                                }
                                            )
                                            .nestedScroll(scrollPinNestedConnection),
                                        contentPadding = PaddingValues(
                                            start = 14.dp,
                                            end = 14.dp,
                                            top = floatingTopInset + 10.dp,
                                            bottom = if (isMultiSelect) navBarBottom + 78.dp else measuredDockHeightDp + extraBottomClearanceDp
                                        ),
                                        verticalArrangement = Arrangement.spacedBy(0.dp)
                                    ) {
                                        item(key = "living_bot_activity_row", contentType = "living_bot_activity") {
                                            val isActivityCovered = longPressTarget != null ||
                                                lightboxTarget != null ||
                                                activeVoiceReceipt != null ||
                                                activeVoiceMemoTarget != null ||
                                                stagedPreviewRef != null ||
                                                forwardingImageItem != null ||
                                                forwardingTextPrompt != null
                                            ChatLivingActivityFooterSlot(
                                                agent = agent,
                                                allAgents = stableAgents,
                                                gatewayUrl = gatewayUrl,
                                                activeGroupMembers = activeGroupMembers,
                                                isRunning = effectiveIsRunning,
                                                hasStreamingEntry = hasStreamingEntry,
                                                tailUserFailed = tailUserFailed,
                                                hasPendingAction = hasPendingAction,
                                                hasTurnErrorTail = hasTurnErrorTail,
                                                activeSubagentSpawning = activeSubagentSpawning,
                                                activeToolName = activeToolName,
                                                isMultiSelect = isMultiSelect,
                                                isCovered = isActivityCovered || showActivityPopover || showTaskProgressPopover,
                                                hapticsEnabled = homeState.hapticsEnabled,
                                                onToggleActivityPopover = {
                                                    showTaskProgressPopover = false
                                                    showActivityPopover = !showActivityPopover
                                                },
                                                onVisibilityChange = { vis ->
                                                    hasBottomActivityIndicator = vis
                                                    if (!vis) showActivityPopover = false
                                                }
                                            )
                                        }

                                        itemsIndexed(
                                            items = displayRowsReversed,
                                            key = { _, row -> row.key },
                                            contentType = { _, row ->
                                                when (row) {
                                                    is ChatRowModel.TimestampHeader -> "timestamp_header"
                                                    is ChatRowModel.NewUnreadDivider -> "new_unread_divider"
                                                    is ChatRowModel.QueuedDivider -> "queued_divider"
                                                    is ChatRowModel.ApprovalStackRow -> "approval_stack"
                                                    is ChatRowModel.AgentCommRow -> "agent_comm"
                                                    is ChatRowModel.EntryRow -> when (val entry = row.item) {
                                                        is NormalizedChatItem.MessageBubble -> when {
                                                            entry.isUser -> "msg_user"
                                                            entry.attachments.isNotEmpty() -> "msg_assistant_media"
                                                            entry.content.contains("```") || entry.content.contains("$$") -> "msg_assistant_code_math"
                                                            entry.content.contains('|') && entry.content.contains("---") -> "msg_assistant_table"
                                                            entry.content.contains("http://") || entry.content.contains("https://") || entry.content.contains("/plugins/") -> "msg_assistant_links"
                                                            entry.content.length > 600 -> "msg_assistant_long_text"
                                                            else -> "msg_assistant_text"
                                                        }
                                                        is NormalizedChatItem.UserAttachmentTile -> "user_attachment"
                                                        is NormalizedChatItem.ReasoningCard -> "reasoning"
                                                        is NormalizedChatItem.ToolGroup -> "tool_group"
                                                        is NormalizedChatItem.ApprovalCard -> "approval"
                                                        is NormalizedChatItem.FormCard -> "form"
                                                        is NormalizedChatItem.HandoffBanner -> "handoff"
                                                        is NormalizedChatItem.SubagentRow -> "subagent"
                                                        is NormalizedChatItem.CompactionDivider -> "compaction"
                                                        is NormalizedChatItem.TurnErrorChip -> "turn_error"
                                                        is NormalizedChatItem.VoiceCallReceipt -> "voice_call_receipt"
                                                        is NormalizedChatItem.RoutineSuggestionCard -> "routine_suggestion"
                                                        is NormalizedChatItem.RichCard -> "rich_card"
                                                        else -> "entry_other"
                                                    }
                                                }
                                            }
                                        ) { _, row ->
                                            when (row) {
                                                is ChatRowModel.TimestampHeader -> {
                                                    Box(
                                                        modifier = Modifier
                                                            .fillMaxWidth()
                                                            .padding(top = 22.dp, bottom = 16.dp),
                                                        contentAlignment = Alignment.Center
                                                    ) {
                                                        Text(
                                                            text = row.label,
                                                            color = colors.textMuted,
                                                            fontSize = 12.sp,
                                                            style = TextStyle(fontFeatureSettings = "tnum")
                                                        )
                                                    }
                                                }
                                                is ChatRowModel.NewUnreadDivider -> {
                                                    Row(
                                                        modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
                                                        verticalAlignment = Alignment.CenterVertically
                                                    ) {
                                                        HorizontalDivider(modifier = Modifier.weight(1f), thickness = 1.dp, color = colors.blueAccent)
                                                        Text(
                                                            text = tr("新消息", "NEW"),
                                                            color = colors.blueAccent,
                                                            fontSize = 11.sp,
                                                            fontWeight = FontWeight.Bold,
                                                            modifier = Modifier.padding(horizontal = 10.dp)
                                                        )
                                                        HorizontalDivider(modifier = Modifier.weight(1f), thickness = 1.dp, color = colors.blueAccent)
                                                    }
                                                }
                                                is ChatRowModel.QueuedDivider -> {
                                                    Row(
                                                        modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
                                                        verticalAlignment = Alignment.CenterVertically
                                                    ) {
                                                        HorizontalDivider(modifier = Modifier.weight(1f), thickness = 0.8.dp, color = colors.border)
                                                        Text(
                                                            text = tr("待发送队列", "queued"),
                                                            color = colors.textMuted,
                                                            fontSize = 11.sp,
                                                            fontWeight = FontWeight.Medium,
                                                            modifier = Modifier.padding(horizontal = 10.dp)
                                                        )
                                                        HorizontalDivider(modifier = Modifier.weight(1f), thickness = 0.8.dp, color = colors.border)
                                                    }
                                                }
                                                is ChatRowModel.AgentCommRow -> {
                                                    AgentCommEventRow(
                                                        peers = row.peers,
                                                        allAgents = stableAgents,
                                                        gatewayUrl = gatewayUrl,
                                                        messageCount = row.messageCount,
                                                        onClick = {
                                                            RokBotHaptics.tick(hostView)
                                                            if (onOpenAgentExchange != null) {
                                                                onOpenAgentExchange(agentId, row.primaryPeerId, row.primaryPeerName)
                                                            } else {
                                                                val peerBot = homeState.agents.find { it.id == row.primaryPeerId }
                                                                activeAgentExchangeTarget = Triple(row.primaryPeerId, peerBot, row.primaryPeerName)
                                                            }
                                                        },
                                                        modifier = Modifier.padding(vertical = 4.dp)
                                                    )
                                                }
                                                is ChatRowModel.ApprovalStackRow -> {
                                                    Box(
                                                        modifier = Modifier
                                                            .fillMaxWidth()
                                                            .padding(top = 18.dp)
                                                    ) {
                                                        ApprovalStackCard(
                                                            items = row.items,
                                                            onResolve = { card, decision, extra ->
                                                                withContext(Dispatchers.IO) {
                                                                    runCatching {
                                                                        repository.api.resolveApproval(
                                                                            agentId = agentId,
                                                                            entryId = card.entryId,
                                                                            approvalType = card.approvalType,
                                                                            decision = decision,
                                                                            extraPayload = extra,
                                                                            requestId = card.requestId
                                                                        )
                                                                        repository.markApprovalResolvedLocally(
                                                                            agentId = agentId,
                                                                            entryId = card.entryId,
                                                                            approvalType = card.approvalType,
                                                                            decision = decision
                                                                        )
                                                                        Unit
                                                                    }
                                                                }
                                                            },
                                                            onOpenComputer = { reqId ->
                                                                NativeActivityLauncher.launchComputerViewer(
                                                                    context = context,
                                                                    agentId = agentId,
                                                                    agentName = agent.name,
                                                                    interactive = true,
                                                                    handoffRequestId = reqId
                                                                )
                                                            }
                                                        )
                                                    }
                                                }
                                                is ChatRowModel.EntryRow -> {
                                                    val isLifted = longPressTarget?.itemKey == row.item.key ||
                                                        liftedItemKeyHeld == row.item.key
                                                    val quotedItem = (row.item as? NormalizedChatItem.MessageBubble)?.replyTo?.let { entryById[it] }
                                                    val quotedBubble = quotedItem as? NormalizedChatItem.MessageBubble
                                                    val quotedAttachment = quotedBubble?.attachments?.firstOrNull()
                                                    val quotedPreview = remember(quotedItem) {
                                                        quotedItem?.let {
                                                            val cleaned = TranscriptNormalizer.stripMarkdownForPreview(extractItemCopyText(it))
                                                            cleaned.lineSequence().firstOrNull { l -> l.isNotBlank() }?.take(120)
                                                        }
                                                    }
                                                    val quotedAuthor = remember(quotedBubble, row.item, agentNameById, agent.name, agent.isGroup, quotedPreview, isZh) {
                                                        quotedBubble?.let { qb ->
                                                            val rowIsUser = (row.item as? NormalizedChatItem.MessageBubble)?.isUser == true
                                                            if (agent.isGroup) {
                                                                if (qb.isUser) trZh(isZh, "你", "You")
                                                                else {
                                                                    val liveName = qb.author?.id?.takeIf { it.isNotBlank() }
                                                                        ?.let { aid -> agentNameById[aid]?.takeIf { it.isNotBlank() } }
                                                                    liveName ?: qb.senderName?.takeIf { it.isNotBlank() } ?: qb.author?.name?.takeIf { it.isNotBlank() } ?: agent.name
                                                                }
                                                            } else if (!rowIsUser && qb.isUser && !quotedPreview.isNullOrBlank()) {
                                                                trZh(isZh, "你", "You")
                                                            } else {
                                                                null
                                                            }
                                                        }
                                                    }
                                                    val shouldAnimateArrival = remember(row.key) {
                                                        arrivalAnimTracker.consumeIfPending(row.item.entryId)
                                                    }
                                                    val reducedMotion = LocalReducedMotion.current
                                                    val animateEntrance = shouldAnimateArrival && !reducedMotion
                                                    val entranceOffsetPx = with(density) { 12.dp.toPx() }
                                                    val entranceModifier = if (animateEntrance) {
                                                        val entranceProgress = remember(row.key) { Animatable(0f) }
                                                        LaunchedEffect(row.key) {
                                                            entranceProgress.animateTo(
                                                                targetValue = 1f,
                                                                animationSpec = tween(
                                                                    durationMillis = 260,
                                                                    easing = CubicBezierEasing(0.33f, 1f, 0.68f, 1f)
                                                                )
                                                            )
                                                            arrivalAnimTracker.markDone(row.item.entryId)
                                                        }
                                                        Modifier.graphicsLayer {
                                                            val p = entranceProgress.value
                                                            val scale = 1f - (1f - p) * 0.011f
                                                            alpha = p
                                                            translationY = (1f - p) * entranceOffsetPx
                                                            scaleX = scale
                                                            scaleY = scale
                                                        }
                                                    } else {
                                                        Modifier
                                                    }
                                                    val isRowSelected = isMultiSelect && (row.item.entryId in selectedIds)
                                                    val isRowHighlighted = highlightEntryId != null && highlightEntryId == row.item.entryId
                                                    val canLongPressRow = remember(row.item) { canLongPressItem(row.item) }
                                                    val rowCallbackTarget = remember(stableRowCallbacks, row.item, row.isSameRunAsPrev, row.isSameRunAsNext) {
                                                        stableRowCallbacks.forRow(row)
                                                    }
                                                    Box(
                                                        modifier = Modifier
                                                            .fillMaxWidth()
                                                            .padding(top = if (row.isSameRunAsPrev) 12.dp else 20.dp)
                                                            .then(entranceModifier)
                                                    ) {
                                                        TranscriptEntryRowWrapper(
                                                            item = row.item,
                                                            showGroupAuthor = row.showGroupAuthor,
                                                            isGroupChat = agent.isGroup,
                                                            allAgents = stableAgents,
                                                            agentId = agentId,
                                                            gatewayUrl = gatewayUrl,
                                                            repository = repository,
                                                            isMultiSelect = isMultiSelect,
                                                            isSelected = isRowSelected,
                                                            isLifted = isLifted,
                                                            liftedMediaKey = if (isLifted) (longPressTarget?.mediaTargetKey ?: longPressTarget?.captionTargetKey) else null,
                                                            isHighlighted = isRowHighlighted,
                                                            currentUserId = currentUserId,
                                                            quotedPreview = quotedPreview,
                                                            quotedAuthor = quotedAuthor,
                                                            quotedAttachment = quotedAttachment,
                                                            onClickQuote = rowCallbackTarget.onClickQuote,
                                                            onClickGroupMember = stableRowCallbacks.onClickGroupMember,
                                                            onClickBotChip = stableRowCallbacks.onClickBotChip,
                                                            onClickAgentAttribution = stableRowCallbacks.onClickAgentAttribution,
                                                            onOpenVoiceReceipt = stableRowCallbacks.onOpenVoiceReceipt,
                                                            onOpenVoiceMemoTranscript = null,
                                                            onToggleReaction = rowCallbackTarget.onToggleReaction,
                                                            onDoubleTapLike = rowCallbackTarget.onDoubleTapLike,
                                                            onRetryTurn = rowCallbackTarget.onRetryTurn,
                                                            peekOffsetPx = 0f,
                                                            peekThresholdPx = peekThresholdPx,
                                                            swipeController = swipeController,
                                                            onPointerActiveChange = stableRowCallbacks.onPointerActiveChange,
                                                            isListScrolling = stableRowCallbacks.isListScrolling,
                                                            listScrollAnchor = stableRowCallbacks.listScrollAnchor,
                                                            timeZone = timeZone,
                                                            edgeExclusionPx = edgeExclusionPx,
                                                            hapticsEnabled = homeState.hapticsEnabled,
                                                            isSameRunAsPrev = row.isSameRunAsPrev,
                                                            isSameRunAsNext = row.isSameRunAsNext,
                                                            attributionPeersOverride = row.attributionPeersOverride,
                                                            suppressAttribution = row.suppressAttribution,
                                                            onToggleSelect = rowCallbackTarget.onToggleSelect,
                                                            canLongPress = canLongPressRow,
                                                            onLongPress = rowCallbackTarget.onLongPress,
                                                            onSwipeQuote = rowCallbackTarget.onSwipeQuote,
                                                            onRetryFailed = rowCallbackTarget.onRetryFailed,
                                                            onOpenImage = stableRowCallbacks.onOpenImage,
                                                            onOpenImageGallery = stableRowCallbacks.onOpenImageGallery,
                                                            liftBridge = liftBridge,
                                                            onOpenComputer = stableRowCallbacks.onOpenComputer
                                                        )
                                                    }
                                                }
                                            }
                                        }

                                        if (chatState.isLoadingOlder) {
                                            item(key = "loading_older_spinner") {
                                                Box(
                                                    modifier = Modifier.fillMaxWidth().padding(12.dp),
                                                    contentAlignment = Alignment.Center
                                                ) {
                                                    CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                                                }
                                            }
                                        } else if (chatState.olderLoadError != null && chatState.nextBeforeSeq != null) {
                                            item(key = "older_load_error_retry") {
                                                Box(
                                                    modifier = Modifier.fillMaxWidth().padding(vertical = 10.dp),
                                                    contentAlignment = Alignment.Center
                                                ) {
                                                    Surface(
                                                        shape = RoundedCornerShape(999.dp),
                                                        color = colors.bgSurface2,
                                                        border = BorderStroke(1.dp, colors.border),
                                                        modifier = Modifier.clickable {
                                                            RokBotHaptics.tick(hostView)
                                                            scope.launch { repository.loadOlderMessages() }
                                                        }
                                                    ) {
                                                        Row(
                                                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp),
                                                            verticalAlignment = Alignment.CenterVertically,
                                                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                                                        ) {
                                                            Icon(
                                                                imageVector = Icons.Rounded.Refresh,
                                                                contentDescription = null,
                                                                tint = colors.textSecondary,
                                                                modifier = Modifier.size(14.dp)
                                                            )
                                                            Text(
                                                                text = trZh(isZh, "加载更早记录失败 · 点击重试", "Failed to load older · Tap to retry"),
                                                                color = colors.textSecondary,
                                                                fontSize = 12.sp,
                                                                fontWeight = FontWeight.Medium
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    }
                                }
                            }
                        }

                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .zIndex(1f)
                        ) {
                                ImePinToBottomEffect(
                                    scrollModeState = scrollModeState,
                                    initialScrollSettled = initialScrollSettled,
                                    isRowPointerActive = { rowPointerActiveRef.get() },
                                    hasRows = displayRowsReversed.isNotEmpty() || effectiveIsRunning,
                                    composerDockHeightPx = composerDockHeightPx,
                                    listState = listState
                                )

                                // Floating Multi-Select Bottom Pill (`N selected | Copy | Forward | Select All / Clear | Cancel | Delete`)
                                androidx.compose.animation.AnimatedVisibility(
                                    visible = isMultiSelect,
                                    modifier = Modifier
                                        .align(Alignment.BottomCenter)
                                        .navigationBarsPadding()
                                        .padding(horizontal = 12.dp, vertical = 14.dp)
                                ) {
                                    MultiSelectBottomPill(
                                        selectedCount = selectedIds.size,
                                        allSelected = allDeletableIds.isNotEmpty() && selectedIds.size >= allDeletableIds.size,
                                        onToggleSelectAll = {
                                            if (selectedIds.size >= allDeletableIds.size && allDeletableIds.isNotEmpty()) {
                                                selectedIds.clear()
                                            } else {
                                                selectedIds.clear()
                                                selectedIds.addAll(allDeletableIds)
                                            }
                                        },
                                        onCopySelected = {
                                            val chosen = selectedIds.toSet()
                                            val combined = chatState.normalizedItems
                                                .filter { it.entryId in chosen }
                                                .mapNotNull { extractItemCopyText(it).takeIf { txt -> txt.isNotBlank() } }
                                                .joinToString("\n\n")
                                            if (combined.isNotBlank()) {
                                                copyToClipboard(context, combined)
                                                RokBotHaptics.confirm(hostView)
                                                Toast.makeText(
                                                    context,
                                                    trZh(isZh, "已复制 ${chosen.size} 条消息", "Copied ${chosen.size} messages"),
                                                    Toast.LENGTH_SHORT
                                                ).show()
                                                isMultiSelect = false
                                                selectedIds.clear()
                                            }
                                        },
                                        onForwardSelected = {
                                            val chosen = selectedIds.toSet()
                                            val combined = chatState.normalizedItems
                                                .filter { it.entryId in chosen }
                                                .mapNotNull { extractItemCopyText(it).takeIf { txt -> txt.isNotBlank() } }
                                                .joinToString("\n\n")
                                            if (combined.isNotBlank()) {
                                                forwardingTextPrompt = combined
                                            }
                                        },
                                        onCancel = {
                                            isMultiSelect = false
                                            selectedIds.clear()
                                        },
                                        onDelete = {
                                            if (selectedIds.isNotEmpty()) {
                                                pendingDeleteIds = selectedIds.toList()
                                                pendingDeletePreview = null
                                                pendingDeleteWasMultiSelect = true
                                                deleteError = null
                                            }
                                        }
                                    )
                                }

                                // Floating Task Progress Popover anchored beneath ChatTopBar
                                if (taskCapsuleEnabled && showTaskProgressPopover) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxSize()
                                            .clickable(
                                                interactionSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() },
                                                indication = null
                                            ) { showTaskProgressPopover = false }
                                    )
                                    FloatingTaskProgressPopover(
                                        agent = agent,
                                        isRunning = effectiveIsRunning,
                                        snapshot = taskProgressSnapshot,
                                        loading = loadingTaskProgress,
                                        projection = sessionProjection,
                                        activeToolName = activeToolName,
                                        actionBusy = activityActionBusy,
                                        onPlanDecision = handlePlanDecision,
                                        onGoalAction = handleGoalAction,
                                        onClose = { showTaskProgressPopover = false },
                                        onNudge = { kind ->
                                            RokBotHaptics.tick(hostView)
                                            scope.launch {
                                                val res = withContext(Dispatchers.IO) {
                                                    runCatching {
                                                        HostApiClient.nudgeAgentTask(
                                                            context,
                                                            agentId,
                                                            JSONObject().put("action", kind)
                                                        )
                                                    }
                                                }
                                                res.onSuccess {
                                                    Toast.makeText(
                                                        context,
                                                        if (kind == "resume") trZh(isZh, "已请求继续推进", "Requested resume")
                                                        else trZh(isZh, "已催看进度", "Asked for status update"),
                                                        Toast.LENGTH_SHORT
                                                    ).show()
                                                }.onFailure { err ->
                                                    Toast.makeText(context, err.message ?: trZh(isZh, "操作失败", "Failed"), Toast.LENGTH_SHORT).show()
                                                }
                                            }
                                        },
                                        onOpenFullTaskProgress = {
                                            showTaskProgressPopover = false
                                            NativeActivityLauncher.launchTaskProgress(context, agentId, agent.name)
                                        },
                                        modifier = Modifier
                                            .align(Alignment.TopEnd)
                                            .padding(top = statusBarTop + 64.dp, start = 36.dp, end = 14.dp)
                                    )
                                }

                                // Lightweight Desktop-parity Task Progress Popover triggered by tapping the bottom-left dynamic Bot
                                ActivityProgressPopoverOverlay(
                                    visible = showActivityPopover && hasBottomActivityIndicator,
                                    agent = agent,
                                    allAgents = homeState.agents,
                                    gatewayUrl = gatewayUrl,
                                    isRunning = effectiveIsRunning,
                                    projection = sessionProjection,
                                    activeToolName = activeToolName,
                                    actionBusy = activityActionBusy,
                                    hapticsEnabled = homeState.hapticsEnabled,
                                    dockBottomClearanceDp = measuredDockHeightDp.value.dp + 8.dp,
                                    onPlanDecision = handlePlanDecision,
                                    onGoalAction = handleGoalAction,
                                    onDismiss = { showActivityPopover = false }
                                )

                                // Immersive translucent PaperFade gradient header (messages scroll behind status bar & floating pills)
                                if (isTopBarFloating) {
                                    val headerFadeHeight = statusBarTop + 82.dp +
                                        (if (showFindBar) 56.dp else 0.dp) +
                                        (if (ttsState != null) 42.dp else 0.dp)
                                    Box(
                                        modifier = Modifier
                                            .align(Alignment.TopCenter)
                                            .fillMaxWidth()
                                            .height(headerFadeHeight)
                                            .background(
                                                Brush.verticalGradient(
                                                    colorStops = arrayOf(
                                                        0.0f to colors.bgPaper.copy(alpha = 0.88f),
                                                        0.42f to colors.bgPaper.copy(alpha = 0.52f),
                                                        0.78f to colors.bgPaper.copy(alpha = 0.14f),
                                                        1.0f to Color.Transparent
                                                    )
                                                )
                                            )
                                    )

                                    Column(
                                        modifier = Modifier
                                            .align(Alignment.TopCenter)
                                            .fillMaxWidth()
                                            .statusBarsPadding()
                                    ) {
                                        TopHeaderContent()
                                    }
                                }

                                // Top-floating "Jump to unread ↑" capsule pill when unread divider is above viewport
                                LaunchedEffect(lazyDividerIdx, listState, initialScrollSettled, hasSeenUnreadDivider) {
                                    if (!initialScrollSettled || hasSeenUnreadDivider || lazyDividerIdx < 0) return@LaunchedEffect
                                    snapshotFlow { listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index }
                                        .collect { lastVisible ->
                                            if (lastVisible != null && lastVisible >= lazyDividerIdx) {
                                                hasSeenUnreadDivider = true
                                            }
                                        }
                                }
                                ChatJumpToUnreadPillSlot(
                                    lazyDividerIdx = lazyDividerIdx,
                                    listState = listState,
                                    isMultiSelect = isMultiSelect,
                                    showFindBar = showFindBar,
                                    hasSeenUnreadDivider = hasSeenUnreadDivider,
                                    initialScrollSettled = initialScrollSettled,
                                    onJumpToUnread = {
                                        if (homeState.hapticsEnabled) RokBotHaptics.lightClick(hostView)
                                        hasSeenUnreadDivider = true
                                        if (lazyDividerIdx >= 0) {
                                            val dividerOffset = computeUnreadDividerScrollOffset(
                                                viewportHeightPx = listState.layoutInfo.viewportSize.height,
                                                fallbackViewportHeightPx = fallbackChatViewportPx,
                                                topInsetPx = listState.layoutInfo.afterContentPadding,
                                                bottomInsetPx = listState.layoutInfo.beforeContentPadding
                                            )
                                            scrollModeState.value = resolveScrollModeAfterJumpToUnread()
                                            scope.launch { listState.animateScrollToItem(lazyDividerIdx, dividerOffset) }
                                        }
                                    },
                                    modifier = Modifier
                                        .align(Alignment.TopCenter)
                                        .padding(top = floatingTopInset + 8.dp)
                                        .zIndex(3f)
                                )

                                // Floating jump-to-bottom FAB kept outside bottom_dock so showing/hiding
                                // never changes LazyColumn contentPadding or triggers scroll jank; lifts
                                // smoothly above the floating suggestions strip when visible.
                                ChatJumpToBottomFabSlot(
                                    listState = listState,
                                    jumpThresholdPx = jumpThresholdPx,
                                    arrivalCount = unviewedArrivalIds.size,
                                    unreadCount = 0,
                                    isMultiSelect = isMultiSelect,
                                    isZh = isZh,
                                    measuredDockHeightDp = measuredDockHeightDp.value,
                                    hasFloatingOverlay = composerFloatingOverlayState.hasVisibleOverlay,
                                    onJumpToFirstArrival = {
                                        val visibleIdSet = extractTrackableVisibleArrivalIds(rowsState.value).toSet()
                                        val targetId = unviewedArrivalIds.firstOrNull { it in visibleIdSet }
                                        unviewedArrivalIds.clear()
                                        scope.launch {
                                            val jumped = targetId != null && jumpToEntry(targetId, pulseHighlight = true, allowLoadOlder = false)
                                            if (!jumped) {
                                                scrollModeState.value = ChatScrollMode.PINNED_BOTTOM
                                                listState.animateScrollToItem(0)
                                            }
                                        }
                                    },
                                    onJumpToBottom = {
                                        scrollModeState.value = ChatScrollMode.PINNED_BOTTOM
                                        unviewedArrivalIds.clear()
                                        scope.launch { listState.animateScrollToItem(0) }
                                    },
                                    modifier = Modifier
                                        .align(Alignment.BottomCenter)
                                        .zIndex(2f)
                                )
                        }
                    }
                }
                }
            }
            } // end blur backdrop container

            val showBackdropScrim by remember {
                derivedStateOf { longPressTarget != null || backdropScrimAlpha.value > 0.005f }
            }
            if (showBackdropScrim) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .zIndex(55f)
                        .graphicsLayer { alpha = backdropScrimAlpha.value }
                        .background(
                            if (colors.isDark) Color.Black.copy(alpha = 0.56f)
                            else Color.Black.copy(alpha = 0.28f)
                        )
                )
            }

            // Flagship long-press overlay (`MessageLiftMenu`, inline for continuous hold-slide-release)
            longPressTarget?.let { target ->
                val liveItem = chatState.normalizedItems.firstOrNull { it.key == target.itemKey }
                if (liveItem == null) {
                    LaunchedEffect(target) {
                        liftBridge.reset()
                        longPressTarget = null
                    }
                } else {
                    val bubble = liveItem as? NormalizedChatItem.MessageBubble
                    val tile = liveItem as? NormalizedChatItem.UserAttachmentTile
                    val reacted = (bubble?.reactions ?: tile?.reactions)
                        ?.filterValues { currentUserId in it }
                        ?.keys
                        ?: emptySet()
                    Box(modifier = Modifier.fillMaxSize().zIndex(60f)) {
                    MessageLongPressOverlay(
                        target = target,
                        reactedEmojis = reacted,
                        actions = computeOverlayActionsForTarget(
                            item = liveItem,
                            mediaAttachment = target.mediaAttachment,
                            isMediaOnlyEntry = target.isMediaOnlyEntry,
                            captionText = target.captionText
                        ),
                        onDismiss = {
                            liftBridge.reset()
                            longPressTarget = null
                        },
                        onReact = { emoji -> toggleReaction(liveItem.entryId, emoji) },
                        liftBridge = liftBridge,
                        inlineMode = true,
                        onAction = { actionId ->
                            when (actionId) {
                                OverlayActions.ViewImage.id -> {
                                    val ref = target.mediaAttachment
                                    if (ref != null) {
                                        scope.launch {
                                            val resolved = resolveAttachmentImageSource(ref, agentId, repository, context = context)
                                            if (resolved != null) {
                                                lightboxTarget = listOf(
                                                    MediaLightboxItem(
                                                        source = stripThumbnailQueryParams(resolved.first),
                                                        name = ref.resolvedName,
                                                        mimeType = ref.resolvedMime ?: "image/png",
                                                        headers = resolved.second,
                                                        rawPath = ref.resolvedPath
                                                    )
                                                ) to 0
                                            } else {
                                                Toast.makeText(context, trZh(isZh, "无法打开图片", "Unable to open image"), Toast.LENGTH_SHORT).show()
                                            }
                                        }
                                    }
                                }
                                OverlayActions.PlayVideo.id -> {
                                    val ref = target.mediaAttachment
                                    if (ref != null) {
                                        scope.launch {
                                            val spec = resolvePlaybackSpec(context, ref, agentId, repository)
                                            if (spec != null) {
                                                lightboxTarget = listOf(
                                                    MediaLightboxItem(
                                                        source = spec.first.toString(),
                                                        name = ref.resolvedName,
                                                        mimeType = ref.resolvedMime ?: "video/mp4",
                                                        headers = spec.second,
                                                        isVideo = true,
                                                        durationMs = ref.resolvedDurationMs,
                                                        rawPath = ref.resolvedPath
                                                    )
                                                ) to 0
                                            } else {
                                                Toast.makeText(context, trZh(isZh, "无法播放视频", "Unable to play video"), Toast.LENGTH_SHORT).show()
                                            }
                                        }
                                    }
                                }
                                OverlayActions.ShareMedia.id -> {
                                    val ref = target.mediaAttachment ?: firstMediaAttachment(liveItem)
                                    if (ref != null) {
                                        scope.launch {
                                            val ok = exportAttachmentToMediaStoreOrShare(context, ref, agentId, repository, saveToGallery = false)
                                            if (!ok) {
                                                Toast.makeText(context, trZh(isZh, "无法分享此媒体", "Unable to share media"), Toast.LENGTH_SHORT).show()
                                            }
                                        }
                                    }
                                }
                                OverlayActions.Copy.id -> {
                                    copyToClipboard(context, target.captionText ?: extractItemCopyText(liveItem))
                                    RokBotHaptics.confirm(hostView)
                                    Toast.makeText(context, if (isZh) "已复制" else "Copied", Toast.LENGTH_SHORT).show()
                                }
                                OverlayActions.CopyTable.id -> {
                                    val csv = bubble?.let { formatFirstMarkdownTable(it.content) }
                                    if (!csv.isNullOrBlank()) {
                                        copyToClipboard(context, csv)
                                        RokBotHaptics.confirm(hostView)
                                        Toast.makeText(context, trZh(isZh, "已复制表格", "Table copied"), Toast.LENGTH_SHORT).show()
                                    }
                                }
                                OverlayActions.CopyMarkdown.id -> {
                                    val md = bubble?.let { formatFirstMarkdownTableAsMarkdown(it.content) }
                                    if (!md.isNullOrBlank()) {
                                        copyToClipboard(context, md)
                                        RokBotHaptics.confirm(hostView)
                                        Toast.makeText(context, trZh(isZh, "已复制 Markdown", "Markdown copied"), Toast.LENGTH_SHORT).show()
                                    }
                                }
                                OverlayActions.CopyLink.id -> {
                                    val url = extractExternalUrls(extractItemCopyText(liveItem), maxCount = 1).firstOrNull()
                                    if (!url.isNullOrBlank()) {
                                        copyToClipboard(context, url)
                                        RokBotHaptics.confirm(hostView)
                                        Toast.makeText(context, if (isZh) "已复制链接" else "Link copied", Toast.LENGTH_SHORT).show()
                                    }
                                }
                                OverlayActions.SelectText.id -> {
                                    selectTextContent = target.captionText ?: extractItemCopyText(liveItem)
                                }
                                OverlayActions.OpenFullScreen.id -> {
                                    fullScreenMessageContent = extractItemCopyText(liveItem)
                                }
                                OverlayActions.CopyImage.id -> {
                                    val ref = target.mediaAttachment ?: firstMediaAttachment(liveItem)
                                    if (ref != null) {
                                        scope.launch {
                                            val resolved = resolveMediaBytes(ref)
                                            val ok = resolved != null && copyImageBytesToClipboard(context, resolved.first, ref.resolvedName)
                                            if (ok) {
                                                RokBotHaptics.confirm(hostView)
                                                Toast.makeText(context, trZh(isZh, "已复制图片", "Image copied"), Toast.LENGTH_SHORT).show()
                                            } else {
                                                RokBotHaptics.reject(hostView)
                                                Toast.makeText(context, trZh(isZh, "复制图片失败", "Failed to copy image"), Toast.LENGTH_SHORT).show()
                                            }
                                        }
                                    }
                                }
                                OverlayActions.SaveMedia.id -> {
                                    val ref = target.mediaAttachment ?: firstMediaAttachment(liveItem)
                                    if (ref != null) {
                                        scope.launch {
                                            val resolved = resolveMediaBytes(ref)
                                            val ok = resolved != null && saveMediaBytesToDevice(
                                                context,
                                                resolved.first,
                                                ref.resolvedName,
                                                resolved.second
                                            )
                                            if (ok) {
                                                RokBotHaptics.confirm(hostView)
                                                Toast.makeText(context, trZh(isZh, "已保存到相册/下载", "Saved to device"), Toast.LENGTH_SHORT).show()
                                            } else {
                                                RokBotHaptics.reject(hostView)
                                                Toast.makeText(context, trZh(isZh, "保存媒体失败", "Failed to save media"), Toast.LENGTH_SHORT).show()
                                            }
                                        }
                                    }
                                }
                                OverlayActions.Reply.id -> {
                                    val replyEntryId = target.captionSourceEntryId
                                        ?: target.mediaAttachment?.sourceEntryId
                                        ?: liveItem.entryId
                                    val excerpt = target.mediaAttachment?.let { ref ->
                                        val label = if (isVideoAttachment(ref)) trZh(isZh, "[视频]", "[Video]") else trZh(isZh, "[图片]", "[Image]")
                                        "$label ${ref.resolvedName}"
                                    } ?: target.captionText?.take(140)
                                        ?: resolveReplyExcerpt(liveItem, isZh)
                                    if (excerpt.isNotBlank()) {
                                        val author = when {
                                            bubble == null -> null
                                            bubble.isUser -> trZh(isZh, "你", "You")
                                            else -> {
                                                val liveName = bubble.author?.id?.takeIf { it.isNotBlank() }
                                                    ?.let { aid -> homeState.agents.find { it.id == aid }?.name?.takeIf { it.isNotBlank() } }
                                                liveName ?: bubble.senderName?.takeIf { it.isNotBlank() } ?: bubble.author?.name?.takeIf { it.isNotBlank() } ?: agent.name
                                            }
                                        }
                                        quoteState = QuoteState(replyEntryId, excerpt, author)
                                        triggerDraftSave()
                                        focusComposerIme()
                                    }
                                }
                                OverlayActions.MarkUnread.id -> {
                                    scope.launch {
                                        repository.markEntryUnread(agentId, liveItem.entryId)
                                            .onSuccess {
                                                RokBotHaptics.confirm(hostView)
                                                Toast.makeText(context, trZh(isZh, "已标为未读", "Marked as unread"), Toast.LENGTH_SHORT).show()
                                            }
                                            .onFailure { err ->
                                                RokBotHaptics.reject(hostView)
                                                Toast.makeText(context, err.message ?: trZh(isZh, "操作失败", "Failed"), Toast.LENGTH_SHORT).show()
                                            }
                                    }
                                }
                                OverlayActions.BranchThread.id -> {
                                    scope.launch {
                                        runCatching { repository.api.branchConversation(agentId, liveItem.entryId) }
                                            .onSuccess { res ->
                                                RokBotHaptics.confirm(hostView)
                                                val branchId = res.agent?.id?.takeIf { it.isNotBlank() }
                                                val branchedName = res.agent?.name?.takeIf { it.isNotBlank() }
                                                Toast.makeText(
                                                    context,
                                                    if (branchedName != null) trZh(isZh, "已创建分支对话：$branchedName", "Branched: $branchedName")
                                                    else trZh(isZh, "已创建分支对话", "Branch conversation created"),
                                                    Toast.LENGTH_SHORT
                                                ).show()
                                                if (branchId != null) {
                                                    onOpenBotChat(branchId)
                                                }
                                            }
                                            .onFailure { err ->
                                                RokBotHaptics.reject(hostView)
                                                Toast.makeText(context, err.message ?: trZh(isZh, "创建分支失败", "Branch failed"), Toast.LENGTH_SHORT).show()
                                            }
                                    }
                                }
                                OverlayActions.ReadAloud.id -> readAloud(target.captionText ?: extractItemCopyText(liveItem))
                                OverlayActions.Edit.id -> {
                                    if (bubble != null) {
                                        quoteState = null
                                        editingState = EditingMessageState(bubble.entryId, bubble.content)
                                        textValue = TextFieldValue(bubble.content, TextRange(bubble.content.length))
                                        focusComposerIme()
                                    }
                                }
                                OverlayActions.Resend.id -> {
                                    if (bubble != null && bubble.localStatus == "failed") {
                                        scope.launch { repository.retryFailedMessage(bubble.entryId) }
                                    }
                                }
                                OverlayActions.Regenerate.id -> {
                                    retryTurn(liveItem)
                                }
                                OverlayActions.CancelSend.id -> {
                                    scope.launch {
                                        val cancelled = repository.cancelOutboxItem(liveItem.entryId)
                                        RokBotHaptics.confirm(hostView)
                                        if (cancelled != null && cancelled.prompt.isNotBlank() && textValue.text.isBlank()) {
                                            textValue = TextFieldValue(cancelled.prompt, TextRange(cancelled.prompt.length))
                                        }
                                        Toast.makeText(context, trZh(isZh, "已取消发送", "Send cancelled"), Toast.LENGTH_SHORT).show()
                                    }
                                }
                                OverlayActions.Select.id -> {
                                    isMultiSelect = true
                                    selectedIds.clear()
                                    if (liveItem.isDeletable && !liveItem.entryId.startsWith("local-")) {
                                        selectedIds.add(liveItem.entryId)
                                    }
                                }
                                OverlayActions.Delete.id -> {
                                    val delEntryId = target.captionSourceEntryId
                                        ?: target.mediaAttachment?.sourceEntryId
                                        ?: liveItem.entryId
                                    if (delEntryId.startsWith("local-")) {
                                        scope.launch { repository.discardFailedMessage(delEntryId) }
                                        Toast.makeText(context, if (isZh) "已删除" else "Deleted", Toast.LENGTH_SHORT).show()
                                    } else {
                                        // Single delete opens confirmation directly with 72-char preview WITHOUT forcing multi-select!
                                        pendingDeleteIds = listOf(delEntryId)
                                        pendingDeletePreview = (target.captionText ?: extractItemCopyText(liveItem))
                                            .replace(Regex("\\s+"), " ")
                                            .trim()
                                            .take(72)
                                        pendingDeleteWasMultiSelect = false
                                        deleteError = null
                                    }
                                }
                            }
                        }
                    ) {
                        if (target.mediaAttachment != null) {
                            LiftedMediaPreview(
                                ref = target.mediaAttachment,
                                agentId = agentId,
                                repository = repository
                            )
                        } else if (target.captionText != null) {
                            LiftedCaptionPreview(
                                text = target.captionText,
                                isUser = target.isUser
                            )
                        } else {
                            TranscriptItemBody(
                                item = liveItem,
                                showGroupAuthor = false,
                                isGroupChat = agent.isGroup,
                                allAgents = homeState.agents,
                                agentId = agentId,
                                gatewayUrl = gatewayUrl,
                                repository = repository,
                                currentUserId = currentUserId,
                                quotedPreview = null,
                                quotedAuthor = null,
                                onClickQuote = null,
                                onClickGroupMember = null,
                                onOpenVoiceReceipt = {},
                                onToggleReaction = null,
                                onRetryFailed = {},
                                onRetryTurn = {},
                                onOpenImage = {},
                                onOpenComputer = {},
                                showLinkPreviews = false,
                                isSameRunAsPrev = target.isSameRunAsPrev,
                                isSameRunAsNext = target.isSameRunAsNext,
                                suppressAttribution = true,
                                isLiftPreview = true,
                                hideMediaInPreview = true
                            )
                        }
                    }
                    }
                }
            }

            stagedPreviewRef?.let { previewRef ->
                FilePreviewSheet(
                    ref = previewRef,
                    agentId = agentId,
                    repository = repository,
                    onDismiss = { stagedPreviewRef = null }
                )
            }

            // Single or Multi-Message Delete Confirmation Sheet (awaits API result before closing!)
            if (pendingDeleteIds.isNotEmpty()) {
                MessageDeleteConfirmSheet(
                    count = pendingDeleteIds.size,
                    previewSnippet = pendingDeletePreview,
                    isDeleting = deleteInFlight,
                    errorMessage = deleteError,
                    onDismiss = {
                        if (!deleteInFlight) {
                            pendingDeleteIds = emptyList()
                            pendingDeletePreview = null
                            deleteError = null
                        }
                    },
                    onConfirmDelete = {
                        if (deleteInFlight) return@MessageDeleteConfirmSheet
                        val toDelete = pendingDeleteIds.toList()
                        deleteInFlight = true
                        deleteError = null
                        scope.launch {
                            val res = repository.deleteMessages(agentId, toDelete)
                            deleteInFlight = false
                            res.onSuccess {
                                RokBotHaptics.confirm(hostView)
                                pendingDeleteIds = emptyList()
                                pendingDeletePreview = null
                                deleteError = null
                                if (pendingDeleteWasMultiSelect) {
                                    isMultiSelect = false
                                    selectedIds.clear()
                                }
                                Toast.makeText(
                                    context,
                                    if (toDelete.size == 1) trZh(isZh, "已删除消息", "Message deleted")
                                    else trZh(isZh, "已删除 ${toDelete.size} 条消息", "Deleted ${toDelete.size} messages"),
                                    Toast.LENGTH_SHORT
                                ).show()
                            }.onFailure { err ->
                                RokBotHaptics.reject(hostView)
                                deleteError = err.message ?: trZh(isZh, "删除失败，请重试", "Delete failed. Please try again.")
                            }
                        }
                    }
                )
            }

            // Playable Voice Call Transcript Sheet
            activeVoiceReceipt?.let { receipt ->
                VoiceCallTranscriptSheet(
                    agentId = agentId,
                    agentName = agent.name.ifBlank { agent.id },
                    receipt = receipt,
                    repository = repository,
                    onDismiss = { activeVoiceReceipt = null }
                )
            }

            // Tap-to-transcript Voice Memo Sheet
            activeVoiceMemoTarget?.let { memoTarget ->
                VoiceMemoTranscriptSheet(
                    target = memoTarget,
                    agentId = agentId,
                    repository = repository,
                    onDismiss = { activeVoiceMemoTarget = null }
                )
            }

            // Group Member Quick Action Sheet (`DM Bot`, `Mention @Bot`, `View Profile`)
            activeGroupMemberTarget?.let { (memberBot, displayName) ->
                val resolvedName = memberBot?.name?.takeIf { it.isNotBlank() } ?: displayName
                ModalBottomSheet(
                    onDismissRequest = { activeGroupMemberTarget = null },
                    containerColor = colors.bgHeader,
                    shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
                ) {
                    Column(modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            if (memberBot != null) {
                                AgentAvatar(
                                    agent = memberBot,
                                    allAgents = homeState.agents,
                                    gatewayUrl = gatewayUrl,
                                    size = 36.dp
                                )
                                Spacer(Modifier.width(10.dp))
                            }
                            Column(modifier = Modifier.weight(1f)) {
                                Text(resolvedName, color = colors.textPrimary, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                                if (!memberBot?.title.isNullOrBlank()) {
                                    Text(memberBot!!.title, color = colors.textSecondary, fontSize = 12.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                        Spacer(Modifier.height(8.dp))
                        InsetGroup {
                            InsetNavRow(
                                title = tr("提及 @$resolvedName", "Mention @$resolvedName"),
                                leadingIcon = Icons.Rounded.AlternateEmail,
                                onClick = {
                                    activeGroupMemberTarget = null
                                    val cur = textValue.text
                                    val prefix = if (cur.isEmpty() || cur.endsWith(" ") || cur.endsWith("\n")) cur else "$cur "
                                    val updated = "$prefix@$resolvedName "
                                    textValue = TextFieldValue(updated, TextRange(updated.length))
                                    focusComposerIme()
                                }
                            )
                            if (memberBot != null) {
                                InsetDivider()
                                InsetNavRow(
                                    title = tr("私聊 $resolvedName", "DM $resolvedName"),
                                    leadingIcon = Icons.Rounded.ChatBubbleOutline,
                                    onClick = {
                                        activeGroupMemberTarget = null
                                        onOpenBotChat(memberBot.id)
                                    }
                                )
                                InsetDivider()
                                InsetNavRow(
                                    title = tr("查看资料", "View Profile"),
                                    leadingIcon = Icons.Rounded.PersonOutline,
                                    onClick = {
                                        activeGroupMemberTarget = null
                                        onOpenBotDetail(memberBot.id)
                                    }
                                )
                            }
                        }
                        Spacer(Modifier.height(24.dp))
                    }
                }
            }

            // Inter-Bot Agent Exchange Sheet (`/api/getAgentExchange` with legacy transcript fallback)
            activeAgentExchangeTarget?.let { (peerId, peerBot, peerName) ->
                AgentExchangeSheet(
                    agentId = agentId,
                    peerAgentId = peerId,
                    peerAgent = peerBot ?: homeState.agents.find { it.id == peerId },
                    peerName = peerName,
                    allAgents = homeState.agents,
                    gatewayUrl = gatewayUrl,
                    repository = repository,
                    onOpenPeerChat = {
                        activeAgentExchangeTarget = null
                        if (peerId != agentId) {
                            onOpenBotChat(peerId)
                        }
                    },
                    onOpenBotChat = { targetId ->
                        activeAgentExchangeTarget = null
                        if (targetId != agentId) {
                            onOpenBotChat(targetId)
                        }
                    },
                    onDismiss = { activeAgentExchangeTarget = null }
                )
            }

            // Substring Text Selection Dialog (`Select text`)
            selectTextContent?.let { raw ->
                AlertDialog(
                    onDismissRequest = { selectTextContent = null },
                    containerColor = colors.bgCard,
                    title = { Text(tr("选择文本", "Select text"), color = colors.textPrimary, fontWeight = FontWeight.SemiBold) },
                    text = {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(max = 360.dp)
                                .verticalScroll(rememberScrollState())
                        ) {
                            SelectionContainer {
                                Text(
                                    text = raw,
                                    color = colors.textPrimary,
                                    fontSize = 15.sp,
                                    lineHeight = 22.sp
                                )
                            }
                        }
                    },
                    confirmButton = {
                        TextButton(onClick = {
                            copyToClipboard(context, raw)
                            RokBotHaptics.confirm(hostView)
                            selectTextContent = null
                            Toast.makeText(context, trZh(isZh, "已复制全文", "Copied all"), Toast.LENGTH_SHORT).show()
                        }) {
                            Text(tr("复制全部", "Copy all"), color = colors.blueAccent)
                        }
                    },
                    dismissButton = {
                        TextButton(onClick = { selectTextContent = null }) {
                            Text(tr("关闭", "Close"), color = colors.textSecondary)
                        }
                    }
                )
            }

            // Full-Screen Long Message Reader (`Open full screen`)
            fullScreenMessageContent?.let { raw ->
                ModalBottomSheet(
                    onDismissRequest = { fullScreenMessageContent = null },
                    containerColor = colors.bgPaper,
                    shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .fillMaxHeight(0.88f)
                            .padding(horizontal = 18.dp)
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Text(
                                text = tr("全屏阅读", "Full screen"),
                                color = colors.textPrimary,
                                fontSize = 17.sp,
                                fontWeight = FontWeight.Bold,
                                modifier = Modifier.weight(1f)
                            )
                            TextButton(onClick = {
                                copyToClipboard(context, raw)
                                RokBotHaptics.confirm(hostView)
                                Toast.makeText(context, trZh(isZh, "已复制", "Copied"), Toast.LENGTH_SHORT).show()
                            }) {
                                Text(tr("复制", "Copy"), color = colors.blueAccent)
                            }
                        }
                        HorizontalDivider(thickness = RokBotSize.divider, color = colors.border)
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .verticalScroll(rememberScrollState())
                                .padding(vertical = 14.dp)
                        ) {
                            SelectionContainer {
                                RokBotMarkdown(
                                    content = raw,
                                    textColor = colors.textPrimary,
                                    isStreaming = false
                                )
                            }
                        }
                    }
                }
            }

            if (showStartFreshConfirm) {
                AlertDialog(
                    onDismissRequest = { showStartFreshConfirm = false },
                    containerColor = colors.bgCard,
                    title = { Text(tr("开始新对话？", "Start fresh conversation?"), color = colors.textPrimary) },
                    text = { Text(tr("将开启新的上下文窗口。", "Starts a fresh context session."), color = colors.textSecondary) },
                    confirmButton = {
                        TextButton(onClick = {
                            showStartFreshConfirm = false
                            scope.launch {
                                runCatching { repository.api.startFreshConversation(agentId) }
                                    .onSuccess {
                                        Toast.makeText(context, trZh(isZh, "已开始新对话", "Started a fresh conversation"), Toast.LENGTH_SHORT).show()
                                        repository.openChat(agentId)
                                    }
                                    .onFailure { err ->
                                        Toast.makeText(context, err.message ?: trZh(isZh, "操作失败", "Failed"), Toast.LENGTH_SHORT).show()
                                    }
                            }
                        }) {
                            Text(tr("确认", "Confirm"), color = colors.danger)
                        }
                    },
                    dismissButton = {
                        TextButton(onClick = { showStartFreshConfirm = false }) {
                            Text(tr("取消", "Cancel"), color = colors.textPrimary)
                        }
                    }
                )
            }

            lightboxTarget?.let { (items, idx) ->
                MediaLightboxDialog(
                    images = items,
                    initialIndex = idx,
                    onDismiss = { lightboxTarget = null }
                )
            }

            if (forwardingImageItem != null || forwardingTextPrompt != null) {
                ModalBottomSheet(
                    onDismissRequest = {
                        forwardingImageItem = null
                        forwardingTextPrompt = null
                    },
                    containerColor = colors.bgHeader,
                    shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .navigationBarsPadding()
                            .padding(horizontal = 16.dp, vertical = 8.dp)
                    ) {
                        Text(
                            text = tr("转发到 Bot", "Forward to Bot"),
                            color = colors.textPrimary,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.Bold,
                            modifier = Modifier.padding(bottom = 10.dp)
                        )
                        val candidates = homeState.agents.filter { !it.isHiddenFromSidebar }
                        InsetGroup {
                            candidates.take(12).forEachIndexed { idx, targetBot ->
                                if (idx > 0) InsetDivider()
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable {
                                            val img = forwardingImageItem
                                            val txt = forwardingTextPrompt
                                            val forwardPrompt = when {
                                                img != null -> {
                                                    val label = img.caption?.takeIf { it.isNotBlank() } ?: img.name
                                                    trZh(
                                                        isZh,
                                                        "转发图片「$label」：${img.source}",
                                                        "Forwarded image \"$label\": ${img.source}"
                                                    )
                                                }
                                                else -> txt.orEmpty()
                                            }
                                            forwardingImageItem = null
                                            forwardingTextPrompt = null
                                            isMultiSelect = false
                                            selectedIds.clear()
                                            if (forwardPrompt.isNotBlank()) {
                                                scope.launch {
                                                    runCatching { repository.sendMessage(targetBot.id, forwardPrompt, emptyList()) }
                                                        .onSuccess {
                                                            Toast.makeText(
                                                                context,
                                                                trZh(isZh, "已转发给 ${targetBot.name}", "Forwarded to ${targetBot.name}"),
                                                                Toast.LENGTH_SHORT
                                                            ).show()
                                                        }
                                                        .onFailure {
                                                            Toast.makeText(context, trZh(isZh, "转发失败", "Forward failed"), Toast.LENGTH_SHORT).show()
                                                        }
                                                }
                                            }
                                        }
                                        .padding(horizontal = 14.dp, vertical = 11.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    AgentAvatar(
                                        agent = targetBot,
                                        allAgents = homeState.agents,
                                        gatewayUrl = gatewayUrl,
                                        size = 36.dp
                                    )
                                    Spacer(Modifier.width(12.dp))
                                    Text(
                                        text = targetBot.name.ifBlank { targetBot.id },
                                        color = colors.textPrimary,
                                        fontSize = 15.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f)
                                    )
                                }
                            }
                        }
                        Spacer(Modifier.height(18.dp))
                    }
                }
            }
            } // close root Box for inline MessageLongPressOverlay
        }
    }

    activePluginSlashSheet?.let { (pluginId, title, widgetJson) ->
        PluginActionResultSheet(
            pluginId = pluginId,
            title = title,
            widgetJson = widgetJson,
            repository = repository,
            agentId = agentId,
            onInsertText = ::insertTextIntoComposer,
            onDismiss = { activePluginSlashSheet = null }
        )
    }

    markupTargetItem?.let { targetAtt ->
        val srcUri = runCatching { Uri.parse(targetAtt.localUri) }.getOrNull()
        if (srcUri != null) {
            ImageMarkupSheet(
                sourceUri = srcUri,
                onDismiss = { markupTargetItem = null },
                onApply = { editedUri ->
                    val idx = composerAttachments.indexOfFirst { it.id == targetAtt.id }
                    if (idx >= 0) {
                        uploadJobs.remove(targetAtt.id)?.cancel()
                        val newId = UUID.randomUUID().toString()
                        composerAttachments[idx] = targetAtt.copy(
                            id = newId,
                            localUri = editedUri.toString(),
                            mimeType = "image/png",
                            committedPath = null,
                            progress = 0f,
                            error = null
                        )
                        startAttachmentUpload(newId, editedUri)
                        triggerDraftSave()
                    }
                    markupTargetItem = null
                }
            )
        }
    }
}

@Composable
internal fun BackUnreadButton(
    visible: Boolean,
    arrivalCount: Int,
    unreadCount: Int,
    isZh: Boolean,
    onJumpToFirstArrival: () -> Unit,
    onJumpToBottom: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    androidx.compose.animation.AnimatedVisibility(
        visible = visible,
        enter = fadeIn(tween(180)) + scaleIn(
            initialScale = 0.9f,
            animationSpec = tween(180, easing = CubicBezierEasing(0f, 0f, 0.2f, 1f))
        ),
        exit = fadeOut(tween(160)) + scaleOut(
            targetScale = 0.9f,
            animationSpec = tween(160)
        ),
        modifier = modifier
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            if (arrivalCount > 0) {
                Surface(
                    onClick = {
                        haptics.detent()
                        onJumpToFirstArrival()
                    },
                    shape = CircleShape,
                    color = colors.blueAccent,
                    shadowElevation = 0.dp,
                    tonalElevation = 0.dp,
                    modifier = Modifier.rokBotSoftShadow(shapeRadiusDp = 18.dp)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ArrowDownward,
                            contentDescription = null,
                            tint = Color.White,
                            modifier = Modifier.size(13.dp)
                        )
                        Text(
                            text = if (isZh) "$arrivalCount 条新消息" else "$arrivalCount new",
                            color = Color.White,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            style = TextStyle(fontFeatureSettings = "tnum")
                        )
                    }
                }
            }
            val jumpContentDesc = tr("回到底部", "Jump to bottom")
            Box(
                modifier = Modifier
                    .sizeIn(minWidth = 38.dp, minHeight = 38.dp)
                    .semantics { this.contentDescription = jumpContentDesc },
                contentAlignment = Alignment.Center
            ) {
                Surface(
                    onClick = {
                        haptics.detent()
                        onJumpToBottom()
                    },
                    shape = CircleShape,
                    color = colors.glassSurface,
                    border = BorderStroke(1.dp, colors.glassStroke),
                    shadowElevation = 0.dp,
                    tonalElevation = 0.dp,
                    modifier = Modifier
                        .size(34.dp)
                        .rokBotSoftShadow(isCircle = true)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.ArrowDownward,
                            contentDescription = null,
                            tint = colors.textPrimary,
                            modifier = Modifier.size(17.dp)
                        )
                    }
                }
                if (arrivalCount == 0 && unreadCount > 0) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .padding(2.dp)
                            .size(14.dp)
                            .clip(CircleShape)
                            .background(colors.warning),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = if (unreadCount > 9) "9+" else unreadCount.toString(),
                            color = Color.White,
                            fontSize = 8.5.sp,
                            fontWeight = FontWeight.Bold
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ChatTopBar(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    otherUnreadCount: Int,
    isRunning: Boolean,
    isSyncing: Boolean = false,
    isStreamConnected: Boolean = true,
    headerLivingState: BotLivingState = BotLivingState.IDLE,
    taskCapsuleEnabled: Boolean,
    taskProgressSnapshot: TaskProgressModel.AgentProgressSnapshot?,
    activeToolName: String? = null,
    sessionProjection: SessionProjection? = null,
    showTaskPopover: Boolean,
    onToggleTaskPopover: () -> Unit,
    onBack: () -> Unit,
    onOpenDetail: () -> Unit,
    isVoiceCallActive: Boolean = false,
    voiceCallController: VoiceCallSessionController? = null,
    onOpenMinimizedCall: () -> Unit = {},
    onOpenVoiceCall: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val prog = agent.activeProgress
    // Stale task filtering: hide idle stale progress capsules older than 6h
    val progressIsFresh = remember(prog, isRunning, agent.lastActivityAt, agent.updatedAtMs) {
        if (isRunning) true
        else if (prog == null) false
        else {
            val lastTs = maxOf(agent.lastActivityAt, agent.updatedAtMs, agent.updatedAt)
            lastTs <= 0L || (System.currentTimeMillis() - lastTs) < STALE_IN_PROGRESS_TASK_MS
        }
    }
    val activeBackgroundTasks = remember(prog, taskProgressSnapshot, progressIsFresh) {
        computeActiveBackgroundTasks(prog, taskProgressSnapshot, progressIsFresh)
    }
    val showTaskCapsule = taskCapsuleEnabled && activeBackgroundTasks > 0
    val capsulePresentation = remember(prog, sessionProjection, isRunning, activeToolName, isZh) {
        resolveTaskCapsulePresentation(
            prog = prog,
            projection = sessionProjection,
            isRunning = isRunning,
            activeToolName = activeToolName,
            isZh = isZh
        )
    }
    val isReviewOrBlocked = capsulePresentation.isWarning
    val chevronRot by animateFloatAsState(
        targetValue = if (showTaskPopover) 180f else 0f,
        animationSpec = RokBotMotion.TactileSpring,
        label = "task_capsule_chevron"
    )

    val chatTopControlHeight = 46.dp
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(64.dp)
            .padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        // Left floating frosted Back pill with optional black unread counter badge (matching official app)
        val backInteraction = remember { MutableInteractionSource() }
        if (otherUnreadCount > 0) {
            val badgeText = if (otherUnreadCount > 99) "99+" else otherUnreadCount.toString()
            Surface(
                onClick = onBack,
                interactionSource = backInteraction,
                shape = CircleShape,
                color = colors.glassSurface,
                border = BorderStroke(1.dp, colors.glassStroke),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .height(chatTopControlHeight)
                    .wrapContentWidth(unbounded = false)
                    .rokBotPressScale(pressedScale = 0.95f, interactionSource = backInteraction)
                    .rokBotSoftShadow(shapeRadiusDp = 23.dp)
            ) {
                Row(
                    modifier = Modifier.padding(start = 10.dp, end = 10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowLeft,
                        contentDescription = tr("返回", "Back"),
                        tint = colors.textPrimary,
                        modifier = Modifier.size(24.dp)
                    )
                    Spacer(Modifier.width(4.dp))
                    Box(
                        modifier = (if (badgeText.length == 1) {
                            Modifier.size(24.dp)
                        } else {
                            Modifier
                                .height(24.dp)
                                .defaultMinSize(minWidth = 24.dp)
                        })
                            .clip(CircleShape)
                            .background(colors.textPrimary)
                            .then(if (badgeText.length > 1) Modifier.padding(horizontal = 6.dp) else Modifier),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = badgeText,
                            color = colors.bgCard,
                            fontSize = 12.5.sp,
                            lineHeight = 13.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            softWrap = false,
                            style = TextStyle(platformStyle = PlatformTextStyle(includeFontPadding = false))
                        )
                    }
                }
            }
        } else {
            Surface(
                onClick = onBack,
                interactionSource = backInteraction,
                shape = CircleShape,
                color = colors.glassSurface,
                border = BorderStroke(1.dp, colors.glassStroke),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .size(chatTopControlHeight)
                    .rokBotPressScale(pressedScale = 0.95f, interactionSource = backInteraction)
                    .rokBotSoftShadow(isCircle = true)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowLeft,
                        contentDescription = tr("返回", "Back"),
                        tint = colors.textPrimary,
                        modifier = Modifier.size(27.dp)
                    )
                }
            }
        }

        Spacer(Modifier.width(10.dp))

        Row(
            modifier = Modifier.weight(1f),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.Start)
        ) {
            val detailInteraction = remember { MutableInteractionSource() }
            Surface(
                onClick = onOpenDetail,
                interactionSource = detailInteraction,
                shape = CircleShape,
                color = colors.glassSurface,
                border = BorderStroke(1.dp, colors.glassStroke),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .weight(1f, fill = false)
                    .heightIn(min = chatTopControlHeight)
                    .rokBotPressScale(pressedScale = 0.96f, interactionSource = detailInteraction)
                    .rokBotSoftShadow(shapeRadiusDp = 23.dp)
            ) {
                Row(
                    modifier = Modifier.padding(start = 7.dp, end = 16.dp, top = 5.dp, bottom = 5.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    val groupMembers = remember(agent.isGroup, agent.memberIds, allAgents) {
                        if (agent.isGroup) agent.memberIds.mapNotNull { id -> allAgents.find { it.id == id } }
                        else emptyList()
                    }
                    if (agent.isGroup && groupMembers.size >= 2) {
                        OverlappingGroupAvatars(
                            members = groupMembers,
                            allAgents = allAgents,
                            gatewayUrl = gatewayUrl,
                            avatarSize = 28.dp,
                            maxShown = 3
                        )
                    } else {
                        AgentAvatar(
                            agent = agent,
                            allAgents = allAgents,
                            gatewayUrl = gatewayUrl,
                            size = 30.dp,
                            livingState = headerLivingState
                        )
                    }
                    Spacer(Modifier.width(9.dp))
                    if (agent.isGroup) {
                        Column {
                            Text(
                                text = agent.name.ifBlank { agent.id },
                                color = colors.textPrimary,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                lineHeight = 17.sp
                            )
                            Text(
                                text = when {
                                    isSyncing && !isStreamConnected -> tr("重连中…", "Reconnecting…")
                                    isSyncing -> tr("同步中…", "Syncing…")
                                    else -> tr("${agent.memberIds.size} 位成员", "${agent.memberIds.size} members")
                                },
                                color = colors.textMuted,
                                fontSize = 11.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                lineHeight = 13.sp
                            )
                        }
                    } else {
                        Column {
                            Text(
                                text = agent.name.ifBlank { agent.id },
                                color = colors.textPrimary,
                                fontSize = if (isSyncing) 15.sp else 16.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            AnimatedVisibility(visible = isSyncing) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                                ) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(10.dp),
                                        strokeWidth = 1.5.dp,
                                        color = colors.textMuted
                                    )
                                    Text(
                                        text = if (!isStreamConnected) tr("重连中…", "Reconnecting…") else tr("同步中…", "Syncing…"),
                                        color = colors.textMuted,
                                        fontSize = 11.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        lineHeight = 13.sp
                                    )
                                }
                            }
                        }
                    }
                }
            }

            if (showTaskCapsule) {
                val stepLabel = capsulePresentation.headline
                val subLabel = capsulePresentation.sublabel
                val determinate = capsulePresentation.determinateProgress
                val taskInteraction = remember { MutableInteractionSource() }
                Surface(
                    onClick = onToggleTaskPopover,
                    interactionSource = taskInteraction,
                    shape = CircleShape,
                    color = colors.glassSurface,
                    border = BorderStroke(
                        1.dp,
                        when {
                            isReviewOrBlocked -> colors.warning
                            showTaskPopover -> colors.accent
                            else -> colors.glassStroke
                        }
                    ),
                    shadowElevation = 0.dp,
                    tonalElevation = 0.dp,
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .heightIn(min = chatTopControlHeight)
                        .rokBotPressScale(pressedScale = 0.96f, interactionSource = taskInteraction)
                        .rokBotSoftShadow(shapeRadiusDp = 23.dp)
                ) {
                    Row(
                        modifier = Modifier.padding(start = 9.dp, end = 7.dp, top = 4.dp, bottom = 4.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        when {
                            isReviewOrBlocked -> {
                                Box(
                                    modifier = Modifier
                                        .size(10.dp)
                                        .clip(CircleShape)
                                        .background(colors.warning)
                                )
                            }
                            determinate != null -> {
                                CircularProgressIndicator(
                                    progress = { determinate },
                                    strokeWidth = 2.dp,
                                    color = colors.textPrimary,
                                    trackColor = colors.bgSurface2,
                                    modifier = Modifier.size(16.dp)
                                )
                            }
                            else -> {
                                CircularProgressIndicator(
                                    strokeWidth = 2.dp,
                                    color = colors.textPrimary,
                                    trackColor = colors.bgSurface2,
                                    modifier = Modifier.size(16.dp)
                                )
                            }
                        }
                        Spacer(Modifier.width(7.dp))
                        Column(modifier = Modifier.widthIn(max = 108.dp)) {
                            Text(
                                text = stepLabel,
                                color = colors.textPrimary,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                lineHeight = 14.sp
                            )
                            if (!subLabel.isNullOrBlank()) {
                                Text(
                                    text = subLabel,
                                    color = if (isReviewOrBlocked) colors.warning else colors.textMuted,
                                    fontSize = 10.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    lineHeight = 12.sp
                                )
                            }
                        }
                        Spacer(Modifier.width(3.dp))
                        Icon(
                            imageVector = Icons.Rounded.KeyboardArrowDown,
                            contentDescription = tr("任务进度详情", "Task progress details"),
                            tint = colors.textSecondary,
                            modifier = Modifier
                                .size(16.dp)
                                .rotate(chevronRot)
                        )
                    }
                }
            }
        }

        // Right control: compact green call-duration pill when minimized, else frosted 40dp handset in 1:1 chats
        if (voiceCallController != null && voiceCallController.shouldShowMinimizedButton()) {
            Spacer(Modifier.width(6.dp))
            val activeCallee = allAgents.firstOrNull { it.id == voiceCallController.activeAgent?.id }
                ?: voiceCallController.activeAgent
                ?: agent
            MinimizedCallTopBarButton(
                elapsedSec = voiceCallController.elapsedSec,
                phase = voiceCallController.phase,
                isMuted = voiceCallController.isMuted,
                onClick = onOpenMinimizedCall,
                agent = activeCallee
            )
        } else if (!agent.isGroup) {
            Spacer(Modifier.width(6.dp))
            val callInteraction = remember { MutableInteractionSource() }
            Surface(
                onClick = onOpenVoiceCall,
                interactionSource = callInteraction,
                shape = CircleShape,
                color = if (isVoiceCallActive) Color(0xFF15803D) else colors.glassSurface,
                border = BorderStroke(1.dp, if (isVoiceCallActive) Color(0xFF4ADE80) else colors.glassStroke),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .size(chatTopControlHeight)
                    .rokBotPressScale(pressedScale = 0.95f, interactionSource = callInteraction)
                    .rokBotSoftShadow(isCircle = true)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Rounded.Call,
                        contentDescription = tr("语音通话", "Voice call"),
                        tint = if (isVoiceCallActive) Color.White else colors.textPrimary,
                        modifier = Modifier.size(21.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun FloatingTaskProgressPopover(
    agent: AgentSummary,
    isRunning: Boolean,
    snapshot: TaskProgressModel.AgentProgressSnapshot?,
    loading: Boolean,
    projection: SessionProjection? = null,
    activeToolName: String? = null,
    actionBusy: String? = null,
    onPlanDecision: (String) -> Unit = {},
    onGoalAction: (String) -> Unit = {},
    onClose: () -> Unit,
    onNudge: (String) -> Unit,
    onOpenFullTaskProgress: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val agentProg = agent.activeProgress
    val now = System.currentTimeMillis()

    val projSubagents = remember(projection) {
        projection?.activeSubagents.orEmpty().filter {
            it.status.isNullOrBlank() || it.status == "running"
        }.take(8)
    }
    val projJobs = remember(projection) {
        projection?.backgroundJobs.orEmpty().filter { it.status == "running" }.take(6)
    }
    val snapWorkers = remember(snapshot) {
        snapshot?.workers.orEmpty().filter { w ->
            val st = w.status.orEmpty().lowercase(Locale.US)
            st == "running" || st == "in_progress" || w.stalled
        }
    }
    val previewWorkers = remember(agentProg) { agentProg?.workersPreview.orEmpty() }
    val activeBgWorkers = maxOf(countActiveBackgroundWorkers(agentProg), projSubagents.size + projJobs.size, snapWorkers.size)
    val isEffectivelyActive = isRunning || activeBgWorkers > 0

    val capsulePresentation = remember(agentProg, projection, isRunning, activeToolName, isZh) {
        resolveTaskCapsulePresentation(
            prog = agentProg,
            projection = projection,
            isRunning = isRunning,
            activeToolName = activeToolName,
            isZh = isZh
        )
    }
    val progressRatio = capsulePresentation.determinateProgress
    val headline = capsulePresentation.headline

    // Only keep genuinely active/open tasks (never done/completed/cancelled/dismissed/stale)
    val openTasks = remember(snapshot, isEffectivelyActive) {
        filterActivePopoverTasks(snapshot?.tasks.orEmpty(), isEffectivelyActive, now)
    }
    val recentActivities = remember(snapshot) {
        snapshot?.activity.orEmpty().takeLast(3).asReversed()
    }

    val planStatus = projection?.plan?.status ?: agentProg?.planStatus
    val planTitle = projection?.plan?.title?.takeIf { it.isNotBlank() } ?: agentProg?.planTitle
    val goalStatus = projection?.goal?.status ?: agentProg?.goalStatus
    val goalObjective = projection?.goal?.objective?.takeIf { it.isNotBlank() } ?: agentProg?.goalObjective
    val goalRound = projection?.goal?.roundsCompleted ?: agentProg?.goalRound ?: 0
    val goalMaxRounds = projection?.goal?.maxRounds ?: agentProg?.goalMaxRounds
    val hasPlan = !planStatus.isNullOrBlank() && planStatus != "inactive"
    val hasGoal = goalStatus in setOf("active", "paused", "blocked")

    val hasBgSection = projSubagents.isNotEmpty() || projJobs.isNotEmpty() || snapWorkers.isNotEmpty() || previewWorkers.isNotEmpty()
    val hasAnySection = isRunning || hasBgSection || hasPlan || hasGoal || openTasks.isNotEmpty()

    Surface(
        shape = RoundedCornerShape(22.dp),
        color = colors.glassSurface,
        border = BorderStroke(1.dp, colors.glassStroke),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = modifier
            .widthIn(min = 260.dp, max = 330.dp)
            .rokBotSoftShadow(shapeRadiusDp = 22.dp)
    ) {
        Column(modifier = Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                when {
                    capsulePresentation.isWarning -> {
                        Box(
                            modifier = Modifier
                                .size(10.dp)
                                .clip(CircleShape)
                                .background(colors.warning)
                        )
                    }
                    progressRatio != null -> {
                        CircularProgressIndicator(
                            progress = { progressRatio },
                            strokeWidth = 2.2.dp,
                            color = colors.textPrimary,
                            trackColor = colors.bgSurface2,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                    else -> {
                        CircularProgressIndicator(
                            strokeWidth = 2.2.dp,
                            color = colors.textPrimary,
                            trackColor = colors.bgSurface2,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }
                Spacer(Modifier.width(10.dp))
                Text(
                    text = headline,
                    color = colors.textPrimary,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                Spacer(Modifier.width(6.dp))
                Surface(
                    onClick = onClose,
                    shape = CircleShape,
                    color = colors.bgSurface2,
                    modifier = Modifier.size(28.dp)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = tr("关闭", "Close"),
                            tint = colors.textSecondary,
                            modifier = Modifier.size(16.dp)
                        )
                    }
                }
            }

            Spacer(Modifier.height(10.dp))

            if (progressRatio != null) {
                LinearProgressIndicator(
                    progress = { progressRatio },
                    color = colors.textPrimary,
                    trackColor = colors.bgSurface2,
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(3.dp)
                        .clip(RoundedCornerShape(2.dp))
                )
            } else if (isEffectivelyActive || (loading && snapshot == null && agentProg == null && projection == null)) {
                LinearProgressIndicator(
                    color = colors.textPrimary,
                    trackColor = colors.bgSurface2,
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(3.dp)
                        .clip(RoundedCornerShape(2.dp))
                )
            }

            Spacer(Modifier.height(10.dp))

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                // 1. Live Main Thread card
                if (isRunning) {
                    val liveStep = agentProg?.liveStep
                    val mainTitle = resolveSemanticActivity(activeToolName ?: liveStep?.toolName, liveStep?.detail)
                        ?.takeIf { it.isSpecificTool }
                        ?.let { if (isZh) it.labelZh else it.labelEn }
                        ?: humanizeTaskStep(agentProg?.currentStep, isZh)
                        ?: tr("正在努力推进…", "Working hard on it…")
                    val stepDetail = TaskDescriptionFormatter.humanizeLiveStepDetail(
                        rawDetail = liveStep?.detail,
                        toolName = activeToolName ?: liveStep?.toolName,
                        stepTitle = mainTitle,
                        isZh = isZh
                    )
                    val startedAt = liveStep?.startedAtMs?.takeIf { it > 0L }
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.bgSurface2,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(3.dp)
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(
                                    text = tr("主线程 · 进行中", "Main · Running"),
                                    color = colors.textMuted,
                                    fontSize = 10.5.sp
                                )
                                if (startedAt != null && now >= startedAt) {
                                    Text(
                                        text = "${(now - startedAt) / 1000L}s",
                                        color = colors.textMuted,
                                        fontSize = 10.5.sp,
                                        style = TextStyle(fontFeatureSettings = "tnum")
                                    )
                                }
                            }
                            Text(
                                text = mainTitle,
                                color = colors.textPrimary,
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            if (stepDetail != null) {
                                Text(
                                    text = stepDetail,
                                    color = colors.textMuted,
                                    fontSize = 10.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }
                }

                // 2. Live Background Tasks (subagents + jobs, deduplicated)
                if (hasBgSection) {
                    Text(
                        text = tr("后台任务", "Background Tasks"),
                        color = colors.textMuted,
                        fontSize = 10.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(top = 2.dp)
                    )
                    val shownIds = mutableSetOf<String>()
                    val displaySubagents = when {
                        projSubagents.isNotEmpty() -> projSubagents
                        snapWorkers.isNotEmpty() -> emptyList()
                        else -> previewWorkers.filter { it.kind != "job" }.map { w ->
                            SessionProjectionSubagent(
                                id = w.id,
                                prompt = w.title,
                                status = "running",
                                model = w.model,
                                currentActivity = w.activity,
                                stepsCompleted = w.steps,
                                startedAtMs = w.startedAtMs
                            )
                        }
                    }
                    displaySubagents.take(4).forEach { sub ->
                        if (sub.id.isNotBlank() && !shownIds.add(sub.id)) return@forEach
                        val subElapsedSec = sub.startedAtMs?.takeIf { it > 0L && now >= it }
                            ?.let { (now - it) / 1000L }
                        val meta = buildList {
                            sub.model?.takeIf { it.isNotBlank() }?.let { add(it) }
                            if (subElapsedSec != null) {
                                add(
                                    if (subElapsedSec >= 60L) tr("${subElapsedSec / 60L}分${subElapsedSec % 60L}秒", "${subElapsedSec / 60L}m ${subElapsedSec % 60L}s")
                                    else tr("${subElapsedSec}秒", "${subElapsedSec}s")
                                )
                            }
                        }.joinToString(" · ")
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = colors.bgSurface2,
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp)
                            ) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Box(
                                        modifier = Modifier
                                            .size(7.dp)
                                            .clip(CircleShape)
                                            .background(colors.textPrimary)
                                    )
                                    Spacer(Modifier.width(8.dp))
                                    Text(
                                        text = humanizeTaskStep(sub.prompt, isZh)
                                            ?: tr("后台任务", "Background task"),
                                        color = colors.textPrimary,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                                sub.currentActivity?.takeIf { it.isNotBlank() }?.let { act ->
                                    humanizeTaskStep(act, isZh)?.let { cleanAct ->
                                        Text(
                                            text = cleanAct,
                                            color = colors.textSecondary,
                                            fontSize = 11.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.padding(start = 15.dp)
                                        )
                                    }
                                }
                                if (meta.isNotEmpty()) {
                                    Text(
                                        text = meta,
                                        color = colors.textMuted,
                                        fontSize = 10.5.sp,
                                        modifier = Modifier.padding(start = 15.dp)
                                    )
                                }
                            }
                        }
                    }
                    if (projSubagents.isEmpty() && snapWorkers.isNotEmpty()) {
                        snapWorkers.take(3).forEach { w ->
                            if (w.workId.isNotBlank() && !shownIds.add(w.workId)) return@forEach
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = colors.bgSurface2,
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(7.dp)
                                            .clip(CircleShape)
                                            .background(if (w.stalled) colors.warning else colors.textPrimary)
                                    )
                                    Spacer(Modifier.width(9.dp))
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = humanizeTaskStep(w.title, isZh) ?: w.title,
                                            color = colors.textPrimary,
                                            fontSize = 12.sp,
                                            fontWeight = FontWeight.Medium,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        val sec = (w.elapsedMs / 1000L).coerceAtLeast(0L)
                                        Text(
                                            text = if (w.stalled) {
                                                tr("等待确认 · ${sec}秒", "Needs input · ${sec}s")
                                            } else if (sec >= 60L) {
                                                tr("${sec / 60L}分${sec % 60L}秒", "${sec / 60L}m ${sec % 60L}s")
                                            } else {
                                                tr("${sec}秒", "${sec}s")
                                            },
                                            color = if (w.stalled) colors.warning else colors.textMuted,
                                            fontSize = 10.5.sp
                                        )
                                    }
                                }
                            }
                        }
                    }
                    val displayJobs = if (projJobs.isNotEmpty()) {
                        projJobs
                    } else {
                        previewWorkers.filter { it.kind == "job" }.map { w ->
                            SessionProjectionBackgroundJob(
                                jobId = w.id,
                                command = w.title,
                                status = "running",
                                startedAtMs = w.startedAtMs
                            )
                        }
                    }
                    displayJobs.take(3).forEach { job ->
                        if (job.jobId.isNotBlank() && !shownIds.add(job.jobId)) return@forEach
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = colors.bgSurface2,
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(7.dp)
                                        .clip(CircleShape)
                                        .background(colors.textPrimary)
                                )
                                Spacer(Modifier.width(9.dp))
                                Text(
                                    text = humanizeTaskStep(job.label ?: job.command, isZh)
                                        ?: tr("正在后台执行命令", "Running background command"),
                                    color = colors.textPrimary,
                                    fontSize = 11.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }
                }

                // 3. Active Plan & Active Goal
                if (hasPlan) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.bgSurface2,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Text(
                                text = planTitle ?: tr("执行计划", "Plan"),
                                color = colors.textPrimary,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f)
                            )
                            if (planStatus == "awaiting_approval") {
                                Surface(
                                    shape = RoundedCornerShape(6.dp),
                                    color = colors.accent,
                                    modifier = Modifier.clickable(enabled = actionBusy != "plan-approve") {
                                        onPlanDecision("approve")
                                    }
                                ) {
                                    Text(
                                        text = tr("批准", "Approve"),
                                        color = colors.accentText,
                                        fontSize = 10.sp,
                                        fontWeight = FontWeight.Medium,
                                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                                    )
                                }
                                Surface(
                                    shape = RoundedCornerShape(6.dp),
                                    color = Color.Transparent,
                                    border = BorderStroke(1.dp, colors.border),
                                    modifier = Modifier.clickable(enabled = actionBusy != "plan-reject") {
                                        onPlanDecision("reject")
                                    }
                                ) {
                                    Text(
                                        text = tr("驳回", "Reject"),
                                        color = colors.textSecondary,
                                        fontSize = 10.sp,
                                        fontWeight = FontWeight.Medium,
                                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                                    )
                                }
                            }
                        }
                    }
                }
                if (hasGoal) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.bgSurface2,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            val goalLabel = buildString {
                                append(goalObjective ?: tr("长期目标", "Goal"))
                                if (goalMaxRounds != null && goalMaxRounds > 0) {
                                    append("  $goalRound/$goalMaxRounds")
                                }
                            }
                            Text(
                                text = goalLabel,
                                color = colors.textPrimary,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f)
                            )
                            val isGoalActive = goalStatus == "active"
                            val action = if (isGoalActive) "pause" else "resume"
                            Surface(
                                shape = RoundedCornerShape(6.dp),
                                color = if (isGoalActive) Color.Transparent else colors.accent.copy(alpha = 0.14f),
                                border = if (isGoalActive) BorderStroke(1.dp, colors.border) else null,
                                modifier = Modifier.clickable(enabled = actionBusy != "goal-$action") {
                                    onGoalAction(action)
                                }
                            ) {
                                Text(
                                    text = if (isGoalActive) tr("暂停", "Pause") else tr("恢复", "Resume"),
                                    color = if (isGoalActive) colors.textPrimary else colors.accent,
                                    fontSize = 10.sp,
                                    fontWeight = FontWeight.Medium,
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                                )
                            }
                        }
                    }
                }

                // 4. Active Open Tasks only (never done/completed/cancelled/dismissed)
                if (openTasks.isNotEmpty()) {
                    openTasks.take(5).forEach { step ->
                        val st = step.status.orEmpty().lowercase(Locale.US)
                        val isInProgress = st == "in_progress" || st == "running"
                        val isReviewOrBlocked = st == "for_review" || st == "blocked"
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = colors.bgSurface2,
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                when {
                                    isReviewOrBlocked -> Icon(
                                        imageVector = Icons.Rounded.PauseCircle,
                                        contentDescription = null,
                                        tint = colors.warning,
                                        modifier = Modifier.size(17.dp)
                                    )
                                    isInProgress -> CircularProgressIndicator(
                                        strokeWidth = 2.dp,
                                        color = colors.textPrimary,
                                        trackColor = colors.border,
                                        modifier = Modifier.size(15.dp)
                                    )
                                    else -> Icon(
                                        imageVector = Icons.Rounded.RadioButtonUnchecked,
                                        contentDescription = null,
                                        tint = colors.textMuted,
                                        modifier = Modifier.size(17.dp)
                                    )
                                }
                                Spacer(Modifier.width(9.dp))
                                Column(modifier = Modifier.weight(1f)) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Text(
                                            text = humanizeTaskStep(step.title, isZh) ?: step.title,
                                            color = colors.textPrimary,
                                            fontSize = 13.sp,
                                            fontWeight = if (isInProgress || isReviewOrBlocked) FontWeight.SemiBold else FontWeight.Normal,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f, fill = false)
                                        )
                                        if (isReviewOrBlocked) {
                                            Spacer(Modifier.width(6.dp))
                                            Text(
                                                text = tr("等待确认", "Needs review"),
                                                color = colors.warning,
                                                fontSize = 10.5.sp,
                                                fontWeight = FontWeight.SemiBold
                                            )
                                        }
                                    }
                                    if (!step.notes.isNullOrBlank()) {
                                        Text(
                                            text = step.notes,
                                            color = colors.textSecondary,
                                            fontSize = 11.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                // 5. Fallback when no live sections exist
                if (!hasAnySection) {
                    if (recentActivities.isNotEmpty()) {
                        val hhmmss = remember { SimpleDateFormat("HH:mm:ss", Locale.US) }
                        recentActivities.forEach { act ->
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = colors.bgSurface2,
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    if (act.atMs > 0L) {
                                        Text(
                                            text = hhmmss.format(Date(act.atMs)),
                                            color = colors.textMuted,
                                            fontSize = 10.5.sp
                                        )
                                        Spacer(Modifier.width(8.dp))
                                    }
                                    Text(
                                        text = humanizeTaskStep(act.label, isZh) ?: act.label.orEmpty(),
                                        color = colors.textPrimary,
                                        fontSize = 12.5.sp,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                            }
                        }
                    } else {
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = colors.bgSurface2,
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 9.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                if (isEffectivelyActive) {
                                    CircularProgressIndicator(
                                        strokeWidth = 2.dp,
                                        color = colors.textPrimary,
                                        trackColor = colors.border,
                                        modifier = Modifier.size(15.dp)
                                    )
                                } else {
                                    Icon(
                                        imageVector = Icons.Rounded.TaskAlt,
                                        contentDescription = null,
                                        tint = colors.textSecondary,
                                        modifier = Modifier.size(16.dp)
                                    )
                                }
                                Spacer(Modifier.width(9.dp))
                                Text(
                                    text = if (isEffectivelyActive) tr("正在努力推进…", "Working hard on it…")
                                    else tr("点击下方按钮查看完整任务板", "Open full task board below"),
                                    color = colors.textPrimary,
                                    fontSize = 13.sp,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }
                }
            }

            Spacer(Modifier.height(12.dp))
            HorizontalDivider(thickness = RokBotSize.divider, color = colors.border)
            Spacer(Modifier.height(10.dp))

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Surface(
                    onClick = { onNudge("status") },
                    shape = CircleShape,
                    color = colors.accent,
                    modifier = Modifier.size(32.dp)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.NotificationsActive,
                            contentDescription = tr("催看进度", "Ask update"),
                            tint = colors.accentText,
                            modifier = Modifier.size(16.dp)
                        )
                    }
                }
                Spacer(Modifier.width(8.dp))
                Surface(
                    onClick = { onNudge("resume") },
                    shape = CircleShape,
                    color = colors.bgSurface2,
                    modifier = Modifier.size(32.dp)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.PlayArrow,
                            contentDescription = tr("继续推进", "Resume"),
                            tint = colors.textPrimary,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }
                Spacer(Modifier.width(8.dp))
                Surface(
                    onClick = onOpenFullTaskProgress,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = colors.bgSurface2,
                    modifier = Modifier.height(32.dp)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ChecklistRtl,
                            contentDescription = null,
                            tint = colors.textPrimary,
                            modifier = Modifier.size(15.dp)
                        )
                        Spacer(Modifier.width(5.dp))
                        Text(
                            text = tr("任务详情", "Full view"),
                            color = colors.textPrimary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                Text(
                    text = if (progressRatio != null) "${(progressRatio * 100).roundToInt()}%"
                    else if (isEffectivelyActive) tr("进行中", "Live")
                    else "",
                    color = colors.textMuted,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium
                )
            }
        }
    }
}

@Composable
private fun LivePulseDot(
    color: Color,
    coreSize: androidx.compose.ui.unit.Dp = 6.dp,
    modifier: Modifier = Modifier
) {
    val reducedMotion = LocalReducedMotion.current
    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier.size(coreSize * 2f)
    ) {
        if (!reducedMotion) {
            val transition = rememberInfiniteTransition(label = "live_pulse_dot")
            val phase by transition.animateFloat(
                initialValue = 0f,
                targetValue = 1f,
                animationSpec = infiniteRepeatable(
                    animation = tween(durationMillis = 1400, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)),
                    repeatMode = RepeatMode.Restart
                ),
                label = "pulse_phase"
            )
            Box(
                modifier = Modifier
                    .size(coreSize)
                    .graphicsLayer {
                        val s = 1f + phase * 1.15f
                        scaleX = s
                        scaleY = s
                        alpha = (1f - phase) * 0.45f
                    }
                    .background(color, CircleShape)
            )
        }
        Box(
            modifier = Modifier
                .size(coreSize)
                .background(color, CircleShape)
        )
    }
}

@Composable
private fun ActivityProgressPopoverOverlay(
    visible: Boolean,
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    isRunning: Boolean,
    projection: SessionProjection?,
    activeToolName: String?,
    actionBusy: String?,
    hapticsEnabled: Boolean,
    dockBottomClearanceDp: androidx.compose.ui.unit.Dp,
    onPlanDecision: (String) -> Unit,
    onGoalAction: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val density = LocalDensity.current
    val hostView = LocalView.current
    val reducedMotion = LocalReducedMotion.current
    val scope = rememberCoroutineScope()

    var mounted by remember { mutableStateOf(visible) }
    var isExiting by remember { mutableStateOf(false) }

    val scaleAnim = remember { Animatable(if (reducedMotion) 1f else 0.90f) }
    val alphaAnim = remember { Animatable(0f) }
    val translateYPx = remember { Animatable(if (reducedMotion) 0f else with(density) { 14.dp.toPx() }) }
    val scrimAnim = remember { Animatable(0f) }
    val dragOffsetPx = remember { Animatable(0f) }

    val maxScrimAlpha = if (colors.isDark) 0.32f else 0.10f
    val enterOffsetPx = with(density) { 14.dp.toPx() }
    val exitOffsetPx = with(density) { 10.dp.toPx() }
    val dismissThresholdPx = with(density) { 50.dp.toPx() }
    val upwardCapPx = with(density) { 10.dp.toPx() }

    val imeVisible = WindowInsets.ime.getBottom(density) > 0
    var initialImeVisible by remember { mutableStateOf(imeVisible) }

    LaunchedEffect(visible) {
        if (visible) {
            mounted = true
            isExiting = false
            initialImeVisible = imeVisible
            dragOffsetPx.snapTo(0f)
            if (reducedMotion) {
                scaleAnim.snapTo(1f)
                translateYPx.snapTo(0f)
                launch { alphaAnim.animateTo(1f, tween(100)) }
                launch { scrimAnim.animateTo(1f, tween(100)) }
            } else {
                scaleAnim.snapTo(0.90f)
                translateYPx.snapTo(enterOffsetPx)
                launch { scaleAnim.animateTo(1f, spring(dampingRatio = 0.80f, stiffness = 480f)) }
                launch { translateYPx.animateTo(0f, spring(dampingRatio = 0.84f, stiffness = 480f)) }
                launch { alphaAnim.animateTo(1f, tween(130, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f))) }
                launch { scrimAnim.animateTo(1f, tween(160, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f))) }
            }
        } else if (mounted && !isExiting) {
            isExiting = true
            if (reducedMotion) {
                launch { alphaAnim.animateTo(0f, tween(90)) }
                scrimAnim.animateTo(0f, tween(90))
            } else {
                launch { scaleAnim.animateTo(0.93f, tween(140, easing = CubicBezierEasing(0.4f, 0f, 1f, 1f))) }
                launch { translateYPx.animateTo(exitOffsetPx, tween(140, easing = CubicBezierEasing(0.4f, 0f, 1f, 1f))) }
                launch { alphaAnim.animateTo(0f, tween(130, easing = CubicBezierEasing(0.4f, 0f, 1f, 1f))) }
                scrimAnim.animateTo(0f, tween(140, easing = CubicBezierEasing(0.4f, 0f, 1f, 1f)))
            }
            dragOffsetPx.snapTo(0f)
            mounted = false
            isExiting = false
        }
    }

    LaunchedEffect(imeVisible, mounted, isExiting) {
        if (mounted && !isExiting && imeVisible && !initialImeVisible) {
            onDismiss()
        }
    }

    if (!mounted) return

    val dragProgress = (dragOffsetPx.value / (dismissThresholdPx * 3.5f)).coerceIn(0f, 1f)
    val effectiveScrimAlpha = maxScrimAlpha * scrimAnim.value * (1f - dragProgress * 0.7f)

    Box(modifier = Modifier.fillMaxSize()) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = effectiveScrimAlpha))
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null
                ) {
                    if (!isExiting) {
                        if (hapticsEnabled) RokBotHaptics.tick(hostView)
                        onDismiss()
                    }
                }
        )
        Box(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .padding(start = 12.dp, end = 12.dp, bottom = dockBottomClearanceDp),
            contentAlignment = Alignment.BottomCenter
        ) {
            FloatingActivityProgressPopover(
                agent = agent,
                allAgents = allAgents,
                gatewayUrl = gatewayUrl,
                isRunning = isRunning,
                projection = projection,
                activeToolName = activeToolName,
                actionBusy = actionBusy,
                hapticsEnabled = hapticsEnabled,
                onPlanDecision = onPlanDecision,
                onGoalAction = onGoalAction,
                onClose = {
                    if (!isExiting) {
                        if (hapticsEnabled) RokBotHaptics.tick(hostView)
                        onDismiss()
                    }
                },
                modifier = Modifier
                    .fillMaxWidth()
                    .widthIn(max = 420.dp)
                    .graphicsLayer {
                        val dragScale = 1f - (dragOffsetPx.value / with(density) { 1600.dp.toPx() }).coerceIn(0f, 0.04f)
                        transformOrigin = TransformOrigin(0.08f, 1f)
                        scaleX = scaleAnim.value * dragScale
                        scaleY = scaleAnim.value * dragScale
                        translationY = translateYPx.value + dragOffsetPx.value
                        alpha = alphaAnim.value
                    }
                    .pointerInput(isExiting, reducedMotion) {
                        if (isExiting || reducedMotion) return@pointerInput
                        var cumulativeDrag = 0f
                        detectVerticalDragGestures(
                            onDragStart = { cumulativeDrag = dragOffsetPx.value },
                            onDragCancel = {
                                scope.launch {
                                    dragOffsetPx.animateTo(0f, spring(dampingRatio = 0.74f, stiffness = 520f))
                                }
                            },
                            onDragEnd = {
                                if (dragOffsetPx.value > dismissThresholdPx) {
                                    if (hapticsEnabled) RokBotHaptics.tick(hostView)
                                    onDismiss()
                                } else {
                                    scope.launch {
                                        dragOffsetPx.animateTo(0f, spring(dampingRatio = 0.74f, stiffness = 520f))
                                    }
                                }
                            },
                            onVerticalDrag = { _, dragAmount ->
                                cumulativeDrag += dragAmount
                                val nextY = if (cumulativeDrag >= 0f) {
                                    cumulativeDrag
                                } else {
                                    (-sqrt(abs(cumulativeDrag)) * 2.2f).coerceAtLeast(-upwardCapPx)
                                }
                                scope.launch { dragOffsetPx.snapTo(nextY) }
                            }
                        )
                    }
            )
        }
    }
}

@Composable
private fun FloatingActivityProgressPopover(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    isRunning: Boolean,
    projection: SessionProjection?,
    activeToolName: String?,
    actionBusy: String?,
    hapticsEnabled: Boolean,
    onPlanDecision: (String) -> Unit,
    onGoalAction: (String) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val hostView = LocalView.current
    val ap = agent.activeProgress

    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (isActive) {
            delay(1000L)
            nowMs = System.currentTimeMillis()
        }
    }

    val state = remember(ap, projection, isRunning, activeToolName, nowMs, isZh) {
        resolveActivityPopoverState(
            ap = ap,
            projection = projection,
            isRunning = isRunning,
            activeToolName = activeToolName,
            nowMs = nowMs,
            isZh = isZh
        )
    }

    val planAwaitingApproval = state.hasPlan && state.planStatus == "awaiting_approval"
    val showBgLabel = state.hasMainStep || state.hasPlan
    val showBgCount = state.hasMainStep || state.needsAttention
    val insetWellBg = colors.bgSurface2.copy(alpha = if (colors.isDark) 0.52f else 0.70f)
    val badgeBg = if (state.needsAttention) {
        colors.warning.copy(alpha = if (colors.isDark) 0.22f else 0.14f)
    } else {
        colors.blueAccent.copy(alpha = if (colors.isDark) 0.20f else 0.11f)
    }
    val badgeFg = if (state.needsAttention) colors.warning else colors.blueAccent
    val badgeLabel = when {
        planAwaitingApproval -> tr("待确认", "Review")
        state.goalStatus == "blocked" -> tr("受阻", "Blocked")
        state.activeBgCount > 0 -> if (isZh) "${state.activeBgCount} 个运行中" else "${state.activeBgCount} active"
        else -> tr("进行中", "Live")
    }
    val headerElapsedText = state.earliestStartedAtMs?.takeIf { nowMs >= it }?.let {
        formatCompactElapsed((nowMs - it) / 1000L)
    }
    val avatarState = when {
        state.needsAttention -> BotLivingState.BLOCKED
        isRunning -> BotLivingState.WORKING
        else -> BotLivingState.THINKING
    }

    val renderPlanCard: @Composable () -> Unit = {
        val isAwaiting = state.planStatus == "awaiting_approval"
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = if (isAwaiting) {
                colors.warning.copy(alpha = if (colors.isDark) 0.16f else 0.10f)
            } else {
                insetWellBg
            },
            border = BorderStroke(
                0.6.dp,
                if (isAwaiting) colors.warning.copy(alpha = 0.28f) else colors.borderSubtle
            ),
            modifier = Modifier.fillMaxWidth()
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                if (isAwaiting) {
                    LivePulseDot(color = colors.warning)
                }
                Text(
                    text = state.planTitle ?: tr("执行计划", "Plan"),
                    color = colors.textPrimary,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                if (isAwaiting) {
                    Surface(
                        shape = RoundedCornerShape(99.dp),
                        color = colors.blueAccent,
                        modifier = Modifier.clickable(enabled = actionBusy != "plan-approve") {
                            if (hapticsEnabled) RokBotHaptics.tick(hostView)
                            onPlanDecision("approve")
                        }
                    ) {
                        Text(
                            text = tr("批准", "Approve"),
                            color = Color.White,
                            fontSize = 10.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp)
                        )
                    }
                    Surface(
                        shape = RoundedCornerShape(99.dp),
                        color = colors.bgCard,
                        border = BorderStroke(0.6.dp, colors.borderSubtle),
                        modifier = Modifier.clickable(enabled = actionBusy != "plan-reject") {
                            if (hapticsEnabled) RokBotHaptics.tick(hostView)
                            onPlanDecision("reject")
                        }
                    ) {
                        Text(
                            text = tr("驳回", "Reject"),
                            color = colors.textSecondary,
                            fontSize = 10.5.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp)
                        )
                    }
                }
            }
        }
    }

    Surface(
        shape = RoundedCornerShape(20.dp),
        color = colors.glassSurface,
        border = BorderStroke(0.8.dp, if (colors.isDark) colors.hairlineStrong else colors.hairlineRing),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = modifier.rokBotSoftShadow(
            shapeRadiusDp = 20.dp,
            offsetY = 6.dp,
            blurRadius = 22.dp,
            alpha = if (colors.isDark) 0.32f else 0.10f
        )
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 10.dp)
                .animateContentSize(animationSpec = spring(dampingRatio = 0.84f, stiffness = 440f)),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Box(
                modifier = Modifier
                    .align(Alignment.CenterHorizontally)
                    .width(28.dp)
                    .height(3.dp)
                    .clip(RoundedCornerShape(99.dp))
                    .background(colors.border.copy(alpha = 0.75f))
            )

            // Compact header row
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                AgentAvatar(
                    agent = agent,
                    allAgents = allAgents,
                    gatewayUrl = gatewayUrl,
                    size = 20.dp,
                    livingState = avatarState,
                    showRunningDot = false
                )
                Text(
                    text = tr("任务进展", "Task Progress"),
                    color = colors.textPrimary,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Surface(
                    shape = RoundedCornerShape(99.dp),
                    color = badgeBg
                ) {
                    Text(
                        text = badgeLabel,
                        color = badgeFg,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.5.dp)
                    )
                }
                Spacer(Modifier.weight(1f))
                if (!headerElapsedText.isNullOrBlank()) {
                    Text(
                        text = headerElapsedText,
                        color = colors.textMuted,
                        fontSize = 11.sp,
                        style = TextStyle(fontFeatureSettings = "tnum")
                    )
                }
                Surface(
                    onClick = onClose,
                    shape = CircleShape,
                    color = colors.bgSurface2,
                    modifier = Modifier.size(22.dp)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = tr("关闭", "Close"),
                            tint = colors.textSecondary,
                            modifier = Modifier.size(13.dp)
                        )
                    }
                }
            }

            // Scrollable compact body
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(7.dp)
            ) {
                if (planAwaitingApproval) {
                    renderPlanCard()
                }

                // Compact Main thread row
                if (state.hasMainStep) {
                    val liveStep = ap?.liveStep
                    val stepTitle = humanizeTaskStep(ap?.currentStep, isZh)
                        ?: resolveSemanticActivity(activeToolName ?: liveStep?.toolName, liveStep?.detail)?.let {
                            if (isZh) it.labelZh else it.labelEn
                        }?.trimEnd('…')
                        ?: tr("执行中", "Running")
                    val stepDetail = TaskDescriptionFormatter.humanizeLiveStepDetail(
                        rawDetail = liveStep?.detail,
                        toolName = activeToolName ?: liveStep?.toolName,
                        stepTitle = stepTitle,
                        isZh = isZh
                    )
                    val startedAt = liveStep?.startedAtMs?.takeIf { it > 0L }
                    Surface(
                        shape = RoundedCornerShape(13.dp),
                        color = insetWellBg,
                        border = BorderStroke(0.6.dp, colors.borderSubtle),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp)
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                LivePulseDot(color = colors.blueAccent)
                                Text(
                                    text = tr("主线程", "Main"),
                                    color = colors.blueAccent,
                                    fontSize = 10.5.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                                Text(
                                    text = "·",
                                    color = colors.textMuted,
                                    fontSize = 10.5.sp
                                )
                                Text(
                                    text = stepTitle,
                                    color = colors.textPrimary,
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f)
                                )
                                if (startedAt != null && nowMs >= startedAt) {
                                    Text(
                                        text = formatCompactElapsed((nowMs - startedAt) / 1000L),
                                        color = colors.textMuted,
                                        fontSize = 11.sp,
                                        style = TextStyle(fontFeatureSettings = "tnum")
                                    )
                                }
                            }
                            if (stepDetail != null) {
                                Text(
                                    text = stepDetail,
                                    color = colors.textSecondary,
                                    fontSize = 11.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.padding(start = 18.dp)
                                )
                            }
                        }
                    }
                }

                // Single unified grouped container for running background tasks
                if (state.workers.isNotEmpty() || state.jobs.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (showBgLabel) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 2.dp),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(
                                    text = tr("后台任务", "Background Tasks"),
                                    color = colors.textMuted,
                                    fontSize = 10.5.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                                if (showBgCount) {
                                    Text(
                                        text = if (isZh) "${state.activeBgCount} 个运行中" else "${state.activeBgCount} running",
                                        color = colors.textMuted,
                                        fontSize = 10.sp,
                                        style = TextStyle(fontFeatureSettings = "tnum")
                                    )
                                }
                            }
                        }

                        Surface(
                            shape = RoundedCornerShape(13.dp),
                            color = insetWellBg,
                            border = BorderStroke(0.6.dp, colors.borderSubtle),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(modifier = Modifier.fillMaxWidth()) {
                                state.workers.forEachIndexed { idx, worker ->
                                    if (idx > 0) {
                                        HorizontalDivider(
                                            thickness = 0.5.dp,
                                            color = colors.borderSubtle,
                                            modifier = Modifier.padding(start = 28.dp, end = 10.dp)
                                        )
                                    }
                                    val isAcp = worker.kind.equals("acp", ignoreCase = true)
                                    val dotColor = if (isAcp) colors.semanticPurple else colors.blueAccent
                                    val safeWorkerTitle = if (TaskDescriptionFormatter.looksLikeCommandOrCode(worker.title)) {
                                        humanizeTaskStep(worker.title, isZh) ?: tr("后台任务", "Background task")
                                    } else {
                                        worker.title
                                    }
                                    val elapsedText = worker.startedAtMs?.takeIf { it > 0L && nowMs >= it }
                                        ?.let { formatCompactElapsed((nowMs - it) / 1000L) }
                                    val metaLine = buildList {
                                        worker.activity
                                            ?.let { humanizeTaskStep(it, isZh) }
                                            ?.takeIf { it.isNotBlank() && !it.equals(safeWorkerTitle, ignoreCase = true) }
                                            ?.let(::add)
                                        worker.model?.takeIf { it.isNotBlank() }?.let(::add)
                                        worker.steps?.takeIf { it > 0 }?.let {
                                            add(if (isZh) "$it 步" else "$it steps")
                                        }
                                    }.joinToString(" · ")

                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 10.dp, vertical = 7.5.dp),
                                        verticalArrangement = Arrangement.spacedBy(2.dp)
                                    ) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                                        ) {
                                            LivePulseDot(color = dotColor)
                                            Text(
                                                text = safeWorkerTitle,
                                                color = colors.textPrimary,
                                                fontSize = 12.5.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f)
                                            )
                                            if (isAcp) {
                                                Surface(
                                                    shape = RoundedCornerShape(4.dp),
                                                    color = colors.semanticPurple.copy(alpha = if (colors.isDark) 0.22f else 0.12f)
                                                ) {
                                                    Text(
                                                        text = "ACP",
                                                        color = colors.semanticPurple,
                                                        fontSize = 9.5.sp,
                                                        fontWeight = FontWeight.SemiBold,
                                                        modifier = Modifier.padding(horizontal = 4.5.dp, vertical = 1.dp)
                                                    )
                                                }
                                            }
                                            if (elapsedText != null) {
                                                Text(
                                                    text = elapsedText,
                                                    color = colors.textMuted,
                                                    fontSize = 11.sp,
                                                    style = TextStyle(fontFeatureSettings = "tnum")
                                                )
                                            }
                                        }
                                        if (metaLine.isNotEmpty()) {
                                            Text(
                                                text = metaLine,
                                                color = colors.textSecondary,
                                                fontSize = 11.sp,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.padding(start = 18.dp)
                                            )
                                        }
                                    }
                                }

                                state.jobs.forEachIndexed { idx, job ->
                                    if (idx > 0 || state.workers.isNotEmpty()) {
                                        HorizontalDivider(
                                            thickness = 0.5.dp,
                                            color = colors.borderSubtle,
                                            modifier = Modifier.padding(start = 28.dp, end = 10.dp)
                                        )
                                    }
                                    val jobElapsed = job.startedAtMs?.takeIf { it > 0L && nowMs >= it }
                                        ?.let { formatCompactElapsed((nowMs - it) / 1000L) }
                                    val jobTitle = humanizeTaskStep(job.label ?: job.command, isZh)
                                        ?: tr("正在后台执行命令", "Running background command")
                                    val jobWaiting = job.waitingFor?.takeIf { it.isNotBlank() }
                                        ?: TaskDescriptionFormatter.humanizeLiveStepDetail(
                                            rawDetail = job.command,
                                            toolName = "box_exec",
                                            stepTitle = jobTitle,
                                            isZh = isZh
                                        )
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 10.dp, vertical = 7.5.dp),
                                        verticalArrangement = Arrangement.spacedBy(2.dp)
                                    ) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                                        ) {
                                            LivePulseDot(color = colors.blueAccent)
                                            Icon(
                                                imageVector = Icons.Rounded.Terminal,
                                                contentDescription = null,
                                                tint = colors.textMuted,
                                                modifier = Modifier.size(12.dp)
                                            )
                                            Text(
                                                text = jobTitle,
                                                color = colors.textPrimary,
                                                fontSize = 12.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f)
                                            )
                                            if (jobElapsed != null) {
                                                Text(
                                                    text = jobElapsed,
                                                    color = colors.textMuted,
                                                    fontSize = 11.sp,
                                                    style = TextStyle(fontFeatureSettings = "tnum")
                                                )
                                            }
                                        }
                                        if (jobWaiting != null && jobWaiting != jobTitle) {
                                            Text(
                                                text = jobWaiting,
                                                color = colors.textSecondary,
                                                fontSize = 11.sp,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.padding(start = 18.dp)
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if (state.hasPlan && !planAwaitingApproval) {
                    renderPlanCard()
                }

                // Compact Goal card
                if (state.hasGoal) {
                    val isGoalActive = state.goalStatus == "active"
                    val action = if (isGoalActive) "pause" else "resume"
                    val hasRatio = state.goalMaxRounds != null && state.goalMaxRounds > 0
                    val ratio = if (hasRatio) {
                        (state.goalRound.toFloat() / state.goalMaxRounds!!.toFloat()).coerceIn(0f, 1f)
                    } else null
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = insetWellBg,
                        border = BorderStroke(0.6.dp, colors.borderSubtle),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                            verticalArrangement = Arrangement.spacedBy(5.dp)
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Flag,
                                    contentDescription = null,
                                    tint = colors.blueAccent,
                                    modifier = Modifier.size(12.dp)
                                )
                                Text(
                                    text = buildString {
                                        append(state.goalObjective ?: tr("长期目标", "Goal"))
                                        if (hasRatio) append("  ${state.goalRound}/${state.goalMaxRounds}")
                                    },
                                    color = colors.textPrimary,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f)
                                )
                                Surface(
                                    shape = RoundedCornerShape(99.dp),
                                    color = if (isGoalActive) colors.bgCard else colors.blueAccent.copy(alpha = 0.14f),
                                    border = if (isGoalActive) BorderStroke(0.6.dp, colors.borderSubtle) else null,
                                    modifier = Modifier.clickable(enabled = actionBusy != "goal-$action") {
                                        if (hapticsEnabled) RokBotHaptics.tick(hostView)
                                        onGoalAction(action)
                                    }
                                ) {
                                    Text(
                                        text = if (isGoalActive) tr("暂停", "Pause") else tr("恢复", "Resume"),
                                        color = if (isGoalActive) colors.textPrimary else colors.blueAccent,
                                        fontSize = 10.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp)
                                    )
                                }
                            }
                            if (ratio != null) {
                                LinearProgressIndicator(
                                    progress = { ratio },
                                    color = colors.blueAccent,
                                    trackColor = colors.bgCard,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(2.5.dp)
                                        .clip(RoundedCornerShape(99.dp))
                                )
                            }
                        }
                    }
                }

                if (!state.hasAnySection) {
                    Surface(
                        shape = RoundedCornerShape(13.dp),
                        color = insetWellBg,
                        border = BorderStroke(0.6.dp, colors.borderSubtle),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            LivePulseDot(color = colors.blueAccent)
                            Text(
                                text = humanizeTaskStep(ap?.currentStep ?: ap?.title, isZh)
                                    ?: tr("正在思考并组织回复…", "Working on it…"),
                                color = colors.textSecondary,
                                fontSize = 12.sp
                            )
                        }
                    }
                }
            }

            // Flat inline footer metadata
            if (state.touchedFilesCount > 0 || state.freshVerificationPassed != null) {
                HorizontalDivider(thickness = 0.5.dp, color = colors.borderSubtle)
                Row(
                    modifier = Modifier.padding(horizontal = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    if (state.touchedFilesCount > 0) {
                        Text(
                            text = if (isZh) "${state.touchedFilesCount} 个改动文件" else "${state.touchedFilesCount} file(s)",
                            color = colors.textMuted,
                            fontSize = 11.sp
                        )
                    }
                    if (state.touchedFilesCount > 0 && state.freshVerificationPassed != null) {
                        Text(
                            text = "·",
                            color = colors.textMuted,
                            fontSize = 11.sp
                        )
                    }
                    state.freshVerificationPassed?.let { passed ->
                        Text(
                            text = if (passed) {
                                if (isZh) "✓ 验证通过" else "✓ Verified"
                            } else {
                                if (isZh) "✕ 验证失败" else "✕ Check failed"
                            },
                            color = if (passed) colors.success else colors.danger,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                    }
                }
            }
        }
    }
}

private val PURE_STEP_PLACEHOLDER_ZH_RE = Regex("^正在推进第\\s*\\d+\\s*步.*|^第\\s*\\d+\\s*步$")
private val PURE_STEP_PLACEHOLDER_EN_RE = Regex("^working on step\\s*\\d+.*|^step\\s*#?\\d+$", RegexOption.IGNORE_CASE)
private val LEADING_STEP_PREFIX_RE = Regex("^(?:第\\s*\\d+\\s*步|step\\s*#?\\d+)\\s*(?:[·•:：\\-]\\s*)?", RegexOption.IGNORE_CASE)
private val RAW_TOOL_TOKEN_RE = Regex("^[a-zA-Z][a-zA-Z0-9_.:-]*$")

internal fun humanizeTaskStep(raw: String?, isZh: Boolean): String? {
    val t = raw?.trim().orEmpty()
    if (t.isEmpty()) return null
    if (PURE_STEP_PLACEHOLDER_ZH_RE.matches(t) || PURE_STEP_PLACEHOLDER_EN_RE.matches(t)) return null
    val cleaned = t.replaceFirst(LEADING_STEP_PREFIX_RE, "").trim()
    if (cleaned.isEmpty()) return null
    if (PURE_STEP_PLACEHOLDER_ZH_RE.matches(cleaned) || PURE_STEP_PLACEHOLDER_EN_RE.matches(cleaned)) return null
    val lower = cleaned.lowercase(Locale.US)
    if (lower == "shell" || lower == "bash" || lower == "run_shell" || lower.startsWith("background command")) {
        return if (isZh) "正在执行终端命令" else "Running command"
    }
    if (lower == "运行脚本" || lower == "在远程电脑运行脚本" || lower == "running script" || lower.startsWith("目标轮次") || lower.startsWith("goal round")) {
        return null
    }
    if (lower == "thinking" || lower == "reasoning") {
        return if (isZh) "正在分析与思考" else "Thinking"
    }
    // Map raw tool tokens (including "computer_window · bash") to friendly semantic labels
    val parts = cleaned.split(Regex("\\s*[·•]\\s*")).map { it.trim() }.filter { it.isNotEmpty() }
    if (parts.all { RAW_TOOL_TOKEN_RE.matches(it) }) {
        val fromLast = parts.lastOrNull()?.let { resolveSemanticActivity(it, null) }?.takeIf { it.isSpecificTool }
        val fromAny = fromLast ?: parts.firstNotNullOfOrNull { resolveSemanticActivity(it, null)?.takeIf { s -> s.isSpecificTool } }
        if (fromAny != null) {
            return if (isZh) fromAny.labelZh else fromAny.labelEn
        }
        return if (isZh) "正在处理" else "Working"
    }
    // Handle `head · tail` when tail is a complex raw command (e.g. `执行命令 · ssh -o ...`)
    if (parts.size >= 2) {
        val head = parts.first()
        val tail = parts.drop(1).joinToString(" · ")
        if (TaskDescriptionFormatter.looksLikeCommandOrCode(tail) && !TaskDescriptionFormatter.isSimpleKeepSuffixCommand(tail)) {
            return TaskDescriptionFormatter.inferFriendlyCommandLabel(tail, isZh)
                ?: humanizeTaskStep(head, isZh)
                ?: if (isZh) "正在执行终端命令" else "Running command"
        }
    }
    // Never show raw shell commands or CLI flags/paths verbatim
    if (TaskDescriptionFormatter.looksLikeCommandOrCode(cleaned)) {
        return TaskDescriptionFormatter.inferFriendlyCommandLabel(cleaned, isZh)
            ?: if (isZh) "正在执行终端命令" else "Running command"
    }
    return TaskDescriptionFormatter.truncateTaskStep(cleaned, 40)
}

internal fun resolveLivingBotActivityPhrase(
    expression: LivingBotExpression,
    semanticLabel: SemanticActivityLabel?,
    activeBgWorkers: Int,
    isRunning: Boolean,
    bgActivityRaw: String?,
    phraseIndex: Int,
    isZh: Boolean
): String {
    if (expression == LivingBotExpression.TURN_FAILED) {
        return if (isZh) "这一轮遇到了一点问题" else "Turn ran into an issue"
    }
    if (expression == LivingBotExpression.NEEDS_YOU) {
        return if (isZh) "等待你的确认…" else "Needs your input…"
    }
    if (expression == LivingBotExpression.TYPING) {
        return if (isZh) "正在输入回复…" else "Typing reply…"
    }
    if (!isRunning && activeBgWorkers > 0) {
        val humanized = humanizeTaskStep(bgActivityRaw, isZh)?.trim()?.trimEnd('…', '.')
        if (!humanized.isNullOrBlank()) {
            val phrased = if (isZh && !humanized.startsWith("正在") && !humanized.startsWith("在")) "正在$humanized"
            else humanized
            return "$phrased…"
        }
        return if (isZh) "正在努力推进…" else "Working hard on it…"
    }
    if (semanticLabel != null && semanticLabel.isSpecificTool) {
        return if (isZh) semanticLabel.labelZh else semanticLabel.labelEn
    }
    if (expression == LivingBotExpression.THINKING || expression == LivingBotExpression.SPAWNING) {
        val zh = listOf("正在思考…", "正在分析上下文…", "正在权衡方案…")
        val en = listOf("Thinking…", "Analyzing context…", "Reasoning…")
        val safeIdx = ((phraseIndex % zh.size) + zh.size) % zh.size
        return if (isZh) zh[safeIdx] else en[safeIdx]
    }
    val zh = listOf("正在努力推进…", "正在稳步处理…", "正在整理思路…")
    val en = listOf("Working hard on it…", "Making steady progress…", "Putting things together…")
    val safeIdx = ((phraseIndex % zh.size) + zh.size) % zh.size
    return if (isZh) zh[safeIdx] else en[safeIdx]
}

@Composable
private fun LivingBotActivityRow(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    activeGroupMembers: List<AgentSummary>,
    expression: LivingBotExpression,
    semanticLabel: SemanticActivityLabel?,
    elapsedMs: Long,
    activeBgWorkers: Int = 0,
    isRunning: Boolean = false,
    isCovered: Boolean = false,
    hapticsEnabled: Boolean,
    onToggleActivityPopover: (() -> Unit)? = null
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val reducedMotion = LocalReducedMotion.current
    val view = LocalView.current
    var pokeTrigger by remember { mutableIntStateOf(0) }
    var textWidthPx by remember { mutableFloatStateOf(0f) }

    // 340ms spring mark arrival (scale 0f -> 1f, dampingRatio = 0.82f)
    val markScale = remember { Animatable(if (reducedMotion) 1f else 0f) }
    LaunchedEffect(reducedMotion) {
        if (!reducedMotion && markScale.value < 1f) {
            markScale.animateTo(
                targetValue = 1f,
                animationSpec = spring(dampingRatio = 0.82f, stiffness = 260f)
            )
        } else {
            markScale.snapTo(1f)
        }
    }

    var phraseIndex by remember(expression) { mutableIntStateOf(0) }
    LaunchedEffect(expression, semanticLabel?.key) {
        if (semanticLabel == null || !semanticLabel.isSpecificTool) {
            while (isActive) {
                delay(3500L)
                phraseIndex = (phraseIndex + 1) % 3
            }
        }
    }

    val bgActivityRaw = agent.activeProgress?.workersPreview?.firstOrNull()?.activity?.takeIf { it.isNotBlank() }
        ?: agent.activeProgress?.currentStep?.takeIf { it.isNotBlank() }
    val phrase = resolveLivingBotActivityPhrase(
        expression = expression,
        semanticLabel = semanticLabel,
        activeBgWorkers = activeBgWorkers,
        isRunning = isRunning,
        bgActivityRaw = bgActivityRaw,
        phraseIndex = phraseIndex,
        isZh = isZh
    )

    val resolvedLabel = when {
        activeGroupMembers.size == 1 -> {
            val n = activeGroupMembers.first().name.ifBlank { activeGroupMembers.first().id }
            "$n · $phrase"
        }
        activeGroupMembers.size > 1 ->
            if (isZh) "${activeGroupMembers.size} 位成员$phrase" else "${activeGroupMembers.size} members · $phrase"
        else -> phrase
    }

    val shimmerPaused = reducedMotion || isCovered
    val shimmerProgressState: State<Float>? = if (!shimmerPaused) {
        val transition = rememberInfiniteTransition(label = "living_bot_shimmer")
        transition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = RokBotMotion.shimmerPeriodMs, easing = LinearEasing),
                repeatMode = RepeatMode.Restart
            ),
            label = "shimmer_progress"
        )
    } else {
        null
    }

    val baseColor = when (expression) {
        LivingBotExpression.TURN_FAILED -> colors.danger
        LivingBotExpression.NEEDS_YOU -> colors.warning
        else -> colors.textMuted
    }
    val highlightColor = when (expression) {
        LivingBotExpression.TURN_FAILED -> colors.danger.copy(alpha = 0.72f)
        LivingBotExpression.NEEDS_YOU -> colors.warning.copy(alpha = 0.78f)
        else -> colors.textPrimary.copy(alpha = if (colors.isDark) 0.92f else 0.80f)
    }

    val targetAgent = activeGroupMembers.firstOrNull() ?: agent
    val livingState = when (expression) {
        LivingBotExpression.THINKING -> BotLivingState.THINKING
        LivingBotExpression.TYPING -> BotLivingState.STREAMING
        LivingBotExpression.SPAWNING -> BotLivingState.SPAWNING
        LivingBotExpression.NEEDS_YOU -> BotLivingState.BLOCKED
        LivingBotExpression.TURN_FAILED -> BotLivingState.FAILED
        LivingBotExpression.CELEBRATING -> BotLivingState.FINISHED
        LivingBotExpression.WORKING -> when (semanticLabel?.key) {
            "search" -> BotLivingState.SEARCHING
            else -> BotLivingState.WORKING
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null
            ) {
                if (hapticsEnabled) RokBotHaptics.emojiPop(view)
                pokeTrigger += 1
                onToggleActivityPopover?.invoke()
            }
            .padding(top = 6.dp, bottom = 2.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Box(
            modifier = Modifier
                .graphicsLayer {
                    scaleX = markScale.value
                    scaleY = markScale.value
                }
        ) {
            AgentAvatar(
                agent = targetAgent,
                allAgents = allAgents,
                gatewayUrl = gatewayUrl,
                size = 28.dp,
                livingState = livingState,
                pokeTrigger = pokeTrigger
            )
        }
        if (activeGroupMembers.size > 1) {
            Spacer(Modifier.width(4.dp))
            Row(horizontalArrangement = Arrangement.spacedBy((-6).dp)) {
                activeGroupMembers.drop(1).take(2).forEach { member ->
                    AgentAvatar(
                        agent = member,
                        allAgents = allAgents,
                        gatewayUrl = gatewayUrl,
                        size = 20.dp,
                        showRunningDot = false
                    )
                }
            }
        }
        Spacer(Modifier.width(12.dp))
        Text(
            text = resolvedLabel,
            style = TextStyle(
                color = if (shimmerProgressState != null) Color.White else colors.textSecondary,
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium
            ),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .weight(1f, fill = false)
                .then(
                    if (shimmerProgressState != null) {
                        Modifier
                            .graphicsLayer {
                                compositingStrategy = androidx.compose.ui.graphics.CompositingStrategy.Offscreen
                            }
                            .drawWithContent {
                                drawContent()
                                val p = shimmerProgressState.value
                                val stepped = ((p * 60f).toInt().coerceIn(0, 59)) / 60f
                                val w = size.width.coerceAtLeast(120f)
                                val sweepCenter = -0.35f * w + stepped * (1.70f * w)
                                val bandHalf = (0.35f * w).coerceAtLeast(48f)
                                val peakWeight = when {
                                    stepped < 0.25f -> 0.40f
                                    stepped < 0.60f -> 0.40f + 0.60f * ((stepped - 0.25f) / 0.35f)
                                    stepped < 0.75f -> 1.00f - 0.60f * ((stepped - 0.60f) / 0.15f)
                                    else -> 0.40f
                                }
                                val peakColor = androidx.compose.ui.graphics.lerp(baseColor, highlightColor, peakWeight)
                                drawRect(
                                    brush = Brush.linearGradient(
                                        colors = listOf(baseColor, peakColor, baseColor),
                                        start = Offset(sweepCenter - bandHalf, 0f),
                                        end = Offset(sweepCenter + bandHalf, 0f)
                                    ),
                                    blendMode = androidx.compose.ui.graphics.BlendMode.SrcIn
                                )
                            }
                    } else {
                        Modifier
                    }
                )
        )
        val formattedElapsed = formatLivingActivityElapsed(elapsedMs)
        if (formattedElapsed != null) {
            Spacer(Modifier.width(6.dp))
            Text(
                text = "· $formattedElapsed",
                color = colors.textMuted,
                fontSize = 13.sp,
                style = TextStyle(fontFeatureSettings = "tnum")
            )
        }
    }
}

private data class AgentExchangeItem(
    val id: String,
    val senderName: String,
    val isFromPeer: Boolean,
    val content: String,
    val timestampLabel: String
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AgentExchangeSheet(
    agentId: String,
    peerAgentId: String,
    peerAgent: AgentSummary?,
    peerName: String,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    repository: ChatRepository,
    onOpenPeerChat: () -> Unit,
    onOpenBotChat: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val selfAgent = remember(allAgents, agentId) { allAgents.find { it.id == agentId } }
    val selfName = selfAgent?.name?.takeIf { it.isNotBlank() } ?: agentId
    var loading by remember { mutableStateOf(true) }
    var showSpinner by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var items by remember { mutableStateOf<List<AgentExchangeItem>>(emptyList()) }
    var reloadNonce by remember { mutableIntStateOf(0) }
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val jumpThresholdPx = remember(density) { with(density) { 320.dp.toPx() } }
    var didInitialScroll by remember(agentId, peerAgentId) { mutableStateOf(false) }

    LaunchedEffect(items.size) {
        if (!didInitialScroll && items.isNotEmpty()) {
            listState.scrollToItem(items.size)
            didInitialScroll = true
        }
    }

    val showJumpToBottom by remember(listState, jumpThresholdPx) {
        derivedStateOf {
            val layout = listState.layoutInfo
            val lastVisible = layout.visibleItemsInfo.lastOrNull()
            val avgSize = if (layout.visibleItemsInfo.isNotEmpty()) {
                layout.visibleItemsInfo.sumOf { it.size }.toFloat() / layout.visibleItemsInfo.size
            } else {
                0f
            }
            ChatTranscriptLayoutRules.isForwardListScrolledPastBottomThreshold(
                canScrollForward = listState.canScrollForward,
                totalItemsCount = layout.totalItemsCount,
                lastVisibleIndex = lastVisible?.index ?: -1,
                lastVisibleBottomOffset = if (lastVisible != null) lastVisible.offset + lastVisible.size else 0,
                viewportEndContentOffset = layout.viewportEndOffset - layout.afterContentPadding,
                averageVisibleItemSizePx = avgSize,
                thresholdPx = jumpThresholdPx,
                hasTailAnchor = true
            )
        }
    }

    LaunchedEffect(loading) {
        if (loading) {
            delay(300L)
            if (loading) showSpinner = true
        } else {
            showSpinner = false
        }
    }

    LaunchedEffect(agentId, peerAgentId, reloadNonce) {
        loading = true
        errorMsg = null
        val localEntries = TranscriptNormalizer.filterAgentExchangeEntries(
            entries = repository.chatState.value.entries,
            selfAgentId = agentId,
            peerAgentId = peerAgentId,
            peerName = peerName,
            fromPeerPerspective = false
        )
        val localItems = TranscriptNormalizer.extractAgentExchangeMessages(
            entries = localEntries,
            selfAgentId = agentId,
            selfAgentName = selfName,
            peerAgentId = peerAgentId,
            peerName = peerName,
            allAgents = allAgents
        ).map { msg ->
            AgentExchangeItem(
                id = msg.id,
                senderName = msg.senderName,
                isFromPeer = msg.isFromPeer,
                content = msg.content,
                timestampLabel = if (msg.timestampMs > 0L) TimeFormatter.formatClock(msg.timestampMs, null) else ""
            )
        }
        if (localItems.isNotEmpty() && items.isEmpty()) {
            items = localItems
        }

        val res = withContext(Dispatchers.IO) {
            runCatching {
                repository.api.getAgentExchange(
                    agentId = agentId,
                    peerAgentId = peerAgentId,
                    limit = 60,
                    peerName = peerName
                )
            }
        }
        res.onSuccess { remoteEntries ->
            val remoteItems = TranscriptNormalizer.extractAgentExchangeMessages(
                entries = remoteEntries,
                selfAgentId = agentId,
                selfAgentName = selfName,
                peerAgentId = peerAgentId,
                peerName = peerName,
                allAgents = allAgents
            ).map { msg ->
                AgentExchangeItem(
                    id = msg.id,
                    senderName = msg.senderName,
                    isFromPeer = msg.isFromPeer,
                    content = msg.content,
                    timestampLabel = if (msg.timestampMs > 0L) TimeFormatter.formatClock(msg.timestampMs, null) else ""
                )
            }
            if (remoteItems.isNotEmpty()) {
                items = remoteItems
            } else if (localItems.isNotEmpty()) {
                items = localItems
            }
            errorMsg = null
            loading = false
        }.onFailure { err ->
            if (localItems.isNotEmpty()) {
                items = localItems
                errorMsg = null
            } else if (items.isEmpty()) {
                errorMsg = err.message ?: trZh(isZh, "加载协作记录失败", "Failed to load exchange")
            }
            loading = false
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgPaper,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.75f)
                .navigationBarsPadding()
                .padding(horizontal = 16.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                AgentAvatar(
                    agent = peerAgent ?: AgentSummary(id = peerAgentId, name = peerName),
                    allAgents = allAgents,
                    gatewayUrl = gatewayUrl,
                    size = 34.dp
                )
                Spacer(Modifier.width(10.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = peerName.ifBlank { peerAgentId },
                        color = colors.textPrimary,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = tr("Bot 间协作记录", "Inter-Bot Exchange"),
                        color = colors.textMuted,
                        fontSize = 12.sp
                    )
                }
                TextButton(onClick = onOpenPeerChat) {
                    Text(tr("打开对话", "Open Chat"), color = colors.blueAccent, fontWeight = FontWeight.SemiBold)
                }
            }
            HorizontalDivider(thickness = RokBotSize.divider, color = colors.borderSubtle)
            when {
                loading && items.isEmpty() -> {
                    Box(modifier = Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                        if (showSpinner) {
                            CircularProgressIndicator(modifier = Modifier.size(26.dp), strokeWidth = 2.5.dp)
                        }
                    }
                }
                errorMsg != null && items.isEmpty() -> {
                    Column(
                        modifier = Modifier.weight(1f).fillMaxWidth(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center
                    ) {
                        Text(errorMsg.orEmpty(), color = colors.danger, fontSize = 14.sp)
                        Spacer(Modifier.height(10.dp))
                        OutlinedButton(onClick = { reloadNonce++ }, shape = RoundedCornerShape(RokBotRadius.pill)) {
                            Text(tr("重试", "Retry"), color = colors.textPrimary)
                        }
                    }
                }
                items.isEmpty() -> {
                    Box(modifier = Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                        Text(
                            text = tr("暂无协作对话记录", "No agent exchange messages yet"),
                            color = colors.textMuted,
                            fontSize = 14.sp
                        )
                    }
                }
                else -> {
                    Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                        LazyColumn(
                            state = listState,
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(vertical = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            itemsIndexed(items, key = { _, item -> item.id }) { _, ex ->
                                val senderAgent = if (ex.isFromPeer) {
                                    peerAgent ?: AgentSummary(id = peerAgentId, name = peerName)
                                } else {
                                    selfAgent ?: AgentSummary(id = agentId, name = selfName)
                                }
                                Surface(
                                    shape = RoundedCornerShape(14.dp),
                                    color = if (ex.isFromPeer) RokBotSandTokens.bgCard else colors.bgSurface2,
                                    border = BorderStroke(RokBotSize.border, colors.borderSubtle),
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    Column(modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp)) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            AgentAvatar(
                                                agent = senderAgent,
                                                allAgents = allAgents,
                                                gatewayUrl = gatewayUrl,
                                                size = 18.dp,
                                                showRunningDot = false
                                            )
                                            Spacer(Modifier.width(6.dp))
                                            Text(
                                                text = ex.senderName,
                                                color = colors.textSecondary,
                                                fontSize = 12.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f)
                                            )
                                            if (ex.timestampLabel.isNotBlank()) {
                                                Text(
                                                    text = ex.timestampLabel,
                                                    color = colors.textMuted,
                                                    fontSize = 11.sp,
                                                    style = TextStyle(fontFeatureSettings = "tnum")
                                                )
                                            }
                                        }
                                        Spacer(Modifier.height(6.dp))
                                        RokBotMarkdown(
                                            content = ex.content,
                                            textColor = colors.textPrimary,
                                            allAgents = allAgents,
                                            gatewayUrl = gatewayUrl,
                                            onClickBotChip = { targetBot ->
                                                onDismiss()
                                                onOpenBotChat(targetBot.id)
                                            }
                                        )
                                    }
                                }
                            }
                            item(key = "exchange_sheet_tail") {
                                Spacer(Modifier.height(1.dp))
                            }
                        }

                        BackUnreadButton(
                            visible = showJumpToBottom,
                            arrivalCount = 0,
                            unreadCount = 0,
                            isZh = isZh,
                            onJumpToFirstArrival = {},
                            onJumpToBottom = {
                                scope.launch {
                                    val tailIndex = (listState.layoutInfo.totalItemsCount - 1).coerceAtLeast(0)
                                    val lastVis = listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0
                                    if (tailIndex - lastVis > 25) {
                                        listState.scrollToItem((tailIndex - 12).coerceAtLeast(0))
                                    }
                                    listState.animateScrollToItem(tailIndex)
                                }
                            },
                            modifier = Modifier
                                .align(Alignment.BottomCenter)
                                .padding(bottom = 12.dp)
                        )
                    }
                }
            }
            // Locked read-only footer pill
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 10.dp),
                contentAlignment = Alignment.Center
            ) {
                Surface(
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = colors.bgSurface2,
                    border = BorderStroke(RokBotSize.border, colors.borderSubtle)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Lock,
                            contentDescription = null,
                            tint = colors.textMuted,
                            modifier = Modifier.size(13.dp)
                        )
                        Text(
                            text = tr("Bot 间协作记录为只读视图", "Agent exchange transcript is read-only"),
                            color = colors.textMuted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MultiSelectTopBar(
    selectedCount: Int,
    allSelected: Boolean,
    onCancel: () -> Unit,
    onToggleSelectAll: () -> Unit,
    onDeleteClick: () -> Unit
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.bgHeader)
            .statusBarsPadding()
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        IconButton(onClick = onCancel) {
            Icon(Icons.Rounded.Close, contentDescription = tr("取消", "Cancel"), tint = colors.textPrimary)
        }
        Text(
            text = tr("已选 $selectedCount 条", "$selectedCount selected"),
            color = colors.textPrimary,
            fontSize = 17.sp,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.weight(1f)
        )
        TextButton(onClick = onToggleSelectAll) {
            Text(
                text = if (allSelected) tr("清空", "Clear") else tr("全选", "Select all"),
                color = colors.blueAccent
            )
        }
        IconButton(onClick = onDeleteClick, enabled = selectedCount > 0) {
            Icon(
                Icons.Rounded.DeleteOutline,
                contentDescription = tr("删除", "Delete"),
                tint = if (selectedCount > 0) colors.danger else colors.textMuted
            )
        }
    }
}

/** Floating multi-select bottom pill (`N selected | Copy | Forward | Select All / Clear | Cancel | Delete`). */
@Composable
private fun MultiSelectBottomPill(
    selectedCount: Int,
    allSelected: Boolean,
    onToggleSelectAll: () -> Unit,
    onCopySelected: () -> Unit,
    onForwardSelected: () -> Unit,
    onCancel: () -> Unit,
    onDelete: () -> Unit
) {
    val colors = RokBotPalette
    Surface(
        shape = CircleShape,
        color = colors.glassSurface,
        border = BorderStroke(1.dp, colors.glassStroke),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier.rokBotSoftShadow(shapeRadiusDp = 22.dp)
    ) {
        Row(
            modifier = Modifier
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            Text(
                text = tr("$selectedCount 条", "$selectedCount"),
                color = colors.textPrimary,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                style = TextStyle(fontFeatureSettings = "tnum"),
                modifier = Modifier.padding(start = 4.dp, end = 2.dp)
            )
            IconButton(
                onClick = onCopySelected,
                enabled = selectedCount > 0,
                modifier = Modifier.size(32.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.ContentCopy,
                    contentDescription = tr("复制", "Copy"),
                    tint = if (selectedCount > 0) colors.textPrimary else colors.textMuted,
                    modifier = Modifier.size(16.dp)
                )
            }
            IconButton(
                onClick = onForwardSelected,
                enabled = selectedCount > 0,
                modifier = Modifier.size(32.dp)
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.Reply,
                    contentDescription = tr("转发", "Forward"),
                    tint = if (selectedCount > 0) colors.textPrimary else colors.textMuted,
                    modifier = Modifier
                        .size(17.dp)
                        .graphicsLayer { scaleX = -1f }
                )
            }
            TextButton(
                onClick = onToggleSelectAll,
                contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp),
                modifier = Modifier.height(32.dp)
            ) {
                Text(
                    text = if (allSelected) tr("清空", "Clear") else tr("全选", "All"),
                    color = colors.blueAccent,
                    fontSize = 12.5.sp
                )
            }
            TextButton(
                onClick = onCancel,
                contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp),
                modifier = Modifier.height(32.dp)
            ) {
                Text(tr("取消", "Cancel"), color = colors.textSecondary, fontSize = 12.5.sp)
            }
            Surface(
                onClick = onDelete,
                enabled = selectedCount > 0,
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = if (selectedCount > 0) colors.danger else colors.bgSurface2
            ) {
                Text(
                    text = if (selectedCount > 0) tr("删除 ($selectedCount)", "Delete ($selectedCount)") else tr("删除", "Delete"),
                    color = if (selectedCount > 0) Color.White else colors.textMuted,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                )
            }
        }
    }
}

@Composable
private fun TranscriptEntryRowWrapper(
    item: NormalizedChatItem,
    showGroupAuthor: Boolean,
    isGroupChat: Boolean,
    allAgents: List<AgentSummary>,
    agentId: String,
    gatewayUrl: String?,
    repository: ChatRepository,
    isMultiSelect: Boolean,
    isSelected: Boolean,
    isLifted: Boolean,
    liftedMediaKey: String? = null,
    isHighlighted: Boolean,
    currentUserId: String,
    quotedPreview: String?,
    quotedAuthor: String?,
    quotedAttachment: AttachmentRef? = null,
    onClickQuote: () -> Unit,
    onClickGroupMember: (AgentSummary?, String) -> Unit,
    onClickBotChip: (AgentSummary) -> Unit = {},
    onClickAgentAttribution: (String, AgentSummary?, String) -> Unit = { _, _, _ -> },
    onOpenVoiceReceipt: (NormalizedChatItem.VoiceCallReceipt) -> Unit,
    onOpenVoiceMemoTranscript: ((AttachmentRef, String?) -> Unit)? = null,
    onToggleReaction: (String) -> Unit,
    onDoubleTapLike: () -> Unit,
    onRetryTurn: () -> Unit,
    peekOffsetPx: Float,
    peekThresholdPx: Float,
    swipeController: TranscriptSwipeController? = null,
    onPointerActiveChange: (Boolean) -> Unit = {},
    isListScrolling: () -> Boolean = { false },
    listScrollAnchor: () -> Pair<Int, Int> = { 0 to 0 },
    timeZone: String?,
    edgeExclusionPx: Float,
    hapticsEnabled: Boolean,
    isSameRunAsPrev: Boolean = false,
    isSameRunAsNext: Boolean = false,
    attributionPeersOverride: List<AgentCommPeer>? = null,
    suppressAttribution: Boolean = false,
    onToggleSelect: () -> Unit,
    canLongPress: Boolean,
    onLongPress: (Rect, RegisteredMediaTarget?, RegisteredCaptionTarget?) -> Unit,
    onSwipeQuote: () -> Unit,
    onRetryFailed: () -> Unit,
    onOpenImage: (String) -> Unit,
    onOpenImageGallery: ((List<MediaLightboxItem>, Int) -> Unit)? = null,
    liftBridge: LiftGestureBridge? = null,
    onOpenComputer: (String?) -> Unit
) {
    val colors = RokBotPalette
    val scope = rememberCoroutineScope()
    val view = LocalView.current
    val density = LocalDensity.current
    val viewConfiguration = LocalViewConfiguration.current
    val tableDragLock = LocalTableHorizontalDragLock.current
    val suppressBubbleLongPress = LocalSuppressBubbleLongPress.current
    var localQuoteDragPx by remember { mutableFloatStateOf(0f) }
    val localQuoteSettleAnim = if (swipeController == null) remember { Animatable(0f) } else null
    var localQuoteSettleJob by remember { mutableStateOf<Job?>(null) }
    val quoteCuePx = with(density) { 6.dp.toPx() }
    val quoteThresholdPx = with(density) { 34.dp.toPx() }
    val quoteMaxLimitPx = with(density) { 54.dp.toPx() }
    val latestItemKey by rememberUpdatedState(item.key)
    val latestIsDeletable by rememberUpdatedState(item.isDeletable)
    val latestTimestampMs by rememberUpdatedState(item.timestampMs)
    val readPeekOffsetPx: () -> Float = { swipeController?.peekOffsetPx ?: peekOffsetPx }
    val readQuoteOffsetPx: () -> Float = { swipeController?.quoteOffsetFor(latestItemKey) ?: localQuoteDragPx }
    val showPeekClock by remember(swipeController) {
        derivedStateOf { latestTimestampMs > 0L && readPeekOffsetPx() < -4f }
    }
    val showQuoteBadge by remember(swipeController, quoteCuePx) {
        derivedStateOf { readQuoteOffsetPx() > quoteCuePx }
    }
    val quotePastThreshold by remember(swipeController, quoteThresholdPx) {
        derivedStateOf { readQuoteOffsetPx() >= quoteThresholdPx }
    }
    var pressed by remember { mutableStateOf(false) }
    val coordsHolder = remember {
        object {
            var content: LayoutCoordinates? = null
            var bubble: LayoutCoordinates? = null
            var row: LayoutCoordinates? = null
        }
    }
    val mediaTargets = remember { mutableMapOf<String, RegisteredMediaTarget>() }
    val captionTargets = remember { mutableMapOf<String, RegisteredCaptionTarget>() }
    val rowLongPressState = remember { RowLongPressActiveState() }
    val hasCombinedTextAndMedia = remember(item) {
        val b = item as? NormalizedChatItem.MessageBubble
        if (b == null) false
        else {
            val hasMedia = b.attachments.any { isImageAttachment(it) || isVideoAttachment(it) }
            val hasText = b.content.isNotBlank()
            hasMedia && hasText
        }
    }
    val hasCaptionOverlay = liftedMediaKey?.startsWith("caption|") == true
    val isWholeRowLifted = isLifted && !hasCombinedTextAndMedia && liftedMediaKey == null
    val isTextLifted = isLifted && hasCombinedTextAndMedia && liftedMediaKey == null && !hasCaptionOverlay
    var lastTapUpTimeMs by remember { mutableLongStateOf(0L) }
    var lastTapUpPos by remember { mutableStateOf(Offset.Zero) }
    val latestCanLongPress by rememberUpdatedState(canLongPress)
    val latestOnLongPress by rememberUpdatedState(onLongPress)
    val latestOnDoubleTapLike by rememberUpdatedState(onDoubleTapLike)
    val latestOnSwipeQuote by rememberUpdatedState(onSwipeQuote)
    val latestOnPointerActiveChange by rememberUpdatedState(onPointerActiveChange)
    val latestIsListScrolling by rememberUpdatedState(isListScrolling)
    val latestListScrollAnchor by rememberUpdatedState(listScrollAnchor)
    val isUserDirection = (item as? NormalizedChatItem.MessageBubble)?.isUser
        ?: (item is NormalizedChatItem.UserAttachmentTile)

    val pulseScaleAnim = if (isHighlighted) remember(item.key) { Animatable(1f) } else null
    if (isHighlighted && pulseScaleAnim != null) {
        LaunchedEffect(isHighlighted) {
            delay(280L)
            pulseScaleAnim.animateTo(1.02f, tween(durationMillis = 150))
            pulseScaleAnim.animateTo(1.0f, tween(durationMillis = 1200))
        }
    }

    var everPressed by remember { mutableStateOf(false) }
    val bubblePressAnim = if (everPressed) remember { Animatable(0f) } else null
    if (bubblePressAnim != null) {
        LaunchedEffect(pressed) {
            bubblePressAnim.animateTo(
                targetValue = if (pressed) 1f else 0f,
                animationSpec = tween(durationMillis = 90)
            )
        }
    }
    val bubbleModifier = Modifier
        .onPlaced { coordsHolder.bubble = it }
        .then(
            if (bubblePressAnim != null || pulseScaleAnim != null) {
                Modifier.graphicsLayer {
                    val press = bubblePressAnim?.value ?: 0f
                    val pulse = pulseScaleAnim?.value ?: 1f
                    val combinedScale = (1f - 0.03f * press) * pulse
                    scaleX = combinedScale
                    scaleY = combinedScale
                    transformOrigin = TransformOrigin(if (isUserDirection) 1f else 0f, 0.5f)
                    alpha = 1f - 0.15f * press
                }
            } else Modifier
        )
    val botTint = LocalBotTint.current
    val highlightColor = if (isHighlighted) {
        animateColorAsState(
            targetValue = if (botTint.enabled) {
                botTint.strong.copy(alpha = if (colors.isDark) 0.20f else 0.12f)
            } else {
                colors.textPrimary.copy(alpha = if (colors.isDark) 0.12f else 0.07f)
            },
            animationSpec = androidx.compose.animation.core.tween(320),
            label = "search_highlight"
        ).value
    } else {
        Color.Transparent
    }

    val rowSelectable = item.isDeletable && !item.entryId.startsWith("local-")

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .onPlaced { coordsHolder.row = it }
            .then(
                if (isHighlighted || highlightColor != Color.Transparent) {
                    Modifier
                        .clip(RoundedCornerShape(14.dp))
                        .background(highlightColor)
                } else {
                    Modifier
                }
            )
            .then(
                if (isWholeRowLifted) Modifier.graphicsLayer { alpha = 0f } else Modifier
            )
    ) {
        if (showPeekClock) {
            val clockText = remember(item.timestampMs, timeZone) {
                TimeFormatter.formatClock(item.timestampMs, timeZone)
            }
            Text(
                text = clockText,
                color = colors.textMuted,
                fontSize = 12.sp,
                style = TextStyle(fontFeatureSettings = "tnum"),
                modifier = Modifier
                    .align(Alignment.CenterEnd)
                    .padding(end = 4.dp)
                    .graphicsLayer {
                        val peekProgress = (-readPeekOffsetPx() / peekThresholdPx.coerceAtLeast(1f)).coerceIn(0f, 1f)
                        translationX = (1f - peekProgress) * peekThresholdPx * 0.45f
                        alpha = peekProgress
                    }
            )
        }

        if (showQuoteBadge) {
            Surface(
                shape = CircleShape,
                color = if (quotePastThreshold) colors.blueAccent else colors.bgSurface2,
                modifier = Modifier
                    .align(Alignment.CenterStart)
                    .padding(start = 4.dp)
                    .size(28.dp)
                    .graphicsLayer {
                        val q = readQuoteOffsetPx()
                        val progress = ((q - quoteCuePx) / (quoteThresholdPx - quoteCuePx).coerceAtLeast(1f)).coerceIn(0f, 1f)
                        val replyScale = 0.4f + 0.6f * progress
                        scaleX = replyScale
                        scaleY = replyScale
                        alpha = progress
                    }
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.Reply,
                        contentDescription = null,
                        tint = if (quotePastThreshold) Color.White else colors.textSecondary,
                        modifier = Modifier.size(16.dp)
                    )
                }
            }
        }

        Row(
            modifier = Modifier
                .offset { IntOffset((readPeekOffsetPx() + readQuoteOffsetPx()).roundToInt(), 0) }
                .fillMaxWidth()
                .then(if (isMultiSelect && !rowSelectable) Modifier.alpha(0.4f) else Modifier)
                .then(
                    if (isMultiSelect) {
                        Modifier.clickable(enabled = rowSelectable, onClick = onToggleSelect)
                    } else {
                        Modifier
                            .pointerInput(edgeExclusionPx, hapticsEnabled, swipeController) {
                                val activationPx = with(density) { 14.dp.toPx() }
                                val verticalFailPx = with(density) { 10.dp.toPx() }
                                fun setQuoteOffset(px: Float) {
                                    if (swipeController != null) {
                                        swipeController.activeQuoteRowKey = latestItemKey
                                        swipeController.quoteDragPx = px
                                    } else {
                                        localQuoteDragPx = px
                                    }
                                }
                                fun settleQuoteOffset() {
                                    val activeKey = latestItemKey
                                    val start = if (swipeController != null) swipeController.quoteOffsetFor(activeKey) else localQuoteDragPx
                                    if (swipeController != null) {
                                        swipeController.resetActiveMode()
                                        swipeController.quoteSettleJob?.cancel()
                                        swipeController.quoteSettleJob = scope.launch {
                                            swipeController.quoteSettleAnim.snapTo(start)
                                            swipeController.quoteSettleAnim.animateTo(0f, TranscriptSwipeSettleSpring) {
                                                swipeController.quoteDragPx = value
                                            }
                                            if (swipeController.activeQuoteRowKey == activeKey) {
                                                swipeController.activeQuoteRowKey = null
                                            }
                                        }
                                    } else {
                                        localQuoteSettleJob?.cancel()
                                        localQuoteSettleJob = scope.launch {
                                            val anim = localQuoteSettleAnim ?: return@launch
                                            anim.snapTo(start)
                                            anim.animateTo(0f, TranscriptSwipeSettleSpring) {
                                                localQuoteDragPx = value
                                            }
                                        }
                                    }
                                }
                                awaitEachGesture {
                                    val down = awaitFirstDown(requireUnconsumed = false)
                                    if (!latestIsDeletable ||
                                        down.position.x <= edgeExclusionPx ||
                                        down.position.x >= size.width - edgeExclusionPx ||
                                        (tableDragLock?.value == true)
                                    ) {
                                        return@awaitEachGesture
                                    }
                                    var totalDx = 0f
                                    var totalDy = 0f
                                    var draggingRight = false
                                    var rawDrag = 0f
                                    var detentFired = false
                                    while (true) {
                                        val event = awaitPointerEvent()
                                        val change = event.changes.firstOrNull { it.id == down.id } ?: break
                                        if (!change.pressed) break
                                        if (tableDragLock?.value == true ||
                                            swipeController?.activeMode == TranscriptSwipeMode.LEFT_PEEK
                                        ) {
                                            if (draggingRight) settleQuoteOffset()
                                            return@awaitEachGesture
                                        }
                                        val dx = change.position.x - change.previousPosition.x
                                        val dy = change.position.y - change.previousPosition.y
                                        if (!draggingRight) {
                                            totalDx += dx
                                            totalDy += dy
                                            if (abs(totalDy) > verticalFailPx && abs(totalDy) >= abs(totalDx)) {
                                                return@awaitEachGesture
                                            }
                                            if (totalDx < -activationPx && abs(totalDx) > abs(totalDy)) {
                                                return@awaitEachGesture
                                            }
                                            if (totalDx >= activationPx && abs(totalDx) > abs(totalDy) * 1.35f) {
                                                draggingRight = true
                                                swipeController?.activeMode = TranscriptSwipeMode.RIGHT_QUOTE
                                                swipeController?.quoteSettleJob?.cancel()
                                                localQuoteSettleJob?.cancel()
                                                pressed = false
                                                if (hapticsEnabled) RokBotHaptics.tick(view)
                                                change.consume()
                                                rawDrag = (totalDx - activationPx).coerceAtLeast(0f)
                                                val visual = computeSwipeQuotePx(rawDrag, density.density, quoteMaxLimitPx)
                                                if (!detentFired && visual >= quoteThresholdPx) {
                                                    detentFired = true
                                                    if (hapticsEnabled) RokBotHaptics.lightClick(view)
                                                } else if (detentFired && visual < quoteThresholdPx) {
                                                    detentFired = false
                                                }
                                                setQuoteOffset(visual)
                                            }
                                        } else {
                                            change.consume()
                                            rawDrag = (rawDrag + dx).coerceAtLeast(0f)
                                            val visual = computeSwipeQuotePx(rawDrag, density.density, quoteMaxLimitPx)
                                            if (!detentFired && visual >= quoteThresholdPx) {
                                                detentFired = true
                                                if (hapticsEnabled) RokBotHaptics.lightClick(view)
                                            } else if (detentFired && visual < quoteThresholdPx) {
                                                detentFired = false
                                            }
                                            setQuoteOffset(visual)
                                        }
                                    }
                                    if (draggingRight) {
                                        val currentOffset = if (swipeController != null) swipeController.quoteOffsetFor(latestItemKey) else localQuoteDragPx
                                        if (currentOffset >= quoteThresholdPx) {
                                            latestOnSwipeQuote()
                                        }
                                        settleQuoteOffset()
                                    }
                                }
                            }
                            .pointerInput(Unit) {
                                val moveSlopPx = maxOf(viewConfiguration.touchSlop, with(density) { 10.dp.toPx() })
                                val doubleTapSlopPx = with(density) { 40.dp.toPx() }
                                awaitEachGesture {
                                    var downConsumedByChild = false
                                    val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                                    rowLongPressState.active = false
                                    val downPos = down.position
                                    val downScrollAnchor = latestListScrollAnchor()
                                    val startedWhileScrolling = latestIsListScrolling()
                                    val canTrackLongPress = latestCanLongPress && !startedWhileScrolling
                                    val downWinPos = if (canTrackLongPress) {
                                        coordsHolder.row?.takeIf { it.isAttached }?.localToWindow(downPos)
                                    } else null
                                    var lastLocalPos = downPos
                                    val downTime = down.uptimeMillis
                                    latestOnPointerActiveChange(true)
                                    var longPressFired = false
                                    var movedOrCancelled = !canTrackLongPress
                                    val holdJob: Job? = if (canTrackLongPress) scope.launch {
                                        if (latestCanLongPress && !startedWhileScrolling) {
                                            delay(MESSAGE_PRESS_HIGHLIGHT_DELAY_MS)
                                            val swipeActiveBeforePress = swipeController != null &&
                                                swipeController.activeMode != TranscriptSwipeMode.NONE
                                            val curAnchorBeforePress = latestListScrollAnchor()
                                            if (movedOrCancelled || downConsumedByChild || (suppressBubbleLongPress?.value == true) || ChatTranscriptLayoutRules.shouldCancelLongPress(
                                                    localDisplacementPx = hypot(lastLocalPos.x - downPos.x, lastLocalPos.y - downPos.y),
                                                    windowDisplacementPx = coordsHolder.row?.takeIf { it.isAttached }?.localToWindow(lastLocalPos)
                                                        ?.let { curW -> downWinPos?.let { (curW - it).getDistance() } ?: 0f } ?: 0f,
                                                    moveSlopPx = moveSlopPx,
                                                    isListScrolling = latestIsListScrolling(),
                                                    anchorBefore = downScrollAnchor,
                                                    anchorNow = curAnchorBeforePress,
                                                    isPointerConsumed = downConsumedByChild || (suppressBubbleLongPress?.value == true),
                                                    isSwipeActive = swipeActiveBeforePress
                                                )
                                            ) {
                                                movedOrCancelled = true
                                                return@launch
                                            }
                                            everPressed = true
                                            pressed = true
                                            delay(MESSAGE_ACTIONS_LONG_PRESS_MS - MESSAGE_PRESS_HIGHLIGHT_DELAY_MS)
                                            val swipeActiveBeforeFire = swipeController != null &&
                                                swipeController.activeMode != TranscriptSwipeMode.NONE
                                            val curAnchorBeforeFire = latestListScrollAnchor()
                                            if (movedOrCancelled || downConsumedByChild || (suppressBubbleLongPress?.value == true) || ChatTranscriptLayoutRules.shouldCancelLongPress(
                                                    localDisplacementPx = hypot(lastLocalPos.x - downPos.x, lastLocalPos.y - downPos.y),
                                                    windowDisplacementPx = coordsHolder.row?.takeIf { it.isAttached }?.localToWindow(lastLocalPos)
                                                        ?.let { curW -> downWinPos?.let { (curW - it).getDistance() } ?: 0f } ?: 0f,
                                                    moveSlopPx = moveSlopPx,
                                                    isListScrolling = latestIsListScrolling(),
                                                    anchorBefore = downScrollAnchor,
                                                    anchorNow = curAnchorBeforeFire,
                                                    isPointerConsumed = downConsumedByChild || (suppressBubbleLongPress?.value == true),
                                                    isSwipeActive = swipeActiveBeforeFire
                                                )
                                            ) {
                                                movedOrCancelled = true
                                                pressed = false
                                                return@launch
                                            }
                                            if (latestCanLongPress) {
                                                pressed = false
                                                val pressWinPos = coordsHolder.row?.takeIf { it.isAttached }?.localToWindow(lastLocalPos)
                                                val matchedMedia = if (pressWinPos != null) {
                                                    mediaTargets.values
                                                        .filter { mt ->
                                                            mt.coords.isAttached && mt.coords.boundsInWindow().contains(pressWinPos)
                                                        }
                                                        .minByOrNull { mt ->
                                                            val r = mt.coords.boundsInWindow()
                                                            r.width * r.height
                                                        }
                                                } else null
                                                val matchedCaption = if (matchedMedia == null && pressWinPos != null) {
                                                    captionTargets.values
                                                        .filter { ct ->
                                                            ct.coords.isAttached && ct.coords.boundsInWindow().contains(pressWinPos)
                                                        }
                                                        .minByOrNull { ct ->
                                                            val r = ct.coords.boundsInWindow()
                                                            r.width * r.height
                                                        }
                                                } else null
                                                val coords = matchedMedia?.coords?.takeIf { it.isAttached }
                                                    ?: matchedCaption?.coords?.takeIf { it.isAttached }
                                                    ?: coordsHolder.bubble?.takeIf { it.isAttached }
                                                    ?: coordsHolder.content?.takeIf { it.isAttached }
                                                if (coords != null) {
                                                    rowLongPressState.active = true
                                                    longPressFired = true
                                                    RokBotHaptics.longPressTrigger(view)
                                                    val pos = coords.positionInWindow()
                                                    val origin = IntArray(2)
                                                    view.rootView.getLocationOnScreen(origin)
                                                    val left = pos.x + origin[0]
                                                    val top = pos.y + origin[1]
                                                    pressWinPos?.let { winPos ->
                                                        liftBridge?.startTracking(winPos)
                                                    }
                                                    latestOnLongPress(
                                                        Rect(
                                                            left,
                                                            top,
                                                            left + coords.size.width,
                                                            top + coords.size.height
                                                        ),
                                                        matchedMedia,
                                                        matchedCaption
                                                    )
                                                }
                                            }
                                        }
                                    } else null
                                    try {
                                        while (true) {
                                            val event = awaitPointerEvent(
                                                if (longPressFired) PointerEventPass.Initial else PointerEventPass.Final
                                            )
                                            if (longPressFired) {
                                                event.changes.forEach { it.consume() }
                                                val ch = event.changes.firstOrNull { it.id == down.id }
                                                if (ch == null || !ch.pressed) {
                                                    val upWin = ch?.position?.let {
                                                        coordsHolder.row?.takeIf { c -> c.isAttached }?.localToWindow(it)
                                                    }
                                                    liftBridge?.finishTracking(upWin)
                                                    break
                                                }
                                                lastLocalPos = ch.position
                                                coordsHolder.row?.takeIf { it.isAttached }?.localToWindow(ch.position)?.let { winPos ->
                                                    liftBridge?.updatePosition(winPos)
                                                }
                                                continue
                                            }
                                            if (event.changes.count { it.pressed } > 1) {
                                                movedOrCancelled = true
                                                holdJob?.cancel()
                                                pressed = false
                                                latestOnPointerActiveChange(false)
                                                break
                                            }
                                            val ch = event.changes.firstOrNull { it.id == down.id }
                                            if (ch?.isConsumed == true) {
                                                downConsumedByChild = true
                                            }
                                            if (ch == null || !ch.pressed) {
                                                val upTime = ch?.uptimeMillis ?: downTime
                                                val consumedUp = ch?.isConsumed == true || downConsumedByChild
                                                if (!consumedUp && !movedOrCancelled && (upTime - downTime) < MESSAGE_ACTIONS_LONG_PRESS_MS) {
                                                    if (lastTapUpTimeMs > 0L &&
                                                        (upTime - lastTapUpTimeMs) < 260L &&
                                                        (downPos - lastTapUpPos).getDistance() <= doubleTapSlopPx
                                                    ) {
                                                        lastTapUpTimeMs = 0L
                                                        latestOnDoubleTapLike()
                                                    } else {
                                                        lastTapUpTimeMs = upTime
                                                        lastTapUpPos = downPos
                                                    }
                                                } else if (consumedUp) {
                                                    lastTapUpTimeMs = 0L
                                                }
                                                break
                                            }
                                            lastLocalPos = ch.position
                                            if (movedOrCancelled) {
                                                continue
                                            }
                                            val dx = ch.position.x - downPos.x
                                            val dy = ch.position.y - downPos.y
                                            val localDist = hypot(dx, dy)
                                            val swipeActive = swipeController != null && swipeController.activeMode != TranscriptSwipeMode.NONE
                                            val fastCancel = localDist > moveSlopPx ||
                                                latestIsListScrolling() ||
                                                latestListScrollAnchor() != downScrollAnchor ||
                                                ch.isConsumed ||
                                                (tableDragLock?.value == true) ||
                                                (suppressBubbleLongPress?.value == true) ||
                                                swipeActive
                                            val winDist = if (fastCancel) 0f else {
                                                val curWinPos = coordsHolder.row?.takeIf { it.isAttached }?.localToWindow(ch.position)
                                                if (downWinPos != null && curWinPos != null) (curWinPos - downWinPos).getDistance() else 0f
                                            }
                                            if (fastCancel || ChatTranscriptLayoutRules.shouldCancelLongPress(
                                                    localDisplacementPx = localDist,
                                                    windowDisplacementPx = winDist,
                                                    moveSlopPx = moveSlopPx,
                                                    isListScrolling = false,
                                                    anchorBefore = downScrollAnchor,
                                                    anchorNow = downScrollAnchor,
                                                    isPointerConsumed = false,
                                                    isSwipeActive = false
                                                )
                                            ) {
                                                movedOrCancelled = true
                                                holdJob?.cancel()
                                                pressed = false
                                                latestOnPointerActiveChange(false)
                                                break
                                            }
                                        }
                                    } finally {
                                        holdJob?.cancel()
                                        pressed = false
                                        rowLongPressState.active = false
                                        if (longPressFired && liftBridge?.isTracking == true) {
                                            liftBridge.finishTracking(null)
                                        }
                                        latestOnPointerActiveChange(false)
                                    }
                                }
                            }
                    }
                ),
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (isMultiSelect && rowSelectable) {
                Box(
                    modifier = Modifier
                        .padding(end = 10.dp)
                        .size(22.dp)
                        .clip(CircleShape)
                        .background(if (isSelected) colors.blueAccent else colors.bgSurface2),
                    contentAlignment = Alignment.Center
                ) {
                    if (isSelected) {
                        Icon(Icons.Rounded.Check, contentDescription = null, tint = Color.White, modifier = Modifier.size(14.dp))
                    }
                }
            }

            Box(
                modifier = Modifier
                    .weight(1f)
                    .onPlaced { coordsHolder.content = it }
            ) {
                CompositionLocalProvider(
                    LocalMediaTargetRegistry provides mediaTargets,
                    LocalCaptionTargetRegistry provides captionTargets,
                    LocalLiftedMediaKey provides liftedMediaKey,
                    LocalRowLongPressActiveState provides rowLongPressState
                ) {
                    TranscriptItemBody(
                        item = item,
                        showGroupAuthor = showGroupAuthor,
                        isGroupChat = isGroupChat,
                        allAgents = allAgents,
                        agentId = agentId,
                        gatewayUrl = gatewayUrl,
                        repository = repository,
                        bubbleModifier = bubbleModifier,
                        currentUserId = currentUserId,
                        quotedPreview = quotedPreview,
                        quotedAuthor = quotedAuthor,
                        quotedAttachment = quotedAttachment,
                        onClickQuote = onClickQuote,
                        onClickGroupMember = onClickGroupMember,
                        onClickBotChip = onClickBotChip,
                        onClickAgentAttribution = onClickAgentAttribution,
                        onOpenVoiceReceipt = onOpenVoiceReceipt,
                        onOpenVoiceMemoTranscript = onOpenVoiceMemoTranscript,
                        onToggleReaction = if (isMultiSelect) null else onToggleReaction,
                        onRetryFailed = onRetryFailed,
                        onRetryTurn = onRetryTurn,
                        onOpenImage = onOpenImage,
                        onOpenImageGallery = onOpenImageGallery,
                        onOpenComputer = onOpenComputer,
                        showLinkPreviews = true,
                        isSameRunAsPrev = isSameRunAsPrev,
                        isSameRunAsNext = isSameRunAsNext,
                        attributionPeersOverride = attributionPeersOverride,
                        suppressAttribution = suppressAttribution,
                        isTextLifted = isTextLifted
                    )
                }
            }
        }
    }
}

@Composable
private fun TranscriptItemBody(
    item: NormalizedChatItem,
    showGroupAuthor: Boolean,
    isGroupChat: Boolean,
    allAgents: List<AgentSummary>,
    agentId: String,
    gatewayUrl: String?,
    repository: ChatRepository,
    bubbleModifier: Modifier = Modifier,
    currentUserId: String,
    quotedPreview: String?,
    quotedAuthor: String?,
    quotedAttachment: AttachmentRef? = null,
    onClickQuote: (() -> Unit)?,
    onClickGroupMember: ((AgentSummary?, String) -> Unit)?,
    onClickBotChip: ((AgentSummary) -> Unit)? = null,
    onClickAgentAttribution: ((String, AgentSummary?, String) -> Unit)? = null,
    onOpenVoiceReceipt: (NormalizedChatItem.VoiceCallReceipt) -> Unit,
    onOpenVoiceMemoTranscript: ((AttachmentRef, String?) -> Unit)? = null,
    onToggleReaction: ((String) -> Unit)?,
    onRetryFailed: () -> Unit,
    onRetryTurn: () -> Unit,
    onOpenImage: (String) -> Unit,
    onOpenImageGallery: ((List<MediaLightboxItem>, Int) -> Unit)? = null,
    onOpenComputer: (String?) -> Unit,
    showLinkPreviews: Boolean = true,
    isSameRunAsPrev: Boolean = false,
    isSameRunAsNext: Boolean = false,
    attributionPeersOverride: List<AgentCommPeer>? = null,
    suppressAttribution: Boolean = false,
    isLiftPreview: Boolean = false,
    hideMediaInPreview: Boolean = false,
    isTextLifted: Boolean = false
) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    fun reportFailure(err: Throwable) {
        Toast.makeText(context, err.message ?: trZh(isZh, "操作失败", "Action failed"), Toast.LENGTH_SHORT).show()
    }
    when (item) {
        is NormalizedChatItem.MessageBubble -> MessageBubbleView(
            item = item,
            agentId = agentId,
            gatewayUrl = gatewayUrl,
            repository = repository,
            showGroupAuthor = showGroupAuthor,
            onRetry = onRetryFailed,
            onOpenImage = onOpenImage,
            onOpenImageGallery = onOpenImageGallery,
            currentUserId = currentUserId,
            onToggleReaction = onToggleReaction,
            bubbleModifier = bubbleModifier,
            allAgents = allAgents,
            isGroupChat = isGroupChat,
            quotedPreview = quotedPreview,
            quotedAuthor = quotedAuthor,
            quotedAttachment = quotedAttachment,
            onClickQuote = onClickQuote,
            onClickGroupMember = onClickGroupMember,
            onClickBotChip = onClickBotChip,
            onClickAgentAttribution = onClickAgentAttribution,
            onOpenVoiceMemoTranscript = onOpenVoiceMemoTranscript,
            showLinkPreviews = showLinkPreviews,
            isSameRunAsPrev = isSameRunAsPrev,
            isSameRunAsNext = isSameRunAsNext,
            attributionPeersOverride = attributionPeersOverride,
            suppressAttribution = suppressAttribution,
            isLiftPreview = isLiftPreview,
            hideMediaInPreview = hideMediaInPreview,
            isTextLifted = isTextLifted
        )
        is NormalizedChatItem.UserAttachmentTile -> UserAttachmentTileView(
            item = item,
            agentId = agentId,
            gatewayUrl = gatewayUrl,
            repository = repository,
            onOpenImage = onOpenImage,
            onOpenImageGallery = onOpenImageGallery,
            onOpenVoiceMemoTranscript = onOpenVoiceMemoTranscript,
            currentUserId = currentUserId,
            onToggleReaction = onToggleReaction,
            bubbleModifier = bubbleModifier
        )
        is NormalizedChatItem.VoiceCallReceipt -> VoiceCallReceiptCard(
            item = item,
            onOpenSheet = { onOpenVoiceReceipt(item) }
        )
        is NormalizedChatItem.ReasoningCard -> ReasoningCardView(item)
        is NormalizedChatItem.ToolGroup -> ToolGroupView(
            item = item,
            onOpenComputer = onOpenComputer,
            agentId = agentId,
            gatewayUrl = gatewayUrl,
            repository = repository,
            onOpenImage = onOpenImage,
            onOpenImageGallery = onOpenImageGallery
        )
        is NormalizedChatItem.ApprovalCard -> ApprovalCardView(
            item = item,
            onResolve = { decision ->
                scope.launch {
                    runCatching {
                        repository.api.resolveApproval(
                            agentId = agentId,
                            entryId = item.entryId,
                            approvalType = item.approvalType,
                            decision = decision,
                            requestId = item.requestId
                        )
                    }
                        .onSuccess {
                            repository.markApprovalResolvedLocally(agentId, item.entryId, item.approvalType, decision)
                        }
                        .onFailure(::reportFailure)
                }
            },
            onResolveAsync = { decision, extra ->
                withContext(Dispatchers.IO) {
                    runCatching {
                        repository.api.resolveApproval(
                            agentId = agentId,
                            entryId = item.entryId,
                            approvalType = item.approvalType,
                            decision = decision,
                            extraPayload = extra,
                            requestId = item.requestId
                        )
                        repository.markApprovalResolvedLocally(agentId, item.entryId, item.approvalType, decision)
                        Unit
                    }
                }.onFailure(::reportFailure)
            },
            onOpenComputer = onOpenComputer
        )
        is NormalizedChatItem.FormCard -> FormCardView(
            item = item,
            onRespondWidget = { value ->
                scope.launch {
                    val valueJson = kotlinx.serialization.json.JsonPrimitive(value)
                    runCatching {
                        repository.api.respondToWidget(agentId, item.entryId, valueJson)
                    }.onSuccess {
                        repository.markFormSettledLocally(
                            agentId = agentId,
                            entryId = item.entryId,
                            isUserForm = false,
                            dismissed = false,
                            respondedValue = valueJson
                        )
                    }.onFailure(::reportFailure)
                }
            },
            onSubmitForm = { valuesObj ->
                scope.launch {
                    runCatching { repository.api.submitUserForm(agentId, item.entryId, valuesObj) }
                        .onSuccess {
                            repository.markFormSettledLocally(
                                agentId = agentId,
                                entryId = item.entryId,
                                isUserForm = true,
                                dismissed = false,
                                formResolution = kotlinx.serialization.json.buildJsonObject {
                                    put("status", kotlinx.serialization.json.JsonPrimitive("submitted"))
                                    put("values", valuesObj)
                                }
                            )
                        }
                        .onFailure(::reportFailure)
                }
            },
            onDismiss = {
                scope.launch {
                    val isWidget = item.formType == "widget"
                    runCatching {
                        if (isWidget) repository.api.dismissWidget(agentId, item.entryId)
                        else repository.api.dismissUserForm(agentId, item.entryId)
                    }.onSuccess {
                        repository.markFormSettledLocally(
                            agentId = agentId,
                            entryId = item.entryId,
                            isUserForm = !isWidget,
                            dismissed = true
                        )
                    }.onFailure(::reportFailure)
                }
            },
            onRespondWidgetAsync = { value ->
                withContext(Dispatchers.IO) {
                    val valueJson = kotlinx.serialization.json.JsonPrimitive(value)
                    runCatching {
                        repository.api.respondToWidget(agentId, item.entryId, valueJson)
                        repository.markFormSettledLocally(
                            agentId = agentId,
                            entryId = item.entryId,
                            isUserForm = false,
                            dismissed = false,
                            respondedValue = valueJson
                        )
                        Unit
                    }
                }.onFailure(::reportFailure)
            },
            onSubmitFormAsync = { valuesObj ->
                withContext(Dispatchers.IO) {
                    runCatching {
                        repository.api.submitUserForm(agentId, item.entryId, valuesObj)
                        repository.markFormSettledLocally(
                            agentId = agentId,
                            entryId = item.entryId,
                            isUserForm = true,
                            dismissed = false,
                            formResolution = kotlinx.serialization.json.buildJsonObject {
                                put("status", kotlinx.serialization.json.JsonPrimitive("submitted"))
                                put("values", valuesObj)
                            }
                        )
                        Unit
                    }
                }.onFailure(::reportFailure)
            },
            onDismissAsync = {
                withContext(Dispatchers.IO) {
                    val isWidget = item.formType == "widget"
                    runCatching {
                        if (isWidget) repository.api.dismissWidget(agentId, item.entryId)
                        else repository.api.dismissUserForm(agentId, item.entryId)
                        repository.markFormSettledLocally(
                            agentId = agentId,
                            entryId = item.entryId,
                            isUserForm = !isWidget,
                            dismissed = true
                        )
                        Unit
                    }
                }.onFailure(::reportFailure)
            }
        )
        is NormalizedChatItem.HandoffBanner -> HandoffBannerView(
            item = item,
            onTakeOver = onOpenComputer,
            agentId = agentId,
            repository = repository
        )
        is NormalizedChatItem.RoutineSuggestionCard -> RoutineSuggestionCardView(
            item = item,
            agentId = agentId,
            repository = repository
        )
        is NormalizedChatItem.RichCard -> RichCardBubbleView(
            item = item,
            agentId = agentId,
            gatewayUrl = gatewayUrl,
            repository = repository
        )
        is NormalizedChatItem.SubagentRow -> SubagentRowView(item, allAgents = allAgents, gatewayUrl = gatewayUrl)
        is NormalizedChatItem.CompactionDivider -> CompactionDividerView()
        is NormalizedChatItem.TurnErrorChip -> TurnErrorChipView(item, onRetry = onRetryTurn)
    }
}

internal fun computeHasPendingChatAction(items: List<NormalizedChatItem>): Boolean {
    for (i in items.indices.reversed()) {
        val item = items[i]
        if ((item is NormalizedChatItem.MessageBubble && item.isUser) ||
            item is NormalizedChatItem.UserAttachmentTile
        ) {
            return false
        }
        if (item is NormalizedChatItem.ApprovalCard && item.status.equals("pending", ignoreCase = true)) {
            return true
        }
        if (item is NormalizedChatItem.FormCard && !item.resolved && !item.dismissed) {
            return true
        }
    }
    return false
}

internal fun shouldShowVoiceCallNudge(
    nudge: VoiceCallNudgeEvent?,
    currentAgentId: String,
    isVoiceCallActiveForAgent: Boolean,
    activeCallId: String? = null
): Boolean {
    if (nudge == null || isVoiceCallActiveForAgent) return false
    if (nudge.agentId != currentAgentId) return false
    if (!activeCallId.isNullOrBlank() && !nudge.callId.isNullOrBlank() && activeCallId == nudge.callId) {
        return false
    }
    return true
}

@Composable
private fun VoiceCallNudgePill(
    label: String,
    onJoin: () -> Unit,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    Box(modifier = Modifier.fillMaxWidth().padding(top = 6.dp), contentAlignment = Alignment.Center) {
        Surface(
            shape = RoundedCornerShape(22.dp),
            color = colors.glassSurface,
            border = BorderStroke(1.dp, colors.blueAccent.copy(alpha = 0.42f)),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier.rokBotSoftShadow(shapeRadiusDp = 22.dp)
        ) {
            Row(
                modifier = Modifier.padding(start = 12.dp, end = 6.dp, top = 5.dp, bottom = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.Call,
                    contentDescription = null,
                    tint = colors.blueAccent,
                    modifier = Modifier.size(16.dp)
                )
                Text(
                    text = label,
                    color = colors.textPrimary,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Surface(
                    onClick = onJoin,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = colors.blueAccent
                ) {
                    Text(
                        text = tr("加入", "Join"),
                        color = Color.White,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                    )
                }
                IconButton(
                    onClick = onDismiss,
                    modifier = Modifier.size(26.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = tr("关闭提示", "Dismiss nudge"),
                        tint = colors.textMuted,
                        modifier = Modifier.size(15.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun TtsSpeakingPill(
    loading: Boolean,
    paused: Boolean = false,
    progress: Float = 0f,
    onTogglePause: () -> Unit = {},
    onStop: () -> Unit
) {
    val colors = RokBotPalette
    Box(modifier = Modifier.fillMaxWidth().padding(top = 6.dp), contentAlignment = Alignment.Center) {
        Surface(
            shape = RoundedCornerShape(22.dp),
            color = colors.glassSurface,
            border = BorderStroke(1.dp, colors.glassStroke),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier.rokBotSoftShadow(shapeRadiusDp = 22.dp)
        ) {
            Column(modifier = Modifier.width(IntrinsicSize.Max)) {
                Row(
                    modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    if (loading) {
                        CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = colors.blueAccent)
                    } else {
                        IconButton(
                            onClick = onTogglePause,
                            modifier = Modifier.size(28.dp)
                        ) {
                            Icon(
                                imageVector = if (paused) Icons.Rounded.PlayArrow else Icons.Rounded.Pause,
                                contentDescription = if (paused) tr("继续", "Resume") else tr("暂停", "Pause"),
                                tint = colors.blueAccent,
                                modifier = Modifier.size(17.dp)
                            )
                        }
                    }
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = when {
                            loading -> tr("正在生成语音…", "Preparing audio…")
                            paused -> tr("已暂停", "Paused")
                            else -> tr("正在朗读…", "Reading aloud…")
                        },
                        color = colors.textPrimary,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium
                    )
                    Spacer(Modifier.width(6.dp))
                    TextButton(
                        onClick = onStop,
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                        modifier = Modifier.height(30.dp)
                    ) {
                        Icon(Icons.Rounded.Stop, contentDescription = null, tint = colors.danger, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(tr("停止", "Stop"), color = colors.danger, fontSize = 13.sp)
                    }
                }
                if (!loading && progress > 0f) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp)
                            .padding(bottom = 4.dp)
                            .height(2.dp)
                            .clip(CircleShape)
                            .background(colors.border)
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxHeight()
                                .fillMaxWidth(progress.coerceIn(0f, 1f))
                                .background(colors.blueAccent)
                        )
                    }
                }
            }
        }
    }
}

/**
 * Single & multi-message delete confirmation sheet:
 *  - Shows a 72-char preview snippet for single-message delete (without forcing multi-select!)
 *  - Awaits API completion with loading indicator & inline error display on failure
 */
@Composable
private fun MessageDeleteConfirmSheet(
    count: Int,
    previewSnippet: String?,
    isDeleting: Boolean,
    errorMessage: String?,
    onDismiss: () -> Unit,
    onConfirmDelete: () -> Unit
) {
    val colors = RokBotPalette
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .navigationBarsPadding()
                .padding(horizontal = 20.dp, vertical = 12.dp)
        ) {
            Text(
                text = if (count == 1) tr("删除这条消息？", "Delete this message?")
                else tr("删除 $count 条消息？", "Delete $count messages?"),
                color = colors.textPrimary,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold
            )
            if (count == 1 && !previewSnippet.isNullOrBlank()) {
                Spacer(Modifier.height(10.dp))
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.bgCard,
                    border = BorderStroke(RokBotSize.border, colors.border),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = "\"$previewSnippet\"",
                        color = colors.textSecondary,
                        fontSize = 13.5.sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp)
                    )
                }
            }
            Spacer(Modifier.height(8.dp))
            Text(
                text = tr(
                    "仅从本会话记录中移除，Bot 的记忆不受影响。",
                    "This will be permanently removed from this conversation history only."
                ),
                color = colors.textSecondary,
                fontSize = 14.sp
            )
            if (!errorMessage.isNullOrBlank()) {
                Spacer(Modifier.height(8.dp))
                Text(
                    text = errorMessage,
                    color = colors.danger,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium
                )
            }
            Spacer(Modifier.height(18.dp))
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedButton(
                    onClick = onDismiss,
                    enabled = !isDeleting,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    modifier = Modifier.weight(1f)
                ) {
                    Text(tr("取消", "Cancel"), color = colors.textPrimary)
                }
                Button(
                    onClick = onConfirmDelete,
                    enabled = !isDeleting,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    colors = ButtonDefaults.buttonColors(containerColor = colors.danger, contentColor = Color.White),
                    modifier = Modifier.weight(1f)
                ) {
                    if (isDeleting) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = Color.White
                        )
                    } else {
                        Text(tr("删除", "Delete"))
                    }
                }
            }
            Spacer(Modifier.height(20.dp))
        }
    }
}

private fun extractItemCopyText(item: NormalizedChatItem): String {
    return when (item) {
        is NormalizedChatItem.MessageBubble -> item.content
        is NormalizedChatItem.ReasoningCard -> item.text
        is NormalizedChatItem.ApprovalCard -> listOfNotNull(item.title, item.subtitle, item.detail).joinToString("\n")
        is NormalizedChatItem.FormCard -> item.prompt
        is NormalizedChatItem.UserAttachmentTile -> item.fileName
        is NormalizedChatItem.VoiceCallReceipt -> item.summary?.takeIf { it.isNotBlank() }
            ?: item.turns.joinToString("\n") { "${it.speaker}: ${it.text}" }
        is NormalizedChatItem.RoutineSuggestionCard -> listOfNotNull(item.title, item.description).filter { it.isNotBlank() }.joinToString("\n")
        is NormalizedChatItem.RichCard -> listOfNotNull(item.title, item.subtitle, item.summary).filter { it.isNotBlank() }.joinToString("\n")
        else -> ""
    }
}

internal fun computeOverlayActionsForTarget(
    item: NormalizedChatItem,
    mediaAttachment: AttachmentRef? = null,
    isMediaOnlyEntry: Boolean = false,
    captionText: String? = null
): List<OverlayAction> {
    val bubble = item as? NormalizedChatItem.MessageBubble
    val text = extractItemCopyText(item)
    val isLocal = item.entryId.startsWith("local-")

    if (mediaAttachment != null) {
        val isVideo = isVideoAttachment(mediaAttachment)
        val isImage = isImageAttachment(mediaAttachment)
        return buildList {
            if (isVideo) add(OverlayActions.PlayVideo)
            else if (isImage) add(OverlayActions.ViewImage)

            if (isImage) add(OverlayActions.CopyImage)
            add(OverlayActions.SaveMedia)
            add(OverlayActions.ShareMedia)

            if (item.isDeletable && !isLocal) add(OverlayActions.Reply)
            if (item.isDeletable && !isLocal) add(OverlayActions.Select)
            if (isMediaOnlyEntry && item.isDeletable) add(OverlayActions.Delete)
        }
    }

    if (!captionText.isNullOrBlank()) {
        return buildList {
            if (item.isDeletable && !isLocal) add(OverlayActions.Reply)
            add(OverlayActions.Copy)
            add(OverlayActions.SelectText)
            add(OverlayActions.ReadAloud)
            if (item.isDeletable && !isLocal) add(OverlayActions.Select)
            if (item.isDeletable) add(OverlayActions.Delete)
        }
    }

    val fallbackMedia = if (text.isBlank()) {
        when (item) {
            is NormalizedChatItem.MessageBubble -> item.attachments.firstOrNull()
            is NormalizedChatItem.UserAttachmentTile -> AttachmentRef(
                path = item.filePath,
                fileName = item.fileName,
                mimeType = item.mimeType
            )
            else -> null
        }
    } else null

    return buildList {
        // Group 0: Reply / Mark Unread / Branch Thread / Copy Table
        if (item.isDeletable && text.isNotBlank()) add(OverlayActions.Reply)
        if (bubble != null && !bubble.isUser && !isLocal) add(OverlayActions.MarkUnread)
        if (bubble != null && !isLocal && !bubble.isStreaming) add(OverlayActions.BranchThread)
        if (bubble != null && formatFirstMarkdownTable(bubble.content) != null) {
            add(OverlayActions.CopyTable)
            add(OverlayActions.CopyMarkdown)
        }

        // Group 1: Copy / Select text / Read aloud / Full screen / Copy link
        if (text.isNotBlank()) add(OverlayActions.Copy)
        if (bubble != null && extractExternalUrls(bubble.content, maxCount = 1).isNotEmpty()) {
            add(OverlayActions.CopyLink)
        }
        if (bubble != null && text.isNotBlank()) add(OverlayActions.SelectText)
        if (bubble != null && text.isNotBlank()) add(OverlayActions.ReadAloud)
        if (fallbackMedia != null && isImageAttachment(fallbackMedia)) add(OverlayActions.CopyImage)
        if (fallbackMedia != null) add(OverlayActions.SaveMedia)
        if (bubble != null && text.length > 600) add(OverlayActions.OpenFullScreen)

        // Group 2: Edit / Regenerate / Resend / Cancel send / Multi-Select
        if (bubble != null && bubble.isUser && !isLocal && !bubble.isStreaming && !bubble.branched && text.isNotBlank()) {
            add(OverlayActions.Edit)
        }
        if (bubble != null && !bubble.isUser && !bubble.isStreaming && !bubble.branched) {
            add(OverlayActions.Regenerate)
        }
        if (bubble != null && bubble.localStatus == "failed") {
            add(OverlayActions.Resend)
        }
        if (bubble != null && isLocal && (bubble.localStatus == "sending" || bubble.localStatus == "queued")) {
            add(OverlayActions.CancelSend)
        }
        if (item.isDeletable && !isLocal) {
            add(OverlayActions.Select)
        }

        // Group 3: Destructive Delete
        if (item.isDeletable) {
            add(OverlayActions.Delete)
        }
    }
}

private fun extractCanvasIdFromLink(rawUrl: String): String? {
    val trimmed = rawUrl.trim()
    val patterns = listOf(
        Regex("^canvas://([^/?#\\s]+)", RegexOption.IGNORE_CASE),
        Regex("^(?:rokbot|rokbot-local|grokbot|sand)://(?:app/v\\d+/)?canvas/([^/?#\\s]+)", RegexOption.IGNORE_CASE),
        Regex("/canvas/app/([^/?#\\s]+)", RegexOption.IGNORE_CASE)
    )
    for (p in patterns) {
        val m = p.find(trimmed) ?: continue
        return m.groupValues.getOrNull(1)?.takeIf { it.isNotBlank() }
    }
    return null
}

private fun resolveAttachmentDisplayName(context: Context, uri: Uri): String {
    var displayName: String? = null
    runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) {
                    displayName = cursor.getString(idx)?.trim()?.takeIf { it.isNotEmpty() }
                }
            }
        }
    }
    val base = displayName
        ?: uri.lastPathSegment?.substringAfterLast('/')?.trim()?.takeIf { it.isNotEmpty() }
        ?: "file"
    if (base.contains('.')) return base
    val mime = runCatching { context.contentResolver.getType(uri) }.getOrNull()
    val ext = mime?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }?.takeIf { it.isNotBlank() }
    return if (ext != null) "$base.$ext" else base
}

private fun trCtxToast(isZh: Boolean): String = if (isZh) "最多选择 500 条消息" else "Maximum 500 messages"

private fun resolveReplyExcerpt(item: NormalizedChatItem, isZh: Boolean): String {
    val text = extractItemCopyText(item).lineSequence().firstOrNull { it.isNotBlank() }.orEmpty().trim()
    if (text.isNotBlank()) return text.take(120)
    val bubble = item as? NormalizedChatItem.MessageBubble ?: return ""
    val firstAtt = bubble.attachments.firstOrNull() ?: return ""
    val name = firstAtt.name?.takeIf { it.isNotBlank() }
        ?: firstAtt.fileName?.takeIf { it.isNotBlank() }
        ?: firstAtt.fileNameSnake?.takeIf { it.isNotBlank() }
    if (!name.isNullOrBlank()) return name.take(120)
    val kind = (firstAtt.kind ?: firstAtt.mimeType ?: firstAtt.mimeTypeSnake ?: "").lowercase()
    return when {
        kind.startsWith("image") -> trZh(isZh, "[图片]", "Photo")
        kind.startsWith("video") -> trZh(isZh, "[视频]", "Video")
        kind.startsWith("audio") -> trZh(isZh, "[语音]", "Audio")
        else -> trZh(isZh, "[文件]", "File")
    }
}

private fun trZh(isZh: Boolean, zh: String, en: String): String = if (isZh) zh else en

internal data class RestoredDraftAttachmentsResult(
    val itemsToRestart: List<Pair<String, String>>
)

internal fun restoreDraftAttachments(
    decodedAttachments: List<DraftAttachment>,
    composerAttachments: MutableList<ComposerAttachmentItem>,
    unavailableErrorText: String,
    idGenerator: () -> String = { UUID.randomUUID().toString() }
): RestoredDraftAttachmentsResult {
    val itemsToRestart = mutableListOf<Pair<String, String>>()
    decodedAttachments.forEach { da ->
        val itemId = da.uploadId.ifBlank { idGenerator() }
        if (composerAttachments.any { it.id == itemId }) return@forEach
        val committed = da.committedPath?.takeIf { it.isNotBlank() }
        val localUri = da.localUri.trim()
        val unavailableError = if (committed == null && localUri.isBlank()) unavailableErrorText else null
        composerAttachments.add(
            ComposerAttachmentItem(
                id = itemId,
                localUri = localUri,
                name = da.name,
                size = da.size,
                mimeType = da.mimeType,
                progress = if (committed != null) 1f else 0f,
                committedPath = committed,
                error = unavailableError,
                durationMs = da.durationMs,
                width = da.width,
                height = da.height
            )
        )
        if (committed == null && localUri.isNotBlank()) {
            itemsToRestart.add(itemId to localUri)
        }
    }
    return RestoredDraftAttachmentsResult(itemsToRestart)
}

internal fun findStalledAttachmentUploads(
    composerAttachments: MutableList<ComposerAttachmentItem>,
    activeJobIds: Set<String>,
    unavailableErrorText: String
): List<Pair<String, String>> {
    val toRestart = mutableListOf<Pair<String, String>>()
    for (i in composerAttachments.indices) {
        val att = composerAttachments[i]
        if (att.committedPath == null && att.error.isNullOrBlank() && att.id !in activeJobIds) {
            if (att.localUri.isBlank()) {
                composerAttachments[i] = att.copy(error = unavailableErrorText)
            } else {
                toRestart.add(att.id to att.localUri)
            }
        }
    }
    return toRestart
}

internal fun updateAttachmentUploadProgress(
    attachments: MutableList<ComposerAttachmentItem>,
    itemId: String,
    progress: Float
) {
    val idx = attachments.indexOfFirst { it.id == itemId }
    if (idx >= 0) {
        val cur = attachments[idx]
        if (cur.committedPath == null && cur.error.isNullOrBlank()) {
            val clamped = progress.coerceIn(0f, 1f)
            if (clamped > cur.progress) {
                attachments[idx] = cur.copy(progress = clamped)
            }
        }
    }
}

@Immutable
private data class AgentAppearanceSnapshot(
    val id: String,
    val name: String,
    val avatarUrl: String?,
    val avatarVersion: String?,
    val avatarColor: String,
    val avatarShape: String,
    val avatarDataUrl: String?
)
