package dev.rokbot.app.ui.settings

import android.view.HapticFeedbackConstants
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.InsetDivider
import dev.rokbot.app.ui.components.InsetGroup
import dev.rokbot.app.ui.components.RokBotSegmentedTabs
import dev.rokbot.app.ui.components.SectionLabel
import dev.rokbot.app.ui.components.holdBackSwipeWhileDragging
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import java.net.URLEncoder
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.roundToInt

internal data class UsageSeries(
    val key: String,
    val label: String,
    val totalTokens: Long,
    val totalCostUsd: Double,
    val totalRequests: Long
)

internal data class UsageBucket(
    val label: String,
    val totalTokens: Long,
    val totalCostUsd: Double,
    val totalRequests: Long,
    val byModel: Map<String, Long>,
    val byKind: Map<String, Long>
)

internal data class UsageAgentRow(
    val agentId: String,
    val agentName: String,
    val tokens: Long,
    val costUsd: Double,
    val requests: Long
)

internal data class UsageRoleBreakdown(
    val role: String,
    val labelZh: String,
    val labelEn: String,
    val share: Double,
    val total: Long,
    val cacheHitRate: Double?,
    val avgDurationMs: Double?
)

internal data class UsageReportState(
    val tokens: Long = 0L,
    val inputTokens: Long = 0L,
    val outputTokens: Long = 0L,
    val costUsd: Double = 0.0,
    val requests: Long = 0L,
    val prevTokens: Long? = null,
    val prevCostUsd: Double? = null,
    val prevRequests: Long? = null,
    val scopeUsed: String = "self",
    val canViewAllUsers: Boolean = false,
    val usedLegacyFallback: Boolean = false,
    val models: List<UsageSeries> = emptyList(),
    val kinds: List<UsageSeries> = emptyList(),
    val roleBreakdown: List<UsageRoleBreakdown> = emptyList(),
    val buckets: List<UsageBucket> = emptyList(),
    val agents: List<UsageAgentRow> = emptyList()
)

private val UsageChartLightColors = listOf(
    Color(0xFF0A84FF),
    Color(0xFF34C759),
    Color(0xFFFF9500),
    Color(0xFFAF52DE),
    Color(0xFFFF3B30),
    Color(0xFF5AC8FA)
)

private val UsageChartDarkColors = listOf(
    Color(0xFF4DA3FF),
    Color(0xFF4CD964),
    Color(0xFFFFB340),
    Color(0xFFC77DFF),
    Color(0xFFFF6961),
    Color(0xFF64D2FF)
)

