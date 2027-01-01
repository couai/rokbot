package dev.rokbot.app.ui.chat

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.pdf.PdfRenderer
import android.media.AudioManager
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.util.LruCache
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import dev.rokbot.app.RokBotApp
import dev.rokbot.app.data.local.MediaDiskCache
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.isSafeExternalAttachmentUri
import dev.rokbot.app.data.repo.validateExternalAttachmentUri
import dev.rokbot.app.ui.components.LocalBotTint
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.SandChatType
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import org.xmlpull.v1.XmlPullParser
import org.xmlpull.v1.XmlPullParserFactory
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStreamReader
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.zip.ZipFile
import kotlin.math.abs

private val previewHttpClient by lazy {
    dev.rokbot.app.RokBotApp.instance.okHttpClient.newBuilder()
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .build()
}

internal sealed interface FilePreviewMode {
    data object Audio : FilePreviewMode
    data object Pdf : FilePreviewMode
    data object Html : FilePreviewMode
    data object Markdown : FilePreviewMode
    data object Code : FilePreviewMode
    data object Csv : FilePreviewMode
    data object Office : FilePreviewMode
    data object Unsupported : FilePreviewMode
}

internal fun resolveFilePreviewMode(fileName: String, mimeType: String?): FilePreviewMode {
    val ext = fileName.substringAfterLast('.', "").lowercase(Locale.US)
    val mime = mimeType?.lowercase(Locale.US).orEmpty()
    return when {
        ext in setOf("mp3", "m4a", "wav", "ogg", "aac", "flac", "opus") || mime.startsWith("audio/") -> FilePreviewMode.Audio
        ext == "pdf" || mime == "application/pdf" -> FilePreviewMode.Pdf
        ext in setOf("html", "htm", "xhtml") || mime == "text/html" -> FilePreviewMode.Html
        ext in setOf("md", "markdown", "mdx") || mime == "text/markdown" -> FilePreviewMode.Markdown
        ext in setOf("csv", "tsv") || mime == "text/csv" || mime == "text/tab-separated-values" -> FilePreviewMode.Csv
        ext in setOf("docx", "xlsx", "pptx") ||
            mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
            mime == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
            mime == "application/vnd.openxmlformats-officedocument.presentationml.presentation" -> FilePreviewMode.Office
        ext in setOf(
            "txt", "log", "json", "jsonl", "xml", "yaml", "yml", "toml", "ini", "conf",
            "kt", "kts", "java", "swift", "m", "mm", "c", "cc", "cpp", "h", "hpp",
            "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs",
            "sh", "bash", "zsh", "sql", "css", "scss", "dart", "php", "lua", "r", "plist"
        ) || mime.startsWith("text/") || mime == "application/json" || mime == "application/xml" -> FilePreviewMode.Code
        else -> FilePreviewMode.Unsupported
    }
}

internal fun parseDelimitedTable(raw: String, delimiter: Char): List<List<String>> {
    if (raw.isBlank()) return emptyList()
    val rows = mutableListOf<List<String>>()
    val currentRow = mutableListOf<String>()
    val cell = StringBuilder()
    var inQuotes = false
    var i = 0
    val n = raw.length
    while (i < n) {
        val c = raw[i]
        when {
            c == '"' -> {
                if (inQuotes && i + 1 < n && raw[i + 1] == '"') {
                    cell.append('"')
                    i++
                } else {
                    inQuotes = !inQuotes
                }
            }
            c == delimiter && !inQuotes -> {
                currentRow.add(cell.toString())
                cell.setLength(0)
            }
            (c == '\n' || c == '\r') && !inQuotes -> {
                if (c == '\r' && i + 1 < n && raw[i + 1] == '\n') i++
                currentRow.add(cell.toString())
                cell.setLength(0)
                if (currentRow.any { it.isNotBlank() }) rows.add(currentRow.toList())
                currentRow.clear()
            }
            else -> cell.append(c)
        }
        i++
    }
    if (cell.isNotEmpty() || currentRow.isNotEmpty()) {
        currentRow.add(cell.toString())
        if (currentRow.any { it.isNotBlank() }) rows.add(currentRow.toList())
    }
    return rows
}

/**
 * Full-screen file preview sheet supporting 6 previewers:
 *  1. AudioNowPlaying (1:1 artwork `0.86 ↔ 1.0` `450ms` spring, scrubber, `-15s/Play/+15s`, volume, Share, View Transcript)
 *  2. Multi-page PDF (`android.graphics.pdf.PdfRenderer`)
 *  3. HTML Preview / Source toggle
 *  4. Markdown / Code + Copy
 *  5. CSV / TSV scrollable table
 *  6. Unsupported binary + Open externally
 */
