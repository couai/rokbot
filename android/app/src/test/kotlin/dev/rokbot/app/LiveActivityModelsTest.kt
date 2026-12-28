package dev.rokbot.app

import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.data.model.ActiveProgressWorkerPreview
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.NotificationItem
import dev.rokbot.app.live.LiveActivityKind
import dev.rokbot.app.live.LiveActivityModels
import dev.rokbot.app.live.LiveActivityPhase
import dev.rokbot.app.live.TaskDescriptionFormatter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveActivityModelsTest {

    @Test
    fun truncateShortText_enforcesCompactBudget() {
        assertEquals("3/5", LiveActivityModels.truncateShortText("  3/5  "))
        assertEquals("待审批", LiveActivityModels.truncateShortText("待审批"))
        assertEquals(7, LiveActivityModels.truncateShortText("正在执行一个超长命令标题").length)
    }

    @Test
    fun computeProgressBarSpec_generatesSegmentedMilestones() {
        val spec = LiveActivityModels.computeProgressBarSpec(done = 3, total = 5)
        assertFalse(spec.indeterminate)
        assertEquals(5, spec.segments.size)
        assertEquals(3, spec.segments.count { it.completed })
        assertEquals(2, spec.segments.count { !it.completed })
        assertEquals(4, spec.milestonePositions.size)
        assertEquals(60, spec.progress)
        assertEquals(100, spec.max)
    }

    @Test
    fun computeProgressBarSpec_handlesUnknownTotalAsIndeterminate() {
        val spec = LiveActivityModels.computeProgressBarSpec(done = 0, total = null)
        assertTrue(spec.indeterminate)
        assertEquals(100, spec.max)
    }

    @Test
    fun fromAgentRun_buildsTaskSnapshotAndSkipsIdle() {
        val idleAgent = AgentSummary(id = "nova", name = "Nova", isRunning = false)
        assertNull(LiveActivityModels.fromAgentRun(idleAgent))

        val runningAgent = AgentSummary(
            id = "atlas",
            name = "Atlas",
            isRunning = true,
            activeProgress = ActiveProgress(
                title = "运行全量单元测试",
                summary = "执行命令: pnpm test",
                phase = "tool_running",
                done = 3,
                total = 5,
                open = 2,
                runningWorkers = 2
            )
        )
        val snap = LiveActivityModels.fromAgentRun(runningAgent, existingStartedAtMs = 1000L, nowMs = 5000L)
        assertNotNull(snap)
        snap!!
        assertEquals("run:atlas", snap.activityId)
        assertEquals(LiveActivityKind.AGENT_RUN, snap.kind)
        assertEquals(LiveActivityPhase.SUBAGENTS, snap.phase)
        assertTrue(snap.shortText.length <= 7)
        assertFalse(snap.shortText.contains("/"))
        assertEquals("运行全量单元测试", snap.headline)
        assertEquals("已完成 3/5 项任务", snap.caption)
        assertEquals(3, snap.done)
        assertEquals(5, snap.total)
        assertTrue(LiveActivityModels.shouldShowImmediately(snap, isAppInBackground = false))

        val bgOnlyAgent = AgentSummary(
            id = "worker",
            name = "Worker",
            isRunning = false,
            activeProgress = ActiveProgress(
                summary = "构建镜像中",
                runningWorkers = 1,
                runningJobs = 1
            )
        )
        val bgSnap = LiveActivityModels.fromAgentRun(bgOnlyAgent, existingStartedAtMs = 1000L, nowMs = 5000L)
        assertNotNull(bgSnap)
        assertFalse(bgSnap!!.shortText.contains("后台"))
        assertEquals("构建镜像中", bgSnap.headline)
        assertEquals("后台持续处理中，主聊可随时对话", bgSnap.caption)

        val goalAgent = AgentSummary(
            id = "goal-bot",
            name = "GoalBot",
            isRunning = false,
            activeProgress = ActiveProgress(
                summary = "推进目标",
                goalStatus = "active",
                goalObjective = "整理多端发布说明并校验构建",
                goalRound = 3,
                goalMaxRounds = 10
            )
        )
        val goalSnap = LiveActivityModels.fromAgentRun(goalAgent, existingStartedAtMs = 1000L, nowMs = 5000L)
        assertNotNull(goalSnap)
        assertFalse(goalSnap!!.shortText.contains("3/10"))
        assertFalse(goalSnap.headline.contains("目标轮次"))
        assertEquals("整理多端发布说明并校验构建", goalSnap.headline)
        assertNull(goalSnap.caption)
        assertNull(goalSnap.total)
        assertNull(goalSnap.done)
    }

    @Test
    fun fromAgentRun_eliminatesStale42_42AndReplacesGenericScriptRunningWithNaturalLanguage() {
        val staleAgent = AgentSummary(
            id = "rokbot",
            name = "RokBot",
            isRunning = true,
            activeProgress = ActiveProgress(
                title = "运行脚本",
                currentStep = "运行脚本",
                summary = "运行脚本",
                done = 42,
                total = 42,
                open = 0,
                phase = "tool"
            )
        )
        val snap = LiveActivityModels.fromAgentRun(
            staleAgent,
            existingStartedAtMs = 1000L,
            nowMs = 5000L,
            isZh = true,
            fallbackTaskHint = "请帮我排查安卓重复通知权限并整理发布日志"
        )
        assertNotNull(snap)
        snap!!
        assertNull(snap.done)
        assertNull(snap.total)
        assertFalse(snap.shortText.contains("42/42"))
        assertFalse(snap.headline.contains("42/42"))
        assertFalse(snap.headline.contains("运行脚本"))
        assertFalse(snap.caption.orEmpty().contains("42/42"))
        assertFalse(snap.caption.orEmpty().contains("运行脚本"))
        assertEquals("排查安卓重复通知权限并整理发布日志", snap.headline)
        assertTrue(snap.shortText.length <= 7)

        // Worker title wins over generic action
        val workerAgent = AgentSummary(
            id = "dev",
            name = "Dev",
            isRunning = false,
            activeProgress = ActiveProgress(
                currentStep = "运行脚本",
                done = 42,
                total = 42,
                open = 0,
                runningWorkers = 1,
                workersPreview = listOf(
                    ActiveProgressWorkerPreview(
                        id = "sub-1",
                        title = "在 MacBook Pro 上统计代码量",
                        activity = "运行脚本"
                    )
                )
            )
        )
        val wSnap = LiveActivityModels.fromAgentRun(workerAgent, existingStartedAtMs = 1000L, nowMs = 5000L)
        assertNotNull(wSnap)
        assertEquals("在 MacBook Pro 上统计代码量", wSnap!!.headline)
        assertFalse(wSnap.shortText.contains("42/42"))
        assertFalse(wSnap.caption.orEmpty().contains("运行脚本"))
        assertNull(wSnap.total)

        // Verify summarizeUserPromptForTask ignores chitchat & status checks
        assertNull(TaskDescriptionFormatter.summarizeUserPromptForTask("你好"))
        assertNull(TaskDescriptionFormatter.summarizeUserPromptForTask("进度怎么样了？"))
        assertNull(TaskDescriptionFormatter.summarizeUserPromptForTask("[System: continue]"))
        assertEquals(
            "排查安卓重复权限并修复流体云文案",
            TaskDescriptionFormatter.summarizeUserPromptForTask("请帮我排查安卓重复权限并修复流体云文案。")
        )
    }

    @Test
    fun fromApprovalNotification_andSelectPrimaryPriority() {
        val approval = LiveActivityModels.fromApprovalNotification(
            NotificationItem(
                type = "attention",
                agentId = "scout",
                title = "Scout",
                body = "shell: rm -rf ./dist",
                deepLink = "rokbot-local://agent/scout"
            ),
            nowMs = 2000L
        )
        assertEquals(LiveActivityKind.APPROVAL, approval.kind)
        assertEquals(LiveActivityPhase.WAITING_APPROVAL, approval.phase)
        assertEquals("待审批", approval.shortText)

        val run = LiveActivityModels.buildRunSnapshot(
            agentId = "atlas",
            agentName = "Atlas",
            progress = ActiveProgress(summary = "test", done = 1, total = 3),
            isRunning = true,
            startedAtMs = 1000L,
            nowMs = 3000L
        )
        val call = run.copy(activityId = "call:nova", kind = LiveActivityKind.VOICE_CALL, agentId = "nova", updatedAtMs = 1000L)

        assertEquals("approval:scout", LiveActivityModels.selectPrimary(listOf(run, approval))?.activityId)
        assertEquals("call:nova", LiveActivityModels.selectPrimary(listOf(run, approval, call))?.activityId)
    }

    @Test
    fun fromPendingAction_preservesAvatarMetadataAndBilingualShortText() {
        val agent = AgentSummary(
            id = "scout",
            name = "Scout",
            avatarShape = "sparkle",
            avatarColor = "orange",
            pendingAction = dev.rokbot.app.data.model.PendingAction(
                kind = "shell_approval",
                since = 4000L,
                entryId = "entry-42"
            )
        )
        val zh = LiveActivityModels.fromPendingAction(agent, nowMs = 5000L, isZh = true)
        assertNotNull(zh)
        assertEquals("待审批", zh!!.shortText)
        assertEquals("sparkle", zh.avatarShape)
        assertEquals("orange", zh.avatarColor)
        assertEquals(4000L, zh.startedAtMs)

        val en = LiveActivityModels.fromPendingAction(agent, nowMs = 5000L, isZh = false)
        assertEquals("Review", en!!.shortText)
    }
}
