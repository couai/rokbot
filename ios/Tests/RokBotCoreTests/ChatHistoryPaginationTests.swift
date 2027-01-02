import Foundation
import XCTest
@testable import RokBotCore

private final class PaginationTestTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    var failNextOlder = false
    var newMessagesArrived = false
    var recordedBeforeSeqs: [Double?] = []

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let path = request.url?.path ?? ""
        var bodyObj: [String: Any] = [:]
        if let body = request.httpBody,
           let parsed = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
            bodyObj = parsed
        }

        if path.contains("openAgentWindowed") || path.contains("getAgentTranscriptWindow") {
            let beforeSeq = bodyObj["beforeSeq"] as? Double
            let shouldFail: Bool = lock.withLock {
                recordedBeforeSeqs.append(beforeSeq)
                if beforeSeq != nil && failNextOlder {
                    failNextOlder = false
                    return true
                }
                return false
            }
            if shouldFail {
                let resp = HTTPURLResponse(url: request.url!, statusCode: 503, httpVersion: "HTTP/1.1", headerFields: nil)!
                return (Data(#"{"error":"upstream timeout"}"#.utf8), resp)
            }

            let maxSeq: Int = lock.withLock { newMessagesArrived ? 262 : 260 }
            let endSeq = beforeSeq.map { Int($0) - 1 } ?? maxSeq
            let startSeq = max(1, endSeq - 79)
            var entries: [[String: Any]] = []
            if startSeq <= endSeq {
                for s in startSeq...endSeq {
                    entries.append([
                        "id": "m-\(s)",
                        "kind": "message",
                        "seq": s,
                        "timestampMs": 1_700_000_000_000 + s * 1000,
                        "role": s % 2 == 1 ? "user" : "assistant",
                        "content": "synthetic \(s)"
                    ])
                }
            }
            var payload: [String: Any] = ["entries": entries, "threadCounts": [:]]
            if startSeq > 1 {
                payload["nextBeforeSeq"] = startSeq
            }
            let data = try JSONSerialization.data(withJSONObject: payload)
            let resp = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            return (data, resp)
        }

        let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
        return (Data("{}".utf8), resp)
    }
}

final class ChatHistoryPaginationTests: XCTestCase {

    @MainActor
    func testMergeRefreshedWindowPreservesFreshNextBeforeSeqWhenCacheWasNotAuthoritative() {
        let cached = (50...130).map {
            TranscriptEntry(id: "m-\($0)", kind: "message", seq: Double($0), timestampMs: Double($0 * 1000), role: "assistant", content: "m \($0)")
        }
        let fresh = (53...132).map {
            TranscriptEntry(id: "m-\($0)", kind: "message", seq: Double($0), timestampMs: Double($0 * 1000), role: "assistant", content: "m \($0)")
        }

        let merged = ChatViewModel.mergeRefreshedWindow(
            existing: cached,
            fresh: fresh,
            existingNextBeforeSeq: nil,
            freshNextBeforeSeq: 53,
            existingCursorAuthoritative: false
        )
        XCTAssertEqual(merged.entries.map(\.id), (50...132).map { "m-\($0)" })
        XCTAssertEqual(merged.nextBeforeSeq, 53)
    }

    @MainActor
    func testContinuousPaginationRetryAndResumePreservingShiftedCache() async throws {
        let transport = PaginationTestTransport()
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)

        // Seed stale in-memory cache (178..257) while server has 181..260 (nextBeforeSeq = 181)
        let cached = (178...257).map {
            TranscriptEntry(id: "m-\($0)", kind: "message", seq: Double($0), timestampMs: Double($0 * 1000), role: "assistant", content: "synthetic \($0)")
        }
        session.updateTranscriptTailCache(agentId: "bot-pag", entries: cached)

        let vm = ChatViewModel(agentId: "bot-pag", session: session)
        await vm.onAppear()

        XCTAssertEqual(vm.nextBeforeSeq, 181)
        XCTAssertFalse(vm.windowReachesBoundary)

        // Transient failure must surface olderLoadError and keep cursor 181 retryable
        transport.failNextOlder = true
        await vm.loadOlderPage()
        XCTAssertEqual(vm.nextBeforeSeq, 181)
        XCTAssertFalse(vm.windowReachesBoundary)
        XCTAssertNotNil(vm.olderLoadError)

        // Retry same cursor 181 succeeds
        await vm.loadOlderPage()
        XCTAssertNil(vm.olderLoadError)
        XCTAssertEqual(vm.nextBeforeSeq, 101)

