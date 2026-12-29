package dev.rokbot.app.ui.settings

import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.InsetDivider
import dev.rokbot.app.ui.components.InsetGroup
import dev.rokbot.app.ui.components.InsetToggleRow
import dev.rokbot.app.ui.components.RokBotSegmentedTabs
import dev.rokbot.app.ui.components.SectionLabel
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.app.live.LiveActivityManager
import dev.rokbot.nativeapp.NotificationService
import dev.rokbot.nativeapp.PushManager
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

private data class UpDistributor(
    val packageName: String,
    val label: String
)

private val PUSH_PROVIDERS = listOf("none", "ntfy", "unifiedpush", "fcm")
private val PUSH_FREQUENCIES = listOf("every-reply", "task-complete", "attention-only")

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PushSettingsScreen(
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    var bgEnabled by remember { mutableStateOf(Storage.isBackgroundNotificationsEnabled(context)) }
    var liveUpdatesEnabled by remember { mutableStateOf(LiveActivityManager.isEnabled(context)) }
    var promotedAllowed by remember { mutableStateOf(LiveActivityManager.canPostPromotedNotifications(context)) }
    var channelAlerting by remember { mutableStateOf(NotificationService.isMessageChannelAlerting(context)) }
    var taskCapsuleEnabled by remember { mutableStateOf(Storage.isTaskCapsuleEnabled(context)) }
    var provider by remember {
        val raw = Storage.getPushProvider(context).orEmpty().lowercase()
        mutableStateOf(if (raw in PUSH_PROVIDERS) raw else "none")
    }
    var ntfyUrl by remember { mutableStateOf(Storage.getNtfyUrl(context).orEmpty()) }
    var ntfyToken by remember { mutableStateOf(Storage.getNtfyToken(context).orEmpty()) }
    var unifiedDistPkg by remember { mutableStateOf(Storage.getUnifiedPushDistributor(context).orEmpty()) }
    var fcmToken by remember { mutableStateOf(Storage.getFcmToken(context).orEmpty()) }

    var frequency by remember { mutableStateOf("every-reply") }
    var authState by remember { mutableStateOf("unknown") }
    var distributors by remember { mutableStateOf<List<UpDistributor>>(emptyList()) }
    var showDistributorPicker by remember { mutableStateOf(false) }

    var loading by remember { mutableStateOf(true) }
    var saving by remember { mutableStateOf(false) }
    var testingPush by remember { mutableStateOf(false) }
    var errorBanner by remember { mutableStateOf<String?>(null) }
    var testStatusPill by remember { mutableStateOf<Pair<Boolean, String>?>(null) }

    fun loadInitial() {
        taskCapsuleEnabled = Storage.isTaskCapsuleEnabled(context)
        channelAlerting = NotificationService.isMessageChannelAlerting(context)
        scope.launch {
            loading = true
            runCatching {
                val notifSettings = runCatching { repository.api.getNotificationSettings() }.getOrNull()
                val (auth, dists, regErr) = withContext(Dispatchers.IO) {
                    val pm = PushManager.getInstance(context)
                    val a = runCatching { pm.authorizationState }.getOrDefault("unknown")
                    val rawDists = runCatching { pm.discoverUnifiedPushDistributors() }.getOrNull()
                    val parsed = buildList {
                        if (rawDists != null) {
                            for (i in 0 until rawDists.length()) {
                                val obj = rawDists.optJSONObject(i) ?: continue
                                val pkg = obj.optString("packageName")
                                if (pkg.isNotBlank()) {
                                    add(UpDistributor(pkg, obj.optString("label", pkg).ifBlank { pkg }))
                                }
                            }
                        }
                    }
                    val err = Storage.getRegistrationError(context).orEmpty()
                    Triple(a, parsed, err)
                }
                Triple(notifSettings, Triple(auth, dists, regErr), Unit)
            }.onSuccess { (notifSettings, triple, _) ->
                val (auth, dists, regErr) = triple
                authState = auth
                distributors = dists
                if (notifSettings != null) {
                    val norm = if (notifSettings.frequency == "action-needed") "attention-only" else notifSettings.frequency
                    if (norm in PUSH_FREQUENCIES) {
                        frequency = norm
                    }
                }
                errorBanner = regErr.takeIf { it.isNotBlank() }?.let { humanizePushError(it, isZh) }
            }
            loading = false
        }
    }

    LaunchedEffect(Unit) {
        loadInitial()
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
                    text = tr("推送通知设置", "Push settings"),
                    color = colors.textPrimary,
                    fontSize = 19.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                Button(
                    enabled = !saving,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    onClick = {
                        saving = true
                        errorBanner = null
                        scope.launch {
                            runCatching {
                                Storage.setBackgroundNotificationsEnabled(context, bgEnabled)
                                repository.syncLocalNotificationPreference(bgEnabled)
                                LiveActivityManager.setEnabled(context, liveUpdatesEnabled)
                                Storage.setTaskCapsuleEnabled(context, taskCapsuleEnabled)
                                val hostFreq = if (frequency == "attention-only") "action-needed" else frequency
                                runCatching { repository.api.updateNotificationSettings(frequency = hostFreq) }
                                withContext(Dispatchers.IO) {
                                    val pm = PushManager.getInstance(context)
                                    when (provider) {
                                        "ntfy" -> pm.configureProvider("ntfy", ntfyUrl.trim(), ntfyToken.trim())
                                        "unifiedpush" -> pm.configureProvider("unifiedpush", "", unifiedDistPkg.trim())
                                        "fcm" -> pm.configureProvider("fcm", fcmToken.trim(), "")
                                        else -> pm.configureProvider("none", "", "")
                                    }
                                    NotificationService.sync(context, true)
                                }
                            }.onSuccess {
                                haptics.confirm()
                                Toast.makeText(
                                    context,
                                    if (isZh) "推送设置已保存" else "Push settings saved",
                                    Toast.LENGTH_SHORT
                                ).show()
                                loadInitial()
                            }.onFailure { err ->
                                val clean = humanizePushError(err.message.orEmpty(), isZh)
                                errorBanner = clean
                                Toast.makeText(context, clean, Toast.LENGTH_LONG).show()
                            }
                            saving = false
                        }
                    }
                ) {
                    if (saving) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(14.dp),
                            color = Color.White,
                            strokeWidth = 2.dp
                        )
                        Spacer(Modifier.width(6.dp))
                    }
                    Text(tr("保存", "Save"))
                }
            }

            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 36.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp)
            ) {
                // Status Pills Card
                item {
                    Surface(
                        shape = RoundedCornerShape(RokBotRadius.card),
                        color = colors.bgPaper,
                        border = BorderStroke(0.8.dp, colors.border),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            Text(
                                text = tr("当前状态", "Status"),
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                val permGranted = authState.equals("authorized", true) || authState.equals("granted", true)
                                PushStatusBadge(
                                    icon = if (permGranted) Icons.Rounded.CheckCircle else Icons.Rounded.NotificationsOff,
                                    label = if (permGranted) {
                                        tr("通知权限：已开启", "Permission: Allowed")
                                    } else {
                                        tr("通知权限：未开启", "Permission: $authState")
                                    },
                                    tone = if (permGranted) colors.success else colors.danger
                                )
                                PushStatusBadge(
                                    icon = Icons.Rounded.Route,
                                    label = tr("通道：", "Provider: ") + providerDisplayLabel(provider, isZh),
                                    tone = colors.accent
                                )
                                PushStatusBadge(
                                    icon = if (bgEnabled) Icons.Rounded.Bolt else Icons.Rounded.PauseCircleOutline,
                                    label = if (bgEnabled) {
                                        tr("后台实时：启用", "Background SSE: On")
                                    } else {
                                        tr("后台实时：关闭", "Background SSE: Off")
                                    },
                                    tone = if (bgEnabled) colors.success else colors.textMuted
                                )
                            }

                            if (!errorBanner.isNullOrBlank()) {
                                Surface(
                                    shape = RoundedCornerShape(RokBotRadius.input),
                                    color = colors.danger.copy(alpha = 0.1f),
                                    border = BorderStroke(0.8.dp, colors.danger.copy(alpha = 0.3f)),
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                                    ) {
                                        Icon(
                                            Icons.Rounded.ErrorOutline,
                                            contentDescription = null,
                                            tint = colors.danger,
                                            modifier = Modifier.size(18.dp)
                                        )
                                        Text(
                                            text = errorBanner.orEmpty(),
                                            color = colors.danger,
                                            fontSize = 12.sp,
                                            modifier = Modifier.weight(1f)
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                // Toggles
                item {
                    SectionLabel(tr("实时推送与任务进度", "Background & Progress"))
                    Spacer(Modifier.height(6.dp))
                    InsetGroup {
                        InsetToggleRow(
                            title = tr("后台 SSE 实时通知", "Background SSE service"),
                            subtitle = tr("锁屏后保持与主机连接以接收通知", "Keep connection alive for instant alerts"),
                            checked = bgEnabled,
                            onCheckedChange = {
                                haptics.tick()
                                bgEnabled = it
                            }
                        )
                        InsetDivider()
                        InsetToggleRow(
                            title = tr("灵动胶囊 / 实时更新", "Live Updates capsules"),
                            subtitle = tr("语音通话、长任务进度与待审批常驻状态栏胶囊", "Show calls, task progress & approvals in status-bar capsules"),
                            checked = liveUpdatesEnabled,
                            onCheckedChange = {
                                haptics.tick()
                                liveUpdatesEnabled = it
                                LiveActivityManager.setEnabled(context, it)
                            }
                        )
                        if (LiveActivityManager.isAndroid16OrAbove()) {
                            InsetDivider()
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        LiveActivityManager.openPromotionSettings(context)
                                    }
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = tr("系统实时更新权限", "System Live Updates permission"),
                                        color = colors.textPrimary,
                                        fontSize = 15.sp,
                                        fontWeight = FontWeight.Medium
                                    )
                                    Text(
                                        text = if (promotedAllowed) {
                                            tr("已允许置顶为状态栏胶囊（点按管理）", "Allowed as promoted status-bar chips")
                                        } else {
                                            tr("未开启置顶胶囊权限，点按前往系统设置", "Tap to allow promoted live updates in Settings")
                                        },
                                        color = if (promotedAllowed) colors.success else colors.warning,
                                        fontSize = 12.sp
                                    )
                                }
                                Icon(
                                    Icons.Rounded.ChevronRight,
                                    contentDescription = null,
                                    tint = colors.textMuted,
                                    modifier = Modifier.size(18.dp)
                                )
                            }
                        }
                        InsetDivider()
                        InsetToggleRow(
                            title = tr("任务进度通知条", "Task progress capsule"),
                            subtitle = tr("Bot 运行任务时在对话顶部显示进度胶囊", "Show live task progress capsule in chat header"),
                            checked = taskCapsuleEnabled,
                            onCheckedChange = {
                                haptics.tick()
                                taskCapsuleEnabled = it
                                Storage.setTaskCapsuleEnabled(context, it)
                            }
                        )
                        InsetDivider()
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable {
                                    NotificationService.openMessageChannelSettings(context)
                                }
                                .padding(horizontal = 16.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = tr("系统消息横幅与通道设置", "System message channel settings"),
                                    color = colors.textPrimary,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.Medium
                                )
                                Text(
                                    text = if (channelAlerting) {
                                        tr(
                                            "弹窗与提示音通道已启用（如未弹窗请点按开启系统悬浮通知）",
                                            "Alerts enabled (tap to check system banner settings)"
                                        )
                                    } else {
                                        tr(
                                            "消息通道已被系统静音或降级，点按恢复弹窗提醒",
                                            "Message channel muted or downgraded — tap to restore"
                                        )
                                    },
                                    color = if (channelAlerting) colors.textMuted else colors.warning,
                                    fontSize = 12.sp
                                )
                            }
                            Icon(
                                Icons.Rounded.ChevronRight,
                                contentDescription = null,
                                tint = colors.textMuted,
                                modifier = Modifier.size(18.dp)
                            )
                        }
                    }
                }

                // Provider Picker (strictly no standalone Webhook UI here)
                item {
                    SectionLabel(tr("外部推送通道", "External Push Provider"))
                    Spacer(Modifier.height(6.dp))
                    InsetGroup {
                        PUSH_PROVIDERS.forEachIndexed { idx, key ->
                            val selected = provider == key
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        if (provider != key) {
                                            haptics.tick()
                                            provider = key
                                        }
                                    }
                                    .padding(horizontal = 16.dp, vertical = 13.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = providerDisplayLabel(key, isZh),
                                        color = colors.textPrimary,
                                        fontSize = 15.sp,
                                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal
                                    )
                                    Text(
                                        text = providerSubtitle(key, isZh),
                                        color = colors.textMuted,
                                        fontSize = 12.sp
                                    )
                                }
                                if (selected) {
                                    Icon(
                                        Icons.Rounded.CheckCircle,
                                        contentDescription = null,
                                        tint = colors.accent,
                                        modifier = Modifier.size(20.dp)
                                    )
                                }
                            }
                            if (idx < PUSH_PROVIDERS.lastIndex) InsetDivider()
                        }
                    }
                }

                // Conditional provider config fields
                if (provider == "ntfy") {
                    item {
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.card),
                            color = colors.bgPaper,
                            border = BorderStroke(0.8.dp, colors.border),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(
                                modifier = Modifier.padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                OutlinedTextField(
                                    value = ntfyUrl,
                                    onValueChange = { ntfyUrl = it },
                                    label = { Text(tr("ntfy 主题地址", "ntfy Topic URL")) },
                                    placeholder = { Text("https://ntfy.sh/your-topic") },
                                    singleLine = true,
                                    modifier = Modifier.fillMaxWidth()
                                )
                                OutlinedTextField(
                                    value = ntfyToken,
                                    onValueChange = { ntfyToken = it },
                                    label = { Text(tr("访问令牌（可选）", "Access token (optional)")) },
                                    singleLine = true,
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                        }
                    }
                } else if (provider == "unifiedpush") {
                    item {
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.card),
                            color = colors.bgPaper,
                            border = BorderStroke(0.8.dp, colors.border),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(
                                modifier = Modifier.padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                OutlinedTextField(
                                    value = unifiedDistPkg,
                                    onValueChange = { unifiedDistPkg = it },
                                    label = { Text(tr("分发器包名", "Distributor package")) },
                                    singleLine = true,
                                    modifier = Modifier.fillMaxWidth()
                                )
                                OutlinedButton(
                                    onClick = { showDistributorPicker = true },
                                    shape = RoundedCornerShape(RokBotRadius.input),
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    Text(
                                        tr(
                                            "选择已安装的分发器 (${distributors.size} 个)",
                                            "Pick installed distributor (${distributors.size} found)"
                                        )
                                    )
                                }
                            }
                        }
                    }
                } else if (provider == "fcm") {
                    item {
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.card),
                            color = colors.bgPaper,
                            border = BorderStroke(0.8.dp, colors.border),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(modifier = Modifier.padding(14.dp)) {
                                OutlinedTextField(
                                    value = fcmToken,
                                    onValueChange = { fcmToken = it },
                                    label = { Text(tr("FCM 注册令牌", "FCM Registration Token")) },
                                    singleLine = true,
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                        }
                    }
                }

                // Frequency
                item {
                    SectionLabel(tr("通知频率", "Notification Frequency"))
                    Spacer(Modifier.height(6.dp))
                    RokBotSegmentedTabs(
                        items = PUSH_FREQUENCIES,
                        selectedIndex = PUSH_FREQUENCIES.indexOf(frequency).coerceAtLeast(0),
                        onSelect = { idx ->
                            haptics.tick()
                            frequency = PUSH_FREQUENCIES[idx]
                        },
                        labelProvider = { key ->
                            when (key) {
                                "every-reply" -> if (isZh) "每条回复" else "Every reply"
                                "task-complete" -> if (isZh) "任务完成" else "Task done"
                                else -> if (isZh) "仅需关注" else "Attention"
                            }
                        }
                    )
                }

                // Test Push
                item {
                    Surface(
                        shape = RoundedCornerShape(RokBotRadius.card),
                        color = colors.bgPaper,
                        border = BorderStroke(0.8.dp, colors.border),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = tr("发送测试推送", "Send test notification"),
                                    color = colors.textPrimary,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.Medium
                                )
                                Text(
                                    text = tr("验证主机到手机的推送链路是否畅通", "Verify push delivery from host to this device"),
                                    color = colors.textMuted,
                                    fontSize = 12.sp
                                )
                                testStatusPill?.let { (ok, msg) ->
                                    Spacer(Modifier.height(6.dp))
                                    Surface(
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        color = (if (ok) colors.success else colors.danger).copy(alpha = 0.14f)
                                    ) {
                                        Text(
                                            text = msg,
                                            color = if (ok) colors.success else colors.danger,
                                            fontSize = 11.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                                        )
                                    }
                                }
                            }
                            Button(
                                enabled = !testingPush,
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                onClick = {
                                    testingPush = true
                                    testStatusPill = null
                                    scope.launch {
                                        runCatching { repository.api.sendTestPush() }
                                            .onSuccess {
                                                haptics.confirm()
                                                testStatusPill = true to (if (isZh) "测试推送已发送 ✓" else "Test sent ✓")
                                            }
                                            .onFailure { err ->
                                                testStatusPill = false to humanizePushError(err.message.orEmpty(), isZh)
                                            }
                                        testingPush = false
                                    }
                                }
                            ) {
                                if (testingPush) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(14.dp),
                                        color = Color.White,
                                        strokeWidth = 2.dp
                                    )
                                } else {
                                    Text(tr("测试", "Test"))
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if (showDistributorPicker) {
        AlertDialog(
            onDismissRequest = { showDistributorPicker = false },
            title = { Text(tr("选择 UnifiedPush 分发器", "Choose UnifiedPush Distributor")) },
            text = {
                if (distributors.isEmpty()) {
                    Text(
                        tr(
                            "未检测到已安装的 UnifiedPush 分发器（如 ntfy 或 NextPush）。",
                            "No UnifiedPush distributors detected (such as ntfy or NextPush)."
                        )
                    )
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        distributors.forEach { d ->
                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.input),
                                color = colors.bgSidebar,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(RokBotRadius.input))
                                    .clickable {
                                        unifiedDistPkg = d.packageName
                                        showDistributorPicker = false
                                    }
                            ) {
                                Column(modifier = Modifier.padding(12.dp)) {
                                    Text(d.label, color = colors.textPrimary, fontWeight = FontWeight.Medium)
                                    Text(d.packageName, color = colors.textMuted, fontSize = 11.sp)
                                }
                            }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { showDistributorPicker = false }) {
                    Text(tr("关闭", "Close"))
                }
            }
        )
    }
}

