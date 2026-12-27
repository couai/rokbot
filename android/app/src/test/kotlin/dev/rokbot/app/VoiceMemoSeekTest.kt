package dev.rokbot.app

import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.ui.chat.buildTranscriptSeekSpans
import dev.rokbot.app.ui.chat.resolveActiveSeekSpanIndex
import dev.rokbot.app.ui.chat.resolveSeekSpanIndexForCharOffset
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceMemoSeekTest {

    @Test
    fun buildTranscriptSeekSpans_handlesCjkEnglishMixedPunctuationAndNewlines() {
        assertTrue(buildTranscriptSeekSpans("").isEmpty())
        assertTrue(buildTranscriptSeekSpans("   \n\t ").isEmpty())

        val cjk = "你好世界"
        val cjkSpans = buildTranscriptSeekSpans(cjk)
        assertEquals(listOf("你", "好", "世", "界"), cjkSpans.map { cjk.substring(it.startCharIndex, it.endCharIndex) })
        assertEquals(0f, cjkSpans.first().startFraction, 0.0001f)
        assertEquals(1f, cjkSpans.last().endFraction, 0.0001f)

        val english = "Hello world's best-fit"
        val enSpans = buildTranscriptSeekSpans(english)
        assertEquals(listOf("Hello", "world's", "best-fit"), enSpans.map { english.substring(it.startCharIndex, it.endCharIndex) })
        assertEquals(0f, enSpans.first().startFraction, 0.0001f)
        assertEquals(1f, enSpans.last().endFraction, 0.0001f)

        val mixed = "[轻快]好，长句来了。\nHello world"
        val mixedSpans = buildTranscriptSeekSpans(mixed)
        val recovered = mixedSpans.map { mixed.substring(it.startCharIndex, it.endCharIndex) }
        assertEquals(
            listOf("[", "轻", "快", "]", "好", "，", "长", "句", "来", "了", "。", "Hello", "world"),
            recovered
        )
        // Fractions are strictly monotonic and cover [0, 1]
        assertEquals(0f, mixedSpans.first().startFraction, 0.0001f)
        assertEquals(1f, mixedSpans.last().endFraction, 0.0001f)
        for (i in mixedSpans.indices) {
            val s = mixedSpans[i]
            assertTrue(s.endFraction > s.startFraction)
            if (i > 0) {
                assertEquals(mixedSpans[i - 1].endFraction, s.startFraction, 0.0001f)
            }
        }
        // CJK char weight (3f) > punctuation weight (0.8f)
        val cjkCharWeight = mixedSpans[1].endFraction - mixedSpans[1].startFraction
        val punctWeight = mixedSpans[0].endFraction - mixedSpans[0].startFraction
        assertTrue(cjkCharWeight > punctWeight * 3f)
    }

    @Test
    fun resolveSeekSpanIndexForCharOffset_hitsExactWhitespaceStartAndEnd() {
        assertEquals(-1, resolveSeekSpanIndexForCharOffset(emptyList(), 0))

        val text = "Hi 好 world"
        val spans = buildTranscriptSeekSpans(text)
        // spans: [0..2)="Hi", [3..4)="好", [5..10)="world"
        assertEquals(0, resolveSeekSpanIndexForCharOffset(spans, 0))
        assertEquals(0, resolveSeekSpanIndexForCharOffset(spans, 1))
        // Whitespace at index 2 falls forward to next span ("好")
        assertEquals(1, resolveSeekSpanIndexForCharOffset(spans, 2))
        assertEquals(1, resolveSeekSpanIndexForCharOffset(spans, 3))
        assertEquals(2, resolveSeekSpanIndexForCharOffset(spans, 4))
        assertEquals(2, resolveSeekSpanIndexForCharOffset(spans, 7))
        // Beyond end clamps to last span
        assertEquals(2, resolveSeekSpanIndexForCharOffset(spans, 99))
    }

    @Test
    fun resolveActiveSeekSpanIndex_handlesBoundariesAndNonFinite() {
        assertEquals(-1, resolveActiveSeekSpanIndex(emptyList(), 0.5f))

        val spans = buildTranscriptSeekSpans("你好 world")
        assertEquals(0, resolveActiveSeekSpanIndex(spans, 0f))
        assertEquals(0, resolveActiveSeekSpanIndex(spans, Float.NaN))
        assertEquals(0, resolveActiveSeekSpanIndex(spans, Float.POSITIVE_INFINITY))
        assertEquals(spans.lastIndex, resolveActiveSeekSpanIndex(spans, 1f))
        assertEquals(spans.lastIndex, resolveActiveSeekSpanIndex(spans, 1.5f))
        assertEquals(1, resolveActiveSeekSpanIndex(spans, spans[1].startFraction + 0.01f))
    }

    @Test
    fun allAttachments_parsesAudioStatusAndErrorWithoutPath() {
        val synthEntry = TranscriptEntry(
            kind = "send-message",
            id = "voice-synth-1",
            voiceMemo = true,
            message = buildJsonObject {
                put("type", "voice")
                put("voice_memo", true)
                put("attachments", buildJsonArray {
                    add(buildJsonObject {
                        put("kind", "audio")
                        put("fileName", "voice-synth-1.mp3")
                        put("mimeType", "audio/mpeg")
                        put("durationMs", 2500L)
                        put("transcript", "Synthesizing")
                        put("audioStatus", "synthesizing")
                    })
                })
            }
        )
        val synthAtt = synthEntry.allAttachments().single()
        assertNull(synthAtt.resolvedPath)
        assertEquals("synthesizing", synthAtt.resolvedAudioStatus)
        assertNull(synthAtt.resolvedAudioError)

        val failEntry = TranscriptEntry(
            kind = "send-message",
            id = "voice-fail-1",
            voiceMemo = true,
            message = buildJsonObject {
                put("type", "voice")
                put("voice_memo", true)
                put("attachments", buildJsonArray {
                    add(buildJsonObject {
                        put("kind", "audio")
                        put("fileName", "voice-fail-1.mp3")
                        put("transcript", "Failed")
                        put("audio_status", "FAILED")
                        put("audio_error", "HTTP 401")
                    })
                })
            }
        )
        val failAtt = failEntry.allAttachments().single()
        assertNull(failAtt.resolvedPath)
        assertEquals("failed", failAtt.resolvedAudioStatus)
        assertEquals("HTTP 401", failAtt.resolvedAudioError)
    }
}
