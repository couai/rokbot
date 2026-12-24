package dev.rokbot.app

import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.computeHasPendingChatAction
import dev.rokbot.app.ui.settings.shouldToastUpdateUpToDate
import dev.rokbot.nativeapp.AppUpdater
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class R37HomeChatUpdatePolishTest {

    private fun widgetEntry(
        id: String = "w1",
        seq: Long = 10L,
        widgetDismissed: Boolean? = null,
        resolved: Boolean? = null,
        respondedValue: JsonPrimitive? = null,
        msgDismissed: Boolean? = null
    ): TranscriptEntry {
        val msg = buildJsonObject {
            put("type", "widget")
            put("prompt", "Docker 盘只剩 5.8GB 了，怎么处理？")
            put("options", buildJsonArray {
                add(JsonPrimitive("再清一次"))
                add(JsonPrimitive("每三天自动清"))
            })
            if (msgDismissed != null) {
                put("dismissed", msgDismissed)
            }
        }
        return TranscriptEntry(
            id = id,
            seq = seq,
            kind = "send-message",
            role = "assistant",
            timestampMs = 1_700_000_000_000L + seq,
            message = msg,
            widgetDismissed = widgetDismissed,
            resolved = resolved,
            respondedValue = respondedValue
        )
    }

    private fun userFormEntry(
        id: String = "f1",
        seq: Long = 20L,
        formResolution: JsonObject? = null,
        widgetDismissed: Boolean? = null,
        resolved: Boolean? = null
    ): TranscriptEntry {
        val msg = buildJsonObject {
            put("type", "user-form")
            put("form", buildJsonObject {
                put("title", "确认选项")
                put("prompt", "请选择处理方式")
                put("fields", buildJsonArray {})
            })
        }
        return TranscriptEntry(
            id = id,
            seq = seq,
            kind = "send-message",
            role = "assistant",
            timestampMs = 1_700_000_000_000L + seq,
            message = msg,
            formResolution = formResolution,
            widgetDismissed = widgetDismissed,
            resolved = resolved
        )
    }

    @Test
    fun `normalizeTranscript marks dismissed widget and user-form as resolved and dismissed`() {
        val entries = listOf(
            widgetEntry(id = "w-dismissed", seq = 1, widgetDismissed = true),
            userFormEntry(
                id = "f-dismissed",
                seq = 2,
                formResolution = buildJsonObject { put("status", "dismissed") }
            ),
            widgetEntry(id = "w-wire-dismissed", seq = 3, msgDismissed = true)
        )
        val items = TranscriptNormalizer.normalizeTranscript(entries).filterIsInstance<NormalizedChatItem.FormCard>()
        assertEquals(3, items.size)
        items.forEach { card ->
            assertTrue("expected dismissed for ${card.entryId}", card.dismissed)
            assertTrue("expected resolved for ${card.entryId}", card.resolved)
        }
    }

    @Test
    fun `computePendingAction clears after widget or user-form dismissal or resolution`() {
        assertNull(TranscriptNormalizer.computePendingAction(listOf(widgetEntry(widgetDismissed = true))))
        assertNull(TranscriptNormalizer.computePendingAction(listOf(widgetEntry(resolved = true))))
        assertNull(TranscriptNormalizer.computePendingAction(listOf(widgetEntry(msgDismissed = true))))
        assertNull(
            TranscriptNormalizer.computePendingAction(
                listOf(userFormEntry(formResolution = buildJsonObject { put("status", "dismissed") }))
            )
        )
        assertNull(TranscriptNormalizer.computePendingAction(listOf(userFormEntry(widgetDismissed = true))))
        assertNull(TranscriptNormalizer.computePendingAction(listOf(userFormEntry(resolved = true))))
    }

    @Test
    fun `computeHasPendingChatAction respects dismissed cards and user message superseding`() {
        val activeForm = NormalizedChatItem.FormCard(
            entryId = "f-active",
            seq = 1,
            timestampMs = 100L,
            formType = "widget",
            prompt = "怎么处理？",
            options = listOf("A", "B"),
            fields = emptyList(),
            resolved = false,
            resolvedSummary = null,
            dismissed = false
        )
        assertTrue(computeHasPendingChatAction(listOf(activeForm)))

        val dismissedForm = activeForm.copy(dismissed = true, resolved = true)
        assertFalse(computeHasPendingChatAction(listOf(dismissedForm)))

        val userReply = NormalizedChatItem.MessageBubble(
            entryId = "u1",
            seq = 2,
            timestampMs = 200L,
            isUser = true,
            content = "算了先跳过",
            isStreaming = false,
            author = null,
            senderName = null,
            attachments = emptyList(),
            replyTo = null,
            localStatus = null,
            localError = null,
            clientNonce = null
        )
        assertFalse(computeHasPendingChatAction(listOf(activeForm, userReply)))

        val pendingApproval = NormalizedChatItem.ApprovalCard(
            entryId = "a1",
            seq = 3,
            timestampMs = 300L,
            approvalType = "command-approval",
            status = "pending",
            title = "Approve command",
            subtitle = null,
            detail = "ls",
            expiresAtMs = null,
            actions = emptyList()
        )
        assertTrue(computeHasPendingChatAction(listOf(userReply, pendingApproval)))
        assertFalse(computeHasPendingChatAction(listOf(userReply, pendingApproval.copy(status = "approved"))))
    }

    @Test
    fun `shouldToastUpdateUpToDate matches manual check up-to-date only`() {
        assertTrue(shouldToastUpdateUpToDate(true, AppUpdater.STATE_UP_TO_DATE))
        assertFalse(shouldToastUpdateUpToDate(false, AppUpdater.STATE_UP_TO_DATE))
        assertFalse(shouldToastUpdateUpToDate(true, AppUpdater.STATE_AVAILABLE))
    }
}
