package dev.rokbot.app.widget

import android.net.Uri
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.repo.HomeGroupKey
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.live.LiveActivityPhase
import dev.rokbot.app.live.TaskDescriptionFormatter
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.nativeapp.RokBotAvatarShapes
import kotlinx.serialization.Serializable
import java.util.Calendar
import kotlin.math.max
import kotlin.math.min

@Serializable
data class WidgetDeckProgress(
    val done: Int = 0,
    val total: Int = 0,
    val open: Int? = null,
    val currentStep: String? = null,
    val kind: String? = null,
    val lane: String? = null,
    val runningWorkers: Int? = null,
    val runningJobs: Int? = null,
    val workerModel: String? = null,
    val startedAtMs: Long? = null,
    val planStatus: String? = null,
    val goalRound: Int? = null,
    val goalMaxRounds: Int? = null
)

@Serializable
data class WidgetDeckCounts(
    val total: Int = 0,
    val attention: Int = 0,
    val running: Int = 0,
    val unread: Int = 0
)

@Serializable
data class WidgetDeckItem(
    val agentId: String = "",
    val name: String = "",
    val title: String = "",
    val isGroup: Boolean = false,
    val avatarShape: String = "blob",
    val avatarColor: String = "blue",
    val avatarUrl: String? = null,
    val tier: String = "frequent", // attention | running | unread | scene | frequent
    val statusKind: String = "idle", // pending | running | unread | idle
    val reasonCode: String = "recent",
    val reasonLabelZh: String = "常用",
    val reasonLabelEn: String = "Recent",
    val preview: String = "",
    val score: Double = 0.0,
    val relevanceScore: Double = 25.0,
    val progress: WidgetDeckProgress? = null,
    val unreadCount: Int = 0,
    val lastActivityAtMs: Long = 0L,
    val voiceEnabled: Boolean = true,
    val deepLink: String = "",
    val voiceDeepLink: String? = null
) {
    fun localizedReason(isZh: Boolean): String = if (isZh) reasonLabelZh else reasonLabelEn

    fun displayReason(isZh: Boolean): String = TaskDescriptionFormatter.sanitizeWidgetReasonLabel(
        rawZh = reasonLabelZh,
        rawEn = reasonLabelEn,
        isZh = isZh,
        statusKind = statusKind,
        progress = progress
    )

    fun displayPreview(isZh: Boolean, fallbackUserTask: String? = null): String =
        TaskDescriptionFormatter.sanitizeWidgetPreview(
            raw = preview,
            progress = progress,
            fallbackUserTask = fallbackUserTask,
            statusKind = statusKind,
            isZh = isZh
        )

    fun compactStatusLabel(isZh: Boolean): String {
        if (progress?.planStatus == "awaiting_approval") {
            return if (isZh) "计划待审" else "Review plan"
        }
        if (statusKind == "running") {
            if (progress?.lane == "worker") {
                return if (isZh) "后台处理" else "In bg"
            }
            if (progress != null && TaskDescriptionFormatter.hasGenuineOpenTaskRatio(progress.done, progress.total, progress.open)) {
                return "${progress.done}/${progress.total}"
            }
            val maxR = progress?.goalMaxRounds
            if (maxR != null && maxR > 0) {
                return if (isZh) "推进目标" else "On goal"
            }
            val shortTag = TaskDescriptionFormatter.extractCapsuleShortText(
                headline = progress?.currentStep ?: preview,
                liveAction = progress?.currentStep,
                phase = LiveActivityPhase.TOOL,
                isZh = isZh,
                maxChars = 5
            )
            return if (shortTag.isNotBlank() && shortTag != "处理中" && shortTag != "Working") {
                shortTag
            } else {
                if (isZh) "处理中" else "Active"
            }
        }
        return when (statusKind) {
            "pending" -> if (isZh) "待确认" else "Action"
            "unread" -> if (isZh) "未读" else "Unread"
            else -> displayReason(isZh)
        }
    }

    fun resolvedChatUri(): String =
        deepLink.ifBlank { "rokbot-local://agent/${Uri.encode(agentId)}?from=widget" }

    fun resolvedVoiceUri(): String? =
        if (!voiceEnabled) null
        else voiceDeepLink?.takeIf { it.isNotBlank() }
            ?: "rokbot-local://agent/${Uri.encode(agentId)}?voice=1&from=widget"
}

