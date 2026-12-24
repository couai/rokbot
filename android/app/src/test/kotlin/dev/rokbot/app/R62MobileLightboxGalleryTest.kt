package dev.rokbot.app

import dev.rokbot.app.ui.chat.MediaLightboxItem
import dev.rokbot.app.ui.chat.deduplicateBatchFileNames
import dev.rokbot.app.ui.chat.isDirectlyLoadableMediaSource
import dev.rokbot.app.ui.chat.mergeGalleryItemsIntoConversation
import dev.rokbot.app.ui.chat.resolveExportSourceWithFallback
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class R62MobileLightboxGalleryTest {

    @Test
    fun isDirectlyLoadableMediaSource_rejectsServerPathsAndBlank() {
        assertFalse(isDirectlyLoadableMediaSource(""))
        assertFalse(isDirectlyLoadableMediaSource("   "))
        assertFalse(isDirectlyLoadableMediaSource("/data/runtime/host-data/agents/a1/attachments/abc.png"))
        assertFalse(isDirectlyLoadableMediaSource("file:///data/runtime/host-data/agents/a1/attachments/abc.png"))
        assertFalse(isDirectlyLoadableMediaSource("/nonexistent/rokbot/missing_image.png"))
        assertFalse(isDirectlyLoadableMediaSource("relative/path/image.png"))
    }

    @Test
    fun isDirectlyLoadableMediaSource_acceptsRemoteDataContentAndExistingLocalFile() {
        assertTrue(isDirectlyLoadableMediaSource("https://example.com/img.png"))
        assertTrue(isDirectlyLoadableMediaSource("http://192.168.1.2:8080/local/attachments/stream?id=1"))
        assertTrue(isDirectlyLoadableMediaSource("data:image/png;base64,AAAA"))
        assertTrue(isDirectlyLoadableMediaSource("content://media/external/images/media/42"))

        val tempFile = File.createTempFile("rokbot_lightbox_test_", ".png")
        try {
            tempFile.writeBytes(byteArrayOf(1, 2, 3, 4))
            assertTrue(isDirectlyLoadableMediaSource(tempFile.absolutePath))
            assertTrue(isDirectlyLoadableMediaSource(tempFile.toURI().toString()))
        } finally {
            tempFile.delete()
        }
    }

    @Test
    fun mergeGalleryItemsIntoConversation_mergesAllResolvedSiblingsAndMatchesByKey() {
        val convGallery = listOf(
            MediaLightboxItem(
                source = "",
                name = "image.png",
                attachmentKey = "e1|/host/a.png|image.png|0",
                rawPath = "/host/a.png"
            ),
            MediaLightboxItem(
                source = "",
                name = "image.png",
                attachmentKey = "e1|/host/b.png|image.png|1",
                rawPath = "/host/b.png"
            ),
            MediaLightboxItem(
                source = "",
                name = "image.png",
                attachmentKey = "e2|/host/c.png|image.png|0",
                rawPath = "/host/c.png"
            )
        )
        val siblingItems = listOf(
            MediaLightboxItem(
                source = "https://host/stream/a",
                name = "image.png",
                headers = mapOf("Authorization" to "Bearer t"),
                attachmentKey = "e1|/host/a.png|image.png|0",
                rawPath = "/host/a.png"
            ),
            MediaLightboxItem(
                source = "https://host/stream/b",
                name = "image.png",
                headers = mapOf("Authorization" to "Bearer t"),
                attachmentKey = "e1|/host/b.png|image.png|1",
                rawPath = "/host/b.png"
            )
        )

        val (merged, targetIdx) = mergeGalleryItemsIntoConversation(convGallery, siblingItems, localIdx = 1)
        assertEquals(3, merged.size)
        assertEquals(1, targetIdx)
        assertEquals("https://host/stream/a", merged[0].source)
        assertEquals("https://host/stream/b", merged[1].source)
        assertEquals("", merged[2].source)
        assertEquals("Bearer t", merged[0].headers["Authorization"])
        assertEquals("Bearer t", merged[1].headers["Authorization"])
    }

    @Test
    fun resolveExportSourceWithFallback_invokesLazyResolverForRawHostPath() = runBlocking {
        var lazyCalls = 0
        val expected = byteArrayOf(10, 20, 30)
        val item = MediaLightboxItem(
            source = "/data/runtime/host-data/agents/a1/attachments/hash.png",
            name = "hash.png",
            lazyResolver = {
                lazyCalls += 1
                "data:image/png;base64,ChQe" to emptyMap()
            }
        )

        val result = resolveExportSourceWithFallback(
            item = item,
            reader = { src, _ -> if (src.startsWith("data:")) expected else null }
        )

        assertEquals(1, lazyCalls)
        assertNotNull(result)
        assertEquals("data:image/png;base64,ChQe", result!!.first.first)
        assertArrayEquals(expected, result.second)
    }

    @Test
    fun resolveExportSourceWithFallback_fallsBackWhenPrimaryStreamFails() = runBlocking {
        var fallbackCalls = 0
        val expected = byteArrayOf(7, 8, 9)
        val item = MediaLightboxItem(
            source = "https://legacy-host/local/attachments/stream?id=1",
            name = "photo.png",
            fallbackResolver = {
                fallbackCalls += 1
                "data:image/png;base64,BwgJ" to emptyMap()
            }
        )

        val result = resolveExportSourceWithFallback(
            item = item,
            reader = { src, _ ->
                if (src.startsWith("https://legacy-host/")) null else expected
            }
        )

        assertEquals(1, fallbackCalls)
        assertNotNull(result)
        assertEquals("data:image/png;base64,BwgJ", result!!.first.first)
        assertArrayEquals(expected, result.second)
    }

    @Test
    fun resolveExportSourceWithFallback_returnsNullWhenBothFail() = runBlocking {
        val item = MediaLightboxItem(
            source = "/data/runtime/host-data/missing.png",
            name = "missing.png",
            lazyResolver = { null },
            fallbackResolver = { null }
        )
        val result = resolveExportSourceWithFallback(
            item = item,
            reader = { _, _ -> null }
        )
        assertNull(result)
    }

    @Test
    fun deduplicateBatchFileNames_makesDuplicatesUniqueBeforeExtension() {
        val input = listOf("image.png", "image.png", "IMAGE.PNG", "shot.jpg", "")
        val out = deduplicateBatchFileNames(input)
        assertEquals(listOf("image.png", "image_2.png", "IMAGE_3.PNG", "shot.jpg", "rokbot_image_5.png"), out)
    }
}
