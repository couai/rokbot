package dev.rokbot.app.ui.chat.cards

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ChatBubbleOutline
import androidx.compose.material.icons.rounded.FavoriteBorder
import androidx.compose.material.icons.rounded.Repeat
import androidx.compose.material.icons.rounded.Verified
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr

@Composable
fun XCards(
    item: NormalizedChatItem.RichCard,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val data = item.data
    val authorName = data.str("authorName") ?: item.title ?: "X User"
    val authorHandle = data.str("authorHandle")?.let { if (it.startsWith("@")) it else "@$it" } ?: ""
    val verified = data.bool("verified") == true
    val text = data.str("text") ?: item.summary.orEmpty()
    val url = data.str("url")
    val messages = data.arr("messages")

    RichCardShell(modifier = modifier) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(authorName, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold)
            if (verified) {
                Icon(Icons.Rounded.Verified, contentDescription = null, tint = Color(0xFF1D9BF0), modifier = Modifier.size(16.dp))
            }
            if (authorHandle.isNotBlank()) {
                Text(authorHandle, color = colors.textMuted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Spacer(Modifier.weight(1f))
            Text("𝕏", color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        }

        if (item.cardType == "x-account") {
            data.int("followersCount")?.let { count ->
                Text(tr("$count 关注者", "$count followers"), color = colors.blueAccent, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
            }
        }

        if (text.isNotBlank()) {
            Text(text, color = colors.textPrimary, fontSize = 14.sp, lineHeight = 20.sp)
        }

        val mediaUrls = buildList {
            data.arr("media").forEach { m ->
                m.str("url")?.takeIf { it.isNotBlank() }?.let(::add)
            }
            data.strList("images").forEach { u ->
                if (u.isNotBlank()) add(u)
            }
        }.distinct().take(4)
        if (mediaUrls.isNotEmpty()) {
            val ctx = androidx.compose.ui.platform.LocalContext.current
            val scrollingState = dev.rokbot.app.ui.chat.LocalChatListScrollingState.current
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                mediaUrls.forEach { imgUrl ->
                    val memKey = "x_media:$imgUrl"
                    val hasCoilHit = androidx.compose.runtime.remember(memKey, ctx) {
                        coil3.SingletonImageLoader.get(ctx).memoryCache
                            ?.get(coil3.memory.MemoryCache.Key(memKey)) != null
                    }
                    val decodeGateOpenState = androidx.compose.runtime.remember(memKey, hasCoilHit) {
                        androidx.compose.runtime.mutableStateOf(
                            hasCoilHit || !androidx.compose.runtime.snapshots.Snapshot.withoutReadObservation { scrollingState.value }
                        )
                    }
                    androidx.compose.runtime.LaunchedEffect(memKey, hasCoilHit) {
                        if (!decodeGateOpenState.value) {
                            dev.rokbot.app.ui.chat.awaitChatScrollSettled(scrollingState, settleMs = 120L)
                            decodeGateOpenState.value = true
                        }
                    }
                    if (decodeGateOpenState.value) {
                        val req = androidx.compose.runtime.remember(imgUrl, memKey, ctx) {
                            coil3.request.ImageRequest.Builder(ctx)
                                .data(imgUrl)
                                .size(420, 330)
                                .precision(coil3.size.Precision.INEXACT)
                                .memoryCacheKey(memKey)
                                .build()
                        }
                        AsyncImage(
                            model = req,
                            contentDescription = null,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier
                                .weight(1f)
                                .height(110.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(colors.bgSurface2)
                        )
                    } else {
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .height(110.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(colors.bgSurface2)
                        )
                    }
                }
            }
        }

        val quoted = data.obj("quotedPost") ?: data.obj("quote")
        if (quoted != null) {
            val qAuthor = quoted.str("authorName")
            val qHandle = quoted.str("authorHandle") ?: quoted.str("handle")
            val qText = quoted.str("text") ?: quoted.str("body")
            if (!qText.isNullOrBlank() || !qAuthor.isNullOrBlank()) {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = colors.bgSurface2
                ) {
                    Column(
                        modifier = Modifier.fillMaxWidth().padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(3.dp)
                    ) {
                        if (!qAuthor.isNullOrBlank() || !qHandle.isNullOrBlank()) {
                            Text(
                                text = listOfNotNull(qAuthor, qHandle?.let { if (it.startsWith("@")) it else "@$it" }).joinToString(" "),
                                color = colors.textSecondary,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        if (!qText.isNullOrBlank()) {
                            Text(
                                text = qText,
                                color = colors.textPrimary,
                                fontSize = 12.5.sp,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                }
            }
        }

        if (messages.isNotEmpty()) {
            HorizontalDivider(color = colors.borderSubtle)
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                messages.take(8).forEach { m ->
                    val sender = m.str("sender").orEmpty()
                    val msgText = m.str("text").orEmpty()
                    val ts = m.str("timestamp")
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = colors.bgSurface2
                    ) {
                        Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 7.dp)) {
                            Row {
                                Text(sender, color = colors.textPrimary, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                                ts?.let { Text(it, color = colors.textMuted, fontSize = 11.sp) }
                            }
                            Text(msgText, color = colors.textSecondary, fontSize = 12.5.sp)
                        }
                    }
                }
            }
        }

        val replies = data.int("replies")
        val reposts = data.int("reposts")
        val likes = data.int("likes")
        val views = data.int("views")
        if (replies != null || reposts != null || likes != null || views != null) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(14.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                replies?.let {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Icon(Icons.Rounded.ChatBubbleOutline, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(14.dp))
                        Text("$it", color = colors.textMuted, fontSize = 12.sp)
                    }
                }
                reposts?.let {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Icon(Icons.Rounded.Repeat, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(14.dp))
                        Text("$it", color = colors.textMuted, fontSize = 12.sp)
                    }
                }
                likes?.let {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Icon(Icons.Rounded.FavoriteBorder, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(14.dp))
                        Text("$it", color = colors.textMuted, fontSize = 12.sp)
                    }
                }
                views?.let {
                    Text("$it ${tr("浏览", "views")}", color = colors.textMuted, fontSize = 12.sp)
                }
            }
        }

        if (!url.isNullOrBlank()) {
            OpenLinkButton(label = tr("在 X 中查看", "Open on X"), url = url)
        }
    }
}
