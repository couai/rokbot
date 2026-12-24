package dev.rokbot.app.ui.home

import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.ActivityInboxItem
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.NotificationItem
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.TranscriptNormalizer
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.RokBotSwitch
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotPressScale
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.TimeFormatter
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private enum class NotificationCenterTab { NOTIFICATIONS, ACTIVITY }

/**
 * Notification center: global master switch, bulk actions (mark all read / clear / test push),
 * shortcut to push & sound settings, notification history, and ActivityInbox feed.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NotificationHistorySheet(
    repository: ChatRepository,
    gatewayUrl: String?,
    onDismiss: () -> Unit,
    onOpenAgent: (String) -> Unit,
    onOpenNotificationSettings: () -> Unit
) {
    val state by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    val notifications = state.notifications
    val activityItems = state.activityInbox
    val enabled = state.hostSettings.notifications.isEnabled
    var activeTab by remember { mutableStateOf(NotificationCenterTab.NOTIFICATIONS) }
    var refreshing by remember { mutableStateOf(true) }
    var refreshingActivity by remember { mutableStateOf(false) }
    var busyActivityIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var togglingGlobal by remember { mutableStateOf(false) }
    var sendingTest by remember { mutableStateOf(false) }
    var clearing by remember { mutableStateOf(false) }
    var showClearConfirm by remember { mutableStateOf(false) }

    fun toast(zh: String, en: String) {
        Toast.makeText(context, if (isZh) zh else en, Toast.LENGTH_SHORT).show()
    }

    suspend fun refresh(silent: Boolean) {
        refreshing = true
        runCatching { repository.refreshNotifications() }
            .onFailure { if (!silent) toast("刷新通知失败：${it.message ?: ""}", "Failed to refresh: ${it.message ?: ""}") }
        refreshing = false
    }

    suspend fun refreshActivity() {
        refreshingActivity = true
        runCatching { repository.refreshActivityInbox() }
        refreshingActivity = false
    }

    LaunchedEffect(Unit) {
        refresh(silent = false)
        refreshActivity()
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.bgHeader,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.88f)
                .padding(horizontal = 16.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(horizontal = 4.dp, vertical = 4.dp)) {
                Text(
                    text = if (activeTab == NotificationCenterTab.NOTIFICATIONS) tr("通知中心", "Notifications") else tr("待办与动态", "Activity"),
                    color = colors.textPrimary,
                    fontSize = 19.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                val activeUnread = if (activeTab == NotificationCenterTab.NOTIFICATIONS) {
                    state.unreadNotificationCount
                } else {
                    state.unreadActivityCount
                }
                if (activeUnread > 0) {
                    Text(
                        text = tr("$activeUnread 条未读", "$activeUnread unread"),
                        color = colors.warning,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium
                    )
                }
            }
            Spacer(Modifier.height(8.dp))

            // Segmented Tabs: Notifications | Activity
            Surface(
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.bgSurface2,
                border = BorderStroke(RokBotSize.border, colors.border),
                modifier = Modifier.fillMaxWidth()
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(3.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    listOf(
                        Triple(NotificationCenterTab.NOTIFICATIONS, tr("通知", "Notifications"), state.unreadNotificationCount),
                        Triple(NotificationCenterTab.ACTIVITY, tr("动态", "Activity"), state.unreadActivityCount)
                    ).forEach { (tab, label, badgeCount) ->
                        val selected = activeTab == tab
                        Surface(
                            onClick = {
                                if (!selected) {
                                    haptics.tick()
                                    activeTab = tab
                                    if (tab == NotificationCenterTab.ACTIVITY) {
                                        scope.launch { refreshActivity() }
                                    }
                                }
                            },
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = if (selected) colors.bgCard else Color.Transparent,
                            modifier = Modifier.weight(1f)
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                                horizontalArrangement = Arrangement.Center,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(
                                    text = label,
                                    color = if (selected) colors.textPrimary else colors.textMuted,
                                    fontSize = 13.sp,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium
                                )
                                if (badgeCount > 0) {
                                    Spacer(Modifier.width(5.dp))
                                    Surface(
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        color = colors.accent
                                    ) {
                                        Text(
                                            text = badgeCount.toString(),
                                            color = colors.accentText,
                                            fontSize = 10.5.sp,
                                            fontWeight = FontWeight.Bold,
                                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp)
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(10.dp))

            if (activeTab == NotificationCenterTab.ACTIVITY) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Surface(
                        onClick = {
                            haptics.tick()
                            scope.launch {
                                repository.markAllActivityInboxRead()
                                    .onSuccess { haptics.confirm(); toast("已全部标为已读", "All activity marked as read") }
                                    .onFailure { haptics.reject(); toast("操作失败：${it.message ?: ""}", "Failed: ${it.message ?: ""}") }
                            }
                        },
                        enabled = state.unreadActivityCount > 0,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.bgCard,
                        border = BorderStroke(RokBotSize.border, colors.border)
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Icon(Icons.Rounded.DoneAll, contentDescription = null, tint = colors.textPrimary, modifier = Modifier.size(16.dp))
                            Text(tr("全部已读", "Mark all read"), color = colors.textPrimary, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
                        }
                    }
                    Spacer(Modifier.weight(1f))
                    if (refreshingActivity) {
                        CircularProgressIndicator(strokeWidth = 2.dp, color = colors.textMuted, modifier = Modifier.size(16.dp))
                    } else {
                        IconButton(onClick = { haptics.tick(); scope.launch { refreshActivity() } }, modifier = Modifier.size(34.dp)) {
                            Icon(Icons.Rounded.Refresh, contentDescription = tr("刷新", "Refresh"), tint = colors.textSecondary, modifier = Modifier.size(18.dp))
                        }
                    }
                }
                Spacer(Modifier.height(8.dp))

                if (activityItems.isEmpty()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(1f),
                        verticalArrangement = Arrangement.Center,
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        Box(
                            modifier = Modifier
                                .size(64.dp)
                                .clip(CircleShape)
                                .background(colors.bgSurface2),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(Icons.Rounded.Inbox, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(30.dp))
                        }
                        Spacer(Modifier.height(12.dp))
                        Text(tr("暂无待办或动态", "No activity items yet"), color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                        Spacer(Modifier.height(4.dp))
                        Text(
                            tr("自动化失败、审批请求和工具异常会出现在这里", "Routine failures, approval requests, and action items appear here"),
                            color = colors.textMuted,
                            fontSize = 12.sp
                        )
                    }
                } else {
                    LazyColumn(
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(1f),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        contentPadding = PaddingValues(bottom = 20.dp)
                    ) {
                        items(activityItems, key = { it.id.ifBlank { it.hashCode().toString() } }) { act ->
                            val isBusy = busyActivityIds.contains(act.id)
                            val automationId = remember(act.payload) {
                                act.payload?.get("automationId")?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                                    ?: act.payload?.get("routineId")?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                            }
                            ActivityInboxRow(
                                item = act,
                                agents = state.agents,
                                gatewayUrl = gatewayUrl,
                                isZh = isZh,
                                timeZone = state.hostSettings.userTimeZone.takeIf { state.hostSettings.userTimeZoneOverride },
                                isBusy = isBusy,
                                automationId = automationId,
                                onOpenChat = { agentId ->
                                    haptics.tick()
                                    onOpenAgent(agentId)
                                },
                                onRerun = { autoId ->
                                    if (!isBusy) {
                                        haptics.tick()
                                        busyActivityIds = busyActivityIds + act.id
                                        scope.launch {
                                            repository.rerunAutomationFromCard(autoId)
                                                .onSuccess { haptics.confirm(); toast("已触发重新运行", "Rerun triggered") }
                                                .onFailure { haptics.reject(); toast("重试失败：${it.message ?: ""}", "Rerun failed: ${it.message ?: ""}") }
                                            busyActivityIds = busyActivityIds - act.id
                                        }
                                    }
                                },
                                onResolve = {
                                    if (!isBusy) {
                                        haptics.tick()
                                        busyActivityIds = busyActivityIds + act.id
                                        scope.launch {
                                            repository.setActivityInboxState(act.id, "resolved")
                                                .onSuccess { haptics.confirm() }
                                                .onFailure { haptics.reject(); toast("处理失败：${it.message ?: ""}", "Failed: ${it.message ?: ""}") }
                                            busyActivityIds = busyActivityIds - act.id
                                        }
                                    }
                                }
                            )
                        }
                    }
                }
            } else {

            // Master switch
            Surface(
                shape = RoundedCornerShape(RokBotRadius.card),
                color = colors.bgCard,
                border = BorderStroke(RokBotSize.border, if (enabled) colors.accent.copy(alpha = 0.35f) else colors.border),
                modifier = Modifier.fillMaxWidth()
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(if (enabled) colors.accent else colors.bgSurface2),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            imageVector = if (enabled) Icons.Rounded.NotificationsActive else Icons.Rounded.NotificationsOff,
                            contentDescription = null,
                            tint = if (enabled) colors.accentText else colors.textMuted,
                            modifier = Modifier.size(20.dp)
                        )
                    }
                    Spacer(Modifier.width(12.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = tr("全局通知开关", "Global notifications"),
                            color = colors.textPrimary,
                            fontSize = 16.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                        Text(
                            text = if (enabled) tr("所有 Bot 的新回复都会推送", "Push for new replies from all Bots")
                            else tr("已静音，不会收到任何推送", "Muted — no push notifications"),
                            color = colors.textSecondary,
                            fontSize = 12.sp
                        )
                    }
                    RokBotSwitch(
                        checked = enabled,
                        enabled = !togglingGlobal,
                        onCheckedChange = { next ->
                            togglingGlobal = true
                            scope.launch {
                                runCatching { repository.setGlobalNotificationsEnabled(next) }
                                    .onSuccess {
                                        haptics.tick()
                                        toast(if (next) "通知已开启" else "通知已静音", if (next) "Notifications on" else "Notifications muted")
                                    }
                                    .onFailure {
                                        haptics.reject()
                                        toast("设置失败：${it.message ?: ""}", "Failed to update: ${it.message ?: ""}")
                                    }
                                togglingGlobal = false
                            }
                        }
                    )
                }
            }

            Spacer(Modifier.height(10.dp))

            // Action buttons
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                NotifActionButton(
                    icon = Icons.Rounded.DoneAll,
                    label = tr("全部已读", "Mark all read"),
                    enabled = state.unreadNotificationCount > 0 || notifications.isNotEmpty(),
                    modifier = Modifier.weight(1f),
                    onClick = {
                        haptics.tick()
                        scope.launch {
                            runCatching { repository.markNotificationsReadAll() }
                                .onSuccess { toast("已全部标为已读", "All marked as read") }
                                .onFailure { toast("操作失败：${it.message ?: ""}", "Failed: ${it.message ?: ""}") }
                        }
                    }
                )
                NotifActionButton(
                    icon = Icons.Rounded.DeleteSweep,
                    label = tr("清空", "Clear"),
                    enabled = notifications.isNotEmpty() && !clearing,
                    tint = colors.danger,
                    modifier = Modifier.weight(1f),
                    onClick = {
                        haptics.tick()
                        showClearConfirm = true
                    }
                )
                NotifActionButton(
                    icon = Icons.Rounded.Send,
                    label = if (sendingTest) tr("发送中…", "Sending…") else tr("发送测试通知", "Send test"),
                    enabled = !sendingTest,
                    modifier = Modifier.weight(1.3f),
                    onClick = {
                        haptics.tick()
                        sendingTest = true
                        scope.launch {
                            val res = runCatching { repository.sendTestNotification() }
                            res.onSuccess {
                                haptics.confirm()
                                toast("测试通知已发送", "Test notification sent")
                            }.onFailure {
                                haptics.reject()
                                toast("发送失败：${it.message ?: ""}", "Send failed: ${it.message ?: ""}")
                            }
                            sendingTest = false
                            if (res.isSuccess) {
                                delay(1500)
                                refresh(silent = true)
                            }
                        }
                    }
                )
            }

            Spacer(Modifier.height(8.dp))
            Surface(
                onClick = {
                    haptics.menuSelect()
                    onOpenNotificationSettings()
                },
                shape = RoundedCornerShape(RokBotRadius.card),
                color = colors.bgCard,
                border = BorderStroke(RokBotSize.border, colors.border),
                modifier = Modifier.fillMaxWidth()
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(Icons.Rounded.Tune, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(20.dp))
                    Spacer(Modifier.width(12.dp))
                    Text(
                        text = tr("推送与声音设置", "Push & sound settings"),
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        modifier = Modifier.weight(1f)
                    )
                    Icon(
                        Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                        contentDescription = null,
                        tint = colors.textMuted,
                        modifier = Modifier.size(20.dp)
                    )
                }
            }

            Spacer(Modifier.height(14.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = tr("最近通知", "Recent"),
                    color = colors.textSecondary,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier
                        .weight(1f)
                        .padding(horizontal = 4.dp)
                )
                if (refreshing) {
                    CircularProgressIndicator(strokeWidth = 2.dp, color = colors.textMuted, modifier = Modifier.size(14.dp))
                }
            }
            Spacer(Modifier.height(6.dp))

            if (notifications.isEmpty()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Box(
                        modifier = Modifier
                            .size(64.dp)
                            .clip(CircleShape)
                            .background(colors.bgSurface2),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Rounded.NotificationsNone, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(30.dp))
                    }
                    Spacer(Modifier.height(12.dp))
                    Text(tr("暂无通知", "No notifications yet"), color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                    Spacer(Modifier.height(4.dp))
                    Text(
                        tr("Bot 的新回复与待处理事项会显示在这里", "New Bot replies and pending actions will show up here"),
                        color = colors.textMuted,
                        fontSize = 12.sp
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    contentPadding = PaddingValues(bottom = 20.dp)
                ) {
                    items(notifications, key = { it.id.ifBlank { it.hashCode().toString() } }) { n ->
                        NotificationRow(
                            item = n,
                            agents = state.agents,
                            gatewayUrl = gatewayUrl,
                            isZh = isZh,
                            timeZone = state.hostSettings.userTimeZone.takeIf { state.hostSettings.userTimeZoneOverride },
                            onClick = {
                                repository.markAllNotificationsRead()
                                if (n.agentId.isNotBlank()) {
                                    haptics.menuSelect()
                                    onOpenAgent(n.agentId)
                                } else {
                                    toast("该通知没有关联的 Bot", "This notification has no linked Bot")
                                }
                            }
                        )
                    }
                }
            }
            }
        }
    }

    if (showClearConfirm) {
        AlertDialog(
            onDismissRequest = { showClearConfirm = false },
            containerColor = colors.bgCard,
            title = { Text(tr("清空全部通知？", "Clear all notifications?"), color = colors.textPrimary) },
            text = { Text(tr("通知历史将被永久删除。", "Notification history will be permanently deleted."), color = colors.textSecondary) },
            confirmButton = {
                TextButton(onClick = {
                    showClearConfirm = false
                    clearing = true
                    scope.launch {
                        runCatching { repository.clearNotifications() }
                            .onSuccess { count ->
                                haptics.confirm()
                                toast(
                                    if (count > 0) "已清空 $count 条通知" else "通知已清空",
                                    if (count > 0) "Cleared $count notifications" else "Notifications cleared"
                                )
                            }
                            .onFailure {
                                haptics.reject()
                                toast("清空失败：${it.message ?: ""}", "Clear failed: ${it.message ?: ""}")
                            }
                        clearing = false
                    }
                }) {
                    Text(tr("清空", "Clear"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { showClearConfirm = false }) {
                    Text(tr("取消", "Cancel"), color = colors.textPrimary)
                }
            }
        )
    }
}

@Composable
private fun NotifActionButton(
    icon: ImageVector,
    label: String,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    tint: Color = RokBotPalette.textPrimary,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Surface(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(14.dp),
        color = colors.bgCard,
        border = BorderStroke(RokBotSize.border, colors.border),
        modifier = modifier.height(64.dp)
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            val c = if (enabled) tint else colors.textMuted.copy(alpha = 0.6f)
            Icon(icon, contentDescription = null, tint = c, modifier = Modifier.size(20.dp))
            Spacer(Modifier.height(4.dp))
            Text(label, color = c, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun ActivityInboxRow(
    item: ActivityInboxItem,
    agents: List<AgentSummary>,
    gatewayUrl: String?,
    isZh: Boolean,
    timeZone: String?,
    isBusy: Boolean,
    automationId: String?,
    onOpenChat: (String) -> Unit,
    onRerun: (String) -> Unit,
    onResolve: () -> Unit
) {
    val colors = RokBotPalette
    val agent = remember(item.agentId, agents) { item.agentId?.let { id -> agents.find { it.id == id } } }
    val isResolved = item.status.equals("resolved", ignoreCase = true)
    val isUnread = item.status.equals("unread", ignoreCase = true)

    Surface(
        shape = RoundedCornerShape(RokBotRadius.card),
        color = colors.bgCard,
        border = BorderStroke(
            RokBotSize.border,
            if (isUnread) colors.accent.copy(alpha = 0.35f) else colors.border
        )
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Row(verticalAlignment = Alignment.Top) {
                if (agent != null) {
                    AgentAvatar(agent = agent, allAgents = agents, gatewayUrl = gatewayUrl, size = 34.dp)
                } else {
                    Box(
                        modifier = Modifier
                            .size(34.dp)
                            .clip(CircleShape)
                            .background(colors.bgSurface2),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Rounded.Bolt, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(18.dp))
                    }
                }
                Spacer(Modifier.width(10.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = item.title.ifBlank { agent?.name ?: item.kind.ifBlank { "Activity" } },
                            color = colors.textPrimary,
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 14.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f)
                        )
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = when {
                                isResolved -> colors.success.copy(alpha = 0.14f)
                                isUnread -> colors.accent
                                else -> colors.bgSurface2
                            }
                        ) {
                            Text(
                                text = when {
                                    isResolved -> tr("已解决", "Resolved")
                                    isUnread -> tr("未读", "Unread")
                                    else -> tr("已读", "Read")
                                },
                                color = when {
                                    isResolved -> colors.success
                                    isUnread -> colors.accentText
                                    else -> colors.textMuted
                                },
                                fontSize = 10.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                            )
                        }
                    }
                    if (item.body.isNotBlank()) {
                        Spacer(Modifier.height(3.dp))
                        val cleanBody = remember(item.body) {
                            TranscriptNormalizer.stripMarkdownForPreview(item.body).ifBlank { item.body }
                        }
                        Text(
                            text = cleanBody,
                            color = colors.textSecondary,
                            fontSize = 13.sp,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    if (item.createdAtMs > 0L) {
                        Spacer(Modifier.height(3.dp))
                        Text(
                            text = listOfNotNull(
                                agent?.name?.takeIf { it.isNotBlank() },
                                TimeFormatter.formatListTimestamp(item.createdAtMs, isZh, timeZone)
                            ).joinToString(" · "),
                            color = colors.textMuted,
                            fontSize = 11.5.sp
                        )
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                if (!item.agentId.isNullOrBlank()) {
                    Surface(
                        onClick = { onOpenChat(item.agentId) },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.bgSurface2
                    ) {
                        Text(
                            text = tr("打开对话", "Open Chat"),
                            color = colors.textPrimary,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                        )
                    }
                }
                if (!automationId.isNullOrBlank()) {
                    Surface(
                        onClick = { onRerun(automationId) },
                        enabled = !isBusy,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.bgSurface2
                    ) {
                        Text(
                            text = tr("重新运行", "Rerun"),
                            color = colors.textPrimary,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                if (!isResolved) {
                    Surface(
                        onClick = onResolve,
                        enabled = !isBusy,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.success.copy(alpha = 0.14f)
                    ) {
                        Text(
                            text = tr("解决", "Resolve"),
                            color = colors.success,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun NotificationRow(
    item: NotificationItem,
    agents: List<AgentSummary>,
    gatewayUrl: String?,
    isZh: Boolean,
    timeZone: String?,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val agent = remember(item.agentId, agents) { agents.find { it.id == item.agentId } }
    val epochMs = remember(item.createdAt) { parseNotificationTime(item.createdAt) }
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(RokBotRadius.card),
        color = colors.bgCard,
        border = BorderStroke(RokBotSize.border, colors.border)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            verticalAlignment = Alignment.Top
        ) {
            if (agent != null) {
                AgentAvatar(agent = agent, allAgents = agents, gatewayUrl = gatewayUrl, size = 36.dp)
            } else {
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(colors.bgSurface2),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(Icons.Rounded.Notifications, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(18.dp))
                }
            }
            Spacer(Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = (agent?.name?.takeIf { it.isNotBlank() } ?: item.title).ifBlank { "RokBot" },
                        color = colors.textPrimary,
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 15.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    if (epochMs != null) {
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = TimeFormatter.formatListTimestamp(epochMs, isZh, timeZone),
                            color = colors.textMuted,
                            fontSize = 12.sp
                        )
                    }
                }
                if (item.body.isNotBlank()) {
                    Spacer(Modifier.height(3.dp))
                    val cleanBody = remember(item.body) {
                        TranscriptNormalizer.stripMarkdownForPreview(item.body).ifBlank { item.body }
                    }
                    Text(
                        text = cleanBody,
                        color = colors.textSecondary,
                        fontSize = 14.sp,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}

private fun parseNotificationTime(raw: String): Long? {
    val s = raw.trim()
    if (s.isEmpty()) return null
    s.toLongOrNull()?.let { return if (it < 10_000_000_000L) it * 1000 else it }
    return runCatching { java.time.Instant.parse(s).toEpochMilli() }.getOrNull()
        ?: runCatching { java.time.OffsetDateTime.parse(s).toInstant().toEpochMilli() }.getOrNull()
}

/**
 * Top-bar bell: single-tap toggles session list grouping (`"official"` default BOT grouping =
 * monochrome `colors.textPrimary` outline vs `"lastMessage"` 4-status grouping = warm amber
 * `colors.warning`, matching `android-chat-list.webp`). Long-press opens the Notification Center sheet.
 */
