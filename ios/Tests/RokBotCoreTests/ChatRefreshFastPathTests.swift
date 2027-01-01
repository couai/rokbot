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
                return (200, [:], Data(#"{"deviceId":"dev-1","token":"tok-1","gatewayUrl":"http://rokbot-unit-test.invalid","notificationUrl":"http://rokbot-unit-test.invalid/notifications/events"}"#.utf8))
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
        let http = RokBotHTTPClient(baseURL: URL(string: "http://rokbot-unit-test.invalid"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)
        try await session.login(hostURLString: "http://rokbot-unit-test.invalid", username: "admin", password: "pw", preferTailcat: false)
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
                return (200, [:], Data(#"{"deviceId":"dev-1","token":"tok-1","gatewayUrl":"http://rokbot-unit-test.invalid","notificationUrl":"http://rokbot-unit-test.invalid/notifications/events"}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let http = RokBotHTTPClient(baseURL: URL(string: "http://rokbot-unit-test.invalid"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)
        try await session.login(hostURLString: "http://rokbot-unit-test.invalid", username: "admin", password: "pw", preferTailcat: false)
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

    @MainActor
    func testConcurrentEnqueueOutboxDuringProcessOutboxQueuePreservesNewItemAndNeverDoubleSends() async throws {
        let transport = PausableOutboxTransport(pausedNonces: ["nonce-1", "nonce-3"])
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:19876"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)
        let profile = HostProfile(gatewayUrl: "http://127.0.0.1:19876", deviceId: "dev-1", user: nil)
        session.setHostProfileForTesting(profile)
        session.setPairedForTesting(true)

        // Part A: Concurrent enqueueOutbox + concurrent processOutboxQueue while nonce-1 is mid-network-request.
        let item1 = OutboxItem(agentId: "bot-a", clientNonce: "nonce-1", prompt: "first", attempts: 1, nextAttemptAtMs: 0)
        let item2 = OutboxItem(agentId: "bot-b", clientNonce: "nonce-2", prompt: "second", attempts: 1, nextAttemptAtMs: 0)
        await session.enqueueOutbox(item1)

        let pass1 = Task { @MainActor in
            await session.processOutboxQueue(ignoreBackoff: true)
        }
        await transport.waitUntilPaused(nonce: "nonce-1")

        // Enqueue must succeed without blocking on the in-flight network send.
        await session.enqueueOutbox(item2)

        let pass2Finished = TestCapture<Bool>(false)
        let pass2 = Task { @MainActor in
            await session.processOutboxQueue(ignoreBackoff: true)
            pass2Finished.update { $0 = true }
        }
        await Task.yield()
        XCTAssertFalse(pass2Finished.get(), "concurrent processOutboxQueue must wait for in-flight pass instead of returning prematurely")

        transport.resume(nonce: "nonce-1")
        await pass1.value
        await pass2.value

        XCTAssertTrue(pass2Finished.get())
        XCTAssertEqual(transport.sentNonces, ["nonce-1", "nonce-2"])
        let remainingAfterA = await store.loadOutbox(hostId: profile.hostId)
        XCTAssertTrue(remainingAfterA.isEmpty)

        // Part B: Enqueue during an in-flight pass with no second caller must never drop item4.
        let item3 = OutboxItem(agentId: "bot-a", clientNonce: "nonce-3", prompt: "third", attempts: 1, nextAttemptAtMs: 0)
        let futureBackoff = Date().timeIntervalSince1970 * 1000 + 60_000
        let item4 = OutboxItem(agentId: "bot-b", clientNonce: "nonce-4", prompt: "fourth", attempts: 1, nextAttemptAtMs: futureBackoff)
        await session.enqueueOutbox(item3)

        let pass3 = Task { @MainActor in
            await session.processOutboxQueue(ignoreBackoff: true)
        }
        await transport.waitUntilPaused(nonce: "nonce-3")
        await session.enqueueOutbox(item4)
        transport.resume(nonce: "nonce-3")
        await pass3.value

        XCTAssertEqual(transport.sentNonces, ["nonce-1", "nonce-2", "nonce-3"])
        let remainingAfterB = await store.loadOutbox(hostId: profile.hostId)
        XCTAssertEqual(remainingAfterB.map(\.clientNonce), ["nonce-4"])

        await session.processOutboxQueue(ignoreBackoff: true)
        XCTAssertEqual(transport.sentNonces, ["nonce-1", "nonce-2", "nonce-3", "nonce-4"])
        let finalRemaining = await store.loadOutbox(hostId: profile.hostId)
        XCTAssertTrue(finalRemaining.isEmpty)
    }

    @MainActor
    func testConcurrentDiscardRetryAndIgnoreBackoffCoalescingDuringProcessOutboxQueue() async throws {
        let transport = PausableOutboxTransport(
            pausedNonces: ["nonce-fail", "nonce-retry-head"],
            failingNonces: ["nonce-fail"]
        )
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:19876"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)
        let profile = HostProfile(gatewayUrl: "http://127.0.0.1:19876", deviceId: "dev-1", user: nil)
        session.setHostProfileForTesting(profile)
        session.setPairedForTesting(true)

        // 1. Discard both an in-flight failing item and a queued item mid-pass: neither is sent after discard nor resurrected.
        let failingInFlight = OutboxItem(agentId: "bot-a", clientNonce: "nonce-fail", prompt: "fail", attempts: 0, nextAttemptAtMs: 0)
        let queuedToDiscard = OutboxItem(agentId: "bot-b", clientNonce: "nonce-discard-queued", prompt: "drop me", attempts: 0, nextAttemptAtMs: 0)
        await session.enqueueOutbox(failingInFlight)
        await session.enqueueOutbox(queuedToDiscard)

        let discardPass = Task { @MainActor in
            await session.processOutboxQueue(ignoreBackoff: false)
        }
        await transport.waitUntilPaused(nonce: "nonce-fail")
        await session.discardOutboxItem(id: failingInFlight.id)
        await session.discardOutboxItem(id: queuedToDiscard.id)
        transport.resume(nonce: "nonce-fail")
        await discardPass.value

        XCTAssertEqual(transport.sentNonces, ["nonce-fail"])
        let remainingAfterDiscard = await store.loadOutbox(hostId: profile.hostId)
        XCTAssertTrue(remainingAfterDiscard.isEmpty)

        // 2. Concurrent retryOutboxItem + ignoreBackoff=true waiting on an ignoreBackoff=false pass.
        let head = OutboxItem(agentId: "bot-a", clientNonce: "nonce-retry-head", prompt: "head", attempts: 0, nextAttemptAtMs: 0)
        let permFailed = OutboxItem(agentId: "bot-b", clientNonce: "nonce-perm", prompt: "perm", attempts: 5, nextAttemptAtMs: 0, isPermanentFailure: true)
        let futureBackoff = Date().timeIntervalSince1970 * 1000 + 60_000
        let backedOff = OutboxItem(agentId: "bot-c", clientNonce: "nonce-backoff", prompt: "later", attempts: 1, nextAttemptAtMs: futureBackoff)
        await session.enqueueOutbox(head)
        await session.enqueueOutbox(permFailed)
        await session.enqueueOutbox(backedOff)

        let normalPass = Task { @MainActor in
            await session.processOutboxQueue(ignoreBackoff: false)
        }
        await transport.waitUntilPaused(nonce: "nonce-retry-head")

        let retryTask = Task { @MainActor in
            await session.retryOutboxItem(id: permFailed.id)
        }
        let ignoreBackoffTask = Task { @MainActor in
            await session.processOutboxQueue(ignoreBackoff: true)
        }
        await Task.yield()

        transport.resume(nonce: "nonce-retry-head")
        await normalPass.value
        await retryTask.value
        await ignoreBackoffTask.value

        XCTAssertEqual(transport.sentNonces.filter { $0 == "nonce-retry-head" }.count, 1)
        XCTAssertEqual(transport.sentNonces.filter { $0 == "nonce-perm" }.count, 1)
        XCTAssertEqual(transport.sentNonces.filter { $0 == "nonce-backoff" }.count, 1)
        let remainingAfterRetry = await store.loadOutbox(hostId: profile.hostId)
        XCTAssertTrue(remainingAfterRetry.isEmpty)
    }
}

private final class PausableOutboxTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private let pausedNonces: Set<String>
    private let failingNonces: Set<String>
    private var recordedNonces: [String] = []
    private var pauseWaiters: [String: CheckedContinuation<Void, Never>] = [:]
    private var resumeWaiters: [String: CheckedContinuation<Void, Never>] = [:]
    private var pausedReached: Set<String> = []
    private var resumedBeforePause: Set<String> = []

    init(pausedNonces: Set<String>, failingNonces: Set<String> = []) {
        self.pausedNonces = pausedNonces
        self.failingNonces = failingNonces
    }

    var sentNonces: [String] {
        lock.lock()
        defer { lock.unlock() }
        return recordedNonces
    }

    func waitUntilPaused(nonce: String) async {
        let alreadyPaused: Bool = lock.withLock {
            pausedReached.contains(nonce)
        }
        if alreadyPaused { return }
        await withCheckedContinuation { cont in
            let resumeNow: Bool = lock.withLock {
                if pausedReached.contains(nonce) {
                    return true
                }
                pauseWaiters[nonce] = cont
                return false
            }
            if resumeNow {
                cont.resume()
            }
        }
    }

    func resume(nonce: String) {
        let cont: CheckedContinuation<Void, Never>? = lock.withLock {
            if let waiter = resumeWaiters.removeValue(forKey: nonce) {
                return waiter
            }
            resumedBeforePause.insert(nonce)
            return nil
        }
        cont?.resume()
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let path = request.url?.path ?? ""
        if path.contains("promptAcceptanceStatus") {
            let resp = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            return (Data(#"{"accepted":false}"#.utf8), resp)
        }
        if path.contains("sendPrompt") {
            let nonce = request.httpBody.flatMap { try? JSONValue.decode($0) }?["clientNonce"]?.text ?? ""
            lock.withLock {
                recordedNonces.append(nonce)
            }
            if pausedNonces.contains(nonce) {
                let pauseObserver: CheckedContinuation<Void, Never>? = lock.withLock {
                    pausedReached.insert(nonce)
                    return pauseWaiters.removeValue(forKey: nonce)
                }
                pauseObserver?.resume()

                await withCheckedContinuation { cont in
                    let shouldResumeNow: Bool = lock.withLock {
                        if resumedBeforePause.remove(nonce) != nil {
                            return true
                        }
                        resumeWaiters[nonce] = cont
                        return false
                    }
                    if shouldResumeNow {
                        cont.resume()
                    }
                }
            }
            if failingNonces.contains(nonce) {
                let resp = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 500,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "application/json"]
                )!
                return (Data(#"{"error":"temporary failure"}"#.utf8), resp)
            }
            let body = """
            {"accepted":true,"entries":[{"id":"srv-\(nonce)","kind":"message","seq":1,"timestampMs":1000,"role":"user","content":"hi","clientNonce":"\(nonce)"}]}
            """
            let resp = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            return (Data(body.utf8), resp)
        }
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (Data("{}".utf8), resp)
    }
}

private extension TranscriptEntry {
    func withNonce(_ nonce: String) -> TranscriptEntry {
        var copy = self
        copy.clientNonce = nonce
        return copy
    }
}
