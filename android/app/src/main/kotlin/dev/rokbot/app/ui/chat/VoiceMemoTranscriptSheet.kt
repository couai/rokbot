package dev.rokbot.app.ui.chat

import android.net.Uri
import android.util.Base64
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.RokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

sealed interface VoiceMemoTranscriptState {
    data object Loading : VoiceMemoTranscriptState
    data class Ready(val text: String) : VoiceMemoTranscriptState
    data class Failed(val message: String) : VoiceMemoTranscriptState
    data object Gone : VoiceMemoTranscriptState
}

data class VoiceMemoTranscriptTarget(
    val ref: AttachmentRef,
    val initialTranscript: String? = null,
    val durationMs: Long? = null
)

object VoiceMemoTranscriptCache {
    private val lock = Any()
    private val map = object : LinkedHashMap<String, String>(32, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean = size > 64
    }

    fun get(key: String): String? = synchronized(lock) { map[key] }
    fun put(key: String, text: String) {
        if (text.isNotBlank()) synchronized(lock) { map[key] = text }
    }
    fun clear() = synchronized(lock) { map.clear() }
}

internal fun buildVoiceMemoTranscriptCacheKey(
    hostKey: String,
    agentId: String,
    ref: AttachmentRef
): String {
    val normalizedHost = hostKey.trim().trimEnd('/').ifEmpty { "default" }
    return "$normalizedHost|$agentId:${ref.resolvedPath ?: ref.resolvedName}"
}

internal data class KaraokeSegment(
    val text: String,
    val startFraction: Float,
    val endFraction: Float
) {
    val midpointFraction: Float get() = (startFraction + endFraction) * 0.5f
}

private fun isCjkChar(ch: Char): Boolean {
    val code = ch.code
    return (code in 0x4E00..0x9FFF) ||
        (code in 0x3400..0x4DBF) ||
        (code in 0x3040..0x30FF) ||
        (code in 0xAC00..0xD7AF)
}

internal fun segmentTranscriptForKaraoke(text: String): List<KaraokeSegment> {
    val trimmed = text.trim()
    if (trimmed.isEmpty()) return emptyList()
    val tokens = mutableListOf<String>()
    val asciiBuf = StringBuilder()
    fun flushAscii() {
        if (asciiBuf.isNotEmpty()) {
            tokens.add(asciiBuf.toString())
            asciiBuf.setLength(0)
        }
    }
    for (ch in trimmed) {
        if (ch.isWhitespace()) {
            flushAscii()
        } else if (isCjkChar(ch)) {
            flushAscii()
            tokens.add(ch.toString())
        } else {
            asciiBuf.append(ch)
        }
    }
    flushAscii()
    if (tokens.isEmpty()) return emptyList()
    val totalWeight = tokens.sumOf { it.length.coerceAtLeast(1) }.toFloat()
    var cursor = 0f
    return tokens.map { token ->
        val w = token.length.coerceAtLeast(1).toFloat() / totalWeight
        val start = cursor
        val end = (cursor + w).coerceAtMost(1f)
        cursor = end
        KaraokeSegment(text = token, startFraction = start, endFraction = end)
    }
}

internal fun resolveActiveKaraokeIndex(
    segments: List<KaraokeSegment>,
    progressFraction: Float
): Int {
    if (segments.isEmpty()) return -1
    if (!progressFraction.isFinite()) return 0
    val p = progressFraction.coerceIn(0f, 1f)
    val idx = segments.indexOfFirst { p <= it.endFraction }
    return if (idx >= 0) idx else segments.lastIndex
}

internal data class TranscriptSeekSpan(
    val startCharIndex: Int,
    val endCharIndex: Int, // exclusive
    val startFraction: Float,
    val endFraction: Float
)

