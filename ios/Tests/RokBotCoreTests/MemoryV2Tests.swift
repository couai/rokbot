import Foundation
import Testing
@testable import RokBotCore

@Suite("Memory v2 Models, HTTP Client, Deep Link & Search Tests")
struct MemoryV2Tests {
    @Test("BotMemoryItem and BotMemoryDocument decode v2 fields safely")
    func decodesMemoryV2Models() {
        let docJson: JSONValue = [
            "content": "# Manual Profile",
            "activeCount": 1,
            "archivedCount": 1,
            "learnEnabled": false,
            "lastExtractedAtMs": 123456,
            "lastDreamAtMs": 789000,
            "externalProviderKind": "mem0",
            "externalProviderLabel": "Mem0",
            "budgetChars": 3000,
            "usedChars": 120,
            "usagePct": 4,
            "policy": [
                "learnEnabled": false,
                "sharedMemoryAccess": "read_only",
                "externalProviderEnabled": false,
            ],
            "entries": .array([
                [
                    "id": "m1",
                    "category": "feedback",
                    "status": "active",
                    "content": "Prefer concise answers",
                    "confidence": 0.92,
                    "pinned": true,
                    "source": "auto_extract",
                    "evidenceCount": 3,
                ],
                [
                    "id": "m2",
                    "category": "fact",
                    "status": "archived",
                    "content": "Old note",
                    "confidence": 0.7,
                    "pinned": false,
                    "source": "dream_consolidation",
                    "evidenceCount": 1,
                ],
            ]),
        ]

        let doc = BotMemoryDocument(json: docJson)
        #expect(doc.content == "# Manual Profile")
        #expect(doc.learnEnabled == false)
        #expect(doc.activeCount == 1)
        #expect(doc.archivedCount == 1)
        #expect(doc.externalProviderKind == "mem0")
        #expect(doc.externalProviderLabel == "Mem0")
        #expect(doc.budgetChars == 3000)
        #expect(doc.usedChars == 120)
        #expect(doc.policy?.sharedMemoryAccess == "read_only")
        #expect(doc.policy?.externalProviderEnabled == false)
        #expect(doc.items.count == 2)
        #expect(doc.items[0].category == "feedback")
        #expect(doc.items[0].pinned == true)
        #expect(doc.items[0].evidenceCount == 3)
        #expect(doc.items[0].confidence > 0.9)
        #expect(doc.items[1].status == "archived")
    }

    @Test("RokBotHTTPClient invokes Memory v2 endpoints correctly")
    func memoryV2HttpEndpoints() async throws {
        let transport = MockTransport { req in
            let method = req.httpMethod ?? "GET"
            let path = req.url?.path ?? ""
            if method == "GET", path == "/local/memory" {
                return (200, [:], Data(#"{"content":"Shared","entries":[],"learnEnabled":true}"#.utf8))
            }
            if method == "PUT", path == "/local/memory" {
                return (200, [:], Data(#"{"content":"Updated","entries":[]}"#.utf8))
            }
            if method == "POST", path == "/local/memory/items" {
                return (201, [:], Data(#"{"ok":true,"item":{"id":"m9","category":"preference","status":"active","content":"Dark mode","pinned":false,"confidence":1,"evidenceCount":1}}"#.utf8))
            }
            if method == "PATCH", path == "/local/memory/items/m9" {
                return (200, [:], Data(#"{"ok":true,"item":{"id":"m9","category":"preference","status":"archived","content":"Dark mode","pinned":true,"confidence":1,"evidenceCount":1}}"#.utf8))
            }
            if method == "DELETE", path == "/local/memory/items/m9" {
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            if method == "POST", path == "/local/agents/bot-1/memory/extract" {
                return (200, [:], Data(#"{"ok":true,"added":2,"superseded":1,"reinforced":0,"archived":0}"#.utf8))
            }
            if method == "PATCH", path == "/local/agents/bot-1/memory/settings" {
                return (200, [:], Data(#"{"ok":true,"learnEnabled":false}"#.utf8))
            }
            if method == "POST", path == "/local/memory/dream" {
                return (200, [:], Data(#"{"ok":true,"scannedAgents":1,"merged":1,"superseded":0,"archived":2}"#.utf8))
            }
            return (404, [:], Data("{}".utf8))
        }

        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: "tok-mem",
            transport: transport
        )

        let doc = try await client.getUserMemory()
        #expect(doc.content == "Shared")
        let saved = try await client.putUserMemory(content: "Updated")
        #expect(saved.content == "Updated")
        let created = try await client.createMemoryItem(scope: "user", category: "preference", content: "Dark mode")
        #expect(created.id == "m9")
        let updated = try await client.updateMemoryItem(id: "m9", status: "archived", pinned: true)
        #expect(updated.pinned == true)
        #expect(updated.status == "archived")
        try await client.deleteMemoryItem(id: "m9")
        let extracted = try await client.extractAgentMemoryNow(agentId: "bot-1")
        #expect(extracted.added == 2)
        #expect(extracted.superseded == 1)
        let learn = try await client.setAgentMemoryLearnEnabled(agentId: "bot-1", learnEnabled: false)
        #expect(learn == false)
        let pol = try await client.updateAgentMemoryPolicy(
            agentId: "bot-1",
            learnEnabled: false,
            sharedMemoryAccess: "read_only",
            externalProviderEnabled: false
        )
        #expect(pol.sharedMemoryAccess == "read_only")
        #expect(pol.externalProviderEnabled == false)
        let dream = try await client.runMemoryDream(agentId: "bot-1")
        #expect(dream.archived == 2)
    }

    @Test("Deep link and settings search resolve Memory for admin and member")
    func deepLinkAndSearch() {
        #expect(RokBotDeepLink.parse(URL(string: "rokbot://app/v1/settings/memory")!) == .settings(anchor: "memory", agentId: nil))
        for isAdmin in [true, false] {
            #expect(SearchScoring.rankSettings(query: "memory", isAdmin: isAdmin, isZh: false).contains { $0.id == "memory" })
            #expect(SearchScoring.rankSettings(query: "jiyi", isAdmin: isAdmin, isZh: true).contains { $0.id == "memory" })
            #expect(SearchScoring.rankSettings(query: "记忆", isAdmin: isAdmin, isZh: true).contains { $0.id == "memory" })
        }
    }
}
