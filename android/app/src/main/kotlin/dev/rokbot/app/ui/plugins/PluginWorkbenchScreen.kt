package dev.rokbot.app.ui.plugins

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.zIndex
import dev.rokbot.app.data.model.AgyLanPortItem
import dev.rokbot.app.data.model.AgyMachineInfo
import dev.rokbot.app.data.model.PluginRuntimeWorkbenchTab
import dev.rokbot.app.data.model.WorkbenchProxyMachineInfo
import dev.rokbot.app.data.model.normalizedWorkbenchTabs
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.selectEffectiveHttpGatewayUrl
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun PluginWorkbenchScreen(
    repository: ChatRepository,
    initialTabId: String? = null,
    initialMachineId: String? = null,
    initialConversationId: String? = null,
    initialPrompt: String? = null,
    onClose: () -> Unit,
    onOpenMarketplace: () -> Unit
) {
    val homeState by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()

    val tabs = remember(homeState.pluginRuntime) {
        homeState.pluginRuntime?.normalizedWorkbenchTabs().orEmpty()
    }
    var activeTabId by remember(initialTabId, tabs) {
        mutableStateOf(
            when {
                !initialTabId.isNullOrBlank() && tabs.any { it.id == initialTabId } -> initialTabId
                else -> tabs.firstOrNull()?.id.orEmpty()
            }
        )
    }
    val activeTab = remember(tabs, activeTabId) {
        tabs.firstOrNull { it.id == activeTabId } ?: tabs.firstOrNull()
    }
    val mountedTabIds = remember { mutableStateListOf<String>() }
    val reloadCounters = remember { mutableStateMapOf<String, Int>() }
    val webViews = remember { mutableStateMapOf<String, WebView>() }
    val canGoBackByTab = remember { mutableStateMapOf<String, Boolean>() }
    val currentUrlByTab = remember { mutableStateMapOf<String, String>() }

    var agyMachines by remember { mutableStateOf<List<AgyMachineInfo>>(emptyList()) }
    var agyMachinesReady by remember { mutableStateOf(false) }
    var selectedAgyMachineId by remember { mutableStateOf(initialMachineId.orEmpty()) }
    var showAgyMachineMenu by remember { mutableStateOf(false) }
    var wbMachines by remember { mutableStateOf<List<WorkbenchProxyMachineInfo>>(emptyList()) }
    var wbMachinesReady by remember { mutableStateOf(false) }
    var selectedWbMachineId by remember { mutableStateOf(initialMachineId.orEmpty()) }
    var showWbMachineMenu by remember { mutableStateOf(false) }
    var caffeinateBusy by remember { mutableStateOf(false) }
    var portDialog by remember { mutableStateOf<Pair<String, String>?>(null) }
    var webViewMountReady by remember { mutableStateOf(false) }
    var pendingFileChooserCallback by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }

    val fileChooserLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val cb = pendingFileChooserCallback
        pendingFileChooserCallback = null
        if (cb == null) return@rememberLauncherForActivityResult
        val uris = if (result.resultCode == Activity.RESULT_OK) {
            val data = result.data
            val clip = data?.clipData
            when {
                clip != null && clip.itemCount > 0 -> Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
                data?.data != null -> arrayOf(data.data!!)
                else -> null
            }
        } else null
        runCatching { cb.onReceiveValue(uris) }
    }

    LaunchedEffect(Unit) {
        delay(180L)
        webViewMountReady = true
    }

    val activeTabCanGoBack = activeTab?.let { canGoBackByTab[it.id] == true } == true

    // Browser Back inside workbench instead of immediately popping back to Bot chat
    BackHandler(enabled = true) {
        val tab = activeTab
        val wv = tab?.let { webViews[it.id] }
        if (wv != null && wv.canGoBack()) {
            wv.goBack()
            canGoBackByTab[tab.id] = wv.canGoBack()
        } else {
            onClose()
        }
    }

    val hasAgyTab = remember(tabs) { tabs.any { it.pluginId == "agy-remote" } }
    val hasWbTab = remember(tabs) { tabs.any { it.pluginId == "coding-workbench" } }
    val showAgyControls = activeTab?.pluginId == "agy-remote"
    val showWbControls = activeTab?.pluginId == "coding-workbench"
    val activeAgyMachine = remember(agyMachines, selectedAgyMachineId) {
        agyMachines.firstOrNull { it.machineId == selectedAgyMachineId } ?: agyMachines.firstOrNull()
    }
    val activeWbMachine = remember(wbMachines, selectedWbMachineId) {
        wbMachines.firstOrNull { it.machineId == selectedWbMachineId } ?: wbMachines.firstOrNull()
    }

    val themeParam = if (colors.isDark) "dark" else "light"
    val langParam = if (isZh) "zh" else "en"

    LaunchedEffect(activeTab?.id) {
        val id = activeTab?.id ?: return@LaunchedEffect
        if (id !in mountedTabIds) mountedTabIds.add(id)
    }

    LaunchedEffect(hasAgyTab) {
        if (!hasAgyTab) {
            agyMachinesReady = true
            return@LaunchedEffect
        }
        val list = runCatching { repository.api.listAgyMachines() }.getOrDefault(emptyList())
        agyMachines = list
        if (selectedAgyMachineId.isBlank()) {
            selectedAgyMachineId = initialMachineId?.takeIf { it.isNotBlank() }
                ?: list.firstOrNull()?.machineId.orEmpty()
        }
        agyMachinesReady = true
    }

    LaunchedEffect(hasWbTab) {
        if (!hasWbTab) {
            wbMachinesReady = true
            return@LaunchedEffect
        }
        val list = runCatching { repository.api.listWorkbenchProxyMachines() }.getOrDefault(emptyList())
        wbMachines = list
        if (selectedWbMachineId.isBlank()) {
            selectedWbMachineId = initialMachineId?.takeIf { it.isNotBlank() }
                ?: list.firstOrNull()?.machineId.orEmpty()
        }
        wbMachinesReady = true
    }

    // Safety cap so initial load never waits forever if machine API stalls
    LaunchedEffect(Unit) {
        delay(1200L)
        agyMachinesReady = true
        wbMachinesReady = true
    }

    LaunchedEffect(Unit) {
        if (homeState.pluginRuntime == null) {
            repository.refreshPluginRuntime()
        }
    }

    // Push live theme/lang sync to all mounted WebViews
    LaunchedEffect(themeParam, langParam) {
        val js = "window.postMessage({type:'rokbot:theme',theme:'$themeParam',lang:'$langParam'},'*');"
        webViews.values.forEach { wv ->
            runCatching { wv.evaluateJavascript(js, null) }
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            pendingFileChooserCallback?.let { runCatching { it.onReceiveValue(null) } }
            pendingFileChooserCallback = null
            webViews.values.forEach { wv ->
                runCatching {
                    wv.stopLoading()
                    wv.destroy()
                }
            }
            webViews.clear()
        }
    }

    suspend fun resolveTabUrl(tab: PluginRuntimeWorkbenchTab, overridePath: String? = null): String? {
        val base = (selectEffectiveHttpGatewayUrl(repository.api.currentGatewayUrl(), Storage.getGatewayUrl(context))
            ?: selectEffectiveHttpGatewayUrl(repository.api.resolveGatewayUrl(), null))
            ?.trimEnd('/')
            ?: return null
        val ticketInfo = repository.api.issuePluginUiTicket(tab.pluginId)
        val rawPath = overridePath
            ?: ticketInfo?.second?.takeIf { it.isNotBlank() }
            ?: tab.resolvedBasePath()
        val parsed = Uri.parse(if (rawPath.startsWith("http")) rawPath else "$base${if (rawPath.startsWith("/")) "" else "/"}$rawPath")
        val builder = parsed.buildUpon()
        var path = parsed.path.orEmpty()
        if (overridePath == null && !initialConversationId.isNullOrBlank() && !path.contains("/c/")) {
            path = "${path.trimEnd('/')}/c/${Uri.encode(initialConversationId)}"
            builder.path(path)
        }
        builder.clearQuery()
        val existingParams = parsed.queryParameterNames.filterNot { it in setOf("theme", "lang", "ticket", "machine") }
        existingParams.forEach { k ->
            parsed.getQueryParameter(k)?.let { v -> builder.appendQueryParameter(k, v) }
        }
        builder.appendQueryParameter("theme", themeParam)
        builder.appendQueryParameter("lang", langParam)
        val mid = when (tab.pluginId) {
            "agy-remote" -> selectedAgyMachineId.takeIf { it.isNotBlank() } ?: initialMachineId?.takeIf { it.isNotBlank() }
            "coding-workbench" -> selectedWbMachineId.takeIf { it.isNotBlank() } ?: initialMachineId?.takeIf { it.isNotBlank() }
            else -> initialMachineId?.takeIf { it.isNotBlank() }
        }
        if (!mid.isNullOrBlank()) builder.appendQueryParameter("machine", mid)
        if (!initialPrompt.isNullOrBlank()) builder.appendQueryParameter("prompt", initialPrompt)
        val ticket = ticketInfo?.first
        if (!ticket.isNullOrBlank()) builder.appendQueryParameter("ticket", ticket)
        return builder.build().toString()
    }

    Scaffold(containerColor = colors.bgPaper) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            // Persistent header
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.bgCard)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Row(
                        modifier = Modifier
                            .weight(1f)
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        tabs.forEach { tab ->
                            val selected = tab.id == activeTab?.id
                            Surface(
                                onClick = {
                                    haptics.tick()
                                    activeTabId = tab.id
                                },
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = if (selected) colors.accent else colors.bgSurface2.copy(alpha = 0.0f)
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp)
                                ) {
                                    Icon(
                                        imageVector = when (tab.icon) {
                                            "terminal" -> LucideTerminalIcon
                                            "globe" -> Icons.Rounded.Language
                                            else -> Icons.Rounded.DesktopMac
                                        },
                                        contentDescription = null,
                                        tint = if (selected) colors.accentText else colors.textSecondary,
                                        modifier = Modifier.size(14.dp)
                                    )
                                    Text(
                                        text = tab.title.resolve(isZh),
                                        color = if (selected) colors.accentText else colors.textSecondary,
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1
                                    )
                                }
                            }
                        }
                    }

                    Surface(
                        onClick = onClose,
                        shape = CircleShape,
                        color = colors.bgSurface2,
                        modifier = Modifier.size(32.dp)
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(Icons.Rounded.Close, tr("返回聊天", "Back to chat"), tint = colors.textPrimary, modifier = Modifier.size(18.dp))
                        }
                    }
                }

                if (showAgyControls || activeTab != null) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        if (showAgyControls && agyMachines.isNotEmpty()) {
                            Box {
                                Surface(
                                    onClick = { showAgyMachineMenu = true },
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = colors.bgPaper,
                                    border = BorderStroke(1.dp, colors.border)
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                                    ) {
                                        Text(
                                            "${if (activeAgyMachine?.hubOnline == true) "●" else "○"} ${activeAgyMachine?.label.orEmpty()}",
                                            color = colors.textPrimary,
                                            fontSize = 11.5.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        Icon(Icons.Rounded.ArrowDropDown, null, tint = colors.textMuted, modifier = Modifier.size(16.dp))
                                    }
                                }
                                DropdownMenu(expanded = showAgyMachineMenu, onDismissRequest = { showAgyMachineMenu = false }) {
                                    agyMachines.forEach { m ->
                                        DropdownMenuItem(
                                            text = { Text("${if (m.hubOnline) "●" else "○"} ${m.label}") },
                                            onClick = {
                                                showAgyMachineMenu = false
                                                selectedAgyMachineId = m.machineId
                                            }
                                        )
                                    }
                                }
                            }
                        }

                        if (showWbControls && wbMachines.isNotEmpty()) {
                            Box {
                                Surface(
                                    onClick = { showWbMachineMenu = true },
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = colors.bgPaper,
                                    border = BorderStroke(1.dp, colors.border)
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                                    ) {
                                        Text(
                                            "${if (activeWbMachine?.hubOnline == true) "●" else "○"} ${activeWbMachine?.label.orEmpty()}",
                                            color = colors.textPrimary,
                                            fontSize = 11.5.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        Icon(Icons.Rounded.ArrowDropDown, null, tint = colors.textMuted, modifier = Modifier.size(16.dp))
                                    }
                                }
                                DropdownMenu(expanded = showWbMachineMenu, onDismissRequest = { showWbMachineMenu = false }) {
                                    wbMachines.forEach { m ->
                                        DropdownMenuItem(
                                            text = { Text("${if (m.hubOnline) "●" else "○"} ${m.label}") },
                                            onClick = {
                                                showWbMachineMenu = false
                                                selectedWbMachineId = m.machineId
                                            }
                                        )
                                    }
                                }
                            }
                        }

                        if (showAgyControls) {
                            val awake = activeAgyMachine?.caffeinate?.enabled == true
                            Surface(
                                onClick = {
                                    if (caffeinateBusy) return@Surface
                                    caffeinateBusy = true
                                    scope.launch {
                                        val next = !awake
                                        val mid = selectedAgyMachineId.takeIf { it.isNotBlank() } ?: activeAgyMachine?.machineId
                                        runCatching { repository.api.toggleAgyCaffeinate(next, mid) }
                                            .onSuccess { enabled ->
                                                agyMachines = agyMachines.map {
                                                    if (it.machineId == activeAgyMachine?.machineId) {
                                                        it.copy(caffeinate = it.caffeinate.copy(enabled = enabled))
                                                    } else it
                                                }
                                                Toast.makeText(
                                                    context,
                                                    if (enabled) {
                                                        if (isZh) "已开启防休眠" else "Keep-awake enabled"
                                                    } else {
                                                        if (isZh) "已关闭防休眠" else "Keep-awake disabled"
                                                    },
                                                    Toast.LENGTH_SHORT
                                                ).show()
                                            }
                                            .onFailure { err ->
                                                Toast.makeText(
                                                    context,
                                                    err.message ?: (if (isZh) "操作失败" else "Failed"),
                                                    Toast.LENGTH_SHORT
                                                ).show()
                                            }
                                        caffeinateBusy = false
                                    }
                                },
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = if (awake) colors.warning.copy(alpha = 0.14f) else colors.bgPaper,
                                border = BorderStroke(1.dp, if (awake) colors.warning.copy(alpha = 0.45f) else colors.border)
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                                ) {
                                    Icon(Icons.Rounded.Coffee, null, tint = if (awake) colors.warning else colors.textSecondary, modifier = Modifier.size(14.dp))
                                    Text(tr("防休眠", "Awake"), color = if (awake) colors.warning else colors.textSecondary, fontSize = 11.5.sp)
                                }
                            }
                        }

                        Spacer(Modifier.weight(1f))

                        activeTab?.let { tab ->
                            if (activeTabCanGoBack) {
                                Surface(
                                    onClick = {
                                        haptics.tick()
                                        webViews[tab.id]?.let { wv ->
                                            if (wv.canGoBack()) {
                                                wv.goBack()
                                                canGoBackByTab[tab.id] = wv.canGoBack()
                                            }
                                        }
                                    },
                                    shape = CircleShape,
                                    color = colors.bgPaper,
                                    border = BorderStroke(1.dp, colors.border),
                                    modifier = Modifier.size(32.dp)
                                ) {
                                    Box(contentAlignment = Alignment.Center) {
                                        Icon(Icons.AutoMirrored.Rounded.ArrowBack, tr("后退", "Back"), tint = colors.textSecondary, modifier = Modifier.size(16.dp))
                                    }
                                }
                            }
                            Surface(
                                onClick = {
                                    haptics.tick()
                                    reloadCounters[tab.id] = (reloadCounters[tab.id] ?: 0) + 1
                                },
                                shape = CircleShape,
                                color = colors.bgPaper,
                                border = BorderStroke(1.dp, colors.border),
                                modifier = Modifier.size(32.dp)
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(Icons.Rounded.Refresh, tr("刷新", "Reload"), tint = colors.textSecondary, modifier = Modifier.size(16.dp))
                                }
                            }
                            if (tab.renderMode != "ports-grid") {
                                Surface(
                                    onClick = {
                                        scope.launch {
                                            val currentUri = currentUrlByTab[tab.id]?.let { runCatching { Uri.parse(it) }.getOrNull() }
                                            val overridePath = currentUri?.encodedPath?.takeIf { path ->
                                                path.startsWith("/plugins/") || path.startsWith("/plugin-ui/") || path.startsWith("/local/plugins/")
                                            }
                                            val url = resolveTabUrl(tab, overridePath = overridePath) ?: return@launch
                                            runCatching {
                                                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                                            }
                                        }
                                    },
                                    shape = CircleShape,
                                    color = colors.bgPaper,
                                    border = BorderStroke(1.dp, colors.border),
                                    modifier = Modifier.size(32.dp)
                                ) {
                                    Box(contentAlignment = Alignment.Center) {
                                        Icon(Icons.AutoMirrored.Rounded.OpenInNew, tr("在浏览器打开", "Open externally"), tint = colors.textSecondary, modifier = Modifier.size(16.dp))
                                    }
                                }
                            }
                        }
                    }
                }
            }
            HorizontalDivider(color = colors.borderSubtle)

            // Keep-alive content area
            Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                if (tabs.isEmpty()) {
                    Column(
                        modifier = Modifier.align(Alignment.Center).padding(28.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        Text(tr("尚未安装或启用工作台插件", "No Workbench Plugins Installed"), color = colors.textPrimary, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                        Text(
                            tr(
                                "前往插件市场安装并启用 Antigravity 远程或编码工作台插件后，入口会自动出现在这里。",
                                "Install and enable Antigravity Remote or Coding Workbench from the plugin marketplace to show tabs here."
                            ),
                            color = colors.textMuted,
                            fontSize = 13.sp,
                            textAlign = TextAlign.Center
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Button(
                                onClick = {
                                    onClose()
                                    onOpenMarketplace()
                                },
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
                            ) {
                                Text(tr("前往插件市场", "Open Marketplace"), fontWeight = FontWeight.SemiBold)
                            }
                            OutlinedButton(onClick = onClose, shape = RoundedCornerShape(RokBotRadius.pill)) {
                                Text(tr("返回聊天", "Back to Chat"))
                            }
                        }
                    }
                } else {
                    tabs.forEach { tab ->
                        if (tab.id in mountedTabIds || tab.id == activeTab?.id) {
                            val isActive = tab.id == activeTab?.id
                            val nonce = reloadCounters[tab.id] ?: 0
                            Box(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .alpha(if (isActive) 1f else 0f)
                                    .zIndex(if (isActive) 1f else 0f)
                            ) {
                                when {
                                    tab.renderMode == "ports-grid" -> {
                                        WorkbenchPortsGridPane(
                                            repository = repository,
                                            active = isActive,
                                            machineId = selectedAgyMachineId.takeIf { it.isNotBlank() } ?: initialMachineId,
                                            reloadNonce = nonce,
                                            onOpenPort = { port ->
                                                scope.launch {
                                                    val lanPath = if (port.url?.startsWith("/__lan/") == true) {
                                                        "/plugins/agy-remote${port.url}"
                                                    } else {
                                                        "/plugins/agy-remote/__lan/127.0.0.1:${port.port}/"
                                                    }
                                                    val ticketTab = tabs.firstOrNull { it.pluginId == "agy-remote" } ?: return@launch
                                                    val url = resolveTabUrl(ticketTab, overridePath = lanPath) ?: return@launch
                                                    portDialog = ":${port.port}" to url
                                                }
                                            }
                                        )
                                    }
                                    else -> {
                                        val tabMachine = when (tab.pluginId) {
                                            "agy-remote" -> selectedAgyMachineId.takeIf { it.isNotBlank() } ?: initialMachineId
                                            "coding-workbench" -> selectedWbMachineId.takeIf { it.isNotBlank() } ?: initialMachineId
                                            else -> initialMachineId
                                        }
                                        val tabMachinesReady = when (tab.pluginId) {
                                            "agy-remote" -> agyMachinesReady
                                            "coding-workbench" -> wbMachinesReady
                                            else -> true
                                        }
                                        WorkbenchIframePane(
                                            tab = tab,
                                            nonce = nonce,
                                            machineId = tabMachine,
                                            machinesReady = tabMachinesReady,
                                            mountWebView = webViewMountReady,
                                            themeParam = themeParam,
                                            langParam = langParam,
                                            gatewayUrlProvider = {
                                                selectEffectiveHttpGatewayUrl(
                                                    repository.api.currentGatewayUrl(),
                                                    Storage.getGatewayUrl(context)
                                                )
                                            },
                                            authTokenProvider = { Storage.getToken(context)?.takeIf { it.isNotBlank() } },
                                            webViews = webViews,
                                            onNavigationStateChanged = { canBack, curUrl ->
                                                canGoBackByTab[tab.id] = canBack
                                                if (!curUrl.isNullOrBlank()) currentUrlByTab[tab.id] = curUrl
                                            },
                                            onShowFileChooser = { callback, acceptTypes ->
                                                pendingFileChooserCallback?.let { runCatching { it.onReceiveValue(null) } }
                                                pendingFileChooserCallback = callback
                                                val mime = if (acceptTypes.size == 1 && acceptTypes[0].contains("/")) {
                                                    acceptTypes[0]
                                                } else "*/*"
                                                val pickIntent = Intent(Intent.ACTION_GET_CONTENT).apply {
                                                    addCategory(Intent.CATEGORY_OPENABLE)
                                                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                                                    type = mime
                                                }
                                                runCatching {
                                                    fileChooserLauncher.launch(
                                                        Intent.createChooser(
                                                            pickIntent,
                                                            if (isZh) "选择文件或图片" else "Choose files or images"
                                                        )
                                                    )
                                                    true
                                                }.getOrElse {
                                                    pendingFileChooserCallback?.let { runCatching { it.onReceiveValue(null) } }
                                                    pendingFileChooserCallback = null
                                                    false
                                                }
                                            },
                                            resolveUrl = { resolveTabUrl(tab) },
                                            onOpenPlugins = {
                                                onClose()
                                                onOpenMarketplace()
                                            }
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

    portDialog?.let { (title, url) ->
        PluginWebPanelDialog(
            title = title,
            url = url,
            authToken = Storage.getToken(context)?.takeIf { it.isNotBlank() },
            onDismiss = { portDialog = null }
        )
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun WorkbenchIframePane(
    tab: PluginRuntimeWorkbenchTab,
    nonce: Int,
    machineId: String?,
    machinesReady: Boolean,
    mountWebView: Boolean,
    themeParam: String,
    langParam: String,
    gatewayUrlProvider: () -> String?,
    authTokenProvider: () -> String?,
    webViews: MutableMap<String, WebView>,
    onNavigationStateChanged: (Boolean, String?) -> Unit,
    onShowFileChooser: (ValueCallback<Array<Uri>>, Array<String>) -> Boolean,
    resolveUrl: suspend () -> String?,
    onOpenPlugins: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    var resolvedUrl by remember(tab.id) { mutableStateOf<String?>(null) }
    var loading by remember(tab.id) { mutableStateOf(true) }
    var pageCommitted by remember(tab.id) { mutableStateOf(false) }
    var errorMsg by remember(tab.id) { mutableStateOf<String?>(null) }
    val targetKey = "${tab.id}|${machineId.orEmpty()}|$nonce|$machinesReady"
    val webViewAlpha by animateFloatAsState(
        targetValue = if (pageCommitted) 1f else 0f,
        animationSpec = tween(durationMillis = 160),
        label = "wb_webview_alpha"
    )

    LaunchedEffect(targetKey) {
        if (!machinesReady) {
            loading = true
            return@LaunchedEffect
        }
        loading = true
        pageCommitted = false
        errorMsg = null
        val url = runCatching { resolveUrl() }.getOrNull()
        if (url.isNullOrBlank()) {
            errorMsg = if (themeParam.isNotEmpty()) {
                "Unable to load workbench panel. Verify the plugin is installed and enabled on Host."
            } else ""
            loading = false
        } else {
            resolvedUrl = url
            webViews[tab.id]?.loadUrl(url)
        }
    }

    Box(modifier = Modifier.fillMaxSize().background(colors.bgPaper).imePadding()) {
        if (errorMsg != null) {
            Column(
                modifier = Modifier.align(Alignment.Center).padding(28.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Text(tr("工作台暂不可用", "Workbench Unavailable"), color = colors.textPrimary, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                Text(
                    tr("当前 Host 未安装或未启用该插件工作台，无法加载远程页面。", "This workbench plugin is not installed or enabled on the current Host."),
                    color = colors.textMuted,
                    fontSize = 13.sp,
                    textAlign = TextAlign.Center
                )
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Button(
                        onClick = onOpenPlugins,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
                    ) { Text(tr("前往插件管理", "Open Plugins")) }
                    OutlinedButton(onClick = { errorMsg = null; resolvedUrl = null }, shape = RoundedCornerShape(RokBotRadius.pill)) {
                        Text(tr("重试", "Retry"))
                    }
                }
            }
        } else {
            val url = resolvedUrl
            if (url != null && mountWebView) {
                AndroidView(
                    factory = { ctx ->
                        webViews.getOrPut(tab.id) {
                            WebView(ctx).apply {
                                layoutParams = ViewGroup.LayoutParams(
                                    ViewGroup.LayoutParams.MATCH_PARENT,
                                    ViewGroup.LayoutParams.MATCH_PARENT
                                )
                                setBackgroundColor(colors.bgPaper.toArgb())
                                settings.javaScriptEnabled = true
                                settings.domStorageEnabled = true
                                settings.loadWithOverviewMode = true
                                settings.useWideViewPort = true
                                settings.allowContentAccess = true
                                CookieManager.getInstance().setAcceptCookie(true)
                                CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
                                WebViewDownloadHelper.attach(
                                    context = ctx,
                                    webView = this,
                                    gatewayUrlProvider = gatewayUrlProvider,
                                    authTokenProvider = authTokenProvider,
                                    isZh = isZh
                                )
                                webChromeClient = object : WebChromeClient() {
                                    override fun onShowFileChooser(
                                        webView: WebView?,
                                        filePathCallback: ValueCallback<Array<Uri>>?,
                                        fileChooserParams: FileChooserParams?
                                    ): Boolean {
                                        val cb = filePathCallback ?: return false
                                        return onShowFileChooser(cb, fileChooserParams?.acceptTypes ?: emptyArray())
                                    }
                                }
                                webViewClient = object : WebViewClient() {
                                    override fun onPageCommitVisible(view: WebView?, pageUrl: String?) {
                                        pageCommitted = true
                                        onNavigationStateChanged(view?.canGoBack() == true, pageUrl)
                                    }

                                    override fun onPageFinished(view: WebView?, pageUrl: String?) {
                                        loading = false
                                        pageCommitted = true
                                        onNavigationStateChanged(view?.canGoBack() == true, pageUrl)
                                        val js = "window.postMessage({type:'rokbot:theme',theme:'$themeParam',lang:'$langParam'},'*');"
                                        view?.evaluateJavascript(js, null)
                                        WebViewDownloadHelper.injectBlobInterceptor(view)
                                    }

                                    override fun doUpdateVisitedHistory(view: WebView?, pageUrl: String?, isReload: Boolean) {
                                        onNavigationStateChanged(view?.canGoBack() == true, pageUrl)
                                    }
                                }
                                loadUrl(url)
                            }
                        }
                    },
                    modifier = Modifier.fillMaxSize().alpha(webViewAlpha)
                )
            }
            if (loading) {
                Surface(
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = colors.bgPaper.copy(alpha = 0.92f),
                    modifier = Modifier.align(Alignment.Center)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                        Text(tr("正在加载工作台…", "Loading workbench…"), color = colors.textMuted, fontSize = 13.sp)
                    }
                }
            }
        }
    }
}

/**
 * Exact match for Desktop's `lucide-react` `<Terminal />` (`>_`) icon.
 */
val LucideTerminalIcon: ImageVector by lazy {
    ImageVector.Builder(
        name = "LucideTerminal",
        defaultWidth = 24.dp,
        defaultHeight = 24.dp,
        viewportWidth = 24f,
        viewportHeight = 24f
    ).apply {
        path(
            fill = null,
            stroke = SolidColor(Color.Black),
            strokeLineWidth = 2.15f,
            strokeLineCap = StrokeCap.Round,
            strokeLineJoin = StrokeJoin.Round
        ) {
            moveTo(4f, 17f)
            lineTo(10f, 11f)
            lineTo(4f, 5f)
        }
        path(
            fill = null,
            stroke = SolidColor(Color.Black),
            strokeLineWidth = 2.15f,
            strokeLineCap = StrokeCap.Round,
            strokeLineJoin = StrokeJoin.Round
        ) {
            moveTo(12f, 19f)
            lineTo(20f, 19f)
        }
    }.build()
}

@Composable
private fun WorkbenchPortsGridPane(
    repository: ChatRepository,
    active: Boolean,
    machineId: String?,
    reloadNonce: Int,
    onOpenPort: (AgyLanPortItem) -> Unit
) {
    val colors = RokBotPalette
    var ports by remember { mutableStateOf<List<AgyLanPortItem>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }

    LaunchedEffect(active, machineId, reloadNonce) {
        if (!active) return@LaunchedEffect
        loading = true
        ports = repository.api.getAgyLanPorts(machineId)
        loading = false
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.bgPaper)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f)) {
                Text(tr("本地开发端口预览", "Local Dev Port Preview"), color = colors.textPrimary, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                Text(
                    tr("通过 RokBot 安全隧道直接访问目标电脑上的本地 Web 服务", "Preview local web services on the target machine over the RokBot tunnel"),
                    color = colors.textMuted,
                    fontSize = 12.5.sp
                )
            }
            if (loading) CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
        }

        if (ports.isEmpty()) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = colors.bgCard,
                border = BorderStroke(1.dp, colors.borderSubtle),
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(
                    text = if (loading) tr("正在扫描本地端口…", "Scanning local ports…")
                    else tr("暂未检测到运行中的本地 Web 服务", "No running local web services detected"),
                    color = colors.textMuted,
                    fontSize = 13.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 36.dp)
                )
            }
        } else {
            LazyVerticalGrid(
                columns = GridCells.Fixed(2),
                verticalArrangement = Arrangement.spacedBy(10.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.fillMaxSize()
            ) {
                items(ports, key = { it.port }) { port ->
                    Surface(
                        onClick = { onOpenPort(port) },
                        shape = RoundedCornerShape(14.dp),
                        color = colors.bgCard,
                        border = BorderStroke(1.dp, colors.borderSubtle)
                    ) {
                        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(":${port.port}", color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold, fontFamily = FontFamily.Monospace, modifier = Modifier.weight(1f))
                                Icon(Icons.AutoMirrored.Rounded.OpenInNew, null, tint = colors.textMuted, modifier = Modifier.size(14.dp))
                            }
                            Text(
                                port.title ?: port.label ?: port.process ?: port.command ?: tr("本地服务", "Local Service"),
                                color = colors.textSecondary,
                                fontSize = 12.5.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                }
            }
        }
    }
}
