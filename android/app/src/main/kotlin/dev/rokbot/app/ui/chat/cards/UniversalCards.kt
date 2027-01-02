package dev.rokbot.app.ui.chat.cards

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.str
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import java.util.Locale

fun canonicalRichCardType(raw: String): String {
    val clean = raw.trim().lowercase(Locale.US)
    return when (clean) {
        "stock", "stock_quote" -> "finance-quote"
        "portfolio", "holdings" -> "finance-holdings"
        "travel", "place" -> "places"
        "flight" -> "flights"
        "hotel" -> "hotels"
        "rental_car", "rental-car" -> "rental-cars"
        "x_post" -> "x-post"
        "calendar" -> "calendar-event"
        "draft_message" -> "draft-message"
        "mcp_app" -> "mcp-app"
        "summary-card", "metrics", "kpi" -> "summary"
        "compare", "comparison-card" -> "comparison"
        "timeline", "checklist", "steps-card" -> "steps"
        "alert", "note", "callout-card" -> "callout"
        "blocks", "bento-card" -> "bento"
        "html", "html_card", "widget-html", "html-widget" -> "html-card"
        "document", "pdf", "pdf-card", "doc-card" -> "document-card"
        else -> clean
    }
}

enum class MarkdownCalloutKind(val labelZh: String, val labelEn: String) {
    NOTE("说明", "Note"),
    TIP("提示", "Tip"),
    IMPORTANT("重要", "Important"),
    WARNING("注意", "Warning"),
    CAUTION("警告", "Caution"),
}

data class ParsedMarkdownCallout(
    val kind: MarkdownCalloutKind,
    val bodyLines: List<String>,
)

fun parseMarkdownCallout(lines: List<String>): ParsedMarkdownCallout? {
    if (lines.isEmpty()) return null
    val first = lines.first().trim()
    val match = Regex("""^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(.*)$""", RegexOption.IGNORE_CASE)
        .matchEntire(first) ?: return null
    val kind = when (match.groupValues[1].uppercase(Locale.US)) {
        "NOTE" -> MarkdownCalloutKind.NOTE
        "TIP" -> MarkdownCalloutKind.TIP
        "IMPORTANT" -> MarkdownCalloutKind.IMPORTANT
        "WARNING" -> MarkdownCalloutKind.WARNING
        "CAUTION" -> MarkdownCalloutKind.CAUTION
        else -> return null
    }
    val remainder = match.groupValues[2].trim()
    val body = buildList {
        if (remainder.isNotEmpty()) add(remainder)
        addAll(lines.drop(1))
    }
    return ParsedMarkdownCallout(kind = kind, bodyLines = body)
}

@Composable
internal fun cardToneColor(tone: String?): Color {
    val colors = RokBotPalette
    return when (tone?.lowercase(Locale.US)) {
        "tip", "success" -> Color(0xFF10B981)
        "warning" -> Color(0xFFF59E0B)
        "danger", "caution" -> Color(0xFFEF4444)
        "important" -> colors.semanticPurple
        else -> colors.blueAccent
    }
}

internal fun cardToneIcon(tone: String?): ImageVector = when (tone?.lowercase(Locale.US)) {
    "tip" -> Icons.Rounded.Lightbulb
    "success" -> Icons.Rounded.CheckCircle
    "warning" -> Icons.Rounded.Warning
    "danger", "caution" -> Icons.Rounded.GppMaybe
    "important" -> Icons.Rounded.AutoAwesome
    else -> Icons.Rounded.Info
}

private fun JsonObject.scalarStr(key: String): String? {
    val p = this[key] as? JsonPrimitive ?: return null
    return p.contentOrNull?.takeIf { it.isNotBlank() }
}

@Composable
private fun MetricsGrid(items: List<JsonObject>) {
    val colors = RokBotPalette
    if (items.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        items.take(6).chunked(2).forEach { rowItems ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                rowItems.forEach { m ->
                    val label = m.str("label").orEmpty()
                    val value = m.scalarStr("value").orEmpty()
                    val unit = m.str("unit")
                    val delta = m.str("delta")
                    val trend = m.str("trend")
                    val trendColor = when (trend) {
                        "up" -> Color(0xFF10B981)
                        "down" -> Color(0xFFEF4444)
                        else -> colors.textMuted
                    }
                    Surface(
                        shape = RoundedCornerShape(11.dp),
                        color = colors.bgSurface2,
                        modifier = Modifier.weight(1f)
                    ) {
                        Column(modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp)) {
                            Text(label, color = colors.textMuted, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                                Text(value, color = colors.textPrimary, fontSize = 16.sp, fontWeight = FontWeight.Bold, maxLines = 1)
                                if (!unit.isNullOrBlank()) {
                                    Text(unit, color = colors.textMuted, fontSize = 10.5.sp)
                                }
                            }
                            if (!delta.isNullOrBlank()) {
                                Text(delta, color = trendColor, fontSize = 10.5.sp, fontWeight = FontWeight.SemiBold)
                            }
                        }
                    }
                }
                if (rowItems.size == 1) {
                    Spacer(modifier = Modifier.weight(1f))
                }
            }
        }
    }
}

