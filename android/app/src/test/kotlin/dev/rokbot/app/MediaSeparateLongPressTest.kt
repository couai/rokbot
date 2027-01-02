package dev.rokbot.app

import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.OverlayActions
import dev.rokbot.app.ui.chat.RowLongPressActiveState
import dev.rokbot.app.ui.chat.computeOverlayActionsForTarget
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaSeparateLongPressTest {
    private val imgRef = AttachmentRef(
        kind = "image",
        path = "/tmp/photo.png",
        fileName = "photo.png",
        mimeType = "image/png"
    )
    private val vidRef = AttachmentRef(
        kind = "video",
        path = "/tmp/clip.mp4",
        fileName = "clip.mp4",
        mimeType = "video/mp4"
    )

    private fun combinedBubble() = NormalizedChatItem.MessageBubble(
        entryId = "combo-1",
        seq = 1L,
        timestampMs = 1_000L,
        isUser = false,
        content = "Here are the photo and clip.",
        isStreaming = false,
        author = null,
        senderName = null,
        attachments = listOf(imgRef, vidRef),
        replyTo = null,
        localStatus = null,
        localError = null,
        clientNonce = null,
        isDeletable = true
    )

    @Test
    fun textTargetOnCombinedMessageExcludesMediaActions() {
        val ids = computeOverlayActionsForTarget(
            item = combinedBubble(),
            mediaAttachment = null,
            isMediaOnlyEntry = false
        ).map { it.id }.toSet()

        assertTrue(OverlayActions.Reply.id in ids)
        assertTrue(OverlayActions.Copy.id in ids)
        assertTrue(OverlayActions.SelectText.id in ids)
        assertTrue(OverlayActions.Delete.id in ids)

        assertFalse(OverlayActions.CopyImage.id in ids)
        assertFalse(OverlayActions.SaveMedia.id in ids)
        assertFalse(OverlayActions.ViewImage.id in ids)
        assertFalse(OverlayActions.PlayVideo.id in ids)
        assertFalse(OverlayActions.ShareMedia.id in ids)
    }

    @Test
    fun imageTargetOnCombinedMessageShowsOnlyImageActionsWithoutDelete() {
        val ids = computeOverlayActionsForTarget(
            item = combinedBubble(),
            mediaAttachment = imgRef,
            isMediaOnlyEntry = false
        ).map { it.id }.toSet()

        assertTrue(OverlayActions.ViewImage.id in ids)
        assertTrue(OverlayActions.CopyImage.id in ids)
        assertTrue(OverlayActions.SaveMedia.id in ids)
        assertTrue(OverlayActions.ShareMedia.id in ids)
        assertTrue(OverlayActions.Reply.id in ids)
        assertTrue(OverlayActions.Select.id in ids)

        assertFalse(OverlayActions.Copy.id in ids)
        assertFalse(OverlayActions.SelectText.id in ids)
        assertFalse(OverlayActions.Edit.id in ids)
        assertFalse(OverlayActions.Regenerate.id in ids)
        assertFalse(OverlayActions.Delete.id in ids)
    }

    @Test
    fun videoTargetOnCombinedMessageShowsVideoActionsWithoutCopyImageOrDelete() {
        val ids = computeOverlayActionsForTarget(
            item = combinedBubble(),
            mediaAttachment = vidRef,
            isMediaOnlyEntry = false
        ).map { it.id }.toSet()

        assertTrue(OverlayActions.PlayVideo.id in ids)
        assertTrue(OverlayActions.SaveMedia.id in ids)
        assertTrue(OverlayActions.ShareMedia.id in ids)
        assertTrue(OverlayActions.Reply.id in ids)
        assertTrue(OverlayActions.Select.id in ids)

        assertFalse(OverlayActions.CopyImage.id in ids)
        assertFalse(OverlayActions.ViewImage.id in ids)
        assertFalse(OverlayActions.Delete.id in ids)
    }

    @Test
    fun standaloneMediaEntryIncludesDeleteForImageAndVideo() {
        val imgOnly = combinedBubble().copy(entryId = "img-only", content = "", attachments = listOf(imgRef))
        val imgIds = computeOverlayActionsForTarget(
            item = imgOnly,
            mediaAttachment = imgRef,
            isMediaOnlyEntry = true
        ).map { it.id }.toSet()
        assertTrue(OverlayActions.ViewImage.id in imgIds)
        assertTrue(OverlayActions.CopyImage.id in imgIds)
        assertTrue(OverlayActions.Delete.id in imgIds)

        val vidOnly = combinedBubble().copy(entryId = "vid-only", content = "", attachments = listOf(vidRef))
        val vidIds = computeOverlayActionsForTarget(
            item = vidOnly,
            mediaAttachment = vidRef,
            isMediaOnlyEntry = true
        ).map { it.id }.toSet()
        assertTrue(OverlayActions.PlayVideo.id in vidIds)
        assertTrue(OverlayActions.SaveMedia.id in vidIds)
        assertTrue(OverlayActions.Delete.id in vidIds)
    }

    @Test
    fun captionTargetShowsTextActionsWithoutMediaActions() {
        val ids = computeOverlayActionsForTarget(
            item = combinedBubble().copy(content = "", attachments = listOf(imgRef.copy(caption = "08 | 女子新学社"))),
            mediaAttachment = null,
            isMediaOnlyEntry = true,
            captionText = "08 | 女子新学社"
        ).map { it.id }.toSet()

        assertTrue(OverlayActions.Reply.id in ids)
        assertTrue(OverlayActions.Copy.id in ids)
        assertTrue(OverlayActions.SelectText.id in ids)
        assertTrue(OverlayActions.ReadAloud.id in ids)
        assertTrue(OverlayActions.Delete.id in ids)

        assertFalse(OverlayActions.ViewImage.id in ids)
        assertFalse(OverlayActions.CopyImage.id in ids)
        assertFalse(OverlayActions.SaveMedia.id in ids)
        assertFalse(OverlayActions.ShareMedia.id in ids)
    }

    @Test
    fun normalizerMergesNineConsecutiveCaptionedImagesAcrossInterleavedToolGroups() {
        val entries = mutableListOf<TranscriptEntry>()
        val baseTs = 1_700_000_000_000L
        for (i in 1..9) {
            entries.add(
                TranscriptEntry(
                    kind = "tool-call",
                    id = "tc-$i",
                    toolCallId = "call-$i",
                    name = "send_file",
                    timestampMs = baseTs + i * 20_000L
                )
            )
            entries.add(
                TranscriptEntry(
                    kind = "tool-result",
                    id = "tr-$i",
                    toolCallId = "call-$i",
                    timestampMs = baseTs + i * 20_000L + 10L
                )
            )
            entries.add(
                TranscriptEntry(
                    kind = "send-message",
                    id = "img-$i",
                    timestampMs = baseTs + i * 20_000L + 20L,
                    message = buildJsonObject {
                        put("type", "image")
                        put("content", "0$i | 截图说明")
                        put(
                            "attachments",
                            buildJsonArray {
                                add(
                                    buildJsonObject {
                                        put("kind", "image")
                                        put("path", "/tmp/img-$i.png")
                                        put("fileName", "img-$i.png")
                                        put("mimeType", "image/png")
                                        put("caption", "0$i | 截图说明")
                                    }
                                )
                            }
                        )
                    }
                )
            )
        }

        val bubbles = TranscriptNormalizer.normalizeTranscript(entries)
            .filterIsInstance<NormalizedChatItem.MessageBubble>()

        assertEquals(1, bubbles.size)
        val merged = bubbles.first()
        assertEquals("", merged.content)
        assertEquals(9, merged.attachments.size)
        assertEquals(9, merged.mergedEntryIds.size)
        assertEquals("08 | 截图说明", merged.attachments[7].caption)
        assertEquals("img-8", merged.attachments[7].sourceEntryId)
    }

    @Test
    fun normalizerSplitsGalleriesOnInterveningTextAndKeepsVideoCaptionOnAttachment() {
        val baseTs = 1_700_000_000_000L
        fun imgEntry(id: String, cap: String, ts: Long) = TranscriptEntry(
            kind = "send-message",
            id = id,
            timestampMs = ts,
            message = buildJsonObject {
                put("type", "image")
                put("content", cap)
                put("attachments", buildJsonArray {
                    add(buildJsonObject {
                        put("kind", "image")
                        put("path", "/tmp/$id.png")
                        put("fileName", "$id.png")
                        put("mimeType", "image/png")
                    })
                })
            }
        )
        val entries = listOf(
            imgEntry("i1", "图1", baseTs),
            TranscriptEntry(
                kind = "send-message",
                id = "t1",
                timestampMs = baseTs + 1_000L,
                message = buildJsonObject {
                    put("type", "text")
                    put("content", "中间说明文字")
                }
            ),
            imgEntry("i2", "图2", baseTs + 2_000L),
            TranscriptEntry(
                kind = "send-message",
                id = "v1",
                timestampMs = baseTs + 3_000L,
                message = buildJsonObject {
                    put("type", "video")
                    put("content", "视频说明")
                    put("attachments", buildJsonArray {
                        add(buildJsonObject {
                            put("kind", "video")
                            put("path", "/tmp/v1.mp4")
                            put("fileName", "v1.mp4")
                            put("mimeType", "video/mp4")
                        })
                    })
                }
            )
        )

        val bubbles = TranscriptNormalizer.normalizeTranscript(entries)
            .filterIsInstance<NormalizedChatItem.MessageBubble>()

        assertEquals(4, bubbles.size)
        assertEquals("", bubbles[0].content)
        assertEquals("图1", bubbles[0].attachments.first().caption)
        assertEquals("中间说明文字", bubbles[1].content)
        assertEquals("", bubbles[2].content)
        assertEquals("图2", bubbles[2].attachments.first().caption)
        assertEquals("", bubbles[3].content)
        assertEquals("视频说明", bubbles[3].attachments.first().caption)
    }

    @Test
    fun rowLongPressActiveStateTracksLifecycleCleanly() {
        val state = RowLongPressActiveState()
        assertFalse(state.active)
        state.active = true
        assertTrue(state.active)
        state.active = false
        assertFalse(state.active)
    }
}
