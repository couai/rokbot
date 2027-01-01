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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.DeviceInfo
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.TimeFormatter
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
fun ManageDevicesScreen(
    repository: ChatRepository,
    onBack: () -> Unit,
    onCurrentDeviceRevoked: () -> Unit = {}
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()

    var devices by remember { mutableStateOf<List<DeviceInfo>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var revokingId by remember { mutableStateOf<String?>(null) }
    var pendingRevoke by remember { mutableStateOf<DeviceInfo?>(null) }

    suspend fun reload() {
        loading = true
        devices = runCatching { repository.api.listMyDevices() }.getOrDefault(emptyList())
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
                    text = tr("已登录设备管理", "Manage Devices"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                IconButton(onClick = { scope.launch { reload() } }) {
                    Icon(Icons.Rounded.Refresh, contentDescription = tr("刷新", "Refresh"), tint = colors.textSecondary)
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
                loading -> CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
                devices.isEmpty() -> Text(
                    text = tr("暂无已记录的设备", "No devices found"),
                    color = colors.textMuted,
                    modifier = Modifier.align(Alignment.Center)
                )
                else -> {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        items(devices, key = { it.id }) { dev ->
                            val platformIcon = when (dev.platform.lowercase()) {
                                "ios", "iphone", "ipad" -> Icons.Rounded.PhoneIphone
                                "android" -> Icons.Rounded.PhoneAndroid
                                "web", "browser" -> Icons.Rounded.Language
                                else -> Icons.Rounded.Devices
                            }
                            val displayName = dev.effectiveName
                            Surface(
                                shape = SquircleShape(RokBotRadius.card),
                                color = colors.bgCard,
                                border = BorderStroke(
                                    RokBotSize.border,
                                    if (dev.isCurrent) colors.accent.copy(alpha = 0.45f) else colors.border
                                )
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp)
                                ) {
                                    Icon(platformIcon, contentDescription = null, tint = colors.textPrimary, modifier = Modifier.size(24.dp))
                                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            Text(
                                                text = displayName,
                                                color = colors.textPrimary,
                                                fontSize = 15.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f, fill = false)
                                            )
                                            if (dev.isCurrent) {
                                                Surface(
                                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                                    color = colors.accent
                                                ) {
                                                    Text(
                                                        text = tr("本机", "Current"),
                                                        color = colors.accentText,
                                                        fontSize = 10.5.sp,
                                                        fontWeight = FontWeight.SemiBold,
                                                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp)
                                                    )
                                                }
                                            }
                                        }
                                        val lastSeen = dev.effectiveLastSeenMs
                                        val sub = buildList {
                                            if (dev.platform.isNotBlank()) add(dev.platform)
                                            if (lastSeen > 0L) add(TimeFormatter.formatListTimestamp(lastSeen, isZh))
                                        }.joinToString(" · ")
                                        if (sub.isNotBlank()) {
                                            Text(sub, color = colors.textMuted, fontSize = 12.sp)
                                        }
                                    }
                                    TextButton(
                                        enabled = revokingId != dev.id,
                                        onClick = { pendingRevoke = dev }
                                    ) {
                                        if (revokingId == dev.id) {
                                            CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                                        } else {
                                            Text(tr("撤销", "Revoke"), color = colors.danger, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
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

    pendingRevoke?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingRevoke = null },
            containerColor = colors.bgCard,
            title = { Text(tr("撤销设备访问？", "Revoke Device?"), color = colors.textPrimary) },
            text = {
                Text(
                    text = if (target.isCurrent) {
                        tr("撤销本机后将立即退出登录并清除本地会话。", "Revoking this device will sign you out immediately.")
                    } else {
                        tr("撤销「${target.name.ifBlank { target.id }}」后该设备需重新登录。", "Revoking \"${target.name.ifBlank { target.id }}\" will require re-authentication.")
                    },
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    val dev = target
                    pendingRevoke = null
                    revokingId = dev.id
                    scope.launch {
                        runCatching { repository.api.revokeMyDevice(dev.id) }
                            .onSuccess {
                                haptics.confirm()
                                if (dev.isCurrent) {
                                    withContext(NonCancellable) {
                                        repository.unpairCurrentHost()
                                        onCurrentDeviceRevoked()
                                    }
                                } else {
                                    Toast.makeText(context, if (isZh) "已撤销设备" else "Device revoked", Toast.LENGTH_SHORT).show()
                                    reload()
                                }
                            }
                            .onFailure { err ->
                                haptics.reject()
                                Toast.makeText(context, err.message ?: "Revoke failed", Toast.LENGTH_SHORT).show()
                            }
                        revokingId = null
                    }
                }) { Text(tr("撤销", "Revoke"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(onClick = { pendingRevoke = null }) { Text(tr("取消", "Cancel")) }
            }
        )
    }
}
