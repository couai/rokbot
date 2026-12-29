import Foundation
import Testing
@testable import RokBotCore

@Suite("Transcript Normaliser & Pending Action")
struct TranscriptNormaliserTests {
    @Test("Normalises wire approval cards across all containers")
    func normalisesApprovals() {
        let now: Double = 1_765_584_000_000
        let localTool: JSONValue = [
            "kind": "send-message",
            "id": "e1",
            "seq": 10,
            "timestampMs": .number(now),
            "message": [
                "type": "local-tool-permission",
                "ask": [
                    "requestId": "req-1",
                    "toolName": "bash",
                    "title": "Your Desktop",
                    "command": "git push origin fix/list",
                    "status": "pending",
                    "expiresAtMs": .number(now + 60_000),
                ],
            ],
        ]
        let entry = TranscriptNormaliser.normalise(localTool, nowMs: now)
        #expect(entry?.kind == "approval")
        #expect(entry?.approval?.approvalType == "local-tool-permission")
        #expect(entry?.approval?.status == .pending)
        #expect(entry?.approval?.command == "git push origin fix/list")
        #expect(TranscriptNormaliser.isDeletable(entry!) == false)

        let expired: JSONValue = [
            "kind": "send-message",
            "id": "e2",
            "timestampMs": .number(now),
            "message": [
                "type": "auto-review-approval",
                "approval": [
                    "title": "Deploy",
                    "status": "pending",
                    "expiresAtMs": .number(now - 1000),
                ],
            ],
        ]
        let expEntry = TranscriptNormaliser.normalise(expired, nowMs: now)
        #expect(expEntry?.approval?.status == .expired)
    }

    @Test("Normalises legacy thinking, widget, user-form, and preserves unknown kinds")
    func normalisesThinkingFormUnknown() {
        let thinking: JSONValue = [
            "kind": "thinking",
            "id": "t1",
            "text": "Planning steps...",
            "timestampMs": 1000,
        ]
        let tEntry = TranscriptNormaliser.normalise(thinking)!
        #expect(tEntry.kind == "reasoning")
        #expect(tEntry.content == "Planning steps...")
        #expect(TranscriptNormaliser.isDeletable(tEntry) == false)

        let widget: JSONValue = [
            "kind": "send-message",
            "id": "w1",
            "timestampMs": 2000,
            "message": [
                "type": "widget",
                "widget": [
                    "prompt": "Deploy now?",
                    "options": ["Yes", "No"],
                ],
            ],
        ]
        let wEntry = TranscriptNormaliser.normalise(widget)!
        #expect(wEntry.kind == "form")
        #expect(wEntry.form?.prompt == "Deploy now?")
        #expect(wEntry.form?.options.count == 2)
        #expect(wEntry.form?.resolved == false)

        let unknown: JSONValue = [
            "kind": "future-custom-kind",
            "id": "u1",
            "timestampMs": 3000,
            "extra": "kept",
        ]
        let uEntry = TranscriptNormaliser.normalise(unknown)!
        #expect(uEntry.kind == "future-custom-kind")
        #expect(uEntry.raw["extra"]?.string == "kept")
    }

    @Test("Derives pendingAction per API_CONTRACT §6.3")
    func derivesPendingAction() {
        let base: Double = 1_000_000
        let widget = TranscriptNormaliser.normalise([
            "kind": "send-message",
            "id": "w-open",
            "timestampMs": .number(base),
            "message": ["type": "widget", "widget": ["prompt": "Choose one"]],
        ])!
        #expect(TranscriptNormaliser.derivePendingAction(from: [widget], nowMs: base + 1000)?.kind == .question)

        // Superseded by Bot message > 120s later
        let laterBot = TranscriptNormaliser.normalise([
            "kind": "send-message",
            "id": "b-later",
            "timestampMs": .number(base + 125_000),
            "message": ["type": "text", "content": "Moving on"],
        ])!
        #expect(TranscriptNormaliser.derivePendingAction(from: [widget, laterBot], nowMs: base + 126_000) == nil)

        // Settled by user turn
        let userReply = TranscriptNormaliser.normalise([
            "kind": "message",
            "id": "u-reply",
            "role": "user",
            "content": "ok",
            "timestampMs": .number(base + 5000),
        ])!
        #expect(TranscriptNormaliser.derivePendingAction(from: [widget, userReply], nowMs: base + 6000) == nil)
    }

    @Test("Deletability enforces API_CONTRACT §6.4")
    func checksDeletability() {
        let userMsg = TranscriptNormaliser.normalise(["kind": "message", "id": "m1", "role": "user", "content": "hi", "timestampMs": 1])!
        let sysMsg = TranscriptNormaliser.normalise(["kind": "message", "id": "m2", "role": "system", "content": "sys", "timestampMs": 2])!
        let toolCall = TranscriptNormaliser.normalise(["kind": "tool-call", "id": "tc1", "name": "ls", "timestampMs": 3])!
        let attach = TranscriptNormaliser.normalise(["kind": "user-attachment", "id": "a1", "file_name": "a.png", "timestampMs": 4])!

        #expect(TranscriptNormaliser.isDeletable(userMsg) == true)
        #expect(TranscriptNormaliser.isDeletable(sysMsg) == false)
        #expect(TranscriptNormaliser.isDeletable(toolCall) == false)
        #expect(TranscriptNormaliser.isDeletable(attach) == true)
    }
}