@Composable
fun UsageScreen(
    repository: ChatRepository,
    initialAgentId: String? = null,
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val view = LocalView.current
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()
    val accountRole = remember(context) {
        Storage.getAccountRole(context).orEmpty()
    }
    val isMember = accountRole.equals("member", ignoreCase = true)

    var range by remember { mutableStateOf("today") }
    var scopeMode by remember { mutableStateOf("self") }
    var chartMode by remember { mutableStateOf("model") } // model | kind | requests
    var loading by remember { mutableStateOf(true) }
    var exporting by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var report by remember { mutableStateOf<UsageReportState?>(null) }
    var selectedBucketIndex by remember { mutableStateOf<Int?>(null) }

    fun buildQuery(formatCsv: Boolean): String {
        val tz = java.util.TimeZone.getDefault().id
        val sb = StringBuilder("/local/usage/report?range=").append(URLEncoder.encode(range, "UTF-8"))
        sb.append("&timeZone=").append(URLEncoder.encode(tz, "UTF-8"))
        val effectiveScope = if (isMember) "self" else scopeMode
        sb.append("&scope=").append(URLEncoder.encode(effectiveScope, "UTF-8"))
        if (!initialAgentId.isNullOrBlank()) {
            sb.append("&agent=").append(URLEncoder.encode(initialAgentId, "UTF-8"))
        }
        if (formatCsv) {
            sb.append("&export=csv")
        }
        return sb.toString()
    }

    suspend fun fetchUsage() {
        loading = true
        errorMessage = null
        selectedBucketIndex = null
        runCatching {
            try {
                val json = repository.api.getUsageReportJson(buildQuery(false))
                parseUsageReportJson(json, scopeMode, usedLegacyFallback = false)
            } catch (e: HostHttpException) {
                if (e.statusCode != 404) throw e
                val legacyPath = if (!initialAgentId.isNullOrBlank()) {
                    "/local/usage?range=${URLEncoder.encode(range, "UTF-8")}&agentId=${URLEncoder.encode(initialAgentId, "UTF-8")}"
                } else {
                    "/local/usage?range=${URLEncoder.encode(range, "UTF-8")}"
                }
                val legacy = repository.api.getUsageReportJson(legacyPath)
                parseUsageReportJson(legacy, scopeMode, usedLegacyFallback = true)
            }
        }.onSuccess { parsed ->
            report = parsed
        }.onFailure { err ->
            errorMessage = err.message ?: (if (isZh) "加载用量失败" else "Failed to load usage")
        }
        loading = false
    }

    val createCsvLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.CreateDocument("text/csv")
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            exporting = true
            runCatching {
                val csvText = try {
                    if (report?.usedLegacyFallback == true) {
                        buildLocalCsv(report)
                    } else {
                        repository.api.getUsageReportText(buildQuery(true))
                    }
                } catch (_: Throwable) {
                    buildLocalCsv(report)
                }
                withContext(Dispatchers.IO) {
                    context.contentResolver.openOutputStream(uri)?.use { out ->
                        out.write(csvText.toByteArray(Charsets.UTF_8))
                    }
                }
            }.onSuccess {
                haptics.confirm()
                Toast.makeText(context, if (isZh) "已导出 CSV" else "CSV exported", Toast.LENGTH_SHORT).show()
            }.onFailure { err ->
                Toast.makeText(
                    context,
                    err.message ?: (if (isZh) "导出失败" else "Export failed"),
                    Toast.LENGTH_SHORT
                ).show()
            }
            exporting = false
        }
    }

    LaunchedEffect(range, scopeMode, initialAgentId) {
        fetchUsage()
    }

    val pageBg = if (colors.isDark) colors.bgPaper else colors.bgSidebar
    Scaffold(containerColor = pageBg) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                CircleIconButton(
                    icon = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = tr("返回", "Back"),
                    onClick = onBack
                )
                Spacer(Modifier.width(12.dp))
                Text(
                    text = tr("用量统计", "Usage"),
                    color = colors.textPrimary,
                    fontSize = 19.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                CircleIconButton(
                    icon = Icons.Rounded.Download,
                    contentDescription = tr("导出 CSV", "Export CSV"),
                    onClick = {
                        if (!exporting && report != null) {
                            haptics.tick()
                            createCsvLauncher.launch("rokbot-usage-$range.csv")
                        }
                    }
                )
                Spacer(Modifier.width(8.dp))
                CircleIconButton(
                    icon = Icons.Rounded.Refresh,
                    contentDescription = tr("刷新", "Refresh"),
                    onClick = {
                        haptics.tick()
                        scope.launch { fetchUsage() }
                    }
                )
            }

            // Pinned period tabs directly beneath top bar while scrolling
            val ranges = listOf(
                "today" to tr("今天", "Today"),
                "7d" to tr("7天", "7d"),
                "30d" to tr("30天", "30d"),
                "all" to tr("全部", "All")
            )
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 10.dp)
            ) {
                RokBotSegmentedTabs(
                    items = ranges,
                    selectedIndex = ranges.indexOfFirst { it.first == range }.coerceAtLeast(0),
                    onSelect = { idx ->
                        haptics.tick()
                        range = ranges[idx].first
                    },
                    labelProvider = { it.second }
                )
            }
            HorizontalDivider(color = colors.borderSubtle, thickness = 0.5.dp)

            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 36.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                val canSwitchScope = !isMember && (report?.canViewAllUsers == true || accountRole.equals("admin", ignoreCase = true))
                if (canSwitchScope) {
                    item {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            val scopes = listOf(
                                "self" to tr("我的", "Mine"),
                                "all" to tr("全部用户", "All users")
                            )
                            scopes.forEach { (key, label) ->
                                val selected = scopeMode == key
                                Surface(
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = if (selected) colors.textPrimary else colors.bgPaper,
                                    border = BorderStroke(1.dp, if (selected) colors.textPrimary else colors.border),
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(RokBotRadius.pill))
                                        .clickable {
                                            if (scopeMode != key) {
                                                haptics.tick()
                                                scopeMode = key
                                            }
                                        }
                                ) {
                                    Text(
                                        text = label,
                                        color = if (selected) colors.bgPaper else colors.textSecondary,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                                    )
                                }
                            }
                        }
                    }
                }

                if (loading && report == null) {
                    item {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 48.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            CircularProgressIndicator(color = colors.accent, strokeWidth = 2.5.dp)
                        }
                    }
                } else if (errorMessage != null && report == null) {
                    item {
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.card),
                            color = colors.danger.copy(alpha = 0.1f),
                            border = BorderStroke(1.dp, colors.danger.copy(alpha = 0.25f)),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(
                                modifier = Modifier.padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                Text(
                                    text = errorMessage ?: tr("加载失败", "Failed to load"),
                                    color = colors.danger,
                                    fontSize = 13.sp
                                )
                                Button(
                                    onClick = { scope.launch { fetchUsage() } },
                                    colors = ButtonDefaults.buttonColors(containerColor = colors.danger)
                                ) {
                                    Text(tr("重试", "Retry"), color = Color.White)
                                }
                            }
                        }
                    }
                } else {
                    val data = report ?: UsageReportState()

                    // KPI cards
                    item {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            UsageKpiCard(
                                label = tr("Tokens", "Tokens"),
                                value = formatCompactCount(data.tokens, isZh),
                                deltaPct = computePctDelta(data.tokens.toDouble(), data.prevTokens?.toDouble()),
                                modifier = Modifier.weight(1f)
                            )
                            UsageKpiCard(
                                label = tr("费用", "Cost"),
                                value = formatUsd(data.costUsd),
                                deltaPct = computePctDelta(data.costUsd, data.prevCostUsd),
                                modifier = Modifier.weight(1f)
                            )
                            UsageKpiCard(
                                label = tr("请求数", "Requests"),
                                value = formatCompactCount(data.requests, isZh),
                                deltaPct = computePctDelta(data.requests.toDouble(), data.prevRequests?.toDouble()),
                                modifier = Modifier.weight(1f)
                            )
                        }
                    }

                    // Role-separated breakdown cards
                    if (data.roleBreakdown.isNotEmpty()) {
                        item {
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(
                                    text = tr("按执行角色拆分对比", "By Execution Role"),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = colors.textSecondary
                                )
                                data.roleBreakdown.chunked(2).forEach { pair ->
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                                    ) {
                                        pair.forEach { rb ->
                                            val hitText = rb.cacheHitRate?.let { "${Math.round(it * 100)}%" } ?: "—"
                                            UsageKpiCard(
                                                label = "${if (isZh) rb.labelZh else rb.labelEn} (${Math.round(rb.share * 100)}%)",
                                                value = "${formatCompactCount(rb.total, isZh)} · $hitText",
                                                deltaPct = null,
                                                modifier = Modifier.weight(1f)
                                            )
                                        }
                                        if (pair.size == 1) {
                                            Spacer(modifier = Modifier.weight(1f))
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Mode selector + interactive chart
                    item {
                        val modes = listOf(
                            "model" to tr("按模型", "By model"),
                            "kind" to tr("按类型", "By type"),
                            "requests" to tr("请求量", "Requests")
                        )
                        RokBotSegmentedTabs(
                            items = modes,
                            selectedIndex = modes.indexOfFirst { it.first == chartMode }.coerceAtLeast(0),
                            onSelect = { idx ->
                                haptics.tick()
                                chartMode = modes[idx].first
                                selectedBucketIndex = null
                            },
                            labelProvider = { it.second }
                        )
                    }

                    item {
                        InteractiveUsageChartCard(
                            data = data,
                            mode = chartMode,
                            selectedIndex = selectedBucketIndex,
                            onSelectIndex = { idx ->
                                if (idx != selectedBucketIndex) {
                                    selectedBucketIndex = idx
                                    if (idx != null) {
                                        view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                                    }
                                }
                            }
                        )
                    }

                    val activeBreakdown = when (chartMode) {
                        "kind" -> data.kinds
                        else -> data.models
                    }
                    if (activeBreakdown.isNotEmpty()) {
                        item {
                            SectionLabel(
                                if (chartMode == "kind") tr("分类明细", "Breakdown by type")
                                else tr("模型明细", "Breakdown by model")
                            )
                            Spacer(Modifier.height(6.dp))
                            val palette = if (colors.isDark) UsageChartDarkColors else UsageChartLightColors
                            val maxVal = max(1L, activeBreakdown.maxOf { it.totalTokens })
                            InsetGroup {
                                activeBreakdown.forEachIndexed { index, row ->
                                    val dotColor = palette[index % palette.size]
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 16.dp, vertical = 12.dp),
                                        verticalArrangement = Arrangement.spacedBy(6.dp)
                                    ) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            Box(
                                                modifier = Modifier
                                                    .size(9.dp)
                                                    .clip(CircleShape)
                                                    .background(dotColor)
                                            )
                                            Spacer(Modifier.width(8.dp))
                                            Text(
                                                text = if (chartMode == "kind") formatUsageKindLabel(row.key, isZh) else row.label,
                                                color = colors.textPrimary,
                                                fontSize = 14.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f)
                                            )
                                            Spacer(Modifier.width(8.dp))
                                            Text(
                                                text = "${formatCompactCount(row.totalTokens, isZh)} tok · ${formatUsd(row.totalCostUsd)}",
                                                color = colors.textSecondary,
                                                fontSize = 12.sp
                                            )
                                        }
                                        val frac = (row.totalTokens.toFloat() / maxVal.toFloat()).coerceIn(0.02f, 1f)
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .height(5.dp)
                                                .clip(RoundedCornerShape(3.dp))
                                                .background(colors.bgSurface2)
                                        ) {
                                            Box(
                                                modifier = Modifier
                                                    .fillMaxWidth(frac)
                                                    .fillMaxHeight()
                                                    .clip(RoundedCornerShape(3.dp))
                                                    .background(dotColor)
                                            )
                                        }
                                    }
                                    if (index < activeBreakdown.lastIndex) InsetDivider()
                                }
                            }
                        }
                    }

                    if (data.agents.isNotEmpty()) {
                        item {
                            SectionLabel(tr("按 Bot 统计", "By Bot"))
                            Spacer(Modifier.height(6.dp))
                            InsetGroup {
                                data.agents.forEachIndexed { index, bot ->
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 16.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = bot.agentName.ifBlank { bot.agentId },
                                                color = colors.textPrimary,
                                                fontSize = 14.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                            Text(
                                                text = "${formatCompactCount(bot.requests, isZh)} ${if (isZh) "次请求" else "requests"}",
                                                color = colors.textMuted,
                                                fontSize = 12.sp
                                            )
                                        }
                                        Column(horizontalAlignment = Alignment.End) {
                                            Text(
                                                text = formatCompactCount(bot.tokens, isZh),
                                                color = colors.textPrimary,
                                                fontSize = 14.sp,
                                                fontWeight = FontWeight.SemiBold
                                            )
                                            Text(
                                                text = formatUsd(bot.costUsd),
                                                color = colors.textSecondary,
                                                fontSize = 12.sp
                                            )
                                        }
                                    }
                                    if (index < data.agents.lastIndex) InsetDivider()
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun UsageKpiCard(
    label: String,
    value: String,
    deltaPct: Double?,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    Surface(
        shape = RoundedCornerShape(RokBotRadius.card),
        color = colors.bgPaper,
        border = BorderStroke(0.8.dp, colors.border),
        modifier = modifier
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            Text(
                text = label,
                color = colors.textMuted,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1
            )
            Text(
                text = value,
                color = colors.textPrimary,
                fontSize = 17.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
            if (deltaPct != null) {
                val up = deltaPct >= 0.0
                val sign = if (up) "+" else ""
                Text(
                    text = "$sign${deltaPct.roundToInt()}%",
                    color = if (up) colors.accent else colors.success,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold
                )
            }
        }
    }
}

@Composable
private fun InteractiveUsageChartCard(
    data: UsageReportState,
    mode: String,
    selectedIndex: Int?,
    onSelectIndex: (Int?) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val palette = if (colors.isDark) UsageChartDarkColors else UsageChartLightColors
    val buckets = data.buckets
    val seriesList = if (mode == "kind") data.kinds else data.models

    Surface(
        shape = RoundedCornerShape(RokBotRadius.card),
        color = colors.bgPaper,
        border = BorderStroke(0.8.dp, colors.border),
        modifier = Modifier.fillMaxWidth()
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            if (buckets.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(140.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = tr("当前时间范围暂无用量数据", "No usage activity in this range"),
                        color = colors.textMuted,
                        fontSize = 13.sp
                    )
                }
                return@Column
            }

            // Floating scrub tooltip
            val activeBucket = selectedIndex?.let { buckets.getOrNull(it) }
            if (activeBucket != null) {
                Surface(
                    shape = RoundedCornerShape(RokBotRadius.input),
                    color = colors.bgSidebar,
                    border = BorderStroke(0.8.dp, colors.accent.copy(alpha = 0.45f)),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = activeBucket.label,
                                color = colors.textPrimary,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                            Text(
                                text = if (mode == "requests") {
                                    "${activeBucket.totalRequests} ${tr("次请求", "requests")}"
                                } else {
                                    "${formatCompactCount(activeBucket.totalTokens, isZh)} tokens · ${formatUsd(activeBucket.totalCostUsd)}"
                                },
                                color = colors.textSecondary,
                                fontSize = 12.sp
                            )
                        }
                        Text(
                            text = tr("拖动切换", "Scrubbing"),
                            color = colors.accent,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium
                        )
                    }
                }
            } else {
                Text(
                    text = tr("按住并左右滑动图表查看每段明细", "Touch and scrub across bars for details"),
                    color = colors.textMuted,
                    fontSize = 11.sp
                )
            }

            val maxY = max(
                1.0,
                buckets.maxOf { b ->
                    if (mode == "requests") b.totalRequests.toDouble() else b.totalTokens.toDouble()
                }
            )
            val gridColor = colors.border.copy(alpha = 0.65f)
            val highlightBg = colors.accent.copy(alpha = 0.12f)
            val reqBarColor = palette.first()

            Canvas(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(176.dp)
                    .holdBackSwipeWhileDragging()
                    .pointerInput(buckets.size, mode) {
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false)
                            fun indexForX(x: Float): Int {
                                val w = size.width.toFloat().coerceAtLeast(1f)
                                val raw = ((x / w) * buckets.size).toInt()
                                return raw.coerceIn(0, buckets.lastIndex)
                            }
                            onSelectIndex(indexForX(down.position.x))
                            while (true) {
                                val event = awaitPointerEvent()
                                val change = event.changes.firstOrNull { it.id == down.id }
                                    ?: event.changes.firstOrNull()
                                    ?: break
                                if (!change.pressed) break
                                onSelectIndex(indexForX(change.position.x))
                                change.consume()
                            }
                        }
                    }
            ) {
                val w = size.width
                val h = size.height
                val topPad = 8.dp.toPx()
                val bottomPad = 6.dp.toPx()
                val usableH = (h - topPad - bottomPad).coerceAtLeast(1f)

                val dashEffect = PathEffect.dashPathEffect(floatArrayOf(6f, 6f), 0f)
                for (i in 0..2) {
                    val y = topPad + usableH * (i / 2f)
                    drawLine(
                        color = gridColor,
                        start = Offset(0f, y),
                        end = Offset(w, y),
                        strokeWidth = 1.dp.toPx(),
                        pathEffect = if (i < 2) dashEffect else null
                    )
                }

                val slotW = w / buckets.size.toFloat()
                val barW = (slotW * 0.62f).coerceIn(4.dp.toPx(), 26.dp.toPx())

                buckets.forEachIndexed { idx, bucket ->
                    val slotLeft = idx * slotW
                    val barLeft = slotLeft + (slotW - barW) / 2f
                    if (selectedIndex == idx) {
                        drawRoundRect(
                            color = highlightBg,
                            topLeft = Offset(slotLeft + 1.dp.toPx(), 0f),
                            size = Size((slotW - 2.dp.toPx()).coerceAtLeast(1f), h),
                            cornerRadius = CornerRadius(6.dp.toPx(), 6.dp.toPx())
                        )
                    }

                    if (mode == "requests") {
                        val frac = (bucket.totalRequests.toDouble() / maxY).toFloat().coerceIn(0f, 1f)
                        val barH = frac * usableH
                        if (barH > 0.5f) {
                            drawRoundRect(
                                color = reqBarColor,
                                topLeft = Offset(barLeft, topPad + usableH - barH),
                                size = Size(barW, barH),
                                cornerRadius = CornerRadius(4.dp.toPx(), 4.dp.toPx())
                            )
                        }
                    } else {
                        val map = if (mode == "kind") bucket.byKind else bucket.byModel
                        val keysToDraw = if (seriesList.isNotEmpty()) {
                            seriesList.map { it.key }
                        } else {
                            map.keys.toList()
                        }
                        var currentBottom = topPad + usableH
                        var drawnAny = false
                        keysToDraw.forEachIndexed { sIdx, key ->
                            val value = map[key] ?: 0L
                            if (value <= 0L) return@forEachIndexed
                            drawnAny = true
                            val segH = ((value.toDouble() / maxY).toFloat() * usableH).coerceAtLeast(2f)
                            val top = (currentBottom - segH).coerceAtLeast(topPad)
                            val actualH = (currentBottom - top).coerceAtLeast(1f)
                            drawRect(
                                color = palette[sIdx % palette.size],
                                topLeft = Offset(barLeft, top),
                                size = Size(barW, actualH)
                            )
                            currentBottom = top
                        }
                        if (!drawnAny && bucket.totalTokens > 0L) {
                            val barH = ((bucket.totalTokens.toDouble() / maxY).toFloat() * usableH).coerceAtLeast(2f)
                            drawRoundRect(
                                color = reqBarColor,
                                topLeft = Offset(barLeft, topPad + usableH - barH),
                                size = Size(barW, barH),
                                cornerRadius = CornerRadius(4.dp.toPx(), 4.dp.toPx())
                            )
                        }
                    }
                }
            }

            // Bucket start / mid / end labels
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = buckets.first().label,
                    color = colors.textMuted,
                    fontSize = 10.sp
                )
                if (buckets.size >= 3) {
                    Text(
                        text = buckets[buckets.size / 2].label,
                        color = colors.textMuted,
                        fontSize = 10.sp
                    )
                }
                if (buckets.size >= 2) {
                    Text(
                        text = buckets.last().label,
                        color = colors.textMuted,
                        fontSize = 10.sp
                    )
                }
            }
        }
    }
}

