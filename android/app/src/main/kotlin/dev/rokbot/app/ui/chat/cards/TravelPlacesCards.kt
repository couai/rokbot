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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr

@Composable
fun TravelPlacesCards(
    item: NormalizedChatItem.RichCard,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val data = item.data
    val places = data.arr("places")
    val flights = data.arr("flights")
    val hotels = data.arr("hotels")
    val rentalCars = data.arr("rentalCars")

    val (headerTitle, headerIcon) = when (item.cardType) {
        "flights" -> (item.title ?: tr("航班推荐", "Flights")) to Icons.Rounded.FlightTakeoff
        "hotels" -> (item.title ?: tr("酒店住宿", "Hotels")) to Icons.Rounded.Hotel
        "rental-cars" -> (item.title ?: tr("租车选项", "Rental Cars")) to Icons.Rounded.DirectionsCar
        else -> (item.title ?: tr("地点推荐", "Places")) to Icons.Rounded.Place
    }

    RichCardShell(modifier = modifier) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(headerIcon, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(20.dp))
            Text(headerTitle, color = colors.textPrimary, fontSize = 15.5.sp, fontWeight = FontWeight.Bold)
        }

        if (places.isNotEmpty()) {
            places.take(6).forEachIndexed { idx, p ->
                if (idx > 0) HorizontalDivider(color = colors.borderSubtle)
                val openNow = p.bool("openNow")
                Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(p.str("name").orEmpty(), color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                        p.num("rating")?.let { r ->
                            Text("★ $r", color = colors.semanticAmber, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                    val meta = listOfNotNull(
                        p.str("category"),
                        p.str("priceLevel"),
                        openNow?.let { if (it) tr("营业中", "Open") else tr("已打烊", "Closed") }
                    ).joinToString(" · ")
                    if (meta.isNotBlank()) Text(meta, color = colors.textSecondary, fontSize = 12.sp)
                    p.str("address")?.let { Text(it, color = colors.textMuted, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                    p.str("url")?.let { OpenLinkButton(label = tr("查看地图", "Open"), url = it) }
                }
            }
        }

        if (flights.isNotEmpty()) {
            flights.take(6).forEachIndexed { idx, f ->
                if (idx > 0) HorizontalDivider(color = colors.borderSubtle)
                val airline = f.str("airline").orEmpty()
                val fn = f.str("flightNumber")?.let { " $it" }.orEmpty()
                val route = "${f.str("origin").orEmpty()} → ${f.str("destination").orEmpty()}"
                val price = f.num("price")
                val cur = f.str("currency") ?: "USD"
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("$route · $airline$fn", color = colors.textPrimary, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                        val times = listOfNotNull(
                            f.str("departIso"),
                            f.str("arriveIso"),
                            f.int("stops")?.let { if (it == 0) tr("直飞", "Nonstop") else tr("$it 经停", "$it stop") }
                        ).joinToString(" · ")
                        if (times.isNotBlank()) Text(times, color = colors.textMuted, fontSize = 11.5.sp)
                    }
                    if (price != null) Text(formatMoney(price, cur), color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                }
            }
        }

        if (hotels.isNotEmpty()) {
            hotels.take(6).forEachIndexed { idx, h ->
                if (idx > 0) HorizontalDivider(color = colors.borderSubtle)
                val rate = h.num("nightlyRate")
                val cur = h.str("currency") ?: "USD"
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(h.str("name").orEmpty(), color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                        val meta = listOfNotNull(h.str("location"), h.num("rating")?.let { "★ $it" }).joinToString(" · ")
                        if (meta.isNotBlank()) Text(meta, color = colors.textMuted, fontSize = 11.5.sp)
                    }
                    if (rate != null) {
                        Text("${formatMoney(rate, cur)}/${tr("晚", "nt")}", color = colors.textPrimary, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                    }
                }
            }
        }

        if (rentalCars.isNotEmpty()) {
            rentalCars.take(6).forEachIndexed { idx, c ->
                if (idx > 0) HorizontalDivider(color = colors.borderSubtle)
                val rate = c.num("dailyRate")
                val cur = c.str("currency") ?: "USD"
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("${c.str("company").orEmpty()} · ${c.str("vehicle").orEmpty()}", color = colors.textPrimary, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                        c.str("pickupLocation")?.let { Text(it, color = colors.textMuted, fontSize = 11.5.sp) }
                    }
                    if (rate != null) {
                        Text("${formatMoney(rate, cur)}/${tr("天", "day")}", color = colors.textPrimary, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
    }
}
