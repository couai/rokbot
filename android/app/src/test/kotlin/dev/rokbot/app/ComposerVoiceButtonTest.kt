package dev.rokbot.app

import dev.rokbot.app.ui.chat.ComposerRightAction
import dev.rokbot.app.ui.chat.InlineDictationMergeState
import dev.rokbot.app.ui.chat.applyInlineDictationTranscript
import dev.rokbot.app.ui.chat.mergeDictationDraft
import dev.rokbot.app.ui.chat.resolveComposerTrailingControls
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ComposerVoiceButtonTest {

    @Test
    fun `idle state shows voice input button with no send or stop action`() {
        val state = resolveComposerTrailingControls(
            isEditing = false,
            hasContent = false,
            isRunning = false
        )
        assertTrue(state.showVoiceInput)
        assertFalse(state.showSecondaryStop)
        assertNull(state.primaryAction)
    }

    @Test
    fun `typing or attachments state keeps voice input alongside send button`() {
        val state = resolveComposerTrailingControls(
            isEditing = false,
            hasContent = true,
            isRunning = false
        )
        assertTrue(state.showVoiceInput)
        assertFalse(state.showSecondaryStop)
        assertEquals(ComposerRightAction.SEND, state.primaryAction)
    }

    @Test
    fun `running empty state keeps voice input alongside stop button`() {
        val state = resolveComposerTrailingControls(
            isEditing = false,
            hasContent = false,
            isRunning = true
        )
        assertTrue(state.showVoiceInput)
        assertFalse(state.showSecondaryStop)
        assertEquals(ComposerRightAction.STOP, state.primaryAction)
    }

    @Test
    fun `running with typed content keeps voice input alongside stop and send buttons`() {
        val state = resolveComposerTrailingControls(
            isEditing = false,
            hasContent = true,
            isRunning = true
        )
        assertTrue(state.showVoiceInput)
        assertTrue(state.showSecondaryStop)
        assertEquals(ComposerRightAction.SEND, state.primaryAction)
    }

    @Test
    fun `editing state keeps voice input alongside save edit action`() {
        val state = resolveComposerTrailingControls(
            isEditing = true,
            hasContent = true,
            isRunning = true
        )
        assertTrue(state.showVoiceInput)
        assertFalse(state.showSecondaryStop)
        assertEquals(ComposerRightAction.EDIT, state.primaryAction)
    }

    @Test
    fun `mergeDictationDraft appends without overwriting existing draft`() {
        assertEquals("你好", mergeDictationDraft("", "你好"))
        assertEquals("帮我查一下明天天气", mergeDictationDraft("帮我查一下", "明天天气"))
        assertEquals("帮我查一下 明天天气", mergeDictationDraft("帮我查一下 ", "明天天气"))
        assertEquals("第一行\n第二行", mergeDictationDraft("第一行\n", "第二行"))
        assertEquals("Hello world", mergeDictationDraft("Hello", "world"))
        assertEquals("Hello, world", mergeDictationDraft("Hello, ", "world"))
        assertEquals("保留原草稿", mergeDictationDraft("保留原草稿", "   "))
    }

    @Test
    fun `streaming inline dictation appends incrementally onto existing draft without duplication`() {
        val initial = InlineDictationMergeState(effectiveBase = "请总结：")
        val snap1 = applyInlineDictationTranscript("请总结：", initial, "今天会议")
        assertTrue(snap1.changed)
        assertEquals("请总结：今天会议", snap1.updatedText)

        val snap2 = applyInlineDictationTranscript(snap1.updatedText, snap1.nextState, "今天会议的三个要点")
        assertTrue(snap2.changed)
        assertEquals("请总结：今天会议的三个要点", snap2.updatedText)

        val finalRes = applyInlineDictationTranscript(snap2.updatedText, snap2.nextState, "今天会议的三个要点。")
        assertTrue(finalRes.changed)
        assertEquals("请总结：今天会议的三个要点。", finalRes.updatedText)

        // Starting a second dictation session appends after the previous result
        val session2 = applyInlineDictationTranscript(
            finalRes.updatedText,
            InlineDictationMergeState(effectiveBase = finalRes.updatedText),
            "再补充一条"
        )
        assertEquals("请总结：今天会议的三个要点。再补充一条", session2.updatedText)
    }

    @Test
    fun `inline dictation preserves manual edits made while recording`() {
        // User types more before first partial arrives
        val initial = InlineDictationMergeState(effectiveBase = "草稿")
        val snap1 = applyInlineDictationTranscript("草稿A", initial, "第一句")
        assertEquals("草稿A第一句", snap1.updatedText)

        // User edits prefix while recording continues
        val snap2 = applyInlineDictationTranscript("新草稿A第一句", snap1.nextState, "第一句和第二句")
        assertEquals("新草稿A第一句和第二句", snap2.updatedText)

        // User appends punctuation at tail, then further speech arrives
        val snap3 = applyInlineDictationTranscript("新草稿A第一句和第二句！", snap2.nextState, "第一句和第二句第三句")
        assertEquals("新草稿A第一句和第二句！第三句", snap3.updatedText)

        val snap4 = applyInlineDictationTranscript(snap3.updatedText, snap3.nextState, "第一句和第二句第三句完毕")
        assertEquals("新草稿A第一句和第二句！第三句完毕", snap4.updatedText)
    }

    @Test
    fun `inline dictation respects user clearing draft mid-recording`() {
        val initial = InlineDictationMergeState(effectiveBase = "旧草稿")
        val snap1 = applyInlineDictationTranscript("旧草稿", initial, "前半句")
        assertEquals("旧草稿前半句", snap1.updatedText)

        // User clears input completely while still recording
        val snap2 = applyInlineDictationTranscript("", snap1.nextState, "前半句后半句")
        assertEquals("后半句", snap2.updatedText)
    }
}
