package dev.rokbot.app.ui.settings

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.PersistableBundle
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.VaultSecretItem
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.RokBotSegmentedTabs
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch

/**
 * Encrypted Vault Secrets manager (`/local/secrets*`).
 * Revealed plaintext values live ONLY in ephemeral Compose state and are scrubbed on dispose.
 */
internal fun buildSensitiveSecretClipData(label: String, secretValue: String): ClipData {
    return ClipData.newPlainText(label, secretValue).apply {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            description.extras = (description.extras ?: PersistableBundle()).apply {
                putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
            }
        }
    }
}

@Composable
fun VaultScreen(
    repository: ChatRepository,
    initialAgentId: String? = null,
    onBack: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val homeState by repository.homeState.collectAsState()

    var scopeFilter by remember(initialAgentId) {
        mutableStateOf(if (!initialAgentId.isNullOrBlank()) "agent" else "all")
    }
    var secrets by remember { mutableStateOf<List<VaultSecretItem>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var revealingId by remember { mutableStateOf<String?>(null) }
    val ephemeralRevealed = remember { mutableStateMapOf<String, String>() }

    var editingSecret by remember { mutableStateOf<VaultSecretItem?>(null) }
    var creatingSecret by remember { mutableStateOf(false) }
    var pendingDelete by remember { mutableStateOf<VaultSecretItem?>(null) }

    // Scrub revealed plaintexts whenever leaving the Vault screen.
    DisposableEffect(Unit) {
        onDispose {
            ephemeralRevealed.clear()
        }
    }

    suspend fun reload() {
        loading = true
        val apiScope = if (scopeFilter == "all") null else scopeFilter
        secrets = runCatching {
            repository.api.listVaultSecrets(scope = apiScope, agentId = initialAgentId)
        }.getOrDefault(emptyList())
        loading = false
    }

    LaunchedEffect(scopeFilter, initialAgentId) { reload() }

    Scaffold(
        containerColor = if (colors.isDark) colors.bgPaper else colors.bgSidebar,
        topBar = {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .statusBarsPadding()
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
                        text = tr("密钥保险库", "Vault Secrets"),
                        color = colors.textPrimary,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold
                    )
                    Text(
                        text = tr("端到端加密存储 · 明文仅临时内存显示", "Encrypted at rest · No plaintext caching"),
                        color = colors.textMuted,
                        fontSize = 11.5.sp
                    )
                }
                Button(
                    onClick = { creatingSecret = true },
                    shape = RoundedCornerShape(RokBotRadius.pill)
                ) {
                    Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(tr("添加", "Add"), fontSize = 13.sp)
                }
            }
        }
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            val scopeTabs = listOf("all", "global", "agent")
            RokBotSegmentedTabs(
                items = scopeTabs,
                selectedIndex = scopeTabs.indexOf(scopeFilter).coerceAtLeast(0),
                onSelect = { idx ->
                    haptics.tick()
                    scopeFilter = scopeTabs[idx]
                },
                labelProvider = { key ->
                    when (key) {
                        "global" -> if (isZh) "全局" else "Global"
                        "agent" -> if (isZh) "指定 Bot" else "Agent"
                        else -> if (isZh) "全部" else "All"
                    }
                }
            )

            when {
                loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(strokeWidth = 2.5.dp)
                }
                secrets.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Icon(Icons.Rounded.Key, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(34.dp))
                        Text(tr("暂无密钥条目", "No vault secrets stored"), color = colors.textSecondary, fontSize = 14.sp)
                    }
                }
                else -> {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(bottom = 24.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        items(secrets, key = { it.id }) { sec ->
                            val revealed = ephemeralRevealed[sec.id]
                            val agentName = sec.agentId?.let { aid ->
                                homeState.agents.find { it.id == aid }?.name ?: aid
                            }
                            Surface(
                                shape = SquircleShape(RokBotRadius.card),
                                color = colors.bgCard,
                                border = BorderStroke(RokBotSize.border, colors.border)
                            ) {
                                Column(
                                    modifier = Modifier.padding(14.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(sec.name, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                                Surface(
                                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                                    color = colors.bgSurface2
                                                ) {
                                                    Text(
                                                        text = if (sec.scope == "agent") (agentName ?: "Agent") else tr("全局", "Global"),
                                                        color = colors.textSecondary,
                                                        fontSize = 11.sp,
                                                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp)
                                                    )
                                                }
                                                sec.envVarName?.takeIf { it.isNotBlank() }?.let { env ->
                                                    Text(
                                                        text = env,
                                                        color = colors.textSecondary,
                                                        fontSize = 11.5.sp,
                                                        fontFamily = FontFamily.Monospace
                                                    )
                                                }
                                            }
                                        }
                                        IconButton(onClick = {
                                            if (revealed != null) {
                                                ephemeralRevealed.remove(sec.id)
                                            } else {
                                                revealingId = sec.id
                                                scope.launch {
                                                    runCatching { repository.api.revealVaultSecret(sec.id) }
                                                        .onSuccess { plain ->
                                                            haptics.tick()
                                                            ephemeralRevealed[sec.id] = plain
                                                        }
                                                        .onFailure {
                                                            Toast.makeText(context, it.message ?: "Reveal failed", Toast.LENGTH_SHORT).show()
                                                        }
                                                    revealingId = null
                                                }
                                            }
                                        }) {
                                            if (revealingId == sec.id) {
                                                CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                                            } else {
                                                Icon(
                                                    imageVector = if (revealed != null) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                                    contentDescription = tr("显示/隐藏", "Reveal/Hide"),
                                                    tint = colors.textSecondary,
                                                    modifier = Modifier.size(18.dp)
                                                )
                                            }
                                        }
                                        IconButton(onClick = { editingSecret = sec }) {
                                            Icon(Icons.Rounded.Edit, contentDescription = tr("编辑", "Edit"), tint = colors.textSecondary, modifier = Modifier.size(18.dp))
                                        }
                                        IconButton(onClick = { pendingDelete = sec }) {
                                            Icon(Icons.Rounded.DeleteOutline, contentDescription = tr("删除", "Delete"), tint = colors.danger, modifier = Modifier.size(18.dp))
                                        }
                                    }

                                    if (sec.description.isNotBlank()) {
                                        Text(sec.description, color = colors.textSecondary, fontSize = 12.5.sp)
                                    }

                                    Surface(
                                        shape = RoundedCornerShape(10.dp),
                                        color = colors.bgSurface2
                                    ) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 10.dp, vertical = 8.dp),
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            Text(
                                                text = revealed ?: "••••••••••••••••••••",
                                                color = colors.textPrimary,
                                                fontSize = 12.5.sp,
                                                fontFamily = FontFamily.Monospace,
                                                maxLines = 2,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f)
                                            )
                                            if (revealed != null) {
                                                IconButton(
                                                    onClick = {
                                                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                                        cm?.setPrimaryClip(buildSensitiveSecretClipData(sec.name, revealed))
                                                        haptics.confirm()
                                                        Toast.makeText(context, if (isZh) "已复制密钥" else "Copied secret", Toast.LENGTH_SHORT).show()
                                                    },
                                                    modifier = Modifier.size(28.dp)
                                                ) {
                                                    Icon(Icons.Rounded.ContentCopy, contentDescription = tr("复制", "Copy"), tint = colors.textPrimary, modifier = Modifier.size(16.dp))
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
        }
    }

    if (creatingSecret || editingSecret != null) {
        val current = editingSecret
        val selectableBots = remember(homeState.agents) { homeState.agents.filter { !it.isGroup } }
        var name by remember(current?.id, current?.updatedAtMs, creatingSecret) { mutableStateOf(current?.name.orEmpty()) }
        var value by remember(current?.id, current?.updatedAtMs, creatingSecret) { mutableStateOf("") }
        var showValue by remember(current?.id, current?.updatedAtMs, creatingSecret) { mutableStateOf(false) }
        var loadingCurrentValue by remember(current?.id, current?.updatedAtMs, creatingSecret) { mutableStateOf(false) }
        var scopeVal by remember(current?.id, current?.updatedAtMs, creatingSecret, initialAgentId) {
            mutableStateOf(current?.scope ?: if (!initialAgentId.isNullOrBlank()) "agent" else "global")
        }
        var targetAgentId by remember(current?.id, current?.updatedAtMs, creatingSecret, initialAgentId) {
            mutableStateOf(current?.agentId ?: initialAgentId ?: selectableBots.firstOrNull()?.id.orEmpty())
        }
        var botDropdownExpanded by remember(current?.id, current?.updatedAtMs, creatingSecret) { mutableStateOf(false) }
        var envVarName by remember(current?.id, current?.updatedAtMs, creatingSecret) { mutableStateOf(current?.envVarName.orEmpty()) }
        var description by remember(current?.id, current?.updatedAtMs, creatingSecret) { mutableStateOf(current?.description.orEmpty()) }
        var saving by remember(current?.id, current?.updatedAtMs, creatingSecret) { mutableStateOf(false) }

        AlertDialog(
            onDismissRequest = { if (!saving) { creatingSecret = false; editingSecret = null } },
            containerColor = colors.bgCard,
            title = { Text(if (current == null) tr("新增密钥", "New Secret") else tr("编辑密钥", "Edit Secret"), color = colors.textPrimary) },
            text = {
                Column(
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    OutlinedTextField(
                        value = name,
                        onValueChange = { name = it },
                        label = { Text(tr("名称 *", "Name *")) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = value,
                        onValueChange = { value = it },
                        label = {
                            Text(
                                if (current == null) (if (isZh) "密钥值 *" else "Secret Value *")
                                else (if (isZh) "新密钥值（留空则保持不变）" else "New Value (leave blank to keep)")
                            )
                        },
                        singleLine = true,
                        visualTransformation = if (showValue) VisualTransformation.None else PasswordVisualTransformation(),
                        trailingIcon = {
                            IconButton(onClick = { showValue = !showValue }) {
                                Icon(if (showValue) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility, contentDescription = null)
                            }
                        },
                        modifier = Modifier.fillMaxWidth()
                    )
                    if (current != null) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.End
                        ) {
                            TextButton(
                                enabled = !loadingCurrentValue && !saving,
                                onClick = {
                                    val cached = ephemeralRevealed[current.id]
                                    if (cached != null) {
                                        value = cached
                                        showValue = true
                                    } else {
                                        loadingCurrentValue = true
                                        scope.launch {
                                            runCatching { repository.api.revealVaultSecret(current.id) }
                                                .onSuccess { plain ->
                                                    ephemeralRevealed[current.id] = plain
                                                    value = plain
                                                    showValue = true
                                                }
                                                .onFailure { err ->
                                                    Toast.makeText(context, err.message ?: "Reveal failed", Toast.LENGTH_SHORT).show()
                                                }
                                            loadingCurrentValue = false
                                        }
                                    }
                                },
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp)
                            ) {
                                Text(
                                    text = if (loadingCurrentValue) (if (isZh) "载入中…" else "Loading…")
                                    else (if (isZh) "载入当前值" else "Load current value"),
                                    fontSize = 12.sp
                                )
                            }
                        }
                    }
                    RokBotSegmentedTabs(
                        items = listOf("global", "agent"),
                        selectedIndex = if (scopeVal == "agent") 1 else 0,
                        onSelect = {
                            scopeVal = if (it == 1) "agent" else "global"
                            if (scopeVal == "agent" && targetAgentId.isBlank()) {
                                targetAgentId = selectableBots.firstOrNull()?.id.orEmpty()
                            }
                        },
                        labelProvider = { if (it == "agent") (if (isZh) "指定 Bot" else "Agent") else (if (isZh) "全局" else "Global") }
                    )
                    if (scopeVal == "agent") {
                        if (selectableBots.isNotEmpty()) {
                            val selectedBotName = selectableBots.find { it.id == targetAgentId }?.name ?: targetAgentId
                            Box(modifier = Modifier.fillMaxWidth()) {
                                OutlinedTextField(
                                    value = selectedBotName,
                                    onValueChange = {},
                                    readOnly = true,
                                    label = { Text(tr("指定 Bot *", "Target Bot *")) },
                                    trailingIcon = {
                                        Icon(Icons.Rounded.ArrowDropDown, contentDescription = null)
                                    },
                                    singleLine = true,
                                    modifier = Modifier.fillMaxWidth()
                                )
                                Box(
                                    modifier = Modifier
                                        .matchParentSize()
                                        .clickable { botDropdownExpanded = true }
                                )
                                DropdownMenu(
                                    expanded = botDropdownExpanded,
                                    onDismissRequest = { botDropdownExpanded = false }
                                ) {
                                    selectableBots.forEach { bot ->
                                        DropdownMenuItem(
                                            text = { Text(bot.name) },
                                            onClick = {
                                                targetAgentId = bot.id
                                                botDropdownExpanded = false
                                            }
                                        )
                                    }
                                }
                            }
                        } else {
                            OutlinedTextField(
                                value = targetAgentId,
                                onValueChange = { targetAgentId = it },
                                label = { Text(tr("Bot ID *", "Agent ID *")) },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                    OutlinedTextField(
                        value = envVarName,
                        onValueChange = { envVarName = it.uppercase() },
                        label = { Text(tr("环境变量名 (如 OPENAI_API_KEY)", "Env Var Name")) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = description,
                        onValueChange = { description = it },
                        label = { Text(tr("备注说明", "Description")) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            },
            confirmButton = {
                Button(
                    enabled = !saving && name.isNotBlank() && (current != null || value.isNotEmpty()) && (scopeVal != "agent" || targetAgentId.isNotBlank()),
                    onClick = {
                        saving = true
                        scope.launch {
                            val trimmedEnv = envVarName.trim()
                            runCatching {
                                if (current == null) {
                                    repository.api.createVaultSecret(
                                        name = name.trim(),
                                        value = value,
                                        scope = scopeVal,
                                        agentId = targetAgentId.trim().takeIf { scopeVal == "agent" },
                                        envVarName = trimmedEnv.takeIf { it.isNotEmpty() },
                                        description = description.trim()
                                    )
                                } else {
                                    repository.api.updateVaultSecret(
                                        secretId = current.id,
                                        name = name.trim(),
                                        value = value.takeIf { it.isNotEmpty() },
                                        scope = scopeVal,
                                        agentId = targetAgentId.trim().takeIf { scopeVal == "agent" },
                                        envVarName = trimmedEnv,
                                        clearEnvVarName = trimmedEnv.isEmpty(),
                                        description = description.trim()
                                    )
                                }
                            }.onSuccess {
                                haptics.confirm()
                                current?.let { ephemeralRevealed.remove(it.id) }
                                val toastText = if (current == null) {
                                    if (isZh) "已保存密钥" else "Saved secret"
                                } else {
                                    if (isZh) "已更新密钥" else "Updated secret"
                                }
                                Toast.makeText(context, toastText, Toast.LENGTH_SHORT).show()
                                creatingSecret = false
                                editingSecret = null
                                reload()
                            }.onFailure { err ->
                                haptics.reject()
                                Toast.makeText(context, err.message ?: "Save failed", Toast.LENGTH_LONG).show()
                            }
                            saving = false
                        }
                    }
                ) { Text(if (saving) tr("保存中…", "Saving…") else tr("保存", "Save")) }
            },
            dismissButton = {
                TextButton(enabled = !saving, onClick = { creatingSecret = false; editingSecret = null }) {
                    Text(tr("取消", "Cancel"))
                }
            }
        )
    }

    pendingDelete?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            containerColor = colors.bgCard,
            title = { Text(tr("删除密钥？", "Delete Secret?"), color = colors.textPrimary) },
            text = { Text(tr("将永久删除「${target.name}」。", "\"${target.name}\" will be permanently deleted."), color = colors.textSecondary) },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    scope.launch {
                        runCatching { repository.api.deleteVaultSecret(target.id) }
                            .onSuccess {
                                ephemeralRevealed.remove(target.id)
                                haptics.destructiveConfirm()
                                reload()
                            }
                    }
                }) { Text(tr("删除", "Delete"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) { Text(tr("取消", "Cancel")) }
            }
        )
    }
}
