import Foundation
import XCTest
@testable import RokBotCore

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
}
