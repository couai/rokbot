package dev.rokbot.app.ui.settings

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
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
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.BuildConfig
import dev.rokbot.app.data.remote.*
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.InsetDivider
import dev.rokbot.app.ui.components.InsetGroup
import dev.rokbot.app.ui.components.SectionLabel
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
fun DiagnosticsSubpage(
    repository: ChatRepository,
    onBack: () -> Unit,
    onOpenPairing: () -> Unit = {}
) {
    val homeState by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    var report by remember { mutableStateOf<MobileNetworkDiagnosticsReport?>(null) }
    var diagRunning by remember { mutableStateOf(false) }
    var speedtest by remember { mutableStateOf<SpeedtestReport?>(null) }
    var speedRunning by remember { mutableStateOf(false) }
    var preferTailcat by remember {
        mutableStateOf(runCatching { Storage.isPreferTailcat(context) }.getOrDefault(false))
    }
    var hasDirectFallback by remember {
        mutableStateOf(runCatching { Storage.getDirectFallbackUrl(context).isNotBlank() }.getOrDefault(false))
    }

    val pageBg = if (colors.isDark) colors.bgPaper else colors.bgSidebar

    suspend fun collectTailcatSnapshot(): TailcatDiagnosticSnapshot? = withContext(Dispatchers.IO) {
        val enabled = Storage.isTailcatEnabled(context)
        if (!enabled) return@withContext null
        val link = Storage.getTailcatLink(context)
        val statusJson = runCatching { TailcatManager.get().getLiveStatusJson(context) }.getOrNull()
        val path = runCatching { TailcatManager.get().getTransportPath(context) }.getOrDefault("unknown")
        val tcState = statusJson?.optString("state")?.takeIf { it.isNotBlank() } ?: "disconnected"
        val listening = statusJson?.optBoolean("listening", false) ?: false
        val tcErr = statusJson?.optString("error")?.takeIf { it.isNotBlank() }
        TailcatDiagnosticSnapshot(
            enabled = true,
            state = tcState,
            listening = listening,
            path = path,
            error = tcErr,
            relayHint = extractTailcatRelayHint(link)
        )
    }

    suspend fun resolveFallbackDirectUrl(): String? = withContext(Dispatchers.IO) {
        val direct = Storage.getDirectFallbackUrl(context).trim().takeIf {
            it.startsWith("http://", ignoreCase = true) || it.startsWith("https://", ignoreCase = true)
        }
        if (direct != null) return@withContext direct
        val reported = Storage.getReportedGatewayUrl(context)?.trim()?.takeIf {
            it.startsWith("http://", ignoreCase = true) || it.startsWith("https://", ignoreCase = true)
        }
        val saved = Storage.getGatewayUrl(context)?.trim()?.takeIf {
            it.startsWith("http://", ignoreCase = true) || it.startsWith("https://", ignoreCase = true)
        }
        reported ?: saved
    }

    suspend fun resolveDiagnosticsTargetForUi(
        preferTailcatRoute: Boolean,
        tailcatEnabled: Boolean,
        fallbackDirect: String?,
        allowFallbackOnTailcatUnreachable: Boolean
    ): Pair<String?, String> = withContext(Dispatchers.IO) {
        val tm = TailcatManager.get()
        if (!preferTailcatRoute && !fallbackDirect.isNullOrBlank()) {
            // Probe the user's preferred Public HTTPS URL directly without tearing down
            // any active failover tunnel until Public HTTPS is verified healthy.
            return@withContext resolveDiagnosticsTarget(
                preferTailcatRoute = false,
                tailcatEnabled = tailcatEnabled,
                fallbackDirect = fallbackDirect,
                resolvedGatewayUrl = fallbackDirect,
                liveRouteDescriptor = "direct",
                homeRouteLabel = homeState.routeLabel,
                isTailcatFallbackActive = false,
                recoveredTailcatUrl = null,
                allowFallbackOnTailcatUnreachable = allowFallbackOnTailcatUnreachable
            )
        }
        val wasFallbackActive = tm.isFallbackActive()
        var recoveredUrl: String? = null
        var resolvedGatewayUrl: String? = null
        if (tailcatEnabled && preferTailcatRoute && wasFallbackActive) {
            val probe = runCatching { tm.probeAndRecover(context, 4_000, false) }.getOrNull()
            if (probe != null && probe.reachable && probe.localUrl.isNotBlank()) {
                repository.api.invalidateGatewayCache()
                recoveredUrl = probe.localUrl
            }
        } else {
            resolvedGatewayUrl = runCatching { repository.api.resolveGatewayUrl(forceRefresh = true) }.getOrNull()
        }
        val desc = runCatching { tm.getRouteDescriptor(context) }.getOrDefault("direct")
        resolveDiagnosticsTarget(
            preferTailcatRoute = preferTailcatRoute,
            tailcatEnabled = tailcatEnabled,
            fallbackDirect = fallbackDirect,
            resolvedGatewayUrl = resolvedGatewayUrl,
            liveRouteDescriptor = desc,
            homeRouteLabel = homeState.routeLabel,
            isTailcatFallbackActive = wasFallbackActive,
            recoveredTailcatUrl = recoveredUrl,
            allowFallbackOnTailcatUnreachable = allowFallbackOnTailcatUnreachable
        )
    }

    suspend fun retireFailoverTunnelIfDirectVerified(
        preferTailcatRoute: Boolean,
        probedUrl: String?,
        probeSucceeded: Boolean
    ) {
        if (preferTailcatRoute || !probeSucceeded || probedUrl.isNullOrBlank() || isLoopbackUrl(probedUrl)) return
        val retired = withContext(Dispatchers.IO) {
            val tm = TailcatManager.get()
            val hadFailover = tm.isDirectFallbackUnhealthy() || tm.hasActiveTunnel()
            tm.clearDirectFallbackUnhealthy()
            val stopped = tm.stopFailoverTunnelIfDirectPreferred(context)
            if (hadFailover || stopped) {
                repository.api.invalidateGatewayCache()
            }
            stopped
        }
        if (retired) {
            repository.eventStream.triggerReconnect(forceRefresh = true)
        }
    }

    fun runDiagnostics() {
        if (diagRunning) return
        diagRunning = true
        scope.launch {
            val tailcatEnabled = withContext(Dispatchers.IO) { Storage.isTailcatEnabled(context) }
            val fallbackDirect = resolveFallbackDirectUrl()
            hasDirectFallback = !fallbackDirect.isNullOrBlank()
            val currentPreferTailcat = withContext(Dispatchers.IO) {
                TailcatManager.shouldUseTailcatRoute(
                    tailcatEnabled,
                    Storage.isPreferTailcat(context),
                    fallbackDirect.orEmpty()
                )
            }
            preferTailcat = currentPreferTailcat
            val (effectiveUrl, routeHint) = resolveDiagnosticsTargetForUi(
                preferTailcatRoute = currentPreferTailcat,
                tailcatEnabled = tailcatEnabled,
                fallbackDirect = fallbackDirect,
                allowFallbackOnTailcatUnreachable = false
            )
            var tailcatSnap = collectTailcatSnapshot()
            val gatewayUrl = withContext(Dispatchers.IO) {
                val raw = if (tailcatSnap?.enabled == true) {
                    fallbackDirect?.takeIf { it.isNotBlank() }
                        ?: Storage.getReportedGatewayUrl(context)?.takeIf { it.isNotBlank() }
                        ?: "tailcat:// (${tailcatSnap?.relayHint ?: "relay"})"
                } else {
                    Storage.getGatewayUrl(context)
                }
                raw?.takeIf { it.isNotBlank() }
            }
            val token = withContext(Dispatchers.IO) { Storage.getToken(context) }
            val result = MobileNetworkDiagnosticsRunner.runFourCategoryDiagnostics(
                baseClient = repository.api.okHttpClient,
                effectiveUrl = effectiveUrl,
                gatewayUrl = gatewayUrl,
                fallbackDirectUrl = fallbackDirect,
                token = token,
                routeLabel = routeHint,
                liveSseState = homeState.connectionState,
                lastEventId = repository.eventStream.currentLastEventId(),
                tailcat = tailcatSnap
            )
            retireFailoverTunnelIfDirectVerified(
                preferTailcatRoute = currentPreferTailcat,
                probedUrl = result.effectiveUrl,
                probeSucceeded = result.api.ok
            )
            tailcatSnap = collectTailcatSnapshot()
            report = result.copy(tailcat = tailcatSnap)
            diagRunning = false
            if (result.ok) haptics.confirm() else haptics.reject()
        }
    }

    fun switchPreferTailcat(prefer: Boolean) {
        if (diagRunning) return
        scope.launch {
            withContext(Dispatchers.IO) {
                Storage.setPreferTailcat(context, prefer)
                val tm = TailcatManager.get()
                if (prefer) {
                    tm.resetRecoveryBackoff()
                    tm.clearFallback()
                } else {
                    tm.clear()
                }
                repository.api.invalidateGatewayCache()
            }
            preferTailcat = prefer
            haptics.confirm()
            Toast.makeText(
                context,
                if (prefer) {
                    if (isZh) "已切换为 Tailcat 优先" else "Switched to Tailcat preferred"
                } else {
                    if (isZh) "已切换为公网 HTTPS 地址" else "Switched to public HTTPS URL"
                },
                Toast.LENGTH_SHORT
            ).show()
            repository.reconnectAndAwait()
            runDiagnostics()
        }
    }

    fun runSpeedtest() {
        if (speedRunning) return
        speedRunning = true
        scope.launch {
            val tailcatEnabled = withContext(Dispatchers.IO) { Storage.isTailcatEnabled(context) }
            val fallbackDirect = resolveFallbackDirectUrl()
            hasDirectFallback = !fallbackDirect.isNullOrBlank()
            val currentPreferTailcat = withContext(Dispatchers.IO) {
                TailcatManager.shouldUseTailcatRoute(
                    tailcatEnabled,
                    Storage.isPreferTailcat(context),
                    fallbackDirect.orEmpty()
                )
            }
            preferTailcat = currentPreferTailcat
            val (effectiveUrl, routeHint) = resolveDiagnosticsTargetForUi(
                preferTailcatRoute = currentPreferTailcat,
                tailcatEnabled = tailcatEnabled,
                fallbackDirect = fallbackDirect,
                allowFallbackOnTailcatUnreachable = true
            )
            val tailcatSnap = collectTailcatSnapshot()
            val token = withContext(Dispatchers.IO) { Storage.getToken(context) }
            val res = MobileNetworkDiagnosticsRunner.runSpeedtest(
                baseClient = repository.api.okHttpClient,
                effectiveUrl = effectiveUrl,
                token = token,
                routeLabel = routeHint,
                tailcat = tailcatSnap
            )
            retireFailoverTunnelIfDirectVerified(
                preferTailcatRoute = currentPreferTailcat,
                probedUrl = effectiveUrl,
                probeSucceeded = res.ok
            )
            speedtest = res
            speedRunning = false
            if (res.ok) haptics.confirm() else {
                haptics.reject()
                Toast.makeText(
                    context,
                    if (isZh) "测速失败：${res.error ?: "不可达"}" else "Speedtest failed: ${res.error ?: "unreachable"}",
                    Toast.LENGTH_SHORT
                ).show()
            }
        }
    }

    fun copyReport() {
        val current = report ?: return
        val text = MobileNetworkDiagnosticsRunner.formatReportText(
            report = current,
            speedtest = speedtest,
            appVersion = BuildConfig.VERSION_NAME,
            isZh = isZh
        )
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText("RokBot diagnostics", text))
        haptics.confirm()
        Toast.makeText(context, if (isZh) "已复制诊断报告" else "Diagnostics report copied", Toast.LENGTH_SHORT).show()
    }

    LaunchedEffect(Unit) {
        runDiagnostics()
    }

    Scaffold(containerColor = pageBg) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Spacer(Modifier.height(56.dp))

                // 1. Connection Overview Card
                val tailcatEnabled = remember { runCatching { Storage.isTailcatEnabled(context) }.getOrDefault(false) }
                val savedHostLabel = report?.gatewayUrl
                    ?: remember {
                        runCatching {
                            if (tailcatEnabled) {
                                Storage.getReportedGatewayUrl(context)?.takeIf { it.isNotBlank() }
                                    ?: "tailcat:// (${extractTailcatRelayHint(Storage.getTailcatLink(context)) ?: "relay"})"
                            } else {
                                Storage.getGatewayUrl(context)
                            }
                        }.getOrNull().orEmpty().ifBlank { "—" }
                    }

                InsetGroup {
                    DiagKvRow(
                        label = tr("Host 地址", "Host"),
                        value = savedHostLabel,
                        monospace = false
                    )
                    InsetDivider()
                    DiagKvRow(
                        label = tr("连接路由", "Route"),
                        value = report?.routeLabel
                            ?: if (tailcatEnabled && preferTailcat) {
                                "tailcat"
                            } else {
                                homeState.routeLabel?.takeUnless { !preferTailcat && it.startsWith("tailcat") } ?: "direct"
                            }
                    )
                    InsetDivider()
                    DiagKvRow(
                        label = tr("实时事件流", "SSE Stream"),
                        value = homeState.connectionState.name
                    )
                    InsetDivider()
                    DiagKvRow(
                        label = "Last-Event-ID",
                        value = repository.eventStream.currentLastEventId() ?: "—"
                    )
                    InsetDivider()
                    DiagKvRow(
                        label = tr("客户端 / Host 版本", "App / Host"),
                        value = "v${BuildConfig.VERSION_NAME} / ${report?.hostVersion ?: "—"}"
                    )
                    report?.tailcat?.let { tc ->
                        InsetDivider()
                        DiagKvRow(
                            label = "Tailcat",
                            value = when {
                                report?.probedViaTailcat == true ->
                                    "${tc.state} · ${tc.path}" +
                                        (if (tc.listening) " (listening)" else "") +
                                        (if (!preferTailcat && hasDirectFallback) tr("（临时故障转移）", " (failover)") else "")
                                !preferTailcat && hasDirectFallback ->
                                    tr("已暂停（当前优先公网 HTTPS）", "Paused (preferring public HTTPS)")
                                else ->
                                    "${tc.state} · ${tc.path}" + if (tc.listening) " (listening)" else ""
                            }
                        )
                        if (!tc.relayHint.isNullOrBlank()) {
                            InsetDivider()
                            DiagKvRow(
                                label = tr("Tailcat 中继", "Tailcat Relay"),
                                value = tc.relayHint
                            )
                        }
                        if (!tc.error.isNullOrBlank()) {
                            InsetDivider()
                            Text(
                                text = redactDiagnosticsText(tc.error),
                                color = colors.danger,
                                fontSize = 12.sp,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp)
                            )
                        }
                        if (hasDirectFallback) {
                            InsetDivider()
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 6.dp),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(
                                    text = tr("连接策略", "Route Preference"),
                                    color = colors.textSecondary,
                                    fontSize = 13.5.sp
                                )
                                TextButton(
                                    onClick = {
                                        haptics.tick()
                                        switchPreferTailcat(!preferTailcat)
                                    },
                                    enabled = !diagRunning
                                ) {
                                    Text(
                                        text = if (preferTailcat) {
                                            tr("切换公网 HTTPS", "Use Public HTTPS")
                                        } else {
                                            tr("切回 Tailcat 优先", "Prefer Tailcat")
                                        },
                                        color = colors.blueAccent,
                                        fontWeight = FontWeight.SemiBold,
                                        fontSize = 13.sp
                                    )
                                }
                            }
                        }
                    }
                }

                // 2. Action Buttons
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Button(
                        onClick = {
                            haptics.tick()
                            runDiagnostics()
                        },
                        enabled = !diagRunning,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.accent,
                            contentColor = colors.accentText
                        ),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                        modifier = Modifier.weight(1f)
                    ) {
                        if (diagRunning) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(14.dp),
                                strokeWidth = 2.dp,
                                color = colors.accentText
                            )
                            Spacer(Modifier.width(6.dp))
                        } else {
                            Icon(Icons.Rounded.Bolt, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(4.dp))
                        }
                        Text(
                            text = if (diagRunning) tr("诊断中…", "Running…") else tr("四维网络诊断", "Run Diagnostics"),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1
                        )
                    }
                    OutlinedButton(
                        onClick = {
                            haptics.tick()
                            runSpeedtest()
                        },
                        enabled = !speedRunning,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        border = BorderStroke(1.dp, colors.border),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                        modifier = Modifier.weight(1f)
                    ) {
                        if (speedRunning) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(14.dp),
                                strokeWidth = 2.dp,
                                color = colors.textPrimary
                            )
                            Spacer(Modifier.width(6.dp))
                        } else {
                            Icon(Icons.Rounded.Speed, contentDescription = null, modifier = Modifier.size(16.dp), tint = colors.textPrimary)
                            Spacer(Modifier.width(4.dp))
                        }
                        Text(
                            text = if (speedRunning) tr("测速中…", "Testing…") else tr("延迟与测速", "Speedtest"),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                            maxLines = 1
                        )
                    }
                }

                if (report != null) {
                    OutlinedButton(
                        onClick = ::copyReport,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        border = BorderStroke(1.dp, colors.border),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(15.dp), tint = colors.textPrimary)
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = tr("复制诊断报告（已脱敏）", "Copy Redacted Report"),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary
                        )
                    }
                }

                // 3. Recovery Hint Banner (when API probe fails)
                report?.takeIf { !it.api.ok }?.let { rep ->
                    val fb = rep.fallbackDirectProbe
                    val hintBg = if (colors.isDark) Color(0xFF2A1919) else Color(0xFFFFF5F5)
                    val hintBorder = if (colors.isDark) Color(0xFF6B2D2D) else Color(0xFFF0B4B4)
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = hintBg,
                        border = BorderStroke(1.dp, hintBorder),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Icon(
                                    imageVector = Icons.Rounded.WarningAmber,
                                    contentDescription = null,
                                    tint = colors.danger,
                                    modifier = Modifier.size(18.dp)
                                )
                                Spacer(Modifier.width(8.dp))
                                Text(
                                    text = tr("连接排查建议", "Troubleshooting Hint"),
                                    color = colors.textPrimary,
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                            }
                            val hintText = when {
                                fb != null && fb.ok -> {
                                    val relayPart = rep.tailcat?.relayHint?.let {
                                        tr("中继 $it ", "relay $it ")
                                    }.orEmpty()
                                    tr(
                                        "Tailcat 隧道当前不可达，但公网地址 ${fb.url} 可正常连通（${fb.latencyMs} ms）。建议先切换为公网 HTTPS 地址，或检查 ${relayPart}与 Host 端 Tailcat 节点。",
                                        "Tailcat tunnel is unreachable, but direct URL ${fb.url} responded (${fb.latencyMs} ms). Switch to the public HTTPS URL, or check ${relayPart}and the Host Tailcat node."
                                    )
                                }
                                rep.api.status == 401 || rep.api.status == 403 -> tr(
                                    "服务器可达，但设备登录凭证已失效（HTTP ${rep.api.status}）。请重新登录配对。",
                                    "Host is reachable, but this device session was rejected (HTTP ${rep.api.status}). Please sign in again."
                                )
                                rep.tailcat?.enabled == true && (!preferTailcat || (rep.effectiveUrl != null && !rep.probedViaTailcat)) -> tr(
                                    "当前公网地址 ${rep.effectiveUrl ?: rep.gatewayUrl.orEmpty()} 访问失败。请检查网络、Host 公网入口或反向代理状态。",
                                    "Public URL ${rep.effectiveUrl ?: rep.gatewayUrl.orEmpty()} failed to respond. Check device network, Host status, or reverse proxy."
                                )
                                rep.tailcat?.enabled == true -> tr(
                                    "Tailcat 隧道无法连接 Host。请确认 Host 端 Tailcat 节点和中继服务器${rep.tailcat.relayHint?.let { " ($it)" }.orEmpty()}均在线${if (hasDirectFallback) "，建议先切换公网 HTTPS 地址。" else "，或尝试切换公网 HTTPS 地址。"}",
                                    "Tailcat could not reach the Host. Ensure the Host Tailcat node and relay${rep.tailcat.relayHint?.let { " ($it)" }.orEmpty()} are online${if (hasDirectFallback) ", or switch to the public HTTPS URL below." else ", or switch to a public HTTPS URL."}"
                                )
                                else -> tr(
                                    "当前无法访问 Host。请检查本机网络、Host 是否运行，以及代理或防火墙设置。",
                                    "Unable to reach Host. Check device network, Host status, proxy, or firewall settings."
                                )
                            }
                            Text(
                                text = hintText,
                                color = colors.textSecondary,
                                fontSize = 12.5.sp,
                                lineHeight = 18.sp
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                if (rep.tailcat?.enabled == true && hasDirectFallback && preferTailcat) {
                                    TextButton(onClick = {
                                        haptics.tick()
                                        switchPreferTailcat(false)
                                    }) {
                                        Text(tr("切换公网 HTTPS", "Use Public HTTPS"), color = colors.blueAccent, fontWeight = FontWeight.SemiBold)
                                    }
                                }
                                TextButton(onClick = {
                                    haptics.tick()
                                    repository.reconnectNow()
                                }) {
                                    Text(tr("重试连接", "Retry"), color = colors.danger, fontWeight = FontWeight.SemiBold)
                                }
                                TextButton(onClick = onOpenPairing) {
                                    Text(tr("切换 / 重配连接", "Switch / Reconfigure"), color = colors.blueAccent, fontWeight = FontWeight.SemiBold)
                                }
                            }
                        }
                    }
                }

                // 4. 4-Category Diagnostic Report
                report?.let { rep ->
                    SectionLabel(tr("四维网络诊断结果", "4-Category Diagnostics"))
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        DiagCategoryCard("API", rep.api)
                        DiagCategoryCard("SSE", rep.sse)
                        DiagCategoryCard("Voice WS", rep.voiceWs)
                        DiagCategoryCard(
                            "Latency",
                            DiagnosticCategoryResult(
                                ok = rep.latency.ok,
                                status = null,
                                latencyMs = rep.latency.latencyMs,
                                detail = rep.latency.detail
                            )
                        )
                    }
                }

                // 5. Speedtest Results
                speedtest?.let { st ->
                    SectionLabel(
                        tr("测速结果", "Speedtest") + (st.route?.takeIf { it.isNotBlank() }?.let { " · $it" }.orEmpty())
                    )
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = colors.bgCard,
                        border = BorderStroke(1.dp, colors.border),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        if (st.ok) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(12.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                SpeedtestTile(tr("延迟", "Ping"), "${st.rttMs} ms", Modifier.weight(1f))
                                SpeedtestTile(
                                    tr("下载", "Download"),
                                    st.downloadMbps?.let { "$it Mbps" } ?: "—",
                                    Modifier.weight(1f)
                                )
                                SpeedtestTile(
                                    tr("上传", "Upload"),
                                    st.uploadMbps?.let { "$it Mbps" } ?: "—",
                                    Modifier.weight(1f)
                                )
                            }
                        } else {
                            Text(
                                text = tr("测速失败：${st.error ?: "不可达"}", "Speedtest failed: ${st.error ?: "unreachable"}"),
                                color = colors.danger,
                                fontSize = 13.sp,
                                modifier = Modifier.padding(14.dp)
                            )
                        }
                    }
                }

                Spacer(Modifier.height(32.dp))
            }

            // Pinned frosted top header bar
            Box(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .fillMaxWidth()
                    .background(
                        Brush.verticalGradient(
                            colors = listOf(pageBg, pageBg.copy(alpha = 0.92f), Color.Transparent)
                        )
                    )
                    .padding(horizontal = 16.dp, vertical = 10.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    CircleIconButton(
                        icon = Icons.AutoMirrored.Rounded.ArrowBack,
                        contentDescription = tr("返回", "Back"),
                        onClick = onBack
                    )
                    Spacer(Modifier.width(12.dp))
                    Text(
                        text = tr("运行诊断", "Run Diagnostics"),
                        color = colors.textPrimary,
                        fontSize = 19.sp,
                        fontWeight = FontWeight.Bold
                    )
                }
            }
        }
    }
}

