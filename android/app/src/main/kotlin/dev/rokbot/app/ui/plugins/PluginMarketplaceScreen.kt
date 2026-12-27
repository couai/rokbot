package dev.rokbot.app.ui.plugins

import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.snapping.rememberSnapFlingBehavior
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.NativeActivityLauncher
import dev.rokbot.app.data.model.ConnectorInfo
import dev.rokbot.app.data.model.CuaDriverStatus
import dev.rokbot.app.data.model.MarketplacePluginItem
import dev.rokbot.app.data.model.PluginRegistryItem
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.InsetDivider
import dev.rokbot.app.ui.components.InsetGroup
import dev.rokbot.app.ui.components.InsetNavRow
import dev.rokbot.app.ui.components.SectionLabel
import dev.rokbot.app.ui.components.holdBackSwipeWhileDragging
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.connectors.AddConnectorAccountDialog
import dev.rokbot.app.ui.connectors.BUILTIN_CONNECTOR_CATALOG
import dev.rokbot.app.ui.connectors.ConnectorAuthLaunchResult
import dev.rokbot.app.ui.connectors.ConnectorBrandTile
import dev.rokbot.app.ui.connectors.ConnectorSheet
import dev.rokbot.app.ui.connectors.CustomMcpInstallSheet
import dev.rokbot.app.ui.connectors.UnifiedSheetTarget
import dev.rokbot.app.ui.connectors.beginConnectorOAuth
import dev.rokbot.app.ui.connectors.iconForConnector
import dev.rokbot.app.ui.connectors.installConnectorStrict
import dev.rokbot.app.ui.connectors.launchOAuthCustomTab
import dev.rokbot.app.ui.connectors.listBotCustomPermissionConnectorIds
import dev.rokbot.app.ui.connectors.listConnectorsStrict
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.parseHexColorOrNull
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

private const val SAMPLE_CUSTOM_MANIFEST_JSON = """{
  "id": "custom-focus-banner",
  "name": { "zh": "专注看板", "en": "Focus Banner" },
  "description": { "zh": "在首页展示今日目标与快捷提醒", "en": "Displays a daily focus stat card on Home" },
  "version": "1.0.0",
  "author": "You",
  "category": "productivity",
  "icon": "sparkles",
  "permissions": ["ui:slots"],
  "ui": {
    "themeTokens": { "--rok-blue-accent": "#0EA5E9" },
    "slots": [
      {
        "id": "focus-home-stat",
        "slot": "home.banner",
        "title": { "zh": "今日专注", "en": "Daily Focus" },
        "kind": "widget",
        "widget": {
          "type": "stat_grid",
          "title": { "zh": "工作区专注面板", "en": "Workspace Focus" },
          "items": [
            { "label": { "zh": "核心目标", "en": "Goal" }, "value": "Ship", "tone": "accent" },
            { "label": { "zh": "状态", "en": "Status" }, "value": "On Track", "tone": "success" }
          ]
        }
      }
    ]
  }
}"""

internal sealed interface UnifiedCatalogRow {
    val rowKey: String
    val title: String
    val subtitle: String
    val categoryId: String
    val isInstalled: Boolean
    val isEnabled: Boolean
    val needsAuth: Boolean
    val isDeviceOrLocal: Boolean
    val isExtension: Boolean
    val sheetTarget: UnifiedSheetTarget

    data class ConnectorRow(
        val connector: ConnectorInfo,
        override val title: String,
        override val subtitle: String,
        override val categoryId: String,
        val hasCustomPerm: Boolean
    ) : UnifiedCatalogRow {
        override val rowKey: String get() = "conn:${connector.id}"
        override val isInstalled: Boolean get() = connector.installed
        override val isEnabled: Boolean get() = connector.enabled
        override val needsAuth: Boolean get() = connector.installed && connector.requiresAuth && !connector.connected && connector.accounts.isEmpty()
        override val isDeviceOrLocal: Boolean get() = connector.transport == "stdio" || connector.category == "local"
        override val isExtension: Boolean get() = false
        override val sheetTarget: UnifiedSheetTarget get() = UnifiedSheetTarget.Connector(connector)
    }

    data class PluginRowItem(
        val plugin: MarketplacePluginItem,
        override val title: String,
        override val subtitle: String
    ) : UnifiedCatalogRow {
        override val rowKey: String get() = "plug:${plugin.id}"
        override val categoryId: String get() = plugin.category.ifBlank { "extensions" }
        override val isInstalled: Boolean get() = plugin.installed
        override val isEnabled: Boolean get() = plugin.enabled
        override val needsAuth: Boolean get() = false
        override val isDeviceOrLocal: Boolean get() = plugin.id == "cua-driver" || plugin.id == "cua"
        override val isExtension: Boolean get() = true
        override val sheetTarget: UnifiedSheetTarget get() = UnifiedSheetTarget.Plugin(plugin)
    }
}

private data class MarketplaceShelf(
    val id: String,
    val titleZh: String,
    val titleEn: String,
    val rows: List<UnifiedCatalogRow>
)

private enum class MarketplaceRoute {
    HOME,
    YOURS,
    SHELF
}

/**
 * Public entry point kept compatible with `SettingsHomeScreen.kt`.
 */
@Composable
fun PluginMarketplaceScreen(
    repository: ChatRepository,
    onBack: () -> Unit,
    onOpenConnectors: (() -> Unit)? = null,
    onOpenComputers: (() -> Unit)? = null
) {
    UnifiedMarketplaceScreen(
        repository = repository,
        initialAgentId = null,
        onBack = onBack,
        onOpenComputers = onOpenComputers
    )
}

