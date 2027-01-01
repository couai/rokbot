package dev.rokbot.app

import android.content.Context
import androidx.compose.ui.graphics.Color
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.SavedAccountStore
import dev.rokbot.app.data.model.AutomationWebhookCredential
import dev.rokbot.app.data.model.SavedAccountRecord
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.detail.buildAbsoluteWebhookUrl
import dev.rokbot.app.ui.plugins.PluginWidget
import dev.rokbot.app.ui.plugins.parsePluginWidget
import dev.rokbot.app.ui.settings.parseUsageReportJson
import dev.rokbot.app.ui.theme.PluginThemeTokenBridge
import dev.rokbot.app.ui.theme.applyPluginThemeTokens
import dev.rokbot.app.ui.theme.parseHexColorOrNull
import dev.rokbot.design.tokens.DarkRokBotColors
import dev.rokbot.design.tokens.LightRokBotColors
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Round16ProductCompletenessTest {

    private val json = HostEventDecoder.json

    @Test
    fun `parsePluginWidget parses all 7 declarative widget types cleanly`() {
        val statGrid = parsePluginWidget(
            json.parseToJsonElement(
                """{"type":"stat_grid","title":{"zh":"统计","en":"Stats"},"items":[{"label":{"zh":"Bot","en":"Bots"},"value":4,"delta":"+1","tone":"accent"}]}"""
            ).jsonObject
        ) as PluginWidget.StatGrid
        assertEquals("Stats", statGrid.title?.en)
        assertEquals("4", statGrid.items.first().value)
        assertEquals("accent", statGrid.items.first().tone)

        val kvList = parsePluginWidget(
            json.parseToJsonElement(
                """{"type":"kv_list","title":"Theme","items":[{"key":{"zh":"强调色","en":"Accent"},"value":"#0EA5E9"}]}"""
            ).jsonObject
        ) as PluginWidget.KvList
        assertEquals("Theme", kvList.title?.en)
        assertEquals("#0EA5E9", kvList.items.first().value)

        val progress = parsePluginWidget(
            json.parseToJsonElement(
                """{"type":"progress","label":{"zh":"进度","en":"Progress"},"value":25,"max":50,"unit":"msgs"}"""
            ).jsonObject
        ) as PluginWidget.Progress
        assertEquals(25f, progress.value, 0.01f)
        assertEquals(50f, progress.max, 0.01f)
        assertEquals("msgs", progress.unit)

        val tabs = parsePluginWidget(
            json.parseToJsonElement(
                """{"type":"tabs","activeTabId":"t2","tabs":[{"id":"t1","label":"One","body":{"type":"markdown","content":"# Hello"}},{"id":"t2","label":"Two","body":{"type":"kv_list","items":[]}}]}"""
            ).jsonObject
        ) as PluginWidget.Tabs
        assertEquals("t2", tabs.activeTabId)
        assertEquals(2, tabs.tabs.size)
        assertTrue(tabs.tabs[0].body is PluginWidget.MarkdownCard)

        val md = parsePluginWidget(
            json.parseToJsonElement(
                """{"type":"markdown","title":"Export","content":"**Ready**"}"""
            ).jsonObject
        ) as PluginWidget.MarkdownCard
        assertEquals("**Ready**", md.content)

        val form = parsePluginWidget(
            json.parseToJsonElement(
                """{"type":"form","title":"Translate","actionId":"translate","submitLabel":"Go","fields":[{"key":"text","label":"Text","type":"string","required":true},{"key":"formal","label":"Formal","type":"boolean","defaultValue":true},{"key":"lang","label":"Lang","type":"select","options":["en","zh"]}]}"""
            ).jsonObject
        ) as PluginWidget.Form
        assertEquals("translate", form.actionId)
        assertEquals(3, form.fields.size)
        assertTrue(form.fields[1].defaultBool)
        assertEquals(listOf("en", "zh"), form.fields[2].options)

        val buttonRow = parsePluginWidget(
            json.parseToJsonElement(
                """{"type":"button_row","title":"Templates","buttons":[{"id":"b1","label":"Review","actionId":"apply","style":"primary","insertText":"Please review"}]}"""
            ).jsonObject
        ) as PluginWidget.ButtonRow
        assertEquals(1, buttonRow.buttons.size)
        assertEquals("Please review", buttonRow.buttons.first().insertText)

        val unknown = parsePluginWidget(
            json.parseToJsonElement("""{"type":"future_widget"}""").jsonObject
        ) as PluginWidget.Unknown
        assertEquals("future_widget", unknown.rawType)
    }

    @Test
    fun `applyPluginThemeTokens overrides accents and protects dark mode paper contrast`() {
        val tokens = mapOf(
            "--rok-blue-accent" to "#0EA5E9",
            "--rok-bg-paper" to "#F4F9FF"
        )
        val lightThemed = applyPluginThemeTokens(LightRokBotColors, tokens, isDark = false)
        assertEquals(Color(0xFF0EA5E9), lightThemed.blueAccent)
        assertEquals(Color(0xFF0EA5E9), lightThemed.pendingAccent)
        assertEquals(Color(0xFFF4F9FF), lightThemed.bgPaper)

        // Light paper token must not overwrite dark mode background, while accent still applies
        val darkThemed = applyPluginThemeTokens(DarkRokBotColors, tokens, isDark = true)
        assertEquals(Color(0xFF0EA5E9), darkThemed.blueAccent)
        assertEquals(DarkRokBotColors.bgPaper, darkThemed.bgPaper)

        assertEquals(Color(0xFFFF6600), parseHexColorOrNull("#f60"))
        PluginThemeTokenBridge.update(tokens)
        assertEquals(tokens, PluginThemeTokenBridge.tokens.value)
        PluginThemeTokenBridge.clear()
        assertTrue(PluginThemeTokenBridge.tokens.value.isEmpty())
    }

    @Test
    fun `SavedAccountStore persists and removes accounts cleanly`() {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        Storage.setStringPref(ctx, "saved_accounts_v1", null)

        val initial = SavedAccountStore.upsertCurrent(
            context = ctx,
            hostUrl = "http://127.0.0.1:18990",
            username = "alice",
            displayName = "Alice",
            role = "admin",
            deviceId = "dev-alice",
            clientDeviceId = "cid-alice"
        )
        assertEquals(1, initial.size)
        assertEquals("alice", initial.first().username)
        assertEquals("admin", initial.first().role)
        assertTrue(initial.first().token.isEmpty()) // Never persists plaintext token

        val second = SavedAccountStore.upsertCurrent(
            context = ctx,
            hostUrl = "http://127.0.0.1:18991",
            username = "bob",
            displayName = "Bob",
            role = "member",
            deviceId = "dev-bob",
            clientDeviceId = "cid-bob"
        )
        assertEquals(2, second.size)

        val afterRemove = SavedAccountStore.remove(ctx, second.first { it.username == "bob" }.id)
        assertEquals(1, afterRemove.size)
        assertEquals("alice", afterRemove.first().username)
    }

    @Test
    fun `HostApiService Round 16 plugin, free model preset, and webhook endpoints decode cleanly`() = runTest {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val server = MockWebServer()
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = ctx,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "test-token" }
            )

            // 1. GET /local/plugins/runtime
            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{
                      "ok": true,
                      "themeTokens": {"--rok-blue-accent":"#10B981"},
                      "slots": {
                        "home.banner": [{
                          "pluginId":"markdown-exporter",
                          "pluginName":{"zh":"导出","en":"Exporter"},
                          "slotDefId":"home-stats",
                          "slot":"home.banner",
                          "title":{"zh":"概览","en":"Overview"},
                          "kind":"widget",
                          "widget":{"type":"stat_grid","items":[{"label":{"zh":"Bot","en":"Bots"},"value":3}]}
                        }]
                      },
                      "slashCommands": [{"command":"/export","title":{"zh":"导出","en":"Export"},"description":{"zh":"导出会话","en":"Export chat"},"actionId":"export-transcript","pluginId":"markdown-exporter","pluginName":{"zh":"导出","en":"Exporter"}}],
                      "tools": [],
                      "plugins": []
                    }"""
                )
            )
            val runtime = api.getPluginRuntime("bot-1")
            assertEquals("#10B981", runtime.themeTokens["--rok-blue-accent"])
            assertEquals(1, runtime.slots["home.banner"]?.size)
            assertEquals("/export", runtime.slashCommands.first().command)
            val req1 = server.takeRequest()
            assertEquals("GET", req1.method)
            assertEquals("/local/plugins/runtime?agentId=bot-1", req1.path)

            // 2. POST /local/plugins/:id/action
            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"ok":true,"toast":{"zh":"已应用","en":"Applied"},"insertText":"Please review"}"""
                )
            )
            val actionRes = api.executePluginAction("markdown-exporter", actionId = "export-transcript", agentId = "bot-1")
            assertEquals("Please review", actionRes.insertText)
            assertEquals("Applied", actionRes.toast?.en)
            assertEquals("/local/plugins/markdown-exporter/action", server.takeRequest().path)

            // 3. POST /local/plugins/custom
            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"ok":true,"id":"my-plugin","plugin":{"id":"my-plugin","name":"My Plugin","enabled":true}}"""
                )
            )
            val customRes = api.createCustomPlugin(buildJsonObject { put("id", "my-plugin") })
            assertEquals("my-plugin", customRes.id)
            assertEquals("/local/plugins/custom", server.takeRequest().path)

            // 4. GET /local/models/presets + POST /local/models/quick-connect
            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"ok":true,"presets":[{"id":"ollama-local","name":"Ollama 本地模型","apiFormat":"openai","baseUrl":"http://host.docker.internal:11434/v1","requiresKey":false,"models":["qwen2.5:7b"],"badge":"Local · No Key","description":"Local Ollama","descriptionZh":"本地 Ollama","docsUrl":"https://ollama.com/"}]}"""
                )
            )
            val presets = api.getModelPresets()
            assertEquals(1, presets.size)
            assertFalse(presets.first().requiresKey)
            assertEquals("/local/models/presets", server.takeRequest().path)

            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"ok":true,"presetId":"ollama-local","providerId":"prov-ollama-local","profileId":"prof-ollama-local-qwen2-5-7b","profileIds":["prof-ollama-local-qwen2-5-7b"],"defaultRouteChanged":true,"configured":true}"""
                )
            )
            val qcRes = api.quickConnectModelPreset("ollama-local", model = "qwen2.5:7b", setAsDefault = true)
            assertTrue(qcRes.defaultRouteChanged)
            assertEquals("prof-ollama-local-qwen2-5-7b", qcRes.profileId)
            assertEquals("/local/models/quick-connect", server.takeRequest().path)

            // 5. Webhooks CRUD + test + logs
            server.enqueue(
                MockResponse().setResponseCode(201).setBody(
                    """{"ok":true,"id":"wh-1","secret":"sec-abc","webhook":{"id":"wh-1","agentId":"bot-1","name":"Deploy Hook","direction":"both","targetUrl":"https://example.com/hook","events":["task.completed"],"enabled":true,"inboundUrl":"/webhooks/trigger/wh-1","createdAtMs":1000}}"""
                )
            )
            val whCreate = api.createWebhook("Deploy Hook", agentId = "bot-1", direction = "both", targetUrl = "https://example.com/hook", events = listOf("task.completed"))
            assertEquals("sec-abc", whCreate.secret)
            assertEquals("/webhooks/trigger/wh-1", whCreate.webhook?.inboundUrl)
            assertEquals("/local/webhooks", server.takeRequest().path)

            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"ok":true,"delivery":{"id":"d1","webhookId":"wh-1","statusCode":200,"ok":true,"latencyMs":42}}"""
                )
            )
            val testRes = api.testWebhook("wh-1")
            assertTrue(testRes.ok)
            assertEquals(200, testRes.delivery?.statusCode)
            assertEquals("/local/webhooks/wh-1/test", server.takeRequest().path)

            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"ok":true,"logs":[{"id":"d1","webhookId":"wh-1","statusCode":200,"ok":true,"latencyMs":42,"receivedAtMs":123456}]}"""
                )
            )
            val logs = api.getWebhookLogs("wh-1")
            assertEquals(1, logs.size)
            assertEquals(42L, logs.first().latencyMs)
            assertEquals("/local/webhooks/wh-1/logs", server.takeRequest().path)

            // 6. Routine triggerType="webhook", AutomationWebhookCredential, and getAgentExchange
            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"id":"auto-wh-1","name":"Deploy Hook","triggerType":"webhook","cron":"","enabled":true,"prompt":"Summarize deploy","agentId":"bot-1"}"""
                )
            )
            val createdAuto = api.createAgentAutomation(
                agentId = "bot-1",
                name = "Deploy Hook",
                cron = "",
                prompt = "Summarize deploy",
                triggerType = "webhook",
                unattendedPolicy = "allow-read-only"
            )
            assertEquals("webhook", createdAuto.triggerType)
            assertEquals("", createdAuto.cron)
            val createAutoReq = server.takeRequest()
            assertEquals("/api/createAgentAutomation", createAutoReq.path)
            val createAutoBody = createAutoReq.body.readUtf8()
            assertTrue(createAutoBody.contains("\"triggerType\":\"webhook\""))
            assertTrue(createAutoBody.contains("\"unattendedPolicy\":\"allow-read-only\""))

            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"ok":true,"automation":{"id":"auto-loc-1","name":"Local Check","triggerType":"cron","cron":"0 9 * * *","enabled":true,"prompt":"Run","agentId":"bot-1","unattendedPolicy":"skip"}}"""
                )
            )
            val createdLocal = api.createLocalAutomation(
                agentId = "bot-1",
                name = "Local Check",
                triggerType = "cron",
                cron = "0 9 * * *",
                prompt = "Run",
                unattendedPolicy = "skip"
            )
            assertEquals("skip", createdLocal.unattendedPolicy)
            val localCreateReq = server.takeRequest()
            assertEquals("/local/automations", localCreateReq.path)
            assertTrue(localCreateReq.body.readUtf8().contains("\"unattendedPolicy\":\"skip\""))

            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"ok":true,"automation":{"id":"auto-loc-1","name":"Local Check","triggerType":"cron","cron":"0 9 * * *","enabled":true,"prompt":"Run","agentId":"bot-1","unattendedPolicy":"allow-all"}}"""
                )
            )
            val updatedLocal = api.updateLocalAutomation(
                automationId = "auto-loc-1",
                unattendedPolicy = "allow-all"
            )
            assertEquals("allow-all", updatedLocal.unattendedPolicy)
            val localUpdateReq = server.takeRequest()
            assertEquals("/local/automations/auto-loc-1", localUpdateReq.path)
            assertTrue(localUpdateReq.body.readUtf8().contains("\"unattendedPolicy\":\"allow-all\""))

            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"automationId":"auto-wh-1","webhookId":"wh-9","url":"/webhooks/trigger/wh-9","webhookUrl":"/webhooks/trigger/wh-9","secret":"sec-xyz","key":"sec-xyz","header":"Authorization: Bearer sec-xyz"}"""
                )
            )
            val cred: AutomationWebhookCredential = api.getAutomationWebhookCredential("bot-1", "auto-wh-1")
            assertEquals("/webhooks/trigger/wh-9", cred.resolvedUrl)
            assertEquals("sec-xyz", cred.resolvedKey)
            assertEquals("Authorization: Bearer sec-xyz", cred.resolvedHeader)
            assertEquals("/api/getAutomationWebhookCredential", server.takeRequest().path)
            assertEquals("https://box.rokbot.test/webhooks/trigger/wh-9", buildAbsoluteWebhookUrl("https://box.rokbot.test/", cred.resolvedUrl))

            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"entries":[{"kind":"message","id":"m1","role":"assistant","text":"Done","timestampMs":1001}]}"""
                )
            )
            val exchange = api.getAgentExchange("bot-1", "bot-2", limit = 60)
            assertEquals(1, exchange.size)
            assertEquals("m1", exchange.first().id)
            assertEquals("/api/getAgentExchange", server.takeRequest().path)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `usage parser supports host v2 totals dimensions and bucket model arrays`() {
        val payload = json.parseToJsonElement(
            """
            {
              "ok": true,
              "version": 2,
              "scope": "self",
              "totals": {
                "total": 1560870,
                "input": 1400000,
                "output": 160870,
                "requests": 42,
                "cost": 1.25
              },
              "previousTotals": {
                "total": 780435,
                "requests": 21,
                "cost": 0.60
              },
              "dimensions": {
                "model": [
                  {"key": "deepseek-chat", "label": "deepseek-chat", "total": 1200000, "requests": 30, "cost": 0.90}
                ],
                "kind": [
                  {"key": "chat", "label": "chat", "total": 1560870, "requests": 42, "cost": 1.25}
                ],
                "agent": [
                  {"key": "main", "label": "RokBot", "total": 1560870, "requests": 42, "cost": 1.25}
                ]
              },
              "buckets": [
                {
                  "start": "2026-12-18",
                  "total": 1560870,
                  "requests": 42,
                  "models": [{"model": "deepseek-chat", "total": 1200000}]
                }
              ]
            }
            """.trimIndent()
        ).jsonObject

        val parsed = parseUsageReportJson(payload, "self", usedLegacyFallback = false)
        assertEquals(1560870L, parsed.tokens)
        assertEquals(1400000L, parsed.inputTokens)
        assertEquals(160870L, parsed.outputTokens)
        assertEquals(42L, parsed.requests)
        assertEquals(1.25, parsed.costUsd, 0.001)
        assertEquals(780435L, parsed.prevTokens)
        assertEquals("deepseek-chat", parsed.models.first().key)
        assertEquals(1200000L, parsed.models.first().totalTokens)
        assertEquals("main", parsed.agents.first().agentId)
        assertEquals("RokBot", parsed.agents.first().agentName)
        assertEquals("2026-12-18", parsed.buckets.first().label)
        assertEquals(1200000L, parsed.buckets.first().byModel["deepseek-chat"])
    }

    @Test
    fun `rich preview tokenizer preserves bold code and handles truncated markers`() {
        val tokens = TranscriptNormalizer.parseInlineRichTokens("- **杭州** `3~6°C` *小雨* [天气](https://w.example)")
        assertEquals(
            listOf(
                TranscriptNormalizer.RichPreviewToken(TranscriptNormalizer.RichPreviewSpanKind.BOLD, "杭州"),
                TranscriptNormalizer.RichPreviewToken(TranscriptNormalizer.RichPreviewSpanKind.TEXT, " "),
                TranscriptNormalizer.RichPreviewToken(TranscriptNormalizer.RichPreviewSpanKind.CODE, "3~6°C"),
                TranscriptNormalizer.RichPreviewToken(TranscriptNormalizer.RichPreviewSpanKind.TEXT, " "),
                TranscriptNormalizer.RichPreviewToken(TranscriptNormalizer.RichPreviewSpanKind.ITALIC, "小雨"),
                TranscriptNormalizer.RichPreviewToken(TranscriptNormalizer.RichPreviewSpanKind.TEXT, " 天气")
            ),
            tokens
        )
        val truncated = TranscriptNormalizer.parseInlineRichTokens("**杭州今天阴有雨")
        assertEquals(
            listOf(TranscriptNormalizer.RichPreviewToken(TranscriptNormalizer.RichPreviewSpanKind.BOLD, "杭州今天阴有雨")),
            truncated
        )
        val voiceParsed = TranscriptNormalizer.parseRichPreviewText("[Voice note]: [轻快]第二条来了，听听看")
        assertEquals(TranscriptNormalizer.PreviewMediaKind.VOICE, voiceParsed.mediaKind)
        assertEquals(listOf("轻快"), voiceParsed.toneTags)
        assertEquals("第二条来了，听听看", voiceParsed.body)
        val whisperParsed = TranscriptNormalizer.parseRichPreviewText("[小声呢喃] 对不起嘛……刚才是我")
        assertEquals(null, whisperParsed.mediaKind)
        assertEquals(listOf("小声呢喃"), whisperParsed.toneTags)
        assertEquals("对不起嘛……刚才是我", whisperParsed.body)
    }

    @Test
    fun `android notification fallback routes background and non-active bot events`() {
        assertFalse(
            dev.rokbot.app.data.repo.ChatRepository.shouldDeliverFallbackNotification(
                type = "reply",
                agentId = "main",
                isForeground = true,
                viewingAgentId = "main"
            )
        )
        assertTrue(
            dev.rokbot.app.data.repo.ChatRepository.shouldDeliverFallbackNotification(
                type = "reply",
                agentId = "bot-2",
                isForeground = true,
                viewingAgentId = "main"
            )
        )
        assertTrue(
            dev.rokbot.app.data.repo.ChatRepository.shouldDeliverFallbackNotification(
                type = "reply",
                agentId = "main",
                isForeground = false,
                viewingAgentId = "main"
            )
        )
        assertTrue(
            dev.rokbot.app.data.repo.ChatRepository.shouldDeliverFallbackNotification(
                type = "test",
                agentId = "main",
                isForeground = true,
                viewingAgentId = "main"
            )
        )
    }
}
