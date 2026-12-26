package dev.rokbot.app.ui.settings

import androidx.compose.foundation.BorderStroke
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.BoxDiskPressure
import dev.rokbot.app.data.model.ComputersListResponse
import dev.rokbot.app.data.model.CuaDriverStatus
import dev.rokbot.app.data.repo.ChatRepository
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
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import java.util.Locale

@Composable
fun ComputersScreen(
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    var loading by remember { mutableStateOf(true) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var computersRes by remember { mutableStateOf(ComputersListResponse()) }
    var cuaStatus by remember { mutableStateOf<CuaDriverStatus?>(null) }
    var busyNodeId by remember { mutableStateOf<String?>(null) }

    suspend fun refresh() {
        loading = true
        errorMessage = null
        runCatching {
            coroutineScope {
                val compDef = async { runCatching { repository.api.getComputers() }.getOrDefault(ComputersListResponse()) }
                val cuaDef = async { runCatching { repository.api.getCuaDriverStatus() }.getOrNull() }
                Pair(compDef.await(), cuaDef.await())
            }
        }.onSuccess { (comp, cua) ->
            computersRes = comp
            cuaStatus = cua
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

                if (loading && computersRes.computers.isEmpty() && cuaStatus == null) {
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
                } else if (errorMessage != null && computersRes.computers.isEmpty() && cuaStatus == null) {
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
                } else if (computersRes.computers.isEmpty() && cuaStatus == null) {
                    item {
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.card),
                            color = colors.bgPaper,
                            border = BorderStroke(0.8.dp, colors.border),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 24.dp, vertical = 32.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Icon(
                                    Icons.Rounded.DesktopWindows,
                                    contentDescription = null,
                                    tint = colors.textMuted,
                                    modifier = Modifier.size(32.dp)
                                )
                                Text(
                                    text = tr("暂无已连接的电脑", "No connected computers"),
                                    color = colors.textPrimary,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    textAlign = TextAlign.Center
                                )
                                Text(
                                    text = tr(
                                        "在桌面端登录同一账号后，即可在此查看远程主机节点与 CUA 状态",
                                        "Sign in on Desktop with the same account to view host nodes and CUA status"
                                    ),
                                    color = colors.textMuted,
                                    fontSize = 13.sp,
                                    textAlign = TextAlign.Center
                                )
                            }
                        }
                    }
                } else {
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
                                    if (node.connected && !node.id.startsWith("boxd")) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(start = 46.dp, end = 14.dp, bottom = 10.dp),
                                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                                        ) {
                                            OutlinedButton(
                                                onClick = {
                                                    busyNodeId = node.id
                                                    scope.launch {
                                                        repository.api.testComputerObserve(node.id)
                                                        busyNodeId = null
                                                    }
                                                },
                                                enabled = busyNodeId != node.id,
                                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                                                modifier = Modifier.height(30.dp)
                                            ) {
                                                Text(tr("观测屏幕", "Observe"), fontSize = 11.5.sp)
                                            }
                                            OutlinedButton(
                                                onClick = {
                                                    busyNodeId = node.id
                                                    scope.launch {
                                                        repository.api.emergencyStopComputer(node.id, "android")
                                                        refresh()
                                                        busyNodeId = null
                                                    }
                                                },
                                                enabled = busyNodeId != node.id,
                                                colors = ButtonDefaults.outlinedButtonColors(contentColor = RokBotPalette.danger),
                                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                                                modifier = Modifier.height(30.dp)
                                            ) {
                                                Text(tr("急停", "Stop"), fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold)
                                            }
                                        }
                                    }
                                    if (idx < computersRes.computers.lastIndex) InsetDivider()
                                }
                            }
                        }
                    }

                    cuaStatus?.let { cua ->
                        item {
                            SectionLabel(tr("原生电脑控制 (Native CUA v2)", "Native Computer Control (CUA v2)"))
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
                                            text = cua.machineName.ifBlank { tr("原生电脑控制", "Native Computer Control") },
                                            color = colors.textPrimary,
                                            fontSize = 14.sp,
                                            fontWeight = FontWeight.Medium
                                        )
                                        Text(
                                            text = tr("已内化为核心能力，支持观测、放大与批量动作", "Built-in core capability with observe, zoom & batch actions"),
                                            color = colors.textMuted,
                                            fontSize = 12.sp
                                        )
                                    }
                                    Switch(
                                        checked = cua.enabled,
                                        onCheckedChange = { next ->
                                            cuaStatus = cua.copy(enabled = next)
                                            scope.launch {
                                                val ok = repository.api.toggleCuaDriver(next)
                                                if (!ok) {
                                                    cuaStatus = cua.copy(enabled = !next)
                                                }
                                            }
                                        }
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
