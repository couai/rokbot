import Foundation
import os
import XCTest
@testable import RokBotCore

private final class DiagMockTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)

    init(handler: @escaping @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)) {
        self.handler = handler
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try await handler(request)
    }

    static func jsonResponse(url: URL, status: Int, body: String) -> (Data, HTTPURLResponse) {
        let resp = HTTPURLResponse(
            url: url,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (Data(body.utf8), resp)
    }
}

final class MobileReconnectAndDiagnosticsTests: XCTestCase {

    @MainActor
    func testReconnectNowShowsErrorAndKeepsOfflineUIWhenHealthFails() async throws {
        let shouldFail = OSAllocatedUnfairLock(initialState: false)
        let transport = DiagMockTransport { req in
            let url = req.url!
            let path = url.path
            if path.contains("connect/login") {
                return DiagMockTransport.jsonResponse(
                    url: url,
                    status: 200,
                    body: #"{"deviceId":"dev-1","token":"tok-1","gatewayUrl":"http://rokbot-unit-test.invalid","notificationUrl":"http://rokbot-unit-test.invalid/notifications/events"}"#
                )
            }
            if path == "/health" && shouldFail.withLock({ $0 }) {
                throw URLError(.timedOut)
            }
            return DiagMockTransport.jsonResponse(url: url, status: 200, body: #"{"ok":true,"initialized":true}"#)
        }

        let http = RokBotHTTPClient(baseURL: URL(string: "http://rokbot-unit-test.invalid"), token: "tok-1", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)

        // Finish restoring the empty store before login can save a profile for bootstrap to restore.
        let clock = ContinuousClock()
        let bootstrapDeadline = clock.now + .seconds(5)
        while session.isBootstrapping && clock.now < bootstrapDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        guard !session.isBootstrapping else {
            XCTFail("Session bootstrap did not finish before login")
            return
        }

        try await session.login(hostURLString: "http://rokbot-unit-test.invalid", username: "admin", password: "pw", preferTailcat: false)

        // Fail reconnect
        shouldFail.withLock { $0 = true }
        session.reconnectNow()
        // Wait for async Task inside reconnectNow()
        for _ in 0..<40 {
            if !session.isManualReconnecting { break }
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        XCTAssertFalse(session.isManualReconnecting)
        XCTAssertTrue(session.shouldShowOfflineUI)
        XCTAssertNotNil(session.lastReconnectError)
        XCTAssertNotNil(session.toastMessage)

        // Succeed reconnect
        shouldFail.withLock { $0 = false }
        session.reconnectNow()
        for _ in 0..<40 {
            if !session.isManualReconnecting { break }
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        XCTAssertFalse(session.isManualReconnecting)
        XCTAssertFalse(session.shouldShowOfflineUI)
        XCTAssertNil(session.lastReconnectError)
    }

    func testNetworkDiagnosticsAllOKAndRedaction() async throws {
        let transport = DiagMockTransport { req in
            let url = req.url!
            switch url.path {
            case "/local/speedtest/ping":
                return DiagMockTransport.jsonResponse(url: url, status: 200, body: #"{"ok":true}"#)
            case "/connect/status":
                return DiagMockTransport.jsonResponse(url: url, status: 200, body: #"{"connected":true}"#)
            case "/health":
                return DiagMockTransport.jsonResponse(url: url, status: 200, body: #"{"ok":true,"fullVersion":"0.1.24-native"}"#)
            case "/local/voice/status":
                return DiagMockTransport.jsonResponse(url: url, status: 200, body: #"{"available":true}"#)
            case "/local/speedtest/download":
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/octet-stream"])!
                return (Data(repeating: 0x42, count: 1024), resp)
            case "/local/speedtest/upload":
                return DiagMockTransport.jsonResponse(url: url, status: 200, body: #"{"bytes":262144,"ms":2}"#)
            default:
                return DiagMockTransport.jsonResponse(url: url, status: 404, body: #"{}"#)
            }
        }
        let http = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "secret-bearer-token-999", transport: transport)
        let rep = await RokBotNetworkDiagnostics.run(
            http: http,
            sseState: .connected,
            routeMode: "direct",
            sseProbe: { _, _ in
                DiagnosticCategoryResult(ok: true, status: 200, latencyMs: 12, detail: "SSE stream reachable")
            }
        )
        XCTAssertTrue(rep.ok)
        XCTAssertTrue(rep.api.ok)
        XCTAssertTrue(rep.sse.ok)
        XCTAssertTrue(rep.voiceWs.ok)
        XCTAssertTrue(rep.latency.ok)
        XCTAssertEqual(rep.latency.samplesMs.count, 3)
        XCTAssertEqual(rep.hostVersion, "0.1.24-native")

        let st = await RokBotNetworkDiagnostics.runSpeedtest(http: http)
        XCTAssertTrue(st.ok)
        XCTAssertNotNil(st.downloadMbps)
        XCTAssertNotNil(st.uploadMbps)

        let text = RokBotNetworkDiagnostics.formatReportText(rep, speedtest: st, appVersion: "1.26.0", deviceId: "dev-1")
        XCTAssertTrue(text.contains("API: OK"))
        XCTAssertTrue(text.contains("SSE: OK"))
        XCTAssertFalse(text.contains("secret-bearer-token-999"))

        let redacted = RokBotNetworkDiagnostics.redact("Authorization: Bearer abc123xyz token=pw999 \(String(repeating: "z", count: 55))")
        XCTAssertFalse(redacted.contains("abc123xyz"))
        XCTAssertFalse(redacted.contains("pw999"))
        XCTAssertTrue(redacted.contains("<redacted>"))
    }

    func testNetworkDiagnosticsLegacyFallbackAndUnauthorizedAndOffline() async throws {
        let legacyTransport = DiagMockTransport { req in
            let url = req.url!
            switch url.path {
            case "/local/speedtest/ping":
                return DiagMockTransport.jsonResponse(url: url, status: 404, body: #"{}"#)
            case "/health":
                return DiagMockTransport.jsonResponse(url: url, status: 200, body: #"{"ok":true,"version":"0.1.10"}"#)
            case "/connect/status":
                return DiagMockTransport.jsonResponse(url: url, status: 401, body: #"{"error":"unauthorized"}"#)
            case "/local/voice/status":
                return DiagMockTransport.jsonResponse(url: url, status: 404, body: #"{}"#)
            default:
                return DiagMockTransport.jsonResponse(url: url, status: 404, body: #"{}"#)
            }
        }
        let legacyHttp = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: legacyTransport)
        let authFailReport = await RokBotNetworkDiagnostics.run(
            http: legacyHttp,
            sseState: .disconnected,
            routeMode: "direct",
            sseProbe: { _, _ in DiagnosticCategoryResult(ok: false, status: 401, latencyMs: 10, detail: "HTTP 401") }
        )
        XCTAssertFalse(authFailReport.api.ok)
        XCTAssertEqual(authFailReport.api.status, 401)
        XCTAssertEqual(authFailReport.hostVersion, "0.1.10")
        XCTAssertFalse(authFailReport.voiceWs.ok)

        let offlineTransport = DiagMockTransport { _ in throw URLError(.cannotConnectToHost) }
        let offlineHttp = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: offlineTransport)
        let offlineReport = await RokBotNetworkDiagnostics.run(
            http: offlineHttp,
            sseState: .disconnected,
            routeMode: "direct",
            sseProbe: { _, _ in DiagnosticCategoryResult(ok: false, status: nil, latencyMs: 5, detail: "Connection refused") }
        )
        XCTAssertFalse(offlineReport.ok)
        XCTAssertFalse(offlineReport.api.ok)
        XCTAssertFalse(offlineReport.latency.ok)
    }
}
