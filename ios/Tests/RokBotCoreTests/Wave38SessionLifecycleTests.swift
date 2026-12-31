import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave38MockTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) async throws -> (Int, Data)
    private let listAgentsCalls = OSAllocatedUnfairLock(initialState: 0)

    init(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, Data)) {
        self.handler = handler
    }

    var recordedListAgentsCalls: Int {
        listAgentsCalls.withLock { $0 }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let path = request.url?.path ?? ""
        if path == "/api/listAgents" {
            listAgentsCalls.withLock { $0 += 1 }
        }
        let (status, data) = try await handler(request)
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (data, response)
    }
}

@Suite("Wave 38 Session Lifecycle & Auth Epoch Tests")
struct Wave38SessionLifecycleTests {

    @MainActor
    private func makeSession(
        transport: Wave38MockTransport,
        secrets: InMemorySecretStore = InMemorySecretStore()
    ) async throws -> (AppSessionViewModel, InMemorySecretStore, PersistenceStore) {
        let http = RokBotHTTPClient(
            baseURL: URL(string: "http://host-a.rokbot-unit-test.invalid"),
            token: nil,
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: secrets, store: store)
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(5)
        while session.isBootstrapping && clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(!session.isBootstrapping)
        return (session, secrets, store)
    }

    @MainActor
    @Test("Stale handleUnauthorized captured before switchAccount does not sign out or wipe new credentials")
    func staleUnauthorizedIgnoredAfterSwitchAccount() async throws {
        let transport = Wave38MockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("connect/login") {
                return (
                    200,
                    Data(#"{"deviceId":"dev-alice","token":"tok-alice","gatewayUrl":"http://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                )
            }
            if path == "/api/listAgents" {
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            return (200, Data("{}".utf8))
        }

        let (session, secrets, store) = try await makeSession(transport: transport)

        try await session.login(
            hostURLString: "http://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: false
        )
        #expect(session.isPaired)
        let epochBeforeSwitch = session.sessionEpoch

        let bobAccount = SavedAccount(
            hostUrl: "http://host-b.rokbot-unit-test.invalid",
            username: "bob",
            displayName: "Bob",
            role: "member",
            deviceId: "dev-bob",
            preferTailcat: false
        )
        try secrets.saveSecret("tok-bob", forAccount: AppSessionViewModel.savedAccountTokenKey(for: bobAccount.id))
        var existingAccounts = await store.loadSavedAccounts()
        existingAccounts.append(bobAccount)
        try await store.saveSavedAccounts(existingAccounts)

        let switched = await session.switchAccount(bobAccount)
        #expect(switched)
        #expect(session.sessionEpoch > epochBeforeSwitch)
        #expect(session.hostProfile?.user?.username == "bob")

        // Stale 401 captured during Alice's epoch must be discarded.
        session.handleUnauthorized(expectedEpoch: epochBeforeSwitch)
        try await Task.sleep(for: .milliseconds(80))

        #expect(session.isPaired)
        #expect(session.hostProfile?.user?.username == "bob")
        #expect(session.toastMessage == nil)
        let activeHostId = try #require(session.hostProfile?.hostId)
        #expect(try secrets.loadSecret(forAccount: activeHostId) == "tok-bob")
        #expect(!session.isHandlingUnauthorized)
        #expect(!session.isSigningOut)

        await session.signOut(revokeOnHost: false)
    }

    @MainActor
    @Test("Stale handleUnauthorized captured before login does not sign out or wipe newly logged-in session")
    func staleUnauthorizedIgnoredAfterLogin() async throws {
        let transport = Wave38MockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("connect/login") {
                let host = req.url?.host ?? ""
                if host.contains("host-b") {
                    return (
                        200,
                        Data(#"{"deviceId":"dev-bob","token":"tok-bob","gatewayUrl":"http://host-b.rokbot-unit-test.invalid","user":{"username":"bob","displayName":"Bob","role":"admin"}}"#.utf8)
                    )
                }
                return (
                    200,
                    Data(#"{"deviceId":"dev-alice","token":"tok-alice","gatewayUrl":"http://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                )
            }
            if path == "/api/listAgents" {
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            return (200, Data("{}".utf8))
        }

        let (session, secrets, _) = try await makeSession(transport: transport)

        try await session.login(
            hostURLString: "http://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: false
        )
        let epochBeforeSecondLogin = session.sessionEpoch

        try await session.login(
            hostURLString: "http://host-b.rokbot-unit-test.invalid",
            username: "bob",
            password: "pw",
            preferTailcat: false
        )
        #expect(session.sessionEpoch > epochBeforeSecondLogin)
        #expect(session.isPaired)
        #expect(session.hostProfile?.user?.username == "bob")

        // Stale 401 from pre-login epoch must not wipe Bob's newly authenticated session.
        session.handleUnauthorized(expectedEpoch: epochBeforeSecondLogin)
        try await Task.sleep(for: .milliseconds(80))

        #expect(session.isPaired)
        #expect(session.hostProfile?.user?.username == "bob")
        #expect(session.toastMessage == nil)
        let bobHostId = try #require(session.hostProfile?.hostId)
        #expect(try secrets.loadSecret(forAccount: bobHostId) == "tok-bob")

        await session.signOut(revokeOnHost: false)
    }

    @MainActor
    @Test("Matching epoch unauthorized signs out once, deduplicates concurrent 401s, and resets flags")
    func matchingEpochUnauthorizedDeduplicatesAndSignsOut() async throws {
        let transport = Wave38MockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("connect/login") {
                return (
                    200,
                    Data(#"{"deviceId":"dev-alice","token":"tok-alice","gatewayUrl":"http://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                )
            }
            if path == "/api/listAgents" {
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            return (200, Data("{}".utf8))
        }

        let (session, secrets, _) = try await makeSession(transport: transport)

        try await session.login(
            hostURLString: "http://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: false
        )
        let hostId = try #require(session.hostProfile?.hostId)
        let activeEpoch = session.sessionEpoch

        // Trigger multiple concurrent 401s for the active epoch.
        session.handleUnauthorized(expectedEpoch: activeEpoch)
        #expect(session.isHandlingUnauthorized)
        session.handleUnauthorized(expectedEpoch: activeEpoch)
        session.handleUnauthorized(expectedEpoch: nil)

        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(3)
        while (session.isPaired || session.isHandlingUnauthorized) && clock.now < deadline {
            try await Task.sleep(for: .milliseconds(15))
        }

        #expect(!session.isPaired)
        #expect(session.hostProfile == nil)
        #expect(session.sessionEpoch > activeEpoch)
        #expect(!session.isHandlingUnauthorized)
        #expect(!session.isSigningOut)
        #expect(try secrets.loadSecret(forAccount: hostId) == nil)
    }

    @MainActor
    @Test("signOut cancels active foreground retry, deferred refresh, offline grace, and snapshot tasks cleanly")
    func signOutCancelsActiveRetryAndLifecycleTasks() async throws {
        let shouldFailListAgents = OSAllocatedUnfairLock(initialState: false)
        let transport = Wave38MockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("connect/login") {
                return (
                    200,
                    Data(#"{"deviceId":"dev-alice","token":"tok-alice","gatewayUrl":"http://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                )
            }
            if path == "/api/listAgents" {
                if shouldFailListAgents.withLock({ $0 }) {
                    return (500, Data(#"{"error":"transient"}"#.utf8))
                }
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            return (200, Data("{}".utf8))
        }

        let (session, _, _) = try await makeSession(transport: transport)

        try await session.login(
            hostURLString: "http://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: false
        )
        // Successful login schedules deferredRefreshTask and snapshotSaveTask.
        #expect(session.deferredRefreshTask != nil)
        #expect(session.snapshotSaveTask != nil)

        // Force refreshAll() failure to schedule foregroundRetryTask, plus offlineGraceTask.
        shouldFailListAgents.withLock { $0 = true }
        await session.refreshAll()
        session.evaluateOfflineGrace(state: .disconnected, isStale: true, isForeground: true)

        #expect(session.foregroundRetryTask != nil)
        #expect(session.offlineGraceTask != nil)

        let callsBeforeSignOut = transport.recordedListAgentsCalls
        let epochBeforeSignOut = session.sessionEpoch

        await session.signOut(revokeOnHost: false)

        #expect(!session.isPaired)
        #expect(session.sessionEpoch > epochBeforeSignOut)
        #expect(session.foregroundRetryTask == nil)
        #expect(session.deferredRefreshTask == nil)
        #expect(session.scenePhaseTask == nil)
        #expect(session.offlineGraceTask == nil)
        #expect(session.snapshotSaveTask == nil)
        #expect(!session.isSigningOut)

        // Wait past the 700ms first foreground retry delay to verify no cancelled retry fires.
        try await Task.sleep(for: .milliseconds(850))
        #expect(transport.recordedListAgentsCalls == callsBeforeSignOut)
    }
}
