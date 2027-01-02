package dev.rokbot.app

import dev.rokbot.app.data.model.PluginActionResult
import dev.rokbot.app.data.model.SessionProjectionEnvelope
import dev.rokbot.app.ui.chat.ActivePluginDeepLinkRule
import dev.rokbot.app.ui.chat.formatFriendlyPluginLinkLabel
import dev.rokbot.app.ui.chat.resolveActivePluginDeepLink
import dev.rokbot.app.ui.plugins.WebViewDownloadHelper
import dev.rokbot.app.ui.plugins.buildExternalWorkbenchUrl
import dev.rokbot.app.ui.plugins.buildWorkbenchTabUrl
import dev.rokbot.app.ui.plugins.buildWorkbenchTargetKey
import dev.rokbot.app.ui.plugins.isAccidentalHostAppRouteForWorkbench
import dev.rokbot.app.ui.plugins.resolveExternalWorkbenchOverridePath
import dev.rokbot.app.ui.plugins.stripSensitiveExternalQueryParams
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkbenchAndPluginLinksTest {

    private val lenientJson = Json { ignoreUnknownKeys = true; isLenient = true }

    @Test
    fun `resolveDownloadFileName prefers RFC5987 and plain content disposition`() {
        assertEquals(
            "report 2026.pdf",
            WebViewDownloadHelper.resolveDownloadFileName(
                url = "https://host.example/dl/1",
                contentDisposition = "attachment; filename=\"fallback.bin\"; filename*=UTF-8''report%202026.pdf",
                mimeType = "application/pdf"
            )
        )
        assertEquals(
            "notes.txt",
            WebViewDownloadHelper.resolveDownloadFileName(
                url = "https://host.example/dl/2",
                contentDisposition = "attachment; filename=\"notes.txt\"",
                mimeType = "text/plain"
            )
        )
    }

    @Test
    fun `shouldAttachBearerAuth matches exact scheme host and port only`() {
        assertTrue(
            WebViewDownloadHelper.shouldAttachBearerAuth(
                "https://hub.rokbot.dev/plugins/coding-workbench/export.zip",
                "https://hub.rokbot.dev"
            )
        )
        assertTrue(
            WebViewDownloadHelper.shouldAttachBearerAuth(
                "https://hub.rokbot.dev:443/api/file",
                "https://hub.rokbot.dev"
            )
        )
        assertFalse(
            WebViewDownloadHelper.shouldAttachBearerAuth(
                "https://evil.example/file",
                "https://hub.rokbot.dev"
            )
        )
        assertFalse(
            WebViewDownloadHelper.shouldAttachBearerAuth(
                "http://hub.rokbot.dev/file",
                "https://hub.rokbot.dev"
            )
        )
        assertFalse(
            WebViewDownloadHelper.shouldAttachBearerAuth(
                "https://hub.rokbot.dev:8443/file",
                "https://hub.rokbot.dev"
            )
        )
    }

    @Test
    fun `formatFriendlyPluginLinkLabel formats agy-remote conversation id cleanly`() {
        val rules = listOf(
            ActivePluginDeepLinkRule(
                pluginId = "agy-remote",
                pathPrefix = "/plugins/agy-remote",
                titleZh = "反重力远程",
                titleEn = "Antigravity Remote",
                icon = "rocket",
                openMode = "workbench",
                workbenchTabId = "agy-remote"
            )
        )
        val path = "/plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1"
        val resolved = resolveActivePluginDeepLink(path, rules)
        assertNotNull(resolved)
        assertEquals("反重力远程 · 94e2d042", formatFriendlyPluginLinkLabel(resolved!!, path, isZh = true))
        assertEquals("Antigravity Remote · 94e2d042", formatFriendlyPluginLinkLabel(resolved, path, isZh = false))
    }

    @Test
    fun `SessionProjectionEnvelope decodes tolerantly with unknown host fields`() {
        val payload = """
            {
              "ok": true,
              "projection": {
                "version": 1,
                "agentId": "rokbot",
                "status": { "isRunning": false, "extra": "ignored" },
                "plan": { "status": "awaiting_approval", "title": "Fix UX" },
                "goal": { "status": "active", "objective": "Ship 0.3.1", "roundsCompleted": 2, "maxRounds": 5 },
                "workingState": {
                  "touchedFiles": ["a.kt", "b.swift"],
                  "verifications": [{ "passed": true }]
                },
                "activeSubagents": [
                  { "id": "sub-1", "prompt": "Count LOC", "status": "running", "stepsCompleted": 4 }
                ],
                "backgroundJobs": [
                  { "jobId": "job-1", "command": "pnpm test", "status": "running" }
                ]
              }
            }
        """.trimIndent()
        val decoded = lenientJson.decodeFromString(SessionProjectionEnvelope.serializer(), payload)
        assertTrue(decoded.ok)
        val p = decoded.projection!!
        assertEquals("rokbot", p.agentId)
        assertEquals("awaiting_approval", p.plan?.status)
        assertEquals(2, p.goal?.roundsCompleted)
        assertEquals(2, p.workingState?.touchedFiles?.size)
        assertEquals(true, p.workingState?.verifications?.lastOrNull()?.passed)
        assertEquals(1, p.activeSubagents.size)
        assertEquals("job-1", p.backgroundJobs.first().jobId)
    }

    @Test
    fun `buildWorkbenchTabUrl rewrites legacy plugin-ui ticket path to plugins mount`() {
        val url = buildWorkbenchTabUrl(
            baseGatewayUrl = "https://hub.rokbot.dev/",
            pluginId = "coding-workbench",
            tabBasePath = "/plugins/coding-workbench/",
            ticketUrl = "/plugin-ui/coding-workbench/?ticket=t1",
            ticket = "t1",
            machineId = "host-local",
            themeParam = "dark",
            langParam = "zh"
        )
        assertEquals(
            "https://hub.rokbot.dev/plugins/coding-workbench/?theme=dark&hostTheme=dark&lang=zh&machine=host-local&ticket=t1",
            url
        )
    }

    @Test
    fun `buildWorkbenchTabUrl appends conversationId on plugins mount without hitting plugin-ui`() {
        val url = buildWorkbenchTabUrl(
            baseGatewayUrl = "http://127.0.0.1:18990",
            pluginId = "coding-workbench",
            tabBasePath = "/plugins/coding-workbench/",
            ticketUrl = "/plugin-ui/coding-workbench/?ticket=t2",
            ticket = "t2",
            conversationId = "thr 123",
            machineId = "desk-mac-1",
            prompt = "fix bug",
            themeParam = "light",
            langParam = "en"
        )
        assertEquals(
            "http://127.0.0.1:18990/plugins/coding-workbench/c/thr%20123?theme=light&hostTheme=light&lang=en&machine=desk-mac-1&prompt=fix%20bug&ticket=t2",
            url
        )
    }

    @Test
    fun `buildWorkbenchTabUrl preserves overridePath and attaches query params`() {
        val url = buildWorkbenchTabUrl(
            baseGatewayUrl = "https://hub.rokbot.dev",
            pluginId = "agy-remote",
            tabBasePath = "/plugins/agy-remote/",
            ticketUrl = "/plugins/agy-remote/?ticket=t3",
            ticket = "t3",
            overridePath = "/plugins/agy-remote/__lan/127.0.0.1:3000/?foo=bar&hostTheme=stale",
            conversationId = "ignored-conv",
            machineId = "mac-1",
            themeParam = "dark",
            langParam = "zh"
        )
        assertEquals(
            "https://hub.rokbot.dev/plugins/agy-remote/__lan/127.0.0.1:3000/?foo=bar&theme=dark&hostTheme=dark&lang=zh&machine=mac-1&ticket=t3",
            url
        )
    }

    @Test
    fun `buildWorkbenchTargetKey ignores ephemeral ticket and normalizes trailing slash`() {
        val k1 = buildWorkbenchTargetKey("http://127.0.0.1:18991/", "agy-remote", null, null)
        val k2 = buildWorkbenchTargetKey("http://127.0.0.1:18991", "agy-remote", "", "")
        val k3 = buildWorkbenchTargetKey("http://127.0.0.1:18991", "agy-remote", "mac-1", null)
        assertEquals(k1, k2)
        assertTrue(k1 != k3)
    }

    @Test
    fun `PluginActionResult deserializes openWorkbenchTab payload`() {
        val payload = """
            {
              "ok": true,
              "openPanelUrl": "/plugins/agy-remote/?ticket=abc",
              "openWorkbenchTab": {
                "tabId": "agy-remote",
                "pluginId": "agy-remote",
                "machineId": "host-local",
                "conversationId": "conv-1",
                "prompt": "check perf"
              }
            }
        """.trimIndent()
        val parsed = lenientJson.decodeFromString(PluginActionResult.serializer(), payload)
        assertNotNull(parsed.openWorkbenchTab)
        assertEquals("agy-remote", parsed.openWorkbenchTab?.tabId)
        assertEquals("host-local", parsed.openWorkbenchTab?.machineId)
        assertEquals("conv-1", parsed.openWorkbenchTab?.conversationId)
        assertEquals("check perf", parsed.openWorkbenchTab?.prompt)
    }

    @Test
    fun `resolveExternalWorkbenchOverridePath restores mount prefix after embedded stripBase`() {
        assertEquals(
            "/plugins/agy-remote/c/conv-123?theme=dark",
            resolveExternalWorkbenchOverridePath(
                currentUrl = "https://hub.rokbot.dev/c/conv-123?theme=dark",
                baseGatewayUrl = "https://hub.rokbot.dev",
                pluginId = "agy-remote",
                tabBasePath = "/plugins/agy-remote/"
            )
        )
        assertEquals(
            "/plugins/agy-remote/?theme=light",
            resolveExternalWorkbenchOverridePath(
                currentUrl = "https://hub.rokbot.dev/?theme=light",
                baseGatewayUrl = "https://hub.rokbot.dev",
                pluginId = "agy-remote",
                tabBasePath = "/plugins/agy-remote/"
            )
        )
        assertEquals(
            "/plugins/coding-workbench/c/thr-1",
            resolveExternalWorkbenchOverridePath(
                currentUrl = "https://hub.rokbot.dev/plugin-ui/coding-workbench/c/thr-1",
                baseGatewayUrl = "https://hub.rokbot.dev",
                pluginId = "coding-workbench",
                tabBasePath = "/plugins/coding-workbench/"
            )
        )
        assertEquals(
            null,
            resolveExternalWorkbenchOverridePath(
                currentUrl = "https://evil.example/c/conv-123",
                baseGatewayUrl = "https://hub.rokbot.dev",
                pluginId = "agy-remote",
                tabBasePath = "/plugins/agy-remote/"
            )
        )
    }

    @Test
    fun `buildExternalWorkbenchUrl preserves machine and conversation while stripping ticket token and private params`() {
        val agyExternal = buildExternalWorkbenchUrl(
            baseGatewayUrl = "https://hub.rokbot.dev",
            pluginId = "agy-remote",
            tabBasePath = "/plugins/agy-remote/",
            currentUrl = "https://hub.rokbot.dev/c/conv-99?ticket=secret-t&token=bearer-x&auth=y&prompt=private&handoffId=h1&project=p1",
            conversationId = "conv-old",
            machineId = "mbp-long-1",
            themeParam = "dark",
            langParam = "zh"
        )
        assertEquals(
            "https://hub.rokbot.dev/plugins/agy-remote/c/conv-99?project=p1&theme=dark&hostTheme=dark&lang=zh&machine=mbp-long-1",
            agyExternal
        )

        val wbExternal = buildExternalWorkbenchUrl(
            baseGatewayUrl = "http://127.0.0.1:18991",
            pluginId = "coding-workbench",
            tabBasePath = "/plugins/coding-workbench/",
            currentUrl = "http://127.0.0.1:18991/plugins/coding-workbench/c/thr-42?access_token=abc&secret=xyz",
            conversationId = null,
            machineId = "mbp-codex",
            themeParam = "light",
            langParam = "en"
        )
        assertEquals(
            "http://127.0.0.1:18991/plugins/coding-workbench/c/thr-42?theme=light&hostTheme=light&lang=en&machine=mbp-codex",
            wbExternal
        )

        val stripped = stripSensitiveExternalQueryParams(
            "https://hub.rokbot.dev/plugins/agy-remote/?ticket=t1&TOKEN=t2&api_key=k1&handoff=h1&project=p1#sec"
        )
        assertEquals(
            "https://hub.rokbot.dev/plugins/agy-remote/?project=p1#sec",
            stripped
        )
    }

    @Test
    fun `isAccidentalHostAppRouteForWorkbench guards root web and admin routes while allowing mounted plugins`() {
        assertTrue(isAccidentalHostAppRouteForWorkbench("https://hub.rokbot.dev/", "https://hub.rokbot.dev", "agy-remote"))
        assertTrue(isAccidentalHostAppRouteForWorkbench("https://hub.rokbot.dev/?theme=light&lang=en", "https://hub.rokbot.dev", "agy-remote"))
        assertTrue(isAccidentalHostAppRouteForWorkbench("https://hub.rokbot.dev/web/", "https://hub.rokbot.dev", "agy-remote"))
        assertTrue(isAccidentalHostAppRouteForWorkbench("https://hub.rokbot.dev/web/login", "https://hub.rokbot.dev", "coding-workbench"))
        assertTrue(isAccidentalHostAppRouteForWorkbench("https://hub.rokbot.dev/admin/", "https://hub.rokbot.dev", "agy-remote"))
        assertFalse(isAccidentalHostAppRouteForWorkbench("https://hub.rokbot.dev/plugins/agy-remote/?theme=light", "https://hub.rokbot.dev", "agy-remote"))
        assertFalse(isAccidentalHostAppRouteForWorkbench("https://hub.rokbot.dev/plugins/coding-workbench/", "https://hub.rokbot.dev", "coding-workbench"))
        assertFalse(isAccidentalHostAppRouteForWorkbench("https://hub.rokbot.dev/c/conv-123", "https://hub.rokbot.dev", "agy-remote"))
        assertFalse(isAccidentalHostAppRouteForWorkbench("https://hub.rokbot.dev/web/", "https://hub.rokbot.dev", "other-plugin"))
        assertFalse(isAccidentalHostAppRouteForWorkbench("https://evil.example/web/", "https://hub.rokbot.dev", "agy-remote"))
    }
}
