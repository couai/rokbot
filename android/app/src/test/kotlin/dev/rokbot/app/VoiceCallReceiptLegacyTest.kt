package dev.rokbot.app

import dev.rokbot.app.data.model.NotificationSettingsResponse
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.nativeapp.NotificationService
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceCallReceiptLegacyTest {

    @Test
    fun legacyHostSummaryOnlyVoiceCall_parsesNestedCallAndDerivesStartedAt() {
        val endedAt = 1_735_000_077_000L
        val rawEntry = buildJsonObject {
            put("kind", "voice-call")
            put("id", "voice-call-abc-123")
            put("timestampMs", endedAt)
            put("call", buildJsonObject {
                put("callId", "abc-123")
                put("durationMs", 77_000L)
                put("endedAtMs", endedAt)
                put("ending", "hung-up")
                put("turnCount", 2)
            })
        }
        val decoded = HostEventDecoder.decodeTranscriptEntryLenient(rawEntry)
        assertNotNull(decoded)

        val items = TranscriptNormalizer.normalizeTranscript(listOf(decoded!!))
        assertEquals(1, items.size)
        val receipt = items.first() as NormalizedChatItem.VoiceCallReceipt
        assertEquals("abc-123", receipt.callId)
        assertEquals(77_000L, receipt.durationMs)
        assertEquals(endedAt, receipt.endedAtMs)
        assertEquals(endedAt - 77_000L, receipt.startedAtMs)
        assertEquals("hung-up", receipt.ending)
        assertEquals(2, receipt.turnCount)
        assertTrue(receipt.turns.isEmpty())
    }

    @Test
    fun legacyHostConversationTurnsFallback_isParsedWithAtMs() {
        val entry = TranscriptEntry(
            kind = "voice-call",
            id = "voice-call-conv-1",
            timestampMs = 1_735_000_032_000L,
            conversation = buildJsonObject {
                put("turns", buildJsonArray {
                    add(buildJsonObject {
                        put("id", "t1")
                        put("speaker", "user")
                        put("text", "你好")
                        put("atMs", 1_735_000_005_000L)
                    })
                    add(buildJsonObject {
                        put("id", "t2")
                        put("speaker", "assistant")
                        put("text", "你好！")
                        put("atMs", 1_735_000_008_000L)
                    })
                })
            }
        )
        val receipt = TranscriptNormalizer.normalizeTranscript(listOf(entry)).first()
            as NormalizedChatItem.VoiceCallReceipt
        assertEquals("conv-1", receipt.callId)
        assertEquals(2, receipt.turns.size)
        assertEquals(1_735_000_005_000L, receipt.turns[0].effectiveTimestampMs)
        assertEquals("你好！", receipt.turns[1].text)
    }

    @Test
    fun parseVoiceCallResponse_handlesLegacyDirectNativeWrapperAndNull() {
        val legacyRaw = """
            {
              "callId": "legacy-42",
              "agentId": "main",
              "startedAtMs": 1735000000000,
              "endedAtMs": 1735000032000,
              "durationMs": 32000,
              "ending": "hung-up",
              "turns": [
                { "id": "t1", "speaker": "user", "text": "Hi", "atMs": 1735000005000 }
              ]
            }
        """.trimIndent()
        val legacy = HostApiService.parseVoiceCallResponse(legacyRaw, "legacy-42")
        assertNotNull(legacy)
        assertEquals("legacy-42", legacy!!.callId)
        assertEquals(32_000L, legacy.durationMs)
        assertEquals(1, legacy.turns.size)
        assertEquals(1_735_000_005_000L, legacy.turns[0].effectiveTimestampMs)

        val nativeRaw = """
            {
              "active": false,
              "lastCall": {
                "id": "native-99",
                "durationMs": 12000,
                "turns": [
                  { "id": "n1", "speaker": "assistant", "text": "Hello" }
                ]
              }
            }
        """.trimIndent()
        val nativeMatch = HostApiService.parseVoiceCallResponse(nativeRaw, "native-99")
        assertNotNull(nativeMatch)
        assertEquals("native-99", nativeMatch!!.callId)
        assertEquals(1, nativeMatch.turns.size)

        val nativeMismatch = HostApiService.parseVoiceCallResponse(nativeRaw, "other-id")
        assertNull(nativeMismatch)

        assertNull(HostApiService.parseVoiceCallResponse("null", "abc"))
    }

    @Test
    fun notificationSettings_legacyOmitsSoundAndPlaySound() {
        val decoded = HostEventDecoder.json.decodeFromString<NotificationSettingsResponse>(
            """{"frequency":"task-complete"}"""
        )
        assertEquals("task-complete", decoded.frequency)
        assertNull(decoded.sound)
        assertNull(decoded.playSound)
    }

    @Test
    fun notificationService_normalizeSoundKey_supportsCustomAndBuiltins() {
        assertEquals("custom", NotificationService.normalizeSoundKey("custom"))
        assertEquals("ping_1_open_blip", NotificationService.normalizeSoundKey("ping-1-open-blip"))
        assertEquals("ping_3_double_tick", NotificationService.normalizeSoundKey("ping-3-double-tick"))
        assertEquals("ping_5_chime_b", NotificationService.normalizeSoundKey("5_chime_b"))
        assertEquals("ping_1_open_blip", NotificationService.normalizeSoundKey("unknown-id"))
    }
}
