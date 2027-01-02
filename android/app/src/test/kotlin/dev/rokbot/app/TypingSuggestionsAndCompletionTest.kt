package dev.rokbot.app

import android.content.Context
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.model.InlineCompletionResponse
import dev.rokbot.app.data.model.SuggestionSettings
import dev.rokbot.app.data.model.SuggestionsResponse
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.ui.chat.SuggestionChipItem
import dev.rokbot.app.ui.chat.SuggestionChipKind
import dev.rokbot.app.ui.chat.buildStableTypingTurnKey
import dev.rokbot.app.ui.chat.buildTypingSuggestionChips
import dev.rokbot.app.ui.chat.dedupeDiverseSuggestionChips
import dev.rokbot.app.ui.chat.evaluateTypingAssistTransition
import dev.rokbot.app.ui.chat.extractStableVisibleContextEntries
import dev.rokbot.app.ui.chat.isCompletionCacheable
import dev.rokbot.app.ui.chat.isInlineCompletionAllowed
import dev.rokbot.app.ui.chat.isTypingSuggestionsAllowed
import dev.rokbot.app.ui.chat.isTypingSuggestionsCacheable
import dev.rokbot.app.ui.chat.resolveStableLastDialogueEntryId
import dev.rokbot.app.ui.chat.shouldApplyAsyncCompletionResponse
import dev.rokbot.app.ui.chat.shouldApplyAsyncTypingSuggestionsResponse
import dev.rokbot.app.ui.chat.shouldRefreshTypingOnSettle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
class TypingSuggestionsAndCompletionTest {

    @Test
    fun `switches honor master enabled, aiEnabled, and independent completionEnabled`() {
        val draftAtEnd = TextFieldValue("帮我查", TextRange(3))

        // Master off disables both AI typing suggestions and completion
        assertFalse(isTypingSuggestionsAllowed(draftAtEnd, enabled = false, aiEnabled = true))
        assertFalse(isInlineCompletionAllowed(draftAtEnd, completionEnabled = false, hasHistory = true))

        // aiEnabled=false disables AI typing suggestions, while independent completionEnabled=true still allows completion
        assertFalse(isTypingSuggestionsAllowed(draftAtEnd, enabled = true, aiEnabled = false))
        assertTrue(isInlineCompletionAllowed(draftAtEnd, completionEnabled = true, hasHistory = true))

        // aiEnabled=true allows AI typing suggestions even if completionEnabled=false
        assertTrue(isTypingSuggestionsAllowed(draftAtEnd, enabled = true, aiEnabled = true))
        assertFalse(isInlineCompletionAllowed(draftAtEnd, completionEnabled = false, hasHistory = true))

        // Slash commands, 1-char drafts, and unclosed code fences stay suppressed
        assertFalse(isTypingSuggestionsAllowed(TextFieldValue("/search", TextRange(7)), enabled = true, aiEnabled = true))
        assertFalse(isTypingSuggestionsAllowed(TextFieldValue("查", TextRange(1)), enabled = true, aiEnabled = true))
        assertFalse(isTypingSuggestionsAllowed(TextFieldValue("```kotlin", TextRange(9)), enabled = true, aiEnabled = true))
        assertFalse(isTypingSuggestionsAllowed(TextFieldValue("hello @bo", TextRange(9)), enabled = true, aiEnabled = true))
    }

