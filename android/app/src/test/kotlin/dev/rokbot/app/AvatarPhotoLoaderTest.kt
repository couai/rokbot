package dev.rokbot.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.media.ExifInterface
import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.ui.components.AvatarCropMath
import dev.rokbot.app.ui.components.AvatarPhotoLoader
import dev.rokbot.app.ui.components.MAX_AVATAR_SOURCE_BYTES
import dev.rokbot.app.ui.components.PhotoDecodeError
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class AvatarPhotoLoaderTest {

    @Test
    fun `decodeSafelyWithExifInternal succeeds when inJustDecodeBounds returns null`() {
        val fakeBytes = byteArrayOf(1, 2, 3, 4)
        var decodeCalls = 0
        var lastSampleSize = -1

        val result = AvatarPhotoLoader.decodeSafelyWithExifInternal(
            sizeBytes = 1024L,
            openStream = { ByteArrayInputStream(fakeBytes) },
            maxEdgePx = 2048,
            decodeStreamFn = { _, opts ->
                decodeCalls++
                if (opts.inJustDecodeBounds) {
                    opts.outWidth = 4096
                    opts.outHeight = 2048
                    // Per Android BitmapFactory contract, inJustDecodeBounds = true always returns null.
                    null
                } else {
                    lastSampleSize = opts.inSampleSize
                    Bitmap.createBitmap(2048, 1024, Bitmap.Config.ARGB_8888)
                }
            },
            readOrientationFn = { ExifInterface.ORIENTATION_NORMAL }
        )

        assertTrue("Expected decode to succeed even though bounds pass returns null", result.isSuccess)
        val bitmap = result.getOrThrow()
        assertEquals(2048, bitmap.width)
        assertEquals(1024, bitmap.height)
        assertEquals(2, decodeCalls)
        assertEquals(2, lastSampleSize)
        bitmap.recycle()
    }

    @Test
    fun `decodeSafelyWithExifInternal applies EXIF rotation when bounds pass returns null`() {
        val result = AvatarPhotoLoader.decodeSafelyWithExifInternal(
            sizeBytes = 512L,
            openStream = { ByteArrayInputStream(byteArrayOf(1)) },
            decodeStreamFn = { _, opts ->
                if (opts.inJustDecodeBounds) {
                    opts.outWidth = 400
                    opts.outHeight = 200
                    null
                } else {
                    Bitmap.createBitmap(400, 200, Bitmap.Config.ARGB_8888)
                }
            },
            readOrientationFn = { ExifInterface.ORIENTATION_ROTATE_90 }
        )

        assertTrue(result.isSuccess)
        val bitmap = result.getOrThrow()
        assertEquals(200, bitmap.width)
        assertEquals(400, bitmap.height)
        bitmap.recycle()
    }

    @Test
    fun `decodeSafelyWithExifInternal rejects null bounds stream, zero bounds, null decode, and oversized files`() {
        val nullBoundsStream = AvatarPhotoLoader.decodeSafelyWithExifInternal(
            sizeBytes = 100L,
            openStream = { null },
            decodeStreamFn = { _, _ -> null }
        )
        assertTrue(nullBoundsStream.exceptionOrNull() is PhotoDecodeError.Unreadable)

        val zeroBounds = AvatarPhotoLoader.decodeSafelyWithExifInternal(
            sizeBytes = 100L,
            openStream = { ByteArrayInputStream(byteArrayOf(1)) },
            decodeStreamFn = { _, opts ->
                if (opts.inJustDecodeBounds) {
                    opts.outWidth = 0
                    opts.outHeight = 0
                }
                null
            }
        )
        assertTrue(zeroBounds.exceptionOrNull() is PhotoDecodeError.Unreadable)

        val nullBitmapOnSecondPass = AvatarPhotoLoader.decodeSafelyWithExifInternal(
            sizeBytes = 100L,
            openStream = { ByteArrayInputStream(byteArrayOf(1)) },
            decodeStreamFn = { _, opts ->
                if (opts.inJustDecodeBounds) {
                    opts.outWidth = 100
                    opts.outHeight = 100
                }
                null
            }
        )
        assertTrue(nullBitmapOnSecondPass.exceptionOrNull() is PhotoDecodeError.Unreadable)

        val tooLarge = AvatarPhotoLoader.decodeSafelyWithExifInternal(
            sizeBytes = MAX_AVATAR_SOURCE_BYTES + 1L,
            openStream = { ByteArrayInputStream(byteArrayOf(1)) }
        )
        assertTrue(tooLarge.exceptionOrNull() is PhotoDecodeError.TooLarge)
    }

    @Test
    fun `decodeSafelyWithExif decodes real PNG and JPEG via ContentResolver and exports 256x256 avatar`() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val tempDir = File(context.cacheDir, "avatar_test_${System.currentTimeMillis()}").apply { mkdirs() }
        try {
            val source = Bitmap.createBitmap(640, 480, Bitmap.Config.ARGB_8888).apply {
                eraseColor(Color.rgb(32, 132, 255))
            }

            for ((ext, fmt) in listOf("png" to Bitmap.CompressFormat.PNG, "jpg" to Bitmap.CompressFormat.JPEG)) {
                val file = File(tempDir, "sample.$ext")
                FileOutputStream(file).use { out ->
                    assertTrue(source.compress(fmt, 95, out))
                }
                val uri = Uri.fromFile(file)
                val decodedResult = AvatarPhotoLoader.decodeSafelyWithExif(context, uri)
                assertTrue("Expected real $ext decode to succeed: ${decodedResult.exceptionOrNull()}", decodedResult.isSuccess)
                val decoded = decodedResult.getOrThrow()
                assertEquals(640, decoded.width)
                assertEquals(480, decoded.height)

                val bounds = AvatarCropMath.computeSourceCropBounds(
                    imageWidth = decoded.width,
                    imageHeight = decoded.height,
                    zoom = 1.0f,
                    offsetX = 0f,
                    offsetY = 0f,
                    viewportPx = 272f
                )
                val exportResult = AvatarPhotoLoader.exportSquarePng(decoded, bounds)
                assertTrue(exportResult.isSuccess)
                val (b64, preview) = exportResult.getOrThrow()
                assertNotNull(b64)
                assertTrue(b64.isNotEmpty())
                assertEquals(256, preview.width)
                assertEquals(256, preview.height)
                preview.recycle()
                decoded.recycle()
            }
            source.recycle()

            val corruptFile = File(tempDir, "corrupt.png").apply {
                writeText("not-a-valid-image")
            }
            val corruptResult = AvatarPhotoLoader.decodeSafelyWithExif(context, Uri.fromFile(corruptFile))
            assertTrue(corruptResult.exceptionOrNull() is PhotoDecodeError.Unreadable)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `centerCropToSquarePng downsamples oversized raw images cleanly and rejects corrupt bytes`() = runTest {
        val large = Bitmap.createBitmap(2400, 1800, Bitmap.Config.ARGB_8888).apply {
            eraseColor(Color.rgb(12, 160, 110))
        }
        val baos = java.io.ByteArrayOutputStream()
        assertTrue(large.compress(Bitmap.CompressFormat.JPEG, 90, baos))
        large.recycle()

        val result = AvatarPhotoLoader.centerCropToSquarePng(baos.toByteArray(), outputSidePx = 256)
        assertTrue("Expected downsampled center-crop to succeed: ${result.exceptionOrNull()}", result.isSuccess)
        val (b64, preview) = result.getOrThrow()
        assertTrue(b64.isNotEmpty())
        assertEquals(256, preview.width)
        assertEquals(256, preview.height)
        preview.recycle()

        val corrupt = AvatarPhotoLoader.centerCropToSquarePng("not-an-image".toByteArray(), outputSidePx = 256)
        assertTrue(corrupt.exceptionOrNull() is PhotoDecodeError.Unreadable)
    }
}
