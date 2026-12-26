package dev.rokbot.app

import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.AudioBubbleCoordinator
import dev.rokbot.app.ui.chat.ChatTranscriptLayoutRules
import dev.rokbot.app.ui.chat.buildVoiceMemoKey
import dev.rokbot.app.ui.chat.isExistingLocalFileUri
import dev.rokbot.app.ui.chat.isImageAttachment
import dev.rokbot.app.ui.chat.stripFileSchemePath
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File

class R31AndroidOldHostAndVoicePolishTest {

    @Before
    fun setUp() {
        AudioBubbleCoordinator.resetForTest()
    }

    @After
    fun tearDown() {
        AudioBubbleCoordinator.resetForTest()
    }

    @Test
    fun oldHost_directAttachmentUrl_normalizesToImageBubble() {
        val entry = TranscriptEntry(
            kind = "send-message",
            id = "t1s2",
            seq = 2L,
            timestampMs = 1_700_000_000_000L,
            message = buildJsonObject {
                put("type", "attachment")
                put("url", "file:///data/agents/main/assets/generated-1.png")
            }
        )
        val items = TranscriptNormalizer.normalizeTranscript(listOf(entry))
        assertEquals(1, items.size)
        val bubble = items.first() as NormalizedChatItem.MessageBubble
        assertEquals("", bubble.content)
        assertEquals(1, bubble.attachments.size)
        val att = bubble.attachments.first()
        assertEquals("file:///data/agents/main/assets/generated-1.png", att.resolvedPath)
        assertEquals("generated-1.png", att.resolvedName)
        assertNull(att.resolvedMime) // "attachment" must not be treated as MIME type
        assertTrue(isImageAttachment(att))
    }

    @Test
    fun oldHost_directAttachmentPath_imageType_singularObject_andStringArray_normalizeAndDeduplicate() {
        val pathEntry = TranscriptEntry(
            kind = "send-message",
            id = "t2s1",
            timestampMs = 1_700_000_000_001L,
            message = buildJsonObject {
                put("type", "attachment")
                put("path", "/data/agents/main/attachments/selfie.webp")
            }
        )
        val imageTypeEntry = TranscriptEntry(
            kind = "send-message",
            id = "t2s2",
            timestampMs = 1_700_000_000_002L,
            message = buildJsonObject {
                put("type", "image")
                put("url", "https://example.com/render/bot-portrait.jpg?sig=abc")
            }
        )
        val singularEntry = TranscriptEntry(
            kind = "send-message",
            id = "t2s3",
            timestampMs = 1_700_000_000_003L,
            message = buildJsonObject {
                put("type", "text")
                put("content", "Here you go")
                put("attachment", buildJsonObject {
                    put("file_path", "/data/agents/main/attachments/card.png")
                })
            }
        )
        val stringImagesEntry = TranscriptEntry(
            kind = "send-message",
            id = "t2s4",
            timestampMs = 1_700_000_000_004L,
            message = buildJsonObject {
                put("type", "text")
                put("content", "Dupes removed")
                put("images", JsonArray(listOf(
                    JsonPrimitive("file:///data/agents/main/assets/a.png"),
                    JsonPrimitive("file:///data/agents/main/assets/a.png")
                )))
            }
        )
        val emptyAttachmentEntry = TranscriptEntry(
            kind = "send-message",
            id = "t2s5",
            timestampMs = 1_700_000_000_005L,
            message = buildJsonObject {
                put("type", "attachment")
            }
        )
        val plainLinkEntry = TranscriptEntry(
            kind = "send-message",
            id = "t2s6",
            timestampMs = 1_700_000_000_006L,
            message = buildJsonObject {
                put("type", "attachment")
                put("url", "https://example.com/article")
            }
        )

        val normalized = TranscriptNormalizer.normalizeTranscript(
            listOf(pathEntry, imageTypeEntry, singularEntry, stringImagesEntry, emptyAttachmentEntry, plainLinkEntry)
        )
        // emptyAttachmentEntry should be omitted completely
        assertEquals(5, normalized.size)

        val b1 = normalized[0] as NormalizedChatItem.MessageBubble
        assertTrue(isImageAttachment(b1.attachments.single()))

        val b2 = normalized[1] as NormalizedChatItem.MessageBubble
        assertEquals("image", b2.attachments.single().kind)
        assertEquals("bot-portrait.jpg", b2.attachments.single().resolvedName)
        assertTrue(isImageAttachment(b2.attachments.single()))

        val b3 = normalized[2] as NormalizedChatItem.MessageBubble
        assertEquals("Here you go", b3.content)
        assertEquals(1, b3.attachments.size)
        assertTrue(isImageAttachment(b3.attachments.single()))

        val b4 = normalized[3] as NormalizedChatItem.MessageBubble
        assertEquals(1, b4.attachments.size)
        assertTrue(isImageAttachment(b4.attachments.single()))

        val b5 = normalized[4] as NormalizedChatItem.MessageBubble
        assertTrue(b5.attachments.isEmpty())
    }