internal fun buildTranscriptSeekSpans(text: String): List<TranscriptSeekSpan> {
    if (text.isBlank()) return emptyList()
    data class RawSpan(val start: Int, val end: Int, val weight: Float)
    val raw = mutableListOf<RawSpan>()
    var i = 0
    val len = text.length
    while (i < len) {
        val ch = text[i]
        when {
            ch.isWhitespace() -> i++
            isCjkChar(ch) -> {
                raw.add(RawSpan(start = i, end = i + 1, weight = 3f))
                i++
            }
            ch.isLetterOrDigit() -> {
                val start = i
                i++
                while (i < len) {
                    val cur = text[i]
                    if (isCjkChar(cur)) break
                    if (cur.isLetterOrDigit()) {
                        i++
                    } else if ((cur == '\'' || cur == '-') && i + 1 < len && text[i + 1].isLetterOrDigit() && !isCjkChar(text[i + 1])) {
                        i++
                    } else {
                        break
                    }
                }
                raw.add(RawSpan(start = start, end = i, weight = (i - start).toFloat()))
            }
            else -> {
                raw.add(RawSpan(start = i, end = i + 1, weight = 0.8f))
                i++
            }
        }
    }
    if (raw.isEmpty()) return emptyList()
    val totalWeight = raw.sumOf { it.weight.toDouble() }.toFloat()
    if (totalWeight <= 0f) return emptyList()
    var cursor = 0f
    return raw.mapIndexed { idx, item ->
        val startFrac = cursor
        val endFrac = if (idx == raw.lastIndex) 1f else (cursor + item.weight / totalWeight).coerceAtMost(1f)
        cursor = endFrac
        TranscriptSeekSpan(
            startCharIndex = item.start,
            endCharIndex = item.end,
            startFraction = startFrac,
            endFraction = endFrac
        )
    }
}

internal fun resolveSeekSpanIndexForCharOffset(
    spans: List<TranscriptSeekSpan>,
    charOffset: Int
): Int {
    if (spans.isEmpty()) return -1
    val exact = spans.indexOfFirst { charOffset in it.startCharIndex until it.endCharIndex }
    if (exact >= 0) return exact
    val next = spans.indexOfFirst { it.startCharIndex >= charOffset }
    return if (next >= 0) next else spans.lastIndex
}

internal fun resolveActiveSeekSpanIndex(
    spans: List<TranscriptSeekSpan>,
    progressFraction: Float
): Int {
    if (spans.isEmpty()) return -1
    if (!progressFraction.isFinite()) return 0
    val p = progressFraction.coerceIn(0f, 1f)
    val idx = spans.indexOfFirst { p <= it.endFraction }
    return if (idx >= 0) idx else spans.lastIndex
}

private fun formatKaraokeTime(ms: Long): String {
    val totalSec = (ms.coerceAtLeast(0L) / 1000L).toInt()
    val m = totalSec / 60
    val s = totalSec % 60
    return "$m:${s.toString().padStart(2, '0')}"
}

internal fun resolveInitialVoiceMemoTranscriptState(
    target: VoiceMemoTranscriptTarget,
    cachedText: String? = null
): VoiceMemoTranscriptState {
    val inline = target.initialTranscript?.trim()?.takeIf { it.isNotEmpty() }
        ?: target.ref.transcript?.trim()?.takeIf { it.isNotEmpty() }
        ?: cachedText?.trim()?.takeIf { it.isNotEmpty() }
    return if (inline != null) VoiceMemoTranscriptState.Ready(inline) else VoiceMemoTranscriptState.Loading
}

