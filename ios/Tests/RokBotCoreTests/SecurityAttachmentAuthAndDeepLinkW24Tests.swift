import Foundation
import Testing
@testable import RokBotCore

private final class W24MockTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private let handler: @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    private var requests: [URLRequest] = []

    init(_ handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)) {
        self.handler = handler
    }

    var recordedRequests: [URLRequest] {
        lock.lock()
        defer { lock.unlock() }
        return requests
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        record(request)
        let (status, headers, data) = try handler(request)
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        return (data, resp)
    }

    func download(for request: URLRequest, to destinationURL: URL) async throws -> HTTPURLResponse {
        record(request)
        let (status, headers, data) = try handler(request)
        if (200...299).contains(status) {
            let dir = destinationURL.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try data.write(to: destinationURL, options: .atomic)
        }
        return HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
    }

    private func record(_ request: URLRequest) {
        lock.lock()
        requests.append(request)
        lock.unlock()
    }
}

private final class W24RedirectURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var _recordedRequests: [URLRequest] = []
    nonisolated(unsafe) private static var _redirectTargetByHost: [String: URL] = [:]

    static func configure(redirectFromHost: String, to target: URL) {
        lock.lock()
        _recordedRequests.removeAll()
        _redirectTargetByHost = [redirectFromHost.lowercased(): target]
        lock.unlock()
    }

    static var recordedRequests: [URLRequest] {
        lock.lock()
        defer { lock.unlock() }
        return _recordedRequests
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lock.withLock {
            Self._recordedRequests.append(request)
        }

        let currentHost = request.url?.host?.lowercased() ?? ""
        let target: URL? = Self.lock.withLock {
            Self._redirectTargetByHost.removeValue(forKey: currentHost)
        }

        if let target, let currentURL = request.url {
            let resp = HTTPURLResponse(
                url: currentURL,
                statusCode: 302,
                httpVersion: "HTTP/1.1",
                headerFields: ["Location": target.absoluteString]
            )!
            var redirected = URLRequest(url: target)
            if let fields = request.allHTTPHeaderFields {
                for (k, v) in fields {
                    redirected.setValue(v, forHTTPHeaderField: k)
                }
            }
            client?.urlProtocol(self, wasRedirectedTo: redirected, redirectResponse: resp)
            client?.urlProtocolDidFinishLoading(self)
            return
        }

        let okResp = HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/octet-stream"]
        )!
        client?.urlProtocol(self, didReceive: okResp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("ok-payload".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@Suite("Wave 24A Security: Attachment Auth Scoping & Deep Link Guards", .serialized)
struct SecurityAttachmentAuthAndDeepLinkW24Tests {

    @Test("isPairedHostURL matches paired base, direct, and tailcat origins while rejecting external or mismatched origins")
    func pairedHostURLOriginMatching() async {
        let client = RokBotHTTPClient()
        await client.configureDualPath(
            directBaseURL: URL(string: "https://host.example.com:8443"),
            tailcatBaseURL: URL(string: "http://127.0.0.1:41234"),
            token: "paired-tok"
        )

        #expect(await client.isPairedHostURL(URL(string: "https://HOST.EXAMPLE.COM:8443/local/attachments/stream?a=1")!) == true)
        #expect(await client.isPairedHostURL(URL(string: "http://127.0.0.1:41234/local/attachments/stream?a=1")!) == true)
        #expect(await client.isPairedHostURL(URL(string: "https://evil.example/a.png")!) == false)
        #expect(await client.isPairedHostURL(URL(string: "http://host.example.com:8443/a.png")!) == false)
        #expect(await client.isPairedHostURL(URL(string: "https://host.example.com:9443/a.png")!) == false)
        #expect(await client.isPairedHostURL(URL(string: "https://sub.host.example.com:8443/a.png")!) == false)
        #expect(await client.isPairedHostURL(URL(string: "https://user@host.example.com:8443/a.png")!) == false)
        #expect(await client.isPairedHostURL(URL(string: "/local/attachments/stream")!) == false)

        // Default-port normalization (443 for https, 80 for http)
        await client.configure(baseURL: URL(string: "https://default-https.example.com"), token: "tok")
        #expect(await client.isPairedHostURL(URL(string: "https://default-https.example.com:443/x")!) == true)
        #expect(await client.isPairedHostURL(URL(string: "https://default-https.example.com:8443/x")!) == false)

        await client.configure(baseURL: URL(string: "http://192.168.1.20"), token: "tok")
        #expect(await client.isPairedHostURL(URL(string: "http://192.168.1.20:80/x")!) == true)
    }

    @Test("RokBotHTTPClient omits Authorization for external attachment URLs while preserving it for paired Host and tailcat URLs")
    func attachmentDownloadsScopeBearerTokenToPairedOrigins() async throws {
        let transport = W24MockTransport { req in
            let path = req.url?.path ?? ""
            if path == "/local/attachments/stream" {
                return (200, ["Content-Type": "application/pdf"], Data("paired-stream".utf8))
            }
            return (200, ["Content-Type": "application/octet-stream"], Data("external-bytes".utf8))
        }

        let client = RokBotHTTPClient(transport: transport)
        let directBase = URL(string: "http://192.168.1.50:18990")!
        let tailcatBase = URL(string: "http://127.0.0.1:41234")!
        let token = "super-secret-bearer-token"
        await client.configureDualPath(directBaseURL: directBase, tailcatBaseURL: tailcatBase, token: token)

        // 1. External https://evil.example/... in downloadAttachmentToTempFile must NOT receive Authorization
        let evilFile = try await client.downloadAttachmentToTempFile(
            agentId: "bot-1",
            path: "https://evil.example/leak-check.pdf",
            filenameHint: "leak-check.pdf",
            sizeBytes: 14
        )
        defer { try? FileManager.default.removeItem(at: evilFile) }

        let evilReq = try #require(transport.recordedRequests.first { $0.url?.host == "evil.example" })
        #expect(evilReq.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(evilReq.value(forHTTPHeaderField: "x-rokbot-admin-password") == nil)

        // 2. Direct downloadURLToTempFile with caller-supplied auth headers to external URL must strip sensitive headers
        let directDest = FileManager.default.temporaryDirectory.appendingPathComponent("w24-ext-\(UUID().uuidString).bin")
        defer { try? FileManager.default.removeItem(at: directDest) }
        _ = try await client.downloadURLToTempFile(
            url: URL(string: "https://evil.example/direct-check.bin")!,
            headers: [
                "authorization": "Bearer \(token)",
                "X-RokBot-Admin-Password": "admin-pw",
                "Accept": "application/octet-stream",
            ],
            destinationURL: directDest
        )
        let directEvilReq = try #require(transport.recordedRequests.last { $0.url?.host == "evil.example" })
        #expect(directEvilReq.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "authorization" }) == false)
        #expect(directEvilReq.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "x-rokbot-admin-password" }) == false)
        #expect(directEvilReq.value(forHTTPHeaderField: "Accept") == "application/octet-stream")

        // 3. Relative path (/attachments/report.pdf) -> /local/attachments/stream on paired Host preserves Authorization
        let relFile = try await client.downloadAttachmentToTempFile(
            agentId: "bot-1",
            path: "/attachments/report.pdf",
            filenameHint: "report.pdf",
            sizeBytes: 13
        )
        defer { try? FileManager.default.removeItem(at: relFile) }

        let relReq = try #require(transport.recordedRequests.last {
            $0.url?.host == "127.0.0.1" && $0.url?.path == "/local/attachments/stream"
        })
        #expect(relReq.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)")

        // 4. Paired directBaseURL attachment download preserves Authorization
        let directPairedFile = try await client.downloadAttachmentToTempFile(
            agentId: "bot-1",
            path: "http://192.168.1.50:18990/local/attachments/stream?path=direct.pdf",
            filenameHint: "direct.pdf",
            sizeBytes: 13
        )
        defer { try? FileManager.default.removeItem(at: directPairedFile) }

        let directPairedReq = try #require(transport.recordedRequests.last { $0.url?.host == "192.168.1.50" })
        #expect(directPairedReq.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)")

        // 5. Paired tailcatBaseURL attachment download preserves Authorization
        let tailcatPairedDest = FileManager.default.temporaryDirectory.appendingPathComponent("w24-tc-\(UUID().uuidString).pdf")
        defer { try? FileManager.default.removeItem(at: tailcatPairedDest) }
        _ = try await client.downloadURLToTempFile(
            url: URL(string: "http://127.0.0.1:41234/local/attachments/stream?path=tc.pdf")!,
            headers: ["Authorization": "Bearer \(token)"],
            destinationURL: tailcatPairedDest
        )
        let tailcatPairedReq = try #require(transport.recordedRequests.last {
            $0.url?.host == "127.0.0.1" && ($0.url?.query?.contains("tc.pdf") == true)
        })
        #expect(tailcatPairedReq.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)")
    }

    @Test("resolveAttachmentStreamRequest omits Authorization for external URLs and preserves it for paired Host and tailcat URLs")
    func resolveAttachmentStreamRequestAuthScoping() async {
        let transport = W24MockTransport { _ in
            (200, [:], Data())
        }
        let client = RokBotHTTPClient(transport: transport)
        let token = "paired-stream-token"
        await client.configureDualPath(
            directBaseURL: URL(string: "https://paired.example.com"),
            tailcatBaseURL: URL(string: "http://127.0.0.1:41234"),
            token: token
        )

        let externalAtt = AttachmentRef(
            kind: "image",
            path: "https://evil.example/ext.png",
            name: "ext.png",
            mimeType: "image/png"
        )
        let extSpec = await client.resolveAttachmentStreamRequest(att: externalAtt, agentId: "bot-1")
        #expect(extSpec?.url.absoluteString == "https://evil.example/ext.png")
        #expect(extSpec?.headers.isEmpty == true)

        let directAtt = AttachmentRef(
            kind: "image",
            path: "https://paired.example.com/local/attachments/stream?path=direct.png",
            name: "direct.png",
            mimeType: "image/png"
        )
        let directSpec = await client.resolveAttachmentStreamRequest(att: directAtt, agentId: "bot-1")
        #expect(directSpec?.headers["Authorization"] == "Bearer \(token)")

        let tailcatAtt = AttachmentRef(
            kind: "image",
            path: "http://127.0.0.1:41234/local/attachments/stream?path=tc.png",
            name: "tc.png",
            mimeType: "image/png"
        )
        let tailcatSpec = await client.resolveAttachmentStreamRequest(att: tailcatAtt, agentId: "bot-1")
        #expect(tailcatSpec?.headers["Authorization"] == "Bearer \(token)")

        let relativeAtt = AttachmentRef(
            kind: "image",
            path: "/attachments/rel.png",
            name: "rel.png",
            mimeType: "image/png"
        )
        let relSpec = await client.resolveAttachmentStreamRequest(att: relativeAtt, agentId: "bot-1")
        #expect(relSpec?.url.path == "/local/attachments/stream")
        #expect(relSpec?.headers["Authorization"] == "Bearer \(token)")
    }

    @Test("URLSessionTransport strips Authorization and x-rokbot-admin-password on cross-origin 302 redirect while keeping same-origin auth")
    func urlSessionTransportStripsAuthOnCrossOriginRedirect() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [W24RedirectURLProtocol.self]

        // 1. Cross-origin 302 redirect via URLSessionTransport(configuration:) data(for:)
        let ownedTransport = URLSessionTransport(configuration: cfg)
        W24RedirectURLProtocol.configure(
            redirectFromHost: "paired.example.com",
            to: URL(string: "https://evil.example/steal")!
        )
        var req1 = URLRequest(url: URL(string: "https://paired.example.com/local/attachments/stream")!)
        req1.setValue("Bearer secret-tok", forHTTPHeaderField: "Authorization")
        req1.setValue("secret-admin", forHTTPHeaderField: "X-RokBot-Admin-Password")
        req1.setValue("keep-me", forHTTPHeaderField: "X-Custom-Header")

        let (data1, resp1) = try await ownedTransport.data(for: req1)
        #expect(resp1.statusCode == 200)
        #expect(String(data: data1, encoding: .utf8) == "ok-payload")

        let evilHit1 = try #require(W24RedirectURLProtocol.recordedRequests.first { $0.url?.host == "evil.example" })
        #expect(evilHit1.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "authorization" }) == false)
        #expect(evilHit1.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "x-rokbot-admin-password" }) == false)
        #expect(evilHit1.value(forHTTPHeaderField: "X-Custom-Header") == "keep-me")

        // 2. Cross-origin 302 redirect via injected delegate-less URLSession on download(for:to:)
        let customSession = URLSession(configuration: cfg)
        defer { customSession.invalidateAndCancel() }
        let borrowedTransport = URLSessionTransport(session: customSession)
        W24RedirectURLProtocol.configure(
            redirectFromHost: "paired.example.com",
            to: URL(string: "https://evil.example/steal-dl")!
        )
        let dest = FileManager.default.temporaryDirectory.appendingPathComponent("w24-redir-\(UUID().uuidString).bin")
        defer { try? FileManager.default.removeItem(at: dest) }
        var req2 = URLRequest(url: URL(string: "https://paired.example.com/local/attachments/stream?dl=1")!)
        req2.setValue("Bearer secret-tok", forHTTPHeaderField: "authorization")
        req2.setValue("secret-admin", forHTTPHeaderField: "x-rokbot-admin-password")

        let resp2 = try await borrowedTransport.download(for: req2, to: dest)
        #expect(resp2.statusCode == 200)

        let evilHit2 = try #require(W24RedirectURLProtocol.recordedRequests.first { $0.url?.host == "evil.example" })
        #expect(evilHit2.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "authorization" }) == false)
        #expect(evilHit2.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "x-rokbot-admin-password" }) == false)

        // 3. Same-origin 302 redirect preserves Authorization
        W24RedirectURLProtocol.configure(
            redirectFromHost: "paired.example.com",
            to: URL(string: "https://PAIRED.EXAMPLE.COM:443/local/attachments/blob")!
        )
        var req3 = URLRequest(url: URL(string: "https://paired.example.com/local/attachments/stream")!)
        req3.setValue("Bearer secret-tok", forHTTPHeaderField: "Authorization")

        let (_, resp3) = try await ownedTransport.data(for: req3)
        #expect(resp3.statusCode == 200)
        let sameOriginHit = try #require(W24RedirectURLProtocol.recordedRequests.last { $0.url?.path == "/local/attachments/blob" })
        #expect(sameOriginHit.value(forHTTPHeaderField: "Authorization") == "Bearer secret-tok")
    }

    @MainActor
    @Test("handleMarkdownDeepLink rejects .connect and handleDeepLink does not silently re-pair an already-paired session")
    func deepLinksNeverSilentlyRePair() async throws {
        let trustedToken = "trusted-session-token-123456"
        let trustedHost = "https://trusted.example.com"
        let transport = W24MockTransport { req in
            switch req.url?.path {
            case "/connect/login":
                return (
                    200,
                    [:],
                    Data(#"{"deviceId":"dev-trusted","token":"trusted-session-token-123456","gatewayUrl":"https://trusted.example.com"}"#.utf8)
                )
            case "/api/bootstrapSnapshot":
                return (200, [:], Data(#"{"agents":[]}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }
        let client = RokBotHTTPClient(transport: transport)
        let secrets = InMemorySecretStore()
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: secrets, store: store)

        try await session.login(
            hostURLString: trustedHost,
            username: "admin",
            password: "trusted-password",
            preferTailcat: false
        )
        let trustedProfile = try #require(session.hostProfile)
        #expect(session.isPaired == true)
        #expect(trustedProfile.gatewayUrl == trustedHost)
        #expect(try secrets.loadSecret(forAccount: trustedProfile.hostId) == trustedToken)

        // 1. Markdown .connect link must be completely rejected/ignored
        let mdConnect = URL(string: "rokbot://connect?url=https%3A%2F%2Fevil.example.com&token=attacker-token&auto=1")!
        #expect(AppSessionViewModel.parseMarkdownDeepLink(mdConnect) == nil)
        session.handleMarkdownDeepLink(mdConnect)
        try await Task.sleep(nanoseconds: 50_000_000)

        #expect(session.isPaired == true)
        #expect(session.isAutoPairing == false)
        #expect(session.hostProfile?.gatewayUrl == trustedHost)
        #expect(try secrets.loadSecret(forAccount: trustedProfile.hostId) == trustedToken)
        #expect(await client.currentBaseURL()?.absoluteString == trustedHost)
        #expect(await client.currentToken() == trustedToken)
        #expect(session.pendingConnectParams == nil)
        #expect(session.pendingConnectConfirmation == nil)

        // Safe in-app markdown route still works
        session.handleMarkdownDeepLink(URL(string: "rokbot://agent/bot-safe")!)
        #expect(session.activeChatAgentId == "bot-safe")

        // 2. OS deep link .connect?...&auto=1 targeting an attacker host must NOT silently re-pair
        let evilDeepLink = URL(string: "rokbot://connect?url=https%3A%2F%2Fevil.example.com&token=attacker-token&auto=1&tab=settings")!
        session.handleDeepLink(evilDeepLink)
        try await Task.sleep(nanoseconds: 50_000_000)

        #expect(session.isPaired == true)
        #expect(session.isAutoPairing == false)
        #expect(session.hostProfile?.gatewayUrl == trustedHost)
        #expect(try secrets.loadSecret(forAccount: trustedProfile.hostId) == trustedToken)
        #expect(await client.currentBaseURL()?.absoluteString == trustedHost)
        #expect(await client.currentToken() == trustedToken)
        #expect(session.pendingConnectParams?.url == "https://evil.example.com")
        #expect(session.pendingConnectConfirmation?.url == "https://evil.example.com")

        session.cancelPendingConnect()
        #expect(session.pendingConnectParams == nil)
        #expect(session.pendingConnectConfirmation == nil)

        // 3. OS deep link .connect?...&auto=1 targeting the SAME host with a swapped token must ALSO require confirmation
        let sameHostSwap = URL(string: "rokbot://connect?url=https%3A%2F%2Ftrusted.example.com&token=swapped-token&auto=1")!
        session.handleDeepLink(sameHostSwap)
        try await Task.sleep(nanoseconds: 50_000_000)

        #expect(try secrets.loadSecret(forAccount: trustedProfile.hostId) == trustedToken)
        #expect(await client.currentToken() == trustedToken)
        #expect(session.pendingConnectConfirmation?.token == "swapped-token")
        session.cancelPendingConnect()

        // 4. Tab-only .connect deep link still navigates without re-pairing
        session.handleDeepLink(URL(string: "rokbot://connect?tab=connectors")!)
        #expect(session.isConnectorsPresented == true)
        #expect(session.hostProfile?.gatewayUrl == trustedHost)
        #expect(try secrets.loadSecret(forAccount: trustedProfile.hostId) == trustedToken)
    }

    @MainActor
    @Test("Unpaired session requires explicit confirmPendingConnect() before pairing or writing Keychain on rokbot://connect?...&auto=1")
    func unpairedConnectDeepLinkRequiresExplicitConfirmation() async throws {
        let transport = W24MockTransport { req in
            switch req.url?.path {
            case "/api/bootstrapSnapshot":
                return (200, [:], Data(#"{"agents":[]}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }
        let client = RokBotHTTPClient(transport: transport)
        let secrets = InMemorySecretStore()
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: secrets, store: store)

        #expect(session.isPaired == false)
        #expect(session.hostProfile == nil)
        let initialAppearance = session.appearance

        let deepLink = URL(string: "rokbot://connect?url=https%3A%2F%2Fevil.example.com&token=attacker-token&auto=1&theme=dark")!
        session.handleDeepLink(deepLink)
        try await Task.sleep(nanoseconds: 50_000_000)

        // Must NOT silently pair, change appearance, configure HTTP, or write Keychain before confirmation
        #expect(session.isPaired == false)
        #expect(session.isAutoPairing == false)
        #expect(session.hostProfile == nil)
        #expect(session.appearance == initialAppearance)
        #expect(await client.currentBaseURL() == nil)
        #expect(await client.currentToken() == nil)
        #expect(session.pendingConnectParams?.url == "https://evil.example.com")
        #expect(session.pendingConnectParams?.token == "attacker-token")
        #expect(session.pendingConnectConfirmation?.url == "https://evil.example.com")
        #expect(session.pendingConnectConfirmation?.token == "attacker-token")
        #expect(transport.recordedRequests.isEmpty == true)

        // Canceling clears pending state without pairing
        session.cancelPendingConnect()
        #expect(session.pendingConnectParams == nil)
        #expect(session.pendingConnectConfirmation == nil)
        #expect(session.isPaired == false)
        #expect(session.hostProfile == nil)

        // Receiving again and explicitly calling confirmPendingConnect() proceeds with pairing + Keychain write
        session.handleDeepLink(deepLink)
        #expect(session.pendingConnectConfirmation?.url == "https://evil.example.com")
        #expect(session.isPaired == false)

        await session.confirmPendingConnect()

        let pairedProfile = try #require(session.hostProfile)
        #expect(session.isPaired == true)
        #expect(pairedProfile.gatewayUrl == "https://evil.example.com")
        #expect(try secrets.loadSecret(forAccount: pairedProfile.hostId) == "attacker-token")
        #expect(await client.currentBaseURL()?.absoluteString == "https://evil.example.com")
        #expect(await client.currentToken() == "attacker-token")
        #expect(session.pendingConnectConfirmation == nil)
        #expect(session.pendingConnectParams == nil)
        #expect(session.appearance == .dark)
    }
}
