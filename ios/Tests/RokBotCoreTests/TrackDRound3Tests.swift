import Foundation
import Testing
@testable import RokBotCore

@Suite("Round 3 Track D Domain Cards, Templates, Bulk Read & Karaoke Tests")
struct TrackDRound3Tests {
    @MainActor
    private func makeSession(
        handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    ) throws -> (AppSessionViewModel, HomeViewModel, MockTransport) {
        let transport = MockTransport(handler: handler)
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "r", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        let home = HomeViewModel(http: client, store: store)
        return (session, home, transport)
    }

    @Test("D1: Rich Domain Cards decode all 7 card families and normalize host cardType aliases")
    func richDomainCardsExtractionAndAliases() {
        // 1. Calendar Event (via alias "calendar" + renderedCard)
        let calRaw = JSONValue.object([
            "renderedCard": .object([
                "cardType": .string("calendar"),
                "data": .object([
                    "title": .string("Design Review"),
                    "startAt": .string("10:00 AM"),
                    "endAt": .string("11:00 AM"),
                    "location": .string("Room 4B"),
                    "attendees": .array([.string("Alice"), .string("Bob")]),
                    "status": .string("Confirmed"),
                ]),
            ]),
        ])
        let cal = CalendarEventCardData.extract(from: "", raw: calRaw)
        #expect(cal?.title == "Design Review")
        #expect(cal?.location == "Room 4B")
        #expect(cal?.attendees == ["Alice", "Bob"])

        // 2. Draft Message (via alias "draft_message")
        let draftRaw = JSONValue.object([
            "cardType": .string("draft_message"),
            "data": .object([
                "recipient": .string("alex@example.com"),
                "channel": .string("Email"),
                "subject": .string("Q4 Roadmap"),
                "body": .string("Hi Alex, sharing the updated timeline."),
            ]),
        ])
        let draft = DraftMessageCardData.extract(from: "", raw: draftRaw)
        #expect(draft?.recipient == "alex@example.com")
        #expect(draft?.subject == "Q4 Roadmap")

        // 3. Finance Quote (via alias "stock_quote")
        let quoteRaw = JSONValue.object([
            "cardType": .string("stock_quote"),
            "data": .object([
                "symbol": .string("nvda"),
                "companyName": .string("NVIDIA Corp"),
                "price": .number(138.45),
                "change": .number(3.12),
                "changePercent": .number(2.31),
                "high": .number(140.0),
                "low": .number(134.5),
            ]),
        ])
        let quote = StockQuoteCardData.extract(from: "", raw: quoteRaw)
        #expect(quote?.symbol == "NVDA")
        #expect(quote?.isPositive == true)
        #expect(quote?.changePercent == "2.31%")

        // 4. Portfolio Holdings (via alias "portfolio")
        let portRaw = JSONValue.object([
            "cardType": .string("portfolio"),
            "data": .object([
                "totalValue": .string("$42,500"),
                "dayChange": .string("+$620"),
                "holdings": .array([
                    .object(["symbol": .string("AAPL"), "shares": .number(25), "value": .string("$5,500"), "changePercent": .number(1.2)]),
                ]),
            ]),
        ])
        let port = PortfolioCardData.extract(from: "", raw: portRaw)
        #expect(port?.totalValue == "$42,500")
        #expect(port?.items.count == 1)
        #expect(port?.items[0].symbol == "AAPL")

        // 5. Receipt / Shipment Commerce
        let shipRaw = JSONValue.object([
            "cardType": .string("shipment"),
            "data": .object([
                "title": .string("Package Arriving Today"),
                "carrier": .string("UPS"),
                "status": .string("Out for delivery"),
                "trackingNumber": .string("1Z999AA101"),
            ]),
        ])
        let ship = ReceiptCommerceCardData.extract(from: "", raw: shipRaw)
        #expect(ship?.cardType == "shipment")
        #expect(ship?.trackingNumber == "1Z999AA101")

        // 6. Travel / Places / Flights / Hotels / Rental Cars (via alias "flight", "rental_car")
        let flightRaw = JSONValue.object([
            "cardType": .string("flight"),
            "data": .object([
                "title": .string("SFO → NRT"),
                "flights": .array([
                    .object(["airline": .string("ANA NH7"), "duration": .string("11h 15m"), "price": .string("$980"), "stops": .string("Nonstop")]),
                ]),
            ]),
        ])
        let flight = TravelPlaceCardData.extract(from: "", raw: flightRaw)
        #expect(flight?.cardType == "flights")
        #expect(flight?.items.first?.name == "ANA NH7")

        let carRaw = JSONValue.object([
            "cardType": .string("rental_car"),
            "data": .object([
                "title": .string("Compact SUV"),
                "items": .array([.object(["name": .string("RAV4"), "company": .string("Hertz"), "price": .string("$54/day")])]),
            ]),
        ])
        #expect(TravelPlaceCardData.extract(from: "", raw: carRaw)?.cardType == "rental-cars")

        // 7. X Post (via alias "x_post")
        let xRaw = JSONValue.object([
            "cardType": .string("x_post"),
            "data": .object([
                "authorName": .string("RokBot"),
                "handle": .string("rokbot_ai"),
                "text": .string("Native cards now live!"),
                "verified": .bool(true),
                "likes": .number(128),
            ]),
        ])
        let post = XPostCardData.extract(from: "", raw: xRaw)
        #expect(post?.handle == "@rokbot_ai")
        #expect(post?.verified == true)
        #expect(post?.likes == "128")

        // 8. MCP App (via alias "mcp_app")
        let mcpRaw = JSONValue.object([
            "cardType": .string("mcp_app"),
            "data": .object([
                "appName": .string("Linear"),
                "title": .string("ROK-142 Fix"),
                "status": .string("In Progress"),
                "fields": .object(["priority": .string("High")]),
            ]),
        ])
        let mcp = McpAppCardData.extract(from: "", raw: mcpRaw)
        #expect(mcp?.appName == "Linear")
        #expect(mcp?.fields.first?.key == "priority")
    }

