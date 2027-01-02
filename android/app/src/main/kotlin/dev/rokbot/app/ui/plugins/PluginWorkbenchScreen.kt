package dev.rokbot.app.ui.plugins

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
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
import androidx.compose.ui.draw.clipToBounds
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
import dev.rokbot.nativeapp.PluginModel
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder

private fun encodeWorkbenchComponent(value: String): String =
    URLEncoder.encode(value, "UTF-8").replace("+", "%20")

private val SENSITIVE_EXTERNAL_QUERY_KEYS = setOf(
    "ticket",
    "token",
    "access_token",
    "refresh_token",
    "id_token",
    "auth",
    "authorization",
    "bearer",
    "secret",
    "password",
    "api_key",
    "apikey",
    "csrf",
    "prompt",
    "handoffid",
    "handoff"
)

internal fun stripTicketQueryParam(rawUrl: String): String =
    PluginModel.stripTicketQueryParam(rawUrl)

internal fun stripSensitiveExternalQueryParams(rawUrl: String): String {
    val ticketStripped = stripTicketQueryParam(rawUrl)
    val hashIdx = ticketStripped.indexOf('#')
    val fragment = if (hashIdx >= 0) ticketStripped.substring(hashIdx) else ""
    val withoutHash = if (hashIdx >= 0) ticketStripped.substring(0, hashIdx) else ticketStripped
    val queryIdx = withoutHash.indexOf('?')
    if (queryIdx < 0) return ticketStripped
    val basePart = withoutHash.substring(0, queryIdx)
    val rawQuery = withoutHash.substring(queryIdx + 1)
    if (rawQuery.isEmpty()) return basePart + fragment
    val kept = rawQuery.split('&').filter { pair ->
        if (pair.isEmpty()) return@filter false
        val eqIdx = pair.indexOf('=')
        val rawKey = if (eqIdx >= 0) pair.substring(0, eqIdx) else pair
        val decodedKey = runCatching { URLDecoder.decode(rawKey, "UTF-8") }.getOrDefault(rawKey)
        decodedKey.lowercase() !in SENSITIVE_EXTERNAL_QUERY_KEYS
    }
    return if (kept.isEmpty()) basePart + fragment else "$basePart?${kept.joinToString("&")}$fragment"
}

internal fun resolveExternalWorkbenchOverridePath(
    currentUrl: String?,
    baseGatewayUrl: String,
    pluginId: String,
    tabBasePath: String
): String? {
    val trimmed = currentUrl?.trim().orEmpty()
    if (trimmed.isEmpty() || trimmed.equals("about:blank", ignoreCase = true)) return null
    if (!WebViewDownloadHelper.shouldAttachBearerAuth(trimmed, baseGatewayUrl)) return null
    val parsed = runCatching { URI(trimmed) }.getOrNull() ?: return null
    val rawPath = parsed.rawPath.orEmpty().ifEmpty { "/" }
    if (rawPath.split('/').any { it == ".." }) return null
    val queryPart = parsed.rawQuery?.takeIf { it.isNotBlank() }?.let { "?$it" }.orEmpty()
    val fragmentPart = parsed.rawFragment?.takeIf { it.isNotBlank() }?.let { "#$it" }.orEmpty()
    val basePrefix = tabBasePath.trim().takeIf { it.isNotEmpty() }?.trimEnd('/') ?: "/plugins/$pluginId"
    val resolvedPath = when {
        rawPath.startsWith("/plugins/") || rawPath.startsWith("/plugin-ui/") || rawPath.startsWith("/local/plugins/") -> {
            val legacyPrefix = "/plugin-ui/$pluginId"
            if ((pluginId == "agy-remote" || pluginId == "coding-workbench") &&
                (rawPath == legacyPrefix || rawPath.startsWith("$legacyPrefix/"))
            ) {
                val rest = rawPath.removePrefix(legacyPrefix)
                "$basePrefix${if (rest.isEmpty()) "/" else rest}"
            } else {
                rawPath
            }
        }
        rawPath == "/" -> "$basePrefix/"
        else -> "$basePrefix${if (rawPath.startsWith("/")) rawPath else "/$rawPath"}"
    }
    return "$resolvedPath$queryPart$fragmentPart"
}

internal fun buildExternalWorkbenchUrl(
    baseGatewayUrl: String,
    pluginId: String,
    tabBasePath: String,
    currentUrl: String? = null,
    conversationId: String? = null,
    machineId: String? = null,
    themeParam: String,
    langParam: String
): String? {
    val overridePath = resolveExternalWorkbenchOverridePath(
        currentUrl = currentUrl,
        baseGatewayUrl = baseGatewayUrl,
        pluginId = pluginId,
        tabBasePath = tabBasePath
    )
    val effectiveMachineId = machineId?.trim()?.takeIf { it.isNotEmpty() } ?: run {
        val currentQuery = currentUrl?.let { runCatching { URI(it).rawQuery }.getOrNull() }.orEmpty()
        currentQuery.split('&').firstNotNullOfOrNull { pair ->
            val eqIdx = pair.indexOf('=')
            if (eqIdx <= 0) return@firstNotNullOfOrNull null
            val k = runCatching { URLDecoder.decode(pair.substring(0, eqIdx), "UTF-8") }.getOrDefault("")
            if (k == "machine") {
                runCatching { URLDecoder.decode(pair.substring(eqIdx + 1), "UTF-8") }.getOrNull()?.takeIf { it.isNotBlank() }
            } else null
        }
    }
    val built = buildWorkbenchTabUrl(
        baseGatewayUrl = baseGatewayUrl,
        pluginId = pluginId,
        tabBasePath = tabBasePath,
        ticketUrl = null,
        ticket = null,
        overridePath = overridePath,
        conversationId = if (overridePath == null) conversationId else null,
        machineId = effectiveMachineId,
        prompt = null,
        themeParam = themeParam,
        langParam = langParam
    ) ?: return null
    val safeUrl = stripSensitiveExternalQueryParams(built)
    return if (WebViewDownloadHelper.shouldAttachBearerAuth(safeUrl, baseGatewayUrl)) safeUrl else null
}