    @Test
    fun `IME composition end triggers evaluation even when text is unchanged and caret guards stay strict`() {
        val composing = TextFieldValue("你好", selection = TextRange(2), composition = TextRange(0, 2))
        val committed = TextFieldValue("你好", selection = TextRange(2), composition = null)

        // While composing: blocked and pending requests cancelled
        assertFalse(isTypingSuggestionsAllowed(composing, enabled = true, aiEnabled = true))
        assertFalse(isInlineCompletionAllowed(composing, completionEnabled = true, hasHistory = true))
        val duringCompose = evaluateTypingAssistTransition(TextFieldValue("", TextRange(0)), composing)
        assertTrue(duringCompose.isComposingNow)
        assertTrue(duringCompose.shouldCancelPending)
        assertFalse(duringCompose.shouldEvaluateTyping)

        // Composition ends with SAME text ("你好" -> "你好"): MUST detect compositionJustEnded & evaluate
        val endTransition = evaluateTypingAssistTransition(composing, committed)
        assertFalse(endTransition.textChanged)
        assertTrue(endTransition.compositionJustEnded)
        assertTrue(endTransition.shouldEvaluateTyping)
        assertTrue(isTypingSuggestionsAllowed(committed, enabled = true, aiEnabled = true))
        assertTrue(isInlineCompletionAllowed(committed, completionEnabled = true, hasHistory = true))

        // Caret in middle: inline completion blocked, typing suggestions still allowed if collapsed
        val midCaret = TextFieldValue("你好世界", selection = TextRange(2), composition = null)
        assertFalse(isInlineCompletionAllowed(midCaret, completionEnabled = true, hasHistory = true))
        assertTrue(isTypingSuggestionsAllowed(midCaret, enabled = true, aiEnabled = true))

        // Non-collapsed selection blocks both
        val rangeSelected = TextFieldValue("你好世界", selection = TextRange(0, 2), composition = null)
        assertFalse(isInlineCompletionAllowed(rangeSelected, completionEnabled = true, hasHistory = true))
        assertFalse(isTypingSuggestionsAllowed(rangeSelected, enabled = true, aiEnabled = true))
    }

    @Test
    fun `stale responses, cross-bot leakage, account switch epochs, and cursor shifts are rejected`() {
        val value = TextFieldValue("帮我分析", TextRange(4))

        assertTrue(
            shouldApplyAsyncCompletionResponse(
                requestSeq = 5L,
                currentSeq = 5L,
                targetAgentId = "bot-a",
                activeAgentId = "bot-a",
                targetEpoch = 1L,
                currentEpoch = 1L,
                targetDraft = "帮我分析",
                currentValue = value,
                isEditing = false,
                isDictating = false,
                responseText = "帮我分析"
            )
        )
        // Stale seq
        assertFalse(
            shouldApplyAsyncCompletionResponse(
                requestSeq = 4L,
                currentSeq = 5L,
                targetAgentId = "bot-a",
                activeAgentId = "bot-a",
                targetEpoch = 1L,
                currentEpoch = 1L,
                targetDraft = "帮我分析",
                currentValue = value,
                isEditing = false,
                isDictating = false,
                responseText = "帮我分析"
            )
        )
        // Cross-bot isolation
        assertFalse(
            shouldApplyAsyncTypingSuggestionsResponse(
                requestSeq = 5L,
                currentSeq = 5L,
                targetAgentId = "bot-a",
                activeAgentId = "bot-b",
                targetEpoch = 1L,
                currentEpoch = 1L,
                targetDraft = "帮我分析",
                targetTurnKey = "e1||",
                currentTurnKey = "e1||",
                currentValue = value,
                isEditing = false,
                isDictating = false,
                responseAgentId = "bot-a",
                responseDraft = "帮我分析"
            )
        )
        // Foreign agentId echoed by server
        assertFalse(
            shouldApplyAsyncTypingSuggestionsResponse(
                requestSeq = 5L,
                currentSeq = 5L,
                targetAgentId = "bot-a",
                activeAgentId = "bot-a",
                targetEpoch = 1L,
                currentEpoch = 1L,
                targetDraft = "帮我分析",
                targetTurnKey = "e1||",
                currentTurnKey = "e1||",
                currentValue = value,
                isEditing = false,
                isDictating = false,
                responseAgentId = "bot-b",
                responseDraft = "帮我分析"
            )
        )
        // Account switch epoch mismatch
        assertFalse(
            shouldApplyAsyncTypingSuggestionsResponse(
                requestSeq = 5L,
                currentSeq = 5L,
                targetAgentId = "bot-a",
                activeAgentId = "bot-a",
                targetEpoch = 1L,
                currentEpoch = 2L,
                targetDraft = "帮我分析",
                targetTurnKey = "e1||",
                currentTurnKey = "e1||",
                currentValue = value,
                isEditing = false,
                isDictating = false,
                responseAgentId = "bot-a",
                responseDraft = "帮我分析"
            )
        )
        // Turn changed or cursor moved away from end
        assertFalse(
            shouldApplyAsyncTypingSuggestionsResponse(
                requestSeq = 5L,
                currentSeq = 5L,
                targetAgentId = "bot-a",
                activeAgentId = "bot-a",
                targetEpoch = 1L,
                currentEpoch = 1L,
                targetDraft = "帮我分析",
                targetTurnKey = "e1||",
                currentTurnKey = "e2||",
                currentValue = value,
                isEditing = false,
                isDictating = false,
                responseAgentId = "bot-a",
                responseDraft = "帮我分析"
            )
        )
        assertFalse(
            shouldApplyAsyncCompletionResponse(
                requestSeq = 5L,
                currentSeq = 5L,
                targetAgentId = "bot-a",
                activeAgentId = "bot-a",
                targetEpoch = 1L,
                currentEpoch = 1L,
                targetDraft = "帮我分析",
                currentValue = TextFieldValue("帮我分析", TextRange(2)),
                isEditing = false,
                isDictating = false,
                responseText = "帮我分析"
            )
        )
    }

