import Foundation
import Testing
@testable import RokBotCore

private final class MockTailcatRuntime: TailcatNativeRuntime, @unchecked Sendable {
    private let lock = NSLock()
    var isAvailable: Bool = true
    var generatedIdentity = #"{"private":"mock-priv","public":"mock-pub"}"#
    var startResultURL = "http://127.0.0.1:41234"
    var startPath = "direct"
    var lastConfigJSON: String?
    var startCalls = 0
    var stopCalls = 0
    private var nextHandle: Int32 = 1

    func generateIdentityJSON() -> String? {
        generatedIdentity
    }

    func startTunnel(configJSON: String) -> (handle: Int32, status: TailcatTunnelStatus?, error: String?) {
        lock.lock()
        defer { lock.unlock() }
        startCalls += 1
        lastConfigJSON = configJSON
        let h = nextHandle
        nextHandle += 1
        return (h, TailcatTunnelStatus(listening: true, state: "ready", path: startPath, localURL: startResultURL), nil)
    }

    func tunnelStatus(handle: Int32) -> TailcatTunnelStatus? {
        lock.lock()
        defer { lock.unlock() }
        return TailcatTunnelStatus(listening: true, state: "ready", path: startPath, localURL: startResultURL)
    }

    func stopTunnel(handle: Int32) {
        lock.lock()
        stopCalls += 1
        lock.unlock()
    }
}

private final class DualPathMockTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) throws -> (Data, HTTPURLResponse)

    init(_ handler: @escaping @Sendable (URLRequest) throws -> (Data, HTTPURLResponse)) {
        self.handler = handler
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try handler(request)
    }

    func resetConnections() {}
}

private func httpResp(_ url: URL, status: Int = 200) -> HTTPURLResponse {
    HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
}

@Suite("iOS Tailcat Dual-Path Discovery & Failover")
struct TailcatDualPathTests {
    private let validLink = "tailcat://connect/tc\(String(repeating: "a", count: 42))?port=8000"

    @Test("normalizes bare and full Tailcat links and rejects invalid links")
    func linkNormalization() {
        let bare = "tc\(String(repeating: "b", count: 42))"
        #expect(TailcatTunnelManager.normalizeLink(bare) == "tailcat://connect/\(bare)?port=8000")
        #expect(TailcatTunnelManager.normalizeLink(validLink) == validLink)
        #expect(TailcatTunnelManager.normalizeLink("http://example.com") == nil)
        #expect(TailcatTunnelManager.normalizeLink("tailcat://user:pass@connect/\(bare)?port=8000") == nil)
    }

    @Test("builds start config JSON with identity as nested object")
    func buildStartConfigObject() throws {
        let raw = TailcatTunnelManager.buildStartConfigJSON(
            link: validLink,
            identityJSON: #"{"private":"abc","public":"def"}"#
        )
        let data = try #require(raw?.data(using: .utf8))
        let obj = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(obj["mode"] as? String == "forward")
        #expect(obj["link"] as? String == validLink)
        let identity = try #require(obj["identity"] as? [String: Any])
        #expect(identity["private"] as? String == "abc")
    }

    @Test("decodes PairResponse, HostProfile, and SavedAccount with backward compatibility")
    func modelBackwardCompatibility() throws {
        let legacyProfileData = #"{"gatewayUrl":"https://prokbot.cosfoc.com","deviceId":"d1","pairedAt":100}"#.data(using: .utf8)!
        let profile = try JSONDecoder().decode(HostProfile.self, from: legacyProfileData)
        #expect(profile.tailcatLink == nil)
        #expect(profile.preferTailcat == true)

        let legacyAccountData = #"{"hostUrl":"https://prokbot.cosfoc.com","username":"admin"}"#.data(using: .utf8)!
        let acct = try JSONDecoder().decode(SavedAccount.self, from: legacyAccountData)
        #expect(acct.tailcatLink == nil)
        #expect(acct.preferTailcat == true)

        let pairData = """
        {
          "deviceId": "d1",
          "token": "tok-123456789012345678",
          "gatewayUrl": "https://prokbot.cosfoc.com",
          "tailcatLink": "\(validLink)",
          "tailcat": { "enabled": true, "link": "\(validLink)", "state": "ready", "external": true }
        }
        """.data(using: .utf8)!
        let pair = try JSONDecoder().decode(PairResponse.self, from: pairData)
        #expect(pair.tailcatLink == validLink)
        #expect(pair.tailcat?.enabled == true)
        #expect(pair.tailcat?.external == true)
    }

    @Test("HTTP client falls back seamlessly from Tailcat loopback to direct URL on failure")
    func httpClientTailcatFailover() async throws {
        let fallbackTriggered = OSAllocatedLockFlag()
        let transport = DualPathMockTransport { req in
            let url = req.url!
            if url.host == "127.0.0.1" {
                throw URLError(.cannotConnectToHost)
            }
            let payload = #"{"deviceId":"d1","connected":true,"needsModel":false}"#.data(using: .utf8)!
            return (payload, httpResp(url))
        }
        let client = RokBotHTTPClient(transport: transport)
        let direct = URL(string: "https://prokbot.cosfoc.com")!
        let local = URL(string: "http://127.0.0.1:41234")!
        await client.configureDualPath(directBaseURL: direct, tailcatBaseURL: local, token: "tok-123456789012345678")
        await client.setTailcatFailureHandler {
            fallbackTriggered.set()
        }

        let status = try await client.getConnectStatus()
        #expect(status.connected == true)
        #expect(await client.isUsingTailcat() == false)
        #expect(await client.currentBaseURL() == direct)
        try? await Task.sleep(nanoseconds: 50_000_000)
        #expect(fallbackTriggered.get() == true)
    }

    @Test("TailcatTunnelManager starts, probes, tracks direct path, and clears on stop")
    func managerLifecycle() async throws {
        let rt = MockTailcatRuntime()
        let secrets = InMemorySecretStore()
        let mgr = TailcatTunnelManager(runtime: rt, secrets: secrets)

        let started = try await mgr.startAndProbe(link: validLink, timeoutSeconds: 2) { url in
            url.absoluteString == "http://127.0.0.1:41234"
        }
        #expect(started?.localURL.absoluteString == "http://127.0.0.1:41234")
        #expect(await mgr.routeLabel(hasConfiguredLink: true, preferTailcat: true) == "tailcat-direct")
        #expect(rt.startCalls == 1)

        await mgr.stop()
        #expect(rt.stopCalls == 1)
    }
}

private final class OSAllocatedLockFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    func set() {
        lock.lock()
        value = true
        lock.unlock()
    }
    func get() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}
