package dev.rokbot.app.ui.chat.cards

import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr

@Composable
fun OrderReceiptCards(
    item: NormalizedChatItem.RichCard,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val data = item.data
    val merchant = data.str("merchant") ?: item.title ?: tr("订单凭证", "Receipt")
    val status = data.str("status")
    val total = data.num("total")
    val currency = data.str("currency") ?: "USD"
    val dateIso = data.str("dateIso")
    val orderId = data.str("orderId")
    val confirmationCode = data.str("confirmationCode")
    val billingCycle = data.str("billingCycle")
    val nextRenewalIso = data.str("nextRenewalIso")
    val trackingNumber = data.str("trackingNumber")
    val carrier = data.str("carrier")
    val etaIso = data.str("etaIso")
    val venue = data.str("venue")
    val seat = data.str("seat")
    val partySize = data.int("partySize")
    val items = data.arr("items")
    val actionUrl = data.str("actionUrl")

    val headerIcon = when (item.cardType) {
        "shipment" -> Icons.Rounded.LocalShipping
        "subscription-receipt" -> Icons.Rounded.Autorenew
        "event-ticket" -> Icons.Rounded.ConfirmationNumber
        "reservation" -> Icons.Rounded.Restaurant
        else -> Icons.Rounded.ReceiptLong
    }

    RichCardShell(modifier = modifier) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(headerIcon, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(20.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(merchant, color = colors.textPrimary, fontSize = 15.5.sp, fontWeight = FontWeight.Bold)
                val sub = listOfNotNull(orderId?.let { "#$it" }, dateIso).joinToString(" · ")
                if (sub.isNotBlank()) Text(sub, color = colors.textMuted, fontSize = 11.5.sp)
            }
            if (!status.isNullOrBlank()) {
                StatusPill(label = status, color = colors.blueAccent)
            }
        }

        if (!confirmationCode.isNullOrBlank()) {
            Text(
                text = tr("确认码：$confirmationCode", "Confirmation: $confirmationCode"),
                color = colors.textPrimary,
                fontSize = 13.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold
            )
        }
        if (!billingCycle.isNullOrBlank() || !nextRenewalIso.isNullOrBlank()) {
            val subInfo = listOfNotNull(
                billingCycle?.let { tr("周期：$it", "Cycle: $it") },
                nextRenewalIso?.let { tr("下次续费：$it", "Next renewal: $it") }
            ).joinToString(" · ")
            Text(subInfo, color = colors.textSecondary, fontSize = 12.5.sp)
        }
        if (!trackingNumber.isNullOrBlank() || !carrier.isNullOrBlank() || !etaIso.isNullOrBlank()) {
            val shipInfo = listOfNotNull(
                carrier,
                trackingNumber,
                etaIso?.let { "ETA $it" }
            ).joinToString(" · ")
            Text(shipInfo, color = colors.textSecondary, fontSize = 12.5.sp)
        }
        if (!venue.isNullOrBlank() || !seat.isNullOrBlank() || partySize != null) {
            val venueInfo = listOfNotNull(
                venue,
                seat?.let { tr("座位 $it", "Seat $it") },
                partySize?.let { tr("$it 位", "Party of $it") }
            ).joinToString(" · ")
            Text(venueInfo, color = colors.textSecondary, fontSize = 12.5.sp)
        }

        if (items.isNotEmpty()) {
            HorizontalDivider(color = colors.borderSubtle)
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                items.take(8).forEach { li ->
                    val qty = li.num("qty")?.let { if (it % 1.0 == 0.0) "${it.toInt()}× " else "$it× " }.orEmpty()
                    val liPrice = li.num("price")
                    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("$qty${li.str("name").orEmpty()}", color = colors.textPrimary, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            li.str("subtitle")?.let { Text(it, color = colors.textMuted, fontSize = 11.5.sp) }
                        }
                        if (liPrice != null) {
                            Text(formatMoney(liPrice, currency), color = colors.textSecondary, fontSize = 12.5.sp)
                        }
                    }
                }
            }
        }

        if (total != null) {
            HorizontalDivider(color = colors.borderSubtle)
            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(tr("合计", "Total"), color = colors.textSecondary, fontSize = 13.sp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                Text(formatMoney(total, currency), color = colors.textPrimary, fontSize = 16.sp, fontWeight = FontWeight.Bold)
            }
        }

        if (!actionUrl.isNullOrBlank()) {
            OpenLinkButton(label = tr("查看详情", "View Details"), url = actionUrl)
        }
    }
}
