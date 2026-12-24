import Foundation
import Testing
@testable import RokBotCore

@Suite("Challenger R3 iOS Probes")
struct ChallengerR3iOSTests {

    @Test("Probe D1a: RichCardAliasHelper.canonicalType trims whitespace for all aliases")
    func canonicalTypeWithWhitespace() {
        // Known-good trimmed aliases
        #expect(RichCardAliasHelper.canonicalType("  calendar  ") == "calendar-event")
        #expect(RichCardAliasHelper.canonicalType("  stock_quote  ") == "finance-quote")
        #expect(RichCardAliasHelper.canonicalType("  flight  ") == "flights")
        #expect(RichCardAliasHelper.canonicalType("  rental_car  ") == "rental-cars")
        #expect(RichCardAliasHelper.canonicalType("  mcp_app  ") == "mcp-app")

        // Whitespace-padded aliases on branch arms using rawType.lowercased()
        #expect(RichCardAliasHelper.canonicalType("  portfolio  ") == "finance-holdings")
        #expect(RichCardAliasHelper.canonicalType("  holdings  ") == "finance-holdings")
        #expect(RichCardAliasHelper.canonicalType("  receipt  ") == "order-receipt")
        #expect(RichCardAliasHelper.canonicalType("  shipment  ") == "shipment")
        #expect(RichCardAliasHelper.canonicalType("  x_post  ") == "x-post")

        // End-to-end extractor impact when cardType has whitespace
        let wsPort = JSONValue.object([
            "cardType": .string("  portfolio  "),
            "data": .object(["totalValue": .string("$1,000")]),
        ])
        #expect(PortfolioCardData.extract(from: "", raw: wsPort)?.cardType == "finance-holdings")

        let wsReceipt = JSONValue.object([
            "cardType": .string("  receipt  "),
            "data": .object(["merchant": .string("Shop")]),
        ])
        #expect(ReceiptCommerceCardData.extract(from: "", raw: wsReceipt)?.cardType == "order-receipt")

        let wsXPost = JSONValue.object([
            "cardType": .string("  x_post  "),
            "data": .object(["authorName": .string("User"), "text": .string("Hi")]),
        ])
        #expect(XPostCardData.extract(from: "", raw: wsXPost)?.cardType == "x-post")
    }