@Composable
fun FilePreviewSheet(
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository,
    onDismiss: () -> Unit,
    onOpenTranscript: ((AttachmentRef, String?) -> Unit)? = null
) {
    val context = LocalContext.current
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()
    val mode = remember(ref.resolvedName, ref.resolvedMime) {
        resolveFilePreviewMode(ref.resolvedName, ref.resolvedMime)
    }

    var localFile by remember(ref.resolvedPath, ref.resolvedName) { mutableStateOf<File?>(null) }
    var downloadedBytes by remember(ref.resolvedPath) { mutableLongStateOf(0L) }
    var totalBytes by remember(ref.resolvedPath, ref.resolvedSizeBytes) {
        mutableLongStateOf(ref.resolvedSizeBytes ?: 0L)
    }
    var loadingFile by remember(ref.resolvedPath) { mutableStateOf(true) }
    var loadError by remember(ref.resolvedPath) { mutableStateOf<String?>(null) }
    var textContent by remember(ref.resolvedPath) { mutableStateOf<String?>(null) }
    var textTruncated by remember(ref.resolvedPath) { mutableStateOf(false) }
    var textTotalBytes by remember(ref.resolvedPath) { mutableLongStateOf(0L) }
    var reloadNonce by remember { mutableIntStateOf(0) }
    var showTranscriptSheet by remember { mutableStateOf(false) }
    var savingFile by remember { mutableStateOf(false) }
    var showMoreMenu by remember { mutableStateOf(false) }

    LaunchedEffect(ref.resolvedPath, reloadNonce) {
        loadingFile = true
        loadError = null
        textContent = null
        textTruncated = false
        textTotalBytes = 0L
        try {
            val resolved = withContext(Dispatchers.IO) {
                downloadAttachmentToCacheWithProgress(
                    context = context,
                    ref = ref,
                    agentId = agentId,
                    repository = repository,
                    onProgress = { dl, tot ->
                        downloadedBytes = dl
                        if (tot > 0L) totalBytes = tot
                    }
                )
            }
            if (mode == FilePreviewMode.Office) {
                localFile = resolved?.takeIf { it.exists() }
                if (localFile != null && totalBytes <= 0L) totalBytes = localFile!!.length()
                val ext = ref.resolvedName.substringAfterLast('.', "").lowercase(Locale.US)
                val localExtracted = if (localFile != null) {
                    withContext(Dispatchers.IO) {
                        extractOfficePreviewText(localFile!!, ext, maxChars = MAX_OFFICE_PREVIEW_CHARS)
                    }
                } else null
                if (localExtracted != null && localExtracted.text.isNotBlank()) {
                    textContent = localExtracted.text
                    textTruncated = localExtracted.truncated
                    textTotalBytes = localExtracted.totalBytes
                } else {
                    val remotePath = ref.resolvedPath?.let(::stripFileSchemePath)?.takeIf {
                        it.isNotBlank() &&
                            !it.startsWith("content://", ignoreCase = true) &&
                            !it.startsWith("http://", ignoreCase = true) &&
                            !it.startsWith("https://", ignoreCase = true)
                    }
                    val hostResp = if (remotePath != null) {
                        withContext(Dispatchers.IO) {
                            runCatching {
                                repository.api.readAttachmentText(agentId, remotePath, maxBytes = MAX_OFFICE_PREVIEW_BYTES)
                            }.getOrNull()
                        }
                    } else null
                    if (hostResp != null && hostResp.text.isNotBlank()) {
                        textContent = hostResp.text
                        textTruncated = hostResp.truncated
                        textTotalBytes = totalBytes
                    } else if (localFile == null) {
                        loadError = if (isZh) "无法下载或读取文件" else "Unable to load file"
                    }
                }
            } else if (resolved == null || !resolved.exists()) {
                loadError = if (isZh) "无法下载或读取文件" else "Unable to load file"
            } else {
                localFile = resolved
                if (totalBytes <= 0L) totalBytes = resolved.length()
                if (mode in setOf(FilePreviewMode.Html, FilePreviewMode.Markdown, FilePreviewMode.Code, FilePreviewMode.Csv)) {
                    val readResult = withContext(Dispatchers.IO) {
                        val cap = if (mode == FilePreviewMode.Html) HTML_PREVIEW_MAX_BYTES else MAX_PREVIEW_TEXT_BYTES
                        runCatching {
                            readPreviewTextBounded(
                                file = resolved,
                                maxBytes = cap,
                                trimIncompleteLastLine = (mode == FilePreviewMode.Csv)
                            )
                        }.getOrNull()
                    }
                    textContent = readResult?.text
                    textTruncated = readResult?.truncated == true
                    textTotalBytes = readResult?.totalBytes ?: resolved.length()
                }
            }
        } catch (e: Throwable) {
            loadError = e.message?.takeIf { it.isNotBlank() } ?: if (isZh) "加载失败" else "Failed to load"
        } finally {
            loadingFile = false
        }
    }

    fun shareFile() {
        val f = localFile ?: return
        runCatching {
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", f)
            val mime = ref.resolvedMime ?: inferMimeFromExtension(ref.resolvedName)
            val intent = Intent(Intent.ACTION_SEND).apply {
                type = mime
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(Intent.createChooser(intent, ref.resolvedName))
        }.onFailure {
            Toast.makeText(context, if (isZh) "分享失败" else "Share failed", Toast.LENGTH_SHORT).show()
        }
    }

    fun saveFileToDownloads() {
        if (savingFile) return
        val f = localFile ?: return
        savingFile = true
        scope.launch {
            try {
                val mime = ref.resolvedMime?.takeIf { it.isNotBlank() } ?: inferMimeFromExtension(ref.resolvedName)
                val ok = saveMediaFileToDevice(context, f, ref.resolvedName, mime)
                Toast.makeText(
                    context,
                    if (ok) {
                        if (isZh) "已保存到「下载/RokBot」" else "Saved to Downloads/RokBot"
                    } else {
                        if (isZh) "保存失败" else "Save failed"
                    },
                    Toast.LENGTH_SHORT
                ).show()
            } finally {
                savingFile = false
            }
        }
    }

    fun openExternally() {
        val f = localFile ?: return
        runCatching {
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", f)
            val mime = ref.resolvedMime ?: inferMimeFromExtension(ref.resolvedName)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, mime)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(Intent.createChooser(intent, ref.resolvedName))
        }.onFailure {
            Toast.makeText(context, if (isZh) "找不到可打开此文件的应用" else "No app found to open this file", Toast.LENGTH_SHORT).show()
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)
    ) {
        val dialogView = LocalView.current
        SideEffect {
            runCatching {
                (dialogView.parent as? DialogWindowProvider)?.window?.let { w ->
                    w.setLayout(android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.MATCH_PARENT)
                    w.setDimAmount(0f)
                }
            }
        }
        BackHandler { onDismiss() }

        Surface(
            color = colors.bgPaper,
            modifier = Modifier.fillMaxSize()
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding()
            ) {
                // Header Bar: Close ×, middle-ellipsized title, optional Transcript / Copy / Share
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(54.dp)
                        .padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    IconButton(onClick = {
                        haptics.tick()
                        onDismiss()
                    }) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = tr("关闭", "Close"),
                            tint = colors.textPrimary
                        )
                    }
                    Text(
                        text = ref.resolvedName,
                        color = colors.textPrimary,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.MiddleEllipsis,
                        modifier = Modifier
                            .weight(1f)
                            .padding(horizontal = 6.dp)
                    )
                    if (mode == FilePreviewMode.Audio) {
                        IconButton(onClick = {
                            haptics.tick()
                            if (onOpenTranscript != null) {
                                onOpenTranscript(ref, ref.transcript)
                            } else {
                                showTranscriptSheet = true
                            }
                        }) {
                            Icon(
                                imageVector = Icons.Rounded.Subtitles,
                                contentDescription = tr("查看转写", "View Transcript"),
                                tint = colors.textPrimary
                            )
                        }
                    }
                    if (localFile != null) {
                        IconButton(
                            enabled = !savingFile,
                            onClick = {
                                haptics.confirm()
                                saveFileToDownloads()
                            }
                        ) {
                            if (savingFile) {
                                CircularProgressIndicator(
                                    color = colors.textPrimary,
                                    strokeWidth = 2.dp,
                                    modifier = Modifier.size(18.dp)
                                )
                            } else {
                                Icon(
                                    imageVector = Icons.Rounded.Download,
                                    contentDescription = tr("下载保存", "Download"),
                                    tint = colors.textPrimary,
                                    modifier = Modifier.size(21.dp)
                                )
                            }
                        }
                        IconButton(onClick = {
                            haptics.tick()
                            shareFile()
                        }) {
                            Icon(
                                imageVector = Icons.Rounded.Share,
                                contentDescription = tr("分享", "Share"),
                                tint = colors.textPrimary,
                                modifier = Modifier.size(20.dp)
                            )
                        }
                        Box {
                            IconButton(onClick = {
                                haptics.tick()
                                showMoreMenu = true
                            }) {
                                Icon(
                                    imageVector = Icons.Rounded.MoreVert,
                                    contentDescription = tr("更多操作", "More actions"),
                                    tint = colors.textPrimary,
                                    modifier = Modifier.size(21.dp)
                                )
                            }
                            DropdownMenu(
                                expanded = showMoreMenu,
                                onDismissRequest = { showMoreMenu = false },
                                containerColor = colors.bgCard
                            ) {
                                DropdownMenuItem(
                                    text = { Text(tr("用其他应用打开", "Open in other app"), color = colors.textPrimary) },
                                    leadingIcon = {
                                        Icon(
                                            imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                                            contentDescription = null,
                                            tint = colors.textPrimary,
                                            modifier = Modifier.size(18.dp)
                                        )
                                    },
                                    onClick = {
                                        showMoreMenu = false
                                        haptics.tick()
                                        openExternally()
                                    }
                                )
                                if (!textContent.isNullOrBlank()) {
                                    DropdownMenuItem(
                                        text = { Text(tr("复制内容", "Copy content"), color = colors.textPrimary) },
                                        leadingIcon = {
                                            Icon(
                                                imageVector = Icons.Rounded.ContentCopy,
                                                contentDescription = null,
                                                tint = colors.textPrimary,
                                                modifier = Modifier.size(18.dp)
                                            )
                                        },
                                        onClick = {
                                            showMoreMenu = false
                                            haptics.confirm()
                                            copyToClipboard(context, textContent.orEmpty())
                                            Toast.makeText(context, if (isZh) "已复制" else "Copied", Toast.LENGTH_SHORT).show()
                                        }
                                    )
                                }
                                DropdownMenuItem(
                                    text = { Text(tr("重新加载", "Reload"), color = colors.textPrimary) },
                                    leadingIcon = {
                                        Icon(
                                            imageVector = Icons.Rounded.Refresh,
                                            contentDescription = null,
                                            tint = colors.textPrimary,
                                            modifier = Modifier.size(18.dp)
                                        )
                                    },
                                    onClick = {
                                        showMoreMenu = false
                                        haptics.tick()
                                        reloadNonce++
                                    }
                                )
                            }
                        }
                    }
                }

                HorizontalDivider(thickness = RokBotSize.divider, color = colors.borderSubtle)

                // Body
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                ) {
                    when {
                        loadingFile -> {
                            DownloadSpinnerView(
                                fileName = ref.resolvedName,
                                mimeType = ref.resolvedMime,
                                downloadedBytes = downloadedBytes,
                                totalBytes = totalBytes
                            )
                        }
                        loadError != null -> {
                            Column(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .padding(24.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.Center
                            ) {
                                FileKindIcon(fileName = ref.resolvedName, mimeType = ref.resolvedMime, size = 64.dp)
                                Spacer(Modifier.height(14.dp))
                                Text(loadError.orEmpty(), color = colors.danger, fontSize = 14.sp)
                                Spacer(Modifier.height(12.dp))
                                OutlinedButton(
                                    onClick = {
                                        haptics.tick()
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
                        mode == FilePreviewMode.Office && (localFile != null || !textContent.isNullOrBlank()) -> {
                            OfficeDocumentPreviewer(
                                ref = ref,
                                extractedText = textContent,
                                truncated = textTruncated,
                                fileSize = localFile?.length() ?: textTotalBytes,
                                canOpenExternal = localFile != null,
                                onOpenExternal = ::openExternally,
                                onShare = ::shareFile
                            )
                        }
                        localFile != null -> {
                            val file = localFile!!
                            Column(modifier = Modifier.fillMaxSize()) {
                                if (textTruncated) {
                                    TruncatedPreviewBanner(
                                        shownBytes = (if (mode == FilePreviewMode.Html) HTML_PREVIEW_MAX_BYTES else MAX_PREVIEW_TEXT_BYTES).toLong(),
                                        totalBytes = textTotalBytes.takeIf { it > 0L } ?: file.length(),
                                        onOpenExternal = ::openExternally
                                    )
                                }
                                Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                                    when (mode) {
                                        FilePreviewMode.Audio -> AudioNowPlayingView(
                                            file = file,
                                            ref = ref,
                                            onShare = ::shareFile,
                                            onViewTranscript = {
                                                if (onOpenTranscript != null) {
                                                    onOpenTranscript(ref, ref.transcript)
                                                } else {
                                                    showTranscriptSheet = true
                                                }
                                            }
                                        )
                                        FilePreviewMode.Pdf -> PdfDocumentPreviewer(file = file)
                                        FilePreviewMode.Html -> HtmlDocumentPreviewer(
                                            fileName = ref.resolvedName,
                                            htmlText = textContent.orEmpty()
                                        )
                                        FilePreviewMode.Markdown -> {
                                            val md = textContent.orEmpty()
                                            val blocks = remember(md) { RokBotMarkdownParser.parseBlocks(md) }
                                            Column(
                                                modifier = Modifier
                                                    .fillMaxSize()
                                                    .verticalScroll(rememberScrollState())
                                                    .padding(18.dp)
                                            ) {
                                                SelectionContainer {
                                                    RokBotMarkdownBlocks(
                                                        blocks = blocks,
                                                        textColor = colors.textPrimary,
                                                        isStreaming = false
                                                    )
                                                }
                                            }
                                        }
                                        FilePreviewMode.Code -> {
                                            val raw = textContent.orEmpty()
                                            val ext = ref.resolvedName.substringAfterLast('.', "").lowercase(Locale.US)
                                            val isJsonFile = ext in setOf("json", "json5", "geojson") ||
                                                ref.resolvedMime?.contains("json", ignoreCase = true) == true
                                            if (isJsonFile) {
                                                JsonDocumentPreviewer(raw = raw, fileName = ref.resolvedName)
                                            } else {
                                                val highlighted = remember(raw, ext, colors.isDark) {
                                                    CodeHighlighter.highlight(raw, ext, colors.isDark)
                                                }
                                                Column(modifier = Modifier.fillMaxSize().background(sand.paper)) {
                                                    Row(
                                                        modifier = Modifier
                                                            .fillMaxWidth()
                                                            .padding(horizontal = 14.dp, vertical = 6.dp),
                                                        horizontalArrangement = Arrangement.End
                                                    ) {
                                                        TextButton(
                                                            onClick = {
                                                                haptics.tick()
                                                                copyToClipboard(context, raw)
                                                                Toast.makeText(
                                                                    context,
                                                                    if (isZh) "已复制代码" else "Copied code",
                                                                    Toast.LENGTH_SHORT
                                                                ).show()
                                                            }
                                                        ) {
                                                            Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(15.dp), tint = colors.blueAccent)
                                                            Spacer(Modifier.width(4.dp))
                                                            Text(tr("复制", "Copy"), color = colors.blueAccent, fontSize = 13.sp)
                                                        }
                                                    }
                                                    Box(
                                                        modifier = Modifier
                                                            .weight(1f)
                                                            .fillMaxWidth()
                                                            .verticalScroll(rememberScrollState())
                                                            .horizontalScroll(rememberScrollState())
                                                            .padding(horizontal = 16.dp, vertical = 8.dp)
                                                    ) {
                                                        SelectionContainer {
                                                            Text(
                                                                text = highlighted,
                                                                style = SandChatType.codeBlock(colors.textPrimary),
                                                                softWrap = false
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                        FilePreviewMode.Csv -> {
                                            val delimiter = if (ref.resolvedName.endsWith(".tsv", true)) '\t' else ','
                                            CsvTablePreviewer(raw = textContent.orEmpty(), delimiter = delimiter)
                                        }
                                        FilePreviewMode.Office -> Unit
                                        FilePreviewMode.Unsupported -> {
                                            UnsupportedBinaryPreviewer(
                                                ref = ref,
                                                fileSize = file.length(),
                                                onOpenExternal = ::openExternally,
                                                onShare = ::shareFile
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if (showTranscriptSheet) {
        VoiceMemoTranscriptSheet(
            target = VoiceMemoTranscriptTarget(
                ref = ref,
                initialTranscript = ref.transcript,
                durationMs = ref.resolvedDurationMs
            ),
            agentId = agentId,
            repository = repository,
            onDismiss = { showTranscriptSheet = false }
        )
    }
}

@Composable
private fun DownloadSpinnerView(
    fileName: String,
    mimeType: String?,
    downloadedBytes: Long,
    totalBytes: Long
) {
    val colors = RokBotPalette
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        FileKindIcon(fileName = fileName, mimeType = mimeType, size = 56.dp)
        Spacer(Modifier.height(16.dp))
        if (totalBytes > 0L && downloadedBytes > 0L) {
            CircularProgressIndicator(
                progress = { (downloadedBytes.toFloat() / totalBytes.toFloat()).coerceIn(0.04f, 1f) },
                color = colors.blueAccent,
                strokeWidth = 3.dp,
                modifier = Modifier.size(32.dp)
            )
            Spacer(Modifier.height(10.dp))
            Text(
                text = "${formatFilePreviewBytes(downloadedBytes)} / ${formatFilePreviewBytes(totalBytes)}",
                color = colors.textSecondary,
                fontSize = 13.sp,
                style = TextStyle(fontFeatureSettings = "tnum")
            )
        } else {
            CircularProgressIndicator(
                color = colors.blueAccent,
                strokeWidth = 3.dp,
                modifier = Modifier.size(30.dp)
            )
            Spacer(Modifier.height(10.dp))
            Text(
                text = tr("正在下载文件…", "Downloading file…"),
                color = colors.textSecondary,
                fontSize = 13.sp
            )
        }
    }
}

/**
 * AudioNowPlaying:
 * - 1:1 artwork `0.86 ↔ 1.0` `450ms` spring
 * - Scrubber + `tnum` timestamps
 * - `-15s / Play / +15s`
 * - Volume bar
 * - Share AND `"View Transcript"` button
 */
@Composable
private fun AudioNowPlayingView(
    file: File,
    ref: AttachmentRef,
    onShare: () -> Unit,
    onViewTranscript: () -> Unit
) {
    val context = LocalContext.current
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val botTint = LocalBotTint.current
    val haptics = rememberRokBotHaptics()
    val accent = if (botTint.enabled) botTint.strong else colors.blueAccent

    val lifecycleOwner = LocalLifecycleOwner.current
    var isPlaying by remember { mutableStateOf(false) }
    var wasPlayingBeforePause by remember { mutableStateOf(false) }
    var positionMs by remember { mutableLongStateOf(0L) }
    var durationMs by remember(ref.resolvedDurationMs) { mutableLongStateOf((ref.resolvedDurationMs ?: 0L).coerceAtLeast(0L)) }
    var volumeLevel by remember { mutableFloatStateOf(1f) }
    var playbackSpeed by remember { mutableFloatStateOf(1f) }
    var isScrubbing by remember { mutableStateOf(false) }
    var scrubMs by remember { mutableLongStateOf(0L) }

    val player = remember(file.absolutePath) {
        createStreamingExoPlayer(context, Uri.fromFile(file), emptyMap())
    }

    DisposableEffect(player, lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_PAUSE -> {
                    wasPlayingBeforePause = player.isPlaying
                    if (player.isPlaying) player.pause()
                }
                Lifecycle.Event.ON_RESUME -> {
                    if (wasPlayingBeforePause) {
                        wasPlayingBeforePause = false
                        player.play()
                    }
                }
                else -> {}
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        val listener = object : Player.Listener {
            override fun onIsPlayingChanged(playing: Boolean) {
                isPlaying = playing
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (player.duration > 0) durationMs = player.duration
                if (playbackState == Player.STATE_ENDED) {
                    isPlaying = false
                    player.seekTo(0L)
                    player.pause()
                    positionMs = 0L
                }
            }
        }
        player.addListener(listener)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            player.removeListener(listener)
            player.release()
        }
    }

    LaunchedEffect(player, isPlaying) {
        while (true) {
            if (player.duration > 0) durationMs = player.duration
            if (!isScrubbing) positionMs = player.currentPosition.coerceAtLeast(0L)
            if (!isPlaying) break
            delay(80L)
        }
    }

    val artScale by animateFloatAsState(
        targetValue = if (isPlaying) 1.0f else 0.86f,
        animationSpec = spring(dampingRatio = 0.72f, stiffness = 175f),
        label = "audio_artwork_spring"
    )

    val displayPos = if (isScrubbing) scrubMs else positionMs
    val remaining = (durationMs - displayPos).coerceAtLeast(0L)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 28.dp, vertical = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        // 1:1 Artwork card scaling 0.86 <-> 1.0
        Surface(
            shape = RoundedCornerShape(28.dp),
            color = colors.bgCard,
            border = BorderStroke(0.5.dp, colors.textPrimary.copy(alpha = 0.12f)),
            shadowElevation = if (isPlaying) 14.dp else 4.dp,
            modifier = Modifier
                .fillMaxWidth(0.76f)
                .aspectRatio(1f)
                .graphicsLayer {
                    scaleX = artScale
                    scaleY = artScale
                }
        ) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(FileKind.AUDIO.surfaceTint.copy(alpha = if (colors.isDark) 0.12f else 1f)),
                contentAlignment = Alignment.Center
            ) {
                FileKindIcon(
                    fileName = ref.resolvedName,
                    mimeType = ref.resolvedMime,
                    size = 112.dp
                )
            }
        }

        Spacer(Modifier.height(24.dp))

        Text(
            text = ref.resolvedName.substringBeforeLast('.').ifBlank { ref.resolvedName },
            color = colors.textPrimary,
            fontSize = 18.sp,
            fontWeight = FontWeight.Bold,
            maxLines = 1,
            overflow = TextOverflow.MiddleEllipsis
        )
        Spacer(Modifier.height(4.dp))
        Text(
            text = listOfNotNull(
                ref.resolvedName.substringAfterLast('.', "").uppercase(Locale.US).takeIf { it.isNotBlank() },
                file.length().takeIf { it > 0L }?.let(::formatFilePreviewBytes)
            ).joinToString(" · "),
            color = colors.textMuted,
            fontSize = 13.sp
        )

        Spacer(Modifier.height(20.dp))

        // Scrubber
        Slider(
            value = if (durationMs > 0L) (displayPos.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f) else 0f,
            onValueChange = { frac ->
                if (durationMs > 0L) {
                    isScrubbing = true
                    scrubMs = (frac * durationMs).toLong()
                }
            },
            onValueChangeFinished = {
                if (isScrubbing) {
                    player.seekTo(scrubMs)
                    positionMs = scrubMs
                    isScrubbing = false
                }
            },
            colors = SliderDefaults.colors(
                thumbColor = accent,
                activeTrackColor = accent,
                inactiveTrackColor = sand.quaternaryFill
            ),
            modifier = Modifier.fillMaxWidth()
        )

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Text(
                text = formatDurationSeconds(displayPos),
                color = colors.textMuted,
                fontSize = 12.sp,
                style = TextStyle(fontFeatureSettings = "tnum")
            )
            Text(
                text = "-${formatDurationSeconds(remaining)}",
                color = colors.textMuted,
                fontSize = 12.sp,
                style = TextStyle(fontFeatureSettings = "tnum")
            )
        }

        Spacer(Modifier.height(16.dp))

        // -15s / Play / +15s + Speed toggle
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(20.dp)
        ) {
            IconButton(
                onClick = {
                    haptics.tick()
                    val target = (player.currentPosition - 15_000L).coerceAtLeast(0L)
                    player.seekTo(target)
                    positionMs = target
                },
                modifier = Modifier.size(52.dp)
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Icon(
                        imageVector = Icons.Rounded.FastRewind,
                        contentDescription = "-15s",
                        tint = colors.textPrimary,
                        modifier = Modifier.size(22.dp)
                    )
                    Text(
                        text = "-15s",
                        color = colors.textSecondary,
                        fontSize = 10.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        style = TextStyle(fontFeatureSettings = "tnum")
                    )
                }
            }

            Surface(
                onClick = {
                    haptics.tick()
                    if (player.isPlaying) player.pause() else player.play()
                },
                shape = CircleShape,
                color = colors.textPrimary,
                modifier = Modifier.size(64.dp)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = if (isPlaying) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                        contentDescription = if (isPlaying) "Pause" else "Play",
                        tint = colors.bgPaper,
                        modifier = Modifier.size(34.dp)
                    )
                }
            }

            IconButton(
                onClick = {
                    haptics.tick()
                    val cap = if (durationMs > 0L) durationMs else Long.MAX_VALUE
                    val target = (player.currentPosition + 15_000L).coerceAtMost(cap)
                    player.seekTo(target)
                    positionMs = target
                },
                modifier = Modifier.size(52.dp)
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Icon(
                        imageVector = Icons.Rounded.FastForward,
                        contentDescription = "+15s",
                        tint = colors.textPrimary,
                        modifier = Modifier.size(22.dp)
                    )
                    Text(
                        text = "+15s",
                        color = colors.textSecondary,
                        fontSize = 10.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        style = TextStyle(fontFeatureSettings = "tnum")
                    )
                }
            }
        }

        Spacer(Modifier.height(10.dp))

        // Playback speed pill (1× / 1.25× / 1.5× / 2×)
        Surface(
            onClick = {
                haptics.tick()
                val speeds = listOf(1f, 1.25f, 1.5f, 2f)
                val next = speeds[(speeds.indexOfFirst { abs(it - playbackSpeed) < 0.05f }.coerceAtLeast(0) + 1) % speeds.size]
                playbackSpeed = next
                player.setPlaybackSpeed(next)
            },
            shape = RoundedCornerShape(RokBotRadius.pill),
            color = colors.bgSurface2
        ) {
            val speedLabel = when {
                abs(playbackSpeed - 1.25f) < 0.05f -> "1.25×"
                abs(playbackSpeed - 1.5f) < 0.05f -> "1.5×"
                abs(playbackSpeed - 2f) < 0.05f -> "2×"
                else -> "1×"
            }
            Text(
                text = speedLabel,
                color = colors.textSecondary,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                style = TextStyle(fontFeatureSettings = "tnum"),
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp)
            )
        }

        Spacer(Modifier.height(20.dp))

        // Volume bar
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Icon(
                imageVector = if (volumeLevel <= 0.01f) Icons.Rounded.VolumeOff else Icons.AutoMirrored.Rounded.VolumeUp,
                contentDescription = null,
                tint = colors.textMuted,
                modifier = Modifier.size(18.dp)
            )
            Slider(
                value = volumeLevel,
                onValueChange = { v ->
                    volumeLevel = v.coerceIn(0f, 1f)
                    player.volume = volumeLevel
                },
                colors = SliderDefaults.colors(
                    thumbColor = colors.textSecondary,
                    activeTrackColor = colors.textSecondary,
                    inactiveTrackColor = sand.quaternaryFill
                ),
                modifier = Modifier.weight(1f)
            )
        }

        Spacer(Modifier.height(16.dp))

        // View Transcript & Share action pills
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            OutlinedButton(
                onClick = {
                    haptics.tick()
                    onViewTranscript()
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                modifier = Modifier.weight(1f)
            ) {
                Icon(Icons.Rounded.Subtitles, contentDescription = null, modifier = Modifier.size(17.dp))
                Spacer(Modifier.width(6.dp))
                Text(tr("查看转写", "View Transcript"), maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Button(
                onClick = {
                    haptics.tick()
                    onShare()
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText),
                modifier = Modifier.weight(1f)
            ) {
                Icon(Icons.Rounded.Share, contentDescription = null, modifier = Modifier.size(17.dp))
                Spacer(Modifier.width(6.dp))
                Text(tr("分享", "Share"), maxLines = 1)
            }
        }
    }
}

internal interface PdfPageHandle : AutoCloseable {
    val width: Int
    val height: Int
    fun render(bitmap: Bitmap)
}

internal interface PdfRendererHandle : AutoCloseable {
    val pageCount: Int
    fun openPage(index: Int): PdfPageHandle
}

internal class SafePdfRendererSession(
    private val pfd: ParcelFileDescriptor?,
    private val renderer: PdfRendererHandle
) : AutoCloseable {
    private val lock = Any()
    @Volatile
    private var isClosed = false

    val pageCount: Int
        get() = synchronized(lock) {
            if (isClosed) 0 else renderer.pageCount
        }

    fun isSessionClosed(): Boolean = synchronized(lock) { isClosed }

    fun renderPage(
        pageIndex: Int,
        targetWidth: Int = 1080,
        maxHeight: Int = 2400
    ): Bitmap? = synchronized(lock) {
        if (isClosed) return null
        renderer.openPage(pageIndex).use { page ->
            val scale = targetWidth.toFloat() / page.width.coerceAtLeast(1)
            val targetH = (page.height * scale).toInt().coerceIn(1, maxHeight)
            val bmp = Bitmap.createBitmap(targetWidth, targetH, Bitmap.Config.ARGB_8888)
            bmp.eraseColor(android.graphics.Color.WHITE)
            page.render(bmp)
            bmp
        }
    }

    override fun close() {
        synchronized(lock) {
            if (isClosed) return
            isClosed = true
            runCatching { renderer.close() }
            runCatching { pfd?.close() }
        }
    }
}

private fun openSafePdfRendererSession(file: File): SafePdfRendererSession {
    val pfd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    val renderer = try {
        PdfRenderer(pfd)
    } catch (t: Throwable) {
        runCatching { pfd.close() }
        throw t
    }
    val handle = object : PdfRendererHandle {
        override val pageCount: Int get() = renderer.pageCount
        override fun openPage(index: Int): PdfPageHandle {
            val page = renderer.openPage(index)
            return object : PdfPageHandle {
                override val width: Int get() = page.width
                override val height: Int get() = page.height
                override fun render(bitmap: Bitmap) {
                    page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                }
                override fun close() = page.close()
            }
        }
        override fun close() = renderer.close()
    }
    return SafePdfRendererSession(pfd, handle)
}

@Composable
private fun PdfDocumentPreviewer(file: File) {
    val colors = RokBotPalette
    var pageCount by remember(file.absolutePath) { mutableIntStateOf(0) }
    var pdfSession by remember(file.absolutePath) { mutableStateOf<SafePdfRendererSession?>(null) }
    var pdfError by remember(file.absolutePath) { mutableStateOf<String?>(null) }
    var pdfZoom by remember(file.absolutePath) { mutableFloatStateOf(1f) }
    var pdfPanX by remember(file.absolutePath) { mutableFloatStateOf(0f) }

    // LRU cache keeps memory bounded to max 8 rendered pages; let ART GC reclaim unreferenced bitmaps
    // after Skia RenderThread finishes drawing instead of eagerly calling recycle() on eviction.
    val bitmapCache = remember(file.absolutePath) { LruCache<Int, Bitmap>(8) }

    val disposedFlag = remember(file.absolutePath) { java.util.concurrent.atomic.AtomicBoolean(false) }
    val sessionRef = remember(file.absolutePath) { java.util.concurrent.atomic.AtomicReference<SafePdfRendererSession?>(null) }

    LaunchedEffect(file.absolutePath) {
        pdfSession = null
        pageCount = 0
        pdfError = null
        val result = withContext(Dispatchers.IO) {
            runCatching {
                val opened = openSafePdfRendererSession(file)
                if (disposedFlag.get() || !coroutineContext.isActive) {
                    opened.close()
                    throw CancellationException("Disposed while opening PDF")
                }
                if (!sessionRef.compareAndSet(null, opened)) {
                    opened.close()
                    throw CancellationException("Duplicate PDF session")
                }
                if (disposedFlag.get() || !coroutineContext.isActive) {
                    sessionRef.getAndSet(null)?.close()
                    throw CancellationException("Disposed while opening PDF")
                }
                opened
            }
        }
        result.onSuccess { session ->
            if (disposedFlag.get() || !coroutineContext.isActive) {
                if (sessionRef.compareAndSet(session, null)) {
                    session.close()
                }
            } else {
                pageCount = session.pageCount
                pdfSession = session
            }
        }.onFailure { err ->
            if (err !is CancellationException && !disposedFlag.get()) {
                pdfError = err.message ?: "Unable to open PDF"
            }
        }
    }

    DisposableEffect(file.absolutePath) {
        onDispose {
            disposedFlag.set(true)
            bitmapCache.evictAll()
            sessionRef.getAndSet(null)?.close()
            pdfSession?.close()
            pdfSession = null
        }
    }

    if (pdfError != null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text(pdfError.orEmpty(), color = colors.danger, fontSize = 14.sp)
        }
        return
    }

    val activeSession = pdfSession
    if (activeSession == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(modifier = Modifier.size(28.dp), strokeWidth = 2.5.dp)
        }
        return
    }
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.bgSurface2)
            .pointerInput(file.absolutePath) {
                awaitEachGesture {
                    while (true) {
                        val event = awaitPointerEvent()
                        val pressedCount = event.changes.count { it.pressed }
                        if (pressedCount >= 2 || pdfZoom > 1.01f) {
                            val zoomChange = event.calculateZoom()
                            val panChange = event.calculatePan()
                            if (pressedCount >= 2 || abs(zoomChange - 1f) > 0.005f || (pdfZoom > 1.01f && abs(panChange.x) > abs(panChange.y))) {
                                val nextZoom = (pdfZoom * zoomChange).coerceIn(1f, 3.5f)
                                pdfZoom = nextZoom
                                if (nextZoom <= 1.01f) {
                                    pdfPanX = 0f
                                } else {
                                    val maxPan = size.width * (nextZoom - 1f) * 0.5f
                                    pdfPanX = (pdfPanX + panChange.x).coerceIn(-maxPan, maxPan)
                                }
                                if (pressedCount >= 2) {
                                    event.changes.forEach { it.consume() }
                                }
                            }
                        }
                        if (event.changes.none { it.pressed }) break
                    }
                }
            }
    ) {
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    scaleX = pdfZoom
                    scaleY = pdfZoom
                    translationX = pdfPanX
                },
            contentPadding = PaddingValues(14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            itemsIndexed(List(pageCount) { it }, key = { _, idx -> idx }) { pageIndex, _ ->
                var pageBitmap by remember(file.absolutePath, pageIndex) {
                    mutableStateOf(bitmapCache.get(pageIndex))
                }
                LaunchedEffect(activeSession, pageIndex) {
                    val cached = bitmapCache.get(pageIndex)
                    if (cached != null) {
                        pageBitmap = cached
                        return@LaunchedEffect
                    }
                    val rendered = withContext(Dispatchers.IO) {
                        runCatching { activeSession.renderPage(pageIndex) }.getOrNull()
                    }
                    if (rendered != null && !activeSession.isSessionClosed()) {
                        bitmapCache.put(pageIndex, rendered)
                        pageBitmap = rendered
                    }
                }
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = Color.White,
                        shadowElevation = 2.dp,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        val bmp = pageBitmap
                        if (bmp != null) {
                            Image(
                                bitmap = bmp.asImageBitmap(),
                                contentDescription = "Page ${pageIndex + 1}",
                                contentScale = ContentScale.FillWidth,
                                modifier = Modifier.fillMaxWidth()
                            )
                        } else {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(360.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp)
                            }
                        }
                    }
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "${pageIndex + 1} / $pageCount",
                        color = colors.textMuted,
                        fontSize = 11.5.sp,
                        style = TextStyle(fontFeatureSettings = "tnum")
                    )
                }
            }
        }
        if (pdfZoom > 1.02f) {
            Surface(
                onClick = {
                    pdfZoom = 1f
                    pdfPanX = 0f
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.bgCard.copy(alpha = 0.9f),
                shadowElevation = 3.dp,
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(14.dp)
            ) {
                Text(
                    text = String.format(Locale.US, "%.1f× · %s", pdfZoom, tr("重置", "Reset")),
                    color = colors.textPrimary,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                )
            }
        }
    }
}

