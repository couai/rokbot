package dev.rokbot.app

import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.computeUnreadDividerScrollOffset
import dev.rokbot.app.ui.chat.extractExternalUrls
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class R36ChatPolishAndOldHostTest {

    @Test
    fun unreadDividerOffsetLiftsIntoUpperMiddleViewport() {
        val offset = computeUnreadDividerScrollOffset(viewportHeightPx = 1000, fallbackViewportHeightPx = 800)
        assertEquals(-640, offset)

        val fallback = computeUnreadDividerScrollOffset(viewportHeightPx = 0, fallbackViewportHeightPx = 900)
        assertEquals(-576, fallback)

        val insetAware = computeUnreadDividerScrollOffset(
            viewportHeightPx = 1000,
            fallbackViewportHeightPx = 800,
            topInsetPx = 120,
            bottomInsetPx = 130
        )
        assertEquals(-540, insetAware)

        assertEquals(0, computeUnreadDividerScrollOffset(viewportHeightPx = 0, fallbackViewportHeightPx = 0))
    }

    @Test
    fun extractExternalUrlsSkipsInlineLinksAndAcceptsStandaloneLinks() {
        // Exact user screenshot case: inline markdown links inside prose must produce ZERO preview cards
        val inlineProse = "审核那边过了四天了，应该出结果了：去[公众号后台](https://mp.weixin.qq.com)、[微信支付商户平台](https://pay.weixin.qq.com)、[腾讯云短信控制台](https://console.cloud.tencent.com)看一眼，哪项过了告诉我。"
        assertTrue(extractExternalUrls(inlineProse).isEmpty())

        // Bare URL buried inside a sentence must also be skipped
        val bareInline = "你可以打开 https://example.com/docs 看看文档"
        assertTrue(extractExternalUrls(bareInline).isEmpty())

        // Standalone URL line is extracted
        val standalone = "参考链接：\nhttps://github.com/openai/openai-node"
        assertEquals(listOf("https://github.com/openai/openai-node"), extractExternalUrls(standalone))

        // Angle-bracket standalone autolink
        assertEquals(listOf("https://example.org/article"), extractExternalUrls("<https://example.org/article>"))

        // Self-labeled markdown link on its own line
        assertEquals(
            listOf("https://example.org/post"),
            extractExternalUrls("[https://example.org/post](https://example.org/post)")
        )

        // Lone single markdown link message
        assertEquals(
            listOf("https://mp.weixin.qq.com/"),
            extractExternalUrls("[公众号后台](https://mp.weixin.qq.com/)")
        )

        // Fenced code blocks ignored
        val fenced = "```\nhttps://example.com/in-code\n```"
        assertTrue(extractExternalUrls(fenced).isEmpty())
    }

    @Test
    fun decodeTranscriptWindowLenientHandlesOldHostAndLocalLlmShapes() {
        val raw = """
            {
              "messages": [
                {
                  "id": "m1",
                  "kind": "message",
                  "role": "assistant",
                  "seq": 10.0,
                  "content": [{"type": "text", "text": "本地大模型回复第一段"}, {"type": "text", "text": "第二段"}],
                  "author": "local-qwen",
                  "toAgent": "user",
                  "feedback": {"vote": "up"},
                  "createdAt": "2026-12-21T04:00:00Z"
                },
                {
                  "id": "m2",
                  "kind": "turn-ended",
                  "seq": 11,
                  "status": "error",
                  "error": {"message": "Ollama timeout"}
                },
                {
                  "id": "m3",
                  "kind": "local-model-reply",
                  "role": "assistant",
                  "seq": 12,
                  "text": "来自自定义 kind 的回复"
                }
              ],
              "nextBeforeSeq": "9",
              "threadCounts": {"m1": 2}
            }
        """.trimIndent()

        val window = HostEventDecoder.decodeTranscriptWindowLenient(raw)
        assertEquals(3, window.entries.size)
        assertEquals(9L, window.nextBeforeSeq)
        assertEquals(2, window.threadCounts["m1"])
        assertEquals("本地大模型回复第一段\n第二段", window.entries[0].content)
        assertEquals("up", window.entries[0].feedback)
        assertEquals("Ollama timeout", window.entries[1].error)

        val normalized = TranscriptNormalizer.normalizeTranscript(window.entries, threadCounts = window.threadCounts)
        assertEquals(3, normalized.size)
        val firstBubble = normalized[0] as NormalizedChatItem.MessageBubble
        assertEquals("本地大模型回复第一段\n第二段", firstBubble.content)
        assertEquals(2, firstBubble.replyCount)
        val errChip = normalized[1] as NormalizedChatItem.TurnErrorChip
        assertEquals("Ollama timeout", errChip.errorText)
        val customBubble = normalized[2] as NormalizedChatItem.MessageBubble
        assertEquals("来自自定义 kind 的回复", customBubble.content)
    }
}
