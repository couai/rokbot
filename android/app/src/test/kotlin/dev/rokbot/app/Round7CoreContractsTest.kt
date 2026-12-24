package dev.rokbot.app

import android.content.Context
import androidx.compose.ui.graphics.Color
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.model.*
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.repo.HomeGroupKey
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.components.AvatarCropMath
import dev.rokbot.app.ui.components.BotHues
import dev.rokbot.app.ui.components.normalizeShapeKey
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.addJsonObject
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
class Round7CoreContractsTest {

    private val json = HostEventDecoder.json

    @Test
    fun `search DTOs decode both matches with coverage and legacy items fallback`() {
        val agentsRaw = """
            {
              "bots": [{"agentId": "b1", "name": "Ops Bot", "isGroup": false}],
              "matches": [
                {
                  "agentId": "b1",
                  "agentName": "Ops Bot",
                  "entryId": "e42",
                  "seq": 42,
                  "role": "assistant",
                  "snippet": "Deploy completed",
                  "matchStart": 0,
                  "matchEnd": 6,
                  "timestamp": 1734076000000
                }
              ],
              "coverage": { "kind": "resumable", "continuation": "cur-2" }
            }
        """.trimIndent()
        val decodedAgents = json.decodeFromString<SearchAgentsResponse>(agentsRaw).normalized()
        assertEquals(1, decodedAgents.bots.size)
        assertEquals("Ops Bot", decodedAgents.bots[0].name)
        assertEquals(1, decodedAgents.resolvedMatches.size)
        assertEquals(1, decodedAgents.items.size)
        assertEquals("assistant", decodedAgents.resolvedMatches[0].role)
        assertEquals(42L, decodedAgents.resolvedMatches[0].seq)
        assertEquals(0, decodedAgents.resolvedMatches[0].matchStart)
        assertEquals(6, decodedAgents.resolvedMatches[0].matchEnd)
        assertEquals(1734076000000L, decodedAgents.resolvedMatches[0].effectiveTimestampMs)
        assertEquals("resumable", decodedAgents.coverage?.kind)
        assertEquals("cur-2", decodedAgents.effectiveContinuation)

        val legacyAgents = json.decodeFromString<SearchAgentsResponse>(
            """{"items":[{"agentId":"b2","entryId":"e1","snippet":"hi","timestampMs":1234}]}"""
        ).normalized()
        assertEquals(1, legacyAgents.resolvedMatches.size)
        assertEquals("b2", legacyAgents.matches[0].agentId)

        val mediaRaw = """
            {
              "matches": [{"agentId":"b1","entryId":"m1","path":"/a.pdf","fileName":"a.pdf","mimeType":"application/pdf","kind":"file","timestampMs":5000}],
              "coverage": {"kind": "recent", "continuation": "m-cur"}
            }
        """.trimIndent()
        val decodedMedia = json.decodeFromString<SearchMediaResponse>(mediaRaw).normalized()
        assertEquals(1, decodedMedia.resolvedMatches.size)
        assertEquals("a.pdf", decodedMedia.items[0].fileName)
        assertEquals("m-cur", decodedMedia.effectiveContinuation)

        val convRaw = """
            {
              "matches": [{"entryId":"e9","seq":9,"role":"user","snippet":"hello world","matchStart":0,"matchEnd":5,"timestampMs":9999}],
              "isComplete": false,
              "nextBeforeSeq": 8
            }
        """.trimIndent()
        val decodedConv = json.decodeFromString<SearchConversationResponse>(convRaw).normalized()
        assertEquals(1, decodedConv.resolvedMatches.size)
        assertEquals("user", decodedConv.items[0].role)
        assertEquals(9L, decodedConv.items[0].seq)
        assertFalse(decodedConv.isComplete)
        assertEquals(8L, decodedConv.nextBeforeSeq)
    }