internal fun parseUsageReportJson(
    root: JsonObject,
    requestedScope: String,
    usedLegacyFallback: Boolean
): UsageReportState {
    val summaryObj = root["totals"]?.asObjOrNull()
        ?: root["summary"]?.asObjOrNull()
        ?: root
    val prevObj = root["previousTotals"]?.asObjOrNull()
        ?: root["previousSummary"]?.asObjOrNull()
        ?: root["previous"]?.asObjOrNull()
    val dimsObj = root["dimensions"]?.asObjOrNull()

    val tokens = summaryObj.longOf("totalTokens", "total", "tokens")
        ?: ((summaryObj.longOf("inputTokens", "input") ?: 0L) +
            (summaryObj.longOf("outputTokens", "output") ?: 0L))
    val inputTokens = summaryObj.longOf("inputTokens", "input") ?: 0L
    val outputTokens = summaryObj.longOf("outputTokens", "output") ?: 0L
    val costUsd = summaryObj.doubleOf("costUsd", "totalCostUsd", "cost") ?: 0.0
    val requests = summaryObj.longOf("requests", "requestCount", "count") ?: 0L

    val models = parseSeriesList(
        dimsObj?.get("model") ?: root["byModel"] ?: root["models"] ?: root["series"],
        defaultLabel = "model"
    )
    val kinds = parseSeriesList(
        dimsObj?.get("kind") ?: root["byKind"] ?: root["byType"] ?: root["categories"],
        defaultLabel = "chat"
    )
    val buckets = parseBucketList(root["buckets"] ?: root["daily"] ?: root["points"])
    val agents = parseAgentRows(dimsObj?.get("agent") ?: root["byAgent"] ?: root["agents"])
    val roleBreakdown = (root["roleBreakdown"] as? JsonArray)?.mapNotNull { el ->
        val obj = el.asObjOrNull() ?: return@mapNotNull null
        val role = obj.stringOf("role") ?: return@mapNotNull null
        UsageRoleBreakdown(
            role = role,
            labelZh = obj.stringOf("labelZh") ?: role,
            labelEn = obj.stringOf("labelEn") ?: role,
            share = obj.doubleOf("share") ?: 0.0,
            total = obj.longOf("total", "totalTokens") ?: 0L,
            cacheHitRate = obj.doubleOf("cacheHitRate"),
            avgDurationMs = obj.doubleOf("avgDurationMs")
        )
    } ?: emptyList()

    return UsageReportState(
        tokens = tokens,
        inputTokens = inputTokens,
        outputTokens = outputTokens,
        costUsd = costUsd,
        requests = requests,
        prevTokens = prevObj?.longOf("totalTokens", "total", "tokens"),
        prevCostUsd = prevObj?.doubleOf("costUsd", "totalCostUsd", "cost"),
        prevRequests = prevObj?.longOf("requests", "requestCount", "count"),
        scopeUsed = root["scope"]?.asStringOrNull() ?: requestedScope,
        canViewAllUsers = (root["canViewAllUsers"] as? JsonPrimitive)?.contentOrNull?.toBooleanStrictOrNull() ?: false,
        usedLegacyFallback = usedLegacyFallback,
        models = models,
        kinds = kinds,
        roleBreakdown = roleBreakdown,
        buckets = buckets,
        agents = agents
    )
}

