package dev.rokbot.app.ui.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius

data class EmojiCatalogEntry(
    val emoji: String,
    val shortcode: String,
    val keywords: List<String>
)

/**
 * Curated searchable emoji catalog for `:` emoji autocomplete in the composer.
 */
object ComposerEmojiCatalog {
    val entries: List<EmojiCatalogEntry> = listOf(
        EmojiCatalogEntry("😀", "grin", listOf("smile", "happy", "开心", "笑")),
        EmojiCatalogEntry("😂", "joy", listOf("laugh", "lol", "大笑", "笑哭")),
        EmojiCatalogEntry("🥹", "holding_back_tears", listOf("touched", "感动")),
        EmojiCatalogEntry("😊", "blush", listOf("smile", "warm", "微笑")),
        EmojiCatalogEntry("😍", "heart_eyes", listOf("love", "喜欢", "花痴")),
        EmojiCatalogEntry("🤔", "thinking", listOf("think", "hmm", "思考")),
        EmojiCatalogEntry("🫡", "salute", listOf("respect", "roger", "收到", "敬礼")),
        EmojiCatalogEntry("😎", "sunglasses", listOf("cool", "酷")),
        EmojiCatalogEntry("🥳", "party", listOf("celebrate", "tada", "庆祝")),
        EmojiCatalogEntry("😴", "sleeping", listOf("sleep", "tired", "困", "睡觉")),
        EmojiCatalogEntry("🤯", "mind_blown", listOf("wow", "shocked", "震撼")),
        EmojiCatalogEntry("🙏", "pray", listOf("thanks", "please", "感谢", "拜托")),
        EmojiCatalogEntry("👍", "thumbsup", listOf("+1", "ok", "good", "赞", "好的")),
        EmojiCatalogEntry("👎", "thumbsdown", listOf("-1", "bad", "踩")),
        EmojiCatalogEntry("👏", "clap", listOf("bravo", "applause", "鼓掌")),
        EmojiCatalogEntry("🙌", "raised_hands", listOf("yay", "cheers", "欢呼")),
        EmojiCatalogEntry("🤝", "handshake", listOf("deal", "agree", "合作")),
        EmojiCatalogEntry("👋", "wave", listOf("hi", "hello", "bye", "你好", "再见")),
        EmojiCatalogEntry("❤️", "heart", listOf("love", "red", "爱", "红心")),
        EmojiCatalogEntry("🔥", "fire", listOf("hot", "lit", "火", "厉害")),
        EmojiCatalogEntry("✨", "sparkles", listOf("magic", "clean", "闪亮", "星光")),
        EmojiCatalogEntry("🚀", "rocket", listOf("launch", "ship", "fast", "发射", "火箭")),
        EmojiCatalogEntry("⚡", "zap", listOf("lightning", "fast", "闪电", "快")),
        EmojiCatalogEntry("💡", "bulb", listOf("idea", "tip", "灵感", "主意")),
        EmojiCatalogEntry("🎯", "dart", listOf("target", "goal", "目标")),
        EmojiCatalogEntry("💯", "100", listOf("perfect", "score", "满分")),
        EmojiCatalogEntry("✅", "white_check_mark", listOf("done", "check", "pass", "完成", "通过")),
        EmojiCatalogEntry("❌", "x", listOf("no", "fail", "wrong", "错误", "取消")),
        EmojiCatalogEntry("⚠️", "warning", listOf("alert", "caution", "警告")),
        EmojiCatalogEntry("🐛", "bug", listOf("issue", "debug", "缺陷", "调试")),
        EmojiCatalogEntry("🔧", "wrench", listOf("fix", "tool", "repair", "修复", "工具")),
        EmojiCatalogEntry("🧠", "brain", listOf("smart", "ai", "think", "大脑", "聪明")),
        EmojiCatalogEntry("👀", "eyes", listOf("look", "watch", "review", "看", "关注")),
        EmojiCatalogEntry("📌", "pushpin", listOf("pin", "note", "置顶")),
        EmojiCatalogEntry("📝", "memo", listOf("note", "write", "doc", "笔记", "文档")),
        EmojiCatalogEntry("📅", "calendar", listOf("date", "schedule", "日程")),
        EmojiCatalogEntry("⏰", "alarm_clock", listOf("time", "reminder", "闹钟", "提醒")),
        EmojiCatalogEntry("☕", "coffee", listOf("tea", "break", "咖啡")),
        EmojiCatalogEntry("🎉", "tada", listOf("congrats", "party", "恭喜", "撒花")),
        EmojiCatalogEntry("🌟", "star2", listOf("star", "favorite", "星星")),
        EmojiCatalogEntry("💬", "speech_balloon", listOf("chat", "comment", "对话")),
        EmojiCatalogEntry("🔒", "lock", listOf("secure", "private", "安全", "锁")),
        EmojiCatalogEntry("📷", "camera", listOf("photo", "pic", "相机", "照片")),
        EmojiCatalogEntry("🎤", "microphone", listOf("mic", "voice", "语音", "麦克风")),
        EmojiCatalogEntry("🎵", "musical_note", listOf("music", "song", "音乐")),
        EmojiCatalogEntry("☀️", "sunny", listOf("sun", "weather", "晴天")),
        EmojiCatalogEntry("🌙", "crescent_moon", listOf("moon", "night", "夜晚", "月亮")),
        EmojiCatalogEntry("☁️", "cloud", listOf("weather", "sync", "云"))
    )

    fun search(query: String): List<EmojiCatalogEntry> {
        val q = query.trim().lowercase()
        if (q.isEmpty()) return entries
        val prefixMatches = mutableListOf<EmojiCatalogEntry>()
        val otherMatches = mutableListOf<EmojiCatalogEntry>()
        for (entry in entries) {
            val sc = entry.shortcode.lowercase()
            when {
                sc.startsWith(q) -> prefixMatches.add(entry)
                sc.contains(q) || entry.keywords.any { it.lowercase().contains(q) } -> otherMatches.add(entry)
            }
        }
        return prefixMatches + otherMatches
    }
}

@Composable
fun EmojiAutocompletePopupCard(
    query: String,
    onPickEmoji: (EmojiCatalogEntry) -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val matches = remember(query) { ComposerEmojiCatalog.search(query) }
    if (matches.isEmpty()) return

    Surface(
        shape = SquircleShape(RokBotRadius.card),
        color = sand.surfaceElevated,
        border = BorderStroke(1.dp, sand.hairlineRing),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = modifier
            .fillMaxWidth()
            .rokBotSoftShadow(shapeRadiusDp = RokBotRadius.card)
    ) {
        Column(modifier = Modifier.padding(10.dp)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 4.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = if (query.isBlank()) tr("常用表情", "Emoji") else ":$query",
                    color = colors.textSecondary,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                Text(
                    text = if (isZh) "${matches.size} 项" else "${matches.size}",
                    color = colors.textMuted,
                    fontSize = 11.sp
                )
            }
            LazyVerticalGrid(
                columns = GridCells.Fixed(6),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 176.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                items(matches, key = { it.shortcode }) { entry ->
                    Surface(
                        shape = SquircleShape(10.dp),
                        color = colors.bgSurface2.copy(alpha = 0.55f),
                        modifier = Modifier
                            .height(42.dp)
                            .clip(SquircleShape(10.dp))
                            .clickable {
                                haptics.detent()
                                onPickEmoji(entry)
                            }
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Text(
                                text = entry.emoji,
                                fontSize = 22.sp
                            )
                        }
                    }
                }
            }
        }
    }
}
