package dev.rokbot.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import coil3.compose.AsyncImage
import dev.rokbot.app.data.local.DraftAttachment
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.MAX_ATTACHMENT_UPLOAD_BYTES
import dev.rokbot.app.data.repo.isSafeExternalAttachmentUri
import dev.rokbot.app.data.repo.readBoundedUriByteLength
import dev.rokbot.app.data.repo.validateExternalAttachmentUri
import dev.rokbot.app.data.repo.validateUploadSize
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.RokBotTheme
import dev.rokbot.app.ui.theme.SandTypeScale
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.Localize
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.UiChrome
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

internal data class SharedPayload(
    val text: String,
    val uris: List<Uri>
)

internal data class SharedAttachmentMeta(
    val uri: Uri,
    val name: String,
    val size: Long,
    val mimeType: String?,
    val stagedFile: File? = null
) {
    val isImage: Boolean
        get() {
            val mime = mimeType?.lowercase().orEmpty()
            if (mime.startsWith("image/")) return true
            val lower = name.lowercase()
            return lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg") ||
                lower.endsWith(".webp") || lower.endsWith(".gif") || lower.endsWith(".heic")
        }
}

/**
 * Compose Android System Share Sheet receiver (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`).
 * Extracts shared text, images, and files, displays a quick Bot selector sheet,
 * uploads attachments via chunked host RPC, and sends directly to the chosen Bot.
 */
class ShareTargetActivity : ComponentActivity() {
    private val repository: ChatRepository
        get() = (application as RokBotApp).repository

    override fun onCreate(savedInstanceState: Bundle?) {
        Storage.init(this)
        val isDarkInitial = UiChrome.isDark(this)
        UiChrome.applyThemeBeforeCreate(this)
        val barStyle = if (isDarkInitial) {
            SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
        } else {
            SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
        }
        enableEdgeToEdge(statusBarStyle = barStyle, navigationBarStyle = barStyle)
        super.onCreate(savedInstanceState)
        if (!Storage.isPaired(this)) {
            Toast.makeText(
                this,
                Localize.t(this, "请先连接 Host 后再分享内容", "Connect to a Host first"),
                Toast.LENGTH_LONG
            ).show()
            startActivity(Intent(this, MainActivity::class.java))
            finish()
            return
        }

        val payload = extractSharedPayload(intent)
        setContent {
            val homeState by repository.homeState.collectAsState()
            val effectiveLocaleCode = remember(homeState.language, homeState.isPaired) {
                Localize.getEffectiveLocaleCode(this)
            }
            val isChinese = effectiveLocaleCode == "zh-CN"
            val layoutDir = if (Localize.findEntry(effectiveLocaleCode).rtl) {
                androidx.compose.ui.unit.LayoutDirection.Rtl
            } else {
                androidx.compose.ui.unit.LayoutDirection.Ltr
            }
            CompositionLocalProvider(
                LocalIsChinese provides isChinese,
                dev.rokbot.app.ui.theme.LocalLocaleCode provides effectiveLocaleCode,
                androidx.compose.ui.platform.LocalLayoutDirection provides layoutDir,
                LocalAvatarStyle provides BotAvatarStyle.fromId(homeState.avatarStyle)
            ) {
                RokBotTheme(appearance = homeState.appearance) {
                    ShareTargetSheetScreen(
                        payload = payload,
                        repository = repository,
                        onDismiss = { finish() },
                        onSent = { agentId ->
                            AppContextHolder.openAgent(this, agentId)
                            finish()
                        }
                    )
                }
            }
        }
    }

    private fun extractSharedPayload(intent: Intent?): SharedPayload =
        extractSafeSharedPayload(this, intent)
}