@Composable
private fun DiagKvRow(
    label: String,
    value: String,
    monospace: Boolean = true
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 12.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            text = label,
            color = colors.textSecondary,
            fontSize = 13.5.sp,
            modifier = Modifier.padding(end = 12.dp)
        )
        Text(
            text = value,
            color = colors.textPrimary,
            fontSize = if (monospace) 12.5.sp else 13.sp,
            fontFamily = if (monospace) FontFamily.Monospace else FontFamily.Default,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}

@Composable
private fun DiagCategoryCard(
    label: String,
    result: DiagnosticCategoryResult
) {
    val colors = RokBotPalette
    val statusColor = if (result.ok) colors.success else colors.danger
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = colors.bgCard,
        border = BorderStroke(1.dp, colors.border),
        modifier = Modifier.fillMaxWidth()
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = label,
                    color = colors.textPrimary,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold
                )
                Surface(
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = statusColor.copy(alpha = 0.14f)
                ) {
                    Text(
                        text = "${if (result.ok) "OK" else "FAIL"} · ${result.latencyMs}ms",
                        color = statusColor,
                        fontSize = 11.5.sp,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp)
                    )
                }
            }
            Text(
                text = redactDiagnosticsText(result.detail),
                color = colors.textSecondary,
                fontSize = 12.5.sp,
                lineHeight = 17.sp
            )
        }
    }
}

@Composable
private fun SpeedtestTile(
    label: String,
    value: String,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = colors.bgSurface2,
        modifier = modifier
    ) {
        Column(
            modifier = Modifier.padding(vertical = 10.dp, horizontal = 6.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Text(
                text = label,
                color = colors.textMuted,
                fontSize = 11.sp
            )
            Spacer(Modifier.height(3.dp))
            Text(
                text = value,
                color = colors.textPrimary,
                fontSize = 13.5.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1
            )
        }
    }
}