@Suite("Home Arrangement & Collapse")
struct HomeArrangementTests {
    @Test("Assigns groups in priority order and respects pins")
    func arrangesGroups() {
        let pending = AgentSummary(id: "a1", name: "Deploy", lastMessageAt: 100, pendingAction: PendingAction(kind: .approval, since: 100, entryId: "e1"))
        let running = AgentSummary(id: "a2", name: "Scraper", isRunning: true, lastMessageAt: 500)
        let unread = AgentSummary(id: "a3", name: "Report", hasUnread: true, unreadCount: 2, lastMessageAt: 300)
        let readOld = AgentSummary(id: "a4", name: "Notes", lastMessageAt: 200, lastViewedAt: 250)
        let readPinned = AgentSummary(id: "a5", name: "Travel", lastMessageAt: 100, lastViewedAt: 250)
        var hidden = AgentSummary(id: "a6", name: "Hidden", lastMessageAt: 999)
        hidden.isHiddenFromSidebar = true

        let groups = HomeArrangement.arrange(agents: [pending, running, unread, readOld, readPinned, hidden], pinnedIds: ["a5"])
        #expect(groups.map(\.key) == [.pending, .running, .unread, .read])
        #expect(groups.first(where: { $0.key == .read })?.agents.map(\.id) == ["a5", "a4"])
    }

    @Test("Default collapse collapses read section when > 20 rows")
    func defaultCollapseRule() {
        let state = SectionCollapseState()
        #expect(state.isCollapsed(.read, rowCount: 20) == false)
        #expect(state.isCollapsed(.read, rowCount: 21) == true)
        #expect(state.isCollapsed(.pending, rowCount: 50) == false)
    }

    @Test("Flat official arrangement pins first then sorts newest activity descending")
    func arrangesFlatOfficial() {
        let pending = AgentSummary(id: "a1", name: "Deploy", lastMessageAt: 100, pendingAction: PendingAction(kind: .approval, since: 100, entryId: "e1"))
        let running = AgentSummary(id: "a2", name: "Scraper", isRunning: true, lastMessageAt: 500)
        let unread = AgentSummary(id: "a3", name: "Report", hasUnread: true, unreadCount: 2, lastMessageAt: 300)
        let readPinned = AgentSummary(id: "a5", name: "Travel", lastMessageAt: 50, lastViewedAt: 250)
        var hidden = AgentSummary(id: "a6", name: "Hidden", lastMessageAt: 999)
        hidden.isHiddenFromSidebar = true

        let flat = HomeArrangement.arrangeFlat(agents: [pending, running, unread, readPinned, hidden], pinnedIds: ["a5"])
        #expect(flat.map(\.id) == ["a5", "a2", "a3", "a1"])
    }

    @Test("HomeViewModel defaults to official BOT grouping, persists in UserDefaults, and toggles official <-> lastMessage")
    @MainActor
    func persistsListArrangement() throws {
        let suiteName = "rokbot.test.arrangement.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = try PersistenceStore(databaseURL: nil)
        let http = RokBotHTTPClient()
        let vm1 = HomeViewModel(http: http, store: store, userDefaults: defaults)
        #expect(vm1.listArrangement == "official")
        #expect(vm1.isGroupedArrangement == false)

        let toggled = vm1.toggleListArrangement()
        #expect(toggled == "lastMessage")
        #expect(vm1.listArrangement == "lastMessage")
        #expect(vm1.isGroupedArrangement == true)

        let vm2 = HomeViewModel(http: http, store: store, userDefaults: defaults)
        #expect(vm2.listArrangement == "lastMessage")
        #expect(vm2.isGroupedArrangement == true)

        let toggledBack = vm2.toggleListArrangement()
        #expect(toggledBack == "official")
        #expect(vm2.isGroupedArrangement == false)
    }

    @Test("Official BOT grouping arranges Pinned, custom sidebarSections, and Other Bots cleanly")
    func arrangesOfficialSidebarSections() {
        let b1 = AgentSummary(id: "b1", name: "PinnedBot", lastMessageAt: 100)
        let b2 = AgentSummary(id: "b2", name: "WorkBot", lastMessageAt: 300)
        let b3 = AgentSummary(id: "b3", name: "OtherBot", lastMessageAt: 200)
        var hidden = AgentSummary(id: "b4", name: "HiddenBot", lastMessageAt: 999)
        hidden.isHiddenFromSidebar = true

        let sections = HomeArrangement.arrangeOfficial(
            agents: [b1, b2, b3, hidden],
            pinnedIds: ["b1"],
            sidebarSections: [
                SidebarSection(id: "work", name: "工作", agentIds: ["b2", "b1"]),
                SidebarSection(id: "empty", name: "空分组", agentIds: []),
            ]
        )

        #expect(sections.count == 4)
        #expect(sections[0].id == "pinned")
        #expect(sections[0].agents.map(\.id) == ["b1"])
        #expect(sections[1].id == "section:work")
        #expect(sections[1].title == "工作")
        #expect(sections[1].agents.map(\.id) == ["b2"]) // b1 already in pinned
        #expect(sections[2].id == "section:empty")
        #expect(sections[2].agents.isEmpty)
        #expect(sections[3].id == "other")
        #expect(sections[3].agents.map(\.id) == ["b3"])
    }

