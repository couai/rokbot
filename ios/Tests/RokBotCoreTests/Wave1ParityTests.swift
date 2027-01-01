import Foundation
import SwiftUI
import Testing
@testable import RokBotCore

@Suite("Wave 1 Cleanroom Fidelity Contracts")
struct Wave1ParityTests {
    private func makeClient(_ transport: MockTransport) -> RokBotHTTPClient {
        RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "b", count: 32),
            transport: transport
        )
    }

    @Test("createAgentAutomation and updateAgentAutomation send nested automation object with triggerType & enabled")
    func routineNestedWireEncoding() async throws {
        let transport = MockTransport { req in
            switch req.url?.path {
            case "/api/createAgentAutomation":
                return (200, [:], Data(#"{"id":"auto-1","triggerType":"webhook"}"#.utf8))
            case "/api/updateAgentAutomation":
                return (200, [:], Data("null".utf8))
            case "/api/getAutomationWebhookCredential":
                return (200, [:], Data(#"{"url":"/hooks/auto-1","key":"sec-123","header":"Authorization: Bearer sec-123"}"#.utf8))
            case "/api/getAgentExchange":
                return (200, [:], Data(#"{"entries":[{"id":"ex-1","kind":"message","role":"assistant","content":"Ping","timestampMs":1000}]}"#.utf8))
            default:
                return (404, [:], Data())
            }
        }
        let client = makeClient(transport)

        _ = try await client.createAgentAutomation(
            id: "bot-alpha",
            name: "Deploy Hook",
            prompt: "Run deploy checks",
            cron: "0 * * * *",
            triggerType: "webhook",
            enabled: true,
            unattendedPolicy: "allow-read-only"
        )
        let createReq = try #require(transport.recordedRequests.last)
        #expect(createReq.url?.path == "/api/createAgentAutomation")
        let createBody = try JSONValue.decode(try #require(createReq.httpBody))
        #expect(createBody["id"]?.string == "bot-alpha")
        #expect(createBody["automation"]?["name"]?.string == "Deploy Hook")
        #expect(createBody["automation"]?["triggerType"]?.string == "webhook")
        #expect(createBody["automation"]?["cron"]?.string == "")
        #expect(createBody["automation"]?["prompt"]?.string == "Run deploy checks")
        #expect(createBody["automation"]?["enabled"]?.bool == true)
        #expect(createBody["automation"]?["unattendedPolicy"]?.string == "allow-read-only")

        try await client.updateAgentAutomation(
            id: "bot-alpha",
            automationId: "auto-1",
            name: "Hourly Sync",
            prompt: "Sync",
            cron: "0 * * * *",
            enabled: false,
            triggerType: "cron",
            unattendedPolicy: "skip"
        )
        let updateReq = try #require(transport.recordedRequests.last)
        #expect(updateReq.url?.path == "/api/updateAgentAutomation")
        let updateBody = try JSONValue.decode(try #require(updateReq.httpBody))
        #expect(updateBody["id"]?.string == "bot-alpha")
        #expect(updateBody["automation"]?["id"]?.string == "auto-1")
        #expect(updateBody["automation"]?["triggerType"]?.string == "cron")
        #expect(updateBody["automation"]?["cron"]?.string == "0 * * * *")
        #expect(updateBody["automation"]?["enabled"]?.bool == false)
        #expect(updateBody["automation"]?["unattendedPolicy"]?.string == "skip")

        let cred = try await client.getAutomationWebhookCredential(id: "bot-alpha", automationId: "auto-1")
        #expect(cred["key"]?.string == "sec-123")
        #expect(cred["header"]?.string == "Authorization: Bearer sec-123")

        let exchange = try await client.getAgentExchange(id: "bot-alpha", peerAgentId: "bot-beta", limit: 25)
        let exReq = try #require(transport.recordedRequests.last)
        #expect(exReq.url?.path == "/api/getAgentExchange")
        let exBody = try JSONValue.decode(try #require(exReq.httpBody))
        #expect(exBody["id"]?.string == "bot-alpha")
        #expect(exBody["peerAgentId"]?.string == "bot-beta")
        #expect(exBody["limit"]?.int == 25)
        #expect(exchange.count == 1)
    }

    @Test("TranscriptNormaliser preserves incoming fromAgent messages and NormalisedForm step/option fields")
    func transcriptFromAgentAndFormFields() {
        let incoming = TranscriptNormaliser.normalise(.object([
            "kind": "message",
            "id": "m-in",
            "role": "assistant",
            "fromAgent": "researcher",
            "content": "Found 3 docs",
            "timestampMs": 5_000,
        ]))
        #expect(incoming != nil)
        #expect(incoming?.fromAgent == "researcher")
        #expect(TranscriptNormaliser.isVisibleInChat(incoming!) == true)

        let outgoing = TranscriptNormaliser.normalise(.object([
            "kind": "send-message",
            "id": "m-out",
            "role": "assistant",
            "toAgent": "writer",
            "content": "Draft summary",
            "timestampMs": 6_000,
        ]))
        #expect(outgoing?.toAgent == "writer")
        #expect(TranscriptNormaliser.isVisibleInChat(outgoing!) == true)

        let formEntry = TranscriptNormaliser.normalise(.object([
            "kind": "form",
            "id": "f-1",
            "timestampMs": 7_000,
            "form": .object([
                "title": "Plan",
                "prompt": "Choose mode",
                "helpText": "Pick carefully",
                "multiSelect": true,
                "allowCustom": true,
                "steps": .array([
                    .object([
                        "id": "s1",
                        "prompt": "Step 1",
                        "helpText": "First choice",
                        "multiSelect": false,
                        "allowCustom": true,
                        "options": .array([
                            .object(["id": "o1", "label": "Fast", "value": "fast", "description": "Quick pass"]),
                        ]),
                    ]),
                    .object([
                        "id": "s2",
                        "prompt": "Step 2",
                        "options": .array([.string("Deep")]),
                    ]),
                ]),
            ]),
        ]))
        let form = formEntry?.form
        #expect(form?.helpText == "Pick carefully")
        #expect(form?.multiSelect == true)
        #expect(form?.allowCustom == true)
        #expect(form?.steps.count == 2)
        #expect(form?.steps.first?.helpText == "First choice")
        #expect(form?.steps.first?.allowCustom == true)
        #expect(form?.steps.first?.options.first?.description == "Quick pass")
        #expect(form?.steps.last?.options.first?.value == "Deep")
    }

    @Test("SandPalette tokens match canonical @rokbot/design-tokens and AgentSummary.isMain detects system/main bots")
    func paletteAndMainAgentDetection() throws {
        #expect(RokBotPalette.dark.userBubble == Color(rokHex: "#2563EB"))
        #expect(RokBotPalette.light.userBubble == Color(rokHex: "#141414"))
        #expect(RokBotPalette.light.blueAccent == Color(rokHex: "#2563EB"))
        #expect(RokBotPalette.light.semanticBlue == Color(rokHex: "#006CEB"))

        let sysBot = try #require(AgentSummary(json: .object([
            "id": "assistant-1", "name": "Main", "origin": "system",
        ])))
        #expect(sysBot.isMain == true)

        let flagBot = try #require(AgentSummary(json: .object([
            "id": "custom-1", "name": "Custom", "isMain": true,
        ])))
        #expect(flagBot.isMain == true)

        let regBot = try #require(AgentSummary(json: .object([
            "id": "helper-1", "name": "Helper", "origin": "user",
        ])))
        #expect(regBot.isMain == false)

        let mainIdBot = AgentSummary(id: "main", name: "Main")
        #expect(mainIdBot.isMain == true)
    }

    @Test("Sand design tokens align with canonical @rokbot/design-tokens")
    func v10VisualTokens() {
        #expect(RokBotRadius.card == 18)
        #expect(RokBotSize.circleButton == 40)
        #expect(RokBotMotion.shimmerPeriod == 1.25)
        #expect(RokBotPalette.light.glassStroke == Color(rokHex: "#14141416"))
        #expect(RokBotPalette.dark.glassStroke == Color(rokHex: "#FCFCFC26"))
        #expect(RokBotPalette.light.shadowAmbient == Color(rokHex: "#00000014"))
        #expect(RokBotPalette.dark.shadowAmbient == Color(rokHex: "#00000055"))
        #expect(RokBotPalette.light.surfaceSidebar == Color(rokHex: "#F5F5F5"))
        #expect(RokBotPalette.dark.surfaceSidebar == Color(rokHex: "#0E0E0E"))
    }

    @Test("TranscriptNormaliser preserves voiceMemo and attachment transcript/durationMs/peaks")
    func voiceMemoTranscriptModels() {
        let msg = TranscriptNormaliser.normalise(.object([
            "kind": "message",
            "id": "vm-1",
            "role": "user",
            "voiceMemo": true,
            "timestampMs": 1000,
            "attachments": .array([
                .object([
                    "kind": "audio",
                    "path": "/tmp/memo.m4a",
                    "name": "memo.m4a",
                    "mimeType": "audio/mp4",
                    "transcript": "Deploy at 5pm",
                    "durationMs": 4200,
                    "peaks": .array([.number(0.2), .number(0.8), .number(0.5)]),
                ]),
            ]),
        ]))
        #expect(msg?.voiceMemo == true)
        #expect(msg?.attachments.first?.transcript == "Deploy at 5pm")
        #expect(msg?.attachments.first?.durationMs == 4200)
        #expect(msg?.attachments.first?.peaks == [0.2, 0.8, 0.5])

        let userAtt = TranscriptNormaliser.normalise(.object([
            "kind": "user-attachment",
            "id": "vm-2",
            "voice_memo": true,
            "file_path": "/tmp/note.wav",
            "file_name": "note.wav",
            "mime_type": "audio/wav",
            "transcript": "Hello world",
            "duration_ms": 1500,
            "peaks": .array([.number(0.3), .number(0.9)]),
        ]))
        #expect(userAtt?.voiceMemo == true)
        #expect(userAtt?.attachments.first?.transcript == "Hello world")
        #expect(userAtt?.attachments.first?.durationMs == 1500)
        #expect(userAtt?.attachments.first?.peaks == [0.3, 0.9])
    }

    @Test("StreamFlushPacer adapts between 50ms..500ms using maxDutyCycle=0.5 and relaxWeight=0.25")
    func streamFlushPacerAdaptation() {
        var pacer = StreamFlushPacer(minIntervalMs: 50, maxIntervalMs: 500, maxDutyCycle: 0.5, relaxWeight: 0.25)
        #expect(pacer.currentIntervalMs == 50)

        // 150ms flush -> target 300ms (150 / 0.5)
        let raised = pacer.recordFlush(durationMs: 150)
        #expect(raised == 300)

        // 400ms flush -> clamped at 500ms
        let clamped = pacer.recordFlush(durationMs: 400)
        #expect(clamped == 500)

        // Fast 10ms flush -> target 50ms, relaxes by 0.25: 500 + 0.25*(50 - 500) = 387.5
        let relaxed = pacer.recordFlush(durationMs: 10)
        #expect(relaxed == 387.5)
    }

    @Test("HomeViewModel unifies section: prefix and custom section collapse state")
    @MainActor
    func customSectionCollapseSingleSource() async throws {
        let transport = MockTransport { req in
            if req.url?.path == "/api/setHostSettings", let body = req.httpBody {
                return (200, [:], body)
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: String(repeating: "c", count: 32), transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let suiteName = "rokbot.test.v10sec.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let vm = HomeViewModel(http: client, store: store, userDefaults: defaults)
        await vm.configure(hostId: "host-1")
        await vm.applyFreshData(
            agents: [],
            settings: HostSettings(raw: [
                "sidebarSections": .array([.object(["id": "sec-1", "name": "Work", "agentIds": .array([])])]),
                "collapsedSectionIds": .array([.string("section:sec-1")]),
            ])
        )
        #expect(vm.isSectionCollapsed("sec-1") == true)
        #expect(vm.isSectionCollapsed("section:sec-1") == true)
        #expect(vm.collapsedSectionIds == ["sec-1"])

        vm.toggleCollapsedSectionId("section:sec-1")
        #expect(vm.isSectionCollapsed("sec-1") == false)
        #expect(vm.isSectionCollapsed("section:sec-1") == false)
        #expect(vm.collapsedSectionIds.isEmpty)

        vm.toggleCollapsedSectionId("sec-1")
        #expect(vm.isSectionCollapsed("section:sec-1") == true)
        #expect(vm.isSectionCollapsed("sec-1") == true)
    }

    @Test("NotificationReadWatermark persists across store and openNotifications auto-clears")
    @MainActor
    func notificationWatermarkPersistence() async throws {
        let store = try PersistenceStore(databaseURL: nil)
        let wm = NotificationReadWatermark(watermarkMs: 123_456, readIds: ["n1", "n2"])
        try await store.saveNotificationWatermark(wm, hostId: "h1")
        let loaded = await store.loadNotificationWatermark(hostId: "h1")
        #expect(loaded == wm)

        let transport = MockTransport { req in
            if req.url?.path == "/notifications" {
                return (200, [:], Data(#"[{"id":"n1","type":"reply","agentId":"a1","title":"Done","body":"OK","createdAt":"2026-12-14T10:00:00Z"}]"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: String(repeating: "d", count: 32), transport: transport)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        await session.openNotifications()
        #expect(session.unreadNotificationIds.isEmpty)
        #expect(session.hasUnreadNotification == false)
    }
}
