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
}
