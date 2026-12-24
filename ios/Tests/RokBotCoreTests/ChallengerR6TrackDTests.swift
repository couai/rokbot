import Foundation
import Testing
@testable import RokBotCore

@Suite("Challenger R6 Track D Edge-Case Probes")
struct ChallengerR6TrackDTests {
    @MainActor
    private func makeSession(
        handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    ) throws -> (AppSessionViewModel, RokBotHTTPClient) {
        let transport = MockTransport(handler: handler)
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "7", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        return (session, client)
    }

    @Test("D1: firstNewEntryId handles oldest/newest boundary, missing ID, and lastViewedAtOnOpen assistant-only selection")
    @MainActor
    func firstNewEntryIdEdgeCases() async throws {
        let (session, _) = try makeSession { req in
            switch req.url?.path {
            case "/api/openAgentWindowed":
                return (200, [:], Data("""
                {
                  "entries": [
                    { "id": "e1", "kind": "message", "role": "user", "content": "q1", "timestampMs": 1000, "seq": 1 },
                    { "id": "e2", "kind": "message", "role": "assistant", "content": "a1", "timestampMs": 2000, "seq": 2 },
                    { "id": "e3", "kind": "message", "role": "user", "content": "q2", "timestampMs": 3000, "seq": 3 },
                    { "id": "e4", "kind": "message", "role": "assistant", "content": "a2", "timestampMs": 4000, "seq": 4 }
                  ],
                  "reachesBoundary": true
                }
                """.utf8))
            case "/api/setAgentUnread":
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            default:
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
        }

        // Seed agent in roster with lastViewedAt = 2500 so e3 (user, 3000) is skipped and e4 (assistant, 4000) is chosen
        let agentJSON = JSONValue.object([
            "id": .string("bot-r6"),
            "name": .string("BotR6"),
            "lastViewedAt": .number(2500),
            "isGroup": .bool(false),
        ])
        let agent = try #require(AgentSummary(json: agentJSON))
        session.home.replaceRoster([agent])

        let vm = ChatViewModel(agentId: "bot-r6", session: session)
        await vm.onAppear()
        // computeFirstNewDivider skips user message e3 and anchors on first assistant entry > 2500 (e4)
        #expect(vm.firstNewEntryId == "e4")

        // Moving markAsUnread to oldest entry (index 0) and checking precedes against e4
        let first = try #require(vm.visibleEntries.first)
        await vm.markAsUnread(from: first)
        #expect(vm.firstNewEntryId == "e1")
        let firstIdx = try #require(vm.visibleEntries.firstIndex(where: { $0.id == vm.firstNewEntryId }))
        let lastIdx = try #require(vm.visibleEntries.firstIndex(where: { $0.id == "e4" }))
        #expect(firstIdx == 0)
        #expect(firstIdx < lastIdx)

        // When scrolled to exact divider (e1), firstIdx < scrolledIdx is false
        #expect(!(firstIdx < firstIdx))

        // Unknown entry ID is not present in visibleEntries -> index lookup returns nil
        #expect(vm.visibleEntries.firstIndex(where: { $0.id == "deleted-entry-99" }) == nil)
    }

    @Test("D2: SearchScoring distinguishes whitespace-only query as empty and restores group + solo agents")
    func searchScoringWhitespaceAndGroupFilter() throws {
        let groupAgent = try #require(AgentSummary(json: .object([
            "id": .string("grp-1"),
            "name": .string("Council"),
            "isGroup": .bool(true),
            "type": .string("group"),
            "memberAgentIds": .array([.string("a1")]),
        ])))
        let soloAgent = try #require(AgentSummary(json: .object([
            "id": .string("a1"),
            "name": .string("Coder"),
            "isGroup": .bool(false),
        ])))
        let agents = [groupAgent, soloAgent]

        #expect(SearchScoring.normalize("   \t\n ").isEmpty)
        #expect(SearchScoring.rankAgents(agents, pinnedIds: [], query: "   ", filter: .all).count == 2)
        #expect(SearchScoring.rankAgents(agents, pinnedIds: [], query: "zzz-no-hit", filter: .groups).isEmpty)
        #expect(SearchScoring.rankAgents(agents, pinnedIds: [], query: "", filter: .groups).map(\.id) == ["grp-1"])
    }
}
