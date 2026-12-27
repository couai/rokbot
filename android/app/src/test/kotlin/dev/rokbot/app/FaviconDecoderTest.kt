package dev.rokbot.app

import android.graphics.Bitmap
import android.graphics.Color
import android.util.Base64
import dev.rokbot.app.ui.chat.FaviconDecoder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

@RunWith(RobolectricTestRunner::class)
class FaviconDecoderTest {

    @Test
    fun decodesPlainPngAndDataUrl() {
        val png = createSolidPng(16, 16, Color.rgb(20, 180, 120))
        val bmp = FaviconDecoder.decodeFaviconToBitmap(png)
        assertNotNull(bmp)
        assertEquals(16, bmp!!.width)
        assertEquals(16, bmp.height)

        val dataUrl = "data:image/png;base64,${Base64.encodeToString(png, Base64.NO_WRAP)}"
        val bmpFromData = FaviconDecoder.decodeDataUrlToBitmap(dataUrl)
        assertNotNull(bmpFromData)
        assertEquals(16, bmpFromData!!.width)
    }

    @Test
    fun decodesPngInsideIcoContainerAndDataUrl() {
        val png = createSolidPng(32, 32, Color.rgb(30, 120, 240))
        val ico = buildSingleEntryIco(width = 32, height = 32, bpp = 32, payload = png)
        val bmp = FaviconDecoder.decodeFaviconToBitmap(ico)
        assertNotNull(bmp)
        assertEquals(32, bmp!!.width)
        assertEquals(32, bmp.height)

        val dataUrl = "data:image/x-icon;base64,${Base64.encodeToString(ico, Base64.NO_WRAP)}"
        val fromData = FaviconDecoder.decodeDataUrlToBitmap(dataUrl)
        assertNotNull(fromData)
        assertEquals(32, fromData!!.width)
    }

    @Test
    fun decodesLegacy32bppDibIcoWithAndMaskWhenAlphaIsZero() {
        val dib = buildDibEntry(width = 2, height = 2, bpp = 32, zeroAlpha = true, topLeftTransparent = true)
        val ico = buildSingleEntryIco(width = 2, height = 2, bpp = 32, payload = dib)
        val bmp = FaviconDecoder.decodeFaviconToBitmap(ico)
        assertNotNull(bmp)
        assertEquals(2, bmp!!.width)
        assertEquals(2, bmp.height)
        // Top-left pixel marked transparent in AND mask
        assertEquals(0, Color.alpha(bmp.getPixel(0, 0)))
        // Bottom-right pixel opaque from AND mask
        assertEquals(255, Color.alpha(bmp.getPixel(1, 1)))
        assertEquals(255, Color.red(bmp.getPixel(1, 1)))
    }

    @Test
    fun decodes24bppDibIcoWithAndMask() {
        val dib = buildDibEntry(width = 2, height = 2, bpp = 24, zeroAlpha = false, topLeftTransparent = true)
        val ico = buildSingleEntryIco(width = 2, height = 2, bpp = 24, payload = dib)
        val bmp = FaviconDecoder.decodeFaviconToBitmap(ico)
        assertNotNull(bmp)
        assertEquals(2, bmp!!.width)
        assertEquals(2, bmp.height)
        assertEquals(0, Color.alpha(bmp.getPixel(0, 0)))
        assertEquals(255, Color.alpha(bmp.getPixel(1, 0)))
    }

    @Test
    fun rejectsSvgAndHtmlPayloads() {
        val svgBytes = "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".toByteArray(Charsets.UTF_8)
        assertNull(FaviconDecoder.decodeFaviconToBitmap(svgBytes))

        val svgWithBom = byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()) + svgBytes
        assertNull(FaviconDecoder.decodeFaviconToBitmap(svgWithBom))

        val svgDataUrl = "data:image/svg+xml;base64,${Base64.encodeToString(svgBytes, Base64.NO_WRAP)}"
        assertNull(FaviconDecoder.decodeDataUrlToBitmap(svgDataUrl))