    @Test
    fun fileUriHelpers_distinguishRemoteHostFilePathsFromRealLocalFiles() {
        assertEquals("/data/agents/main/assets/my photo+1.png", stripFileSchemePath("file:///data/agents/main/assets/my%20photo+1.png"))
        assertEquals("/data/agents/main/assets/generated-1.png", stripFileSchemePath("file://localhost/data/agents/main/assets/generated-1.png"))
        assertFalse(isExistingLocalFileUri("file:///data/agents/main/assets/nonexistent-rokbot-test.png"))

        val tmp = File.createTempFile("rokbot_r31_", ".png")
        try {
            tmp.writeBytes(byteArrayOf(1, 2, 3))
            assertTrue(isExistingLocalFileUri(tmp.toURI().toString()))
        } finally {
            tmp.delete()
        }
    }

    @Test
    fun audioBubbleCoordinator_followsChronologicalPlaylistOrderEvenWhenRegisteredReversed() {
        val log = mutableListOf<String>()
        val scrolledTo = mutableListOf<String>()
        val k1 = buildVoiceMemoKey("bot-1", AttachmentRef(path = "/a/1.mp3"), "one", 2000L, entryId = "e1")
        val k2 = buildVoiceMemoKey("bot-1", AttachmentRef(path = "/a/2.mp3"), "two", 2000L, entryId = "e2")
        val k3 = buildVoiceMemoKey("bot-1", AttachmentRef(path = "/a/3.mp3"), "three", 2000L, entryId = "e3")

        // Register bottom-to-top just like reversed LazyColumn composes items
        AudioBubbleCoordinator.register(k3, onStart = { log += "start:3" }, onPause = { log += "pause:3" })
        AudioBubbleCoordinator.register(k2, onStart = { log += "start:2" }, onPause = { log += "pause:2" })
        AudioBubbleCoordinator.register(k1, onStart = { log += "start:1" }, onPause = { log += "pause:1" })

        AudioBubbleCoordinator.updatePlaylistOrder(
            agentId = "bot-1",
            orderedMemos = listOf(k1 to "e1", k2 to "e2", k3 to "e3"),
            onScrollToEntry = { scrolledTo += it }
        )

        AudioBubbleCoordinator.setAutoAdvanceEnabled(true)
        AudioBubbleCoordinator.activate(k1)
        assertTrue(AudioBubbleCoordinator.onPlaybackEnded(k1))
        assertEquals(k2, AudioBubbleCoordinator.activeMemoKey.value)
        assertEquals(listOf("start:2"), log)

        // Simulate k3 scrolled off-screen before k2 ends
        AudioBubbleCoordinator.unregister(k3)
        assertTrue(AudioBubbleCoordinator.onPlaybackEnded(k2))
        assertEquals(listOf("e3"), scrolledTo)

        // When k3 scrolls into composition and registers, pending auto-start fires immediately
        AudioBubbleCoordinator.register(k3, onStart = { log += "start:3" }, onPause = { log += "pause:3" })
        assertEquals(listOf("start:2", "start:3"), log)
        assertEquals(k3, AudioBubbleCoordinator.activeMemoKey.value)

        // Ending final chronological memo stops cleanly
        assertFalse(AudioBubbleCoordinator.onPlaybackEnded(k3))
        assertNull(AudioBubbleCoordinator.activeMemoKey.value)
    }

    @Test
    fun idleBottomClearance_remainsConstantAcrossSuggestionAndBotActivityTransitions() {
        val expected = ChatTranscriptLayoutRules.FLOATING_BOTTOM_CLEARANCE_DP
        assertEquals(expected, ChatTranscriptLayoutRules.computeExtraBottomClearanceDp(hasFloatingOverlay = false, isSendingOrReceiving = false, hasActivityIndicator = false))
        assertEquals(expected, ChatTranscriptLayoutRules.computeExtraBottomClearanceDp(hasFloatingOverlay = false, isSendingOrReceiving = false, hasActivityIndicator = true))
        assertEquals(expected, ChatTranscriptLayoutRules.computeExtraBottomClearanceDp(hasFloatingOverlay = false, isSendingOrReceiving = true, hasActivityIndicator = false))
        assertEquals(expected, ChatTranscriptLayoutRules.computeExtraBottomClearanceDp(hasFloatingOverlay = true, isSendingOrReceiving = false, hasActivityIndicator = false))
    }
}