    @Test
    fun `avatar generate DTO parses node host success, structured error, string error, and legacy fields`() {
        val nodeSuccess = json.decodeFromString<AvatarGenerateResponse>(
            """{"success":{"imageData":"iVBORw0KGgo=","mimeType":"image/png"}}"""
        ).normalized()
        assertEquals("iVBORw0KGgo=", nodeSuccess.resolvedImageBase64)
        assertEquals("iVBORw0KGgo=", nodeSuccess.imageBase64)
        assertEquals("image/png", nodeSuccess.resolvedMimeType)
        assertNull(nodeSuccess.parsedError)

        val structuredErr = json.decodeFromString<AvatarGenerateResponse>(
            """{"error":{"error":"Model restricted","modelRestricted":true,"contentSafetyBlocked":false,"providerStatusCode":403}}"""
        )
        assertNull(structuredErr.resolvedImageBase64)
        assertEquals("Model restricted", structuredErr.errorMessage)
        assertTrue(structuredErr.isModelRestricted)
        assertFalse(structuredErr.isContentSafetyBlocked)
        assertEquals(403, structuredErr.parsedError?.providerStatusCode)

        val safetyErr = json.decodeFromString<AvatarGenerateResponse>(
            """{"error":{"error":"Blocked by safety","contentSafetyBlocked":true}}"""
        )
        assertTrue(safetyErr.isContentSafetyBlocked)

        val stringErr = json.decodeFromString<AvatarGenerateResponse>("""{"error":"Timeout"}""")
        assertEquals("Timeout", stringErr.errorMessage)

        val dataUrlResp = json.decodeFromString<AvatarGenerateResponse>(
            """{"dataUrl":"data:image/webp;base64,UklGRg=="}"""
        ).normalized()
        assertEquals("UklGRg==", dataUrlResp.resolvedImageBase64)
        assertEquals("image/webp", dataUrlResp.resolvedMimeType)
    }