@Composable
internal fun UnifiedMarketplaceScreen(
    repository: ChatRepository,
    initialAgentId: String? = null,
    onBack: () -> Unit,
    onOpenComputers: (() -> Unit)? = null
) {
    val homeState by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()

    var route by remember { mutableStateOf(MarketplaceRoute.HOME) }
    var activeShelf by remember { mutableStateOf<MarketplaceShelf?>(null) }

    var searchQuery by remember { mutableStateOf("") }
    var selectedCategory by remember { mutableStateOf("all") }

    var liveConnectors by remember { mutableStateOf<List<ConnectorInfo>>(emptyList()) }
    var catalogConnectors by remember { mutableStateOf<List<ConnectorInfo>>(emptyList()) }
    var cuaStatus by remember { mutableStateOf(CuaDriverStatus()) }
    var pluginItems by remember { mutableStateOf<List<MarketplacePluginItem>>(emptyList()) }
    var registries by remember { mutableStateOf<List<PluginRegistryItem>>(emptyList()) }
    var customPermissionIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var isLoading by remember { mutableStateOf(true) }
    var loadError by remember { mutableStateOf<String?>(null) }

    var activeSheet by remember { mutableStateOf<UnifiedSheetTarget?>(null) }
    var showPlusMenu by remember { mutableStateOf(false) }
    var showCustomMcpSheet by remember { mutableStateOf(false) }
    var showCustomPluginDialog by remember { mutableStateOf(false) }
    var showRegistriesDialog by remember { mutableStateOf(false) }
    var busyRowKeys by remember { mutableStateOf<Set<String>>(emptySet()) }
    var manualConnectConnector by remember { mutableStateOf<ConnectorInfo?>(null) }
    var manualConnectSaving by remember { mutableStateOf(false) }

    val navigateToComputers: () -> Unit = {
        if (onOpenComputers != null) onOpenComputers() else NativeActivityLauncher.launchComputers(context)
    }

    fun reload() {
        scope.launch {
            isLoading = true
            val connDef = async { runCatching { repository.api.listConnectorsStrict(context) } }
            val mcpDef = async { runCatching { repository.api.listAvailableMcpServers() }.getOrDefault(emptyList()) }
            val cuaDef = async { runCatching { repository.api.getCuaDriverStatus() }.getOrDefault(CuaDriverStatus()) }
            val plugDef = async { runCatching { repository.api.listPluginMarketplace(query = "", category = "all") } }

            val connRes = connDef.await()
            val mcpList = mcpDef.await()
            val cua = cuaDef.await()
            val plugRes = plugDef.await()

            connRes.onSuccess { live ->
                liveConnectors = live
                loadError = null
            }.onFailure { err ->
                if (plugRes.isFailure) {
                    loadError = err.message?.takeIf { it.isNotBlank() }
                        ?: if (isZh) "无法从 Host 加载插件与连接器" else "Could not load plugins & connectors"
                } else {
                    loadError = null
                }
            }
            catalogConnectors = mcpList
            cuaStatus = cua
            plugRes.onSuccess { res ->
                pluginItems = res.items
                registries = res.registries
            }
            if (!initialAgentId.isNullOrBlank()) {
                val hostCustom = repository.api.listBotCustomPermissionConnectorIds(context, initialAgentId)
                val toolCustom = liveConnectors
                    .filter { c -> c.tools.any { t -> t.disabled || (t.permission.isNotBlank() && t.permission != "ask") } }
                    .map { it.id.lowercase() }
                customPermissionIds = customPermissionIds + hostCustom + toolCustom
            }
            isLoading = false
        }
    }

    LaunchedEffect(Unit) { reload() }

    LaunchedEffect(Unit) {
        repository.oauthCallbackEvents.collect { ev ->
            if (ev.status.equals("success", ignoreCase = true) || ev.status.isBlank()) {
                haptics.confirm()
                Toast.makeText(
                    context,
                    if (isZh) "应用授权成功" else "Authorization completed",
                    Toast.LENGTH_SHORT
                ).show()
            } else if (!ev.error.isNullOrBlank()) {
                haptics.reject()
                Toast.makeText(context, ev.error, Toast.LENGTH_LONG).show()
            }
            reload()
        }
    }

    fun handleInlineAction(row: UnifiedCatalogRow) {
        if (row.rowKey in busyRowKeys) return
        busyRowKeys = busyRowKeys + row.rowKey
        scope.launch {
            when (row) {
                is UnifiedCatalogRow.PluginRowItem -> {
                    runCatching { repository.api.installMarketplacePlugin(row.plugin.id) }
                        .onSuccess {
                            haptics.confirm()
                            Toast.makeText(
                                context,
                                if (isZh) "已安装 ${row.title}" else "Installed ${row.title}",
                                Toast.LENGTH_SHORT
                            ).show()
                            repository.refreshPluginRuntime()
                            reload()
                        }
                        .onFailure { err ->
                            haptics.reject()
                            Toast.makeText(
                                context,
                                err.message ?: (if (isZh) "安装失败" else "Install failed"),
                                Toast.LENGTH_LONG
                            ).show()
                        }
                }
                is UnifiedCatalogRow.ConnectorRow -> {
                    val conn = row.connector
                    if (!conn.installed) {
                        val installRes = runCatching {
                            repository.api.installConnectorStrict(context, conn, enabled = true)
                        }
                        if (installRes.isFailure) {
                            haptics.reject()
                            Toast.makeText(
                                context,
                                installRes.exceptionOrNull()?.message ?: (if (isZh) "安装失败" else "Install failed"),
                                Toast.LENGTH_LONG
                            ).show()
                            busyRowKeys = busyRowKeys - row.rowKey
                            return@launch
                        }
                        if (!conn.requiresAuth && conn.transport != "oauth") {
                            haptics.confirm()
                            Toast.makeText(
                                context,
                                if (isZh) "已安装 ${row.title}" else "Installed ${row.title}",
                                Toast.LENGTH_SHORT
                            ).show()
                            reload()
                            busyRowKeys = busyRowKeys - row.rowKey
                            return@launch
                        }
                    }
                    when (val authRes = repository.api.beginConnectorOAuth(conn.id)) {
                        is ConnectorAuthLaunchResult.OAuthUrl -> {
                            val opened = launchOAuthCustomTab(context, authRes.url)
                            if (opened) {
                                haptics.confirm()
                                Toast.makeText(
                                    context,
                                    if (isZh) "请在浏览器中完成授权" else "Complete authorization in browser",
                                    Toast.LENGTH_SHORT
                                ).show()
                            } else {
                                manualConnectConnector = conn.copy(installed = true)
                            }
                        }
                        is ConnectorAuthLaunchResult.ConnectedDirectly -> {
                            haptics.confirm()
                            Toast.makeText(
                                context,
                                if (isZh) "已连接 ${row.title}" else "Connected ${row.title}",
                                Toast.LENGTH_SHORT
                            ).show()
                            reload()
                        }
                        is ConnectorAuthLaunchResult.ManualFallback -> {
                            manualConnectConnector = conn.copy(installed = true)
                            reload()
                        }
                    }
                }
            }
            busyRowKeys = busyRowKeys - row.rowKey
        }
    }

    val allRows = remember(liveConnectors, catalogConnectors, pluginItems, isZh, initialAgentId, customPermissionIds) {
        val liveById = liveConnectors.associateBy { it.id.lowercase() }
        val seenIds = HashSet<String>()
        val rows = mutableListOf<UnifiedCatalogRow>()

        liveConnectors.forEach { c ->
            seenIds.add(c.id.lowercase())
            val cat = BUILTIN_CONNECTOR_CATALOG.find { it.id.equals(c.id, ignoreCase = true) }?.category
                ?: c.category.ifBlank { if (c.transport == "stdio") "local" else "developer" }
            rows.add(
                UnifiedCatalogRow.ConnectorRow(
                    connector = c.copy(installed = true),
                    title = c.name.ifBlank { c.id },
                    subtitle = c.description.ifBlank { c.url.orEmpty() },
                    categoryId = cat,
                    hasCustomPerm = initialAgentId != null && c.id.lowercase() in customPermissionIds
                )
            )
        }
        catalogConnectors.forEach { c ->
            if (seenIds.add(c.id.lowercase())) {
                val cat = BUILTIN_CONNECTOR_CATALOG.find { it.id.equals(c.id, ignoreCase = true) }?.category
                    ?: c.category.ifBlank { if (c.transport == "stdio") "local" else "developer" }
                rows.add(
                    UnifiedCatalogRow.ConnectorRow(
                        connector = c,
                        title = c.name.ifBlank { c.id },
                        subtitle = c.description.ifBlank { c.url.orEmpty() },
                        categoryId = cat,
                        hasCustomPerm = initialAgentId != null && c.id.lowercase() in customPermissionIds
                    )
                )
            }
        }
        BUILTIN_CONNECTOR_CATALOG.forEach { entry ->
            if (seenIds.add(entry.id.lowercase())) {
                val live = liveById[entry.id.lowercase()]
                val info = live ?: ConnectorInfo(
                    id = entry.id,
                    name = entry.name,
                    description = if (isZh) entry.descZh else entry.descEn,
                    transport = entry.transport,
                    category = entry.category,
                    url = entry.defaultUrl.ifBlank { null },
                    connected = false,
                    enabled = false,
                    installed = false,
                    requiresAuth = entry.isOAuthApp,
                    oauthProvider = if (entry.isOAuthApp) entry.id else null
                )
                rows.add(
                    UnifiedCatalogRow.ConnectorRow(
                        connector = info,
                        title = info.name,
                        subtitle = info.description,
                        categoryId = entry.category,
                        hasCustomPerm = initialAgentId != null && info.id.lowercase() in customPermissionIds
                    )
                )
            }
        }
        pluginItems.filter { it.id != "cua-driver" && it.id != "cua" }.forEach { p ->
            rows.add(
                UnifiedCatalogRow.PluginRowItem(
                    plugin = p,
                    title = p.name.resolve(isZh),
                    subtitle = p.description.resolve(isZh)
                )
            )
        }

        if (initialAgentId != null) {
            rows.sortedByDescending { row ->
                when (row) {
                    is UnifiedCatalogRow.ConnectorRow -> when {
                        row.hasCustomPerm -> 3
                        row.connector.connected -> 2
                        row.isInstalled -> 1
                        else -> 0
                    }
                    is UnifiedCatalogRow.PluginRowItem -> if (row.isInstalled) 1 else 0
                }
            }
        } else {
            rows
        }
    }

    val needsAuthRows = remember(allRows) { allRows.filter { it.needsAuth } }
    val shelves = remember(allRows) { buildPreviewShelves(allRows) }
    val categoryChips = remember {
        listOf(
            "all" to ("全部" to "All"),
            "device" to ("设备" to "Device"),
            "extensions" to ("扩展" to "Extensions"),
            "productivity" to ("效率" to "Productivity"),
            "developer" to ("开发" to "Developer"),
            "knowledge" to ("知识" to "Knowledge"),
            "communication" to ("沟通" to "Messaging"),
            "local" to ("本地 MCP" to "Local MCP"),
            "ui" to ("界面 UI" to "UI"),
            "automation" to ("自动化" to "Automation"),
            "ai" to ("AI" to "AI")
        )
    }

    val filteredRows = remember(allRows, searchQuery, selectedCategory) {
        val q = searchQuery.trim().lowercase()
        allRows.filter { row ->
            val catOk = when (selectedCategory.lowercase()) {
                "all" -> true
                "device" -> row.isDeviceOrLocal
                "extensions" -> row.isExtension
                else -> row.categoryId.equals(selectedCategory, ignoreCase = true)
            }
            val qOk = q.isEmpty() ||
                row.title.lowercase().contains(q) ||
                row.subtitle.lowercase().contains(q) ||
                row.rowKey.lowercase().contains(q)
            catOk && qOk
        }
    }

    if (route != MarketplaceRoute.HOME) {
        BackHandler {
            if (route == MarketplaceRoute.SHELF) {
                activeShelf = null
                route = MarketplaceRoute.HOME
            } else {
                route = MarketplaceRoute.HOME
            }
        }
    }

    Scaffold(containerColor = colors.bgPaper) { innerPadding ->
        AnimatedContent(
            targetState = route,
            transitionSpec = {
                val forward = targetState != MarketplaceRoute.HOME
                (slideInHorizontally { if (forward) it / 4 else -it / 4 } + fadeIn()) togetherWith
                    (slideOutHorizontally { if (forward) -it / 4 else it / 4 } + fadeOut())
            },
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
            label = "marketplace_route"
        ) { currentRoute ->
            when (currentRoute) {
                MarketplaceRoute.HOME -> {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(horizontal = 16.dp)
                    ) {
                        // Top bar: X + Title + top-right "Yours" / "已安装" pill
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            CircleIconButton(
                                icon = Icons.Rounded.Close,
                                contentDescription = tr("关闭", "Close"),
                                onClick = onBack
                            )
                            Spacer(Modifier.width(12.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = if (initialAgentId != null) tr("工具与权限", "Tools & Permissions")
                                    else tr("插件与应用", "Plugins & Apps"),
                                    color = colors.textPrimary,
                                    fontSize = 19.sp,
                                    fontWeight = FontWeight.Bold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                if (initialAgentId != null) {
                                    val botName = homeState.agents.find { it.id == initialAgentId }?.name ?: initialAgentId
                                    Text(botName, color = colors.textSecondary, fontSize = 12.sp)
                                }
                            }
                            YoursPillButton(
                                needsAuthCount = needsAuthRows.size,
                                onClick = {
                                    haptics.tick()
                                    route = MarketplaceRoute.YOURS
                                }
                            )
                        }

                        // Sleek borderless filled search pill
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = colors.bgSurface2,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(42.dp)
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .padding(horizontal = 14.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Search,
                                    contentDescription = null,
                                    tint = colors.textMuted,
                                    modifier = Modifier.size(18.dp)
                                )
                                Spacer(Modifier.width(8.dp))
                                Box(
                                    modifier = Modifier.weight(1f),
                                    contentAlignment = Alignment.CenterStart
                                ) {
                                    if (searchQuery.isEmpty()) {
                                        Text(
                                            text = tr("搜索应用、MCP 或插件…", "Search apps, MCP or extensions…"),
                                            color = colors.textMuted,
                                            fontSize = 14.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                    BasicTextField(
                                        value = searchQuery,
                                        onValueChange = { searchQuery = it },
                                        singleLine = true,
                                        textStyle = TextStyle(
                                            color = colors.textPrimary,
                                            fontSize = 14.sp
                                        ),
                                        cursorBrush = SolidColor(colors.textPrimary),
                                        modifier = Modifier.fillMaxWidth()
                                    )
                                }
                                if (searchQuery.isNotEmpty()) {
                                    IconButton(
                                        onClick = { searchQuery = "" },
                                        modifier = Modifier.size(28.dp)
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Close,
                                            contentDescription = tr("清除", "Clear"),
                                            tint = colors.textMuted,
                                            modifier = Modifier.size(16.dp)
                                        )
                                    }
                                }
                            }
                        }

                        Spacer(Modifier.height(10.dp))

                        // Sleek capsule category pills (All / Device / Extensions + categories)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .holdBackSwipeWhileDragging()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(7.dp)
                        ) {
                            categoryChips.forEach { (id, labels) ->
                                val selected = selectedCategory == id
                                Surface(
                                    onClick = {
                                        haptics.tick()
                                        selectedCategory = id
                                    },
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = if (selected) colors.accent else colors.bgSurface2
                                ) {
                                    Text(
                                        text = if (isZh) labels.first else labels.second,
                                        color = if (selected) colors.accentText else colors.textSecondary,
                                        fontSize = 12.5.sp,
                                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                        modifier = Modifier.padding(horizontal = 13.dp, vertical = 7.dp)
                                    )
                                }
                            }
                        }

                        if (isLoading) {
                            LinearProgressIndicator(modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp))
                        }

                        if (loadError != null) {
                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.card),
                                color = colors.danger.copy(alpha = if (colors.isDark) 0.16f else 0.08f),
                                border = BorderStroke(RokBotSize.border, colors.danger.copy(alpha = 0.35f)),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 6.dp)
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Text(loadError.orEmpty(), color = colors.danger, fontSize = 13.sp, modifier = Modifier.weight(1f))
                                    TextButton(onClick = { reload() }) {
                                        Text(tr("重试", "Retry"), color = colors.textPrimary)
                                    }
                                }
                            }
                        }

                        val isAllRestingView = searchQuery.isBlank() && selectedCategory == "all"

                        LazyColumn(
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            contentPadding = PaddingValues(top = 8.dp, bottom = 28.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            if (isAllRestingView) {
                                item(key = "settings_panel_slots") {
                                    PluginSlotHost(
                                        slotName = "settings.panel",
                                        repository = repository
                                    )
                                }

                                shelves.forEach { shelf ->
                                    item(key = "shelf_hdr_${shelf.id}") {
                                        ShelfHeaderRow(
                                            title = if (isZh) shelf.titleZh else shelf.titleEn,
                                            onViewAll = {
                                                haptics.tick()
                                                activeShelf = shelf
                                                route = MarketplaceRoute.SHELF
                                            }
                                        )
                                    }
                                    item(key = "shelf_row_${shelf.id}") {
                                        val shelfListState = rememberLazyListState()
                                        val snapFling = rememberSnapFlingBehavior(lazyListState = shelfListState)
                                        LazyRow(
                                            state = shelfListState,
                                            flingBehavior = snapFling,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                            contentPadding = PaddingValues(horizontal = 2.dp, vertical = 4.dp),
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .holdBackSwipeWhileDragging()
                                        ) {
                                            items(
                                                items = shelf.rows.take(8),
                                                key = { "shelf:${shelf.id}:${it.rowKey}" }
                                            ) { row ->
                                                ShelfPluginCard(
                                                    row = row,
                                                    isBusy = row.rowKey in busyRowKeys,
                                                    onAction = { handleInlineAction(row) },
                                                    onClick = { activeSheet = row.sheetTarget }
                                                )
                                            }
                                        }
                                    }
                                }
                            } else {
                                if (selectedCategory == "device" && searchQuery.isBlank()) {
                                    item(key = "native_computers_link_card") {
                                        Surface(
                                            onClick = { navigateToComputers() },
                                            shape = RoundedCornerShape(RokBotRadius.card),
                                            color = colors.bgCard,
                                            border = BorderStroke(RokBotSize.border, colors.border),
                                            modifier = Modifier.fillMaxWidth()
                                        ) {
                                            Row(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .padding(horizontal = 14.dp, vertical = 12.dp),
                                                verticalAlignment = Alignment.CenterVertically
                                            ) {
                                                Surface(
                                                    shape = RoundedCornerShape(11.dp),
                                                    color = Color(0xFF06B6D4).copy(alpha = if (colors.isDark) 0.22f else 0.14f),
                                                    modifier = Modifier.size(44.dp)
                                                ) {
                                                    Box(contentAlignment = Alignment.Center) {
                                                        Icon(
                                                            imageVector = Icons.Rounded.Computer,
                                                            contentDescription = null,
                                                            tint = Color(0xFF06B6D4),
                                                            modifier = Modifier.size(22.dp)
                                                        )
                                                    }
                                                }
                                                Spacer(Modifier.width(12.dp))
                                                Column(modifier = Modifier.weight(1f)) {
                                                    Row(
                                                        verticalAlignment = Alignment.CenterVertically,
                                                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                                                    ) {
                                                        Text(
                                                            text = tr("电脑与桌面控制（系统内置）", "Computers & Desktop Control (Built-in)"),
                                                            color = colors.textPrimary,
                                                            fontSize = 14.5.sp,
                                                            fontWeight = FontWeight.SemiBold,
                                                            maxLines = 1,
                                                            overflow = TextOverflow.Ellipsis,
                                                            modifier = Modifier.weight(1f, fill = false)
                                                        )
                                                        Surface(
                                                            shape = RoundedCornerShape(6.dp),
                                                            color = (if (cuaStatus.enabled) colors.success else colors.textMuted).copy(alpha = 0.14f)
                                                        ) {
                                                            Text(
                                                                text = if (cuaStatus.enabled) tr("已启用", "On") else tr("已停用", "Off"),
                                                                color = if (cuaStatus.enabled) colors.success else colors.textMuted,
                                                                fontSize = 10.5.sp,
                                                                fontWeight = FontWeight.SemiBold,
                                                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                                                            )
                                                        }
                                                    }
                                                    Spacer(Modifier.height(2.dp))
                                                    Text(
                                                        text = tr("前往「设置 → 电脑」管理桌面节点、权限与急停", "Manage desktop nodes, permissions & stop in Settings → Computers"),
                                                        color = colors.textSecondary,
                                                        fontSize = 12.sp,
                                                        maxLines = 2,
                                                        overflow = TextOverflow.Ellipsis
                                                    )
                                                }
                                                Spacer(Modifier.width(6.dp))
                                                Icon(
                                                    imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                                                    contentDescription = null,
                                                    tint = colors.textMuted,
                                                    modifier = Modifier.size(18.dp)
                                                )
                                            }
                                        }
                                    }
                                }
                                if (filteredRows.isEmpty() && !isLoading) {
                                    item(key = "empty_filter") {
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(vertical = 48.dp),
                                            contentAlignment = Alignment.Center
                                        ) {
                                            Text(
                                                text = tr("未找到匹配的应用或插件", "No matching apps or extensions"),
                                                color = colors.textMuted,
                                                fontSize = 14.sp
                                            )
                                        }
                                    }
                                } else {
                                    items(
                                        items = filteredRows,
                                        key = { "filtered:${it.rowKey}" }
                                    ) { row ->
                                        PluginRow(
                                            row = row,
                                            isBusy = row.rowKey in busyRowKeys,
                                            onAction = { handleInlineAction(row) },
                                            onClick = { activeSheet = row.sheetTarget }
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                MarketplaceRoute.SHELF -> {
                    val shelf = activeShelf
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(horizontal = 16.dp)
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            CircleIconButton(
                                icon = Icons.AutoMirrored.Rounded.ArrowBack,
                                contentDescription = tr("返回", "Back"),
                                onClick = {
                                    activeShelf = null
                                    route = MarketplaceRoute.HOME
                                }
                            )
                            Spacer(Modifier.width(12.dp))
                            Text(
                                text = shelf?.let { if (isZh) it.titleZh else it.titleEn }.orEmpty(),
                                color = colors.textPrimary,
                                fontSize = 19.sp,
                                fontWeight = FontWeight.Bold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f)
                            )
                            YoursPillButton(
                                needsAuthCount = needsAuthRows.size,
                                onClick = { route = MarketplaceRoute.YOURS }
                            )
                        }
                        LazyColumn(
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            contentPadding = PaddingValues(top = 6.dp, bottom = 28.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            items(
                                items = shelf?.rows.orEmpty(),
                                key = { "fullshelf:${it.rowKey}" }
                            ) { row ->
                                PluginRow(
                                    row = row,
                                    isBusy = row.rowKey in busyRowKeys,
                                    onAction = { handleInlineAction(row) },
                                    onClick = { activeSheet = row.sheetTarget }
                                )
                            }
                        }
                    }
                }

                MarketplaceRoute.YOURS -> {
                    PluginsYoursScreen(
                        allRows = allRows,
                        busyRowKeys = busyRowKeys,
                        cuaStatus = cuaStatus,
                        showPlusMenu = showPlusMenu,
                        onShowPlusMenuChange = { showPlusMenu = it },
                        onBack = { route = MarketplaceRoute.HOME },
                        onOpenRow = { activeSheet = it.sheetTarget },
                        onActionRow = { handleInlineAction(it) },
                        onOpenCua = { navigateToComputers() },
                        onAddCustomMcp = {
                            showPlusMenu = false
                            showCustomMcpSheet = true
                        },
                        onAddCustomPlugin = {
                            showPlusMenu = false
                            showCustomPluginDialog = true
                        },
                        onManageRegistries = {
                            showPlusMenu = false
                            showRegistriesDialog = true
                        }
                    )
                }
            }
        }
    }

    activeSheet?.let { sheetTarget ->
        ConnectorSheet(
            target = sheetTarget,
            repository = repository,
            agents = homeState.agents.filter { !it.isGroup },
            initialAgentId = initialAgentId,
            onDismiss = { activeSheet = null },
            onRefresh = { reload() },
            onCustomPermissionSaved = { cid ->
                customPermissionIds = customPermissionIds + cid.lowercase()
            },
            onOpenComputers = onOpenComputers
        )
    }

    manualConnectConnector?.let { conn ->
        AddConnectorAccountDialog(
            connectorName = conn.name.ifBlank { conn.id },
            isFirstAccount = conn.accounts.isEmpty(),
            saving = manualConnectSaving,
            onDismiss = { if (!manualConnectSaving) manualConnectConnector = null },
            onSubmit = { label, email, apiKey, setDefault ->
                manualConnectSaving = true
                scope.launch {
                    runCatching {
                        if (!conn.installed) {
                            repository.api.installConnectorStrict(
                                context, conn, enabled = true,
                                accountLabel = label, accountEmail = email, accountApiKey = apiKey
                            )
                        } else {
                            repository.api.addConnectorAccount(
                                connectorId = conn.id,
                                label = label,
                                email = email.ifBlank { null },
                                apiKey = apiKey.ifBlank { null },
                                setDefault = setDefault
                            )
                        }
                    }.onSuccess {
                        haptics.confirm()
                        manualConnectConnector = null
                        Toast.makeText(context, if (isZh) "已添加账号「$label」" else "Added \"$label\"", Toast.LENGTH_SHORT).show()
                        reload()
                    }.onFailure { err ->
                        haptics.reject()
                        Toast.makeText(context, err.message ?: (if (isZh) "连接失败" else "Connect failed"), Toast.LENGTH_LONG).show()
                    }
                    manualConnectSaving = false
                }
            }
        )
    }

    if (showCustomMcpSheet) {
        CustomMcpInstallSheet(
            onDismiss = { showCustomMcpSheet = false },
            onInstall = { name, url, transport, desc ->
                scope.launch {
                    val res = repository.api.installCustomMcpConnector(name, url, transport, desc)
                    res.onSuccess {
                        haptics.confirm()
                        showCustomMcpSheet = false
                        Toast.makeText(context, if (isZh) "已添加 $name" else "Added $name", Toast.LENGTH_SHORT).show()
                        reload()
                    }.onFailure { err ->
                        haptics.reject()
                        Toast.makeText(context, (if (isZh) "添加失败: " else "Add failed: ") + (err.message ?: ""), Toast.LENGTH_LONG).show()
                    }
                }
            }
        )
    }

    if (showCustomPluginDialog) {
        CustomPluginManifestDialog(
            onDismiss = { showCustomPluginDialog = false },
            onCreate = { manifestJson ->
                scope.launch {
                    runCatching { repository.api.createCustomPlugin(manifestJson, enabled = true) }
                        .onSuccess { res ->
                            haptics.confirm()
                            showCustomPluginDialog = false
                            Toast.makeText(
                                context,
                                if (isZh) "已安装自定义插件 ${res.id}" else "Installed custom plugin ${res.id}",
                                Toast.LENGTH_SHORT
                            ).show()
                            repository.refreshPluginRuntime()
                            reload()
                        }
                        .onFailure { err ->
                            haptics.reject()
                            Toast.makeText(context, err.message ?: (if (isZh) "创建失败" else "Create failed"), Toast.LENGTH_LONG).show()
                        }
                }
            }
        )
    }

    if (showRegistriesDialog) {
        PluginRegistriesDialog(
            registries = registries,
            onDismiss = { showRegistriesDialog = false },
            onAdd = { url, name ->
                scope.launch {
                    runCatching { repository.api.addPluginRegistry(url, name) }
                        .onSuccess { next ->
                            registries = next
                            haptics.confirm()
                        }
                        .onFailure { err ->
                            Toast.makeText(context, err.message ?: (if (isZh) "添加源失败" else "Failed to add registry"), Toast.LENGTH_SHORT).show()
                        }
                }
            },
            onRemove = { url ->
                scope.launch {
                    runCatching { repository.api.removePluginRegistry(url) }
                        .onSuccess { next ->
                            registries = next
                            haptics.confirm()
                        }
                }
            }
        )
    }
}

