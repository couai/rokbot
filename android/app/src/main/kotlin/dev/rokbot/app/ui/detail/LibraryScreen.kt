package dev.rokbot.app.ui.detail

import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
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
import coil3.compose.AsyncImage
import coil3.network.NetworkHeaders
import coil3.network.httpHeaders
import coil3.request.ImageRequest
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.CanvasItem
import dev.rokbot.app.data.model.LibraryDoc
import dev.rokbot.app.data.model.LibraryLinkItem
import dev.rokbot.app.data.model.LibraryPageItem
import dev.rokbot.app.data.model.LibraryPin
import dev.rokbot.app.data.model.LocalFileItem
import dev.rokbot.app.data.model.UnifiedLibraryItem
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.FilePreviewSheet
import dev.rokbot.app.ui.chat.MediaLightboxDialog
import dev.rokbot.app.ui.chat.MediaLightboxItem
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.InsetDivider
import dev.rokbot.app.ui.components.InsetGroup
import dev.rokbot.app.ui.components.RokBotSegmentedTabs
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale

private const val MAX_LIBRARY_UPLOAD_BYTES = 20L * 1024L * 1024L

private enum class LibraryFilterTab(val kindKey: String) {
    ALL("all"),
    FILE("file"),
    DOC("doc"),
    CANVAS("canvas"),
    LINK("link"),
    PAGE("page")
}

private enum class LibrarySortMode(val sortKey: String) {
    RECENT("recent"),
    TITLE("title"),
    PINNED("pinned")
}