    @Test
    fun `voice options, preference wire key id, and replay DTOs match host contract`() = runTest {
        val opts = json.decodeFromString<VoiceOptionsResponse>(
            """{"enabled":true,"automatic":true,"voices":[{"id":"alloy","name":"Alloy"}],"speed":{"min":0.5,"max":2.0,"default":1.0}}"""
        )
        assertTrue(opts.automatic)
        assertEquals(1, opts.voices.size)
        assertEquals(0.5f, opts.speed.min)
        assertEquals(2.0f, opts.speed.max)
        assertEquals(1.0f, opts.speed.default)

        val server = MockWebServer()
        server.start()
        try {
            server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true,"applied":true}"""))
            server.enqueue(
                MockResponse().setResponseCode(200)
                    .setBody("""{"ok":true,"audioBase64":"UklGRg==","mimeType":"audio/wav","cache":"hit"}""")
            )
            server.enqueue(
                MockResponse().setResponseCode(200)
                    .setBody("""{"success":{"imageData":"QUJD","mimeType":"image/png"}}""")
            )

            val ctx = ApplicationProvider.getApplicationContext<Context>()
            val baseUrl = server.url("").toString().trimEnd('/')
            val api = HostApiService(
                context = ctx,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "tok-test" }
            )

            val prefResp = api.setVoicePreference("bot-1", "alloy", 1.25f)
            assertTrue(prefResp.applied)
            val prefReq = server.takeRequest()
            val prefBody = json.parseToJsonElement(prefReq.body.readUtf8()).jsonObject
            assertEquals("bot-1", prefBody["agentId"]?.str)
            val voiceObj = prefBody["voice"]!!.jsonObject
            assertEquals("alloy", voiceObj["id"]?.str)
            assertNull(voiceObj["voiceId"])

            val replayResp = api.replayVoiceTurn("bot-1", "assistant", "Hello there", "alloy", 1.1f)
            assertEquals("UklGRg==", replayResp.resolvedAudioBase64)
            assertEquals("hit", replayResp.cache)
            val replayReq = server.takeRequest()
            assertEquals("/local/voice/replay", replayReq.path)

            val genResp = api.generateAvatar("cyber cat", "bot-1")
            assertEquals("QUJD", genResp.resolvedImageBase64)
            val genReq = server.takeRequest()
            val genBody = json.parseToJsonElement(genReq.body.readUtf8()).jsonObject
            assertEquals("cyber cat", genBody["subject"]?.str)
            assertEquals("cyber cat", genBody["prompt"]?.str)
            assertEquals("1:1", genBody["aspectRatio"]?.str)
            assertEquals("bot-1", genBody["agentId"]?.str)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `normalizer parses voice-call and voice-call-receipt, preserves replyCount and branched, strips markdown`() {
        val voiceCallEntry = TranscriptEntry(
            kind = "voice-call",
            id = "vc-1",
            seq = 10,
            timestampMs = 5000L,
            call = VoiceCallRecord(
                callId = "call-abc",
                durationMs = 134_000L,
                startedAtMs = 5000L,
                endedAtMs = 139_000L,
                ending = "hung-up",
                description = "Release review",
                turns = listOf(
                    VoiceCallTurn(id = "t1", speaker = "user", text = "Ready to ship?", atMs = 6000L),
                    VoiceCallTurn(id = "t2", speaker = "assistant", text = "All tests green.", atMs = 9000L)
                )
            )
        )
        val sendReceiptEntry = TranscriptEntry(
            kind = "send-message",
            id = "vc-2",
            seq = 11,
            timestampMs = 10_000L,
            message = buildJsonObject {
                put("type", "voice-call-receipt")
                put("callId", "call-xyz")
                put("durationMs", 45_000L)
                put("summary", "Quick sync")
                putJsonArray("turns") {
                    addJsonObject {
                        put("speaker", "user")
                        put("text", "Status?")
                        put("timestampMs", 10_100L)
                    }
                }
            }
        )
        val msgWithThread = TranscriptEntry(
            kind = "message",
            id = "m-1",
            seq = 12,
            timestampMs = 12_000L,
            role = "assistant",
            content = "Main reply",
            branched = false
        )
        val branchedMsg = TranscriptEntry(
            kind = "message",
            id = "m-2",
            seq = 13,
            timestampMs = 13_000L,
            role = "user",
            content = "Branched turn",
            branched = true
        )

        val normalized = TranscriptNormalizer.normalizeTranscript(
            entries = listOf(voiceCallEntry, sendReceiptEntry, msgWithThread, branchedMsg),
            threadCounts = mapOf("m-1" to 4)
        )
        assertEquals(3, normalized.size)
        val r1 = normalized[0] as NormalizedChatItem.VoiceCallReceipt
        assertEquals("call-abc", r1.callId)
        assertEquals(134_000L, r1.durationMs)
        assertEquals(2, r1.turns.size)
        assertEquals("Release review", r1.summary)
        assertFalse(r1.isDeletable)

        val r2 = normalized[1] as NormalizedChatItem.VoiceCallReceipt
        assertEquals("call-xyz", r2.callId)
        assertEquals(1, r2.turns.size)
        assertFalse(TranscriptNormalizer.isDeletable(sendReceiptEntry))

        val b1 = normalized[2] as NormalizedChatItem.MessageBubble
        assertEquals(4, b1.replyCount)
        assertFalse(b1.branched)

        val withBranched = TranscriptNormalizer.normalizeTranscript(
            entries = listOf(branchedMsg),
            includeBranched = true
        )
        assertEquals(1, withBranched.size)
        assertTrue((withBranched[0] as NormalizedChatItem.MessageBubble).branched)

        val stripped = TranscriptNormalizer.stripMarkdownForPreview("## **Deploy** `v2.1` [notes](https://example.com)")
        assertEquals("Deploy v2.1 notes", stripped)

        val agentPreview = TranscriptNormalizer.buildAgentPreview(
            agent = AgentSummary(id = "a1", name = "Bot", lastMessagePreview = "**Hello** _world_ `ok`"),
            groupKey = HomeGroupKey.READ,
            allAgents = emptyList(),
            isZh = false
        )
        assertEquals("Hello world ok", agentPreview)
    }

    @Test
    fun `shape and color normalization unify legacy aliases, Tailwind hexes, BotHues, and crop math`() {
        assertEquals("blob", normalizeShapeKey("circle"))
        assertEquals("blob", normalizeShapeKey("blob"))
        assertEquals("tile", normalizeShapeKey("square"))
        assertEquals("squircle", normalizeShapeKey("squircle"))
        assertEquals("tile", normalizeShapeKey("rounded"))
        assertEquals("tile", normalizeShapeKey("tile"))
        assertEquals("hex", normalizeShapeKey("hexagon"))
        assertEquals("hex", normalizeShapeKey("hex"))

        assertEquals("blue", AvatarHelpers.canonicalColorId("#3B82F6"))
        assertEquals("blue", AvatarHelpers.canonicalColorId("#1084FE"))
        assertEquals("violet", AvatarHelpers.canonicalColorId("#8B5CF6"))
        assertEquals("violet", AvatarHelpers.canonicalColorId("purple"))
        assertEquals("magenta", AvatarHelpers.canonicalColorId("#EC4899"))
        assertEquals("orange", AvatarHelpers.canonicalColorId("#F59E0B"))
        assertEquals("green", AvatarHelpers.canonicalColorId("#10B981"))
        assertEquals("cyan", AvatarHelpers.canonicalColorId("#06B6D4"))
        assertEquals("red", AvatarHelpers.canonicalColorId("#EF4444"))
        assertEquals(Color(0xFFFFD400), AvatarHelpers.parseColor("lemon"))
        assertEquals(7, AvatarHelpers.corePalette.size)
        assertEquals(12, AvatarHelpers.allPalette.size)

        assertEquals(10, BotHues.lightPalette.size)
        assertEquals(10, BotHues.darkPalette.size)
        assertEquals("purple", BotHues.resolveHueId("violet"))
        assertEquals("blue", BotHues.resolveHueId("#3B82F6"))
        assertEquals("yellow", BotHues.resolveHueId("lemon"))

        assertEquals(4, AvatarCropMath.computeInSampleSize(8000, 6000, 2048))
        val bounds = AvatarCropMath.computeSourceCropBounds(
            imageWidth = 1000,
            imageHeight = 500,
            zoom = 1.0f,
            offsetX = 0f,
            offsetY = 0f,
            viewportPx = 272f
        )
        assertEquals(500, bounds.width)
        assertEquals(500, bounds.height)
        assertEquals(250, bounds.left)
        assertEquals(0, bounds.top)
    }

    @Test
    fun `suggestion settings, sidebar section title normalization, and extended HostSettings serialize cleanly`() {
        val raw = """
            {
              "enabled": true,
              "aiEnabled": false,
              "completionEnabled": true,
              "learningEnabled": true,
              "localCompletionEnabled": false,
              "quickPhrases": [{"id": "p1", "text": "Summarize this"}],
              "updatedAt": 1734076000000
            }
        """.trimIndent()
        val parsed = json.decodeFromString<SuggestionSettings>(raw)
        assertTrue(parsed.enabled)
        assertFalse(parsed.aiEnabled)
        assertFalse(parsed.localCompletionEnabled)
        assertEquals(1, parsed.quickPhrases.size)
        assertEquals("Summarize this", parsed.quickPhrases[0].text)
        assertEquals("1734076000000", parsed.updatedAt?.content)

        val isoSettings = json.decodeFromString<SuggestionSettings>(
            """{"enabled":false,"quickPhrases":[{"id":"p2","text":"Run checks"}],"updatedAt":"2026-12-13T09:20:24.071Z"}"""
        )
        assertFalse(isoSettings.enabled)
        assertEquals("2026-12-13T09:20:24.071Z", isoSettings.updatedAt?.content)

        val isoPhrases = json.decodeFromString<QuickPhrasesResponse>(
            """{"ok":true,"quickPhrases":[{"id":"p2","text":"Run checks"}],"updatedAt":"2026-12-13T09:20:24.071Z"}"""
        )
        assertTrue(isoPhrases.ok)
        assertEquals(1, isoPhrases.quickPhrases.size)
        assertEquals("2026-12-13T09:20:24.071Z", isoPhrases.updatedAt?.content)

        val sec = SidebarSection(id = "s1", title = "  Team\n\tEngineering   Ops   Extra Long Name Over Limit  ")
        assertTrue(sec.displayTitle.length <= 32)
        assertFalse(sec.displayTitle.contains("\n"))
        assertFalse(sec.displayTitle.contains("  "))

        val hs = HostSettings(
            collapsedSectionIds = listOf("sec-1", "read"),
            hapticFeedbackEnabled = false,
            botColorInChatEnabled = true,
            notificationSound = "ping-4-chime-a",
            playNotificationSound = false
        )
        val roundTrip = json.decodeFromString<HostSettings>(json.encodeToString(hs))
        assertEquals(listOf("sec-1", "read"), roundTrip.collapsedSectionIds)
        assertFalse(roundTrip.hapticFeedbackEnabled)
        assertTrue(roundTrip.botColorInChatEnabled)
        assertEquals("ping-4-chime-a", roundTrip.notificationSound)
        assertFalse(roundTrip.playNotificationSound)
    }
}