internal fun isAccidentalHostAppRouteForWorkbench(
    url: String?,
    baseGatewayUrl: String?,
    pluginId: String
): Boolean {
    if (pluginId != "agy-remote" && pluginId != "coding-workbench") return false
    val trimmed = url?.trim().orEmpty()
    if (trimmed.isEmpty() || !WebViewDownloadHelper.shouldAttachBearerAuth(trimmed, baseGatewayUrl)) {
        return false
    }
    val path = runCatching { URI(trimmed).path }.getOrNull()?.ifEmpty { "/" } ?: return false
    return path == "/" ||
        path == "/web" || path.startsWith("/web/") ||
        path == "/admin" || path.startsWith("/admin/")
}

internal fun isAllowedWorkbenchNavigation(url: String?, gatewayOrigin: String?): Boolean {
    val trimmed = url?.trim().orEmpty()
    if (trimmed.isEmpty()) return false
    if (trimmed.equals("about:blank", ignoreCase = true)) return true
    return WebViewDownloadHelper.shouldAttachBearerAuth(trimmed, gatewayOrigin)
}

internal fun resolvePostMessageTargetOrigin(pageUrl: String?, fallbackOrigin: String?): String {
    for (candidate in listOf(pageUrl, fallbackOrigin)) {
        val trimmed = candidate?.trim().orEmpty()
        if (trimmed.isEmpty()) continue
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: continue
        val scheme = uri.scheme?.lowercase() ?: continue
        val host = uri.host?.takeIf { it.isNotBlank() } ?: continue
        if (scheme != "http" && scheme != "https") continue
        val port = uri.port
        val portPart = if (port > 0 && !((scheme == "https" && port == 443) || (scheme == "http" && port == 80))) {
            ":$port"
        } else ""
        return "$scheme://$host$portPart"
    }
    return "*"
}

internal fun buildWorkbenchTargetKey(
    gatewayUrl: String,
    pluginId: String,
    explicitMachineId: String?,
    conversationId: String?
): String = buildString(96) {
    append(gatewayUrl.trim().trimEnd('/'))
    append('|').append(pluginId.trim())
    append('|').append(explicitMachineId?.trim().orEmpty())
    append('|').append(conversationId?.trim().orEmpty())
}

