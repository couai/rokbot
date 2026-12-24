package dev.rokbot.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.util.Base64
import android.view.MotionEvent
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.ui.chat.prepareViewerImageSource
import dev.rokbot.nativeapp.ImageViewerMath
import dev.rokbot.nativeapp.ZoomImageView
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class FullscreenImageViewerTest {

    private fun makePngBytes(width: Int = 24, height: Int = 16): ByteArray {
        val bmp = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        val baos = ByteArrayOutputStream()
        assertTrue(bmp.compress(Bitmap.CompressFormat.PNG, 100, baos))
        bmp.recycle()
        return baos.toByteArray()
    }

    @Test
    fun `prepareViewerImageSource decodes data URL atomically and reuses cache file`() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val pngBytes = makePngBytes(24, 16)
        val b64 = Base64.encodeToString(pngBytes, Base64.NO_WRAP)
        val dataUrl = "data:image/png;base64,$b64"

        val key = ImageViewerMath.sourceKey(dataUrl)
        val cachedFile = File(context.cacheDir, "viewer_$key.img")
        cachedFile.delete()

        val first = prepareViewerImageSource(context, dataUrl)
        assertNotNull(first)
        assertEquals(key, first!!.key)
        assertEquals(cachedFile.absolutePath, first.path)
        assertEquals(24, first.width)
        assertEquals(16, first.height)
        assertTrue(cachedFile.exists())
        assertEquals(pngBytes.size.toLong(), cachedFile.length())

        val second = prepareViewerImageSource(context, dataUrl)
        assertNotNull(second)
        assertEquals(first.path, second!!.path)
        assertEquals(24, second.width)
        assertEquals(16, second.height)
    }

    @Test
    fun `prepareViewerImageSource returns null on non-image, empty, invalid base64, or missing file`() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        // 1. Non-image data URL MIME type is rejected immediately
        val textB64 = Base64.encodeToString("hello".toByteArray(), Base64.NO_WRAP)
        assertNull(prepareViewerImageSource(context, "data:text/plain;base64,$textB64"))

        // 2. Empty base64 payload is rejected
        assertNull(prepareViewerImageSource(context, "data:image/png;base64,"))

        // 3. Invalid base64 payload is rejected and leaves no leftover cache file
        val badUrl = "data:image/png;base64,!!!"
        val badKey = ImageViewerMath.sourceKey(badUrl)
        val cachedFile = File(context.cacheDir, "viewer_$badKey.img")
        cachedFile.delete()
        assertNull(prepareViewerImageSource(context, badUrl))
        assertFalse("Invalid cache file should not be kept", cachedFile.exists())

        // 4. Missing local file is rejected
        assertNull(prepareViewerImageSource(context, "file://${context.cacheDir.absolutePath}/missing_${System.nanoTime()}.png"))
    }

    @Test
    fun `prepareViewerImageSource returns null for http and https URLs`() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        assertNull(prepareViewerImageSource(context, "https://example.com/photo.png"))
        assertNull(prepareViewerImageSource(context, "http://127.0.0.1:8080/photo.jpg"))
        assertNull(prepareViewerImageSource(context, ""))
    }

    @Test
    fun `ZoomImageView handles pre-layout, draw, touch, and release safely`() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val pngBytes = makePngBytes(32, 20)
        val file = File(context.cacheDir, "zoom_test_${System.nanoTime()}.png")
        file.writeBytes(pngBytes)
        try {
            val view = ZoomImageView(context)
            view.setListener(object : ZoomImageView.Listener {
                override fun onSingleTap() {}
                override fun onPage(direction: Int) {}
            })

            // Draw and touch before setSource or layout must not throw
            view.draw(Canvas())
            val down = MotionEvent.obtain(0L, 0L, MotionEvent.ACTION_DOWN, 100f, 100f, 0)
            view.onTouchEvent(down)
            down.recycle()

            val src = ZoomImageView.Source("zoom-test-1", file.absolutePath, 32, 20, 0)
            view.setSource(src)
            view.measure(
                android.view.View.MeasureSpec.makeMeasureSpec(1080, android.view.View.MeasureSpec.EXACTLY),
                android.view.View.MeasureSpec.makeMeasureSpec(2400, android.view.View.MeasureSpec.EXACTLY)
            )
            view.layout(0, 0, 1080, 2400)
            view.draw(Canvas())

            // Reject invalid dimensions safely
            view.setSource(ZoomImageView.Source("bad", file.absolutePath, 0, -1, 0))
            view.draw(Canvas())

            view.setSource(null)
            view.release()
        } finally {
            file.delete()
        }
    }

    @Test
    fun `ImageViewerMath decodeBase64 handles whitespace and url-safe characters`() {
        val original = "hello-world-image-bytes-1234567".toByteArray()
        val urlSafeNoPad = Base64.encodeToString(original, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
        val withWhitespace = "data:image/png;base64,${urlSafeNoPad.take(6)}\n ${urlSafeNoPad.drop(6)}"
        val start = ImageViewerMath.base64PayloadStart(withWhitespace)
        assertTrue(start > 0)

        val out = ByteArrayOutputStream()
        ImageViewerMath.decodeBase64(withWhitespace, start, out)
        assertArrayEquals(original, out.toByteArray())
    }
}