        val htmlBytes = "<!doctype html><html><body>not an icon</body></html>".toByteArray(Charsets.UTF_8)
        assertNull(FaviconDecoder.decodeFaviconToBitmap(htmlBytes))
    }

    @Test
    fun extractHeadIconCandidatesPrioritizesRasterAndSkipsSvg() {
        val html = """
            <!doctype html><html><head>
              <link rel="icon" type="image/svg+xml" href="/logo.svg" />
              <link rel="shortcut icon" href="/legacy.ico" />
              <link href="/icons/icon-32.png?v=1&amp;s=32" type="image/png" rel="icon" />
              <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
              <link rel="icon" href="/icons/icon-32.png?v=1&amp;s=32" />
              <link rel="icon" href="data:image/png;base64,AAAA" />
            </head></html>
        """.trimIndent()
        val candidates = FaviconDecoder.extractHeadIconCandidates(html, "https://example.com/blog/post")
        assertEquals(
            listOf(
                "https://example.com/icons/icon-32.png?v=1&s=32",
                "https://example.com/apple-touch-icon.png",
                "https://example.com/legacy.ico"
            ),
            candidates
        )
    }

    private fun createSolidPng(w: Int, h: Int, color: Int): ByteArray {
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        bmp.eraseColor(color)
        val out = ByteArrayOutputStream()
        bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
        return out.toByteArray()
    }

    private fun buildSingleEntryIco(width: Int, height: Int, bpp: Int, payload: ByteArray): ByteArray {
        val buf = ByteBuffer.allocate(6 + 16 + payload.size).order(ByteOrder.LITTLE_ENDIAN)
        // ICONDIR
        buf.putShort(0) // reserved
        buf.putShort(1) // type = icon
        buf.putShort(1) // count
        // ICONDIRENTRY
        buf.put(if (width >= 256) 0 else width.toByte())
        buf.put(if (height >= 256) 0 else height.toByte())
        buf.put(0) // color count
        buf.put(0) // reserved
        buf.putShort(1) // planes
        buf.putShort(bpp.toShort())
        buf.putInt(payload.size)
        buf.putInt(6 + 16) // offset
        buf.put(payload)
        return buf.array()
    }

    private fun buildDibEntry(
        width: Int,
        height: Int,
        bpp: Int,
        zeroAlpha: Boolean,
        topLeftTransparent: Boolean
    ): ByteArray {
        val xorRowStride = ((width * bpp + 31) / 32) * 4
        val andRowStride = ((width + 31) / 32) * 4
        val total = 40 + xorRowStride * height + andRowStride * height
        val buf = ByteBuffer.allocate(total).order(ByteOrder.LITTLE_ENDIAN)
        // BITMAPINFOHEADER
        buf.putInt(40) // biSize
        buf.putInt(width)
        buf.putInt(height * 2) // ICO stores 2x height (XOR + AND)
        buf.putShort(1) // planes
        buf.putShort(bpp.toShort())
        buf.putInt(0) // BI_RGB
        buf.putInt(xorRowStride * height + andRowStride * height)
        buf.putInt(0)
        buf.putInt(0)
        buf.putInt(0)
        buf.putInt(0)

        val arr = buf.array()
        val xorOffset = 40
        // Bottom-up DIB: srcY = 0 is bottom row (dstY = height - 1)
        for (srcY in 0 until height) {
            for (x in 0 until width) {
                val p = xorOffset + srcY * xorRowStride + x * (bpp / 8)
                arr[p] = 0x00 // B
                arr[p + 1] = 0x80.toByte() // G
                arr[p + 2] = 0xFF.toByte() // R
                if (bpp == 32) {
                    arr[p + 3] = if (zeroAlpha) 0x00 else 0xFF.toByte()
                }
            }
        }
        if (topLeftTransparent) {
            val andOffset = xorOffset + xorRowStride * height
            // Top row (dstY = 0) is srcY = height - 1 in bottom-up DIB.
            val topMaskRow = andOffset + (height - 1) * andRowStride
            arr[topMaskRow] = 0x80.toByte() // bit 7 = x=0 transparent
        }
        return arr
    }
}