private fun formatUsageKindLabel(key: String, isZh: Boolean): String = when (key.lowercase(Locale.ROOT)) {
    "chat", "message" -> if (isZh) "主线程对话" else "Main Chat"
    "voice", "voice-call", "voice_call" -> if (isZh) "语音" else "Voice"
    "subagent", "worker" -> if (isZh) "工作子线程" else "Worker"
    "decision", "classifier", "routing" -> if (isZh) "智能决策" else "Decision"
    "sidecar" -> if (isZh) "旁路快回复" else "Quick Sidecar"
    "suggestions", "suggestion" -> if (isZh) "输入建议" else "Suggestions"
    "compaction", "compact", "summary" -> if (isZh) "压缩摘要" else "Compaction"
    "automation", "routine", "cron" -> if (isZh) "定时任务" else "Routine"
    "proactive" -> if (isZh) "主动互动" else "Proactive"
    "memory" -> if (isZh) "记忆" else "Memory"
    "title" -> if (isZh) "标题" else "Title"
    "image" -> if (isZh) "图像" else "Image"
    "review" -> if (isZh) "自动审查" else "Auto Review"
    else -> key
}

private fun parseSeriesList(elem: JsonElement?, defaultLabel: String): List<UsageSeries> {
    if (elem == null) return emptyList()
    return when (elem) {
        is JsonArray -> elem.mapNotNull { item ->
            val obj = item.asObjOrNull() ?: return@mapNotNull null
            val key = obj.stringOf("key", "id", "model", "kind", "name") ?: defaultLabel
            val label = obj.stringOf("label", "name", "model", "kind", "key") ?: key
            UsageSeries(
                key = key,
                label = label,
                totalTokens = obj.longOf("totalTokens", "total", "tokens") ?: 0L,
                totalCostUsd = obj.doubleOf("costUsd", "totalCostUsd", "cost") ?: 0.0,
                totalRequests = obj.longOf("requests", "requestCount", "count") ?: 0L
            )
        }
        is JsonObject -> elem.entries.mapNotNull { (k, v) ->
            val obj = v.asObjOrNull()
            if (obj != null) {
                UsageSeries(
                    key = k,
                    label = obj.stringOf("label", "name") ?: k,
                    totalTokens = obj.longOf("totalTokens", "total", "tokens") ?: 0L,
                    totalCostUsd = obj.doubleOf("costUsd", "totalCostUsd", "cost") ?: 0.0,
                    totalRequests = obj.longOf("requests", "requestCount", "count") ?: 0L
                )
            } else {
                val prim = (v as? JsonPrimitive)?.longOrNull ?: return@mapNotNull null
                UsageSeries(k, k, prim, 0.0, 0L)
            }
        }
        else -> emptyList()
    }.sortedByDescending { it.totalTokens }
}