        // Foreground resume with new messages (261, 262) keeps paged history and cursor 101
        transport.newMessagesArrived = true
        await vm.refreshTailOnResume()
        XCTAssertEqual(vm.nextBeforeSeq, 101)
        XCTAssertTrue(vm.entries.contains(where: { $0.id == "m-262" }))
        XCTAssertTrue(vm.entries.contains(where: { $0.id == "m-101" }))

        // Load remaining pages down to seq 1
        await vm.loadOlderPage()
        XCTAssertEqual(vm.nextBeforeSeq, 21)
        await vm.loadOlderPage()
        XCTAssertNil(vm.nextBeforeSeq)
        XCTAssertTrue(vm.windowReachesBoundary)
        XCTAssertEqual(vm.entries.map(\.id), (1...262).map { "m-\($0)" })

        // Snapshot with nextBeforeSeq restores cursor; empty snapshot clears cursor
        let snapWithCursor = try! JSONValue.decode(Data("""
        {"type":"snapshot","activeAgentId":"bot-pag","entries":[{"id":"m-10","kind":"message","seq":10,"timestampMs":10000,"role":"user","content":"m10"}],"nextBeforeSeq":10}
        """.utf8))
        vm.applyTranscriptEventForTesting(HostSSEEvent(id: "s1", event: "message", channel: "transcript", payload: snapWithCursor, rawData: ""))
        XCTAssertEqual(vm.nextBeforeSeq, 10)
        XCTAssertFalse(vm.windowReachesBoundary)

        let emptySnap = try! JSONValue.decode(Data("""
        {"type":"snapshot","activeAgentId":"bot-pag","entries":[]}
        """.utf8))
        vm.applyTranscriptEventForTesting(HostSSEEvent(id: "s2", event: "message", channel: "transcript", payload: emptySnap, rawData: ""))
        XCTAssertNil(vm.nextBeforeSeq)
        XCTAssertTrue(vm.windowReachesBoundary)
        vm.onDisappear()
    }

    @MainActor
    func testHiddenOnlyPageHopAndNonAdvancingCursorGuard() async throws {
        final class HiddenAndNonAdvancingTransport: HTTPTransport, @unchecked Sendable {
            private let lock = NSLock()
            var olderCalls = 0

            func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let path = request.url?.path ?? ""
                var bodyObj: [String: Any] = [:]
                if let body = request.httpBody,
                   let parsed = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
                    bodyObj = parsed
                }
                if path.contains("openAgentWindowed") {
                    let payload: [String: Any] = [
                        "entries": [
                            ["id": "m-100", "kind": "message", "seq": 100, "timestampMs": 100_000, "role": "user", "content": "tail"]
                        ],
                        "nextBeforeSeq": 100
                    ]
                    let data = try JSONSerialization.data(withJSONObject: payload)
                    return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!)
                }
                if path.contains("getAgentTranscriptWindow") {
                    let beforeSeq = bodyObj["beforeSeq"] as? Double
                    lock.withLock { olderCalls += 1 }
                    if beforeSeq == 100 {
                        // Hidden-only page (tool-result / turn-started)
                        let payload: [String: Any] = [
                            "entries": [
                                ["id": "ts-80", "kind": "turn-started", "seq": 80, "timestampMs": 80_000],
                                ["id": "tr-81", "kind": "tool-result", "seq": 81, "timestampMs": 81_000]
                            ],
                            "nextBeforeSeq": 80
                        ]
                        let data = try JSONSerialization.data(withJSONObject: payload)
                        return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!)
                    } else {
                        // Returns visible message AND a non-advancing cursor (>= 80)
                        let payload: [String: Any] = [
                            "entries": [
                                ["id": "m-1", "kind": "message", "seq": 1, "timestampMs": 1_000, "role": "user", "content": "earliest"]
                            ],
                            "nextBeforeSeq": 80
                        ]
                        let data = try JSONSerialization.data(withJSONObject: payload)
                        return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!)
                    }
                }
                return (Data("{}".utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!)
            }
        }

        let transport = HiddenAndNonAdvancingTransport()
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)

        let vm = ChatViewModel(agentId: "bot-hidden", session: session)
        await vm.onAppear()
        XCTAssertEqual(vm.nextBeforeSeq, 100)

        await vm.loadOlderPage()
        XCTAssertEqual(transport.olderCalls, 2)
        XCTAssertNil(vm.nextBeforeSeq)
        XCTAssertTrue(vm.windowReachesBoundary)
        XCTAssertEqual(vm.entries.filter { $0.id == "m-1" || $0.id == "m-100" }.map(\.id), ["m-1", "m-100"])
        vm.onDisappear()
    }
}