    @Test("HomeViewModel keeps pinned bots out of status groups while keeping flatAgents non-empty in lastMessage mode")
    @MainActor
    func pinnedBotsStayInPinnedStripInLastMessageMode() throws {
        let suiteName = "rokbot.test.pinned.grouped.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = try PersistenceStore(databaseURL: nil)
        let client = RokBotHTTPClient()
        let vm = HomeViewModel(http: client, store: store, userDefaults: defaults)
        vm.setListArrangement("lastMessage")
        let b1 = AgentSummary(id: "main", name: "RokBot", lastMessageAt: 200)
        vm.updateSettings(HostSettings(raw: .object([
            "pinnedAgentIds": .array([.string("main")]),
        ])))
        vm.replaceRoster([b1])

        #expect(vm.isGroupedArrangement == true)
        #expect(vm.officialSections.first?.id == "pinned")
        #expect(vm.officialSections.first?.agents.map(\.id) == ["main"])
        #expect(vm.groups.isEmpty)
        #expect(vm.flatAgents.map(\.id) == ["main"])
    }

    @Test("HomeViewModel manages sidebarSections CRUD and moveAgent via setHostSettings")
    @MainActor
    func sidebarSectionsCRUD() async throws {
        let transport = MockTransport { req in
            if req.url?.path == "/api/setHostSettings", let body = req.httpBody {
                return (200, [:], body)
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: String(repeating: "a", count: 32), transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let suiteName = "rokbot.test.sections.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let vm = HomeViewModel(http: client, store: store, userDefaults: defaults)
        vm.replaceRoster([
            AgentSummary(id: "b1", name: "Alpha"),
            AgentSummary(id: "b2", name: "Beta"),
        ])

        try await vm.createSidebarSection(name: "研发", agentIds: ["b1"])
        #expect(vm.settings.sidebarSections.count == 1)
        let secId = try #require(vm.settings.sidebarSections.first?.id)
        #expect(vm.sectionForAgent("b1")?.id == secId)

        try await vm.moveAgent("b2", toSectionId: secId)
        #expect(vm.sectionForAgent("b2")?.id == secId)

        try await vm.renameSidebarSection(id: secId, name: "工程研发")
        #expect(vm.settings.sidebarSections.first?.name == "工程研发")

        try await vm.moveAgent("b1", toSectionId: nil)
        #expect(vm.sectionForAgent("b1") == nil)

        try await vm.deleteSidebarSection(id: secId)
        #expect(vm.settings.sidebarSections.isEmpty)
    }

    @Test("AgentSummary decodes avatarDataUrl and VoiceCallEngine sendVoiceTextTurn sets userTranscript")
    @MainActor
    func avatarDataUrlAndVoiceTextTurn() {
        let agent = AgentSummary(json: [
            "id": "bot-av",
            "name": "AvatarBot",
            "avatarDataUrl": "data:image/png;base64,iVBORw0KGgo=",
            "avatarUrl": "/avatars/bot-av",
            "avatarVersion": 3,
        ])
        #expect(agent?.avatarDataUrl == "data:image/png;base64,iVBORw0KGgo=")
        #expect(agent?.avatarUrl == "/avatars/bot-av")
        #expect(agent?.avatarVersion == "3")

        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        #expect(engine.isCallActive == false)
        engine.sendVoiceTextTurn("  你好 RokBot  ")
        #expect(engine.userTranscript == "你好 RokBot")
    }

    @Test("AgentSummary decodes structured activeProgress steps and fraction")
    func decodesActiveProgress() {
        let json: JSONValue = [
            "id": "bot-dev",
            "name": "研发助手",
            "isRunning": true,
            "activeProgress": [
                "title": "正在构建与验证多端补丁",
                "currentStep": "运行回归测试",
                "done": 2,
                "total": 4,
                "steps": [
                    ["id": "s1", "title": "完成流式分句 TTS", "status": "done"],
                    ["id": "s2", "title": "运行回归测试", "status": "running", "detail": "执行 voice-services"],
                ],
            ],
        ]
        let agent = AgentSummary(json: json)!
        #expect(agent.activeProgress != nil)
        #expect(agent.activeProgress?.headline == "运行回归测试")
        #expect(agent.activeProgress?.cardTitle == "正在构建与验证多端补丁")
        #expect(agent.activeProgress?.progressFraction == 0.5)
        #expect(agent.activeProgress?.steps.count == 2)
        #expect(agent.activeProgress?.steps[0].isDone == true)
        #expect(agent.activeProgress?.steps[1].isActive == true)
    }
}

@Suite("SSE Line Parser & Backoff")
struct SSEClientTests {
    @Test("Parses CRLF, comments, multi-line data, retry and Last-Event-ID")
    func parsesSSEStream() {
        var parser = SSELineParser()
        #expect(parser.feed(line: "retry: 1500\r") == nil)
        let retryOnly = parser.feed(line: "\r")
        #expect(retryOnly?.retryMs == 1500)

        #expect(parser.feed(line: ": heartbeat") == nil)
        #expect(parser.feed(line: "id: evt-42") == nil)
        #expect(parser.feed(line: "event: notification") == nil)
        #expect(parser.feed(line: "data: {\"line\":1,") == nil)
        #expect(parser.feed(line: "data: \"ok\":true}") == nil)
        let frame = parser.feed(line: "")
        #expect(frame?.id == "evt-42")
        #expect(frame?.event == "notification")
        #expect(frame?.data == "{\"line\":1,\n\"ok\":true}")
    }

    @Test("Backoff caps at 30 seconds")
    func backoffCaps() {
        let policy = SSEBackoffPolicy(baseDelaySeconds: 1.0)
        #expect(policy.delaySeconds(forAttempt: 0, randomFraction: 1.0) == 1.0)
        #expect(policy.delaySeconds(forAttempt: 2, randomFraction: 1.0) == 4.0)
        #expect(policy.delaySeconds(forAttempt: 10, randomFraction: 1.0) == 30.0)
    }
}

@Suite("Persistence & Credentials")
struct PersistenceTests {
    @Test("Stores home snapshot, drafts, outbox and LRU 30 tails")
    func sqlitePersistence() async throws {
        let store = try PersistenceStore(databaseURL: nil)
        let hostId = "host1234"

        let oldSnap = HomeSnapshot(savedAtMs: Date().timeIntervalSince1970 * 1000 - 8 * 24 * 3600 * 1000,
                                   agents: [AgentSummary(id: "bot-1", name: "Bot 1")])
        try await store.saveHomeSnapshot(oldSnap, hostId: hostId)
        let loadedSnap = await store.loadHomeSnapshot(hostId: hostId)
        #expect(loadedSnap?.agents.count == 1)
        #expect(loadedSnap?.isStale() == true)

        // Drafts
        try await store.saveDraft(AgentDraft(text: "hello", quote: DraftQuote(entryId: "e1", excerpt: "prev")), hostId: hostId, agentId: "bot-1")
        let drafts = await store.loadAllDrafts(hostId: hostId)
        #expect(drafts["bot-1"]?.text == "hello")

        // Outbox
        try await store.saveOutbox([OutboxItem(agentId: "bot-1", clientNonce: "n1", prompt: "hi")], hostId: hostId)
        let outbox = await store.loadOutbox(hostId: hostId)
        #expect(outbox.count == 1)

        // LRU 30 chat cap
        for i in 0..<35 {
            try await store.saveTail([TranscriptEntry(id: "m-\(i)", kind: "message", role: "user", content: "hi")], hostId: hostId, agentId: "bot-\(i)")
        }
        let count = await store.tailCount(hostId: hostId)
        #expect(count == 30)

        // Purge agent removes draft + outbox + tail
        await store.purgeAgentData(hostId: hostId, agentId: "bot-1")
        #expect(await store.loadDraft(hostId: hostId, agentId: "bot-1") == nil)
        #expect(await store.loadOutbox(hostId: hostId).isEmpty)
    }

    @Test("InMemorySecretStore stores and deletes tokens")
    func secretStore() throws {
        let secrets = InMemorySecretStore()
        try secrets.saveSecret("tok-abc", forAccount: "h1")
        #expect(try secrets.loadSecret(forAccount: "h1") == "tok-abc")
        try secrets.deleteSecret(forAccount: "h1")
        #expect(try secrets.loadSecret(forAccount: "h1") == nil)
    }
}

import os

final class MockTransport: HTTPTransport, @unchecked Sendable {
    private let state = OSAllocatedUnfairLock(initialState: [URLRequest]())
    var recordedRequests: [URLRequest] { state.withLock { $0 } }
    var handler: @Sendable (URLRequest) throws -> (Int, [String: String], Data)

    init(handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)) {
        self.handler = handler
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        state.withLock { $0.append(request) }
        let (status, headers, body) = try handler(request)
        let resp = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        return (body, resp)
    }
}

@Suite("HTTP Client, Chunked Upload, Deep Links & Helpers")
struct HTTPClientTests {
    @Test("Login sends username, password and ios platform to /connect/login")
    func pairingAndAuth() async throws {
        let transport = MockTransport { req in
            if req.url?.path == "/connect/login" {
                let body = try! JSONValue.decode(req.httpBody!)
                #expect(body["username"]?.string == "alice")
                #expect(body["password"]?.string == "secret-pw")
                #expect(body["platform"]?.string == "ios")
                let json = #"{"deviceId":"d1","token":"abcdefghijklmnopqrstuvwxyz123456","gatewayUrl":"http://127.0.0.1:18990"}"#
                return (201, [:], Data(json.utf8))
            }
            return (200, ["X-RokBot-Route": "direct"], Data(#"{"ok":true,"initialized":true}"#.utf8))
        }
        let client = RokBotHTTPClient(transport: transport)
        let url = URL(string: "http://127.0.0.1:18990")!

        let health = try await client.checkHealth(hostURL: url)
        #expect(health.ok == true)
        #expect(health.route == "direct")

        let req = PairRequest(deviceName: "iPhone", clientDeviceId: "install-1", username: " alice ", password: "secret-pw")
        #expect(req.username == "alice")
        #expect(req.password == "secret-pw")
        #expect(req.platform == "ios")

        let resp = try await client.login(hostURL: url, request: req)
        #expect(resp.deviceId == "d1")
    }

    @Test("Login falls back to /connect/pair when /connect/login returns 404 and handles omitted gatewayUrl")
    func loginFallsBackToConnectPairOn404() async throws {
        let transport = MockTransport { req in
            switch req.url?.path {
            case "/connect/login":
                return (404, [:], Data(#"{"error":"页面不存在"}"#.utf8))
            case "/connect/pair":
                let body = try! JSONValue.decode(req.httpBody!)
                #expect(body["username"]?.string == "alice")
                #expect(body["password"]?.string == "secret-pw")
                #expect(body["platform"]?.string == "ios")
                let json = #"{"deviceId":"legacy-d1","token":"abcdefghijklmnopqrstuvwxyz123456"}"#
                return (201, [:], Data(json.utf8))
            default:
                return (404, [:], Data())
            }
        }
        let client = RokBotHTTPClient(transport: transport)
        let url = URL(string: "https://legacy.example.com")!
        let req = PairRequest(deviceName: "iPhone", clientDeviceId: "install-1", username: "alice", password: "secret-pw")

        let resp = try await client.login(hostURL: url, request: req)
        #expect(resp.deviceId == "legacy-d1")
        #expect(resp.gatewayUrl == "")
        #expect(transport.recordedRequests.map { $0.url?.path } == ["/connect/login", "/connect/pair"])
    }

    @Test("Login does not fall back to /connect/pair on 401 unauthorized")
    func loginDoesNotFallbackOn401() async throws {
        let transport = MockTransport { req in
            return (401, [:], Data(#"{"error":"用户名或密码不正确"}"#.utf8))
        }
        let client = RokBotHTTPClient(transport: transport)
        let url = URL(string: "https://legacy.example.com")!
        let req = PairRequest(deviceName: "iPhone", clientDeviceId: "install-1", username: "alice", password: "wrong")

        do {
            _ = try await client.login(hostURL: url, request: req)
            Issue.record("Expected unauthorized error")
        } catch let err as RokBotError {
            #expect(err.isUnauthorized)
        }
        #expect(transport.recordedRequests.map { $0.url?.path } == ["/connect/login"])
    }

    @Test("resolveCanonicalOrigin guards against missing, loopback, and HTTPS downgrade gatewayUrl")
    func resolveCanonicalOriginGuards() {
        let httpsEntered = URL(string: "https://host.example.com/")!
        let lanEntered = URL(string: "http://192.168.1.10:8000/")!
        let localEntered = URL(string: "http://127.0.0.1:18990")!

        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: httpsEntered, reportedGatewayURL: "").absoluteString == "https://host.example.com")
        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: httpsEntered, reportedGatewayURL: "http://127.0.0.1:8000").absoluteString == "https://host.example.com")
        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: lanEntered, reportedGatewayURL: "http://127.0.0.1:8000").absoluteString == "http://192.168.1.10:8000")
        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: httpsEntered, reportedGatewayURL: "http://host.example.com").absoluteString == "https://host.example.com")
        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: httpsEntered, reportedGatewayURL: "https://host.example.com/").absoluteString == "https://host.example.com")
        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: localEntered, reportedGatewayURL: "http://127.0.0.1:18990/").absoluteString == "http://127.0.0.1:18990")

        let httpFrpEntered = URL(string: "http://frp.example.com:18990/")!
        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: httpFrpEntered, reportedGatewayURL: "http://192.168.1.5:18990").absoluteString == "http://frp.example.com:18990")
        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: httpsEntered, reportedGatewayURL: "http://192.168.1.5:18990").absoluteString == "https://host.example.com")
        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: httpsEntered, reportedGatewayURL: "https://10.0.0.5:18990").absoluteString == "https://host.example.com")
        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: httpsEntered, reportedGatewayURL: "http://rokbot:18990").absoluteString == "https://host.example.com")
        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: lanEntered, reportedGatewayURL: "http://172.17.0.2:18990").absoluteString == "http://192.168.1.10:8000")
        #expect(AppSessionViewModel.resolveCanonicalOrigin(enteredURL: httpFrpEntered, reportedGatewayURL: "https://frp.example.com/").absoluteString == "https://frp.example.com")
    }

    @Test("sendPrompt checks promptAcceptanceStatus on transient failure and resolveApproval dispatches properly")
    func sendIdempotencyAndApprovals() async throws {
        let transport = MockTransport { req in
            switch req.url?.path {
            case "/api/sendPrompt":
                return (503, [:], Data(#"{"error":"busy"}"#.utf8))
            case "/api/promptAcceptanceStatus":
                return (200, [:], Data(#"{"accepted":true}"#.utf8))
            case "/api/resolveLocalToolPermission":
                return (200, [:], Data("null".utf8))
            default:
                return (404, [:], Data())
            }
        }
        let client = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: String(repeating: "a", count: 32), transport: transport)
        let accepted = try await client.sendPrompt(agentId: "bot-1", clientNonce: "nonce-1", prompt: "hello")
        #expect(accepted == true)

        try await client.resolveApproval(agentId: "bot-1", entryId: "e1", approvalType: "local-tool-permission", decision: "allow")
        let lastReq = transport.recordedRequests.last!
        #expect(lastReq.url?.path == "/api/resolveLocalToolPermission")
    }

    @Test("Chunked upload splits payload and returns committedPath")
    func chunkedUpload() async throws {
        let transport = MockTransport { req in
            let body = try! JSONValue.decode(req.httpBody!)
            let offset = body["offset"]?.int ?? 0
            let total = body["totalSize"]?.int ?? 0
            let b64 = body["bytesBase64"]?.string ?? ""
            let len = Data(base64Encoded: b64)?.count ?? 0
            if offset + len >= total {
                return (200, [:], Data(#"{"committedPath":"/data/runtime/host-data/agents/a1/attachments/test.bin"}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: String(repeating: "a", count: 32), transport: transport)
        let payload = Data(repeating: 0x41, count: 3000)
        let path = try await client.uploadAttachmentChunked(agentId: "a1", filename: "../bad/name.bin", data: payload, chunkSize: 1024)
        #expect(path.contains("/attachments/test.bin"))
        #expect(transport.recordedRequests.count == 3)
    }

    @Test("Parses deep links and avatar initials")
    func deepLinksAndInitials() {
        #expect(RokBotDeepLink.parse(URL(string: "rokbot-local://agent/bot-7")!) == .agent(id: "bot-7"))
        #expect(RokBotDeepLink.parse(URL(string: "rokbot://app/v1/settings?id=usage-breakdown")!) == .settings(anchor: "usage", agentId: nil))
        #expect(RokBotDeepLink.parse(URL(string: "rokbot-local://settings/bot-computer")!) == .settings(anchor: "computers", agentId: nil))
        #expect(RokBotDeepLink.parse(URL(string: "rokbot-local://settings/cua-driver")!) == .settings(anchor: "computers", agentId: nil))
        #expect(RokBotDeepLink.parse(URL(string: "rokbot-local://connectors")!) == .connectors)
        #expect(RokBotDeepLink.parse(URL(string: "rokbot-local://avatar-style?agentId=bot-1")!) == .avatarStyle(agentId: "bot-1"))
        // Unsupported/legacy schemes must be rejected in cleanroom build
        #expect(RokBotDeepLink.parse(URL(string: "legacyapp://app/v1/settings?id=usage")!) == nil)
        #expect(RokBotDeepLink.parse(URL(string: "sand://app/v1/settings?id=bot-computer")!) == nil)

        #expect(Hashing.avatarInitials(for: "部署助手") == "部")
        #expect(Hashing.avatarInitials(for: "Code Review") == "CR")
        #expect(Hashing.avatarInitials(for: "Alice") == "AL")
    }

    @Test("Parses rokbot-local://connect deep links with URLComponents")
    func connectUriParser() {
        let valid = URL(string: "rokbot-local://connect?url=http%3A%2F%2F127.0.0.1%3A18990&username=admin&password=pw123&auto=1&tab=connectors&theme=dark")!
        let parsed = RokBotDeepLink.parseConnectUri(valid)
        #expect(parsed != nil)
        #expect(parsed?.url == "http://127.0.0.1:18990")
        #expect(parsed?.username == "admin")
        #expect(parsed?.password == "pw123")
        #expect(parsed?.auto == true)
        #expect(parsed?.tab == "connectors")
        #expect(parsed?.theme == .dark)

        #expect(RokBotDeepLink.parse(valid) == .connect(parsed!))

        let lightChat = URL(string: "rokbot://connect?url=https%3A%2F%2Fhost.example.com&token=secret123&auto=0&tab=chat&agentId=bot-2&theme=light")!
        let p2 = RokBotDeepLink.parseConnectUri(lightChat)
        #expect(p2?.token == "secret123")
        #expect(p2?.auto == false)
        #expect(p2?.tab == "chat")
        #expect(p2?.agentId == "bot-2")
        #expect(p2?.theme == .light)

        // Allow tab/theme-only rokbot-local://connect deep links when url= is omitted
        let tabOnly = RokBotDeepLink.parseConnectUri(URL(string: "rokbot-local://connect?tab=connectors&theme=dark")!)
        #expect(tabOnly != nil)
        #expect(tabOnly?.url == nil)
        #expect(tabOnly?.tab == "connectors")
        #expect(tabOnly?.theme == .dark)

        // Missing url without tab/theme or invalid target url must return nil
        #expect(RokBotDeepLink.parseConnectUri(URL(string: "rokbot-local://connect?username=admin")!) == nil)
        #expect(RokBotDeepLink.parseConnectUri(URL(string: "rokbot-local://connect?url=javascript:alert(1)")!) == nil)
        #expect(RokBotDeepLink.parseConnectUri(URL(string: "https://example.com/connect?url=http://localhost")!) == nil)
    }
}

@Suite("Living Brand & Fluid Orb Default")
struct LivingBrandTests {
    @Test("Fluid Orb (orb) is #1 default style and Grok Bot style (official) is included")
    func fluidOrbIsDefault() {
        #expect(BotAvatarStyle.defaultStyle == .orb)
        #expect(RokBotAvatarStyles.defaultStyle == .orb)
        #expect(RokBotAvatarStyles.all == [.orb, .chassis, .antenna, .visor, .pixel, .official])
        #expect(RokBotAvatarStyles.all.first == .orb)
        #expect(BotAvatarStyle.orb.isDefault == true)
        #expect(BotAvatarStyle.from(id: nil) == .orb)
        #expect(BotAvatarStyle.from(id: "unknown-legacy") == .orb)
        #expect(BotAvatarStyle.from(id: "visor") == .visor)
        #expect(BotAvatarStyle.from(id: "official") == .official)
        #expect(BotAvatarStyle.official.nameZh == "Grok Bot 样式")
        #expect(!BotAvatarStyle.official.nameZh.contains("官方"))

        let minimalAgent = AgentSummary(json: ["id": "bot-1", "name": "Helper"])!
        #expect(minimalAgent.avatarStyle == .orb)
        #expect(minimalAgent.explicitAvatarStyle == nil)

        let customAgent = AgentSummary(json: ["id": "bot-2", "name": "Coder", "avatarStyle": "pixel"])!
        #expect(customAgent.avatarStyle == .pixel)
        #expect(customAgent.explicitAvatarStyle == .pixel)
    }
}

@Suite("Markdown Block Parser")
struct MarkdownBlockParserTests {
    @Test("Separates prose, elevated GFM tables, lists, and streaming unclosed code fences")
    func parsesBlocksCleanly() {
        let md = """
        # Release Report

        Everything is **ready** for deployment.

        | Service | Status | Latency |
        | :--- | :---: | ---: |
        | Host | Ready | 12ms |
        | CUA | Active | 4ms |

        - Verified *Markdown* prose
        - Checked `cua-driver`

        1. Build core
        2. Run tests

        > Note: Zero clipping.

        ```swift
        let state = "streaming"
        print(state)
        """

        let blocks = MarkdownBlockParser.parse(md)
        #expect(blocks.count == 7)

        if case .heading(_, let level, let hText) = blocks[0] {
            #expect(level == 1)
            #expect(hText == "Release Report")
        } else {
            Issue.record("Expected heading at index 0")
        }

        if case .paragraph(_, let pText) = blocks[1] {
            #expect(pText == "Everything is **ready** for deployment.")
        } else {
            Issue.record("Expected paragraph at index 1")
        }

        if case .table(_, let headers, let alignments, let rows) = blocks[2] {
            #expect(headers == ["Service", "Status", "Latency"])
            #expect(alignments == [.leading, .center, .trailing])
            #expect(rows.count == 2)
            #expect(rows[0] == ["Host", "Ready", "12ms"])
        } else {
            Issue.record("Expected table at index 2")
        }

        if case .bulletList(_, let bullets) = blocks[3] {
            #expect(bullets.count == 2)
        } else {
            Issue.record("Expected bulletList at index 3")
        }

        if case .orderedList(_, let ordered) = blocks[4] {
            #expect(ordered.count == 2)
            #expect(ordered[1].number == 2)
        } else {
            Issue.record("Expected orderedList at index 4")
        }

        if case .quote(_, let qText) = blocks[5] {
            #expect(qText == "Note: Zero clipping.")
        } else {
            Issue.record("Expected quote at index 5")
        }

        if case .code(_, let lang, let code, let isUnclosed) = blocks[6] {
            #expect(lang == "swift")
            #expect(isUnclosed == true)
            #expect(code.contains("print(state)"))
        } else {
            Issue.record("Expected streaming unclosed code block at index 6")
        }
    }
}

@Suite("Connectors & Desktop CUA Models")
struct ConnectorsAndCuaModelTests {
    @Test("Decodes InstalledConnector, BotToolPermissions, CUA status, and built-in catalog")
    @MainActor
    func connectorsAndCuaModels() {
        let connJson: JSONValue = [
            "id": "conn-github",
            "catalogId": "github",
            "name": "GitHub",
            "kind": "oauth",
            "category": "dev",
            "enabled": true,
            "status": "connected",
            "accounts": [
                ["id": "acc-1", "label": "work@rokbot.dev", "status": "active", "isDefault": true]
            ],
            "tools": [
                ["name": "github_list_prs", "description": "List PRs", "readOnlyHint": true, "enabled": true]
            ]
        ]
        let conn = InstalledConnector(json: connJson)!
        #expect(conn.id == "conn-github")
        #expect(conn.category == .dev)
        #expect(conn.accounts.first?.displayLabel == "work@rokbot.dev")
        #expect(conn.tools.first?.name == "github_list_prs")

        let permsJson: JSONValue = [
            "agentId": "bot-1",
            "defaultLevel": "ask",
            "tools": ["cua_screenshot": "allow", "cua_click": "ask"],
            "connectors": ["conn-github": "deny"]
        ]
        let perms = BotToolPermissions(json: permsJson, fallbackAgentId: "bot-1")
        #expect(perms.defaultLevel == .ask)
        #expect(perms.tools["cua_screenshot"] == .allow)
        #expect(perms.connectors["conn-github"] == .deny)

        let cuaJson: JSONValue = [
            "available": true,
            "running": true,
            "platform": "darwin",
            "machineId": "mac-1",
            "capabilities": ["cua", "screen", "input"]
        ]
        let cua = CuaDriverStatus(json: cuaJson)
        #expect(cua.available == true)
        #expect(cua.running == true)
        #expect(cua.capabilities.contains("cua"))

        let comp = RegisteredDesktopComputer(json: [
            "id": "box-1",
            "label": "MacBook Pro",
            "platform": "darwin",
            "connected": true,
            "cuaEnabled": true,
            "permissions": ["accessibility": "granted", "screenRecording": "granted"]
        ])!
        #expect(comp.cuaReady == true)
        #expect(comp.permissions?.accessibility == "granted")

        let localPresets = ConnectorsViewModel.defaultCatalog.filter { $0.category == .local }
        let appItems = ConnectorsViewModel.defaultCatalog.filter { $0.category != .local }
        #expect(localPresets.count == 4)
        #expect(appItems.count >= 18)
        for cat in ConnectorCategory.filterTabs {
            #expect(appItems.contains(where: { $0.category == cat }))
        }
    }
}

@Suite("iOS Chat Redesign & Parity Helpers")
struct ChatRedesignParityTests {
    @Test("MarkdownBlockParser.segmentBlocks preserves prose -> table -> prose ordering")
    func tableOrderingSegmentation() {
        let md = """
        Intro paragraph before table.

        | Name | Role |
        | --- | --- |
        | Ada | Lead |

        Closing paragraph after table.
        """
        let segments = MarkdownBlockParser.segmentBlocks(from: md)
        #expect(segments.count == 3)
        if case .prose(_, let head) = segments[0] {
            #expect(head.count == 1)
        } else {
            Issue.record("Expected leading prose segment")
        }
        if case .table(_, let headers, _, let rows) = segments[1] {
            #expect(headers == ["Name", "Role"])
            #expect(rows == [["Ada", "Lead"]])
        } else {
            Issue.record("Expected middle table segment")
        }
        if case .prose(_, let tail) = segments[2] {
            #expect(tail.count == 1)
        } else {
            Issue.record("Expected trailing prose segment")
        }
    }

    @Test("MarkdownBlockParser parses nested lists")
    func nestedListParsing() {
        let md = """
        - Parent
          - Child A
            - Grandchild
        - Second
        """
        let blocks = MarkdownBlockParser.parse(md)
        #expect(blocks.count == 1)
        if case .nestedList(_, let items) = blocks[0] {
            #expect(items.count == 4)
            #expect(items[0].indentLevel == 0)
            #expect(items[1].indentLevel == 1)
            #expect(items[2].indentLevel == 2)
            #expect(items[3].indentLevel == 0)
        } else {
            Issue.record("Expected nestedList block")
        }
    }

    @Test("CleanroomSyntaxTokenizer keeps URL strings out of comment styling")
    func singlePassSyntaxTokenizer() {
        let code = "let url = \"https://rokbot.dev/docs\" // trailing comment"
        let tokens = CleanroomSyntaxTokenizer.tokenize(code: code, lang: "swift")
        let stringTokens = tokens.filter { $0.kind == .string }
        let commentTokens = tokens.filter { $0.kind == .comment }
        #expect(stringTokens.map(\.text) == ["\"https://rokbot.dev/docs\""])
        #expect(commentTokens.map(\.text) == ["// trailing comment"])
    }

    @Test("InlineMathParser splits math spans while ignoring currency amounts")
    func inlineMathSplitting() {
        let mathSegments = InlineMathParser.splitSegments("Energy is $E = mc^2$ here.")
        #expect(mathSegments.contains(where: { $0.isMath && $0.text == "E = mc^2" }))

        let currencySegments = InlineMathParser.splitSegments("Costs $10 and $20 today.")
        #expect(currencySegments.allSatisfy { !$0.isMath })

        let envVarSegments = InlineMathParser.splitSegments(
            "用户刚说新增了 $MIMO_TOKEN。Vault元数据确认secret名称mimo、envVarName $MIMO_TOKEN、global。适配层用 $MIMO_API_KEY 读取，需在服务配置映射 $MIMO_API_TOKEN"
        )
        #expect(envVarSegments.allSatisfy { !$0.isMath })
    }

    @Test("ProseMirrorRichTextParser converts doc JSON to Markdown")
    func proseMirrorConversion() {
        let raw = """
        {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hi "},{"type":"mention","attrs":{"label":"Alex"}},{"type":"text","text":" see "},{"type":"text","text":"docs","marks":[{"type":"link","attrs":{"href":"https://rokbot.dev"}}]}]}]}
        """
        let md = ProseMirrorRichTextParser.parseIfJSON(raw)
        #expect(md == "Hi @Alex see [docs](https://rokbot.dev)")
    }

    @Test("BotMentionBoundaryHelper enforces email-safe boundaries and caret query")
    func mentionBoundaryAndCaret() {
        #expect(BotMentionBoundaryHelper.activeMentionQuery(in: "alice@example.com", caretUTF16Offset: 17) == nil)
        let match = BotMentionBoundaryHelper.activeMentionQuery(in: "Hello @al world", caretUTF16Offset: 9)
        #expect(match?.query == "al")
        #expect(match?.replacementRangeUTF16 == NSRange(location: 6, length: 3))
    }

    @Test("ActiveThinkingFormatter hides < 60s and formats >= 60s")
    func activeThinkingElapsed() {
        #expect(ActiveThinkingFormatter.formatElapsed(0) == nil)
        #expect(ActiveThinkingFormatter.formatElapsed(59) == nil)
        #expect(ActiveThinkingFormatter.formatElapsed(60) == "1m")
        #expect(ActiveThinkingFormatter.formatElapsed(3900) == "1h 5m")
    }

    @Test("ImageSizing & LightboxPanMath compute exact bounds")
    func imageSizingAndPanClamp() {
        let unknown = ImageSizing.boxSize(width: nil, height: nil, isPad: false)
        #expect(unknown == CGSize(width: 200, height: 140))

        let wide = ImageSizing.boxSize(width: 2000, height: 100, isPad: false)
        #expect(wide.width == 260)
        #expect(wide.height >= 85 && wide.height <= 90)

        let clamped = LightboxPanMath.clampOffset(
            CGSize(width: 500, height: -500),
            imageDisplaySize: CGSize(width: 300, height: 400),
            pageSize: CGSize(width: 390, height: 844),
            scale: 2.0
        )
        #expect(clamped.width == 105)
        #expect(clamped.height == 0)
    }

    @Test("TranscriptNormaliser decodes routine-suggestion and credential-request approval")
    func routineAndCredentialNormalisation() {
        let routineJson: JSONValue = [
            "id": "r-1",
            "kind": "routine-suggestion",
            "timestampMs": 1700000000000.0,
            "suggestion": [
                "id": "sug-1",
                "name": "Morning Digest",
                "cron": "0 8 * * *",
                "prompt": "Summarize overnight updates",
                "accepted": false,
                "dismissed": false
            ]
        ]
        let routineEntry = TranscriptNormaliser.normalise(routineJson)
        #expect(routineEntry?.kind == "routine-suggestion")
        #expect(routineEntry?.routineSuggestion?.name == "Morning Digest")
        #expect(routineEntry?.routineSuggestion?.cron == "0 8 * * *")

        let credJson: JSONValue = [
            "id": "ap-1",
            "kind": "approval",
            "timestampMs": 1700000000000.0,
            "approvalType": "credential-request",
            "title": "Provide API Key",
            "status": "pending"
        ]
        let credEntry = TranscriptNormaliser.normalise(credJson)
        #expect(credEntry?.approval?.approvalType == "credential-request")
        #expect(credEntry?.approval?.status == .pending)
    }
}