private fun parseBucketList(elem: JsonElement?): List<UsageBucket> {
    val arr = elem as? JsonArray ?: return emptyList()
    return arr.mapNotNull { item ->
        val obj = item.asObjOrNull() ?: return@mapNotNull null
        val label = obj.stringOf("label", "date", "start", "bucket", "day", "hour") ?: ""
        val byModel = parseCountMap(obj["byModel"] ?: obj["models"])
        val byKind = parseCountMap(obj["byKind"] ?: obj["kinds"] ?: obj["byType"])
        val totalTokens = obj.longOf("totalTokens", "total", "tokens")
            ?: (byModel.values.sum().takeIf { it > 0L } ?: 0L)
        UsageBucket(
            label = label,
            totalTokens = totalTokens,
            totalCostUsd = obj.doubleOf("costUsd", "totalCostUsd", "cost") ?: 0.0,
            totalRequests = obj.longOf("requests", "requestCount", "count") ?: 0L,
            byModel = byModel,
            byKind = byKind
        )
    }
}

private fun parseAgentRows(elem: JsonElement?): List<UsageAgentRow> {
    val arr = elem as? JsonArray ?: return emptyList()
    return arr.mapNotNull { item ->
        val obj = item.asObjOrNull() ?: return@mapNotNull null
        val id = obj.stringOf("agentId", "id", "key") ?: ""
        val name = obj.stringOf("agentName", "label", "name", "displayName", "key") ?: id
        UsageAgentRow(
            agentId = id,
            agentName = name,
            tokens = obj.longOf("totalTokens", "total", "tokens") ?: 0L,
            costUsd = obj.doubleOf("costUsd", "totalCostUsd", "cost") ?: 0.0,
            requests = obj.longOf("requests", "requestCount", "count") ?: 0L
        )
    }.sortedByDescending { it.tokens }
}

