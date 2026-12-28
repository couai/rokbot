package dev.rokbot.app.ui.detail

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.NativeActivityLauncher
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.AutomationItem
import dev.rokbot.app.data.model.BotDetailCacheEntry
import dev.rokbot.app.data.model.ContextInspectionResponse
import dev.rokbot.app.data.model.ForeverBoxStatus
import dev.rokbot.app.data.model.ModelGetResponse
import dev.rokbot.app.data.model.ModelSummaryResponse
import dev.rokbot.app.data.model.SkillItem
import dev.rokbot.app.data.model.SkillRevision
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.LocalVoiceCallController
import dev.rokbot.app.ui.chat.QuickModelSwitcherSheet
import dev.rokbot.app.ui.chat.formatEffortLabel
import dev.rokbot.app.ui.chat.formatModelSwitchNotice
import dev.rokbot.app.ui.chat.resolveEffectiveBotModelState
import dev.rokbot.app.ui.chat.resolveEffortForProfileSwitch
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.plugins.PluginSlotHost
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/**
 * Formats token counts cleanly so sub-1000 values never collapse to `"0k"`:
 * e.g. `457 / 128K (0%)`, `1.2K / 128K (1%)`, `64K / 128K (50%)`.
 */
internal fun formatContextWindowLabel(usedTokens: Long, contextWindowTokens: Long): String {
    val safeUsed = usedTokens.coerceAtLeast(0L)
    val safeWindow = contextWindowTokens.coerceAtLeast(1L)
    val pct = ((safeUsed.toDouble() / safeWindow.toDouble()) * 100.0).roundToInt().coerceIn(0, 100)
    return "${formatCompactTokenCount(safeUsed)} / ${formatCompactTokenCount(safeWindow)} ($pct%)"
}

private fun formatCompactTokenCount(tokens: Long): String = when {
    tokens < 1_000L -> tokens.toString()
    tokens < 1_000_000L -> {
        if (tokens % 1_000L == 0L || tokens >= 10_000L) {
            "${tokens / 1_000L}K"
        } else {
            String.format(java.util.Locale.US, "%.1fK", tokens / 1_000.0)
        }
    }
    else -> {
        if (tokens % 1_000_000L == 0L) {
            "${tokens / 1_000_000L}M"
        } else {
            String.format(java.util.Locale.US, "%.1fM", tokens / 1_000_000.0)
        }
    }
}

/**
 * Maps vertical scroll offset `[startPx .. endPx]` (representing `72.dp .. 128.dp`) to `[0f .. 1f]`
 * for the pinned top-bar Bot title alpha reveal.
 */
internal fun computeScrollTitleRevealAlpha(
    scrollPx: Float,
    startPx: Float,
    endPx: Float
): Float {
    if (endPx <= startPx) return if (scrollPx >= endPx) 1f else 0f
    return ((scrollPx - startPx) / (endPx - startPx)).coerceIn(0f, 1f)
}

