import AVFoundation
import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave62MockTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) async throws -> (Int, Data)
    private let recordedRequests = OSAllocatedUnfairLock<[URLRequest]>(initialState: [])

    init(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, Data)) {
        self.handler = handler
    }

    var requests: [URLRequest] {
        recordedRequests.withLock { $0 }
    }

    func clearRequests() {
        recordedRequests.withLock { $0.removeAll() }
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

private final class Wave62TailcatRuntime: TailcatNativeRuntime, @unchecked Sendable {
    private let lock = NSLock()
    var isAvailable: Bool = true
    var startResultURL = "http://127.0.0.1:42662"
    var startCalls = 0
    var stopCalls = 0
    private var nextHandle: Int32 = 62

    func generateIdentityJSON() -> String? {
        #"{"private":"w62-priv","public":"w62-pub"}"#
    }

    func startTunnel(configJSON: String) -> (handle: Int32, status: TailcatTunnelStatus?, error: String?) {
        lock.lock()
        defer { lock.unlock() }
        startCalls += 1
        let h = nextHandle
        nextHandle += 1
        return (h, TailcatTunnelStatus(listening: true, state: "ready", path: "direct", localURL: startResultURL), nil)
    }

    func tunnelStatus(handle: Int32) -> TailcatTunnelStatus? {
        TailcatTunnelStatus(listening: true, state: "ready", path: "direct", localURL: startResultURL)
    }

    func stopTunnel(handle: Int32) {
        lock.lock()
        stopCalls += 1
        lock.unlock()
    }
}

@Suite("Wave 62: iOS Tailcat Second Guard Revert, VoiceCall Route/Interruption Offload, BotDetail Deferred Task Cleanup", .serialized)
struct Wave62iOSHardeningTests {

    @MainActor
    private func makeSession(
        transport: Wave62MockTransport,
        secrets: InMemorySecretStore = InMemorySecretStore(),
        tailcatRuntime: (any TailcatNativeRuntime)? = nil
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

    // MARK: - P1 #1: scheduleTailcatActivation Second Guard Reverts http & SSE Credentials to directURL

    @MainActor
    @Test("P1-1: scheduleTailcatActivation reverts http and SSE credentials back to directURL when backgrounded after updateCredentials")
    func scheduleTailcatActivationSecondGuardRevertsHttpAndSSEToDirectURL() async throws {
        let tcLink = "tailcat://connect/tc\(String(repeating: "a", count: 42))?port=8000"
        let runtime = Wave62TailcatRuntime()
        runtime.startResultURL = "http://127.0.0.1:42662"

        let transport = Wave62MockTransport { req in
            let path = req.url?.path ?? ""
            let host = req.url?.host ?? ""
            if host == "127.0.0.1" && path == "/healthz" {
                return (200, Data(#"{"ok":true}"#.utf8))
            }
            if path.contains("connect/login") {
                return (
                    200,
                    Data(#"{"deviceId":"dev-tc62","token":"tok-tc-62-123456","gatewayUrl":"https://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                )
            }
            if path == "/api/listAgents" {
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }

        let (session, _, _) = try await makeSession(transport: transport, tailcatRuntime: runtime)
        let hookTriggered = OSAllocatedUnfairLock<Bool>(initialState: false)
        let observedSSEDuringHook = OSAllocatedUnfairLock<URL?>(initialState: nil)

        session.onTailcatSSECredentialsUpdatedForTesting = { [weak session] in
            guard let session else { return }
            let alreadyTriggered = hookTriggered.withLock { val -> Bool in
                let prev = val
                val = true
                return prev
            }
            guard !alreadyTriggered else { return }
            let status = await session.sseStreamStatusForTesting()
            observedSSEDuringHook.withLock { $0 = status.mainBaseURL }
            // Simulate app entering background right between SSE updateCredentials and the second guard.
            session.handleScenePhase(.background)
        }

        let stopsBefore = runtime.stopCalls
        try await session.login(
            hostURLString: "https://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: true,
            explicitTailcatLink: tcLink
        )

        for _ in 0..<100 {
            if hookTriggered.withLock({ $0 }) && runtime.stopCalls > stopsBefore {
                break
            }
            try await Task.sleep(nanoseconds: 10_000_000)
        }

        #expect(hookTriggered.withLock { $0 } == true)
        #expect(observedSSEDuringHook.withLock { $0 }?.absoluteString == "http://127.0.0.1:42662")

        // Give the second guard a brief moment to complete reverts and stop Tailcat.
        for _ in 0..<50 {
            let sse = await session.sseStreamStatusForTesting()
            let httpHost = await session.http.currentBaseURL()?.host
            if sse.mainBaseURL?.host == "host-a.rokbot-unit-test.invalid" &&
                sse.notifBaseURL?.host == "host-a.rokbot-unit-test.invalid" &&
                httpHost == "host-a.rokbot-unit-test.invalid" &&
                runtime.stopCalls > stopsBefore {
                break
            }
            try await Task.sleep(nanoseconds: 10_000_000)
        }

        #expect(session.isForegroundScene == false)
        #expect(session.isTailcatActive == false)
        #expect(runtime.stopCalls > stopsBefore)
        #expect(await session.tailcat.currentLocalURL() == nil)
        #expect(await session.http.currentBaseURL()?.host == "host-a.rokbot-unit-test.invalid")

        let sseAfterSecondGuard = await session.sseStreamStatusForTesting()
        #expect(sseAfterSecondGuard.mainPaused == true)
        #expect(sseAfterSecondGuard.notifPaused == true)
        #expect(sseAfterSecondGuard.mainBaseURL?.host == "host-a.rokbot-unit-test.invalid")
        #expect(sseAfterSecondGuard.notifBaseURL?.host == "host-a.rokbot-unit-test.invalid")

        // Returning to foreground cleanly re-activates Tailcat onto localURL.
        session.onTailcatSSECredentialsUpdatedForTesting = nil
        session.handleScenePhase(.active)
        for _ in 0..<100 {
            if session.isTailcatActive { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(session.isTailcatActive == true)
        let sseAfterForeground = await session.sseStreamStatusForTesting()
        #expect(sseAfterForeground.mainBaseURL?.absoluteString == "http://127.0.0.1:42662")
        #expect(sseAfterForeground.notifBaseURL?.absoluteString == "http://127.0.0.1:42662")

        await session.signOut(revokeOnHost: false)
    }

    // MARK: - P1 #2: VoiceCallEngine Route Change Interruption Guard & Off-Main Route Query / Engine Start

    @MainActor
    @Test("P1-2: handleAudioRouteChange never starts audioEngine while isAudioInterrupted is true")
    func voiceCallRouteChangeDoesNotRestartEngineWhileInterrupted() async throws {
        try await withExclusiveAudioSessionQueue {
            let engine = VoiceCallEngine(http: RokBotHTTPClient())
            engine.setCallIdentityForTesting(agentId: "bot-1", callId: "call-w62-int", state: .listening)
            engine.setAudioEngineForTesting(AVAudioEngine())

            let queueEvents = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, isMain in
                queueEvents.withLock { $0.append((name, isMain)) }
            }

            let engineStartCalls = OSAllocatedUnfairLock<Int>(initialState: 0)
            engine.onAudioEngineStartForTesting = {
                engineStartCalls.withLock { $0 += 1 }
            }
            var resumedCalls = 0
            engine.onAudioEngineResumedForTesting = {
                resumedCalls += 1
            }

            engine.handleAudioInterruption(began: true, shouldResume: false)
            #expect(engine.isAudioInterrupted == true)

            engine.handleAudioRouteChange(outputsContainSpeaker: true, outputsContainBluetooth: false)
            #expect(engine.outputRoute == .speaker)
            #expect(engine.isSpeakerOn == true)

            // Wait briefly for the async route query to run on audioSessionQueue.
            for _ in 0..<40 {
                if queueEvents.withLock({ $0.contains(where: { $0.0 == "route.queryAvailableInputs" }) }) {
                    break
                }
                try await Task.sleep(nanoseconds: 10_000_000)
            }

            let events = queueEvents.withLock { $0 }
            #expect(events.contains(where: { $0.0 == "route.queryAvailableInputs" && $0.1 == false }))
            #expect(!events.contains(where: { $0.0 == "routeChange.engineStart" }))
            #expect(engineStartCalls.withLock { $0 } == 0)
            #expect(resumedCalls == 0)
        }
    }

    @MainActor
    @Test("P1-2: handleAudioRouteChange offloads route query and audioEngine.start() to audioSessionQueue when active and not interrupted")
    func voiceCallRouteChangeOffloadsQueryAndEngineStartOffMain() async throws {
        try await withExclusiveAudioSessionQueue {
            let engine = VoiceCallEngine(http: RokBotHTTPClient())
            engine.setCallIdentityForTesting(agentId: "bot-1", callId: "call-w62-active", state: .listening)
            engine.setAudioEngineForTesting(AVAudioEngine())

            let queueEvents = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, isMain in
                queueEvents.withLock { $0.append((name, isMain)) }
            }

            let startIsMain = OSAllocatedUnfairLock<Bool?>(initialState: nil)
            engine.onAudioEngineStartForTesting = {
                startIsMain.withLock { $0 = Thread.isMainThread }
            }
            var resumedCalls = 0
            engine.onAudioEngineResumedForTesting = {
                resumedCalls += 1
            }

            engine.handleAudioRouteChange(outputsContainSpeaker: false, outputsContainBluetooth: false)
            #expect(engine.outputRoute == .earpiece)
            #expect(engine.isSpeakerOn == false)

            for _ in 0..<50 {
                if resumedCalls >= 1 && startIsMain.withLock({ $0 != nil }) {
                    break
                }
                try await Task.sleep(nanoseconds: 10_000_000)
            }

            let events = queueEvents.withLock { $0 }
            #expect(events.contains(where: { $0.0 == "route.queryAvailableInputs" && $0.1 == false }))
            #expect(events.contains(where: { $0.0 == "routeChange.engineStart" && $0.1 == false }))
            #expect(startIsMain.withLock { $0 } == false)
            #expect(resumedCalls == 1)

            // Rapid refreshAvailableAudioRoutes() followed by bluetooth route change must not clobber hasBluetoothAudio.
            engine.refreshAvailableAudioRoutes()
            engine.handleAudioRouteChange(outputsContainSpeaker: false, outputsContainBluetooth: true)
            try await Task.sleep(nanoseconds: 60_000_000)
            #expect(engine.hasBluetoothAudio == true)
            #expect(engine.outputRoute == .bluetooth)
        }
    }

    // MARK: - P2 #3: BotDetailViewModel.load() Deferred Task Cancellation & Deinit Cleanup

    @MainActor
    @Test("P2-3: BotDetailViewModel cancels deferred secondary fetches on reload, cancelDeferredLoad(), and deinit")
    func botDetailViewModelCancelsDeferredTaskOnReloadAndDeinit() async throws {
        let transport = Wave62MockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("connect/login") {
                return (
                    200,
                    Data(#"{"deviceId":"dev-w62","token":"tok-w62","gatewayUrl":"https://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                )
            }
            if path == "/local/agents/bot-w62" {
                return (200, Data(#"{"id":"bot-w62","name":"Bot W62"}"#.utf8))
            }
            if path == "/local/files" {
                return (200, Data(#"{"files":[{"name":"guide.md"}]}"#.utf8))
            }
            if path == "/local/connectors" {
                return (200, Data(#"{"connectors":[]}"#.utf8))
            }
            if path == "/local/agents/bot-w62/skills" {
                return (200, Data(#"{"skills":[{"id":"sk-1","name":"Skill 1"}]}"#.utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }

        let (session, _, _) = try await makeSession(transport: transport)
        try await session.login(
            hostURLString: "https://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: false
        )
        transport.clearRequests()
        let deferredPaths = ["/local/files", "/local/connectors", "/local/agents/bot-w62/skills"]

        // 1. Rapid reload() cancels first deferred task so secondary endpoints are fetched only once.
        do {
            let vm = BotDetailViewModel(agentId: "bot-w62", session: session)
            vm.deferredLoadDelayNanosecondsForTesting = 80_000_000
            await vm.load()
            #expect(vm.hasPendingDeferredLoadForTesting == true)
            await vm.load()
            #expect(vm.hasPendingDeferredLoadForTesting == true)

            for _ in 0..<60 {
                if !vm.hasPendingDeferredLoadForTesting { break }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            #expect(vm.hasPendingDeferredLoadForTesting == false)
            #expect(vm.libraryFiles.count == 1)
            #expect(vm.skills.count == 1)

            for p in deferredPaths {
                let count = transport.requests.filter { $0.url?.path == p }.count
                #expect(count == 1)
            }
        }

        // 2. cancelDeferredLoad() cancels pending deferred task before secondary fetches run.
        transport.clearRequests()
        do {
            let vm = BotDetailViewModel(agentId: "bot-w62", session: session)
            vm.deferredLoadDelayNanosecondsForTesting = 80_000_000
            await vm.load()
            #expect(vm.hasPendingDeferredLoadForTesting == true)
            vm.cancelDeferredLoad()
            #expect(vm.hasPendingDeferredLoadForTesting == false)

            try await Task.sleep(nanoseconds: 130_000_000)
            for p in deferredPaths {
                let count = transport.requests.filter { $0.url?.path == p }.count
                #expect(count == 0)
            }
        }

        // 3. deinit cancels pending deferred task before secondary fetches run.
        transport.clearRequests()
        do {
            var vm: BotDetailViewModel? = BotDetailViewModel(agentId: "bot-w62", session: session)
            vm?.deferredLoadDelayNanosecondsForTesting = 80_000_000
            await vm?.load()
            #expect(vm?.hasPendingDeferredLoadForTesting == true)
            vm = nil
            #expect(vm == nil)
        }
        try await Task.sleep(nanoseconds: 130_000_000)
        for p in deferredPaths {
            let count = transport.requests.filter { $0.url?.path == p }.count
            #expect(count == 0)
        }
    }
}