@Composable
private fun FactList(items: List<JsonObject>) {
    val colors = RokBotPalette
    if (items.isEmpty()) return
    Surface(
        shape = RoundedCornerShape(11.dp),
        color = colors.bgSurface2.copy(alpha = 0.7f),
        modifier = Modifier.fillMaxWidth()
    ) {
        Column(modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)) {
            items.take(10).forEachIndexed { idx, f ->
                if (idx > 0) HorizontalDivider(color = colors.borderSubtle, modifier = Modifier.padding(vertical = 4.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(f.str("label").orEmpty(), color = colors.textMuted, fontSize = 12.sp)
                    Spacer(modifier = Modifier.width(8.dp))
                    Text(
                        text = f.scalarStr("value") ?: "—",
                        color = colors.textPrimary,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}

@Composable
private fun BulletRows(rawItems: JsonArray?, ordered: Boolean = false) {
    val colors = RokBotPalette
    if (rawItems == null || rawItems.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        rawItems.take(10).forEachIndexed { idx, el ->
            val label = (el as? JsonObject)?.str("label")
            val text = (el as? JsonObject)?.str("text") ?: el.str ?: return@forEachIndexed
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.Top) {
                Text(
                    text = if (ordered) "${idx + 1}." else "•",
                    color = colors.blueAccent,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Bold
                )
                Text(
                    text = if (!label.isNullOrBlank()) "$label: $text" else text,
                    color = colors.textSecondary,
                    fontSize = 12.5.sp
                )
            }
        }
    }
}

@Composable
private fun TagChips(tags: List<String>) {
    val colors = RokBotPalette
    if (tags.isEmpty()) return
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        tags.take(5).forEach { tag ->
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = colors.bgSurface2
            ) {
                Text(
                    text = tag,
                    color = colors.textSecondary,
                    fontSize = 10.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                )
            }
        }
    }
}

@Composable
private fun StepRows(items: List<JsonObject>) {
    val colors = RokBotPalette
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        items.take(12).forEach { step ->
            val title = step.str("title").orEmpty()
            val detail = step.str("detail")
            val status = step.str("status") ?: "pending"
            val meta = step.str("duration") ?: step.str("meta")
            val (icon, tint) = when (status) {
                "done" -> Icons.Rounded.CheckCircle to Color(0xFF10B981)
                "active" -> Icons.Rounded.Schedule to colors.blueAccent
                "warning" -> Icons.Rounded.Warning to Color(0xFFF59E0B)
                "error" -> Icons.Rounded.Cancel to Color(0xFFEF4444)
                "skipped" -> Icons.Rounded.RemoveCircleOutline to colors.textMuted
                else -> Icons.Rounded.RadioButtonUnchecked to colors.textMuted
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Top) {
                Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(16.dp).padding(top = 1.dp))
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(
                            text = title,
                            color = if (status == "skipped") colors.textMuted else colors.textPrimary,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            textDecoration = if (status == "skipped") TextDecoration.LineThrough else TextDecoration.None,
                            modifier = Modifier.weight(1f)
                        )
                        if (!meta.isNullOrBlank()) {
                            Text(meta, color = colors.textMuted, fontSize = 10.5.sp)
                        }
                    }
                    if (!detail.isNullOrBlank()) {
                        Text(detail, color = colors.textSecondary, fontSize = 12.sp)
                    }
                }
            }
        }
    }
}

