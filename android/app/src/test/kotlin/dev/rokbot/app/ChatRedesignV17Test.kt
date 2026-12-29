package dev.rokbot.app

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.BotActivityPacingStateMachine
import dev.rokbot.app.ui.chat.HTML_PREVIEW_MAX_BYTES
import dev.rokbot.app.ui.chat.MarkdownBlock
import dev.rokbot.app.ui.chat.MentionTarget
import dev.rokbot.app.ui.chat.RokBotMarkdownParser
import dev.rokbot.app.ui.chat.TableAlign
import dev.rokbot.app.ui.chat.TranscriptSwipeSettleSpring
import dev.rokbot.app.ui.chat.buildDoubleSandboxedHtml
import dev.rokbot.app.ui.chat.buildDisplayMathHtml
import dev.rokbot.app.ui.chat.buildInlineAnnotatedString
import dev.rokbot.app.ui.chat.computeSwipePeekPx
import dev.rokbot.app.ui.chat.computeSwipeQuotePx
import dev.rokbot.app.ui.chat.detectComposerTrigger
import dev.rokbot.app.ui.chat.expandReactionFocusArea
import dev.rokbot.app.ui.chat.formatFirstMarkdownTableAsMarkdown
import dev.rokbot.app.ui.chat.formatLivingActivityElapsed
import dev.rokbot.app.ui.chat.hasPassedLiftSlideThreshold
import dev.rokbot.app.ui.chat.prettifyMathExpression
import dev.rokbot.app.ui.chat.isLikelyInlineMathContent
import dev.rokbot.app.ui.chat.resolveMentionPopup
import dev.rokbot.app.ui.chat.resolveSemanticActivity
import dev.rokbot.app.ui.chat.resolveTableColumnAlignment
import dev.rokbot.app.ui.chat.tryAtomicChipBackspace
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ChatRedesignV17Test {

    @Test
    fun `recursive inline markdown parses nested emphasis, code, links, and email-safe bot mentions`() {
        val agents = listOf(
            AgentSummary(id = "bot-1", name = "Code-Bot·1"),
            AgentSummary(id = "bot-2", name = "Alice")
        )
        val targets = linkedMapOf<String, MentionTarget>()
        val annotated = buildInlineAnnotatedString(
            raw = "Contact user@example.com or **bold *italic* `code` [link](https://example.com)** and __u__ _i_ @Code-Bot·1",
            textColor = Color.Black,
            linkColor = Color.Blue,
            inlineCodeSize = 14.sp,
            allAgents = agents,
            isDark = false,
            outTargets = targets,
            onOpenUrl = {}
        )
        val plain = annotated.text
        assertTrue("Email should remain untouched", plain.contains("user@example.com"))
        assertFalse("Resolved bot mention should strip leading @", plain.contains("@Code-Bot·1"))
        assertTrue("Resolved bot mention keeps name", plain.contains("Code-Bot·1"))
        assertEquals(1, targets.size)
        assertEquals("bot-1", targets.values.first().agent?.id)

        // SemiBold used for **bold** and __u__, italic for *italic* and _i_
        val hasSemiBold = annotated.spanStyles.any { it.item.fontWeight == FontWeight.SemiBold }
        val hasItalic = annotated.spanStyles.any { it.item.fontStyle == FontStyle.Italic }
        assertTrue(hasSemiBold)
        assertTrue(hasItalic)
    }

    @Test
    fun `numeric GFM table columns auto right-align and markdown table export formats cleanly`() {
        val md = """
            | Item | Qty | Revenue |
            | --- | --- | --- |
            | Apples | 12 | ${'$'}1,200.50 |
            | Oranges | 8 | 45% |
        """.trimIndent()
        val blocks = RokBotMarkdownParser.parseBlocks(md)
        val table = blocks.filterIsInstance<MarkdownBlock.Table>().first()
        assertEquals(TableAlign.LEFT, resolveTableColumnAlignment(table, 0))
        assertEquals(TableAlign.RIGHT, resolveTableColumnAlignment(table, 1))
        assertEquals(TableAlign.RIGHT, resolveTableColumnAlignment(table, 2))

        val exported = formatFirstMarkdownTableAsMarkdown(md)
        assertNotNull(exported)
        assertTrue(exported!!.contains("| Item | Qty | Revenue |"))
        assertTrue(exported.contains("| Apples | 12 |"))
    }

    @Test
    fun `composer caret trigger, group @everyone gating, single vs multi-word miss, and atomic backspace`() {
        // Caret-aware scanning reads at selection.end even when trailing words exist after cursor
        val m = detectComposerTrigger("Hello @ali world", cursorEnd = 10)
        assertNotNull(m)
        assertEquals('@', m!!.prefix)
        assertEquals("ali", m.query)

        // Email address does NOT trigger @
        assertNull(detectComposerTrigger("mail user@exa", cursorEnd = 13))

        // Group chat @everyone requires members.size >= 2
        val oneMember = listOf(AgentSummary(id = "a1", name = "Alpha"))
        val twoMembers = listOf(
            AgentSummary(id = "a1", name = "Alpha"),
            AgentSummary(id = "b2", name = "Beta")
        )
        val resSingle = resolveMentionPopup("", isGroupChat = true, agents = oneMember)
        assertFalse(resSingle.showEveryone)
        assertTrue(resSingle.shouldDisplay)

        val resMulti = resolveMentionPopup("", isGroupChat = true, agents = twoMembers)
        assertTrue(resMulti.showEveryone)
        assertTrue(resMulti.shouldDisplay)

        // Single-word miss shows "No matches"; multi-word miss auto-hides
        val singleMiss = resolveMentionPopup("zzz", isGroupChat = true, agents = twoMembers)
        assertTrue(singleMiss.shouldDisplay)
        assertTrue(singleMiss.showNoMatches)

        val multiMiss = resolveMentionPopup("zzz qqq", isGroupChat = true, agents = twoMembers)
        assertFalse(multiMiss.shouldDisplay)

        // Atomic backspace when caret sits at end of valid @Alpha chip
        val prev = TextFieldValue("hi @Alpha", TextRange(9))
        val next = TextFieldValue("hi @Alph", TextRange(8))
        val atomic = tryAtomicChipBackspace(prev, next, setOf("Alpha", "everyone"))
        assertNotNull(atomic)
        assertEquals("hi ", atomic!!.text)
        assertEquals(3, atomic.selection.end)
    }

    @Test
    fun `living bot activity hides raw snake_case, enforces 800ms tool-to-tool dwell, and gates timer at 60s`() {
        // Unknown tool must NOT leak raw snake_case or trigger specific onset
        val unknown = resolveSemanticActivity("my_weird_internal_snake_tool", null)
        assertNotNull(unknown)
        assertFalse(unknown!!.isSpecificTool)
        assertFalse(unknown.labelEn.contains("_"))

        // Timer hidden under 60_000L ms, formatted >= 60_000L
        assertNull(formatLivingActivityElapsed(0L))
        assertNull(formatLivingActivityElapsed(59_999L))
        assertEquals("1m", formatLivingActivityElapsed(60_000L))
        assertEquals("1h 5m", formatLivingActivityElapsed(65 * 60_000L))

        // 800ms dwell across toolA -> toolB transition
        val sm = BotActivityPacingStateMachine()
        val a0 = sm.step(
            BotActivityPacingStateMachine.Input(
                nowMs = 10_000L, isRunning = true, isComposing = false,
                hasStreamingEntry = false, tailUserFailed = false,
                hasPendingAction = false, hasTurnErrorTail = false,
                activeSubagentSpawning = false, activeToolName = "web_search",
                activeProgressStep = null, activeProgressPhase = null
            )
        )
        assertEquals("search", a0.semanticLabel?.key)

        val bEarly = sm.step(
            BotActivityPacingStateMachine.Input(
                nowMs = 10_500L, isRunning = true, isComposing = false,
                hasStreamingEntry = false, tailUserFailed = false,
                hasPendingAction = false, hasTurnErrorTail = false,
                activeSubagentSpawning = false, activeToolName = "shell",
                activeProgressStep = null, activeProgressPhase = null
            )
        )
        assertEquals("Should hold toolA during 800ms dwell", "search", bEarly.semanticLabel?.key)

        val bSettled = sm.step(
            BotActivityPacingStateMachine.Input(
                nowMs = 10_850L, isRunning = true, isComposing = false,
                hasStreamingEntry = false, tailUserFailed = false,
                hasPendingAction = false, hasTurnErrorTail = false,
                activeSubagentSpawning = false, activeToolName = "shell",
                activeProgressStep = null, activeProgressPhase = null
            )
        )
        assertEquals("shell", bSettled.semanticLabel?.key)
    }

    @Test
    fun `swipe math, overlay 40dp threshold, focusArea expansion, and HTML double sandbox`() {
        assertEquals(300f, TranscriptSwipeSettleSpring.stiffness, 0.01f)
        assertEquals(1f, TranscriptSwipeSettleSpring.dampingRatio, 0.01f)
        assertTrue(computeSwipePeekPx(200f, 3f, 264f) <= 0f)
        assertTrue(computeSwipeQuotePx(200f, 3f, 162f) in 0f..162f)

        assertFalse(hasPassedLiftSlideThreshold(Offset(100f, 100f), Offset(130f, 110f), 120f))
        assertTrue(hasPassedLiftSlideThreshold(Offset(100f, 100f), Offset(230f, 110f), 120f))

        val focus = expandReactionFocusArea(Rect(50f, 100f, 150f, 180f), padXPx = 9f, padTopPx = 60f, focusHeightPx = 408f)
        assertEquals(41f, focus.left, 0.01f)
        assertEquals(159f, focus.right, 0.01f)
        assertEquals(40f, focus.top, 0.01f)
        assertEquals(448f, focus.bottom, 0.01f)

        val sandboxed = buildDoubleSandboxedHtml("<html><body><script>alert(1)</script></body></html>")
        assertTrue(sandboxed.contains("<iframe sandbox=\"allow-scripts\" referrerpolicy=\"no-referrer\""))
        assertTrue(sandboxed.contains("connect-src 'none'"))
        assertTrue(sandboxed.contains("RTCPeerConnection"))

        val oversized = "x".repeat(HTML_PREVIEW_MAX_BYTES + 10_000)
        assertTrue(buildDoubleSandboxedHtml(oversized).length < oversized.length + 4096)
    }

    @Test
    fun `normalizer parses ProseMirror richText, CUA screenshots, routine-suggestion, rulePreview, privacyNote`() {
        val doc = buildJsonObject {
            put("type", "doc")
            putJsonArray("content") {
                add(buildJsonObject {
                    put("type", "paragraph")
                    putJsonArray("content") {
                        add(buildJsonObject { put("type", "text"); put("text", "Hello ") })
                        add(buildJsonObject {
                            put("type", "mention")
                            putJsonObject("attrs") { put("label", "Alpha") }
                        })
                    }
                })
            }
        }
        assertEquals("Hello @Alpha", TranscriptNormalizer.prosemirrorRichTextToMarkdown(doc))

        val routineEntry = TranscriptEntry(
            id = "r1",
            seq = 10L,
            kind = "routine-suggestion",
            timestampMs = 1_700_000_000_000L,
            message = buildJsonObject {
                put("title", "Daily Digest")
                put("description", "Summarize morning updates")
                put("cron", "0 9 * * *")
                put("prompt", "Summarize my updates")
            }
        )
        val normalized = TranscriptNormalizer.normalizeTranscript(listOf(routineEntry))
        val routine = normalized.filterIsInstance<NormalizedChatItem.RoutineSuggestionCard>().firstOrNull()
        assertNotNull(routine)
        assertEquals("Daily Digest", routine!!.title)
        assertEquals("0 9 * * *", routine.cron)

        val cuaGroup = NormalizedChatItem.ToolGroup(
            entryId = "tg1",
            seq = 11L,
            timestampMs = 1_700_000_000_000L,
            items = listOf(
                NormalizedChatItem.ToolCallItem(
                    entryId = "tg1",
                    toolCallId = "tc1",
                    name = "computer_screenshot",
                    status = "completed",
                    inputJson = "{}",
                    outputJson = """{"screenshotPath":"/tmp/screen.png"}""",
                    isError = false
                )
            )
        )
        val screenshots = TranscriptNormalizer.extractCuaScreenshots(cuaGroup)
        assertEquals(1, screenshots.size)
        assertEquals("/tmp/screen.png", screenshots.first().path)
    }

    @Test
    fun `prettifyMathExpression handles dfrac and frac without regex syntax errors and batches user images`() {
        val expr = """E = mc^2 + \frac{1}{N} \sum_{i=1}^{N} x_i"""
        val pretty = prettifyMathExpression(expr)
        assertTrue(pretty.contains("(1)/(N)"))
        val mathHtml = buildDisplayMathHtml(expr, "#111827", isDark = false)
        assertTrue(mathHtml.contains("(1)/(N)"))

        val pileEntries = listOf(
            TranscriptEntry(id = "p1", seq = 1L, kind = "user-attachment", batchId = "b-pile", timestampMs = 1_000L, filePath = "/a/1.png", fileName = "1.png", mimeType = "image/png"),
            TranscriptEntry(id = "p2", seq = 2L, kind = "user-attachment", batchId = "b-pile", timestampMs = 1_001L, filePath = "/a/2.png", fileName = "2.png", mimeType = "image/png"),
            TranscriptEntry(id = "p3", seq = 3L, kind = "user-attachment", batchId = "b-pile", timestampMs = 1_002L, filePath = "/a/3.png", fileName = "3.png", mimeType = "image/png"),
            TranscriptEntry(id = "p4", seq = 4L, kind = "user-attachment", batchId = "b-pile", timestampMs = 1_003L, filePath = "/a/4.png", fileName = "4.png", mimeType = "image/png"),
            TranscriptEntry(id = "q1", seq = 5L, kind = "user-attachment", batchId = "b-pair", timestampMs = 2_000L, filePath = "/a/a.png", fileName = "a.png", mimeType = "image/png"),
            TranscriptEntry(id = "q2", seq = 6L, kind = "user-attachment", batchId = "b-pair", timestampMs = 2_001L, filePath = "/a/b.png", fileName = "b.png", mimeType = "image/png"),
            TranscriptEntry(id = "vm", seq = 7L, kind = "user-attachment", timestampMs = 3_000L, filePath = "/a/voice_memo.m4a", fileName = "voice_memo.m4a", mimeType = "audio/mp4", voiceMemo = true),
            TranscriptEntry(id = "mp", seq = 8L, kind = "user-attachment", timestampMs = 4_000L, filePath = "/a/music_sample.mp3", fileName = "music_sample.mp3", mimeType = "audio/mpeg")
        )
        val normalized = TranscriptNormalizer.normalizeTranscript(pileEntries)
        val tiles = normalized.filterIsInstance<NormalizedChatItem.UserAttachmentTile>()
        assertEquals(4, tiles.size)
        assertEquals(4, tiles[0].attachments.size)
        assertEquals(2, tiles[1].attachments.size)
        assertTrue(tiles[2].voiceMemo)
        assertFalse(tiles[3].voiceMemo)
    }

    @Test
    fun `intraword underscores and shell env vars stay plain in markdown and preview normalizer`() {
        assertFalse(isLikelyInlineMathContent("MIMO_TOKEN"))
        assertFalse(isLikelyInlineMathContent("10"))
        assertFalse(isLikelyInlineMathContent("MIMO_TOKEN。Vault元数据确认"))
        assertTrue(isLikelyInlineMathContent("x^2 + y^2 = z^2"))
        assertTrue(isLikelyInlineMathContent("""\text{速度} = v"""))

        val envMsg =
            "用户刚说新增了 \$MIMO_TOKEN。Vault元数据确认secret名称mimo、envVarName \$MIMO_TOKEN、global。适配层用 \$MIMO_API_KEY 读取"
        val rendered = buildInlineAnnotatedString(
            raw = envMsg,
            textColor = Color.Black,
            linkColor = Color.Blue,
            inlineCodeSize = 14.sp,
            allAgents = emptyList(),
            isDark = false,
            isUserBubble = false,
            isZh = true,
            outTargets = LinkedHashMap(),
            onOpenUrl = {}
        )
        assertEquals(envMsg, rendered.text)
        assertTrue(rendered.spanStyles.none { it.item.fontStyle == FontStyle.Italic })

        val intrawordBold = buildInlineAnnotatedString(
            raw = "a__b__c 中文_foo_中文 __粗体__ _斜体_",
            textColor = Color.Black,
            linkColor = Color.Blue,
            inlineCodeSize = 14.sp,
            allAgents = emptyList(),
            isDark = false,
            isUserBubble = false,
            isZh = true,
            outTargets = LinkedHashMap(),
            onOpenUrl = {}
        )
        assertEquals("a__b__c 中文_foo_中文 粗体 斜体", intrawordBold.text)
        assertEquals(
            listOf("粗体"),
            intrawordBold.spanStyles.filter { it.item.fontWeight == FontWeight.SemiBold }
                .map { intrawordBold.text.substring(it.start, it.end) }
        )
        assertEquals(
            listOf("斜体"),
            intrawordBold.spanStyles.filter { it.item.fontStyle == FontStyle.Italic }
                .map { intrawordBold.text.substring(it.start, it.end) }
        )

        assertEquals(
            "MIMO_TOKEN a__b__c 中文_foo_中文 粗体 斜体",
            TranscriptNormalizer.stripMarkdownForPreview("MIMO_TOKEN a__b__c 中文_foo_中文 __粗体__ _斜体_")
        )
        assertEquals(
            "foo__bar_baz",
            TranscriptNormalizer.normalizeInlineRichPreview("foo__bar_baz")
        )
    }
}
