package dev.rokbot.app.ui.settings

import android.widget.Toast
import androidx.compose.foundation.BorderStroke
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.NativeActivityLauncher
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.BoxDiskPressure
import dev.rokbot.app.data.model.ComputersListResponse
import dev.rokbot.app.data.model.CuaDriverStatus
import dev.rokbot.app.data.model.ForeverBoxStatus
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.InsetDivider
import dev.rokbot.app.ui.components.InsetGroup
import dev.rokbot.app.ui.components.SectionLabel
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import java.util.Locale

private data class BotComputerCardState(
    val agent: AgentSummary,
    val status: ForeverBoxStatus?
)

@Composable
fun ComputersScreen(
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    val gatewayUrl = remember(context) { dev.rokbot.nativeapp.Storage.getGatewayUrl(context) }
    var loading by remember { mutableStateOf(true) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var computersRes by remember { mutableStateOf(ComputersListResponse()) }
    var cuaStatus by remember { mutableStateOf<CuaDriverStatus?>(null) }
    var allAgents by remember { mutableStateOf<List<AgentSummary>>(emptyList()) }
    var botCards by remember { mutableStateOf<List<BotComputerCardState>>(emptyList()) }
    var recoveringIds by remember { mutableStateOf<Set<String>>(emptySet()) }

    suspend fun refresh() {
        loading = true
        errorMessage = null
        runCatching {
            coroutineScope {
                val compDef = async { runCatching { repository.api.getComputers() }.getOrDefault(ComputersListResponse()) }
                val cuaDef = async { runCatching { repository.api.getCuaDriverStatus() }.getOrNull() }
                val agentsDef = async { runCatching { repository.api.listAgents() }.getOrDefault(emptyList()) }
                val agents = agentsDef.await().filter { !it.isGroup }
                val boxStatuses = agents.map { agent ->
                    async {
                        val st = runCatching { repository.api.getForeverBoxStatus(agent.id) }.getOrNull()
                        BotComputerCardState(agent, st)
                    }
                }.awaitAll()
                Triple(compDef.await(), cuaDef.await(), Pair(agents, boxStatuses))
            }
        }.onSuccess { (comp, cua, pair) ->
            computersRes = comp
            cuaStatus = cua
            allAgents = pair.first
            botCards = pair.second
        }.onFailure { err ->
            errorMessage = err.message ?: (if (isZh) "加载电脑状态失败" else "Failed to load computers")
        }
        loading = false
    }

    LaunchedEffect(Unit) {
        refresh()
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
                    text = tr("Bot 的电脑", "Bot Computers"),
                    color = colors.textPrimary,
                    fontSize = 19.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                CircleIconButton(
                    icon = Icons.Rounded.Refresh,
                    contentDescription = tr("刷新", "Refresh"),
                    onClick = {
                        haptics.tick()
                        scope.launch { refresh() }
                    }
                )
            }

            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 36.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                computersRes.diskPressure?.let { pressure ->
                    item {
                        DiskPressurePillCard(pressure = pressure, isZh = isZh)
                    }
                }

                if (loading && botCards.isEmpty()) {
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
                } else if (errorMessage != null && botCards.isEmpty()) {
                    item {
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.card),
                            color = colors.danger.copy(alpha = 0.1f),
                            border = BorderStroke(0.8.dp, colors.danger.copy(alpha = 0.25f)),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(
                                modifier = Modifier.padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Text(errorMessage.orEmpty(), color = colors.danger, fontSize = 13.sp)
                                Button(
                                    onClick = { scope.launch { refresh() } },
                                    colors = ButtonDefaults.buttonColors(containerColor = colors.danger)
                                ) {
                                    Text(tr("重试", "Retry"), color = Color.White)
                                }
                            }
                        }
                    }
                } else {
                    if (botCards.isNotEmpty()) {
                        item {
                            SectionLabel(tr("Bot 云端电脑容器", "Bot Cloud Containers"))
                        }
                        items(botCards, key = { it.agent.id }) { card ->
                            val stateStr = card.status?.state?.lowercase(Locale.US) ?: "stopped"
                            val running = stateStr == "running" || stateStr == "ready"
                            val recovering = recoveringIds.contains(card.agent.id)
                            val matchingNode = computersRes.computers.firstOrNull {
                                it.id == card.agent.id || it.label.equals(card.agent.name, ignoreCase = true)
                            }
                            val cardDiskPressure = matchingNode?.diskPressure ?: computersRes.diskPressure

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
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(12.dp)
                                    ) {
                                        AgentAvatar(
                                            agent = card.agent,
                                            allAgents = allAgents,
                                            gatewayUrl = gatewayUrl,
                                            size = 42.dp
                                        )
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = card.agent.name,
                                                color = colors.textPrimary,
                                                fontSize = 15.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                                            ) {
                                                val stateTone = when {
                                                    running -> colors.success
                                                    stateStr == "starting" || recovering -> colors.accent
                                                    stateStr == "error" || stateStr == "failed" -> colors.danger
                                                    else -> colors.textMuted
                                                }
                                                Surface(
                                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                                    color = stateTone.copy(alpha = 0.14f)
                                                ) {
                                                    Text(
                                                        text = when {
                                                            recovering -> tr("启动中", "Starting")
                                                            running -> tr("运行中", "Running")
                                                            stateStr == "starting" -> tr("启动中", "Starting")
                                                            stateStr == "error" -> tr("异常", "Error")
                                                            else -> tr("已休眠", "Stopped")
                                                        },
                                                        color = stateTone,
                                                        fontSize = 11.sp,
                                                        fontWeight = FontWeight.SemiBold,
                                                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp)
                                                    )
                                                }
                                                val winCount = card.status?.windows?.size ?: 0
                                                if (winCount > 0) {
                                                    Text(
                                                        text = "$winCount ${tr("个窗口", "windows")}",
                                                        color = colors.textMuted,
                                                        fontSize = 11.sp
                                                    )
                                                }
                                            }
                                        }

                                        Button(
                                            enabled = !recovering,
                                            shape = RoundedCornerShape(RokBotRadius.pill),
                                            colors = ButtonDefaults.buttonColors(
                                                containerColor = if (running) colors.accent else colors.textPrimary
                                            ),
                                            onClick = {
                                                haptics.tick()
                                                if (running) {
                                                    NativeActivityLauncher.launchComputerViewer(
                                                        context = context,
                                                        agentId = card.agent.id,
                                                        agentName = card.agent.name,
                                                        interactive = true
                                                    )
                                                } else {
                                                    recoveringIds = recoveringIds + card.agent.id
                                                    scope.launch {
                                                        runCatching { repository.api.ensureForeverBox(card.agent.id) }
                                                            .onSuccess { latest ->
                                                                botCards = botCards.map {
                                                                    if (it.agent.id == card.agent.id) it.copy(status = latest) else it
                                                                }
                                                                haptics.confirm()
                                                                NativeActivityLauncher.launchComputerViewer(
                                                                    context = context,
                                                                    agentId = card.agent.id,
                                                                    agentName = card.agent.name,
                                                                    interactive = true
                                                                )
                                                            }
                                                            .onFailure { err ->
                                                                Toast.makeText(
                                                                    context,
                                                                    err.message ?: (if (isZh) "启动电脑失败" else "Failed to start container"),
                                                                    Toast.LENGTH_SHORT
                                                                ).show()
                                                            }
                                                        recoveringIds = recoveringIds - card.agent.id
                                                    }
                                                }
                                            }
                                        ) {
                                            if (recovering) {
                                                CircularProgressIndicator(
                                                    modifier = Modifier.size(14.dp),
                                                    color = Color.White,
                                                    strokeWidth = 2.dp
                                                )
                                            } else {
                                                Icon(
                                                    imageVector = if (running) Icons.Rounded.OpenInNew else Icons.Rounded.PlayArrow,
                                                    contentDescription = null,
                                                    modifier = Modifier.size(16.dp)
                                                )
                                                Spacer(Modifier.width(4.dp))
                                                Text(
                                                    text = if (running) tr("打开", "Open") else tr("启动", "Start"),
                                                    fontSize = 12.sp,
                                                    fontWeight = FontWeight.SemiBold
                                                )
                                            }
                                        }
                                    }

                                    if (cardDiskPressure != null) {
                                        DiskPressureInlineBadge(cardDiskPressure, isZh)
                                    }
                                }
                            }
                        }
                    }

                    if (computersRes.computers.isNotEmpty()) {
                        item {
                            SectionLabel(tr("远程主机节点", "Host Nodes"))
                            Spacer(Modifier.height(6.dp))
                            InsetGroup {
                                computersRes.computers.forEachIndexed { idx, node ->
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 16.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                                    ) {
                                        Icon(
                                            Icons.Rounded.DesktopWindows,
                                            contentDescription = null,
                                            tint = if (node.connected) colors.success else colors.textMuted,
                                            modifier = Modifier.size(20.dp)
                                        )
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = node.label.ifBlank { node.id },
                                                color = colors.textPrimary,
                                                fontSize = 14.sp,
                                                fontWeight = FontWeight.Medium
                                            )
                                            val meta = listOfNotNull(
                                                node.platform.takeIf { it.isNotBlank() },
                                                node.capabilities.takeIf { it.isNotEmpty() }?.joinToString(", ")
                                            ).joinToString(" · ")
                                            if (meta.isNotBlank()) {
                                                Text(meta, color = colors.textMuted, fontSize = 12.sp)
                                            }
                                            node.diskPressure?.let { p ->
                                                Spacer(Modifier.height(4.dp))
                                                DiskPressureInlineBadge(p, isZh)
                                            }
                                        }
                                        Surface(
                                            shape = RoundedCornerShape(RokBotRadius.pill),
                                            color = (if (node.connected) colors.success else colors.textMuted).copy(alpha = 0.14f)
                                        ) {
                                            Text(
                                                text = if (node.connected) tr("在线", "Online") else tr("离线", "Offline"),
                                                color = if (node.connected) colors.success else colors.textMuted,
                                                fontSize = 11.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                                            )
                                        }
                                    }
                                    if (idx < computersRes.computers.lastIndex) InsetDivider()
                                }
                            }
                        }
                    }

                    cuaStatus?.let { cua ->
                        item {
                            SectionLabel(tr("桌面辅助操控 (CUA)", "Desktop CUA Driver"))
                            Spacer(Modifier.height(6.dp))
                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.card),
                                color = colors.bgPaper,
                                border = BorderStroke(0.8.dp, colors.border),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Row(
                                    modifier = Modifier.padding(14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp)
                                ) {
                                    Icon(
                                        Icons.Rounded.Mouse,
                                        contentDescription = null,
                                        tint = if (cua.connected) colors.accent else colors.textMuted,
                                        modifier = Modifier.size(22.dp)
                                    )
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = cua.machineName.ifBlank { tr("本机桌面驱动", "Local Desktop Driver") },
                                            color = colors.textPrimary,
                                            fontSize = 14.sp,
                                            fontWeight = FontWeight.Medium
                                        )
                                        Text(
                                            text = if (cua.connected) {
                                                tr("已连接 (${cua.permissionMode})", "Connected (${cua.permissionMode})")
                                            } else if (cua.installed) {
                                                tr("已安装，待连接", "Installed, waiting connection")
                                            } else {
                                                tr("未安装", "Not installed")
                                            },
                                            color = colors.textMuted,
                                            fontSize = 12.sp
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

@Composable
private fun DiskPressurePillCard(pressure: BoxDiskPressure, isZh: Boolean) {
    val isCritical = pressure.level.equals("critical", ignoreCase = true)
    val tone = if (isCritical) RokBotPalette.danger else Color(0xFFD97706)
    val freeGb = String.format(Locale.US, "%.1f GB", pressure.freeBytes / (1024.0 * 1024.0 * 1024.0))
    val totalGb = String.format(Locale.US, "%.1f GB", pressure.totalBytes / (1024.0 * 1024.0 * 1024.0))

    Surface(
        shape = RoundedCornerShape(RokBotRadius.card),
        color = tone.copy(alpha = 0.12f),
        border = BorderStroke(0.8.dp, tone.copy(alpha = 0.35f)),
        modifier = Modifier.fillMaxWidth()
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = tone, modifier = Modifier.size(18.dp))
            Text(
                text = if (isCritical) {
                    if (isZh) "磁盘空间严重不足：仅剩 $freeGb / $totalGb" else "Critical disk pressure: $freeGb free of $totalGb"
                } else {
                    if (isZh) "磁盘空间紧张：剩余 $freeGb / $totalGb" else "Low disk space warning: $freeGb free of $totalGb"
                },
                color = tone,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f)
            )
        }
    }
}

@Composable
private fun DiskPressureInlineBadge(pressure: BoxDiskPressure, isZh: Boolean) {
    val isCritical = pressure.level.equals("critical", ignoreCase = true)
    val tone = if (isCritical) RokBotPalette.danger else Color(0xFFD97706)
    val freeGb = String.format(Locale.US, "%.1f GB", pressure.freeBytes / (1024.0 * 1024.0 * 1024.0))
    Surface(
        shape = RoundedCornerShape(RokBotRadius.pill),
        color = tone.copy(alpha = 0.14f)
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            Icon(Icons.Rounded.Storage, contentDescription = null, tint = tone, modifier = Modifier.size(12.dp))
            Text(
                text = if (isCritical) {
                    if (isZh) "磁盘告急 ($freeGb)" else "Disk critical ($freeGb free)"
                } else {
                    if (isZh) "磁盘偏紧 ($freeGb)" else "Disk low ($freeGb free)"
                },
                color = tone,
                fontSize = 11.sp,
                fontWeight = FontWeight.SemiBold
            )
        }
    }
}
