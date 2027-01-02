import RokBotCore
import SwiftUI

private enum RichCardLookupCache {
    enum ResolvedCard {
        case none
        case weather(WeatherCardData)
        case calendar(CalendarEventCardData)
        case draft(DraftMessageCardData)
        case stock(StockQuoteCardData)
        case portfolio(PortfolioCardData)
        case commerce(ReceiptCommerceCardData)
        case travel(TravelPlaceCardData)
        case xPost(XPostCardData)
        case mcpApp(McpAppCardData)
        case summary(SummaryCardData)
        case comparison(ComparisonCardData)
        case steps(StepsCardData)
        case callout(CalloutCardData)
        case bento(BentoCardData)
        case htmlCard(HtmlCardData)
        case documentCard(DocumentCardData)
    }

    private final class Box: NSObject {
        let card: ResolvedCard
        init(_ card: ResolvedCard) { self.card = card }
    }

    nonisolated(unsafe) private static let cache: NSCache<NSString, Box> = {
        let c = NSCache<NSString, Box>()
        c.countLimit = 256
        return c
    }()

    static func resolve(text: String, raw: JSONValue) -> ResolvedCard {
        let hasRawCardMeta = raw["cardType"] != nil
            || raw["renderedCard"] != nil
            || raw["weather"] != nil
            || raw["event"] != nil
            || raw["draft"] != nil
            || raw["quote"] != nil
            || raw["portfolio"] != nil
            || raw["receipt"] != nil
            || raw["place"] != nil
            || raw["post"] != nil
            || raw["mcpApp"] != nil
            || raw["blocks"] != nil
            || raw["metrics"] != nil
            || raw["options"] != nil
            || raw["steps"] != nil
            || raw["html"] != nil
            || raw["fileName"] != nil
            || raw["document"] != nil
            || raw["data"] != nil
            || raw["type"]?.text?.isEmpty == false
        if !hasRawCardMeta && !text.contains("{") && !text.contains("cardType") && !text.contains("\"type\"") {
            return .none
        }
        var hasher = Hasher()
        hasher.combine(text)
        hasher.combine(raw.object?.count ?? 0)
        hasher.combine(raw["cardType"]?.text ?? raw["type"]?.text ?? "")
        hasher.combine(raw["renderedCard"]?["cardType"]?.text ?? "")
        let key = "\(text.count):\(hasher.finalize())" as NSString
        if let hit = cache.object(forKey: key) {
            return hit.card
        }
        let resolved: ResolvedCard
        if let weather = WeatherCardData.extract(from: text, raw: raw) {
            resolved = .weather(weather)
        } else if let event = CalendarEventCardData.extract(from: text, raw: raw) {
            resolved = .calendar(event)
        } else if let draft = DraftMessageCardData.extract(from: text, raw: raw) {
            resolved = .draft(draft)
        } else if let quote = StockQuoteCardData.extract(from: text, raw: raw) {
            resolved = .stock(quote)
        } else if let portfolio = PortfolioCardData.extract(from: text, raw: raw) {
            resolved = .portfolio(portfolio)
        } else if let commerce = ReceiptCommerceCardData.extract(from: text, raw: raw) {
            resolved = .commerce(commerce)
        } else if let travel = TravelPlaceCardData.extract(from: text, raw: raw) {
            resolved = .travel(travel)
        } else if let post = XPostCardData.extract(from: text, raw: raw) {
            resolved = .xPost(post)
        } else if let mcp = McpAppCardData.extract(from: text, raw: raw) {
            resolved = .mcpApp(mcp)
        } else if let summary = SummaryCardData.extract(from: text, raw: raw) {
            resolved = .summary(summary)
        } else if let cmp = ComparisonCardData.extract(from: text, raw: raw) {
            resolved = .comparison(cmp)
        } else if let steps = StepsCardData.extract(from: text, raw: raw) {
            resolved = .steps(steps)
        } else if let callout = CalloutCardData.extract(from: text, raw: raw) {
            resolved = .callout(callout)
        } else if let bento = BentoCardData.extract(from: text, raw: raw) {
            resolved = .bento(bento)
        } else if let html = HtmlCardData.extract(from: text, raw: raw) {
            resolved = .htmlCard(html)
        } else if let doc = DocumentCardData.extract(from: text, raw: raw) {
            resolved = .documentCard(doc)
        } else {
            resolved = .none
        }
        cache.setObject(Box(resolved), forKey: key)
        return resolved
    }
}

struct RichCardRouter: View {
    let text: String
    let raw: JSONValue
    let palette: RokBotPalette
    var http: RokBotHTTPClient? = nil
    var agentId: String? = nil

    var body: some View {
        switch RichCardLookupCache.resolve(text: text, raw: raw) {
        case .weather(let weather):
            WeatherCardView(data: weather, palette: palette)
        case .calendar(let event):
            CalendarEventCardView(data: event, palette: palette)
        case .draft(let draft):
            DraftMessageCardView(data: draft, palette: palette)
        case .stock(let quote):
            StockQuoteCardView(data: quote, palette: palette)
        case .portfolio(let portfolio):
            PortfolioCardView(data: portfolio, palette: palette)
        case .commerce(let commerce):
            ReceiptCommerceCardView(data: commerce, palette: palette)
        case .travel(let travel):
            TravelPlaceCardView(data: travel, palette: palette)
        case .xPost(let post):
            XPostCardView(data: post, palette: palette)
        case .mcpApp(let mcp):
            McpAppCardView(data: mcp, palette: palette)
        case .summary(let summary):
            SummaryCardView(data: summary, palette: palette)
        case .comparison(let comparison):
            ComparisonCardView(data: comparison, palette: palette)
        case .steps(let steps):
            StepsCardView(data: steps, palette: palette)
        case .callout(let callout):
            CalloutCardView(data: callout, palette: palette)
        case .bento(let bento):
            BentoCardView(data: bento, palette: palette)
        case .htmlCard(let html):
            HtmlCardView(data: html, palette: palette, http: http, agentId: agentId)
        case .documentCard(let doc):
            DocumentCardView(data: doc, palette: palette, http: http, agentId: agentId)
        case .none:
            EmptyView()
        }
    }
}

private struct RichCardShell<Content: View>: View {
    let palette: RokBotPalette
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            content
        }
        .padding(14)
        .frame(maxWidth: 332, alignment: .leading)
        .background(palette.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(palette.border, lineWidth: 0.75)
        )
        .shadow(color: palette.isDark ? .clear : palette.shadowAmbient, radius: 6, y: 2)
    }
}

struct CalendarEventCardView: View {
    let data: CalendarEventCardData
    let palette: RokBotPalette
    @Environment(\.openURL) private var openURL

