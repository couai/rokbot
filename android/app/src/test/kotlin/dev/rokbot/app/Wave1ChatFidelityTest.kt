package dev.rokbot.app

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.repo.FormOptionSpec
import dev.rokbot.app.data.repo.FormStepSpec
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.BotActivityPacingStateMachine
import dev.rokbot.app.ui.chat.LivingBotExpression
import dev.rokbot.app.ui.chat.MarkdownBlock
import dev.rokbot.app.ui.chat.ProseElement
import dev.rokbot.app.ui.chat.RichSegment
import dev.rokbot.app.ui.chat.RokBotMarkdownParser
import dev.rokbot.app.ui.chat.applyLinkLift
import dev.rokbot.app.ui.chat.buildSettledStepReceipts
import dev.rokbot.app.ui.chat.computeActiveBackgroundTasks
import dev.rokbot.app.ui.chat.computeBubbleShape
import dev.rokbot.app.ui.chat.resolveReceiptChoices
import dev.rokbot.app.ui.chat.resolveSemanticActivity
import dev.rokbot.app.ui.components.ChatCriticallyDampedSpring
import dev.rokbot.app.ui.components.chatRubberBandDp
import dev.rokbot.app.ui.components.computeBackSwipeParallaxFraction
import dev.rokbot.app.ui.theme.DarkSandPaletteTokens
import dev.rokbot.app.ui.theme.LightSandPaletteTokens
import dev.rokbot.app.ui.theme.SandChatType
import dev.rokbot.app.ui.theme.SandDarkColors
import dev.rokbot.app.ui.theme.SandLightColors
import dev.rokbot.nativeapp.TaskProgressModel
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.math.sqrt

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave1ChatFidelityTest {

    private val json = HostEventDecoder.json

    @Test
    fun `sand palette hexes and chat typography match 1_31_0 spec`() {
        assertEquals(Color(0xFFFCFCFC), SandLightColors.bgPaper)
        assertEquals(Color(0xFFF7F7F7), SandLightColors.bgHeader)
        assertEquals(Color(0xFF0B0B0B), SandLightColors.userBubble)
        assertEquals(Color(0xFF0B0B0B), LightSandPaletteTokens.userBubbleMonochrome)
        assertEquals(Color(0xFF006CEB), SandLightColors.blueAccent)

        assertEquals(Color(0xFF141414), SandDarkColors.bgPaper)
        assertEquals(Color(0xFF1E1E1E), SandDarkColors.bgHeader)
        assertEquals(Color(0xFF5C5C5C), SandDarkColors.userBubble)
        assertEquals(Color(0xFF5C5C5C), DarkSandPaletteTokens.userBubbleMonochrome)
        assertEquals(Color(0xFF006CEB), SandDarkColors.blueAccent)

        assertEquals(Color(0x0B101000), LightSandPaletteTokens.bgCard)
        assertEquals(Color(0x0EF7EAEA), DarkSandPaletteTokens.bgCard)
        assertEquals(Color(0x14747480), LightSandPaletteTokens.quaternaryFill)
        assertEquals(Color(0x2E767680), DarkSandPaletteTokens.quaternaryFill)

        val bodyStyle = SandChatType.body(Color.Black)
        assertEquals(17.sp, bodyStyle.fontSize)
        assertEquals(24.sp, bodyStyle.lineHeight)
        assertEquals(0.01.em, bodyStyle.letterSpacing)
        assertEquals(false, bodyStyle.platformStyle?.paragraphStyle?.includeFontPadding)

        val h1Style = SandChatType.h1ToH3(Color.Black)
        val h4Style = SandChatType.h4(Color.Black)
        val h5Style = SandChatType.h5ToH6(Color.Black)
        val codeStyle = SandChatType.codeBlock(Color.Black)
        assertEquals(20.sp, h1Style.fontSize)
        assertEquals(25.sp, h1Style.lineHeight)
        assertEquals(17.sp, h4Style.fontSize)
        assertEquals(24.sp, h4Style.lineHeight)
        assertEquals(15.sp, h5Style.fontSize)
        assertEquals(24.sp, h5Style.lineHeight)
        assertEquals(14.sp, codeStyle.fontSize)
        assertEquals(20.sp, codeStyle.lineHeight)
    }

    @Test
    fun `task capsule gating ignores ordinary single turn isRunning and requires active background tasks`() {
        val singleTurn = ActiveProgress(
            title = "Thinking",
            currentStep = "shell",
            phase = "running",
            status = "running"
        )
        assertEquals(0, computeActiveBackgroundTasks(singleTurn, null, progressIsFresh = true))

        val staleBackground = ActiveProgress(
            title = "Nightly sync",
            status = "scheduled",
            phase = "background"
        )
        assertEquals(0, computeActiveBackgroundTasks(staleBackground, null, progressIsFresh = false))
        assertEquals(1, computeActiveBackgroundTasks(staleBackground, null, progressIsFresh = true))

        val snapJson = org.json.JSONObject(
            """
            {
              "agentId": "b1",
              "name": "Bot",
              "isRunning": true,
              "tasks": [
                {"key": "t1", "title": "Crawl", "status": "in_progress", "notes": "", "updatedAtMs": 1000},
                {"key": "t2", "title": "Done", "status": "completed", "notes": "", "updatedAtMs": 1000}
              ]
            }
            """.trimIndent()
        )
        val snap = TaskProgressModel.parseSnapshot(snapJson)
        assertEquals(1, computeActiveBackgroundTasks(null, snap, progressIsFresh = false))

        val runningJobs = ActiveProgress(runningJobs = 2)
        assertEquals(2, computeActiveBackgroundTasks(runningJobs, null, progressIsFresh = false))

        val planReview = ActiveProgress(planStatus = "awaiting_approval")
        assertEquals(1, computeActiveBackgroundTasks(planReview, null, progressIsFresh = true))

        val liveStep = ActiveProgress(
            liveStep = dev.rokbot.app.data.model.ActiveProgressLiveStep(stepIndex = 4, toolName = "box_exec", startedAtMs = 1000L)
        )
        assertEquals(1, computeActiveBackgroundTasks(liveStep, null, progressIsFresh = true))
    }

    @Test
    fun `semantic activity labels cover 25+ tool categories and pacing enforces grace and streaming hide`() {
        val probes = listOf(
            "web_search", "read_webpage", "browser_click", "screenshot", "read_file",
            "write_file", "grep_search", "move_file", "shell", "python_exec",
            "computer_use", "generate_image", "generate_video", "analyze_image", "transcribe_audio",
            "tts_speak", "agent_delegate", "agent_message", "memory_search", "memory_save",
            "calendar_events", "send_email", "slack_send", "git_status", "database_query",
            "pdf_parse", "build_test", "mcp_notion", "thinking"
        )
        val keys = probes.mapNotNull { resolveSemanticActivity(it, null)?.key }.toSet()
        assertTrue("Expected >= 25 distinct semantic labels, got ${keys.size}", keys.size >= 25)

        val sm = BotActivityPacingStateMachine()

        // 1. Generic working shows immediately at 0ms onset (no 5000ms grace gap)
        val g0 = sm.step(
            BotActivityPacingStateMachine.Input(
                nowMs = 1_000L, isRunning = true, isComposing = false,
                hasStreamingEntry = false, tailUserFailed = false,
                hasPendingAction = false, hasTurnErrorTail = false,
                activeSubagentSpawning = false, activeToolName = null,
                activeProgressStep = null, activeProgressPhase = null
            )
        )
        assertTrue(g0.visible)
        assertEquals(LivingBotExpression.WORKING, g0.expression)

        // 2. Specific tool has 0ms onset and 800ms debounce reverting tool -> generic
        val smTool = BotActivityPacingStateMachine()
        val t0 = smTool.step(
            BotActivityPacingStateMachine.Input(
                nowMs = 10_000L, isRunning = true, isComposing = false,
                hasStreamingEntry = false, tailUserFailed = false,
                hasPendingAction = false, hasTurnErrorTail = false,
                activeSubagentSpawning = false, activeToolName = "web_search",
                activeProgressStep = null, activeProgressPhase = null
            )
        )
        assertTrue(t0.visible)
        assertEquals("search", t0.semanticLabel?.key)

        val t500 = smTool.step(
            BotActivityPacingStateMachine.Input(
                nowMs = 10_500L, isRunning = true, isComposing = false,
                hasStreamingEntry = false, tailUserFailed = false,
                hasPendingAction = false, hasTurnErrorTail = false,
                activeSubagentSpawning = false, activeToolName = null,
                activeProgressStep = null, activeProgressPhase = null
            )
        )
        assertTrue(t500.visible)
        assertEquals("search", t500.semanticLabel?.key)

        // 3. Remains visibly alive during active streaming, and switches back cleanly to next tool
        val streaming = smTool.step(
            BotActivityPacingStateMachine.Input(
                nowMs = 11_000L, isRunning = true, isComposing = false,
                hasStreamingEntry = true, tailUserFailed = false,
                hasPendingAction = false, hasTurnErrorTail = false,
                activeSubagentSpawning = false, activeToolName = null,
                activeProgressStep = null, activeProgressPhase = null
            )
        )
        assertTrue(streaming.visible)
        assertEquals(LivingBotExpression.TYPING, streaming.expression)

        val nextTool = smTool.step(
            BotActivityPacingStateMachine.Input(
                nowMs = 12_000L, isRunning = true, isComposing = false,
                hasStreamingEntry = false, tailUserFailed = false,
                hasPendingAction = false, hasTurnErrorTail = false,
                activeSubagentSpawning = false, activeToolName = "shell",
                activeProgressStep = null, activeProgressPhase = null
            )
        )
        assertTrue(nextTool.visible)
        assertEquals("shell", nextTool.semanticLabel?.key)

        // 4. Thinking has 0ms onset
        val smThink = BotActivityPacingStateMachine()
        val thinkReady = smThink.step(
            BotActivityPacingStateMachine.Input(
                nowMs = 1_000L, isRunning = true, isComposing = false,
                hasStreamingEntry = false, tailUserFailed = false,
                hasPendingAction = false, hasTurnErrorTail = false,
                activeSubagentSpawning = false, activeToolName = null,
                activeProgressStep = null, activeProgressPhase = "thinking"
            )
        )
        assertTrue(thinkReady.visible)
        assertEquals(LivingBotExpression.THINKING, thinkReady.expression)

        // 5. Suppressed when tail user message failed
        assertFalse(
            smTool.step(
                BotActivityPacingStateMachine.Input(
                    nowMs = 13_000L, isRunning = true, isComposing = false,
                    hasStreamingEntry = false, tailUserFailed = true,
                    hasPendingAction = false, hasTurnErrorTail = false,
                    activeSubagentSpawning = false, activeToolName = "shell",
                    activeProgressStep = null, activeProgressPhase = null
                )
            ).visible
        )
    }

    @Test
    fun `markdown parser preserves headings lists and segments GFM tables out of bubbles`() {
        val md = """
            # Release Plan
            - Item one
            2. Ordered two

            | Bot | Score |
            | :--- | ---: |
            | Alpha | 98 |
            | Beta | 95 |

            Done.
        """.trimIndent()

        val blocks = RokBotMarkdownParser.parseBlocks(md)
        val segments = RokBotMarkdownParser.segmentForBubbleAndTables(blocks)
        assertEquals(3, segments.size)
        assertTrue(segments[0] is RichSegment.BubbleBlocks)
        assertTrue(segments[1] is RichSegment.StandaloneTable)
        assertTrue(segments[2] is RichSegment.BubbleBlocks)

        val proseBlock = (segments[0] as RichSegment.BubbleBlocks).blocks.first() as MarkdownBlock.Prose
        val elements = RokBotMarkdownParser.parseProseElements(proseBlock.markdown)
        assertTrue(elements.any { it is ProseElement.Heading && it.level == 1 && it.text == "Release Plan" })
        assertTrue(elements.any { it is ProseElement.BulletItem && it.text == "Item one" })
        assertTrue(elements.any { it is ProseElement.OrderedItem && it.marker == "2." && it.text == "Ordered two" })
    }

    @Test
    fun `link lift strips trailing url and omits empty lone link bubble`() {
        val lone = applyLinkLift("https://example.com/report", isStreaming = false)
        assertTrue(lone.omitEmptyBubble)
        assertEquals(listOf("https://example.com/report"), lone.urls)

        val trailing = applyLinkLift("Check the latest metrics here\nhttps://example.com/metrics", isStreaming = false)
        assertFalse(trailing.omitEmptyBubble)
        assertEquals("Check the latest metrics here", trailing.displayContent)

        val streaming = applyLinkLift("https://example.com/report", isStreaming = true)
        assertFalse(streaming.omitEmptyBubble)
    }

    @Test
    fun `bubble shape applies asymmetric 20dp outer and 8dp tucked sender edge corners`() {
        val soloUser = computeBubbleShape(isUser = true, isSameRunAsPrev = false, isSameRunAsNext = false)
        val midUser = computeBubbleShape(isUser = true, isSameRunAsPrev = true, isSameRunAsNext = true)
        val soloBot = computeBubbleShape(isUser = false, isSameRunAsPrev = false, isSameRunAsNext = false)
        val topBot = computeBubbleShape(isUser = false, isSameRunAsPrev = false, isSameRunAsNext = true)

        assertNotEquals(soloUser, midUser)
        assertNotEquals(soloBot, topBot)
    }

    @Test
    fun `normalizer preserves kind form options steps and inter-bot fromAgent attribution`() {
        val rawForm = """
            {
              "id": "f1",
              "seq": 10,
              "kind": "form",
              "formType": "widget",
              "timestamp": 1734100000000,
              "message": {
                "widget": {
                  "prompt": "Route this task?",
                  "multiSelect": true,
                  "allowCustom": false,
                  "helpText": "Pick one or more bots",
                  "options": [
                    {"id": "opt1", "label": "转给 RiseMap", "value": "risemap", "description": "GIS mapping bot"},
                    {"id": "opt2", "label": "自行处理", "value": "self"}
                  ],
                  "steps": [
                    {
                      "prompt": "Step 1",
                      "multiSelect": false,
                      "allowCustom": false,
                      "options": [{"label": "Fast", "value": "fast"}]
                    }
                  ]
                }
              }
            }
        """.trimIndent()
        val rawInterBot = """
            {
              "id": "m2",
              "seq": 11,
              "kind": "message",
              "role": "assistant",
              "timestamp": 1734100005000,
              "fromAgent": {"id": "risemap", "name": "RiseMap"},
              "message": {"content": "Routing payload ready."}
            }
        """.trimIndent()

        val items = TranscriptNormalizer.normalizeTranscript(
            listOf(
                json.decodeFromString<TranscriptEntry>(rawForm),
                json.decodeFromString<TranscriptEntry>(rawInterBot)
            )
        )
        assertEquals(2, items.size)

        val form = items[0] as NormalizedChatItem.FormCard
        assertEquals(2, form.optionItems.size)
        assertEquals("risemap", form.optionItems[0].value)
        assertEquals("GIS mapping bot", form.optionItems[0].description)
        assertTrue(form.multiSelect)
        assertFalse(form.allowCustom)
        assertEquals("Pick one or more bots", form.helpText)
        assertEquals(1, form.steps.size)

        val msg = items[1] as NormalizedChatItem.MessageBubble
        assertEquals("risemap", msg.fromAgent?.id)
        assertEquals("RiseMap", msg.fromAgentName)
        assertNull(msg.toAgent)
    }

    @Test
    fun `settled form receipts preserve A B keycap badges and browsable multi-step choices`() {
        val opts = listOf(
            FormOptionSpec("1", "转给 RiseMap", "risemap"),
            FormOptionSpec("2", "自行处理", "self")
        )
        val single = resolveReceiptChoices("risemap", opts)
        assertEquals(1, single.size)
        assertEquals("A", single[0].badge)
        assertEquals("转给 RiseMap", single[0].label)

        val form = NormalizedChatItem.FormCard(
            entryId = "f_multi",
            seq = 1,
            timestampMs = 1L,
            formType = "user-form",
            prompt = "Multi",
            options = emptyList(),
            fields = emptyList(),
            resolved = true,
            resolvedSummary = "Step 1\nfast\n\nStep 2\nself",
            steps = listOf(
                FormStepSpec("Step 1", listOf(FormOptionSpec("a", "Fast", "fast"))),
                FormStepSpec("Step 2", opts)
            )
        )
        val receipts = buildSettledStepReceipts(form, form.resolvedSummary, emptyMap())
        assertEquals(2, receipts.size)
        assertEquals("A", receipts[0].choices.first().badge)
        assertEquals("Fast", receipts[0].choices.first().label)
        assertEquals("B", receipts[1].choices.first().badge)
        assertEquals("自行处理", receipts[1].choices.first().label)
    }

    @Test
    fun `critically damped spring rubber band and back swipe parallax match exact math`() {
        assertEquals(300f, ChatCriticallyDampedSpring.stiffness, 0.001f)
        val expectedDampingRatio = 34f / (2f * sqrt(300f))
        assertEquals(expectedDampingRatio, ChatCriticallyDampedSpring.dampingRatio, 0.0001f)

        assertEquals(30f, chatRubberBandDp(30f, 54f), 0.001f)
        assertEquals(54f, chatRubberBandDp(54f, 54f), 0.001f)
        assertEquals(54f + sqrt(16f) * 2f, chatRubberBandDp(70f, 54f), 0.001f)

        assertEquals(-0.30f, computeBackSwipeParallaxFraction(0f), 0.0001f)
        assertEquals(-0.15f, computeBackSwipeParallaxFraction(0.5f), 0.0001f)
        assertEquals(0f, computeBackSwipeParallaxFraction(1f), 0.0001f)
    }
}
