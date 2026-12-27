package dev.rokbot.app.ui.chat

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import java.net.URI
import java.net.URL
import kotlin.math.abs

/**
 * Decodes raster favicons including Windows `.ico` containers (both embedded PNG entries and
 * uncompressed 1/4/8/24/32bpp BMP/DIB entries with 1bpp AND transparency masks), rejects SVG/HTML
 * payloads cleanly, and extracts raster-first `<link>` icon candidates from HTML in any attribute
 * order.
 */
internal object FaviconDecoder {
    private val PNG_MAGIC = byteArrayOf(
        0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A
    )

    private val LINK_TAG_REGEX = Regex("""<link\b[^>]*>""", RegexOption.IGNORE_CASE)
    private val ATTR_REGEX_CACHE = java.util.concurrent.ConcurrentHashMap<String, Regex>()

    private data class IcoEntry(
        val width: Int,
        val height: Int,
        val bpp: Int,
        val offset: Int,
        val size: Int,
        val isPng: Boolean
    )

    fun decodeDataUrlToBitmap(dataUrl: String?): Bitmap? {
        if (dataUrl.isNullOrBlank()) return null
        val trimmed = dataUrl.trim()
        if (!trimmed.startsWith("data:", ignoreCase = true)) return null
        val commaIdx = trimmed.indexOf(',')
        if (commaIdx <= 0) return null
        val meta = trimmed.substring(5, commaIdx).lowercase()
        if (!meta.contains(";base64")) return null
        val mime = meta.substringBefore(';').trim()
        if (mime.contains("svg") || (mime.isNotEmpty() && !mime.startsWith("image/"))) return null
        val b64 = trimmed.substring(commaIdx + 1)
        val bytes = runCatching { Base64.decode(b64, Base64.DEFAULT) }.getOrNull() ?: return null
        return decodeFaviconToBitmap(bytes)
    }

