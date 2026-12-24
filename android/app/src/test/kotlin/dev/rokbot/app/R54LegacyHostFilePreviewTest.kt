package dev.rokbot.app

import dev.rokbot.app.ui.chat.buildDoubleSandboxedHtml
import dev.rokbot.app.ui.chat.inferMimeFromExtension
import dev.rokbot.app.ui.chat.isExistingLocalFileUri
import dev.rokbot.app.ui.chat.resolveLocalDeviceFile
import dev.rokbot.app.ui.chat.stripFileSchemePath
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class R54LegacyHostFilePreviewTest {
    @Test
    fun resolveLocalDeviceFile_rejectsRemoteHostAndNonFileUris() {
        assertNull(
            resolveLocalDeviceFile(
                "file:///data/runtime/host-data/agents/ac42d334-947d-4a3c-abad-36efb5539e4c/attachments/4c9da0568ae8ecd57d817c67f807c94718fa9e88badc16ece334b7dface61549.html"
            )
        )
        assertNull(
            resolveLocalDeviceFile(
                "/data/runtime/host-data/agents/ac42d334-947d-4a3c-abad-36efb5539e4c/attachments/4c9da0568ae8ecd57d817c67f807c94718fa9e88badc16ece334b7dface61549.html"
            )
        )
        assertNull(resolveLocalDeviceFile("content://com.android.providers.downloads.documents/document/42"))
        assertNull(resolveLocalDeviceFile("https://example.com/index.html"))
        assertNull(resolveLocalDeviceFile("http://127.0.0.1:8080/index.html"))
        assertNull(resolveLocalDeviceFile("   "))
    }

    @Test
    fun resolveLocalDeviceFile_returnsExistingFileForRawAndFileScheme() {
        val tmp = File.createTempFile("rokbot_r54_", ".html")
        try {
            tmp.writeText("<h1>hello</h1>")
            val fromRaw = resolveLocalDeviceFile(tmp.absolutePath)
            assertNotNull(fromRaw)
            assertEquals(tmp.absolutePath, fromRaw!!.absolutePath)

            val fileUri = "file://${tmp.absolutePath}"
            val fromUri = resolveLocalDeviceFile(fileUri)
            assertNotNull(fromUri)
            assertEquals(tmp.absolutePath, fromUri!!.absolutePath)
            assertTrue(isExistingLocalFileUri(fileUri))
        } finally {
            tmp.delete()
        }
    }

    @Test
    fun stripAndLocalUriHelpers_handleLegacyHostPaths() {
        val raw = "file:///data/runtime/host-data/agents/a/attachments/x.html"
        assertEquals(
            "/data/runtime/host-data/agents/a/attachments/x.html",
            stripFileSchemePath(raw)
        )
        assertFalse(isExistingLocalFileUri(raw))
    }

    @Test
    fun htmlPreviewSandbox_usesValidFrameSrcAndInjectsViewport() {
        val withoutViewport = buildDoubleSandboxedHtml("<html><head><title>Hi</title></head><body>Hello</body></html>")
        assertTrue(withoutViewport.contains("frame-src 'self' about: data: blob:"))
        assertFalse(withoutViewport.contains("frame-src about:srcdoc"))
        assertTrue(withoutViewport.contains("name=&quot;viewport&quot;"))

        val withViewport = buildDoubleSandboxedHtml(
            """<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body>Ok</body></html>"""
        )
        val viewportCount = Regex("""name=&quot;viewport&quot;""").findAll(withViewport).count()
        assertEquals(1, viewportCount)
    }

    @Test
    fun inferMimeFromExtension_coversWebAndOfficeTypes() {
        assertEquals("text/html", inferMimeFromExtension("index.html"))
        assertEquals("text/css", inferMimeFromExtension("style.css"))
        assertEquals("application/javascript", inferMimeFromExtension("app.js"))
    }
}
