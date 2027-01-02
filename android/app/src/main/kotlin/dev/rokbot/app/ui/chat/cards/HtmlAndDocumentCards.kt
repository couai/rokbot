package dev.rokbot.app.ui.chat.cards

import android.annotation.SuppressLint
import android.webkit.WebView
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import coil3.compose.AsyncImage
import coil3.network.NetworkHeaders
import coil3.network.httpHeaders
import coil3.request.ImageRequest
import dev.rokbot.nativeapp.Storage
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.chat.FilePreviewSheet
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import java.net.URLEncoder
import java.util.Locale

internal fun buildCardAttachmentStreamUrl(
    gatewayUrl: String,
    agentId: String,
    path: String,
    maxWidth: Int = 720,
): String {
    val base = gatewayUrl.trimEnd('/')
    val qAgent = URLEncoder.encode(agentId, "UTF-8")
    val qPath = URLEncoder.encode(path, "UTF-8")
    return "$base/local/attachments/stream?agentId=$qAgent&path=$qPath&w=$maxWidth"
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
internal fun SandboxedHtmlModalDialog(
    title: String,
    html: String,
    isDark: Boolean,
    onDismiss: () -> Unit,
) {
    val colors = RokBotPalette
    val sandboxedHtml = remember(html, isDark) { wrapMcpAppSandboxedHtml(html, isDark) }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Surface(
            shape = RoundedCornerShape(20.dp),
            color = colors.bgCard,
            modifier = Modifier
                .fillMaxWidth(0.95f)
                .fillMaxHeight(0.82f)
        ) {
            Column(modifier = Modifier.fillMaxSize()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 10.dp)
                ) {
                    Text(
                        text = title,
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    IconButton(onClick = onDismiss) {
                        Icon(Icons.Rounded.Close, contentDescription = null, tint = colors.textSecondary)
                    }
                }
                AndroidView(
                    factory = { ctx ->
                        WebView(ctx).apply {
                            configureSandboxedMcpWebView(this)
                            loadDataWithBaseURL(
                                MCP_APP_SANDBOX_BASE_URL,
                                sandboxedHtml,
                                "text/html",
                                "utf-8",
                                null
                            )
                        }
                    },
                    onRelease = { wv ->
                        wv.stopLoading()
                        wv.destroy()
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f)
                )
            }
        }
    }
}