private fun isMediaFile(item: LocalFileItem): Boolean {
    val mime = item.contentType.lowercase(Locale.US)
    val ext = item.name.substringAfterLast('.', "").lowercase(Locale.US)
    return mime.startsWith("image/") ||
        mime.startsWith("video/") ||
        ext in setOf("png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "mp4", "mov", "webm", "mkv")
}

private fun isVideoFile(item: LocalFileItem): Boolean {
    val mime = item.contentType.lowercase(Locale.US)
    val ext = item.name.substringAfterLast('.', "").lowercase(Locale.US)
    return mime.startsWith("video/") || ext in setOf("mp4", "mov", "webm", "mkv")
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LibraryScreen(
    agentId: String,
    agentName: String,
    repository: ChatRepository,
    onBack: () -> Unit,
    onOpenCanvas: (String) -> Unit = {}
) {
    val context = LocalContext.current
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    var filter by remember { mutableStateOf(LibraryFilterTab.ALL) }
    var sortMode by remember { mutableStateOf(LibrarySortMode.RECENT) }
    var searchQuery by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(true) }
    var uploading by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    var files by remember { mutableStateOf<List<LocalFileItem>>(emptyList()) }
    var canEditFiles by remember { mutableStateOf(true) }
    var pins by remember { mutableStateOf<List<LibraryPin>>(emptyList()) }
    var docs by remember { mutableStateOf<List<LibraryDoc>>(emptyList()) }
    var links by remember { mutableStateOf<List<LibraryLinkItem>>(emptyList()) }
    var pages by remember { mutableStateOf<List<LibraryPageItem>>(emptyList()) }
    var canvases by remember { mutableStateOf<List<CanvasItem>>(emptyList()) }
    var unifiedItems by remember { mutableStateOf<List<UnifiedLibraryItem>>(emptyList()) }
    var kindCounts by remember { mutableStateOf<Map<String, Int>>(emptyMap()) }

    var previewAttachment by remember { mutableStateOf<AttachmentRef?>(null) }
    var lightboxState by remember { mutableStateOf<Pair<List<MediaLightboxItem>, Int>?>(null) }
    var editingDoc by remember { mutableStateOf<LibraryDoc?>(null) }
    var creatingTextDoc by remember { mutableStateOf(false) }
    var creatingLink by remember { mutableStateOf(false) }
    var editingPage by remember { mutableStateOf<LibraryPageItem?>(null) }
    var creatingPage by remember { mutableStateOf(false) }
    var pendingDeleteFile by remember { mutableStateOf<LocalFileItem?>(null) }
    var pendingDeleteDoc by remember { mutableStateOf<LibraryDoc?>(null) }
    var pendingDeleteLink by remember { mutableStateOf<LibraryLinkItem?>(null) }
    var pendingDeletePage by remember { mutableStateOf<LibraryPageItem?>(null) }

    val gatewayUrl = remember(context) { Storage.getGatewayUrl(context).orEmpty() }
    val authToken = remember(context) { Storage.getToken(context).orEmpty() }
    val authHeaders = remember(authToken) {
        if (authToken.isNotBlank()) mapOf("Authorization" to "Bearer $authToken") else emptyMap()
    }

    suspend fun refreshAll() {
        loading = true
        errorMessage = null
        runCatching {
            coroutineScope {
                val filesDef = async { repository.api.listLibraryFiles(agentId) }
                val pinsDef = async { runCatching { repository.api.listLibraryPins(agentId) }.getOrDefault(emptyList()) }
                val docsDef = async { runCatching { repository.api.listLibraryDocs(agentId) }.getOrDefault(emptyList()) }
                val linksDef = async { runCatching { repository.api.listLibraryLinks(agentId) }.getOrDefault(emptyList()) }
                val pagesDef = async { runCatching { repository.api.listLibraryPages(agentId) }.getOrDefault(emptyList()) }
                val canvasesDef = async { runCatching { repository.api.listCanvases(agentId) }.getOrDefault(emptyList()) }
                val unifiedDef = async {
                    runCatching {
                        repository.api.getUnifiedLibrary(
                            agentId = agentId,
                            kind = filter.kindKey,
                            query = searchQuery,
                            sort = sortMode.sortKey
                        )
                    }.getOrNull()
                }
                val filesRes = filesDef.await()
                files = filesRes.files
                canEditFiles = filesRes.canEdit
                pins = pinsDef.await()
                docs = docsDef.await()
                links = linksDef.await()
                pages = pagesDef.await()
                canvases = canvasesDef.await()
                unifiedDef.await()?.let { u ->
                    unifiedItems = u.items
                    kindCounts = u.counts
                }
            }
        }.onFailure { err ->
            errorMessage = err.message ?: (if (isZh) "加载资料库失败" else "Failed to load library")
        }
        loading = false
    }

    LaunchedEffect(agentId, filter, sortMode) {
        refreshAll()
    }

    val filePicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument()
    ) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            uploading = true
            runCatching {
                val (fileName, mimeType, bytes) = withContext(Dispatchers.IO) {
                    val cr = context.contentResolver
                    var name = "upload.bin"
                    cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                        if (c.moveToFirst()) {
                            val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                            if (idx >= 0) {
                                name = c.getString(idx)?.takeIf { it.isNotBlank() } ?: name
                            }
                        }
                    }
                    val mime = cr.getType(uri) ?: "application/octet-stream"
                    val raw = cr.openInputStream(uri)?.use { it.readBytes() }
                        ?: throw IllegalStateException("Cannot read selected file")
                    if (raw.size.toLong() > MAX_LIBRARY_UPLOAD_BYTES) {
                        throw IllegalStateException("File exceeds 20 MB limit")
                    }
                    Triple(name, mime, raw)
                }
                repository.api.uploadLibraryFile(agentId, fileName, mimeType, bytes)
            }.onSuccess {
                haptics.confirm()
                Toast.makeText(context, if (isZh) "已上传" else "Uploaded", Toast.LENGTH_SHORT).show()
                refreshAll()
            }.onFailure { err ->
                Toast.makeText(
                    context,
                    err.message ?: (if (isZh) "上传失败" else "Upload failed"),
                    Toast.LENGTH_SHORT
                ).show()
            }
            uploading = false
        }
    }

    val q = searchQuery.trim().lowercase(Locale.US)
    val pinnedTargetKeys = remember(pins) {
        pins.map { "${it.targetKind}:${it.targetId}" }.toSet()
    }

    fun <T> sortLibraryList(list: List<T>, titleOf: (T) -> String, updatedOf: (T) -> Long, isPinnedOf: (T) -> Boolean): List<T> {
        return when (sortMode) {
            LibrarySortMode.TITLE -> list.sortedBy { titleOf(it).lowercase(Locale.US) }
            LibrarySortMode.PINNED -> list.sortedWith(
                compareByDescending<T> { isPinnedOf(it) }.thenByDescending { updatedOf(it) }
            )
            LibrarySortMode.RECENT -> list.sortedByDescending { updatedOf(it) }
        }
    }

    val filteredFiles = remember(files, filter, sortMode, q, pinnedTargetKeys) {
        val base = files.filter { item ->
            val tabMatch = filter == LibraryFilterTab.ALL || filter == LibraryFilterTab.FILE
            val queryMatch = q.isEmpty() || item.name.lowercase(Locale.US).contains(q)
            tabMatch && queryMatch
        }
        sortLibraryList(
            base,
            titleOf = { it.name },
            updatedOf = { it.updatedAtMs },
            isPinnedOf = { pinnedTargetKeys.contains("file:${it.name}") || pinnedTargetKeys.contains("file:${it.path}") }
        )
    }

    val filteredDocs = remember(docs, filter, sortMode, q, pinnedTargetKeys) {
        val base = docs.filter { doc ->
            val tabMatch = filter == LibraryFilterTab.ALL || filter == LibraryFilterTab.DOC
            val queryMatch = q.isEmpty() ||
                doc.title.lowercase(Locale.US).contains(q) ||
                doc.content.lowercase(Locale.US).contains(q)
            tabMatch && queryMatch
        }
        sortLibraryList(
            base,
            titleOf = { it.title },
            updatedOf = { it.updatedAtMs },
            isPinnedOf = { pinnedTargetKeys.contains("doc:${it.id}") }
        )
    }

    val filteredCanvases = remember(canvases, filter, sortMode, q, pinnedTargetKeys) {
        val base = canvases.filter { c ->
            val tabMatch = filter == LibraryFilterTab.ALL || filter == LibraryFilterTab.CANVAS
            val queryMatch = q.isEmpty() || c.title.lowercase(Locale.US).contains(q)
            tabMatch && queryMatch
        }
        sortLibraryList(
            base,
            titleOf = { it.title },
            updatedOf = { it.updatedAtMs },
            isPinnedOf = { pinnedTargetKeys.contains("canvas:${it.id}") }
        )
    }

    val filteredLinks = remember(links, filter, sortMode, q, pinnedTargetKeys) {
        val base = links.filter { l ->
            val tabMatch = filter == LibraryFilterTab.ALL || filter == LibraryFilterTab.LINK
            val queryMatch = q.isEmpty() ||
                l.title.lowercase(Locale.US).contains(q) ||
                l.url.lowercase(Locale.US).contains(q) ||
                l.hostname.lowercase(Locale.US).contains(q)
            tabMatch && queryMatch
        }
        sortLibraryList(
            base,
            titleOf = { it.title.ifBlank { it.url } },
            updatedOf = { it.createdAtMs },
            isPinnedOf = { pinnedTargetKeys.contains("link:${it.id}") }
        )
    }

    val filteredPages = remember(pages, filter, sortMode, q) {
        val base = pages.filter { p ->
            val tabMatch = filter == LibraryFilterTab.ALL || filter == LibraryFilterTab.PAGE
            val queryMatch = q.isEmpty() ||
                p.title.lowercase(Locale.US).contains(q) ||
                p.slug.lowercase(Locale.US).contains(q) ||
                p.content.lowercase(Locale.US).contains(q)
            tabMatch && queryMatch
        }
        sortLibraryList(
            base,
            titleOf = { it.title },
            updatedOf = { it.updatedAtMs },
            isPinnedOf = { false }
        )
    }

    val pageBg = if (colors.isDark) colors.bgPaper else colors.bgSidebar
    Scaffold(containerColor = pageBg) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                CircleIconButton(
                    icon = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = tr("返回", "Back"),
                    onClick = onBack
                )
                Spacer(Modifier.width(12.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = tr("资料库", "Library"),
                        color = colors.textPrimary,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1
                    )
                    if (agentName.isNotBlank()) {
                        Text(
                            text = agentName,
                            color = colors.textMuted,
                            fontSize = 12.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                CircleIconButton(
                    icon = Icons.Rounded.AddLink,
                    contentDescription = tr("添加链接", "Add link"),
                    onClick = {
                        haptics.tick()
                        creatingLink = true
                    }
                )
                Spacer(Modifier.width(6.dp))
                CircleIconButton(
                    icon = Icons.Rounded.Web,
                    contentDescription = tr("新建页面", "New page"),
                    onClick = {
                        haptics.tick()
                        creatingPage = true
                    }
                )
                Spacer(Modifier.width(6.dp))
                CircleIconButton(
                    icon = Icons.Rounded.NoteAdd,
                    contentDescription = tr("新建文档", "New note"),
                    onClick = {
                        haptics.tick()
                        creatingTextDoc = true
                    }
                )
                if (canEditFiles) {
                    Spacer(Modifier.width(8.dp))
                    CircleIconButton(
                        icon = Icons.Rounded.UploadFile,
                        contentDescription = tr("上传文件", "Upload file"),
                        onClick = {
                            if (!uploading) {
                                haptics.tick()
                                filePicker.launch(arrayOf("*/*"))
                            }
                        }
                    )
                }
            }

            Column(
                modifier = Modifier.padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                OutlinedTextField(
                    value = searchQuery,
                    onValueChange = { searchQuery = it },
                    placeholder = { Text(tr("搜索文件名或文档内容", "Search files or docs"), fontSize = 14.sp) },
                    leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null) },
                    trailingIcon = {
                        if (searchQuery.isNotEmpty()) {
                            IconButton(onClick = { searchQuery = "" }) {
                                Icon(Icons.Rounded.Close, contentDescription = tr("清除", "Clear"))
                            }
                        }
                    },
                    singleLine = true,
                    shape = RoundedCornerShape(RokBotRadius.card),
                    modifier = Modifier.fillMaxWidth()
                )

                val tabs = LibraryFilterTab.entries
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    tabs.forEach { tab ->
                        val selected = filter == tab
                        val count = kindCounts[tab.kindKey]
                        val label = when (tab) {
                            LibraryFilterTab.ALL -> tr("全部", "All")
                            LibraryFilterTab.FILE -> tr("文件", "Files")
                            LibraryFilterTab.DOC -> tr("文档", "Docs")
                            LibraryFilterTab.CANVAS -> tr("画布", "Canvas")
                            LibraryFilterTab.LINK -> tr("链接", "Links")
                            LibraryFilterTab.PAGE -> tr("页面", "Pages")
                        }
                        FilterChip(
                            selected = selected,
                            onClick = {
                                haptics.tick()
                                filter = tab
                            },
                            label = {
                                Text(
                                    text = if (count != null) "$label ($count)" else label,
                                    fontSize = 12.sp
                                )
                            }
                        )
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(tr("排序：", "Sort:"), color = colors.textMuted, fontSize = 12.sp)
                    LibrarySortMode.entries.forEach { mode ->
                        val selected = sortMode == mode
                        Surface(
                            onClick = {
                                haptics.tick()
                                sortMode = mode
                            },
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = if (selected) colors.accent else colors.bgSurface2
                        ) {
                            Text(
                                text = when (mode) {
                                    LibrarySortMode.RECENT -> tr("最新", "Recent")
                                    LibrarySortMode.TITLE -> tr("名称", "Title")
                                    LibrarySortMode.PINNED -> tr("置顶", "Pinned")
                                },
                                color = if (selected) colors.accentText else colors.textPrimary,
                                fontSize = 11.5.sp,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                            )
                        }
                    }
                }
            }

            if (uploading) {
                LinearProgressIndicator(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 6.dp),
                    color = colors.accent
                )
            }

            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                if (loading && files.isEmpty() && docs.isEmpty()) {
                    item {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 48.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            CircularProgressIndicator(color = colors.accent, strokeWidth = 2.5.dp)
                        }
                    }
                } else if (errorMessage != null && files.isEmpty() && docs.isEmpty()) {
                    item {
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.card),
                            color = colors.danger.copy(alpha = 0.1f),
                            border = BorderStroke(1.dp, colors.danger.copy(alpha = 0.25f)),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(
                                modifier = Modifier.padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                Text(errorMessage.orEmpty(), color = colors.danger, fontSize = 13.sp)
                                Button(
                                    onClick = { scope.launch { refreshAll() } },
                                    colors = ButtonDefaults.buttonColors(containerColor = colors.danger)
                                ) {
                                    Text(tr("重试", "Retry"), color = Color.White)
                                }
                            }
                        }
                    }
                } else if (
                    filteredFiles.isEmpty() &&
                    filteredDocs.isEmpty() &&
                    filteredCanvases.isEmpty() &&
                    filteredLinks.isEmpty() &&
                    filteredPages.isEmpty()
                ) {
                    item {
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.card),
                            color = colors.bgPaper,
                            border = BorderStroke(0.8.dp, colors.border),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(
                                modifier = Modifier.padding(24.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Icon(
                                    Icons.Rounded.FolderOpen,
                                    contentDescription = null,
                                    tint = colors.textMuted,
                                    modifier = Modifier.size(32.dp)
                                )
                                Text(
                                    text = tr("暂无匹配项目", "Nothing here yet"),
                                    color = colors.textSecondary,
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.Medium
                                )
                            }
                        }
                    }
                } else {
                    if (filteredCanvases.isNotEmpty()) {
                        item {
                            Text(
                                text = tr("画布 (${filteredCanvases.size})", "Canvases (${filteredCanvases.size})"),
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 4.dp)
                            )
                        }
                        item {
                            InsetGroup {
                                filteredCanvases.forEachIndexed { idx, c ->
                                    val isPinned = pinnedTargetKeys.contains("canvas:${c.id}")
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable {
                                                haptics.tick()
                                                onOpenCanvas(c.id)
                                            }
                                            .padding(horizontal = 16.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Icon(
                                            Icons.Rounded.Dashboard,
                                            contentDescription = null,
                                            tint = colors.blueAccent,
                                            modifier = Modifier.size(22.dp)
                                        )
                                        Spacer(Modifier.width(12.dp))
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = c.title.ifBlank { c.id },
                                                color = colors.textPrimary,
                                                fontSize = 15.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                            Text(
                                                text = if (c.visibility == "public") tr("公开画布", "Public canvas") else tr("私密画布", "Private canvas"),
                                                color = colors.textMuted,
                                                fontSize = 12.sp
                                            )
                                        }
                                        IconButton(onClick = {
                                            scope.launch {
                                                runCatching {
                                                    val res = repository.api.setLibraryPin(
                                                        agentId = agentId,
                                                        targetKind = "canvas",
                                                        targetId = c.id,
                                                        pinned = !isPinned,
                                                        title = c.title
                                                    )
                                                    pins = res.pins
                                                    haptics.tick()
                                                }
                                            }
                                        }) {
                                            Icon(
                                                imageVector = if (isPinned) Icons.Rounded.PushPin else Icons.Rounded.BookmarkBorder,
                                                contentDescription = tr("置顶", "Pin"),
                                                tint = if (isPinned) colors.accent else colors.textMuted,
                                                modifier = Modifier.size(18.dp)
                                            )
                                        }
                                        Icon(Icons.Rounded.ChevronRight, contentDescription = null, tint = colors.textMuted)
                                    }
                                    if (idx < filteredCanvases.lastIndex) InsetDivider()
                                }
                            }
                        }
                    }

                    if (filteredLinks.isNotEmpty()) {
                        item {
                            Text(
                                text = tr("链接 (${filteredLinks.size})", "Links (${filteredLinks.size})"),
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 4.dp)
                            )
                        }
                        item {
                            InsetGroup {
                                filteredLinks.forEachIndexed { idx, link ->
                                    val isPinned = pinnedTargetKeys.contains("link:${link.id}")
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable {
                                                runCatching {
                                                    context.startActivity(
                                                        Intent(Intent.ACTION_VIEW, Uri.parse(link.url))
                                                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                                    )
                                                }
                                            }
                                            .padding(horizontal = 16.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Icon(Icons.Rounded.Link, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(21.dp))
                                        Spacer(Modifier.width(12.dp))
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = link.title.ifBlank { link.url },
                                                color = colors.textPrimary,
                                                fontSize = 14.5.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                            Text(
                                                text = link.hostname.ifBlank { link.url },
                                                color = colors.textMuted,
                                                fontSize = 12.sp,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                        }
                                        IconButton(onClick = {
                                            scope.launch {
                                                runCatching {
                                                    val res = repository.api.setLibraryPin(
                                                        agentId = agentId,
                                                        targetKind = "link",
                                                        targetId = link.id,
                                                        pinned = !isPinned,
                                                        title = link.title
                                                    )
                                                    pins = res.pins
                                                    haptics.tick()
                                                }
                                            }
                                        }) {
                                            Icon(
                                                imageVector = if (isPinned) Icons.Rounded.PushPin else Icons.Rounded.BookmarkBorder,
                                                contentDescription = tr("置顶", "Pin"),
                                                tint = if (isPinned) colors.accent else colors.textMuted,
                                                modifier = Modifier.size(18.dp)
                                            )
                                        }
                                        IconButton(onClick = { pendingDeleteLink = link }) {
                                            Icon(Icons.Rounded.DeleteOutline, contentDescription = tr("删除", "Delete"), tint = colors.danger, modifier = Modifier.size(18.dp))
                                        }
                                    }
                                    if (idx < filteredLinks.lastIndex) InsetDivider()
                                }
                            }
                        }
                    }

                    if (filteredPages.isNotEmpty()) {
                        item {
                            Text(
                                text = tr("页面 (${filteredPages.size})", "Pages (${filteredPages.size})"),
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 4.dp)
                            )
                        }
                        item {
                            InsetGroup {
                                filteredPages.forEachIndexed { idx, page ->
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable { editingPage = page }
                                            .padding(horizontal = 16.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Icon(Icons.Rounded.Article, contentDescription = null, tint = colors.accent, modifier = Modifier.size(21.dp))
                                        Spacer(Modifier.width(12.dp))
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = page.title,
                                                color = colors.textPrimary,
                                                fontSize = 14.5.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                            Text(
                                                text = "/${page.slug}",
                                                color = colors.textMuted,
                                                fontSize = 12.sp,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                        }
                                        IconButton(onClick = { pendingDeletePage = page }) {
                                            Icon(Icons.Rounded.DeleteOutline, contentDescription = tr("删除", "Delete"), tint = colors.danger, modifier = Modifier.size(18.dp))
                                        }
                                    }
                                    if (idx < filteredPages.lastIndex) InsetDivider()
                                }
                            }
                        }
                    }

                    if (filteredDocs.isNotEmpty()) {
                        item {
                            Text(
                                text = tr("笔记与文档 (${filteredDocs.size})", "Docs (${filteredDocs.size})"),
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 4.dp)
                            )
                        }
                        item {
                            InsetGroup {
                                filteredDocs.forEachIndexed { idx, doc ->
                                    val isPinned = pinnedTargetKeys.contains("doc:${doc.id}")
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable { editingDoc = doc }
                                            .padding(horizontal = 16.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Icon(
                                            Icons.Rounded.Description,
                                            contentDescription = null,
                                            tint = colors.accent,
                                            modifier = Modifier.size(22.dp)
                                        )
                                        Spacer(Modifier.width(12.dp))
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = doc.title.ifBlank { tr("未命名笔记", "Untitled note") },
                                                color = colors.textPrimary,
                                                fontSize = 15.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                            Text(
                                                text = doc.content.lineSequence().firstOrNull()?.take(80).orEmpty(),
                                                color = colors.textMuted,
                                                fontSize = 12.sp,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                        }
                                        IconButton(onClick = {
                                            scope.launch {
                                                runCatching {
                                                    val res = repository.api.setLibraryPin(
                                                        agentId = agentId,
                                                        targetKind = "doc",
                                                        targetId = doc.id,
                                                        pinned = !isPinned,
                                                        title = doc.title
                                                    )
                                                    pins = res.pins
                                                    haptics.tick()
                                                }
                                            }
                                        }) {
                                            Icon(
                                                imageVector = if (isPinned) Icons.Rounded.PushPin else Icons.Rounded.BookmarkBorder,
                                                contentDescription = tr("置顶", "Pin"),
                                                tint = if (isPinned) colors.accent else colors.textMuted,
                                                modifier = Modifier.size(18.dp)
                                            )
                                        }
                                        IconButton(onClick = { pendingDeleteDoc = doc }) {
                                            Icon(
                                                Icons.Rounded.DeleteOutline,
                                                contentDescription = tr("删除", "Delete"),
                                                tint = colors.danger,
                                                modifier = Modifier.size(18.dp)
                                            )
                                        }
                                    }
                                    if (idx < filteredDocs.lastIndex) InsetDivider()
                                }
                            }
                        }
                    }

                    if (filteredFiles.isNotEmpty()) {
                        item {
                            Text(
                                text = tr("文件与媒体 (${filteredFiles.size})", "Files & Media (${filteredFiles.size})"),
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 4.dp)
                            )
                        }
                        item {
                            val mediaFiles = filteredFiles.filter { isMediaFile(it) }
                            val lightboxItems = mediaFiles.map { m ->
                                val url = repository.api.libraryFileContentUrl(gatewayUrl, agentId, m.name)
                                MediaLightboxItem(
                                    source = url,
                                    name = m.name,
                                    mimeType = m.contentType,
                                    headers = authHeaders,
                                    isVideo = isVideoFile(m)
                                )
                            }

                            InsetGroup {
                                filteredFiles.forEachIndexed { idx, file ->
                                    val media = isMediaFile(file)
                                    val isPinned = pinnedTargetKeys.contains("file:${file.name}") ||
                                        pinnedTargetKeys.contains("file:${file.path}")
                                    val contentUrl = repository.api.libraryFileContentUrl(gatewayUrl, agentId, file.name)

                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable {
                                                if (media) {
                                                    val mediaIdx = mediaFiles.indexOfFirst { it.name == file.name }.coerceAtLeast(0)
                                                    lightboxState = lightboxItems to mediaIdx
                                                } else {
                                                    previewAttachment = AttachmentRef(
                                                        kind = "file",
                                                        path = file.path.ifBlank { file.name },
                                                        url = contentUrl,
                                                        fileName = file.name,
                                                        name = file.name,
                                                        mimeType = file.contentType,
                                                        sizeBytes = file.sizeBytes
                                                    )
                                                }
                                            }
                                            .padding(horizontal = 16.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        if (media && !isVideoFile(file)) {
                                            AsyncImage(
                                                model = ImageRequest.Builder(context)
                                                    .data(contentUrl)
                                                    .apply {
                                                        if (authHeaders.isNotEmpty()) {
                                                            val hb = NetworkHeaders.Builder()
                                                            authHeaders.forEach { (k, v) -> hb[k] = v }
                                                            httpHeaders(hb.build())
                                                        }
                                                    }
                                                    .build(),
                                                contentDescription = file.name,
                                                contentScale = ContentScale.Crop,
                                                modifier = Modifier
                                                    .size(40.dp)
                                                    .clip(RoundedCornerShape(8.dp))
                                                    .background(colors.bgSurface2)
                                            )
                                        } else {
                                            Surface(
                                                shape = RoundedCornerShape(8.dp),
                                                color = colors.bgSurface2,
                                                modifier = Modifier.size(40.dp)
                                            ) {
                                                Box(contentAlignment = Alignment.Center) {
                                                    Icon(
                                                        imageVector = if (media) Icons.Rounded.PlayCircleOutline else Icons.Rounded.InsertDriveFile,
                                                        contentDescription = null,
                                                        tint = colors.accent,
                                                        modifier = Modifier.size(22.dp)
                                                    )
                                                }
                                            }
                                        }
                                        Spacer(Modifier.width(12.dp))
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = file.name,
                                                color = colors.textPrimary,
                                                fontSize = 14.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                            Text(
                                                text = formatLibrarySize(file.sizeBytes, isZh),
                                                color = colors.textMuted,
                                                fontSize = 12.sp
                                            )
                                        }
                                        IconButton(onClick = {
                                            scope.launch {
                                                runCatching {
                                                    val res = repository.api.setLibraryPin(
                                                        agentId = agentId,
                                                        targetKind = "file",
                                                        targetId = file.name,
                                                        pinned = !isPinned,
                                                        title = file.name
                                                    )
                                                    pins = res.pins
                                                    haptics.tick()
                                                }
                                            }
                                        }) {
                                            Icon(
                                                imageVector = if (isPinned) Icons.Rounded.PushPin else Icons.Rounded.BookmarkBorder,
                                                contentDescription = tr("置顶", "Pin"),
                                                tint = if (isPinned) colors.accent else colors.textMuted,
                                                modifier = Modifier.size(18.dp)
                                            )
                                        }
                                        if (canEditFiles) {
                                            IconButton(onClick = { pendingDeleteFile = file }) {
                                                Icon(
                                                    Icons.Rounded.DeleteOutline,
                                                    contentDescription = tr("删除", "Delete"),
                                                    tint = colors.danger,
                                                    modifier = Modifier.size(18.dp)
                                                )
                                            }
                                        }
                                    }
                                    if (idx < filteredFiles.lastIndex) InsetDivider()
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Pinch-zoomable MediaLightbox for images/video
    lightboxState?.let { (items, idx) ->
        MediaLightboxDialog(
            images = items,
            initialIndex = idx,
            onDismiss = { lightboxState = null }
        )
    }

    // FilePreviewSheet for documents/text/code/pdf/audio
    previewAttachment?.let { ref ->
        FilePreviewSheet(
            ref = ref,
            agentId = agentId,
            repository = repository,
            onDismiss = { previewAttachment = null }
        )
    }

    // Text doc create / edit dialog
    if (creatingTextDoc || editingDoc != null) {
        val current = editingDoc
        var docTitle by remember(current) { mutableStateOf(current?.title.orEmpty()) }
        var docContent by remember(current) { mutableStateOf(current?.content.orEmpty()) }
        var savingDoc by remember { mutableStateOf(false) }

        AlertDialog(
            onDismissRequest = {
                if (!savingDoc) {
                    creatingTextDoc = false
                    editingDoc = null
                }
            },
            title = {
                Text(
                    if (current == null) tr("新建笔记", "New note") else tr("编辑笔记", "Edit note")
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = docTitle,
                        onValueChange = { docTitle = it },
                        label = { Text(tr("标题", "Title")) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = docContent,
                        onValueChange = { docContent = it },
                        label = { Text(tr("内容", "Content")) },
                        minLines = 5,
                        maxLines = 10,
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            },
            confirmButton = {
                Button(
                    enabled = !savingDoc && docTitle.isNotBlank(),
                    onClick = {
                        savingDoc = true
                        scope.launch {
                            runCatching {
                                if (current == null) {
                                    repository.api.createLibraryDoc(agentId, docTitle.trim(), docContent)
                                } else {
                                    repository.api.updateLibraryDoc(current.id, docTitle.trim(), docContent)
                                }
                            }.onSuccess {
                                haptics.confirm()
                                creatingTextDoc = false
                                editingDoc = null
                                refreshAll()
                            }.onFailure { err ->
                                Toast.makeText(context, err.message ?: "Error", Toast.LENGTH_SHORT).show()
                            }
                            savingDoc = false
                        }
                    }
                ) {
                    Text(if (savingDoc) tr("保存中…", "Saving…") else tr("保存", "Save"))
                }
            },
            dismissButton = {
                TextButton(
                    enabled = !savingDoc,
                    onClick = {
                        creatingTextDoc = false
                        editingDoc = null
                    }
                ) {
                    Text(tr("取消", "Cancel"))
                }
            }
        )
    }

    pendingDeleteFile?.let { file ->
        AlertDialog(
            onDismissRequest = { pendingDeleteFile = null },
            title = { Text(tr("删除文件", "Delete file")) },
            text = { Text(tr("确认从资料库永久删除「${file.name}」？", "Permanently delete \"${file.name}\" from library?")) },
            confirmButton = {
                TextButton(onClick = {
                    val target = file
                    pendingDeleteFile = null
                    scope.launch {
                        runCatching {
                            repository.api.deleteLibraryFile(agentId, target.name)
                        }.onSuccess {
                            haptics.destructiveConfirm()
                            refreshAll()
                        }.onFailure { err ->
                            Toast.makeText(context, err.message ?: "Delete failed", Toast.LENGTH_SHORT).show()
                        }
                    }
                }) {
                    Text(tr("删除", "Delete"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingDeleteFile = null }) {
                    Text(tr("取消", "Cancel"))
                }
            }
        )
    }

    pendingDeleteDoc?.let { doc ->
        AlertDialog(
            onDismissRequest = { pendingDeleteDoc = null },
            title = { Text(tr("删除笔记", "Delete note")) },
            text = { Text(tr("确认删除「${doc.title}」？", "Delete \"${doc.title}\"?")) },
            confirmButton = {
                TextButton(onClick = {
                    val target = doc
                    pendingDeleteDoc = null
                    scope.launch {
                        runCatching {
                            repository.api.deleteLibraryDoc(target.id)
                        }.onSuccess {
                            haptics.destructiveConfirm()
                            refreshAll()
                        }.onFailure { err ->
                            Toast.makeText(context, err.message ?: "Delete failed", Toast.LENGTH_SHORT).show()
                        }
                    }
                }) {
                    Text(tr("删除", "Delete"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingDeleteDoc = null }) {
                    Text(tr("取消", "Cancel"))
                }
            }
        )
    }

    if (creatingLink) {
        var linkUrl by remember { mutableStateOf("") }
        var linkTitle by remember { mutableStateOf("") }
        var savingLink by remember { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { if (!savingLink) creatingLink = false },
            title = { Text(tr("保存链接", "Save Link")) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = linkUrl,
                        onValueChange = { linkUrl = it },
                        label = { Text("URL * (https://...)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = linkTitle,
                        onValueChange = { linkTitle = it },
                        label = { Text(tr("标题（可选）", "Title (optional)")) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            },
            confirmButton = {
                Button(
                    enabled = !savingLink && linkUrl.isNotBlank(),
                    onClick = {
                        savingLink = true
                        scope.launch {
                            runCatching {
                                repository.api.createLibraryLink(agentId, linkUrl.trim(), linkTitle.trim())
                            }.onSuccess {
                                haptics.confirm()
                                creatingLink = false
                                refreshAll()
                            }.onFailure { err ->
                                Toast.makeText(context, err.message ?: "Failed", Toast.LENGTH_SHORT).show()
                            }
                            savingLink = false
                        }
                    }
                ) { Text(if (savingLink) tr("保存中…", "Saving…") else tr("保存", "Save")) }
            },
            dismissButton = {
                TextButton(enabled = !savingLink, onClick = { creatingLink = false }) { Text(tr("取消", "Cancel")) }
            }
        )
    }

    if (creatingPage || editingPage != null) {
        val current = editingPage
        var pageTitle by remember(current) { mutableStateOf(current?.title.orEmpty()) }
        var pageContent by remember(current) { mutableStateOf(current?.content.orEmpty()) }
        var pagePublic by remember(current) { mutableStateOf(current?.public ?: false) }
        var savingPage by remember { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { if (!savingPage) { creatingPage = false; editingPage = null } },
            title = { Text(if (current == null) tr("新建页面", "New Page") else tr("编辑页面", "Edit Page")) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = pageTitle,
                        onValueChange = { pageTitle = it },
                        label = { Text(tr("标题 *", "Title *")) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = pageContent,
                        onValueChange = { pageContent = it },
                        label = { Text(tr("内容 (HTML / Markdown)", "Content")) },
                        minLines = 4,
                        maxLines = 8,
                        modifier = Modifier.fillMaxWidth()
                    )
                    if (current == null) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = pagePublic, onCheckedChange = { pagePublic = it })
                            Text(tr("公开链接", "Public URL"), fontSize = 13.sp)
                        }
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = !savingPage && pageTitle.isNotBlank(),
                    onClick = {
                        savingPage = true
                        scope.launch {
                            runCatching {
                                if (current == null) {
                                    repository.api.createLibraryPage(agentId, pageTitle.trim(), pageContent, pagePublic)
                                } else {
                                    repository.api.updateLibraryPage(current.id, pageTitle.trim(), pageContent)
                                }
                            }.onSuccess {
                                haptics.confirm()
                                creatingPage = false
                                editingPage = null
                                refreshAll()
                            }.onFailure { err ->
                                Toast.makeText(context, err.message ?: "Failed", Toast.LENGTH_SHORT).show()
                            }
                            savingPage = false
                        }
                    }
                ) { Text(if (savingPage) tr("保存中…", "Saving…") else tr("保存", "Save")) }
            },
            dismissButton = {
                TextButton(enabled = !savingPage, onClick = { creatingPage = false; editingPage = null }) {
                    Text(tr("取消", "Cancel"))
                }
            }
        )
    }

    pendingDeleteLink?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingDeleteLink = null },
            title = { Text(tr("删除链接", "Delete link")) },
            text = { Text(tr("确认删除「${target.title.ifBlank { target.url }}」？", "Delete \"${target.title.ifBlank { target.url }}\"?")) },
            confirmButton = {
                TextButton(onClick = {
                    pendingDeleteLink = null
                    scope.launch {
                        runCatching { repository.api.deleteLibraryLink(target.id) }
                            .onSuccess { haptics.destructiveConfirm(); refreshAll() }
                    }
                }) { Text(tr("删除", "Delete"), color = colors.danger) }
            },
            dismissButton = { TextButton(onClick = { pendingDeleteLink = null }) { Text(tr("取消", "Cancel")) } }
        )
    }

    pendingDeletePage?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingDeletePage = null },
            title = { Text(tr("删除页面", "Delete page")) },
            text = { Text(tr("确认删除「${target.title}」？", "Delete \"${target.title}\"?")) },
            confirmButton = {
                TextButton(onClick = {
                    pendingDeletePage = null
                    scope.launch {
                        runCatching { repository.api.deleteLibraryPage(target.id) }
                            .onSuccess { haptics.destructiveConfirm(); refreshAll() }
                    }
                }) { Text(tr("删除", "Delete"), color = colors.danger) }
            },
            dismissButton = { TextButton(onClick = { pendingDeletePage = null }) { Text(tr("取消", "Cancel")) } }
        )
    }
}

private fun formatLibrarySize(bytes: Long, isZh: Boolean): String {
    if (bytes <= 0L) return if (isZh) "0 B" else "0 B"
    if (bytes < 1024L) return "$bytes B"
    val kb = bytes / 1024.0
    if (kb < 1024.0) return String.format(Locale.US, "%.1f KB", kb)
    val mb = kb / 1024.0
    return String.format(Locale.US, "%.1f MB", mb)
}