/**
 * 5-section `PluginsYoursScreen`:
 * 1. Needs auth -> 2. Connected Apps & MCP -> 3. Device & Desktop CUA ->
 * 4. Installed Extensions & Custom MCP / Plugin Studio + `+` -> 5. Admin-disabled.
 */
@Composable
private fun PluginsYoursScreen(
    allRows: List<UnifiedCatalogRow>,
    busyRowKeys: Set<String>,
    cuaStatus: CuaDriverStatus,
    showPlusMenu: Boolean,
    onShowPlusMenuChange: (Boolean) -> Unit,
    onBack: () -> Unit,
    onOpenRow: (UnifiedCatalogRow) -> Unit,
    onActionRow: (UnifiedCatalogRow) -> Unit,
    onOpenCua: () -> Unit,
    onAddCustomMcp: () -> Unit,
    onAddCustomPlugin: () -> Unit,
    onManageRegistries: () -> Unit
) {
    val colors = RokBotPalette

    val installed = remember(allRows) { allRows.filter { it.isInstalled } }
    // 1. Needs auth
    val needsAuth = remember(installed) { installed.filter { it.needsAuth } }
    // 5. Admin-disabled (installed but disabled)
    val disabled = remember(installed) { installed.filter { !it.isEnabled && !it.needsAuth } }
    // 3. Device & Desktop CUA
    val deviceRows = remember(installed) { installed.filter { it.isEnabled && !it.needsAuth && it.isDeviceOrLocal } }
    // 4. Installed Extensions & Custom
    val extensionRows = remember(installed) { installed.filter { it.isEnabled && !it.needsAuth && !it.isDeviceOrLocal && it.isExtension } }
    // 2. Connected Apps & MCP
    val connectedApps = remember(installed) { installed.filter { it.isEnabled && !it.needsAuth && !it.isDeviceOrLocal && !it.isExtension } }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 16.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            CircleIconButton(
                icon = Icons.AutoMirrored.Rounded.ArrowBack,
                contentDescription = tr("返回", "Back"),
                onClick = onBack
            )
            Spacer(Modifier.width(12.dp))
            Text(
                text = tr("已安装", "Yours"),
                color = colors.textPrimary,
                fontSize = 19.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f)
            )
            Box {
                CircleIconButton(
                    icon = Icons.Rounded.Add,
                    contentDescription = tr("添加", "Add"),
                    onClick = { onShowPlusMenuChange(true) }
                )
                DropdownMenu(
                    expanded = showPlusMenu,
                    onDismissRequest = { onShowPlusMenuChange(false) },
                    containerColor = colors.bgCard
                ) {
                    DropdownMenuItem(
                        text = { Text(tr("添加自定义 MCP", "Add Custom MCP")) },
                        leadingIcon = { Icon(Icons.Rounded.AddLink, contentDescription = null) },
                        onClick = onAddCustomMcp
                    )
                    DropdownMenuItem(
                        text = { Text(tr("导入自定义插件清单", "Custom Plugin Studio")) },
                        leadingIcon = { Icon(Icons.Rounded.Code, contentDescription = null) },
                        onClick = onAddCustomPlugin
                    )
                    DropdownMenuItem(
                        text = { Text(tr("第三方插件源", "Plugin Registries")) },
                        leadingIcon = { Icon(Icons.Rounded.Source, contentDescription = null) },
                        onClick = onManageRegistries
                    )
                }
            }
        }

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(top = 4.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            // ① Needs auth
            if (needsAuth.isNotEmpty()) {
                item(key = "yours_hdr_auth") {
                    SectionLabel(tr("需要授权", "Needs auth"))
                }
                items(needsAuth, key = { "yours_auth:${it.rowKey}" }) { row ->
                    PluginRow(
                        row = row,
                        isBusy = row.rowKey in busyRowKeys,
                        onAction = { onActionRow(row) },
                        onClick = { onOpenRow(row) }
                    )
                }
            }

            // ② Connected Apps & MCP
            item(key = "yours_hdr_apps") {
                SectionLabel(tr("已连接应用与 MCP", "Connected Apps & MCP"))
            }
            if (connectedApps.isEmpty()) {
                item(key = "yours_empty_apps") {
                    Text(
                        text = tr("尚未连接外部应用或 MCP", "No connected apps or MCP yet"),
                        color = colors.textMuted,
                        fontSize = 13.sp,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 8.dp)
                    )
                }
            } else {
                items(connectedApps, key = { "yours_apps:${it.rowKey}" }) { row ->
                    PluginRow(row = row, onClick = { onOpenRow(row) })
                }
            }

            // ③ Built-in Computers & Desktop Control
            item(key = "yours_hdr_device") {
                SectionLabel(tr("电脑与桌面控制（内置）", "Computers & Desktop Control (Built-in)"))
            }
            item(key = "yours_cua_row") {
                Surface(
                    onClick = onOpenCua,
                    shape = RoundedCornerShape(RokBotRadius.card),
                    color = colors.bgCard,
                    border = BorderStroke(RokBotSize.border, colors.border),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 72.dp)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = Color(0xFF06B6D4).copy(alpha = if (colors.isDark) 0.22f else 0.14f),
                            modifier = Modifier.size(44.dp)
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(
                                    imageVector = Icons.Rounded.Computer,
                                    contentDescription = null,
                                    tint = Color(0xFF06B6D4),
                                    modifier = Modifier.size(22.dp)
                                )
                            }
                        }
                        Spacer(Modifier.width(12.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = tr("管理电脑、权限与急停", "Manage Computers, Permissions & Stop"),
                                color = colors.textPrimary,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            Text(
                                text = cuaStatus.machineName.ifBlank { tr("前往「设置 → 电脑」管理", "Manage in Settings → Computers") },
                                color = colors.textSecondary,
                                fontSize = 12.5.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        Text(
                            text = if (cuaStatus.enabled) tr("已启用", "On") else tr("已停用", "Off"),
                            color = if (cuaStatus.enabled) colors.success else colors.textMuted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium
                        )
                        Spacer(Modifier.width(4.dp))
                        Icon(Icons.AutoMirrored.Rounded.KeyboardArrowRight, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(18.dp))
                    }
                }
            }
            items(deviceRows, key = { "yours_dev:${it.rowKey}" }) { row ->
                PluginRow(row = row, onClick = { onOpenRow(row) })
            }

            // ④ Installed Extensions & Custom MCP / Plugin Studio + '+'
            item(key = "yours_hdr_ext") {
                SectionLabel(tr("已安装扩展与自定义", "Installed Extensions & Custom"))
            }
            items(extensionRows, key = { "yours_ext:${it.rowKey}" }) { row ->
                PluginRow(row = row, onClick = { onOpenRow(row) })
            }
            item(key = "yours_studio_actions") {
                InsetGroup {
                    InsetNavRow(
                        title = tr("添加自定义 MCP 服务器", "Add Custom MCP Server"),
                        subtitle = tr("连接 HTTP / SSE 自建工具端点", "Connect custom HTTP or SSE endpoints"),
                        leadingIcon = Icons.Rounded.AddLink,
                        titleColor = colors.textPrimary,
                        onClick = onAddCustomMcp
                    )
                    InsetDivider()
                    InsetNavRow(
                        title = tr("Plugin Studio · 导入自定义清单", "Plugin Studio · Custom Manifest"),
                        subtitle = tr("粘贴 JSON 扩展主题、插槽或斜杠命令", "Import JSON for UI slots, themes & slash commands"),
                        leadingIcon = Icons.Rounded.Code,
                        onClick = onAddCustomPlugin
                    )
                }
            }

            // ⑤ Admin-disabled
            if (disabled.isNotEmpty()) {
                item(key = "yours_hdr_disabled") {
                    SectionLabel(tr("管理员已停用 / 已暂停", "Admin-disabled"))
                }
                items(disabled, key = { "yours_dis:${it.rowKey}" }) { row ->
                    PluginRow(row = row, onClick = { onOpenRow(row) })
                }
            }
        }
    }
}