    @Test
    fun `cacheability rejects busy, fallback, and error responses and typing chips dedupe with busy fallback`() {
        assertFalse(isCompletionCacheable(InlineCompletionResponse(enabled = true, text = "abc", completion = "def", source = "busy")))
        assertFalse(isCompletionCacheable(InlineCompletionResponse(enabled = true, text = "abc", completion = "def", source = "model-error")))
        assertFalse(isCompletionCacheable(InlineCompletionResponse(enabled = true, text = "abc", completion = "def", source = "model-unavailable")))
        assertFalse(isCompletionCacheable(InlineCompletionResponse(enabled = true, text = "abc", completion = "", source = "model")))
        assertTrue(isCompletionCacheable(InlineCompletionResponse(enabled = true, text = "abc", completion = "def", source = "model")))
        assertTrue(isCompletionCacheable(InlineCompletionResponse(enabled = true, text = "abc", completion = "def", source = "habit")))

        assertFalse(isTypingSuggestionsCacheable(SuggestionsResponse(enabled = true, aiSuggestions = listOf("a"), source = "busy")))
        assertFalse(isTypingSuggestionsCacheable(SuggestionsResponse(enabled = true, aiSuggestions = listOf("a"), source = "fallback")))
        assertFalse(isTypingSuggestionsCacheable(SuggestionsResponse(enabled = true, aiSuggestions = emptyList(), source = "model")))
        assertTrue(isTypingSuggestionsCacheable(SuggestionsResponse(enabled = true, aiSuggestions = listOf("a"), source = "model")))

        // Diversity & deduplication filters draft, draft+inlineCompletion, assistant offers, recent sent, punctuation dupes
        val deduped = dedupeDiverseSuggestionChips(
            candidates = listOf(
                SuggestionChipItem("帮我查", SuggestionChipKind.AI),
                SuggestionChipItem("帮我查一下部署日志", SuggestionChipKind.AI), // duplicates draft + inlineCompletion
                SuggestionChipItem("我可以帮你查看日志", SuggestionChipKind.AI), // assistant offer
                SuggestionChipItem("帮我查一下最近报错", SuggestionChipKind.AI),
                SuggestionChipItem("帮我查一下最近报错。", SuggestionChipKind.AI), // punctuation dupe
                SuggestionChipItem("帮我查一下最近报错！", SuggestionChipKind.LOCAL_MATCH), // cross-kind dupe
                SuggestionChipItem("帮我查下依赖变更", SuggestionChipKind.AI)
            ),
            draft = "帮我查",
            inlineCompletion = "一下部署日志",
            recentSentTexts = setOf("已经发过的消息"),
            removedTexts = emptySet()
        )
        assertEquals(listOf("帮我查一下最近报错", "帮我查下依赖变更"), deduped.map { it.text })

        // Decoupled concurrent AI candidates stay visible while Bot runs main command (`isRunning = true`)
        val concurrentRunningAi = buildTypingSuggestionChips(
            draft = "r2免费额度",
            suggestionSettings = SuggestionSettings(enabled = true, aiEnabled = true, localCompletionEnabled = true, learningEnabled = true),
            typingResponse = SuggestionsResponse(
                enabled = true,
                aiSuggestions = listOf("查询 Cloudflare R2 免费存储额度", "对比 R2 与 S3 流量计费"),
                source = "model",
                draft = "r2免费额度"
            ),
            fallbackSuggestions = null,
            effectiveQuickPhrases = listOf("总结当前状态"),
            isRunning = true,
            inlineCompletion = "",
            recentSentTexts = emptySet(),
            removedSuggestionTexts = emptySet()
        )
        assertEquals(
            listOf("查询 Cloudflare R2 免费存储额度", "对比 R2 与 S3 流量计费"),
            concurrentRunningAi.map { it.text }
        )
        assertTrue(concurrentRunningAi.all { it.kind == SuggestionChipKind.AI })

        // Genuine Host saturation (source="busy"/"saturated") falls back cleanly to local phrase/habit matches
        val busyFallback = buildTypingSuggestionChips(
            draft = "总结",
            suggestionSettings = SuggestionSettings(enabled = true, aiEnabled = true, localCompletionEnabled = true, learningEnabled = true),
            typingResponse = SuggestionsResponse(
                enabled = true,
                aiSuggestions = listOf("不应出现的旧AI"),
                source = "saturated"
            ),
            fallbackSuggestions = SuggestionsResponse(
                enabled = true,
                completionCandidates = listOf("总结本周进展", "排查接口超时"),
                frequentSuggestions = listOf("总结一下核心改动")
            ),
            effectiveQuickPhrases = listOf("总结当前状态"),
            isRunning = true,
            inlineCompletion = "",
            recentSentTexts = emptySet(),
            removedSuggestionTexts = emptySet()
        )
        assertEquals(
            listOf("总结当前状态", "总结本周进展", "总结一下核心改动"),
            busyFallback.map { it.text }
        )
        assertTrue(busyFallback.none { it.kind == SuggestionChipKind.AI })
    }

