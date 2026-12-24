package dev.rokbot.app

import androidx.compose.ui.graphics.Color
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.ApprovalAnswerLock
import dev.rokbot.app.ui.chat.ChatTranscriptLayoutRules
import dev.rokbot.app.ui.chat.CompletionLruCache
import dev.rokbot.app.ui.chat.FileKind
import dev.rokbot.app.ui.chat.FilePreviewMode
import dev.rokbot.app.ui.chat.buildVisibleWhitespaceCode
import dev.rokbot.app.ui.chat.classifyFileKind
import dev.rokbot.app.ui.chat.estimateSpokenDurationMs
import dev.rokbot.app.ui.chat.evaluateComposerWrapHeight
import dev.rokbot.app.ui.chat.extractDeepAndWebUrls
import dev.rokbot.app.ui.chat.formatFirstMarkdownTable
import dev.rokbot.app.ui.chat.groupPendingApprovalRuns
import dev.rokbot.app.ui.chat.hasCautionCommandRisk
import dev.rokbot.app.ui.chat.isInAppDeepLinkUrl
import dev.rokbot.app.ui.chat.parseDelimitedTable
import dev.rokbot.app.ui.chat.resolveFilePreviewMode
import dev.rokbot.app.ui.chat.sliceInlineCompletion
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PhaseAParityUnitTest {

    @Test
    fun composerWrapHysteresis_ignoresMicroJitterAndGrowsSnappy() {
        val resting = 100
        val lineHeight = 40f
        val minHysteresis = 24f // 12.dp equivalent -> max(24, 20) = 24px

        // 4px CJK/IME sub-line shift does not trigger wrap growth
        val microShift = evaluateComposerWrapHeight(
            measuredHeightPx = resting + 4,
            currentHeightPx = resting,
            restingHeightPx = resting,
            lineHeightPx = lineHeight,
            minHysteresisPx = minHysteresis
        )
        assertEquals(resting, microShift.targetHeightPx)
        assertTrue(microShift.snapImmediate)

        // Real second-line wrap (> threshold) grows immediately with 0ms snap
        val wrapGrow = evaluateComposerWrapHeight(
            measuredHeightPx = resting + 40,
            currentHeightPx = resting,
            restingHeightPx = resting,
            lineHeightPx = lineHeight,
            minHysteresisPx = minHysteresis
        )
        assertEquals(resting + 40, wrapGrow.targetHeightPx)
        assertTrue(wrapGrow.snapImmediate)

        // Shrinking uses critically damped animation (snapImmediate = false)
        val shrink = evaluateComposerWrapHeight(
            measuredHeightPx = resting,
            currentHeightPx = resting + 40,
            restingHeightPx = resting,
            lineHeightPx = lineHeight,
            minHysteresisPx = minHysteresis
        )
        assertEquals(resting, shrink.targetHeightPx)
        assertFalse(shrink.snapImmediate)
    }

    @Test
    fun composerInlineCompletion_prefixSlicingAnd64EntryLru() {
        assertEquals("world!", sliceInlineCompletion("hello world!", "hello "))
        assertEquals("", sliceInlineCompletion("hello world!", "hello world!"))
        assertEquals("", sliceInlineCompletion("hello world!", "hi"))
        assertEquals("", sliceInlineCompletion(null, "hello"))

        val lru = CompletionLruCache(maxEntries = 64)
        for (i in 1..70) {
            lru.put("k$i", "v$i")
        }
        assertEquals(64, lru.size())
        assertNull(lru.get("k1"))
        assertNull(lru.get("k6"))
        assertEquals("v7", lru.get("k7"))
        assertEquals("v70", lru.get("k70"))
    }

    @Test
    fun optionAAudioAndAttachmentMetadata_deserializesAndNormalizesWithoutZeroDuration() {
        val rawJson = """
            {
              "id": "e-audio-1",
              "seq": 42,
              "timestampMs": 1700000000000,
              "kind": "user-attachment",
              "filePath": "/uploads/voice.m4a",
              "fileName": "voice.m4a",
              "mimeType": "audio/mp4",
              "size_bytes": 98304,
              "duration_ms": 14500,
              "width": 1080,
              "height": 1920,
              "peaks": [0.1, 0.5, 0.9, 0.4],
              "transcript": "Testing voice memo metadata"
            }
        """.trimIndent()
        val entry = HostEventDecoder.json.decodeFromString<TranscriptEntry>(rawJson)
        assertEquals(98304L, entry.resolvedSizeBytes)
        assertEquals(14500L, entry.resolvedDurationMs)
        assertEquals(1080, entry.width)
        assertEquals(1920, entry.height)
        assertEquals(listOf(0.1f, 0.5f, 0.9f, 0.4f), entry.peaks)
        assertEquals("Testing voice memo metadata", entry.transcript)

        val normalized = TranscriptNormalizer.normalizeTranscript(listOf(entry))
        val tile = normalized.single() as NormalizedChatItem.UserAttachmentTile
        assertEquals(98304L, tile.sizeBytes)
        assertEquals(14500L, tile.durationMs)
        assertEquals(1080, tile.width)
        assertEquals(1920, tile.height)
        assertEquals("Testing voice memo metadata", tile.transcript)

        // Text-only VoiceMemoPellet duration estimation is never 0:00
        assertTrue(estimateSpokenDurationMs("Hello, this is a quick update.") >= 1200L)
        assertTrue(estimateSpokenDurationMs("你好，这是一个测试语音条。") >= 1200L)

        // AttachmentRef snake_case / camelCase sizeBytes preservation
        val ref = AttachmentRef(path = "/a.pdf", sizeBytesSnake = 2048L, durationMs = 5000L)
        assertEquals(2048L, ref.resolvedSizeBytes)
        assertEquals(5000L, ref.resolvedDurationMs)
    }

    @Test
    fun fileKindIcon_classifiesAll17KindsAndPreviewModes() {
        assertEquals(FileKind.PDF, classifyFileKind("report.pdf"))
        assertEquals(FileKind.PPT, classifyFileKind("deck.pptx"))
        assertEquals(FileKind.XLS, classifyFileKind("sheet.xlsx"))
        assertEquals(FileKind.CSV, classifyFileKind("data.csv"))
        assertEquals(FileKind.DOCX, classifyFileKind("spec.docx"))
        assertEquals(FileKind.AUDIO, classifyFileKind("track.flac"))
        assertEquals(FileKind.VIDEO, classifyFileKind("clip.mov"))
        assertEquals(FileKind.IMAGE, classifyFileKind("photo.webp"))
        assertEquals(FileKind.ARCHIVE, classifyFileKind("bundle.tar.gz"))
        assertEquals(FileKind.JSON, classifyFileKind("config.json"))
        assertEquals(FileKind.HTML, classifyFileKind("index.html"))
        assertEquals(FileKind.MARKDOWN, classifyFileKind("README.md"))
        assertEquals(FileKind.CODE, classifyFileKind("MainActivity.kt"))
        assertEquals(FileKind.FONT, classifyFileKind("Inter.ttf"))
        assertEquals(FileKind.CONFIG, classifyFileKind("docker.yaml"))
        assertEquals(FileKind.TXT, classifyFileKind("notes.txt"))
        assertEquals(FileKind.GENERIC, classifyFileKind("blob.bin"))

        assertEquals(FilePreviewMode.Audio, resolveFilePreviewMode("song.mp3", null))
        assertEquals(FilePreviewMode.Pdf, resolveFilePreviewMode("doc.pdf", null))
        assertEquals(FilePreviewMode.Html, resolveFilePreviewMode("page.htm", null))
        assertEquals(FilePreviewMode.Csv, resolveFilePreviewMode("rows.tsv", null))
        assertEquals(FilePreviewMode.Code, resolveFilePreviewMode("App.kt", null))
        assertEquals(FilePreviewMode.Unsupported, resolveFilePreviewMode("app.apk", null))

        val parsedCsv = parseDelimitedTable("name,role\n\"Ada, L.\",engineer\nBob,pm", ',')
        assertEquals(3, parsedCsv.size)
        assertEquals(listOf("Ada, L.", "engineer"), parsedCsv[1])
    }

    @Test
    fun approvalCard_answerLockStackGroupingAndCautionWhitespace() {
        val lock = ApprovalAnswerLock(inFlightDecision = "allow-once")
        assertTrue(lock.isLocked)
        assertEquals(1f, lock.buttonAlpha("allow-once"))
        assertEquals(0.45f, lock.buttonAlpha("deny"))

        fun mkApproval(id: String, status: String, cmd: String? = null) = NormalizedChatItem.ApprovalCard(
            entryId = id,
            seq = 1L,
            timestampMs = 1000L,
            approvalType = "local-tool-permission",
            status = status,
            title = "Approve",
            subtitle = null,
            detail = cmd,
            expiresAtMs = null,
            actions = emptyList(),
            command = cmd
        )

        val items: List<NormalizedChatItem> = listOf(
            mkApproval("a1", "pending", "ls"),
            mkApproval("a2", "pending", "pwd"),
            mkApproval("a3", "approved", "echo hi"),
            mkApproval("a4", "pending", "sudo rm -rf /tmp/x")
        )
        val runs = groupPendingApprovalRuns(items)
        assertEquals(2, runs.size)
        assertEquals(listOf("a1", "a2"), runs[0].map { it.entryId })
        assertEquals(listOf("a4"), runs[1].map { it.entryId })

        assertFalse(hasCautionCommandRisk(mkApproval("ok", "pending", "ls -la")))
        assertTrue(hasCautionCommandRisk(mkApproval("bad", "pending", "sudo rm -rf /tmp/x")))

        val wsText = buildVisibleWhitespaceCode("  echo hi\t", Color.White, Color.Gray).text
        assertEquals("··echo hi→", wsText)
    }

    @Test
    fun transcriptNewBoundary_queuedDivider_andDeepLinks() {
        val e1 = TranscriptEntry(id = "e1", seq = 1L, timestampMs = 1000L, kind = "message")
        val e2 = TranscriptEntry(id = "e2", seq = 2L, timestampMs = 2000L, kind = "message")
        assertFalse(TranscriptNormalizer.windowReachesBoundary(listOf(e2), nextBeforeSeq = 1L, lastViewedAtMs = 1500L))
        assertTrue(TranscriptNormalizer.windowReachesBoundary(listOf(e1, e2), nextBeforeSeq = 1L, lastViewedAtMs = 1500L))
        assertTrue(TranscriptNormalizer.windowReachesBoundary(listOf(e2), nextBeforeSeq = null, lastViewedAtMs = 1500L))

        val n1 = NormalizedChatItem.MessageBubble(
            entryId = "e2",
            seq = 2L,
            timestampMs = 2000L,
            isUser = false,
            content = "new",
            isStreaming = false,
            author = null,
            senderName = null,
            attachments = emptyList(),
            replyTo = null,
            localStatus = null,
            localError = null,
            clientNonce = null
        )
        assertFalse(
            ChatTranscriptLayoutRules.shouldInsertNewDividerBeforeItem(
                item = n1,
                unreadAnchorEntryId = null,
                initialLastViewedAt = 1500L,
                windowReachesBoundary = false,
                alreadyInserted = false
            )
        )
        assertTrue(
            ChatTranscriptLayoutRules.shouldInsertNewDividerBeforeItem(
                item = n1,
                unreadAnchorEntryId = "e2",
                initialLastViewedAt = 0L,
                windowReachesBoundary = false,
                alreadyInserted = false
            )
        )

        val queued = n1.copy(entryId = "local-1", isUser = true, localStatus = "queued")
        assertTrue(ChatTranscriptLayoutRules.isQueuedOutboxItem(queued))

        val urls = extractDeepAndWebUrls("Open rokbot://agent/alpha, [Docs](https://example.com/a) or rokbot://settings/theme.")
        assertEquals(
            listOf("rokbot://agent/alpha", "https://example.com/a", "rokbot://settings/theme"),
            urls
        )
        assertTrue(isInAppDeepLinkUrl("rokbot://agent/alpha"))
        assertTrue(isInAppDeepLinkUrl("rokbot://settings/connectors"))
        assertFalse(isInAppDeepLinkUrl("https://example.com"))

        val tableMd = "| Name | Score |\n|---|---|\n| Ada | 100 |"
        val csv = formatFirstMarkdownTable(tableMd)
        assertNotNull(csv)
        assertEquals("Name,Score\nAda,100", csv)
    }
}
