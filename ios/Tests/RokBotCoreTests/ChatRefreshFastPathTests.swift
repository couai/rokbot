import Foundation
import XCTest
@testable import RokBotCore

private final class TestCapture<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: T

    init(_ initial: T) {
        self.storage = initial
    }

    func get() -> T {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }

    func update(_ body: (inout T) -> Void) {
        lock.lock()
        defer { lock.unlock() }
        body(&storage)
    }
}

private final class SendPromptTimeoutTransport: HTTPTransport, @unchecked Sendable {
    private let acceptAfterTimeout: Bool

    init(acceptAfterTimeout: Bool) {
        self.acceptAfterTimeout = acceptAfterTimeout
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let path = request.url?.path ?? ""
        let status: Int
        let body: String
        if path.contains("sendPrompt") {
            throw URLError(.timedOut)
        } else if path.contains("promptAcceptanceStatus") {
            if acceptAfterTimeout {
                status = 200
                body = """
                {"accepted":true,"entries":[{"id":"u-timeout","kind":"message","seq":1,"timestampMs":1000,"role":"user","content":"hi","clientNonce":"n-timeout"},42]}
                """
            } else {
                status = 404
                body = #"{"error":"not found"}"#
            }
        } else {
            status = 200
            body = "{}"
        }
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (Data(body.utf8), resp)
    }
}

private final class DelayedDeleteFailureTransport: HTTPTransport, @unchecked Sendable {
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try await Task.sleep(nanoseconds: 80_000_000)
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: 500,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (Data(#"{"error":"delete failed"}"#.utf8), resp)
    }
}

private final class FlakyWindowTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var calls = 0

    var callCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return calls
    }

    private func nextAttempt() -> Int {
        lock.lock()
        defer { lock.unlock() }
        calls += 1
        return calls
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let attempt = nextAttempt()

        if attempt == 1 && request.url?.path.contains("openAgentWindowed") == true {
            throw URLError(.timedOut)
        }
        let body = """
        {"entries":[{"id":"e-retry","kind":"message","seq":1,"timestampMs":1000,"role":"assistant","content":"fresh"}],"nextBeforeSeq":null,"threadCounts":{}}
        """
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (Data(body.utf8), resp)
    }
}

final class ChatRefreshFastPathTests: XCTestCase {

    @MainActor
    func testNonActiveSSETranscriptEventsUpdateTailCache() async throws {
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok")
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)

        let appendPayload = try! JSONValue.decode(Data("""
        {"type":"appended","agentId":"bot-a","entry":{"id":"m1","kind":"message","seq":1,"timestampMs":100,"role":"assistant","content":"hello"}}
        """.utf8))
        await session.handleMainSSE(HostSSEEvent(id: "1", event: "message", channel: "transcript", payload: appendPayload, rawData: ""))
        XCTAssertEqual(session.cachedTranscriptTail(for: "bot-a")?.map { $0.id }, ["m1"])

        let updatePayload = try! JSONValue.decode(Data("""
        {"type":"updated","agentId":"bot-a","entry":{"id":"m1","kind":"message","seq":1,"timestampMs":100,"role":"assistant","content":"hello updated"}}
        """.utf8))
        await session.handleMainSSE(HostSSEEvent(id: "2", event: "message", channel: "transcript", payload: updatePayload, rawData: ""))
        XCTAssertEqual(session.cachedTranscriptTail(for: "bot-a")?.first?.content, "hello updated")

