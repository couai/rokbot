import Foundation
import os
import XCTest
@testable import RokBotCore

private final class R78OutboxTransport: HTTPTransport, @unchecked Sendable {
    private let sentNonces = OSAllocatedUnfairLock(initialState: [String]())

    var recordedSentNonces: [String] {
        sentNonces.withLock { $0 }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let path = request.url?.path ?? ""
        if path.contains("connect/login") {
            let resp = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            return (Data(#"{"deviceId":"dev-1","token":"tok-r78-test-token","gatewayUrl":"http://127.0.0.1:18991","notificationUrl":"http://127.0.0.1:18991/notifications/events"}"#.utf8), resp)
        }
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
            if let body = request.httpBody,
               let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
               let nonce = obj["clientNonce"] as? String {
                sentNonces.withLock { $0.append(nonce) }
            }
            let resp = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            return (Data(#"{"accepted":true,"entryId":"srv-1"}"#.utf8), resp)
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

private final class R78StallingHeaderURLProtocol: URLProtocol, @unchecked Sendable {
    private static let attemptCounter = OSAllocatedUnfairLock(initialState: 0)

    static func reset() {
        attemptCounter.withLock { $0 = 0 }
    }

    static var attemptCount: Int {
        attemptCounter.withLock { $0 }
    }

    private static func nextAttempt() -> Int {
        attemptCounter.withLock { value in
            value += 1
            return value
        }
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        let cur = Self.nextAttempt()
        if cur == 1 {
            // Intentionally never send response headers until cancelled by header timeout.
            return
        }
        guard let url = request.url,
              let response = HTTPURLResponse(
                url: url,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
              ) else {
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(":ping\n\nid: ev-1\ndata: {\"channel\":\"agents\",\"payload\":{}}\n\n".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class R78ForegroundFastReconnectTests: XCTestCase {

    func testDefaultHeaderTimeoutIsFast() {
        XCTAssertLessThanOrEqual(SSEStreamClient.defaultHeaderTimeoutSeconds, 10)
        XCTAssertEqual(SSEStreamClient.defaultHeaderTimeoutSeconds, 8)
    }

    func testSSEStreamClientTimesOutStalledHeadersAndReconnects() async throws {
        R78StallingHeaderURLProtocol.reset()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [R78StallingHeaderURLProtocol.self]
        let session = URLSession(configuration: cfg)

        let sse = SSEStreamClient(
            baseURL: URL(string: "http://127.0.0.1:18995")!,
            token: "tok",
            path: "/events",
            silenceTimeoutSeconds: 10,
            headerTimeoutSeconds: 1.0,
            session: session
        )

        let gotEvent = expectation(description: "reconnected after header timeout")
        let fulfilled = OSAllocatedUnfairLock(initialState: false)
        await sse.setHandlers(
            onEvent: { _ in
                let shouldFulfill = fulfilled.withLock { flag -> Bool in
                    if flag { return false }
                    flag = true
                    return true
                }
                if shouldFulfill {
                    gotEvent.fulfill()
                }
            },
            onState: { _ in },
            onUnauthorized: { }
        )

        await sse.start()
        await fulfillment(of: [gotEvent], timeout: 4.5)
        await sse.stop()
        XCTAssertGreaterThanOrEqual(R78StallingHeaderURLProtocol.attemptCount, 2)
    }

    @MainActor
    func testProcessOutboxQueueIgnoreBackoffFlushesImmediately() async throws {
        let transport = R78OutboxTransport()
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18991"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)

        try await session.login(hostURLString: "http://127.0.0.1:18991", username: "admin", password: "pw", preferTailcat: false)
        guard let hostId = session.hostProfile?.hostId else {
            XCTFail("Expected hostProfile after login")
            return
        }

        let futureBackoff = Date().timeIntervalSince1970 * 1000 + 60_000
        let item = OutboxItem(
            agentId: "bot-1",
            clientNonce: "nonce-r78",
            prompt: "hello",
            attempts: 1,
            nextAttemptAtMs: futureBackoff,
            isPermanentFailure: false
        )
        try await store.saveOutbox([item], hostId: hostId)

        // Normal flush respects future nextAttemptAtMs.
        await session.processOutboxQueue(ignoreBackoff: false)
        XCTAssertTrue(transport.recordedSentNonces.isEmpty)

        // Reconnect flush bypasses backoff immediately.
        await session.processOutboxQueue(ignoreBackoff: true)
        XCTAssertEqual(transport.recordedSentNonces, ["nonce-r78"])
        let remaining = await store.loadOutbox(hostId: hostId)
        XCTAssertTrue(remaining.isEmpty)
    }
}
