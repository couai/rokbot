import Foundation
import Testing
@testable import RokBotCore

private final class ReplyToBox<Value>: @unchecked Sendable {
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

@Suite("ReplyTo Outbox & Draft Hydration Tests")
struct ReplyToOutboxTests {
    @MainActor
    private func makeSession(
        handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    ) throws -> (AppSessionViewModel, RokBotHTTPClient) {
        let transport = MockTransport(handler: handler)
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://rokbot-unit-test.invalid"),
            token: String(repeating: "7", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        return (session, client)
    }

    @Test("Outbox retry preserves replyTo when resending sendPrompt")
    @MainActor
    func outboxRetryPreservesReplyTo() async throws {
        let capturedReplyTo = ReplyToBox<String?>(nil)
        let capturedPrompt = ReplyToBox<String?>(nil)
        let (session, _) = try makeSession { req in
            switch (req.httpMethod, req.url?.path) {
            case ("POST", "/connect/login"):
                return (200, [:], Data(#"{"deviceId":"dev-1","token":"tok-1","gatewayUrl":"http://rokbot-unit-test.invalid","notificationUrl":"http://rokbot-unit-test.invalid/notifications/events"}"#.utf8))
            case ("POST", "/api/promptAcceptanceStatus"):
                return (404, [:], Data(#"{"error":"not found"}"#.utf8))
            case ("POST", "/api/sendPrompt"):
                if let bodyData = req.httpBody,
                   let json = try? JSONValue.decode(bodyData) {
                    capturedReplyTo.set(json["replyTo"]?.text)
                    capturedPrompt.set(json["prompt"]?.text)
                }
                return (200, [:], Data(#"{"accepted":true}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }
        try await session.login(hostURLString: "http://rokbot-unit-test.invalid", username: "admin", password: "pw", preferTailcat: false)

        let item = OutboxItem(
            agentId: "bot-r",
            clientNonce: "nonce-retry-reply",
            prompt: "这个呢",
            replyTo: "user-3021957a-45f",
            attempts: 1,
            nextAttemptAtMs: 0
        )
        await session.enqueueOutbox(item)
        await session.processOutboxQueue(ignoreBackoff: true)

        #expect(capturedPrompt.get() == "这个呢")
        #expect(capturedReplyTo.get() == "user-3021957a-45f")
    }

    @Test("Remote draft with empty text and non-empty replyTo hydrates quote without blank prefix")
    @MainActor
    func remoteDraftReplyToWithoutText() async throws {
        let capturedPrompt = ReplyToBox<String?>(nil)
        let capturedReplyTo = ReplyToBox<String?>(nil)
        let (session, _) = try makeSession { req in
            switch (req.httpMethod, req.url?.path) {
            case ("GET", "/local/agents/bot-r/draft"):
                return (200, [:], Data(#"{"ok":true,"agentId":"bot-r","text":"","replyTo":"entry-offwindow","updatedAtMs":500}"#.utf8))
            case ("POST", "/api/openAgentWindowed"):
                return (200, [:], Data(#"{"entries":[],"windowReachesBoundary":true}"#.utf8))
            case ("POST", "/api/sendPrompt"):
                if let bodyData = req.httpBody,
                   let json = try? JSONValue.decode(bodyData) {
                    capturedPrompt.set(json["prompt"]?.text)
                    capturedReplyTo.set(json["replyTo"]?.text)
                }
                return (200, [:], Data(#"{"accepted":true}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }

        let vm = ChatViewModel(agentId: "bot-r", session: session)
        await vm.onAppear()
        #expect(vm.quote?.entryId == "entry-offwindow")

        vm.composerText = "这个呢"
        await vm.sendMessage()

        #expect(capturedPrompt.get() == "这个呢")
        #expect(capturedReplyTo.get() == "entry-offwindow")
    }
}
