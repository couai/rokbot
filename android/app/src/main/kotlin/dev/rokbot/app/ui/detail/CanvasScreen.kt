package dev.rokbot.app.ui.detail

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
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
import androidx.compose.ui.viewinterop.AndroidView
import dev.rokbot.app.data.model.CanvasItem
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.stripUnsafeHtmlHeadTags
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.selectEffectiveHttpGatewayUrl
import dev.rokbot.app.ui.plugins.WebViewDownloadHelper
import dev.rokbot.app.ui.plugins.extractHttpOrigin
import dev.rokbot.app.ui.plugins.isValidHttpOrHttpsPanelUrl
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.launch
import java.io.ByteArrayInputStream
import java.util.Locale

internal const val CANVAS_SANDBOX_BASE_URL = "https://canvas.rokbot.invalid/"
private val CANVAS_SCRIPT_NONCE_REGEX = Regex("""<script\s+nonce="([A-Za-z0-9+/=]{8,64})">""")
private val CANVAS_HEAD_OPEN_REGEX = Regex("""<head(?:\s[^>]*)?>""", RegexOption.IGNORE_CASE)

internal fun injectCanvasSandboxCsp(rawHtml: String, extraHeadHtml: String = ""): String {
    val sanitized = stripUnsafeHtmlHeadTags(rawHtml)
    val nonceMatch = CANVAS_SCRIPT_NONCE_REGEX.find(sanitized)
    val scriptSrc = if (nonceMatch != null) "'nonce-${nonceMatch.groupValues[1]}'" else "'unsafe-inline'"
    val csp = "default-src 'none'; script-src $scriptSrc; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; " +
        "font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'"
    val cspMeta = "<meta http-equiv=\"Content-Security-Policy\" content=\"$csp\">"
    val injection = "$cspMeta$extraHeadHtml"
    val headMatch = CANVAS_HEAD_OPEN_REGEX.find(sanitized)
    return if (headMatch != null) {
        val insertAt = headMatch.range.last + 1
        sanitized.substring(0, insertAt) + injection + sanitized.substring(insertAt)
    } else {
        "$injection$sanitized"
    }
}

internal fun wrapCanvasSandboxedHtml(rawHtml: String, isDark: Boolean): String {
    val themeCss = if (isDark) {
        "<style>:root{color-scheme:dark;}body{background:#141414;color:#f5f5f7;}</style>"
    } else {
        "<style>:root{color-scheme:light;}body{background:#fcfcfc;color:#141414;}</style>"
    }
    return injectCanvasSandboxCsp(rawHtml, themeCss)
}

internal fun isAllowedInlineCanvasResourceUrl(url: String?): Boolean {
    val trimmed = url?.trim().orEmpty()
    if (trimmed.isEmpty()) return false
    val lower = trimmed.lowercase(Locale.US)
    return lower.startsWith("about:") || lower.startsWith("data:")
}

internal fun isValidCanvasAppUrl(url: String?): Boolean = isValidHttpOrHttpsPanelUrl(url)

internal fun isAllowedCanvasNavigation(
    targetUrl: String?,
    gatewayOrigin: String?,
    initialAppUrl: String?,
    isInlineHtml: Boolean = false
): Boolean {
    val trimmed = targetUrl?.trim().orEmpty()
    if (trimmed.isEmpty()) return false
    if (isInlineHtml) {
        return isAllowedInlineCanvasResourceUrl(trimmed)
    }
    if (trimmed.equals("about:blank", ignoreCase = true)) return true
    if (!isValidCanvasAppUrl(trimmed)) return false

    val usesGatewayOrigin = initialAppUrl.isNullOrBlank() ||
        WebViewDownloadHelper.shouldAttachBearerAuth(initialAppUrl, gatewayOrigin)
    return if (usesGatewayOrigin) {
        !gatewayOrigin.isNullOrBlank() && WebViewDownloadHelper.shouldAttachBearerAuth(trimmed, gatewayOrigin)
    } else {
        val initialOrigin = extractHttpOrigin(initialAppUrl) ?: return false
        WebViewDownloadHelper.shouldAttachBearerAuth(trimmed, initialOrigin)
    }
}

