package dev.rokbot.app.ui.settings

import android.widget.Toast
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.RokBotSwitch
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import kotlinx.coroutines.launch

/**
 * Unified monochrome Change Password modal dialog backed by `POST /local/account/password`.
 * Shared between [AccountProfileSubpage] and [dev.rokbot.app.ui.pairing.PairingScreen].
 */
@Composable
fun ChangePasswordDialog(
    repository: ChatRepository,
    onDismiss: () -> Unit,
    onSuccess: (() -> Unit)? = null
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()

    var currentPassword by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirmPassword by remember { mutableStateOf("") }
    var revokeOtherDevices by remember { mutableStateOf(false) }
    var showCurrent by remember { mutableStateOf(false) }
    var showNew by remember { mutableStateOf(false) }
    var showConfirm by remember { mutableStateOf(false) }
    var submitting by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }

    fun submit() {
        if (submitting) return
        when {
            currentPassword.isEmpty() -> {
                errorText = if (isZh) "请输入当前密码" else "Please enter your current password"
                haptics.reject()
                return
            }
            newPassword.length < 8 -> {
                errorText = if (isZh) "新密码至少需要 8 位字符" else "New password must be at least 8 characters"
                haptics.reject()
                return
            }
            newPassword.length > 128 -> {
                errorText = if (isZh) "新密码不能超过 128 位字符" else "New password must be at most 128 characters"
                haptics.reject()
                return
            }
            newPassword != confirmPassword -> {
                errorText = if (isZh) "两次输入的新密码不一致" else "New passwords do not match"
                haptics.reject()
                return
            }
            newPassword == currentPassword -> {
                errorText = if (isZh) "新密码不能与当前密码相同" else "New password must be different from current password"
                haptics.reject()
                return
            }
        }
        submitting = true
        errorText = null
        scope.launch {
            runCatching {
                repository.api.changePassword(
                    currentPassword = currentPassword,
                    newPassword = newPassword,
                    revokeOtherDevices = revokeOtherDevices
                )
            }.onSuccess { res ->
                submitting = false
                haptics.confirm()
                val msg = if (revokeOtherDevices && res.revokedDevicesCount > 0) {
                    if (isZh) "密码已修改，已下线 ${res.revokedDevicesCount} 台其他设备"
                    else "Password updated (${res.revokedDevicesCount} other device(s) signed out)"
                } else {
                    if (isZh) "密码已修改" else "Password updated"
                }
                Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                onSuccess?.invoke()
                onDismiss()
            }.onFailure { err ->
                submitting = false
                haptics.reject()
                val httpCode = (err as? HostHttpException)?.statusCode
                errorText = when (httpCode) {
                    401 -> if (isZh) "当前密码不正确" else "Current password is incorrect"
                    429 -> if (isZh) "尝试过于频繁，请稍后再试" else "Too many attempts. Please try again later."
                    else -> err.message?.takeIf { it.isNotBlank() }
                        ?: if (isZh) "修改密码失败" else "Failed to change password"
                }
            }
        }
    }

    AlertDialog(
        onDismissRequest = { if (!submitting) onDismiss() },
        containerColor = colors.bgCard,
        shape = RoundedCornerShape(RokBotRadius.card),
        title = {
            Text(
                text = tr("修改密码", "Change Password"),
                color = colors.textPrimary,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold
            )
        },
        text = {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                OutlinedTextField(
                    value = currentPassword,
                    onValueChange = {
                        currentPassword = it
                        errorText = null
                    },
                    label = { Text(tr("当前密码", "Current Password")) },
                    leadingIcon = { Icon(Icons.Rounded.Lock, contentDescription = null, tint = colors.textMuted) },
                    trailingIcon = {
                        IconButton(onClick = { showCurrent = !showCurrent }) {
                            Icon(
                                imageVector = if (showCurrent) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                contentDescription = tr("显示密码", "Toggle password visibility"),
                                tint = colors.textMuted
                            )
                        }
                    },
                    visualTransformation = if (showCurrent) VisualTransformation.None else PasswordVisualTransformation(),
                    singleLine = true,
                    enabled = !submitting,
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        imeAction = ImeAction.Next
                    ),
                    shape = RoundedCornerShape(RokBotRadius.input),
                    modifier = Modifier.fillMaxWidth()
                )

                OutlinedTextField(
                    value = newPassword,
                    onValueChange = {
                        if (it.length <= 128) {
                            newPassword = it
                            errorText = null
                        }
                    },
                    label = { Text(tr("新密码（至少 8 位）", "New Password (min 8 chars)")) },
                    leadingIcon = { Icon(Icons.Rounded.Lock, contentDescription = null, tint = colors.textMuted) },
                    trailingIcon = {
                        IconButton(onClick = { showNew = !showNew }) {
                            Icon(
                                imageVector = if (showNew) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                contentDescription = tr("显示密码", "Toggle password visibility"),
                                tint = colors.textMuted
                            )
                        }
                    },
                    visualTransformation = if (showNew) VisualTransformation.None else PasswordVisualTransformation(),
                    singleLine = true,
                    enabled = !submitting,
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        imeAction = ImeAction.Next
                    ),
                    shape = RoundedCornerShape(RokBotRadius.input),
                    modifier = Modifier.fillMaxWidth()
                )

                OutlinedTextField(
                    value = confirmPassword,
                    onValueChange = {
                        if (it.length <= 128) {
                            confirmPassword = it
                            errorText = null
                        }
                    },
                    label = { Text(tr("确认新密码", "Confirm New Password")) },
                    leadingIcon = { Icon(Icons.Rounded.Lock, contentDescription = null, tint = colors.textMuted) },
                    trailingIcon = {
                        IconButton(onClick = { showConfirm = !showConfirm }) {
                            Icon(
                                imageVector = if (showConfirm) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                contentDescription = tr("显示密码", "Toggle password visibility"),
                                tint = colors.textMuted
                            )
                        }
                    },
                    visualTransformation = if (showConfirm) VisualTransformation.None else PasswordVisualTransformation(),
                    singleLine = true,
                    enabled = !submitting,
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        imeAction = ImeAction.Done
                    ),
                    keyboardActions = KeyboardActions(onDone = { submit() }),
                    shape = RoundedCornerShape(RokBotRadius.input),
                    modifier = Modifier.fillMaxWidth()
                )

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 2.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(modifier = Modifier.weight(1f).padding(end = 10.dp)) {
                        Text(
                            text = tr("同时下线其他设备", "Sign out other devices"),
                            color = colors.textPrimary,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium
                        )
                        Text(
                            text = tr("撤销其他已配对设备的会话令牌", "Revoke sessions on all other devices"),
                            color = colors.textMuted,
                            fontSize = 12.sp
                        )
                    }
                    RokBotSwitch(
                        checked = revokeOtherDevices,
                        enabled = !submitting,
                        onCheckedChange = { revokeOtherDevices = it }
                    )
                }

                if (!errorText.isNullOrBlank()) {
                    Text(
                        text = errorText.orEmpty(),
                        color = colors.danger,
                        fontSize = 12.5.sp
                    )
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { submit() },
                enabled = !submitting,
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.accent,
                    contentColor = colors.accentText
                )
            ) {
                if (submitting) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(15.dp),
                        strokeWidth = 2.dp,
                        color = colors.accentText
                    )
                    Spacer(Modifier.width(6.dp))
                }
                Text(
                    text = if (submitting) tr("提交中…", "Saving…") else tr("确认修改", "Update"),
                    fontWeight = FontWeight.SemiBold
                )
            }
        },
        dismissButton = {
            TextButton(
                enabled = !submitting,
                onClick = onDismiss
            ) {
                Text(tr("取消", "Cancel"), color = colors.textSecondary)
            }
        }
    )
}
