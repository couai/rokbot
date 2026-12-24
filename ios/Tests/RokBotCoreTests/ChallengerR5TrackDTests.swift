import Foundation
import Testing
@testable import RokBotCore

private final class R5ChallengeBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Value
    init(_ value: Value) { self._value = value }
    func get() -> Value { lock.lock(); defer { lock.unlock() }; return _value }
    func set(_ value: Value) { lock.lock(); defer { lock.unlock() }; _value = value }
}

@Suite("Challenger R5 Probes (Track D)")
struct ChallengerR5TrackDTests {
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

    private func summaryData(oauthStatus: String) -> Data {
        Data("""
        {
          "ok": true,
          "canEditDefaultRoute": true,
          "defaultRoute": { "profileId": "prof-oauth", "effort": "default", "fallbacks": [] },
          "profiles": [
            {
              "id": "prof-oauth",
              "name": "OAuth Probe",
              "providerId": "openai-codex",
              "providerName": "OpenAI",
              "model": "gpt-5.4",
              "authType": "oauth",
              "oauthStatus": "\(oauthStatus)",
              "supportedEfforts": ["default", "high"]
            }
          ]
        }
        """.utf8)
    }

    @Test("D2: SettingsViewModel & ChatViewModel clear refreshing state and preserve error surface on refreshModelOAuth failure")
    @MainActor
    func oauthRefreshFailureAndSuccessStateTransitions() async throws {
        let shouldFail = R5ChallengeBox(true)
        let (session, _) = try makeSession { req in
            switch (req.httpMethod, req.url?.path) {
            case ("GET", "/local/model/summary"):
                return (200, [:], self.summaryData(oauthStatus: shouldFail.get() ? "expired" : "connected"))
            case ("GET", "/local/model/config"):
                return (200, [:], Data(#"{"ok":true,"canConfigureModel":true,"config":{}}"#.utf8))
            case ("POST", "/local/model/oauth/refresh"):
                if shouldFail.get() {
                    return (502, [:], Data(#"{"error":"Upstream token revoked"}"#.utf8))
                }
                return (200, [:], Data(#"{"ok":true,"status":"connected"}"#.utf8))
            default:
                return (404, [:], Data())
            }
        }

        let settingsVM = SettingsViewModel(session: session)
        try await settingsVM.loadModels()
        await #expect(throws: Error.self) {
            _ = try await settingsVM.refreshModelOAuth(profileId: "prof-oauth")
        }
        #expect(settingsVM.refreshingOAuthProfileIds.isEmpty)

        let chatVM = ChatViewModel(agentId: "main", session: session)
        await #expect(throws: Error.self) {
            _ = try await chatVM.refreshModelOAuth(profileId: "prof-oauth")
        }
        #expect(chatVM.refreshingOAuthProfileIds.isEmpty)
        #expect(chatVM.modelSwitchBusy == false)
        #expect(chatVM.modelSwitchNotice?.isError == true)

        shouldFail.set(false)
        _ = try await chatVM.refreshModelOAuth(profileId: "prof-oauth", providerId: "openai-codex")
        #expect(chatVM.modelSwitchNotice?.isError == false)
        #expect(chatVM.effectiveModelProfile?.oauthStatus == "connected")
    }

    @Test("D3: LightboxImageViewer counter edge cases (0, 1, 5) and InteractiveFormCard whitespace-only validation")
    @MainActor
    func lightboxAndWhitespaceValidationEdges() {
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: 0, totalCount: 0) == nil)
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: 0, totalCount: 1) == nil)
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: 0, totalCount: 5) == "1 / 5")
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: 4, totalCount: 5) == "5 / 5")
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: 10, totalCount: 5) == "5 / 5")
        #expect(ChatViewModel.lightboxCounterLabel(currentIndex: -1, totalCount: 5) == "1 / 5")

        let fields = [
            FormFieldDescriptor(id: "api", label: "Endpoint", type: "text", options: [], required: true),
            FormFieldDescriptor(id: "flag", label: "Enable", type: "boolean", options: [], required: true),
        ]
        #expect(ChatViewModel.validateRequiredFormFields(fields, values: ["api": " \t\n "]) != nil)
        #expect(ChatViewModel.validateRequiredFormFields(fields, values: ["api": "https://rokbot.dev"]) == nil)
        #expect(ChatViewModel.validateWidgetAnswers(selectedValues: ["   ", "\t"], customInput: "\n  ") != nil)
        #expect(ChatViewModel.validateWidgetAnswers(selectedValues: ["Option 1"], customInput: "  ") == nil)
    }
}