@Suppress("DEPRECATION")
internal fun extractSafeSharedPayload(context: android.content.Context, intent: Intent?): SharedPayload {
    if (intent == null) return SharedPayload("", emptyList())
    val action = intent.action
    var sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)
        ?.takeIf { it.isNotBlank() }
        ?: intent.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty()

    val unique = LinkedHashSet<Uri>()
    if (Intent.ACTION_SEND == action) {
        val uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            intent.getParcelableExtra(Intent.EXTRA_STREAM)
        }
        if (uri != null && isSafeExternalAttachmentUri(context, uri)) {
            unique.add(uri)
        }
    } else if (Intent.ACTION_SEND_MULTIPLE == action) {
        val uris = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
        }
        uris?.forEach { uri ->
            if (isSafeExternalAttachmentUri(context, uri)) {
                unique.add(uri)
            }
        }
    }
    val clip = intent.clipData
    if (clip != null) {
        for (i in 0 until clip.itemCount) {
            val item = clip.getItemAt(i) ?: continue
            val itemUri = item.uri
            if (itemUri != null) {
                if (isSafeExternalAttachmentUri(context, itemUri)) {
                    unique.add(itemUri)
                }
            } else if (sharedText.isEmpty() && item.text != null) {
                sharedText = item.text.toString()
            }
        }
    }
    return SharedPayload(text = sharedText, uris = unique.toList())
}

