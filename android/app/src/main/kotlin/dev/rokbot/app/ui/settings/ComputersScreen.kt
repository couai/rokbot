package dev.rokbot.app.ui.settings

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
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
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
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
    var permBusyNodeId by remember { mutableStateOf<String?>(null) }
    var screenshotsByNodeId by remember { mutableStateOf<Map<String, ImageBitmap>>(emptyMap()) }
    var previewBitmap by remember { mutableStateOf<ImageBitmap?>(null) }
    var statusNotice by remember { mutableStateOf<String?>(null) }
    val homeState by repository.homeState.collectAsState()
    val hostSettings = homeState.hostSettings
    val isAdmin = homeState.profile.role?.equals("admin", ignoreCase = true) == true

    fun permLabel(mode: String): String = when (mode) {
        "always" -> if (isZh) "始终允许" else "Always"
        "never" -> if (isZh) "从不允许" else "Never"
        else -> if (isZh) "每次询问" else "Ask"
    }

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

                statusNotice?.let { notice ->
                    item {
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = colors.bgPaper,
                            border = BorderStroke(0.8.dp, colors.border),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(notice, color = colors.textSecondary, fontSize = 12.sp, modifier = Modifier.weight(1f))
                                TextButton(onClick = { statusNotice = null }) {
                                    Text(tr("关闭", "Dismiss"), fontSize = 11.sp)
                                }
                            }
                        }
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
                                    val isBoxd = node.id == "boxd-primary" || node.id.startsWith("boxd")
                                    val currentPerm = hostSettings.localToolPermissionByMachineId[node.id]
                                        ?: node.localToolPermission
                                        ?: hostSettings.localToolPermission
                                    val canEditPerm = isAdmin || (!isBoxd && node.id != "local-virtual" && node.id != "host-local")
                                    var permMenuExpanded by remember(node.id) { mutableStateOf(false) }

                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(start = 46.dp, end = 14.dp, bottom = 10.dp),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Box {
                                            OutlinedButton(
                                                onClick = { permMenuExpanded = true },
                                                enabled = canEditPerm && permBusyNodeId != node.id,
                                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                                modifier = Modifier.height(30.dp)
                                            ) {
                                                Text(permLabel(currentPerm), fontSize = 11.5.sp)
                                                Icon(Icons.Rounded.ArrowDropDown, contentDescription = null, modifier = Modifier.size(16.dp))
                                            }
                                            DropdownMenu(
                                                expanded = permMenuExpanded,
                                                onDismissRequest = { permMenuExpanded = false }
                                            ) {
                                                listOf("ask", "always", "never").forEach { mode ->
                                                    DropdownMenuItem(
                                                        text = { Text(permLabel(mode)) },
                                                        onClick = {
                                                            permMenuExpanded = false
                                                            permBusyNodeId = node.id
                                                            scope.launch {
                                                                runCatching {
                                                                    repository.updateHostSettingsPatch(buildJsonObject {
                                                                        put("localToolPermission", mode)
                                                                        put("localToolPermissionMachineId", node.id)
                                                                    })
                                                                }.onSuccess {
                                                                    computersRes = computersRes.copy(
                                                                        computers = computersRes.computers.map { item ->
                                                                            if (item.id == node.id) item.copy(localToolPermission = mode) else item
                                                                        }
                                                                    )
                                                                    statusNotice = if (isZh) {
                                                                        "${node.label.ifBlank { node.id }} 执行权限已设为「${permLabel(mode)}」"
                                                                    } else {
                                                                        "${node.label.ifBlank { node.id }} permission set to ${permLabel(mode)}"
                                                                    }
                                                                }.onFailure { err ->
                                                                    statusNotice = err.message ?: (if (isZh) "更新权限失败" else "Failed to update permission")
                                                                }
                                                                permBusyNodeId = null
                                                            }
                                                        }
                                                    )
                                                }
                                            }
                                        }

                                        if (node.connected && !isBoxd) {
                                            OutlinedButton(
                                                onClick = {
                                                    busyNodeId = node.id
                                                    scope.launch {
                                                        val res = repository.api.captureComputerScreenshot(node.id)
                                                        if (!res.ok) {
                                                            statusNotice = res.error ?: (if (isZh) "截屏失败" else "Screenshot failed")
                                                        } else if (!res.screenshotBase64.isNullOrBlank()) {
                                                            val decoded = withContext(Dispatchers.Default) {
                                                                runCatching {
                                                                    val bytes = Base64.decode(res.screenshotBase64, Base64.DEFAULT)
                                                                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
                                                                }.getOrNull()
                                                            }
                                                            if (decoded != null) {
                                                                screenshotsByNodeId = screenshotsByNodeId + (node.id to decoded)
                                                                statusNotice = if (isZh) "已获取屏幕截图" else "Screenshot captured"
                                                            } else {
                                                                statusNotice = if (isZh) "截图解码失败" else "Failed to decode screenshot"
                                                            }
                                                        } else {
                                                            statusNotice = if (isZh) "未返回屏幕截图" else "No screenshot returned"
                                                        }
                                                        busyNodeId = null
                                                    }
                                                },
                                                enabled = busyNodeId != node.id,
                                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                                                modifier = Modifier.height(30.dp)
                                            ) {
                                                Icon(Icons.Rounded.CameraAlt, contentDescription = null, modifier = Modifier.size(14.dp))
                                                Spacer(Modifier.width(4.dp))
                                                Text(tr("截屏", "Screenshot"), fontSize = 11.5.sp)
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

                                    screenshotsByNodeId[node.id]?.let { shotBmp ->
                                        Column(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(start = 46.dp, end = 14.dp, bottom = 12.dp),
                                            verticalArrangement = Arrangement.spacedBy(4.dp)
                                        ) {
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                verticalAlignment = Alignment.CenterVertically
                                            ) {
                                                Text(
                                                    text = tr("屏幕截图", "Screenshot"),
                                                    color = colors.textMuted,
                                                    fontSize = 11.sp,
                                                    fontWeight = FontWeight.SemiBold,
                                                    modifier = Modifier.weight(1f)
                                                )
                                                IconButton(
                                                    onClick = { screenshotsByNodeId = screenshotsByNodeId - node.id },
                                                    modifier = Modifier.size(24.dp)
                                                ) {
                                                    Icon(Icons.Rounded.Close, contentDescription = tr("关闭截图", "Close screenshot"), tint = colors.textMuted, modifier = Modifier.size(16.dp))
                                                }
                                            }
                                            Image(
                                                bitmap = shotBmp,
                                                contentDescription = "${node.label} screenshot",
                                                contentScale = ContentScale.Fit,
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .heightIn(max = 190.dp)
                                                    .clip(RoundedCornerShape(10.dp))
                                                    .clickable { previewBitmap = shotBmp }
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

    previewBitmap?.let { bmp ->
        Dialog(onDismissRequest = { previewBitmap = null }) {
            Surface(
                shape = RoundedCornerShape(RokBotRadius.card),
                color = colors.bgPaper,
                border = BorderStroke(0.8.dp, colors.border)
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                        Text(tr("屏幕截图", "Screenshot"), color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                        IconButton(onClick = { previewBitmap = null }, modifier = Modifier.size(28.dp)) {
                            Icon(Icons.Rounded.Close, contentDescription = tr("关闭", "Close"), tint = colors.textSecondary)
                        }
                    }
                    Image(
                        bitmap = bmp,
                        contentDescription = tr("屏幕截图", "Screenshot"),
                        contentScale = ContentScale.Fit,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 520.dp)
                            .clip(RoundedCornerShape(10.dp))
                    )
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
