package dev.rokbot.app

import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.EntryAgentRef
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.repo.HomeGroupKey
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.data.repo.isUnreadTriggeringTranscriptEntry
import dev.rokbot.app.data.repo.sanitizeAgentReadState
import dev.rokbot.app.data.repo.shouldMarkBackgroundTranscriptEntryUnread
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import dev.rokbot.app.ui.chat.VoiceCallPhase
import dev.rokbot.app.ui.chat.VoiceCallSessionController
import dev.rokbot.app.ui.chat.formatVoiceCallReceiptLabel
import dev.rokbot.app.ui.chat.humanizeApprovalTitle
import dev.rokbot.app.ui.chat.shouldShowApprovalExpandLink
import dev.rokbot.app.ui.components.BlockModalSheetBottomBounceNestedScroll
import dev.rokbot.app.ui.home.computeHomeElasticOverscrollPx
import dev.rokbot.app.ui.home.computeHomeElasticStretchScale
import dev.rokbot.app.ui.home.filterAgentsByUnreadMode
import dev.rokbot.app.ui.settings.canManageHighRiskCommandApproval
import dev.rokbot.app.data.model.HostSettings
import dev.rokbot.app.data.remote.HostEventDecoder
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.unit.Velocity
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class R27UxPolishUnitTest {

    @Test
    fun sanitizeAgentReadState_clearsActiveAndWatermarkedAgentsAndRespectsExplicitUnread() {
        val base = AgentSummary(
            id = "bot-a",
            name = "Bot A",
            hasUnread = true,
            unreadCount = 3,
            lastMessageAt = 1_000L,
            lastViewedAt = 500L,
            lastMessageId = "msg-1"
        )

        // Active chat is always cleared to read unless explicitly marked unread
        val activeCleaned = sanitizeAgentReadState(
            ag = base,
            activeId = "bot-a",
            explicitUnread = emptySet(),
            watermarks = emptyMap(),
            nowMs = 2_000L
        )
        assertFalse(activeCleaned.hasUnread)
        assertEquals(0, activeCleaned.unreadCount)
        assertEquals(2_000L, activeCleaned.lastViewedAt)
        assertEquals(HomeGroupKey.READ, TranscriptNormalizer.classifyGroup(activeCleaned))

        // Closed chat with stale Host snapshot behind watermark stays READ
        val watermarkedCleaned = sanitizeAgentReadState(
            ag = base,
            activeId = null,
            explicitUnread = emptySet(),
            watermarks = mapOf("bot-a" to 1_500L),
            nowMs = 2_000L
        )
        assertFalse(watermarkedCleaned.hasUnread)
        assertEquals(0, watermarkedCleaned.unreadCount)
        assertEquals(1_500L, watermarkedCleaned.lastViewedAt)
        assertEquals(HomeGroupKey.READ, TranscriptNormalizer.classifyGroup(watermarkedCleaned))

        // Newer message strictly after watermark IS allowed to mark unread
        val newerMsg = base.copy(lastMessageAt = 2_500L)
        val newerResult = sanitizeAgentReadState(
            ag = newerMsg,
            activeId = null,
            explicitUnread = emptySet(),
            watermarks = mapOf("bot-a" to 1_500L),
            nowMs = 3_000L
        )
        assertTrue(newerResult.hasUnread)
        assertEquals(3, newerResult.unreadCount)
        assertEquals(HomeGroupKey.UNREAD, TranscriptNormalizer.classifyGroup(newerResult))

        // Explicit manual unread is preserved even when active
        val explicitResult = sanitizeAgentReadState(
            ag = base,
            activeId = "bot-a",
            explicitUnread = setOf("bot-a"),
            watermarks = mapOf("bot-a" to 5_000L),
            nowMs = 6_000L
        )
        assertTrue(explicitResult.hasUnread)
        assertEquals(3, explicitResult.unreadCount)
    }

    @Test
    fun voiceCallController_shouldShowMinimizedButtonTransitions() {
        val controller = VoiceCallSessionController()
        val bot = AgentSummary(id = "main", name = "RokBot")

        assertFalse(controller.shouldShowMinimizedButton())

        controller.startOrExpandCall(bot, listOf(bot), "http://127.0.0.1:18990")
        assertFalse(controller.shouldShowMinimizedButton())

        controller.minimizeSheet()
        assertTrue(controller.shouldShowMinimizedButton())

        controller.expandSheet()
        assertFalse(controller.shouldShowMinimizedButton())

        controller.minimizeSheet()
        controller.phase = VoiceCallPhase.ENDING
        assertFalse(controller.shouldShowMinimizedButton())

        controller.clearSession()
        assertFalse(controller.shouldShowMinimizedButton())
    }

    @Test
    fun computeHomeElasticOverscrollPx_isSymmetricMonotonicAndBounded() {
        assertEquals(0f, computeHomeElasticOverscrollPx(0f), 0.001f)

        val p1 = computeHomeElasticOverscrollPx(120f, maxOffsetPx = 320f, resistancePx = 620f)
        val p2 = computeHomeElasticOverscrollPx(400f, maxOffsetPx = 320f, resistancePx = 620f)
        val p3 = computeHomeElasticOverscrollPx(4000f, maxOffsetPx = 320f, resistancePx = 620f)

        assertTrue(p1 > 0f && p1 < p2 && p2 < p3)
        assertTrue(p3 < 320f)

        val n1 = computeHomeElasticOverscrollPx(-120f, maxOffsetPx = 320f, resistancePx = 620f)
        assertEquals(-p1, n1, 0.001f)
    }

    @Test
    fun computeHomeElasticStretchScale_isAnchoredAtOneMonotonicAndCapped() {
        assertEquals(1f, computeHomeElasticStretchScale(0f, 360f), 0.0001f)

        val s1 = computeHomeElasticStretchScale(60f, 360f)
        val s2 = computeHomeElasticStretchScale(180f, 360f)
        val s3 = computeHomeElasticStretchScale(360f, 360f)
        val sOver = computeHomeElasticStretchScale(900f, 360f)

        assertTrue(s1 > 1f && s1 < s2 && s2 < s3)
        assertEquals(1.12f, s3, 0.0001f)
        assertEquals(1.12f, sOver, 0.0001f)

        val sNeg = computeHomeElasticStretchScale(-180f, 360f)
        assertEquals(s2, sNeg, 0.0001f)

        assertEquals(1f, computeHomeElasticStretchScale(120f, 0f), 0.0001f)
        assertEquals(1f, computeHomeElasticStretchScale(120f, 360f, maxExtraStretch = 0f), 0.0001f)
    }

    @Test
    fun humanizeApprovalTitle_mapsInternalToolNamesAndPreservesReadableTitles() {
        assertEquals("运行命令", humanizeApprovalTitle("Approve box_exec", "exec", isZh = true))
        assertEquals("Run command", humanizeApprovalTitle("Approve box_exec", "exec", isZh = false))
        assertEquals("浏览器操作", humanizeApprovalTitle("Approve box_browser", "browser", isZh = true))
        assertEquals("Browser action", humanizeApprovalTitle("box_browser", "browser", isZh = false))
        assertEquals("Read calendar events", humanizeApprovalTitle("Read calendar events", "connector", isZh = false))
    }

    @Test
    fun formatVoiceCallReceiptLabel_usesConciseUpstreamLabelAndClockDuration() {
        val (enLabel, enDur) = formatVoiceCallReceiptLabel(
            rawSummary = "Discussed quarterly roadmap and deployment plan for 35 seconds",
            firstTurnText = "Hi there, can you check my calendar?",
            durationMs = 34_000L,
            isZh = false
        )
        assertEquals("Voice chat", enLabel)
        assertEquals("00:34", enDur)

        val (zhLabel, zhDur) = formatVoiceCallReceiptLabel(
            rawSummary = "通话摘要：讨论了版本发布计划 (128s)",
            firstTurnText = "你好，帮我看一下日程",
            durationMs = 128_000L,
            isZh = true
        )
        assertEquals("语音通话", zhLabel)
        assertEquals("02:08", zhDur)

        val (failLabel, failDur) = formatVoiceCallReceiptLabel("Disconnected", null, 0L, isZh = false)
        assertEquals("Voice chat failed", failLabel)
        assertEquals("", failDur)

        val (zhFailLabel, zhFailDur) = formatVoiceCallReceiptLabel("Disconnected", null, 0L, isZh = true)
        assertEquals("语音通话未接通", zhFailLabel)
        assertEquals("", zhFailDur)
    }

    @Test
    fun shouldShowApprovalExpandLink_detectsLongCommands() {
        assertFalse(shouldShowApprovalExpandLink(""))
        assertFalse(shouldShowApprovalExpandLink("ls -la /tmp"))
        assertFalse(shouldShowApprovalExpandLink("line1\nline2\nline3"))
        assertTrue(shouldShowApprovalExpandLink("line1\nline2\nline3\nline4"))
        assertTrue(shouldShowApprovalExpandLink("x".repeat(131)))
    }

    @Test
    fun backgroundTranscriptUnreadFilter_ignoresInternalRunningEntriesAndDuplicates() {
        val ignored = listOf(
            TranscriptEntry(kind = "tool-call", id = "tc-1", timestampMs = 2_000L),
            TranscriptEntry(kind = "tool-result", id = "tr-1", timestampMs = 2_000L),
            TranscriptEntry(kind = "reasoning", id = "rs-1", timestampMs = 2_000L),
            TranscriptEntry(kind = "turn-started", id = "ts-1", timestampMs = 2_000L),
            TranscriptEntry(kind = "turn-ended", id = "te-1", timestampMs = 2_000L),
            TranscriptEntry(kind = "context-compaction", id = "cc-1", timestampMs = 2_000L),
            TranscriptEntry(kind = "user-attachment", id = "ua-1", timestampMs = 2_000L),
            TranscriptEntry(kind = "message", id = "u-1", role = "user", content = "hi", timestampMs = 2_000L),
            TranscriptEntry(kind = "message", id = "sys-1", role = "system", content = "note", timestampMs = 2_000L),
            TranscriptEntry(kind = "message", id = "br-1", role = "assistant", branched = true, timestampMs = 2_000L),
            TranscriptEntry(kind = "message", id = "vc-1", role = "assistant", channel = "voice:abc", timestampMs = 2_000L),
            TranscriptEntry(
                kind = "message",
                id = "ib-1",
                role = "assistant",
                toAgent = EntryAgentRef(id = "bot-2", name = "Bot 2"),
                timestampMs = 2_000L
            ),
            TranscriptEntry(
                kind = "send-message",
                id = "sm-voice",
                message = buildJsonObject {
                    put("type", "text")
                    put("channel", "voice:call-1")
                },
                timestampMs = 2_000L
            )
        )
        for (entry in ignored) {
            assertFalse("Expected ignored: ${entry.id}", isUnreadTriggeringTranscriptEntry(entry))
        }

        val sendMessage = TranscriptEntry(
            kind = "send-message",
            id = "sm-new",
            message = buildJsonObject { put("type", "text"); put("content", "done") },
            timestampMs = 2_000L
        )
        val assistantMsg = TranscriptEntry(kind = "message", id = "am-new", role = "assistant", content = "hello", timestampMs = 2_000L)
        assertTrue(isUnreadTriggeringTranscriptEntry(sendMessage))
        assertTrue(isUnreadTriggeringTranscriptEntry(assistantMsg))

        val agent = AgentSummary(id = "bot-a", name = "Bot A", lastMessageId = "sm-last", lastViewedAt = 1_500L)
        assertFalse(shouldMarkBackgroundTranscriptEntryUnread(sendMessage, setOf("sm-new"), agent, 0L))
        assertFalse(shouldMarkBackgroundTranscriptEntryUnread(sendMessage.copy(id = "sm-last"), emptySet(), agent, 0L))
        assertFalse(shouldMarkBackgroundTranscriptEntryUnread(sendMessage.copy(timestampMs = 1_500L), emptySet(), agent, 0L))
        assertFalse(shouldMarkBackgroundTranscriptEntryUnread(sendMessage.copy(timestampMs = 1_800L), emptySet(), agent, 1_900L))
        assertTrue(shouldMarkBackgroundTranscriptEntryUnread(sendMessage, emptySet(), agent, 1_500L))
    }

    @Test
    fun shouldShowUnreadDotAndClassifyGroup_suppressRunningAndPendingAndUserAuthored() {
        val runningUnread = AgentSummary(id = "b1", name = "B1", isRunning = true, hasUnread = true, unreadCount = 2)
        assertEquals(HomeGroupKey.RUNNING, TranscriptNormalizer.classifyGroup(runningUnread))
        assertFalse(TranscriptNormalizer.shouldShowUnreadDot(runningUnread))

        val pendingUnread = AgentSummary(
            id = "b2",
            name = "B2",
            hasUnread = true,
            unreadCount = 1,
            pendingAction = dev.rokbot.app.data.model.PendingAction(kind = "question", since = 100L)
        )
        assertEquals(HomeGroupKey.PENDING, TranscriptNormalizer.classifyGroup(pendingUnread))
        assertFalse(TranscriptNormalizer.shouldShowUnreadDot(pendingUnread))

        val trueUnread = AgentSummary(id = "b3", name = "B3", hasUnread = true, unreadCount = 1)
        assertEquals(HomeGroupKey.UNREAD, TranscriptNormalizer.classifyGroup(trueUnread))
        assertTrue(TranscriptNormalizer.shouldShowUnreadDot(trueUnread))

        val userLastByAuthor = AgentSummary(
            id = "b4",
            name = "B4",
            lastMessageAt = 2_000L,
            lastViewedAt = 1_000L,
            lastMessageId = "u1",
            lastMessageAuthorId = "user"
        )
        assertEquals(HomeGroupKey.READ, TranscriptNormalizer.classifyGroup(userLastByAuthor))
        assertFalse(TranscriptNormalizer.shouldShowUnreadDot(userLastByAuthor))

        val userLastBySource = AgentSummary(
            id = "b5",
            name = "B5",
            lastMessageAt = 2_000L,
            lastViewedAt = 1_000L,
            lastMessageId = "u2",
            lastMessagePreviewSource = "user"
        )
        assertEquals(HomeGroupKey.READ, TranscriptNormalizer.classifyGroup(userLastBySource))
        assertFalse(TranscriptNormalizer.shouldShowUnreadDot(userLastBySource))
    }

    @Test
    fun badgeCountsAndUnreadFilter_excludeRunningHiddenAndCurrentAgents() {
        val currentUnread = AgentSummary(id = "cur", name = "Current", hasUnread = true, unreadCount = 2)
        val hiddenUnread = AgentSummary(id = "hid", name = "Hidden", isHiddenFromSidebar = true, hasUnread = true, unreadCount = 1)
        val runningUnread = AgentSummary(id = "run", name = "Running", isRunning = true, hasUnread = true, unreadCount = 3)
        val idleUnread = AgentSummary(id = "unr", name = "Unread", hasUnread = true, unreadCount = 1)
        val pendingUnread = AgentSummary(
            id = "pen",
            name = "Pending",
            hasUnread = true,
            unreadCount = 1,
            pendingAction = dev.rokbot.app.data.model.PendingAction(kind = "question", since = 100L)
        )
        val list = listOf(currentUnread, hiddenUnread, runningUnread, idleUnread, pendingUnread)

        // Excludes current, hidden, and running; includes idle UNREAD and PENDING
        assertEquals(2, TranscriptNormalizer.countOtherUnreadAgents(list, "cur"))
        assertEquals(
            listOf("cur", "hid", "unr", "pen"),
            filterAgentsByUnreadMode(list, "unread").map { it.id }
        )
    }

    @Test
    fun backgroundTranscriptUnreadFilter_ignoresFromAgentAndRunningAgentEntries() {
        val fromAgentMsg = TranscriptEntry(
            kind = "message",
            id = "from-bot-1",
            role = "assistant",
            content = "ping from peer",
            fromAgent = buildJsonObject { put("id", "bot-1") },
            timestampMs = 2_000L
        )
        assertFalse(isUnreadTriggeringTranscriptEntry(fromAgentMsg))

        val sendMessage = TranscriptEntry(
            kind = "send-message",
            id = "sm-midturn",
            message = buildJsonObject { put("type", "text"); put("content", "working...") },
            timestampMs = 2_000L
        )
        val runningAgent = AgentSummary(id = "bot-r", name = "Running Bot", isRunning = true, lastViewedAt = 1_000L)
        val composingAgent = AgentSummary(id = "bot-c", name = "Composing Bot", isComposingMessage = true, lastViewedAt = 1_000L)
        assertFalse(shouldMarkBackgroundTranscriptEntryUnread(sendMessage, emptySet(), runningAgent, 0L))
        assertFalse(shouldMarkBackgroundTranscriptEntryUnread(sendMessage, emptySet(), composingAgent, 0L))
    }

    @Test
    fun blockModalSheetBottomBounce_consumesOnlyUpwardPostScrollAndPostFling() = runTest {
        val conn = BlockModalSheetBottomBounceNestedScroll
        assertEquals(
            Offset(0f, -120f),
            conn.onPostScroll(Offset.Zero, Offset(0f, -120f), NestedScrollSource.UserInput)
        )
        assertEquals(
            Offset.Zero,
            conn.onPostScroll(Offset.Zero, Offset(0f, 120f), NestedScrollSource.UserInput)
        )
        assertEquals(
            Velocity(0f, -3500f),
            conn.onPostFling(Velocity.Zero, Velocity(0f, -3500f))
        )
        assertEquals(
            Velocity.Zero,
            conn.onPostFling(Velocity.Zero, Velocity(0f, 3500f))
        )
        assertEquals(
            Offset.Zero,
            conn.onPreScroll(Offset(0f, -120f), NestedScrollSource.UserInput)
        )
        assertEquals(
            Velocity.Zero,
            conn.onPreFling(Velocity(0f, -3500f))
        )
    }

    @Test
    fun highRiskCommandApproval_isStrictlyAdminOnlyAndDefaultsToTrue() {
        assertTrue(canManageHighRiskCommandApproval("admin"))
        assertTrue(canManageHighRiskCommandApproval("ADMIN"))
        assertFalse(canManageHighRiskCommandApproval("member"))
        assertFalse(canManageHighRiskCommandApproval(""))

        val defaultDecoded = HostEventDecoder.json.decodeFromString<HostSettings>("{}")
        assertTrue(defaultDecoded.highRiskCommandApprovalEnabled)

        val disabledDecoded = HostEventDecoder.json.decodeFromString<HostSettings>(
            """{"highRiskCommandApprovalEnabled":false}"""
        )
        assertFalse(disabledDecoded.highRiskCommandApprovalEnabled)
    }
}
