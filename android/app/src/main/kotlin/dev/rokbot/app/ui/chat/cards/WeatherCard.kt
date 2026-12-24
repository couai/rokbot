package dev.rokbot.app.ui.chat.cards

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AcUnit
import androidx.compose.material.icons.rounded.Air
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.Cloud
import androidx.compose.material.icons.rounded.WaterDrop
import androidx.compose.material.icons.rounded.WbSunny
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import kotlin.math.roundToInt

private fun resolveWeatherIcon(condition: String): ImageVector {
    val c = condition.lowercase()
    return when {
        "thunder" in c || "storm" in c || "lightning" in c || "雷" in c -> Icons.Rounded.Bolt
        "snow" in c || "sleet" in c || "blizzard" in c || "雪" in c -> Icons.Rounded.AcUnit
        "rain" in c || "shower" in c || "drizzle" in c || "雨" in c -> Icons.Rounded.WaterDrop
        "cloud" in c || "overcast" in c || "fog" in c || "mist" in c || "阴" in c || "多云" in c || "雾" in c -> Icons.Rounded.Cloud
        else -> Icons.Rounded.WbSunny
    }
}

private fun convertWeatherTemp(value: Double, fromFahrenheit: Boolean, toFahrenheit: Boolean): Int {
    if (fromFahrenheit == toFahrenheit) return value.roundToInt()
    return if (toFahrenheit) {
        (value * 9.0 / 5.0 + 32.0).roundToInt()
    } else {
        ((value - 32.0) * 5.0 / 9.0).roundToInt()
    }
}

