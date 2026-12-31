package dev.rokbot.nativeapp

import android.content.Context
import android.graphics.Bitmap
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ZoomImageViewCacheTest {

    @Test
    fun `clearStaticCaches evicts cached base and tile bitmaps`() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val bmp = Bitmap.createBitmap(64, 64, Bitmap.Config.ARGB_8888)
        val baos = ByteArrayOutputStream()
        assertTrue(bmp.compress(Bitmap.CompressFormat.PNG, 100, baos))
        bmp.recycle()

        val file = File(context.cacheDir, "zoom_cache_clear_${System.nanoTime()}.png")
        file.writeBytes(baos.toByteArray())
        try {
            ZoomImageView.clearStaticCaches()
            assertEquals(0, ZoomImageView.staticCacheTotalBytes())

            val view = ZoomImageView(context)
            val src = ZoomImageView.Source("cache-clear-key", file.absolutePath, 64, 64, 0)
            view.setSource(src)
            // Allow background base decoder thread to populate BASE_CACHE
            val deadline = System.currentTimeMillis() + 3_000L
            while (ZoomImageView.staticCacheTotalBytes() == 0 && System.currentTimeMillis() < deadline) {
                Thread.sleep(20L)
            }
            assertTrue("Expected BASE_CACHE to hold decoded bitmap", ZoomImageView.staticCacheTotalBytes() > 0)

            ZoomImageView.clearStaticCaches()
            assertEquals(0, ZoomImageView.staticCacheTotalBytes())
            view.release()
        } finally {
            file.delete()
        }
    }
}
