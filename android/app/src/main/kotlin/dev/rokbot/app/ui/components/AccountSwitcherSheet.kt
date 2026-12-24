package dev.rokbot.app.ui.components

import android.content.Context
import android.widget.Toast
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Logout
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.local.SavedAccountStore
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.HomeUiState
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.launch

private data class SwitcherAccountUi(
    val id: String,
    val title: String,
    val subtitle: String,
    val role: String,
    val deviceId: String,
    val isActive: Boolean,
    val avatarDataUrl: String? = null
)

private fun extractMetaUsername(meta: String): String {
    val first = meta.split(" · ").firstOrNull()?.trim().orEmpty()
    return if (first.startsWith("@") && first.length > 1) first.substring(1).trim() else ""
}

private fun loadSwitcherAccounts(context: Context, state: HomeUiState): List<SwitcherAccountUi> {
    val history = runCatching { ConnectionHistory.load(context) }.getOrDefault(emptyList())
    val storedRecords = SavedAccountStore.dedupe(
        state.savedAccounts.ifEmpty {
            runCatching { SavedAccountStore.load(context) }.getOrDefault(emptyList())
        }
    )
    val byId = storedRecords.associateBy { it.id }
    val byDeviceId = storedRecords.filter { it.deviceId.isNotBlank() }.associateBy { it.deviceId }
    val byDedupe = storedRecords.associateBy {
        SavedAccountStore.dedupeKey(it.hostUrl, it.username, it.id)
    }

    if (history.isNotEmpty()) {
        val deduped = LinkedHashMap<String, SwitcherAccountUi>()
        history.forEach { entry ->
            val active = runCatching { ConnectionHistory.isCurrent(context, entry) }.getOrDefault(false)
            val meta = entry.accountMetaLine(context).ifBlank { entry.address.orEmpty() }
            val normHost = SavedAccountStore.normalizeHostUrl(entry.address.orEmpty())
            val metaUser = extractMetaUsername(meta)
            val rec = byId[entry.id]
                ?: entry.deviceId?.takeIf { it.isNotBlank() }?.let { byDeviceId[it] }
                ?: byDedupe[SavedAccountStore.dedupeKey(normHost, metaUser, entry.id)]
            val role = if (active) {
                state.profile.role?.takeIf { it.isNotBlank() }
                    ?: Storage.getAccountRole(context).orEmpty()
                    ?: rec?.role.orEmpty()
            } else {
                rec?.role.orEmpty()
            }
            val title = if (active) {
                state.profile.displayName.takeIf { it.isNotBlank() }
                    ?: entry.displayName().takeIf { it.isNotBlank() }
                    ?: rec?.displayName.orEmpty()
            } else {
                rec?.displayName?.takeIf { it.isNotBlank() } ?: entry.displayName()
            }
            val normUser = rec?.username?.trim()?.takeIf { it.isNotBlank() }
                ?: if (active) Storage.getAccountUsername(context).orEmpty().trim() else metaUser
            val key = SavedAccountStore.dedupeKey(normHost, normUser, entry.id)
            val ui = SwitcherAccountUi(
                id = entry.id,
                title = title,
                subtitle = meta,
                role = role,
                deviceId = entry.deviceId.orEmpty(),
                isActive = active,
                avatarDataUrl = if (active) {
                    state.profile.avatarDataUrl?.takeIf { it.isNotBlank() } ?: rec?.avatarDataUrl
                } else {
                    rec?.avatarDataUrl
                }
            )
            val existing = deduped[key]
            if (existing == null || (ui.isActive && !existing.isActive)) {
                deduped[key] = ui
            }
        }
        return deduped.values.toList()
    }

    return storedRecords.map { rec ->
        val active = SavedAccountStore.isCurrent(context, rec)
        SwitcherAccountUi(
            id = rec.id,
            title = rec.displayName.ifBlank { rec.username.ifBlank { rec.hostUrl } },
            subtitle = listOfNotNull(
                rec.username.takeIf { it.isNotBlank() }?.let { "@$it" },
                rec.hostUrl.takeIf { it.isNotBlank() }
            ).joinToString(" · "),
            role = rec.role,
            deviceId = rec.deviceId,
            isActive = active,
            avatarDataUrl = if (active) {
                state.profile.avatarDataUrl?.takeIf { it.isNotBlank() } ?: rec.avatarDataUrl
            } else {
                rec.avatarDataUrl
            }
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AccountSwitcherSheet(
    repository: ChatRepository,
    state: HomeUiState,
    onDismiss: () -> Unit,
    onAddNewAccount: () -> Unit,
    onSwitched: () -> Unit,
    onSignedOut: () -> Unit = {},
    onOpenSettings: (() -> Unit)? = null
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    var reloadTick by remember { mutableIntStateOf(0) }
    var switchingId by remember { mutableStateOf<String?>(null) }
    var switchError by remember { mutableStateOf<String?>(null) }
    var removingTarget by remember { mutableStateOf<SwitcherAccountUi?>(null) }
    var showSignOutConfirm by remember { mutableStateOf(false) }

    val accounts = remember(state.savedAccounts, state.profile, reloadTick) {
        loadSwitcherAccounts(context, state)
    }

    ModalBottomSheet(
        onDismissRequest = { if (switchingId == null) onDismiss() },
        containerColor = colors.bgHeader,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp)
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 12.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = tr("账号切换", "Switch Account"),
                        color = colors.textPrimary,
                        fontSize = 19.sp,
                        fontWeight = FontWeight.Bold
                    )
                    Text(
                        text = tr(
                            "已保存 ${accounts.size} 个账号 · 一键切换无需重登",
                            "${accounts.size} saved · 1-tap switch"
                        ),
                        color = colors.textSecondary,
                        fontSize = 12.5.sp
                    )
                }
                if (onOpenSettings != null) {
                    FilledTonalIconButton(
                        onClick = {
                            onDismiss()
                            onOpenSettings()
                        },
                        colors = IconButtonDefaults.filledTonalIconButtonColors(
                            containerColor = colors.bgCard,
                            contentColor = colors.textPrimary
                        )
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Settings,
                            contentDescription = tr("设置", "Settings"),
                            modifier = Modifier.size(19.dp)
                        )
                    }
                }
            }

            if (!switchError.isNullOrBlank()) {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.danger.copy(alpha = 0.12f),
                    border = BorderStroke(RokBotSize.border, colors.danger.copy(alpha = 0.35f)),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 10.dp)
                ) {
                    Text(
                        text = switchError.orEmpty(),
                        color = colors.danger,
                        fontSize = 13.sp,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)
                    )
                }
            }

            val activeKey = accounts.firstOrNull { it.isActive }?.id.orEmpty()
            AnimatedContent(
                targetState = activeKey to (switchingId ?: ""),
                transitionSpec = {
                    fadeIn(animationSpec = tween(220)) togetherWith fadeOut(animationSpec = tween(160))
                },
                label = "accountSwitchCrossfade"
            ) { (_, _) ->
            InsetGroup {
                accounts.forEachIndexed { idx, item ->
                    if (idx > 0) InsetDivider()
                    val profileAvatar = if (item.isActive) {
                        state.profile.avatarDataUrl?.takeIf { it.isNotBlank() } ?: item.avatarDataUrl
                    } else {
                        item.avatarDataUrl?.takeIf { it.isNotBlank() }
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(enabled = switchingId == null) {
                                if (item.isActive) {
                                    onDismiss()
                                } else {
                                    switchingId = item.id
                                    switchError = null
                                    scope.launch {
                                        val res = repository.switchSavedAccount(item.id)
                                        switchingId = null
                                        res.onSuccess {
                                            haptics.confirm()
                                            onSwitched()
                                        }.onFailure { err ->
                                            haptics.reject()
                                            switchError = err.message ?: (if (isZh) "切换账号失败" else "Account switch failed")
                                        }
                                    }
                                }
                            }
                            .padding(start = 14.dp, end = 6.dp, top = 11.dp, bottom = 11.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Box(
                            modifier = Modifier
                                .size(40.dp)
                                .clip(CircleShape)
                                .border(
                                    width = if (item.isActive) 1.5.dp else 1.dp,
                                    color = if (item.isActive) colors.accent else colors.border,
                                    shape = CircleShape
                                )
                        ) {
                            SingleAvatarCore(
                                id = item.deviceId.ifBlank { item.id },
                                name = item.title,
                                avatarUrl = profileAvatar,
                                size = 40.dp
                            )
                        }
                        Spacer(Modifier.width(12.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                Text(
                                    text = item.title,
                                    color = colors.textPrimary,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false)
                                )
                                if (item.role.isNotBlank()) {
                                    val isAdmin = item.role.equals("admin", ignoreCase = true)
                                    Surface(
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        color = if (isAdmin) colors.accent else colors.bgSurface2
                                    ) {
                                        Text(
                                            text = if (isAdmin) tr("管理员", "Admin") else tr("成员", "Member"),
                                            color = if (isAdmin) colors.accentText else colors.textSecondary,
                                            fontSize = 10.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                                        )
                                    }
                                }
                            }
                            if (item.subtitle.isNotBlank()) {
                                Text(
                                    text = item.subtitle,
                                    color = colors.textSecondary,
                                    fontSize = 12.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }

                        when {
                            switchingId == item.id -> {
                                CircularProgressIndicator(
                                    strokeWidth = 2.dp,
                                    modifier = Modifier
                                        .padding(horizontal = 10.dp)
                                        .size(18.dp)
                                )
                            }
                            item.isActive -> {
                                Icon(
                                    imageVector = Icons.Rounded.CheckCircle,
                                    contentDescription = tr("当前账号", "Active account"),
                                    tint = colors.accent,
                                    modifier = Modifier
                                        .padding(horizontal = 8.dp)
                                        .size(20.dp)
                                )
                            }
                        }

                        if (!item.isActive) {
                            IconButton(
                                onClick = { removingTarget = item },
                                enabled = switchingId == null,
                                modifier = Modifier.size(36.dp)
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.DeleteOutline,
                                    contentDescription = tr("移除账号", "Remove account"),
                                    tint = colors.textMuted,
                                    modifier = Modifier.size(18.dp)
                                )
                            }
                        }
                    }
                }
                if (accounts.isNotEmpty()) InsetDivider()
                InsetNavRow(
                    title = tr("+ 添加账号", "+ Add Account"),
                    subtitle = tr("登录新账号或新 Host，保留已保存账号", "Sign in to another account without losing saved ones"),
                    leadingIcon = Icons.Rounded.PersonAdd,
                    onClick = {
                        onDismiss()
                        onAddNewAccount()
                    }
                )
            }
            }

            Spacer(Modifier.height(12.dp))

            InsetGroup {
                InsetNavRow(
                    title = tr("退出当前账号", "Sign Out"),
                    subtitle = tr("清除当前会话凭证并返回登录页", "Clear current session credentials and return to login"),
                    leadingIcon = Icons.AutoMirrored.Rounded.Logout,
                    titleColor = colors.danger,
                    trailingIcon = null,
                    enabled = switchingId == null,
                    onClick = { showSignOutConfirm = true }
                )
            }

            Spacer(Modifier.height(24.dp))
        }
    }

    removingTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { removingTarget = null },
            containerColor = colors.bgCard,
            title = { Text(tr("移除已保存账号？", "Remove saved account?"), color = colors.textPrimary) },
            text = {
                Text(
                    text = tr(
                        "将从本设备移除「${target.title}」的登录凭证，不会影响 Host 上的账号数据。",
                        "Removes locally saved credentials for \"${target.title}\" from this device."
                    ),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    val id = target.id
                    removingTarget = null
                    scope.launch {
                        repository.removeSavedAccount(id)
                        reloadTick++
                        haptics.destructiveConfirm()
                        Toast.makeText(context, if (isZh) "已移除账号" else "Account removed", Toast.LENGTH_SHORT).show()
                    }
                }) {
                    Text(tr("移除", "Remove"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { removingTarget = null }) {
                    Text(tr("取消", "Cancel"), color = colors.textSecondary)
                }
            }
        )
    }

    if (showSignOutConfirm) {
        AlertDialog(
            onDismissRequest = { showSignOutConfirm = false },
            containerColor = colors.bgCard,
            title = { Text(tr("退出当前账号？", "Sign out of current account?"), color = colors.textPrimary) },
            text = {
                Text(
                    text = tr(
                        "将清除当前会话凭证；其他已保存的账号仍会保留。",
                        "Clears your current session credentials; other saved accounts stay saved."
                    ),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showSignOutConfirm = false
                    scope.launch {
                        repository.unpairCurrentHost()
                        haptics.destructiveConfirm()
                        onDismiss()
                        onSignedOut()
                    }
                }) {
                    Text(tr("退出登录", "Sign Out"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { showSignOutConfirm = false }) {
                    Text(tr("取消", "Cancel"), color = colors.textSecondary)
                }
            }
        )
    }
}
