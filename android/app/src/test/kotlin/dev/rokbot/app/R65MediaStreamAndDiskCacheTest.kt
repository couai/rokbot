package dev.rokbot.app

import dev.rokbot.app.data.local.MediaDiskCache
import dev.rokbot.app.data.remote.AttachmentChunkDataSource
import dev.rokbot.app.ui.chat.shouldDeferMediaNetworkFetch
import dev.rokbot.app.ui.chat.stripThumbnailQueryParams
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.nio.file.Files

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class R65MediaStreamAndDiskCacheTest {

    @Test
    fun stableMediaCacheKey_ignoresDynamicTailcatLoopbackPort() {
        val keyA = MediaDiskCache.stableMediaCacheKey(
            hostId = "tailcat://connect/tcExample123",
            agentId = "bot-1",
            path = "file:///data/agents/bot-1/attachments/photo%201.png",
            variant = "w720"
        )
        val keyB = MediaDiskCache.stableMediaCacheKey(
            hostId = "tailcat://connect/tcExample123/",
            agentId = "bot-1",
            path = "/data/agents/bot-1/attachments/photo 1.png",
            variant = "w720"
        )
        assertEquals(keyA, keyB)
    }

    @Test
    fun putImageBytesAndPeekImageFile_persistAndPruneLru() {
        val dir = Files.createTempDirectory("rokbot-media-cache-test").toFile()
        try {
            val k1 = MediaDiskCache.stableMediaCacheKey("h1", "a1", "/img1.jpg", "w720")
            val k2 = MediaDiskCache.stableMediaCacheKey("h1", "a1", "/img2.jpg", "w720")
            val bytes1 = ByteArray(1024) { 1 }
            val bytes2 = ByteArray(1024) { 2 }

            val f1 = MediaDiskCache.putImageBytesInDir(dir, k1, bytes1, "image/jpeg")
            val f2 = MediaDiskCache.putImageBytesInDir(dir, k2, bytes2, "image/jpeg")
            assertNotNull(f1)
            assertNotNull(f2)
            assertNotNull(MediaDiskCache.peekImageFileInDir(dir, k1))
            assertNotNull(MediaDiskCache.peekImageFileInDir(dir, k2))

            // Force oldest mtime on f1 so LRU evicts k1 first
            f1!!.setLastModified(1_000L)
            f2!!.setLastModified(5_000L)
            val after = MediaDiskCache.pruneDirectoriesNow(
                dirs = listOf(dir),
                highWaterBytes = 1_500L,
                lowWaterBytes = 1_024L
            )
            assertTrue(after <= 1_024L)
            assertNull(MediaDiskCache.peekImageFileInDir(dir, k1))
            assertNotNull(MediaDiskCache.peekImageFileInDir(dir, k2))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun chunkStreamUri_roundTripsAgentIdAndPath() {
        val uri = AttachmentChunkDataSource.buildUri("bot-42", "/agents/bot-42/attachments/demo video.mp4")
        assertEquals("rokbot-chunk", uri.scheme)
        assertEquals("bot-42", uri.getQueryParameter("agentId"))
        assertEquals("/agents/bot-42/attachments/demo video.mp4", uri.getQueryParameter("path"))
    }

    @Test
    fun stripThumbnailQueryParams_removesWidthAndQualityOnStreamUrlsOnly() {
        val thumbUrl = "http://127.0.0.1:18080/local/attachments/stream?agentId=bot-1&path=%2Fa.png&w=720&q=80&ticket=abc"
        assertEquals(
            "http://127.0.0.1:18080/local/attachments/stream?agentId=bot-1&path=%2Fa.png&ticket=abc",
            stripThumbnailQueryParams(thumbUrl)
        )
        val nonStreamUrl = "https://example.com/photo.png?w=720&q=80"
        assertEquals(nonStreamUrl, stripThumbnailQueryParams(nonStreamUrl))
        val localFile = "file:///data/user/0/dev.rokbot.app/files/media_cache/a.png"
        assertEquals(localFile, stripThumbnailQueryParams(localFile))
    }

    @Test
    fun shouldDeferMediaNetworkFetch_defersOnlyColdHitsWhileScrolling() {
        assertTrue(shouldDeferMediaNetworkFetch(hasLocalHit = false, isScrolling = true))
        assertTrue(!shouldDeferMediaNetworkFetch(hasLocalHit = true, isScrolling = true))
        assertTrue(!shouldDeferMediaNetworkFetch(hasLocalHit = false, isScrolling = false))
        assertTrue(!shouldDeferMediaNetworkFetch(hasLocalHit = true, isScrolling = false))
    }
}
