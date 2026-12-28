package dev.rokbot.app.ui.chat.cards

import android.annotation.SuppressLint
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Extension
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import dev.rokbot.app.data.model.str
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun McpAppCard(
    item: NormalizedChatItem.RichCard,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val data = item.data
    val title = data.str("title") ?: item.title ?: tr("MCP 应用", "MCP App")
    val subtitle = data.str("subtitle") ?: item.subtitle ?: data.str("serverId") ?: data.str("appId")
    val url = data.str("url")
    val html = data.str("html")
    val props = data.obj("props")

    RichCardShell(modifier = modifier) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(Icons.Rounded.Extension, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(20.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(title, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (!subtitle.isNullOrBlank()) {
                    Text(subtitle, color = colors.textMuted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            StatusPill(label = "MCP", color = colors.semanticPurple)
        }

        if (!html.isNullOrBlank()) {
            val webViewReady = dev.rokbot.app.ui.chat.rememberScrollSettledWebViewReady(item.key, settleMs = 140L)
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = colors.bgSurface2,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(160.dp)
                    .clip(RoundedCornerShape(10.dp))
            ) {
                if (webViewReady) {
                    AndroidView(
                        factory = { ctx ->
                            WebView(ctx).apply {
                                settings.apply {
                                    javaScriptEnabled = true
                                    allowFileAccess = false
                                    allowContentAccess = false
                                    mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                                }
                                webViewClient = WebViewClient()
                                loadDataWithBaseURL("https://rokbot.local/", html, "text/html", "utf-8", null)
                            }
                        },
                        onRelease = { wv ->
                            wv.stopLoading()
                            wv.destroy()
                        }
                    )
                }
            }
        }

        if (props != null && props.isNotEmpty()) {
            HorizontalDivider(color = colors.borderSubtle)
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                props.entries.take(6).forEach { (k, v) ->
                    Row(modifier = Modifier.fillMaxWidth()) {
                        Text(k, color = colors.textMuted, fontSize = 12.sp, modifier = Modifier.weight(1f))
                        Text(
                            text = v.str ?: v.toString(),
                            color = colors.textPrimary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }
        }

        if (!url.isNullOrBlank()) {
            OpenLinkButton(label = tr("打开应用", "Open App"), url = url)
        }
    }
}
