package dev.rokbot.app.ui.detail

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.BotTemplateItem
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.RokBotSegmentedTabs
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.SquircleSheetShape
import dev.rokbot.app.ui.components.blockModalSheetBottomBounce
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch
import kotlinx.serialization.json.jsonObject

internal fun extractTemplateShareId(rawInput: String): String {
    val clean = rawInput.trim()
    val idx = clean.indexOf("/templates/")
    return if (idx >= 0) {
        clean.substring(idx + "/templates/".length).substringBefore('?').substringBefore('/').trim()
    } else {
        clean
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BotShareSheet(
    agent: AgentSummary?,
    repository: ChatRepository,
    gatewayUrl: String?,
    initialTab: Int = if (agent != null) 0 else 1,
    onDismiss: () -> Unit,
    onImported: (AgentSummary) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()

    var tabIndex by remember { mutableIntStateOf(if (agent == null) 1 else initialTab.coerceIn(0, 1)) }
    var templates by remember { mutableStateOf<List<BotTemplateItem>>(emptyList()) }
    var loadingTemplates by remember { mutableStateOf(true) }

    // Export fields
    var exportName by remember(agent?.id) { mutableStateOf(agent?.let { "${it.name} Template" }.orEmpty()) }
    var exportDesc by remember(agent?.id) { mutableStateOf(agent?.description.orEmpty()) }
    var exportPublic by remember { mutableStateOf(true) }
    var exporting by remember { mutableStateOf(false) }
    var lastShareUrl by remember { mutableStateOf<String?>(null) }

    // Import fields
    var importCodeOrJson by remember { mutableStateOf("") }
    var importBotName by remember { mutableStateOf("") }
    var importing by remember { mutableStateOf(false) }

    suspend fun reloadTemplates() {
        loadingTemplates = true
        templates = runCatching { repository.api.listBotTemplates() }.getOrDefault(emptyList())
        loadingTemplates = false
    }

    LaunchedEffect(Unit) { reloadTemplates() }

    fun copyUrl(url: String) {
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText("Bot Template URL", url))
        haptics.confirm()
        Toast.makeText(context, if (isZh) "已复制模板分享链接" else "Copied share URL", Toast.LENGTH_SHORT).show()
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape(RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.85f)
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Text(
                text = tr("Bot 模板分享与导入", "Bot Templates · Share & Import"),
                color = colors.textPrimary,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold
            )

            if (agent != null) {
                RokBotSegmentedTabs(
                    items = listOf("export", "import"),
                    selectedIndex = tabIndex,
                    onSelect = { tabIndex = it },
                    labelProvider = {
                        if (it == "export") (if (isZh) "导出与分享" else "Export & Share")
                        else (if (isZh) "导入模板" else "Import Template")
                    }
                )
            }

            if (tabIndex == 0 && agent != null) {
                Surface(
                    shape = SquircleShape(RokBotRadius.card),
                    color = colors.bgCard,
                    border = BorderStroke(RokBotSize.border, colors.border)
                ) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Text(
                            text = tr("导出为无密钥安全模板", "Export secret-free template"),
                            color = colors.textPrimary,
                            fontSize = 14.5.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                        Text(
                            text = tr(
                                "将自动剔除 API 密钥、Webhook Secret、Token 与凭证，仅保留人设指令、技能与结构。",
                                "Secrets, tokens, passwords, and webhook keys are stripped automatically."
                            ),
                            color = colors.textSecondary,
                            fontSize = 12.sp
                        )
                        OutlinedTextField(
                            value = exportName,
                            onValueChange = { exportName = it },
                            label = { Text(tr("模板名称", "Template Name")) },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth()
                        )
                        OutlinedTextField(
                            value = exportDesc,
                            onValueChange = { exportDesc = it },
                            label = { Text(tr("简介", "Description")) },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth()
                        )
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = exportPublic, onCheckedChange = { exportPublic = it })
                            Text(tr("生成公开分享链接 (/templates/:shareId)", "Generate public share link (/templates/:shareId)"), fontSize = 12.5.sp)
                        }
                        Button(
                            enabled = !exporting && exportName.isNotBlank(),
                            onClick = {
                                exporting = true
                                scope.launch {
                                    runCatching {
                                        repository.api.exportBotTemplate(
                                            agentId = agent.id,
                                            name = exportName.trim(),
                                            description = exportDesc.trim(),
                                            isPublic = exportPublic
                                        )
                                    }.onSuccess { res ->
                                        haptics.confirm()
                                        val shareId = res.template?.shareId
                                        val resolvedShareUrl = res.shareUrl
                                            ?: res.template?.shareUrl
                                            ?: shareId?.let { sid ->
                                                gatewayUrl?.trimEnd('/')?.takeIf { it.isNotBlank() }?.let { "$it/templates/$sid" }
                                                    ?: "/templates/$sid"
                                            }
                                        lastShareUrl = resolvedShareUrl
                                        if (!resolvedShareUrl.isNullOrBlank()) copyUrl(resolvedShareUrl)
                                        reloadTemplates()
                                    }.onFailure { err ->
                                        haptics.reject()
                                        Toast.makeText(context, err.message ?: "Export failed", Toast.LENGTH_SHORT).show()
                                    }
                                    exporting = false
                                }
                            },
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Icon(Icons.Rounded.IosShare, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text(if (exporting) tr("导出中…", "Exporting…") else tr("导出并复制分享链接", "Export & Copy Share Link"))
                        }

                        if (!lastShareUrl.isNullOrBlank()) {
                            Surface(
                                onClick = { copyUrl(lastShareUrl!!) },
                                shape = RoundedCornerShape(10.dp),
                                color = colors.bgSurface2
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(10.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Text(
                                        text = lastShareUrl!!,
                                        color = colors.blueAccent,
                                        fontSize = 12.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f)
                                    )
                                    Icon(Icons.Rounded.ContentCopy, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(16.dp))
                                }
                            }
                        }
                    }
                }
            } else {
                Surface(
                    shape = SquircleShape(RokBotRadius.card),
                    color = colors.bgCard,
                    border = BorderStroke(RokBotSize.border, colors.border)
                ) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        OutlinedTextField(
                            value = importCodeOrJson,
                            onValueChange = { importCodeOrJson = it },
                            label = { Text(tr("分享 ID / 链接 或 模板 JSON", "Share ID / URL or Template JSON")) },
                            minLines = 2,
                            maxLines = 4,
                            modifier = Modifier.fillMaxWidth()
                        )
                        OutlinedTextField(
                            value = importBotName,
                            onValueChange = { importBotName = it },
                            label = { Text(tr("新 Bot 名称（可选）", "New Bot Name (optional)")) },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth()
                        )
                        Button(
                            enabled = !importing && importCodeOrJson.isNotBlank(),
                            onClick = {
                                importing = true
                                val trimmed = importCodeOrJson.trim()
                                scope.launch {
                                    runCatching {
                                        if (trimmed.startsWith("{")) {
                                            val obj = HostEventDecoder.json.parseToJsonElement(trimmed).jsonObject
                                            repository.api.importBotTemplate(
                                                templateJson = obj,
                                                name = importBotName.trim().takeIf { it.isNotEmpty() }
                                            )
                                        } else {
                                            repository.api.importBotTemplate(
                                                shareId = extractTemplateShareId(trimmed),
                                                name = importBotName.trim().takeIf { it.isNotEmpty() }
                                            )
                                        }
                                    }.onSuccess { created ->
                                        haptics.confirm()
                                        repository.refreshHomeFromHost()
                                        if (created != null) {
                                            onImported(created)
                                        } else {
                                            Toast.makeText(context, if (isZh) "已导入模板" else "Template imported", Toast.LENGTH_SHORT).show()
                                            onDismiss()
                                        }
                                    }.onFailure { err ->
                                        haptics.reject()
                                        Toast.makeText(context, err.message ?: "Import failed", Toast.LENGTH_LONG).show()
                                    }
                                    importing = false
                                }
                            },
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Text(if (importing) tr("导入中…", "Importing…") else tr("导入并创建 Bot", "Import & Create Bot"))
                        }
                    }
                }
            }

            Text(
                text = tr("已保存与公开模板 (${templates.size})", "Saved & Public Templates (${templates.size})"),
                color = colors.textMuted,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold
            )

            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .blockModalSheetBottomBounce(),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                if (loadingTemplates) {
                    item {
                        Box(Modifier.fillMaxWidth().padding(20.dp), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(strokeWidth = 2.dp)
                        }
                    }
                } else {
                    items(templates, key = { it.id }) { tpl ->
                        Surface(
                            shape = SquircleShape(RokBotRadius.card),
                            color = colors.bgCard,
                            border = BorderStroke(RokBotSize.border, colors.border)
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(tpl.name, color = colors.textPrimary, fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text(
                                        text = "${tpl.skills.size} ${tr("技能", "skills")} · ${tpl.automations.size} ${tr("任务", "routines")}",
                                        color = colors.textMuted,
                                        fontSize = 11.5.sp
                                    )
                                }
                                tpl.shareUrl?.let { url ->
                                    IconButton(onClick = { copyUrl(url) }) {
                                        Icon(Icons.Rounded.ContentCopy, contentDescription = tr("复制链接", "Copy link"), tint = colors.blueAccent, modifier = Modifier.size(18.dp))
                                    }
                                }
                                TextButton(
                                    enabled = !importing,
                                    onClick = {
                                        importing = true
                                        scope.launch {
                                            runCatching { repository.api.importBotTemplate(templateId = tpl.id) }
                                                .onSuccess { created ->
                                                    haptics.confirm()
                                                    repository.refreshHomeFromHost()
                                                    if (created != null) onImported(created)
                                                }
                                                .onFailure { Toast.makeText(context, it.message ?: "Import failed", Toast.LENGTH_SHORT).show() }
                                            importing = false
                                        }
                                    }
                                ) {
                                    Text(tr("使用", "Use"), fontSize = 12.5.sp)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