@Composable
private fun YoursPillButton(
    needsAuthCount: Int,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(RokBotRadius.pill),
        color = colors.bgCard,
        border = BorderStroke(RokBotSize.border, colors.border)
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 13.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            if (needsAuthCount > 0) {
                Box(
                    modifier = Modifier
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(colors.warning)
                )
            }
            Text(
                text = tr("已安装", "Yours"),
                color = colors.textPrimary,
                fontSize = 13.5.sp,
                fontWeight = FontWeight.SemiBold
            )
        }
    }
}

@Composable
private fun ShelfHeaderRow(
    title: String,
    onViewAll: () -> Unit
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 12.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            text = title,
            color = colors.textPrimary,
            fontSize = 17.sp,
            fontWeight = FontWeight.Bold,
            modifier = Modifier.weight(1f)
        )
        Row(
            modifier = Modifier
                .clip(RoundedCornerShape(RokBotRadius.pill))
                .clickable(onClick = onViewAll)
                .padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = tr("查看全部", "View all"),
                color = colors.textSecondary,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium
            )
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                contentDescription = null,
                tint = colors.textSecondary,
                modifier = Modifier.size(16.dp)
            )
        }
    }
}

/** Compact dense `PluginRow` so more marketplace items & capabilities fit per viewport. */
@Composable
private fun PluginRow(
    row: UnifiedCatalogRow,
    isBusy: Boolean = false,
    onAction: (() -> Unit)? = null,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val (icon, tint) = resolveRowIconAndTint(row, colors)
    val rawId = row.rowKey.substringAfter(':')

    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(12.dp),
        color = colors.bgCard,
        border = BorderStroke(0.5.dp, colors.border.copy(alpha = if (colors.isDark) 0.55f else 0.7f)),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 54.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 11.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            ConnectorBrandTile(
                id = rawId,
                name = row.title,
                size = 36.dp,
                fallbackIcon = icon,
                fallbackTint = tint
            )
            Spacer(Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp)
                ) {
                    Text(
                        text = row.title,
                        color = colors.textPrimary,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    if (row is UnifiedCatalogRow.PluginRowItem) {
                        val v = row.plugin.version.trim()
                        if (v.isNotBlank()) {
                            Text(
                                text = "v$v",
                                color = colors.textMuted,
                                fontSize = 10.sp,
                                fontFamily = FontFamily.Monospace
                            )
                        }
                    }
                }
                if (row.subtitle.isNotBlank()) {
                    Spacer(Modifier.height(1.dp))
                    Text(
                        text = row.subtitle,
                        color = colors.textSecondary,
                        fontSize = 11.5.sp,
                        lineHeight = 15.sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
            Spacer(Modifier.width(8.dp))
            InlineRowActionBadge(
                row = row,
                isBusy = isBusy,
                onAction = onAction
            )
            Spacer(Modifier.width(2.dp))
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                contentDescription = null,
                tint = colors.textMuted.copy(alpha = 0.7f),
                modifier = Modifier.size(16.dp)
            )
        }
    }
}