    @Test
    fun `stable visible context snapshot ignores streaming deltas and tool calls to prevent request storms`() {
        val settledUser = TranscriptEntry(kind = "message", id = "u-1", role = "user", content = "迁移静态资源", timestampMs = 1000L)
        val settledBot = TranscriptEntry(kind = "message", id = "a-1", role = "assistant", content = "好的，我先检查当前环境。", timestampMs = 1200L)
        val toolCall = TranscriptEntry(kind = "tool-call", id = "tc-1", content = "box_exec", timestampMs = 1500L)
        val streamingDelta1 = TranscriptEntry(kind = "message", id = "a-2", role = "assistant", content = "正在执行", isStreaming = true, timestampMs = 1600L)
        val streamingDelta2 = TranscriptEntry(kind = "message", id = "a-2", role = "assistant", content = "正在执行第 2 步命令...", isStreaming = true, timestampMs = 1700L)
        val branched = TranscriptEntry(kind = "message", id = "a-old", role = "assistant", content = "旧分支", branched = true, timestampMs = 900L)

        val entriesAtStart = listOf(branched, settledUser, settledBot, toolCall, streamingDelta1)
        val entriesDuringStream = listOf(branched, settledUser, settledBot, toolCall, streamingDelta2)

        assertEquals(listOf("u-1", "a-1"), extractStableVisibleContextEntries(entriesDuringStream).map { it.id })
        assertEquals("a-1", resolveStableLastDialogueEntryId(entriesDuringStream))

        val key1 = buildStableTypingTurnKey(entriesAtStart, null, null)
        val key2 = buildStableTypingTurnKey(entriesDuringStream, null, null)
        assertEquals(key1, key2)

        // Settling a new reply changes the stable turn key once
        val settledReply = streamingDelta2.copy(isStreaming = false)
        val key3 = buildStableTypingTurnKey(listOf(settledUser, settledBot, toolCall, settledReply), null, null)
        assertTrue(key3 != key2)

        // Settle refresh avoids redundant refetch if AI candidates already loaded, but upgrades saturated/busy responses
        assertFalse(shouldRefreshTypingOnSettle(SuggestionsResponse(source = "model", aiSuggestions = listOf("查R2免费额度")), isInlineCompletionEmpty = true))
        assertTrue(shouldRefreshTypingOnSettle(SuggestionsResponse(source = "busy"), isInlineCompletionEmpty = true))
        assertTrue(shouldRefreshTypingOnSettle(SuggestionsResponse(source = "saturated"), isInlineCompletionEmpty = true))
        assertTrue(shouldRefreshTypingOnSettle(null, isInlineCompletionEmpty = true))
    }