    fun decodeFaviconToBitmap(bytes: ByteArray): Bitmap? {
        if (bytes.isEmpty()) return null
        if (looksLikeMarkup(bytes)) return null
        if (isIcoHeader(bytes)) {
            return decodeIco(bytes)
        }
        val bmp = runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size) }.getOrNull()
        return bmp?.takeIf { it.width > 0 && it.height > 0 }
    }

    fun extractHeadIconCandidates(html: String, baseUrl: String): List<String> {
        if (html.isBlank()) return emptyList()
        val parsedBase = runCatching { URL(baseUrl) }.getOrNull() ?: return emptyList()
        val rasterIcons = ArrayList<String>()
        val otherIcons = ArrayList<String>()

        for (match in LINK_TAG_REGEX.findAll(html)) {
            val tag = match.value
            val relAttr = extractAttr(tag, "rel")?.lowercase().orEmpty()
            val relTokens = relAttr.split(Regex("""\s+""")).filter { it.isNotEmpty() }
            if (relTokens.none { it == "icon" || it == "apple-touch-icon" || it == "apple-touch-icon-precomposed" }) {
                continue
            }
            val hrefRaw = extractAttr(tag, "href")?.let { decodeBasicEntities(it).trim() }.orEmpty()
            if (hrefRaw.isEmpty()) continue
            val lowerHref = hrefRaw.lowercase()
            if (lowerHref.startsWith("data:") || lowerHref.startsWith("javascript:")) continue

            val typeAttr = extractAttr(tag, "type")?.trim()?.lowercase().orEmpty()
            val resolved = runCatching { URL(parsedBase, hrefRaw).toString() }.getOrNull() ?: continue
            val scheme = runCatching { URI.create(resolved).scheme?.lowercase() }.getOrNull()
            if (scheme != "http" && scheme != "https") continue

            val pathLower = resolved.substringBefore('?').substringBefore('#').lowercase()
            if (typeAttr.contains("svg") || pathLower.endsWith(".svg")) continue

            val isRaster = relTokens.any { it == "apple-touch-icon" || it == "apple-touch-icon-precomposed" } ||
                typeAttr.startsWith("image/png") ||
                typeAttr.startsWith("image/webp") ||
                typeAttr.startsWith("image/jpeg") ||
                typeAttr.startsWith("image/jpg") ||
                typeAttr.startsWith("image/gif") ||
                pathLower.endsWith(".png") ||
                pathLower.endsWith(".webp") ||
                pathLower.endsWith(".jpg") ||
                pathLower.endsWith(".jpeg") ||
                pathLower.endsWith(".gif")

            if (isRaster) {
                rasterIcons.add(resolved)
            } else {
                otherIcons.add(resolved)
            }
        }

        val seen = LinkedHashSet<String>()
        for (url in rasterIcons) seen.add(url)
        for (url in otherIcons) seen.add(url)
        return seen.toList()
    }

    private fun extractAttr(tag: String, attrName: String): String? {
        val re = ATTR_REGEX_CACHE.computeIfAbsent(attrName.lowercase()) { name ->
            Regex("""\b$name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", RegexOption.IGNORE_CASE)
        }
        val m = re.find(tag) ?: return null
        return m.groupValues[1].ifEmpty { m.groupValues[2].ifEmpty { m.groupValues[3] } }
    }

    private fun decodeBasicEntities(raw: String): String = raw
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")

    private fun looksLikeMarkup(bytes: ByteArray): Boolean {
        var idx = 0
        // Skip UTF-8 BOM
        if (bytes.size >= 3 &&
            (bytes[0].toInt() and 0xFF) == 0xEF &&
            (bytes[1].toInt() and 0xFF) == 0xBB &&
            (bytes[2].toInt() and 0xFF) == 0xBF
        ) {
            idx = 3
        }
        while (idx < bytes.size && idx < 64 && bytes[idx].toInt() in 0..32) {
            idx++
        }
        if (idx >= bytes.size) return true
        val prefixLen = minOf(16, bytes.size - idx)
        val prefix = String(bytes, idx, prefixLen, Charsets.US_ASCII).lowercase()
        return prefix.startsWith("<svg") ||
            prefix.startsWith("<?xml") ||
            prefix.startsWith("<!doctype") ||
            prefix.startsWith("<html")
    }

    private fun isIcoHeader(bytes: ByteArray): Boolean {
        if (bytes.size < 6) return false
        val reserved = readU16LE(bytes, 0)
        val type = readU16LE(bytes, 2)
        val count = readU16LE(bytes, 4)
        return reserved == 0 && type == 1 && count in 1..64
    }

    private fun decodeIco(bytes: ByteArray): Bitmap? {
        val count = readU16LE(bytes, 4)
        if (bytes.size < 6 + count * 16) return null

        val entries = ArrayList<IcoEntry>(count)
        for (i in 0 until count) {
            val base = 6 + i * 16
            val rawW = bytes[base].toInt() and 0xFF
            val rawH = bytes[base + 1].toInt() and 0xFF
            val width = if (rawW == 0) 256 else rawW
            val height = if (rawH == 0) 256 else rawH
            val bpp = readU16LE(bytes, base + 6)
            val sizeLong = readU32LE(bytes, base + 8)
            val offsetLong = readU32LE(bytes, base + 12)
            if (sizeLong <= 0 || offsetLong < 0 || offsetLong + sizeLong > bytes.size.toLong()) {
                continue
            }
            val offset = offsetLong.toInt()
            val size = sizeLong.toInt()
            val isPng = size >= PNG_MAGIC.size && startsWith(bytes, offset, PNG_MAGIC)
            entries.add(IcoEntry(width, height, bpp, offset, size, isPng))
        }
        if (entries.isEmpty()) return null

        // Prefer entries >= 32px, then PNG-encoded, then larger dimensions and higher bpp.
        val sorted = entries.sortedWith(
            compareByDescending<IcoEntry> { it.width >= 32 }
                .thenByDescending { it.isPng }
                .thenByDescending { it.width * it.height }
                .thenByDescending { it.bpp }
        )

        for (entry in sorted) {
            val decoded = if (entry.isPng) {
                runCatching { BitmapFactory.decodeByteArray(bytes, entry.offset, entry.size) }.getOrNull()
            } else {
                decodeDibEntry(bytes, entry.offset, entry.size)
            }
            if (decoded != null && decoded.width > 0 && decoded.height > 0) {
                return decoded
            }
        }
        return null
    }

    private fun decodeDibEntry(bytes: ByteArray, offset: Int, size: Int): Bitmap? {
        if (size < 40 || offset + 40 > bytes.size) return null
        val end = offset + size
        val biSize = readU32LE(bytes, offset).toInt()
        if (biSize != 40 || offset + biSize > end) return null

        val width = readI32LE(bytes, offset + 4)
        val biHeight = readI32LE(bytes, offset + 8)
        val bpp = readU16LE(bytes, offset + 14)
        val compression = readU32LE(bytes, offset + 16).toInt()
        val clrUsed = readU32LE(bytes, offset + 32).toInt()

        if (width <= 0 || width > 512 || biHeight == 0) return null
        if (compression != 0) return null
        if (bpp != 1 && bpp != 4 && bpp != 8 && bpp != 24 && bpp != 32) return null

        val topDown = biHeight < 0
        // ICO DIB headers store biHeight = 2 * actual height (XOR color + 1bpp AND mask).
        val height = abs(biHeight) / 2
        if (height <= 0 || height > 512) return null

        val paletteEntries = when {
            bpp > 8 -> 0
            clrUsed > 0 -> minOf(clrUsed, 1 shl bpp)
            else -> 1 shl bpp
        }
        val paletteOffset = offset + biSize
        val paletteBytes = paletteEntries * 4
        if (paletteOffset + paletteBytes > end) return null

        val palette = IntArray(paletteEntries)
        for (i in 0 until paletteEntries) {
            val p = paletteOffset + i * 4
            val b = bytes[p].toInt() and 0xFF
            val g = bytes[p + 1].toInt() and 0xFF
            val r = bytes[p + 2].toInt() and 0xFF
            palette[i] = (0xFF shl 24) or (r shl 16) or (g shl 8) or b
        }

        val xorRowStride = ((width * bpp + 31) / 32) * 4
        val xorOffset = paletteOffset + paletteBytes
        val xorBytes = xorRowStride * height
        if (xorOffset.toLong() + xorBytes.toLong() > end.toLong()) return null

        val andRowStride = ((width + 31) / 32) * 4
        val andOffset = xorOffset + xorBytes
        val hasAndMask = andOffset.toLong() + andRowStride.toLong() * height.toLong() <= end.toLong()

        val pixels = IntArray(width * height)
        var anyNonZeroAlpha = false

        for (srcY in 0 until height) {
            val dstY = if (topDown) srcY else (height - 1 - srcY)
            val rowStart = xorOffset + srcY * xorRowStride
            val dstRow = dstY * width
            for (x in 0 until width) {
                val argb = when (bpp) {
                    32 -> {
                        val p = rowStart + x * 4
                        val b = bytes[p].toInt() and 0xFF
                        val g = bytes[p + 1].toInt() and 0xFF
                        val r = bytes[p + 2].toInt() and 0xFF
                        val a = bytes[p + 3].toInt() and 0xFF
                        if (a != 0) anyNonZeroAlpha = true
                        (a shl 24) or (r shl 16) or (g shl 8) or b
                    }
                    24 -> {
                        val p = rowStart + x * 3
                        val b = bytes[p].toInt() and 0xFF
                        val g = bytes[p + 1].toInt() and 0xFF
                        val r = bytes[p + 2].toInt() and 0xFF
                        (0xFF shl 24) or (r shl 16) or (g shl 8) or b
                    }
                    8 -> {
                        val idx = bytes[rowStart + x].toInt() and 0xFF
                        if (idx < palette.size) palette[idx] else 0xFF000000.toInt()
                    }
                    4 -> {
                        val byteVal = bytes[rowStart + (x / 2)].toInt() and 0xFF
                        val idx = if ((x and 1) == 0) (byteVal ushr 4) else (byteVal and 0x0F)
                        if (idx < palette.size) palette[idx] else 0xFF000000.toInt()
                    }
                    else -> { // 1bpp
                        val byteVal = bytes[rowStart + (x / 8)].toInt() and 0xFF
                        val bit = 7 - (x and 7)
                        val idx = (byteVal ushr bit) and 1
                        if (idx < palette.size) palette[idx] else 0xFF000000.toInt()
                    }
                }
                pixels[dstRow + x] = argb
            }
        }

        // Apply 1bpp AND mask for < 32bpp, or for legacy 32bpp ICOs where every alpha byte is 0.
        if (hasAndMask && (bpp < 32 || !anyNonZeroAlpha)) {
            for (srcY in 0 until height) {
                val dstY = if (topDown) srcY else (height - 1 - srcY)
                val maskRowStart = andOffset + srcY * andRowStride
                val dstRow = dstY * width
                for (x in 0 until width) {
                    val maskByte = bytes[maskRowStart + (x / 8)].toInt() and 0xFF
                    val bit = 7 - (x and 7)
                    val isTransparent = ((maskByte ushr bit) and 1) == 1
                    val px = pixels[dstRow + x]
                    pixels[dstRow + x] = if (isTransparent) {
                        px and 0x00FFFFFF
                    } else {
                        px or 0xFF000000.toInt()
                    }
                }
            }
        }

        return runCatching {
            Bitmap.createBitmap(pixels, width, height, Bitmap.Config.ARGB_8888)
        }.getOrNull()
    }

    private fun startsWith(bytes: ByteArray, offset: Int, prefix: ByteArray): Boolean {
        if (offset < 0 || offset + prefix.size > bytes.size) return false
        for (i in prefix.indices) {
            if (bytes[offset + i] != prefix[i]) return false
        }
        return true
    }

    private fun readU16LE(bytes: ByteArray, offset: Int): Int =
        (bytes[offset].toInt() and 0xFF) or ((bytes[offset + 1].toInt() and 0xFF) shl 8)

    private fun readI32LE(bytes: ByteArray, offset: Int): Int =
        (bytes[offset].toInt() and 0xFF) or
            ((bytes[offset + 1].toInt() and 0xFF) shl 8) or
            ((bytes[offset + 2].toInt() and 0xFF) shl 16) or
            ((bytes[offset + 3].toInt() and 0xFF) shl 24)

    private fun readU32LE(bytes: ByteArray, offset: Int): Long =
        readI32LE(bytes, offset).toLong() and 0xFFFFFFFFL
}