/** Compact icon-first vertical app tile for horizontal marketplace shelves. */
@Composable
private fun ShelfPluginCard(
    row: UnifiedCatalogRow,
    isBusy: Boolean,
    onAction: () -> Unit,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val (icon, tint) = resolveRowIconAndTint(row, colors)
    val rawId = row.rowKey.substringAfter(':')

    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(12.dp),
        color = colors.bgCard,
        border = BorderStroke(0.5.dp, colors.border.copy(alpha = if (colors.isDark) 0.55f else 0.7f)),
        modifier = Modifier
            .width(104.dp)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 10.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            ConnectorBrandTile(
                id = rawId,
                name = row.title,
                size = 44.dp,
                fallbackIcon = icon,
                fallbackTint = tint
            )
            Text(
                text = row.title,
                color = colors.textPrimary,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.Center
            )
            InlineRowActionBadge(
                row = row,
                isBusy = isBusy,
                onAction = onAction
            )
        }
    }
}

@Composable
private fun InlineRowActionBadge(
    row: UnifiedCatalogRow,
    isBusy: Boolean,
    onAction: (() -> Unit)?
) {
    val colors = RokBotPalette
    val canAction = onAction != null && (!row.isInstalled || row.needsAuth)
    if (isBusy) {
        Surface(
            shape = RoundedCornerShape(RokBotRadius.pill),
            color = colors.bgSurface2
        ) {
            Box(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
                contentAlignment = Alignment.Center
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(13.dp),
                    strokeWidth = 2.dp,
                    color = colors.textPrimary
                )
            }
        }
    } else if (canAction) {
        val isConnect = row.needsAuth || (row is UnifiedCatalogRow.ConnectorRow && row.connector.requiresAuth)
        val label = if (isConnect) tr("连接", "Connect") else tr("添加", "Add")
        Surface(
            onClick = { onAction?.invoke() },
            shape = RoundedCornerShape(RokBotRadius.pill),
            color = if (row.needsAuth) colors.warning.copy(alpha = if (colors.isDark) 0.22f else 0.14f)
            else colors.bgSurface2
        ) {
            Text(
                text = label,
                color = if (row.needsAuth) colors.warning else colors.textPrimary,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp)
            )
        }
    } else {
        val (statusLabel, statusColor) = when {
            row is UnifiedCatalogRow.ConnectorRow && row.connector.connected ->
                tr("已连接", "Connected") to colors.success
            row.isInstalled && row.isEnabled ->
                tr("已启用", "Enabled") to colors.success
            row.isInstalled ->
                tr("已停用", "Disabled") to colors.textMuted
            else ->
                tr("添加", "Add") to colors.textPrimary
        }
        Surface(
            shape = RoundedCornerShape(RokBotRadius.pill),
            color = statusColor.copy(alpha = 0.12f)
        ) {
            Text(
                text = statusLabel,
                color = statusColor,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
            )
        }
    }
}

