package dev.rokbot.app

import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.ChatReadStateStore
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.repo.HomeGroupKey
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.ActivePluginDeepLinkRule
import dev.rokbot.app.ui.chat.AgentMentionLookup
import dev.rokbot.app.ui.chat.ChatScrollSignal
import dev.rokbot.app.ui.chat.CodeHighlighter
import dev.rokbot.app.ui.chat.ROK_LINK_TAP_TAG
import dev.rokbot.app.ui.chat.RokBotMarkdownParser
import dev.rokbot.app.ui.chat.applyLinkLift
import dev.rokbot.app.ui.chat.awaitChatScrollSettled
import dev.rokbot.app.ui.chat.buildLinkFaviconTarget
import dev.rokbot.app.ui.chat.buildRichInlineCacheKey
import dev.rokbot.app.ui.chat.buildUnreadRestoreSignature
import dev.rokbot.app.ui.chat.computeMentionLookupDigest
import dev.rokbot.app.ui.chat.computePluginRulesDigest
import dev.rokbot.app.ui.chat.fastStringFingerprint
import dev.rokbot.app.ui.chat.getOrBuildCachedRichInline
import dev.rokbot.app.ui.chat.peekCachedImageAspectRatio
import dev.rokbot.app.ui.chat.prewarmRichInlineParagraphs
import dev.rokbot.app.ui.chat.putCachedImageAspectRatio
import dev.rokbot.app.ui.chat.resolveLazyEntryIndex
import dev.rokbot.app.ui.chat.richInlineAnnotatedCache
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.theme.SandChatType
import dev.rokbot.app.ui.theme.SandDarkColors
import dev.rokbot.app.ui.theme.SandLightColors
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class ChatScrollPerfCachesTest {

    @Test
    fun codeHighlighterReusesCachedAnnotatedString() {
        val code = "fun greet(name: String) = \"Hello, \$name\""
        val first = CodeHighlighter.highlight(code, "kotlin", isDark = true)
        val second = CodeHighlighter.highlight(code, "kotlin", isDark = true)
        assertSame(first, second)
        assertEquals(code, second.text)
    }

    @Test
    fun markdownParserReusesCachedBlocksAndProseElements() {
        val md = "# Heading\n\nSome **bold** text.\n\n- item 1\n- item 2"
        val blocks1 = RokBotMarkdownParser.parseBlocks(md)
        val blocks2 = RokBotMarkdownParser.parseBlocks(md)
        assertSame(blocks1, blocks2)

        val prose1 = RokBotMarkdownParser.parseProseElements(md)
        val prose2 = RokBotMarkdownParser.parseProseElements(md)
        assertSame(prose1, prose2)
    }

    @Test
    fun richInlineCacheCoversLinksPluginRoutesMentionsWithNoClosureLeak() {
        val rules = listOf(
            ActivePluginDeepLinkRule(
                pluginId = "agy-remote",
                pathPrefix = "/plugins/agy-remote",
                titleZh = "反重力远程",
                titleEn = "Antigravity Remote",
                icon = "monitor",
                openMode = "workbench",
                workbenchTabId = "agy-remote"
            )
        )
        val lookup = AgentMentionLookup.fromAgents(
            listOf(AgentSummary(id = "peer-1", name = "CodeReviewer"))
        )
        val raw = "See [Compose](https://developer.android.com/compose), https://github.com/androidx/androidx, `/plugins/agy-remote/c/abc123`, and @CodeReviewer"
        val first = getOrBuildCachedRichInline(
            raw = raw,
            textColor = Color.Black,
            linkColor = Color.Black,
            inlineCodeSize = 14.sp,
            mentionLookup = lookup,
            isDark = false,
            isUserBubble = false,
            includeFavicons = true,
            activePluginDeepLinks = rules,
            isZh = true,
            needsMentionLookup = true,
            needsPluginRules = true
        )
        val second = getOrBuildCachedRichInline(
            raw = raw,
            textColor = Color.Black,
            linkColor = Color.Black,
            inlineCodeSize = 14.sp,
            mentionLookup = lookup,
            isDark = false,
            isUserBubble = false,
            includeFavicons = true,
            activePluginDeepLinks = rules,
            isZh = true,
            needsMentionLookup = true,
            needsPluginRules = true
        )
        assertSame(first, second)
        assertTrue(first.favicons.size >= 3)
        assertEquals(1, first.mentions.size)
        assertTrue("Expected hasTapLinks == true for rich inline cache", first.hasTapLinks)
        assertTrue("Expected hasLinkMeta == true for rich inline cache", first.hasLinkMeta)
        val linkAnnotations = first.annotated.getLinkAnnotations(0, first.annotated.length)
        assertTrue("Expected zero LinkAnnotations so BasicText bypasses TextLinkScope", linkAnnotations.isEmpty())
        val tapAnnotations = first.annotated.getStringAnnotations(ROK_LINK_TAP_TAG, 0, first.annotated.length)
        assertTrue("Expected ROK_LINK_TAP_TAG annotations for web/plugin links and @mentions", tapAnnotations.size >= 4)
        assertTrue(tapAnnotations.any { it.item == "https://developer.android.com/compose" })
        assertTrue(tapAnnotations.any { it.item == "https://github.com/androidx/androidx" })
        assertTrue(tapAnnotations.any { it.item == "/plugins/agy-remote/c/abc123" })
        assertTrue(tapAnnotations.any { it.item.startsWith("rokbot-bot-chip://") })
    }

    @Test
    fun buildLinkFaviconTargetPreParsesOriginHostAndFileLink() {
        val web = buildLinkFaviconTarget("f1", "https://www.github.com/androidx/androidx?tab=readme")
        assertEquals("https://www.github.com", web.origin)
        assertEquals("github.com", web.host)
        assertEquals(false, web.isFileLink)

        val file = buildLinkFaviconTarget("f2", "https://cdn.example.com/assets/report.pdf")
        assertTrue(file.isFileLink)
        assertEquals("report.pdf", file.fileName)
        assertEquals("", file.origin)

        val rules = listOf(
            ActivePluginDeepLinkRule(
                pluginId = "agy-remote",
                pathPrefix = "/plugins/agy-remote",
                titleZh = "反重力远程",
                titleEn = "Antigravity Remote",
                icon = "monitor",
                openMode = "workbench",
                workbenchTabId = "agy-remote"
            )
        )
        val plugin = buildLinkFaviconTarget("f3", "/plugins/agy-remote/c/xyz", rules)
        assertTrue(plugin.isInApp)
        assertEquals("monitor", plugin.matchedPluginIconName)
        assertEquals("", plugin.origin)
    }

    @Test
    fun prewarmRichInlineParagraphsHitsExactRenderCacheKeys() {
        synchronized(richInlineAnnotatedCache) { richInlineAnnotatedCache.evictAll() }
        val rules = listOf(
            ActivePluginDeepLinkRule(
                pluginId = "agy-remote",
                pathPrefix = "/plugins/agy-remote",
                titleZh = "反重力远程",
                titleEn = "Antigravity Remote",
                icon = "monitor",
                openMode = "workbench",
                workbenchTabId = "agy-remote"
            )
        )
        val lookup = AgentMentionLookup.fromAgents(
            listOf(
                AgentSummary(id = "bot-nova", name = "Nova", avatarColor = "#34A885"),
                AgentSummary(id = "bot-atlas", name = "Atlas", avatarColor = "#2A6CF0")
            )
        )
        val md = buildString {
            appendLine("## 标题 @Nova")
            appendLine("正文包含 [文档](https://developer.android.com/compose) 和 `/plugins/agy-remote/c/123` 以及 `code`。")
            appendLine()
            appendLine("| 列1 | 列2 |")
            appendLine("| --- | --- |")
            appendLine("| @Atlas | 值 |")
        }
        prewarmRichInlineParagraphs(
            rawMarkdown = md,
            isDark = false,
            isZh = true,
            isUserBubble = false,
            mentionLookup = lookup,
            activePluginDeepLinks = rules
        )
        val bodyKey = buildRichInlineCacheKey(
            raw = "正文包含 [文档](https://developer.android.com/compose) 和 `/plugins/agy-remote/c/123` 以及 `code`。",
            isDark = false,
            isUserBubble = false,
            textColorBits = SandLightColors.textPrimary.value,
            inlineCodeSizeBits = (SandChatType.body(SandLightColors.textPrimary).fontSize.value * 0.93f).sp.value,
            includeFavicons = true,
            isZh = true,
            mentionLookupDigest = computeMentionLookupDigest(lookup),
            pluginRulesDigest = computePluginRulesDigest(rules)
        )
        val bodyHit = synchronized(richInlineAnnotatedCache) { richInlineAnnotatedCache.get(bodyKey) }
        assertNotNull("Expected assistant body line to be prewarmed under exact render key", bodyHit)

        val headingKey = buildRichInlineCacheKey(
            raw = "标题 @Nova",
            isDark = false,
            isUserBubble = false,
            textColorBits = SandLightColors.textPrimary.value,
            inlineCodeSizeBits = (SandChatType.h1ToH3(SandLightColors.textPrimary).fontSize.value * 0.93f).sp.value,
            includeFavicons = true,
            isZh = true,
            mentionLookupDigest = computeMentionLookupDigest(lookup),
            pluginRulesDigest = 0
        )
        assertNotNull("Expected heading line to be prewarmed under exact render key",
            synchronized(richInlineAnnotatedCache) { richInlineAnnotatedCache.get(headingKey) }
        )

        val tableCellKey = buildRichInlineCacheKey(
            raw = "@Atlas",
            isDark = false,
            isUserBubble = false,
            textColorBits = SandLightColors.textPrimary.value,
            inlineCodeSizeBits = (14f * 0.93f).sp.value,
            includeFavicons = true,
            isZh = true,
            mentionLookupDigest = computeMentionLookupDigest(lookup),
            pluginRulesDigest = 0
        )
        assertNotNull("Expected table cell to be prewarmed under exact render key",
            synchronized(richInlineAnnotatedCache) { richInlineAnnotatedCache.get(tableCellKey) }
        )

        val userRaw = "请 @Nova 查看 https://github.com/androidx/androidx"
        prewarmRichInlineParagraphs(
            rawMarkdown = userRaw,
            isDark = true,
            isZh = true,
            isUserBubble = true,
            mentionLookup = lookup,
            activePluginDeepLinks = rules
        )
        val userKey = buildRichInlineCacheKey(
            raw = userRaw,
            isDark = true,
            isUserBubble = true,
            textColorBits = SandDarkColors.userBubbleText.value,
            inlineCodeSizeBits = (SandChatType.body(SandDarkColors.userBubbleText).fontSize.value * 0.93f).sp.value,
            includeFavicons = true,
            isZh = true,
            mentionLookupDigest = computeMentionLookupDigest(lookup),
            pluginRulesDigest = 0
        )
        assertNotNull("Expected user bubble to be prewarmed under exact render key",
            synchronized(richInlineAnnotatedCache) { richInlineAnnotatedCache.get(userKey) }
        )
    }

    @Test
    fun mentionLookupDigestIsCachedAndMatchesFallback() {
        val lookup = AgentMentionLookup.fromAgents(
            listOf(
                AgentSummary(id = "a1", name = "Alpha", avatarColor = "#1084FE"),
                AgentSummary(id = "a2", name = "Beta", avatarColor = "#9159FE")
            )
        )
        val uncached = lookup.copy(mentionDigest = 0)
        assertNotEquals(0, lookup.mentionDigest)
        assertEquals(computeMentionLookupDigest(uncached), computeMentionLookupDigest(lookup))
    }

    @Test
    fun aspectRatioAndLinkLiftCachesAndSquircleLutWork() {
        val key = "host-a|agent-1|/img/test.png"
        putCachedImageAspectRatio(key, Float.NaN)
        assertNull(peekCachedImageAspectRatio(key))
        putCachedImageAspectRatio(key, 1.5f)
        assertEquals(1.5f, peekCachedImageAspectRatio(key) ?: 0f, 0.0001f)

        val msg = "See details https://example.com/page"
        val lift1 = applyLinkLift(msg, isStreaming = false)
        val lift2 = applyLinkLift(msg, isStreaming = false)
        assertSame(lift1, lift2)

        val outline = SquircleShape(20.dp).createOutline(
            size = Size(200f, 120f),
            layoutDirection = LayoutDirection.Ltr,
            density = Density(2f)
        )
        assertTrue(outline is Outline.Generic)
        val bounds = (outline as Outline.Generic).path.getBounds()
        assertEquals(200f, bounds.width, 1f)
        assertEquals(120f, bounds.height, 1f)
    }

    @Test
    fun lazyJumpIndexOffsetAndUnreadSignatureAreStable() {
        assertEquals(1, resolveLazyEntryIndex(0))
        assertEquals(6, resolveLazyEntryIndex(5))
        assertNull(buildUnreadRestoreSignature("e1", 1234L, lazyDividerIdx = 0))
        val sig1 = buildUnreadRestoreSignature("e1", 1234L, lazyDividerIdx = 4)
        val sig2 = buildUnreadRestoreSignature("e1", 1234L, lazyDividerIdx = 9)
        assertEquals(sig1, sig2)
    }

    @Test
    fun fastStringFingerprintDistinguishesHeadMidTailAndLength() {
        val base = "data:image/png;base64," + "A".repeat(4000)
        assertEquals(fastStringFingerprint(base), fastStringFingerprint(base))
        assertNotEquals(fastStringFingerprint(base), fastStringFingerprint(base + "A"))
        assertNotEquals(
            fastStringFingerprint(base),
            fastStringFingerprint("B" + base.drop(1))
        )
        assertNotEquals(
            fastStringFingerprint(base),
            fastStringFingerprint(base.dropLast(1) + "B")
        )
        val midMutated = base.substring(0, 2000) + "B" + base.substring(2001)
        assertNotEquals(fastStringFingerprint(base), fastStringFingerprint(midMutated))
    }

    @Test
    fun awaitChatScrollSettledSuspendsAndRestartsWhenScrollingResumes() = runBlocking {
        val signal = ChatScrollSignal(initialScrolling = false)
        // Idle + settleMs == 0 returns immediately
        awaitChatScrollSettled(signal, settleMs = 0L)

        signal.setScrolling(true)
        var finished = false
        val waiter = async {
            awaitChatScrollSettled(signal, settleMs = 60L)
            finished = true
        }
        delay(30L)
        assertTrue("Waiter must remain suspended while scrolling", !finished)
        signal.setScrolling(false)
        delay(25L)
        // Resume scrolling before settle window elapses -> must restart wait
        signal.setScrolling(true)
        delay(50L)
        assertTrue("Waiter must restart settle window if scrolling resumes", !finished)
        signal.setScrolling(false)
        waiter.await()
        assertTrue(finished)
    }

    @Test
    fun prewarmRichInlineParagraphsWarmsCodeBlocksAndHonorsUserTextColorOverride() {
        synchronized(richInlineAnnotatedCache) { richInlineAnnotatedCache.evictAll() }
        val snippet = "val answer = 42"
        val md = "```kotlin\n$snippet\n```"
        prewarmRichInlineParagraphs(rawMarkdown = md, isDark = false)
        val warmed = CodeHighlighter.highlight(snippet, "kotlin", isDark = false)
        val second = CodeHighlighter.highlight(snippet, "kotlin", isDark = false)
        assertSame(warmed, second)

        val userColor = Color(0xFF123456)
        prewarmRichInlineParagraphs(
            rawMarkdown = "hello **user**",
            isDark = false,
            isUserBubble = true,
            userTextColorOverride = userColor
        )
        val key = buildRichInlineCacheKey(
            raw = "hello **user**",
            isDark = false,
            isUserBubble = true,
            textColorBits = userColor.value,
            inlineCodeSizeBits = (SandChatType.body(userColor).fontSize.value * 0.93f).sp.value,
            includeFavicons = true,
            isZh = true,
            mentionLookupDigest = 0,
            pluginRulesDigest = 0
        )
        val cached = synchronized(richInlineAnnotatedCache) { richInlineAnnotatedCache.get(key) }
        assertNotNull("Expected userTextColorOverride key to be prewarmed", cached)
    }

    @Test
    fun chatReadStateStoreSkipsNoOpUpdateAndSupportsBatch() {
        val ctx = ApplicationProvider.getApplicationContext<android.content.Context>()
        val hostId = "test-host-perf"
        ChatReadStateStore.remove(ctx, hostId, "a1")
        ChatReadStateStore.remove(ctx, hostId, "a2")

        val initial = ChatReadStateStore.update(ctx, hostId, "a1") {
            it.copy(lastReadEntryId = "m1", scrollItemIndex = 1)
        }
        val unchanged = ChatReadStateStore.update(ctx, hostId, "a1") { it }
        assertEquals(initial.updatedAtMs, unchanged.updatedAtMs)
        assertEquals("m1", unchanged.lastReadEntryId)

        val changedCount = ChatReadStateStore.updateBatch(ctx, hostId, listOf("a1", "a2")) { id, prev ->
            if (id == "a1") prev else prev.copy(lastReadEntryId = "m2", scrollItemIndex = 2)
        }
        assertEquals(1, changedCount)
        assertEquals("m2", ChatReadStateStore.get(ctx, hostId, "a2")?.lastReadEntryId)
    }

    @Test
    fun transcriptNormalizerParseRichPreviewAndSquircleOutlineAreCached() {
        val agent = AgentSummary(
            id = "bot-preview-cache",
            name = "PreviewBot",
            lastMessagePreview = "**Bold** `code` and [link](https://example.com)"
        )
        val first = TranscriptNormalizer.parseRichPreview(agent, HomeGroupKey.READ, listOf(agent), isZh = true)
        val second = TranscriptNormalizer.parseRichPreview(agent, HomeGroupKey.READ, listOf(agent), isZh = true)
        assertSame(first, second)

        val shape = SquircleShape(16.dp)
        val density = Density(2f)
        val o1 = shape.createOutline(Size(120f, 120f), LayoutDirection.Ltr, density)
        val o2 = shape.createOutline(Size(120f, 120f), LayoutDirection.Ltr, density)
        assertSame(o1, o2)
    }
}
