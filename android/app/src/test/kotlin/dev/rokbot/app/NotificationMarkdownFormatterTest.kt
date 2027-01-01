package dev.rokbot.app

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.graphics.Typeface
import android.text.Spanned
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.util.NotificationMarkdownFormatter
import dev.rokbot.nativeapp.NotificationService
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NotificationMarkdownFormatterTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    private fun spansOfStyle(spanned: Spanned, style: Int): List<String> =
        spanned.getSpans(0, spanned.length, StyleSpan::class.java)
            .filter { it.style == style }
            .map { spanned.subSequence(spanned.getSpanStart(it), spanned.getSpanEnd(it)).toString() }

    private fun monospaceSpans(spanned: Spanned): List<String> =
        spanned.getSpans(0, spanned.length, TypefaceSpan::class.java)
            .filter { it.family == "monospace" }
            .map { spanned.subSequence(spanned.getSpanStart(it), spanned.getSpanEnd(it)).toString() }

    private fun strikeSpans(spanned: Spanned): List<String> =
        spanned.getSpans(0, spanned.length, StrikethroughSpan::class.java)
            .map { spanned.subSequence(spanned.getSpanStart(it), spanned.getSpanEnd(it)).toString() }

    @Test
    fun formatExpanded_rendersInlineAndBlockMarkdownWithParcelableSpans() {
        val raw = """
            ### 部署报告
            - **状态**：*全部通过*，`v2.4.1` ~~旧版~~
            - 查看 [构建日志](https://example.com/build/123)
            ```kotlin
            val ok = true
            ```
        """.trimIndent()

        val expanded = NotificationMarkdownFormatter.formatExpanded(raw)
        val text = expanded.toString()

        assertFalse(text.contains("**"))
        assertFalse(text.contains("`"))
        assertFalse(text.contains("###"))
        assertFalse(text.contains("https://example.com"))
        assertEquals(
            "部署报告\n• 状态：全部通过，v2.4.1 旧版\n• 查看 构建日志\nval ok = true",
            text
        )

        val spanned = expanded as Spanned
        val bolds = spansOfStyle(spanned, Typeface.BOLD)
        assertTrue(bolds.contains("部署报告"))
        assertTrue(bolds.contains("状态"))
        assertEquals(listOf("全部通过"), spansOfStyle(spanned, Typeface.ITALIC))
        assertEquals(listOf("v2.4.1", "val ok = true"), monospaceSpans(spanned))
        assertEquals(listOf("旧版"), strikeSpans(spanned))
    }

    @Test
    fun formatCollapsed_flattensNewlinesWhilePreservingSpans() {
        val raw = "## **发布完成**\n- 请检查 `MIMO_TOKEN` 和 *细节* [详情](https://ex.com)"
        val collapsed = NotificationMarkdownFormatter.formatCollapsed(raw)
        val text = collapsed.toString()

        assertFalse(text.contains("\n"))
        assertFalse(text.contains("**"))
        assertFalse(text.contains("`"))
        assertEquals("发布完成 • 请检查 MIMO_TOKEN 和 细节 详情", text)

        val spanned = collapsed as Spanned
        assertTrue(spansOfStyle(spanned, Typeface.BOLD).contains("发布完成"))
        assertEquals(listOf("细节"), spansOfStyle(spanned, Typeface.ITALIC))
        assertEquals(listOf("MIMO_TOKEN"), monospaceSpans(spanned))
    }

    @Test
    fun handlesIntrawordUnderscoresArithmeticAnd200CharTruncatedMarkers() {
        val intraword = NotificationMarkdownFormatter.formatCollapsed("MIMO_TOKEN a__b__c 2 * 3 = 6 中文_foo_中文 __强调__ _斜体_")
        assertEquals("MIMO_TOKEN a__b__c 2 * 3 = 6 中文_foo_中文 强调 斜体", intraword.toString())
        val intrawordSpanned = intraword as Spanned
        assertEquals(listOf("强调"), spansOfStyle(intrawordSpanned, Typeface.BOLD))
        assertEquals(listOf("斜体"), spansOfStyle(intrawordSpanned, Typeface.ITALIC))

        val truncatedBold = NotificationMarkdownFormatter.formatCollapsed("<think>secret</think>任务完成：**正在同步生产节点")
        assertEquals("任务完成：正在同步生产节点", truncatedBold.toString())
        assertTrue(spansOfStyle(truncatedBold as Spanned, Typeface.BOLD).contains("正在同步生产节点"))

        val truncatedFence = NotificationMarkdownFormatter.formatExpanded("代码：\n```ts\nconst ready = true")
        assertEquals("代码：\nconst ready = true", truncatedFence.toString())
        assertEquals(listOf("const ready = true"), monospaceSpans(truncatedFence as Spanned))

        val truncatedLink = NotificationMarkdownFormatter.formatCollapsed("请查看 [完整报告](https://example.com/very/long/path")
        assertEquals("请查看 完整报告", truncatedLink.toString())

        val danglingTrailing = NotificationMarkdownFormatter.formatCollapsed("检查已完成 **")
        assertEquals("检查已完成", danglingTrailing.toString())

        assertEquals("[image]", NotificationMarkdownFormatter.formatCollapsed("[image]").toString())
    }

    @Test
    fun showNotification_appliesFormattedSpannedTextWithoutBreakingChannelTitleOrIntent() {
        val nm = context.getSystemService(NotificationManager::class.java)
        assertNotNull(nm)
        NotificationService.createChannels(context)

        val item = JSONObject()
            .put("agentId", "bot-md")
            .put("title", "Deploy Bot")
            .put("type", "reply")
            .put("deepLink", "rokbot-local://agent/bot-md")
            .put("body", "### **构建成功**\n- 环境：`prod`\n- 查看 [日志](https://example.com/logs)")

        NotificationService.showNotification(context, item)

        val posted = shadowOf(nm).allNotifications.lastOrNull()
        assertNotNull(posted)
        posted!!
        assertEquals("Deploy Bot", posted.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
        assertNotNull(posted.contentIntent)
        assertTrue(posted.channelId.startsWith("messages_"))

        val collapsedExtra = posted.extras.getCharSequence(Notification.EXTRA_TEXT)
        val bigTextExtra = posted.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)
        assertNotNull(collapsedExtra)
        assertNotNull(bigTextExtra)

        val collapsedStr = collapsedExtra.toString()
        val bigStr = bigTextExtra.toString()
        assertFalse(collapsedStr.contains("**"))
        assertFalse(collapsedStr.contains("`"))
        assertFalse(bigStr.contains("**"))
        assertFalse(bigStr.contains("`"))
        assertFalse(bigStr.contains("https://example.com"))
        assertTrue(bigStr.contains("\n• 环境：prod"))

        val bigSpanned = bigTextExtra as Spanned
        assertTrue(spansOfStyle(bigSpanned, Typeface.BOLD).contains("构建成功"))
        assertEquals(listOf("prod"), monospaceSpans(bigSpanned))
    }
}
