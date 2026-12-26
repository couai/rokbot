package dev.rokbot.app

import dev.rokbot.app.ui.chat.ComposerRightAction
import dev.rokbot.app.ui.chat.InlineDictationMergeState
import dev.rokbot.app.ui.chat.applyInlineDictationTranscript
import dev.rokbot.app.ui.chat.mergeDictationDraft
import dev.rokbot.app.ui.chat.resolveComposerStackedMode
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

    @Test
    fun `resolveComposerStackedMode returns false when text is empty`() {
        assertFalse(
            resolveComposerStackedMode(
                currentlyStacked = true,
                text = "",
                lineCount = 1,
                firstLineWidthPx = 0f,
                compactFieldWidthPx = 500,
                unstackMarginPx = 42f
            )
        )
        assertFalse(
            resolveComposerStackedMode(
                currentlyStacked = false,
                text = "",
                lineCount = 2,
                firstLineWidthPx = 400f,
                compactFieldWidthPx = 500,
                unstackMarginPx = 42f
            )
        )
    }

    @Test
    fun `resolveComposerStackedMode stays compact for single line without newline`() {
        assertFalse(
            resolveComposerStackedMode(
                currentlyStacked = false,
                text = "Follow up",
                lineCount = 1,
                firstLineWidthPx = 480f,
                compactFieldWidthPx = 515,
                unstackMarginPx = 42f
            )
        )
    }

    @Test
    fun `resolveComposerStackedMode enters stacked mode on explicit newline or wrapped lines`() {
        assertTrue(
            resolveComposerStackedMode(
                currentlyStacked = false,
                text = "Line 1\nLine 2",
                lineCount = 1,
                firstLineWidthPx = 120f,
                compactFieldWidthPx = 515,
                unstackMarginPx = 42f
            )
        )
        assertTrue(
            resolveComposerStackedMode(
                currentlyStacked = false,
                text = "Wrapped text without explicit newline",
                lineCount = 2,
                firstLineWidthPx = 510f,
                compactFieldWidthPx = 515,
                unstackMarginPx = 42f
            )
        )
    }

    @Test
    fun `resolveComposerStackedMode hysteresis prevents oscillation when widened to full width`() {
        // After widening to stacked mode, lineCount drops to 1 while firstLineWidthPx still exceeds
        // compactFieldWidthPx - unstackMarginPx (515 - 42 = 473)
        assertTrue(
            resolveComposerStackedMode(
                currentlyStacked = true,
                text = "Just slightly too wide for compact",
                lineCount = 1,
                firstLineWidthPx = 490f,
                compactFieldWidthPx = 515,
                unstackMarginPx = 42f
            )
        )
        // Right on the boundary stays unstacked only when <= safeThreshold
        assertTrue(
            resolveComposerStackedMode(
                currentlyStacked = true,
                text = "Boundary plus one",
                lineCount = 1,
                firstLineWidthPx = 474f,
                compactFieldWidthPx = 515,
                unstackMarginPx = 42f
            )
        )
        // Unknown compactFieldWidthPx while stacked stays stacked safely
        assertTrue(
            resolveComposerStackedMode(
                currentlyStacked = true,
                text = "Waiting for width",
                lineCount = 1,
                firstLineWidthPx = 100f,
                compactFieldWidthPx = 0,
                unstackMarginPx = 42f
            )
        )
    }

    @Test
    fun `resolveComposerStackedMode unstacks when text shrinks or buttons disappear`() {
        // Deleting text comfortably below safe threshold (515 - 42 = 473) unstacks cleanly
        assertFalse(
            resolveComposerStackedMode(
                currentlyStacked = true,
                text = "Short enough now",
                lineCount = 1,
                firstLineWidthPx = 420f,
                compactFieldWidthPx = 515,
                unstackMarginPx = 42f
            )
        )
        // When Stop disappears and compactFieldWidthPx widens from 515 to 626 (626 - 42 = 584)
        assertFalse(
            resolveComposerStackedMode(
                currentlyStacked = true,
                text = "Fits after stop button hides",
                lineCount = 1,
                firstLineWidthPx = 540f,
                compactFieldWidthPx = 626,
                unstackMarginPx = 42f
            )
        )
    }
}
