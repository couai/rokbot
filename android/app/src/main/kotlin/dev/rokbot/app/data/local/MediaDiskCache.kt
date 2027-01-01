package dev.rokbot.app.data.local

import android.content.Context
import android.graphics.Bitmap
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import java.io.File
import java.io.FileOutputStream
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.concurrent.Executors

object MediaDiskCache {
    private const val ROOT_DIR_NAME = "media_cache"
    private const val IMAGES_DIR_NAME = "images"
    private const val POSTERS_DIR_NAME = "posters"
    private const val VIDEO_DIR_NAME = "exo_video"

    private const val IMAGE_HIGH_WATER_BYTES = 256L * 1024L * 1024L
    private const val IMAGE_LOW_WATER_BYTES = 192L * 1024L * 1024L
    private const val VIDEO_CACHE_MAX_BYTES = 512L * 1024L * 1024L

    private val SUPPORTED_IMAGE_EXTS = listOf("jpg", "png", "webp", "gif", "avif", "bmp")
    private val pruneExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "RokBotMediaPrune").apply { isDaemon = true }
    }
    private val pruneLock = Any()
    @Volatile
    private var pruning = false
    @Volatile
    private var writeCount = 0

    @Volatile
    private var videoCacheInstance: SimpleCache? = null
    private val videoCacheLock = Any()

    fun normalizeMediaPath(rawPath: String): String {
        val trimmed = rawPath.trim()
        if (trimmed.isEmpty()) return ""
        val withoutScheme = when {
            trimmed.startsWith("file://localhost/", ignoreCase = true) -> trimmed.substring("file://localhost".length)
            trimmed.startsWith("file://", ignoreCase = true) -> trimmed.substring("file://".length)
            trimmed.startsWith("file:", ignoreCase = true) -> trimmed.substring("file:".length)
            else -> trimmed
        }
        val decoded = runCatching {
            URLDecoder.decode(withoutScheme.replace("+", "%2B"), "UTF-8")
        }.getOrDefault(withoutScheme)
        return decoded.replace('\\', '/').trim()
    }

    /**
     * Port-independent cache key so Tailcat dynamic loopback ports never invalidate cached media.
     */
    fun stableMediaCacheKey(
        hostId: String,
        agentId: String,
        path: String,
        variant: String = "full"
    ): String {
        val cleanHost = hostId.trim().lowercase().trimEnd('/')
        val cleanAgent = agentId.trim()
        val cleanPath = normalizeMediaPath(path)
        val cleanVariant = variant.trim().ifEmpty { "full" }
        return "$cleanHost|$cleanAgent|$cleanPath|$cleanVariant"
    }

    fun sha256Hex(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            val v = b.toInt() and 0xFF
            sb.append("0123456789abcdef"[v ushr 4])
            sb.append("0123456789abcdef"[v and 0x0F])
        }
        return sb.toString()
    }

    private fun rootDir(baseDir: File): File = File(baseDir, ROOT_DIR_NAME)

    fun imagesDir(context: Context): File = File(rootDir(context.filesDir), IMAGES_DIR_NAME)

    fun postersDir(context: Context): File = File(rootDir(context.filesDir), POSTERS_DIR_NAME)

    fun videoDir(context: Context): File = File(rootDir(context.filesDir), VIDEO_DIR_NAME)

    fun extForMime(mimeHint: String?): String {
        val m = mimeHint.orEmpty().lowercase()
        return when {
            m.contains("jpeg") || m.contains("jpg") -> "jpg"
            m.contains("webp") -> "webp"
            m.contains("gif") -> "gif"
            m.contains("avif") -> "avif"
            m.contains("bmp") -> "bmp"
            else -> "png"
        }
    }

    fun peekImageFileInDir(dir: File, cacheKey: String): File? {
        if (!dir.exists() || !dir.isDirectory) return null
        val hash = sha256Hex(cacheKey).take(32)
        for (ext in SUPPORTED_IMAGE_EXTS) {
            val f = File(dir, "$hash.$ext")
            if (f.exists() && f.isFile && f.length() > 0L) {
                return f
            }
        }
        return null
    }

    fun peekImageFile(context: Context, cacheKey: String): File? {
        val file = peekImageFileInDir(imagesDir(context), cacheKey)
        if (file != null) {
            val now = System.currentTimeMillis()
            if (now - file.lastModified() > 60_000L) {
                runCatching { file.setLastModified(now) }
            }
        }
        return file
    }

    fun putImageBytesInDir(
        dir: File,
        cacheKey: String,
        bytes: ByteArray,
        mimeHint: String?,
        pruneRoots: List<File> = listOf(dir),
        highWaterBytes: Long = IMAGE_HIGH_WATER_BYTES,
        lowWaterBytes: Long = IMAGE_LOW_WATER_BYTES
    ): File? {
        if (bytes.isEmpty()) return null
        return runCatching {
            dir.mkdirs()
            val hash = sha256Hex(cacheKey).take(32)
            val ext = extForMime(mimeHint)
            val target = File(dir, "$hash.$ext")
            val tmp = File(dir, "$hash.$ext.tmp-${System.nanoTime()}")
            FileOutputStream(tmp).use { out ->
                out.write(bytes)
                out.flush()
            }
            if (target.exists()) target.delete()
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
            writeCount++
            if (writeCount % 20 == 0) {
                schedulePrune(pruneRoots, highWaterBytes, lowWaterBytes)
            }
            target
        }.getOrNull()
    }

    fun putImageBytes(context: Context, cacheKey: String, bytes: ByteArray, mimeHint: String?): File? {
        return putImageBytesInDir(
            dir = imagesDir(context),
            cacheKey = cacheKey,
            bytes = bytes,
            mimeHint = mimeHint,
            pruneRoots = listOf(imagesDir(context), postersDir(context))
        )
    }

    fun peekPosterFile(context: Context, cacheKey: String): File? {
        val dir = postersDir(context)
        if (!dir.exists() || !dir.isDirectory) return null
        val file = File(dir, "${sha256Hex(cacheKey).take(32)}.jpg")
        return if (file.exists() && file.isFile && file.length() > 0L) {
            val now = System.currentTimeMillis()
            if (now - file.lastModified() > 60_000L) {
                runCatching { file.setLastModified(now) }
            }
            file
        } else {
            null
        }
    }

    fun putPosterBitmap(context: Context, cacheKey: String, bitmap: Bitmap): File? {
        return runCatching {
            val dir = postersDir(context).apply { mkdirs() }
            val hash = sha256Hex(cacheKey).take(32)
            val target = File(dir, "$hash.jpg")
            val tmp = File(dir, "$hash.jpg.tmp-${System.nanoTime()}")
            FileOutputStream(tmp).use { out ->
                bitmap.compress(Bitmap.CompressFormat.JPEG, 82, out)
                out.flush()
            }
            if (target.exists()) target.delete()
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
            writeCount++
            if (writeCount % 20 == 0) {
                schedulePrune(listOf(imagesDir(context), postersDir(context)), IMAGE_HIGH_WATER_BYTES, IMAGE_LOW_WATER_BYTES)
            }
            target
        }.getOrNull()
    }

    internal fun pruneDirectoriesNow(
        dirs: List<File>,
        highWaterBytes: Long,
        lowWaterBytes: Long
    ): Long {
        val files = dirs
            .filter { it.exists() && it.isDirectory }
            .flatMap { it.listFiles()?.toList().orEmpty() }
            .filter { it.isFile && !it.name.contains(".tmp-") }
        var total = files.sumOf { it.length() }
        if (total <= highWaterBytes) return total
        val sorted = files.sortedBy { it.lastModified() }
        for (f in sorted) {
            if (total <= lowWaterBytes) break
            val len = f.length()
            if (runCatching { f.delete() }.getOrDefault(false)) {
                total -= len
            }
        }
        return total
    }

    private fun schedulePrune(dirs: List<File>, highWaterBytes: Long, lowWaterBytes: Long) {
        synchronized(pruneLock) {
            if (pruning) return
            pruning = true
        }
        pruneExecutor.execute {
            try {
                pruneDirectoriesNow(dirs, highWaterBytes, lowWaterBytes)
            } finally {
                synchronized(pruneLock) { pruning = false }
            }
        }
    }

    @OptIn(UnstableApi::class)
    fun getVideoCache(context: Context): SimpleCache {
        videoCacheInstance?.let { return it }
        synchronized(videoCacheLock) {
            videoCacheInstance?.let { return it }
            val appCtx = context.applicationContext
            val dir = videoDir(appCtx).apply { mkdirs() }
            val cache = SimpleCache(
                dir,
                LeastRecentlyUsedCacheEvictor(VIDEO_CACHE_MAX_BYTES),
                StandaloneDatabaseProvider(appCtx)
            )
            videoCacheInstance = cache
            return cache
        }
    }

    @OptIn(UnstableApi::class)
    fun clearAll(context: Context) {
        val appCtx = context.applicationContext ?: context
        synchronized(videoCacheLock) {
            videoCacheInstance?.let { cache ->
                runCatching {
                    cache.keys.toList().forEach { key ->
                        cache.removeResource(key)
                    }
                }
                runCatching { cache.release() }
            }
            videoCacheInstance = null
        }
        runCatching { imagesDir(appCtx).deleteRecursively() }
        runCatching { postersDir(appCtx).deleteRecursively() }
        runCatching { videoDir(appCtx).deleteRecursively() }
    }
}