internal fun buildCanvasLoadHeaders(
    appUrl: String?,
    gatewayOrigin: String?,
    authToken: String?
): Map<String, String> {
    val token = authToken?.trim()?.takeIf { it.isNotEmpty() } ?: return emptyMap()
    if (!isValidCanvasAppUrl(appUrl)) return emptyMap()
    return if (WebViewDownloadHelper.shouldAttachBearerAuth(appUrl!!, gatewayOrigin)) {
        mapOf("Authorization" to "Bearer $token")
    } else {
        emptyMap()
    }
}

internal fun appendCanvasThemeQuery(url: String, isDark: Boolean): String {
    val clean = url.trim()
    if (clean.isEmpty()) return clean
    val themeVal = if (isDark) "dark" else "light"
    return runCatching {
        val uri = Uri.parse(clean)
        uri.buildUpon().appendQueryParameter("theme", themeVal).build().toString()
    }.getOrElse {
        val sep = if (clean.contains("?")) "&" else "?"
        "$clean${sep}theme=$themeVal"
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun CanvasScreen(
    canvasId: String,
    repository: ChatRepository,
    gatewayUrl: String?,
    onBack: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()

    var canvas by remember(canvasId) { mutableStateOf<CanvasItem?>(null) }
    var loading by remember(canvasId) { mutableStateOf(true) }
    var errorMsg by remember(canvasId) { mutableStateOf<String?>(null) }
    var togglingVisibility by remember { mutableStateOf(false) }
    var textZoomPct by remember { mutableIntStateOf(100) }
    var reloadNonce by remember { mutableIntStateOf(0) }
    val webViewRef = remember { mutableStateOf<WebView?>(null) }

    val liveGateway by repository.api.liveGatewayUrl.collectAsState()
    val effectiveGateway = remember(liveGateway, gatewayUrl, context) {
        selectEffectiveHttpGatewayUrl(liveGateway ?: gatewayUrl, Storage.getGatewayUrl(context)).orEmpty()
    }
    val authToken = remember(context) { Storage.getToken(context).orEmpty() }

    LaunchedEffect(canvasId, reloadNonce) {
        loading = true
        errorMsg = null
        runCatching { repository.api.getCanvas(canvasId) }
            .onSuccess { item ->
                if (item != null) canvas = item
                else errorMsg = if (isZh) "未找到画布" else "Canvas not found"
            }
            .onFailure { err ->
                errorMsg = err.message ?: (if (isZh) "加载画布失败" else "Failed to load canvas")
            }
        loading = false
    }

    val isPublic = canvas?.visibility.equals("public", ignoreCase = true)
    val shareUrl = canvas?.let { c ->
        c.publicUrl?.takeIf { it.isNotBlank() }
            ?: c.appUrl?.takeIf { it.isNotBlank() }
            ?: effectiveGateway.trimEnd('/').takeIf { it.isNotBlank() }?.let { "$it/canvas/app/${c.id}" }
    }

    Scaffold(
        containerColor = colors.bgPaper,
        topBar = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.bgHeader)
                    .statusBarsPadding()
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    CircleIconButton(
                        icon = Icons.AutoMirrored.Rounded.ArrowBack,
                        contentDescription = tr("返回", "Back"),
                        onClick = onBack
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = canvas?.title?.ifBlank { canvasId } ?: tr("画布", "Canvas"),
                            color = colors.textPrimary,
                            fontSize = 16.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Text(
                            text = if (isPublic) tr("公开可分享", "Public link") else tr("仅自己可见", "Private"),
                            color = if (isPublic) colors.success else colors.textMuted,
                            fontSize = 11.5.sp
                        )
                    }

                    // Zoom out / in
                    IconButton(
                        onClick = {
                            haptics.tick()
                            textZoomPct = (textZoomPct - 15).coerceAtLeast(60)
                            webViewRef.value?.settings?.textZoom = textZoomPct
                        },
                        modifier = Modifier.size(36.dp)
                    ) {
                        Icon(Icons.Rounded.ZoomOut, contentDescription = tr("缩小", "Zoom out"), tint = colors.textSecondary, modifier = Modifier.size(19.dp))
                    }
                    IconButton(
                        onClick = {
                            haptics.tick()
                            textZoomPct = (textZoomPct + 15).coerceAtMost(200)
                            webViewRef.value?.settings?.textZoom = textZoomPct
                        },
                        modifier = Modifier.size(36.dp)
                    ) {
                        Icon(Icons.Rounded.ZoomIn, contentDescription = tr("放大", "Zoom in"), tint = colors.textSecondary, modifier = Modifier.size(19.dp))
                    }
                    IconButton(
                        onClick = {
                            haptics.tick()
                            reloadNonce += 1
                            webViewRef.value?.reload()
                        },
                        modifier = Modifier.size(36.dp)
                    ) {
                        Icon(Icons.Rounded.Refresh, contentDescription = tr("刷新", "Reload"), tint = colors.textSecondary, modifier = Modifier.size(19.dp))
                    }
                }

                // Visibility toggle & Share URL row
                if (canvas != null) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 14.dp, end = 14.dp, bottom = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        FilterChip(
                            selected = isPublic,
                            enabled = !togglingVisibility,
                            onClick = {
                                val nextVis = if (isPublic) "private" else "public"
                                togglingVisibility = true
                                scope.launch {
                                    runCatching { repository.api.setCanvasVisibility(canvasId, nextVis) }
                                        .onSuccess { updated ->
                                            if (updated != null) canvas = updated
                                            haptics.confirm()
                                            Toast.makeText(
                                                context,
                                                if (nextVis == "public") (if (isZh) "已设为公开" else "Canvas is now public")
                                                else (if (isZh) "已设为私密" else "Canvas is now private"),
                                                Toast.LENGTH_SHORT
                                            ).show()
                                        }
                                        .onFailure { err ->
                                            haptics.reject()
                                            Toast.makeText(
                                                context,
                                                err.message ?: (if (isZh) "切换可见性失败" else "Failed to update visibility"),
                                                Toast.LENGTH_SHORT
                                            ).show()
                                        }
                                    togglingVisibility = false
                                }
                            },
                            leadingIcon = {
                                Icon(
                                    imageVector = if (isPublic) Icons.Rounded.Public else Icons.Rounded.Lock,
                                    contentDescription = null,
                                    modifier = Modifier.size(15.dp)
                                )
                            },
                            label = {
                                Text(
                                    text = if (isPublic) tr("公开", "Public") else tr("私密", "Private"),
                                    fontSize = 12.sp
                                )
                            }
                        )

                        if (!shareUrl.isNullOrBlank()) {
                            Surface(
                                onClick = {
                                    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                    cm?.setPrimaryClip(ClipData.newPlainText("Canvas URL", shareUrl))
                                    haptics.confirm()
                                    Toast.makeText(context, if (isZh) "已复制画布链接" else "Copied canvas URL", Toast.LENGTH_SHORT).show()
                                },
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = colors.bgSurface2,
                                border = BorderStroke(RokBotSize.border, colors.border)
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp)
                                ) {
                                    Icon(Icons.Rounded.ContentCopy, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(14.dp))
                                    Text(
                                        text = tr("复制链接", "Copy URL"),
                                        color = colors.textPrimary,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium
                                    )
                                }
                            }
                        }

                        Spacer(Modifier.weight(1f))
                        Text(
                            text = "${textZoomPct}%",
                            color = colors.textMuted,
                            fontSize = 11.5.sp
                        )
                    }
                }
                HorizontalDivider(color = colors.borderSubtle)
            }
        }
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            when {
                loading && canvas == null -> {
                    CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
                }
                errorMsg != null && canvas == null -> {
                    Column(
                        modifier = Modifier
                            .align(Alignment.Center)
                            .padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Text(errorMsg.orEmpty(), color = colors.danger, fontSize = 14.sp)
                        Button(onClick = { reloadNonce += 1 }) {
                            Text(tr("重试", "Retry"))
                        }
                    }
                }
                canvas != null -> {
                    val cur = canvas!!
                    val isDark = colors.isDark
                    val isInlineHtml = cur.html.isNotBlank()
                    val themedAppUrl = cur.appUrl
                        ?.takeIf { it.isNotBlank() }
                        ?.let { appendCanvasThemeQuery(it, isDark) }
                        ?.takeIf { isValidCanvasAppUrl(it) }
                    val latestGatewayOrigin by rememberUpdatedState(effectiveGateway.takeIf { it.isNotBlank() })
                    val latestInitialAppUrl by rememberUpdatedState(if (isInlineHtml) null else themedAppUrl)
                    val latestIsInlineHtml by rememberUpdatedState(isInlineHtml)
                    AndroidView(
                        modifier = Modifier.fillMaxSize(),
                        factory = { ctx ->
                            WebView(ctx).apply {
                                settings.apply {
                                    javaScriptEnabled = true
                                    domStorageEnabled = false
                                    databaseEnabled = false
                                    allowFileAccess = false
                                    allowContentAccess = false
                                    @Suppress("DEPRECATION")
                                    allowFileAccessFromFileURLs = false
                                    @Suppress("DEPRECATION")
                                    allowUniversalAccessFromFileURLs = false
                                    setGeolocationEnabled(false)
                                    setSupportMultipleWindows(false)
                                    javaScriptCanOpenWindowsAutomatically = false
                                    mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                                    blockNetworkLoads = latestIsInlineHtml
                                    builtInZoomControls = true
                                    displayZoomControls = false
                                    textZoom = textZoomPct
                                }
                                CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                                webViewClient = object : WebViewClient() {
                                    override fun shouldInterceptRequest(
                                        view: WebView?,
                                        request: WebResourceRequest?
                                    ): WebResourceResponse? {
                                        if (!latestIsInlineHtml) {
                                            return super.shouldInterceptRequest(view, request)
                                        }
                                        val reqUrl = request?.url?.toString()
                                        if (isAllowedInlineCanvasResourceUrl(reqUrl)) return null
                                        return WebResourceResponse("text/plain", "UTF-8", ByteArrayInputStream(ByteArray(0)))
                                    }

                                    override fun shouldOverrideUrlLoading(
                                        view: WebView?,
                                        request: WebResourceRequest?
                                    ): Boolean {
                                        val uri = request?.url ?: return true
                                        val reqUrl = uri.toString()
                                        if (isAllowedCanvasNavigation(
                                                reqUrl,
                                                latestGatewayOrigin,
                                                latestInitialAppUrl,
                                                isInlineHtml = latestIsInlineHtml
                                            )
                                        ) {
                                            return false
                                        }
                                        val scheme = uri.scheme?.lowercase(Locale.US)
                                        if (request.isForMainFrame && request.hasGesture() &&
                                            (scheme == "http" || scheme == "https") &&
                                            isValidCanvasAppUrl(reqUrl)
                                        ) {
                                            runCatching {
                                                val intent = Intent(Intent.ACTION_VIEW, uri).apply {
                                                    putExtra("dev.rokbot.nativeapp.ALLOW_EXTERNAL", true)
                                                    if (ctx !is Activity) {
                                                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                                    }
                                                }
                                                ctx.startActivity(intent)
                                            }
                                        }
                                        return true
                                    }
                                }
                                webViewRef.value = this
                            }
                        },
                        update = { webView ->
                            webView.settings.textZoom = textZoomPct
                            webView.settings.blockNetworkLoads = isInlineHtml
                            CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)
                            val tagKey = "${cur.id}:$isDark:$reloadNonce:${cur.updatedAtMs}:$isInlineHtml"
                            if (webView.tag != tagKey) {
                                webView.tag = tagKey
                                if (isInlineHtml) {
                                    val sandboxedHtml = wrapCanvasSandboxedHtml(cur.html, isDark)
                                    webView.loadDataWithBaseURL(
                                        CANVAS_SANDBOX_BASE_URL,
                                        sandboxedHtml,
                                        "text/html",
                                        "utf-8",
                                        null
                                    )
                                } else if (!themedAppUrl.isNullOrBlank()) {
                                    val headers = buildCanvasLoadHeaders(themedAppUrl, effectiveGateway, authToken)
                                    if (headers.isNotEmpty()) {
                                        webView.loadUrl(themedAppUrl, headers)
                                    } else {
                                        webView.loadUrl(themedAppUrl)
                                    }
                                }
                            }
                        },
                        onRelease = { wv ->
                            if (webViewRef.value === wv) {
                                webViewRef.value = null
                            }
                            wv.stopLoading()
                            wv.destroy()
                        }
                    )
                }
            }
        }
    }
}
