package dev.rokbot.app.ui.settings

import android.widget.Toast
import androidx.activity.compose.BackHandler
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
import dev.rokbot.app.data.model.BotMemoryEntry
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.detail.BotMarkdownEditorSheet
import dev.rokbot.app.ui.pairing.PairingScreen
import dev.rokbot.app.ui.plugins.LocalWorkbenchWebViewCache
import dev.rokbot.app.ui.plugins.PluginMarketplaceScreen
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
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
    onOpenWorkbench: ((String?) -> Unit)? = null,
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
    val workbenchWebViewCache = LocalWorkbenchWebViewCache.current

    var notifFreq by remember { mutableStateOf(repository.getCachedNotifFrequency()) }
    var showRevokeConfirm by remember { mutableStateOf(false) }
    var revokeFailureMessage by remember { mutableStateOf<String?>(null) }
    var revokingDevice by remember { mutableStateOf(false) }
    var showSignOutConfirm by remember { mutableStateOf(false) }
    var highlightedSection by remember(initialAnchor) { mutableStateOf(initialAnchor?.lowercase()) }

    var showAccountSwitcher by remember { mutableStateOf(false) }
    var showAddAccountLogin by remember { mutableStateOf(false) }
    var showPluginMarketplace by remember { mutableStateOf(false) }
    var showSharedMemorySheet by remember { mutableStateOf(false) }
    var showAboutSheet by remember { mutableStateOf(false) }
    var showOnboardingReplay by remember { mutableStateOf(false) }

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
        when (initialAnchor?.lowercase()) {
            "plugins-open" -> {
                showPluginMarketplace = true
                highlightedSection = null
            }
            "account-switcher" -> {
                showAccountSwitcher = true
                highlightedSection = null
            }
            "about-open" -> {
                showAboutSheet = true
                highlightedSection = null
            }
            else -> if (!initialAnchor.isNullOrBlank()) {
                delay(1200L)
                highlightedSection = null
            }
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
            }

            // 1. Preferences
            val appearanceLabel = when (state.appearance) {
                "light" -> tr("浅色", "Light")
                "dark" -> tr("深色", "Dark")
                else -> tr("跟随系统", "System")
            }
            val langLabel = friendlyLanguageLabel(readEffectiveLanguageKey(context, state.language))
            val freqLabel = when (notifFreq) {
                "task-complete" -> tr("仅任务完成", "Task complete")
                "attention-only", "action-needed" -> tr("仅需处理", "Needs attention")
                else -> tr("每条回复", "Every reply")
            }
            SectionLabel(tr("偏好设置", "Preferences"))
            InsetGroup(
                highlighted = highlightedSection in setOf(
                    "appearance", "theme", "avatar-style", "widget", "widgets", "widget-style",
                    "language", "haptics",
                    "streaming", "suggestions", "input-suggestions",
                    "proactive", "proactive-interaction", "tasks", "task-progress",
                    "notifications", "notification-sound", "sound", "push", "push-settings"
                )
            ) {
                InsetNavRow(
                    title = tr("外观与交互", "Appearance & Interaction"),
                    trailingText = "$appearanceLabel · $langLabel",
                    leadingIcon = Icons.Rounded.Palette,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.APPEARANCE) }
                )
                InsetDivider()
                val widgetStyleSummary = remember(highlightedSection, isZh) {
                    dev.rokbot.app.widget.WidgetDeckStore.loadStyle(context).surfaceLabel(isZh)
                }
                InsetNavRow(
                    title = tr("桌面小卡片", "Home Screen Widgets"),
                    trailingText = widgetStyleSummary,
                    leadingIcon = Icons.Rounded.Widgets,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.WIDGET_STYLE) }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("对话与流式", "Chat & Streaming"),
                    trailingText = if (state.streamingReplies) tr("流式开", "Streaming on") else tr("流式关", "Streaming off"),
                    leadingIcon = Icons.Rounded.AutoAwesome,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.INPUT_SUGGESTIONS) }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("主动互动", "Proactive"),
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
                InsetDivider()
                InsetNavRow(
                    title = tr("通知与音效", "Notifications & Sound"),
                    trailingText = if (!state.hostSettings.notifications.isEnabled) tr("已关闭", "Off") else freqLabel,
                    leadingIcon = Icons.Rounded.NotificationsNone,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.SOUND_PREVIEW) }
                )
            }

            // 2. Models & Safety
            SectionLabel(tr("模型与安全", "Models & Safety"))
            val activeDefaultModelLabel = remember(state.modelSummary) {
                val summary = state.modelSummary
                val defaultProfileId = summary?.defaultRoute?.profileId.orEmpty()
                summary?.profiles?.firstOrNull { it.id == defaultProfileId }?.let { prof ->
                    prof.name.ifBlank { prof.model }
                }
            }
            val toolPermLabel = when (state.hostSettings.localToolPermission) {
                "always" -> tr("始终允许", "Always")
                "never" -> tr("禁止", "Never")
                else -> tr("每次询问", "Ask")
            }
            InsetGroup(
                highlighted = highlightedSection in setOf(
                    "model", "models", "usage", "auto-review", "autoreview", "vault"
                )
            ) {
                if (!isMember) {
                    InsetNavRow(
                        title = tr("默认模型", "Default Model"),
                        subtitle = activeDefaultModelLabel ?: tr("默认模型路由与档案切换", "Default model route & profiles"),
                        leadingIcon = Icons.Rounded.Memory,
                        trailingIcon = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                        onClick = { onOpenSubpage(SettingsSubpageRoute.MODELS) }
                    )
                    InsetDivider()
                }
                InsetNavRow(
                    title = tr("用量统计", "Usage"),
                    leadingIcon = Icons.Rounded.BarChart,
                    onClick = onOpenUsage
                )
                if (!isMember) {
                    InsetDivider()
                    InsetNavRow(
                        title = tr("自动审查", "Auto Review"),
                        trailingText = if (state.hostSettings.autoReviewInstructions.isEnabled) {
                            "${tr("开", "On")} · $toolPermLabel"
                        } else {
                            tr("关", "Off")
                        },
                        leadingIcon = Icons.Rounded.VerifiedUser,
                        onClick = { onOpenSubpage(SettingsSubpageRoute.AUTO_REVIEW) }
                    )
                }
                InsetDivider()
                InsetNavRow(
                    title = tr("密钥保险库", "Vault Secrets"),
                    subtitle = tr("加密环境变量与全局 / Bot 密钥", "Encrypted env vars & global/Bot secrets"),
                    leadingIcon = Icons.Rounded.Key,
                    onClick = onOpenVault
                )
            }

            // 3. Extensions
            SectionLabel(tr("扩展与能力", "Extensions"))
            InsetGroup(
                highlighted = highlightedSection in setOf(
                    "plugins", "connectors", "coding-workbench", "computers", "device-tools"
                )
            ) {
                if (!isMember) {
                    InsetNavRow(
                        title = tr("插件市场与扩展", "Plugin Marketplace"),
                        subtitle = tr("UI 扩展、主题、斜杠命令与自定义清单", "UI extensions, themes, slash commands & manifests"),
                        leadingIcon = Icons.Rounded.Extension,
                        onClick = { showPluginMarketplace = true }
                    )
                    InsetDivider()
                    InsetNavRow(
                        title = tr("连接应用", "Connect apps"),
                        subtitle = tr("MCP、CUA 桌面操控与 OAuth 连接器", "MCP, Desktop CUA & OAuth connectors"),
                        leadingIcon = Icons.Rounded.Hub,
                        onClick = onOpenConnectors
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
                    title = tr("设备工具与权限", "Device Tools"),
                    subtitle = tr("日历、通讯录、定位、闹钟与通知权限", "Calendar, contacts, location, alarms & notifications"),
                    leadingIcon = Icons.Rounded.PermDeviceInformation,
                    onClick = onOpenDeviceTools
                )
            }

            // 4. System & Data
            SectionLabel(tr("系统与数据", "System & Data"))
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
            InsetGroup(
                highlighted = highlightedSection in setOf(
                    "memory", "shared-memory", "migrate", "timezone", "connection", "diagnostics", "updates", "about"
                )
            ) {
                InsetNavRow(
                    title = tr("长期记忆", "Memory"),
                    subtitle = tr("共享用户画像、自动提炼条目与归档", "Shared user memory, extracted items & archive"),
                    leadingIcon = Icons.Rounded.Psychology,
                    onClick = { showSharedMemorySheet = true }
                )
                InsetDivider()
                if (!isMember) {
                    InsetNavRow(
                        title = tr("数据与迁移", "Data & Migration"),
                        leadingIcon = Icons.Rounded.MoveToInbox,
                        onClick = { NativeActivityLauncher.launchMigrate(context) }
                    )
                    InsetDivider()
                }
                InsetNavRow(
                    title = tr("时区", "Time zone"),
                    trailingText = if (!state.hostSettings.userTimeZoneOverride) {
                        tr("自动", "Auto")
                    } else {
                        state.hostSettings.userTimeZone.ifBlank { ZoneId.systemDefault().id }
                    },
                    leadingIcon = Icons.Rounded.Public,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.TIMEZONE) }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("运行诊断", "Run Diagnostics"),
                    subtitle = tr("网络连通性、SSE、语音与测速诊断", "API, SSE, Voice, Tailcat & speed diagnostics"),
                    leadingIcon = Icons.Rounded.Troubleshoot,
                    onClick = { onOpenSubpage(SettingsSubpageRoute.DIAGNOSTICS) }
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
            }

            Spacer(Modifier.height(14.dp))
            InsetGroup {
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

    if (showSharedMemorySheet) {
        var content by remember { mutableStateOf("") }
        var entries by remember { mutableStateOf<List<BotMemoryEntry>>(emptyList()) }
        var loading by remember { mutableStateOf(true) }
        var saving by remember { mutableStateOf(false) }
        var dreaming by remember { mutableStateOf(false) }
        var loadError by remember { mutableStateOf<String?>(null) }
        var reloadNonce by remember { mutableIntStateOf(0) }

        var budgetChars by remember { mutableStateOf<Int?>(null) }
        var usedChars by remember { mutableStateOf<Int?>(null) }
        var externalProviderLabel by remember { mutableStateOf<String?>(null) }
        LaunchedEffect(reloadNonce) {
            loading = true
            loadError = null
            runCatching { repository.api.getSharedUserMemory() }
                .onSuccess { mem ->
                    content = mem.resolvedContent
                    entries = mem.allEntries
                    budgetChars = mem.budgetChars
                    usedChars = mem.usedChars
                    externalProviderLabel = mem.externalProviderLabel?.takeIf { it.isNotBlank() } ?: mem.externalProviderKind
                }
                .onFailure { err ->
                    loadError = err.message ?: if (isZh) "无法加载共享记忆" else "Couldn't load shared memory"
                }
            loading = false
        }

        BotMarkdownEditorSheet(
            title = tr("共享长期记忆", "Shared Memory"),
            subtitle = tr("跨 Bot 共享的用户画像与偏好", "Cross-Bot user profile & preferences"),
            initialContent = content,
            maxChars = 20_000,
            placeholder = tr("记录跨 Bot 共享的用户偏好与长期事实…", "Record durable user facts shared across Bots…"),
            loading = loading,
            saving = saving,
            loadError = loadError,
            memoryEntries = entries,
            budgetChars = budgetChars,
            usedChars = usedChars,
            externalProviderLabel = externalProviderLabel,
            dreaming = dreaming,
            onRunDream = {
                dreaming = true
                scope.launch {
                    runCatching { repository.api.runMemoryDream() }
                        .onSuccess { res ->
                            Toast.makeText(
                                context,
                                if (isZh) "Auto Dream 完成：合并 ${res.merged}，替代 ${res.superseded}，归档 ${res.archived}"
                                else "Auto Dream: ${res.merged} merged, ${res.superseded} superseded, ${res.archived} archived",
                                Toast.LENGTH_SHORT
                            ).show()
                            reloadNonce++
                        }
                        .onFailure {
                            haptics.reject()
                            Toast.makeText(context, if (isZh) "整理失败" else "Auto Dream failed", Toast.LENGTH_SHORT).show()
                        }
                    dreaming = false
                }
            },
            onTogglePinEntry = { entry ->
                scope.launch {
                    runCatching { repository.api.updateMemoryItem(id = entry.id, pinned = !entry.pinned) }
                        .onSuccess { updated -> entries = entries.map { if (it.id == updated.id) updated else it } }
                        .onFailure { haptics.reject() }
                }
            },
            onToggleArchiveEntry = { entry ->
                val nextStatus = if (entry.status == "active") "archived" else "active"
                scope.launch {
                    runCatching { repository.api.updateMemoryItem(id = entry.id, status = nextStatus) }
                        .onSuccess { updated -> entries = entries.map { if (it.id == updated.id) updated else it } }
                        .onFailure { haptics.reject() }
                }
            },
            onDeleteEntry = { entry ->
                scope.launch {
                    runCatching { repository.api.deleteMemoryItem(entry.id) }
                        .onSuccess { entries = entries.filterNot { it.id == entry.id } }
                        .onFailure { haptics.reject() }
                }
            },
            onAddMemoryEntry = { category, text ->
                scope.launch {
                    runCatching { repository.api.createMemoryItem(scope = "user", category = category, content = text) }
                        .onSuccess { created -> entries = listOf(created) + entries }
                        .onFailure { haptics.reject() }
                }
            },
            onReload = { reloadNonce++ },
            onDismiss = { showSharedMemorySheet = false },
            onSave = { nextContent ->
                saving = true
                scope.launch {
                    runCatching { repository.api.updateSharedUserMemory(nextContent) }
                        .onSuccess {
                            content = nextContent
                            saving = false
                            Toast.makeText(context, if (isZh) "共享记忆已保存" else "Shared memory saved", Toast.LENGTH_SHORT).show()
                        }
                        .onFailure {
                            saving = false
                            haptics.reject()
                            Toast.makeText(context, if (isZh) "保存失败" else "Save failed", Toast.LENGTH_SHORT).show()
                        }
                }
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
                        workbenchWebViewCache?.clearAndDestroy()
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