@Composable
fun BotDetailScreen(
    agentId: String,
    repository: ChatRepository,
    gatewayUrl: String?,
    onBack: () -> Unit,
    onOpenChat: (String) -> Unit,
    onOpenAvatarStyle: (String) -> Unit,
    onOpenToolsPermissions: (String) -> Unit,
    onDeleted: () -> Unit,
    onOpenUsage: (String) -> Unit = {},
    onOpenLibrary: (agentId: String, agentName: String?) -> Unit = { _, _ -> },
    onOpenSearch: (String) -> Unit = {},
    onOpenAutomations: (String) -> Unit = {},
    onOpenVault: (String) -> Unit = {},
    onOpenSkillDetail: (String, SkillItem) -> Unit = { _, _ -> },
    scrollRegistry: RouteScrollRegistry? = null
) {
    val homeState by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val isBackSwipePreview = LocalIsBackSwipePreview.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val liveGateway by repository.api.liveGatewayUrl.collectAsState()
    val effectiveGatewayUrl = remember(liveGateway, gatewayUrl, homeState.savedAccounts, homeState.profile) {
        selectEffectiveHttpGatewayUrl(liveGateway ?: gatewayUrl, dev.rokbot.nativeapp.Storage.getGatewayUrl(context))
    }

    val agent = remember(homeState.agents, agentId) {
        homeState.agents.find { it.id == agentId } ?: AgentSummary(id = agentId, name = agentId)
    }
    val globalAvatarStyle = remember(homeState.avatarStyle) {
        BotAvatarStyle.fromId(homeState.avatarStyle)
    }
    val resolvedAvatarStyle = remember(agent.avatarStyle, homeState.avatarStyle) {
        BotAvatarStyle.fromId(agent.avatarStyle?.takeIf { it.isNotBlank() } ?: homeState.avatarStyle)
    }
    val hasCustomPhoto = remember(agent.id, agent.avatarUrl, agent.avatarDataUrl, agent.avatarVersion, effectiveGatewayUrl) {
        !resolveAvatarUrl(agent, effectiveGatewayUrl).isNullOrBlank()
    }

    val cachedDetail = remember(agentId) { repository.getCachedBotDetail(agentId) }
    var boxStatus by remember(agentId) { mutableStateOf(cachedDetail?.boxStatus) }
    var contextInfo by remember(agentId) { mutableStateOf(cachedDetail?.contextInfo) }
    var modelSummaryError by remember { mutableStateOf<String?>(null) }
    var switchingModel by remember { mutableStateOf(false) }
    var automations by remember(agentId) { mutableStateOf(cachedDetail?.automations.orEmpty()) }
    var skills by remember(agentId) { mutableStateOf(cachedDetail?.skills.orEmpty()) }

    var showMoreMenu by remember { mutableStateOf(false) }
    var showEditSheet by remember { mutableStateOf(false) }
    var savingProfile by remember { mutableStateOf(false) }
    var avatarEditorTab by remember { mutableStateOf<AvatarEditorTab?>(null) }
    var showInstructionsDialog by remember { mutableStateOf(false) }
    var showMemorySheet by remember { mutableStateOf(false) }
    var showRoutinesSheet by remember { mutableStateOf(false) }
    var showSkillsSheet by remember { mutableStateOf(false) }
    var showSkillReviewsSheet by remember { mutableStateOf(false) }
    var showShareSheet by remember { mutableStateOf(false) }
    var showModelRouteSheet by remember { mutableStateOf(false) }
    var showMembersSheet by remember { mutableStateOf(false) }
    var showDeleteConfirm by remember { mutableStateOf(false) }
    var showCompactConfirm by remember { mutableStateOf(false) }
    var ensuringBox by remember { mutableStateOf(false) }
    var compacting by remember { mutableStateOf(false) }
    var duplicating by remember { mutableStateOf(false) }

    fun ok(zh: String, en: String) {
        haptics.confirm()
        context.detailToast(if (isZh) zh else en)
    }

    fun fail(err: Throwable?, zh: String, en: String) {
        haptics.reject()
        val prefix = if (isZh) zh else en
        val detail = err?.detailMessage("")?.takeIf { it.isNotBlank() }
        context.detailToast(if (detail != null) "$prefix: $detail" else prefix, long = true)
    }

    LaunchedEffect(agentId, isBackSwipePreview) {
        if (isBackSwipePreview) return@LaunchedEffect
        fun persistCache() {
            repository.putCachedBotDetail(
                agentId,
                BotDetailCacheEntry(
                    boxStatus = boxStatus,
                    contextInfo = contextInfo,
                    automations = automations,
                    skills = skills
                )
            )
        }
        if (!agent.isGroup) {
            launch {
                runCatching { repository.api.getForeverBoxStatus(agentId) }.getOrNull()?.let {
                    boxStatus = it
                    persistCache()
                }
            }
            launch {
                kotlinx.coroutines.delay(320L)
                repository.refreshModelSummary()
            }
        }
        launch {
            kotlinx.coroutines.delay(320L)
            runCatching { repository.api.getContextInspection(agentId) }.getOrNull()?.let {
                contextInfo = it
                persistCache()
            }
        }
        launch {
            kotlinx.coroutines.delay(320L)
            runCatching { repository.api.getAgentAutomations(agentId) }.getOrNull()?.let {
                automations = it
                persistCache()
            }
        }
        launch {
            kotlinx.coroutines.delay(320L)
            runCatching { repository.api.listAgentSkills(agentId) }.getOrNull()?.let {
                skills = it
                persistCache()
            }
        }
        launch {
            kotlinx.coroutines.delay(320L)
            repository.refreshPluginRuntime(agentId)
        }
    }

    val pageBg = if (colors.isDark) colors.bgPaper else colors.bgSidebar
    val scrollKey = "detail:$agentId"
    val scrollState = rememberScrollState(initial = scrollRegistry?.getOffset(scrollKey) ?: 0)
    LaunchedEffect(scrollState, scrollRegistry, scrollKey, isBackSwipePreview) {
        if (!isBackSwipePreview && scrollRegistry != null) {
            snapshotFlow { scrollState.value }
                .collect { scrollRegistry.setOffset(scrollKey, it) }
        }
    }
    DisposableEffect(scrollState, scrollRegistry, scrollKey, isBackSwipePreview) {
        onDispose {
            if (!isBackSwipePreview && scrollRegistry != null) {
                scrollRegistry.setOffset(scrollKey, scrollState.value)
            }
        }
    }
    val density = LocalDensity.current
    val revealStartPx = with(density) { 72.dp.toPx() }
    val revealEndPx = with(density) { 128.dp.toPx() }
    val topBarTitleAlpha by remember(revealStartPx, revealEndPx) {
        derivedStateOf {
            computeScrollTitleRevealAlpha(scrollState.value.toFloat(), revealStartPx, revealEndPx)
        }
    }
    val voiceCallController = LocalVoiceCallController.current
    val isPinned = agentId in homeState.hostSettings.pinnedAgentIds

    fun launchBotComputer() {
        if (ensuringBox || agent.isGroup) return
        ensuringBox = true
        scope.launch {
            runCatching { repository.api.ensureForeverBox(agentId) }
                .onSuccess { st ->
                    boxStatus = st
                    haptics.confirm()
                }
                .onFailure {
                    fail(it, "电脑启动失败，可在查看器中重试", "Couldn't start computer — retry in viewer")
                }
            ensuringBox = false
            runCatching { NativeActivityLauncher.launchComputerViewer(context, agentId, agent.name) }
                .onFailure { fail(it, "无法打开电脑查看器", "Couldn't open computer viewer") }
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

                // Hero section (1:1 ref-09-bot-detail.png + direct Tap-Avatar-to-Edit shortcut)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 8.dp, bottom = 14.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                val editAvatarDesc = tr("编辑头像", "Edit avatar")
                Box(
                    modifier = Modifier
                        .size(RokBotSize.detailAvatar + 8.dp)
                        .clickable {
                            haptics.tick()
                            avatarEditorTab = if (agent.isGroup || hasCustomPhoto) {
                                AvatarEditorTab.UPLOAD
                            } else {
                                AvatarEditorTab.BOT
                            }
                        }
                        .semantics { contentDescription = editAvatarDesc },
                    contentAlignment = Alignment.Center
                ) {
                    AgentAvatar(
                        agent = agent,
                        allAgents = homeState.agents,
                        gatewayUrl = effectiveGatewayUrl,
                        size = RokBotSize.detailAvatar,
                        showRunningDot = false,
                        modifier = Modifier.align(Alignment.Center)
                    )
                }
                Spacer(Modifier.height(14.dp))
                Text(
                    text = agent.name.ifBlank { agent.id },
                    color = colors.textPrimary,
                    fontSize = 24.sp,
                    fontWeight = FontWeight.Bold
                )
                if (agent.title.isNotBlank()) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = agent.title,
                        color = colors.textSecondary,
                        fontSize = 15.sp,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.padding(horizontal = 16.dp)
                    )
                }
                Spacer(Modifier.height(12.dp))
                Surface(
                    onClick = { showEditSheet = true },
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = colors.bgSurface2
                ) {
                    Text(
                        text = tr("编辑", "Edit"),
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp)
                    )
                }

                Spacer(Modifier.height(14.dp))

                // Hero quick-action pills: Voice, Search, Mute, Pin, Computer
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .holdBackSwipeWhileDragging()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    if (!agent.isGroup) {
                        HeroQuickActionPill(
                            icon = Icons.Rounded.Call,
                            label = tr("通话", "Voice"),
                            onClick = {
                                haptics.tick()
                                if (voiceCallController != null) {
                                    voiceCallController.startOrExpandCall(agent, homeState.agents, gatewayUrl)
                                } else {
                                    fail(null, "语音通话当前不可用", "Voice call unavailable")
                                }
                            }
                        )
                    }
                    HeroQuickActionPill(
                        icon = Icons.Rounded.Search,
                        label = tr("搜索", "Search"),
                        onClick = {
                            haptics.tick()
                            onOpenSearch(agentId)
                        }
                    )
                    HeroQuickActionPill(
                        icon = if (agent.notifyOnUpdatesEnabled) Icons.Rounded.NotificationsNone else Icons.Rounded.NotificationsOff,
                        label = if (agent.notifyOnUpdatesEnabled) tr("静音", "Mute") else tr("已静音", "Muted"),
                        active = !agent.notifyOnUpdatesEnabled,
                        onClick = {
                            val nextEnabled = !agent.notifyOnUpdatesEnabled
                            haptics.tick()
                            scope.launch {
                                runCatching { repository.setAgentNotify(agentId, nextEnabled) }
                                    .onSuccess {
                                        if (nextEnabled) ok("已开启此 Bot 通知", "Notifications unmuted")
                                        else ok("已静音此 Bot 通知", "Notifications muted")
                                    }
                                    .onFailure { fail(it, "更新通知失败", "Couldn't update mute state") }
                            }
                        }
                    )
                    HeroQuickActionPill(
                        icon = Icons.Rounded.PushPin,
                        label = if (isPinned) tr("已置顶", "Pinned") else tr("置顶", "Pin"),
                        active = isPinned,
                        onClick = {
                            haptics.tick()
                            scope.launch {
                                runCatching { repository.togglePinAgent(agentId) }
                                    .onSuccess {
                                        if (!isPinned) ok("已置顶到首页", "Pinned to Home")
                                        else ok("已取消置顶", "Unpinned")
                                    }
                                    .onFailure { fail(it, "置顶失败", "Couldn't update pin") }
                            }
                        }
                    )
                    if (!agent.isGroup) {
                        HeroQuickActionPill(
                            icon = Icons.Rounded.Computer,
                            label = tr("电脑", "Computer"),
                            busy = ensuringBox,
                            onClick = {
                                haptics.tick()
                                launchBotComputer()
                            }
                        )
                    }
                }
            }

            // Group Members Card (Groups only)
            if (agent.isGroup) {
                InsetGroup {
                    val memberNames = agent.memberIds.mapNotNull { id ->
                        homeState.agents.find { it.id == id }?.name
                    }
                    InsetNavRow(
                        title = tr("群成员 (${agent.memberIds.size}/6)", "Members (${agent.memberIds.size}/6)"),
                        subtitle = memberNames.joinToString(", ").ifBlank { tr("点击管理成员", "Tap to manage members") },
                        leadingIcon = Icons.Rounded.Groups,
                        onClick = { showMembersSheet = true }
                    )
                }
                Spacer(Modifier.height(12.dp))
            }

            // Section 1: Model & Status (1:1 ref-09-bot-detail.png)
            SectionLabel(tr("模型与状态", "Model & Status"))
            InsetGroup {
                if (!agent.isGroup) {
                    val effectiveModel = remember(agentId, homeState.modelSummary, isZh) {
                        resolveEffectiveBotModelState(
                            agentId = agentId,
                            isGroup = false,
                            summary = homeState.modelSummary,
                            isZh = isZh
                        )
                    }
                    val effortSuffix = if (effectiveModel.activeEffort != "default") {
                        " · ${formatEffortLabel(effectiveModel.activeEffort, isZh)}"
                    } else ""
                    val modelSubtitle = when {
                        effectiveModel.isOverridden && effectiveModel.activeProfile != null ->
                            "${effectiveModel.displayLabel}$effortSuffix"
                        effectiveModel.defaultProfile != null ->
                            tr("跟随默认 (${effectiveModel.displayLabel}$effortSuffix)", "Follow default (${effectiveModel.displayLabel}$effortSuffix)")
                        else -> tr("跟随默认", "Follow default")
                    }
                    InsetNavRow(
                        title = tr("模型", "Model"),
                        subtitle = modelSubtitle,
                        onClick = { showModelRouteSheet = true }
                    )
                    InsetDivider()
                    InsetNavRow(
                        title = tr("用量", "Usage"),
                        subtitle = tr("查看 Token 用量与请求统计", "View token usage & requests"),
                        onClick = { onOpenUsage(agentId) }
                    )
                    InsetDivider()
                }

                // Context Window with exact < 1000 token formatting
                val ctx = contextInfo
                val contextSubtitle = if (ctx != null && ctx.contextWindowTokens > 0L) {
                    formatContextWindowLabel(ctx.usedTokens, ctx.contextWindowTokens)
                } else {
                    tr("查看上下文占用与摘要", "Inspect context usage & summary")
                }
                InsetNavRow(
                    title = tr("上下文窗口", "Context Window"),
                    subtitle = contextSubtitle,
                    onClick = {
                        runCatching { NativeActivityLauncher.launchBotContext(context, agentId, agent.name) }
                            .onFailure { fail(it, "无法打开上下文", "Couldn't open Context") }
                    }
                )
                if (ctx != null && ctx.contextWindowTokens > 0L) {
                    val ratio = (ctx.usedTokens.toFloat() / ctx.contextWindowTokens.toFloat()).coerceIn(0f, 1f)
                    LinearProgressIndicator(
                        progress = { ratio },
                        color = if (ratio > 0.85f) colors.warning else colors.accent,
                        trackColor = colors.bgSurface2,
                        gapSize = 0.dp,
                        drawStopIndicator = {},
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 16.dp, end = 16.dp, bottom = 10.dp)
                            .height(4.dp)
                    )
                }

                InsetDivider()

                // Task Progress (ref-09!)
                val taskSubtitle = agent.activeProgress?.summary?.takeIf { it.isNotBlank() }
                    ?: agent.activeProgress?.title?.takeIf { it.isNotBlank() }
                    ?: tr("查看任务进度与后台状态", "View task progress & background status")
                InsetNavRow(
                    title = tr("任务进度", "Task Progress"),
                    subtitle = taskSubtitle,
                    onClick = {
                        runCatching { launchTaskProgressFor(context, agentId, agent.name) }
                            .onFailure { fail(it, "无法打开任务进度", "Couldn't open Task Progress") }
                    }
                )

                if (!agent.isGroup) {
                    InsetDivider()
                    // Proactive Interaction (ref-09!)
                    InsetNavRow(
                        title = tr("主动互动", "Proactive Interaction"),
                        subtitle = tr("配置主动关怀、频率与人设", "Configure proactive check-ins & persona"),
                        onClick = {
                            runCatching { launchProactiveSettingsFor(context, agentId, agent.name) }
                                .onFailure { fail(it, "无法打开主动互动设置", "Couldn't open Proactive Interaction") }
                        }
                    )
                }
            }

            Spacer(Modifier.height(16.dp))

            // Card 2 (ref-09): Library, Computer (non-group), Routines
            InsetGroup {
                InsetNavRow(
                    title = tr("资料库", "Library"),
                    leadingIcon = Icons.Rounded.FolderOpen,
                    onClick = { onOpenLibrary(agentId, agent.name) }
                )
                if (!agent.isGroup) {
                    InsetDivider()
                    val boxLabel = when {
                        ensuringBox -> tr("启动中…", "Starting…")
                        boxStatus?.state == "running" -> tr("运行中", "Running")
                        boxStatus?.state == "starting" -> tr("启动中", "Starting")
                        else -> tr("空闲", "Idle")
                    }
                    InsetNavRow(
                        title = tr("电脑", "Computer"),
                        trailingText = boxLabel,
                        leadingIcon = Icons.Rounded.Computer,
                        enabled = !ensuringBox,
                        onClick = { launchBotComputer() }
                    )
                    if (ensuringBox) {
                        LinearProgressIndicator(
                            color = colors.accent,
                            trackColor = colors.bgSurface2,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 16.dp, end = 16.dp, bottom = 10.dp)
                                .height(3.dp)
                        )
                    }
                }
                InsetDivider()
                InsetNavRow(
                    title = tr("例行任务", "Routines"),
                    trailingText = if (automations.isNotEmpty()) "${automations.size}" else null,
                    leadingIcon = Icons.Rounded.Schedule,
                    onClick = { showRoutinesSheet = true }
                )
            }

            Spacer(Modifier.height(16.dp))

            // Card 3 (ref-09): Instructions, Memory, Skills, Tools & Permissions, Appearance Style (Bots only)
            InsetGroup {
                InsetNavRow(
                    title = tr("指令", "Instructions"),
                    subtitle = stripMarkdownForSubtitle(agent.description).takeIf { it.isNotBlank() }
                        ?: tr("点击设置 Bot 人设与指令", "Tap to set instructions"),
                    leadingIcon = Icons.Rounded.Description,
                    onClick = { showInstructionsDialog = true }
                )
                if (!agent.isGroup) {
                    InsetDivider()
                    InsetNavRow(
                        title = tr("记忆", "Memory"),
                        subtitle = tr("查看与编辑 Bot 的长期记忆", "View & edit Bot's long-term memory"),
                        leadingIcon = Icons.Rounded.AutoStories,
                        onClick = {
                            haptics.tick()
                            showMemorySheet = true
                        }
                    )
                }
                InsetDivider()
                InsetNavRow(
                    title = tr("技能", "Skills"),
                    trailingText = if (skills.isNotEmpty()) "${skills.size}" else null,
                    leadingIcon = Icons.Rounded.Psychology,
                    onClick = { showSkillsSheet = true }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("工具与权限", "Tools & Permissions"),
                    leadingIcon = Icons.Rounded.Tune,
                    onClick = { onOpenToolsPermissions(agentId) }
                )
                InsetDivider()
                InsetNavRow(
                    title = tr("密钥保险库", "Vault Secrets"),
                    subtitle = tr("管理此 Bot 的加密环境变量与密钥", "Manage encrypted secrets for this Bot"),
                    leadingIcon = Icons.Rounded.Key,
                    onClick = { onOpenVault(agentId) }
                )
                if (!agent.isGroup) {
                    InsetDivider()
                    InsetNavRow(
                        title = tr("外观样式", "Appearance Style"),
                        trailingText = if (isZh) resolvedAvatarStyle.nameZh else resolvedAvatarStyle.nameEn,
                        leadingIcon = Icons.Rounded.Palette,
                        onClick = {
                            haptics.tick()
                            onOpenAvatarStyle(agentId)
                        }
                    )
                }
            }

            Spacer(Modifier.height(16.dp))

            // Card 4: Compact context & Notifications
            InsetGroup {
                InsetNavRow(
                    title = if (compacting) tr("正在压缩上下文…", "Compacting context…") else tr("立即压缩上下文", "Compact context now"),
                    leadingIcon = Icons.Rounded.Compress,
                    trailingIcon = null,
                    enabled = !compacting,
                    onClick = { showCompactConfirm = true }
                )
                if (compacting) {
                    LinearProgressIndicator(
                        color = colors.accent,
                        trackColor = colors.bgSurface2,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 16.dp, end = 16.dp, bottom = 10.dp)
                            .height(3.dp)
                    )
                }
                InsetDivider()
                InsetToggleRow(
                    title = tr("通知", "Notifications"),
                    subtitle = tr("当 Bot 完成或等待你时通知", "Get notified when this Bot finishes or is waiting for you"),
                    checked = agent.notifyOnUpdatesEnabled,
                    leadingIcon = Icons.Rounded.NotificationsNone,
                    onCheckedChange = { enabled ->
                        scope.launch {
                            runCatching { repository.setAgentNotify(agentId, enabled) }
                                .onSuccess {
                                    if (enabled) ok("已开启此 Bot 的通知", "Notifications on for this Bot")
                                    else ok("已关闭此 Bot 的通知", "Notifications off for this Bot")
                                }
                                .onFailure { fail(it, "通知设置失败", "Couldn't update notifications") }
                        }
                    }
                )
            }

            Spacer(Modifier.height(16.dp))

            PluginSlotHost(
                slotName = "botDetail.sections",
                repository = repository,
                agentId = agentId
            )

            Spacer(Modifier.height(32.dp))
        }

            // Pinned frosted top header bar: [ < Back | ... More ] matching ref-09-bot-detail.png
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
                        icon = Icons.AutoMirrored.Rounded.ArrowBack,
                        contentDescription = tr("返回", "Back"),
                        onClick = onBack
                    )
                    Text(
                        text = agent.name.ifBlank { agent.id },
                        color = colors.textPrimary,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .weight(1f)
                            .padding(horizontal = 12.dp)
                            .graphicsLayer { alpha = topBarTitleAlpha }
                    )
                    Box {
                        CircleIconButton(
                            icon = Icons.Rounded.MoreHoriz,
                            contentDescription = tr("更多", "More"),
                            onClick = { showMoreMenu = true }
                        )
                        DropdownMenu(
                            expanded = showMoreMenu,
                            onDismissRequest = { showMoreMenu = false },
                            containerColor = colors.bgCard
                        ) {
                            DropdownMenuItem(
                                text = { Text(tr("编辑资料", "Edit profile")) },
                                leadingIcon = { Icon(Icons.Rounded.Edit, contentDescription = null) },
                                onClick = {
                                    showMoreMenu = false
                                    showEditSheet = true
                                }
                            )
                            if (!agent.isGroup) {
                                DropdownMenuItem(
                                    text = { Text(tr("分享模板", "Share Template")) },
                                    leadingIcon = { Icon(Icons.Rounded.IosShare, contentDescription = null) },
                                    onClick = {
                                        showMoreMenu = false
                                        showShareSheet = true
                                    }
                                )
                                DropdownMenuItem(
                                    text = { Text(tr("复制 Bot", "Duplicate")) },
                                    leadingIcon = { Icon(Icons.Rounded.ContentCopy, contentDescription = null) },
                                    enabled = !duplicating,
                                    onClick = {
                                        showMoreMenu = false
                                        duplicating = true
                                        scope.launch {
                                            runCatching { repository.api.duplicateAgent(agentId) }
                                                .onSuccess { dup ->
                                                    runCatching { repository.refreshHomeFromHost() }
                                                    ok(
                                                        "已复制为「${dup.name.ifBlank { dup.id }}」",
                                                        "Duplicated as \"${dup.name.ifBlank { dup.id }}\""
                                                    )
                                                    if (dup.id.isNotBlank()) onOpenChat(dup.id)
                                                }
                                                .onFailure { fail(it, "复制失败", "Duplicate failed") }
                                            duplicating = false
                                        }
                                    }
                                )
                            }
                            DropdownMenuItem(
                                text = {
                                    Text(
                                        if (agent.isGroup) tr("删除群聊", "Delete group") else tr("删除 Bot", "Delete"),
                                        color = colors.danger
                                    )
                                },
                                leadingIcon = {
                                    Icon(Icons.Rounded.DeleteOutline, contentDescription = null, tint = colors.danger)
                                },
                                onClick = {
                                    showMoreMenu = false
                                    showDeleteConfirm = true
                                }
                            )
                        }
                    }
                }
            }
        }
    }

    if (showEditSheet) {
        EditBotProfileSheet(
            agent = agent,
            allAgents = homeState.agents,
            gatewayUrl = gatewayUrl,
            repository = repository,
            saving = savingProfile,
            onDismiss = { showEditSheet = false },
            onOpenAvatarEditor = { tab ->
                avatarEditorTab = tab
            },
            onSave = { draft ->
                savingProfile = true
                scope.launch {
                    runCatching {
                        repository.api.saveBotProfileSingleWrite(
                            agentId = agentId,
                            name = draft.name,
                            title = draft.title,
                            description = draft.description
                        )
                        if (!agent.isGroup && draft.voiceChanged) {
                            repository.saveBotVoicePreference(
                                agentId = agentId,
                                voiceId = draft.voiceId,
                                speed = draft.voiceSpeed
                            )
                            repository.api.setVoicePreference(
                                agentId = agentId,
                                voiceId = draft.voiceId,
                                speed = draft.voiceSpeed
                            )
                        }
                        repository.refreshHomeFromHost()
                    }.onSuccess {
                        showEditSheet = false
                        ok("资料已保存", "Profile saved")
                    }.onFailure {
                        fail(it, "保存失败", "Save failed")
                    }
                    savingProfile = false
                }
            }
        )
    }

    avatarEditorTab?.let { initialTab ->
        BotAvatarEditorSheet(
            agent = agent,
            allAgents = homeState.agents,
            gatewayUrl = gatewayUrl,
            globalAvatarStyle = globalAvatarStyle,
            repository = repository,
            initialTab = initialTab,
            onDismiss = { avatarEditorTab = null },
            onSaved = { zh, en ->
                avatarEditorTab = null
                ok(zh, en)
            }
        )
    }

    if (showInstructionsDialog) {
        var savingInstructions by remember { mutableStateOf(false) }
        BotMarkdownEditorSheet(
            title = tr("指令", "Instructions"),
            subtitle = agent.name.ifBlank { agent.id },
            initialContent = agent.description,
            maxChars = 8_000,
            placeholder = tr("使用 Markdown 编写 Bot 的人设、目标与行为指令…", "Write Bot persona & instructions in Markdown…"),
            saving = savingInstructions,
            onDismiss = { showInstructionsDialog = false },
            onSave = { desc ->
                savingInstructions = true
                scope.launch {
                    runCatching {
                        repository.api.updateAgent(agentId, description = desc)
                        repository.refreshHomeFromHost()
                    }
                        .onSuccess {
                            savingInstructions = false
                            showInstructionsDialog = false
                            ok("指令已保存", "Instructions saved")
                        }
                        .onFailure {
                            savingInstructions = false
                            fail(it, "指令保存失败", "Couldn't save instructions")
                        }
                }
            }
        )
    }

    if (showMemorySheet) {
        BotMemorySheet(
            agentId = agentId,
            agentName = agent.name.ifBlank { agent.id },
            repository = repository,
            onDismiss = { showMemorySheet = false },
            onSaved = { zh, en ->
                showMemorySheet = false
                ok(zh, en)
            }
        )
    }

    if (showRoutinesSheet) {
        RoutinesCrudSheet(
            agentId = agentId,
            gatewayUrl = effectiveGatewayUrl,
            automations = automations,
            repository = repository,
            onAutomationsChanged = { automations = it },
            onOpenFullScreen = { onOpenAutomations(agentId) },
            onDismiss = { showRoutinesSheet = false }
        )
    }

    if (showSkillsSheet) {
        SkillsManagementSheet(
            agentId = agentId,
            skills = skills,
            repository = repository,
            onSkillsChanged = { skills = it },
            onOpenSkillDetail = { sk ->
                showSkillsSheet = false
                onOpenSkillDetail(agentId, sk)
            },
            onOpenReviewQueue = {
                showSkillsSheet = false
                showSkillReviewsSheet = true
            },
            onDismiss = { showSkillsSheet = false }
        )
    }

    if (showSkillReviewsSheet) {
        SkillReviewQueueSheet(
            agentId = agentId,
            repository = repository,
            onDismiss = { showSkillReviewsSheet = false },
            onResolved = {
                scope.launch {
                    skills = runCatching { repository.api.listAgentSkills(agentId) }.getOrDefault(skills)
                }
            }
        )
    }

    if (showShareSheet) {
        BotShareSheet(
            agent = agent,
            repository = repository,
            gatewayUrl = effectiveGatewayUrl,
            onDismiss = { showShareSheet = false },
            onImported = { created ->
                showShareSheet = false
                if (created.id.isNotBlank()) onOpenChat(created.id)
            }
        )
    }

    if (showModelRouteSheet) {
        val effectiveModel = resolveEffectiveBotModelState(
            agentId = agentId,
            isGroup = agent.isGroup,
            summary = homeState.modelSummary,
            isZh = isZh
        )
        QuickModelSwitcherSheet(
            agentName = agent.name.ifBlank { agent.id },
            summary = homeState.modelSummary,
            state = effectiveModel,
            isBusy = switchingModel,
            errorMessage = modelSummaryError,
            onSelectProfile = { profileId, effort ->
                if (switchingModel) return@QuickModelSwitcherSheet
                switchingModel = true
                modelSummaryError = null
                scope.launch {
                    val res = repository.switchBotModelRoute(agentId, profileId, effort)
                    switchingModel = false
                    res.onSuccess { resp ->
                        val targetName = homeState.modelSummary?.profiles
                            ?.firstOrNull { it.id == profileId }
                            ?.let { it.name.ifBlank { it.model } }
                        val msg = formatModelSwitchNotice(resp, targetName, isZh)
                        haptics.confirm()
                        context.detailToast(msg)
                        showModelRouteSheet = false
                    }.onFailure { err ->
                        haptics.reject()
                        modelSummaryError = err.detailMessage(
                            if (isZh) "模型切换失败" else "Couldn't change model"
                        )
                    }
                }
            },
            onSelectEffort = { effort ->
                val currentProfileId = effectiveModel.activeProfile?.id ?: return@QuickModelSwitcherSheet
                if (switchingModel) return@QuickModelSwitcherSheet
                switchingModel = true
                modelSummaryError = null
                scope.launch {
                    val res = repository.switchBotModelRoute(agentId, currentProfileId, effort)
                    switchingModel = false
                    res.onSuccess { resp ->
                        val msg = formatModelSwitchNotice(resp, effectiveModel.displayLabel, isZh)
                        haptics.confirm()
                        context.detailToast(msg)
                    }.onFailure { err ->
                        haptics.reject()
                        modelSummaryError = err.detailMessage(
                            if (isZh) "推理强度切换失败" else "Couldn't change reasoning effort"
                        )
                    }
                }
            },
            onRefresh = {
                scope.launch { repository.refreshModelSummary() }
            },
            onDismiss = {
                modelSummaryError = null
                showModelRouteSheet = false
            },
            canEditDefaultRoute = homeState.modelSummary?.canEditDefaultRoute == true,
            onEnableCustomModel = if (homeState.modelSummary?.canEditDefaultRoute == true) {
                { pvId, mdId, disp, ctx ->
                    val newPid = repository.api.enableCustomModelProfile(pvId, mdId, disp, ctx)
                    if (!newPid.isNullOrBlank()) {
                        repository.switchBotModelRoute(agentId, newPid, "default")
                        repository.refreshModelSummary()
                        showModelRouteSheet = false
                    }
                }
            } else null,
            onRefreshOAuth = { prof ->
                runCatching {
                    repository.api.refreshModelOAuth(
                        profileId = prof.id,
                        providerId = prof.providerId.takeIf { it.isNotBlank() }
                    )
                    repository.refreshModelSummary()
                    Unit
                }
            }
        )
    }

    if (showMembersSheet) {
        GroupMembersPickerSheet(
            allBots = homeState.agents.filter { !it.isGroup },
            allAgents = homeState.agents,
            gatewayUrl = gatewayUrl,
            initialMemberIds = agent.memberIds,
            onDismiss = { showMembersSheet = false },
            onSave = { selected ->
                showMembersSheet = false
                scope.launch {
                    runCatching {
                        repository.api.setGroupMembers(agentId, selected)
                        repository.refreshHomeFromHost()
                    }
                        .onSuccess { ok("群成员已更新（${selected.size} 个）", "Members updated (${selected.size})") }
                        .onFailure { fail(it, "群成员更新失败", "Couldn't update members") }
                }
            }
        )
    }

    if (showCompactConfirm) {
        AlertDialog(
            onDismissRequest = { showCompactConfirm = false },
            containerColor = colors.bgCard,
            title = { Text(tr("立即压缩上下文？", "Compact context now?"), color = colors.textPrimary) },
            text = {
                Text(
                    tr(
                        "将立即对此 Bot 的上下文生成摘要（原始对话记录会保留，会消耗少量模型 Token）。",
                        "Summarizes this Bot's context immediately (the original transcript is kept; uses a few model tokens)."
                    ),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showCompactConfirm = false
                    compacting = true
                    scope.launch {
                        runCatching { repository.api.compactContext(agentId) }
                            .onSuccess {
                                contextInfo = runCatching { repository.api.getContextInspection(agentId) }.getOrNull() ?: contextInfo
                                ok("上下文已压缩", "Context compacted")
                            }
                            .onFailure { fail(it, "压缩失败", "Compaction failed") }
                        compacting = false
                    }
                }) { Text(tr("压缩", "Compact")) }
            },
            dismissButton = {
                TextButton(onClick = { showCompactConfirm = false }) { Text(tr("取消", "Cancel")) }
            }
        )
    }

    if (showDeleteConfirm) {
        var deleting by remember { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { if (!deleting) showDeleteConfirm = false },
            containerColor = colors.bgCard,
            title = {
                Text(
                    if (agent.isGroup) tr("删除群聊？", "Delete group?") else tr("删除 Bot？", "Delete Bot?"),
                    color = colors.textPrimary
                )
            },
            text = { Text(tr("将永久删除 ${agent.name}。", "This permanently deletes ${agent.name}."), color = colors.textSecondary) },
            confirmButton = {
                TextButton(enabled = !deleting, onClick = {
                    deleting = true
                    scope.launch {
                        runCatching { repository.deleteAgent(agentId) }
                            .onSuccess {
                                showDeleteConfirm = false
                                ok("已删除 ${agent.name}", "Deleted ${agent.name}")
                                onDeleted()
                            }
                            .onFailure {
                                deleting = false
                                fail(it, "删除失败", "Delete failed")
                            }
                    }
                }) { Text(tr("删除", "Delete"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(enabled = !deleting, onClick = { showDeleteConfirm = false }) { Text(tr("取消", "Cancel")) }
            }
        )
    }
}

@Composable
private fun EditInstructionsDialog(
    initial: String,
    onDismiss: () -> Unit,
    onSave: (String) -> Unit
) {
    var text by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = RokBotPalette.bgCard,
        title = { Text(tr("指令", "Instructions"), color = RokBotPalette.textPrimary) },
        text = {
            OutlinedTextField(
                value = text,
                onValueChange = { text = it.take(1000) },
                minLines = 5,
                maxLines = 10,
                supportingText = { Text("${text.length}/1000") },
                modifier = Modifier.fillMaxWidth()
            )
        },
        confirmButton = {
            Button(onClick = { onSave(text.trim()) }) { Text(tr("保存", "Save")) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(tr("取消", "Cancel")) }
        }
    )
}

@Composable
private fun GroupMembersPickerSheet(
    allBots: List<AgentSummary>,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    initialMemberIds: List<String>,
    onDismiss: () -> Unit,
    onSave: (List<String>) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    val selected = remember { mutableStateListOf<String>().apply { addAll(initialMemberIds) } }
    val minRequired = if (allBots.size >= 2) 2 else 1
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape()
    ) {
        Column(
            modifier = Modifier
                .heightIn(max = 600.dp)
                .verticalScroll(rememberScrollState())
                .padding(16.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(tr("群成员（${selected.size}/6）", "Members (${selected.size}/6)"), color = colors.textPrimary, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                    Text(
                        tr("至少 $minRequired 个，最多 6 个 Bot", "Min $minRequired, max 6 Bots"),
                        color = if (selected.size < minRequired) colors.warning else colors.textMuted,
                        fontSize = 12.sp
                    )
                }
                Button(
                    enabled = selected.size in minRequired..6,
                    onClick = { onSave(selected.toList()) }
                ) { Text(tr("保存", "Save")) }
            }
            Spacer(Modifier.height(10.dp))
            allBots.forEach { bot ->
                val isChecked = bot.id in selected
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable {
                            if (!isChecked && selected.size < 6) {
                                haptics.tick()
                                selected.add(bot.id)
                            } else if (!isChecked) {
                                haptics.reject()
                                context.detailToast(if (isZh) "群成员最多 6 个" else "A group can have at most 6 members")
                            } else {
                                haptics.tick()
                                selected.remove(bot.id)
                            }
                        }
                        .padding(vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Checkbox(
                        checked = isChecked,
                        onCheckedChange = { checked ->
                            if (checked && selected.size < 6) {
                                haptics.tick()
                                selected.add(bot.id)
                            } else if (checked) {
                                haptics.reject()
                                context.detailToast(if (isZh) "群成员最多 6 个" else "A group can have at most 6 members")
                            } else {
                                haptics.tick()
                                selected.remove(bot.id)
                            }
                        }
                    )
                    AgentAvatar(
                        agent = bot,
                        allAgents = allAgents,
                        gatewayUrl = gatewayUrl,
                        size = 34.dp
                    )
                    Spacer(Modifier.width(10.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(bot.name.ifBlank { bot.id }, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (bot.title.isNotBlank()) {
                            Text(bot.title, color = colors.textSecondary, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
            Spacer(Modifier.height(20.dp))
        }
    }
}

@Composable
private fun HeroQuickActionPill(
    icon: ImageVector,
    label: String,
    active: Boolean = false,
    busy: Boolean = false,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Surface(
        onClick = onClick,
        enabled = !busy,
        shape = RoundedCornerShape(RokBotRadius.pill),
        color = if (active) colors.accent.copy(alpha = if (colors.isDark) 0.16f else 0.09f) else colors.bgCard,
        border = BorderStroke(
            RokBotSize.border,
            if (active) colors.accent.copy(alpha = 0.35f) else colors.border
        )
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            if (busy) {
                CircularProgressIndicator(
                    modifier = Modifier.size(14.dp),
                    strokeWidth = 1.8.dp,
                    color = colors.accent
                )
            } else {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = if (active) colors.accent else colors.textPrimary,
                    modifier = Modifier.size(15.dp)
                )
            }
            Text(
                text = label,
                color = if (active) colors.accent else colors.textPrimary,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1
            )
        }
    }
}

@Composable
private fun BotMemorySheet(
    agentId: String,
    agentName: String,
    repository: ChatRepository,
    onDismiss: () -> Unit,
    onSaved: (zh: String, en: String) -> Unit
) {
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    var content by remember(agentId) { mutableStateOf("") }
    var entries by remember(agentId) { mutableStateOf<List<dev.rokbot.app.data.model.BotMemoryEntry>>(emptyList()) }
    var learnEnabled by remember(agentId) { mutableStateOf(false) }
    var sharedMemoryAccess by remember(agentId) { mutableStateOf("read_write") }
    var externalProviderEnabled by remember(agentId) { mutableStateOf(true) }
    var externalProviderLabel by remember(agentId) { mutableStateOf<String?>(null) }
    var budgetChars by remember(agentId) { mutableStateOf<Int?>(null) }
    var usedChars by remember(agentId) { mutableStateOf<Int?>(null) }
    var readOnly by remember(agentId) { mutableStateOf(false) }
    var loading by remember(agentId) { mutableStateOf(true) }
    var saving by remember(agentId) { mutableStateOf(false) }
    var extracting by remember(agentId) { mutableStateOf(false) }
    var dreaming by remember(agentId) { mutableStateOf(false) }
    var loadError by remember(agentId) { mutableStateOf<String?>(null) }
    var reloadNonce by remember { mutableIntStateOf(0) }

    LaunchedEffect(agentId, reloadNonce) {
        loading = true
        loadError = null
        runCatching { repository.api.getAgentMemory(agentId) }
            .onSuccess { mem ->
                content = mem.resolvedContent
                entries = mem.allEntries
                learnEnabled = mem.policy?.learnEnabled ?: mem.learnEnabled
                sharedMemoryAccess = mem.policy?.sharedMemoryAccess ?: "read_write"
                externalProviderEnabled = mem.policy?.externalProviderEnabled ?: true
                externalProviderLabel = mem.externalProviderLabel?.takeIf { it.isNotBlank() } ?: mem.externalProviderKind
                budgetChars = mem.budgetChars
                usedChars = mem.usedChars
                readOnly = mem.readOnly
            }
            .onFailure { err ->
                loadError = err.detailMessage(if (isZh) "无法加载 Bot 记忆" else "Couldn't load Bot memory")
            }
        loading = false
    }

    BotMarkdownEditorSheet(
        title = tr("记忆", "Memory"),
        subtitle = agentName,
        initialContent = content,
        maxChars = 20_000,
        placeholder = tr(
            "暂无长期记忆，可使用 Markdown 记录 Bot 应记住的事实与偏好…",
            "No long-term memory yet. Add facts or preferences in Markdown…"
        ),
        loading = loading,
        saving = saving,
        readOnly = readOnly,
        readOnlyBanner = if (readOnly) {
            tr(
                "当前从旧版 Host 系统上下文提取记忆（只读）。升级 Host 后支持直接编辑保存。",
                "Showing memory extracted from legacy Host context (read-only). Upgrade Host to edit."
            )
        } else null,
        loadError = loadError,
        memoryEntries = entries,
        budgetChars = budgetChars,
        usedChars = usedChars,
        learnEnabled = learnEnabled,
        onToggleLearnEnabled = { next ->
            learnEnabled = next
            scope.launch {
                runCatching { repository.api.setAgentMemoryLearnEnabled(agentId, next) }
                    .onSuccess { learnEnabled = it }
                    .onFailure {
                        learnEnabled = !next
                        haptics.reject()
                        context.detailToast(if (isZh) "切换自动学习失败" else "Failed to toggle auto-learn")
                    }
            }
        },
        sharedMemoryAccess = sharedMemoryAccess,
        onChangeSharedMemoryAccess = { next ->
            val prev = sharedMemoryAccess
            sharedMemoryAccess = next
            scope.launch {
                runCatching { repository.api.updateAgentMemoryPolicy(agentId, sharedMemoryAccess = next) }
                    .onSuccess { sharedMemoryAccess = it.sharedMemoryAccess }
                    .onFailure {
                        sharedMemoryAccess = prev
                        haptics.reject()
                        context.detailToast(if (isZh) "更新全局记忆权限失败" else "Failed to update shared memory policy")
                    }
            }
        },
        externalProviderEnabled = externalProviderEnabled,
        externalProviderLabel = externalProviderLabel,
        onToggleExternalProviderEnabled = { next ->
            externalProviderEnabled = next
            scope.launch {
                runCatching { repository.api.updateAgentMemoryPolicy(agentId, externalProviderEnabled = next) }
                    .onSuccess { externalProviderEnabled = it.externalProviderEnabled }
                    .onFailure {
                        externalProviderEnabled = !next
                        haptics.reject()
                        context.detailToast(if (isZh) "切换外部插件失败" else "Failed to toggle external provider")
                    }
            }
        },
        extracting = extracting,
        onExtractNow = {
            extracting = true
            scope.launch {
                runCatching { repository.api.extractAgentMemory(agentId) }
                    .onSuccess { res ->
                        context.detailToast(
                            if (isZh) "提炼完成：+${res.added}，替代 ${res.superseded}，巩固 ${res.reinforced}"
                            else "Extracted: +${res.added}, ${res.superseded} superseded, ${res.reinforced} reinforced"
                        )
                        reloadNonce++
                    }
                    .onFailure { err ->
                        haptics.reject()
                        context.detailToast(err.detailMessage(if (isZh) "记忆提炼失败" else "Extraction failed"))
                    }
                extracting = false
            }
        },
        dreaming = dreaming,
        onRunDream = {
            dreaming = true
            scope.launch {
                runCatching { repository.api.runMemoryDream(agentId) }
                    .onSuccess { res ->
                        context.detailToast(
                            if (isZh) "Auto Dream 完成：合并 ${res.merged}，替代 ${res.superseded}，归档 ${res.archived}"
                            else "Auto Dream: ${res.merged} merged, ${res.superseded} superseded, ${res.archived} archived"
                        )
                        reloadNonce++
                    }
                    .onFailure { err ->
                        haptics.reject()
                        context.detailToast(err.detailMessage(if (isZh) "整理失败" else "Auto Dream failed"))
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
                runCatching {
                    repository.api.createMemoryItem(
                        scope = "agent",
                        agentId = agentId,
                        category = category,
                        content = text
                    )
                }
                    .onSuccess { created -> entries = listOf(created) + entries }
                    .onFailure { err ->
                        haptics.reject()
                        context.detailToast(err.detailMessage(if (isZh) "添加失败" else "Add failed"))
                    }
            }
        },
        onReload = { reloadNonce++ },
        onDismiss = onDismiss,
        onSave = { nextContent ->
            saving = true
            scope.launch {
                runCatching { repository.api.updateAgentMemory(agentId, nextContent) }
                    .onSuccess {
                        content = nextContent
                        saving = false
                        onSaved("记忆已保存", "Memory saved")
                    }
                    .onFailure { err ->
                        saving = false
                        haptics.reject()
                        val detail = err.detailMessage("")
                        context.detailToast(
                            if (detail.isNotBlank()) {
                                if (isZh) "记忆保存失败: $detail" else "Save failed: $detail"
                            } else {
                                if (isZh) "记忆保存失败" else "Couldn't save memory"
                            },
                            long = true
                        )
                    }
            }
        }
    )
}

@Composable
private fun SkillsManagementSheet(
    agentId: String,
    skills: List<SkillItem>,
    repository: ChatRepository,
    onSkillsChanged: (List<SkillItem>) -> Unit,
    onOpenSkillDetail: (SkillItem) -> Unit,
    onOpenReviewQueue: () -> Unit,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    var activeSkill by remember { mutableStateOf<SkillItem?>(null) }
    var creating by remember { mutableStateOf(false) }
    var editName by remember { mutableStateOf("") }
    var editDesc by remember { mutableStateOf("") }
    var editContent by remember { mutableStateOf("") }
    var revisions by remember { mutableStateOf<List<SkillRevision>>(emptyList()) }
    var saving by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf<SkillItem?>(null) }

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

    suspend fun refresh(fallback: List<SkillItem>) {
        onSkillsChanged(runCatching { repository.api.listAgentSkills(agentId) }.getOrDefault(fallback))
    }

    fun closeEditor() {
        activeSkill = null
        creating = false
        revisions = emptyList()
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape()
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 560.dp)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                Text(
                    tr("技能与工作流", "Skills & Workflows"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                TextButton(onClick = onOpenReviewQueue) {
                    Text(tr("审查队列", "Reviews"), color = colors.textPrimary, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                }
                Spacer(Modifier.width(4.dp))
                Button(
                    onClick = {
                        editName = ""
                        editDesc = ""
                        editContent = ""
                        revisions = emptyList()
                        activeSkill = null
                        creating = true
                    },
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
                ) {
                    Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(tr("新建", "New"))
                }
            }
            if (skills.isEmpty()) {
                Text(tr("暂无关联技能，点击「新建」添加", "No skills yet — tap New to add one"), color = colors.textMuted, modifier = Modifier.padding(vertical = 20.dp))
            } else {
                InsetGroup {
                    skills.forEachIndexed { idx, skill ->
                        if (idx > 0) InsetDivider()
                        InsetNavRow(
                            title = skill.name,
                            subtitle = skill.description?.takeIf { it.isNotBlank() }
                                ?: tr("v${skill.version.coerceAtLeast(1)} · 点击查看版本对比与详情", "v${skill.version.coerceAtLeast(1)} · Tap for diff & history"),
                            leadingIcon = Icons.Rounded.Psychology,
                            onClick = { onOpenSkillDetail(skill) }
                        )
                    }
                }
            }
            Spacer(Modifier.height(20.dp))
        }
    }

    if (creating || activeSkill != null) {
        val skill = activeSkill
        AlertDialog(
            onDismissRequest = { if (!saving) closeEditor() },
            containerColor = colors.bgCard,
            title = { Text(if (skill == null) tr("新建技能", "New Skill") else skill.name, color = colors.textPrimary) },
            text = {
                Column(
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    OutlinedTextField(
                        value = editName,
                        onValueChange = { editName = it },
                        label = { Text(tr("名称 *", "Name *")) },
                        singleLine = true,
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = editDesc,
                        onValueChange = { editDesc = it },
                        label = { Text(tr("简介", "Description")) },
                        singleLine = true,
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = editContent,
                        onValueChange = { editContent = it },
                        label = { Text(tr("技能指令内容", "Skill Instructions")) },
                        minLines = 4,
                        maxLines = 8,
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth()
                    )
                    if (saving) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    if (skill != null && revisions.isNotEmpty()) {
                        Text(tr("历史版本", "Revisions"), color = colors.textSecondary, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                        revisions.take(3).forEach { rev ->
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(rev.summary.ifBlank { rev.id }, color = colors.textSecondary, fontSize = 12.sp, modifier = Modifier.weight(1f))
                                TextButton(enabled = !saving, onClick = {
                                    scope.launch {
                                        val restored = runCatching { repository.api.restoreSkillRevision(skill.id, rev.id) }.getOrDefault(false)
                                        if (restored) {
                                            editContent = rev.content
                                            revisions = runCatching { repository.api.getSkillRevisions(skill.id) }.getOrDefault(revisions)
                                            refresh(skills)
                                            ok("已恢复版本", "Revision restored")
                                        } else {
                                            fail(null, "恢复版本失败", "Couldn't restore revision")
                                        }
                                    }
                                }) {
                                    Text(tr("恢复", "Restore"), fontSize = 12.sp)
                                }
                            }
                        }
                    }
                    if (skill != null) {
                        TextButton(
                            enabled = !saving,
                            onClick = { confirmDelete = skill },
                            modifier = Modifier.align(Alignment.Start)
                        ) {
                            Icon(Icons.Rounded.DeleteOutline, contentDescription = null, tint = colors.danger, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(4.dp))
                            Text(tr("删除技能", "Delete skill"), color = colors.danger)
                        }
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = editName.isNotBlank() && !saving,
                    onClick = {
                        saving = true
                        scope.launch {
                            val name = editName.trim()
                            runCatching {
                                if (skill == null) {
                                    repository.api.createLocalSkill(context, agentId, name, editDesc.trim(), editContent)
                                } else {
                                    repository.api.updateLocalSkill(context, skill.id, name, editDesc.trim(), editContent)
                                }
                            }.onSuccess {
                                refresh(skills)
                                if (skill == null) ok("已创建技能「$name」", "Created skill \"$name\"")
                                else ok("已保存「$name」", "Saved \"$name\"")
                                closeEditor()
                            }.onFailure {
                                fail(it, "保存失败", "Save failed")
                            }
                            saving = false
                        }
                    }
                ) { Text(tr("保存", "Save")) }
            },
            dismissButton = {
                TextButton(enabled = !saving, onClick = { closeEditor() }) { Text(tr("关闭", "Close")) }
            }
        )
    }

    confirmDelete?.let { target ->
        AlertDialog(
            onDismissRequest = { confirmDelete = null },
            containerColor = colors.bgCard,
            title = { Text(tr("删除技能？", "Delete skill?"), color = colors.textPrimary) },
            text = { Text(tr("「${target.name}」及其历史版本将被删除。", "\"${target.name}\" and its revisions will be removed."), color = colors.textSecondary) },
            confirmButton = {
                TextButton(onClick = {
                    confirmDelete = null
                    saving = true
                    scope.launch {
                        runCatching { repository.api.deleteLocalSkill(context, target.id) }
                            .onSuccess {
                                refresh(skills.filterNot { it.id == target.id })
                                ok("已删除「${target.name}」", "Deleted \"${target.name}\"")
                                closeEditor()
                            }
                            .onFailure { fail(it, "删除失败", "Delete failed") }
                        saving = false
                    }
                }) { Text(tr("删除", "Delete"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(onClick = { confirmDelete = null }) { Text(tr("取消", "Cancel")) }
            }
        )
    }
}

// BotModelRouteSheet replaced by unified QuickModelSwitcherSheet in ui/chat/QuickModelSwitcher.kt
