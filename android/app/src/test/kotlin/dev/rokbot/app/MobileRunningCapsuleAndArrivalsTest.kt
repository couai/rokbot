package dev.rokbot.app

import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.data.model.ActiveProgressLiveStep
import dev.rokbot.app.data.model.ActiveProgressWorkerPreview
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.PendingAction
import dev.rokbot.app.data.model.SessionProjection
import dev.rokbot.app.data.model.SessionProjectionBackgroundJob
import dev.rokbot.app.data.model.SessionProjectionPlan
import dev.rokbot.app.data.model.SessionProjectionSubagent
import dev.rokbot.app.data.model.SessionProjectionVerification
import dev.rokbot.app.data.model.SessionProjectionWorkingState
import dev.rokbot.app.data.repo.HomeGroupKey
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.ChatRowModel
import dev.rokbot.app.ui.chat.LivingBotExpression
import dev.rokbot.app.ui.chat.computeActiveBackgroundTasks
import dev.rokbot.app.ui.chat.computeNewTailArrivals
import dev.rokbot.app.ui.chat.extractTrackableVisibleArrivalIds
import dev.rokbot.app.ui.chat.filterActivePopoverTasks
import dev.rokbot.app.ui.chat.formatCompactElapsed
import dev.rokbot.app.ui.chat.humanizeTaskStep
import dev.rokbot.app.ui.chat.resolveActiveTurnToolName
import dev.rokbot.app.ui.chat.resolveActivityPopoverState
import dev.rokbot.app.ui.chat.resolveLivingBotActivityPhrase
import dev.rokbot.app.ui.chat.resolveSemanticActivity
import dev.rokbot.app.ui.chat.resolveTaskCapsulePresentation
import dev.rokbot.app.live.TaskDescriptionFormatter
import dev.rokbot.nativeapp.TaskProgressModel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MobileRunningCapsuleAndArrivalsTest {

    private fun msgBubble(id: String, seq: Long, isUser: Boolean = false): NormalizedChatItem.MessageBubble =
        NormalizedChatItem.MessageBubble(
            entryId = id,
            seq = seq,
            timestampMs = seq * 1000L,
            isUser = isUser,
            content = "msg $id",
            isStreaming = false,
            author = null,
            senderName = null,
            attachments = emptyList(),
            replyTo = null,
            localStatus = null,
            localError = null,
            clientNonce = null
        )

    @Test
    fun `background worker with idle frontdesk classifies bot as RUNNING while PENDING wins`() {
        val workerAgent = AgentSummary(
            id = "rokbot",
            name = "rokbot",
            isRunning = false,
            isComposingMessage = false,
            activeProgress = ActiveProgress(
                title = "在 MacBook Pro 上统计代码量",
                currentStep = "连接远程主机",
                phase = "working",
                kind = "workers",
                lane = "worker",
                workerModel = "auto/deepseek-v4.1-flash",
                done = 44,
                total = 44,
                runningWorkers = 1,
                workersPreview = listOf(
                    ActiveProgressWorkerPreview(
                        id = "sub-66bb5771-0",
                        title = "统计 MBP 代码量",
                        activity = "连接远程主机",
                        steps = 7,
                        kind = "subagent"
                    )
                )
            )
        )
        assertTrue(TranscriptNormalizer.hasActiveBackgroundWork(workerAgent))
        assertEquals(HomeGroupKey.RUNNING, TranscriptNormalizer.classifyGroup(workerAgent))
        assertTrue(computeActiveBackgroundTasks(workerAgent.activeProgress, null, progressIsFresh = false) >= 1)

        // workersPreview alone also keeps the bot in RUNNING and capsule visible
        val previewOnly = workerAgent.copy(
            activeProgress = ActiveProgress(
                workersPreview = listOf(ActiveProgressWorkerPreview(id = "sub-1", activity = "读取文件"))
            )
        )
        assertTrue(TranscriptNormalizer.hasActiveBackgroundWork(previewOnly))
        assertEquals(HomeGroupKey.RUNNING, TranscriptNormalizer.classifyGroup(previewOnly))
        assertEquals(1, computeActiveBackgroundTasks(previewOnly.activeProgress, null, progressIsFresh = false))

        // PENDING always takes precedence over background workers
        val pendingWins = workerAgent.copy(pendingAction = PendingAction(kind = "approval", since = 1000L))
        assertEquals(HomeGroupKey.PENDING, TranscriptNormalizer.classifyGroup(pendingWins))

        // Completed historical progress with zero running workers stays READ
        val idleCompleted = workerAgent.copy(
            activeProgress = ActiveProgress(done = 44, total = 44, runningWorkers = 0, runningJobs = 0)
        )
        assertFalse(TranscriptNormalizer.hasActiveBackgroundWork(idleCompleted))
        assertEquals(HomeGroupKey.READ, TranscriptNormalizer.classifyGroup(idleCompleted))
    }

    @Test
    fun `extractTrackableVisibleArrivalIds excludes hidden tool groups reasoning compaction and local echoes`() {
        val rowsChronological = listOf(
            ChatRowModel.EntryRow(msgBubble("m1", 1, isUser = true), showGroupAuthor = false),
            ChatRowModel.EntryRow(
                NormalizedChatItem.ReasoningCard(
                    entryId = "r1",
                    seq = 2,
                    timestampMs = 2000L,
                    text = "thinking",
                    isStreaming = false,
                    durationMs = 100L
                ),
                showGroupAuthor = false
            ),
            ChatRowModel.EntryRow(
                NormalizedChatItem.CompactionDivider(
                    entryId = "c1",
                    seq = 3,
                    timestampMs = 3000L,
                    tokensBefore = 5000L,
                    tokensAfter = 1200L
                ),
                showGroupAuthor = false
            ),
            ChatRowModel.EntryRow(
                NormalizedChatItem.ToolGroup(
                    entryId = "t1",
                    seq = 4,
                    timestampMs = 4000L,
                    items = emptyList()
                ),
                showGroupAuthor = false
            ),
            ChatRowModel.EntryRow(msgBubble("m2", 5, isUser = false), showGroupAuthor = false),
            ChatRowModel.EntryRow(msgBubble("local-123", 6, isUser = true), showGroupAuthor = false)
        )
        val ids = extractTrackableVisibleArrivalIds(rowsChronological.asReversed())
        assertEquals(listOf("m1", "m2"), ids)
    }

    @Test
    fun `computeNewTailArrivals ignores prepended older history and counts only genuine tail arrivals`() {
        val initial = listOf("m100", "m101", "m102")
        val known = initial.toSet()

        // Simulate loadOlderMessages prepending 635 older messages before m100
        val olderPrepended = (1..635).map { "old-$it" }
        val afterPrepend = olderPrepended + initial
        assertEquals(
            emptyList<String>(),
            computeNewTailArrivals(afterPrepend, prevTailId = "m102", knownIds = known)
        )

        // Simulate prepending older messages AND 1 genuine new assistant reply at the tail
        val afterOneNewReply = olderPrepended + initial + listOf("m103")
        assertEquals(
            listOf("m103"),
            computeNewTailArrivals(afterOneNewReply, prevTailId = "m102", knownIds = known)
        )

        // Simulate tail deleted/replaced where older items remain known
        val replacedTail = olderPrepended + listOf("m100", "m101", "m104")
        assertEquals(
            listOf("m104"),
            computeNewTailArrivals(replacedTail, prevTailId = "m102", knownIds = known)
        )

        // Simulate complete window replacement with zero overlap -> never flood arrivals
        val completelyDisjoint = (1..50).map { "disjoint-$it" }
        assertEquals(
            emptyList<String>(),
            computeNewTailArrivals(completelyDisjoint, prevTailId = "m102", knownIds = known)
        )
    }

    @Test
    fun `computeActiveBackgroundTasks ignores completed historical totals and counts only open work`() {
        val completedHistorical = ActiveProgress(
            title = "连接远程主机",
            done = 42,
            total = 42,
            open = 0,
            runningWorkers = 0,
            runningJobs = 0
        )
        assertEquals(0, computeActiveBackgroundTasks(completedHistorical, null, progressIsFresh = true))

        val genuineOpen = ActiveProgress(
            title = "执行迁移",
            done = 2,
            total = 5,
            open = 3
        )
        assertEquals(3, computeActiveBackgroundTasks(genuineOpen, null, progressIsFresh = true))

        val liveTurnWithCompletedHistory = completedHistorical.copy(
            liveStep = ActiveProgressLiveStep(stepIndex = 10, toolName = "box_exec", startedAtMs = 1000L)
        )
        assertEquals(1, computeActiveBackgroundTasks(liveTurnWithCompletedHistory, null, progressIsFresh = true))
    }

    @Test
    fun `resolveTaskCapsulePresentation avoids stale 42-42 ratio and frozen 100 percent ring`() {
        val staleHistoryWithLiveTurn = ActiveProgress(
            title = "连接远程主机",
            currentStep = "连接远程主机",
            done = 42,
            total = 42,
            open = 0,
            percent = 100,
            liveStep = ActiveProgressLiveStep(stepIndex = 4, toolName = "box_exec", startedAtMs = 1000L)
        )
        val livePres = resolveTaskCapsulePresentation(
            prog = staleHistoryWithLiveTurn,
            projection = null,
            isRunning = true,
            activeToolName = "box_exec",
            isZh = true
        )
        assertEquals("正在运行命令", livePres.headline)
        assertEquals("• 进行中", livePres.sublabel)
        assertFalse(livePres.sublabel.contains("42/42"))
        assertNull(livePres.determinateProgress)

        val idleWithWorker = ActiveProgress(
            title = "连接远程主机",
            done = 42,
            total = 42,
            open = 0,
            runningWorkers = 1,
            workersPreview = listOf(
                ActiveProgressWorkerPreview(id = "sub-1", title = "检查日志", activity = "读取文件")
            )
        )
        val workerPres = resolveTaskCapsulePresentation(
            prog = idleWithWorker,
            projection = SessionProjection(
                agentId = "bot-1",
                activeSubagents = listOf(
                    SessionProjectionSubagent(id = "sub-1", prompt = "检查日志", status = "running", currentActivity = "搜索日志")
                )
            ),
            isRunning = false,
            activeToolName = null,
            isZh = true
        )
        assertEquals("搜索日志", workerPres.headline)
        assertEquals("• 后台执行中", workerPres.sublabel)
        assertNull(workerPres.determinateProgress)

        val genuineOpenIdle = ActiveProgress(
            title = "发布检查",
            done = 2,
            total = 5,
            open = 3
        )
        val openPres = resolveTaskCapsulePresentation(
            prog = genuineOpenIdle,
            projection = null,
            isRunning = false,
            activeToolName = null,
            isZh = true
        )
        assertEquals("• 2/5", openPres.sublabel)
        assertEquals(0.4f, openPres.determinateProgress ?: -1f, 0.001f)
    }

    @Test
    fun `filterActivePopoverTasks drops done completed cancelled dismissed and stale rows`() {
        val now = 1_000_000_000L
        val tasks = listOf(
            TaskProgressModel.TaskItem("t1", "查上个版本以来 rokbot 更新", "done", "", now - 1000L),
            TaskProgressModel.TaskItem("t2", "已完结任务", "completed", "", now - 1000L),
            TaskProgressModel.TaskItem("t3", "x", "cancelled", "", now - 1000L),
            TaskProgressModel.TaskItem("t4", "noop", "dismissed", "", now - 1000L),
            TaskProgressModel.TaskItem("t5", "归档", "archived", "", now - 1000L),
            TaskProgressModel.TaskItem("t6", "关闭", "closed", "", now - 1000L),
            TaskProgressModel.TaskItem("t7", "失败", "failed", "", now - 1000L),
            TaskProgressModel.TaskItem("t8", "跳过", "skipped", "", now - 1000L),
            TaskProgressModel.TaskItem("t9", "进行中任务", "in_progress", "", now - 1000L),
            TaskProgressModel.TaskItem("t10", "排队任务", "queued", "", now - 1000L),
            TaskProgressModel.TaskItem("t11", "待确认", "for_review", "", now - 1000L),
            TaskProgressModel.TaskItem("t12", "过期进行中", "in_progress", "", now - 7L * 3600_000L),
            TaskProgressModel.TaskItem("t13", "过期排队", "open", "", now - 25L * 3600_000L)
        )
        val filteredIdle = filterActivePopoverTasks(tasks, isEffectivelyActive = false, nowMs = now)
        assertEquals(listOf("t9", "t10", "t11"), filteredIdle.map { it.key })

        val filteredActive = filterActivePopoverTasks(tasks, isEffectivelyActive = true, nowMs = now)
        assertEquals(listOf("t9", "t10", "t11", "t12"), filteredActive.map { it.key })
    }

    @Test
    fun `resolveActiveTurnToolName scans past reasoning and assistant bubbles and stops at user bubble`() {
        val items = listOf(
            NormalizedChatItem.ToolGroup(
                entryId = "tg-old",
                seq = 1,
                timestampMs = 1000L,
                items = listOf(
                    NormalizedChatItem.ToolCallItem("tc0", "c0", "old_tool", "running", "{}", null, false)
                )
            ),
            msgBubble("u1", 2, isUser = true),
            NormalizedChatItem.ToolGroup(
                entryId = "tg-cur",
                seq = 3,
                timestampMs = 3000L,
                items = listOf(
                    NormalizedChatItem.ToolCallItem("tc1", "c1", "box_exec", "running", "{}", null, false)
                )
            ),
            NormalizedChatItem.ReasoningCard("r1", 4, 4000L, "thinking", isStreaming = false, durationMs = 100L),
            msgBubble("a1", 5, isUser = false)
        )
        assertEquals("box_exec", resolveActiveTurnToolName(items))

        val noCurrentRunning = listOf(
            NormalizedChatItem.ToolGroup(
                entryId = "tg-old",
                seq = 1,
                timestampMs = 1000L,
                items = listOf(
                    NormalizedChatItem.ToolCallItem("tc0", "c0", "old_tool", "running", "{}", null, false)
                )
            ),
            msgBubble("u1", 2, isUser = true),
            msgBubble("a1", 3, isUser = false)
        )
        assertNull(resolveActiveTurnToolName(noCurrentRunning))
    }

    @Test
    fun `activity phrases and humanizeTaskStep never expose step numbers`() {
        val zhWorking0 = resolveLivingBotActivityPhrase(
            expression = LivingBotExpression.WORKING,
            semanticLabel = null,
            activeBgWorkers = 0,
            isRunning = true,
            bgActivityRaw = null,
            phraseIndex = 0,
            isZh = true
        )
        val enWorking0 = resolveLivingBotActivityPhrase(
            expression = LivingBotExpression.WORKING,
            semanticLabel = null,
            activeBgWorkers = 0,
            isRunning = true,
            bgActivityRaw = null,
            phraseIndex = 0,
            isZh = false
        )
        assertEquals("正在努力推进…", zhWorking0)
        assertEquals("Working hard on it…", enWorking0)

        for (i in 0..5) {
            val zhW = resolveLivingBotActivityPhrase(LivingBotExpression.WORKING, null, 0, true, null, i, true)
            val enW = resolveLivingBotActivityPhrase(LivingBotExpression.WORKING, null, 0, true, null, i, false)
            val zhT = resolveLivingBotActivityPhrase(LivingBotExpression.THINKING, null, 0, true, null, i, true)
            val enT = resolveLivingBotActivityPhrase(LivingBotExpression.THINKING, null, 0, true, null, i, false)
            assertFalse(zhW.contains("第") && zhW.contains("步"))
            assertFalse(zhT.contains("第") && zhT.contains("步"))
            assertFalse(enW.lowercase().contains("step"))
            assertFalse(enT.lowercase().contains("step"))
        }

        assertEquals("正在运行命令", humanizeTaskStep("第 4 步 · box_exec", true))
        assertEquals("Running command", humanizeTaskStep("Step 4 · box_exec", false))
        assertNull(humanizeTaskStep("正在推进第 10 步…", true))
        assertNull(humanizeTaskStep("Working on step 10…", false))
        assertNull(humanizeTaskStep("第 3 步", true))
        assertNull(humanizeTaskStep("Step #3", false))
    }

    @Test
    fun `resolveActivityPopoverState drops done subagents, terminal plans, and stale verifications while preserving ACP workers`() {
        val now = 2_000_000_000L
        val ap = ActiveProgress(
            runningWorkers = 2,
            workersPreview = listOf(
                ActiveProgressWorkerPreview(
                    id = "acp-1",
                    title = "Codex refactor",
                    activity = "Editing files",
                    model = "codex-mini",
                    steps = 4,
                    startedAtMs = now - 15_000L,
                    kind = "acp"
                )
            )
        )
        val projWithStale = SessionProjection(
            agentId = "bot-1",
            plan = SessionProjectionPlan(status = "approved", title = "Old plan"),
            workingState = SessionProjectionWorkingState(
                verifications = listOf(SessionProjectionVerification(passed = true, atMs = now - 45L * 60_000L))
            ),
            activeSubagents = listOf(
                SessionProjectionSubagent(id = "old-done", prompt = "Old finished", status = "done", startedAtMs = now - 300_000L),
                SessionProjectionSubagent(id = "old-failed", prompt = "Old failed", status = "failed", startedAtMs = now - 200_000L),
                SessionProjectionSubagent(id = "live-sub", title = "Fresh audit", prompt = "Fresh audit prompt", status = "running", startedAtMs = now - 10_000L)
            ),
            backgroundJobs = listOf(
                SessionProjectionBackgroundJob(jobId = "j-done", command = "echo done", status = "completed"),
                SessionProjectionBackgroundJob(jobId = "j-live", command = "pnpm test", status = "running", startedAtMs = now - 8_000L)
            )
        )
        val resolved = resolveActivityPopoverState(ap, projWithStale, isRunning = false, activeToolName = null, nowMs = now, isZh = true)
        assertEquals(listOf("live-sub", "acp-1"), resolved.workers.map { it.id })
        assertEquals("Fresh audit", resolved.workers[0].title)
        assertEquals("acp", resolved.workers[1].kind)
        assertEquals(listOf("j-live"), resolved.jobs.map { it.jobId })
        assertFalse(resolved.hasPlan)
        assertNull(resolved.freshVerificationPassed)

        val projPredatingVerif = projWithStale.copy(
            plan = SessionProjectionPlan(status = "awaiting_approval", title = "New plan"),
            workingState = SessionProjectionWorkingState(
                verifications = listOf(SessionProjectionVerification(passed = true, atMs = now - 120_000L))
            )
        )
        val resolvedPredating = resolveActivityPopoverState(ap, projPredatingVerif, isRunning = false, activeToolName = null, nowMs = now, isZh = true)
        assertTrue(resolvedPredating.hasPlan)
        assertTrue(resolvedPredating.needsAttention)
        assertNull(resolvedPredating.freshVerificationPassed)

        val projFresh = projWithStale.copy(
            workingState = SessionProjectionWorkingState(
                verifications = listOf(SessionProjectionVerification(passed = true, atMs = now - 5_000L))
            )
        )
        assertEquals(true, resolveActivityPopoverState(ap, projFresh, false, null, now, true).freshVerificationPassed)

        val projNoTimestamp = projWithStale.copy(
            workingState = SessionProjectionWorkingState(
                verifications = listOf(SessionProjectionVerification(passed = true, atMs = null))
            )
        )
        assertEquals(true, resolveActivityPopoverState(ap, projNoTimestamp, false, null, now, true).freshVerificationPassed)

        assertEquals("12s", formatCompactElapsed(12))
        assertEquals("1m 04s", formatCompactElapsed(64))
        assertEquals("2m", formatCompactElapsed(120))
        assertEquals("1h 02m", formatCompactElapsed(3720))
    }

    @Test
    fun `humanizeTaskStep and resolveSemanticActivity never show raw ssh or shell commands verbatim`() {
        val rawSsh = "ssh -o ConnectTimeout=8 mbp 'cd ~/workspace/rokbot && ...'"
        val zhSsh = humanizeTaskStep(rawSsh, isZh = true)
        val enSsh = humanizeTaskStep(rawSsh, isZh = false)
        assertTrue(zhSsh != null && zhSsh != rawSsh && !zhSsh.contains("ConnectTimeout") && !zhSsh.contains("~/workspace"))
        assertTrue(enSsh != null && enSsh != rawSsh && !enSsh.contains("ConnectTimeout") && !enSsh.contains("~/workspace"))
        assertEquals("正在远程主机执行命令（MBP）", zhSsh)
        assertEquals("Running remote command (MBP)", enSsh)

        val semanticSsh = resolveSemanticActivity("box_exec", rawSsh)
        assertTrue(semanticSsh != null && semanticSsh.isSpecificTool)
        assertEquals("正在远程主机执行命令（MBP）", semanticSsh!!.labelZh)
        assertEquals("Running remote command (MBP)", semanticSsh.labelEn)

        val detailHint = TaskDescriptionFormatter.humanizeLiveStepDetail(rawSsh, "box_exec", zhSsh, isZh = true)
        assertEquals("等待远程主机 MBP 返回", detailHint)
        assertFalse(detailHint.orEmpty().contains("ssh"))

        for (cmd in listOf(
            "cd ~/workspace/rokbot && ls -la",
            "git status --short",
            "pnpm test --run",
            "npm run build",
            "bash -lc 'cat ~/.ssh/config | grep Host'"
        )) {
            val outZh = humanizeTaskStep(cmd, isZh = true)
            assertTrue("Expected command to be humanized: $cmd -> $outZh", outZh != null && outZh != cmd)
        }

        val longText = "这是一段非常非常长的自定义任务步骤描述文本用来验证超过四十个字符之后会被正确截断成省略号"
        val truncated = humanizeTaskStep(longText, isZh = true)
        assertTrue(truncated != null && truncated.endsWith("…") && truncated.length <= 41)
    }
}
