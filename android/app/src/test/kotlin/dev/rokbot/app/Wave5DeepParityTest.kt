package dev.rokbot.app

import android.content.Context
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.AutomationItem
import dev.rokbot.app.data.model.AutomationRunsPage
import dev.rokbot.app.data.model.BotTemplateItem
import dev.rokbot.app.data.model.CanvasItem
import dev.rokbot.app.data.model.DeviceInfo
import dev.rokbot.app.data.model.LibraryLinkItem
import dev.rokbot.app.data.model.LibraryPageItem
import dev.rokbot.app.data.model.SkillDiffResponse
import dev.rokbot.app.data.model.SkillReviewItem
import dev.rokbot.app.data.model.ThreadSummaryItem
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.model.TrayItem
import dev.rokbot.app.data.model.UnifiedLibraryResponse
import dev.rokbot.app.data.model.VaultSecretItem
import dev.rokbot.app.data.remote.HostEvent
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.remote.SseFrame
import dev.rokbot.app.data.remote.buildUpdateVaultSecretPayload
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.VOICE_ISLAND_HEIGHT_DP
import dev.rokbot.app.ui.chat.VOICE_RUBBER_BAND_DAMPING
import dev.rokbot.app.ui.chat.VOICE_RUBBER_BAND_STIFFNESS
import dev.rokbot.app.ui.chat.VoiceCallSessionController
import dev.rokbot.app.ui.chat.applyVoiceRubberBandOffset
import dev.rokbot.app.ui.chat.cards.formatMoney
import dev.rokbot.app.ui.detail.appendCanvasThemeQuery
import dev.rokbot.app.ui.detail.buildUnifiedLineDiff
import dev.rokbot.app.ui.detail.buildVisualCron
import dev.rokbot.app.ui.detail.describeRoutineTrigger
import dev.rokbot.app.ui.detail.detectRoutineTzMismatch
import dev.rokbot.app.ui.detail.extractTemplateShareId
import dev.rokbot.app.ui.home.isMainBot
import dev.rokbot.app.ui.settings.readDeviceToolPermissionGranted
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave5DeepParityTest {

    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
    }

    @Test
    fun versionBumpIsV0118() {
        assertTrue(Regex("""^\d+\.\d+\.\d+""").containsMatchIn(BuildConfig.VERSION_NAME))
        assertTrue(BuildConfig.VERSION_CODE >= 18)
    }

    @Test
    fun voiceIslandPhysicsControllerAndTransferEvent() {
        assertEquals(76.dp, VOICE_ISLAND_HEIGHT_DP)
        assertEquals(300f, VOICE_RUBBER_BAND_STIFFNESS, 0.001f)
        assertEquals(30f, VOICE_RUBBER_BAND_DAMPING, 0.001f)

        val offset = applyVoiceRubberBandOffset(300f, maxExtentPx = 240f)
        assertTrue(offset > 0f && offset < 240f)
        assertEquals(0f, applyVoiceRubberBandOffset(0f), 0.001f)

        val controller = VoiceCallSessionController()
        val a1 = AgentSummary(id = "bot-1", name = "Alpha")
        val a2 = AgentSummary(id = "bot-2", name = "Beta")
        controller.startOrExpandCall(a1, listOf(a1, a2), "https://host.local")
        assertTrue(controller.isCallActiveFor("bot-1"))
        assertFalse(controller.isMuted)
        controller.toggleMute()
        assertTrue(controller.isMuted)

        controller.updateTransferredAgent(a2)
        assertTrue(controller.isCallActiveFor("bot-2"))
        assertFalse(controller.isCallActiveFor("bot-1"))

        val frame = SseFrame(
            event = "voice.transferred",
            data = """{"channel":"voice.transferred","payload":{"callId":"c-1","fromAgentId":"bot-1","toAgentId":"bot-2","toAgentName":"Beta","handoffGreeting":"Hello from Beta"}}"""
        )
        val decoded = HostEventDecoder.decodeEventFrame(frame)
        assertTrue(decoded is HostEvent.VoiceTransferred)
        val xfer = decoded as HostEvent.VoiceTransferred
        assertEquals("c-1", xfer.callId)
        assertEquals("bot-2", xfer.toAgentId)
        assertEquals("Beta", xfer.toAgentName)
        assertEquals("Hello from Beta", xfer.handoffGreeting)
    }

    @Test
    fun routinesBuilderTimeZoneMismatchAndPaginatedRuns() {
        assertEquals("30 * * * *", buildVisualCron("hourly", 9, 30, 1))
        assertEquals("15 8 * * *", buildVisualCron("daily", 8, 15, 1))
        assertEquals("0 9 * * 1-5", buildVisualCron("weekdays", 9, 0, 1))
        assertEquals("45 18 * * 5", buildVisualCron("weekly", 18, 45, 5))

        val items = listOf(
            AutomationItem(id = "a1", name = "Morning", triggerType = "cron", cron = "0 9 * * *", timeZone = "Asia/Tokyo"),
            AutomationItem(id = "a2", name = "Hook", triggerType = "webhook", timeZone = "UTC"),
            AutomationItem(id = "a3", name = "Evt", triggerType = "event", triggerDescription = "On message"),
            AutomationItem(id = "a4", name = "Man", triggerType = "manual")
        )
        val mismatch = detectRoutineTzMismatch(items, deviceTz = "America/Los_Angeles")
        assertNotNull(mismatch)
        assertEquals("a1", mismatch?.id)
        assertNull(detectRoutineTzMismatch(items, deviceTz = "Asia/Tokyo"))

        assertEquals("When webhook is triggered", describeRoutineTrigger(items[1], isZh = false))
        assertEquals("On message", describeRoutineTrigger(items[2], isZh = false))
        assertEquals("Manual trigger", describeRoutineTrigger(items[3], isZh = false))

        val runsJson = """{"ok":true,"runs":[{"id":"r1","automationId":"a1","status":"success","startedAtMs":1000,"finishedAtMs":2500,"output":"done"}],"nextCursor":"10"}"""
        val page = HostEventDecoder.json.decodeFromString<AutomationRunsPage>(runsJson)
        assertEquals(1, page.runs.size)
        assertEquals("10", page.nextCursor)
        assertEquals(1500L, page.runs.first().effectiveDurationMs)
    }

    @Test
    fun unifiedLibraryAndCanvasThemeQuery() {
        val lightUrl = appendCanvasThemeQuery("https://host.local/canvas/app/cnv-1", isDark = false)
        val darkUrl = appendCanvasThemeQuery("https://host.local/canvas/app/cnv-1?foo=bar", isDark = true)
        assertTrue(lightUrl.contains("theme=light"))
        assertTrue(darkUrl.contains("theme=dark") && darkUrl.contains("foo=bar"))

        val libJson = """{"ok":true,"items":[{"id":"cnv-1","kind":"canvas","agentId":"main","title":"Dashboard","pinned":true,"createdAtMs":10,"updatedAtMs":20}],"counts":{"all":1,"file":0,"doc":0,"canvas":1,"link":0,"page":0},"nextCursor":null}"""
        val lib = HostEventDecoder.json.decodeFromString<UnifiedLibraryResponse>(libJson)
        assertEquals(1, lib.items.size)
        assertEquals("canvas", lib.items.first().kind)
        assertEquals(1, lib.counts["canvas"])

        val link = HostEventDecoder.json.decodeFromString<LibraryLinkItem>("""{"id":"lnk-1","agentId":"main","url":"https://example.com","title":"Example","hostname":"example.com"}""")
        assertEquals("lnk-1", link.id)

        val page = HostEventDecoder.json.decodeFromString<LibraryPageItem>("""{"id":"pg-1","agentId":"main","slug":"notes","title":"Notes","content":"# Hi","public":true,"publicUrl":"https://h/canvas/tok"}""")
        assertTrue(page.public)

        val canvas = HostEventDecoder.json.decodeFromString<CanvasItem>("""{"id":"cnv-1","agentId":"main","title":"Board","html":"<h1>Hi</h1>","visibility":"public"}""")
        assertEquals("public", canvas.visibility)
    }

    @Test
    fun skillsDiffReviewsAndBotTemplatesShareImport() {
        val diff = buildUnifiedLineDiff("line1\nline2", "line1\nline2-edited\nline3")
        assertTrue(diff.contains(" line1"))
        assertTrue(diff.contains("-line2"))
        assertTrue(diff.contains("+line2-edited"))
        assertTrue(diff.contains("+line3"))

        val diffResp = HostEventDecoder.json.decodeFromString<SkillDiffResponse>(
            """{"ok":true,"skillId":"sk-1","fromVersion":1,"toVersion":2,"fromContent":"a","toContent":"b","diffUnified":"-a\n+b"}"""
        )
        assertEquals(2, diffResp.toVersion)

        val rev = HostEventDecoder.json.decodeFromString<SkillReviewItem>(
            """{"id":"srev-1","agentId":"main","skillName":"Coder","proposedContent":"new","previousContent":"old","status":"pending"}"""
        )
        assertEquals("pending", rev.status)

        assertEquals("sh-abc123", extractTemplateShareId("https://host.local/templates/sh-abc123?ref=1"))
        assertEquals("sh-xyz", extractTemplateShareId("sh-xyz"))

        val tpl = HostEventDecoder.json.decodeFromString<BotTemplateItem>(
            """{"id":"tpl-1","shareId":"sh-1","name":"Planner","skills":[{"name":"Plan","content":"steps"}],"public":true,"shareUrl":"https://h/templates/sh-1"}"""
        )
        assertEquals(1, tpl.skills.size)
        assertTrue(tpl.public)
    }

    @Test
    fun mainAgentBadgeTraysThreadsVaultAndDeviceTools() {
        val a1 = AgentSummary(id = "bot-a", name = "A", isMain = false)
        val a2 = AgentSummary(id = "bot-b", name = "B", isMain = true)
        assertFalse(isMainBot(a1, mainAgentId = "bot-b"))
        assertTrue(isMainBot(a2, mainAgentId = "bot-b"))

        val tray = HostEventDecoder.json.decodeFromString<TrayItem>(
            """{"id":"tray-1","category":"automation","severity":"error","title":"Run failed","body":"Timeout"}"""
        )
        assertEquals("error", tray.severity)

        val thread = HostEventDecoder.json.decodeFromString<ThreadSummaryItem>(
            """{"rootEntryId":"e-1","agentId":"main","agentName":"Rok","rootPreview":"Summary","replyCount":4,"unreadCount":1,"lastReplyAtMs":5000}"""
        )
        assertEquals(4, thread.replyCount)

        val secret = HostEventDecoder.json.decodeFromString<VaultSecretItem>(
            """{"id":"sec-1","name":"OpenAI","scope":"global","envVarName":"OPENAI_API_KEY","hasValue":true}"""
        )
        assertEquals("OPENAI_API_KEY", secret.envVarName)

        // Vault PATCH payload #1: metadata edit + clear envVarName, leave value untouched
        val patch1 = buildUpdateVaultSecretPayload(
            name = "OpenAI v2",
            value = null,
            scope = "agent",
            agentId = "bot-1",
            envVarName = "",
            clearEnvVarName = true,
            description = "Rotated"
        )
        assertEquals(kotlinx.serialization.json.JsonNull, patch1["envVarName"])
        assertFalse(patch1.containsKey("value"))
        assertEquals("bot-1", patch1["agentId"]?.toString()?.trim('"'))

        // Vault PATCH payload #2: switch to global (agentId: null), rotate value & envVarName
        val patch2 = buildUpdateVaultSecretPayload(
            name = "OpenAI v2",
            value = "new-tok",
            scope = "global",
            agentId = "bot-1",
            envVarName = "ROTATED_KEY",
            clearEnvVarName = false,
            description = "Rotated"
        )
        assertEquals(kotlinx.serialization.json.JsonNull, patch2["agentId"])
        assertEquals("new-tok", patch2["value"]?.toString()?.trim('"'))
        assertEquals("ROTATED_KEY", patch2["envVarName"]?.toString()?.trim('"'))

        val dev = HostEventDecoder.json.decodeFromString<DeviceInfo>(
            """{"id":"dev-1","deviceName":"Pixel 9","platform":"android","isCurrent":true,"lastSeenAtMs":999}"""
        )
        assertEquals("Pixel 9", dev.effectiveName)
        assertEquals(999L, dev.effectiveLastSeenMs)

        // Ensure runtime permission checks never throw on un-granted manifest permissions
        assertFalse(readDeviceToolPermissionGranted(context, "calendar"))
        assertFalse(readDeviceToolPermissionGranted(context, "contacts"))
        assertFalse(readDeviceToolPermissionGranted(context, "location"))
    }

    @Test
    fun normalizesRenderCardsAndSuppressesRawToolJson() {
        assertEquals("$12.50", formatMoney(12.5, "USD"))

        val directCard = TranscriptEntry(
            kind = "render-card",
            id = "rc-1",
            seq = 1L,
            timestampMs = 1000L,
            cardType = "weather",
            title = "San Francisco",
            data = buildJsonObject {
                put("location", "San Francisco")
                put("condition", "Sunny")
                put("temp", 21)
                put("unit", "C")
            }
        )
        val sendMsgCard = TranscriptEntry(
            kind = "send-message",
            id = "rc-2",
            seq = 2L,
            timestampMs = 2000L,
            message = buildJsonObject {
                put("type", "render-card")
                putJsonObject("card") {
                    put("cardType", "finance-quote")
                    put("title", "NVDA")
                    putJsonObject("data") {
                        put("symbol", "NVDA")
                        put("price", 135.42)
                        put("changePct", 2.4)
                        putJsonArray("sparkline") {
                            add(kotlinx.serialization.json.JsonPrimitive(130.0))
                            add(kotlinx.serialization.json.JsonPrimitive(135.42))
                        }
                    }
                }
            }
        )
        val rawToolCall = TranscriptEntry(
            kind = "tool-call",
            id = "tc-1",
            seq = 3L,
            timestampMs = 3000L,
            toolCallId = "call-1",
            name = "shell",
            input = buildJsonObject { put("cmd", "ls -la") }
        )
        val rawToolResult = TranscriptEntry(
            kind = "tool-result",
            id = "tr-1",
            seq = 4L,
            timestampMs = 3100L,
            toolCallId = "call-1",
            output = buildJsonObject { put("stdout", "secret raw json") }
        )

        assertFalse(TranscriptNormalizer.isDeletable(directCard))
        assertFalse(TranscriptNormalizer.isDeletable(sendMsgCard))

        val normalized = TranscriptNormalizer.normalizeTranscript(
            listOf(directCard, sendMsgCard, rawToolCall, rawToolResult)
        )
        val cards = normalized.filterIsInstance<NormalizedChatItem.RichCard>()
        assertEquals(2, cards.size)
        assertEquals("weather", cards[0].cardType)
        assertEquals("San Francisco", cards[0].title)
        assertEquals("finance-quote", cards[1].cardType)
        assertEquals("NVDA", cards[1].data["symbol"]?.toString()?.trim('"'))

        // Completed raw tool JSON must not become a MessageBubble
        assertEquals(0, normalized.filterIsInstance<NormalizedChatItem.MessageBubble>().size)
        val toolGroup = normalized.filterIsInstance<NormalizedChatItem.ToolGroup>().single()
        assertTrue(TranscriptNormalizer.extractCuaScreenshots(toolGroup).isEmpty())
    }

    @Test
    fun decodesMemoryV2AndBuildsUpdatePayloadWithoutSynthesizingEntriesIntoContent() {
        val mem = HostEventDecoder.json.decodeFromString<dev.rokbot.app.data.model.BotMemoryResponse>(
            """{
                "agentId": "bot-1",
                "content": "",
                "profile": "",
                "activeCount": 1,
                "archivedCount": 1,
                "learnEnabled": false,
                "lastExtractedAtMs": 1234,
                "lastDreamAtMs": 5678,
                "entries": [
                    {
                        "id": "m1",
                        "scope": "agent",
                        "category": "feedback",
                        "status": "active",
                        "content": "Prefer concise answers",
                        "confidence": 0.92,
                        "evidenceCount": 3,
                        "pinned": true,
                        "source": "auto_extract"
                    },
                    {
                        "id": "m2",
                        "scope": "agent",
                        "category": "fact",
                        "status": "archived",
                        "content": "Old note"
                    }
                ]
            }"""
        )
        assertEquals("", mem.resolvedContent)
        assertEquals(false, mem.learnEnabled)
        assertEquals(1, mem.activeCount)
        assertEquals(1, mem.archivedCount)
        assertEquals(2, mem.allEntries.size)
        assertEquals("feedback", mem.allEntries[0].category)
        assertTrue(mem.allEntries[0].pinned)
        assertEquals(3, mem.allEntries[0].evidenceCount)

        val payload = dev.rokbot.app.data.remote.buildUpdateMemoryItemPayload(
            category = "preference",
            status = "archived",
            content = "Updated",
            pinned = true
        )
        assertEquals("preference", payload["category"]?.toString()?.trim('"'))
        assertEquals("archived", payload["status"]?.toString()?.trim('"'))
        assertEquals("Updated", payload["content"]?.toString()?.trim('"'))
        assertEquals("true", payload["pinned"]?.toString())
        assertTrue(payload["title"] == null)

        val policyPayload = dev.rokbot.app.data.remote.buildUpdateAgentMemoryPolicyPayload(
            learnEnabled = false,
            sharedMemoryAccess = "read_only",
            externalProviderEnabled = false
        )
        assertEquals("false", policyPayload["learnEnabled"]?.toString())
        assertEquals("read_only", policyPayload["sharedMemoryAccess"]?.toString()?.trim('"'))
        assertEquals("false", policyPayload["externalProviderEnabled"]?.toString())
    }
}
