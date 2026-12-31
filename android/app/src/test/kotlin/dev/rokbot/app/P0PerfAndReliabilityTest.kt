package dev.rokbot.app

import android.content.Context
import android.media.AudioDeviceInfo
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.ui.chat.FilePreviewMode
import dev.rokbot.app.ui.chat.VoiceAudioRoute
import dev.rokbot.app.ui.chat.buildPreviewCacheFileName
import dev.rokbot.app.ui.chat.extractOfficePreviewText
import dev.rokbot.app.ui.chat.joinWritersAndReleaseAudioTrack
import dev.rokbot.app.ui.chat.prunePreviewAndViewerCache
import dev.rokbot.app.ui.chat.readPreviewTextBounded
import dev.rokbot.app.ui.chat.resolveFilePreviewMode
import dev.rokbot.app.ui.chat.selectCommunicationDeviceType
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.Headers
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class P0PerfAndReliabilityTest {

    private fun writeZipFile(target: File, entries: Map<String, String>) {
        ZipOutputStream(FileOutputStream(target)).use { zos ->
            for ((name, content) in entries) {
                zos.putNextEntry(ZipEntry(name))
                zos.write(content.toByteArray(Charsets.UTF_8))
                zos.closeEntry()
            }
        }
    }

    @Test
    fun `selectCommunicationDeviceType recognizes BLE speaker, wired, and USB headsets`() {
        assertEquals(
            AudioDeviceInfo.TYPE_BLE_SPEAKER,
            selectCommunicationDeviceType(
                listOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BLE_SPEAKER),
                VoiceAudioRoute.BLUETOOTH
            )
        )
        assertEquals(
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            selectCommunicationDeviceType(
                listOf(AudioDeviceInfo.TYPE_BLE_SPEAKER, AudioDeviceInfo.TYPE_BLUETOOTH_SCO),
                VoiceAudioRoute.BLUETOOTH
            )
        )
        assertEquals(
            AudioDeviceInfo.TYPE_USB_HEADSET,
            selectCommunicationDeviceType(
                listOf(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE, AudioDeviceInfo.TYPE_USB_HEADSET),
                VoiceAudioRoute.EARPIECE
            )
        )
        assertEquals(
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            selectCommunicationDeviceType(
                listOf(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE, AudioDeviceInfo.TYPE_WIRED_HEADSET),
                VoiceAudioRoute.EARPIECE
            )
        )
        assertEquals(
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            selectCommunicationDeviceType(
                listOf(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE, AudioDeviceInfo.TYPE_WIRED_HEADPHONES),
                VoiceAudioRoute.EARPIECE
            )
        )
        assertEquals(
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
            selectCommunicationDeviceType(
                listOf(AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_BUILTIN_SPEAKER),
                VoiceAudioRoute.SPEAKER
            )
        )
    }

    @Test
    fun `joinWritersAndReleaseAudioTrack waits for active IO writers before releasing track`() = runBlocking {
        val writerStarted = CompletableDeferred<Unit>()
        val allowWriterFinish = CompletableDeferred<Unit>()
        val releasedBeforeWriterDone = AtomicBoolean(false)
        val writerFinished = AtomicBoolean(false)
        val released = AtomicBoolean(false)

        val writerJob = launch(Dispatchers.IO) {
            writerStarted.complete(Unit)
            allowWriterFinish.await()
            writerFinished.set(true)
        }
        writerStarted.await()

        val releaseJob = launch(Dispatchers.IO) {
            joinWritersAndReleaseAudioTrack(
                writerJobs = listOf(writerJob),
                timeoutMs = 2_000L,
                onRelease = {
                    if (!writerFinished.get()) {
                        releasedBeforeWriterDone.set(true)
                    }
                    released.set(true)
                }
            )
        }

        Thread.sleep(50L)
        assertFalse("Release must wait until writer finishes", released.get())
        allowWriterFinish.complete(Unit)
        releaseJob.join()
        assertTrue(released.get())
        assertFalse(releasedBeforeWriterDone.get())
    }

    @Test
    fun `buildPreviewCacheFileName uses SHA-256 across host, path, size, and updatedAt`() {
        val a = buildPreviewCacheFileName("https://HostA:18990/", "/tmp/report.txt", 100L, "1700", "report.txt")
        val aSameHostNorm = buildPreviewCacheFileName("https://hosta:18990", "/tmp/report.txt", 100L, "1700", "report.txt")
        val bDiffSize = buildPreviewCacheFileName("https://hosta:18990", "/tmp/report.txt", 200L, "1700", "report.txt")
        val cDiffUpdated = buildPreviewCacheFileName("https://hosta:18990", "/tmp/report.txt", 100L, "1701", "report.txt")
        val dDiffHost = buildPreviewCacheFileName("https://hostb:18990", "/tmp/report.txt", 100L, "1700", "report.txt")

        assertEquals(a, aSameHostNorm)
        assertTrue(a.startsWith("preview_"))
        assertTrue(a.endsWith("_report.txt"))
        assertNotEquals(a, bDiffSize)
        assertNotEquals(a, cDiffUpdated)
        assertNotEquals(a, dDiffHost)
    }

    @Test
    fun `prunePreviewAndViewerCache enforces TTL and LRU bounds while sparing unrelated files`() {
        val dir = File.createTempFile("rokbot_cache_prune_", "").apply {
            delete()
            mkdirs()
        }
        try {
            val now = 1_000_000_000L
            val expiredPreview = File(dir, "preview_old.txt").apply {
                writeBytes(ByteArray(100))
                setLastModified(now - 10_000L)
            }
            val staleTmp = File(dir, "viewer_http_abc_.tmp").apply {
                writeBytes(ByteArray(100))
                setLastModified(now - 7_200_000L)
            }
            val oldestActive = File(dir, "viewer_http_1.img").apply {
                writeBytes(ByteArray(600))
                setLastModified(now - 500L)
            }
            val middleActive = File(dir, "preview_mid.json").apply {
                writeBytes(ByteArray(600))
                setLastModified(now - 300L)
            }
            val newestActive = File(dir, "viewer_http_2.img").apply {
                writeBytes(ByteArray(600))
                setLastModified(now - 100L)
            }
            val unrelated = File(dir, "keep_me.db").apply {
                writeBytes(ByteArray(5_000))
                setLastModified(now - 99_999_999L)
            }

            val deleted = prunePreviewAndViewerCache(
                cacheDir = dir,
                maxBytes = 1_500L,
                lowWaterBytes = 1_200L,
                maxAgeMs = 5_000L,
                nowMs = now
            )

            assertFalse(expiredPreview.exists())
            assertFalse(staleTmp.exists())
            assertFalse(oldestActive.exists())
            assertTrue(middleActive.exists())
            assertTrue(newestActive.exists())
            assertTrue(unrelated.exists())
            assertEquals(3, deleted)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `readPreviewTextBounded streams capped bytes safely without OOM or broken UTF-8`() {
        val tmp = File.createTempFile("rokbot_large_text_", ".csv")
        try {
            val row = "col1,col2,中文内容\n".toByteArray(Charsets.UTF_8)
            FileOutputStream(tmp).use { out ->
                repeat(400) { out.write(row) }
            }
            val res = readPreviewTextBounded(tmp, maxBytes = 1_025, trimIncompleteLastLine = true)
            assertTrue(res.truncated)
            assertTrue(res.totalBytes > 1_025L)
            assertFalse("Replacement char should not appear at UTF-8 cut", res.text.contains('\uFFFD'))
            assertTrue(res.text.lines().all { it == "col1,col2,中文内容" })
        } finally {
            tmp.delete()
        }
    }

    @Test
    fun `resolveFilePreviewMode and extractOfficePreviewText handle docx, xlsx, pptx cleanly`() {
        assertEquals(FilePreviewMode.Office, resolveFilePreviewMode("proposal.docx", null))
        assertEquals(FilePreviewMode.Office, resolveFilePreviewMode("metrics.xlsx", null))
        assertEquals(FilePreviewMode.Office, resolveFilePreviewMode("deck.pptx", null))
        assertEquals(
            FilePreviewMode.Office,
            resolveFilePreviewMode("blob", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        )

        val docxFile = File.createTempFile("rokbot_test_", ".docx")
        val xlsxFile = File.createTempFile("rokbot_test_", ".xlsx")
        val pptxFile = File.createTempFile("rokbot_test_", ".pptx")
        val corruptDocx = File.createTempFile("rokbot_corrupt_", ".docx")
        try {
            writeZipFile(
                docxFile,
                mapOf(
                    "word/document.xml" to """<w:document><w:body><w:p><w:r><w:t>Hello Docx</w:t></w:r></w:p><w:p><w:r><w:t>Second Line</w:t></w:r></w:p></w:body></w:document>"""
                )
            )
            val docxRes = extractOfficePreviewText(docxFile, "docx")
            assertNotNull(docxRes)
            assertTrue(docxRes!!.text.contains("Hello Docx"))
            assertTrue(docxRes.text.contains("Second Line"))

            writeZipFile(
                xlsxFile,
                mapOf(
                    "xl/sharedStrings.xml" to """<sst><si><t>Revenue</t></si><si><t>Q4</t></si></sst>""",
                    "xl/worksheets/sheet1.xml" to """<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c><v>4200</v></c></row></sheetData></worksheet>"""
                )
            )
            val xlsxRes = extractOfficePreviewText(xlsxFile, "xlsx")
            assertNotNull(xlsxRes)
            assertTrue(xlsxRes!!.text.contains("Revenue\tQ4\t4200"))

            writeZipFile(
                pptxFile,
                mapOf(
                    "ppt/slides/slide1.xml" to """<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide Title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"""
                )
            )
            val pptxRes = extractOfficePreviewText(pptxFile, "pptx")
            assertNotNull(pptxRes)
            assertTrue(pptxRes!!.text.contains("Slide Title"))

            corruptDocx.writeText("not-a-zip")
            assertNull(extractOfficePreviewText(corruptDocx, "docx"))
        } finally {
            docxFile.delete()
            xlsxFile.delete()
            pptxFile.delete()
            corruptDocx.delete()
        }
    }

    @Test
    fun `HostApiService idempotent header check handles proxy casing and retries with gatewayUrlProvider`() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val api = HostApiService(context = context, okHttpClient = OkHttpClient())

        assertTrue(api.isIdempotentUploadHeaderEnabled(Headers.headersOf("x-rokbot-upload-idempotent", "1")))
        assertTrue(api.isIdempotentUploadHeaderEnabled(Headers.headersOf("X-ROKBOT-UPLOAD-IDEMPOTENT", "true")))
        assertTrue(api.isIdempotentUploadHeaderEnabled(Headers.headersOf("X-RokBot-Upload-Idempotent", "1, 1")))
        assertFalse(api.isIdempotentUploadHeaderEnabled(Headers.headersOf("X-RokBot-Upload-Idempotent", "0")))
        assertEquals("https://host.example.com:8443", api.normalizeUploadBaseKey("HTTPS://Host.Example.COM:8443/"))

        val totalSize = 5 * 1024 * 1024
        val payload = ByteArray(totalSize) { 0x33 }
        val chunk1Calls = AtomicInteger(0)
        val received = ConcurrentHashMap<Long, ByteArray>()
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl ?: return MockResponse().setResponseCode(404)
                if (url.encodedPath == "/local/attachments/upload") {
                    val off = url.queryParameter("offset")?.toLongOrNull() ?: -1L
                    if (off == 2L * 1024 * 1024 && chunk1Calls.incrementAndGet() == 1) {
                        return MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                    }
                    received[off] = request.body.readByteArray()
                    val done = received.values.sumOf { it.size }
                    val body = if (done >= totalSize) """{"committedPath":"/tmp/proxy-idem.bin"}""" else "{}"
                    return MockResponse()
                        .setResponseCode(200)
                        .addHeader("x-rokbot-upload-idempotent", "1")
                        .setBody(body)
                }
                return MockResponse().setResponseCode(404)
            }
        }
        server.start()
        try {
            val base = server.url("/").toString().trimEnd('/')
            val providerApi = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { base },
                tokenProvider = { "tok-proxy-123456" }
            )
            val committed = providerApi.uploadAttachmentChunked(
                agentId = "main",
                filename = "proxy-idem.bin",
                totalSize = totalSize.toLong(),
                streamProvider = { ByteArrayInputStream(payload) },
                onProgress = {}
            )
            assertEquals("/tmp/proxy-idem.bin", committed)
            assertEquals(2, chunk1Calls.get())
        } finally {
            server.shutdown()
        }
    }
}