private fun resolveRowIconAndTint(
    row: UnifiedCatalogRow,
    colors: dev.rokbot.design.tokens.RokBotColors
): Pair<ImageVector, Color> = when (row) {
    is UnifiedCatalogRow.ConnectorRow -> {
        iconForConnector(row.connector.id, row.connector.transport) to colors.textPrimary
    }
    is UnifiedCatalogRow.PluginRowItem -> {
        when (row.plugin.id.lowercase()) {
            "coding-workbench", "coding-agents" -> LucideTerminalIcon to Color(0xFF0F172A)
            "markdown-exporter", "markdown-export" -> Icons.Rounded.Download to Color(0xFF0284C7)
            "webhook-automator", "webhook" -> Icons.Rounded.Bolt to Color(0xFFEA580C)
            "agy-remote", "antigravity-remote" -> Icons.Rounded.RocketLaunch to Color(0xFF0D9488)
            else -> resolvePluginIcon(row.plugin.icon) to
                (parseHexColorOrNull(
                    row.plugin.themeTokens["--rok-blue-accent"] ?: row.plugin.themeTokens["accentHex"]
                ) ?: colors.textPrimary)
        }
    }
}

private fun buildPreviewShelves(allRows: List<UnifiedCatalogRow>): List<MarketplaceShelf> {
    if (allRows.isEmpty()) return emptyList()
    val shelves = mutableListOf<MarketplaceShelf>()

    val forYouIds = setOf("github", "notion", "google-calendar", "mcp-filesystem", "coding-agents", "agy-remote")
    val forYou = (allRows.filter {
        val rawId = it.rowKey.substringAfter(':')
        rawId in forYouIds || it.isInstalled
    } + allRows).distinctBy { it.rowKey }
    shelves.add(MarketplaceShelf("for_you", "为你推荐", "For You", forYou))

    val team = allRows.filter { it.categoryId in setOf("productivity", "knowledge", "communication") }
    if (team.isNotEmpty()) shelves.add(MarketplaceShelf("team", "团队协作", "Team", team))

    val featured = allRows.filter {
        val rawId = it.rowKey.substringAfter(':')
        rawId in setOf("github", "linear", "figma", "slack", "vercel", "supabase", "mcp-playwright") || it.isExtension
    }
    if (featured.isNotEmpty()) shelves.add(MarketplaceShelf("featured", "精选", "Featured", featured))

    val popular = allRows.filter {
        it.categoryId in setOf("developer", "communication", "local")
    }
    if (popular.isNotEmpty()) shelves.add(MarketplaceShelf("popular", "热门", "Popular", popular))

    val extensions = allRows.filter { it.isExtension }
    if (extensions.isNotEmpty()) shelves.add(MarketplaceShelf("extensions", "扩展插件", "Extensions", extensions))

    val localMcp = allRows.filter { it.isDeviceOrLocal }
    if (localMcp.isNotEmpty()) shelves.add(MarketplaceShelf("local_mcp", "本地 MCP 与设备", "Local MCP & Device", localMcp))

    return shelves
}

