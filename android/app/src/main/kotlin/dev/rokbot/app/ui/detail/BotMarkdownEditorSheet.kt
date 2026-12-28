package dev.rokbot.app.ui.detail

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import dev.rokbot.app.data.model.BotMemoryEntry
import dev.rokbot.app.ui.chat.RokBotMarkdown
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.holdBackSwipeWhileDragging
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize

/** Strips lightweight Markdown syntax characters for clean single-line list subtitles. */
internal fun stripMarkdownForSubtitle(raw: String): String = raw
    .replace(Regex("^\\s{0,3}#{1,6}\\s+", RegexOption.MULTILINE), "")
    .replace(Regex("^\\s*[-*+]\\s+(?:\\[[ xX]]\\s+)?", RegexOption.MULTILINE), "")
    .replace(Regex("^\\s*>\\s?", RegexOption.MULTILINE), "")
    .replace(Regex("`([^`]*)`"), "$1")
    .replace(Regex("\\*\\*([^*]+)\\*\\*"), "$1")
    .replace(Regex("__([^_]+)__"), "$1")
    .replace(Regex("(?<!\\*)\\*([^*\\n]+)\\*(?!\\*)"), "$1")
    .replace(Regex("\\s+"), " ")
    .trim()

/** Applies a Markdown wrap/prefix edit to a [TextFieldValue], preserving selection cleanly. */
internal fun applyMarkdownSnippet(
    value: TextFieldValue,
    prefix: String,
    suffix: String = "",
    placeholder: String = "",
    lineStart: Boolean = false
): TextFieldValue {
    val text = value.text
    val start = value.selection.min.coerceIn(0, text.length)
    val end = value.selection.max.coerceIn(start, text.length)
    val selected = text.substring(start, end)
    return if (lineStart && selected.isEmpty()) {
        val prevNewline = text.lastIndexOf('\n', (start - 1).coerceAtLeast(0))
        val insertPos = if (start == 0) 0 else if (prevNewline >= 0) prevNewline + 1 else 0
        val updated = text.substring(0, insertPos) + prefix + text.substring(insertPos)
        TextFieldValue(updated, TextRange(start + prefix.length))
    } else if (selected.isNotEmpty()) {
        val replacement = prefix + selected + suffix
        val updated = text.substring(0, start) + replacement + text.substring(end)
        TextFieldValue(updated, TextRange(start + prefix.length, start + prefix.length + selected.length))
    } else {
        val replacement = prefix + placeholder + suffix
        val updated = text.substring(0, start) + replacement + text.substring(end)
        val selStart = start + prefix.length
        TextFieldValue(updated, TextRange(selStart, selStart + placeholder.length))
    }
}