@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
fun NotificationBellButton(
    groupedMode: Boolean,
    unreadCount: Int,
    onClick: () -> Unit,
    onLongClick: () -> Unit
) {
    val colors = RokBotPalette
    val icon = Icons.Rounded.NotificationsNone
    val tint = if (groupedMode) colors.warning else colors.textPrimary
    val description = if (groupedMode) {
        tr(
            "会话排序：按状态与最后消息分组（点按切回 BOT 分组，长按打开通知中心）",
            "Chat order: 4-status grouping by last message (tap for Bot groups, long-press for notifications)"
        )
    } else {
        tr(
            "会话排序：默认 BOT 分组（点按改为 4 状态分组，长按打开通知中心）",
            "Chat order: Bot groups (tap for 4-status grouping, long-press for notifications)"
        )
    }
    val bellInteraction = remember { MutableInteractionSource() }
    Box(
        modifier = Modifier
            .sizeIn(minWidth = RokBotSize.minTouchTarget, minHeight = RokBotSize.minTouchTarget)
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center
    ) {
        Box(modifier = Modifier.size(RokBotSize.circleButton)) {
            Surface(
                shape = CircleShape,
                color = colors.glassSurface,
                border = BorderStroke(1.dp, colors.glassStroke),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .fillMaxSize()
                    .rokBotPressScale(pressedScale = 0.95f, interactionSource = bellInteraction)
                    .rokBotSoftShadow(isCircle = true)
                    .clip(CircleShape)
                    .combinedClickable(
                        interactionSource = bellInteraction,
                        indication = null,
                        onClick = onClick,
                        onLongClick = onLongClick
                    )
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(imageVector = icon, contentDescription = null, tint = tint, modifier = Modifier.size(20.dp))
                }
            }
            if (unreadCount > 0) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(top = 5.dp, end = 5.dp)
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(colors.blueAccent)
                        .border(1.5.dp, colors.bgHeader, CircleShape)
                )
            }
        }
    }
}