internal const val HTML_PREVIEW_MAX_BYTES = 2 * 1024 * 1024
internal const val HTML_PREVIEW_MAX_NODES = 12_000
internal const val HTML_PREVIEW_STRICT_CSP =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'"

private const val HTML_PREVIEW_ORIGIN_HOST = "rokbot-preview.local"
private val HTML_RAW_TEXT_TAGS = setOf(
    "script", "style", "textarea", "title", "xmp", "noembed", "noframes", "noscript"
)

internal data class HtmlAttr(
    val name: String,
    val value: String
)

private sealed interface HtmlToken {
    val start: Int
    val end: Int

    data class Text(override val start: Int, override val end: Int) : HtmlToken
    data class Comment(override val start: Int, override val end: Int) : HtmlToken
    data class Cdata(override val start: Int, override val end: Int) : HtmlToken
    data class OtherDecl(override val start: Int, override val end: Int) : HtmlToken
    data class RawTextElement(val tagName: String, override val start: Int, override val end: Int) : HtmlToken
    data class EndTag(val tagName: String, override val start: Int, override val end: Int) : HtmlToken
    data class StartTag(
        val tagName: String,
        override val start: Int,
        override val end: Int,
        val attrs: List<HtmlAttr>
    ) : HtmlToken
}

private fun Char.isHtmlSpace(): Boolean =
    this == ' ' || this == '\t' || this == '\n' || this == '\r' || this == '\u000C'