@Composable
private fun CustomPluginManifestDialog(
    onDismiss: () -> Unit,
    onCreate: (JsonObject) -> Unit
) {
    val colors = RokBotPalette
    var rawJson by remember { mutableStateOf(SAMPLE_CUSTOM_MANIFEST_JSON) }
    var parseError by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = colors.bgCard,
        title = {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = tr("导入自定义插件清单", "Custom Plugin Manifest"),
                    color = colors.textPrimary,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                TextButton(onClick = {
                    rawJson = SAMPLE_CUSTOM_MANIFEST_JSON
                    parseError = null
                }) {
                    Text(tr("重置示例", "Sample"), fontSize = 12.sp, color = colors.textPrimary)
                }
            }
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = tr(
                        "输入符合 PluginManifest 规范的 JSON（支持 ui.themeTokens、ui.slots 与 slashCommands）。",
                        "Paste a valid PluginManifest JSON with ui.themeTokens, ui.slots & slashCommands."
                    ),
                    color = colors.textSecondary,
                    fontSize = 12.sp
                )
                OutlinedTextField(
                    value = rawJson,
                    onValueChange = {
                        rawJson = it
                        parseError = null
                    },
                    textStyle = LocalTextStyle.current.copy(
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.5.sp
                    ),
                    shape = RoundedCornerShape(RokBotRadius.input),
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(230.dp)
                )
                if (!parseError.isNullOrBlank()) {
                    Text(parseError.orEmpty(), color = colors.danger, fontSize = 12.sp)
                }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    runCatching { HostEventDecoder.json.parseToJsonElement(rawJson).jsonObject }
                        .onSuccess { obj -> onCreate(obj) }
                        .onFailure { err -> parseError = err.message ?: "Invalid JSON" }
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.accent,
                    contentColor = colors.accentText
                )
            ) {
                Text(tr("安装", "Install"))
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(tr("取消", "Cancel"), color = colors.textSecondary)
            }
        }
    )
}