@Serializable
data class WidgetDeckSnapshot(
    val ok: Boolean = true,
    val v: Int = 1,
    val isPaired: Boolean = true,
    val generatedAtMs: Long = System.currentTimeMillis(),
    val suggestedRefreshSec: Int = 1200,
    val context: String = "default",
    val timeBucket: String = "workday",
    val desktopActive: Boolean = false,
    val counts: WidgetDeckCounts = WidgetDeckCounts(),
    val hero: WidgetDeckItem? = null,
    val quickJump: List<WidgetDeckItem> = emptyList(),
    val items: List<WidgetDeckItem> = emptyList(),
    val rotationIndex: Int = 0,
    val rotationTotal: Int = 1
) {
    val resolvedHero: WidgetDeckItem?
        get() = hero ?: items.firstOrNull()

    val resolvedQuickJump: List<WidgetDeckItem>
        get() {
            val heroId = resolvedHero?.agentId
            val explicit = quickJump.filter { it.agentId.isNotBlank() && it.agentId != heroId }
            return if (explicit.isNotEmpty()) {
                explicit.take(3)
            } else {
                items.filter { it.agentId.isNotBlank() && it.agentId != heroId }.take(3)
            }
        }

    val wallItems: List<WidgetDeckItem>
        get() = items.take(4)

    /**
     * Rotates the hero slot while keeping `quickJump` and `items` in stable canonical order
     * (so tiles do not jump around).
     * - P0 `attention` heroes never rotate away.
     * - During auto-rotation (`manual == false`), a single running Bot stays pinned as hero,
     *   and 2+ running Bots rotate strictly among themselves.
     * - During manual tap cycling (`manual == true`), users can inspect any of the top 3 Bots.
     */
    fun withRotation(offset: Int, manual: Boolean = false): WidgetDeckSnapshot {
        if (items.size < 2 || items.first().tier == "attention") {
            return copy(
                hero = items.firstOrNull(),
                quickJump = items.drop(1).take(3),
                rotationIndex = 0,
                rotationTotal = 1
            )
        }
        val carouselSize = min(3, items.size)
        val poolCount = if (manual) {
            carouselSize
        } else {
            val runningInTop = items.take(carouselSize).count { it.tier == "running" }
            when {
                runningInTop == 1 -> 1
                runningInTop >= 2 -> runningInTop
                else -> carouselSize
            }
        }
        val effective = if (poolCount <= 1) 0 else ((offset % poolCount) + poolCount) % poolCount
        val selectedHero = items[effective]
        val stableQuickJump = items.filter { it.agentId != selectedHero.agentId }.take(3)
        return copy(
            hero = selectedHero,
            quickJump = stableQuickJump,
            rotationIndex = effective,
            rotationTotal = max(1, carouselSize)
        )
    }

    companion object {
        fun unpaired(nowMs: Long = System.currentTimeMillis()): WidgetDeckSnapshot =
            WidgetDeckSnapshot(
                ok = true,
                v = 1,
                isPaired = false,
                generatedAtMs = nowMs,
                suggestedRefreshSec = 1800
            )
    }
}

object WidgetDeckLocalBuilder {
    private val fencedCodeRegex = Regex("```[\\s\\S]*?```")
    private val inlineCodeRegex = Regex("`([^`]+)`")
    private val imageRegex = Regex("!\\[[^\\]]*]\\([^)]*\\)")
    private val linkRegex = Regex("\\[([^\\]]+)]\\([^)]*\\)")
    private val headingRegex = Regex("^\\s{0,3}#{1,6}\\s+", RegexOption.MULTILINE)
    private val listRegex = Regex("^\\s*[-*+]\\s+", RegexOption.MULTILINE)
    private val quoteRegex = Regex("^\\s*>\\s+", RegexOption.MULTILINE)
    private val emphRegex = Regex("[*_~]{1,3}([^*_~]+)[*_~]{1,3}")
    private val whitespaceRegex = Regex("\\s+")

    fun stripMarkdown(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        var text = raw
        text = fencedCodeRegex.replace(text, " ")
        text = inlineCodeRegex.replace(text, "$1")
        text = imageRegex.replace(text, "")
        text = linkRegex.replace(text, "$1")
        text = headingRegex.replace(text, "")
        text = listRegex.replace(text, "")
        text = quoteRegex.replace(text, "")
        text = emphRegex.replace(text, "$1")
        text = whitespaceRegex.replace(text, " ").trim()
        if (text.length > 140) {
            text = text.take(139).trimEnd() + "…"
        }
        return text
    }