private fun Char.isAsciiLetter(): Boolean =
    (this in 'a'..'z') || (this in 'A'..'Z')

private val NAMED_HTML_ENTITIES = mapOf(
    "amp" to "&",
    "lt" to "<",
    "gt" to ">",
    "quot" to "\"",
    "apos" to "'",
    "hyphen" to "-",
    "dash" to "-",
    "minus" to "-",
    "nbsp" to " ",
    "tab" to "\t",
    "newline" to "\n",
    "colon" to ":",
    "semi" to ";",
    "lpar" to "(",
    "rpar" to ")",
    "sol" to "/",
    "bsol" to "\\",
    "period" to ".",
    "comma" to ","
)

/**
 * Decodes numeric (`&#67;`, `&#x2d;`, including HTML5 semicolon-optional forms) and common named
 * HTML entities in linear time so obfuscated attribute values such as `http-equiv` are normalized
 * before CSP/viewport checks.
 */
internal fun decodeHtmlEntities(raw: String): String {
    if ('&' !in raw) return raw
    val n = raw.length
    val out = StringBuilder(n)
    var i = 0
    while (i < n) {
        val ch = raw[i]
        if (ch != '&' || i + 1 >= n) {
            out.append(ch)
            i++
            continue
        }
        if (raw[i + 1] == '#') {
            var pos = i + 2
            val isHex = pos < n && (raw[pos] == 'x' || raw[pos] == 'X')
            if (isHex) pos++
            val digitStart = pos
            var code = 0L
            var overflow = false
            while (pos < n) {
                val c = raw[pos]
                val digit = when {
                    c in '0'..'9' -> c - '0'
                    isHex && c in 'a'..'f' -> c - 'a' + 10
                    isHex && c in 'A'..'F' -> c - 'A' + 10
                    else -> -1
                }
                if (digit < 0) break
                if (!overflow) {
                    code = code * (if (isHex) 16L else 10L) + digit
                    if (code > 0x10FFFFL) overflow = true
                }
                pos++
            }
            if (pos > digitStart) {
                if (pos < n && raw[pos] == ';') pos++
                val cp = if (overflow || code == 0L || code > 0x10FFFFL || code in 0xD800L..0xDFFFL) {
                    0xFFFD
                } else {
                    code.toInt()
                }
                out.appendCodePoint(cp)
                i = pos
                continue
            }
        } else if (raw[i + 1].isAsciiLetter()) {
            var pos = i + 1
            while (pos < n && (raw[pos].isAsciiLetter() || raw[pos] in '0'..'9') && pos - (i + 1) < 16) {
                pos++
            }
            if (pos < n && raw[pos] == ';') {
                val name = raw.substring(i + 1, pos)
                val decoded = NAMED_HTML_ENTITIES[name] ?: NAMED_HTML_ENTITIES[name.lowercase(Locale.US)]
                if (decoded != null) {
                    out.append(decoded)
                    i = pos + 1
                    continue
                }
            }
        }
        out.append(ch)
        i++
    }
    return out.toString()
}

/**
 * Linear-time $O(N)$ HTML5-aware state-machine tokenizer. Handles abrupt-closing comments
 * (`<!-->`, `<!--->`), `--!>` comment endings, CDATA, rawtext/RCDATA elements, and HTML5
 * attribute quoting without regex backtracking.
 */
private fun tokenizeHtml(html: String): List<HtmlToken> {
    val n = html.length
    if (n == 0) return emptyList()
    val tokens = ArrayList<HtmlToken>()
    var i = 0
    while (i < n) {
        val lt = html.indexOf('<', i)
        if (lt < 0) {
            tokens.add(HtmlToken.Text(i, n))
            break
        }
        if (lt > i) {
            tokens.add(HtmlToken.Text(i, lt))
            i = lt
        }
        // html[i] == '<'
        if (html.startsWith("<!--", i)) {
            if (html.startsWith("<!-->", i)) {
                tokens.add(HtmlToken.Comment(i, i + 5))
                i += 5
                continue
            }
            if (html.startsWith("<!--->", i)) {
                tokens.add(HtmlToken.Comment(i, i + 6))
                i += 6
                continue
            }
            var j = i + 4
            var commentEnd = n
            while (j < n) {
                if (html[j] == '-') {
                    if (html.startsWith("-->", j)) {
                        commentEnd = j + 3
                        break
                    }
                    if (html.startsWith("--!>", j)) {
                        commentEnd = j + 4
                        break
                    }
                }
                j++
            }
            tokens.add(HtmlToken.Comment(i, commentEnd))
            i = commentEnd
            continue
        }
        if (html.regionMatches(i, "<![CDATA[", 0, 9, ignoreCase = true)) {
            val closeIdx = html.indexOf("]]>", i + 9)
            val end = if (closeIdx >= 0) closeIdx + 3 else n
            tokens.add(HtmlToken.Cdata(i, end))
            i = end
            continue
        }
        if (i + 1 < n && (html[i + 1] == '!' || html[i + 1] == '?')) {
            val gt = html.indexOf('>', i + 2)
            val end = if (gt >= 0) gt + 1 else n
            tokens.add(HtmlToken.OtherDecl(i, end))
            i = end
            continue
        }
        if (i + 1 < n && html[i + 1] == '/') {
            if (i + 2 < n && html[i + 2].isAsciiLetter()) {
                var nameEnd = i + 3
                while (nameEnd < n && !html[nameEnd].isHtmlSpace() && html[nameEnd] != '>' && html[nameEnd] != '/') {
                    nameEnd++
                }
                val gt = html.indexOf('>', nameEnd)
                if (gt < 0) {
                    tokens.add(HtmlToken.Text(i, n))
                    i = n
                } else {
                    val tagName = html.substring(i + 2, nameEnd).lowercase(Locale.US)
                    tokens.add(HtmlToken.EndTag(tagName, i, gt + 1))
                    i = gt + 1
                }
            } else {
                tokens.add(HtmlToken.Text(i, i + 1))
                i++
            }
            continue
        }
        if (i + 1 < n && html[i + 1].isAsciiLetter()) {
            var nameEnd = i + 2
            while (nameEnd < n && !html[nameEnd].isHtmlSpace() && html[nameEnd] != '>' && html[nameEnd] != '/') {
                nameEnd++
            }
            val tagName = html.substring(i + 1, nameEnd).lowercase(Locale.US)
            var pos = nameEnd
            var tagEnd = -1
            val attrs = ArrayList<HtmlAttr>(4)
            while (pos < n) {
                while (pos < n && html[pos].isHtmlSpace()) pos++
                if (pos >= n) break
                val ch = html[pos]
                if (ch == '>') {
                    tagEnd = pos + 1
                    break
                }
                if (ch == '/') {
                    pos++
                    continue
                }
                val attrStart = pos
                while (pos < n && !html[pos].isHtmlSpace() && html[pos] != '=' && html[pos] != '>' && html[pos] != '/') {
                    pos++
                }
                val attrName = html.substring(attrStart, pos).lowercase(Locale.US)
                while (pos < n && html[pos].isHtmlSpace()) pos++
                var attrVal = ""
                if (pos < n && html[pos] == '=') {
                    pos++
                    while (pos < n && html[pos].isHtmlSpace()) pos++
                    if (pos < n) {
                        val vCh = html[pos]
                        if (vCh == '"' || vCh == '\'') {
                            pos++
                            val closeQ = html.indexOf(vCh, pos)
                            if (closeQ < 0) {
                                pos = n
                                break
                            }
                            attrVal = html.substring(pos, closeQ)
                            pos = closeQ + 1
                        } else if (vCh == '>') {
                            tagEnd = pos + 1
                            if (attrName.isNotEmpty()) attrs.add(HtmlAttr(attrName, ""))
                            break
                        } else {
                            val valStart = pos
                            while (pos < n && !html[pos].isHtmlSpace() && html[pos] != '>') pos++
                            attrVal = html.substring(valStart, pos)
                        }
                    }
                }
                if (attrName.isNotEmpty()) {
                    attrs.add(HtmlAttr(attrName, attrVal))
                }
            }
            if (tagEnd < 0) {
                tokens.add(HtmlToken.Text(i, n))
                i = n
            } else if (tagName in HTML_RAW_TEXT_TAGS) {
                var scan = tagEnd
                var rawEnd = n
                while (scan < n) {
                    val closeLt = html.indexOf('<', scan)
                    if (closeLt < 0) break
                    val afterTag = closeLt + 2 + tagName.length
                    if (closeLt + 1 < n && html[closeLt + 1] == '/' &&
                        afterTag <= n &&
                        html.regionMatches(closeLt + 2, tagName, 0, tagName.length, ignoreCase = true) &&
                        (afterTag == n || html[afterTag].isHtmlSpace() || html[afterTag] == '/' || html[afterTag] == '>')
                    ) {
                        val closeGt = html.indexOf('>', afterTag)
                        rawEnd = if (closeGt >= 0) closeGt + 1 else n
                        break
                    }
                    scan = closeLt + 1
                }
                tokens.add(HtmlToken.RawTextElement(tagName, i, rawEnd))
                i = rawEnd
            } else {
                tokens.add(HtmlToken.StartTag(tagName, i, tagEnd, attrs))
                i = tagEnd
            }
            continue
        }
        tokens.add(HtmlToken.Text(i, i + 1))
        i++
    }
    return tokens
}

private fun isUnsafeHeadTag(token: HtmlToken.StartTag): Boolean {
    if (token.tagName == "base") return true
    if (token.tagName == "meta") {
        return token.attrs.any { attr ->
            if (attr.name != "http-equiv") return@any false
            val equiv = decodeHtmlEntities(attr.value).trim().lowercase(Locale.US)
            equiv == "content-security-policy" || equiv == "content-security-policy-report-only"
        }
    }
    return false
}

/**
 * Strips `<base>` and attacker-supplied `<meta http-equiv="Content-Security-Policy">` tags in a
 * single linear-time $O(N)$ HTML5-aware scan so comments (`<!-- ... -->`, `<!-->`), CDATA, and
 * rawtext/RCDATA blocks (`<script>`, `<style>`, `<textarea>`, `<title>`, etc.) are preserved verbatim.
 */
fun stripUnsafeHtmlHeadTags(html: String): String {
    val tokens = tokenizeHtml(html)
    if (tokens.isEmpty()) return html
    val out = StringBuilder(html.length)
    for (token in tokens) {
        if (token is HtmlToken.StartTag && isUnsafeHeadTag(token)) {
            continue
        }
        out.append(html, token.start, token.end)
    }
    return out.toString()
}

internal fun isAllowedHtmlPreviewNavigation(
    url: String?,
    initialLoadFinished: Boolean = false,
    isForMainFrame: Boolean = true,
    isRedirect: Boolean = false,
    hasGesture: Boolean = false
): Boolean {
    val target = url?.trim()?.takeIf { it.isNotEmpty() } ?: return false
    val baseTarget = target.substringBefore('#')
    if (baseTarget.equals("about:blank", ignoreCase = true) ||
        baseTarget.equals("about:srcdoc", ignoreCase = true)
    ) {
        return true
    }
    if (initialLoadFinished || !isForMainFrame || isRedirect || hasGesture) return false
    val uri = runCatching { Uri.parse(target) }.getOrNull() ?: return false
    if (!uri.scheme.equals("https", ignoreCase = true)) return false
    if (uri.userInfo != null) return false
    val authority = uri.authority.orEmpty()
    if (authority.contains('\\')) return false
    val host = uri.host.orEmpty()
    if (!host.equals(HTML_PREVIEW_ORIGIN_HOST, ignoreCase = true)) return false
    val port = uri.port
    return port == -1 || port == 443
}

private class HtmlPreviewWebViewTag(
    var signature: String,
    var initialLoadStarted: Boolean = false,
    var initialLoadFinished: Boolean = false
)

internal fun htmlPreviewDocumentSignature(doc: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(doc.toByteArray(Charsets.UTF_8))
    val hex = StringBuilder(digest.size * 2)
    for (b in digest) {
        val v = b.toInt() and 0xFF
        hex.append("0123456789abcdef"[v ushr 4])
        hex.append("0123456789abcdef"[v and 0x0F])
    }
    return "${doc.length}:$hex"
}

/**
 * Wraps arbitrary [rawHtml] in a double-sandboxed outer frame (`<iframe sandbox="allow-scripts"
 * referrerpolicy="no-referrer" srcdoc="...">`) whose inner document enforces [HTML_PREVIEW_STRICT_CSP],
 * strips `<base>` / conflicting CSP meta tags and WebRTC/network APIs, and bounds DOM size to
 * [HTML_PREVIEW_MAX_BYTES] / [HTML_PREVIEW_MAX_NODES].
 */
