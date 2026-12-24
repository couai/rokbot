package dev.rokbot.app.ui.connectors

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Star
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.ConnectorAccount
import dev.rokbot.app.ui.components.RokBotSwitch
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius

/** Add a connector account: label, optional email and optional API key (blank key = demo account). */
@Composable
internal fun AddConnectorAccountDialog(
    connectorName: String,
    isFirstAccount: Boolean,
    saving: Boolean,
    onDismiss: () -> Unit,
    onSubmit: (label: String, email: String, apiKey: String, setDefault: Boolean) -> Unit
) {
    val colors = RokBotPalette
    var label by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var apiKey by remember { mutableStateOf("") }
    var showKey by remember { mutableStateOf(false) }
    var setDefault by remember { mutableStateOf(isFirstAccount) }

    AlertDialog(
        onDismissRequest = { if (!saving) onDismiss() },
        containerColor = colors.bgCard,
        title = { Text(tr("添加 $connectorName 账号", "Add $connectorName account"), color = colors.textPrimary) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = label,
                    onValueChange = { label = it.take(80) },
                    label = { Text(tr("账号名称 *", "Label *")) },
                    placeholder = { Text(tr("例如：工作账号", "e.g. Work")) },
                    singleLine = true,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = email,
                    onValueChange = { email = it.trim() },
                    label = { Text(tr("邮箱（可选）", "Email (optional)")) },
                    singleLine = true,
                    enabled = !saving,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = apiKey,
                    onValueChange = { apiKey = it.trim() },
                    label = { Text(tr("API Key（可选）", "API key (optional)")) },
                    singleLine = true,
                    enabled = !saving,
                    visualTransformation = if (showKey) VisualTransformation.None else PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                    trailingIcon = {
                        IconButton(onClick = { showKey = !showKey }) {
                            Icon(
                                if (showKey) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                contentDescription = tr("显示/隐藏", "Show/hide")
                            )
                        }
                    },
                    modifier = Modifier.fillMaxWidth()
                )
                Text(
                    text = if (apiKey.isBlank()) {
                        tr("未填写 API Key 时将创建演示账号，可稍后在 Host 管理端完成授权。", "Without an API key a demo account is created; authorize later in the Host console.")
                    } else {
                        tr("API Key 仅保存在你的 Host 上。", "The API key is stored only on your Host.")
                    },
                    color = colors.textMuted,
                    fontSize = 12.sp
                )
                if (!isFirstAccount) {
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                        Text(tr("设为默认账号", "Make default"), color = colors.textPrimary, fontSize = 14.sp, modifier = Modifier.weight(1f))
                        RokBotSwitch(checked = setDefault, enabled = !saving, onCheckedChange = { setDefault = it })
                    }
                }
                if (saving) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            }
        },
        confirmButton = {
            Button(
                enabled = label.isNotBlank() && !saving,
                onClick = { onSubmit(label.trim(), email.trim(), apiKey.trim(), setDefault) },
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
            ) { Text(tr("添加", "Add")) }
        },
        dismissButton = {
            TextButton(enabled = !saving, onClick = onDismiss) { Text(tr("取消", "Cancel")) }
        }
    )
}

/** Manage one connector account: rename, make default, remove (with confirmation). */
@Composable
internal fun ManageConnectorAccountDialog(
    account: ConnectorAccount,
    busy: Boolean,
    onDismiss: () -> Unit,
    onRename: (String) -> Unit,
    onSetDefault: () -> Unit,
    onRemove: () -> Unit
) {
    val colors = RokBotPalette
    var label by remember(account.id) { mutableStateOf(account.label) }
    var confirmRemove by remember(account.id) { mutableStateOf(false) }

    if (confirmRemove) {
        AlertDialog(
            onDismissRequest = { if (!busy) confirmRemove = false },
            containerColor = colors.bgCard,
            title = { Text(tr("移除账号？", "Remove account?"), color = colors.textPrimary) },
            text = {
                Text(
                    tr(
                        "「${account.label.ifBlank { account.id }}」将从此连接器移除，使用它的 Bot 将无法再访问该账号。",
                        "\"${account.label.ifBlank { account.id }}\" will be removed; Bots using it lose access."
                    ),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(enabled = !busy, onClick = onRemove) { Text(tr("移除", "Remove"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(enabled = !busy, onClick = { confirmRemove = false }) { Text(tr("取消", "Cancel")) }
            }
        )
        return
    }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        containerColor = colors.bgCard,
        title = { Text(tr("管理账号", "Manage account"), color = colors.textPrimary) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (!account.email.isNullOrBlank()) {
                    Text(account.email, color = colors.textSecondary, fontSize = 13.sp)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = account.status.ifBlank { "active" },
                        color = colors.textMuted,
                        fontSize = 12.sp
                    )
                    if (account.isDefault) {
                        Text("· ${tr("默认", "Default")}", color = colors.success, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                    }
                    if (account.demo) {
                        Text("· ${tr("演示", "Demo")}", color = colors.warning, fontSize = 12.sp)
                    }
                }
                OutlinedTextField(
                    value = label,
                    onValueChange = { label = it.take(80) },
                    label = { Text(tr("账号名称", "Label")) },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth()
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                    OutlinedButton(
                        enabled = !busy && !account.isDefault,
                        onClick = onSetDefault,
                        shape = RoundedCornerShape(RokBotRadius.pill)
                    ) {
                        Icon(Icons.Rounded.Star, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(if (account.isDefault) tr("已是默认", "Default") else tr("设为默认", "Make default"), fontSize = 13.sp)
                    }
                    OutlinedButton(
                        enabled = !busy,
                        onClick = { confirmRemove = true },
                        shape = RoundedCornerShape(RokBotRadius.pill)
                    ) {
                        Icon(Icons.Rounded.DeleteOutline, contentDescription = null, tint = colors.danger, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(tr("移除", "Remove"), color = colors.danger, fontSize = 13.sp)
                    }
                }
                if (busy) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            }
        },
        confirmButton = {
            Button(
                enabled = !busy && label.isNotBlank() && label.trim() != account.label,
                onClick = { onRename(label.trim()) },
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
            ) { Text(tr("保存名称", "Save name")) }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = onDismiss) { Text(tr("关闭", "Close")) }
        }
    )
}