    fun build(
        agents: List<AgentSummary>,
        pinnedIds: List<String>,
        isPaired: Boolean,
        nowMs: Long = System.currentTimeMillis(),
        limit: Int = 6,
        userTaskHints: Map<String, String> = emptyMap()
    ): WidgetDeckSnapshot {
        if (!isPaired) return WidgetDeckSnapshot.unpaired(nowMs)
        val visible = agents.filter { !it.isHiddenFromSidebar }
        val cal = Calendar.getInstance().apply { timeInMillis = nowMs }
        val hour = cal.get(Calendar.HOUR_OF_DAY)
        val timeBucket = when (hour) {
            in 6..10 -> "morning"
            in 11..18 -> "workday"
            in 19..22 -> "evening"
            else -> "night"
        }

        if (visible.isEmpty()) {
            return WidgetDeckSnapshot(
                isPaired = true,
                generatedAtMs = nowMs,
                suggestedRefreshSec = 1800,
                timeBucket = timeBucket
            )
        }

        val pinOrder = HashMap<String, Int>()
        pinnedIds.forEachIndexed { idx, id -> if (!pinOrder.containsKey(id)) pinOrder[id] = idx }

        var attentionCount = 0
        var runningCount = 0
        var unreadCountTotal = 0

        val scored = visible.map { agent ->
            val group = TranscriptNormalizer.classifyGroup(agent)
            when (group) {
                HomeGroupKey.PENDING -> attentionCount++
                HomeGroupKey.RUNNING -> runningCount++
                HomeGroupKey.UNREAD -> unreadCountTotal++
                HomeGroupKey.READ -> Unit
            }

            val lastActivity = max(
                agent.lastMessageAt ?: 0L,
                max(agent.lastActivityAt, max(agent.updatedAtMs, agent.updatedAt))
            )
            val ageHours = max(0.0, (nowMs - lastActivity) / 3_600_000.0)
            val recencyBonus = if (lastActivity > 0L) max(0.0, 40.0 - min(40.0, ageHours * 0.6)) else 0.0
            val pinIdx = pinOrder[agent.id]
            val pinBonus = if (pinIdx != null) max(10.0, 35.0 - pinIdx * 4.0) else 0.0

            val prog = agent.activeProgress?.let { p ->
                val hasRatio = TaskDescriptionFormatter.hasGenuineOpenTaskRatio(p.done, p.total, p.open)
                val (headline, detail) = TaskDescriptionFormatter.formatProgressHeadlineAndDetail(
                    progress = p,
                    fallbackUserTask = userTaskHints[agent.id],
                    isRunning = agent.isRunning || agent.isComposingMessage,
                    isZh = true
                )
                val composedStep = when {
                    detail != null && headline.length <= 36 && detail.length <= 36 && !detail.startsWith("已完成") && !detail.startsWith("后台持续") ->
                        "$headline · $detail"
                    else -> headline
                }
                val bgW = (p.runningWorkers ?: 0).takeIf { it > 0 }
                val bgJ = (p.runningJobs ?: 0).takeIf { it > 0 }
                if (hasRatio || composedStep.isNotBlank() || bgW != null || bgJ != null || p.planStatus != null || p.goalMaxRounds != null) {
                    WidgetDeckProgress(
                        done = if (hasRatio) max(0, p.done ?: 0) else 0,
                        total = if (hasRatio) max(0, p.total ?: 0) else 0,
                        open = p.open,
                        currentStep = composedStep,
                        kind = p.kind,
                        lane = p.lane,
                        runningWorkers = bgW,
                        runningJobs = bgJ,
                        workerModel = p.workerModel,
                        startedAtMs = p.liveStep?.startedAtMs,
                        planStatus = p.planStatus,
                        goalRound = p.goalRound,
                        goalMaxRounds = p.goalMaxRounds
                    )
                } else {
                    null
                }
            }

            val tier: String
            val statusKind: String
            val reasonCode: String
            val labelZh: String
            val labelEn: String
            val score: Double
            val relevance: Double

            when (group) {
                HomeGroupKey.PENDING -> {
                    tier = "attention"
                    statusKind = "pending"
                    if (agent.pendingAction?.kind.equals("approval", ignoreCase = true)) {
                        reasonCode = "pending_approval"
                        labelZh = "待确认"
                        labelEn = "Needs approval"
                    } else if (agent.awaitingUserResponse != null) {
                        reasonCode = "box_handoff"
                        labelZh = "待接管"
                        labelEn = "Needs takeover"
                    } else {
                        reasonCode = "pending_question"
                        labelZh = "等你回复"
                        labelEn = "Waiting for you"
                    }
                    score = 1000.0 + recencyBonus + pinBonus
                    relevance = 100.0
                }
                HomeGroupKey.RUNNING -> {
                    tier = "running"
                    statusKind = "running"
                    reasonCode = "running"
                    val hasBg = ((prog?.runningWorkers ?: 0) + (prog?.runningJobs ?: 0)) > 0
                    when {
                        hasBg && !(agent.isRunning || agent.isComposingMessage) -> {
                            val cnt = (prog?.runningWorkers ?: 0) + (prog?.runningJobs ?: 0)
                            labelZh = "后台 $cnt · 主聊可用"
                            labelEn = "$cnt bg · Chat ready"
                        }
                        prog != null && TaskDescriptionFormatter.hasGenuineOpenTaskRatio(prog.done, prog.total, prog.open) -> {
                            labelZh = "进行中 ${prog.done}/${prog.total}"
                            labelEn = "Running ${prog.done}/${prog.total}"
                        }
                        prog?.goalMaxRounds != null && prog.goalMaxRounds > 0 -> {
                            labelZh = "推进目标"
                            labelEn = "Working on goal"
                        }
                        else -> {
                            labelZh = "处理中"
                            labelEn = "Working"
                        }
                    }
                    score = 750.0 + recencyBonus + pinBonus
                    relevance = 85.0
                }
                HomeGroupKey.UNREAD -> {
                    tier = "unread"
                    statusKind = "unread"
                    reasonCode = "unread"
                    val cnt = max(1, agent.unreadCount)
                    labelZh = if (cnt > 1) "$cnt 条未读" else "未读"
                    labelEn = if (cnt > 1) "$cnt unread" else "Unread"
                    score = 550.0 + min(40.0, cnt * 8.0) + recencyBonus + pinBonus
                    relevance = 72.0
                }
                HomeGroupKey.READ -> {
                    tier = "frequent"
                    statusKind = "idle"
                    val isPinned = pinIdx != null
                    reasonCode = if (isPinned) "pinned" else "recent"
                    labelZh = if (isPinned) "置顶" else "常用"
                    labelEn = if (isPinned) "Pinned" else "Recent"
                    score = 80.0 + recencyBonus + pinBonus
                    relevance = 25.0
                }
            }

            val preview = when {
                group == HomeGroupKey.RUNNING -> {
                    val (hl, dt) = TaskDescriptionFormatter.formatProgressHeadlineAndDetail(
                        progress = agent.activeProgress,
                        fallbackUserTask = userTaskHints[agent.id],
                        isRunning = agent.isRunning || agent.isComposingMessage,
                        isZh = true
                    )
                    when {
                        dt != null && hl.length <= 36 && dt.length <= 36 && !dt.startsWith("已完成") && !dt.startsWith("后台持续") ->
                            "$hl · $dt"
                        else -> hl
                    }
                }
                else -> stripMarkdown(agent.lastMessagePreview)
                    .ifBlank { agent.title.trim() }
                    .ifBlank {
                        when (group) {
                            HomeGroupKey.PENDING -> "等待你的确认"
                            HomeGroupKey.RUNNING -> "正在处理你的请求"
                            else -> "点按开始对话"
                        }
                    }
            }

            val voiceEnabled = !agent.isGroup
            val shape = agent.avatarShape.takeIf { RokBotAvatarShapes.hasShape(it) } ?: RokBotAvatarShapes.DEFAULT_SHAPE
            val color = AvatarHelpers.canonicalColorId(agent.avatarColor) ?: "blue"
            val encodedId = Uri.encode(agent.id)

            WidgetDeckItem(
                agentId = agent.id,
                name = agent.name.trim().ifBlank { agent.id },
                title = agent.title.trim(),
                isGroup = agent.isGroup,
                avatarShape = shape,
                avatarColor = color,
                avatarUrl = agent.avatarUrl,
                tier = tier,
                statusKind = statusKind,
                reasonCode = reasonCode,
                reasonLabelZh = labelZh,
                reasonLabelEn = labelEn,
                preview = preview,
                score = score,
                relevanceScore = relevance,
                progress = prog,
                unreadCount = max(0, agent.unreadCount),
                lastActivityAtMs = lastActivity,
                voiceEnabled = voiceEnabled,
                deepLink = "rokbot-local://agent/$encodedId?from=widget&reason=$reasonCode",
                voiceDeepLink = if (voiceEnabled) "rokbot-local://agent/$encodedId?voice=1&from=widget&reason=$reasonCode" else null
            )
        }.sortedWith(
            compareByDescending<WidgetDeckItem> { it.score }
                .thenByDescending { it.lastActivityAtMs }
                .thenBy { it.agentId }
        )

        val capped = scored.take(limit.coerceIn(1, 12))
        val refreshSec = when {
            attentionCount > 0 || runningCount > 0 -> 180
            unreadCountTotal > 0 -> 300
            else -> 1200
        }

        return WidgetDeckSnapshot(
            ok = true,
            v = 1,
            isPaired = true,
            generatedAtMs = nowMs,
            suggestedRefreshSec = refreshSec,
            context = "default",
            timeBucket = timeBucket,
            desktopActive = false,
            counts = WidgetDeckCounts(
                total = visible.size,
                attention = attentionCount,
                running = runningCount,
                unread = unreadCountTotal
            ),
            hero = capped.firstOrNull(),
            quickJump = capped.drop(1).take(3),
            items = capped
        )
    }
}