@Composable
private fun ShareTargetSheetScreen(
    payload: SharedPayload,
    repository: ChatRepository,
    onDismiss: () -> Unit,
    onSent: (agentId: String) -> Unit
) {
    val context = LocalContext.current
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()
    val homeState by repository.homeState.collectAsState()
    val gatewayUrl = remember(homeState.savedAccounts, homeState.profile) {
        Storage.getGatewayUrl(context)
    }

    var promptText by remember { mutableStateOf(payload.text) }
    var attachments by remember { mutableStateOf<List<SharedAttachmentMeta>>(emptyList()) }
    var bots by remember {
        mutableStateOf(homeState.agents.filter { !it.isHiddenFromSidebar })
    }
    var selectedBotId by remember {
        mutableStateOf(homeState.agents.firstOrNull { !it.isHiddenFromSidebar }?.id.orEmpty())
    }
    var searchQuery by remember { mutableStateOf("") }
    var isLoadingBots by remember { mutableStateOf(bots.isEmpty()) }
    var isSending by remember { mutableStateOf(false) }
    var uploadProgress by remember { mutableFloatStateOf(0f) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val loadBotsErrMsg = tr("加载 Bot 列表失败", "Failed to load Bots")
    val sendFailedErrMsg = tr("发送失败，请重试", "Failed to send")
    val latestAttachments by rememberUpdatedState(attachments)

    fun cleanupStagedFiles(items: List<SharedAttachmentMeta> = latestAttachments) {
        items.forEach { att ->
            runCatching { att.stagedFile?.delete() }
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            cleanupStagedFiles()
        }
    }

    LaunchedEffect(payload.uris) {
        val resolved = withContext(Dispatchers.IO) {
            payload.uris.map { uri -> resolveSharedAttachmentMeta(context, uri) }
        }
        cleanupStagedFiles()
        attachments = resolved
    }

    LaunchedEffect(Unit) {
        isLoadingBots = bots.isEmpty()
        runCatching { repository.api.listAgents() }
            .onSuccess { fresh ->
                val visible = fresh.filter { !it.isHiddenFromSidebar }
                if (visible.isNotEmpty()) {
                    bots = visible
                    if (selectedBotId.isBlank() || visible.none { it.id == selectedBotId }) {
                        selectedBotId = visible.first().id
                    }
                }
            }
            .onFailure { err ->
                if (bots.isEmpty()) {
                    errorMessage = err.message ?: loadBotsErrMsg
                }
            }
        isLoadingBots = false
    }

    val filteredBots = remember(bots, searchQuery) {
        val q = searchQuery.trim().lowercase()
        if (q.isEmpty()) bots
        else bots.filter {
            it.name.lowercase().contains(q) ||
                it.id.lowercase().contains(q) ||
                it.title.lowercase().contains(q)
        }
    }

    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val isDarkSheet = colors.isDark
    ModalBottomSheet(
        onDismissRequest = {
            if (!isSending) {
                cleanupStagedFiles()
                onDismiss()
            }
        },
        sheetState = sheetState,
        containerColor = sand.surfaceElevated,
        shape = SquircleSheetShape(RokBotRadius.sheet)
    ) {
        val dialogView = LocalView.current
        DisposableEffect(dialogView, isDarkSheet) {
            (dialogView.parent as? DialogWindowProvider)?.window?.let { w ->
                WindowCompat.getInsetsController(w, dialogView).apply {
                    isAppearanceLightStatusBars = !isDarkSheet
                    isAppearanceLightNavigationBars = !isDarkSheet
                }
            }
            onDispose {}
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.86f)
                .padding(horizontal = 16.dp)
                .navigationBarsPadding()
                .imePadding()
        ) {
            // Header
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = tr("发送给 RokBot", "Share to RokBot"),
                    style = SandTypeScale.headerTitle(colors.textPrimary),
                    modifier = Modifier.weight(1f)
                )
                IconButton(
                    enabled = !isSending,
                    onClick = {
                        cleanupStagedFiles()
                        onDismiss()
                    }
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = tr("关闭", "Close"),
                        tint = colors.textSecondary
                    )
                }
            }

            // Attachment preview chips
            if (attachments.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(bottom = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    attachments.forEach { att ->
                        Surface(
                            shape = SquircleShape(14.dp),
                            color = colors.bgSurface2,
                            border = BorderStroke(1.dp, sand.hairlineRing)
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                if (att.isImage) {
                                    AsyncImage(
                                        model = att.uri,
                                        contentDescription = att.name,
                                        contentScale = ContentScale.Crop,
                                        modifier = Modifier
                                            .size(34.dp)
                                            .clip(SquircleShape(8.dp))
                                    )
                                } else {
                                    Icon(
                                        imageVector = Icons.Rounded.InsertDriveFile,
                                        contentDescription = null,
                                        tint = sand.linkText,
                                        modifier = Modifier.size(22.dp)
                                    )
                                }
                                Column(modifier = Modifier.widthIn(max = 160.dp)) {
                                    Text(
                                        text = att.name,
                                        color = colors.textPrimary,
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    if (att.size > 0L) {
                                        Text(
                                            text = formatShareSize(att.size),
                                            color = colors.textMuted,
                                            fontSize = 11.sp
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Caption / prompt editor
            OutlinedTextField(
                value = promptText,
                onValueChange = { promptText = it },
                enabled = !isSending,
                label = { Text(tr("附言或指令（可选）", "Message (optional)")) },
                placeholder = { Text(tr("输入给 Bot 的说明…", "Add context for the Bot…")) },
                textStyle = SandTypeScale.body(colors.textPrimary),
                maxLines = 4,
                shape = SquircleShape(RokBotRadius.input),
                modifier = Modifier.fillMaxWidth()
            )

            Spacer(Modifier.height(10.dp))

            // Quick Bot Filter
            if (bots.size > 5) {
                OutlinedTextField(
                    value = searchQuery,
                    onValueChange = { searchQuery = it },
                    enabled = !isSending,
                    singleLine = true,
                    placeholder = { Text(tr("搜索 Bot…", "Filter Bots…")) },
                    leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null) },
                    shape = SquircleShape(RokBotRadius.pill),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 8.dp)
                )
            }

            SectionLabel(tr("选择目标 Bot", "Choose Bot"))

            Surface(
                shape = SquircleShape(RokBotRadius.card),
                color = sand.bgCardOpaque,
                border = BorderStroke(1.dp, sand.hairlineRing),
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
            ) {
                when {
                    isLoadingBots -> {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(strokeWidth = 2.5.dp, modifier = Modifier.size(28.dp))
                        }
                    }
                    filteredBots.isEmpty() -> {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            Text(
                                text = tr("没有找到匹配的 Bot", "No matching Bots"),
                                color = colors.textMuted,
                                fontSize = 14.sp
                            )
                        }
                    }
                    else -> {
                        LazyColumn(
                            contentPadding = PaddingValues(vertical = 6.dp)
                        ) {
                            items(filteredBots, key = { it.id }) { bot ->
                                val selected = bot.id == selectedBotId
                                ShareBotRow(
                                    bot = bot,
                                    allAgents = bots,
                                    gatewayUrl = gatewayUrl,
                                    selected = selected,
                                    enabled = !isSending,
                                    onClick = {
                                        haptics.detent()
                                        selectedBotId = bot.id
                                    }
                                )
                            }
                        }
                    }
                }
            }

            if (!errorMessage.isNullOrBlank()) {
                Spacer(Modifier.height(8.dp))
                Text(
                    text = errorMessage.orEmpty(),
                    color = sand.semanticRed,
                    fontSize = 12.5.sp
                )
            }

            if (isSending && attachments.isNotEmpty()) {
                Spacer(Modifier.height(8.dp))
                LinearProgressIndicator(
                    progress = { uploadProgress.coerceIn(0.05f, 1f) },
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(CircleShape)
                )
            }

            Spacer(Modifier.height(12.dp))

            val canSend = !isSending &&
                selectedBotId.isNotBlank() &&
                (promptText.isNotBlank() || attachments.isNotEmpty())

            Button(
                enabled = canSend,
                shape = SquircleShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.accent,
                    contentColor = colors.accentText
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .height(50.dp)
                    .pressableScale(enabled = canSend, pressedScale = 0.97f),
                onClick = {
                    if (!canSend) return@Button
                    isSending = true
                    errorMessage = null
                    uploadProgress = 0.05f
                    scope.launch {
                        runCatching {
                            val committedPaths = mutableListOf<String>()
                            val committedNames = mutableListOf<String>()
                            val committedSizes = mutableListOf<Long>()
                            attachments.forEach { att ->
                                validateExternalAttachmentUri(context, att.uri)
                                validateUploadSize(att.size)
                            }
                            val total = attachments.size.coerceAtLeast(1)
                            val uploadJobScope = this
                            attachments.forEachIndexed { idx, att ->
                                val (path, name, uploadedSize) = repository.uploadUriAttachment(
                                    agentId = selectedBotId,
                                    uri = att.uri,
                                    stagedFile = att.stagedFile
                                ) { frac ->
                                    uploadJobScope.launch(Dispatchers.Main.immediate) {
                                        val next = (idx + frac) / total.toFloat()
                                        if (next > uploadProgress) {
                                            uploadProgress = next
                                        }
                                    }
                                }
                                committedPaths.add(path)
                                committedNames.add(name)
                                committedSizes.add(uploadedSize)
                            }
                            uploadProgress = 1f
                            val draftAtts = attachments.mapIndexed { idx, att ->
                                DraftAttachment(
                                    localUri = att.uri.toString(),
                                    name = committedNames.getOrElse(idx) { att.name },
                                    size = committedSizes.getOrElse(idx) { att.size },
                                    mimeType = att.mimeType,
                                    committedPath = committedPaths.getOrNull(idx)
                                )
                            }
                            if (draftAtts.isNotEmpty() || promptText.isNotBlank()) {
                                repository.sendMessage(
                                    agentId = selectedBotId,
                                    promptText = promptText.trim(),
                                    attachments = draftAtts
                                )
                            }
                        }.onSuccess {
                            cleanupStagedFiles()
                            haptics.confirm()
                            Toast.makeText(
                                context,
                                if (isZh) "已发送" else "Sent",
                                Toast.LENGTH_SHORT
                            ).show()
                            onSent(selectedBotId)
                        }.onFailure { err ->
                            cleanupStagedFiles()
                            haptics.reject()
                            isSending = false
                            errorMessage = err.message ?: sendFailedErrMsg
                        }
                    }
                }
            ) {
                if (isSending) {
                    CircularProgressIndicator(
                        color = colors.accentText,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(18.dp)
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(tr("正在发送…", "Sending…"), fontWeight = FontWeight.SemiBold)
                } else {
                    Text(tr("发送给 Bot", "Send to Bot"), fontWeight = FontWeight.SemiBold)
                }
            }

            Spacer(Modifier.height(12.dp))
        }
    }
}

@Composable
private fun ShareBotRow(
    bot: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = enabled, onClick = onClick)
            .background(if (selected) sand.blueAccent.copy(alpha = 0.08f) else Color.Transparent)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        AgentAvatar(
            agent = bot,
            allAgents = allAgents,
            gatewayUrl = gatewayUrl,
            size = 40.dp,
            showRunningDot = bot.isRunning
        )
        Spacer(Modifier.width(12.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = bot.name.ifBlank { bot.id },
                style = SandTypeScale.title(colors.textPrimary),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
            if (bot.title.isNotBlank()) {
                Text(
                    text = bot.title,
                    color = colors.textSecondary,
                    fontSize = 12.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        if (selected) {
            Icon(
                imageVector = Icons.Rounded.CheckCircle,
                contentDescription = null,
                tint = sand.blueAccent,
                modifier = Modifier.size(22.dp)
            )
        }
    }
}

internal fun resolveSharedAttachmentMeta(context: android.content.Context, uri: Uri): SharedAttachmentMeta {
    val cr = context.contentResolver
    var name: String? = null
    var size = -1L
    var stagedFile: File? = null
    if (uri.scheme.equals("file", ignoreCase = true)) {
        val file = uri.path?.let { File(it) }
        if (file != null && file.isFile) {
            name = file.name
            size = file.length()
        }
    } else {
        runCatching {
            cr.query(uri, null, null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val nIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sIdx = c.getColumnIndex(OpenableColumns.SIZE)
                    if (nIdx >= 0) name = c.getString(nIdx)
                    if (sIdx >= 0 && !c.isNull(sIdx)) size = c.getLong(sIdx)
                }
            }
        }
        if (size <= 0L) {
            runCatching {
                cr.openAssetFileDescriptor(uri, "r")?.use { afd ->
                    if (afd.length > 0L) size = afd.length
                }
            }
        }
        if (size <= 0L && isSafeExternalAttachmentUri(context, uri)) {
            var temp: File? = null
            try {
                temp = File.createTempFile("rokbot_share_stage_", ".tmp", context.cacheDir)
                val measured = readBoundedUriByteLength(
                    context = context,
                    uri = uri,
                    destFile = temp,
                    maxBytes = MAX_ATTACHMENT_UPLOAD_BYTES
                )
                if (measured > 0L) {
                    stagedFile = temp
                    temp = null
                    size = measured
                } else {
                    size = 0L
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: IllegalArgumentException) {
                size = MAX_ATTACHMENT_UPLOAD_BYTES + 1L
            } catch (_: Throwable) {
                size = 0L
            } finally {
                runCatching { temp?.delete() }
            }
        }
    }
    val mime = runCatching { cr.getType(uri) }.getOrNull()
    var resolvedName = name?.trim().takeIf { !it.isNullOrEmpty() }
        ?: uri.lastPathSegment?.substringAfterLast('/')?.trim().takeIf { !it.isNullOrEmpty() }
        ?: "shared-file"
    resolvedName = resolvedName.replace('\\', '_').replace('/', '_')
    if (!resolvedName.contains('.') && mime != null) {
        val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
        if (!ext.isNullOrBlank()) {
            resolvedName = "$resolvedName.$ext"
        }
    }
    return SharedAttachmentMeta(
        uri = uri,
        name = resolvedName,
        size = size.coerceAtLeast(0L),
        mimeType = mime,
        stagedFile = stagedFile
    )
}

private fun formatShareSize(bytes: Long): String {
    if (bytes < 1024L) return "$bytes B"
    val kb = bytes / 1024.0
    if (kb < 1024.0) return "%.1f KB".format(kb)
    val mb = kb / 1024.0
    return "%.1f MB".format(mb)
}
