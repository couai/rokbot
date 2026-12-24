package dev.rokbot.app.ui.home

import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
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
import dev.rokbot.app.data.model.ThreadSummaryItem
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.TimeFormatter
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch

@Composable
fun ThreadsScreen(
    repository: ChatRepository,
    gatewayUrl: String?,
    onBack: () -> Unit,
    onOpenThread: (agentId: String, rootEntryId: String) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val homeState by repository.homeState.collectAsState()

    var threads by remember { mutableStateOf<List<ThreadSummaryItem>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var markingSeen by remember { mutableStateOf(false) }

    suspend fun reload() {
        loading = true
        threads = runCatching { repository.api.listThreads() }.getOrDefault(emptyList())
        loading = false
    }

    LaunchedEffect(Unit) { reload() }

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
                    text = tr("话题与任务总览", "Threads & Tasks"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                TextButton(
                    enabled = !markingSeen,
                    onClick = {
                        markingSeen = true
                        scope.launch {
                            runCatching { repository.api.markTasksSeen() }
                                .onSuccess {
                                    haptics.confirm()
                                    repository.refreshHomeFromHost()
                                    Toast.makeText(context, if (isZh) "已全部标记为已读" else "Marked all tasks seen", Toast.LENGTH_SHORT).show()
                                    reload()
                                }
                                .onFailure { Toast.makeText(context, it.message ?: "Failed", Toast.LENGTH_SHORT).show() }
                            markingSeen = false
                        }
                    }
                ) {
                    Text(tr("全部已读", "Mark Seen"), color = colors.blueAccent, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            when {
                loading -> {
                    CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
                }
                threads.isEmpty() -> {
                    Column(
                        modifier = Modifier
                            .align(Alignment.Center)
                            .padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Icon(Icons.Rounded.Forum, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(34.dp))
                        Text(tr("暂无回复话题", "No reply threads yet"), color = colors.textSecondary, fontSize = 14.5.sp)
                    }
                }
                else -> {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        items(threads, key = { "${it.agentId}:${it.rootEntryId}" }) { thread ->
                            val agent = homeState.agents.find { it.id == thread.agentId }
                            Surface(
                                shape = SquircleShape(RokBotRadius.card),
                                color = colors.bgCard,
                                border = BorderStroke(RokBotSize.border, colors.border),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        haptics.tick()
                                        onOpenThread(thread.agentId, thread.rootEntryId)
                                    }
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp)
                                ) {
                                    if (agent != null) {
                                        AgentAvatar(
                                            agent = agent,
                                            allAgents = homeState.agents,
                                            gatewayUrl = gatewayUrl,
                                            size = 42.dp
                                        )
                                    }
                                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Text(
                                                text = thread.agentName.ifBlank { thread.agentId },
                                                color = colors.textPrimary,
                                                fontSize = 15.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f)
                                            )
                                            if (thread.lastReplyAtMs > 0L) {
                                                Text(
                                                    text = TimeFormatter.formatListTimestamp(thread.lastReplyAtMs, isZh),
                                                    color = colors.textMuted,
                                                    fontSize = 11.5.sp
                                                )
                                            }
                                        }
                                        Text(
                                            text = thread.rootPreview.ifBlank { tr("话题消息", "Thread message") },
                                            color = colors.textSecondary,
                                            fontSize = 13.sp,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                                        ) {
                                            Surface(
                                                shape = RoundedCornerShape(RokBotRadius.pill),
                                                color = colors.blueAccent.copy(alpha = 0.12f)
                                            ) {
                                                Text(
                                                    text = tr("${thread.replyCount} 条回复", "${thread.replyCount} replies"),
                                                    color = colors.blueAccent,
                                                    fontSize = 11.sp,
                                                    fontWeight = FontWeight.SemiBold,
                                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp)
                                                )
                                            }
                                            if (thread.unreadCount > 0) {
                                                Surface(
                                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                                    color = colors.warning.copy(alpha = 0.15f)
                                                ) {
                                                    Text(
                                                        text = tr("${thread.unreadCount} 未读", "${thread.unreadCount} unread"),
                                                        color = colors.warning,
                                                        fontSize = 11.sp,
                                                        fontWeight = FontWeight.SemiBold,
                                                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp)
                                                    )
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
    }
}
