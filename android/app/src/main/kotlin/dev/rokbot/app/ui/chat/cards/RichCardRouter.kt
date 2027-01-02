package dev.rokbot.app.ui.chat.cards

import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.theme.RokBotPalette

@Composable
fun RichCardView(
    item: NormalizedChatItem.RichCard,
    modifier: Modifier = Modifier,
    agentId: String? = null,
    gatewayUrl: String? = null,
    repository: ChatRepository? = null,
    onOpenDocument: ((path: String, fileName: String, mimeType: String) -> Unit)? = null,
) {
    when (canonicalRichCardType(item.cardType)) {
        "weather" -> WeatherCard(item = item, modifier = modifier)
        "calendar-event", "calendar" -> CalendarEventCard(item = item, modifier = modifier)
        "finance-quote", "finance-holdings", "finance-orders", "finance-transfers", "finance" ->
            FinanceCards(item = item, modifier = modifier)
        "x-post", "x-account", "x-chat-thread", "x" -> XCards(item = item, modifier = modifier)
        "order-receipt", "subscription-receipt", "shipment", "event-ticket", "reservation", "receipt" ->
            OrderReceiptCards(item = item, modifier = modifier)
        "places", "flights", "hotels", "rental-cars" ->
            TravelPlacesCards(item = item, modifier = modifier)
        "draft-message" -> DraftMessageCard(item = item, modifier = modifier)
        "mcp-app" -> McpAppCard(item = item, agentId = agentId, gatewayUrl = gatewayUrl, modifier = modifier)
        "summary" -> SummaryCard(item = item, modifier = modifier)
        "comparison" -> ComparisonCard(item = item, modifier = modifier)
        "steps" -> StepsCard(item = item, modifier = modifier)
        "callout" -> CalloutCard(item = item, modifier = modifier)
        "bento" -> BentoCard(item = item, modifier = modifier)
        "html-card" -> HtmlCard(item = item, agentId = agentId, gatewayUrl = gatewayUrl, modifier = modifier)
        "document-card" -> DocumentCard(
            item = item,
            agentId = agentId,
            repository = repository,
            onOpenDocument = onOpenDocument,
            modifier = modifier
        )
        else -> {
            val colors = RokBotPalette
            RichCardShell(modifier = modifier) {
                Text(
                    text = item.title ?: item.cardType,
                    color = colors.textPrimary,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Bold
                )
                item.subtitle?.let {
                    Text(it, color = colors.textSecondary, fontSize = 13.sp)
                }
                item.summary?.let {
                    Text(it, color = colors.textSecondary, fontSize = 12.5.sp)
                }
            }
        }
    }
}