@Composable
fun WeatherCard(
    item: NormalizedChatItem.RichCard,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val data = item.data
    val location = data.str("location") ?: item.title ?: "Weather"
    val condition = data.str("condition") ?: item.subtitle ?: ""
    val tempObj = data.obj("temperature") ?: data.obj("temp")
    val temp = data.num("temp")
        ?: data.num("temperature")
        ?: data.num("tempC")
        ?: data.num("currentTemp")
        ?: tempObj?.num("current")
        ?: tempObj?.num("value")
        ?: tempObj?.num("temp")
        ?: tempObj?.num("tempC")
    val rawUnit = (data.str("unit") ?: tempObj?.str("unit")?.replace("°", "") ?: "C").uppercase()
    val baseIsF = rawUnit.startsWith("F")
    var useFahrenheit by remember(rawUnit) { mutableStateOf(baseIsF) }
    val unitLabel = if (useFahrenheit) "F" else "C"
    var selectedDayIndex by remember { mutableIntStateOf(0) }

    val high = data.num("high") ?: tempObj?.num("high")
    val low = data.num("low") ?: tempObj?.num("low")
    val feelsLike = data.num("feelsLike")
    val humidity = data.num("humidityPct")
    val wind = data.num("windKph")
    val aqi = data.num("aqi")
    val hourly = data.arr("hourly")
    val daily = data.arr("daily").ifEmpty { data.arr("forecast") }.take(5)
    val minWeekLow = daily.mapNotNull { it.num("low") }.minOrNull() ?: 0.0
    val maxWeekHigh = daily.mapNotNull { it.num("high") ?: it.num("temp") ?: it.num("tempC") }.maxOrNull() ?: (minWeekLow + 1.0)
    val weekSpan = (maxWeekHigh - minWeekLow).takeIf { it > 0.0 } ?: 1.0
    val isClearIcon = resolveWeatherIcon(condition) == Icons.Rounded.WbSunny

    RichCardShell(modifier = modifier) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = location,
                    color = colors.textPrimary,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.Bold
                )
                if (condition.isNotBlank()) {
                    Text(
                        text = condition,
                        color = colors.textSecondary,
                        fontSize = 13.sp
                    )
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = colors.bgSurface2,
                    modifier = Modifier.clickable { useFahrenheit = !useFahrenheit }
                ) {
                    Text(
                        text = "°$unitLabel",
                        color = colors.textSecondary,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                    )
                }
                Icon(
                    imageVector = resolveWeatherIcon(condition),
                    contentDescription = null,
                    tint = if (isClearIcon) colors.semanticAmber else colors.blueAccent,
                    modifier = Modifier.size(24.dp)
                )
                val tempHeadline = when {
                    temp != null -> "${convertWeatherTemp(temp, baseIsF, useFahrenheit)}°$unitLabel"
                    low != null && high != null ->
                        "${convertWeatherTemp(low, baseIsF, useFahrenheit)}~${convertWeatherTemp(high, baseIsF, useFahrenheit)}°$unitLabel"
                    high != null -> "${convertWeatherTemp(high, baseIsF, useFahrenheit)}°$unitLabel"
                    low != null -> "${convertWeatherTemp(low, baseIsF, useFahrenheit)}°$unitLabel"
                    else -> "—"
                }
                Text(
                    text = tempHeadline,
                    color = colors.textPrimary,
                    fontSize = if (temp == null && low != null && high != null) 20.sp else 26.sp,
                    fontWeight = FontWeight.Bold
                )
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (high != null || low != null) {
                Text(
                    text = "H:${high?.let { convertWeatherTemp(it, baseIsF, useFahrenheit) } ?: "—"}°  L:${low?.let { convertWeatherTemp(it, baseIsF, useFahrenheit) } ?: "—"}°",
                    color = colors.textSecondary,
                    fontSize = 12.sp
                )
            }
            if (feelsLike != null) {
                Text(
                    text = tr(
                        "体感 ${convertWeatherTemp(feelsLike, baseIsF, useFahrenheit)}°$unitLabel",
                        "Feels ${convertWeatherTemp(feelsLike, baseIsF, useFahrenheit)}°$unitLabel"
                    ),
                    color = colors.textSecondary,
                    fontSize = 12.sp
                )
            }
            if (humidity != null) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                    Icon(Icons.Rounded.WaterDrop, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(13.dp))
                    Text("${humidity.roundToInt()}%", color = colors.textSecondary, fontSize = 12.sp)
                }
            }
            if (wind != null) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                    Icon(Icons.Rounded.Air, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(13.dp))
                    Text("${wind.roundToInt()} km/h", color = colors.textSecondary, fontSize = 12.sp)
                }
            }
            if (aqi != null) {
                StatusPill(label = "AQI ${aqi.roundToInt()}", color = if (aqi <= 50) colors.success else colors.warning)
            }
        }

        if (hourly.isNotEmpty()) {
            HorizontalDivider(color = colors.borderSubtle)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                hourly.take(12).forEach { pt ->
                    val ptTemp = pt.num("temp") ?: pt.num("tempC")
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = colors.bgSurface2
                    ) {
                        Column(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            Text(pt.str("label").orEmpty(), color = colors.textMuted, fontSize = 11.sp)
                            Text(
                                ptTemp?.let { "${convertWeatherTemp(it, baseIsF, useFahrenheit)}°" } ?: "—",
                                color = colors.textPrimary,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                        }
                    }
                }
            }
        }

        if (daily.isNotEmpty()) {
            HorizontalDivider(color = colors.borderSubtle)
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                daily.forEachIndexed { idx, d ->
                    val dHigh = d.num("high") ?: d.num("temp") ?: d.num("tempC")
                    val dLow = d.num("low")
                    val dCond = d.str("condition").orEmpty()
                    val selected = idx == selectedDayIndex
                    val barStart = if (dLow != null) ((dLow - minWeekLow) / weekSpan).toFloat().coerceIn(0f, 0.85f) else 0.1f
                    val barEnd = if (dHigh != null) ((dHigh - minWeekLow) / weekSpan).toFloat().coerceIn((barStart + 0.15f).coerceAtMost(1f), 1f) else 0.9f
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(if (selected) colors.bgSurface2 else colors.bgCard.copy(alpha = 0f))
                            .clickable { selectedDayIndex = idx }
                            .padding(horizontal = 6.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Text(
                            d.str("label") ?: d.str("day") ?: "",
                            color = colors.textPrimary,
                            fontSize = 12.5.sp,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.width(46.dp)
                        )
                        Icon(
                            imageVector = resolveWeatherIcon(dCond.ifBlank { condition }),
                            contentDescription = null,
                            tint = colors.blueAccent,
                            modifier = Modifier.size(14.dp)
                        )
                        Text(
                            text = dLow?.let { "${convertWeatherTemp(it, baseIsF, useFahrenheit)}°" } ?: "—",
                            color = colors.textMuted,
                            fontSize = 12.sp,
                            modifier = Modifier.width(28.dp)
                        )
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .height(6.dp)
                                .clip(RoundedCornerShape(999.dp))
                                .background(colors.bgSurface2)
                        ) {
                            Row(modifier = Modifier.fillMaxSize()) {
                                if (barStart > 0f) {
                                    Spacer(modifier = Modifier.weight(barStart.coerceAtLeast(0.001f)))
                                }
                                Box(
                                    modifier = Modifier
                                        .weight((barEnd - barStart).coerceAtLeast(0.14f))
                                        .fillMaxHeight()
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(Brush.horizontalGradient(listOf(colors.blueAccent, colors.semanticAmber)))
                                )
                                val trailing = (1f - barEnd).coerceAtLeast(0f)
                                if (trailing > 0f) {
                                    Spacer(modifier = Modifier.weight(trailing.coerceAtLeast(0.001f)))
                                }
                            }
                        }
                        Text(
                            text = dHigh?.let { "${convertWeatherTemp(it, baseIsF, useFahrenheit)}°" } ?: "—",
                            color = colors.textPrimary,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.Medium
                        )
                    }
                }
                daily.getOrNull(selectedDayIndex)?.str("condition")?.takeIf { it.isNotBlank() }?.let { selCond ->
                    val selLabel = daily[selectedDayIndex].str("label") ?: daily[selectedDayIndex].str("day") ?: ""
                    Text(
                        text = "$selLabel: $selCond",
                        color = colors.textMuted,
                        fontSize = 11.5.sp,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                    )
                }
            }
        }
    }
}