internal fun buildWorkbenchTabUrl(
    baseGatewayUrl: String,
    pluginId: String,
    tabBasePath: String,
    ticketUrl: String?,
    ticket: String?,
    overridePath: String? = null,
    conversationId: String? = null,
    machineId: String? = null,
    prompt: String? = null,
    themeParam: String,
    langParam: String
): String? {
    val base = baseGatewayUrl.trim().trimEnd('/')
    if (base.isEmpty() || (!base.startsWith("http://", ignoreCase = true) && !base.startsWith("https://", ignoreCase = true))) {
        return null
    }
    val trimmedTicketUrl = ticketUrl?.trim().orEmpty()
    val isLegacyPluginUiRedirect = (pluginId == "coding-workbench" || pluginId == "agy-remote") &&
        (trimmedTicketUrl.startsWith("/plugin-ui/$pluginId/") ||
            trimmedTicketUrl.startsWith("/plugin-ui/$pluginId?") ||
            trimmedTicketUrl.startsWith("/plugin-ui/$pluginId#") ||
            trimmedTicketUrl == "/plugin-ui/$pluginId")
    val fallbackBasePath = tabBasePath.trim().takeIf { it.isNotEmpty() } ?: "/plugins/$pluginId/"
    val rawPath = when {
        !overridePath.isNullOrBlank() -> overridePath.trim()
        trimmedTicketUrl.isNotEmpty() && !isLegacyPluginUiRedirect -> trimmedTicketUrl
        else -> fallbackBasePath
    }
    val combined = if (rawPath.startsWith("http://", ignoreCase = true) || rawPath.startsWith("https://", ignoreCase = true)) {
        rawPath
    } else {
        "$base${if (rawPath.startsWith("/")) "" else "/"}$rawPath"
    }
    val hashIdx = combined.indexOf('#')
    val fragment = if (hashIdx >= 0) combined.substring(hashIdx) else ""
    val withoutHash = if (hashIdx >= 0) combined.substring(0, hashIdx) else combined
    val queryIdx = withoutHash.indexOf('?')
    val basePart = if (queryIdx >= 0) withoutHash.substring(0, queryIdx) else withoutHash
    val rawQuery = if (queryIdx >= 0) withoutHash.substring(queryIdx + 1) else ""

    val parsedUri = runCatching { URI(basePart) }.getOrNull() ?: return null
    val scheme = parsedUri.scheme?.takeIf { it.isNotBlank() } ?: return null
    val authority = parsedUri.rawAuthority?.takeIf { it.isNotBlank() } ?: return null
    var path = parsedUri.rawPath.orEmpty().ifEmpty { "/" }

    if (overridePath == null && !conversationId.isNullOrBlank() && !path.contains("/c/")) {
        path = "${path.trimEnd('/')}/c/${encodeWorkbenchComponent(conversationId)}"
    }

    val excludedKeys = setOf("theme", "hostTheme", "lang", "ticket", "machine", "prompt")
    val params = ArrayList<Pair<String, String>>()
    if (rawQuery.isNotEmpty()) {
        rawQuery.split('&').forEach { pair ->
            if (pair.isEmpty()) return@forEach
            val eqIdx = pair.indexOf('=')
            val rawKey = if (eqIdx >= 0) pair.substring(0, eqIdx) else pair
            val rawVal = if (eqIdx >= 0) pair.substring(eqIdx + 1) else ""
            val key = runCatching { URLDecoder.decode(rawKey, "UTF-8") }.getOrDefault(rawKey)
            if (key !in excludedKeys) {
                val value = runCatching { URLDecoder.decode(rawVal, "UTF-8") }.getOrDefault(rawVal)
                params.add(key to value)
            }
        }
    }
    params.add("theme" to themeParam)
    params.add("hostTheme" to themeParam)
    params.add("lang" to langParam)
    if (!machineId.isNullOrBlank()) params.add("machine" to machineId)
    if (!prompt.isNullOrBlank()) params.add("prompt" to prompt)
    if (!ticket.isNullOrBlank()) params.add("ticket" to ticket)

    val queryString = params.joinToString("&") { (k, v) ->
        "${encodeWorkbenchComponent(k)}=${encodeWorkbenchComponent(v)}"
    }
    return "$scheme://$authority$path?$queryString$fragment"
}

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
    val externalCache = LocalWorkbenchWebViewCache.current
    val webViewCache = remember(externalCache) { externalCache ?: WorkbenchWebViewCache() }
    val ownsCache = externalCache == null

    val liveGateway by repository.api.liveGatewayUrl.collectAsState()
    val effectiveGateway = remember(liveGateway, context) {
        (selectEffectiveHttpGatewayUrl(
            liveGateway ?: repository.api.currentGatewayUrl(),
            Storage.getGatewayUrl(context)
        ) ?: "").trimEnd('/')
    }
    val accountKey = remember(homeState.profile.username, homeState.isPaired) {
        "${repository.api.currentHostStorageKey()}|${Storage.getAccountUserId(context) ?: Storage.getAccountUsername(context) ?: ""}|${Storage.getDeviceId(context) ?: ""}"
    }
    LaunchedEffect(effectiveGateway, accountKey) {
        if (effectiveGateway.isNotEmpty()) {
            webViewCache.ensureGateway(effectiveGateway, accountKey)
        }
    }

    val tabs = remember(homeState.pluginRuntime) {
        homeState.pluginRuntime?.normalizedWorkbenchTabs().orEmpty()
    }
    var activeTabId by remember(initialTabId) { mutableStateOf(initialTabId.orEmpty()) }
    val activeTab = remember(tabs, activeTabId) {
        tabs.firstOrNull { it.id == activeTabId } ?: tabs.firstOrNull()
    }
    val mountedTabIds = remember { mutableStateListOf<String>() }
    val reloadCounters = remember { mutableStateMapOf<String, Int>() }
    val localWebViews = remember { mutableStateMapOf<String, WebView>() }
    val canGoBackByTab = remember { mutableStateMapOf<String, Boolean>() }
    val currentUrlByTab = remember { mutableStateMapOf<String, String>() }

    // Seed machine dropdowns from cache so reopening shows current machine immediately with zero spinner
    var agyMachines by remember { mutableStateOf<List<AgyMachineInfo>>(webViewCache.cachedAgyMachines.orEmpty()) }
    var explicitAgyMachineId by remember(initialMachineId) { mutableStateOf(initialMachineId.orEmpty()) }
    var displayAgyMachineId by remember(initialMachineId) {
        mutableStateOf(
            initialMachineId?.takeIf { it.isNotBlank() }
                ?: webViewCache.cachedAgyMachines?.firstOrNull()?.machineId.orEmpty()
        )
    }
    var showAgyMachineMenu by remember { mutableStateOf(false) }
    var wbMachines by remember { mutableStateOf<List<WorkbenchProxyMachineInfo>>(webViewCache.cachedWbMachines.orEmpty()) }
    var explicitWbMachineId by remember(initialMachineId) { mutableStateOf(initialMachineId.orEmpty()) }
    var displayWbMachineId by remember(initialMachineId) {
        mutableStateOf(
            initialMachineId?.takeIf { it.isNotBlank() }
                ?: webViewCache.cachedWbMachines?.firstOrNull()?.machineId.orEmpty()
        )
    }
    var showWbMachineMenu by remember { mutableStateOf(false) }
    var caffeinateBusy by remember { mutableStateOf(false) }
    var portDialog by remember { mutableStateOf<Pair<String, String>?>(null) }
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

    val activeTabCanGoBack = activeTab?.let { canGoBackByTab[it.id] == true } == true

    // Browser Back inside workbench instead of immediately popping back to Bot chat
    BackHandler(enabled = true) {
        val tab = activeTab
        val wv = tab?.let { webViewCache.get(it.id)?.webView ?: localWebViews[it.id] }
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
    val activeAgyMachine = remember(agyMachines, displayAgyMachineId, explicitAgyMachineId) {
        val target = explicitAgyMachineId.ifBlank { displayAgyMachineId }
        agyMachines.firstOrNull { it.machineId == target } ?: agyMachines.firstOrNull()
    }
    val activeWbMachine = remember(wbMachines, displayWbMachineId, explicitWbMachineId) {
        val target = explicitWbMachineId.ifBlank { displayWbMachineId }
        wbMachines.firstOrNull { it.machineId == target } ?: wbMachines.firstOrNull()
    }

    val themeParam = if (colors.isDark) "dark" else "light"
    val langParam = if (isZh) "zh" else "en"

    LaunchedEffect(activeTab?.id) {
        val id = activeTab?.id ?: return@LaunchedEffect
        if (id !in mountedTabIds) mountedTabIds.add(id)
    }

    // Load machine dropdowns purely in the background — NEVER blocks or reloads the WebView!
    LaunchedEffect(hasAgyTab) {
        if (!hasAgyTab) return@LaunchedEffect
        val list = runCatching { repository.api.listAgyMachines() }.getOrNull() ?: return@LaunchedEffect
        agyMachines = list
        webViewCache.cachedAgyMachines = list
        if (displayAgyMachineId.isBlank()) {
            displayAgyMachineId = explicitAgyMachineId.takeIf { it.isNotBlank() }
                ?: list.firstOrNull()?.machineId.orEmpty()
        }
    }

    LaunchedEffect(hasWbTab) {
        if (!hasWbTab) return@LaunchedEffect
        val list = runCatching { repository.api.listWorkbenchProxyMachines() }.getOrNull() ?: return@LaunchedEffect
        wbMachines = list
        webViewCache.cachedWbMachines = list
        if (displayWbMachineId.isBlank()) {
            displayWbMachineId = explicitWbMachineId.takeIf { it.isNotBlank() }
                ?: list.firstOrNull()?.machineId.orEmpty()
        }
    }

    LaunchedEffect(Unit) {
        if (homeState.pluginRuntime == null) {
            repository.refreshPluginRuntime()
        }
    }

    // Push live theme/lang sync & background color to all mounted WebViews
    LaunchedEffect(themeParam, langParam, colors.bgPaper) {
        val bgArgb = colors.bgPaper.toArgb()
        tabs.forEach { tab ->
            val cached = webViewCache.get(tab.id)
            if (cached != null && (cached.lastThemeParam != themeParam || cached.lastLangParam != langParam)) {
                cached.lastThemeParam = themeParam
                cached.lastLangParam = langParam
                val targetOrigin = org.json.JSONObject.quote(
                    resolvePostMessageTargetOrigin(cached.currentUrl, effectiveGateway)
                )
                val js = "window.postMessage({type:'rokbot:theme',theme:'$themeParam',lang:'$langParam'},$targetOrigin);"
                runCatching {
                    cached.webView.setBackgroundColor(bgArgb)
                    cached.webView.evaluateJavascript(js, null)
                }
            }
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            pendingFileChooserCallback?.let { runCatching { it.onReceiveValue(null) } }
            pendingFileChooserCallback = null
            if (ownsCache) {
                webViewCache.clearAndDestroy()
            } else {
                // Keep live WebViews warm across open/close for 0ms instant reopen!
                webViewCache.detachAll()
            }
            localWebViews.clear()
        }
    }

    suspend fun resolveTabUrl(
        tab: PluginRuntimeWorkbenchTab,
        explicitMachineOverride: String? = null,
        overridePath: String? = null,
        includeTicket: Boolean = true
    ): String? {
        val base = (selectEffectiveHttpGatewayUrl(repository.api.resolveGatewayUrl(), repository.api.currentGatewayUrl())
            ?: selectEffectiveHttpGatewayUrl(Storage.getGatewayUrl(context), null))
            ?.trimEnd('/')
            ?: return null
        val ticketInfo = if (includeTicket) repository.api.issuePluginUiTicket(tab.pluginId) else null
        val mid = explicitMachineOverride?.takeIf { it.isNotBlank() }
            ?: when (tab.pluginId) {
                "agy-remote" -> explicitAgyMachineId.takeIf { it.isNotBlank() }
                "coding-workbench" -> explicitWbMachineId.takeIf { it.isNotBlank() }
                else -> initialMachineId?.takeIf { it.isNotBlank() }
            }
        return buildWorkbenchTabUrl(
            baseGatewayUrl = base,
            pluginId = tab.pluginId,
            tabBasePath = tab.resolvedBasePath(),
            ticketUrl = ticketInfo?.second,
            ticket = ticketInfo?.first,
            overridePath = overridePath,
            conversationId = initialConversationId,
            machineId = mid,
            prompt = initialPrompt,
            themeParam = themeParam,
            langParam = langParam
        )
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
                    .zIndex(2f)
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
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .clipToBounds(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            if (showAgyControls && agyMachines.isNotEmpty()) {
                                WorkbenchMachineSelector(
                                    label = "${if (activeAgyMachine?.hubOnline == true) "●" else "○"} ${activeAgyMachine?.label.orEmpty()}",
                                    expanded = showAgyMachineMenu,
                                    onExpandedChange = { showAgyMachineMenu = it },
                                    items = agyMachines.map { m ->
                                        WorkbenchMachineMenuItem(
                                            id = m.machineId,
                                            label = "${if (m.hubOnline) "●" else "○"} ${m.label}"
                                        )
                                    },
                                    onSelect = { id ->
                                        displayAgyMachineId = id
                                        explicitAgyMachineId = id
                                    },
                                    modifier = Modifier.weight(1f, fill = false)
                                )
                            }

                            if (showWbControls && wbMachines.isNotEmpty()) {
                                WorkbenchMachineSelector(
                                    label = "${if (activeWbMachine?.hubOnline == true) "●" else "○"} ${activeWbMachine?.label.orEmpty()}",
                                    expanded = showWbMachineMenu,
                                    onExpandedChange = { showWbMachineMenu = it },
                                    items = wbMachines.map { m ->
                                        WorkbenchMachineMenuItem(
                                            id = m.machineId,
                                            label = "${if (m.hubOnline) "●" else "○"} ${m.label}"
                                        )
                                    },
                                    onSelect = { id ->
                                        displayWbMachineId = id
                                        explicitWbMachineId = id
                                    },
                                    modifier = Modifier.weight(1f, fill = false)
                                )
                            }

                            if (showAgyControls) {
                                val awake = activeAgyMachine?.caffeinate?.enabled == true
                                Surface(
                                    onClick = {
                                        if (caffeinateBusy) return@Surface
                                        caffeinateBusy = true
                                        scope.launch {
                                            val next = !awake
                                            val mid = explicitAgyMachineId.takeIf { it.isNotBlank() }
                                                ?: displayAgyMachineId.takeIf { it.isNotBlank() }
                                                ?: activeAgyMachine?.machineId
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
                                        Text(
                                            tr("防休眠", "Awake"),
                                            color = if (awake) colors.warning else colors.textSecondary,
                                            fontSize = 11.5.sp,
                                            maxLines = 1,
                                            softWrap = false,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                }
                            }
                        }

                        activeTab?.let { tab ->
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                if (activeTabCanGoBack) {
                                    Surface(
                                        onClick = {
                                            haptics.tick()
                                            (webViewCache.get(tab.id)?.webView ?: localWebViews[tab.id])?.let { wv ->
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
                                                val base = (selectEffectiveHttpGatewayUrl(
                                                    repository.api.resolveGatewayUrl(),
                                                    repository.api.currentGatewayUrl()
                                                ) ?: selectEffectiveHttpGatewayUrl(
                                                    Storage.getGatewayUrl(context),
                                                    null
                                                ))?.trimEnd('/') ?: return@launch
                                                val activeMid = when (tab.pluginId) {
                                                    "agy-remote" -> explicitAgyMachineId.ifBlank { displayAgyMachineId }
                                                    "coding-workbench" -> explicitWbMachineId.ifBlank { displayWbMachineId }
                                                    else -> initialMachineId.orEmpty()
                                                }.takeIf { it.isNotBlank() }
                                                val safeUrl = buildExternalWorkbenchUrl(
                                                    baseGatewayUrl = base,
                                                    pluginId = tab.pluginId,
                                                    tabBasePath = tab.resolvedBasePath(),
                                                    currentUrl = currentUrlByTab[tab.id],
                                                    conversationId = initialConversationId,
                                                    machineId = activeMid,
                                                    themeParam = themeParam,
                                                    langParam = langParam
                                                ) ?: return@launch
                                                runCatching {
                                                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(safeUrl)).apply {
                                                        putExtra("dev.rokbot.nativeapp.ALLOW_EXTERNAL", true)
                                                        if (context !is Activity) {
                                                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                                        }
                                                    }
                                                    context.startActivity(intent)
                                                }.onFailure {
                                                    Toast.makeText(
                                                        context,
                                                        if (isZh) "无法打开外部浏览器" else "Unable to open external browser",
                                                        Toast.LENGTH_SHORT
                                                    ).show()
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
            }
            HorizontalDivider(color = colors.borderSubtle, modifier = Modifier.zIndex(2f))

            // Keep-alive content area
            Box(modifier = Modifier.weight(1f).fillMaxWidth().clipToBounds()) {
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
                                    .zIndex(if (isActive) 1f else 0f)
                            ) {
                                when {
                                    tab.renderMode == "ports-grid" -> {
                                        if (isActive) {
                                            WorkbenchPortsGridPane(
                                                repository = repository,
                                                active = true,
                                                machineId = explicitAgyMachineId.takeIf { it.isNotBlank() }
                                                    ?: displayAgyMachineId.takeIf { it.isNotBlank() }
                                                    ?: initialMachineId,
                                                reloadNonce = nonce,
                                                onOpenPort = { port ->
                                                    scope.launch {
                                                        val lanPath = if (port.url?.startsWith("/__lan/") == true) {
                                                            "/plugins/agy-remote${port.url}"
                                                        } else {
                                                            "/plugins/agy-remote/__lan/127.0.0.1:${port.port}/"
                                                        }
                                                        val ticketTab = tabs.firstOrNull { it.pluginId == "agy-remote" } ?: return@launch
                                                        val url = resolveTabUrl(ticketTab, overridePath = lanPath, includeTicket = false) ?: return@launch
                                                        portDialog = ":${port.port}" to stripTicketQueryParam(url)
                                                    }
                                                }
                                            )
                                        }
                                    }
                                    else -> {
                                        val tabExplicitMachine = when (tab.pluginId) {
                                            "agy-remote" -> explicitAgyMachineId.takeIf { it.isNotBlank() }
                                            "coding-workbench" -> explicitWbMachineId.takeIf { it.isNotBlank() }
                                            else -> initialMachineId?.takeIf { it.isNotBlank() }
                                        }
                                        WorkbenchIframePane(
                                            tab = tab,
                                            isActive = isActive,
                                            nonce = nonce,
                                            gatewayUrl = effectiveGateway,
                                            explicitMachineId = tabExplicitMachine,
                                            conversationId = initialConversationId,
                                            initialPrompt = initialPrompt,
                                            themeParam = themeParam,
                                            langParam = langParam,
                                            webViewCache = webViewCache,
                                            gatewayUrlProvider = {
                                                selectEffectiveHttpGatewayUrl(
                                                    repository.api.currentGatewayUrl(),
                                                    Storage.getGatewayUrl(context)
                                                )
                                            },
                                            authTokenProvider = { Storage.getToken(context)?.takeIf { it.isNotBlank() } },
                                            localWebViews = localWebViews,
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
                                            resolveUrl = { resolveTabUrl(tab, explicitMachineOverride = tabExplicitMachine) },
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
            gatewayOrigin = selectEffectiveHttpGatewayUrl(
                repository.api.currentGatewayUrl(),
                Storage.getGatewayUrl(context)
            ) ?: effectiveGateway.takeIf { it.isNotBlank() },
            authToken = Storage.getToken(context)?.takeIf { it.isNotBlank() },
            onDismiss = { portDialog = null }
        )
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun WorkbenchIframePane(
    tab: PluginRuntimeWorkbenchTab,
    isActive: Boolean,
    nonce: Int,
    gatewayUrl: String,
    explicitMachineId: String?,
    conversationId: String?,
    initialPrompt: String?,
    themeParam: String,
    langParam: String,
    webViewCache: WorkbenchWebViewCache,
    gatewayUrlProvider: () -> String?,
    authTokenProvider: () -> String?,
    localWebViews: MutableMap<String, WebView>,
    onNavigationStateChanged: (Boolean, String?) -> Unit,
    onShowFileChooser: (ValueCallback<Array<Uri>>, Array<String>) -> Boolean,
    resolveUrl: suspend () -> String?,
    onOpenPlugins: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val desiredTargetKey = remember(gatewayUrl, tab.pluginId, explicitMachineId, conversationId) {
        buildWorkbenchTargetKey(
            gatewayUrl = gatewayUrl,
            pluginId = tab.pluginId,
            explicitMachineId = explicitMachineId,
            conversationId = conversationId
        )
    }
    val initialCacheHit = remember(tab.id, desiredTargetKey, nonce) {
        val entry = webViewCache.get(tab.id)
        if (entry != null &&
            entry.hasDispatchedLoad &&
            entry.gatewayUrl == gatewayUrl &&
            entry.targetKey == desiredTargetKey &&
            nonce == 0
        ) entry else null
    }

    var resolvedUrl by remember(tab.id) { mutableStateOf<String?>(initialCacheHit?.currentUrl) }
    var loading by remember(tab.id) { mutableStateOf(initialCacheHit == null || !initialCacheHit.isLoaded) }
    var pageCommitted by remember(tab.id) { mutableStateOf(initialCacheHit?.pageCommitted == true) }
    var errorMsg by remember(tab.id) { mutableStateOf<String?>(null) }
    var retryNonce by remember(tab.id) { mutableIntStateOf(0) }
    var lastRecoveryAtMs by remember(tab.id) { mutableStateOf(0L) }
    var useCachedEntry by remember(tab.id, desiredTargetKey, nonce, retryNonce) {
        mutableStateOf(
            if (retryNonce > 0 || nonce > 0) null
            else webViewCache.get(tab.id)?.takeIf {
                it.hasDispatchedLoad &&
                    it.gatewayUrl == gatewayUrl &&
                    it.targetKey == desiredTargetKey
            }
        )
    }
    val latestOnNavChanged by rememberUpdatedState(onNavigationStateChanged)
    val latestOnFileChooser by rememberUpdatedState(onShowFileChooser)
    val latestThemeParam by rememberUpdatedState(themeParam)
    val latestLangParam by rememberUpdatedState(langParam)
    val latestGatewayUrlProvider by rememberUpdatedState(gatewayUrlProvider)
    val latestAuthTokenProvider by rememberUpdatedState(authTokenProvider)
    val latestIsZh by rememberUpdatedState(isZh)
    val latestTargetKey by rememberUpdatedState(desiredTargetKey)
    val latestGatewayUrl by rememberUpdatedState(gatewayUrl)

    val loadKey = "$desiredTargetKey|$nonce|$retryNonce"
    val coverAlpha by animateFloatAsState(
        targetValue = if (pageCommitted) 0f else 1f,
        animationSpec = tween(durationMillis = 120),
        label = "wb_cover_alpha"
    )

    // Wire mutable callbacks on cache hit immediately so live WebView notifies this composable
    LaunchedEffect(useCachedEntry, initialPrompt, themeParam, langParam) {
        val hit = useCachedEntry ?: return@LaunchedEffect
        pageCommitted = hit.pageCommitted
        loading = !hit.isLoaded
        errorMsg = null
        resolvedUrl = hit.currentUrl ?: "cached://${hit.targetKey}"
        latestOnNavChanged(hit.canGoBack, hit.currentUrl)
        val targetOrigin = org.json.JSONObject.quote(
            resolvePostMessageTargetOrigin(hit.currentUrl, gatewayUrl)
        )
        val syncJs = "window.postMessage({type:'rokbot:theme',theme:'$themeParam',lang:'$langParam'},$targetOrigin);"
        runCatching {
            hit.webView.setBackgroundColor(colors.bgPaper.toArgb())
            hit.webView.evaluateJavascript(syncJs, null)
        }
        hit.lastThemeParam = themeParam
        hit.lastLangParam = langParam
        val prompt = initialPrompt?.takeIf { it.isNotBlank() }
        if (prompt != null && prompt != hit.lastDeliveredPrompt) {
            hit.lastDeliveredPrompt = prompt
            val safePrompt = org.json.JSONObject.quote(prompt)
            val prefillJs = "window.postMessage({type:'rokbot:prefill-prompt',prompt:$safePrompt,nonce:${System.currentTimeMillis()}},$targetOrigin);"
            runCatching { hit.webView.evaluateJavascript(prefillJs, null) }
        }
    }

    LaunchedEffect(loadKey) {
        val hit = webViewCache.get(tab.id)
        if (nonce == 0 && retryNonce == 0 && hit != null &&
            hit.hasDispatchedLoad &&
            hit.gatewayUrl == gatewayUrl &&
            hit.targetKey == desiredTargetKey
        ) {
            useCachedEntry = hit
            return@LaunchedEffect
        }
        useCachedEntry = null
        loading = true
        pageCommitted = false
        errorMsg = null
        val url = runCatching { resolveUrl() }.getOrNull()
        if (url.isNullOrBlank()) {
            errorMsg = if (isZh) {
                "无法解析工作台地址，请确认 Host 已安装并启用该插件。"
            } else {
                "Unable to load workbench panel. Verify the plugin is installed and enabled on Host."
            }
            pageCommitted = true
            loading = false
        } else {
            resolvedUrl = url
        }
    }

    // Safety fallback if onPageCommitVisible / onPageFinished stall on SSE streams
    LaunchedEffect(resolvedUrl, retryNonce, nonce, useCachedEntry != null) {
        if (resolvedUrl == null || useCachedEntry != null) return@LaunchedEffect
        delay(2_500L)
        if (!pageCommitted && errorMsg == null) {
            pageCommitted = true
        }
        delay(2_500L)
        if (loading && errorMsg == null) {
            loading = false
        }
    }

    Box(modifier = Modifier.fillMaxSize().clipToBounds().background(colors.bgPaper).imePadding()) {
        if (errorMsg != null) {
            Column(
                modifier = Modifier.align(Alignment.Center).padding(28.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Text(tr("工作台暂不可用", "Workbench Unavailable"), color = colors.textPrimary, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                Text(
                    errorMsg.orEmpty().ifBlank {
                        tr("当前 Host 未安装或未启用该插件工作台，无法加载远程页面。", "This workbench plugin is not installed or enabled on the current Host.")
                    },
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
                    OutlinedButton(
                        onClick = {
                            errorMsg = null
                            resolvedUrl = null
                            useCachedEntry = null
                            pageCommitted = false
                            loading = true
                            retryNonce += 1
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill)
                    ) {
                        Text(tr("重试", "Retry"))
                    }
                }
            }
        } else {
            val url = resolvedUrl
            if (url != null) {
                AndroidView(
                    factory = { ctx ->
                        val existing = webViewCache.attachToContext(tab.id, ctx)
                        val entry = if (existing != null) {
                            existing
                        } else {
                            val wrapper = android.content.MutableContextWrapper(ctx)
                            val callbacks = WorkbenchWebViewCallbacks()
                            lateinit var holder: CachedWorkbenchEntry
                            val wv = WebView(wrapper).apply {
                                layoutParams = ViewGroup.LayoutParams(
                                    ViewGroup.LayoutParams.MATCH_PARENT,
                                    ViewGroup.LayoutParams.MATCH_PARENT
                                )
                                visibility = if (isActive) View.VISIBLE else View.GONE
                                setBackgroundColor(colors.bgPaper.toArgb())
                                settings.javaScriptEnabled = true
                                settings.domStorageEnabled = true
                                settings.databaseEnabled = true
                                settings.cacheMode = WebSettings.LOAD_DEFAULT
                                settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                                settings.mediaPlaybackRequiresUserGesture = false
                                settings.loadWithOverviewMode = true
                                settings.useWideViewPort = true
                                settings.allowFileAccess = false
                                settings.allowContentAccess = false
                                CookieManager.getInstance().setAcceptCookie(true)
                                CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                                WebViewDownloadHelper.attach(
                                    context = wrapper,
                                    webView = this,
                                    gatewayUrlProvider = { latestGatewayUrlProvider() },
                                    authTokenProvider = { latestAuthTokenProvider() },
                                    isZh = latestIsZh
                                )
                                webChromeClient = object : WebChromeClient() {
                                    override fun onProgressChanged(view: WebView?, newProgress: Int) {
                                        callbacks.onProgressChanged?.invoke(newProgress)
                                    }

                                    override fun onShowFileChooser(
                                        webView: WebView?,
                                        filePathCallback: ValueCallback<Array<Uri>>?,
                                        fileChooserParams: FileChooserParams?
                                    ): Boolean {
                                        val cb = filePathCallback ?: return false
                                        return callbacks.onShowFileChooser?.invoke(
                                            cb,
                                            fileChooserParams?.acceptTypes ?: emptyArray()
                                        ) ?: false
                                    }
                                }
                                webViewClient = object : WebViewClient() {
                                    override fun shouldOverrideUrlLoading(
                                        view: WebView?,
                                        request: WebResourceRequest?
                                    ): Boolean {
                                        val uri = request?.url ?: return true
                                        val urlStr = uri.toString()
                                        val effectiveOrigin = latestGatewayUrlProvider()?.takeIf { it.isNotBlank() }
                                            ?: latestGatewayUrl
                                        if (request.isForMainFrame &&
                                            isAccidentalHostAppRouteForWorkbench(urlStr, effectiveOrigin, tab.pluginId)
                                        ) {
                                            view?.stopLoading()
                                            view?.post { callbacks.onRecoverWorkbenchEntry?.invoke() }
                                                ?: callbacks.onRecoverWorkbenchEntry?.invoke()
                                            return true
                                        }
                                        if (isAllowedWorkbenchNavigation(urlStr, effectiveOrigin)) {
                                            return false
                                        }
                                        val scheme = uri.scheme?.lowercase()
                                        if (request.isForMainFrame && request.hasGesture() &&
                                            (scheme == "http" || scheme == "https")
                                        ) {
                                            runCatching {
                                                val safeUri = Uri.parse(stripTicketQueryParam(urlStr))
                                                val intent = Intent(Intent.ACTION_VIEW, safeUri).apply {
                                                    putExtra("dev.rokbot.nativeapp.ALLOW_EXTERNAL", true)
                                                    if (wrapper.baseContext !is Activity) {
                                                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                                    }
                                                }
                                                wrapper.startActivity(intent)
                                            }
                                        }
                                        return true
                                    }

                                    override fun onPageStarted(
                                        view: WebView?,
                                        pageUrl: String?,
                                        favicon: android.graphics.Bitmap?
                                    ) {
                                        val effectiveOrigin = latestGatewayUrlProvider()?.takeIf { it.isNotBlank() }
                                            ?: latestGatewayUrl
                                        if (isAccidentalHostAppRouteForWorkbench(pageUrl, effectiveOrigin, tab.pluginId)) {
                                            view?.stopLoading()
                                            view?.post { callbacks.onRecoverWorkbenchEntry?.invoke() }
                                                ?: callbacks.onRecoverWorkbenchEntry?.invoke()
                                        }
                                    }

                                    override fun onPageCommitVisible(view: WebView?, pageUrl: String?) {
                                        holder.pageCommitted = true
                                        holder.canGoBack = view?.canGoBack() == true
                                        if (!pageUrl.isNullOrBlank()) holder.currentUrl = pageUrl
                                        callbacks.onPageCommitVisible?.invoke(pageUrl)
                                        callbacks.onNavigationStateChanged?.invoke(holder.canGoBack, pageUrl)
                                    }

                                    override fun onPageFinished(view: WebView?, pageUrl: String?) {
                                        holder.isLoaded = true
                                        holder.pageCommitted = true
                                        holder.canGoBack = view?.canGoBack() == true
                                        if (!pageUrl.isNullOrBlank()) holder.currentUrl = pageUrl
                                        val targetOrigin = org.json.JSONObject.quote(
                                            resolvePostMessageTargetOrigin(
                                                pageUrl,
                                                latestGatewayUrlProvider()?.takeIf { it.isNotBlank() } ?: latestGatewayUrl
                                            )
                                        )
                                        val js = "window.postMessage({type:'rokbot:theme',theme:'$latestThemeParam',lang:'$latestLangParam'},$targetOrigin);"
                                        view?.evaluateJavascript(js, null)
                                        WebViewDownloadHelper.injectBlobInterceptor(view)
                                        runCatching { CookieManager.getInstance().flush() }
                                        callbacks.onPageFinished?.invoke(pageUrl)
                                        callbacks.onNavigationStateChanged?.invoke(holder.canGoBack, pageUrl)
                                    }

                                    override fun doUpdateVisitedHistory(view: WebView?, pageUrl: String?, isReload: Boolean) {
                                        holder.canGoBack = view?.canGoBack() == true
                                        if (!pageUrl.isNullOrBlank()) holder.currentUrl = pageUrl
                                        callbacks.onNavigationStateChanged?.invoke(holder.canGoBack, pageUrl)
                                    }

                                    override fun onReceivedError(
                                        view: WebView?,
                                        request: WebResourceRequest?,
                                        error: WebResourceError?
                                    ) {
                                        if (request?.isForMainFrame != true) return
                                        val reqUrl = request.url?.toString().orEmpty()
                                        val desc = error?.description?.toString().orEmpty()
                                        if (reqUrl == "about:blank" || desc.contains("ERR_ABORTED", ignoreCase = true)) {
                                            return
                                        }
                                        holder.isLoaded = false
                                        holder.pageCommitted = true
                                        callbacks.onError?.invoke(desc)
                                    }

                                    override fun onReceivedHttpError(
                                        view: WebView?,
                                        request: WebResourceRequest?,
                                        errorResponse: WebResourceResponse?
                                    ) {
                                        if (request?.isForMainFrame != true) return
                                        val status = errorResponse?.statusCode ?: 500
                                        val mime = errorResponse?.mimeType?.lowercase().orEmpty()
                                        if (status >= 400) {
                                            holder.isLoaded = false
                                            if (mime.contains("text/html")) {
                                                // Keep friendly offline/auth HTML visible, but avoid caching error responses as warm hits.
                                                holder.hasDispatchedLoad = false
                                                holder.pageCommitted = true
                                                return
                                            }
                                            holder.pageCommitted = true
                                            callbacks.onError?.invoke("HTTP $status")
                                        }
                                    }

                                    override fun onRenderProcessGone(
                                        view: WebView?,
                                        detail: RenderProcessGoneDetail?
                                    ): Boolean {
                                        webViewCache.removeAndDestroy(tab.id)
                                        localWebViews.remove(tab.id)
                                        callbacks.onRenderProcessGone?.invoke()
                                        return true
                                    }
                                }
                            }
                            holder = CachedWorkbenchEntry(
                                tabId = tab.id,
                                contextWrapper = wrapper,
                                webView = wv,
                                callbacks = callbacks,
                                gatewayUrl = latestGatewayUrl,
                                pluginId = tab.pluginId,
                                targetKey = latestTargetKey,
                                lastThemeParam = latestThemeParam,
                                lastLangParam = latestLangParam,
                                lastDeliveredPrompt = initialPrompt?.takeIf { it.isNotBlank() }
                            )
                            webViewCache.put(holder)
                            holder
                        }
                        localWebViews[tab.id] = entry.webView
                        FrameLayout(ctx).apply {
                            clipChildren = true
                            clipToPadding = true
                            layoutParams = ViewGroup.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT,
                                ViewGroup.LayoutParams.MATCH_PARENT
                            )
                            (entry.webView.parent as? ViewGroup)?.removeView(entry.webView)
                            addView(
                                entry.webView,
                                FrameLayout.LayoutParams(
                                    ViewGroup.LayoutParams.MATCH_PARENT,
                                    ViewGroup.LayoutParams.MATCH_PARENT
                                )
                            )
                            visibility = if (isActive) View.VISIBLE else View.GONE
                        }
                    },
                    update = { container ->
                        val entry = webViewCache.get(tab.id)
                        val wv = (container.getChildAt(0) as? WebView)
                            ?: entry?.webView
                            ?: return@AndroidView
                        if (wv.parent !== container) {
                            (wv.parent as? ViewGroup)?.removeView(wv)
                            container.removeAllViews()
                            container.addView(
                                wv,
                                FrameLayout.LayoutParams(
                                    ViewGroup.LayoutParams.MATCH_PARENT,
                                    ViewGroup.LayoutParams.MATCH_PARENT
                                )
                            )
                        }
                        if (entry != null) {
                            entry.callbacks.onProgressChanged = { newProgress ->
                                if (newProgress >= 80 && !pageCommitted) {
                                    entry.pageCommitted = true
                                    pageCommitted = true
                                }
                                if (newProgress >= 100) {
                                    entry.isLoaded = true
                                    loading = false
                                }
                            }
                            entry.callbacks.onPageCommitVisible = {
                                pageCommitted = true
                            }
                            entry.callbacks.onPageFinished = {
                                loading = false
                                pageCommitted = true
                            }
                            entry.callbacks.onNavigationStateChanged = { canBack, pageUrl ->
                                latestOnNavChanged(canBack, pageUrl)
                            }
                            entry.callbacks.onError = { desc ->
                                loading = false
                                pageCommitted = true
                                errorMsg = desc.ifBlank {
                                    if (latestIsZh) "工作台页面加载失败，请重试。" else "Failed to load workbench page."
                                }
                            }
                            entry.callbacks.onRenderProcessGone = {
                                loading = false
                                pageCommitted = true
                                errorMsg = if (latestIsZh) {
                                    "工作台渲染进程已退出，请点击重试。"
                                } else {
                                    "Workbench renderer exited. Tap Retry."
                                }
                            }
                            entry.callbacks.onRecoverWorkbenchEntry = {
                                val nowMs = System.currentTimeMillis()
                                if (nowMs - lastRecoveryAtMs >= 1_500L) {
                                    lastRecoveryAtMs = nowMs
                                    entry.hasDispatchedLoad = false
                                    entry.isLoaded = false
                                    entry.pageCommitted = false
                                    wv.tag = null
                                    errorMsg = null
                                    resolvedUrl = null
                                    useCachedEntry = null
                                    pageCommitted = false
                                    loading = true
                                    retryNonce += 1
                                }
                            }
                            entry.callbacks.onShowFileChooser = { cb, types ->
                                latestOnFileChooser(cb, types)
                            }
                        }

                        val targetVis = if (isActive) View.VISIBLE else View.GONE
                        if (container.visibility != targetVis) {
                            container.visibility = targetVis
                        }
                        if (wv.visibility != targetVis) {
                            wv.visibility = targetVis
                        }

                        // Skip reloading completely when reusing a warm cached WebView!
                        val isWarmHit = useCachedEntry != null &&
                            entry != null &&
                            entry.hasDispatchedLoad &&
                            entry.gatewayUrl == gatewayUrl &&
                            entry.targetKey == desiredTargetKey &&
                            nonce == 0 &&
                            retryNonce == 0
                        if (!isWarmHit && !url.startsWith("cached://")) {
                            val loadTag = "$url|$nonce|$retryNonce"
                            if (wv.tag != loadTag) {
                                wv.tag = loadTag
                                if (entry != null) {
                                    entry.gatewayUrl = gatewayUrl
                                    entry.targetKey = desiredTargetKey
                                    entry.pageCommitted = false
                                    entry.isLoaded = false
                                    entry.hasDispatchedLoad = true
                                    entry.currentUrl = url
                                    entry.lastThemeParam = themeParam
                                    entry.lastLangParam = langParam
                                    entry.lastDeliveredPrompt = initialPrompt?.takeIf { it.isNotBlank() }
                                }
                                val hasTicket = runCatching { URI(url).rawQuery?.contains("ticket=") == true }.getOrDefault(false)
                                val token = authTokenProvider()?.takeIf { it.isNotBlank() }
                                val gw = gatewayUrlProvider()
                                if (!hasTicket && token != null && WebViewDownloadHelper.shouldAttachBearerAuth(url, gw)) {
                                    wv.loadUrl(url, mapOf("Authorization" to "Bearer $token"))
                                } else {
                                    wv.loadUrl(url)
                                }
                            }
                        }
                    },
                    modifier = Modifier.fillMaxSize()
                )
            }
            if (coverAlpha > 0.01f && isActive) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(colors.bgPaper.copy(alpha = coverAlpha))
                )
            }
            // Only show native loading pill BEFORE pageCommitVisible so it NEVER overlaps #__agy_boot!
            if (loading && !pageCommitted && isActive) {
                Surface(
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = colors.bgPaper.copy(alpha = 0.94f),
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

private data class WorkbenchMachineMenuItem(
    val id: String,
    val label: String
)

@Composable
private fun WorkbenchMachineSelector(
    label: String,
    expanded: Boolean,
    onExpandedChange: (Boolean) -> Unit,
    items: List<WorkbenchMachineMenuItem>,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    Box(modifier = modifier) {
        Surface(
            onClick = { onExpandedChange(true) },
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
                    label,
                    color = colors.textPrimary,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false)
                )
                Icon(Icons.Rounded.ArrowDropDown, null, tint = colors.textMuted, modifier = Modifier.size(16.dp))
            }
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { onExpandedChange(false) }) {
            items.forEach { item ->
                DropdownMenuItem(
                    text = { Text(item.label) },
                    onClick = {
                        onExpandedChange(false)
                        onSelect(item.id)
                    }
                )
            }
        }
    }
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
