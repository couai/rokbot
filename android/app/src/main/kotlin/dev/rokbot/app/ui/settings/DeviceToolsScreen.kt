package dev.rokbot.app.ui.settings

import android.Manifest
import android.app.AlarmManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.InsetDivider
import dev.rokbot.app.ui.components.InsetGroup
import dev.rokbot.app.ui.components.InsetToggleRow
import dev.rokbot.app.ui.components.SectionLabel
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.nativeapp.Storage

private data class DeviceToolCapability(
    val key: String,
    val titleZh: String,
    val titleEn: String,
    val descZh: String,
    val descEn: String,
    val icon: ImageVector
)

private val DEVICE_TOOLS_CATALOG = listOf(
    DeviceToolCapability(
        key = "calendar",
        titleZh = "日历",
        titleEn = "Calendar",
        descZh = "允许在本地查询或创建日程事件",
        descEn = "Query and draft local calendar events",
        icon = Icons.Rounded.CalendarToday
    ),
    DeviceToolCapability(
        key = "contacts",
        titleZh = "通讯录",
        titleEn = "Contacts",
        descZh = "在起草消息时安全检索联系人姓名",
        descEn = "Safely look up contact names for drafts",
        icon = Icons.Rounded.Contacts
    ),
    DeviceToolCapability(
        key = "location",
        titleZh = "位置信息",
        titleEn = "Location",
        descZh = "为天气与附近地点卡片提供城市级定位",
        descEn = "Provide coarse location for weather & places",
        icon = Icons.Rounded.LocationOn
    ),
    DeviceToolCapability(
        key = "alarms",
        titleZh = "闹钟与提醒",
        titleEn = "Alarms & Reminders",
        descZh = "设置定时闹钟与倒计时提醒",
        descEn = "Schedule local alarms and reminders",
        icon = Icons.Rounded.Alarm
    ),
    DeviceToolCapability(
        key = "notifications",
        titleZh = "系统通知",
        titleEn = "Notifications",
        descZh = "在任务完成或需确认时发送推送提醒",
        descEn = "Deliver completion & approval alerts",
        icon = Icons.Rounded.NotificationsActive
    )
)

internal fun readDeviceToolPermissionGranted(context: Context, key: String): Boolean {
    return when (key) {
        "calendar" -> ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED
        "contacts" -> ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED
        "location" -> ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        "alarms" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val am = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
            runCatching { am?.canScheduleExactAlarms() == true }.getOrDefault(false)
        } else {
            true
        }
        "notifications" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else {
            runCatching { NotificationManagerCompat.from(context).areNotificationsEnabled() }.getOrDefault(true)
        }
        else -> false
    }
}

@Composable
fun DeviceToolsScreen(
    onBack: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    var refreshTick by remember { mutableIntStateOf(0) }

    val notifPermLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) {
        refreshTick += 1
    }

    val toggleStates = remember {
        mutableStateMapOf<String, Boolean>().apply {
            DEVICE_TOOLS_CATALOG.forEach { cap ->
                put(cap.key, Storage.getStringPref(context, "device_tool_${cap.key}", "0") == "1")
            }
        }
    }

    fun openSystemSettings() {
        runCatching {
            context.startActivity(
                Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.fromParts("package", context.packageName, null)
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }
    }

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
                    text = tr("设备工具与权限", "Device Tools & Permissions"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
            }
        }
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Text(
                text = tr(
                    "管理本机能力开关与 Android 运行时授权状态。所有操作均在本机安全沙盒内执行。",
                    "Manage local device tool toggles and Android runtime permission status."
                ),
                color = colors.textSecondary,
                fontSize = 13.sp
            )

            SectionLabel(tr("运行时权限状态", "Runtime Permissions"))
            InsetGroup {
                DEVICE_TOOLS_CATALOG.forEachIndexed { idx, cap ->
                    if (idx > 0) InsetDivider()
                    val granted = remember(refreshTick, cap.key) {
                        readDeviceToolPermissionGranted(context, cap.key)
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(cap.icon, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(20.dp))
                        Spacer(Modifier.width(12.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(if (isZh) cap.titleZh else cap.titleEn, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                            Text(if (isZh) cap.descZh else cap.descEn, color = colors.textMuted, fontSize = 12.sp)
                        }
                        Surface(
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            color = (if (granted) colors.success else colors.warning).copy(alpha = 0.14f)
                        ) {
                            Text(
                                text = if (granted) tr("已授权", "Granted") else tr("未授权", "Not granted"),
                                color = if (granted) colors.success else colors.warning,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                            )
                        }
                        if (!granted) {
                            Spacer(Modifier.width(6.dp))
                            TextButton(
                                onClick = {
                                    if (cap.key == "notifications" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                        notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                                    } else {
                                        openSystemSettings()
                                    }
                                },
                                contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp)
                            ) {
                                Text(tr("设置", "Allow"), fontSize = 12.sp)
                            }
                        }
                    }
                }
            }

            SectionLabel(tr("安全本地工具开关", "Local Tool Toggles"))
            InsetGroup {
                DEVICE_TOOLS_CATALOG.forEachIndexed { idx, cap ->
                    if (idx > 0) InsetDivider()
                    val checked = toggleStates[cap.key] == true
                    InsetToggleRow(
                        title = if (isZh) "启用${cap.titleZh}工具" else "Enable ${cap.titleEn}",
                        subtitle = if (isZh) cap.descZh else cap.descEn,
                        checked = checked,
                        leadingIcon = cap.icon,
                        onCheckedChange = { next ->
                            haptics.switchToggle()
                            toggleStates[cap.key] = next
                            Storage.setStringPref(context, "device_tool_${cap.key}", if (next) "1" else "0")
                        }
                    )
                }
            }

            OutlinedButton(
                onClick = { openSystemSettings() },
                shape = RoundedCornerShape(RokBotRadius.pill),
                modifier = Modifier.fillMaxWidth()
            ) {
                Icon(Icons.Rounded.Settings, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text(tr("打开系统应用权限设置", "Open Android App Permissions"))
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}
