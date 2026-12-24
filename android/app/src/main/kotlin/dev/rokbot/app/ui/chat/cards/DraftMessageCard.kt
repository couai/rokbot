package dev.rokbot.app.ui.chat.cards

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.widget.Toast
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.Share
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius

@Composable
fun DraftMessageCard(
    item: NormalizedChatItem.RichCard,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val isZh = dev.rokbot.app.ui.theme.LocalIsChinese.current
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    val data = item.data
    val channel = data.str("channel") ?: "message"
    val to = data.str("to")
    val subject = data.str("subject")
    val body = data.str("body") ?: item.summary.orEmpty()
    val status = data.str("status") ?: "draft"

    RichCardShell(modifier = modifier) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(Icons.Rounded.EditNote, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(20.dp))
            Text(
                text = item.title ?: tr("消息草稿 ($channel)", "Draft ($channel)"),
                color = colors.textPrimary,
                fontSize = 15.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f)
            )
            StatusPill(
                label = status.replaceFirstChar { it.uppercase() },
                color = when (status.lowercase()) {
                    "sent" -> colors.success
                    "cancelled" -> colors.danger
                    else -> colors.warning
                }
            )
        }

        if (!to.isNullOrBlank()) {
            Text(tr("收件人：$to", "To: $to"), color = colors.textSecondary, fontSize = 12.5.sp)
        }
        if (!subject.isNullOrBlank()) {
            Text(tr("主题：$subject", "Subject: $subject"), color = colors.textPrimary, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
        }

        if (body.isNotBlank()) {
            HorizontalDivider(color = colors.borderSubtle)
            Text(body, color = colors.textPrimary, fontSize = 13.5.sp, lineHeight = 19.sp)
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Surface(
                onClick = {
                    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    cm?.setPrimaryClip(ClipData.newPlainText(subject ?: "Draft", body))
                    haptics.confirm()
                    Toast.makeText(context, if (isZh) "已复制草稿" else "Copied draft", Toast.LENGTH_SHORT).show()
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.bgSurface2
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    Icon(Icons.Rounded.ContentCopy, contentDescription = null, tint = colors.textPrimary, modifier = Modifier.size(14.dp))
                    Text(tr("复制", "Copy"), color = colors.textPrimary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                }
            }

            Surface(
                onClick = {
                    val shareIntent = Intent(Intent.ACTION_SEND).apply {
                        type = "text/plain"
                        if (!subject.isNullOrBlank()) putExtra(Intent.EXTRA_SUBJECT, subject)
                        putExtra(Intent.EXTRA_TEXT, body)
                    }
                    runCatching {
                        context.startActivity(Intent.createChooser(shareIntent, subject ?: "Draft").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    }
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.blueAccent.copy(alpha = 0.12f)
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    Icon(Icons.Rounded.Share, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(14.dp))
                    Text(tr("分享/发送", "Share"), color = colors.blueAccent, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
}