        let removePayload = try! JSONValue.decode(Data("""
        {"type":"removed","agentId":"bot-a","entryIds":["m1"]}
        """.utf8))
        await session.handleMainSSE(HostSSEEvent(id: "3", event: "message", channel: "transcript", payload: removePayload, rawData: ""))
        XCTAssertNil(session.cachedTranscriptTail(for: "bot-a"))
    }

    @MainActor
    func testChatViewModelHydratesFromInMemoryCacheImmediately() async throws {
        let transport = FlakyWindowTransport()
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)

        let cachedEntry = TranscriptEntry(id: "cached-1", kind: "message", seq: 1, timestampMs: 100, role: "assistant", content: "instant")
        session.updateTranscriptTailCache(agentId: "bot-b", entries: [cachedEntry])

        let vm = ChatViewModel(agentId: "bot-b", session: session)
        await vm.onAppear()

        XCTAssertFalse(vm.entries.isEmpty)
        XCTAssertEqual(vm.entries.first?.content, "fresh")
        XCTAssertGreaterThanOrEqual(transport.callCount, 2)
        vm.onDisappear()
    }

    func testOpenAgentWindowedRetriesOnceOnTransientNetworkError() async throws {
        let transport = FlakyWindowTransport()
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: transport)
        let page = try await http.openAgentWindowed(id: "bot-c", limit: 40)
        XCTAssertEqual(page.entries.map(\.id), ["e-retry"])
        XCTAssertEqual(transport.callCount, 2)
    }

    func testListAgentsResetsConnectionsAndRetriesOnceOnTransientError() async throws {
        final class ResetTrackingTransport: HTTPTransport, @unchecked Sendable {
            private let lock = NSLock()
            private var attempts = 0
            private var resets = 0

            var attemptCount: Int { lock.lock(); defer { lock.unlock() }; return attempts }
            var resetCount: Int { lock.lock(); defer { lock.unlock() }; return resets }

            func resetConnections() {
                lock.lock()
                resets += 1
                lock.unlock()
            }

            private func nextAttempt() -> Int {
                lock.lock()
                defer { lock.unlock() }
                attempts += 1
                return attempts
            }

            func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let cur = nextAttempt()
                if cur == 1 {
                    throw URLError(.networkConnectionLost)
                }
                let body = """
                [{"id":"a1","name":"Bot One","isActive":true,"isRunning":false}]
                """
                let resp = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "application/json"]
                )!
                return (Data(body.utf8), resp)
            }
        }

        let transport = ResetTrackingTransport()
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: transport)

        await http.resetConnectionsForForegroundResume()
        XCTAssertEqual(transport.resetCount, 1)

        let agents = try await http.listAgents()
        XCTAssertEqual(agents.map(\.id), ["a1"])
        XCTAssertEqual(transport.attemptCount, 2)
        XCTAssertEqual(transport.resetCount, 2)
        let threshold = await MainActor.run { AppSessionViewModel.longBackgroundThresholdSeconds }
        XCTAssertEqual(threshold, 30)
        let socketThreshold = await MainActor.run { AppSessionViewModel.socketResetBackgroundThresholdSeconds }
        XCTAssertEqual(socketThreshold, 5)
    }

    @MainActor
    func testSocketResetThresholdOnResume() {
        let base = Date(timeIntervalSince1970: 1_000)
        XCTAssertFalse(AppSessionViewModel.shouldResetSocketsOnResume(backgroundedAt: nil, now: base))
        XCTAssertFalse(AppSessionViewModel.shouldResetSocketsOnResume(backgroundedAt: base, now: base.addingTimeInterval(4.9)))
        XCTAssertTrue(AppSessionViewModel.shouldResetSocketsOnResume(backgroundedAt: base, now: base.addingTimeInterval(5.0)))
        XCTAssertTrue(AppSessionViewModel.shouldResetSocketsOnResume(backgroundedAt: base, now: base.addingTimeInterval(35.0)))
    }

    @MainActor
    func testMergeRefreshedWindowPreservesNewerSSEAndOptimisticEntries() {
        let e1 = TranscriptEntry(id: "e1", kind: "message", seq: 1, timestampMs: 1000, role: "assistant", content: "old")
        let e2Ready = TranscriptEntry(id: "e2", kind: "message", seq: 2, timestampMs: 2000, role: "assistant", content: "voice-ready", isStreaming: false)
        let e2Stale = TranscriptEntry(id: "e2", kind: "message", seq: 2, timestampMs: 2000, role: "assistant", content: "voice-synthesizing", isStreaming: false)
        let e3New = TranscriptEntry(id: "e3", kind: "message", seq: 3, timestampMs: 3000, role: "assistant", content: "new-reply")
        let localInFlight = TranscriptEntry(id: "local-n1", kind: "message", seq: 4, timestampMs: 4000, role: "user", content: "sending", clientNonce: "n1", localSendStatus: .sending)
        let removedMidFetch = TranscriptEntry(id: "e4", kind: "message", seq: 4, timestampMs: 4500, role: "assistant", content: "deleted")
        let remotelyDeleted = TranscriptEntry(id: "e-old-del", kind: "message", seq: 1.5, timestampMs: 1500, role: "assistant", content: "gone")

        let merged = ChatViewModel.mergeRefreshedWindow(
            existing: [e1, remotelyDeleted, e2Ready, e3New, localInFlight],
            fresh: [e1, e2Stale, removedMidFetch],
            existingNextBeforeSeq: nil,
            freshNextBeforeSeq: nil,
            fetchStartRevision: 10,
            entryRevisions: ["e1": 1, "e-old-del": 2, "e2": 11, "e3": 12, "local-n1": 3],
            removedRevisions: ["e4": 13],
            inFlightNonces: ["n1"]
        )
        XCTAssertEqual(merged.entries.map(\.id), ["e1", "e2", "e3", "local-n1"])
        XCTAssertEqual(merged.entries[1].content, "voice-ready")
        XCTAssertEqual(merged.entries[2].content, "new-reply")

        let uEcho = TranscriptEntry(id: "u-echo", kind: "message", seq: 4, timestampMs: 4000, role: "user", content: "sending", clientNonce: "n1")
        let reconciled = ChatViewModel.mergeRefreshedWindow(
            existing: [e1, localInFlight],
            fresh: [e1, uEcho],
            existingNextBeforeSeq: nil,
            freshNextBeforeSeq: nil,
            fetchStartRevision: 10,
            entryRevisions: ["e1": 1, "local-n1": 3],
            inFlightNonces: ["n1"]
        )
        XCTAssertEqual(reconciled.entries.map(\.id), ["e1", "u-echo"])
    }

    @MainActor
    func testShouldReconcileOptimisticEntryRequiresMessageForTextBubble() {
        let textLocal = TranscriptEntry(
            id: "local-1", kind: "message", timestampMs: 1000,
            role: "user", content: "hello", clientNonce: "n1", localSendStatus: .sending
        )
        let attachment = TranscriptEntry(
            id: "att-1", kind: "user-attachment", timestampMs: 1001, clientNonce: "n1"
        )
        let message = TranscriptEntry(
            id: "u-1", kind: "message", timestampMs: 1002, role: "user", content: "hello", clientNonce: "n1"
        )
        XCTAssertFalse(ChatViewModel.shouldReconcileOptimisticEntry(local: textLocal, incoming: attachment))
        XCTAssertTrue(ChatViewModel.shouldReconcileOptimisticEntry(local: textLocal, incoming: message))
        let pureAttachmentLocal = TranscriptEntry(
            id: "local-2", kind: "message", timestampMs: 1000,
            role: "user", content: "", clientNonce: "n1", localSendStatus: .sending
        )
        XCTAssertTrue(ChatViewModel.shouldReconcileOptimisticEntry(local: pureAttachmentLocal, incoming: attachment))
        XCTAssertTrue(ChatViewModel.shouldReconcileOptimisticEntry(local: pureAttachmentLocal, incoming: message))
        XCTAssertFalse(ChatViewModel.shouldReconcileOptimisticEntry(local: textLocal, incoming: message.withNonce("n2")))
    }

    @MainActor
    func testMergeRefreshedWindowKeepsTextBubbleWhenAttachmentArrivesFirst() {
        let local = TranscriptEntry(
            id: "local-1", kind: "message", timestampMs: 1500,
            role: "user", content: "hello", clientNonce: "n1", localSendStatus: .sending
        )
        let attachment = TranscriptEntry(
            id: "att-1", kind: "user-attachment", seq: 3, timestampMs: 1400, clientNonce: "n1"
        )
        let partial = ChatViewModel.mergeRefreshedWindow(
            existing: [local],
            fresh: [attachment],
            existingNextBeforeSeq: nil,
            freshNextBeforeSeq: nil,
            fetchStartRevision: 1,
            entryRevisions: ["local-1": 2],
            inFlightNonces: []
        )
        XCTAssertEqual(partial.entries.map(\.id), ["att-1", "local-1"])

        let message = TranscriptEntry(
            id: "u-1", kind: "message", seq: 4, timestampMs: 1501,
            role: "user", content: "hello", clientNonce: "n1"
        )
        let reconciled = ChatViewModel.mergeRefreshedWindow(
            existing: [local],
            fresh: [attachment, message],
            existingNextBeforeSeq: nil,
            freshNextBeforeSeq: nil,
            fetchStartRevision: 1,
            entryRevisions: ["local-1": 2],
            inFlightNonces: []
        )
        XCTAssertEqual(reconciled.entries.map(\.id), ["att-1", "u-1"])
    }

    @MainActor
    func testSendPromptWithResultExposesTimeoutEntriesAndStillThrowsWhenUnaccepted() async throws {
        let accepting = SendPromptTimeoutTransport(acceptAfterTimeout: true)
        let httpAccepting = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: accepting
        )
        let result = try await httpAccepting.sendPromptWithResult(
            agentId: "bot-a", clientNonce: "n-timeout", prompt: "hi"
        )
        XCTAssertTrue(result.accepted)
        XCTAssertEqual(result.entries.map(\.id), ["u-timeout"])

        let rejecting = SendPromptTimeoutTransport(acceptAfterTimeout: false)
        let httpRejecting = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: rejecting
        )
        do {
            _ = try await httpRejecting.sendPromptWithResult(
                agentId: "bot-a", clientNonce: "n-timeout", prompt: "hi"
            )
            XCTFail("expected original timeout error to be rethrown")
        } catch {
            XCTAssertTrue(error is RokBotError || error is URLError)
        }
    }

    @MainActor
    func testDeleteSelectedMessagesRollbackRestoresOnlyMissingEntries() async throws {
        let http = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: DelayedDeleteFailureTransport()
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)
        let vm = ChatViewModel(agentId: "bot-d", session: session)
        let e1 = TranscriptEntry(id: "e1", kind: "message", seq: 1, timestampMs: 1000, role: "user", content: "one")
        let e2 = TranscriptEntry(id: "e2", kind: "message", seq: 2, timestampMs: 2000, role: "assistant", content: "two")
        let e3 = TranscriptEntry(id: "e3", kind: "message", seq: 3, timestampMs: 3000, role: "assistant", content: "arrived")
        vm.applyTranscriptListForTesting([e1, e2])
        vm.selectedIds = ["e1"]

        let task = Task { @MainActor in
            await vm.deleteSelectedMessages()
        }
        try await Task.sleep(nanoseconds: 15_000_000)
        vm.applyTranscriptListForTesting([e2, e3])
        await task.value

        XCTAssertEqual(vm.entries.map(\.id), ["e1", "e2", "e3"])
    }

    @MainActor
    func testOutboxAdmittedEntriesUpdateCacheAndOnlyForwardActiveAgent() async throws {
        let forwardedAgents = TestCapture<[String]>([])
        let refreshCount = TestCapture<Int>(0)
        let transport = MockTransport { req in
            let path = req.url?.path ?? ""
            if path == "/connect/login" {
                return (200, [:], Data(#"{"deviceId":"dev-1","token":"tok-1","gatewayUrl":"http://127.0.0.1:18990","notificationUrl":"http://127.0.0.1:18990/notifications/events"}"#.utf8))
            }
            if path == "/api/promptAcceptanceStatus" {
                return (404, [:], Data(#"{"error":"not found"}"#.utf8))
            }
            if path == "/api/sendPrompt" {
                let nonce = req.httpBody.flatMap { try? JSONValue.decode($0) }?["clientNonce"]?.string ?? ""
                if nonce.hasPrefix("nonce-empty") {
                    return (200, [:], Data(#"{"accepted":true}"#.utf8))
                }
                let id = nonce == "nonce-b" ? "m-out-b" : "m-out-a"
                let body = """
                {"accepted":true,"entries":[{"id":"\(id)","kind":"message","seq":1,"timestampMs":1000,"role":"user","content":"hi","clientNonce":"\(nonce)"}]}
                """
                return (200, [:], Data(body.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)
        try await session.login(hostURLString: "http://127.0.0.1:18990", username: "admin", password: "pw", preferTailcat: false)
        session.activeChatAgentId = "bot-a"
        session.registerChatListeners(
            transcript: { event in
                if let agentId = event.payload["agentId"]?.text {
                    forwardedAgents.update { $0.append(agentId) }
                }
            },
            extras: { _ in },
            refreshTail: {
                refreshCount.update { $0 += 1 }
            }
        )

        await session.enqueueOutbox(OutboxItem(agentId: "bot-a", clientNonce: "nonce-a", prompt: "hi", attempts: 1, nextAttemptAtMs: 0))
        await session.processOutboxQueue(ignoreBackoff: true)
        XCTAssertEqual(session.cachedTranscriptTail(for: "bot-a")?.map(\.id), ["m-out-a"])
        XCTAssertEqual(forwardedAgents.get(), ["bot-a"])

        await session.enqueueOutbox(OutboxItem(agentId: "bot-b", clientNonce: "nonce-b", prompt: "hi", attempts: 1, nextAttemptAtMs: 0))
        await session.processOutboxQueue(ignoreBackoff: true)
        XCTAssertEqual(session.cachedTranscriptTail(for: "bot-b")?.map(\.id), ["m-out-b"])
        XCTAssertEqual(forwardedAgents.get(), ["bot-a"])

        await session.enqueueOutbox(OutboxItem(agentId: "bot-a", clientNonce: "nonce-empty", prompt: "hi", attempts: 1, nextAttemptAtMs: 0))
        await session.processOutboxQueue(ignoreBackoff: true)
        XCTAssertEqual(refreshCount.get(), 1)
    }

    @MainActor
    func testPromptAcceptanceStatusFallsBackToUnacceptedAndSendPromptStaysLenient() async throws {
        func makeClient(status: Int = 200, body: String) -> RokBotHTTPClient {
            let transport = MockTransport { _ in
                (status, ["Content-Type": "application/json"], Data(body.utf8))
            }
            return RokBotHTTPClient(
                baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: transport
            )
        }

        for body in ["{}", #"{"entries":[]}"#, "[]", "null", "true", #"{"accepted":{"nested":true}}"#] {
            let result = try await makeClient(body: body)
                .promptAcceptanceStatusWithResult(agentId: "bot-a", clientNonce: "n1")
            XCTAssertFalse(result.accepted, "expected unaccepted for body=\(body)")
            XCTAssertTrue(result.entries.isEmpty)
        }

        // Non-JSON 200 (e.g. proxy HTML): must either throw or decode as unaccepted, never accepted=true.
        do {
            let result = try await makeClient(body: "<html><body>proxy 200</body></html>")
                .promptAcceptanceStatusWithResult(agentId: "bot-a", clientNonce: "n1")
            XCTAssertFalse(result.accepted)
        } catch {
            // Propagating the decode/transport error is the expected safe behavior.
        }

        let acceptedBody = """
        {"accepted":true,"entries":[{"id":"u-1","kind":"message","seq":1,"timestampMs":1000,"role":"user","content":"hi","clientNonce":"n1"}]}
        """
        let accepted = try await makeClient(body: acceptedBody)
            .promptAcceptanceStatusWithResult(agentId: "bot-a", clientNonce: "n1")
        XCTAssertTrue(accepted.accepted)
        XCTAssertEqual(accepted.entries.map(\.id), ["u-1"])

        // sendPrompt 200 response remains lenient when accepted is absent.
        let sendResult = try await makeClient(body: "{}")
            .sendPromptWithResult(agentId: "bot-a", clientNonce: "n1", prompt: "hi")
        XCTAssertTrue(sendResult.accepted)
        XCTAssertTrue(sendResult.entries.isEmpty)

        let explicitFalse = try await makeClient(body: #"{"accepted":false}"#)
            .sendPromptWithResult(agentId: "bot-a", clientNonce: "n1", prompt: "hi")
        XCTAssertFalse(explicitFalse.accepted)
    }

    @MainActor
    func testMainSSEReconnectNotifiesActiveChatRefreshOnlyOnReconnect() async throws {
        let refreshCount = TestCapture<Int>(0)
        let transport = MockTransport { req in
            if req.url?.path == "/connect/login" {
                return (200, [:], Data(#"{"deviceId":"dev-1","token":"tok-1","gatewayUrl":"http://127.0.0.1:18990","notificationUrl":"http://127.0.0.1:18990/notifications/events"}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)
        try await session.login(hostURLString: "http://127.0.0.1:18990", username: "admin", password: "pw", preferTailcat: false)
        session.activeChatAgentId = "bot-a"
        session.registerChatListeners(
            transcript: { _ in },
            extras: { _ in },
            refreshTail: { refreshCount.update { $0 += 1 } }
        )
        session.handleMainSSEConnectionState(.connected)
        XCTAssertEqual(refreshCount.get(), 0)
        session.handleMainSSEConnectionState(.connecting)
        session.handleMainSSEConnectionState(.connected)
        XCTAssertEqual(refreshCount.get(), 1)
        session.handleMainSSEConnectionState(.connected)
        XCTAssertEqual(refreshCount.get(), 1)
    }
}

private extension TranscriptEntry {
    func withNonce(_ nonce: String) -> TranscriptEntry {
        var copy = self
        copy.clientNonce = nonce
        return copy
    }
}
