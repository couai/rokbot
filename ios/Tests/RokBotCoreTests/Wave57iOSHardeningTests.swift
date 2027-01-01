import Foundation
import os
import RokBotLiveActivityKit
import Testing
@testable import RokBotCore

private final class Wave57MockTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) async throws -> (Int, Data)
    private let recordedRequests = OSAllocatedUnfairLock<[URLRequest]>(initialState: [])

    init(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, Data)) {
        self.handler = handler
    }

    var requests: [URLRequest] {
        recordedRequests.withLock { $0 }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        recordedRequests.withLock { $0.append(request) }
        let (status, data) = try await handler(request)
        let response = HTTPURLResponse(
            url: request.url ?? URL(string: "https://host-a.rokbot-unit-test.invalid")!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (data, response)
    }
}

@Suite("Wave 57: iOS WebView Origin Pinning, DataStore Gating & Session Boundary Cleanup", .serialized)
struct Wave57iOSHardeningTests {

    @MainActor
    private func makeSession(
        transport: Wave57MockTransport,
        secrets: InMemorySecretStore = InMemorySecretStore()
    ) async throws -> (AppSessionViewModel, InMemorySecretStore, PersistenceStore) {
        let http = RokBotHTTPClient(
            baseURL: URL(string: "https://host-a.rokbot-unit-test.invalid"),
            token: nil,
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(
            http: http,
            secrets: secrets,
            store: store
        )
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(5)
        while session.isBootstrapping && clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(!session.isBootstrapping)
        return (session, secrets, store)
    }

    @Test("Paired-origin helpers and VNC URL resolver pin dual-path origins and reject external or malformed targets")
    func vncAndPluginOriginPinning() async throws {
        let primary = URL(string: "https://host-a.rokbot-unit-test.invalid:8443")!
        let tailcat = URL(string: "http://127.0.0.1:41995")!
        let client = RokBotHTTPClient()
        await client.configureDualPath(directBaseURL: primary, tailcatBaseURL: tailcat, token: "tok-w57")

        let origins = await client.currentPairedOrigins()
        #expect(origins.count == 2)
        #expect(await client.isPairedOriginURL(URL(string: "https://host-a.rokbot-unit-test.invalid:8443/vnc/index.html")!))
        #expect(await client.isPairedOriginURL(URL(string: "http://127.0.0.1:41995/plugins/agy-remote/")!))
        #expect(await client.isPairedOriginURL(URL(string: "https://evil.example/vnc/")!) == false)
        #expect(await client.isPairedOriginURL(URL(string: "http://host-a.rokbot-unit-test.invalid:8443/vnc/")!) == false)
        #expect(await client.isPairedOriginURL(URL(string: "https://user@host-a.rokbot-unit-test.invalid:8443/vnc/")!) == false)

        // VNC resolver: relative path resolves against active Tailcat base, preserves percent-encoding, sets flags.
        let relVnc = try #require(RokBotHTTPClient.resolveVncURL(
            baseURL: tailcat,
            pairedOrigins: origins,
            path: "/vnc/vnc.html?path=websockify%2Fbox1%3Ftoken%3Dabc&encrypt=1",
            viewOnly: true
        ))
        #expect(relVnc.host == "127.0.0.1")
        #expect(relVnc.port == 41995)
        #expect(relVnc.absoluteString.contains("path=websockify%2Fbox1%3Ftoken%3Dabc"))
        #expect(relVnc.absoluteString.contains("encrypt=0"))
        #expect(relVnc.absoluteString.contains("view_only=true"))

