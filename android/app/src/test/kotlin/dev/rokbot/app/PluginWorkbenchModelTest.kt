package dev.rokbot.app

import dev.rokbot.app.data.model.*
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PluginWorkbenchModelTest {
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun normalizedWorkbenchTabs_filtersDisabledAndSortsByOrder() {
        val raw = """
            {
              "ok": true,
              "plugins": [
                { "id": "agy-remote", "enabled": true },
                { "id": "coding-agents", "enabled": false }
              ],
              "workbenchTabs": [
                {
                  "id": "coding-workbench",
                  "pluginId": "coding-workbench",
                  "title": { "zh": "编码工作台", "en": "Coding Workbench" },
                  "renderMode": "native-component",
                  "componentId": "coding-workbench",
                  "order": 20
                },
                {
                  "id": "agy-lan-ports",
                  "pluginId": "agy-remote",
                  "title": { "zh": "本地端口", "en": "Local Ports" },
                  "renderMode": "ports-grid",
                  "order": 30
                },
                {
                  "id": "agy-remote",
                  "pluginId": "agy-remote",
                  "title": { "zh": "Antigravity 远程", "en": "Antigravity Remote" },
                  "renderMode": "iframe",
                  "entryUrl": "/plugins/agy-remote/",
                  "order": 10
                }
              ]
            }
        """.trimIndent()
        val resp = json.decodeFromString<PluginRuntimeResponse>(raw)
        val tabs = resp.normalizedWorkbenchTabs()
        assertEquals(listOf("agy-remote", "agy-lan-ports"), tabs.map { it.id })
        assertEquals("/plugins/agy-remote/", tabs[0].resolvedBasePath())
    }

    @Test
    fun normalizedWorkbenchTabs_legacySynthesisOnlyForEnabled() {
        val onlyCoding = json.decodeFromString<PluginRuntimeResponse>(
            """{"ok":true,"plugins":[{"id":"coding-agents","enabled":true},{"id":"agy-remote","enabled":false}]}"""
        )
        assertEquals(listOf("coding-workbench"), onlyCoding.normalizedWorkbenchTabs().map { it.id })

        val both = json.decodeFromString<PluginRuntimeResponse>(
            """{"ok":true,"plugins":[{"id":"agy-remote","enabled":true},{"id":"coding-workbench","enabled":true}]}"""
        )
        assertEquals(
            listOf("agy-remote", "coding-workbench", "agy-lan-ports"),
            both.normalizedWorkbenchTabs().map { it.id }
        )

        val none = json.decodeFromString<PluginRuntimeResponse>("""{"ok":true,"plugins":[]}""")
        assertTrue(none.normalizedWorkbenchTabs().isEmpty())
    }

    @Test
    fun workbenchSnapshotAndEvent_deserialize() {
        val snap = json.decodeFromString<WorkbenchSnapshot>(
            """
            {
              "ok": true,
              "machineId": "mac-1",
              "engines": [
                { "id": "codex", "name": "Codex", "available": true, "models": [{ "id": "gpt-6.3", "name": "GPT 6.3", "isDefault": true }] }
              ],
              "projects": [
                { "id": "p1", "name": "rokbot", "path": "/Users/dev/rokbot", "isGitRepo": true, "branch": "main", "addedAt": 100 }
              ],
              "threads": [
                {
                  "id": "t1",
                  "projectId": "p1",
                  "title": "Fix bug",
                  "cwd": "/Users/dev/rokbot",
                  "engine": "codex",
                  "permissionMode": "acceptEdits",
                  "status": "awaiting_approval",
                  "items": [{ "id": "i1", "kind": "approval", "title": "Run cmd", "text": "npm test", "approvalId": "a1", "status": "pending", "createdAt": 200 }],
                  "pendingApprovals": [{ "id": "a1", "threadId": "t1", "kind": "command", "title": "Run cmd", "detail": "npm test", "createdAt": 200 }],
                  "createdAt": 150,
                  "updatedAt": 200
                }
              ]
            }
            """.trimIndent()
        )
        assertEquals("mac-1", snap.machineId)
        assertEquals("gpt-6.3", snap.engines.first().models.first().id)
        assertEquals("main", snap.projects.first().branch)
        assertEquals("a1", snap.threads.first().pendingApprovals.first().id)

        val ev = json.decodeFromString<WorkbenchEvent>(
            """{"type":"item_delta","threadId":"t1","itemId":"asst-1","delta":"hello "}"""
        )
        assertEquals("item_delta", ev.type)
        assertEquals("hello ", ev.delta)
    }
}
