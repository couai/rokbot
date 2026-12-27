package dev.rokbot.app

import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.NotificationItem
import dev.rokbot.app.live.LiveActivityKind
import dev.rokbot.app.live.LiveActivityModels
import dev.rokbot.app.live.LiveActivityPhase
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
                summary = "执行命令: pnpm test",
                phase = "tool_running",
                done = 3,
                total = 5,
                runningWorkers = 2
            )
        )
        val snap = LiveActivityModels.fromAgentRun(runningAgent, existingStartedAtMs = 1000L, nowMs = 5000L)
        assertNotNull(snap)
        snap!!
        assertEquals("run:atlas", snap.activityId)
        assertEquals(LiveActivityKind.AGENT_RUN, snap.kind)
        assertEquals(LiveActivityPhase.SUBAGENTS, snap.phase)
        assertEquals("3/5", snap.shortText)
        assertEquals("执行命令: pnpm test", snap.headline)
        assertEquals("主聊 + 后台协同 (2)", snap.caption)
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
        assertEquals("2后台", bgSnap!!.shortText)
        assertEquals("后台执行 · 主聊可用", bgSnap.caption)

        val goalAgent = AgentSummary(
            id = "goal-bot",
            name = "GoalBot",
            isRunning = false,
            activeProgress = ActiveProgress(
                summary = "推进目标",
                goalStatus = "active",
                goalRound = 3,
                goalMaxRounds = 10
            )
        )
        val goalSnap = LiveActivityModels.fromAgentRun(goalAgent, existingStartedAtMs = 1000L, nowMs = 5000L)
        assertNotNull(goalSnap)
        assertEquals("3/10", goalSnap!!.shortText)
        assertEquals("目标轮次 3/10", goalSnap.caption)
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
