package dev.rokbot.app.ui.home

import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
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
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.local.OutboxItemEntity
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.TrayItem
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.InsetDivider
import dev.rokbot.app.ui.components.InsetGroup
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.SquircleSheetShape
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.TimeFormatter
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Notched gold star badge anchored to the Main Bot's avatar corner on Home & Detail.
 */
@Composable
fun NotchedMainAgentStar(
    notchBackground: Color = RokBotPalette.bgPaper,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    Box(
        modifier = modifier
            .size(18.dp)
            .clip(CircleShape)
            .background(notchBackground)
            .padding(2.dp)
            .clip(CircleShape)
            .background(colors.semanticAmber),
        contentAlignment = Alignment.Center
    ) {
        Icon(
            imageVector = Icons.Rounded.Star,
            contentDescription = tr("主 Bot", "Main Bot"),
            tint = Color.White,
            modifier = Modifier.size(11.dp)
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChooseMainAgentSheet(
    agents: List<AgentSummary>,
    currentMainAgentId: String?,
    gatewayUrl: String?,
    repository: ChatRepository,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val candidates = remember(agents) { agents.filter { !it.isGroup } }
    var savingId by remember { mutableStateOf<String?>(null) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape(RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                Icon(Icons.Rounded.Star, contentDescription = null, tint = colors.semanticAmber, modifier = Modifier.size(22.dp))
                Spacer(Modifier.width(8.dp))
                Text(
                    text = tr("选择主 Bot", "Choose Main Bot"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                if (!currentMainAgentId.isNullOrBlank()) {
                    TextButton(
                        enabled = savingId == null,
                        onClick = {
                            savingId = "__clear__"
                            scope.launch {
                                runCatching { repository.setMainAgent(null) }
                                    .onSuccess { haptics.confirm(); onDismiss() }
                                    .onFailure { Toast.makeText(context, it.message ?: "Failed", Toast.LENGTH_SHORT).show() }
                                savingId = null
                            }
                        }
                    ) {
                        Text(tr("清除", "Clear"), color = colors.textSecondary, fontSize = 13.sp)
                    }
                }
            }
            Text(
                text = tr(
                    "主 Bot 会显示星标徽章，并作为语音转接、快捷指令和默认入口的优先对象。",
                    "Your Main Bot carries a star badge and serves as your default assistant across quick actions."
                ),
                color = colors.textSecondary,
                fontSize = 13.sp
            )

            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 360.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                items(candidates, key = { it.id }) { ag ->
                    val isSelected = ag.id == currentMainAgentId || ag.isMain
                    Surface(
                        onClick = {
                            if (savingId != null) return@Surface
                            savingId = ag.id
                            scope.launch {
                                runCatching { repository.setMainAgent(ag.id) }
                                    .onSuccess {
                                        haptics.confirm()
                                        Toast.makeText(
                                            context,
                                            if (isZh) "已将 ${ag.name} 设为主 Bot" else "${ag.name} set as Main Bot",
                                            Toast.LENGTH_SHORT
                                        ).show()
                                        onDismiss()
                                    }
                                    .onFailure {
                                        haptics.reject()
                                        Toast.makeText(context, it.message ?: "Failed", Toast.LENGTH_SHORT).show()
                                    }
                                savingId = null
                            }
                        },
                        shape = SquircleShape(RokBotRadius.card),
                        color = if (isSelected) colors.accent.copy(alpha = 0.08f) else colors.bgCard,
                        border = BorderStroke(
                            if (isSelected) 1.5.dp else RokBotSize.border,
                            if (isSelected) colors.semanticAmber else colors.border
                        )
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            Box {
                                AgentAvatar(agent = ag, allAgents = agents, gatewayUrl = gatewayUrl, size = 40.dp)
                                if (isSelected) {
                                    NotchedMainAgentStar(
                                        notchBackground = colors.bgCard,
                                        modifier = Modifier.align(Alignment.BottomEnd)
                                    )
                                }
                            }
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = ag.name.ifBlank { ag.id },
                                    color = colors.textPrimary,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                if (ag.title.isNotBlank()) {
                                    Text(ag.title, color = colors.textSecondary, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                            if (savingId == ag.id) {
                                CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                            } else if (isSelected) {
                                Icon(Icons.Rounded.CheckCircle, contentDescription = null, tint = colors.semanticAmber)
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(14.dp))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FailuresCenterSheet(
    repository: ChatRepository,
    agents: List<AgentSummary>,
    gatewayUrl: String?,
    onDismiss: () -> Unit,
    onOpenAgent: (String) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val homeState by repository.homeState.collectAsState()

    var outboxItems by remember { mutableStateOf<List<OutboxItemEntity>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }

    suspend fun reloadAll() {
        loading = true
        val hostId = repository.refreshHostId()
        outboxItems = withContext(Dispatchers.IO) {
            runCatching { LocalCacheDb.getInstance(context).outboxDao().getOutbox(hostId) }.getOrDefault(emptyList())
        }
        runCatching { repository.refreshTrays() }
        loading = false
    }

    LaunchedEffect(Unit) { reloadAll() }

    val trays: List<TrayItem> = homeState.trays

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape(RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.84f)
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                Text(
                    text = tr("异常与失败中心", "Failures & Alerts Center"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                if (trays.isNotEmpty()) {
                    TextButton(onClick = {
                        scope.launch {
                            runCatching { repository.clearTrays() }
                            haptics.tick()
                        }
                    }) {
                        Text(tr("全部清除", "Clear All"), color = colors.textSecondary, fontSize = 12.5.sp)
                    }
                }
            }

            if (loading && trays.isEmpty() && outboxItems.isEmpty()) {
                Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(strokeWidth = 2.dp)
                }
            } else if (trays.isEmpty() && outboxItems.isEmpty()) {
                Box(Modifier.fillMaxWidth().padding(36.dp), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Icon(Icons.Rounded.CheckCircleOutline, contentDescription = null, tint = colors.success, modifier = Modifier.size(32.dp))
                        Text(tr("一切正常，没有未处理异常", "All clear — no failures or alerts"), color = colors.textMuted, fontSize = 14.sp)
                    }
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    if (trays.isNotEmpty()) {
                        item {
                            Text(
                                text = tr("系统告警 (${trays.size})", "Host Trays (${trays.size})"),
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                        }
                        items(trays, key = { it.id }) { tray ->
                            val sevColor = when (tray.severity.lowercase()) {
                                "error" -> colors.danger
                                "info" -> colors.blueAccent
                                else -> colors.warning
                            }
                            Surface(
                                shape = SquircleShape(RokBotRadius.card),
                                color = colors.bgCard,
                                border = BorderStroke(RokBotSize.border, sevColor.copy(alpha = 0.35f)),
                                modifier = Modifier.clickable {
                                    tray.agentId?.takeIf { it.isNotBlank() }?.let(onOpenAgent)
                                }
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(12.dp),
                                    verticalAlignment = Alignment.Top,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                                ) {
                                    Icon(
                                        imageVector = if (tray.severity == "error") Icons.Rounded.ErrorOutline else Icons.Rounded.WarningAmber,
                                        contentDescription = null,
                                        tint = sevColor,
                                        modifier = Modifier.size(20.dp)
                                    )
                                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                        Text(tray.title.ifBlank { tray.category }, color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                                        if (tray.body.isNotBlank()) {
                                            Text(tray.body, color = colors.textSecondary, fontSize = 12.5.sp)
                                        }
                                        if (tray.createdAtMs > 0L) {
                                            Text(
                                                text = TimeFormatter.formatListTimestamp(tray.createdAtMs, isZh),
                                                color = colors.textMuted,
                                                fontSize = 11.sp
                                            )
                                        }
                                    }
                                    IconButton(
                                        onClick = {
                                            scope.launch {
                                                runCatching { repository.dismissTray(tray.id) }
                                                haptics.tick()
                                            }
                                        },
                                        modifier = Modifier.size(28.dp)
                                    ) {
                                        Icon(Icons.Rounded.Close, contentDescription = tr("忽略", "Dismiss"), tint = colors.textMuted, modifier = Modifier.size(16.dp))
                                    }
                                }
                            }
                        }
                    }

                    if (outboxItems.isNotEmpty()) {
                        item {
                            Text(
                                text = tr("未发送消息 (${outboxItems.size})", "Failed Sends (${outboxItems.size})"),
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                        }
                        item {
                            InsetGroup {
                                outboxItems.forEachIndexed { idx, outbox ->
                                    if (idx > 0) InsetDivider()
                                    val agent = agents.find { it.id == outbox.agentId }
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable { onOpenAgent(outbox.agentId) }
                                            .padding(horizontal = 12.dp, vertical = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        if (agent != null) {
                                            AgentAvatar(agent = agent, allAgents = agents, gatewayUrl = gatewayUrl, size = 34.dp)
                                            Spacer(Modifier.width(10.dp))
                                        }
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(agent?.name ?: outbox.agentId, color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                                            Text(
                                                outbox.prompt.ifBlank { tr("[附件消息]", "[Attachment]") },
                                                color = colors.textSecondary,
                                                fontSize = 12.5.sp,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                            outbox.lastError?.takeIf { it.isNotBlank() }?.let { err ->
                                                Text(err, color = colors.danger, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            }
                                        }
                                        IconButton(onClick = {
                                            haptics.tick()
                                            scope.launch {
                                                runCatching { repository.retryFailedMessage("local-${outbox.id}") }
                                                reloadAll()
                                            }
                                        }) {
                                            Icon(Icons.Rounded.Refresh, contentDescription = tr("重试", "Retry"), tint = colors.blueAccent)
                                        }
                                        IconButton(onClick = {
                                            haptics.tick()
                                            scope.launch {
                                                runCatching { repository.discardFailedMessage("local-${outbox.id}") }
                                                reloadAll()
                                            }
                                        }) {
                                            Icon(Icons.Rounded.DeleteOutline, contentDescription = tr("丢弃", "Discard"), tint = colors.danger)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HiddenChatsHelpSheet(
    hiddenCount: Int,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape(RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 20.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Icon(Icons.Rounded.VisibilityOff, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(24.dp))
                Text(
                    text = tr("关于已隐藏的 Bot", "About Hidden Bots"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold
                )
            }
            Surface(
                shape = SquircleShape(RokBotRadius.card),
                color = colors.bgCard,
                border = BorderStroke(RokBotSize.border, colors.border)
            ) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        text = tr(
                            "• 隐藏 Bot 仅将其从主列表中折叠收纳，不会删除聊天记录或中断后台例行任务。",
                            "• Hiding a Bot tucks it out of your main list without deleting history or stopping routines."
                        ),
                        color = colors.textPrimary,
                        fontSize = 13.5.sp,
                        lineHeight = 19.sp
                    )
                    Text(
                        text = tr(
                            "• 左滑任意会话或长按菜单选择「隐藏」即可收纳；目前有 $hiddenCount 个已隐藏 Bot。",
                            "• Swipe left or long-press any chat to hide it; you currently have $hiddenCount hidden Bot(s)."
                        ),
                        color = colors.textSecondary,
                        fontSize = 13.sp,
                        lineHeight = 18.sp
                    )
                    Text(
                        text = tr(
                            "• 在底部的「已隐藏的 Bot」抽屉中随时点击「恢复显示」，即可立即回到主列表。",
                            "• Tap Unhide in the Hidden Bots drawer anytime to restore a Bot back to the main list."
                        ),
                        color = colors.textSecondary,
                        fontSize = 13.sp,
                        lineHeight = 18.sp
                    )
                }
            }
            Button(
                onClick = onDismiss,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(RokBotRadius.pill)
            ) {
                Text(tr("知道了", "Got it"))
            }
            Spacer(Modifier.height(10.dp))
        }
    }
}
