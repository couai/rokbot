package dev.rokbot.app

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.InstalledPluginRecord
import dev.rokbot.app.data.model.PluginI18nText
import dev.rokbot.app.data.model.PluginRuntimeDeepLink
import dev.rokbot.app.data.model.PluginRuntimeResponse
import dev.rokbot.app.data.model.PluginRuntimeWorkbenchTab
import dev.rokbot.app.ui.chat.ChatLinkRoute
import dev.rokbot.app.ui.chat.MD_LINK_REGEX
import dev.rokbot.app.ui.chat.buildActivePluginDeepLinkRules
import dev.rokbot.app.ui.chat.buildInlineAnnotatedString
import dev.rokbot.app.ui.chat.buildPluginPanelUrl
import dev.rokbot.app.ui.chat.classifyChatLinkRoute
import dev.rokbot.app.ui.chat.extractDeepAndWebUrls
import dev.rokbot.app.ui.chat.isHostRelativeUrl
import dev.rokbot.app.ui.chat.isInAppDeepLinkUrl
import dev.rokbot.app.ui.chat.isPluginScopedUrl
import dev.rokbot.app.ui.chat.parsePluginLinkTarget
import dev.rokbot.app.ui.chat.resolveActivePluginDeepLink
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RelativePluginLinksTest {

    private fun sampleRuntimeWithPlugins(
        includeAgyRemote: Boolean = true,
        includeCustomTracker: Boolean = false
    ): PluginRuntimeResponse {
        val deepLinks = mutableListOf<PluginRuntimeDeepLink>()
        if (includeAgyRemote) {
            deepLinks.add(
                PluginRuntimeDeepLink(
                    pluginId = "agy-remote",
                    pluginName = PluginI18nText("反重力远程", "AGY Remote"),
                    pathPrefix = "/plugins/agy-remote",
                    openMode = "workbench",
                    workbenchTabId = "agy-remote",
                    title = PluginI18nText("Antigravity 远程", "Antigravity Remote"),
                    icon = "monitor"
                )
            )
        }
        if (includeCustomTracker) {
            deepLinks.add(
                PluginRuntimeDeepLink(
                    pluginId = "ci-tracker",
                    pluginName = PluginI18nText("构建追踪器", "CI Tracker"),
                    pathPrefix = "/plugins/ci-tracker",
                    openMode = "panel",
                    title = PluginI18nText("构建详情", "CI Build Viewer"),
                    icon = "bolt"
                )
            )
        }
        return PluginRuntimeResponse(ok = true, deepLinks = deepLinks)
    }

    @Test
    fun `enabled plugin links render as clickable rich text and disabled plugins degrade gracefully to plain text`() {
        val sample = "查看会话：[对话页新消息提示与自动跟随](/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b) 和 [RokBot 项目](/plugins/agy-remote/?project=proj-rokbot)"

        // 1. Plugin ENABLED -> clickable rich links, zero raw markdown
        val enabledRules = buildActivePluginDeepLinkRules(sampleRuntimeWithPlugins(includeAgyRemote = true))
        val opened = mutableListOf<String>()
        val enabledAnnotated = buildInlineAnnotatedString(
            raw = sample,
            textColor = Color.Black,
            linkColor = Color.Blue,
            inlineCodeSize = 14.sp,
            allAgents = emptyList(),
            includeFavicons = false,
            activePluginDeepLinks = enabledRules,
            outTargets = LinkedHashMap(),
            onOpenUrl = { opened.add(it) }
        )

        assertEquals("查看会话：对话页新消息提示与自动跟随 和 RokBot 项目", enabledAnnotated.text)
        assertFalse(enabledAnnotated.text.contains("(/plugins/"))
        assertFalse(enabledAnnotated.text.contains("[对话页"))

        val links = enabledAnnotated.getLinkAnnotations(0, enabledAnnotated.length)
        assertEquals(2, links.size)
        val first = links[0].item as LinkAnnotation.Url
        val second = links[1].item as LinkAnnotation.Url
        assertEquals("/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b", first.url)
        assertEquals("/plugins/agy-remote/?project=proj-rokbot", second.url)

        first.linkInteractionListener?.onClick(first)
        second.linkInteractionListener?.onClick(second)
        assertEquals(
            listOf(
                "/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b",
                "/plugins/agy-remote/?project=proj-rokbot"
            ),
            opened
        )

        // 2. Plugin DISABLED / UNINSTALLED -> graceful degradation to non-clickable plain text (still no raw markdown)
        val disabledRules = buildActivePluginDeepLinkRules(sampleRuntimeWithPlugins(includeAgyRemote = false))
        val disabledAnnotated = buildInlineAnnotatedString(
            raw = sample,
            textColor = Color.Black,
            linkColor = Color.Blue,
            inlineCodeSize = 14.sp,
            allAgents = emptyList(),
            includeFavicons = false,
            activePluginDeepLinks = disabledRules,
            outTargets = LinkedHashMap(),
            onOpenUrl = {}
        )
        assertEquals("查看会话：对话页新消息提示与自动跟随 和 RokBot 项目", disabledAnnotated.text)
        assertTrue(disabledAnnotated.getLinkAnnotations(0, disabledAnnotated.length).isEmpty())
        assertNull(resolveActivePluginDeepLink("/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b", disabledRules))
    }

    @Test
    fun `arbitrary hot-plugged third-party plugin works without any hardcoded client special cases`() {
        val sample = "查看流水线：[Build #409](/plugins/ci-tracker/runs/409?env=staging#logs)"

        // Before installing/enabling ci-tracker -> degrades to plain text
        val beforeRules = buildActivePluginDeepLinkRules(sampleRuntimeWithPlugins(includeCustomTracker = false))
        val beforeAnnotated = buildInlineAnnotatedString(
            raw = sample,
            textColor = Color.Black,
            linkColor = Color.Blue,
            inlineCodeSize = 14.sp,
            allAgents = emptyList(),
            activePluginDeepLinks = beforeRules,
            outTargets = LinkedHashMap(),
            onOpenUrl = {}
        )
        assertEquals("查看流水线：Build #409", beforeAnnotated.text)
        assertTrue(beforeAnnotated.getLinkAnnotations(0, beforeAnnotated.length).isEmpty())
        assertNull(resolveActivePluginDeepLink("/plugins/ci-tracker/runs/409?env=staging#logs", beforeRules))

        // After enabling ci-tracker -> immediately clickable & resolves URL with declared title
        val afterRules = buildActivePluginDeepLinkRules(sampleRuntimeWithPlugins(includeCustomTracker = true))
        val afterAnnotated = buildInlineAnnotatedString(
            raw = sample,
            textColor = Color.Black,
            linkColor = Color.Blue,
            inlineCodeSize = 14.sp,
            allAgents = emptyList(),
            activePluginDeepLinks = afterRules,
            outTargets = LinkedHashMap(),
            onOpenUrl = {}
        )
        assertEquals("查看流水线：Build #409", afterAnnotated.text)
        assertEquals(1, afterAnnotated.getLinkAnnotations(0, afterAnnotated.length).size)

        val resolved = resolveActivePluginDeepLink("/plugins/ci-tracker/runs/409?env=staging#logs", afterRules)
        assertNotNull(resolved)
        assertEquals("ci-tracker", resolved!!.rule.pluginId)
        assertEquals("构建详情", resolved.rule.resolveTitle(isZh = true))
        assertEquals("CI Build Viewer", resolved.rule.resolveTitle(isZh = false))

        val finalUrl = buildPluginPanelUrl(
            gatewayBaseUrl = "https://host.example.com/",
            resolved = resolved,
            ticket = "tk-ci-1",
            ticketUiUrl = "/plugins/ci-tracker/?ticket=tk-ci-1",
            theme = "dark",
            lang = "zh"
        )
        assertEquals(
            "https://host.example.com/plugins/ci-tracker/runs/409?env=staging&theme=dark&lang=zh&ticket=tk-ci-1#logs",
            finalUrl
        )
    }

    @Test
    fun `backwards-compatible fallback derives rules from workbenchTabs and enabled UI plugins on legacy Hosts`() {
        val legacyHostRuntime = PluginRuntimeResponse(
            ok = true,
            deepLinks = emptyList(),
            workbenchTabs = listOf(
                PluginRuntimeWorkbenchTab(
                    id = "agy-remote",
                    pluginId = "agy-remote",
                    pluginName = PluginI18nText("反重力远程", "AGY Remote"),
                    title = PluginI18nText("Antigravity 远程", "Antigravity Remote"),
                    icon = "monitor",
                    entryUrl = "/plugins/agy-remote/",
                    uiPath = "/plugins/agy-remote/"
                )
            ),
            plugins = listOf(
                InstalledPluginRecord(
                    id = "notes-panel",
                    name = "Notes",
                    nameI18n = PluginI18nText("笔记面板", "Notes Panel"),
                    enabled = true,
                    hasUi = true,
                    icon = "sparkles"
                ),
                InstalledPluginRecord(
                    id = "disabled-panel",
                    name = "Disabled",
                    enabled = false,
                    hasUi = true
                )
            )
        )

        val rules = buildActivePluginDeepLinkRules(legacyHostRuntime)
        val agyConv = resolveActivePluginDeepLink("/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b", rules)
        assertNotNull(agyConv)
        assertEquals(
            "http://127.0.0.1:41234/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b?theme=light&lang=zh&ticket=t1",
            buildPluginPanelUrl("http://127.0.0.1:41234", agyConv!!, "t1", "/plugins/agy-remote/?ticket=t1", "light", "zh")
        )

        val agyProj = resolveActivePluginDeepLink("/plugins/agy-remote/?project=proj-rokbot&machine=mbp-1", rules)
        assertNotNull(agyProj)
        assertEquals(
            "http://127.0.0.1:41234/plugins/agy-remote/?project=proj-rokbot&machine=mbp-1&theme=light&lang=zh&ticket=t2",
            buildPluginPanelUrl("http://127.0.0.1:41234", agyProj!!, "t2", "/plugins/agy-remote/?ticket=t2", "light", "zh")
        )

        // Enabled UI plugin auto-derived under /plugin-ui/<id>
        assertNotNull(resolveActivePluginDeepLink("/plugin-ui/notes-panel/view?id=7", rules))
        // Disabled plugin NOT derived
        assertNull(resolveActivePluginDeepLink("/plugin-ui/disabled-panel/", rules))
    }

    @Test
    fun `MD_LINK_REGEX and validators accept safe schemes and host-relative paths while blocking unsafe targets`() {
        val wiki = MD_LINK_REGEX.find("[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))")
        assertNotNull(wiki)
        assertEquals("https://en.wikipedia.org/wiki/Foo_(bar)", wiki!!.groupValues[2])

        val upper = MD_LINK_REGEX.find("[Docs](HTTPS://example.com/path)")
        assertNotNull(upper)
        assertEquals("HTTPS://example.com/path", upper!!.groupValues[2])

        val invite = MD_LINK_REGEX.find("[Invite](/invite/tok-123)")
        assertNotNull(invite)
        assertEquals("/invite/tok-123", invite!!.groupValues[2])

        assertNull(MD_LINK_REGEX.find("[XSS](javascript:alert(1))"))
        assertNull(MD_LINK_REGEX.find("[Data](data:text/html,hi)"))
        assertNull(MD_LINK_REGEX.find("[Proto](//evil.com/phish)"))
        assertNull(MD_LINK_REGEX.find("[Step 1](optional)"))

        // Traversal rejected even if regex matched
        val traversalAnnotated = buildInlineAnnotatedString(
            raw = "[Bad](/plugins/agy-remote/../../secret)",
            textColor = Color.Black,
            linkColor = Color.Blue,
            inlineCodeSize = 14.sp,
            allAgents = emptyList(),
            activePluginDeepLinks = buildActivePluginDeepLinkRules(sampleRuntimeWithPlugins(includeAgyRemote = true)),
            outTargets = LinkedHashMap(),
            onOpenUrl = {}
        )
        assertTrue(traversalAnnotated.getLinkAnnotations(0, traversalAnnotated.length).isEmpty())

        assertTrue(isHostRelativeUrl("/plugins/agy-remote/c/abc"))
        assertTrue(isHostRelativeUrl("/invite/tok-1"))
        assertFalse(isHostRelativeUrl("//evil.com/plugins/agy-remote"))
        assertFalse(isHostRelativeUrl("/plugins/../secret"))
        assertFalse(isHostRelativeUrl("/plugins/agy-remote/%2e%2e/secret"))
        assertFalse(isHostRelativeUrl("/plugins\\bad"))

        assertTrue(isPluginScopedUrl("/plugins/any-plugin/item/1"))
        assertTrue(isPluginScopedUrl("/plugin-ui/any-plugin/"))
        assertTrue(isPluginScopedUrl("rokbot://plugins/any-plugin?c=1"))
        assertFalse(isPluginScopedUrl("/invite/tok-1"))
        assertFalse(isPluginScopedUrl("https://example.com/plugins/foo"))

        assertTrue(isInAppDeepLinkUrl("/plugins/agy-remote/c/abc"))
        assertTrue(isInAppDeepLinkUrl("/invite/tok-1"))
        assertFalse(isInAppDeepLinkUrl("https://example.com"))

        assertEquals(ChatLinkRoute.Canvas("cnv-42"), classifyChatLinkRoute("/canvas/app/cnv-42"))
        assertEquals(ChatLinkRoute.InAppOther("/plugins/foo/bar"), classifyChatLinkRoute("/plugins/foo/bar"))
        assertEquals(ChatLinkRoute.ExternalWeb("https://example.com"), classifyChatLinkRoute("https://example.com"))

        val extracted = extractDeepAndWebUrls("打开 [任务](/plugins/agy-remote/c/abc) 与 https://example.com")
        assertEquals(listOf("/plugins/agy-remote/c/abc", "https://example.com"), extracted)

        // Custom scheme deep link resolves through active plugin rule
        val dlRules = buildActivePluginDeepLinkRules(sampleRuntimeWithPlugins(includeAgyRemote = true))
        val dlResolved = resolveActivePluginDeepLink("rokbot://plugins/agy-remote?c=conv-1&machine=mac-1", dlRules)
        assertNotNull(dlResolved)
        assertEquals("/plugins/agy-remote/c/conv-1", dlResolved!!.target.relativePath)
        assertEquals(listOf("machine" to "mac-1"), dlResolved.target.queryParams)
        assertNull(parsePluginLinkTarget("/plugins/../secret"))
    }
}
