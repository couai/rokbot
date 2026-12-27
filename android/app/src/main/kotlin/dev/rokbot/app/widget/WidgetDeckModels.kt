package dev.rokbot.app.widget

import android.net.Uri
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.repo.HomeGroupKey
import dev.rokbot.app.data.repo.TranscriptNormalizer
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

    fun compactStatusLabel(isZh: Boolean): String {
        if (progress?.planStatus == "awaiting_approval") {
            return if (isZh) "计划待审" else "Review plan"
        }
        if (statusKind == "running") {
            if (progress?.lane == "worker") {
                return if (isZh) "后台 · 可聊" else "Bg · Ready"
            }
            val r = progress?.goalRound
            val maxR = progress?.goalMaxRounds
            if (r != null && maxR != null && maxR > 0) {
                return "$r/$maxR"
            }
            if (progress != null && progress.total > 0) {
                return "${progress.done}/${progress.total}"
            }
        }
        return when (statusKind) {
            "pending" -> if (isZh) "待确认" else "Action"
            "running" -> if (isZh) "进行中" else "Active"
            "unread" -> if (isZh) "未读" else "Unread"
            else -> localizedReason(isZh)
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
    val items: List<WidgetDeckItem> = emptyList()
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
     * Rotates the hero + quickJump slots across up to the top 3 Bots while keeping `items`
     * in canonical priority order (so the 2x2 wall stays stable). P0 `attention` heroes never rotate away.
     */
    fun withRotation(offset: Int): WidgetDeckSnapshot {
        if (items.size < 2 || items.first().tier == "attention") {
            return copy(
                hero = items.firstOrNull(),
                quickJump = items.drop(1).take(3)
            )
        }
        val rotatableCount = min(3, items.size)
        val effective = ((offset % rotatableCount) + rotatableCount) % rotatableCount
        val prefix = items.take(rotatableCount)
        val rotated = prefix.drop(effective) + prefix.take(effective) + items.drop(rotatableCount)
        return copy(
            hero = rotated.firstOrNull(),
            quickJump = rotated.drop(1).take(3)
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
        limit: Int = 6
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
                val step = p.currentStep?.takeIf { it.isNotBlank() }
                    ?: p.title?.takeIf { it.isNotBlank() }
                    ?: p.summary?.takeIf { it.isNotBlank() }
                val doneVal = p.done ?: 0
                val totalVal = p.total ?: 0
                val bgW = (p.runningWorkers ?: 0).takeIf { it > 0 }
                val bgJ = (p.runningJobs ?: 0).takeIf { it > 0 }
                if (totalVal > 0 || !step.isNullOrBlank() || bgW != null || bgJ != null || p.planStatus != null || p.goalMaxRounds != null) {
                    WidgetDeckProgress(
                        done = max(0, doneVal),
                        total = max(0, totalVal),
                        currentStep = step,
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
                    if (prog != null && prog.total > 0) {
                        labelZh = "进行中 ${prog.done}/${prog.total}"
                        labelEn = "Running ${prog.done}/${prog.total}"
                    } else {
                        labelZh = "进行中"
                        labelEn = "In progress"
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
                group == HomeGroupKey.RUNNING && !prog?.currentStep.isNullOrBlank() -> prog!!.currentStep!!
                else -> stripMarkdown(agent.lastMessagePreview)
                    .ifBlank { agent.title.trim() }
                    .ifBlank {
                        when (group) {
                            HomeGroupKey.PENDING -> "等待你的确认"
                            HomeGroupKey.RUNNING -> "正在处理中…"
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
