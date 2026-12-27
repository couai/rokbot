package dev.rokbot.app

import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.data.model.ActiveProgressWorkerPreview
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.PendingAction
import dev.rokbot.app.data.repo.HomeGroupKey
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.ChatRowModel
import dev.rokbot.app.ui.chat.computeActiveBackgroundTasks
import dev.rokbot.app.ui.chat.computeNewTailArrivals
import dev.rokbot.app.ui.chat.extractTrackableVisibleArrivalIds
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
}