@Composable
fun BotMarkdownEditorSheet(
    title: String,
    subtitle: String = "",
    initialContent: String,
    maxChars: Int = 20_000,
    placeholder: String = "",
    loading: Boolean = false,
    saving: Boolean = false,
    readOnly: Boolean = false,
    readOnlyBanner: String? = null,
    loadError: String? = null,
    memoryEntries: List<BotMemoryEntry> = emptyList(),
    budgetChars: Int? = null,
    usedChars: Int? = null,
    learnEnabled: Boolean? = null,
    onToggleLearnEnabled: ((Boolean) -> Unit)? = null,
    sharedMemoryAccess: String? = null,
    onChangeSharedMemoryAccess: ((String) -> Unit)? = null,
    externalProviderEnabled: Boolean? = null,
    onToggleExternalProviderEnabled: ((Boolean) -> Unit)? = null,
    externalProviderLabel: String? = null,
    extracting: Boolean = false,
    onExtractNow: (() -> Unit)? = null,
    dreaming: Boolean = false,
    onRunDream: (() -> Unit)? = null,
    onTogglePinEntry: ((BotMemoryEntry) -> Unit)? = null,
    onToggleArchiveEntry: ((BotMemoryEntry) -> Unit)? = null,
    onDeleteEntry: ((BotMemoryEntry) -> Unit)? = null,
    onAddMemoryEntry: ((category: String, content: String) -> Unit)? = null,
    onReload: (() -> Unit)? = null,
    onDismiss: () -> Unit,
    onSave: (String) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()

    var baseline by remember(initialContent, loading) { mutableStateOf(initialContent) }
    var fieldValue by remember(initialContent, loading) {
        mutableStateOf(TextFieldValue(initialContent, TextRange(initialContent.length)))
    }
    var isPreviewMode by remember(readOnly) {
        mutableStateOf(readOnly || initialContent.isNotBlank())
    }
    var showArchivedEntries by remember { mutableStateOf(false) }
    var addingEntry by remember { mutableStateOf(false) }
    var newEntryCategory by remember { mutableStateOf("fact") }
    var newEntryContent by remember { mutableStateOf("") }
    var showDiscardAlert by remember { mutableStateOf(false) }

    LaunchedEffect(initialContent) {
        if (!loading && fieldValue.text == baseline && initialContent != baseline) {
            baseline = initialContent
            fieldValue = TextFieldValue(initialContent, TextRange(initialContent.length))
            if (isPreviewMode.not() && initialContent.isNotBlank() && readOnly) {
                isPreviewMode = true
            }
        }
    }

    val isDirty = !readOnly && !loading && fieldValue.text != baseline
    val lineCount = remember(fieldValue.text) {
        if (fieldValue.text.isEmpty()) 0 else fieldValue.text.count { it == '\n' } + 1
    }

    fun copyToClipboard(raw: String) {
        if (raw.isBlank()) return
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText(title, raw))
        haptics.confirm()
        Toast.makeText(context, if (isZh) "已复制 Markdown" else "Copied Markdown", Toast.LENGTH_SHORT).show()
    }

    fun requestClose() {
        if (saving) return
        if (isDirty) showDiscardAlert = true else onDismiss()
    }

    Dialog(
        onDismissRequest = { requestClose() },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false
        )
    ) {
        val dialogView = LocalView.current
        DisposableEffect(dialogView) {
            (dialogView.parent as? DialogWindowProvider)?.window?.let { w ->
                @Suppress("DEPRECATION")
                w.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
            }
            onDispose {}
        }

        BackHandler(enabled = !saving) { requestClose() }

        Surface(
            modifier = Modifier.fillMaxSize(),
            color = colors.bgPaper
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
            ) {
                // Top Bar
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    CircleIconButton(
                        icon = Icons.AutoMirrored.Rounded.ArrowBack,
                        contentDescription = tr("返回", "Back"),
                        onClick = { requestClose() }
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = title,
                            color = colors.textPrimary,
                            fontSize = 17.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        if (subtitle.isNotBlank()) {
                            Text(
                                text = subtitle,
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                    if (onReload != null) {
                        IconButton(
                            onClick = { haptics.tick(); onReload() },
                            enabled = !loading && !saving,
                            modifier = Modifier.size(36.dp)
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Refresh,
                                contentDescription = tr("刷新", "Reload"),
                                tint = colors.textSecondary,
                                modifier = Modifier.size(19.dp)
                            )
                        }
                    }
                    if (!readOnly) {
                        Button(
                            enabled = !loading && !saving && isDirty,
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.accent,
                                contentColor = colors.accentText
                            ),
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                            modifier = Modifier.height(34.dp),
                            onClick = {
                                haptics.confirm()
                                onSave(fieldValue.text.trim())
                            }
                        ) {
                            if (saving) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(14.dp),
                                    strokeWidth = 2.dp,
                                    color = colors.accentText
                                )
                                Spacer(Modifier.width(6.dp))
                            }
                            Text(tr("保存", "Save"), fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }

                // Mode toggle + copy / revert strip
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    if (!readOnly) {
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = colors.bgSurface2
                        ) {
                            Row(modifier = Modifier.padding(2.dp)) {
                                listOf(true to tr("预览", "Preview"), false to tr("编辑", "Edit")).forEach { (preview, label) ->
                                    val active = isPreviewMode == preview
                                    Surface(
                                        onClick = {
                                            haptics.tick()
                                            isPreviewMode = preview
                                        },
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        color = if (active) colors.bgCard else androidx.compose.ui.graphics.Color.Transparent,
                                        shadowElevation = if (active) 1.dp else 0.dp
                                    ) {
                                        Text(
                                            text = label,
                                            color = if (active) colors.textPrimary else colors.textMuted,
                                            fontSize = 12.5.sp,
                                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 5.dp)
                                        )
                                    }
                                }
                            }
                        }
                    }
                    Spacer(Modifier.weight(1f))
                    if (isDirty) {
                        TextButton(
                            onClick = {
                                haptics.tick()
                                fieldValue = TextFieldValue(baseline, TextRange(baseline.length))
                            },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp)
                        ) {
                            Icon(Icons.Rounded.Undo, contentDescription = null, modifier = Modifier.size(15.dp))
                            Spacer(Modifier.width(4.dp))
                            Text(tr("还原", "Revert"), fontSize = 12.sp)
                        }
                    }
                    IconButton(
                        onClick = { copyToClipboard(fieldValue.text) },
                        enabled = fieldValue.text.isNotBlank(),
                        modifier = Modifier.size(32.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ContentCopy,
                            contentDescription = tr("复制", "Copy"),
                            tint = colors.textSecondary,
                            modifier = Modifier.size(16.dp)
                        )
                    }
                }

                if (readOnly && !readOnlyBanner.isNullOrBlank()) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.bgSurface2,
                        border = BorderStroke(RokBotSize.border, colors.border),
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 4.dp)
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Icon(Icons.Rounded.Info, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(16.dp))
                            Text(readOnlyBanner, color = colors.textSecondary, fontSize = 12.sp, modifier = Modifier.weight(1f))
                        }
                    }
                }

                if (!loadError.isNullOrBlank()) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.danger.copy(alpha = if (colors.isDark) 0.16f else 0.08f),
                        border = BorderStroke(RokBotSize.border, colors.danger.copy(alpha = 0.35f)),
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 4.dp)
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Text(loadError, color = colors.danger, fontSize = 12.5.sp, modifier = Modifier.weight(1f))
                            if (onReload != null) {
                                TextButton(onClick = onReload) {
                                    Text(tr("重试", "Retry"), color = colors.textPrimary)
                                }
                            }
                        }
                    }
                }

                if (loading) {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth(),
                        contentAlignment = Alignment.Center
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(26.dp), strokeWidth = 2.4.dp)
                    }
                } else if (isPreviewMode || readOnly) {
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 16.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        Surface(
                            shape = RoundedCornerShape(16.dp),
                            color = colors.bgCard,
                            border = BorderStroke(RokBotSize.border, colors.border),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            if (fieldValue.text.isBlank()) {
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 16.dp, vertical = 28.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(10.dp)
                                ) {
                                    Text(
                                        text = placeholder.ifBlank { tr("暂无内容", "Empty document") },
                                        color = colors.textMuted,
                                        fontSize = 13.5.sp
                                    )
                                    if (!readOnly) {
                                        FilledTonalButton(onClick = { isPreviewMode = false }) {
                                            Icon(Icons.Rounded.Edit, contentDescription = null, modifier = Modifier.size(16.dp))
                                            Spacer(Modifier.width(6.dp))
                                            Text(tr("开始编辑", "Start editing"))
                                        }
                                    }
                                }
                            } else {
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 14.dp, vertical = 12.dp)
                                ) {
                                    RokBotMarkdown(
                                        content = fieldValue.text,
                                        textColor = colors.textPrimary
                                    )
                                }
                            }
                        }

                        val hasMemoryV2Controls = onToggleLearnEnabled != null || onExtractNow != null || onRunDream != null || onAddMemoryEntry != null || memoryEntries.isNotEmpty()
                        if (hasMemoryV2Controls) {
                            val activeEntries = memoryEntries.filter { it.status == "active" }
                            val archivedEntries = memoryEntries.filter { it.status != "active" }
                            val shownEntries = if (showArchivedEntries) archivedEntries else activeEntries

                            if (onToggleLearnEnabled != null || onExtractNow != null || onRunDream != null) {
                                Surface(
                                    shape = RoundedCornerShape(14.dp),
                                    color = colors.bgCard,
                                    border = BorderStroke(RokBotSize.border, colors.border),
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 12.dp, vertical = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                                    ) {
                                        if (learnEnabled != null && onToggleLearnEnabled != null) {
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                                            ) {
                                                Switch(
                                                    checked = learnEnabled,
                                                    onCheckedChange = {
                                                        haptics.tick()
                                                        onToggleLearnEnabled(it)
                                                    }
                                                )
                                                Text(
                                                    text = tr("自动学习", "Auto-learn"),
                                                    color = colors.textPrimary,
                                                    fontSize = 12.5.sp,
                                                    fontWeight = FontWeight.Medium
                                                )
                                            }
                                        }
                                        Spacer(Modifier.weight(1f))
                                        if (onExtractNow != null) {
                                            FilledTonalButton(
                                                onClick = { haptics.tick(); onExtractNow() },
                                                enabled = !extracting && !dreaming,
                                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                                modifier = Modifier.height(30.dp)
                                            ) {
                                                Text(
                                                    text = if (extracting) tr("提炼中…", "Extracting…") else tr("提炼", "Extract"),
                                                    fontSize = 11.5.sp
                                                )
                                            }
                                        }
                                        if (onRunDream != null) {
                                            FilledTonalButton(
                                                onClick = { haptics.tick(); onRunDream() },
                                                enabled = !dreaming && !extracting,
                                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                                modifier = Modifier.height(30.dp)
                                            ) {
                                                Text(
                                                    text = if (dreaming) tr("整理中…", "Dreaming…") else tr("整理", "Dream"),
                                                    fontSize = 11.5.sp
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                            if ((budgetChars != null && usedChars != null && budgetChars > 0) ||
                                (sharedMemoryAccess != null && onChangeSharedMemoryAccess != null) ||
                                (!externalProviderLabel.isNullOrBlank() && externalProviderLabel != "none" && externalProviderEnabled != null && onToggleExternalProviderEnabled != null)
                            ) {
                                Surface(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 6.dp),
                                    shape = RoundedCornerShape(12.dp),
                                    color = colors.bgCard,
                                    border = BorderStroke(1.dp, colors.border)
                                ) {
                                    Column(
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                        verticalArrangement = Arrangement.spacedBy(6.dp)
                                    ) {
                                        if (budgetChars != null && usedChars != null && budgetChars > 0) {
                                            val pct = (usedChars.toFloat() / budgetChars.toFloat()).coerceIn(0f, 1f)
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                                            ) {
                                                Text(
                                                    text = tr("容量", "Budget"),
                                                    color = colors.textMuted,
                                                    fontSize = 11.5.sp
                                                )
                                                LinearProgressIndicator(
                                                    progress = { pct },
                                                    modifier = Modifier.weight(1f).height(5.dp).clip(RoundedCornerShape(3.dp)),
                                                    color = if (pct >= 0.85f) colors.warning else colors.accent,
                                                    trackColor = colors.bgSurface2
                                                )
                                                Text(
                                                    text = "$usedChars/$budgetChars",
                                                    color = if (pct >= 0.85f) colors.warning else colors.textSecondary,
                                                    fontSize = 11.sp,
                                                    fontFamily = FontFamily.Monospace
                                                )
                                            }
                                        }
                                        if (sharedMemoryAccess != null && onChangeSharedMemoryAccess != null) {
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                                            ) {
                                                Text(
                                                    text = tr("全局记忆", "Shared"),
                                                    color = colors.textSecondary,
                                                    fontSize = 12.sp
                                                )
                                                Spacer(Modifier.weight(1f))
                                                listOf(
                                                    "read_write" to tr("读写", "R/W"),
                                                    "read_only" to tr("只读", "Read"),
                                                    "disabled" to tr("停用", "Off")
                                                ).forEach { (key, label) ->
                                                    val active = sharedMemoryAccess == key
                                                    Surface(
                                                        onClick = { haptics.tick(); onChangeSharedMemoryAccess(key) },
                                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                                        color = if (active) colors.accent else colors.bgSurface2
                                                    ) {
                                                        Text(
                                                            text = label,
                                                            color = if (active) colors.accentText else colors.textSecondary,
                                                            fontSize = 11.sp,
                                                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                        if (!externalProviderLabel.isNullOrBlank() && externalProviderLabel != "none" &&
                                            externalProviderEnabled != null && onToggleExternalProviderEnabled != null
                                        ) {
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                verticalAlignment = Alignment.CenterVertically
                                            ) {
                                                Text(
                                                    text = tr("外部插件: $externalProviderLabel", "Plugin: $externalProviderLabel"),
                                                    color = colors.textSecondary,
                                                    fontSize = 12.sp,
                                                    modifier = Modifier.weight(1f)
                                                )
                                                Switch(
                                                    checked = externalProviderEnabled,
                                                    onCheckedChange = { haptics.tick(); onToggleExternalProviderEnabled(it) }
                                                )
                                            }
                                        }
                                    }
                                }
                            }

                            Surface(
                                shape = RoundedCornerShape(16.dp),
                                color = colors.bgCard,
                                border = BorderStroke(RokBotSize.border, colors.border),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 14.dp, vertical = 12.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp)
                                ) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                                    ) {
                                        Surface(
                                            shape = RoundedCornerShape(RokBotRadius.pill),
                                            color = colors.bgSurface2
                                        ) {
                                            Row(modifier = Modifier.padding(2.dp)) {
                                                listOf(
                                                    false to tr("活跃 (${activeEntries.size})", "Active (${activeEntries.size})"),
                                                    true to tr("归档 (${archivedEntries.size})", "Archive (${archivedEntries.size})")
                                                ).forEach { (isArch, label) ->
                                                    val selected = showArchivedEntries == isArch
                                                    Surface(
                                                        onClick = { haptics.tick(); showArchivedEntries = isArch },
                                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                                        color = if (selected) colors.bgCard else androidx.compose.ui.graphics.Color.Transparent
                                                    ) {
                                                        Text(
                                                            text = label,
                                                            color = if (selected) colors.textPrimary else colors.textMuted,
                                                            fontSize = 11.5.sp,
                                                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                        Spacer(Modifier.weight(1f))
                                        if (onAddMemoryEntry != null) {
                                            TextButton(
                                                onClick = { haptics.tick(); addingEntry = !addingEntry },
                                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp)
                                            ) {
                                                Icon(
                                                    if (addingEntry) Icons.Rounded.Close else Icons.Rounded.Add,
                                                    contentDescription = null,
                                                    modifier = Modifier.size(15.dp)
                                                )
                                                Spacer(Modifier.width(3.dp))
                                                Text(if (addingEntry) tr("取消", "Cancel") else tr("新增", "Add"), fontSize = 12.sp)
                                            }
                                        }
                                    }

                                    AnimatedVisibility(visible = addingEntry && onAddMemoryEntry != null) {
                                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                            val cats = listOf(
                                                "profile" to tr("画像", "Profile"),
                                                "preference" to tr("偏好", "Pref"),
                                                "feedback" to tr("纠偏", "Feedback"),
                                                "project" to tr("项目", "Project"),
                                                "fact" to tr("事实", "Fact"),
                                                "reference" to tr("参考", "Ref")
                                            )
                                            Row(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .horizontalScroll(rememberScrollState()),
                                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                                            ) {
                                                cats.forEach { (key, label) ->
                                                    val active = newEntryCategory == key
                                                    Surface(
                                                        onClick = { newEntryCategory = key },
                                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                                        color = if (active) colors.accent else colors.bgSurface2
                                                    ) {
                                                        Text(
                                                            text = label,
                                                            color = if (active) colors.accentText else colors.textSecondary,
                                                            fontSize = 11.5.sp,
                                                            fontWeight = FontWeight.Medium,
                                                            modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp)
                                                        )
                                                    }
                                                }
                                            }
                                            OutlinedTextField(
                                                value = newEntryContent,
                                                onValueChange = { newEntryContent = it },
                                                placeholder = { Text(tr("输入长期记忆事实或偏好…", "Enter durable fact or preference…"), fontSize = 13.sp) },
                                                modifier = Modifier.fillMaxWidth(),
                                                minLines = 2,
                                                maxLines = 4
                                            )
                                            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                                                Button(
                                                    onClick = {
                                                        val trimmed = newEntryContent.trim()
                                                        if (trimmed.isNotEmpty() && onAddMemoryEntry != null) {
                                                            haptics.confirm()
                                                            onAddMemoryEntry(newEntryCategory, trimmed)
                                                            newEntryContent = ""
                                                            addingEntry = false
                                                        }
                                                    },
                                                    enabled = newEntryContent.isNotBlank(),
                                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
                                                    modifier = Modifier.height(32.dp)
                                                ) {
                                                    Text(tr("添加", "Add"), fontSize = 12.sp)
                                                }
                                            }
                                        }
                                    }

                                    if (shownEntries.isEmpty()) {
                                        Text(
                                            text = if (showArchivedEntries) {
                                                tr("暂无归档或已替代条目", "No archived or superseded entries")
                                            } else {
                                                tr("暂无活跃结构化记忆条目", "No active structured memory items")
                                            },
                                            color = colors.textMuted,
                                            fontSize = 12.5.sp,
                                            modifier = Modifier.padding(vertical = 8.dp)
                                        )
                                    } else {
                                        shownEntries.forEachIndexed { idx, entry ->
                                            if (idx > 0) HorizontalDivider(color = colors.border)
                                            Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                                                Row(
                                                    modifier = Modifier.fillMaxWidth(),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                                                ) {
                                                    Surface(
                                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                                        color = colors.bgSurface2
                                                    ) {
                                                        Text(
                                                            text = entry.category.ifBlank { entry.kind ?: "fact" },
                                                            color = colors.textPrimary,
                                                            fontSize = 10.5.sp,
                                                            fontWeight = FontWeight.SemiBold,
                                                            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp)
                                                        )
                                                    }
                                                    Text(
                                                        text = "${(entry.confidence * 100).toInt()}%",
                                                        color = colors.textMuted,
                                                        fontSize = 10.5.sp,
                                                        fontFamily = FontFamily.Monospace
                                                    )
                                                    if (entry.evidenceCount > 1) {
                                                        Text(
                                                            text = "×${entry.evidenceCount}",
                                                            color = colors.textMuted,
                                                            fontSize = 10.5.sp,
                                                            fontFamily = FontFamily.Monospace
                                                        )
                                                    }
                                                    if (entry.pinned) {
                                                        Icon(Icons.Rounded.PushPin, contentDescription = null, tint = colors.textPrimary, modifier = Modifier.size(12.dp))
                                                    }
                                                    if (entry.status == "superseded") {
                                                        Text(tr("已替代", "Superseded"), color = colors.textMuted, fontSize = 10.sp)
                                                    }
                                                    Spacer(Modifier.weight(1f))
                                                    if (onTogglePinEntry != null) {
                                                        IconButton(
                                                            onClick = { haptics.tick(); onTogglePinEntry(entry) },
                                                            modifier = Modifier.size(28.dp)
                                                        ) {
                                                            Icon(
                                                                if (entry.pinned) Icons.Rounded.PushPin else Icons.Rounded.OutlinedFlag,
                                                                contentDescription = tr("置顶", "Pin"),
                                                                tint = if (entry.pinned) colors.textPrimary else colors.textMuted,
                                                                modifier = Modifier.size(15.dp)
                                                            )
                                                        }
                                                    }
                                                    if (onToggleArchiveEntry != null) {
                                                        IconButton(
                                                            onClick = { haptics.tick(); onToggleArchiveEntry(entry) },
                                                            modifier = Modifier.size(28.dp)
                                                        ) {
                                                            Icon(
                                                                if (entry.status == "active") Icons.Rounded.Inventory2 else Icons.Rounded.Restore,
                                                                contentDescription = if (entry.status == "active") tr("归档", "Archive") else tr("恢复", "Restore"),
                                                                tint = colors.textSecondary,
                                                                modifier = Modifier.size(15.dp)
                                                            )
                                                        }
                                                    }
                                                    if (onDeleteEntry != null) {
                                                        IconButton(
                                                            onClick = { haptics.tick(); onDeleteEntry(entry) },
                                                            modifier = Modifier.size(28.dp)
                                                        ) {
                                                            Icon(
                                                                Icons.Rounded.DeleteOutline,
                                                                contentDescription = tr("删除", "Delete"),
                                                                tint = colors.danger,
                                                                modifier = Modifier.size(15.dp)
                                                            )
                                                        }
                                                    }
                                                }
                                                if (!entry.title.isNullOrBlank()) {
                                                    Text(
                                                        text = entry.title,
                                                        color = colors.textSecondary,
                                                        fontSize = 12.sp,
                                                        fontWeight = FontWeight.SemiBold
                                                    )
                                                }
                                                RokBotMarkdown(
                                                    content = entry.content,
                                                    textColor = colors.textPrimary
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Spacer(Modifier.height(16.dp))
                    }
                } else {
                    // Markdown formatting toolbar
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .holdBackSwipeWhileDragging()
                            .horizontalScroll(rememberScrollState())
                            .padding(horizontal = 16.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        val actions = listOf(
                            Triple("H2", { applyMarkdownSnippet(fieldValue, "## ", lineStart = true) }, tr("二级标题", "Heading")),
                            Triple("B", { applyMarkdownSnippet(fieldValue, "**", "**", if (isZh) "粗体" else "bold") }, tr("粗体", "Bold")),
                            Triple("I", { applyMarkdownSnippet(fieldValue, "*", "*", if (isZh) "斜体" else "italic") }, tr("斜体", "Italic")),
                            Triple("•", { applyMarkdownSnippet(fieldValue, "- ", lineStart = true) }, tr("列表", "List")),
                            Triple("☐", { applyMarkdownSnippet(fieldValue, "- [ ] ", lineStart = true) }, tr("待办", "Checklist")),
                            Triple("</>", { applyMarkdownSnippet(fieldValue, "`", "`", "code") }, tr("行内代码", "Code")),
                            Triple("```", { applyMarkdownSnippet(fieldValue, "\n```\n", "\n```\n", "code") }, tr("代码块", "Code block")),
                            Triple("❝", { applyMarkdownSnippet(fieldValue, "> ", lineStart = true) }, tr("引用", "Quote")),
                            Triple("—", { applyMarkdownSnippet(fieldValue, "\n---\n") }, tr("分割线", "Divider"))
                        )
                        actions.forEach { (chipLabel, transform, desc) ->
                            Surface(
                                onClick = {
                                    haptics.tick()
                                    val next = transform()
                                    if (next.text.length <= maxChars) {
                                        fieldValue = next
                                    }
                                },
                                shape = RoundedCornerShape(8.dp),
                                color = colors.bgSurface2,
                                border = BorderStroke(RokBotSize.border, colors.border)
                            ) {
                                Text(
                                    text = chipLabel,
                                    color = colors.textPrimary,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    fontFamily = FontFamily.Monospace,
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                                )
                            }
                        }
                    }

                    // Spacious Markdown Editor surface
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = colors.bgCard,
                        border = BorderStroke(RokBotSize.border, colors.border),
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp)
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .verticalScroll(rememberScrollState())
                                .padding(horizontal = 14.dp, vertical = 12.dp)
                        ) {
                            if (fieldValue.text.isEmpty() && placeholder.isNotBlank()) {
                                Text(
                                    text = placeholder,
                                    color = colors.textMuted,
                                    fontSize = 14.sp,
                                    lineHeight = 22.sp
                                )
                            }
                            BasicTextField(
                                value = fieldValue,
                                onValueChange = { next ->
                                    if (next.text.length <= maxChars) {
                                        fieldValue = next
                                    } else {
                                        fieldValue = next.copy(text = next.text.take(maxChars))
                                    }
                                },
                                enabled = !saving,
                                textStyle = TextStyle(
                                    color = colors.textPrimary,
                                    fontSize = 14.5.sp,
                                    lineHeight = 22.sp,
                                    fontFamily = FontFamily.Monospace
                                ),
                                cursorBrush = SolidColor(colors.textPrimary),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .defaultMinSize(minHeight = 280.dp)
                            )
                        }
                    }
                }

                // Footer status line
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 18.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        text = tr("支持 Markdown 格式", "Markdown supported"),
                        color = colors.textMuted,
                        fontSize = 11.5.sp
                    )
                    Text(
                        text = "${fieldValue.text.length}/$maxChars · $lineCount ${tr("行", "lines")}",
                        color = colors.textMuted,
                        fontSize = 11.5.sp,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }
        }
    }

    if (showDiscardAlert) {
        AlertDialog(
            onDismissRequest = { showDiscardAlert = false },
            containerColor = colors.bgCard,
            title = { Text(tr("放弃未保存的修改？", "Discard unsaved changes?"), color = colors.textPrimary) },
            text = { Text(tr("关闭后当前修改将会丢失。", "Your edits will be lost if you close now."), color = colors.textSecondary) },
            confirmButton = {
                TextButton(onClick = {
                    showDiscardAlert = false
                    onDismiss()
                }) { Text(tr("放弃", "Discard"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(onClick = { showDiscardAlert = false }) { Text(tr("继续编辑", "Keep editing")) }
            }
        )
    }
}
