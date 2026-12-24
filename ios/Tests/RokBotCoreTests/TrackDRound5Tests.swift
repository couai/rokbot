import Foundation
import Testing
@testable import RokBotCore

private final class R5Box<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Value

    init(_ value: Value) {
        self._value = value
    }

    func get() -> Value {
        lock.lock()
        defer { lock.unlock() }
        return _value
    }

    func set(_ value: Value) {
        lock.lock()
        defer { lock.unlock() }
        _value = value
    }
}

@Suite("Round 5 Track D OAuth Refresh, Form Validation & Lightbox Counter Tests")
struct TrackDRound5Tests {
    @MainActor
    private func makeSession(
        handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    ) throws -> (AppSessionViewModel, RokBotHTTPClient, MockTransport) {
        let transport = MockTransport(handler: handler)
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "5", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        return (session, client, transport)
    }

    private func summaryJSON(oauthStatus: String) -> Data {
        Data("""
        {
          "ok": true,
          "canEditDefaultRoute": true,
          "defaultRoute": {
            "profileId": "prof-oauth",
            "effort": "medium",
            "fallbacks": []
          },
          "profiles": [
            {
              "id": "prof-oauth",
              "name": "GPT-5 OAuth",
              "providerId": "openai-codex",
              "providerName": "OpenAI Codex",
              "model": "gpt-5-codex",
              "authType": "oauth",
              "accountLabel": "team@example.com",
              "oauthStatus": "\(oauthStatus)",
              "supportedEfforts": ["default", "medium", "high"]
            }
          ]
        }
        """.utf8)
    }