@Composable
private fun PushStatusBadge(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    tone: Color
) {
    Surface(
        shape = RoundedCornerShape(RokBotRadius.pill),
        color = tone.copy(alpha = 0.12f),
        border = BorderStroke(0.6.dp, tone.copy(alpha = 0.25f))
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            Icon(icon, contentDescription = null, tint = tone, modifier = Modifier.size(13.dp))
            Text(
                text = label,
                color = tone,
                fontSize = 11.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

private fun providerDisplayLabel(key: String, isZh: Boolean): String = when (key) {
    "ntfy" -> "ntfy"
    "unifiedpush" -> "UnifiedPush"
    "fcm" -> "Firebase (FCM)"
    else -> if (isZh) "仅应用内 SSE" else "In-app SSE only"
}

private fun providerSubtitle(key: String, isZh: Boolean): String = when (key) {
    "ntfy" -> if (isZh) "通过自建或官方 ntfy 主题推送" else "Push via ntfy topic URL"
    "unifiedpush" -> if (isZh) "通过设备上的 UnifiedPush 分发器唤醒" else "Deliver through device UnifiedPush app"
    "fcm" -> if (isZh) "使用 Firebase Cloud Messaging 令牌" else "Use Firebase Cloud Messaging token"
    else -> if (isZh) "不配置外部通道，仅依赖后台连接" else "No external provider; uses background SSE"
}

internal fun humanizePushError(raw: String, isZh: Boolean): String {
    val trimmed = raw.trim()
    if (trimmed.isBlank()) {
        return if (isZh) "推送操作失败，请检查网络连接或权限" else "Push operation failed. Please check network or permissions."
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        val extracted = runCatching {
            val obj = JSONObject(trimmed)
            obj.optString("message").ifBlank {
                obj.optString("error").ifBlank { obj.optString("detail") }
            }
        }.getOrNull()
        if (!extracted.isNullOrBlank()) {
            return humanizePushError(extracted, isZh)
        }
    }
    val lower = trimmed.lowercase()
    return when {
        "unauthorized" in lower || "401" in lower ->
            if (isZh) "设备授权已失效，请重新配对或登录" else "Session expired. Please sign in or re-pair this device."
        "missing" in lower && "url" in lower ->
            if (isZh) "请填写有效的推送服务器地址" else "Please enter a valid server URL."
        "distributor" in lower ->
            if (isZh) "未选择或未安装有效的 UnifiedPush 分发器" else "Selected UnifiedPush distributor is unavailable."
        "timeout" in lower || "connect" in lower || "network" in lower ->
            if (isZh) "无法连接主机，请检查网络与主机地址" else "Cannot reach host. Check your network connection."
        trimmed.length > 140 -> trimmed.take(140) + "…"
        else -> trimmed
    }
}