internal fun mapTranscriptionFailure(err: Throwable, isZh: Boolean): VoiceMemoTranscriptState {
    if (err is HostHttpException && (err.statusCode == 404 || err.statusCode == 410)) {
        return VoiceMemoTranscriptState.Gone
    }
    if (err is java.io.FileNotFoundException) {
        return VoiceMemoTranscriptState.Gone
    }
    val msg = err.message?.takeIf { it.isNotBlank() }
        ?: if (isZh) "语音转写失败，请重试" else "Transcription failed, please try again"
    return VoiceMemoTranscriptState.Failed(msg)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun VoiceMemoTranscriptSheet(
    target: VoiceMemoTranscriptTarget,
    agentId: String,
    repository: ChatRepository,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val view = LocalView.current
    val isZh = LocalIsChinese.current
    val hostKey = repository.api.currentHostStorageKey()
    val cacheKey = remember(hostKey, agentId, target.ref) {
        buildVoiceMemoTranscriptCacheKey(hostKey, agentId, target.ref)
    }
    var reloadNonce by remember { mutableIntStateOf(0) }
    var state by remember(cacheKey, target, reloadNonce) {
        mutableStateOf(
            resolveInitialVoiceMemoTranscriptState(
                target = target,
                cachedText = VoiceMemoTranscriptCache.get(cacheKey)
            )
        )
    }

    LaunchedEffect(target, reloadNonce) {
        if (state !is VoiceMemoTranscriptState.Loading) return@LaunchedEffect
        val nextState = withContext(Dispatchers.IO) {
            runCatching {
                val ref = target.ref
                val (bytes, mime) = resolveAudioBytesForTranscription(context, ref, agentId, repository)
                    ?: throw java.io.FileNotFoundException("Audio missing")
                val res = repository.api.transcribeAudio(bytes, mime)
                val text = res.text.trim()
                if (text.isEmpty()) {
                    VoiceMemoTranscriptState.Failed(
                        if (isZh) "未能识别出语音内容" else "No speech detected in audio"
                    )
                } else {
                    VoiceMemoTranscriptCache.put(cacheKey, text)
                    VoiceMemoTranscriptState.Ready(text)
                }
            }.getOrElse { err ->
                mapTranscriptionFailure(err, isZh)
            }
        }
        state = nextState
    }

    val durationMs = target.durationMs ?: target.ref.resolvedDurationMs ?: 0L
    val titleText = if (durationMs > 0L) {
        tr("语音转文字 · ${formatDurationSeconds(durationMs)}", "Transcript · ${formatDurationSeconds(durationMs)}")
    } else {
        tr("语音转文字", "Voice Transcript")
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgPaper,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 240.dp, max = 560.dp)
                .navigationBarsPadding()
                .padding(horizontal = 20.dp)
                .padding(bottom = 20.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Icon(
                    imageVector = Icons.Rounded.GraphicEq,
                    contentDescription = null,
                    tint = colors.blueAccent,
                    modifier = Modifier.size(20.dp)
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    text = titleText,
                    color = colors.textPrimary,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                if (state is VoiceMemoTranscriptState.Ready) {
                    val readyText = (state as VoiceMemoTranscriptState.Ready).text
                    IconButton(
                        onClick = {
                            RokBotHaptics.confirm(view)
                            copyToClipboard(context, readyText)
                            Toast.makeText(context, if (isZh) "已复制" else "Copied", Toast.LENGTH_SHORT).show()
                        }
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ContentCopy,
                            contentDescription = tr("复制", "Copy"),
                            tint = colors.textSecondary,
                            modifier = Modifier.size(20.dp)
                        )
                    }
                }
                IconButton(onClick = onDismiss) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = tr("关闭", "Close"),
                        tint = colors.textSecondary
                    )
                }
            }

            HorizontalDivider(
                modifier = Modifier.padding(vertical = 8.dp),
                color = colors.borderSubtle
            )

            when (val st = state) {
                is VoiceMemoTranscriptState.Loading -> {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(180.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            CircularProgressIndicator(
                                strokeWidth = 2.4.dp,
                                color = colors.blueAccent,
                                modifier = Modifier.size(28.dp)
                            )
                            Text(
                                text = tr("正在转写语音…", "Transcribing voice memo…"),
                                color = colors.textSecondary,
                                fontSize = 14.sp
                            )
                        }
                    }
                }
                is VoiceMemoTranscriptState.Ready -> {
                    val playbackSnap by VoiceMemoPlaybackRegistry.snapshot.collectAsState()
                    val isSyncedActive = playbackSnap.activeKey == cacheKey && playbackSnap.durationMs > 0L
                    val effectiveDurationMs = if (isSyncedActive) playbackSnap.durationMs else (target.durationMs ?: 0L)
                    val progressFraction = if (isSyncedActive && effectiveDurationMs > 0L) {
                        (playbackSnap.positionMs.toFloat() / effectiveDurationMs.toFloat()).coerceIn(0f, 1f)
                    } else 0f
                    val karaokeSegments = remember(st.text) { segmentTranscriptForKaraoke(st.text) }
                    val activeSegmentIdx = remember(karaokeSegments, progressFraction, isSyncedActive) {
                        if (isSyncedActive) resolveActiveKaraokeIndex(karaokeSegments, progressFraction) else -1
                    }

                    if (isSyncedActive) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(bottom = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = colors.blueAccent.copy(alpha = 0.14f)
                            ) {
                                Text(
                                    text = if (playbackSnap.isPlaying) tr("实时高亮中 · 点击词句跳转", "Live sync · Tap word to seek")
                                    else tr("已暂停 · 点击词句跳转", "Paused · Tap word to seek"),
                                    color = colors.blueAccent,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                                )
                            }
                            Spacer(Modifier.weight(1f))
                            Text(
                                text = "${formatKaraokeTime(playbackSnap.positionMs)} / ${formatKaraokeTime(effectiveDurationMs)}",
                                color = colors.textMuted,
                                fontSize = 11.5.sp
                            )
                        }
                    }

                    val blocks = remember(st.text) { RokBotMarkdownParser.parseBlocks(st.text) }
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(1f, fill = false)
                            .verticalScroll(rememberScrollState())
                            .padding(top = 4.dp, bottom = 12.dp)
                    ) {
                        if (isSyncedActive && karaokeSegments.isNotEmpty()) {
                            @OptIn(ExperimentalLayoutApi::class)
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                karaokeSegments.forEachIndexed { idx, seg ->
                                    val isCurrent = idx == activeSegmentIdx
                                    val isSpoken = idx < activeSegmentIdx
                                    Surface(
                                        shape = RoundedCornerShape(6.dp),
                                        color = when {
                                            isCurrent -> colors.blueAccent.copy(alpha = 0.22f)
                                            else -> androidx.compose.ui.graphics.Color.Transparent
                                        },
                                        border = if (isCurrent) BorderStroke(RokBotSize.border, colors.blueAccent.copy(alpha = 0.45f)) else null,
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(6.dp))
                                            .clickable {
                                                RokBotHaptics.tick(view)
                                                val targetMs = (seg.midpointFraction * effectiveDurationMs).toLong()
                                                VoiceMemoPlaybackRegistry.seekTo(cacheKey, targetMs)
                                            }
                                    ) {
                                        Text(
                                            text = seg.text,
                                            color = when {
                                                isCurrent -> colors.blueAccent
                                                isSpoken -> colors.textPrimary
                                                else -> colors.textSecondary
                                            },
                                            fontSize = 15.5.sp,
                                            fontWeight = if (isCurrent) FontWeight.SemiBold else FontWeight.Normal,
                                            modifier = Modifier.padding(horizontal = 3.dp, vertical = 1.dp)
                                        )
                                    }
                                }
                            }
                        } else {
                            SelectionContainer {
                                RokBotMarkdownBlocks(
                                    blocks = blocks,
                                    textColor = colors.textPrimary,
                                    isStreaming = false
                                )
                            }
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                    Button(
                        onClick = {
                            RokBotHaptics.confirm(view)
                            copyToClipboard(context, st.text)
                            Toast.makeText(context, if (isZh) "已复制" else "Copied", Toast.LENGTH_SHORT).show()
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.accent,
                            contentColor = colors.accentText
                        ),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(tr("复制转写文本", "Copy transcript"), fontWeight = FontWeight.SemiBold)
                    }
                }
                is VoiceMemoTranscriptState.Failed -> {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 160.dp)
                            .padding(vertical = 18.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center
                    ) {
                        Text(
                            text = st.message,
                            color = colors.danger,
                            fontSize = 14.sp
                        )
                        Spacer(Modifier.height(14.dp))
                        OutlinedButton(
                            onClick = {
                                RokBotHaptics.tick(view)
                                reloadNonce++
                            },
                            shape = RoundedCornerShape(RokBotRadius.pill)
                        ) {
                            Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text(tr("重试", "Retry"), color = colors.textPrimary)
                        }
                    }
                }
                is VoiceMemoTranscriptState.Gone -> {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(160.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = tr("语音文件已不存在或已过期", "Audio file is no longer available"),
                            color = colors.textMuted,
                            fontSize = 14.sp
                        )
                    }
                }
            }
        }
    }
}

internal suspend fun resolveAudioBytesForTranscription(
    context: android.content.Context,
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository
): Pair<ByteArray, String>? {
    val dUrl = ref.dataUrl
    if (!dUrl.isNullOrBlank() && dUrl.contains("base64,")) {
        val mime = dUrl.substringAfter("data:").substringBefore(";").ifBlank { ref.resolvedMime ?: "audio/wav" }
        return Base64.decode(dUrl.substringAfter("base64,"), Base64.DEFAULT) to mime
    }
    val p = ref.resolvedPath?.takeIf { it.isNotBlank() } ?: return null
    if (p.startsWith("content://", ignoreCase = true) || isExistingLocalFileUri(p)) {
        val uri = Uri.parse(p)
        val mime = context.contentResolver.getType(uri) ?: ref.resolvedMime ?: "audio/wav"
        val bytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: return null
        return bytes to mime
    }
    val localPath = stripFileSchemePath(p)
    val localFile = File(localPath)
    if (localFile.exists() && localFile.isFile && localFile.canRead()) {
        return localFile.readBytes() to (ref.resolvedMime ?: "audio/wav")
    }
    return repository.api.readAttachmentBytes(agentId, localPath)
}