        // Dual-path primary HTTPS VNC target is also permitted.
        let primaryVnc = try #require(RokBotHTTPClient.resolveVncURL(
            baseURL: tailcat,
            pairedOrigins: origins,
            path: "https://host-a.rokbot-unit-test.invalid:8443/vnc/vnc.html",
            viewOnly: false
        ))
        #expect(primaryVnc.scheme == "https")
        #expect(primaryVnc.absoluteString.contains("view_only=false"))

        // External, scheme-relative, non-HTTP(S), userinfo, and unpinned VNC inputs must be rejected.
        let badVncInputs = [
            "https://evil.example/vnc/vnc.html",
            "http://127.0.0.1:49999/vnc/vnc.html",
            "//evil.example/vnc/vnc.html",
            "\\\\evil.example\\vnc",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "https://attacker@host-a.rokbot-unit-test.invalid:8443/vnc/vnc.html",
        ]
        for bad in badVncInputs {
            #expect(RokBotHTTPClient.resolveVncURL(baseURL: tailcat, pairedOrigins: origins, path: bad) == nil)
        }
        #expect(RokBotHTTPClient.resolveVncURL(baseURL: nil, pairedOrigins: [], path: "https://host-a.rokbot-unit-test.invalid:8443/vnc/") == nil)

        // Plugin paired-host resolution rejects external ticket redirect targets while keeping resolveAbsoluteURL intact for media CDNs.
        #expect(await client.resolvePairedOriginURL(pathOrUrl: "/plugins/agy-remote/")?.host == "127.0.0.1")
        #expect(await client.resolvePairedOriginURL(pathOrUrl: "https://host-a.rokbot-unit-test.invalid:8443/plugin-ui/custom/") != nil)
        #expect(await client.resolvePairedOriginURL(pathOrUrl: "https://evil.example/plugins/agy-remote/?ticket=leak") == nil)
        #expect(await client.resolvePairedOriginURL(pathOrUrl: "//evil.example/plugins/agy-remote/") == nil)
        #expect(await client.resolveAbsoluteURL(pathOrUrl: "https://cdn.rokbot-unit-test.invalid/voice.mp3") != nil)

        // WebView navigation policy fails closed when pairedOrigins is empty and accepts about:blank + paired origins only.
        #expect(RokBotHTTPClient.isAllowedWebViewNavigation(url: URL(string: "about:blank"), pairedOrigins: origins))
        #expect(RokBotHTTPClient.isAllowedWebViewNavigation(url: URL(string: "https://host-a.rokbot-unit-test.invalid:8443/plugins/agy-remote/c/1"), pairedOrigins: origins))
        #expect(RokBotHTTPClient.isAllowedWebViewNavigation(url: URL(string: "http://127.0.0.1:41995/vnc/"), pairedOrigins: origins))
        #expect(!RokBotHTTPClient.isAllowedWebViewNavigation(url: URL(string: "https://evil.example/"), pairedOrigins: origins))
        #expect(!RokBotHTTPClient.isAllowedWebViewNavigation(url: URL(string: "https://host-a.rokbot-unit-test.invalid:8443/"), pairedOrigins: []))
    }

    @Test("Persistent WKWebsiteDataStore is granted only when both paired origin and agy-remote or coding-workbench path prefix match")
    func persistentPluginDataStoreGating() {
        let primary = URL(string: "https://host-a.rokbot-unit-test.invalid")!
        let tailcat = URL(string: "http://127.0.0.1:41995")!
        let origins = [primary, tailcat]

        // Allowed: paired origin + exact or subpath of /plugins/agy-remote or /plugins/coding-workbench.
        #expect(RokBotHTTPClient.shouldUsePersistentPluginDataStore(
            url: URL(string: "https://host-a.rokbot-unit-test.invalid/plugins/agy-remote")!,
            pairedOrigins: origins
        ))
        #expect(RokBotHTTPClient.shouldUsePersistentPluginDataStore(
            url: URL(string: "https://host-a.rokbot-unit-test.invalid/plugins/agy-remote/c/123?theme=dark")!,
            pairedOrigins: origins
        ))
        #expect(RokBotHTTPClient.shouldUsePersistentPluginDataStore(
            url: URL(string: "http://127.0.0.1:41995/plugins/coding-workbench/")!,
            pairedOrigins: origins
        ))
        #expect(RokBotHTTPClient.shouldUsePersistentPluginDataStore(
            url: URL(string: "http://127.0.0.1:41995/plugins/coding-workbench/c/t1")!,
            pairedOrigins: origins
        ))

        // Denied -> must fall back to .nonPersistent().
        let deniedURLs = [
            "https://evil.example/plugins/agy-remote/c/123",
            "https://evil.example/plugins/coding-workbench/",
            "https://host-a.rokbot-unit-test.invalid/plugin-ui/other/",
            "https://host-a.rokbot-unit-test.invalid/plugins/agy-remote-evil/",
            "https://host-a.rokbot-unit-test.invalid/proxy/plugins/agy-remote/",
            "https://host-a.rokbot-unit-test.invalid/plugins/agy-remote/../other/",
            "https://user@host-a.rokbot-unit-test.invalid/plugins/agy-remote/",
        ]
        for raw in deniedURLs {
            #expect(RokBotHTTPClient.shouldUsePersistentPluginDataStore(url: URL(string: raw)!, pairedOrigins: origins) == false)
        }
        #expect(RokBotHTTPClient.shouldUsePersistentPluginDataStore(
            url: URL(string: "https://host-a.rokbot-unit-test.invalid/plugins/agy-remote/")!,
            pairedOrigins: []
        ) == false)
    }

    @MainActor
    @Test("HomeViewModel.reset() clears agents and bumps liveActivitySyncRevision")
    func homeResetBumpsLiveActivitySyncRevision() async throws {
        let transport = Wave57MockTransport { _ in (200, Data("{}".utf8)) }
        let http = RokBotHTTPClient(baseURL: URL(string: "https://host-a.rokbot-unit-test.invalid"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let home = HomeViewModel(http: http, store: store)

        let runningBot = try #require(AgentSummary(json: .object([
            "id": .string("bot-1"),
            "name": .string("Nova"),
            "isRunning": .bool(true),
        ])))
        home.replaceRoster([runningBot])
        #expect(home.agents.count == 1)

        let revBeforeReset = home.liveActivitySyncRevision
        home.reset()
        #expect(home.agents.isEmpty)
        #expect(home.liveActivitySyncRevision != revBeforeReset)
    }

    @MainActor
    @Test("login(), performAutoConnect(), switchAccount(), and signOut() invoke WebView, LiveActivity, and APNs resync hooks")
    func sessionBoundaryCleanupAndApnsResync() async throws {
        let suiteName = "group.dev.rokbot.w57.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName) }

        let transport = Wave57MockTransport { req in
            let path = req.url?.path ?? ""
            let host = req.url?.host ?? ""
            if path.contains("connect/login") {
                if host.contains("host-b") {
                    return (
                        200,
                        Data(#"{"deviceId":"dev-b","token":"tok-b","gatewayUrl":"https://host-b.rokbot-unit-test.invalid","user":{"username":"bob","displayName":"Bob","role":"admin"}}"#.utf8)
                    )
                }
                return (
                    200,
                    Data(#"{"deviceId":"dev-a","token":"tok-a","gatewayUrl":"https://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                )
            }
            if path == "/api/listAgents" {
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }

        let (session, secrets, store) = try await makeSession(transport: transport)
        var webCleanupCount = 0
        var boundarySnapshots: [(paired: Bool, hostId: String?, baseHost: String?)] = []

        session.websiteDataCleanupHandler = {
            webCleanupCount += 1
        }
        session.sessionBoundaryResetHandler = { [weak session] in
            RokBotLiveActivityActionStore.clear(suiteName: suiteName)
            guard let session else { return }
            let baseHost = await session.http.currentBaseURL()?.host
            boundarySnapshots.append((
                paired: session.isPaired,
                hostId: session.hostProfile?.hostId,
                baseHost: baseHost
            ))
            if session.isPaired {
                _ = try? await session.http.registerPushDevice(
                    deviceToken: "deadbeef0102",
                    topic: "dev.rokbot.app",
                    sandbox: true
                )
            }
        }

        // 1. Initial login -> boundary hook runs once with Host A paired and triggers APNs push registration on Host A.
        try await session.login(
            hostURLString: "https://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: false
        )
        #expect(session.isPaired)
        #expect(boundarySnapshots.count == 1)
        #expect(boundarySnapshots[0].paired == true)
        #expect(boundarySnapshots[0].baseHost == "host-a.rokbot-unit-test.invalid")

        let hostAId = try #require(session.hostProfile?.hostId)

        // Seed a cookie + pending Live Activity action before re-login into Host B while paired.
        let cookieAURL = URL(string: "https://host-a.rokbot-unit-test.invalid/")!
        let cookieA = try #require(HTTPCookie(properties: [
            .domain: "host-a.rokbot-unit-test.invalid",
            .path: "/",
            .name: "rokbot_session",
            .value: "cookie-a",
            .originURL: cookieAURL,
            .expires: Date().addingTimeInterval(3600),
        ]))
        HTTPCookieStorage.shared.setCookie(cookieA)
        RokBotLiveActivityActionStore.enqueue(
            RokBotLiveActivityPendingAction(kind: .rejectApproval, agentId: "bot-a", entryId: "e1"),
            suiteName: suiteName
        )

        // 2. login() while already paired -> clears WebView cookies/storage, clears ActionStore, re-syncs APNs to Host B.
        try await session.login(
            hostURLString: "https://host-b.rokbot-unit-test.invalid",
            username: "bob",
            password: "pw",
            preferTailcat: false
        )
        #expect(webCleanupCount == 1)
        #expect((HTTPCookieStorage.shared.cookies(for: cookieAURL) ?? []).isEmpty)
        #expect(RokBotLiveActivityActionStore.consume(suiteName: suiteName) == nil)
        #expect(boundarySnapshots.count == 2)
        #expect(boundarySnapshots[1].paired == true)
        #expect(boundarySnapshots[1].hostId != hostAId)
        #expect(boundarySnapshots[1].baseHost == "host-b.rokbot-unit-test.invalid")

        // 3. switchAccount() back to Alice on Host A while isPaired == true -> triggers boundary hook + APNs resync to Host A.
        let aliceAccount = SavedAccount(
            hostUrl: "https://host-a.rokbot-unit-test.invalid",
            username: "alice",
            displayName: "Alice",
            role: "admin",
            deviceId: "dev-a",
            preferTailcat: false
        )
        try secrets.saveSecret("tok-a", forAccount: AppSessionViewModel.savedAccountTokenKey(for: aliceAccount.id))
        var accounts = await store.loadSavedAccounts()
        accounts.append(aliceAccount)
        try await store.saveSavedAccounts(accounts)

        RokBotLiveActivityActionStore.enqueue(
            RokBotLiveActivityPendingAction(kind: .endCall, agentId: "bot-b"),
            suiteName: suiteName
        )
        let switched = await session.switchAccount(aliceAccount)
        #expect(switched)
        #expect(webCleanupCount == 2)
        #expect(RokBotLiveActivityActionStore.consume(suiteName: suiteName) == nil)
        #expect(boundarySnapshots.count == 3)
        #expect(boundarySnapshots[2].paired == true)
        #expect(boundarySnapshots[2].baseHost == "host-a.rokbot-unit-test.invalid")

        // 4. performAutoConnect() with token -> clears WebView cookies/storage, clears ActionStore, triggers APNs resync to Host C.
        RokBotLiveActivityActionStore.enqueue(
            RokBotLiveActivityPendingAction(kind: .skipActiveStep, agentId: "bot-a"),
            suiteName: suiteName
        )
        await session.performAutoConnect(RokBotConnectUriParams(
            url: "https://host-c.rokbot-unit-test.invalid",
            token: "tok-c",
            auto: true
        ))
        #expect(webCleanupCount == 3)
        #expect(RokBotLiveActivityActionStore.consume(suiteName: suiteName) == nil)
        #expect(boundarySnapshots.count == 4)
        #expect(boundarySnapshots[3].paired == true)
        #expect(boundarySnapshots[3].baseHost == "host-c.rokbot-unit-test.invalid")

        // Verify registerPushDevice (PUT /local/device) fired on Host A, Host B, Host A, and Host C with their respective Bearer tokens.
        let pushRequests = transport.requests.filter { $0.httpMethod == "PUT" && $0.url?.path == "/local/device" }
        #expect(pushRequests.map { $0.url?.host } == [
            "host-a.rokbot-unit-test.invalid",
            "host-b.rokbot-unit-test.invalid",
            "host-a.rokbot-unit-test.invalid",
            "host-c.rokbot-unit-test.invalid",
        ])
        #expect(pushRequests.map { $0.value(forHTTPHeaderField: "Authorization") } == [
            "Bearer tok-a",
            "Bearer tok-b",
            "Bearer tok-a",
            "Bearer tok-c",
        ])

        // 5. signOut() -> clears WebView & ActionStore, invokes boundary hook with isPaired == false (no push-device call).
        RokBotLiveActivityActionStore.enqueue(
            RokBotLiveActivityPendingAction(kind: .toggleMute, agentId: "bot-c"),
            suiteName: suiteName
        )
        await session.signOut(revokeOnHost: false)
        #expect(webCleanupCount == 4)
        #expect(RokBotLiveActivityActionStore.consume(suiteName: suiteName) == nil)
        #expect(boundarySnapshots.count == 5)
        #expect(boundarySnapshots[4].paired == false)
        #expect(boundarySnapshots[4].hostId == nil)
        let pushRequestsAfterSignOut = transport.requests.filter { $0.httpMethod == "PUT" && $0.url?.path == "/local/device" }
        #expect(pushRequestsAfterSignOut.count == 4)
    }
}