    var body: some View {
        RichCardShell(palette: palette) {
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(palette.blueAccent.opacity(0.14))
                    .frame(width: 34, height: 34)
                    .overlay(
                        Image(systemName: "calendar")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(palette.blueAccent)
                    )
                VStack(alignment: .leading, spacing: 3) {
                    Text(data.title)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                    if !data.startAt.isEmpty {
                        let timeLine = data.endAt.map { "\(data.startAt) – \($0)" } ?? data.startAt
                        Text(timeLine)
                            .font(.system(size: 12.5))
                            .foregroundStyle(palette.textSecondary)
                    }
                }
                Spacer(minLength: 4)
                if let status = data.status, !status.isEmpty {
                    Text(status)
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(palette.blueAccent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(palette.blueAccent.opacity(0.12))
                        .clipShape(Capsule())
                }
            }

            if let location = data.location, !location.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "mappin.and.ellipse")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.textMuted)
                    Text(location)
                        .font(.system(size: 12.5))
                        .foregroundStyle(palette.textSecondary)
                }
            }

            if !data.attendees.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(data.attendees, id: \.self) { attendee in
                            Text(attendee)
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(palette.textPrimary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(palette.bgSurface2)
                                .clipShape(Capsule())
                        }
                    }
                }
            }

            if let notes = data.notes, !notes.isEmpty {
                Text(notes)
                    .font(.system(size: 12))
                    .foregroundStyle(palette.textSecondary)
                    .lineLimit(3)
            }

            HStack(spacing: 8) {
                Button {
                    RokBotHaptics.tick()
                    UIPasteboard.general.string = [data.title, data.startAt, data.location].compactMap { $0 }.joined(separator: " · ")
                } label: {
                    Label(L10n.t("复制日程", "Copy event"), systemImage: "doc.on.doc")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(palette.textSecondary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(palette.bgSurface2)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)

                if let urlStr = data.url,
                   let url = ChatViewModel.safeExternalOpenURL(URL(string: urlStr)) {
                    Button {
                        RokBotHaptics.tick()
                        openURL(url)
                    } label: {
                        Label(L10n.t("打开", "Open"), systemImage: "arrow.up.right")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(palette.blueAccent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(palette.blueAccent.opacity(0.12))
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

struct DraftMessageCardView: View {
    let data: DraftMessageCardData
    let palette: RokBotPalette
    @State private var copied = false

    var body: some View {
        RichCardShell(palette: palette) {
            HStack(spacing: 8) {
                Image(systemName: "envelope.open.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(palette.blueAccent)
                Text(data.channel)
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(palette.blueAccent)
                if !data.recipient.isEmpty {
                    Text("→ \(data.recipient)")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                        .lineLimit(1)
                }
                Spacer()
                if let status = data.status, !status.isEmpty {
                    Text(status)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(palette.textMuted)
                }
            }

            if let subject = data.subject, !subject.isEmpty {
                Text(subject)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(palette.textPrimary)
            }

            if !data.body.isEmpty {
                Text(data.body)
                    .font(.system(size: 13))
                    .foregroundStyle(palette.textSecondary)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(palette.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            HStack {
                Spacer()
                Button {
                    RokBotHaptics.tick()
                    UIPasteboard.general.string = data.body
                    copied = true
                    Task {
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        await MainActor.run { copied = false }
                    }
                } label: {
                    Label(copied ? L10n.t("已复制草稿", "Copied") : L10n.t("复制草稿", "Copy draft"), systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(copied ? palette.success : palette.blueAccent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background((copied ? palette.success : palette.blueAccent).opacity(0.12))
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
    }
}

struct StockQuoteCardView: View {
    let data: StockQuoteCardData
    let palette: RokBotPalette

    var body: some View {
        let trendColor: Color = {
            guard let pos = data.isPositive else { return palette.textSecondary }
            return pos ? palette.success : palette.danger
        }()

        RichCardShell(palette: palette) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(data.symbol)
                            .font(.system(size: 16, weight: .bold, design: .rounded))
                            .foregroundStyle(palette.textPrimary)
                        if let status = data.marketStatus, !status.isEmpty {
                            Text(status)
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(palette.textMuted)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(palette.bgSurface2)
                                .clipShape(Capsule())
                        }
                    }
                    if !data.companyName.isEmpty {
                        Text(data.companyName)
                            .font(.system(size: 12.5))
                            .foregroundStyle(palette.textSecondary)
                    }
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 3) {
                    Text("\(data.currency)\(data.price)")
                        .font(.system(size: 20, weight: .bold).monospacedDigit())
                        .foregroundStyle(palette.textPrimary)
                    if data.change != nil || data.changePercent != nil {
                        let chgText = [data.change, data.changePercent.map { "(\($0))" }].compactMap { $0 }.joined(separator: " ")
                        Text(chgText)
                            .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(trendColor)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(trendColor.opacity(0.12))
                            .clipShape(Capsule())
                    }
                }
            }

            if data.sparkline.count >= 2 {
                PortfolioPriceChart(values: data.sparkline, color: trendColor)
            }

            if data.high != nil || data.low != nil || data.volume != nil {
                RokBotDivider()
                HStack(spacing: 12) {
                    if let high = data.high {
                        metricPair(label: "H", value: high)
                    }
                    if let low = data.low {
                        metricPair(label: "L", value: low)
                    }
                    if let vol = data.volume {
                        metricPair(label: "Vol", value: vol)
                    }
                    Spacer()
                }
            }
        }
    }

    private func metricPair(label: String, value: String) -> some View {
        HStack(spacing: 4) {
            Text(label)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(palette.textMuted)
            Text(value)
                .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                .foregroundStyle(palette.textSecondary)
        }
    }
}

struct PortfolioCardView: View {
    let data: PortfolioCardData
    let palette: RokBotPalette

    var body: some View {
        let donutSlices: [(String, Double)] = data.items.compactMap { row in
            let cleaned = row.value.filter { "0123456789.".contains($0) }
            guard let v = Double(cleaned), v > 0 else { return nil }
            return (row.symbol, v)
        }
        RichCardShell(palette: palette) {
            HStack(alignment: .firstTextBaseline) {
                Text(data.title)
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(palette.textPrimary)
                Spacer()
                if let total = data.totalValue {
                    Text(total)
                        .font(.system(size: 16, weight: .bold).monospacedDigit())
                        .foregroundStyle(palette.textPrimary)
                }
            }
            if let dayChange = data.dayChange {
                let color = (data.isPositive ?? true) ? palette.success : palette.danger
                Text(dayChange)
                    .font(.system(size: 12, weight: .semibold).monospacedDigit())
                    .foregroundStyle(color)
            }
            if donutSlices.count >= 2 {
                FinanceSpendingDonut(slices: donutSlices, palette: palette)
            }
            if !data.items.isEmpty {
                RokBotDivider()
                VStack(spacing: 7) {
                    ForEach(data.items.prefix(6)) { item in
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 1) {
                                Text(item.symbol)
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(palette.textPrimary)
                                if !item.name.isEmpty {
                                    Text(item.name)
                                        .font(.system(size: 11))
                                        .foregroundStyle(palette.textMuted)
                                        .lineLimit(1)
                                }
                            }
                            Spacer()
                            VStack(alignment: .trailing, spacing: 1) {
                                Text(item.value)
                                    .font(.system(size: 13, weight: .medium).monospacedDigit())
                                    .foregroundStyle(palette.textPrimary)
                                if let pct = item.changePercent {
                                    let c = (item.isPositive ?? true) ? palette.success : palette.danger
                                    Text(pct)
                                        .font(.system(size: 11, weight: .semibold).monospacedDigit())
                                        .foregroundStyle(c)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

struct ReceiptCommerceCardView: View {
    let data: ReceiptCommerceCardData
    let palette: RokBotPalette

    var body: some View {
        RichCardShell(palette: palette) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: iconName)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(palette.blueAccent)
                    .frame(width: 30, height: 30)
                    .background(palette.blueAccent.opacity(0.12))
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(data.title)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                    if !data.merchant.isEmpty {
                        Text(data.merchant)
                            .font(.system(size: 12))
                            .foregroundStyle(palette.textSecondary)
                    }
                }
                Spacer()
                if let status = data.status, !status.isEmpty {
                    Text(status)
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(palette.blueAccent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(palette.blueAccent.opacity(0.12))
                        .clipShape(Capsule())
                }
            }

            if !data.items.isEmpty {
                RokBotDivider()
                VStack(spacing: 5) {
                    ForEach(data.items.prefix(5)) { item in
                        HStack {
                            Text([item.name, item.quantity].compactMap { $0 }.joined(separator: " "))
                                .font(.system(size: 12.5))
                                .foregroundStyle(palette.textPrimary)
                                .lineLimit(1)
                            Spacer()
                            if let price = item.price {
                                Text(price)
                                    .font(.system(size: 12.5, design: .monospaced))
                                    .foregroundStyle(palette.textSecondary)
                            }
                        }
                    }
                }
            }

            if data.total != nil || data.orderNumber != nil || data.dateLabel != nil || data.trackingNumber != nil || data.venue != nil {
                RokBotDivider()
                VStack(alignment: .leading, spacing: 3) {
                    if let venue = data.venue {
                        Text(venue).font(.system(size: 12)).foregroundStyle(palette.textSecondary)
                    }
                    if let date = data.dateLabel {
                        Text(date).font(.system(size: 12)).foregroundStyle(palette.textSecondary)
                    }
                    HStack {
                        if let code = data.trackingNumber ?? data.orderNumber {
                            Text("#\(code)")
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(palette.textMuted)
                        }
                        Spacer()
                        if let total = data.total {
                            Text(total)
                                .font(.system(size: 14, weight: .bold).monospacedDigit())
                                .foregroundStyle(palette.textPrimary)
                        }
                    }
                }
            }
        }
    }

    private var iconName: String {
        switch data.cardType {
        case "shipment": return "shippingbox.fill"
        case "event-ticket": return "ticket.fill"
        case "reservation": return "fork.knife"
        default: return "receipt.fill"
        }
    }
}

struct TravelPlaceCardView: View {
    let data: TravelPlaceCardData
    let palette: RokBotPalette
    @Environment(\.openURL) private var openURL

    var body: some View {
        RichCardShell(palette: palette) {
            HStack(spacing: 8) {
                Image(systemName: headerIcon)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(palette.blueAccent)
                VStack(alignment: .leading, spacing: 1) {
                    Text(data.title)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                    if let sub = data.subtitle, !sub.isEmpty {
                        Text(sub)
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.textSecondary)
                    }
                }
                Spacer()
            }

            RokBotDivider()

            VStack(spacing: 8) {
                ForEach(data.items.prefix(4)) { item in
                    HStack(alignment: .top, spacing: 8) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.name)
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(palette.textPrimary)
                            if let sub = item.subtitle, !sub.isEmpty {
                                Text(sub)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(palette.textSecondary)
                                    .lineLimit(1)
                            }
                            if let detail = item.detail, !detail.isEmpty {
                                Text(detail)
                                    .font(.system(size: 11))
                                    .foregroundStyle(palette.textMuted)
                            }
                        }
                        Spacer(minLength: 4)
                        VStack(alignment: .trailing, spacing: 2) {
                            if let price = item.price {
                                Text(price)
                                    .font(.system(size: 12.5, weight: .bold).monospacedDigit())
                                    .foregroundStyle(palette.textPrimary)
                            }
                            if let rating = item.rating {
                                Text("★ \(rating)")
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(Color.orange)
                            }
                            if let urlStr = item.url,
                               let url = ChatViewModel.safeExternalOpenURL(URL(string: urlStr)) {
                                Button {
                                    RokBotHaptics.tick()
                                    openURL(url)
                                } label: {
                                    Image(systemName: "arrow.up.right.circle.fill")
                                        .font(.system(size: 15))
                                        .foregroundStyle(palette.blueAccent)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .padding(8)
                    .background(palette.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }
        }
    }

    private var headerIcon: String {
        switch data.cardType {
        case "flights": return "airplane"
        case "hotels": return "bed.double.fill"
        case "rental-cars": return "car.fill"
        default: return "map.fill"
        }
    }
}

struct XPostCardView: View {
    let data: XPostCardData
    let palette: RokBotPalette
    @Environment(\.openURL) private var openURL

    var body: some View {
        RichCardShell(palette: palette) {
            HStack(spacing: 8) {
                Circle()
                    .fill(palette.bgSurface2)
                    .frame(width: 32, height: 32)
                    .overlay(
                        Text(String(data.authorName.prefix(1)).uppercased())
                            .font(.system(size: 13, weight: .bold))
                            .foregroundStyle(palette.textPrimary)
                    )
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 4) {
                        Text(data.authorName)
                            .font(.system(size: 13.5, weight: .bold))
                            .foregroundStyle(palette.textPrimary)
                        if data.verified {
                            Image(systemName: "checkmark.seal.fill")
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.blueAccent)
                        }
                    }
                    if !data.handle.isEmpty {
                        Text(data.handle)
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.textMuted)
                    }
                }
                Spacer()
                if let urlStr = data.url,
                   let url = ChatViewModel.safeExternalOpenURL(URL(string: urlStr)) {
                    Button {
                        RokBotHaptics.tick()
                        openURL(url)
                    } label: {
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(palette.textSecondary)
                    }
                    .buttonStyle(.plain)
                }
            }

            if !data.content.isEmpty {
                Text(data.content)
                    .font(.system(size: 13.5))
                    .foregroundStyle(palette.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !data.mediaUrls.isEmpty {
                HStack(spacing: 6) {
                    ForEach(data.mediaUrls.prefix(3), id: \.self) { urlStr in
                        if let url = URL(string: urlStr) {
                            AsyncImage(url: url) { phase in
                                if case .success(let img) = phase {
                                    img.resizable().scaledToFill()
                                } else {
                                    palette.bgSurface2
                                }
                            }
                            .frame(height: 96)
                            .frame(maxWidth: .infinity)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                    }
                }
            }

            if let qContent = data.quotedContent, !qContent.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    if data.quotedAuthor != nil || data.quotedHandle != nil {
                        Text([data.quotedAuthor, data.quotedHandle].compactMap { $0 }.joined(separator: " "))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(palette.textSecondary)
                            .lineLimit(1)
                    }
                    Text(qContent)
                        .font(.system(size: 12))
                        .foregroundStyle(palette.textPrimary)
                        .lineLimit(3)
                }
                .padding(9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(palette.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if data.timestamp != nil || data.replies != nil || data.reposts != nil || data.likes != nil {
                HStack(spacing: 12) {
                    if let replies = data.replies {
                        Label(replies, systemImage: "bubble.right")
                    }
                    if let reposts = data.reposts {
                        Label(reposts, systemImage: "arrow.2.squarepath")
                    }
                    if let likes = data.likes {
                        Label(likes, systemImage: "heart")
                    }
                    Spacer()
                    if let ts = data.timestamp {
                        Text(ts)
                    }
                }
                .font(.system(size: 11))
                .foregroundStyle(palette.textMuted)
            }
        }
    }
}

struct McpAppCardView: View {
    let data: McpAppCardData
    let palette: RokBotPalette
    @Environment(\.openURL) private var openURL

    var body: some View {
        RichCardShell(palette: palette) {
            HStack(spacing: 8) {
                Image(systemName: "puzzlepiece.extension.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(palette.blueAccent)
                VStack(alignment: .leading, spacing: 1) {
                    Text(data.title)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                    Text(data.serverName ?? data.appName)
                        .font(.system(size: 11.5))
                        .foregroundStyle(palette.textMuted)
                }
                Spacer()
                if let status = data.status, !status.isEmpty {
                    Text(status)
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(palette.success)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(palette.success.opacity(0.12))
                        .clipShape(Capsule())
                }
            }

            if !data.summary.isEmpty {
                Text(data.summary)
                    .font(.system(size: 12.5))
                    .foregroundStyle(palette.textSecondary)
            }

            if !data.fields.isEmpty {
                RokBotDivider()
                VStack(spacing: 4) {
                    ForEach(data.fields.prefix(5), id: \.key) { pair in
                        HStack {
                            Text(pair.key.capitalized)
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.textMuted)
                            Spacer()
                            Text(pair.value)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(palette.textPrimary)
                                .lineLimit(1)
                        }
                    }
                }
            }

            if let urlStr = data.url,
               let url = ChatViewModel.safeExternalOpenURL(URL(string: urlStr)) {
                HStack {
                    Spacer()
                    Button {
                        RokBotHaptics.tick()
                        openURL(url)
                    } label: {
                        Label(L10n.t("打开应用", "Open App"), systemImage: "arrow.up.right")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(palette.blueAccent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(palette.blueAccent.opacity(0.12))
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

struct PortfolioPriceChart: View {
    let values: [Double]
    let color: Color

    var body: some View {
        GeometryReader { geo in
            let minV = values.min() ?? 0
            let maxV = values.max() ?? (minV + 1)
            let span = max(0.0001, maxV - minV)
            let w = geo.size.width
            let h = geo.size.height
            Path { path in
                for (i, v) in values.enumerated() {
                    let x = values.count > 1 ? CGFloat(i) / CGFloat(values.count - 1) * w : 0
                    let y = h - CGFloat((v - minV) / span) * (h - 6) - 3
                    if i == 0 { path.move(to: CGPoint(x: x, y: y)) }
                    else { path.addLine(to: CGPoint(x: x, y: y)) }
                }
            }
            .stroke(color, style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
        }
        .frame(height: 36)
    }
}

struct FinanceSpendingDonut: View {
    let slices: [(String, Double)]
    let palette: RokBotPalette

    private static let ringColors: [Color] = [
        Color(red: 0.145, green: 0.388, blue: 0.922),
        Color(red: 0.063, green: 0.725, blue: 0.506),
        Color(red: 0.961, green: 0.620, blue: 0.043),
        Color(red: 0.545, green: 0.361, blue: 0.965),
        Color(red: 0.925, green: 0.282, blue: 0.600),
        Color(red: 0.024, green: 0.714, blue: 0.831),
    ]

    var body: some View {
        let valid = Array(slices.filter { $0.1 > 0 }.prefix(6))
        let total = valid.reduce(0.0) { $0 + $1.1 }
        if valid.count >= 2, total > 0 {
            let segments: [(start: Double, end: Double, label: String, pct: Int, color: Color)] = {
                var acc = 0.0
                return valid.enumerated().map { idx, item in
                    let frac = item.1 / total
                    let start = acc
                    acc += frac
                    return (
                        start: start,
                        end: max(start + 0.01, acc - 0.008),
                        label: item.0,
                        pct: Int((frac * 100).rounded()),
                        color: Self.ringColors[idx % Self.ringColors.count]
                    )
                }
            }()
            HStack(spacing: 12) {
                ZStack {
                    ForEach(Array(segments.enumerated()), id: \.offset) { _, seg in
                        Circle()
                            .trim(from: seg.start, to: seg.end)
                            .stroke(seg.color, style: StrokeStyle(lineWidth: 7, lineCap: .butt))
                            .rotationEffect(.degrees(-90))
                    }
                }
                .frame(width: 46, height: 46)

                VStack(alignment: .leading, spacing: 3) {
                    ForEach(Array(segments.enumerated()), id: \.offset) { _, seg in
                        HStack(spacing: 5) {
                            Circle().fill(seg.color).frame(width: 6, height: 6)
                            Text(seg.label)
                                .font(.system(size: 11))
                                .foregroundStyle(palette.textSecondary)
                                .lineLimit(1)
                            Spacer()
                            Text("\(seg.pct)%")
                                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                .foregroundStyle(palette.textMuted)
                        }
                    }
                }
            }
        }
    }
}

struct WeatherCardView: View {
    let data: WeatherCardData
    let palette: RokBotPalette
    @State private var useFahrenheit: Bool = false
    @State private var selectedDayIndex: Int = 0

    private var baseIsFahrenheit: Bool {
        data.unit.uppercased().contains("F")
    }

    private var activeUnitLabel: String {
        useFahrenheit ? "°F" : "°C"
    }

    private func convert(_ raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let explicitF = trimmed.range(of: #"(?:°\s*F|℉|F)$"#, options: [.regularExpression, .caseInsensitive]) != nil
        let explicitC = trimmed.range(of: #"(?:°\s*C|℃|C)$"#, options: [.regularExpression, .caseInsensitive]) != nil
        let cleaned = trimmed
            .replacingOccurrences(of: #"\s*(?:°\s*[CFcf]|℃|℉|°|[CFcf])$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let val = Double(cleaned) else { return raw }
        let sourceIsFahrenheit = explicitF ? true : (explicitC ? false : baseIsFahrenheit)
        if sourceIsFahrenheit == useFahrenheit {
            return "\(Int(val.rounded()))"
        }
        let converted = useFahrenheit ? (val * 9.0 / 5.0 + 32.0) : ((val - 32.0) * 5.0 / 9.0)
        return "\(Int(converted.rounded()))"
    }

    var body: some View {
        let lowNums = data.forecast.compactMap { $0.low.flatMap { Double($0) } }
        let highNums = data.forecast.compactMap { $0.high.flatMap { Double($0) } }
        let minWeek = lowNums.min() ?? 0
        let maxWeek = highNums.max() ?? (minWeek + 1)
        let spanWeek = max(1.0, maxWeek - minWeek)

        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    if !data.location.isEmpty {
                        Text(data.location)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(palette.textPrimary)
                    }
                    if !data.condition.isEmpty {
                        Text(data.condition)
                            .font(.system(size: 13))
                            .foregroundStyle(palette.textSecondary)
                    }
                }
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    Button {
                        RokBotHaptics.tick()
                        useFahrenheit.toggle()
                    } label: {
                        Text(activeUnitLabel)
                            .font(.system(size: 11, weight: .semibold, design: .monospaced))
                            .foregroundStyle(palette.textSecondary)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(palette.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)

                    Image(systemName: weatherSymbol(for: data.condition))
                        .font(.system(size: 24, weight: .medium))
                        .foregroundStyle(palette.blueAccent)
                }
            }

            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let displayCurrent = convert(data.currentTemp), !displayCurrent.isEmpty {
                    Text("\(displayCurrent)\(activeUnitLabel)")
                        .font(.system(size: 32, weight: .bold, design: .rounded))
                        .foregroundStyle(palette.textPrimary)
                } else if let high = convert(data.highTemp), let low = convert(data.lowTemp) {
                    Text("\(low)~\(high)\(activeUnitLabel)")
                        .font(.system(size: 24, weight: .bold, design: .rounded))
                        .foregroundStyle(palette.textPrimary)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    if let high = convert(data.highTemp), let low = convert(data.lowTemp) {
                        Text("H \(high)\(activeUnitLabel) · L \(low)\(activeUnitLabel)")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(palette.textSecondary)
                    }
                    if data.humidity != nil || data.wind != nil {
                        let meta = [data.humidity.map { L10n.t("湿度 \($0)", "Humidity \($0)") }, data.wind]
                            .compactMap { $0 }
                            .joined(separator: " · ")
                        Text(meta)
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.textMuted)
                    }
                }
            }

            if !data.forecast.isEmpty {
                RokBotDivider()
                VStack(spacing: 5) {
                    ForEach(Array(data.forecast.prefix(5).enumerated()), id: \.offset) { idx, day in
                        let loD = day.low.flatMap { Double($0) }
                        let hiD = day.high.flatMap { Double($0) }
                        let startFrac = loD.map { max(0.0, min(0.85, ($0 - minWeek) / spanWeek)) } ?? 0.1
                        let endFrac = hiD.map { max(startFrac + 0.12, min(1.0, ($0 - minWeek) / spanWeek)) } ?? 0.9
                        let isSelected = idx == selectedDayIndex
                        Button {
                            RokBotHaptics.tick()
                            selectedDayIndex = idx
                        } label: {
                            HStack(spacing: 8) {
                                Text(day.day)
                                    .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                                    .foregroundStyle(palette.textPrimary)
                                    .frame(width: 44, alignment: .leading)
                                    .lineLimit(1)
                                Image(systemName: weatherSymbol(for: day.condition.isEmpty ? data.condition : day.condition))
                                    .font(.system(size: 13))
                                    .foregroundStyle(palette.blueAccent)
                                    .frame(width: 18)
                                Text(convert(day.low).map { "\($0)°" } ?? "—")
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(palette.textMuted)
                                    .frame(width: 28, alignment: .trailing)
                                GeometryReader { geo in
                                    let w = geo.size.width
                                    ZStack(alignment: .leading) {
                                        Capsule().fill(palette.bgSurface2)
                                        Capsule()
                                            .fill(LinearGradient(colors: [palette.blueAccent, .orange], startPoint: .leading, endPoint: .trailing))
                                            .frame(width: max(8, w * CGFloat(endFrac - startFrac)))
                                            .offset(x: w * CGFloat(startFrac))
                                    }
                                }
                                .frame(height: 5)
                                Text(convert(day.high).map { "\($0)°" } ?? "—")
                                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(palette.textPrimary)
                                    .frame(width: 28, alignment: .trailing)
                            }
                            .padding(.horizontal, 6)
                            .padding(.vertical, 4)
                            .background(isSelected ? palette.bgSurface2 : Color.clear)
                            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                    if selectedDayIndex < data.forecast.count {
                        let sel = data.forecast[selectedDayIndex]
                        if !sel.condition.isEmpty {
                            Text("\(sel.day): \(sel.condition)")
                                .font(.system(size: 11))
                                .foregroundStyle(palette.textMuted)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 6)
                        }
                    }
                }
            }
        }
        .onAppear {
            useFahrenheit = baseIsFahrenheit
        }
        .padding(14)
        .frame(maxWidth: 320, alignment: .leading)
        .background(palette.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(palette.border, lineWidth: 0.75)
        )
        .shadow(color: palette.isDark ? .clear : palette.shadowAmbient, radius: 6, y: 2)
    }

    private func weatherSymbol(for cond: String) -> String {
        let lower = cond.lowercased()
        if lower.contains("rain") || lower.contains("雨") { return "cloud.rain.fill" }
        if lower.contains("snow") || lower.contains("雪") { return "cloud.snow.fill" }
        if lower.contains("thunder") || lower.contains("雷") { return "cloud.bolt.rain.fill" }
        if lower.contains("cloud") || lower.contains("阴") || lower.contains("多云") { return "cloud.sun.fill" }
        if lower.contains("fog") || lower.contains("雾") { return "cloud.fog.fill" }
        return "sun.max.fill"
    }
}

// MARK: - Universal Modular Cards, Snapshot HTML Card & VMPrint Document Card

private func toneColor(_ tone: String?, palette: RokBotPalette) -> Color {
    switch (tone ?? "").lowercased() {
    case "tip", "success": return palette.success
    case "warning": return .orange
    case "danger", "caution": return .red
    case "important": return .purple
    case "info": return palette.blueAccent
    default: return palette.blueAccent
    }
}

private func toneSymbol(_ tone: String?) -> String {
    switch (tone ?? "").lowercased() {
    case "tip": return "lightbulb.fill"
    case "success": return "checkmark.circle.fill"
    case "warning": return "exclamationmark.triangle.fill"
    case "danger", "caution": return "shield.lefthalf.filled"
    case "important": return "sparkles"
    default: return "info.circle.fill"
    }
}

private struct CardMetricsGridView: View {
    let items: [CardMetricItem]
    let palette: RokBotPalette

    var body: some View {
        let cols = items.count == 1
            ? [GridItem(.flexible())]
            : [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)]
        LazyVGrid(columns: cols, spacing: 8) {
            ForEach(Array(items.prefix(6).enumerated()), id: \.offset) { _, m in
                VStack(alignment: .leading, spacing: 2) {
                    Text(m.label)
                        .font(.system(size: 11))
                        .foregroundStyle(palette.textMuted)
                        .lineLimit(1)
                    HStack(alignment: .firstTextBaseline, spacing: 3) {
                        Text(m.value)
                            .font(.system(size: 16, weight: .bold, design: .rounded))
                            .foregroundStyle(palette.textPrimary)
                            .lineLimit(1)
                        if let unit = m.unit, !unit.isEmpty {
                            Text(unit)
                                .font(.system(size: 10.5))
                                .foregroundStyle(palette.textMuted)
                        }
                    }
                    if let delta = m.delta, !delta.isEmpty {
                        let dColor: Color = m.trend == "up" ? palette.success : (m.trend == "down" ? .red : palette.textMuted)
                        Text(delta)
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(dColor)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(palette.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            }
        }
    }
}

private struct CardFactsListView: View {
    let items: [CardFactItem]
    let palette: RokBotPalette

    var body: some View {
        VStack(spacing: 5) {
            ForEach(Array(items.prefix(10).enumerated()), id: \.offset) { idx, f in
                if idx > 0 { RokBotDivider() }
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(f.label)
                        .font(.system(size: 12))
                        .foregroundStyle(palette.textMuted)
                    Spacer()
                    Text(f.value)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(palette.textPrimary)
                        .multilineTextAlignment(.trailing)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(palette.bgSurface2.opacity(0.65))
        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
    }
}

private struct CardTagsRowView: View {
    let items: [String]
    let palette: RokBotPalette

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(Array(items.prefix(10).enumerated()), id: \.offset) { _, tag in
                    Text(tag)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(palette.textSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(palette.bgSurface2)
                        .clipShape(Capsule())
                }
            }
        }
    }
}

private struct CardStepsListView: View {
    let items: [CardStepItem]
    let palette: RokBotPalette

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(items.prefix(12).enumerated()), id: \.offset) { _, step in
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: stepIcon(step.status))
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(stepColor(step.status))
                        .padding(.top, 1)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack {
                            Text(step.title)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(step.status == "skipped" ? palette.textMuted : palette.textPrimary)
                                .strikethrough(step.status == "skipped")
                            Spacer()
                            if let meta = step.duration ?? step.meta, !meta.isEmpty {
                                Text(meta)
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(palette.textMuted)
                            }
                        }
                        if let detail = step.detail, !detail.isEmpty {
                            Text(detail)
                                .font(.system(size: 12))
                                .foregroundStyle(palette.textSecondary)
                        }
                    }
                }
            }
        }
    }

    private func stepIcon(_ status: String) -> String {
        switch status {
        case "done": return "checkmark.circle.fill"
        case "active": return "clock.fill"
        case "warning": return "exclamationmark.triangle.fill"
        case "error": return "xmark.circle.fill"
        case "skipped": return "minus.circle"
        default: return "circle"
        }
    }

    private func stepColor(_ status: String) -> Color {
        switch status {
        case "done": return palette.success
        case "active": return palette.blueAccent
        case "warning": return .orange
        case "error": return .red
        default: return palette.textMuted
        }
    }
}

struct SummaryCardView: View {
    let data: SummaryCardData
    let palette: RokBotPalette
    @Environment(\.openURL) private var openURL

    var body: some View {
        let accent = toneColor(data.tone, palette: palette)
        RichCardShell(palette: palette) {
            if data.headline != nil || data.title != nil || data.badge != nil {
                HStack(alignment: .top, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        if let heading = data.headline ?? data.title {
                            Text(heading)
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundStyle(palette.textPrimary)
                        }
                        if let sub = data.subtitle, !sub.isEmpty {
                            Text(sub)
                                .font(.system(size: 12))
                                .foregroundStyle(palette.textMuted)
                        }
                    }
                    Spacer()
                    if let badge = data.badge, !badge.isEmpty {
                        Text(badge)
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(accent.opacity(0.14))
                            .clipShape(Capsule())
                    }
                }
            }
            if let body = data.body, !body.isEmpty {
                Text(body)
                    .font(.system(size: 13))
                    .foregroundStyle(palette.textSecondary)
            }
            if !data.metrics.isEmpty {
                CardMetricsGridView(items: data.metrics, palette: palette)
            }
            if !data.bullets.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(data.bullets.prefix(10).enumerated()), id: \.offset) { _, b in
                        HStack(alignment: .top, spacing: 6) {
                            Text("•")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(palette.blueAccent)
                            Text(b.label.map { "\($0): \(b.text)" } ?? b.text)
                                .font(.system(size: 12.5))
                                .foregroundStyle(palette.textSecondary)
                        }
                    }
                }
            }
            if !data.facts.isEmpty {
                CardFactsListView(items: data.facts, palette: palette)
            }
            if !data.tags.isEmpty {
                CardTagsRowView(items: data.tags, palette: palette)
            }
            if let footer = data.footer, !footer.isEmpty {
                RokBotDivider()
                Text(footer)
                    .font(.system(size: 11))
                    .foregroundStyle(palette.textMuted)
            }
            if let urlAct = data.actions.first(where: { $0.url != nil }),
               let urlStr = urlAct.url,
               let url = ChatViewModel.safeExternalOpenURL(URL(string: urlStr)) {
                HStack {
                    Spacer()
                    Button {
                        RokBotHaptics.tick()
                        openURL(url)
                    } label: {
                        Label(urlAct.label, systemImage: "arrow.up.right")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(palette.blueAccent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(palette.blueAccent.opacity(0.12))
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

struct ComparisonCardView: View {
    let data: ComparisonCardData
    let palette: RokBotPalette

    var body: some View {
        RichCardShell(palette: palette) {
            if data.title != nil || data.subtitle != nil {
                VStack(alignment: .leading, spacing: 2) {
                    if let t = data.title {
                        Text(t)
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundStyle(palette.textPrimary)
                    }
                    if let s = data.subtitle, !s.isEmpty {
                        Text(s)
                            .font(.system(size: 12))
                            .foregroundStyle(palette.textMuted)
                    }
                }
            }
            VStack(spacing: 8) {
                ForEach(Array(data.options.prefix(4).enumerated()), id: \.offset) { _, opt in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(opt.name)
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(palette.textPrimary)
                            Spacer()
                            if opt.recommended || opt.badge != nil {
                                Text(opt.badge ?? L10n.t("推荐", "Best"))
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(palette.blueAccent)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2)
                                    .background(palette.blueAccent.opacity(0.14))
                                    .clipShape(Capsule())
                            }
                        }
                        if opt.price != nil || opt.score != nil {
                            let meta = [opt.price, opt.score.map { "\(L10n.t("评分", "Score")) \($0)" }].compactMap { $0 }.joined(separator: " · ")
                            Text(meta)
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(palette.textSecondary)
                        }
                        ForEach(Array(opt.pros.prefix(3).enumerated()), id: \.offset) { _, pText in
                            Label(pText, systemImage: "checkmark")
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.success)
                        }
                        ForEach(Array(opt.cons.prefix(2).enumerated()), id: \.offset) { _, cText in
                            Label(cText, systemImage: "minus")
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.textMuted)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(opt.recommended ? palette.blueAccent.opacity(0.08) : palette.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(opt.recommended ? palette.blueAccent.opacity(0.45) : palette.border, lineWidth: 0.75)
                    )
                }
            }
            if let verdict = data.verdict, !verdict.isEmpty {
                Text("\(L10n.t("结论", "Verdict")): \(verdict)")
                    .font(.system(size: 12))
                    .foregroundStyle(palette.textSecondary)
                    .padding(9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(palette.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            if !data.tags.isEmpty {
                CardTagsRowView(items: data.tags, palette: palette)
            }
        }
    }
}

struct StepsCardView: View {
    let data: StepsCardData
    let palette: RokBotPalette

    var body: some View {
        RichCardShell(palette: palette) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    if let t = data.title {
                        Text(t)
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundStyle(palette.textPrimary)
                    }
                    if let s = data.subtitle, !s.isEmpty {
                        Text(s)
                            .font(.system(size: 12))
                            .foregroundStyle(palette.textMuted)
                    }
                }
                Spacer()
                Text("\(data.progressPct)%")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(palette.textSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(palette.bgSurface2)
                    .clipShape(Capsule())
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(palette.bgSurface2)
                    Capsule()
                        .fill(palette.blueAccent)
                        .frame(width: max(4, geo.size.width * CGFloat(data.progressPct) / 100.0))
                }
            }
            .frame(height: 5)
            CardStepsListView(items: data.steps, palette: palette)
            if let footer = data.footer, !footer.isEmpty {
                RokBotDivider()
                Text(footer)
                    .font(.system(size: 11))
                    .foregroundStyle(palette.textMuted)
            }
        }
    }
}

struct CalloutCardView: View {
    let data: CalloutCardData
    let palette: RokBotPalette
    @Environment(\.openURL) private var openURL

    var body: some View {
        let accent = toneColor(data.tone, palette: palette)
        HStack(alignment: .top, spacing: 10) {
            RoundedRectangle(cornerRadius: 2, style: .continuous)
                .fill(accent)
                .frame(width: 3)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: toneSymbol(data.tone))
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(accent)
                    Text(data.title ?? data.badge ?? data.tone.capitalized)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                    Spacer()
                }
                if !data.body.isEmpty {
                    Text(data.body)
                        .font(.system(size: 12.5))
                        .foregroundStyle(palette.textSecondary)
                }
                if !data.facts.isEmpty {
                    CardFactsListView(items: data.facts, palette: palette)
                }
                if !data.tags.isEmpty {
                    CardTagsRowView(items: data.tags, palette: palette)
                }
                if let label = data.actionLabel, let urlStr = data.actionUrl,
                   let url = ChatViewModel.safeExternalOpenURL(URL(string: urlStr)) {
                    Button {
                        RokBotHaptics.tick()
                        openURL(url)
                    } label: {
                        Label(label, systemImage: "arrow.up.right")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(accent)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: 340, alignment: .leading)
        .background(accent.opacity(palette.isDark ? 0.14 : 0.08))
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(accent.opacity(0.28), lineWidth: 0.75)
        )
    }
}

struct BentoCardView: View {
    let data: BentoCardData
    let palette: RokBotPalette

    var body: some View {
        RichCardShell(palette: palette) {
            if data.title != nil || data.subtitle != nil {
                VStack(alignment: .leading, spacing: 2) {
                    if let t = data.title {
                        Text(t)
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundStyle(palette.textPrimary)
                    }
                    if let s = data.subtitle, !s.isEmpty {
                        Text(s)
                            .font(.system(size: 12))
                            .foregroundStyle(palette.textMuted)
                    }
                }
            }
            ForEach(Array(data.blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .header(let title, let subtitle, let badge, let tone):
                    let accent = toneColor(tone, palette: palette)
                    HStack {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(title)
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(palette.textPrimary)
                            if let subtitle, !subtitle.isEmpty {
                                Text(subtitle)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(palette.textMuted)
                            }
                        }
                        Spacer()
                        if let badge, !badge.isEmpty {
                            Text(badge)
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(accent)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(accent.opacity(0.14))
                                .clipShape(Capsule())
                        }
                    }
                case .metrics(let items):
                    CardMetricsGridView(items: items, palette: palette)
                case .kv(let items):
                    CardFactsListView(items: items, palette: palette)
                case .list(let items, let ordered):
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(items.prefix(12).enumerated()), id: \.offset) { idx, item in
                            HStack(alignment: .top, spacing: 6) {
                                Text(ordered ? "\(idx + 1)." : "•")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(palette.blueAccent)
                                Text(item.label.map { "\($0): \(item.text)" } ?? item.text)
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(palette.textSecondary)
                            }
                        }
                    }
                case .callout(let tone, let title, let body):
                    let accent = toneColor(tone, palette: palette)
                    HStack(alignment: .top, spacing: 7) {
                        Image(systemName: toneSymbol(tone))
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(accent)
                            .padding(.top, 1)
                        Text(title.map { "\($0): \(body)" } ?? body)
                            .font(.system(size: 12))
                            .foregroundStyle(palette.textSecondary)
                    }
                    .padding(9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(accent.opacity(palette.isDark ? 0.14 : 0.08))
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                case .steps(let items):
                    CardStepsListView(items: items, palette: palette)
                case .tags(let items):
                    CardTagsRowView(items: items, palette: palette)
                case .text(let content, let muted):
                    Text(content)
                        .font(.system(size: 12.5))
                        .foregroundStyle(muted ? palette.textMuted : palette.textSecondary)
                case .divider:
                    RokBotDivider()
                case .actions:
                    EmptyView()
                }
            }
        }
    }
}

private final class CardSnapshotImageCache: @unchecked Sendable {
    static let shared = CardSnapshotImageCache()
    private let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 48
        return c
    }()
    func image(for key: String) -> UIImage? { cache.object(forKey: key as NSString) }
    func set(_ img: UIImage, for key: String) { cache.setObject(img, forKey: key as NSString) }
}

/// Snapshot-backed HTML card: NEVER inflates inline WKWebView inside the scrolling chat list.
struct HtmlCardView: View {
    let data: HtmlCardData
    let palette: RokBotPalette
    let http: RokBotHTTPClient?
    let agentId: String?

    @State private var snapshotImage: UIImage?
    @State private var showSheet = false

    var body: some View {
        RichCardShell(palette: palette) {
            HStack(spacing: 8) {
                Image(systemName: "chevron.left.forwardslash.chevron.right")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(palette.blueAccent)
                VStack(alignment: .leading, spacing: 1) {
                    Text(data.title)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                        .lineLimit(1)
                    if let sub = data.subtitle, !sub.isEmpty {
                        Text(sub)
                            .font(.system(size: 11))
                            .foregroundStyle(palette.textMuted)
                            .lineLimit(1)
                    }
                }
                Spacer()
                Text(data.snapshotEngine == "oasis" ? "Oasis" : (data.interactive ? "HTML" : L10n.t("静态", "Static")))
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(palette.textSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(palette.bgSurface2)
                    .clipShape(Capsule())
            }

            Button {
                RokBotHaptics.tick()
                showSheet = true
            } label: {
                ZStack(alignment: .bottomTrailing) {
                    if let img = snapshotImage {
                        Image(uiImage: img)
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                            .frame(maxWidth: .infinity, maxHeight: 240)
                            .clipped()
                    } else {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(palette.bgSurface2)
                            .frame(height: 116)
                            .overlay(
                                VStack(spacing: 6) {
                                    Image(systemName: "rectangle.and.hand.point.up.left")
                                        .font(.system(size: 20))
                                        .foregroundStyle(palette.blueAccent)
                                    Text(L10n.t("点按查看交互 HTML 卡片", "Tap to open interactive HTML card"))
                                        .font(.system(size: 12, weight: .medium))
                                        .foregroundStyle(palette.textSecondary)
                                }
                            )
                    }
                    Label(L10n.t("点按交互", "Interactive"), systemImage: "play.fill")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(Color.black.opacity(0.72))
                        .clipShape(Capsule())
                        .padding(8)
                }
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(.plain)
        }
        .task(id: data.previewImagePath ?? data.previewImageUrl ?? "") {
            await loadSnapshot()
        }
        .sheet(isPresented: $showSheet) {
            if let http {
                CanvasInteractiveSheet(
                    title: data.title,
                    initialHTML: data.html,
                    ref: CanvasLinkExtractor.CanvasRef(
                        id: "html-card-\(data.title)",
                        canvasId: data.canvasId,
                        title: data.title,
                        inlineHTML: data.html
                    ),
                    http: http
                )
            }
        }
    }

    private func loadSnapshot() async {
        let key = "\(agentId ?? "")::\(data.previewImagePath ?? data.previewImageUrl ?? "")"
        guard !key.hasSuffix("::") else { return }
        if let cached = CardSnapshotImageCache.shared.image(for: key) {
            snapshotImage = cached
            return
        }
        var targetURL: URL?
        var headers: [String: String] = [:]
        if let path = data.previewImagePath, !path.isEmpty,
           let http, let aid = agentId, !aid.isEmpty {
            targetURL = await http.attachmentStreamURL(agentId: aid, path: path, maxWidth: 720)
            if let token = await http.currentToken(), !token.isEmpty {
                headers["Authorization"] = "Bearer \(token)"
            }
        } else if let urlStr = data.previewImageUrl, let u = URL(string: urlStr) {
            targetURL = u
        }
        guard let url = targetURL else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 15
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        guard let (bytes, resp) = try? await URLSession.shared.data(for: req),
              let httpResp = resp as? HTTPURLResponse,
              (200...299).contains(httpResp.statusCode),
              let img = UIImage(data: bytes) else {
            return
        }
        CardSnapshotImageCache.shared.set(img, for: key)
        snapshotImage = img
    }
}

struct DocumentCardView: View {
    let data: DocumentCardData
    let palette: RokBotPalette
    let http: RokBotHTTPClient?
    let agentId: String?

    @State private var previewURL: URL?
    @State private var isDownloading = false

    private var sizeText: String {
        guard let b = data.sizeBytes, b > 0 else { return "" }
        if b < 1024 { return "\(b) B" }
        if b < 1024 * 1024 { return String(format: "%.1f KB", Double(b) / 1024.0) }
        return String(format: "%.1f MB", Double(b) / 1048576.0)
    }

    var body: some View {
        RichCardShell(palette: palette) {
            HStack(alignment: .top, spacing: 10) {
                VStack(spacing: 2) {
                    Image(systemName: "doc.richtext.fill")
                        .font(.system(size: 16, weight: .semibold))
                    Text("PDF")
                        .font(.system(size: 8, weight: .bold))
                }
                .foregroundStyle(.red)
                .frame(width: 40, height: 46)
                .background(Color.red.opacity(0.12))
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                VStack(alignment: .leading, spacing: 2) {
                    Text(data.title)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                        .lineLimit(2)
                    let meta = [
                        data.pageCount.map { "\($0) \(L10n.t("页", "pages"))" },
                        sizeText.isEmpty ? nil : sizeText,
                        data.pageSize,
                        data.preset,
                    ].compactMap { $0 }.joined(separator: " · ")
                    Text(meta.isEmpty ? (data.subtitle ?? data.fileName) : meta)
                        .font(.system(size: 11.5))
                        .foregroundStyle(palette.textMuted)
                        .lineLimit(1)
                }
                Spacer()
                Text(data.engine == "vmprint" ? "VMPrint" : (data.engine == "oasis" ? "Oasis" : "PDF"))
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(palette.textSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(palette.bgSurface2)
                    .clipShape(Capsule())
            }

            if (data.excerpt?.isEmpty == false) || !data.highlights.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    if let excerpt = data.excerpt, !excerpt.isEmpty {
                        Text(excerpt)
                            .font(.system(size: 12))
                            .foregroundStyle(palette.textSecondary)
                    }
                    ForEach(Array(data.highlights.prefix(4).enumerated()), id: \.offset) { _, h in
                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: "sparkles")
                                .font(.system(size: 10.5))
                                .foregroundStyle(palette.blueAccent)
                                .padding(.top, 2)
                            Text(h)
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.textPrimary)
                        }
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(palette.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            }

            if !data.path.isEmpty && http != nil && agentId != nil {
                HStack {
                    Spacer()
                    Button {
                        Task { await openPreview() }
                    } label: {
                        HStack(spacing: 5) {
                            if isDownloading {
                                ProgressView().scaleEffect(0.7)
                            } else {
                                Image(systemName: "eye.fill").font(.system(size: 11))
                            }
                            Text(L10n.t("预览 PDF", "Preview PDF"))
                                .font(.system(size: 11.5, weight: .semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(palette.blueAccent)
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isDownloading)
                }
            }
        }
        .sheet(isPresented: Binding(get: { previewURL != nil }, set: { if !$0 { previewURL = nil } })) {
            if let url = previewURL {
                FilePreviewSheet(
                    filename: data.fileName,
                    mimeType: data.mimeType,
                    sizeBytes: data.sizeBytes,
                    fileURL: url
                )
            }
        }
    }

    private func openPreview() async {
        guard !isDownloading, let http, let aid = agentId, !data.path.isEmpty else { return }
        isDownloading = true
        defer { isDownloading = false }
        let safeName = data.fileName.replacingOccurrences(of: "/", with: "_")
        let dest = FileManager.default.temporaryDirectory.appendingPathComponent("doc-card-\(safeName)")
        if let streamURL = await http.attachmentStreamURL(agentId: aid, path: data.path, download: true) {
            var headers: [String: String] = [:]
            if let token = await http.currentToken(), !token.isEmpty {
                headers["Authorization"] = "Bearer \(token)"
            }
            if let res = try? await http.downloadURLToTempFile(url: streamURL, headers: headers, destinationURL: dest, timeout: 60),
               (200...299).contains(res.statusCode) {
                previewURL = res.url
                return
            }
        }
        if let fallback = try? await http.downloadAttachmentToTempFile(
            agentId: aid,
            path: data.path,
            filenameHint: safeName,
            sizeBytes: data.sizeBytes
        ) {
            previewURL = fallback
        }
    }
}