    @Test("D2: HTTP client and HomeViewModel support templates, instructions forwarding, and markAllAgentsRead")
    @MainActor
    func templatesCreateWithInstructionsAndMarkAllRead() async throws {
        let (_, home, transport) = try makeSession { req in
            let path = req.url?.path ?? ""
            switch path {
            case "/local/templates":
                return (200, [:], Data(#"{"templates":[{"id":"tpl-custom","name":"SQL Helper","title":"DBA","instructions":"Write safe SQL"}]}"#.utf8))
            case "/api/createAgent":
                let body = try JSONValue.decode(req.httpBody ?? Data())
                let inst = body["instructions"]?.string ?? ""
                return (200, [:], Data("""
                {"agent":{"id":"bot-new","name":"\(body["name"]?.string ?? "Bot")","description":"\(inst)","createdAtMs":100,"updatedAtMs":100}}
                """.utf8))
            case "/api/createAgentFromTemplate":
                return (200, [:], Data(#"{"agent":{"id":"bot-tpl","name":"SQL Helper","createdAtMs":101,"updatedAtMs":101}}"#.utf8))
            case "/local/agents/read-all":
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }

        let templates = await home.loadBotTemplates()
        #expect(templates.contains { $0.id == "general" && $0.isBuiltIn })
        #expect(templates.contains { $0.id == "tpl-custom" && !$0.isBuiltIn })

        let created = try await home.createBot(
            name: "Reviewer",
            title: "Code Review",
            description: nil,
            instructions: "Check edge cases"
        )
        #expect(created.id == "bot-new")
        let createReq = try #require(transport.recordedRequests.last { $0.url?.path == "/api/createAgent" })
        let createBody = try JSONValue.decode(createReq.httpBody ?? Data())
        #expect(createBody["instructions"]?.string == "Check edge cases")

        let fromTpl = try await home.createBotFromTemplate(templateId: "tpl-custom", name: "SQL Helper")
        #expect(fromTpl.id == "bot-tpl")

        var unreadAgent = AgentSummary(id: "bot-unread", name: "Unread", hasUnread: true, unreadCount: 3)
        unreadAgent.hasUnread = true
        home.upsertAgent(unreadAgent)
        try await home.markAllAgentsRead()
        #expect(home.agent(for: "bot-unread")?.hasUnread == false)
        #expect(home.agent(for: "bot-unread")?.unreadCount == 0)
        #expect(transport.recordedRequests.contains { $0.url?.path == "/local/agents/read-all" })
    }

    @Test("D3: KaraokeTranscriptSegmenter performs CJK-safe segmentation and maps playback progress accurately")
    func karaokeTranscriptSegmentationAndProgress() {
        let segments = KaraokeTranscriptSegmenter.segment("Hello 世界RokBot")
        #expect(segments.map(\.text) == ["Hello", "世", "界", "RokBot"])
        #expect(segments.first?.startRatio == 0.0)
        #expect(segments.last?.endRatio == 1.0)

        #expect(KaraokeTranscriptSegmenter.activeSegmentIndex(in: segments, progress: 0.0) == nil)
        #expect(KaraokeTranscriptSegmenter.activeSegmentIndex(in: segments, progress: 0.1) == 0)
        #expect(KaraokeTranscriptSegmenter.activeSegmentIndex(in: segments, progress: 0.99) == 3)
    }
}