@Composable
fun SummaryCard(item: NormalizedChatItem.RichCard, modifier: Modifier = Modifier) {
    val colors = RokBotPalette
    val data = item.data
    val heading = data.str("headline") ?: item.title
    val body = data.str("body") ?: item.summary
    val badge = data.str("badge")
    val toneColor = cardToneColor(data.str("tone"))

    RichCardShell(modifier = modifier) {
        if (!heading.isNullOrBlank() || !item.subtitle.isNullOrBlank() || !badge.isNullOrBlank()) {
            Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(modifier = Modifier.weight(1f)) {
                    if (!heading.isNullOrBlank()) {
                        Text(heading, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold)
                    }
                    if (!item.subtitle.isNullOrBlank()) {
                        Text(item.subtitle, color = colors.textMuted, fontSize = 12.sp)
                    }
                }
                if (!badge.isNullOrBlank()) {
                    StatusPill(label = badge, color = toneColor)
                }
            }
        }
        if (!body.isNullOrBlank()) {
            Text(body, color = colors.textSecondary, fontSize = 13.sp)
        }
        val metrics = data.arr("metrics")
        if (metrics.isNotEmpty()) MetricsGrid(metrics)
        BulletRows(data["bullets"] as? JsonArray)
        val facts = data.arr("facts")
        if (facts.isNotEmpty()) FactList(facts)
        val tags = data.strList("tags")
        if (tags.isNotEmpty()) TagChips(tags)
        data.str("footer")?.let {
            HorizontalDivider(color = colors.borderSubtle)
            Text(it, color = colors.textMuted, fontSize = 11.sp)
        }
        val firstUrlAct = data.arr("actions").firstOrNull { !it.str("url").isNullOrBlank() }
        if (firstUrlAct != null) {
            OpenLinkButton(
                label = firstUrlAct.str("label") ?: tr("查看详情", "Open"),
                url = firstUrlAct.str("url")!!
            )
        }
    }
}

@Composable
fun ComparisonCard(item: NormalizedChatItem.RichCard, modifier: Modifier = Modifier) {
    val colors = RokBotPalette
    val data = item.data
    val options = data.arr("options")
    val verdict = data.str("verdict")
    val tags = data.strList("tags")

    RichCardShell(modifier = modifier) {
        if (!item.title.isNullOrBlank()) {
            Text(item.title, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        }
        if (!item.subtitle.isNullOrBlank()) {
            Text(item.subtitle, color = colors.textMuted, fontSize = 12.sp)
        }
        options.take(4).forEach { opt ->
            val recommended = (opt["recommended"] as? JsonPrimitive)?.booleanOrNull == true
            val badge = opt.str("badge") ?: if (recommended) tr("推荐", "Best") else null
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = if (recommended) colors.blueAccent.copy(alpha = 0.08f) else colors.bgSurface2,
                border = BorderStroke(0.75.dp, if (recommended) colors.blueAccent.copy(alpha = 0.45f) else colors.border),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(opt.str("name").orEmpty(), color = colors.textPrimary, fontSize = 13.5.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
                        if (!badge.isNullOrBlank()) StatusPill(label = badge, color = colors.blueAccent)
                    }
                    val meta = listOfNotNull(
                        opt.scalarStr("price"),
                        opt.scalarStr("score")?.let { "${tr("评分", "Score")} $it" }
                    ).joinToString(" · ")
                    if (meta.isNotEmpty()) {
                        Text(meta, color = colors.textSecondary, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
                    }
                    opt.strList("pros").take(3).forEach { p ->
                        Text("✓ $p", color = Color(0xFF10B981), fontSize = 11.5.sp)
                    }
                    opt.strList("cons").take(2).forEach { c ->
                        Text("— $c", color = colors.textMuted, fontSize = 11.5.sp)
                    }
                }
            }
        }
        if (!verdict.isNullOrBlank()) {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = colors.bgSurface2,
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(
                    text = "${tr("结论", "Verdict")}: $verdict",
                    color = colors.textSecondary,
                    fontSize = 12.sp,
                    modifier = Modifier.padding(9.dp)
                )
            }
        }
        if (tags.isNotEmpty()) TagChips(tags)
    }
}

@Composable
fun StepsCard(item: NormalizedChatItem.RichCard, modifier: Modifier = Modifier) {
    val colors = RokBotPalette
    val data = item.data
    val steps = data.arr("steps")
    val doneCount = steps.count { it.str("status") == "done" }
    val pct = (data.int("progressPct") ?: if (steps.isNotEmpty()) (doneCount * 100) / steps.size else 0)
        .coerceIn(0, 100)

    RichCardShell(modifier = modifier) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Column(modifier = Modifier.weight(1f)) {
                item.title?.let { Text(it, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold) }
                item.subtitle?.let { Text(it, color = colors.textMuted, fontSize = 12.sp) }
            }
            StatusPill(label = "$pct%", color = colors.blueAccent)
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(5.dp)
                .clip(RoundedCornerShape(999.dp))
                .background(colors.bgSurface2)
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth(pct / 100f)
                    .fillMaxHeight()
                    .clip(RoundedCornerShape(999.dp))
                    .background(colors.blueAccent)
            )
        }
        StepRows(steps)
        data.str("footer")?.let {
            HorizontalDivider(color = colors.borderSubtle)
            Text(it, color = colors.textMuted, fontSize = 11.sp)
        }
    }
}

