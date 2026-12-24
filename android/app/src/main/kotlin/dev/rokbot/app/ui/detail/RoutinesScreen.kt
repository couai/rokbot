package dev.rokbot.app.ui.detail

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.OpenInFull
import androidx.compose.material.icons.rounded.Public
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.TouchApp
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.AutomationItem
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Locale
import java.util.TimeZone

private data class CronPreset(
    val cron: String,
    val labelZh: String,
    val labelEn: String
)

private val ROUTINE_CRON_PRESETS: List<CronPreset> = listOf(
    CronPreset("0 9 * * *", "每天", "Daily"),
    CronPreset("0 9 * * 1-5", "工作日", "Weekdays"),
    CronPreset("0 9 * * 1", "每周", "Weekly"),
    CronPreset("0 * * * *", "每小时", "Hourly")
)

internal fun describeRoutineCron(cron: String, isZh: Boolean): String {
    val clean = cron.trim()
    val preset = ROUTINE_CRON_PRESETS.find { it.cron == clean }
    return when {
        preset != null -> if (isZh) "${preset.labelZh} ($clean)" else "${preset.labelEn} ($clean)"
        else -> clean
    }
}

internal fun buildAbsoluteWebhookUrl(gatewayUrl: String?, pathOrUrl: String): String {
    val clean = pathOrUrl.trim()
    if (clean.startsWith("http://") || clean.startsWith("https://")) return clean
    val base = gatewayUrl?.trim()?.trimEnd('/').orEmpty()
    if (base.isEmpty()) return clean
    val rel = if (clean.startsWith("/")) clean else "/$clean"
    return "$base$rel"
}

/**
 * Serializes per-routine optimistic enabled/paused toggle mutations behind a [Mutex] so rapid
 * double-taps cannot interleave out-of-order network responses or lose the user's latest intent.
 */
internal class RoutineToggleQueue {
    private val mutex = Mutex()

    suspend fun enqueue(
        routineId: String,
        targetEnabled: Boolean,
        onOptimistic: (String, Boolean) -> Unit,
        remoteCall: suspend (String, Boolean) -> Unit,
        onSuccess: suspend (String, Boolean) -> Unit = { _, _ -> },
        onFailure: suspend (String, Boolean, Throwable) -> Unit = { _, _, _ -> }
    ) {
        onOptimistic(routineId, targetEnabled)
        mutex.withLock {
            runCatching { remoteCall(routineId, targetEnabled) }
                .onSuccess { onSuccess(routineId, targetEnabled) }
                .onFailure { err -> onFailure(routineId, targetEnabled, err) }
        }
    }
}

internal val ROUTINE_EVENT_TYPES = listOf(
    "message.received" to ("收到新消息" to "Message received"),
    "task.completed" to ("任务完成" to "Task completed"),
    "tool.error" to ("工具执行失败" to "Tool error"),
    "file.uploaded" to ("上传文件" to "File uploaded")
)

internal val COMMON_TIME_ZONES = listOf(
    "UTC",
    "America/Los_Angeles",
    "America/New_York",
    "Europe/London",
    "Europe/Berlin",
    "Asia/Shanghai",
    "Asia/Tokyo",
    "Asia/Singapore"
)

internal fun buildVisualCron(freq: String, hour: Int, minute: Int, weekday: Int): String {
    val h = hour.coerceIn(0, 23)
    val m = minute.coerceIn(0, 59)
    val wd = weekday.coerceIn(0, 6)
    return when (freq) {
        "hourly" -> "$m * * * *"
        "weekdays" -> "$m $h * * 1-5"
        "weekly" -> "$m $h * * $wd"
        else -> "$m $h * * *"
    }
}

internal fun detectRoutineTzMismatch(automations: List<AutomationItem>, deviceTz: String = TimeZone.getDefault().id): AutomationItem? =
    automations.firstOrNull {
        it.triggerType.equals("cron", ignoreCase = true) &&
            !it.timeZone.isNullOrBlank() &&
            !it.timeZone.equals(deviceTz, ignoreCase = true)
    }

