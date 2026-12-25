package dev.rokbot.app.ui.settings

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.rounded.Logout
import androidx.compose.material.icons.automirrored.rounded.Rule
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.BuildConfig
import dev.rokbot.app.NativeActivityLauncher
import dev.rokbot.app.data.model.AutoReviewInstructions
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.pairing.PairingScreen
import dev.rokbot.app.ui.plugins.PluginMarketplaceScreen
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.app.ui.components.RokBotBackSwipeContainer
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.AppUpdater
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.UpdateManager
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.time.ZoneId

internal fun buildAutoReviewSettingsPatch(
    enabled: Boolean,
    current: AutoReviewInstructions
): JsonObject = buildJsonObject {
    putJsonObject("autoReviewInstructions") {
        put("isEnabled", enabled)
        putJsonArray("allowInstructions") {
            current.allowInstructions.forEach { add(it) }
        }
        putJsonArray("blockInstructions") {
            current.blockInstructions.forEach { add(it) }
        }
    }
}

@Composable
fun SettingsHomeScreen(
    repository: ChatRepository,
    gatewayUrl: String?,
    initialAnchor: String? = null,
    onClose: () -> Unit,
    onOpenSubpage: (SettingsSubpageRoute) -> Unit,
    onOpenConnectors: () -> Unit,
    onOpenAvatarStyle: () -> Unit,
    onOpenPairing: () -> Unit,
    onOpenUsage: () -> Unit = {},
    onOpenComputers: () -> Unit = {},
    onOpenPushSettings: () -> Unit = {},
    onOpenVault: () -> Unit = {},
    onOpenDeviceTools: () -> Unit = {},
    onOpenManageDevices: () -> Unit = {},
    onOpenUpdates: (() -> Unit)? = null,
    scrollRegistry: RouteScrollRegistry? = null,
    onSignedOut: () -> Unit
) {
    val state by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val isBackSwipePreview = LocalIsBackSwipePreview.current
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    var notifFreq by remember { mutableStateOf(repository.getCachedNotifFrequency()) }
    var showNotifFreqSheet by remember { mutableStateOf(false) }
    var showRevokeConfirm by remember { mutableStateOf(false) }
    var revokeFailureMessage by remember { mutableStateOf<String?>(null) }
    var revokingDevice by remember { mutableStateOf(false) }
    var showSignOutConfirm by remember { mutableStateOf(false) }
    var highlightedSection by remember(initialAnchor) { mutableStateOf(initialAnchor?.lowercase()) }

    var savingTz by remember { mutableStateOf(false) }
    val notificationPermLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission()
    ) { /* Result is reflected via OS notification settings / NotificationService. */ }
    var savingAutoReview by remember { mutableStateOf(false) }
    var savingNotif by remember { mutableStateOf(false) }
    var savingFreq by remember { mutableStateOf(false) }
    var sendingTestPush by remember { mutableStateOf(false) }
    var testPushPill by remember { mutableStateOf<Pair<Boolean, String>?>(null) }

    var showAccountSwitcher by remember { mutableStateOf(false) }
    var showAddAccountLogin by remember { mutableStateOf(false) }
    var showPluginMarketplace by remember { mutableStateOf(false) }
    var showAboutSheet by remember { mutableStateOf(false) }
    var showOnboardingReplay by remember { mutableStateOf(false) }

    fun toastMutationError(zhPrefix: String, enPrefix: String, err: Throwable) {
        haptics.reject()
        val prefix = if (isZh) zhPrefix else enPrefix
        val detail = err.message?.takeIf { it.isNotBlank() }
        Toast.makeText(context, if (detail != null) "$prefix: $detail" else prefix, Toast.LENGTH_LONG).show()
    }

    fun clearLocalSessionAndSignOut() {
        ConnectionHistory.forgetCurrent(context)
        Storage.clearCredentials(context)
        AppContextHolder.onPairingChanged()
        onSignedOut()
    }

    fun attemptRevokeDevice() {
        if (revokingDevice) return
        revokingDevice = true
        scope.launch {
            runCatching { repository.api.revokeDevice() }
                .onSuccess {
                    revokingDevice = false
                    haptics.confirm()
                    clearLocalSessionAndSignOut()
                }
                .onFailure { err ->
                    revokingDevice = false
                    haptics.reject()
                    revokeFailureMessage = err.message?.takeIf { it.isNotBlank() }
                        ?: if (isZh) "无法连接 Host 撤销设备令牌" else "Could not reach Host to revoke device token"
                }
        }
    }

    LaunchedEffect(initialAnchor) {
        if (!initialAnchor.isNullOrBlank()) {
            delay(1200L)
            highlightedSection = null
        }
    }

    LaunchedEffect(isBackSwipePreview) {
        if (isBackSwipePreview) return@LaunchedEffect
        runCatching { repository.api.getNotificationSettings() }
            .onSuccess {
                notifFreq = it.frequency
                repository.syncNotificationSettingsFromHost(it)
            }
    }

    val activeGatewayUrl = remember(gatewayUrl, state.savedAccounts, state.profile) {
        Storage.getGatewayUrl(context)?.takeIf { it.isNotBlank() } ?: gatewayUrl
    }
    val accountUsername = remember(state.profile.username, state.isPaired) {
        state.profile.username?.takeIf { it.isNotBlank() } ?: Storage.getAccountUsername(context).orEmpty()
    }
    val accountRole = remember(state.profile.role, state.isPaired) {
        state.profile.role?.takeIf { it.isNotBlank() } ?: Storage.getAccountRole(context).orEmpty()
    }
    val isMember = accountRole.equals("member", ignoreCase = true)

    val pageBg = if (colors.isDark) colors.bgPaper else colors.bgSidebar
    val scrollState = rememberScrollState(initial = scrollRegistry?.getOffset("settings") ?: 0)
    LaunchedEffect(scrollState, scrollRegistry, isBackSwipePreview) {
        if (!isBackSwipePreview && scrollRegistry != null) {
            snapshotFlow { scrollState.value }
                .collect { scrollRegistry.setOffset("settings", it) }
        }
    }
    DisposableEffect(scrollState, scrollRegistry, isBackSwipePreview) {
        onDispose {
            if (!isBackSwipePreview && scrollRegistry != null) {
                scrollRegistry.setOffset("settings", scrollState.value)
            }
        }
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
                    .verticalScroll(scrollState)
                    .padding(horizontal = 16.dp)
            ) {
                Spacer(Modifier.height(64.dp))

            // 1. Account & Usage
            InsetGroup(highlighted = highlightedSection == "account" || highlightedSection == "usage") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { onOpenSubpage(SettingsSubpageRoute.ACCOUNT_PROFILE) }
                        .padding(14.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    val profileUrl = state.profile.avatarDataUrl?.takeIf { it.isNotBlank() }
                    val displayLabel = state.profile.displayName.ifBlank {
                        Storage.getAccountDisplayName(context)?.takeIf { it.isNotBlank() }
                            ?: accountUsername.ifBlank { "RokBot" }
                    }
                    Box(modifier = Modifier.size(48.dp).clip(CircleShape)) {
                        SingleAvatarCore(
                            id = Storage.getDeviceId(context) ?: "user",
                            name = displayLabel,
                            avatarUrl = profileUrl,
                            size = 48.dp
                        )
                    }
                    Spacer(Modifier.width(12.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Text(
                                text = displayLabel,
                                color = colors.textPrimary,
                                fontSize = 17.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false)
                            )
                            if (accountRole.isNotBlank()) {
                                val isAdmin = accountRole.equals("admin", ignoreCase = true)
                                Surface(
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = if (isAdmin) colors.accent.copy(alpha = 0.12f) else colors.bgSurface2,
                                    border = null,
                                    shadowElevation = 0.dp,
                                    tonalElevation = 0.dp
                                ) {
                                    Text(
                                        text = if (isAdmin) tr("管理员", "Admin") else tr("成员", "Member"),
                                        color = colors.textPrimary,
                                        fontSize = 10.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp)
                                    )
                                }
                            }
                        }
                        val subParts = buildList {
                            if (accountUsername.isNotBlank()) add("@$accountUsername")
                            val hostText = state.profile.hostName?.takeIf { it.isNotBlank() }
                                ?: activeGatewayUrl?.takeIf { it.isNotBlank() }
                                ?: "RokBot Host"
                            add(hostText)
                        }
                        Text(
                            text = subParts.joinToString(" · "),
                            color = colors.textSecondary,
                            fontSize = 13.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                        contentDescription = null,
                        tint = colors.textMuted,
                        modifier = Modifier.size(18.dp)
                    )
                }
                InsetDivider()
                InsetNavRow(
                    title = tr("切换账号", "Switch Account"),
                    subtitle = tr(
                        "已保存 ${state.savedAccounts.size.coerceAtLeast(1)} 个账号 · 一键切换或添加账号",
                        "${state.savedAccounts.size.coerceAtLeast(1)} saved · Switch or add account"
                    ),
                    leadingIcon = Icons.Rounded.SwitchAccount,
                    onClick = { showAccountSwitcher = true }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("用量", "Usage"),
                    leadingIcon = Icons.Rounded.BarChart,
                    onClick = onOpenUsage
                )
            }

            // 2. Appearance & Interaction
            SectionLabel(tr("外观与交互", "Appearance & Interaction"))
            InsetGroup(highlighted = highlightedSection == "appearance" || highlightedSection == "avatar-style") {
                InsetNavRow(
                    title = tr("外观", "Appearance"),
                    trailingText = when (state.appearance) {
                        "light" -> tr("浅色", "Light")
                        "dark" -> tr("深色", "Dark")
                        else -> tr("跟随系统", "System")
                    },
                    leadingIcon = Icons.Rounded.Contrast,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.APPEARANCE) }
                )
                InsetDivider()
                val curAvatarStyle = BotAvatarStyle.fromId(state.avatarStyle)
                InsetNavRow(
                    title = tr("Bot 图标样式", "Bot Icon Style"),
                    trailingText = if (isZh) curAvatarStyle.nameZh else curAvatarStyle.nameEn,
                    leadingIcon = Icons.Rounded.Style,
                    onClick = onOpenAvatarStyle
                )
                InsetDivider()
                val effLang = readEffectiveLanguageKey(context, state.language)
                InsetNavRow(
                    title = tr("语言", "Language"),
                    trailingText = friendlyLanguageLabel(effLang, isZh),
                    leadingIcon = Icons.Rounded.Translate,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.LANGUAGE) }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("触感反馈", "Haptics"),
                    trailingText = if (state.hapticsEnabled) tr("开", "On") else tr("关", "Off"),
                    leadingIcon = Icons.Rounded.Vibration,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.HAPTICS) }
                )
            }

            // 3. Chat & AI
            SectionLabel(tr("对话与 AI", "Chat & AI"))
            val activeDefaultModelLabel = remember(state.modelSummary) {
                val summary = state.modelSummary
                val defaultProfileId = summary?.defaultRoute?.profileId.orEmpty()
                summary?.profiles?.firstOrNull { it.id == defaultProfileId }?.let { prof ->
                    prof.name.ifBlank { prof.model }
                }
            }
            InsetGroup(highlighted = highlightedSection == "model" || highlightedSection == "streaming") {
                InsetToggleRow(
                    title = tr("流式回答", "Streaming replies"),
                    subtitle = tr("开启后边生成边显示，关闭则完成后一次性展示（默认关闭）", "Stream replies live as they generate (default off)"),
                    checked = state.streamingReplies,
                    leadingIcon = Icons.Rounded.GraphicEq,
                    onCheckedChange = { enabled ->
                        haptics.tick()
                        repository.setStreamingReplies(enabled)
                    }
                )
                if (!isMember) {
                    InsetDivider()
                    InsetNavRow(
                        title = tr("模型", "Model"),
                        subtitle = activeDefaultModelLabel ?: tr("默认模型路由与档案切换", "Default model route & profiles"),
                        leadingIcon = Icons.Rounded.AutoAwesome,
                        trailingIcon = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                        onClick = { onOpenSubpage(SettingsSubpageRoute.MODELS) }
                    )
                }
                InsetDivider()
                InsetNavRow(
                    title = tr("输入建议", "Input suggestions"),
                    leadingIcon = Icons.Rounded.TipsAndUpdates,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.INPUT_SUGGESTIONS) }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("主动互动", "Proactive interaction"),
                    leadingIcon = Icons.Rounded.Bolt,
                    onClick = { NativeActivityLauncher.launchProactiveSettings(context) }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("任务进度看板", "Task Progress Board"),
                    subtitle = tr("查看并管理所有 Bot 的进行中任务", "Track and manage active tasks across Bots"),
                    leadingIcon = Icons.Rounded.Checklist,
                    onClick = { NativeActivityLauncher.launchTaskProgress(context) }
                )
                if (!isMember) {
                    InsetDivider()
                    InsetToggleRow(
                        title = tr("自动审查", "Auto review"),
                        checked = state.hostSettings.autoReviewInstructions.isEnabled,
                        leadingIcon = Icons.Rounded.VerifiedUser,
                        enabled = !savingAutoReview,
                        onCheckedChange = { enabled ->
                            savingAutoReview = true
                            scope.launch {
                                runCatching {
                                    repository.updateHostSettingsPatch(
                                        buildAutoReviewSettingsPatch(enabled, state.hostSettings.autoReviewInstructions)
                                    )
                                }.onSuccess {
                                    haptics.confirm()
                                }.onFailure { err ->
                                    toastMutationError("更新自动审查失败", "Failed to update auto review", err)
                                }
                                savingAutoReview = false
                            }
                        }
                    )
                    InsetDivider()
                    InsetNavRow(
                        title = tr("自动审查规则与权限", "Auto-review rules & permissions"),
                        trailingText = state.hostSettings.localToolPermission,
                        leadingIcon = Icons.AutoMirrored.Rounded.Rule,
                        onClick = { onOpenSubpage(SettingsSubpageRoute.AUTO_REVIEW) }
                    )
                }
            }

            // 4. Notifications
            SectionLabel(tr("通知", "Notifications"))
            InsetGroup(highlighted = highlightedSection == "notifications") {
                InsetToggleRow(
                    title = tr("通知", "Notifications"),
                    checked = state.hostSettings.notifications.isEnabled,
                    leadingIcon = Icons.Rounded.NotificationsNone,
                    enabled = !savingNotif,
                    onCheckedChange = { enabled ->
                        if (enabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                        ) {
                            notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                        }
                        savingNotif = true
                        scope.launch {
                            runCatching {
                                repository.setGlobalNotificationsEnabled(enabled)
                            }.onSuccess {
                                haptics.confirm()
                            }.onFailure { err ->
                                toastMutationError("更新通知开关失败", "Failed to update notifications", err)
                            }
                            savingNotif = false
                        }
                    }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("通知频率", "Frequency"),
                    trailingText = when (notifFreq) {
                        "task-complete" -> tr("仅任务完成", "Task complete only")
                        "attention-only", "action-needed" -> tr("仅需处理", "Needs attention only")
                        else -> tr("每条回复", "Every reply")
                    },
                    leadingIcon = Icons.Rounded.FilterList,
                    enabled = !savingFreq,
                    onClick = { showNotifFreqSheet = true }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("通知提示音", "Notification sound"),
                    trailingText = if (state.playNotificationSound) {
                        friendlySoundLabel(state.selectedSoundResName, isZh)
                    } else {
                        tr("静音", "Off")
                    },
                    leadingIcon = Icons.Rounded.MusicNote,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.SOUND_PREVIEW) }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("推送方式", "Push provider"),
                    leadingIcon = Icons.Rounded.NotificationsActive,
                    onClick = onOpenPushSettings
                )
                InsetDivider()
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable(enabled = !sendingTestPush) {
                            haptics.tick()
                            sendingTestPush = true
                            testPushPill = null
                            scope.launch {
                                runCatching { repository.api.sendTestPush() }
                                    .onSuccess {
                                        haptics.confirm()
                                        testPushPill = true to (if (isZh) "已发送 ✓" else "Sent ✓")
                                    }
                                    .onFailure { err ->
                                        haptics.reject()
                                        testPushPill = false to humanizePushError(err.message.orEmpty(), isZh)
                                    }
                                sendingTestPush = false
                            }
                        }
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Send,
                        contentDescription = null,
                        tint = colors.textSecondary,
                        modifier = Modifier.size(20.dp)
                    )
                    Spacer(Modifier.width(12.dp))
                    Text(
                        text = tr("发送测试推送", "Send test push"),
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        modifier = Modifier.weight(1f)
                    )
                    if (sendingTestPush) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            color = colors.accent,
                            strokeWidth = 2.dp
                        )
                    } else if (testPushPill != null) {
                        val (ok, msg) = testPushPill!!
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = (if (ok) colors.success else colors.danger).copy(alpha = 0.14f)
                        ) {
                            Text(
                                text = msg,
                                color = if (ok) colors.success else colors.danger,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                            )
                        }
                    } else {
                        Icon(
                            imageVector = Icons.Rounded.ChevronRight,
                            contentDescription = null,
                            tint = colors.textMuted,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }
            }

            // 5. Extensions & Tools
            SectionLabel(tr("扩展与工具", "Extensions & Tools"))
            InsetGroup(highlighted = highlightedSection == "plugins" || highlightedSection == "connectors" || highlightedSection == "computers" || highlightedSection == "migrate") {
                if (!isMember) {
                    InsetNavRow(
                        title = tr("连接应用", "Connect apps"),
                        subtitle = tr("MCP、CUA 桌面操控与 OAuth 连接器", "MCP, Desktop CUA & OAuth connectors"),
                        leadingIcon = Icons.Rounded.Hub,
                        onClick = onOpenConnectors
                    )
                    InsetDivider()
                    InsetNavRow(
                        title = tr("插件市场与扩展", "Plugin Marketplace"),
                        subtitle = tr("UI 扩展、主题、斜杠命令与自定义清单", "UI extensions, themes, slash commands & manifests"),
                        leadingIcon = Icons.Rounded.Extension,
                        onClick = { showPluginMarketplace = true }
                    )
                    InsetDivider()
                    InsetNavRow(
                        title = tr("编程工作台", "Coding workbench"),
                        leadingIcon = Icons.Rounded.Code,
                        onClick = { NativeActivityLauncher.launchPluginWorkbench(context) }
                    )
                    InsetDivider()
                }
                InsetNavRow(
                    title = tr("Bot 的电脑", "Bot computer"),
                    leadingIcon = Icons.Rounded.Computer,
                    onClick = onOpenComputers
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("密钥保险库", "Vault Secrets"),
                    subtitle = tr("加密环境变量与全局 / Bot 密钥", "Encrypted env vars & global/Bot secrets"),
                    leadingIcon = Icons.Rounded.Key,
                    onClick = onOpenVault
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("设备工具与权限", "Device Tools"),
                    subtitle = tr("日历、通讯录、定位、闹钟与通知权限", "Calendar, contacts, location, alarms & notifications"),
                    leadingIcon = Icons.Rounded.PermDeviceInformation,
                    onClick = onOpenDeviceTools
                )
                if (!isMember) {
                    InsetDivider()
                    InsetNavRow(
                        title = tr("导入记忆", "Import memory"),
                        leadingIcon = Icons.Rounded.MoveToInbox,
                        onClick = { NativeActivityLauncher.launchMigrate(context) }
                    )
                }
            }

            // 6. System (Timezone, Updates, About & Sign Out)
            SectionLabel(tr("系统", "System"))
            var updaterState by remember { mutableIntStateOf(AppUpdater.state()) }
            var updaterInfo by remember { mutableStateOf(AppUpdater.info()) }
            DisposableEffect(Unit) {
                val listener = Runnable {
                    updaterState = AppUpdater.state()
                    updaterInfo = AppUpdater.info()
                }
                AppUpdater.addListener(listener)
                onDispose { AppUpdater.removeListener(listener) }
            }
            val installedVerName = remember(context) {
                UpdateManager.getInstalledVersionName(context).ifBlank { BuildConfig.VERSION_NAME }
            }
            val updateTrailing = when (updaterState) {
                AppUpdater.STATE_READY -> updaterInfo?.availableVersionName?.takeIf { it.isNotBlank() }?.let {
                    tr("可安装 v$it", "Ready v$it")
                } ?: tr("可安装", "Ready")
                AppUpdater.STATE_AVAILABLE -> updaterInfo?.availableVersionName?.takeIf { it.isNotBlank() }?.let {
                    tr("新版本 v$it", "New v$it")
                } ?: tr("有新版本", "Update")
                AppUpdater.STATE_DOWNLOADING -> tr("下载中…", "Downloading…")
                else -> "v$installedVerName"
            }
            InsetGroup(highlighted = highlightedSection == "connection" || highlightedSection == "updates" || highlightedSection == "about" || highlightedSection == "timezone") {
                InsetToggleRow(
                    title = tr("自动设置时区", "Set time zone automatically"),
                    subtitle = tr("Bot 的电脑跟随本设备时区", "Your Bot's computer follows this device's time zone"),
                    checked = !state.hostSettings.userTimeZoneOverride,
                    leadingIcon = Icons.Rounded.Schedule,
                    enabled = !savingTz,
                    onCheckedChange = { auto ->
                        val tz = ZoneId.systemDefault().id
                        savingTz = true
                        scope.launch {
                            runCatching {
                                repository.updateHostSettingsPatch(buildJsonObject {
                                    put("userTimeZoneOverride", !auto)
                                    if (auto) put("userTimeZone", tz)
                                })
                            }.onSuccess {
                                haptics.confirm()
                            }.onFailure { err ->
                                toastMutationError("更新时区失败", "Failed to update time zone", err)
                            }
                            savingTz = false
                        }
                    }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("时区", "Time zone"),
                    trailingText = state.hostSettings.userTimeZone.ifBlank { ZoneId.systemDefault().id },
                    leadingIcon = Icons.Rounded.Public,
                    enabled = state.hostSettings.userTimeZoneOverride,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.TIMEZONE) }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("软件更新", "Software Update"),
                    trailingText = updateTrailing,
                    leadingIcon = Icons.Rounded.SystemUpdate,
                    onClick = {
                        if (onOpenUpdates != null) onOpenUpdates()
                        else NativeActivityLauncher.launchUpdates(context)
                    }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("关于", "About"),
                    subtitle = tr("版本信息、新手引导与许可", "Version info, onboarding replay & licenses"),
                    leadingIcon = Icons.Rounded.Info,
                    onClick = { showAboutSheet = true }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("退出登录", "Sign out"),
                    leadingIcon = Icons.AutoMirrored.Rounded.Logout,
                    titleColor = colors.danger,
                    trailingIcon = null,
                    onClick = { showSignOutConfirm = true }
                )
            }

            Spacer(Modifier.height(32.dp))
        }

            // Pinned frosted top header bar with [✕] + title (ref-11-settings.png)
            Box(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .fillMaxWidth()
                    .background(
                        Brush.verticalGradient(
                            colors = listOf(
                                pageBg,
                                pageBg.copy(alpha = 0.92f),
                                Color.Transparent
                            )
                        )
                    )
                    .padding(horizontal = 16.dp, vertical = 10.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    CircleIconButton(
                        icon = Icons.Rounded.Close,
                        contentDescription = tr("关闭", "Close"),
                        onClick = onClose
                    )
                    Spacer(Modifier.width(12.dp))
                    Text(
                        text = tr("设置", "Settings"),
                        color = colors.textPrimary,
                        fontSize = 19.sp,
                        fontWeight = FontWeight.Bold
                    )
                }
            }
        }
    }

    if (showNotifFreqSheet) {
        ModalBottomSheet(
            onDismissRequest = { showNotifFreqSheet = false },
            containerColor = colors.bgHeader,
            shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
        ) {
            Column(modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                Text(
                    text = tr("通知频率", "Notification Frequency"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.padding(bottom = 12.dp)
                )
                InsetGroup {
                    val options = listOf(
                        Triple("every-reply", tr("每条回复", "Every reply"), tr("Bot 每次回复都提醒", "Notify on every Bot reply")),
                        Triple("task-complete", tr("仅任务完成", "Task complete only"), tr("仅在长任务或回合完成时提醒", "Notify only when a task completes")),
                        Triple("attention-only", tr("仅需处理", "Needs attention only"), tr("仅在需要你审批或回答时提醒", "Notify only for approvals or questions"))
                    )
                    options.forEachIndexed { idx, (key, label, sub) ->
                        if (idx > 0) InsetDivider()
                        val selected = notifFreq == key || (key == "attention-only" && notifFreq == "action-needed")
                        InsetNavRow(
                            title = label,
                            subtitle = sub,
                            trailingIcon = if (selected) Icons.Rounded.Check else null,
                            onClick = {
                                haptics.tick()
                                showNotifFreqSheet = false
                                val previous = notifFreq
                                notifFreq = key
                                savingFreq = true
                                scope.launch {
                                    runCatching { repository.api.updateNotificationSettings(frequency = key) }
                                        .onSuccess {
                                            notifFreq = it.frequency
                                            haptics.confirm()
                                        }
                                        .onFailure { err ->
                                            notifFreq = previous
                                            toastMutationError("更新通知频率失败", "Failed to update notification frequency", err)
                                        }
                                    savingFreq = false
                                }
                            }
                        )
                    }
                }
                Spacer(Modifier.height(24.dp))
            }
        }
    }

    if (showRevokeConfirm) {
        AlertDialog(
            onDismissRequest = { if (!revokingDevice) showRevokeConfirm = false },
            containerColor = colors.bgCard,
            title = { Text(tr("撤销本设备？", "Revoke this device?"), color = colors.textPrimary) },
            text = { Text(tr("将向 Host 申请立即注销设备令牌，注销后需重新配对。", "Requests the Host to invalidate this device token immediately. You'll need to sign in again."), color = colors.textSecondary) },
            confirmButton = {
                TextButton(
                    enabled = !revokingDevice,
                    onClick = {
                        haptics.destructiveConfirm()
                        showRevokeConfirm = false
                        attemptRevokeDevice()
                    }
                ) {
                    Text(tr("撤销", "Revoke"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(enabled = !revokingDevice, onClick = { showRevokeConfirm = false }) {
                    Text(tr("取消", "Cancel"), color = colors.textSecondary)
                }
            }
        )
    }

    revokeFailureMessage?.let { errMsg ->
        AlertDialog(
            onDismissRequest = { revokeFailureMessage = null },
            containerColor = colors.bgCard,
            title = { Text(tr("无法通知 Host 撤销设备", "Could not revoke on Host"), color = colors.textPrimary) },
            text = {
                Text(
                    text = tr(
                        "服务端撤销失败（$errMsg）。你可以重试，或仅强制清除本地凭证（Host 侧令牌将在你下次于管理端移除前保持有效）。",
                        "Server revoke failed ($errMsg). You can retry, or force-clear only this device's local credentials (the Host token remains active until removed from Host)."
                    ),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    revokeFailureMessage = null
                    attemptRevokeDevice()
                }) {
                    Text(tr("重试", "Retry"), color = colors.textPrimary)
                }
            },
            dismissButton = {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TextButton(onClick = { revokeFailureMessage = null }) {
                        Text(tr("取消", "Cancel"), color = colors.textSecondary)
                    }
                    TextButton(onClick = {
                        revokeFailureMessage = null
                        clearLocalSessionAndSignOut()
                    }) {
                        Text(tr("强制清除本地", "Force Clear Local"), color = colors.danger)
                    }
                }
            }
        )
    }

    if (showSignOutConfirm) {
        AlertDialog(
            onDismissRequest = { showSignOutConfirm = false },
            containerColor = colors.bgCard,
            title = { Text(tr("退出登录？", "Sign out?"), color = colors.textPrimary) },
            text = { Text(tr("将清除本地设备凭证并返回配对页。", "Clears local credentials and returns to pairing."), color = colors.textSecondary) },
            confirmButton = {
                TextButton(onClick = {
                    haptics.destructiveConfirm()
                    showSignOutConfirm = false
                    clearLocalSessionAndSignOut()
                }) { Text(tr("退出", "Sign out"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(onClick = { showSignOutConfirm = false }) { Text(tr("取消", "Cancel"), color = colors.textSecondary) }
            }
        )
    }

    if (showAccountSwitcher) {
        AccountSwitcherSheet(
            repository = repository,
            state = state,
            onDismiss = { showAccountSwitcher = false },
            onAddNewAccount = {
                showAccountSwitcher = false
                showAddAccountLogin = true
            },
            onSwitched = {
                showAccountSwitcher = false
            },
            onSignedOut = {
                showAccountSwitcher = false
                onSignedOut()
            }
        )
    }

    if (showAboutSheet) {
        ModalBottomSheet(
            onDismissRequest = { showAboutSheet = false },
            containerColor = colors.bgHeader,
            shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    RokBotLivingLogo(state = RokBotLogoState.IDLE, size = 44.dp)
                    Spacer(Modifier.width(12.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text("RokBot Android", color = colors.textPrimary, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                        Text(
                            text = "v${BuildConfig.VERSION_NAME} · ${activeGatewayUrl ?: "RokBot Host"}",
                            color = colors.textSecondary,
                            fontSize = 12.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                InsetGroup {
                    InsetNavRow(
                        title = tr("重播新手引导", "Replay Onboarding Guide"),
                        subtitle = tr("再次查看 4 步产品功能介绍", "View the 4-step product walkthrough again"),
                        leadingIcon = Icons.Rounded.AutoStories,
                        onClick = {
                            showAboutSheet = false
                            showOnboardingReplay = true
                        }
                    )
                    InsetDivider()
                    InsetNavRow(
                        title = tr("版本与开源许可", "Version & Open Source Info"),
                        leadingIcon = Icons.Rounded.Info,
                        onClick = {
                            showAboutSheet = false
                            NativeActivityLauncher.launchAbout(context)
                        }
                    )
                }
                Spacer(Modifier.height(24.dp))
            }
        }
    }

    if (showOnboardingReplay) {
        OnboardingOverlay(
            onDismiss = {
                showOnboardingReplay = false
                repository.completeOnboarding()
            }
        )
    }

    if (showPluginMarketplace) {
        BackHandler(enabled = !isBackSwipePreview) { showPluginMarketplace = false }
        RokBotBackSwipeContainer(
            enabled = !isBackSwipePreview,
            onBack = { showPluginMarketplace = false }
        ) {
            Surface(
                modifier = Modifier.fillMaxSize(),
                color = colors.bgPaper
            ) {
                PluginMarketplaceScreen(
                    repository = repository,
                    onBack = { showPluginMarketplace = false },
                    onOpenConnectors = {
                        showPluginMarketplace = false
                        onOpenConnectors()
                    },
                    onOpenComputers = {
                        showPluginMarketplace = false
                        onOpenComputers()
                    }
                )
            }
        }
    }

    if (showAddAccountLogin) {
        BackHandler(enabled = !isBackSwipePreview) { showAddAccountLogin = false }
        RokBotBackSwipeContainer(
            enabled = !isBackSwipePreview,
            onBack = { showAddAccountLogin = false }
        ) {
            Surface(
                modifier = Modifier.fillMaxSize(),
                color = colors.bgPaper
            ) {
                PairingScreen(
                    repository = repository,
                    isModal = true,
                    forceLoginForm = true,
                    onPairedSuccess = {
                        showAddAccountLogin = false
                        repository.onPairingStateChanged()
                    },
                    onBack = { showAddAccountLogin = false },
                    onOpenAbout = { NativeActivityLauncher.launchAbout(context) }
                )
            }
        }
    }
}
