package dev.rokbot.app.ui.connectors

import android.widget.Toast
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.NativeActivityLauncher
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.BotToolPermissions
import dev.rokbot.app.data.model.ConnectorAccount
import dev.rokbot.app.data.model.ConnectorInfo
import dev.rokbot.app.data.model.CuaDriverStatus
import dev.rokbot.app.data.model.MarketplacePluginItem
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.plugins.UnifiedMarketplaceScreen
import dev.rokbot.app.ui.plugins.resolvePluginIcon
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.parseHexColorOrNull
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

internal data class ConnectorCatalogEntry(
    val id: String,
    val name: String,
    val descZh: String,
    val descEn: String,
    val category: String,
    val transport: String,
    val isLocalPreset: Boolean = false,
    val isOAuthApp: Boolean = false,
    val defaultUrl: String = ""
)

internal val BUILTIN_CONNECTOR_CATALOG: List<ConnectorCatalogEntry> = listOf(
    // 4 Local MCP / Device Presets
    ConnectorCatalogEntry("mcp-filesystem", "Filesystem MCP", "安全读写本地或沙盒项目目录文件", "Read/write workspace files safely", "local", "stdio", isLocalPreset = true),
    ConnectorCatalogEntry("mcp-git", "Git & Repo MCP", "查看 Git 历史、分支 diff 与提交变更", "Inspect git status, diffs & commits", "local", "stdio", isLocalPreset = true),
    ConnectorCatalogEntry("mcp-shell", "Terminal Shell MCP", "受控命令执行与构建测试工具", "Controlled shell & build runner", "local", "stdio", isLocalPreset = true),
    ConnectorCatalogEntry("mcp-playwright", "Browser Automation", "无头浏览器抓取、截图与页面交互", "Headless browser navigation & capture", "local", "stdio", isLocalPreset = true),
    // 18 OAuth & Cloud Connectors
    ConnectorCatalogEntry("github", "GitHub", "代码仓库、Issue、Pull Request 与 Actions", "Repos, issues, PRs & Actions", "developer", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("linear", "Linear", "研发项目排期、Issue 与 Sprint 同步", "Issues, cycles & roadmap sync", "developer", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("vercel", "Vercel", "站点部署状态、预览链接与构建日志", "Deployments, previews & build logs", "developer", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("cloudflare", "Cloudflare", "Workers、KV 存储与边缘路由管理", "Workers, KV & edge routing", "developer", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("supabase", "Supabase", "Postgres 数据库查询、Auth 与存储桶", "Postgres queries, auth & storage", "developer", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("sentry", "Sentry", "线上异常追踪与崩溃堆栈分析", "Error tracking & stack traces", "developer", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("notion", "Notion", "知识库页面、数据库检索与文档编辑", "Pages, databases & knowledge sync", "knowledge", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("google-drive", "Google Drive", "云端硬盘文件检索与共享读取", "Search and read Drive files", "knowledge", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("google-docs", "Google Docs", "阅读、起草与协同编辑文档", "Read, draft & edit Docs", "knowledge", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("confluence", "Confluence", "团队 Wiki 空间与技术文档检索", "Team wiki spaces & tech docs", "knowledge", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("figma", "Figma", "设计稿组件标注、Token 与切图读取", "Design tokens, frames & specs", "productivity", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("google-calendar", "Google Calendar", "日程查询、会议预约与空闲时段分析", "Events, scheduling & free slots", "productivity", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("jira", "Jira", "研发工单流转与看板状态更新", "Tickets, sprints & workflows", "productivity", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("airtable", "Airtable", "多维表格记录读写与视图查询", "Bases, tables & records", "productivity", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("stripe", "Stripe", "账单、订阅状态与付款记录查询", "Customers, invoices & payments", "productivity", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("slack", "Slack", "频道消息读取、线程摘要与发送", "Channels, threads & notifications", "communication", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("gmail", "Gmail", "邮件摘要、草稿撰写与智能检索", "Search mail, drafts & threads", "communication", "oauth", isOAuthApp = true),
    ConnectorCatalogEntry("discord", "Discord", "服务器频道消息读取与自动化通知", "Guild channels & bot webhooks", "communication", "oauth", isOAuthApp = true)
)

internal sealed interface UnifiedSheetTarget {
    data class Connector(val item: ConnectorInfo) : UnifiedSheetTarget
    data class Plugin(val item: MarketplacePluginItem) : UnifiedSheetTarget
    data class DeviceCua(val status: CuaDriverStatus) : UnifiedSheetTarget
}

/**
 * Unified Plugins & Connectors entry point. Signature preserved for `MainActivity` & `SettingsSubpages`.
 */
private val BUILTIN_POLICY_TOOLS: List<Pair<String, String>> = listOf(
    "exec" to "Shell exec",
    "box_exec" to "Box exec",
    "box_screenshot" to "Box screenshot",
    "cua_click" to "CUA click",
    "cua_type" to "CUA type",
    "http_request" to "HTTP request"
)

@Composable
fun ConnectorsScreen(
    repository: ChatRepository,
    initialAgentId: String? = null,
    onBack: () -> Unit,
    onOpenComputers: (() -> Unit)? = null
) {
    val homeState by repository.homeState.collectAsState()
    val agents = homeState.agents
    val showPolicyDock = !initialAgentId.isNullOrBlank() || agents.isNotEmpty()

    Column(modifier = Modifier.fillMaxSize()) {
        Box(
            modifier = Modifier
                .weight(1f)
                .then(if (showPolicyDock) Modifier.consumeWindowInsets(WindowInsets.navigationBars) else Modifier)
        ) {
            UnifiedMarketplaceScreen(
                repository = repository,
                initialAgentId = initialAgentId,
                onBack = onBack,
                onOpenComputers = onOpenComputers
            )
        }
        if (showPolicyDock) {
            BotToolPolicyDock(
                repository = repository,
                agents = agents,
                initialAgentId = initialAgentId
            )
        }
    }
}

internal fun reconcileSelectedBotId(
    currentBotId: String,
    initialAgentId: String?,
    agents: List<AgentSummary>
): String {
    if (currentBotId.isNotBlank() && (agents.isEmpty() || agents.any { it.id == currentBotId })) {
        return currentBotId
    }
    val preferred = initialAgentId?.takeIf { it.isNotBlank() }
    if (preferred != null && (agents.isEmpty() || agents.any { it.id == preferred })) {
        return preferred
    }
    return agents.firstOrNull()?.id.orEmpty()
}

@Composable
private fun BotToolPolicyDock(
    repository: ChatRepository,
    agents: List<AgentSummary>,
    initialAgentId: String?
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()

    var expanded by remember(initialAgentId) { mutableStateOf(!initialAgentId.isNullOrBlank()) }
    var selectedBotId by remember(initialAgentId) {
        mutableStateOf(
            initialAgentId?.takeIf { it.isNotBlank() }
                ?: agents.firstOrNull()?.id.orEmpty()
        )
    }
    LaunchedEffect(agents, initialAgentId) {
        val next = reconcileSelectedBotId(selectedBotId, initialAgentId, agents)
        if (next != selectedBotId) {
            selectedBotId = next
        }
    }
    var policy by remember(selectedBotId) {
        mutableStateOf(BotToolPermissions(agentId = selectedBotId))
    }
    var connectors by remember { mutableStateOf<List<ConnectorInfo>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var statusText by remember { mutableStateOf<String?>(null) }

    fun loadPolicyAndConnectors(agentId: String) {
        if (agentId.isBlank()) return
        scope.launch {
            loading = true
            statusText = null
            val permsRes = runCatching { repository.api.getBotToolPermissions(agentId) }
            val connRes = runCatching { repository.api.listConnectorsStrict(context) }
            permsRes.onSuccess { policy = it }
            connRes.onSuccess { connectors = it.filter { c -> c.installed } }
            loading = false
        }
    }

    LaunchedEffect(selectedBotId, expanded) {
        if (expanded && selectedBotId.isNotBlank()) {
            loadPolicyAndConnectors(selectedBotId)
        }
    }

    fun persistPolicy(next: BotToolPermissions, label: String) {
        if (selectedBotId.isBlank() || saving) return
        val previous = policy
        policy = next
        saving = true
        haptics.tick()
        scope.launch {
            val saved = runCatching { repository.api.putBotToolPermissions(selectedBotId, next) }
            saving = false
            saved.onSuccess {
                policy = it
                statusText = label
            }.onFailure { err ->
                policy = previous
                statusText = err.message ?: if (isZh) "策略保存失败" else "Failed to save policy"
            }
        }
    }

    val activeAgentName = agents.firstOrNull { it.id == selectedBotId }?.name
        ?: selectedBotId.ifBlank { tr("选择 Bot", "Select Bot") }

    Surface(
        color = colors.bgCard,
        tonalElevation = 0.dp,
        shadowElevation = 4.dp,
        border = BorderStroke(0.5.dp, colors.borderSubtle),
        modifier = Modifier
            .fillMaxWidth()
            .animateContentSize()
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable {
                        haptics.tick()
                        expanded = !expanded
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.Security,
                    contentDescription = null,
                    tint = colors.textPrimary,
                    modifier = Modifier.size(18.dp)
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = tr("Bot 工具策略", "Bot Tool Policy"),
                        color = colors.textPrimary,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                    Text(
                        text = "$activeAgentName · ${tr("默认", "Default")}: ${policy.defaultLevel.uppercase()}",
                        color = colors.textSecondary,
                        fontSize = 11.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                if (loading || saving) {
                    CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                }
                Icon(
                    imageVector = if (expanded) Icons.Rounded.ExpandMore else Icons.Rounded.ExpandLess,
                    contentDescription = null,
                    tint = colors.textMuted,
                    modifier = Modifier.size(20.dp)
                )
            }

            AnimatedVisibility(visible = expanded) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 310.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    if (agents.isNotEmpty()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            agents.forEach { bot ->
                                FilterChip(
                                    selected = bot.id == selectedBotId,
                                    onClick = {
                                        haptics.tick()
                                        selectedBotId = bot.id
                                    },
                                    label = { Text(bot.name, fontSize = 12.sp, maxLines = 1) },
                                    shape = RoundedCornerShape(RokBotRadius.pill)
                                )
                            }
                        }
                    }

                    // Default Policy row
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = tr("默认策略", "Default Policy"),
                            color = colors.textSecondary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium
                        )
                        PermissionLevelPillRow(
                            current = policy.defaultLevel,
                            onSelect = { level ->
                                persistPolicy(
                                    policy.copy(defaultLevel = level),
                                    if (isZh) "默认策略：$level" else "Default Policy: $level"
                                )
                            }
                        )
                    }

                    // Per-connector overrides
                    if (connectors.isNotEmpty()) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = tr("连接器权限覆盖", "Connector Overrides"),
                                color = colors.textSecondary,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium
                            )
                            connectors.forEach { conn ->
                                val current = policy.connectors[conn.id] ?: "default"
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween
                                ) {
                                    Text(
                                        text = conn.name.ifBlank { conn.id },
                                        color = colors.textPrimary,
                                        fontSize = 12.5.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f).padding(end = 8.dp)
                                    )
                                    PermissionLevelPillRow(
                                        current = current,
                                        includeDefault = true,
                                        onSelect = { level ->
                                            val updated = policy.connectors.toMutableMap()
                                            if (level == "default") updated.remove(conn.id) else updated[conn.id] = level
                                            persistPolicy(
                                                policy.copy(connectors = updated),
                                                "${conn.name.ifBlank { conn.id }} · $level"
                                            )
                                        }
                                    )
                                }
                            }
                        }
                    }

                    // Key built-in & CUA tool overrides
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = tr("内置与桌面工具策略", "Built-in & CUA Tool Overrides"),
                            color = colors.textSecondary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium
                        )
                        BUILTIN_POLICY_TOOLS.forEach { (toolId, label) ->
                            val current = policy.tools[toolId] ?: "default"
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                                    Text(
                                        text = toolId,
                                        color = colors.textPrimary,
                                        fontSize = 12.sp,
                                        fontFamily = FontFamily.Monospace,
                                        maxLines = 1
                                    )
                                    Text(
                                        text = label,
                                        color = colors.textMuted,
                                        fontSize = 10.5.sp,
                                        maxLines = 1
                                    )
                                }
                                PermissionLevelPillRow(
                                    current = current,
                                    includeDefault = true,
                                    onSelect = { level ->
                                        val updated = policy.tools.toMutableMap()
                                        if (level == "default") updated.remove(toolId) else updated[toolId] = level
                                        persistPolicy(
                                            policy.copy(tools = updated),
                                            "$toolId · $level"
                                        )
                                    }
                                )
                            }
                        }
                    }

                    if (!statusText.isNullOrBlank()) {
                        Text(
                            text = statusText.orEmpty(),
                            color = colors.textSecondary,
                            fontSize = 11.5.sp
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun PermissionLevelPillRow(
    current: String,
    includeDefault: Boolean = false,
    onSelect: (String) -> Unit
) {
    val colors = RokBotPalette
    val options = buildList {
        if (includeDefault) add("default" to tr("默认", "Default"))
        add("allow" to tr("允许", "Allow"))
        add("ask" to tr("询问", "Ask"))
        add("deny" to tr("禁止", "Deny"))
    }
    Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
        options.forEach { (key, label) ->
            val selected = current.equals(key, ignoreCase = true)
            Surface(
                onClick = { onSelect(key) },
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = when {
                    selected && key == "deny" -> colors.danger.copy(alpha = 0.18f)
                    selected && key == "allow" -> colors.accent
                    selected -> colors.accent.copy(alpha = 0.14f)
                    else -> colors.bgSurface2
                }
            ) {
                Text(
                    text = label,
                    color = when {
                        selected && key == "deny" -> colors.danger
                        selected && key == "allow" -> colors.accentText
                        selected -> colors.textPrimary
                        else -> colors.textSecondary
                    },
                    fontSize = 11.sp,
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp)
                )
            }
        }
    }
}

@Composable
internal fun DeviceToolsBannerCard(
    status: CuaDriverStatus,
    onOpenDetail: () -> Unit,
    onToggle: (Boolean) -> Unit
) {
    val colors = RokBotPalette
    Surface(
        onClick = onOpenDetail,
        shape = RoundedCornerShape(RokBotRadius.card),
        color = colors.bgCard,
        border = BorderStroke(
            if (status.connected) 1.dp else 0.5.dp,
            if (status.connected) colors.accent.copy(alpha = 0.35f) else colors.border.copy(alpha = 0.65f)
        ),
        modifier = Modifier.fillMaxWidth()
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            ConnectorBrandTile(
                id = "cua-driver",
                name = "Desktop CUA",
                size = 44.dp
            )
            Spacer(Modifier.width(12.dp))
            Column(modifier = Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = tr("设备工具与桌面 CUA", "Device Tools & Desktop CUA"),
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    Surface(
                        shape = RoundedCornerShape(6.dp),
                        color = if (status.connected) colors.success.copy(alpha = 0.14f) else colors.bgSurface2
                    ) {
                        Text(
                            text = if (status.connected) tr("在线", "Online") else if (status.installed) tr("已安装", "Installed") else tr("可用", "Available"),
                            color = if (status.connected) colors.success else colors.textSecondary,
                            fontSize = 10.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                        )
                    }
                }
                Spacer(Modifier.height(2.dp))
                Text(
                    text = status.machineName.ifBlank { tr("屏幕观察、键鼠控制与本地终端能力", "Screen, mouse, keyboard & local device tools") },
                    color = colors.textSecondary,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            Spacer(Modifier.width(8.dp))
            RokBotSwitch(
                checked = status.enabled,
                onCheckedChange = onToggle
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ConnectorSheet(
    target: UnifiedSheetTarget,
    repository: ChatRepository,
    agents: List<AgentSummary>,
    initialAgentId: String?,
    onDismiss: () -> Unit,
    onRefresh: () -> Unit,
    onCustomPermissionSaved: (connectorId: String) -> Unit = {},
    onOpenComputers: (() -> Unit)? = null
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()

    fun ok(zh: String, en: String) {
        haptics.confirm()
        Toast.makeText(context, if (isZh) zh else en, Toast.LENGTH_SHORT).show()
    }

    fun fail(err: Throwable?, zh: String, en: String) {
        haptics.reject()
        val prefix = if (isZh) zh else en
        val detail = err?.message?.takeIf { it.isNotBlank() }
        Toast.makeText(context, if (detail != null) "$prefix: $detail" else prefix, Toast.LENGTH_LONG).show()
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        when (target) {
            is UnifiedSheetTarget.Connector -> {
                ConnectorDetailSheetContent(
                    connector = target.item,
                    repository = repository,
                    agents = agents,
                    initialAgentId = initialAgentId,
                    onDismiss = onDismiss,
                    onRefresh = onRefresh,
                    onCustomPermissionSaved = onCustomPermissionSaved,
                    ok = ::ok,
                    fail = ::fail
                )
            }
            is UnifiedSheetTarget.Plugin -> {
                PluginSheetContent(
                    plugin = target.item,
                    repository = repository,
                    onDismiss = onDismiss,
                    onRefresh = onRefresh,
                    ok = ::ok,
                    fail = ::fail
                )
            }
            is UnifiedSheetTarget.DeviceCua -> {
                DeviceCuaSheetContent(
                    initialStatus = target.status,
                    repository = repository,
                    onRefresh = onRefresh,
                    onDismiss = onDismiss,
                    onOpenComputers = onOpenComputers,
                    ok = ::ok,
                    fail = ::fail
                )
            }
        }
    }
}

@Composable
private fun SandSheetHero(
    brandId: String = "",
    icon: ImageVector,
    tint: Color,
    title: String,
    subtitle: String,
    badge: String?,
    trailing: @Composable (() -> Unit)? = null
) {
    val colors = RokBotPalette
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 6.dp, bottom = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        ConnectorBrandTile(
            id = brandId.ifBlank { title },
            name = title,
            size = 64.dp,
            fallbackIcon = icon,
            fallbackTint = tint
        )
        Spacer(Modifier.height(12.dp))
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center
        ) {
            Text(
                text = title,
                color = colors.textPrimary,
                fontSize = 20.sp,
                fontWeight = FontWeight.Bold,
                textAlign = TextAlign.Center
            )
            if (!badge.isNullOrBlank()) {
                Spacer(Modifier.width(8.dp))
                Surface(shape = RoundedCornerShape(6.dp), color = colors.bgSurface2) {
                    Text(
                        text = badge,
                        color = colors.textSecondary,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp)
                    )
                }
            }
        }
        if (subtitle.isNotBlank()) {
            Spacer(Modifier.height(6.dp))
            Text(
                text = subtitle,
                color = colors.textSecondary,
                fontSize = 13.5.sp,
                textAlign = TextAlign.Center,
                lineHeight = 18.sp
            )
        }
        if (trailing != null) {
            Spacer(Modifier.height(12.dp))
            trailing()
        }
    }
}

@Composable
private fun ConnectorDetailSheetContent(
    connector: ConnectorInfo,
    repository: ChatRepository,
    agents: List<AgentSummary>,
    initialAgentId: String?,
    onDismiss: () -> Unit,
    onRefresh: () -> Unit,
    onCustomPermissionSaved: (connectorId: String) -> Unit,
    ok: (String, String) -> Unit,
    fail: (Throwable?, String, String) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()

    var installed by remember(connector) { mutableStateOf(connector.installed) }
    var enabled by remember(connector) { mutableStateOf(connector.installed && connector.enabled) }
    var togglingEnabled by remember { mutableStateOf(false) }
    var endpointUrl by remember(connector) { mutableStateOf(connector.url.orEmpty()) }
    var testResult by remember(connector) { mutableStateOf<String?>(null) }
    var isTesting by remember { mutableStateOf(false) }
    var tools by remember(connector) { mutableStateOf(connector.tools) }
    var selectedBotId by remember { mutableStateOf(initialAgentId ?: agents.firstOrNull()?.id.orEmpty()) }
    val permState = remember(connector.id, selectedBotId) { mutableStateMapOf<String, String>() }

    LaunchedEffect(selectedBotId, connector.id) {
        if (selectedBotId.isNotBlank()) {
            runCatching { repository.api.getBotToolPermissions(selectedBotId) }
                .onSuccess { perms ->
                    connector.tools.forEach { t ->
                        val resolved = perms.tools[t.name]
                            ?: perms.tools["${connector.id}:${t.name}"]
                            ?: perms.connectors[connector.id]
                        if (!resolved.isNullOrBlank()) {
                            permState[t.name] = resolved
                        }
                    }
                }
        }
    }

    var accounts by remember(connector) { mutableStateOf(connector.accounts) }
    var accountsLoading by remember { mutableStateOf(false) }
    var showAddAccount by remember { mutableStateOf(false) }
    var addingAccount by remember { mutableStateOf(false) }
    var managingAccount by remember { mutableStateOf<ConnectorAccount?>(null) }
    var accountBusy by remember { mutableStateOf(false) }
    var confirmRemoveConnector by remember { mutableStateOf(false) }
    var removingConnector by remember { mutableStateOf(false) }
    var launchingOAuth by remember { mutableStateOf(false) }

    suspend fun reloadAccounts() {
        if (!installed) return
        accountsLoading = true
        runCatching { repository.api.listConnectorAccounts(connector.id) }
            .onSuccess { accounts = it }
        accountsLoading = false
    }

    fun startAddOrOAuthAccount() {
        val isOAuth = connector.requiresAuth || connector.transport == "oauth" || !connector.oauthProvider.isNullOrBlank()
        if (!isOAuth) {
            showAddAccount = true
            return
        }
        launchingOAuth = true
        scope.launch {
            if (!installed) {
                runCatching {
                    repository.api.installConnectorStrict(
                        context,
                        connector.copy(url = endpointUrl.ifBlank { null }),
                        enabled = true
                    )
                }.onSuccess {
                    installed = true
                    enabled = true
                }.onFailure { err ->
                    launchingOAuth = false
                    fail(err, "安装连接器失败", "Couldn't install connector")
                    return@launch
                }
            }
            when (val res = repository.api.beginConnectorOAuth(connector.id)) {
                is ConnectorAuthLaunchResult.OAuthUrl -> {
                    val opened = launchOAuthCustomTab(context, res.url)
                    if (opened) {
                        ok("请在浏览器中完成授权", "Complete authorization in browser")
                    } else {
                        showAddAccount = true
                    }
                }
                is ConnectorAuthLaunchResult.ConnectedDirectly -> {
                    reloadAccounts()
                    onRefresh()
                    ok("已连接 ${connector.name}", "Connected ${connector.name}")
                }
                is ConnectorAuthLaunchResult.ManualFallback -> {
                    // Host returned non-OAuth config: preserve manual token/key fallback
                    showAddAccount = true
                }
            }
            launchingOAuth = false
        }
    }

    LaunchedEffect(connector.id) {
        launch { reloadAccounts() }
        val loadedTools = runCatching { repository.api.listConnectorTools(connector.id) }.getOrDefault(emptyList())
        if (loadedTools.isNotEmpty()) {
            tools = loadedTools
        }
    }

    LaunchedEffect(connector.id) {
        repository.oauthCallbackEvents.collect { ev ->
            if (ev.connectorId == null || ev.connectorId.equals(connector.id, ignoreCase = true)) {
                reloadAccounts()
                onRefresh()
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(max = 620.dp)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        SandSheetHero(
            brandId = connector.id,
            icon = iconForConnector(connector.id, connector.transport),
            tint = colors.textPrimary,
            title = connector.name.ifBlank { connector.id },
            subtitle = connector.description,
            badge = connector.transport.takeIf { it.isNotBlank() }?.uppercase(),
            trailing = {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Text(
                        text = when {
                            enabled && installed -> tr("已启用", "Enabled")
                            installed -> tr("已暂停", "Paused")
                            else -> tr("未安装", "Not installed")
                        },
                        color = if (enabled) colors.success else colors.textSecondary,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium
                    )
                    if (togglingEnabled) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                    }
                    RokBotSwitch(
                        checked = enabled,
                        enabled = !togglingEnabled,
                        onCheckedChange = { next ->
                            val wasInstalled = installed
                            enabled = next
                            togglingEnabled = true
                            scope.launch {
                                runCatching {
                                    if (!wasInstalled) {
                                        if (next) {
                                            repository.api.installConnectorStrict(
                                                context,
                                                connector.copy(url = endpointUrl.ifBlank { null }),
                                                enabled = true
                                            )
                                        }
                                    } else {
                                        repository.api.setConnectorEnabledStrict(context, connector.id, next)
                                    }
                                }.onSuccess {
                                    if (!wasInstalled && next) {
                                        installed = true
                                        ok("已安装并启用 ${connector.name}", "Installed & enabled ${connector.name}")
                                        reloadAccounts()
                                    } else if (next) {
                                        ok("已启用 ${connector.name}", "Enabled ${connector.name}")
                                    } else {
                                        ok("已暂停 ${connector.name}", "Paused ${connector.name}")
                                    }
                                    onRefresh()
                                }.onFailure {
                                    enabled = !next
                                    fail(it, "操作失败", "Couldn't update connector")
                                }
                                togglingEnabled = false
                            }
                        }
                    )
                }
            }
        )

        // Fields (Endpoint URL for HTTP/SSE connectors + Test Connection)
        if (!connector.url.isNullOrBlank() || connector.transport in listOf("http", "sse")) {
            SectionLabel(tr("连接配置", "Connection"))
            OutlinedTextField(
                value = endpointUrl,
                onValueChange = { endpointUrl = it },
                label = { Text(tr("服务地址 URL", "Endpoint URL")) },
                singleLine = true,
                shape = RoundedCornerShape(RokBotRadius.input),
                modifier = Modifier.fillMaxWidth()
            )
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(
                onClick = {
                    isTesting = true
                    testResult = null
                    scope.launch {
                        val res = repository.api.testConnectorConnection(connector.id, endpointUrl.ifBlank { connector.url })
                        isTesting = false
                        res.onSuccess { haptics.confirm() }.onFailure { haptics.reject() }
                        testResult = res.fold(
                            onSuccess = { msg -> "✓ ${if (isZh) "连接正常" else "Healthy"}: $msg" },
                            onFailure = { err -> "✕ ${err.message ?: "Error"}" }
                        )
                    }
                },
                enabled = !isTesting,
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
            ) {
                Text(if (isTesting) tr("测试中…", "Testing…") else tr("测试连接", "Test Connection"))
            }
            if (installed) {
                OutlinedButton(
                    onClick = { confirmRemoveConnector = true },
                    enabled = !removingConnector,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    border = BorderStroke(RokBotSize.border, colors.danger.copy(alpha = 0.45f))
                ) {
                    Text(tr("移除", "Remove"), color = colors.danger)
                }
            }
        }

        testResult?.let { msg ->
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = colors.bgCard,
                border = BorderStroke(RokBotSize.border, colors.border),
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(
                    text = msg,
                    color = if (msg.startsWith("✓")) colors.success else colors.danger,
                    fontSize = 13.sp,
                    modifier = Modifier.padding(10.dp)
                )
            }
        }

        // Accounts section
        if (connector.requiresAuth || accounts.isNotEmpty() || installed) {
            SectionLabel(if (connector.requiresAuth) tr("OAuth 账号", "OAuth Accounts") else tr("账号", "Accounts"))
            InsetGroup {
                if (accountsLoading && accounts.isEmpty()) {
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth().padding(16.dp))
                }
                if (accounts.isEmpty()) {
                    InsetNavRow(
                        title = if (launchingOAuth) tr("正在打开授权…", "Opening OAuth…") else tr("尚未绑定账号", "No account linked"),
                        subtitle = if (connector.requiresAuth) {
                            tr("点击通过 OAuth 授权或填写访问令牌", "Tap to authorize via OAuth or enter token")
                        } else {
                            tr("点击添加账号（可填写 API Key）", "Tap to add an account (API key optional)")
                        },
                        leadingIcon = Icons.Rounded.AccountCircle,
                        trailingIcon = Icons.Rounded.Add,
                        enabled = !launchingOAuth,
                        onClick = { startAddOrOAuthAccount() }
                    )
                } else {
                    accounts.forEachIndexed { idx, acct ->
                        if (idx > 0) InsetDivider()
                        InsetNavRow(
                            title = acct.label.ifBlank { acct.id },
                            subtitle = listOfNotNull(
                                acct.email?.takeIf { it.isNotBlank() },
                                if (acct.demo) tr("演示", "Demo") else null
                            ).joinToString(" · ").ifBlank { null },
                            trailingText = if (acct.isDefault) tr("默认", "Default") else acct.status,
                            leadingIcon = if (acct.isDefault) Icons.Rounded.Star else Icons.Rounded.AccountCircle,
                            onClick = { managingAccount = acct }
                        )
                    }
                    InsetDivider()
                    InsetNavRow(
                        title = if (launchingOAuth) tr("正在打开授权…", "Opening OAuth…") else tr("添加账号", "Add account"),
                        leadingIcon = Icons.Rounded.PersonAdd,
                        trailingIcon = null,
                        titleColor = colors.textPrimary,
                        enabled = !launchingOAuth,
                        onClick = { startAddOrOAuthAccount() }
                    )
                }
            }
        }

        // Per-Bot Tool Permissions
        if (agents.isNotEmpty()) {
            SectionLabel(tr("Bot 工具权限 (允许 / 询问 / 禁止)", "Per-Bot Tool Permissions"))
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .holdBackSwipeWhileDragging()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                agents.forEach { bot ->
                    FilterChip(
                        selected = bot.id == selectedBotId,
                        onClick = { selectedBotId = bot.id },
                        label = { Text(bot.name, fontSize = 12.sp) },
                        shape = RoundedCornerShape(RokBotRadius.pill)
                    )
                }
            }

            InsetGroup {
                if (tools.isEmpty()) {
                    Text(
                        text = tr("该连接器暂未上报可用工具列表，启用并连接后将自动同步。", "No tools reported yet. Enable and connect to sync tools."),
                        color = colors.textMuted,
                        fontSize = 13.sp,
                        modifier = Modifier.fillMaxWidth().padding(16.dp)
                    )
                } else {
                    tools.forEachIndexed { idx, tool ->
                        if (idx > 0) InsetDivider()
                        val curPerm = permState[tool.name] ?: tool.permission.ifBlank { "ask" }
                        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(tool.name, color = colors.textPrimary, fontWeight = FontWeight.Medium, fontSize = 14.sp, fontFamily = FontFamily.Monospace)
                            if (tool.description.isNotBlank()) {
                                Text(tool.description, color = colors.textSecondary, fontSize = 12.sp)
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                listOf(
                                    "allow" to tr("允许", "Allow"),
                                    "ask" to tr("询问", "Ask"),
                                    "deny" to tr("禁止", "Deny")
                                ).forEach { (key, label) ->
                                    val selected = curPerm == key
                                    Surface(
                                        onClick = {
                                            if (selectedBotId.isBlank()) {
                                                fail(null, "请先选择一个 Bot", "Pick a Bot first")
                                                return@Surface
                                            }
                                            val previous = curPerm
                                            permState[tool.name] = key
                                            haptics.tick()
                                            scope.launch {
                                                val saved = runCatching {
                                                    repository.api.setBotConnectorToolPermission(
                                                        agentId = selectedBotId,
                                                        connectorId = connector.id,
                                                        toolName = tool.name,
                                                        permission = key
                                                    )
                                                }
                                                if (saved.getOrDefault(false)) {
                                                    onCustomPermissionSaved(connector.id)
                                                    ok("$label · ${tool.name}", "$label · ${tool.name}")
                                                } else {
                                                    permState[tool.name] = previous
                                                    fail(saved.exceptionOrNull(), "权限保存失败", "Couldn't save permission")
                                                }
                                            }
                                        },
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        color = if (selected) colors.accent else colors.bgSurface2
                                    ) {
                                        Text(
                                            text = label,
                                            color = if (selected) colors.accentText else colors.textSecondary,
                                            fontSize = 12.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        Spacer(Modifier.height(20.dp))
    }

    if (showAddAccount) {
        AddConnectorAccountDialog(
            connectorName = connector.name.ifBlank { connector.id },
            isFirstAccount = accounts.isEmpty(),
            saving = addingAccount,
            onDismiss = { showAddAccount = false },
            onSubmit = { label, email, apiKey, setDefault ->
                addingAccount = true
                scope.launch {
                    runCatching {
                        if (!installed) {
                            repository.api.installConnectorStrict(
                                context, connector, enabled = true,
                                accountLabel = label, accountEmail = email, accountApiKey = apiKey
                            )
                            installed = true
                            enabled = true
                        } else {
                            repository.api.addConnectorAccount(
                                connectorId = connector.id,
                                label = label,
                                email = email.ifBlank { null },
                                apiKey = apiKey.ifBlank { null },
                                setDefault = setDefault
                            )
                        }
                    }.onSuccess {
                        showAddAccount = false
                        reloadAccounts()
                        onRefresh()
                        ok("已添加账号「$label」", "Added account \"$label\"")
                    }.onFailure {
                        fail(it, "添加账号失败", "Couldn't add account")
                    }
                    addingAccount = false
                }
            }
        )
    }

    managingAccount?.let { acct ->
        ManageConnectorAccountDialog(
            account = acct,
            busy = accountBusy,
            onDismiss = { managingAccount = null },
            onRename = { newLabel ->
                accountBusy = true
                scope.launch {
                    runCatching { repository.api.updateConnectorAccount(connector.id, acct.id, label = newLabel) }
                        .onSuccess {
                            managingAccount = null
                            reloadAccounts()
                            ok("已重命名为「$newLabel」", "Renamed to \"$newLabel\"")
                        }
                        .onFailure { fail(it, "重命名失败", "Rename failed") }
                    accountBusy = false
                }
            },
            onSetDefault = {
                accountBusy = true
                scope.launch {
                    runCatching { repository.api.updateConnectorAccount(connector.id, acct.id, makeDefault = true) }
                        .onSuccess {
                            managingAccount = null
                            reloadAccounts()
                            ok("已设为默认账号", "Set as default account")
                        }
                        .onFailure { fail(it, "设置默认失败", "Couldn't set default") }
                    accountBusy = false
                }
            },
            onRemove = {
                accountBusy = true
                scope.launch {
                    runCatching { repository.api.removeConnectorAccount(connector.id, acct.id) }
                        .onSuccess {
                            managingAccount = null
                            accounts = accounts.filterNot { it.id == acct.id }
                            reloadAccounts()
                            onRefresh()
                            ok("已移除账号「${acct.label.ifBlank { acct.id }}」", "Removed \"${acct.label.ifBlank { acct.id }}\"")
                        }
                        .onFailure { fail(it, "移除账号失败", "Couldn't remove account") }
                    accountBusy = false
                }
            }
        )
    }

    if (confirmRemoveConnector) {
        AlertDialog(
            onDismissRequest = { if (!removingConnector) confirmRemoveConnector = false },
            containerColor = colors.bgCard,
            title = { Text(tr("移除 ${connector.name}？", "Remove ${connector.name}?"), color = colors.textPrimary) },
            text = {
                Text(
                    tr("连接器及其账号与工具权限将从 Host 移除。", "The connector, its accounts and tool permissions will be removed from the Host."),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(enabled = !removingConnector, onClick = {
                    removingConnector = true
                    scope.launch {
                        val removed = runCatching { repository.api.removeConnector(connector.id) }
                        if (removed.getOrDefault(false)) {
                            confirmRemoveConnector = false
                            ok("已移除 ${connector.name}", "Removed ${connector.name}")
                            onRefresh()
                            onDismiss()
                        } else {
                            fail(removed.exceptionOrNull(), "移除失败", "Remove failed")
                        }
                        removingConnector = false
                    }
                }) { Text(tr("移除", "Remove"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(enabled = !removingConnector, onClick = { confirmRemoveConnector = false }) { Text(tr("取消", "Cancel")) }
            }
        )
    }
}

@Composable
private fun PluginSheetContent(
    plugin: MarketplacePluginItem,
    repository: ChatRepository,
    onDismiss: () -> Unit,
    onRefresh: () -> Unit,
    ok: (String, String) -> Unit,
    fail: (Throwable?, String, String) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val scope = rememberCoroutineScope()
    val accentHint = remember(plugin.themeTokens) {
        parseHexColorOrNull(plugin.themeTokens["--rok-blue-accent"] ?: plugin.themeTokens["accentHex"])
    }

    var installed by remember(plugin) { mutableStateOf(plugin.installed) }
    var enabled by remember(plugin) { mutableStateOf(plugin.enabled) }
    var busy by remember { mutableStateOf(false) }
    var confirmUninstall by remember { mutableStateOf(false) }

    val textValues = remember(plugin) {
        mutableStateMapOf<String, String>().apply {
            plugin.configSchema.forEach { f ->
                if (f.type != "boolean") {
                    val cur = (plugin.config[f.key] as? JsonPrimitive)?.contentOrNull
                        ?: (f.defaultValue as? JsonPrimitive)?.contentOrNull
                        ?: f.options.firstOrNull().orEmpty()
                    put(f.key, cur)
                }
            }
        }
    }
    val boolValues = remember(plugin) {
        mutableStateMapOf<String, Boolean>().apply {
            plugin.configSchema.forEach { f ->
                if (f.type == "boolean") {
                    val cur = (plugin.config[f.key] as? JsonPrimitive)?.booleanOrNull
                        ?: (f.defaultValue as? JsonPrimitive)?.booleanOrNull
                        ?: false
                    put(f.key, cur)
                }
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(max = 620.dp)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        SandSheetHero(
            brandId = plugin.id,
            icon = resolvePluginIcon(plugin.icon),
            tint = accentHint ?: colors.textPrimary,
            title = plugin.name.resolve(isZh),
            subtitle = plugin.description.resolve(isZh),
            badge = "v${plugin.version}",
            trailing = {
                if (installed) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(
                            text = if (enabled) tr("已启用", "Enabled") else tr("已停用", "Disabled"),
                            color = if (enabled) colors.success else colors.textSecondary,
                            fontSize = 13.sp
                        )
                        RokBotSwitch(
                            checked = enabled,
                            enabled = !busy,
                            onCheckedChange = { next ->
                                busy = true
                                scope.launch {
                                    runCatching { repository.api.toggleMarketplacePlugin(plugin.id, next, plugin.machineId) }
                                        .onSuccess {
                                            enabled = next
                                            repository.refreshPluginRuntime()
                                            onRefresh()
                                        }
                                        .onFailure { fail(it, "操作失败", "Failed") }
                                    busy = false
                                }
                            }
                        )
                    }
                } else {
                    Button(
                        enabled = !busy,
                        onClick = {
                            busy = true
                            scope.launch {
                                runCatching { repository.api.installMarketplacePlugin(plugin.id) }
                                    .onSuccess {
                                        installed = true
                                        enabled = true
                                        ok("已安装 ${plugin.name.resolve(true)}", "Installed ${plugin.name.resolve(false)}")
                                        repository.refreshPluginRuntime()
                                        onRefresh()
                                    }
                                    .onFailure { fail(it, "安装失败", "Install failed") }
                                busy = false
                            }
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText),
                        modifier = Modifier.fillMaxWidth().height(46.dp)
                    ) {
                        Text(tr("安装插件", "Install"), fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        )

        if (plugin.tools.isNotEmpty() || plugin.slashCommands.isNotEmpty() || plugin.slots.isNotEmpty()) {
            SectionLabel(tr("包含能力", "Capabilities"))
            InsetGroup {
                if (plugin.slashCommands.isNotEmpty()) {
                    InsetNavRow(
                        title = tr("斜杠命令", "Slash Commands"),
                        subtitle = plugin.slashCommands.joinToString(" · ") { it.command },
                        trailingIcon = null,
                        onClick = {}
                    )
                }
                if (plugin.tools.isNotEmpty()) {
                    if (plugin.slashCommands.isNotEmpty()) InsetDivider()
                    InsetNavRow(
                        title = tr("工具 (${plugin.tools.size})", "Tools (${plugin.tools.size})"),
                        subtitle = plugin.tools.joinToString(", ") { it.name },
                        trailingIcon = null,
                        onClick = {}
                    )
                }
                if (plugin.slots.isNotEmpty()) {
                    if (plugin.slashCommands.isNotEmpty() || plugin.tools.isNotEmpty()) InsetDivider()
                    InsetNavRow(
                        title = tr("界面插槽 (${plugin.slots.size})", "UI Slots (${plugin.slots.size})"),
                        subtitle = plugin.slots.joinToString(", ") { it.slot },
                        trailingIcon = null,
                        onClick = {}
                    )
                }
            }
        }

        if (installed && plugin.configSchema.isNotEmpty()) {
            SectionLabel(tr("插件配置", "Configuration"))
            plugin.configSchema.forEach { field ->
                when (field.type) {
                    "boolean" -> {
                        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(field.label.resolve(isZh), color = colors.textPrimary, fontSize = 14.sp, modifier = Modifier.weight(1f))
                            RokBotSwitch(
                                checked = boolValues[field.key] == true,
                                onCheckedChange = { boolValues[field.key] = it }
                            )
                        }
                    }
                    "select" -> {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(field.label.resolve(isZh), color = colors.textSecondary, fontSize = 12.5.sp)
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .holdBackSwipeWhileDragging()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                field.options.forEach { opt ->
                                    FilterChip(
                                        selected = textValues[field.key] == opt,
                                        onClick = { textValues[field.key] = opt },
                                        label = { Text(opt, fontSize = 12.sp) },
                                        shape = RoundedCornerShape(RokBotRadius.pill)
                                    )
                                }
                            }
                        }
                    }
                    else -> {
                        OutlinedTextField(
                            value = textValues[field.key].orEmpty(),
                            onValueChange = { textValues[field.key] = it },
                            label = { Text(field.label.resolve(isZh)) },
                            singleLine = true,
                            shape = RoundedCornerShape(RokBotRadius.input),
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                }
            }

            Button(
                enabled = !busy,
                onClick = {
                    busy = true
                    val cfg: JsonObject = buildJsonObject {
                        plugin.configSchema.forEach { f ->
                            if (f.type == "boolean") put(f.key, boolValues[f.key] == true)
                            else put(f.key, textValues[f.key].orEmpty())
                        }
                    }
                    scope.launch {
                        runCatching { repository.api.updatePluginConfig(plugin.id, cfg) }
                            .onSuccess {
                                ok("配置已保存", "Configuration saved")
                                repository.refreshPluginRuntime()
                                onRefresh()
                            }
                            .onFailure { fail(it, "保存失败", "Save failed") }
                        busy = false
                    }
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText),
                modifier = Modifier.fillMaxWidth().height(46.dp)
            ) {
                Text(tr("保存配置", "Save Configuration"), fontWeight = FontWeight.SemiBold)
            }
        }

        if (installed && !plugin.builtin) {
            OutlinedButton(
                enabled = !busy,
                onClick = { confirmUninstall = true },
                shape = RoundedCornerShape(RokBotRadius.pill),
                border = BorderStroke(RokBotSize.border, colors.danger.copy(alpha = 0.45f)),
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(tr("卸载插件", "Uninstall"), color = colors.danger)
            }
        }
        Spacer(Modifier.height(20.dp))
    }

    if (confirmUninstall) {
        val pluginName = plugin.name.resolve(isZh)
        AlertDialog(
            onDismissRequest = { if (!busy) confirmUninstall = false },
            containerColor = colors.bgCard,
            title = { Text(tr("卸载 $pluginName？", "Uninstall $pluginName?"), color = colors.textPrimary) },
            text = {
                Text(
                    tr(
                        "卸载后该插件的 UI 插槽、工具和斜杠命令将从当前工作区移除。",
                        "Its UI slots, tools, and slash commands will be removed from your workspace."
                    ),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(
                    enabled = !busy,
                    onClick = {
                        busy = true
                        scope.launch {
                            runCatching { repository.api.uninstallMarketplacePlugin(plugin.id) }
                                .onSuccess {
                                    confirmUninstall = false
                                    ok("已卸载 ${plugin.name.resolve(true)}", "Uninstalled ${plugin.name.resolve(false)}")
                                    repository.refreshPluginRuntime()
                                    onRefresh()
                                    onDismiss()
                                }
                                .onFailure { fail(it, "卸载失败", "Uninstall failed") }
                            busy = false
                        }
                    }
                ) {
                    Text(tr("卸载", "Uninstall"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(enabled = !busy, onClick = { confirmUninstall = false }) {
                    Text(tr("取消", "Cancel"))
                }
            }
        )
    }
}

@Composable
private fun DeviceCuaSheetContent(
    initialStatus: CuaDriverStatus,
    repository: ChatRepository,
    onRefresh: () -> Unit,
    onDismiss: () -> Unit,
    onOpenComputers: (() -> Unit)?,
    ok: (String, String) -> Unit,
    fail: (Throwable?, String, String) -> Unit
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var status by remember(initialStatus) { mutableStateOf(initialStatus) }
    var busy by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        SandSheetHero(
            brandId = "cua-driver",
            icon = Icons.Rounded.DesktopMac,
            tint = colors.textPrimary,
            title = "Desktop CUA (cua-driver)",
            subtitle = tr("桌面屏幕观察、键鼠操控与跨窗口自动化能力", "Desktop screen, mouse & keyboard automation"),
            badge = if (status.connected) tr("在线", "Online") else tr("桌面端", "Desktop"),
            trailing = {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text = if (status.enabled) tr("已启用", "Enabled") else tr("已停用", "Disabled"),
                        color = if (status.enabled) colors.success else colors.textSecondary,
                        fontSize = 13.sp
                    )
                    RokBotSwitch(
                        checked = status.enabled,
                        enabled = !busy,
                        onCheckedChange = { next ->
                            busy = true
                            scope.launch {
                                val success = runCatching { repository.api.toggleCuaDriver(next) }.getOrDefault(false)
                                if (success) {
                                    status = status.copy(enabled = next, installed = true)
                                    ok(
                                        if (next) "已启用桌面 CUA" else "已停用桌面 CUA",
                                        if (next) "Desktop CUA enabled" else "Desktop CUA disabled"
                                    )
                                    onRefresh()
                                } else {
                                    fail(null, "操作失败，请检查桌面端连接", "Failed to toggle CUA driver")
                                }
                                busy = false
                            }
                        }
                    )
                }
            }
        )

        InsetGroup {
            InsetNavRow(
                title = tr("配对桌面节点", "Paired Desktop"),
                trailingText = status.machineName.ifBlank { tr("未连接", "Offline") },
                leadingIcon = Icons.Rounded.Computer,
                trailingIcon = null,
                onClick = {}
            )
            InsetDivider()
            InsetNavRow(
                title = tr("管理桌面设备", "Manage Computers"),
                leadingIcon = Icons.AutoMirrored.Rounded.OpenInNew,
                titleColor = colors.textPrimary,
                onClick = {
                    if (onOpenComputers != null) {
                        onDismiss()
                        onOpenComputers()
                    } else {
                        NativeActivityLauncher.launchComputers(context)
                    }
                }
            )
        }
        Spacer(Modifier.height(20.dp))
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CustomMcpInstallSheet(
    onDismiss: () -> Unit,
    onInstall: (name: String, url: String, transport: String, desc: String) -> Unit
) {
    val colors = RokBotPalette
    var name by remember { mutableStateOf("") }
    var url by remember { mutableStateOf("") }
    var transport by remember { mutableStateOf("http") }
    var desc by remember { mutableStateOf("") }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Text(tr("添加自定义 MCP", "Add Custom MCP"), color = colors.textPrimary, fontSize = 18.sp, fontWeight = FontWeight.Bold)
            OutlinedTextField(
                value = name,
                onValueChange = { name = it },
                label = { Text(tr("名称 *", "Name *")) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = url,
                onValueChange = { url = it },
                label = { Text(tr("服务地址 URL *", "Endpoint URL *")) },
                placeholder = { Text("https://mcp.example.com/sse") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth()
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf("http", "sse").forEach { mode ->
                    FilterChip(
                        selected = transport == mode,
                        onClick = { transport = mode },
                        label = { Text(mode.uppercase()) }
                    )
                }
            }
            OutlinedTextField(
                value = desc,
                onValueChange = { desc = it },
                label = { Text(tr("说明（可选）", "Description (optional)")) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth()
            )
            Button(
                onClick = { onInstall(name.trim(), url.trim(), transport, desc.trim()) },
                enabled = name.isNotBlank() && url.isNotBlank(),
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText),
                modifier = Modifier.fillMaxWidth().height(46.dp)
            ) {
                Text(tr("安装并连接", "Install & Connect"), fontWeight = FontWeight.Bold)
            }
            Spacer(Modifier.height(20.dp))
        }
    }
}

internal fun iconForConnector(id: String, transport: String): ImageVector {
    val low = id.lowercase()
    return when {
        "github" in low || "git" in low -> Icons.Rounded.Code
        "shell" in low || "terminal" in low -> Icons.Rounded.Terminal
        "browser" in low || "playwright" in low -> Icons.Rounded.Public
        "file" in low || "drive" in low -> Icons.Rounded.FolderOpen
        "calendar" in low -> Icons.Rounded.CalendarMonth
        "mail" in low || "slack" in low || "discord" in low -> Icons.Rounded.Forum
        "figma" in low -> Icons.Rounded.DesignServices
        "notion" in low || "docs" in low || "confluence" in low -> Icons.Rounded.Description
        transport == "stdio" -> Icons.Rounded.Memory
        else -> Icons.Rounded.Hub
    }
}