private fun parseCountMap(elem: JsonElement?): Map<String, Long> {
    if (elem is JsonArray) {
        val out = LinkedHashMap<String, Long>()
        for (item in elem) {
            val obj = item.asObjOrNull() ?: continue
            val key = obj.stringOf("model", "key", "kind", "label", "name") ?: continue
            val count = obj.longOf("totalTokens", "total", "tokens", "count") ?: 0L
            if (count > 0L) out[key] = count
        }
        return out
    }
    val obj = elem as? JsonObject ?: return emptyMap()
    val out = LinkedHashMap<String, Long>()
    for ((k, v) in obj.entries) {
        val count = when (v) {
            is JsonPrimitive -> v.longOrNull ?: 0L
            is JsonObject -> v.longOf("totalTokens", "total", "tokens", "count") ?: 0L
            else -> 0L
        }
        if (count > 0L) out[k] = count
    }
    return out
}

private fun buildLocalCsv(report: UsageReportState?): String {
    val sb = StringBuilder("bucket,tokens,cost_usd,requests\n")
    report?.buckets?.forEach { b ->
        sb.append('"').append(b.label.replace("\"", "\"\"")).append('"')
            .append(',').append(b.totalTokens)
            .append(',').append(String.format(Locale.US, "%.6f", b.totalCostUsd))
            .append(',').append(b.totalRequests)
            .append('\n')
    }
    return sb.toString()
}

