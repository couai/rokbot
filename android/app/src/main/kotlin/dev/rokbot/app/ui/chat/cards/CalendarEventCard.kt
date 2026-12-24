package dev.rokbot.app.ui.chat.cards

import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Event
import androidx.compose.material.icons.rounded.Group
import androidx.compose.material.icons.rounded.LocationOn
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr

@Composable
fun CalendarEventCard(
    item: NormalizedChatItem.RichCard,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val data = item.data
    val title = data.str("title") ?: item.title ?: tr("日程事件", "Calendar Event")
    val startIso = data.str("startIso").orEmpty()
    val endIso = data.str("endIso").orEmpty()
    val allDay = data.bool("allDay") == true
    val tz = data.str("timeZone")
    val location = data.str("location")
    val meetingUrl = data.str("meetingUrl")
    val calendarName = data.str("calendarName")
    val status = data.str("status")
    val attendees = data.arr("attendees")
    val notes = data.str("notes")

    RichCardShell(modifier = modifier) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(Icons.Rounded.Event, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(20.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(title, color = colors.textPrimary, fontSize = 15.5.sp, fontWeight = FontWeight.Bold)
                if (!calendarName.isNullOrBlank()) {
                    Text(calendarName, color = colors.textMuted, fontSize = 11.5.sp)
                }
            }
            if (!status.isNullOrBlank()) {
                val stColor = when (status.lowercase()) {
                    "confirmed" -> colors.success
                    "cancelled" -> colors.danger
                    else -> colors.warning
                }
                StatusPill(label = status.replaceFirstChar { it.uppercase() }, color = stColor)
            }
        }

        val timeSummary = buildString {
            if (allDay) {
                append(tr("全天", "All day"))
                if (startIso.isNotBlank()) append(" · $startIso")
            } else {
                append(startIso)
                if (endIso.isNotBlank()) append(" → $endIso")
            }
            if (!tz.isNullOrBlank()) append(" ($tz)")
        }
        if (timeSummary.isNotBlank()) {
            Text(timeSummary, color = colors.textSecondary, fontSize = 13.sp)
        }

        if (!location.isNullOrBlank()) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(Icons.Rounded.LocationOn, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(15.dp))
                Text(location, color = colors.textSecondary, fontSize = 12.5.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }

        if (attendees.isNotEmpty()) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(Icons.Rounded.Group, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(15.dp))
                val names = attendees.take(4).mapNotNull { it.str("name") ?: it.str("email") }.joinToString(", ")
                val extra = if (attendees.size > 4) " +${attendees.size - 4}" else ""
                Text("$names$extra", color = colors.textSecondary, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }

        if (!notes.isNullOrBlank()) {
            HorizontalDivider(color = colors.borderSubtle)
            Text(notes, color = colors.textSecondary, fontSize = 12.5.sp, maxLines = 3, overflow = TextOverflow.Ellipsis)
        }

        if (!meetingUrl.isNullOrBlank()) {
            OpenLinkButton(label = tr("加入会议", "Join Meeting"), url = meetingUrl)
        }
    }
}