internal fun buildDoubleSandboxedHtml(rawHtml: String): String {
    val bomStripped = rawHtml.trimStart('\uFEFF')
    val rawBytes = bomStripped.toByteArray(Charsets.UTF_8)
    val capped = if (rawBytes.size > HTML_PREVIEW_MAX_BYTES) {
        val validLen = trimTrailingIncompleteUtf8(rawBytes, HTML_PREVIEW_MAX_BYTES)
        String(rawBytes, 0, validLen, Charsets.UTF_8)
    } else {
        bomStripped
    }
    val sanitized = stripUnsafeHtmlHeadTags(capped)
    val tokens = tokenizeHtml(sanitized)
    val innerGuardScript = """
        <script>
        (function(){
          try {
            delete window.RTCPeerConnection;
            delete window.webkitRTCPeerConnection;
            delete window.mozRTCPeerConnection;
            window.RTCPeerConnection = undefined;
            window.webkitRTCPeerConnection = undefined;
            if (navigator && navigator.mediaDevices) {
              try { navigator.mediaDevices.getUserMedia = function(){ return Promise.reject(new Error('Blocked')); }; } catch(e){}
            }
            window.fetch = function(){ return Promise.reject(new Error('Network blocked in preview')); };
            if (window.XMLHttpRequest) {
              window.XMLHttpRequest = function(){ throw new Error('Network blocked in preview'); };
            }
            if (window.WebSocket) {
              window.WebSocket = function(){ throw new Error('Network blocked in preview'); };
            }
            if (window.EventSource) {
              window.EventSource = function(){ throw new Error('Network blocked in preview'); };
            }
          } catch(e){}
          document.addEventListener('DOMContentLoaded', function(){
            try {
              var all = document.getElementsByTagName('*');
              if (all.length > $HTML_PREVIEW_MAX_NODES) {
                for (var i = all.length - 1; i >= $HTML_PREVIEW_MAX_NODES; i--) {
                  var n = all[i];
                  if (n && n.parentNode) n.parentNode.removeChild(n);
                }
              }
            } catch(e){}
          });
        })();
        </script>
    """.trimIndent()
    val cspMeta = """<meta http-equiv="Content-Security-Policy" content="$HTML_PREVIEW_STRICT_CSP">"""
    val hasViewport = tokens.any { token ->
        token is HtmlToken.StartTag &&
            token.tagName == "meta" &&
            token.attrs.any { attr ->
                attr.name == "name" &&
                    decodeHtmlEntities(attr.value).trim().equals("viewport", ignoreCase = true)
            }
    }
    val viewportMeta = if (hasViewport) "" else """<meta name="viewport" content="width=device-width, initial-scale=1.0">"""
    val injectedHead = listOf(viewportMeta, cspMeta, innerGuardScript).filter { it.isNotEmpty() }.joinToString("\n")
    var headToken: HtmlToken.StartTag? = null
    var htmlToken: HtmlToken.StartTag? = null
    var doctypeToken: HtmlToken.OtherDecl? = null
    var safeInsertPosAfterDoctype = -1
    for (token in tokens) {
        when (token) {
            is HtmlToken.Comment -> {
                if (doctypeToken != null) {
                    safeInsertPosAfterDoctype = token.end
                }
            }
            is HtmlToken.OtherDecl -> {
                if (doctypeToken == null &&
                    sanitized.regionMatches(token.start, "<!doctype", 0, 9, ignoreCase = true)
                ) {
                    doctypeToken = token
                    safeInsertPosAfterDoctype = token.end
                } else {
                    break
                }
            }
            is HtmlToken.Text -> {
                val isWhitespaceOnly = (token.start until token.end).all { sanitized[it].isHtmlSpace() }
                if (!isWhitespaceOnly) break
                if (doctypeToken != null) {
                    safeInsertPosAfterDoctype = token.end
                }
            }
            is HtmlToken.StartTag -> {
                if (token.tagName == "html") {
                    if (htmlToken == null) htmlToken = token
                } else if (token.tagName == "head") {
                    headToken = token
                    break
                } else {
                    // Reject late or inert <head> (e.g. inside <template> or after body-opening tags).
                    break
                }
            }
            is HtmlToken.RawTextElement,
            is HtmlToken.EndTag,
            is HtmlToken.Cdata -> break
        }
    }
    val innerDoc = when {
        headToken != null -> sanitized.replaceRange(
            headToken.start until headToken.end,
            "${sanitized.substring(headToken.start, headToken.end)}\n$injectedHead"
        )
        htmlToken != null -> sanitized.replaceRange(
            htmlToken.start until htmlToken.end,
            "${sanitized.substring(htmlToken.start, htmlToken.end)}\n<head>$injectedHead</head>"
        )
        doctypeToken != null && safeInsertPosAfterDoctype >= doctypeToken.end -> StringBuilder(sanitized.length + injectedHead.length + 16)
            .append(sanitized, 0, safeInsertPosAfterDoctype)
            .append("<head>")
            .append(injectedHead)
            .append("</head>")
            .append(sanitized, safeInsertPosAfterDoctype, sanitized.length)
            .toString()
        else -> "<!doctype html><html><head><meta charset=\"utf-8\">\n$injectedHead</head><body>$sanitized</body></html>"
    }
    val outerCsp = "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self' about: data: blob:; child-src 'self' about: data: blob:; connect-src 'none'; form-action 'none'"
    val escapedSrcdoc = innerDoc
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
    return """<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="$outerCsp">
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#ffffff;}iframe{display:block;border:0;width:100%;height:100%;}</style>
</head>
<body>
<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="$escapedSrcdoc"></iframe>
</body>
</html>"""
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun HtmlDocumentPreviewer(
    fileName: String,
    htmlText: String
) {
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val haptics = rememberRokBotHaptics()
    var showSource by remember { mutableStateOf(false) }
    val sandboxedDoc by produceState<String?>(initialValue = null, htmlText) {
        if (htmlText.isBlank()) {
            value = ""
        } else {
            value = null
            value = withContext(Dispatchers.Default) {
                buildDoubleSandboxedHtml(htmlText)
            }
        }
    }
    val docSignature = remember(sandboxedDoc) {
        sandboxedDoc?.takeIf { it.isNotEmpty() }?.let { htmlPreviewDocumentSignature(it) }.orEmpty()
    }

    Column(modifier = Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.Center
        ) {
            Surface(
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.bgSurface2
            ) {
                Row(modifier = Modifier.padding(3.dp)) {
                    listOf(false to tr("预览", "Preview"), true to tr("源码", "Source")).forEach { (isSrc, label) ->
                        val selected = showSource == isSrc
                        Surface(
                            onClick = {
                                haptics.tick()
                                showSource = isSrc
                            },
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = if (selected) colors.bgCard else Color.Transparent
                        ) {
                            Text(
                                text = label,
                                color = if (selected) colors.textPrimary else colors.textMuted,
                                fontSize = 13.sp,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)
                            )
                        }
                    }
                }
            }
        }
        if (showSource) {
            val highlighted = remember(htmlText, colors.isDark) {
                CodeHighlighter.highlight(htmlText, "html", colors.isDark)
            }
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .background(sand.paper)
                    .verticalScroll(rememberScrollState())
                    .horizontalScroll(rememberScrollState())
                    .padding(16.dp)
            ) {
                SelectionContainer {
                    Text(
                        text = highlighted,
                        style = SandChatType.codeBlock(colors.textPrimary),
                        softWrap = false
                    )
                }
            }
        } else if (htmlText.isBlank()) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = tr("HTML 文件内容为空", "HTML file is empty"),
                    color = colors.textMuted,
                    fontSize = 14.sp
                )
            }
        } else if (sandboxedDoc == null) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentAlignment = Alignment.Center
            ) {
                CircularProgressIndicator(strokeWidth = 2.5.dp, modifier = Modifier.size(26.dp))
            }
        } else {
            val doc = sandboxedDoc.orEmpty()
            AndroidView(
                factory = { ctx ->
                    WebView(ctx).apply {
                        layoutParams = android.view.ViewGroup.LayoutParams(
                            android.view.ViewGroup.LayoutParams.MATCH_PARENT,
                            android.view.ViewGroup.LayoutParams.MATCH_PARENT
                        )
                        setBackgroundColor(android.graphics.Color.WHITE)
                        settings.javaScriptEnabled = true
                        settings.allowFileAccess = false
                        settings.allowContentAccess = false
                        settings.domStorageEnabled = false
                        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                        settings.useWideViewPort = true
                        settings.loadWithOverviewMode = true
                        settings.defaultTextEncodingName = "UTF-8"
                        settings.builtInZoomControls = true
                        settings.displayZoomControls = false
                        val tagState = HtmlPreviewWebViewTag(
                            signature = docSignature,
                            initialLoadStarted = false,
                            initialLoadFinished = false
                        )
                        tag = tagState
                        webChromeClient = WebChromeClient()
                        webViewClient = object : WebViewClient() {
                            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                                super.onPageStarted(view, url, favicon)
                                (view?.tag as? HtmlPreviewWebViewTag)?.initialLoadStarted = true
                            }

                            override fun onPageFinished(view: WebView?, url: String?) {
                                super.onPageFinished(view, url)
                                (view?.tag as? HtmlPreviewWebViewTag)?.initialLoadFinished = true
                            }

                            override fun shouldOverrideUrlLoading(
                                view: WebView?,
                                request: WebResourceRequest?
                            ): Boolean {
                                val currentTag = view?.tag as? HtmlPreviewWebViewTag
                                val target = request?.url?.toString().orEmpty()
                                if (isAllowedHtmlPreviewNavigation(
                                        url = target,
                                        initialLoadFinished = (currentTag?.initialLoadFinished == true) ||
                                            (currentTag?.initialLoadStarted == true),
                                        isForMainFrame = request?.isForMainFrame ?: false,
                                        isRedirect = request?.isRedirect ?: false,
                                        hasGesture = request?.hasGesture() ?: false
                                    )
                                ) {
                                    return false
                                }
                                Toast.makeText(
                                    context,
                                    if (isZh) "预览沙盒已拦截外部跳转" else "External navigation blocked in preview sandbox",
                                    Toast.LENGTH_SHORT
                                ).show()
                                return true
                            }

                            override fun shouldInterceptRequest(
                                view: WebView?,
                                request: WebResourceRequest?
                            ): WebResourceResponse? {
                                val scheme = request?.url?.scheme?.lowercase(Locale.US).orEmpty()
                                if (scheme in setOf("about", "data", "blob")) {
                                    return null
                                }
                                return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
                            }
                        }
                        loadDataWithBaseURL("https://rokbot-preview.local/", doc, "text/html", "UTF-8", null)
                    }
                },
                update = { wv ->
                    val existing = wv.tag as? HtmlPreviewWebViewTag
                    if (existing == null || existing.signature != docSignature) {
                        if (existing != null) {
                            existing.signature = docSignature
                            existing.initialLoadStarted = false
                            existing.initialLoadFinished = false
                        } else {
                            wv.tag = HtmlPreviewWebViewTag(signature = docSignature)
                        }
                        wv.loadDataWithBaseURL("https://rokbot-preview.local/", doc, "text/html", "UTF-8", null)
                    }
                },
                onRelease = { it.destroy() },
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
            )
        }
    }
}