@Composable
private fun PluginRegistriesDialog(
    registries: List<PluginRegistryItem>,
    onDismiss: () -> Unit,
    onAdd: (url: String, name: String) -> Unit,
    onRemove: (url: String) -> Unit
) {
    val colors = RokBotPalette
    var url by remember { mutableStateOf("") }
    var name by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = colors.bgCard,
        title = { Text(tr("第三方插件源", "Plugin Registries"), color = colors.textPrimary) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (registries.isEmpty()) {
                    Text(tr("暂无自定义插件源", "No custom registries added"), color = colors.textMuted, fontSize = 13.sp)
                } else {
                    registries.forEach { reg ->
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(reg.name.ifBlank { "Registry" }, color = colors.textPrimary, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                                Text(reg.url, color = colors.textSecondary, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            IconButton(onClick = { onRemove(reg.url) }, modifier = Modifier.size(32.dp)) {
                                Icon(Icons.Rounded.DeleteOutline, contentDescription = null, tint = colors.danger, modifier = Modifier.size(16.dp))
                            }
                        }
                    }
                }
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text(tr("名称", "Name")) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = url,
                    onValueChange = { url = it },
                    label = { Text(tr("源地址 (https://...)", "Registry URL")) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
            }
        },
        confirmButton = {
            Button(
                enabled = url.trim().startsWith("http"),
                onClick = {
                    onAdd(url.trim(), name.trim())
                    url = ""
                    name = ""
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
            ) {
                Text(tr("添加", "Add"))
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(tr("关闭", "Close"), color = colors.textSecondary)
            }
        }
    )
}
