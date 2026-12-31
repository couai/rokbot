import Foundation
import os
import Security
import Testing
@testable import RokBotCore

private final class SessionInvalidationRecorder: NSObject, URLSessionDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var invalidationCount = 0

    var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return invalidationCount
    }

    func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
        lock.lock()
        invalidationCount += 1
        lock.unlock()
    }
}

private final class OversizedLineSSEURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var _attempt = 0

    static func reset() {
        lock.lock()
        _attempt = 0
        lock.unlock()
    }

    static var attemptCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return _attempt
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let currentAttempt: Int = Self.lock.withLock {
            Self._attempt += 1
            return Self._attempt
        }

        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)

        if currentAttempt == 1 {
            // Valid initial frame followed by an oversized single line without newline (> 256 bytes).
            let validFrame = Data("event: ok-before-overflow\ndata: {\"step\":1}\n\n".utf8)
            client?.urlProtocol(self, didLoad: validFrame)

            let oversizedChunk = Data(("data: " + String(repeating: "A", count: 400)).utf8)
            client?.urlProtocol(self, didLoad: oversizedChunk)
        } else {
            let recoveryFrame = Data("event: recovered\ndata: {\"step\":2}\n\n".utf8)
            client?.urlProtocol(self, didLoad: recoveryFrame)
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {}
}

@Suite("Security & Resource Hardening Tests")
struct SecurityAndCacheHardeningTests {

    @Test("KeychainStore disables plaintext UserDefaults fallback outside iOS simulator")
    func keychainProductionGuardRejectsPlaintextFallback() throws {
        #if !targetEnvironment(simulator)
        #expect(KeychainStore.allowsPlaintextFallback == false)

        let suiteName = "rokbot.test.keychain.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let missingEntitlementOps = KeychainOperations(
            add: { _, _ in errSecMissingEntitlement },
            copyMatching: { _, _ in errSecMissingEntitlement },
            delete: { _ in errSecMissingEntitlement }
        )
        let store = KeychainStore(
            service: "dev.rokbot.test.guard",
            ops: missingEntitlementOps,
            fallbackDefaults: defaults
        )

