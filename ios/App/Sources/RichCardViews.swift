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