internal fun describeRoutineTrigger(item: AutomationItem, isZh: Boolean): String =
    when (item.triggerType.lowercase(Locale.US)) {
        "webhook" -> if (isZh) "当 Webhook 被触发时" else "When webhook is triggered"
        "event" -> item.triggerDescription?.takeIf { it.isNotBlank() }
            ?: if (isZh) "当事件触发时" else "When event occurs"
        "manual" -> if (isZh) "仅手动触发" else "Manual trigger"
        else -> describeRoutineCron(item.cron, isZh)
    }

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
fun AutomationScreen(
    agentId: String,
    gatewayUrl: String?,
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    var automations by remember(agentId) { mutableStateOf<List<AutomationItem>>(emptyList()) }
    var loading by remember(agentId) { mutableStateOf(true) }

    LaunchedEffect(agentId) {
        loading = true
        automations = runCatching { repository.api.getAgentAutomations(agentId) }.getOrDefault(emptyList())
        loading = false
    }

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
                Text(
                    text = tr("例行任务与自动化", "Routines & Automations"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
            }
        }
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            if (loading) {
                CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
            } else {
                RoutinesCrudContent(
                    agentId = agentId,
                    gatewayUrl = gatewayUrl,
                    automations = automations,
                    repository = repository,
                    onAutomationsChanged = { automations = it },
                    fillFullScreen = true,
                    onDismiss = onBack
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
internal fun RoutinesCrudSheet(
    agentId: String,
    gatewayUrl: String?,
    automations: List<AutomationItem>,
    repository: ChatRepository,
    onAutomationsChanged: (List<AutomationItem>) -> Unit,
    onOpenFullScreen: (() -> Unit)? = null,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        RoutinesCrudContent(
            agentId = agentId,
            gatewayUrl = gatewayUrl,
            automations = automations,
            repository = repository,
            onAutomationsChanged = onAutomationsChanged,
            fillFullScreen = false,
            onOpenFullScreen = onOpenFullScreen,
            onDismiss = onDismiss
        )
    }
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
private fun RoutinesCrudContent(
    agentId: String,
    gatewayUrl: String?,
    automations: List<AutomationItem>,
    repository: ChatRepository,
    onAutomationsChanged: (List<AutomationItem>) -> Unit,
    fillFullScreen: Boolean,
    onOpenFullScreen: (() -> Unit)? = null,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val toggleQueue = remember(agentId) { RoutineToggleQueue() }

    var detailRoutineId by remember { mutableStateOf<String?>(null) }
    var fallbackDetailRoutine by remember { mutableStateOf<AutomationItem?>(null) }
    var editing by remember { mutableStateOf<AutomationItem?>(null) }
    var creating by remember { mutableStateOf(false) }
    var pendingDelete by remember { mutableStateOf<AutomationItem?>(null) }

    // Optimistic toggle map + in-flight loading state per routine action
    val optimisticEnabled = remember { mutableStateMapOf<String, Boolean>() }
    val pendingToggleCount = remember { mutableStateMapOf<String, Int>() }
    var runningIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var deletingIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var testRunBannerById by remember { mutableStateOf<Map<String, RoutineTestRunStatus>>(emptyMap()) }
    var runHistoryRefreshKey by remember { mutableIntStateOf(0) }

    fun ok(zh: String, en: String) {
        haptics.confirm()
        context.detailToast(if (isZh) zh else en)
    }

    fun fail(err: Throwable?, zh: String, en: String) {
        haptics.reject()
        val detail = err?.detailMessage("")?.takeIf { it.isNotBlank() }
        val prefix = if (isZh) zh else en
        context.detailToast(if (detail != null) "$prefix: $detail" else prefix, long = true)
    }

    fun copyToClipboard(label: String, value: String) {
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText(label, value))
        haptics.confirm()
    }

    suspend fun refresh(fallback: List<AutomationItem>) {
        val next = runCatching { repository.api.getAgentAutomations(agentId) }.getOrDefault(fallback)
        onAutomationsChanged(next)
        detailRoutineId?.let { id ->
            next.find { it.id == id }?.let { fallbackDetailRoutine = it }
        }
    }

    fun submitToggle(item: AutomationItem, targetEnabled: Boolean) {
        val previousConfirmed = item.enabled
        haptics.tick()
        pendingToggleCount[item.id] = (pendingToggleCount[item.id] ?: 0) + 1
        scope.launch {
            toggleQueue.enqueue(
                routineId = item.id,
                targetEnabled = targetEnabled,
                onOptimistic = { id, enabled ->
                    optimisticEnabled[id] = enabled
                    if (detailRoutineId == id) {
                        fallbackDetailRoutine = (fallbackDetailRoutine ?: item).copy(enabled = enabled)
                    }
                    onAutomationsChanged(
                        automations.map { if (it.id == id) it.copy(enabled = enabled) else it }
                    )
                },
                remoteCall = { id, enabled ->
                    repository.api.setAgentAutomationEnabled(agentId, id, enabled)
                },
                onSuccess = { id, enabled ->
                    val remaining = ((pendingToggleCount[id] ?: 1) - 1).coerceAtLeast(0)
                    pendingToggleCount[id] = remaining
                    if (remaining == 0) {
                        optimisticEnabled.remove(id)
                        refresh(automations)
                        if (enabled) ok("已启用「${item.name}」", "Enabled \"${item.name}\"")
                        else ok("已暂停「${item.name}」", "Paused \"${item.name}\"")
                    }
                },
                onFailure = { id, _, err ->
                    val remaining = ((pendingToggleCount[id] ?: 1) - 1).coerceAtLeast(0)
                    pendingToggleCount[id] = remaining
                    if (remaining == 0) {
                        optimisticEnabled.remove(id)
                        onAutomationsChanged(
                            automations.map { if (it.id == id) it.copy(enabled = previousConfirmed) else it }
                        )
                        if (detailRoutineId == id) {
                            fallbackDetailRoutine = (fallbackDetailRoutine ?: item).copy(enabled = previousConfirmed)
                        }
                    }
                    fail(err, "切换失败", "Couldn't update routine")
                }
            )
        }
    }

    val rawActiveDetail = detailRoutineId?.let { id ->
        automations.find { it.id == id } ?: fallbackDetailRoutine?.takeIf { it.id == id }
    }
    val activeDetail = rawActiveDetail?.let { r ->
        val opt = optimisticEnabled[r.id]
        if (opt != null) r.copy(enabled = opt) else r
    }
    val deviceTz = remember { TimeZone.getDefault().id }
    val mismatchExample = remember(automations, deviceTz) { detectRoutineTzMismatch(automations, deviceTz) }

    Box(modifier = Modifier.fillMaxWidth()) {
        if (activeDetail != null) {
            BackHandler {
                detailRoutineId = null
                fallbackDetailRoutine = null
            }
            RoutineDetailScreen(
                agentId = agentId,
                gatewayUrl = gatewayUrl,
                routine = activeDetail,
                repository = repository,
                isToggling = (pendingToggleCount[activeDetail.id] ?: 0) > 0,
                isRunning = activeDetail.id in runningIds,
                isDeleting = activeDetail.id in deletingIds,
                testRunStatus = testRunBannerById[activeDetail.id],
                runHistoryRefreshKey = runHistoryRefreshKey,
                onDismissTestBanner = {
                    testRunBannerById = testRunBannerById - activeDetail.id
                },
                onBack = {
                    detailRoutineId = null
                    fallbackDetailRoutine = null
                },
                onToggleEnabled = { enabled -> submitToggle(activeDetail, enabled) },
                onTestRun = {
                    runningIds = runningIds + activeDetail.id
                    testRunBannerById = testRunBannerById + (
                        activeDetail.id to RoutineTestRunStatus.Running(
                            if (isZh) "正在执行测试运行…" else "Running test…"
                        )
                        )
                    scope.launch {
                        runCatching { repository.api.runAgentAutomationNow(agentId, activeDetail.id) }
                            .onSuccess {
                                haptics.confirm()
                                testRunBannerById = testRunBannerById + (
                                    activeDetail.id to RoutineTestRunStatus.Success(
                                        if (isZh) "已触发执行「${activeDetail.name}」" else "Test run triggered for \"${activeDetail.name}\""
                                    )
                                    )
                                runHistoryRefreshKey += 1
                            }
                            .onFailure { err ->
                                haptics.reject()
                                val detail = err.detailMessage("").takeIf { it.isNotBlank() }
                                testRunBannerById = testRunBannerById + (
                                    activeDetail.id to RoutineTestRunStatus.Error(
                                        if (detail != null) {
                                            if (isZh) "触发失败：$detail" else "Run failed: $detail"
                                        } else {
                                            if (isZh) "触发失败" else "Run failed"
                                        }
                                    )
                                    )
                            }
                        refresh(automations)
                        runningIds = runningIds - activeDetail.id
                    }
                },
                onRerun = {
                    runningIds = runningIds + activeDetail.id
                    scope.launch {
                        runCatching { repository.api.rerunAutomation(activeDetail.id) }
                            .onSuccess {
                                ok("已重新运行「${activeDetail.name}」", "Rerun triggered for \"${activeDetail.name}\"")
                                runHistoryRefreshKey += 1
                            }
                            .onFailure { fail(it, "重新运行失败", "Rerun failed") }
                        refresh(automations)
                        runningIds = runningIds - activeDetail.id
                    }
                },
                onSyncTimeZone = { nextTz ->
                    scope.launch {
                        runCatching { repository.api.updateLocalAutomation(activeDetail.id, timeZone = nextTz) }
                            .onSuccess { updated ->
                                fallbackDetailRoutine = updated
                                refresh(automations)
                                ok("已同步时区为 $nextTz", "Synced time zone to $nextTz")
                            }
                            .onFailure { fail(it, "同步时区失败", "Failed to sync time zone") }
                    }
                },
                onEdit = { editing = activeDetail },
                onDelete = { pendingDelete = activeDetail },
                onCopy = ::copyToClipboard,
                fillFullScreen = fillFullScreen
            )
        } else {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(if (fillFullScreen) Modifier else Modifier.heightIn(max = 600.dp))
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        text = tr("例行任务", "Routines"),
                        color = colors.textPrimary,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.weight(1f)
                    )
                    if (!fillFullScreen && onOpenFullScreen != null) {
                        IconButton(onClick = {
                            onDismiss()
                            onOpenFullScreen()
                        }) {
                            Icon(
                                imageVector = Icons.Rounded.OpenInFull,
                                contentDescription = tr("全屏视图", "Full screen"),
                                tint = colors.textSecondary,
                                modifier = Modifier.size(18.dp)
                            )
                        }
                    }
                    Button(
                        onClick = { creating = true },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
                    ) {
                        Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(tr("新建", "Add"))
                    }
                }

                if (mismatchExample != null) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.warning.copy(alpha = if (colors.isDark) 0.18f else 0.10f),
                        border = BorderStroke(RokBotSize.border, colors.warning.copy(alpha = 0.35f)),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Icon(Icons.Rounded.Schedule, contentDescription = null, tint = colors.warning, modifier = Modifier.size(17.dp))
                            Text(
                                text = tr(
                                    "部分任务时区与当前设备 ($deviceTz) 不一致，点击详情可校准。",
                                    "Some routines use a different time zone than device ($deviceTz)."
                                ),
                                color = colors.textPrimary,
                                fontSize = 12.sp,
                                modifier = Modifier.weight(1f)
                            )
                        }
                    }
                }

                if (automations.isEmpty()) {
                    Text(
                        tr("暂无例行任务", "No routines configured"),
                        color = colors.textMuted,
                        modifier = Modifier.padding(vertical = 20.dp)
                    )
                } else {
                    automations.forEach { auto ->
                        val effectiveEnabled = optimisticEnabled[auto.id] ?: auto.enabled
                        val isToggling = (pendingToggleCount[auto.id] ?: 0) > 0
                        val isRunning = auto.id in runningIds
                        val isDeleting = auto.id in deletingIds
                        val isRowBusy = isToggling || isRunning || isDeleting
                        val tType = auto.triggerType.lowercase(Locale.US)
                        val scheduleLabel = describeRoutineTrigger(auto, isZh)
                        val rowIcon = when (tType) {
                            "webhook" -> Icons.Rounded.Public
                            "event" -> Icons.Rounded.Bolt
                            "manual" -> Icons.Rounded.TouchApp
                            else -> Icons.Rounded.Schedule
                        }

                        InsetGroup {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        haptics.tick()
                                        fallbackDetailRoutine = auto.copy(enabled = effectiveEnabled)
                                        detailRoutineId = auto.id
                                    }
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(
                                    imageVector = rowIcon,
                                    contentDescription = null,
                                    tint = if (effectiveEnabled) colors.blueAccent else colors.textMuted,
                                    modifier = Modifier.size(20.dp)
                                )
                                Spacer(Modifier.width(12.dp))
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = auto.name,
                                        color = colors.textPrimary,
                                        fontSize = 15.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Spacer(Modifier.height(2.dp))
                                    Text(
                                        text = "$scheduleLabel · ${auto.prompt}",
                                        color = colors.textSecondary,
                                        fontSize = 12.5.sp,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                                Spacer(Modifier.width(8.dp))
                                // Keep switch enabled during serialized queue writes so rapid double-taps queue cleanly
                                RokBotSwitch(
                                    checked = effectiveEnabled,
                                    enabled = !isRunning && !isDeleting,
                                    onCheckedChange = { enabled -> submitToggle(auto, enabled) }
                                )
                                Spacer(Modifier.width(4.dp))
                                Icon(
                                    imageVector = Icons.Rounded.ChevronRight,
                                    contentDescription = null,
                                    tint = colors.textMuted,
                                    modifier = Modifier.size(18.dp)
                                )
                            }
                            if (isRowBusy) {
                                LinearProgressIndicator(
                                    color = colors.blueAccent,
                                    trackColor = colors.bgSurface2,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 16.dp)
                                        .height(2.dp)
                                )
                            }
                        }
                    }
                }
                Spacer(Modifier.height(20.dp))
            }
        }
    }

    pendingDelete?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            containerColor = colors.bgCard,
            title = { Text(tr("删除例行任务？", "Delete routine?"), color = colors.textPrimary) },
            text = { Text(tr("将删除「${target.name}」。", "\"${target.name}\" will be removed."), color = colors.textSecondary) },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    deletingIds = deletingIds + target.id
                    scope.launch {
                        runCatching { repository.api.deleteAgentAutomation(agentId, target.id) }
                            .onSuccess {
                                ok("已删除「${target.name}」", "Deleted \"${target.name}\"")
                                if (detailRoutineId == target.id) {
                                    detailRoutineId = null
                                    fallbackDetailRoutine = null
                                }
                                refresh(automations.filterNot { it.id == target.id })
                            }
                            .onFailure { fail(it, "删除失败", "Delete failed") }
                        deletingIds = deletingIds - target.id
                    }
                }) { Text(tr("删除", "Delete"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) { Text(tr("取消", "Cancel")) }
            }
        )
    }

    if (creating || editing != null) {
        val target = editing
        val initialTrigger = target?.triggerType?.trim()?.lowercase()?.takeIf {
            it in setOf("cron", "webhook", "event", "manual")
        } ?: "cron"
        var name by remember(target) { mutableStateOf(target?.name ?: "") }
        var triggerType by remember(target) { mutableStateOf(initialTrigger) }
        var cron by remember(target) { mutableStateOf(target?.cron?.takeIf { it.isNotBlank() } ?: "0 9 * * *") }
        var selectedTimeZone by remember(target) { mutableStateOf(target?.timeZone?.takeIf { it.isNotBlank() } ?: deviceTz) }
        var visualFreq by remember(target) { mutableStateOf("daily") }
        var visualHour by remember(target) { mutableIntStateOf(9) }
        var visualMinute by remember(target) { mutableIntStateOf(0) }
        var visualWeekday by remember(target) { mutableIntStateOf(1) }
        var selectedEventType by remember(target) { mutableStateOf(ROUTINE_EVENT_TYPES.first().first) }
        var triggerDesc by remember(target) { mutableStateOf(target?.triggerDescription ?: "") }
        var prompt by remember(target) { mutableStateOf(target?.prompt ?: "") }
        var saving by remember(target) { mutableStateOf(false) }

        val tzOptions = remember(deviceTz, selectedTimeZone) {
            (listOf(deviceTz, selectedTimeZone) + COMMON_TIME_ZONES).filter { it.isNotBlank() }.distinct()
        }

        AlertDialog(
            onDismissRequest = { if (!saving) { creating = false; editing = null } },
            containerColor = colors.bgCard,
            title = { Text(if (target == null) tr("新建例行任务", "New Routine") else tr("编辑例行任务", "Edit Routine"), color = colors.textPrimary) },
            text = {
                Column(
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    OutlinedTextField(
                        value = name,
                        onValueChange = { name = it },
                        label = { Text(tr("名称 *", "Name *")) },
                        singleLine = true,
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth()
                    )

                    RokBotSegmentedTabs(
                        items = listOf("cron", "webhook", "event", "manual"),
                        selectedIndex = when (triggerType) {
                            "webhook" -> 1
                            "event" -> 2
                            "manual" -> 3
                            else -> 0
                        },
                        onSelect = { idx ->
                            if (!saving) {
                                triggerType = when (idx) {
                                    1 -> "webhook"
                                    2 -> "event"
                                    3 -> "manual"
                                    else -> "cron"
                                }
                            }
                        },
                        labelProvider = { mode ->
                            when (mode) {
                                "webhook" -> "Webhook"
                                "event" -> if (isZh) "事件" else "Event"
                                "manual" -> if (isZh) "手动" else "Manual"
                                else -> if (isZh) "定时" else "Cron"
                            }
                        }
                    )

                    when (triggerType) {
                        "cron" -> {
                            Text(tr("可视化计划构建器", "Visual Schedule Builder"), color = colors.textSecondary, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                listOf(
                                    "hourly" to tr("每小时", "Hourly"),
                                    "daily" to tr("每天", "Daily"),
                                    "weekdays" to tr("工作日", "Weekdays"),
                                    "weekly" to tr("每周", "Weekly")
                                ).forEach { (freqKey, label) ->
                                    val selected = visualFreq == freqKey
                                    Surface(
                                        onClick = {
                                            if (!saving) {
                                                haptics.tick()
                                                visualFreq = freqKey
                                                cron = buildVisualCron(freqKey, visualHour, visualMinute, visualWeekday)
                                            }
                                        },
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        color = if (selected) colors.accent else colors.bgSurface2
                                    ) {
                                        Text(
                                            text = label,
                                            color = if (selected) colors.accentText else colors.textPrimary,
                                            fontSize = 12.sp,
                                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                                        )
                                    }
                                }
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Surface(
                                    onClick = {
                                        if (!saving) {
                                            visualHour = (visualHour + 1) % 24
                                            cron = buildVisualCron(visualFreq, visualHour, visualMinute, visualWeekday)
                                        }
                                    },
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = colors.bgSurface2
                                ) {
                                    Text(
                                        text = tr("时: %02d".format(visualHour), "Hr: %02d".format(visualHour)),
                                        color = colors.textPrimary,
                                        fontSize = 12.sp,
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                                    )
                                }
                                Surface(
                                    onClick = {
                                        if (!saving) {
                                            visualMinute = (visualMinute + 15) % 60
                                            cron = buildVisualCron(visualFreq, visualHour, visualMinute, visualWeekday)
                                        }
                                    },
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = colors.bgSurface2
                                ) {
                                    Text(
                                        text = tr("分: %02d".format(visualMinute), "Min: %02d".format(visualMinute)),
                                        color = colors.textPrimary,
                                        fontSize = 12.sp,
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                                    )
                                }
                                if (visualFreq == "weekly") {
                                    Surface(
                                        onClick = {
                                            if (!saving) {
                                                visualWeekday = (visualWeekday + 1) % 7
                                                cron = buildVisualCron(visualFreq, visualHour, visualMinute, visualWeekday)
                                            }
                                        },
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        color = colors.bgSurface2
                                    ) {
                                        Text(
                                            text = "Day $visualWeekday",
                                            color = colors.textPrimary,
                                            fontSize = 12.sp,
                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                                        )
                                    }
                                }
                            }
                            OutlinedTextField(
                                value = cron,
                                onValueChange = { cron = it },
                                label = { Text("Cron (e.g. 0 9 * * *)") },
                                singleLine = true,
                                enabled = !saving,
                                modifier = Modifier.fillMaxWidth()
                            )
                            Text(tr("执行时区", "Time Zone"), color = colors.textSecondary, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                tzOptions.forEach { tz ->
                                    val selected = selectedTimeZone == tz
                                    Surface(
                                        onClick = { if (!saving) selectedTimeZone = tz },
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        color = if (selected) colors.accent else colors.bgSurface2
                                    ) {
                                        Text(
                                            text = if (tz == deviceTz) "$tz (${tr("本机", "Device")})" else tz,
                                            color = if (selected) colors.accentText else colors.textPrimary,
                                            fontSize = 11.5.sp,
                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                                        )
                                    }
                                }
                            }
                        }
                        "webhook" -> {
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = colors.bgSurface2,
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Row(
                                    modifier = Modifier.padding(10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    Icon(Icons.Rounded.Public, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(18.dp))
                                    Text(
                                        text = tr(
                                            "创建后将自动生成专属 Webhook 地址与 Bearer 密钥。",
                                            "A dedicated Webhook URL and Bearer secret will be generated."
                                        ),
                                        color = colors.textSecondary,
                                        fontSize = 12.sp
                                    )
                                }
                            }
                        }
                        "event" -> {
                            Text(tr("触发事件类型", "Event Trigger"), color = colors.textSecondary, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                ROUTINE_EVENT_TYPES.forEach { (evKey, labels) ->
                                    val selected = selectedEventType == evKey
                                    Surface(
                                        onClick = {
                                            if (!saving) {
                                                selectedEventType = evKey
                                                if (triggerDesc.isBlank()) triggerDesc = if (isZh) labels.first else labels.second
                                            }
                                        },
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        color = if (selected) colors.accent else colors.bgSurface2
                                    ) {
                                        Text(
                                            text = if (isZh) labels.first else labels.second,
                                            color = if (selected) colors.accentText else colors.textPrimary,
                                            fontSize = 12.sp,
                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                                        )
                                    }
                                }
                            }
                            OutlinedTextField(
                                value = triggerDesc,
                                onValueChange = { triggerDesc = it },
                                label = { Text(tr("触发条件描述", "Trigger description")) },
                                singleLine = true,
                                enabled = !saving,
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                        "manual" -> {
                            OutlinedTextField(
                                value = triggerDesc,
                                onValueChange = { triggerDesc = it },
                                label = { Text(tr("手动触发说明（可选）", "Manual trigger note (optional)")) },
                                singleLine = true,
                                enabled = !saving,
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }

                    OutlinedTextField(
                        value = prompt,
                        onValueChange = { prompt = it },
                        label = { Text(tr("指令 / 提示词 *", "Instructions *")) },
                        minLines = 3,
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth()
                    )
                    if (saving) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }
            },
            confirmButton = {
                Button(
                    enabled = name.isNotBlank() && prompt.isNotBlank() && (triggerType != "cron" || cron.isNotBlank()) && !saving,
                    onClick = {
                        saving = true
                        val effectiveCron = if (triggerType == "cron") cron.trim() else ""
                        val eventObj = if (triggerType == "event") buildJsonObject { put("event", selectedEventType) } else null
                        scope.launch {
                            runCatching {
                                if (target == null) {
                                    repository.api.createLocalAutomation(
                                        agentId = agentId,
                                        name = name.trim(),
                                        triggerType = triggerType,
                                        cron = effectiveCron,
                                        timeZone = if (triggerType == "cron") selectedTimeZone else null,
                                        prompt = prompt.trim(),
                                        triggerDescription = triggerDesc.trim().takeIf { it.isNotEmpty() },
                                        eventTrigger = eventObj
                                    )
                                } else {
                                    repository.api.updateLocalAutomation(
                                        automationId = target.id,
                                        name = name.trim(),
                                        triggerType = triggerType,
                                        cron = effectiveCron,
                                        timeZone = if (triggerType == "cron") selectedTimeZone else null,
                                        prompt = prompt.trim(),
                                        triggerDescription = triggerDesc.trim().takeIf { it.isNotEmpty() },
                                        eventTrigger = eventObj,
                                        enabled = target.enabled
                                    )
                                }
                            }.onSuccess { resultItem ->
                                if (target == null) ok("已创建「${name.trim()}」", "Created \"${name.trim()}\"")
                                else ok("已保存「${name.trim()}」", "Saved \"${name.trim()}\"")
                                if (target == null && (triggerType == "webhook" || resultItem.triggerType == "webhook")) {
                                    fallbackDetailRoutine = resultItem.copy(
                                        triggerType = resultItem.triggerType.ifBlank { triggerType }
                                    )
                                    detailRoutineId = resultItem.id
                                } else if (detailRoutineId == resultItem.id) {
                                    fallbackDetailRoutine = resultItem
                                }
                                refresh(automations)
                                creating = false
                                editing = null
                            }.onFailure { err ->
                                fail(err, "保存失败", "Save failed")
                            }
                            saving = false
                        }
                    }
                ) { Text(tr("保存", "Save")) }
            },
            dismissButton = {
                TextButton(enabled = !saving, onClick = { creating = false; editing = null }) { Text(tr("取消", "Cancel")) }
            }
        )
    }
}
