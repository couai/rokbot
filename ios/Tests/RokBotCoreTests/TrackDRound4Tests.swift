import Foundation
import Testing
@testable import RokBotCore

private final class R4Box<Value>: @unchecked Sendable {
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

@Suite("Round 4 Track D Webhook Test/Logs, Canvas Visibility & Cross-Device Draft Sync Tests")
struct TrackDRound4Tests {
    @MainActor
    private func makeSession(
        handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    ) throws -> (AppSessionViewModel, RokBotHTTPClient, MockTransport) {
        let transport = MockTransport(handler: handler)
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "4", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        return (session, client, transport)
    }

    @Test("D1: testWebhook and getWebhookLogs decode delivery status, latency, and payload previews")
    @MainActor
    func webhookTestAndLogsDecoding() async throws {
        let (_, client, transport) = try makeSession { req in
            switch (req.httpMethod, req.url?.path) {
            case ("POST", "/local/webhooks/wh-9/test"):
                return (200, [:], Data("""
                {
                  "ok": true,
                  "delivery": {
                    "id": "del-1",
                    "webhookId": "wh-9",
                    "statusCode": 200,
                    "ok": true,
                    "latencyMs": 48,
                    "receivedAtMs": 1700000000000,
                    "payloadJson": "{\\"event\\":\\"test\\"}"
                  }
                }
                """.utf8))
            case ("GET", "/local/webhooks/wh-9/logs"):
                return (200, [:], Data("""
                {
                  "logs": [
                    {
                      "id": "del-1",
                      "statusCode": 200,
                      "ok": true,
                      "latencyMs": 48,
                      "receivedAtMs": 1700000000000,
                      "payloadJson": "{\\"event\\":\\"test\\"}"
                    },
                    {
                      "id": "del-0",
                      "statusCode": 409,
                      "ok": false,
                      "latencyMs": 5,
                      "error": "routine is paused",
                      "receivedAtMs": 1699999900000
                    }
                  ]
                }
                """.utf8))
            default:
                return (404, [:], Data())
            }
        }

        let delivery = try #require(try await client.testWebhook(id: "wh-9"))
        #expect(delivery.statusCode == 200)
        #expect(delivery.latencyMs == 48)
        #expect(delivery.error == nil)

        let logs = try await client.getWebhookLogs(id: "wh-9")
        #expect(logs.count == 2)
        #expect(logs[1].statusCode == 409)
        #expect(logs[1].error == "routine is paused")
        #expect(transport.recordedRequests.contains { $0.url?.path == "/local/webhooks/wh-9/test" })
    }

    @Test("D2: setCanvasVisibility toggles public/private and updates CanvasItem publicUrl")
    @MainActor
    func canvasVisibilityMutation() async throws {
        let (_, client, transport) = try makeSession { req in
            if req.url?.path == "/local/canvases/cnv-42/visibility", req.httpMethod == "POST" {
                let body = try JSONValue.decode(req.httpBody ?? Data())
                let vis = body["visibility"]?.string ?? "private"
                let pubUrl = vis == "public" ? #""/canvas/tok-abc""# : "null"
                return (200, [:], Data("""
                {
                  "ok": true,
                  "canvas": {
                    "id": "cnv-42",
                    "agentId": "bot-a",
                    "title": "Metrics Board",
                    "html": "<html></html>",
                    "visibility": "\(vis)",
                    "appUrl": "/canvas/app/cnv-42",
                    "publicUrl": \(pubUrl),
                    "updatedAtMs": 5000
                  }
                }
                """.utf8))
            }
            return (404, [:], Data())
        }

        let madePublic = try await client.setCanvasVisibility(id: "cnv-42", visibility: "public")
        #expect(madePublic.visibility == "public")
        #expect(madePublic.publicUrl == "/canvas/tok-abc")

        let madePrivate = try await client.setCanvasVisibility(id: "cnv-42", visibility: "private")
        #expect(madePrivate.visibility == "private")
        #expect(madePrivate.publicUrl == nil)
        #expect(transport.recordedRequests.filter { $0.url?.path == "/local/canvases/cnv-42/visibility" }.count == 2)
    }

    @Test("D4: Cross-device draft sync hydrates remote draft when local is empty, syncs edits, and clears on send")
    @MainActor
    func crossDeviceDraftSyncLifecycle() async throws {
        let remoteDraftText = R4Box("Draft from desktop")
        let remoteReplyTo = R4Box<String?>("entry-7")
        let clearCalls = R4Box(0)

        let (session, client, transport) = try makeSession { req in
            let path = req.url?.path ?? ""
            switch (req.httpMethod, path) {
            case ("GET", "/local/agents/bot-a/draft"):
                let replyJSON = remoteReplyTo.get().map { #""\#($0)""# } ?? "null"
                return (200, [:], Data("""
                {
                  "ok": true,
                  "agentId": "bot-a",
                  "text": "\(remoteDraftText.get())",
                  "replyTo": \(replyJSON),
                  "updatedAtMs": 1234
                }
                """.utf8))
            case ("PUT", "/local/agents/bot-a/draft"):
                let body = try JSONValue.decode(req.httpBody ?? Data())
                remoteDraftText.set(body["text"]?.string ?? "")
                remoteReplyTo.set(body["replyTo"]?.text)
                return (200, [:], Data("""
                {
                  "ok": true,
                  "draft": {
                    "agentId": "bot-a",
                    "text": "\(remoteDraftText.get())",
                    "updatedAtMs": 2000
                  }
                }
                """.utf8))
            case ("DELETE", "/local/agents/bot-a/draft"):
                clearCalls.set(clearCalls.get() + 1)
                remoteDraftText.set("")
                remoteReplyTo.set(nil)
                return (200, [:], Data(#"{"ok":true,"agentId":"bot-a"}"#.utf8))
            case ("POST", "/api/openAgentWindowed"):
                return (200, [:], Data(#"{"entries":[{"id":"entry-7","kind":"message","role":"assistant","content":"Original note","timestampMs":1000}],"windowReachesBoundary":true}"#.utf8))
            case ("POST", "/api/sendPrompt"):
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }

        // Configure hostId on PersistenceStore via direct HTTP DTO check
        let fetched = try await client.getAgentDraft(agentId: "bot-a")
        #expect(fetched?.text == "Draft from desktop")
        #expect(fetched?.replyTo == "entry-7")

        let vm = ChatViewModel(agentId: "bot-a", session: session)
        await vm.onAppear()
        #expect(vm.composerText == "Draft from desktop")
        #expect(vm.quote?.entryId == "entry-7")

        // Edit composer -> debounced remote PUT fires
        vm.composerText = "Updated from iPhone"
        for _ in 0..<40 {
            if remoteDraftText.get() == "Updated from iPhone" { break }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        #expect(remoteDraftText.get() == "Updated from iPhone")

        // Send message -> local & remote drafts cleared
        await vm.sendMessage()
        for _ in 0..<25 {
            if clearCalls.get() > 0 { break }
            try? await Task.sleep(nanoseconds: 25_000_000)
        }
        #expect(clearCalls.get() >= 1)
        #expect(vm.composerText.isEmpty)
        #expect(transport.recordedRequests.contains { $0.httpMethod == "DELETE" && $0.url?.path == "/local/agents/bot-a/draft" })
    }
}
