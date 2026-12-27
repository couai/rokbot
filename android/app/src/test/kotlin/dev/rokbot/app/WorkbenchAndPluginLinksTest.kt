package dev.rokbot.app

import dev.rokbot.app.data.model.SessionProjectionEnvelope
import dev.rokbot.app.ui.chat.ActivePluginDeepLinkRule
import dev.rokbot.app.ui.chat.formatFriendlyPluginLinkLabel
import dev.rokbot.app.ui.chat.resolveActivePluginDeepLink
import dev.rokbot.app.ui.plugins.WebViewDownloadHelper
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
}