    @Test("D2: HTTP client refreshModelOAuth posts to /local/model/oauth/refresh and surfaces errors")
    @MainActor
    func httpClientRefreshModelOAuth() async throws {
        let capturedBodies = R5Box<[String: Any]>([:])
        let shouldFail = R5Box(false)
        let (_, client, transport) = try makeSession { req in
            if req.httpMethod == "POST", req.url?.path == "/local/model/oauth/refresh" {
                if let body = req.httpBody,
                   let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
                    capturedBodies.set(obj)
                }
                if shouldFail.get() {
                    return (502, [:], Data(#"{"error":"refresh_token rejected"}"#.utf8))
                }
                return (200, [:], Data(#"{"ok":true,"status":"connected"}"#.utf8))
            }
            return (404, [:], Data())
        }

        let okRes = try await client.refreshModelOAuth(profileId: "prof-oauth", providerId: "openai-codex")
        #expect(okRes["ok"]?.bool == true)
        #expect(okRes["status"]?.text == "connected")

        let req = transport.recordedRequests.first { $0.url?.path == "/local/model/oauth/refresh" }
        #expect(req?.httpMethod == "POST")
        let body = capturedBodies.get()
        #expect(body["profileId"] as? String == "prof-oauth")
        #expect(body["providerId"] as? String == "openai-codex")

        shouldFail.set(true)
        await #expect(throws: Error.self) {
            _ = try await client.refreshModelOAuth(profileId: "prof-oauth")
        }
    }

    @Test("D2: SettingsViewModel refreshModelOAuth reloads model summary from expired to connected")
    @MainActor
    func settingsViewModelRefreshOAuthReloadsSummary() async throws {
        let refreshed = R5Box(false)
        let (session, _, _) = try makeSession { req in
            switch (req.httpMethod, req.url?.path) {
            case ("GET", "/local/model/summary"):
                return (200, [:], self.summaryJSON(oauthStatus: refreshed.get() ? "connected" : "expired"))
            case ("GET", "/local/model/config"):
                return (200, [:], Data(#"{"ok":true,"canConfigureModel":true,"config":{}}"#.utf8))
            case ("POST", "/local/model/oauth/refresh"):
                refreshed.set(true)
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            default:
                return (404, [:], Data())
            }
        }

        let settingsVM = SettingsViewModel(session: session)
        try await settingsVM.loadModels()
        #expect(settingsVM.modelSummary?.profile(for: "prof-oauth")?.isOAuthExpiredOrError == true)

        _ = try await settingsVM.refreshModelOAuth(profileId: "prof-oauth", providerId: "openai-codex")
        #expect(settingsVM.refreshingOAuthProfileIds.isEmpty)
        #expect(settingsVM.modelSummary?.profile(for: "prof-oauth")?.isOAuthExpiredOrError == false)
        #expect(settingsVM.modelSummary?.profile(for: "prof-oauth")?.oauthStatus == "connected")
    }

    @Test("D2: ChatViewModel refreshModelOAuth updates summary and sets feedback notice")
    @MainActor
    func chatViewModelRefreshOAuthFeedback() async throws {
        let refreshed = R5Box(false)
        let failRefresh = R5Box(false)
        let (session, _, _) = try makeSession { req in
            switch (req.httpMethod, req.url?.path) {
            case ("GET", "/local/model/summary"):
                return (200, [:], self.summaryJSON(oauthStatus: refreshed.get() ? "connected" : "expired"))
            case ("POST", "/local/model/oauth/refresh"):
                if failRefresh.get() {
                    return (403, [:], Data(#"{"error":"Admin required"}"#.utf8))
                }
                refreshed.set(true)
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            default:
                return (404, [:], Data())
            }
        }

        await session.loadModelSummary()
        let chatVM = ChatViewModel(agentId: "main", session: session)
        #expect(chatVM.effectiveModelProfile?.isOAuthExpiredOrError == true)

        _ = try await chatVM.refreshModelOAuth(profileId: "prof-oauth", providerId: "openai-codex")
        #expect(chatVM.refreshingOAuthProfileIds.isEmpty)
        #expect(chatVM.modelSwitchBusy == false)
        #expect(chatVM.effectiveModelProfile?.isOAuthExpiredOrError == false)
        #expect(chatVM.modelSwitchNotice?.isError == false)
        #expect(chatVM.modelSwitchNotice?.message.contains("GPT-5 OAuth") == true)

        failRefresh.set(true)
        await #expect(throws: Error.self) {
            _ = try await chatVM.refreshModelOAuth(profileId: "prof-oauth")
        }
        #expect(chatVM.refreshingOAuthProfileIds.isEmpty)
        #expect(chatVM.modelSwitchBusy == false)
        #expect(chatVM.modelSwitchNotice?.isError == true)
    }

    @Test("D3: InteractiveFormCard validation helpers flag missing required fields and empty widget answers")
    @MainActor
    func formAndWidgetValidationHelpers() {
        let fields = [
            FormFieldDescriptor(id: "name", label: "Project Name", type: "text", options: [], required: true),
            FormFieldDescriptor(id: "notify", label: "Notify", type: "boolean", options: [], required: true),
            FormFieldDescriptor(id: "notes", label: "Notes", type: "textarea", options: [], required: false),
        ]

        let missingSingle = ChatViewModel.validateRequiredFormFields(fields, values: ["name": "   "])
        #expect(missingSingle != nil)
        #expect(missingSingle?.contains("Project Name") == true)

        let complete = ChatViewModel.validateRequiredFormFields(fields, values: ["name": "RokBot"])
        #expect(complete == nil)

        let multiRequired = [
            FormFieldDescriptor(id: "a", label: "First", type: "text", options: [], required: true),
            FormFieldDescriptor(id: "b", label: "Second", type: "text", options: [], required: true),
        ]
        let missingMulti = ChatViewModel.validateRequiredFormFields(multiRequired, values: [:])
        #expect(missingMulti != nil)
        #expect(missingMulti?.contains("2") == true)

        #expect(ChatViewModel.validateWidgetAnswers(selectedValues: [], customInput: "  \n ") != nil)
        #expect(ChatViewModel.validateWidgetAnswers(selectedValues: ["Option A"], customInput: "") == nil)
        #expect(ChatViewModel.validateWidgetAnswers(selectedValues: [], customInput: "Custom answer") == nil)
    }

    @Test("D3: Lightbox counter label only appears when multiple items exist and formats 1-based index")
    @MainActor
    func lightboxCounterLabelFormatting() {
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: 0, totalCount: 0) == nil)
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: 0, totalCount: 1) == nil)
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: 0, totalCount: 4) == "1 / 4")
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: 2, totalCount: 4) == "3 / 4")
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: 9, totalCount: 4) == "4 / 4")
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: -2, totalCount: 4) == "1 / 4")
    }
}