@Composable
private fun JsonDocumentPreviewer(
    raw: String,
    fileName: String
) {
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val haptics = rememberRokBotHaptics()
    val parsedResult = remember(raw) {
        runCatching { JSONTokener(raw.trim()).nextValue() }.getOrNull()
    }
    val prettyJson = remember(raw, parsedResult) {
        when (parsedResult) {
            is JSONObject -> runCatching { parsedResult.toString(2) }.getOrDefault(raw)
            is JSONArray -> runCatching { parsedResult.toString(2) }.getOrDefault(raw)
            else -> raw
        }
    }
    var viewTree by remember(fileName, parsedResult != null) { mutableStateOf(parsedResult is JSONObject || parsedResult is JSONArray) }
    val expandedPaths = remember(fileName) { mutableStateMapOf<String, Boolean>("$" to true) }

    Column(modifier = Modifier.fillMaxSize().background(sand.paper)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            if (parsedResult is JSONObject || parsedResult is JSONArray) {
                Surface(
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = colors.bgSurface2
                ) {
                    Row(modifier = Modifier.padding(3.dp)) {
                        listOf(true to tr("树形", "Tree"), false to tr("格式化", "Formatted")).forEach { (isTree, label) ->
                            val selected = viewTree == isTree
                            Surface(
                                onClick = {
                                    haptics.tick()
                                    viewTree = isTree
                                },
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = if (selected) colors.bgCard else Color.Transparent
                            ) {
                                Text(
                                    text = label,
                                    color = if (selected) colors.textPrimary else colors.textMuted,
                                    fontSize = 12.5.sp,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                    modifier = Modifier.padding(horizontal = 13.dp, vertical = 5.dp)
                                )
                            }
                        }
                    }
                }
            } else {
                Spacer(Modifier.width(1.dp))
            }
            TextButton(
                onClick = {
                    haptics.tick()
                    copyToClipboard(context, prettyJson)
                    Toast.makeText(
                        context,
                        if (isZh) "已复制 JSON" else "Copied JSON",
                        Toast.LENGTH_SHORT
                    ).show()
                }
            ) {
                Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(15.dp), tint = colors.blueAccent)
                Spacer(Modifier.width(4.dp))
                Text(tr("复制", "Copy"), color = colors.blueAccent, fontSize = 13.sp)
            }
        }

        if (viewTree && (parsedResult is JSONObject || parsedResult is JSONArray)) {
            val flattened = remember(parsedResult, expandedPaths.toMap()) {
                buildList {
                    fun walk(keyLabel: String?, value: Any?, path: String, depth: Int) {
                        when (value) {
                            is JSONObject -> {
                                val count = value.length()
                                val expanded = expandedPaths[path] ?: (depth < 1)
                                add(JsonTreeRow(path, depth, keyLabel, "{ $count }", true, expanded, JsonTreeValueKind.Container))
                                if (expanded) {
                                    val keys = value.keys()
                                    while (keys.hasNext()) {
                                        val k = keys.next()
                                        walk(k, value.opt(k), "$path.$k", depth + 1)
                                    }
                                }
                            }
                            is JSONArray -> {
                                val count = value.length()
                                val expanded = expandedPaths[path] ?: (depth < 1)
                                add(JsonTreeRow(path, depth, keyLabel, "[ $count ]", true, expanded, JsonTreeValueKind.Container))
                                if (expanded) {
                                    for (i in 0 until count) {
                                        walk("[$i]", value.opt(i), "$path[$i]", depth + 1)
                                    }
                                }
                            }
                            is String -> add(JsonTreeRow(path, depth, keyLabel, "\"$value\"", false, false, JsonTreeValueKind.String))
                            is Number -> add(JsonTreeRow(path, depth, keyLabel, value.toString(), false, false, JsonTreeValueKind.Number))
                            is Boolean -> add(JsonTreeRow(path, depth, keyLabel, value.toString(), false, false, JsonTreeValueKind.Boolean))
                            else -> add(JsonTreeRow(path, depth, keyLabel, "null", false, false, JsonTreeValueKind.Null))
                        }
                    }
                    walk(null, parsedResult, "$", 0)
                }
            }
            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp),
                contentPadding = PaddingValues(vertical = 8.dp)
            ) {
                itemsIndexed(flattened, key = { _, r -> r.path }) { _, node ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .then(
                                if (node.expandable) {
                                    Modifier.clickable {
                                        haptics.tick()
                                        expandedPaths[node.path] = !node.expanded
                                    }
                                } else {
                                    Modifier
                                }
                            )
                            .padding(start = (node.depth * 14).dp, top = 4.dp, bottom = 4.dp, end = 6.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        if (node.expandable) {
                            Icon(
                                imageVector = if (node.expanded) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                                contentDescription = null,
                                tint = colors.textMuted,
                                modifier = Modifier.size(16.dp)
                            )
                        } else {
                            Spacer(Modifier.width(16.dp))
                        }
                        if (node.key != null) {
                            Text(
                                text = "${node.key}: ",
                                color = colors.blueAccent,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium
                            )
                        }
                        val valueColor = when (node.kind) {
                            JsonTreeValueKind.Container -> colors.textMuted
                            JsonTreeValueKind.String -> colors.success
                            JsonTreeValueKind.Number -> Color(0xFFCC7832)
                            JsonTreeValueKind.Boolean -> Color(0xFF9876AA)
                            JsonTreeValueKind.Null -> colors.textMuted
                        }
                        Text(
                            text = node.summary,
                            color = valueColor,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 13.sp,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }
        } else {
            val highlighted = remember(prettyJson, colors.isDark) {
                CodeHighlighter.highlight(prettyJson, "json", colors.isDark)
            }
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 8.dp)
            ) {
                SelectionContainer {
                    Text(
                        text = highlighted,
                        style = SandChatType.codeBlock(colors.textPrimary),
                        softWrap = false
                    )
                }
            }
        }
    }
}

private enum class JsonTreeValueKind { Container, String, Number, Boolean, Null }