        #expect(throws: RokBotError.self) {
            try store.saveSecret("top-secret-token", forAccount: "host-1")
        }
        #expect(defaults.string(forKey: store.fallbackKey(forAccount: "host-1")) == nil)

        // Pre-seed legacy fallback key; loadSecret must still fail rather than return plaintext.
        defaults.set("legacy-plaintext-secret", forKey: store.fallbackKey(forAccount: "host-1"))
        #expect(throws: RokBotError.self) {
            _ = try store.loadSecret(forAccount: "host-1")
        }

        #expect(throws: RokBotError.self) {
            try store.deleteSecret(forAccount: "host-1")
        }
        #else
        #expect(KeychainStore.allowsPlaintextFallback == true)
        #endif
    }

    @Test("KeychainStore removes any legacy fallback entry on successful Keychain save and delete")
    func keychainPurgesLegacyFallbackOnSuccess() throws {
        let suiteName = "rokbot.test.keychain.purge.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let backing = OSAllocatedUnfairLock<[String: Data]>(initialState: [:])
        let ops = KeychainOperations(
            add: { query, _ in
                let dict = query as NSDictionary
                let account = dict[kSecAttrAccount] as? String ?? ""
                let data = dict[kSecValueData] as? Data ?? Data()
                backing.withLock { $0[account] = data }
                return errSecSuccess
            },
            copyMatching: { query, result in
                let dict = query as NSDictionary
                let account = dict[kSecAttrAccount] as? String ?? ""
                guard let data = backing.withLock({ $0[account] }) else {
                    return errSecItemNotFound
                }
                result?.pointee = data as CFData
                return errSecSuccess
            },
            delete: { query in
                let dict = query as NSDictionary
                let account = dict[kSecAttrAccount] as? String ?? ""
                let removed = backing.withLock { $0.removeValue(forKey: account) }
                return removed == nil ? errSecItemNotFound : errSecSuccess
            }
        )

        let store = KeychainStore(service: "dev.rokbot.test.purge", ops: ops, fallbackDefaults: defaults)
        defaults.set("stale-plaintext", forKey: store.fallbackKey(forAccount: "host-2"))

        try store.saveSecret("real-keychain-token", forAccount: "host-2")
        #expect(defaults.string(forKey: store.fallbackKey(forAccount: "host-2")) == nil)
        #expect(try store.loadSecret(forAccount: "host-2") == "real-keychain-token")

        defaults.set("stale-plaintext-2", forKey: store.fallbackKey(forAccount: "host-2"))
        try store.deleteSecret(forAccount: "host-2")
        #expect(defaults.string(forKey: store.fallbackKey(forAccount: "host-2")) == nil)
        #expect(try store.loadSecret(forAccount: "host-2") == nil)
    }

    @Test("SSEStreamClient invalidates owned URLSession on stop and deinit without invalidating injected sessions")
    func sseOwnedSessionInvalidation() async throws {
        // 1. Owned session invalidated on stop()
        let stopRecorder = SessionInvalidationRecorder()
        let stopClient = SSEStreamClient(
            baseURL: URL(string: "http://127.0.0.1:18997")!,
            token: "tok",
            path: "/events",
            sessionFactory: {
                URLSession(configuration: .ephemeral, delegate: stopRecorder, delegateQueue: nil)
            }
        )
        await stopClient.stop()
        for _ in 0..<40 {
            if stopRecorder.count > 0 { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(stopRecorder.count == 1)

        // 2. Owned session invalidated on deinit even if stop() was not called
        let deinitRecorder = SessionInvalidationRecorder()
        do {
            let scopedClient = SSEStreamClient(
                baseURL: URL(string: "http://127.0.0.1:18997")!,
                token: "tok",
                path: "/events",
                sessionFactory: {
                    URLSession(configuration: .ephemeral, delegate: deinitRecorder, delegateQueue: nil)
                }
            )
            _ = await scopedClient.currentLastEventId()
        }
        for _ in 0..<40 {
            if deinitRecorder.count > 0 { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(deinitRecorder.count == 1)

        // 3. External caller-owned session is NOT invalidated by stop() or deinit
        let externalRecorder = SessionInvalidationRecorder()
        let externalSession = URLSession(configuration: .ephemeral, delegate: externalRecorder, delegateQueue: nil)
        defer { externalSession.invalidateAndCancel() }
        do {
            let borrowedClient = SSEStreamClient(
                baseURL: URL(string: "http://127.0.0.1:18997")!,
                token: "tok",
                path: "/events",
                session: externalSession
            )
            await borrowedClient.stop()
        }
        try await Task.sleep(nanoseconds: 40_000_000)
        #expect(externalRecorder.count == 0)
    }

    @Test("SSEStreamClient bounds lineBuffer and recovers cleanly when a stream line exceeds cap")
    func sseLineBufferCapAndRecovery() async throws {
        #expect(SSEStreamClient.defaultMaxLineBufferBytes == 4 * 1024 * 1024)
        OversizedLineSSEURLProtocol.reset()

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [OversizedLineSSEURLProtocol.self]
        let sse = SSEStreamClient(
            baseURL: URL(string: "http://127.0.0.1:18998")!,
            token: "tok",
            path: "/events",
            silenceTimeoutSeconds: 10,
            headerTimeoutSeconds: 5,
            maxLineBufferBytes: 256,
            sessionFactory: { URLSession(configuration: cfg) }
        )

        let events = OSAllocatedUnfairLock<[HostSSEEvent]>(initialState: [])
        await sse.setHandlers(
            onEvent: { ev in
                events.withLock { $0.append(ev) }
            },
            onState: { _ in },
            onUnauthorized: {}
        )

        await sse.start()
        for _ in 0..<80 {
            if events.withLock({ $0.contains(where: { $0.event == "recovered" }) }) {
                break
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        await sse.stop()

        let received = events.withLock { $0 }
        #expect(OversizedLineSSEURLProtocol.attemptCount >= 2)
        #expect(received.contains(where: { $0.event == "ok-before-overflow" }))
        #expect(received.contains(where: { $0.event == "recovered" }))
    }

    @Test("WebViewURLPolicy enforces paired HTTP/HTTPS origin + about:blank and strips ticket for external URLs")
    func webViewURLPolicyOriginAndTicketSanitization() {
        let pairedHTTPS = URL(string: "https://host.example.com/plugins/agy-remote/")!
        let pairedLoopback = URL(string: "http://127.0.0.1:41234/vnc.html?autoconnect=true")!

        // Allowed navigations
        #expect(WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "https://host.example.com/plugins/agy-remote/c/123"),
            pairedOrigin: pairedHTTPS
        ))
        #expect(WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "https://HOST.EXAMPLE.COM:443/other"),
            pairedOrigin: pairedHTTPS
        ))
        #expect(WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "http://127.0.0.1:41234/websockify"),
            pairedOrigin: pairedLoopback
        ))
        #expect(WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "about:blank"),
            pairedOrigin: pairedHTTPS
        ))

        // Blocked navigations
        #expect(!WebViewURLPolicy.isAllowedNavigation(url: nil, pairedOrigin: pairedHTTPS))
        #expect(!WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "https://evil.example.com/"),
            pairedOrigin: pairedHTTPS
        ))
        #expect(!WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "https://sub.host.example.com/"),
            pairedOrigin: pairedHTTPS
        ))
        #expect(!WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "http://host.example.com/"),
            pairedOrigin: pairedHTTPS
        ))
        #expect(!WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "http://127.0.0.1:9999/"),
            pairedOrigin: pairedLoopback
        ))
        #expect(!WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "https://user@host.example.com/"),
            pairedOrigin: pairedHTTPS
        ))
        #expect(!WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "file:///etc/passwd"),
            pairedOrigin: pairedHTTPS
        ))
        #expect(!WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "javascript:alert(1)"),
            pairedOrigin: pairedHTTPS
        ))
        #expect(!WebViewURLPolicy.isAllowedNavigation(
            url: URL(string: "data:text/html,<h1>hi</h1>"),
            pairedOrigin: pairedHTTPS
        ))

        // External ticket stripping
        let withTicketAndExtras = URL(string: "https://host.example.com/plugins/agy-remote/c/c1?theme=dark&ticket=secret-tok&lang=zh#top")!
        let sanitized1 = WebViewURLPolicy.externalSanitizedURL(withTicketAndExtras)
        #expect(sanitized1.absoluteString == "https://host.example.com/plugins/agy-remote/c/c1?theme=dark&lang=zh#top")

        let onlyTicket = URL(string: "https://host.example.com/plugin-ui/my-plugin/?Ticket=secret-tok")!
        let sanitized2 = WebViewURLPolicy.externalSanitizedURL(onlyTicket)
        #expect(sanitized2.absoluteString == "https://host.example.com/plugin-ui/my-plugin/")

        let withoutTicket = URL(string: "https://host.example.com/plugins/agy-remote/?theme=light")!
        #expect(WebViewURLPolicy.externalSanitizedURL(withoutTicket) == withoutTicket)
    }
}