private fun computePctDelta(current: Double, prev: Double?): Double? {
    if (prev == null || prev <= 0.0) return null
    val pct = ((current - prev) / prev) * 100.0
    if (abs(pct) < 0.5) return 0.0
    return pct
}

private fun formatCompactCount(v: Long, isZh: Boolean): String {
    val absV = abs(v)
    if (isZh) {
        return when {
            absV >= 100_000_000L -> {
                val raw = String.format(Locale.US, "%.2f", v / 100_000_000.0).trimEnd('0').trimEnd('.')
                "${raw}亿"
            }
            absV >= 10_000L -> {
                val raw = if (absV >= 1_000_000L) {
                    String.format(Locale.US, "%.0f", v / 10_000.0)
                } else {
                    String.format(Locale.US, "%.1f", v / 10_000.0).removeSuffix(".0")
                }
                "${raw}万"
            }
            else -> v.toString()
        }
    }
    return when {
        absV >= 1_000_000_000L -> {
            val raw = String.format(Locale.US, "%.2f", v / 1_000_000_000.0).trimEnd('0').trimEnd('.')
            "${raw}B"
        }
        absV >= 1_000_000L -> {
            val raw = String.format(Locale.US, "%.1f", v / 1_000_000.0).removeSuffix(".0")
            "${raw}M"
        }
        absV >= 1_000L -> {
            val raw = String.format(Locale.US, "%.1f", v / 1_000.0).removeSuffix(".0")
            "${raw}K"
        }
        else -> v.toString()
    }
}

private fun formatUsd(v: Double): String = when {
    v <= 0.0 -> "$0.00"
    v < 0.01 -> String.format(Locale.US, "$%.4f", v)
    else -> String.format(Locale.US, "$%.2f", v)
}

private fun JsonElement.asObjOrNull(): JsonObject? = runCatching { jsonObject }.getOrNull()
private fun JsonElement.asStringOrNull(): String? = (this as? JsonPrimitive)?.contentOrNull

private fun JsonObject.stringOf(vararg keys: String): String? {
    for (k in keys) {
        val v = (this[k] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
        if (v != null) return v
    }
    return null
}

private fun JsonObject.longOf(vararg keys: String): Long? {
    for (k in keys) {
        val v = (this[k] as? JsonPrimitive)?.longOrNull
        if (v != null) return v
    }
    return null
}

private fun JsonObject.doubleOf(vararg keys: String): Double? {
    for (k in keys) {
        val v = (this[k] as? JsonPrimitive)?.doubleOrNull
        if (v != null) return v
    }
    return null
}