@Composable
fun CalloutCard(item: NormalizedChatItem.RichCard, modifier: Modifier = Modifier) {
    val colors = RokBotPalette
    val data = item.data
    val tone = data.str("tone") ?: "info"
    val accent = cardToneColor(tone)
    val icon = cardToneIcon(tone)
    val body = data.str("body") ?: item.summary.orEmpty()
    val facts = data.arr("facts")
    val tags = data.strList("tags")

    Surface(
        shape = RoundedCornerShape(16.dp),
        color = accent.copy(alpha = if (colors.isDark) 0.14f else 0.08f),
        border = BorderStroke(0.75.dp, accent.copy(alpha = 0.28f)),
        modifier = modifier.fillMaxWidth().widthIn(max = 360.dp)
    ) {
        Row(modifier = Modifier.padding(12.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Box(
                modifier = Modifier
                    .width(3.dp)
                    .heightIn(min = 28.dp)
                    .clip(RoundedCornerShape(2.dp))
                    .background(accent)
            )
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Icon(icon, contentDescription = null, tint = accent, modifier = Modifier.size(16.dp))
                    Text(
                        text = item.title ?: data.str("badge") ?: tone.replaceFirstChar { it.uppercase() },
                        color = colors.textPrimary,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.Bold
                    )
                }
                if (body.isNotBlank()) {
                    Text(body, color = colors.textSecondary, fontSize = 12.5.sp)
                }
                if (facts.isNotEmpty()) FactList(facts)
                if (tags.isNotEmpty()) TagChips(tags)
                val actionLabel = data.str("actionLabel")
                val actionUrl = data.str("actionUrl")
                if (!actionLabel.isNullOrBlank() && !actionUrl.isNullOrBlank()) {
                    OpenLinkButton(label = actionLabel, url = actionUrl)
                }
            }
        }
    }
}

@Composable
fun BentoCard(item: NormalizedChatItem.RichCard, modifier: Modifier = Modifier) {
    val colors = RokBotPalette
    val blocks = item.data.arr("blocks").take(24)

    RichCardShell(modifier = modifier) {
        item.title?.let { Text(it, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold) }
        item.subtitle?.let { Text(it, color = colors.textMuted, fontSize = 12.sp) }
        blocks.forEach { block ->
            when (block.str("type")?.lowercase(Locale.US)) {
                "header" -> {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(modifier = Modifier.weight(1f)) {
                            block.str("title")?.let {
                                Text(it, color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                            }
                            block.str("subtitle")?.let {
                                Text(it, color = colors.textMuted, fontSize = 11.5.sp)
                            }
                        }
                        block.str("badge")?.let {
                            StatusPill(label = it, color = cardToneColor(block.str("tone")))
                        }
                    }
                }
                "metrics" -> MetricsGrid(block.arr("items"))
                "kv" -> FactList(block.arr("items"))
                "list" -> BulletRows(block["items"] as? JsonArray, ordered = block.bool("ordered") == true)
                "callout" -> {
                    val accent = cardToneColor(block.str("tone"))
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = accent.copy(alpha = if (colors.isDark) 0.14f else 0.08f),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        val t = block.str("title")
                        val b = block.str("body") ?: block.str("content").orEmpty()
                        Text(
                            text = if (!t.isNullOrBlank()) "$t: $b" else b,
                            color = colors.textSecondary,
                            fontSize = 12.sp,
                            modifier = Modifier.padding(9.dp)
                        )
                    }
                }
                "steps" -> StepRows(block.arr("items"))
                "tags" -> TagChips(block.strList("items"))
                "text" -> {
                    val muted = block.bool("muted") == true
                    Text(
                        text = block.str("content") ?: block.str("body").orEmpty(),
                        color = if (muted) colors.textMuted else colors.textSecondary,
                        fontSize = 12.5.sp
                    )
                }
                "divider" -> HorizontalDivider(color = colors.borderSubtle)
            }
        }
    }
}