    @Test("Probe D1b: All 8 Rich Domain Card extractors handle malformed, nested renderedCard, wrong-type, and JSON-text payloads safely")
    func malformedAndNestedCardPayloads() {
        // 1. Completely malformed / non-object renderedCard + empty raw
        let malformedRaw = JSONValue.object([
            "renderedCard": .string("not-an-object"),
            "card": .array([.number(1), .bool(false)]),
            "cardType": .null,
            "data": .string("broken"),
        ])
        #expect(WeatherCardData.extract(from: "{bad json", raw: malformedRaw) == nil)
        #expect(CalendarEventCardData.extract(from: "{bad json", raw: malformedRaw) == nil)
        #expect(DraftMessageCardData.extract(from: "{bad json", raw: malformedRaw) == nil)
        #expect(StockQuoteCardData.extract(from: "{bad json", raw: malformedRaw) == nil)
        #expect(PortfolioCardData.extract(from: "{bad json", raw: malformedRaw) == nil)
        #expect(ReceiptCommerceCardData.extract(from: "{bad json", raw: malformedRaw) == nil)
        #expect(TravelPlaceCardData.extract(from: "{bad json", raw: malformedRaw) == nil)
        #expect(XPostCardData.extract(from: "{bad json", raw: malformedRaw) == nil)
        #expect(McpAppCardData.extract(from: "{bad json", raw: malformedRaw) == nil)

        // 2. Nested message.renderedCard + JSON text fallback
        let nestedCal = JSONValue.object([
            "message": .object([
                "renderedCard": .object([
                    "cardType": .string("calendar"),
                    "data": .object([
                        "title": .string("Standup"),
                        "startAt": .string("09:30"),
                        "attendees": .array([
                            .object(["name": .string("Alice")]),
                            .object(["email": .string("bob@test.dev")]),
                            .number(42),
                        ]),
                    ]),
                ]),
            ]),
        ])
        let cal = CalendarEventCardData.extract(from: "", raw: nestedCal)
        #expect(cal?.title == "Standup")
        #expect(cal?.attendees == ["Alice", "bob@test.dev"])

        // 3. JSON text fallback when raw is empty object
        let jsonText = #"{"renderedCard":{"cardType":"stock","data":{"symbol":"aapl","price":210.5,"change":-1.25,"changePercent":"-0.59"}}}"#
        let quote = StockQuoteCardData.extract(from: jsonText, raw: .object([:]))
        #expect(quote?.symbol == "AAPL")
        #expect(quote?.isPositive == false)
        #expect(quote?.changePercent == "-0.59%")

        // 4. DraftMessageCardData rejects empty recipient + body
        let emptyDraft = JSONValue.object(["cardType": .string("draft-message"), "data": .object([:])])
        #expect(DraftMessageCardData.extract(from: "", raw: emptyDraft) == nil)

        // 5. PortfolioCardData rejects missing total and empty items
        let emptyPort = JSONValue.object(["cardType": .string("portfolio"), "data": .object(["holdings": .array([.object([:])])])])
        #expect(PortfolioCardData.extract(from: "", raw: emptyPort) == nil)

        // 6. ReceiptCommerceCardData with string/number mixed fields
        let receiptRaw = JSONValue.object([
            "cardType": .string("receipt"),
            "data": .object([
                "merchant": .string("RokShop"),
                "total": .number(99.95),
                "items": .array([
                    .object(["name": .string("Widget"), "qty": .number(2), "price": .number(49.975)]),
                    .object(["qty": .number(1)]), // missing name -> skipped
                ]),
            ]),
        ])
        let receipt = ReceiptCommerceCardData.extract(from: "", raw: receiptRaw)
        #expect(receipt?.cardType == "order-receipt")
        #expect(receipt?.items.count == 1)
        #expect(receipt?.items.first?.quantity == "×2")

        // 7. TravelPlaceCardData single-item fallback & empty rejection
        let emptyTravel = JSONValue.object(["cardType": .string("hotels"), "data": .object([:])])
        #expect(TravelPlaceCardData.extract(from: "", raw: emptyTravel) == nil)
        let singleHotel = JSONValue.object([
            "cardType": .string("hotel"),
            "data": .object(["name": .string("Park Hyatt"), "price": .number(320)]),
        ])
        let hotel = TravelPlaceCardData.extract(from: "", raw: singleHotel)
        #expect(hotel?.cardType == "hotels")
        #expect(hotel?.items.first?.name == "Park Hyatt")

        // 8. XPostCardData with nested author object & MCP App with mixed metadata types
        let xObjAuthor = JSONValue.object([
            "cardType": .string("x-post"),
            "data": .object([
                "author": .object(["name": .string("Nested")]),
                "handle": .string("@already_at"),
                "text": .string("Hello"),
                "likes": .number(1000),
            ]),
        ])
        let xp = XPostCardData.extract(from: "", raw: xObjAuthor)
        #expect(xp?.handle == "@already_at")
        #expect(xp?.likes == "1000")

        let mcpMixed = JSONValue.object([
            "cardType": .string("mcp-app"),
            "data": .object([
                "server": .string("github"),
                "metadata": .object([
                    "count": .number(5),
                    "flag": .bool(true),
                    "env": .string("prod"),
                ]),
            ]),
        ])
        let mcp = McpAppCardData.extract(from: "", raw: mcpMixed)
        #expect(mcp?.appName == "github")
        #expect(mcp?.fields.count == 3)
    }

    @Test("Probe D3: KaraokeTranscriptSegmenter edge cases (empty, whitespace, mixed CJK+English+punct, 0/1/NaN/negative)")
    func karaokeSegmenterEdgeCases() {
        #expect(KaraokeTranscriptSegmenter.segment("").isEmpty)
        #expect(KaraokeTranscriptSegmenter.segment("   \n\t ").isEmpty)
        #expect(KaraokeTranscriptSegmenter.activeSegmentIndex(in: [], progress: 0.5) == nil)

        let mixed = KaraokeTranscriptSegmenter.segment("你好，世界！Hello, world!")
        #expect(!mixed.isEmpty)
        #expect(mixed.first?.startRatio == 0.0)
        #expect(mixed.last?.endRatio == 1.0)

        #expect(KaraokeTranscriptSegmenter.activeSegmentIndex(in: mixed, progress: 0.0) == nil)
        #expect(KaraokeTranscriptSegmenter.activeSegmentIndex(in: mixed, progress: -0.2) == nil)
        #expect(KaraokeTranscriptSegmenter.activeSegmentIndex(in: mixed, progress: .nan) == nil)
        #expect(KaraokeTranscriptSegmenter.activeSegmentIndex(in: mixed, progress: 1.0) == mixed.count - 1)
        #expect(KaraokeTranscriptSegmenter.activeSegmentIndex(in: mixed, progress: 1.5) == mixed.count - 1)
    }
}