@Composable
internal fun OasisSnapshotPreviewBox(
    title: String,
    snapshotUrl: String?,
    needsAuth: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val imageModel = remember(snapshotUrl, needsAuth, context) {
        if (snapshotUrl.isNullOrBlank()) null
        else if (!needsAuth) snapshotUrl
        else {
            val token = Storage.getToken(context).orEmpty()
            val headers = NetworkHeaders.Builder().apply {
                if (token.isNotBlank()) set("Authorization", "Bearer $token")
            }.build()
            ImageRequest.Builder(context)
                .data(snapshotUrl)
                .httpHeaders(headers)
                .build()
        }
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 120.dp, max = 240.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(colors.bgSurface2)
            .clickable(onClick = onClick)
    ) {
        if (imageModel != null) {
            AsyncImage(
                model = imageModel,
                contentDescription = title,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxWidth().height(180.dp)
            )
        } else {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 28.dp)
            ) {
                Icon(Icons.Rounded.Code, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(22.dp))
                Text(
                    text = tr("点击打开交互卡片", "Tap to open interactive card"),
                    color = colors.textSecondary,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium
                )
            }
        }
        Surface(
            shape = RoundedCornerShape(999.dp),
            color = Color.Black.copy(alpha = 0.72f),
            modifier = Modifier
                .align(Alignment.BottomEnd)
                .padding(8.dp)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp)
            ) {
                Icon(Icons.Rounded.PlayArrow, contentDescription = null, tint = Color.White, modifier = Modifier.size(13.dp))
                Text(tr("点击交互", "Interactive"), color = Color.White, fontSize = 10.5.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

/**
 * Snapshot-backed HTML card: NEVER inflates inline WebView inside LazyColumn.
 */
@Composable
fun HtmlCard(
    item: NormalizedChatItem.RichCard,
    agentId: String? = null,
    gatewayUrl: String? = null,
    modifier: Modifier = Modifier,
) {
    val colors = RokBotPalette
    val data = item.data
    val heading = data.str("title") ?: item.title ?: tr("HTML 卡片", "HTML Card")
    val subtitle = data.str("subtitle") ?: item.subtitle ?: item.summary
    val html = data.str("html").orEmpty()
    val snapshotEngine = data.str("snapshotEngine")
    val previewImagePath = data.str("previewImagePath")
    val previewImageUrl = data.str("previewImageUrl")
    val snapshotUrl = remember(previewImagePath, previewImageUrl, agentId, gatewayUrl) {
        if (!previewImagePath.isNullOrBlank() && !agentId.isNullOrBlank() && !gatewayUrl.isNullOrBlank()) {
            buildCardAttachmentStreamUrl(gatewayUrl, agentId, previewImagePath, maxWidth = 720)
        } else {
            previewImageUrl
        }
    }
    val needsAuth = !previewImagePath.isNullOrBlank() && !agentId.isNullOrBlank() && !gatewayUrl.isNullOrBlank()
    var showModal by remember { mutableStateOf(false) }

    RichCardShell(modifier = modifier) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(Icons.Rounded.Code, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(19.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(heading, color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (!subtitle.isNullOrBlank()) {
                    Text(subtitle, color = colors.textMuted, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            StatusPill(
                label = if (snapshotEngine == "oasis") "Oasis" else "HTML",
                color = colors.blueAccent
            )
        }

        if (html.isNotBlank()) {
            OasisSnapshotPreviewBox(
                title = heading,
                snapshotUrl = snapshotUrl,
                needsAuth = needsAuth,
                onClick = { showModal = true }
            )
        }
    }

    if (showModal && html.isNotBlank()) {
        SandboxedHtmlModalDialog(
            title = heading,
            html = html,
            isDark = colors.isDark,
            onDismiss = { showModal = false }
        )
    }
}

private fun formatCardBytes(bytes: Long?): String {
    if (bytes == null || bytes <= 0L) return ""
    if (bytes < 1024L) return "$bytes B"
    if (bytes < 1024L * 1024L) return String.format(Locale.US, "%.1f KB", bytes / 1024.0)
    return String.format(Locale.US, "%.1f MB", bytes / 1048576.0)
}

@Composable
fun DocumentCard(
    item: NormalizedChatItem.RichCard,
    agentId: String? = null,
    repository: ChatRepository? = null,
    onOpenDocument: ((path: String, fileName: String, mimeType: String) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = RokBotPalette
    val data = item.data
    val fileName = data.str("fileName") ?: item.title ?: "document.pdf"
    val heading = item.title ?: fileName
    val path = data.str("path").orEmpty()
    val mimeType = data.str("mimeType") ?: "application/pdf"
    val pageCount = data.int("pageCount")
    val sizeBytes = data.num("sizeBytes")?.toLong()
    val engine = data.str("engine")
    val excerpt = data.str("excerpt") ?: item.summary
    val highlights = data.strList("highlights").take(4)
    val meta = listOfNotNull(
        pageCount?.takeIf { it > 0 }?.let { "$it ${tr("页", "pages")}" },
        formatCardBytes(sizeBytes).takeIf { it.isNotBlank() },
        data.str("pageSize"),
        data.str("preset"),
    ).joinToString(" · ")

    var showLocalPreview by remember { mutableStateOf(false) }

    RichCardShell(modifier = modifier) {
        Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = Color(0xFFEF4444).copy(alpha = 0.12f),
                modifier = Modifier.size(width = 40.dp, height = 46.dp)
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center
                ) {
                    Icon(Icons.Rounded.PictureAsPdf, contentDescription = null, tint = Color(0xFFEF4444), modifier = Modifier.size(18.dp))
                    Text("PDF", color = Color(0xFFEF4444), fontSize = 8.sp, fontWeight = FontWeight.Bold)
                }
            }
            Column(modifier = Modifier.weight(1f)) {
                Text(heading, color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(
                    text = meta.ifBlank { item.subtitle ?: fileName },
                    color = colors.textMuted,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            StatusPill(
                label = when (engine) {
                    "vmprint" -> "VMPrint"
                    "oasis" -> "Oasis"
                    else -> "PDF"
                },
                color = colors.textSecondary
            )
        }

        if (!excerpt.isNullOrBlank() || highlights.isNotEmpty()) {
            Surface(
                shape = RoundedCornerShape(11.dp),
                color = colors.bgSurface2,
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    if (!excerpt.isNullOrBlank()) {
                        Text(excerpt, color = colors.textSecondary, fontSize = 12.sp)
                    }
                    highlights.forEach { h ->
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.Top) {
                            Icon(Icons.Rounded.AutoAwesome, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(13.dp).padding(top = 2.dp))
                            Text(h, color = colors.textPrimary, fontSize = 11.5.sp)
                        }
                    }
                }
            }
        }

        if (path.isNotBlank() && (onOpenDocument != null || (agentId != null && repository != null))) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                Surface(
                    onClick = {
                        if (onOpenDocument != null) {
                            onOpenDocument(path, fileName, mimeType)
                        } else {
                            showLocalPreview = true
                        }
                    },
                    shape = RoundedCornerShape(999.dp),
                    color = colors.blueAccent
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                    ) {
                        Icon(Icons.Rounded.Visibility, contentDescription = null, tint = Color.White, modifier = Modifier.size(14.dp))
                        Text(tr("预览 PDF", "Preview PDF"), color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }

    if (showLocalPreview && agentId != null && repository != null && path.isNotBlank()) {
        FilePreviewSheet(
            ref = AttachmentRef(
                kind = "file",
                path = path,
                fileName = fileName,
                mimeType = mimeType,
                sizeBytes = sizeBytes
            ),
            agentId = agentId,
            repository = repository,
            onDismiss = { showLocalPreview = false }
        )
    }
}
