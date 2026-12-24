import Foundation
import Testing
@testable import RokBotCore

@Suite("Challenger R4 Track D Probes")
struct ChallengerR4TrackDTests {
    @Test("D1/D2: RemoteAgentDraft and CanvasItem edge cases (empty text, null replyTo, publicUrl clearing)")
    func draftAndCanvasEdgeCases() throws {
        // Flat empty draft
        let emptyFlat = try JSONValue.decode(Data(#"{"ok":true,"agentId":"b1","text":"","replyTo":null,"updatedAtMs":0}"#.utf8))
        let d1 = try #require(RokBotHTTPClient.RemoteAgentDraft(json: emptyFlat, fallbackAgentId: "fallback"))
        #expect(d1.agentId == "b1")
        #expect(d1.text == "")
        #expect(d1.replyTo == nil)
        #expect(d1.updatedAtMs == 0)

        // Wrapped draft with whitespace-only replyTo normalizes to nil
        let wrapped = try JSONValue.decode(Data(#"{"ok":true,"draft":{"text":"hello","replyTo":"   ","updatedAtMs":55}}"#.utf8))
        let d2 = try #require(RokBotHTTPClient.RemoteAgentDraft(json: wrapped, fallbackAgentId: "b2"))
        #expect(d2.agentId == "b2")
        #expect(d2.text == "hello")
        #expect(d2.replyTo == nil)
        #expect(d2.updatedAtMs == 55)

        // Missing text field -> nil
        let invalid = try JSONValue.decode(Data(#"{"ok":true,"agentId":"b3"}"#.utf8))
        #expect(RokBotHTTPClient.RemoteAgentDraft(json: invalid, fallbackAgentId: "b3") == nil)

        // CanvasItem public -> private clears publicUrl cleanly
        let privCanvasJSON = try JSONValue.decode(Data(#"{"id":"cnv-1","agent_id":"b1","title":"Chart","visibility":"private","publicUrl":null,"updated_at_ms":100}"#.utf8))
        let canvas = try #require(CanvasItem(json: privCanvasJSON))
        #expect(canvas.visibility == "private")
        #expect(canvas.publicUrl == nil)
        #expect(canvas.agentId == "b1")
        #expect(canvas.updatedAtMs == 100)
    }

    @Test("D4: ToolCallCard exitCode & command JSONValue extraction edge cases (0, non-zero, missing, snake_case)")
    func toolCallCardParsingEdgeCases() throws {
        let zeroExit = try JSONValue.decode(Data(#"{"exitCode":0,"stdout":"ok"}"#.utf8))
        #expect((zeroExit["exitCode"]?.int ?? zeroExit["exit_code"]?.int) == 0)

        let nonZeroExit = try JSONValue.decode(Data(#"{"exit_code":127,"stderr":"command not found"}"#.utf8))
        #expect((nonZeroExit["exitCode"]?.int ?? nonZeroExit["exit_code"]?.int) == 127)

        let missingExit = try JSONValue.decode(Data(#"{"stdout":"done"}"#.utf8))
        #expect((missingExit["exitCode"]?.int ?? missingExit["exit_code"]?.int) == nil)

        let cmdInput = try JSONValue.decode(Data(#"{"command":"git status -s"}"#.utf8))
        #expect((cmdInput["command"]?.text ?? cmdInput["cmd"]?.text) == "git status -s")

        let altCmdInput = try JSONValue.decode(Data(#"{"cmd":"ls -la"}"#.utf8))
        #expect((altCmdInput["command"]?.text ?? altCmdInput["cmd"]?.text) == "ls -la")

        let blankCmd = try JSONValue.decode(Data(#"{"command":"   "}"#.utf8))
        #expect((blankCmd["command"]?.text ?? blankCmd["cmd"]?.text) == nil)
    }

    @Test("D4: ChatViewModel draft hydration tolerates offline 500 error and does not overwrite non-empty local draft")
    @MainActor
    func chatViewModelDraftOfflineResilience() async throws {
        let transport = MockTransport { req in
            switch (req.httpMethod, req.url?.path) {
            case ("GET", "/local/agents/bot-a/draft"):
                return (500, [:], Data(#"{"error":"offline"}"#.utf8))
            case ("POST", "/api/openAgentWindowed"):
                return (200, [:], Data(#"{"entries":[],"windowReachesBoundary":true}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "5", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)

        let vm = ChatViewModel(agentId: "bot-a", session: session)
        vm.composerText = "Existing local draft"
        await vm.onAppear()
        #expect(vm.composerText == "Existing local draft")
    }
}
