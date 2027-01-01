import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave55MockTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) async throws -> (Int, Data)
    private let recordedURLs = OSAllocatedUnfairLock<[URL]>(initialState: [])

    init(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, Data)) {
        self.handler = handler
    }

    var urls: [URL] {
        recordedURLs.withLock { $0 }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if let u = request.url {
            recordedURLs.withLock { $0.append(u) }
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

private final class Wave55MockTailcatRuntime: TailcatNativeRuntime, @unchecked Sendable {
    private let lock = NSLock()
    var isAvailable: Bool = true
    var generatedIdentity = #"{"private":"mock-priv","public":"mock-pub"}"#
    var startResultURL = "http://127.0.0.1:41995"
    var startCalls = 0
    var stopCalls = 0
    var lastConfigJSON: String?
    private var nextHandle: Int32 = 1

    func generateIdentityJSON() -> String? {
        generatedIdentity
    }

    func startTunnel(configJSON: String) -> (handle: Int32, status: TailcatTunnelStatus?, error: String?) {
        lock.withLock {
            startCalls += 1
            lastConfigJSON = configJSON
            let h = nextHandle
            nextHandle += 1
            return (h, TailcatTunnelStatus(listening: true, state: "ready", path: "direct", localURL: startResultURL), nil)
        }
    }

    func tunnelStatus(handle: Int32) -> TailcatTunnelStatus? {
        lock.withLock {
            TailcatTunnelStatus(listening: true, state: "ready", path: "direct", localURL: startResultURL)
        }
    }

    func stopTunnel(handle: Int32) {
        lock.withLock {
            stopCalls += 1
        }
    }
}

@Suite("Wave 55: iOS Cookie/Storage Cleanup, Tailcat Switch, Bounded Library Upload & Fallback TTS Queue", .serialized)
struct Wave55iOSHardeningTests {

    @MainActor
    private func makeSession(
        transport: Wave55MockTransport,
        secrets: InMemorySecretStore = InMemorySecretStore(),
        tailcatRuntime: (any TailcatNativeRuntime)? = nil
    ) async throws -> (AppSessionViewModel, InMemorySecretStore, PersistenceStore) {
        let http = RokBotHTTPClient(
            baseURL: URL(string: "http://host-a.rokbot-unit-test.invalid"),
            token: nil,
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(
            http: http,
            secrets: secrets,
            store: store,
            tailcatRuntime: tailcatRuntime
        )
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(5)
        while session.isBootstrapping && clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(!session.isBootstrapping)
        return (session, secrets, store)
    }

    @MainActor
    @Test("P1-1: signOut() and switchAccount(_:) clear HTTPCookieStorage.shared and invoke websiteDataCleanupHandler")
    func webViewCookiesAndStorageClearedOnSignOutAndSwitchAccount() async throws {
        let transport = Wave55MockTransport { req in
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
        var webCleanupCalls = 0
        session.websiteDataCleanupHandler = {
            webCleanupCalls += 1
        }

        try await session.login(
            hostURLString: "http://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: false
        )
        #expect(session.isPaired)

        let cookieURL = URL(string: "http://host-a.rokbot-unit-test.invalid/")!
        let testCookie = try #require(HTTPCookie(properties: [
            .domain: "host-a.rokbot-unit-test.invalid",
            .path: "/",
            .name: "rokbot_session",
            .value: "secret-cookie-1",
            .originURL: cookieURL,
            .expires: Date().addingTimeInterval(3600),
        ]))
        HTTPCookieStorage.shared.setCookie(testCookie)
        #expect((HTTPCookieStorage.shared.cookies(for: cookieURL) ?? []).contains { $0.name == "rokbot_session" })

        let bobAccount = SavedAccount(
            hostUrl: "http://host-b.rokbot-unit-test.invalid",
            username: "bob",
            displayName: "Bob",
            role: "member",
            deviceId: "dev-bob",
            preferTailcat: false
        )
        try secrets.saveSecret("tok-bob", forAccount: AppSessionViewModel.savedAccountTokenKey(for: bobAccount.id))
        var accounts = await store.loadSavedAccounts()
        accounts.append(bobAccount)
        try await store.saveSavedAccounts(accounts)

        let switched = await session.switchAccount(bobAccount)
        #expect(switched)
        #expect(webCleanupCalls == 1)
        #expect((HTTPCookieStorage.shared.cookies(for: cookieURL) ?? []).isEmpty)

        // Seed another cookie before signOut and verify signOut clears both cookie storage and WebKit data hook.
        let cookieBURL = URL(string: "http://host-b.rokbot-unit-test.invalid/")!
        let cookieB = try #require(HTTPCookie(properties: [
            .domain: "host-b.rokbot-unit-test.invalid",
            .path: "/",
            .name: "rokbot_session_b",
            .value: "secret-cookie-2",
            .originURL: cookieBURL,
            .expires: Date().addingTimeInterval(3600),
        ]))
        HTTPCookieStorage.shared.setCookie(cookieB)
        #expect((HTTPCookieStorage.shared.cookies(for: cookieBURL) ?? []).count == 1)

        await session.signOut(revokeOnHost: false)
        #expect(webCleanupCalls == 2)
        #expect((HTTPCookieStorage.shared.cookies(for: cookieBURL) ?? []).isEmpty)
        #expect(!session.isPaired)
    }

    @MainActor
    @Test("P1-3: switchAccount(_:) starts Tailcat for tailcat-only saved accounts and never sets tailcat:// as directURL")
    func switchAccountTailcatOnlySavedAccount() async throws {
        let tcLink = "tailcat://connect/tc\(String(repeating: "c", count: 42))?port=8000"
        let mockRuntime = Wave55MockTailcatRuntime()
        mockRuntime.startResultURL = "http://127.0.0.1:41995"

        let transport = Wave55MockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("connect/login") {
                return (
                    200,
                    Data(#"{"deviceId":"dev-alice","token":"tok-alice","gatewayUrl":"http://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                )
            }
            if path == "/health" || path == "/api/health" {
                return (200, Data(#"{"ok":true,"initialized":true}"#.utf8))
            }
            if path == "/api/listAgents" {
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            return (200, Data("{}".utf8))
        }

        let (session, secrets, store) = try await makeSession(transport: transport, tailcatRuntime: mockRuntime)
        session.websiteDataCleanupHandler = {}

        try await session.login(
            hostURLString: "http://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: false
        )
        #expect(session.isPaired)

        let tcAccount = SavedAccount(
            hostUrl: tcLink,
            username: "tc-admin",
            displayName: "Tailcat Bot",
            role: "admin",
            deviceId: "dev-tc",
            tailcatLink: tcLink,
            preferTailcat: true
        )
        try secrets.saveSecret("tok-tc-only", forAccount: AppSessionViewModel.savedAccountTokenKey(for: tcAccount.id))
        var accounts = await store.loadSavedAccounts()
        accounts.append(tcAccount)
        try await store.saveSavedAccounts(accounts)

        let switched = await session.switchAccount(tcAccount)
        #expect(switched)
        #expect(mockRuntime.startCalls == 1)
        #expect(session.isTailcatActive)
        #expect(await session.http.currentDirectBaseURL() == nil)
        #expect(await session.http.currentBaseURL() == URL(string: "http://127.0.0.1:41995")!)
        #expect(await session.http.isUsingTailcat() == true)
        #expect(session.hostProfile?.gatewayUrl == tcLink)
        #expect(session.hostProfile?.tailcatLink == tcLink)
        #expect(transport.urls.allSatisfy { $0.scheme?.lowercased() != "tailcat" })

        await session.signOut(revokeOnHost: false)
    }

    @Test("P1-4: Bounded library file validation rejects >20 MiB pre-read, reads <=20 MiB off-main, and deletes temp files in defer")
    func boundedLibraryUploadValidationAndCleanup() async throws {
        #expect(LibraryUploadLimit.maxFileBytes == 20 * 1024 * 1024)

        let fm = FileManager.default
        let smallURL = fm.temporaryDirectory.appendingPathComponent("w55-small-\(UUID().uuidString).bin")
        let smallPayload = Data(repeating: 0x5A, count: 4096)
        try smallPayload.write(to: smallURL)

        let readBack = try await LibraryUploadLimit.readBoundedFileOffMain(
            at: smallURL,
            securityScoped: false,
            deleteTempFileOnFinish: true
        )
        #expect(readBack == smallPayload)
        #expect(!fm.fileExists(atPath: smallURL.path))

        // Create a sparse >20 MiB file without allocating 20+ MiB in memory, verify pre-read size check rejects and defer deletes it.
        let largeURL = fm.temporaryDirectory.appendingPathComponent("w55-oversized-\(UUID().uuidString).bin")
        fm.createFile(atPath: largeURL.path, contents: nil)
        do {
            let handle = try FileHandle(forWritingTo: largeURL)
            try handle.truncate(atOffset: UInt64(LibraryUploadLimit.maxFileBytes + 1))
            try handle.close()
        }

        await #expect(throws: LibraryUploadLimit.ReadError.fileTooLarge(
            actualBytes: Int64(LibraryUploadLimit.maxFileBytes + 1),
            maxBytes: LibraryUploadLimit.maxFileBytes
        )) {
            _ = try await LibraryUploadLimit.readBoundedFileOffMain(
                at: largeURL,
                securityScoped: false,
                deleteTempFileOnFinish: true
            )
        }
        #expect(!fm.fileExists(atPath: largeURL.path))
    }

    @MainActor
    @Test("P2-5: Fallback TTS audio session config serializes off-main on VoiceCallEngine.audioSessionQueue in FIFO order")
    func fallbackTTSAudioSessionQueueOrdering() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, isMain in
                events.withLock { $0.append((name, isMain)) }
            }

            let store = try PersistenceStore(databaseURL: nil)
            let http = RokBotHTTPClient(baseURL: URL(string: "http://localhost:8000"), token: "tok")
            let engine = VoiceCallEngine(http: http, store: store)

            // Enqueue a delayed sentinel on audioSessionQueue, switch route to bluetooth, then run fallback TTS prep.
            VoiceCallEngine.audioSessionQueue.async {
                Thread.sleep(forTimeInterval: 0.03)
                events.withLock { $0.append(("sentinel.done", Thread.isMainThread)) }
            }
            engine.applyAudioRoute(.bluetooth)
            await engine.prepareAudioSessionForFallbackTTS()

            let recorded = events.withLock { $0 }
            #expect(recorded.map(\.0) == ["sentinel.done", "applyAudioRoute:bluetooth", "fallbackTTS:bluetooth"])
            #expect(recorded.allSatisfy { !$0.1 })
        }
    }
}