private data class JsonTreeRow(
    val path: String,
    val depth: Int,
    val key: String?,
    val summary: String,
    val expandable: Boolean,
    val expanded: Boolean,
    val kind: JsonTreeValueKind
)

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun CsvTablePreviewer(
    raw: String,
    delimiter: Char
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val rows = remember(raw, delimiter) { parseDelimitedTable(raw, delimiter) }
    if (rows.isEmpty()) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text(tr("空表格", "Empty table"), color = colors.textMuted, fontSize = 14.sp)
        }
        return
    }
    val colCount = rows.maxOf { it.size }.coerceAtLeast(1)
    val headerRow = rows.first()
    val dataRows = rows.drop(1)
    val hScroll = rememberScrollState()
    val rowNumWidth = 48.dp
    val colWidth = 148.dp

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .background(sand.paper)
            .padding(horizontal = 12.dp),
        contentPadding = PaddingValues(vertical = 12.dp)
    ) {
        stickyHeader(key = "csv_sticky_header") {
            Surface(
                color = colors.bgSurface2,
                shape = RoundedCornerShape(topStart = 12.dp, topEnd = 12.dp),
                border = BorderStroke(0.6.dp, sand.strokeSoft)
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(IntrinsicSize.Min)
                ) {
                    // Pinned # corner cell
                    Box(
                        modifier = Modifier
                            .width(rowNumWidth)
                            .fillMaxHeight()
                            .background(colors.bgSurface2)
                            .padding(horizontal = 8.dp, vertical = 10.dp),
                        contentAlignment = Alignment.CenterEnd
                    ) {
                        Text(
                            text = "#",
                            color = colors.textMuted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            style = TextStyle(fontFeatureSettings = "tnum")
                        )
                    }
                    VerticalDivider(thickness = 0.6.dp, color = sand.strokeSoft)
                    Row(
                        modifier = Modifier
                            .weight(1f)
                            .horizontalScroll(hScroll)
                            .height(IntrinsicSize.Min)
                    ) {
                        for (c in 0 until colCount) {
                            if (c > 0) VerticalDivider(thickness = 0.6.dp, color = sand.strokeSoft)
                            Box(
                                modifier = Modifier
                                    .width(colWidth)
                                    .padding(horizontal = 10.dp, vertical = 10.dp)
                            ) {
                                Text(
                                    text = headerRow.getOrElse(c) { "" },
                                    color = colors.textPrimary,
                                    fontSize = 13.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    style = TextStyle(fontFeatureSettings = "tnum")
                                )
                            }
                        }
                    }
                }
            }
        }

        itemsIndexed(dataRows, key = { idx, _ -> idx }) { dataIdx, row ->
            val isLast = dataIdx == dataRows.lastIndex
            Surface(
                color = colors.bgCard,
                shape = if (isLast) RoundedCornerShape(bottomStart = 12.dp, bottomEnd = 12.dp) else RoundedCornerShape(0.dp),
                border = BorderStroke(0.5.dp, sand.strokeSoft)
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(IntrinsicSize.Min)
                ) {
                    // Pinned row-index column
                    Box(
                        modifier = Modifier
                            .width(rowNumWidth)
                            .fillMaxHeight()
                            .background(colors.bgSurface2.copy(alpha = 0.55f))
                            .padding(horizontal = 8.dp, vertical = 9.dp),
                        contentAlignment = Alignment.CenterEnd
                    ) {
                        Text(
                            text = "${dataIdx + 1}",
                            color = colors.textMuted,
                            fontSize = 12.sp,
                            style = TextStyle(fontFeatureSettings = "tnum")
                        )
                    }
                    VerticalDivider(thickness = 0.6.dp, color = sand.strokeSoft)
                    Row(
                        modifier = Modifier
                            .weight(1f)
                            .horizontalScroll(hScroll)
                            .height(IntrinsicSize.Min)
                    ) {
                        for (c in 0 until colCount) {
                            if (c > 0) VerticalDivider(thickness = 0.6.dp, color = sand.strokeSoft)
                            Box(
                                modifier = Modifier
                                    .width(colWidth)
                                    .padding(horizontal = 10.dp, vertical = 9.dp)
                            ) {
                                Text(
                                    text = row.getOrElse(c) { "" },
                                    color = colors.textPrimary,
                                    fontSize = 13.sp,
                                    style = TextStyle(fontFeatureSettings = "tnum")
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

internal const val MAX_PREVIEW_TEXT_BYTES = 512 * 1024
internal const val MAX_OFFICE_PREVIEW_BYTES = 256 * 1024
internal const val MAX_OFFICE_PREVIEW_CHARS = 128_000
private const val MAX_OFFICE_XML_ENTRY_BYTES = 4 * 1024 * 1024

internal const val PREVIEW_CACHE_MAX_BYTES = 128L * 1024L * 1024L
internal const val PREVIEW_CACHE_LOW_WATER_BYTES = 96L * 1024L * 1024L
internal const val PREVIEW_CACHE_MAX_AGE_MS = 7L * 24L * 60L * 60L * 1000L
private const val PREVIEW_TMP_MAX_AGE_MS = 60L * 60L * 1000L

internal data class BoundedTextRead(
    val text: String,
    val truncated: Boolean,
    val totalBytes: Long
)

/**
 * Streams up to [maxBytes] UTF-8 bytes from [file] so arbitrarily large logs, JSON, CSV, or HTML
 * documents can preview cleanly without OOMing the app process.
 */
internal fun readPreviewTextBounded(
    file: File,
    maxBytes: Int = MAX_PREVIEW_TEXT_BYTES,
    trimIncompleteLastLine: Boolean = false
): BoundedTextRead {
    val safeMax = maxBytes.coerceAtLeast(1024)
    val totalBytes = runCatching { file.length() }.getOrDefault(0L)
    val baos = ByteArrayOutputStream(minOf(safeMax, totalBytes.coerceIn(0L, Int.MAX_VALUE.toLong()).toInt()))
    var hasMore = false
    FileInputStream(file).use { input ->
        val buf = ByteArray(16 * 1024)
        var remaining = safeMax
        while (remaining > 0) {
            val read = input.read(buf, 0, minOf(buf.size, remaining))
            if (read <= 0) break
            baos.write(buf, 0, read)
            remaining -= read
        }
        if (remaining == 0 && input.read() >= 0) {
            hasMore = true
        }
    }
    val rawBytes = baos.toByteArray()
    val validLen = trimTrailingIncompleteUtf8(rawBytes)
    val decoder = Charsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPLACE)
        .onUnmappableCharacter(CodingErrorAction.REPLACE)
    var decoded = decoder.decode(ByteBuffer.wrap(rawBytes, 0, validLen)).toString()
    val truncated = hasMore || totalBytes > safeMax.toLong()
    if (truncated && trimIncompleteLastLine) {
        val lastNl = decoded.lastIndexOf('\n')
        if (lastNl > 0) {
            decoded = decoded.substring(0, lastNl)
        }
    }
    return BoundedTextRead(text = decoded, truncated = truncated, totalBytes = totalBytes)
}

internal fun trimTrailingIncompleteUtf8(bytes: ByteArray, limit: Int = bytes.size): Int {
    val cappedLimit = limit.coerceIn(0, bytes.size)
    if (cappedLimit == 0) return 0
    var end = cappedLimit
    var continuationCount = 0
    while (end > 0 && continuationCount < 4) {
        val b = bytes[end - 1].toInt() and 0xFF
        if ((b and 0xC0) == 0x80) {
            continuationCount++
            end--
        } else if (b >= 0xC0) {
            val expectedSeqLen = when {
                (b and 0xE0) == 0xC0 -> 2
                (b and 0xF0) == 0xE0 -> 3
                (b and 0xF8) == 0xF0 -> 4
                else -> 1
            }
            val actualSeqLen = 1 + continuationCount
            return if (actualSeqLen < expectedSeqLen) end - 1 else cappedLimit
        } else {
            return cappedLimit
        }
    }
    return cappedLimit
}

/**
 * Cleanroom bounded OOXML text extractor for `.docx`, `.xlsx`, and `.pptx` files using [ZipFile]
 * and [XmlPullParser] so local/cached Office attachments preview cleanly even offline.
 */
internal fun extractOfficePreviewText(
    file: File,
    extension: String,
    maxChars: Int = MAX_OFFICE_PREVIEW_CHARS
): BoundedTextRead? {
    val ext = extension.lowercase(Locale.US).trimStart('.')
    if (ext !in setOf("docx", "xlsx", "pptx")) return null
    val totalBytes = runCatching { file.length() }.getOrDefault(0L)
    return runCatching {
        ZipFile(file).use { zip ->
            when (ext) {
                "docx" -> extractDocxPreviewFromZip(zip, totalBytes, maxChars)
                "xlsx" -> extractXlsxPreviewFromZip(zip, totalBytes, maxChars)
                "pptx" -> extractPptxPreviewFromZip(zip, totalBytes, maxChars)
                else -> null
            }
        }
    }.getOrNull()
}

private fun readBoundedZipEntryBytes(zip: ZipFile, entry: java.util.zip.ZipEntry, maxBytes: Int = MAX_OFFICE_XML_ENTRY_BYTES): ByteArray? {
    if (entry.isDirectory) return null
    val declared = entry.size
    if (declared > maxBytes.toLong() * 2L) return null
    zip.getInputStream(entry).use { input ->
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0
        while (total < maxBytes) {
            val r = input.read(buf, 0, minOf(buf.size, maxBytes - total))
            if (r <= 0) break
            out.write(buf, 0, r)
            total += r
        }
        return out.toByteArray()
    }
}

private fun newSafeXmlPullParser(xmlBytes: ByteArray): XmlPullParser {
    val factory = XmlPullParserFactory.newInstance().apply {
        isNamespaceAware = false
        runCatching { setFeature("http://xml.org/sax/features/external-general-entities", false) }
        runCatching { setFeature("http://xml.org/sax/features/external-parameter-entities", false) }
    }
    return factory.newPullParser().apply {
        setInput(InputStreamReader(ByteArrayInputStream(xmlBytes), Charsets.UTF_8))
    }
}

private fun extractXmlParagraphRuns(
    xmlBytes: ByteArray,
    paragraphTag: String,
    textTag: String,
    tabTag: String?,
    breakTag: String?,
    maxChars: Int,
    out: StringBuilder
): Boolean {
    val parser = newSafeXmlPullParser(xmlBytes)
    var inParagraph = false
    var inText = false
    val line = StringBuilder()
    var truncated = false
    var event = parser.eventType
    while (event != XmlPullParser.END_DOCUMENT) {
        when (event) {
            XmlPullParser.START_TAG -> {
                val name = parser.name
                when (name) {
                    paragraphTag -> {
                        inParagraph = true
                        line.setLength(0)
                    }
                    textTag -> inText = true
                    tabTag -> if (inParagraph) line.append('\t')
                    breakTag -> if (inParagraph) line.append('\n')
                }
            }
            XmlPullParser.TEXT -> {
                if (inText) {
                    line.append(parser.text.orEmpty())
                }
            }
            XmlPullParser.END_TAG -> {
                when (parser.name) {
                    textTag -> inText = false
                    paragraphTag -> {
                        inParagraph = false
                        val trimmed = line.toString().trim()
                        if (trimmed.isNotEmpty()) {
                            if (out.isNotEmpty()) out.append('\n')
                            if (out.length + trimmed.length > maxChars) {
                                val remaining = (maxChars - out.length).coerceAtLeast(0)
                                if (remaining > 0) out.append(trimmed, 0, remaining)
                                truncated = true
                                break
                            }
                            out.append(trimmed)
                        }
                    }
                }
            }
        }
        if (truncated) break
        event = parser.next()
    }
    return truncated
}

private fun extractDocxPreviewFromZip(zip: ZipFile, totalBytes: Long, maxChars: Int): BoundedTextRead? {
    val parts = zip.entries().asSequence()
        .filter { !it.isDirectory && Regex("^word/(document|header\\d+|footer\\d+|footnotes|endnotes|comments)\\.xml$", RegexOption.IGNORE_CASE).matches(it.name) }
        .sortedWith { a, b ->
            when {
                a.name.equals("word/document.xml", ignoreCase = true) -> -1
                b.name.equals("word/document.xml", ignoreCase = true) -> 1
                else -> a.name.compareTo(b.name)
            }
        }
        .toList()
    if (parts.isEmpty()) return null
    val sb = StringBuilder()
    var truncated = false
    for (part in parts) {
        if (sb.length >= maxChars) {
            truncated = true
            break
        }
        val bytes = readBoundedZipEntryBytes(zip, part) ?: continue
        if (sb.isNotEmpty()) sb.append("\n\n")
        if (extractXmlParagraphRuns(bytes, "w:p", "w:t", "w:tab", "w:br", maxChars, sb)) {
            truncated = true
            break
        }
    }
    val text = sb.toString().trim()
    if (text.isEmpty()) return null
    return BoundedTextRead(text = text, truncated = truncated, totalBytes = totalBytes)
}

private fun extractXlsxSharedStrings(zip: ZipFile): List<String> {
    val sstEntry = zip.getEntry("xl/sharedStrings.xml") ?: return emptyList()
    val bytes = readBoundedZipEntryBytes(zip, sstEntry) ?: return emptyList()
    val parser = newSafeXmlPullParser(bytes)
    val result = mutableListOf<String>()
    val current = StringBuilder()
    var inSi = false
    var inT = false
    var event = parser.eventType
    while (event != XmlPullParser.END_DOCUMENT && result.size < 50_000) {
        when (event) {
            XmlPullParser.START_TAG -> when (parser.name) {
                "si" -> {
                    inSi = true
                    current.setLength(0)
                }
                "t" -> if (inSi) inT = true
            }
            XmlPullParser.TEXT -> if (inT) current.append(parser.text.orEmpty())
            XmlPullParser.END_TAG -> when (parser.name) {
                "t" -> inT = false
                "si" -> {
                    inSi = false
                    result.add(current.toString())
                }
            }
        }
        event = parser.next()
    }
    return result
}

private fun extractXlsxPreviewFromZip(zip: ZipFile, totalBytes: Long, maxChars: Int): BoundedTextRead? {
    val sharedStrings = extractXlsxSharedStrings(zip)
    val sheetNumberRegex = Regex("sheet(\\d+)\\.xml$", RegexOption.IGNORE_CASE)
    val sheets = zip.entries().asSequence()
        .filter { !it.isDirectory && Regex("^xl/worksheets/sheet\\d+\\.xml$", RegexOption.IGNORE_CASE).matches(it.name) }
        .sortedBy { sheetNumberRegex.find(it.name)?.groupValues?.getOrNull(1)?.toIntOrNull() ?: Int.MAX_VALUE }
        .toList()
    if (sheets.isEmpty()) return null
    val sb = StringBuilder()
    var truncated = false
    for (sheet in sheets) {
        if (sb.length >= maxChars) {
            truncated = true
            break
        }
        val bytes = readBoundedZipEntryBytes(zip, sheet) ?: continue
        val sheetName = sheet.name.substringAfterLast('/').substringBeforeLast('.')
        val sheetLines = StringBuilder("# $sheetName")
        var hasData = false
        val parser = newSafeXmlPullParser(bytes)
        val rowCells = mutableListOf<String>()
        var cellType: String? = null
        val cellVal = StringBuilder()
        var inRow = false
        var inCell = false
        var inVal = false
        var inText = false
        var event = parser.eventType
        while (event != XmlPullParser.END_DOCUMENT) {
            when (event) {
                XmlPullParser.START_TAG -> when (parser.name) {
                    "row" -> {
                        inRow = true
                        rowCells.clear()
                    }
                    "c" -> if (inRow) {
                        inCell = true
                        cellType = parser.getAttributeValue(null, "t")
                        cellVal.setLength(0)
                    }
                    "v" -> if (inCell) inVal = true
                    "t" -> if (inCell && cellType == "inlineStr") inText = true
                }
                XmlPullParser.TEXT -> if (inVal || inText) cellVal.append(parser.text.orEmpty())
                XmlPullParser.END_TAG -> when (parser.name) {
                    "v" -> inVal = false
                    "t" -> inText = false
                    "c" -> if (inCell) {
                        inCell = false
                        val raw = cellVal.toString()
                        val resolved = if (cellType == "s") {
                            val idx = raw.trim().toIntOrNull()
                            if (idx != null && idx in sharedStrings.indices) sharedStrings[idx] else raw
                        } else raw
                        rowCells.add(resolved)
                    }
                    "row" -> if (inRow) {
                        inRow = false
                        if (rowCells.any { it.isNotEmpty() }) {
                            hasData = true
                            val line = rowCells.joinToString("\t")
                            if (sb.length + sheetLines.length + line.length + 1 > maxChars) {
                                truncated = true
                                break
                            }
                            sheetLines.append('\n').append(line)
                        }
                    }
                }
            }
            if (truncated) break
            event = parser.next()
        }
        if (hasData) {
            if (sb.isNotEmpty()) sb.append("\n\n")
            sb.append(sheetLines)
        }
        if (truncated) break
    }
    val text = sb.toString().trim()
    if (text.isEmpty()) return null
    return BoundedTextRead(text = text, truncated = truncated, totalBytes = totalBytes)
}

private fun extractPptxPreviewFromZip(zip: ZipFile, totalBytes: Long, maxChars: Int): BoundedTextRead? {
    val slideNumRegex = Regex("slide(\\d+)\\.xml$", RegexOption.IGNORE_CASE)
    val slides = zip.entries().asSequence()
        .filter { !it.isDirectory && Regex("^ppt/slides/slide\\d+\\.xml$", RegexOption.IGNORE_CASE).matches(it.name) }
        .sortedBy { slideNumRegex.find(it.name)?.groupValues?.getOrNull(1)?.toIntOrNull() ?: Int.MAX_VALUE }
        .toList()
    if (slides.isEmpty()) return null
    val sb = StringBuilder()
    var truncated = false
    for ((idx, slide) in slides.withIndex()) {
        if (sb.length >= maxChars) {
            truncated = true
            break
        }
        val bytes = readBoundedZipEntryBytes(zip, slide) ?: continue
        val slideText = StringBuilder()
        val slideTrunc = extractXmlParagraphRuns(bytes, "a:p", "a:t", null, "a:br", maxChars - sb.length, slideText)
        if (slideText.isNotEmpty()) {
            if (sb.isNotEmpty()) sb.append("\n\n")
            sb.append("## Slide ${idx + 1}\n").append(slideText)
        }
        if (slideTrunc) {
            truncated = true
            break
        }
    }
    val text = sb.toString().trim()
    if (text.isEmpty()) return null
    return BoundedTextRead(text = text, truncated = truncated, totalBytes = totalBytes)
}

internal fun buildPreviewCacheFileName(
    hostKey: String,
    remotePath: String,
    sizeBytes: Long?,
    updatedAt: String?,
    fileName: String
): String {
    val safeName = fileName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "attachment.bin" }
    val normalizedHost = hostKey.trim().lowercase(Locale.US).trimEnd('/')
    val rawKey = "$normalizedHost|$remotePath|${sizeBytes ?: -1L}|${updatedAt.orEmpty()}"
    val hash = MediaDiskCache.sha256Hex(rawKey).take(32)
    return "preview_${hash}_$safeName"
}

/**
 * Enforces bounded TTL and LRU eviction on `preview_*`, `viewer_*` (`viewer_http_*`,
 * `viewer_chunk_*`, `viewer_*`), and `voice_live_*` files in [cacheDir] so cached downloads
 * and voice playback chunks cannot grow unbounded.
 */
internal fun prunePreviewAndViewerCache(
    cacheDir: File,
    maxBytes: Long = PREVIEW_CACHE_MAX_BYTES,
    lowWaterBytes: Long = PREVIEW_CACHE_LOW_WATER_BYTES,
    maxAgeMs: Long = PREVIEW_CACHE_MAX_AGE_MS,
    nowMs: Long = System.currentTimeMillis()
): Int {
    if (!cacheDir.exists() || !cacheDir.isDirectory) return 0
    val candidates = cacheDir.listFiles()?.filter { f ->
        f.isFile && (
            f.name.startsWith("preview_") ||
                f.name.startsWith("viewer_http_") ||
                f.name.startsWith("viewer_chunk_") ||
                f.name.startsWith("viewer_") ||
                f.name.startsWith("voice_live_")
            )
    }.orEmpty()
    if (candidates.isEmpty()) return 0

    var deletedCount = 0
    val active = mutableListOf<File>()
    for (f in candidates) {
        val ageMs = nowMs - f.lastModified()
        val isTemp = f.name.endsWith(".tmp") || f.name.endsWith(".part") || f.name.contains("_.tmp")
        if (isTemp) {
            if (ageMs > PREVIEW_TMP_MAX_AGE_MS && runCatching { f.delete() }.getOrDefault(false)) {
                deletedCount++
            }
            continue
        }
        if (ageMs > maxAgeMs) {
            if (runCatching { f.delete() }.getOrDefault(false)) {
                deletedCount++
            }
        } else {
            active.add(f)
        }
    }

    var totalBytes = active.sumOf { it.length() }
    if (totalBytes > maxBytes) {
        val targetBytes = lowWaterBytes.coerceAtMost(maxBytes)
        val lruOrder = active.sortedBy { it.lastModified() }
        for (f in lruOrder) {
            if (totalBytes <= targetBytes) break
            val len = f.length()
            if (runCatching { f.delete() }.getOrDefault(false)) {
                totalBytes -= len
                deletedCount++
            }
        }
    }
    return deletedCount
}

/**
 * Deletes all cached `preview_*`, `viewer_*`, and temporary media files in [cacheDir] on
 * account switch, unpair, or sign-out so no host-cached previews survive across sessions.
 */
internal fun clearPreviewAndViewerCacheFiles(cacheDir: File): Int {
    if (!cacheDir.exists() || !cacheDir.isDirectory) return 0
    val candidates = cacheDir.listFiles()?.filter { f ->
        f.isFile && (
            f.name.startsWith("preview_") ||
                f.name.startsWith("viewer_") ||
                f.name.startsWith("voice_live_") ||
                f.name.startsWith("video_poster_") ||
                f.name.startsWith("video_src_") ||
                f.name.startsWith("media_") ||
                f.name.startsWith("tts_")
            )
    }.orEmpty()
    var deleted = 0
    for (f in candidates) {
        if (runCatching { f.delete() }.getOrDefault(false)) {
            deleted++
        }
    }
    return deleted
}

@Composable
private fun TruncatedPreviewBanner(
    shownBytes: Long,
    totalBytes: Long,
    onOpenExternal: () -> Unit
) {
    val colors = RokBotPalette
    Surface(
        color = colors.bgSurface2,
        modifier = Modifier.fillMaxWidth()
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Text(
                text = tr(
                    "文件较大，仅预览前 ${formatFilePreviewBytes(shownBytes)}（共 ${formatFilePreviewBytes(totalBytes)}）",
                    "Large file — showing first ${formatFilePreviewBytes(shownBytes)} of ${formatFilePreviewBytes(totalBytes)}"
                ),
                color = colors.textSecondary,
                fontSize = 12.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(end = 8.dp)
            )
            TextButton(
                onClick = onOpenExternal,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp)
            ) {
                Text(tr("用其他应用打开", "Open externally"), color = colors.blueAccent, fontSize = 12.sp)
            }
        }
    }
}

@Composable
private fun OfficeDocumentPreviewer(
    ref: AttachmentRef,
    extractedText: String?,
    truncated: Boolean,
    fileSize: Long,
    canOpenExternal: Boolean,
    onOpenExternal: () -> Unit,
    onShare: () -> Unit
) {
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val haptics = rememberRokBotHaptics()
    val ext = ref.resolvedName.substringAfterLast('.', "").uppercase(Locale.US).ifBlank { "OFFICE" }
    val sizeStr = fileSize.takeIf { it > 0L }?.let(::formatFilePreviewBytes)

    if (extractedText.isNullOrBlank()) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(28.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center
        ) {
            FileKindIcon(fileName = ref.resolvedName, mimeType = ref.resolvedMime, size = 72.dp)
            Spacer(Modifier.height(16.dp))
            Text(
                text = ref.resolvedName,
                color = colors.textPrimary,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.MiddleEllipsis
            )
            Spacer(Modifier.height(6.dp))
            Text(
                text = listOfNotNull(ext, sizeStr).joinToString(" · "),
                color = colors.textMuted,
                fontSize = 13.sp
            )
            Spacer(Modifier.height(12.dp))
            Text(
                text = tr("未能提取文本摘要，可使用其他应用查看完整排版", "Text preview unavailable; open in another app for full layout"),
                color = colors.textSecondary,
                fontSize = 13.5.sp
            )
            if (canOpenExternal) {
                Spacer(Modifier.height(22.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedButton(
                        onClick = {
                            haptics.tick()
                            onShare()
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill)
                    ) {
                        Icon(Icons.Rounded.Share, contentDescription = null, modifier = Modifier.size(17.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(tr("分享", "Share"))
                    }
                    Button(
                        onClick = {
                            haptics.tick()
                            onOpenExternal()
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
                    ) {
                        Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, modifier = Modifier.size(17.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(tr("用其他应用打开", "Open externally"))
                    }
                }
            }
        }
        return
    }

    Column(modifier = Modifier.fillMaxSize().background(sand.paper)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.bgSurface2)
                .padding(horizontal = 14.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Text(
                text = listOfNotNull(
                    ext,
                    sizeStr,
                    if (truncated) tr("已截断", "Truncated") else null
                ).joinToString(" · "),
                color = colors.textSecondary,
                fontSize = 12.sp,
                modifier = Modifier.weight(1f)
            )
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(
                    onClick = {
                        haptics.tick()
                        copyToClipboard(context, extractedText)
                        Toast.makeText(context, if (isZh) "已复制文本" else "Copied text", Toast.LENGTH_SHORT).show()
                    }
                ) {
                    Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(15.dp), tint = colors.blueAccent)
                    Spacer(Modifier.width(4.dp))
                    Text(tr("复制", "Copy"), color = colors.blueAccent, fontSize = 12.5.sp)
                }
                if (canOpenExternal) {
                    TextButton(
                        onClick = {
                            haptics.tick()
                            onOpenExternal()
                        }
                    ) {
                        Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, modifier = Modifier.size(15.dp), tint = colors.blueAccent)
                        Spacer(Modifier.width(4.dp))
                        Text(tr("打开", "Open"), color = colors.blueAccent, fontSize = 12.5.sp)
                    }
                }
            }
        }
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 14.dp)
        ) {
            SelectionContainer {
                Text(
                    text = extractedText,
                    color = colors.textPrimary,
                    fontSize = 14.sp,
                    lineHeight = 21.sp,
                    fontFamily = if (ext == "XLSX") FontFamily.Monospace else FontFamily.Default
                )
            }
        }
    }
}

