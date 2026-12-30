package dev.rokbot.app.data.remote

import android.net.Uri
import android.util.Base64
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import kotlinx.coroutines.runBlocking
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.min

/**
 * Custom ExoPlayer DataSource that translates byte-range reads into Legacy Host
 * `readAttachmentChunk` RPC calls so videos stream and seek immediately even
 * against older Hosts without HTTP 206 `/local/attachments/stream`.
 */
@OptIn(UnstableApi::class)
class AttachmentChunkDataSource(
    private val api: HostApiService
) : BaseDataSource(/* isNetwork = */ true) {

    class Factory(private val api: HostApiService) : DataSource.Factory {
        override fun createDataSource(): DataSource = AttachmentChunkDataSource(api)
    }

    private data class CachedMeta(
        val resolvedPath: String,
        val totalSize: Long
    )

    private var activeUri: Uri? = null
    private var agentId: String = ""
    private var resolvedPath: String = ""
    private var totalSize: Long = 0L
    private var position: Long = 0L
    private var bytesRemaining: Long = C.LENGTH_UNSET.toLong()
    private var opened = false

    private var chunkBytes: ByteArray = EMPTY_BYTES
    private var chunkStart: Long = 0L
    private var chunkCursor: Int = 0

    override fun open(dataSpec: DataSpec): Long {
        transferInitializing(dataSpec)
        val uri = dataSpec.uri
        if (!SCHEME.equals(uri.scheme, ignoreCase = true)) {
            throw IOException("Unsupported URI scheme: ${uri.scheme}")
        }
        val qAgent = uri.getQueryParameter("agentId").orEmpty()
        val qPath = uri.getQueryParameter("path").orEmpty()
        if (qAgent.isBlank() || qPath.isBlank()) {
            throw IOException("Missing agentId or path in chunk stream URI")
        }
        activeUri = uri
        agentId = qAgent
        position = dataSpec.position.coerceAtLeast(0L)
        chunkBytes = EMPTY_BYTES
        chunkCursor = 0
        chunkStart = position

        val metaKey = "${api.currentHostStorageKey()}|$qAgent|$qPath"
        val cached = metaCache[metaKey]
        if (cached != null) {
            resolvedPath = cached.resolvedPath
            totalSize = cached.totalSize
            fetchChunkAt(position, INITIAL_CHUNK_BYTES)
        } else {
            val stripped = stripFilePrefix(qPath)
            val candidates = listOf(qPath, stripped, "file://$stripped").distinct().filter { it.isNotBlank() }
            var foundMeta: CachedMeta? = null
            var lastErr: Throwable? = null
            for (candidate in candidates) {
                try {
                    val res = runBlocking {
                        api.readAttachmentChunk(agentId, candidate, position, INITIAL_CHUNK_BYTES)
                    }
                    val decoded = decodeBase64Chunk(res.bytesBase64)
                    val total = if (res.totalSize >= 0L) res.totalSize else (position + decoded.size)
                    resolvedPath = candidate
                    totalSize = total
                    chunkBytes = decoded
                    chunkStart = position
                    chunkCursor = 0
                    foundMeta = CachedMeta(candidate, total)
                    metaCache[metaKey] = foundMeta
                    break
                } catch (t: Throwable) {
                    lastErr = t
                }
            }
            if (foundMeta == null) {
                throw IOException("Failed to open chunk stream for $qPath", lastErr)
            }
        }

        val availableFromPos = (totalSize - position).coerceAtLeast(0L)
        bytesRemaining = if (dataSpec.length != C.LENGTH_UNSET.toLong()) {
            min(dataSpec.length, availableFromPos)
        } else {
            availableFromPos
        }
        opened = true
        transferStarted(dataSpec)
        return bytesRemaining
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (bytesRemaining == 0L) return C.RESULT_END_OF_INPUT
        if (position >= totalSize) return C.RESULT_END_OF_INPUT

        val availableInBuffer = chunkBytes.size - chunkCursor
        if (availableInBuffer <= 0) {
            val want = if (bytesRemaining != C.LENGTH_UNSET.toLong()) {
                min(STREAM_CHUNK_BYTES.toLong(), bytesRemaining).toInt()
            } else {
                STREAM_CHUNK_BYTES
            }
            fetchChunkAt(position, want.coerceAtLeast(1))
            if (chunkBytes.isEmpty()) {
                return C.RESULT_END_OF_INPUT
            }
        }

        val toCopy = min(
            min(length, chunkBytes.size - chunkCursor),
            if (bytesRemaining != C.LENGTH_UNSET.toLong()) bytesRemaining.toInt() else Int.MAX_VALUE
        )
        if (toCopy <= 0) return C.RESULT_END_OF_INPUT
        System.arraycopy(chunkBytes, chunkCursor, buffer, offset, toCopy)
        chunkCursor += toCopy
        position += toCopy
        if (bytesRemaining != C.LENGTH_UNSET.toLong()) {
            bytesRemaining -= toCopy
        }
        bytesTransferred(toCopy)
        return toCopy
    }

    private fun fetchChunkAt(offset: Long, length: Int) {
        if (offset >= totalSize) {
            chunkBytes = EMPTY_BYTES
            chunkCursor = 0
            chunkStart = offset
            return
        }
        val reqLen = min(length.toLong(), (totalSize - offset).coerceAtLeast(1L)).toInt()
        val res = runBlocking {
            api.readAttachmentChunk(agentId, resolvedPath, offset, reqLen)
        }
        chunkBytes = decodeBase64Chunk(res.bytesBase64)
        chunkStart = offset
        chunkCursor = 0
        if (res.totalSize > totalSize) {
            totalSize = res.totalSize
        }
    }

    override fun getUri(): Uri? = activeUri

    override fun close() {
        activeUri = null
        chunkBytes = EMPTY_BYTES
        chunkCursor = 0
        if (opened) {
            opened = false
            transferEnded()
        }
    }

    companion object {
        const val SCHEME = "rokbot-chunk"
        private const val INITIAL_CHUNK_BYTES = 512 * 1024
        private const val STREAM_CHUNK_BYTES = 1024 * 1024
        private val EMPTY_BYTES = ByteArray(0)
        private val metaCache = ConcurrentHashMap<String, CachedMeta>()

        fun buildUri(agentId: String, path: String): Uri {
            return Uri.Builder()
                .scheme(SCHEME)
                .authority("attachment")
                .appendQueryParameter("agentId", agentId)
                .appendQueryParameter("path", path)
                .build()
        }

        fun clearMetaCache() {
            metaCache.clear()
        }

        private fun stripFilePrefix(raw: String): String {
            return if (raw.startsWith("file://", ignoreCase = true)) {
                raw.substring("file://".length)
            } else {
                raw
            }
        }

        private fun decodeBase64Chunk(b64: String?): ByteArray {
            if (b64.isNullOrEmpty()) return EMPTY_BYTES
            return runCatching { Base64.decode(b64, Base64.DEFAULT) }.getOrDefault(EMPTY_BYTES)
        }
    }
}