    @Test
    fun `HostApiService sends draft to suggestions endpoint, handles completion, and cancels in-flight HTTP calls`() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            val context = ApplicationProvider.getApplicationContext<Context>()
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient.Builder()
                    .connectTimeout(2, TimeUnit.SECONDS)
                    .readTimeout(2, TimeUnit.SECONDS)
                    .build(),
                gatewayUrlProvider = { server.url("/").toString().trimEnd('/') },
                tokenProvider = { "test-token" }
            )

            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setBody(
                        """
                        {
                          "enabled": true,
                          "aiEnabled": true,
                          "completionEnabled": true,
                          "quickPhrases": [],
                          "aiSuggestions": ["查看错误日志", "对比上个版本变更"],
                          "frequentSuggestions": [],
                          "completionCandidates": [],
                          "suggestions": ["查看错误日志", "对比上个版本变更"],
                          "items": [
                            {"type": "ai", "text": "查看错误日志"},
                            {"type": "ai", "text": "对比上个版本变更"}
                          ],
                          "source": "model",
                          "cached": false,
                          "lang": "zh",
                          "agentId": "bot-1",
                          "requestId": "req-1",
                          "historyId": "hist-1",
                          "draft": "帮我排查"
                        }
                        """.trimIndent()
                    )
            )
            val typingRes = api.fetchTypingSuggestions(
                agentId = "bot-1",
                draft = "帮我排查",
                lastEntryId = "e-99",
                locale = "zh"
            )
            val req1 = server.takeRequest()
            assertEquals("/local/suggestions", req1.path)
            val body1 = req1.body.readUtf8()
            assertTrue(body1.contains("\"draft\":\"帮我排查\""))
            assertTrue(body1.contains("\"lastEntryId\":\"e-99\""))
            assertEquals("model", typingRes.source)
            assertEquals(listOf("查看错误日志", "对比上个版本变更"), typingRes.aiSuggestions)

            // Delayed response cancelled when coroutine is cancelled
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeadersDelay(1500, TimeUnit.MILLISECONDS)
                    .setBody("""{"enabled":true,"text":"abc","completion":"def","source":"model","cached":false}""")
            )
            val job = async {
                api.fetchInlineCompletion("bot-1", "abc", "en")
            }
            delay(60L)
            job.cancel()
            val cancelled = runCatching { job.await() }.exceptionOrNull()
            assertTrue(cancelled is CancellationException)
        } finally {
            server.shutdown()
        }
    }
}