@Composable
private fun UnsupportedBinaryPreviewer(
    ref: AttachmentRef,
    fileSize: Long,
    onOpenExternal: () -> Unit,
    onShare: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val ext = ref.resolvedName.substringAfterLast('.', "").uppercase(Locale.US).ifBlank { "FILE" }
    val sizeStr = fileSize.takeIf { it > 0L }?.let(::formatFilePreviewBytes)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        FileKindIcon(fileName = ref.resolvedName, mimeType = ref.resolvedMime, size = 72.dp)
        Spacer(Modifier.height(16.dp))
        Text(
            text = ref.resolvedName,
            color = colors.textPrimary,
            fontSize = 17.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 2,
            overflow = TextOverflow.MiddleEllipsis
        )
        Spacer(Modifier.height(6.dp))
        Text(
            text = listOfNotNull(ext, sizeStr).joinToString(" · "),
            color = colors.textMuted,
            fontSize = 13.sp
        )
        Spacer(Modifier.height(12.dp))
        Text(
            text = tr("暂不支持应用内预览此文件类型", "In-app preview is not available for this file type"),
            color = colors.textSecondary,
            fontSize = 13.5.sp
        )
        Spacer(Modifier.height(22.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            OutlinedButton(
                onClick = {
                    haptics.tick()
                    onShare()
                },
                shape = RoundedCornerShape(RokBotRadius.pill)
            ) {
                Icon(Icons.Rounded.Share, contentDescription = null, modifier = Modifier.size(17.dp))
                Spacer(Modifier.width(6.dp))
                Text(tr("分享", "Share"))
            }
            Button(
                onClick = {
                    haptics.tick()
                    onOpenExternal()
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
            ) {
                Icon(Icons.Rounded.OpenInNew, contentDescription = null, modifier = Modifier.size(17.dp))
                Spacer(Modifier.width(6.dp))
                Text(tr("用其他应用打开", "Open externally"))
            }
        }
    }
}

internal fun resolveLocalDeviceFile(path: String): File? {
    val trimmed = path.trim()
    if (
        trimmed.isBlank() ||
        trimmed.startsWith("content://", ignoreCase = true) ||
        trimmed.startsWith("http://", ignoreCase = true) ||
        trimmed.startsWith("https://", ignoreCase = true)
    ) {
        return null
    }
    val candidatePath = stripFileSchemePath(trimmed)
    if (candidatePath.isBlank()) return null
    return runCatching {
        val f = File(candidatePath)
        f.takeIf { it.exists() && it.isFile && it.canRead() }
    }.getOrNull()
}

internal fun isExplicitLocalDraftOrPreviewCacheFile(context: android.content.Context, file: File): Boolean {
    val cacheCanon = runCatching { context.cacheDir.canonicalFile }.getOrNull() ?: return false
    val fileCanon = runCatching { file.canonicalFile }.getOrNull() ?: return false
    val parent = fileCanon.parentFile ?: return false
    if (parent == cacheCanon) {
        val name = fileCanon.name
        return name.startsWith("preview_") ||
            name.startsWith("rokbot_markup_") ||
            name.startsWith("viewer_") ||
            name.startsWith("media_") ||
            name.startsWith("video_src_") ||
            name.startsWith("tts_") ||
            name.startsWith("voice_")
    }
    val allowedSubdirs = setOf("shared_media", "shared_images", "att_img_cache", "camera_avatars")
    return parent.parentFile == cacheCanon && parent.name in allowedSubdirs
}

internal fun buildPreviewAttachmentDownloadClient(
    context: android.content.Context,
    candidateUrl: String,
    hasAuthHeaders: Boolean,
    baseClient: okhttp3.OkHttpClient = previewHttpClient
): okhttp3.OkHttpClient = dev.rokbot.app.CoilImageAuthPolicy.buildOriginScopedClient(
    baseClient = baseClient,
    allowedOrigins = dev.rokbot.app.CoilImageAuthPolicy.pairedAllowedOrigins(
        context,
        candidateUrl.takeIf { hasAuthHeaders }
    ),
    isKnownTailcatLoopback = { dev.rokbot.app.CoilImageAuthPolicy.isKnownTailcatLoopback(context, it) },
    blockHttpsDowngradeRedirect = true
)

internal const val MAX_PREVIEW_DOWNLOAD_BYTES = dev.rokbot.app.ui.plugins.WebViewDownloadHelper.MAX_DOWNLOAD_BYTES

internal suspend fun downloadAttachmentToCacheWithProgress(
    context: android.content.Context,
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository,
    onProgress: (downloadedBytes: Long, totalBytes: Long) -> Unit,
    maxBytes: Long = MAX_PREVIEW_DOWNLOAD_BYTES
): File? {
    val hostKey = runCatching { repository.api.currentHostStorageKey() }.getOrDefault("default")
    val p = ref.resolvedPath?.takeIf { it.isNotBlank() } ?: return null
    if (p.startsWith("content://", ignoreCase = true)) {
        val uri = runCatching { validateExternalAttachmentUri(context, Uri.parse(p)) }.getOrNull() ?: return null
        val cacheName = buildPreviewCacheFileName(hostKey, p, ref.resolvedSizeBytes, null, ref.resolvedName)
        val dest = File(context.cacheDir, cacheName)
        val tmp = File(context.cacheDir, "${cacheName}_.tmp")
        val copied = runCatching {
            var total = 0L
            val buf = ByteArray(64 * 1024)
            val opened = context.contentResolver.openInputStream(uri)?.use { input ->
                FileOutputStream(tmp).use { out ->
                    while (true) {
                        val r = input.read(buf)
                        if (r < 0) break
                        if (r == 0) continue
                        total += r
                        if (total > maxBytes) {
                            throw IllegalStateException("Attachment exceeds download size limit")
                        }
                        out.write(buf, 0, r)
                        onProgress(total, ref.resolvedSizeBytes ?: -1L)
                    }
                    out.flush()
                }
                true
            } ?: false
            if (!opened || tmp.length() <= 0L) {
                tmp.delete()
                false
            } else if (!tmp.renameTo(dest)) {
                tmp.copyTo(dest, overwrite = true)
                tmp.delete()
                true
            } else {
                true
            }
        }.getOrElse {
            runCatching { tmp.delete() }
            runCatching { dest.delete() }
            false
        }
        if (copied && dest.exists() && dest.length() > 0L) {
            runCatching { dest.setLastModified(System.currentTimeMillis()) }
            prunePreviewAndViewerCache(context.cacheDir)
            return dest
        }
        return null
    }
    val localCandidate = resolveLocalDeviceFile(p)
    if (localCandidate != null) {
        val fileUri = Uri.fromFile(localCandidate)
        if (isSafeExternalAttachmentUri(context, fileUri) ||
            isExplicitLocalDraftOrPreviewCacheFile(context, localCandidate)
        ) {
            return localCandidate
        }
        return null
    }
    if (p.startsWith("file:", ignoreCase = true)) {
        val parsedUri = runCatching { Uri.parse(p) }.getOrNull() ?: return null
        if (!isSafeExternalAttachmentUri(context, parsedUri)) {
            return null
        }
    }

    val remotePath = stripFileSchemePath(p)
    if (remotePath.isNotBlank() && !isSafeExternalAttachmentUri(context, Uri.fromFile(File(remotePath)))) {
        return null
    }
    val cacheName = buildPreviewCacheFileName(hostKey, remotePath, ref.resolvedSizeBytes, null, ref.resolvedName)
    val cached = File(context.cacheDir, cacheName)
    if (cached.exists() && cached.length() > 0L) {
        val now = System.currentTimeMillis()
        if (now - cached.lastModified() > 60_000L) {
            runCatching { cached.setLastModified(now) }
        }
        return cached
    }

    val spec = runCatching { repository.api.attachmentStreamSpec(agentId, remotePath, download = true) }.getOrNull()
    if (spec != null) {
        val candidateUrls = listOfNotNull(spec.url, spec.fallbackUrl)
        for ((idx, candidateUrl) in candidateUrls.withIndex()) {
            val reqBuilder = Request.Builder().url(candidateUrl).get()
            spec.headers.forEach { (k, v) -> reqBuilder.header(k, v) }
            val callClient = buildPreviewAttachmentDownloadClient(
                context = context,
                candidateUrl = candidateUrl,
                hasAuthHeaders = spec.headers.isNotEmpty()
            )
            val tmp = File(context.cacheDir, "${cacheName}_.tmp")
            val ok = runCatching {
                callClient.newCall(reqBuilder.build()).execute().use { resp ->
                    if (!resp.isSuccessful) return@use false
                    val body = resp.body ?: return@use false
                    val tot = body.contentLength()
                    if (tot > maxBytes) return@use false
                    var dl = 0L
                    val buf = ByteArray(64 * 1024)
                    body.byteStream().use { input ->
                        FileOutputStream(tmp).use { out ->
                            while (true) {
                                val r = input.read(buf)
                                if (r < 0) break
                                if (r == 0) continue
                                dl += r
                                if (dl > maxBytes) {
                                    throw IllegalStateException("Attachment exceeds download size limit")
                                }
                                out.write(buf, 0, r)
                                onProgress(dl, tot)
                            }
                        }
                    }
                    if (tmp.length() > 0L) {
                        if (!tmp.renameTo(cached)) {
                            tmp.copyTo(cached, overwrite = true)
                            tmp.delete()
                        }
                        runCatching { cached.setLastModified(System.currentTimeMillis()) }
                        prunePreviewAndViewerCache(context.cacheDir)
                        true
                    } else {
                        tmp.delete()
                        false
                    }
                }
            }.getOrElse {
                runCatching { tmp.delete() }
                false
            }
            if (ok && cached.exists()) return cached
            if (idx == 0 && spec.fallbackUrl != null) {
                repository.api.invalidateDirectTransferReachability(spec.url)
                dev.rokbot.nativeapp.TailcatManager.get().markDirectFallbackUnhealthy(20_000L)
            }
        }
    }

    val chunkMime = runCatching {
        repository.api.downloadAttachmentChunksToFile(agentId, p, cached, onProgress)
    }.getOrNull()
    if (chunkMime != null && cached.exists()) {
        runCatching { cached.setLastModified(System.currentTimeMillis()) }
        prunePreviewAndViewerCache(context.cacheDir)
        return cached
    }

    return runCatching {
        val (bytes, _) = repository.api.readAttachmentBytes(agentId, p)
        cached.writeBytes(bytes)
        runCatching { cached.setLastModified(System.currentTimeMillis()) }
        prunePreviewAndViewerCache(context.cacheDir)
        onProgress(bytes.size.toLong(), bytes.size.toLong())
        cached
    }.getOrNull()
}

private fun formatFilePreviewBytes(bytes: Long): String {
    if (bytes < 1024L) return "$bytes B"
    val kb = bytes / 1024.0
    if (kb < 1024.0) return String.format(Locale.US, "%.1f KB", kb)
    val mb = kb / 1024.0
    return String.format(Locale.US, "%.1f MB", mb)
}
