import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave60MockTransport: HTTPTransport, @unchecked Sendable {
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

@Suite("Wave 60: iOS Media Cache Isolation, URL Hardening & Dictation Lifecycle", .serialized)
struct Wave60iOSHardeningTests {

    @MainActor
    private func makeSession(
        transport: Wave60MockTransport,
        secrets: InMemorySecretStore = InMemorySecretStore(),
        widgetDeckSuiteName: String? = WidgetDeckSharedStore.appGroupId,
        mediaDiskCache: MediaDiskCache = .shared,
        temporaryAttachmentDirectory: URL = FileManager.default.temporaryDirectory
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
            widgetDeckSuiteName: widgetDeckSuiteName,
            mediaDiskCache: mediaDiskCache,
            temporaryAttachmentDirectory: temporaryAttachmentDirectory
        )
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(5)
        while session.isBootstrapping && clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(!session.isBootstrapping)
        return (session, secrets, store)
    }

    // MARK: - P1 #2: Media Cache Key Scoping + SignOut / SwitchAccount Reset + WidgetDeck Immediate Unpaired

    @Test("P1-2: canonicalImageKey and videoThumbnailCacheKey scope both path and inline assets by hostKey")
    func mediaCacheKeysScopeByHostKey() async {
        let clientA = RokBotHTTPClient(baseURL: URL(string: "HTTPS://Alpha.Example.COM/"), token: "tok-a")
        let clientB = RokBotHTTPClient(baseURL: URL(string: "https://beta.example.com"), token: "tok-b")
        let unpaired = RokBotHTTPClient(baseURL: nil, token: nil)

        let hostA = clientA.currentHostCacheKeySync()
        let hostB = clientB.currentHostCacheKeySync()
        let hostUnpaired = unpaired.currentHostCacheKeySync()

        #expect(hostA == "https://alpha.example.com")
        #expect(hostB == "https://beta.example.com")
        #expect(hostUnpaired == "default")

        let imgA = MediaDiskCache.canonicalImageKey(
            hostKey: hostA,
            agentId: "bot-1",
            path: "/uploads/photo.png",
            name: "photo.png",
            sizeBytes: 1024,
            dataUrlLength: nil
        )
        let imgB = MediaDiskCache.canonicalImageKey(
            hostKey: hostB,
            agentId: "bot-1",
            path: "/uploads/photo.png",
            name: "photo.png",
            sizeBytes: 1024,
            dataUrlLength: nil
        )
        #expect(imgA != imgB)
        #expect(imgA.hasPrefix("https://alpha.example.com|bot-1|"))
        #expect(imgB.hasPrefix("https://beta.example.com|bot-1|"))

        let inlineA = MediaDiskCache.canonicalImageKey(
            hostKey: hostA,
            agentId: "bot-1",
            path: nil,
            name: "paste.png",
            sizeBytes: nil,
            dataUrlLength: 512
        )
        let inlineB = MediaDiskCache.canonicalImageKey(
            hostKey: hostB,
            agentId: "bot-1",
            path: nil,
            name: "paste.png",
            sizeBytes: nil,
            dataUrlLength: 512
        )
        #expect(inlineA != inlineB)

        let vidA = MediaDiskCache.videoThumbnailCacheKey(
            hostKey: hostA,
            agentId: "bot-1",
            pathOrId: "/uploads/clip.mp4",
            name: "clip.mp4"
        )
        let vidB = MediaDiskCache.videoThumbnailCacheKey(
            hostKey: hostB,
            agentId: "bot-1",
            pathOrId: "/uploads/clip.mp4",
            name: "clip.mp4"
        )
        #expect(vidA != vidB)
        #expect(vidA.hasPrefix("https://alpha.example.com|bot-1|"))
        #expect(vidB.hasPrefix("https://beta.example.com|bot-1|"))

        // Empty/whitespace hostKey falls back cleanly to "default" only when genuinely missing.
        #expect(MediaDiskCache.normalizedHostKey("   ") == "default")
    }

    @Test("P1-2: MediaDiskCache.clearAll removes cached images, posters, and videos")
    func mediaDiskCacheClearAllRemovesFiles() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-w60-disk-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let cache = MediaDiskCache(rootDirectory: dir)
        let imgKey = MediaDiskCache.stableKey(hostKey: "https://a.example", agentId: "bot-1", path: "/a.png", variant: "full")
        let posterKey = MediaDiskCache.videoThumbnailCacheKey(hostKey: "https://a.example", agentId: "bot-1", pathOrId: "/v.mp4", name: "v.mp4")
        let vidKey = MediaDiskCache.stableKey(hostKey: "https://a.example", agentId: "bot-1", path: "/v.mp4", variant: "video")

        cache.writeImageData(Data([0x89, 0x50, 0x4E, 0x47]), forKey: imgKey)
        cache.writePosterData(Data([0xFF, 0xD8, 0xFF, 0xE0]), forKey: posterKey)
        cache.writeVideoRange(Data(repeating: 0x11, count: 64), forKey: vidKey, offset: 0, totalSize: 64, contentType: "video/mp4")

        #expect(cache.readImageData(forKey: imgKey) != nil)
        #expect(cache.readPosterData(forKey: posterKey) != nil)
        #expect(cache.completedVideoFileURL(forKey: vidKey) != nil)

        cache.clearAll()

        #expect(cache.readImageData(forKey: imgKey) == nil)
        #expect(cache.readPosterData(forKey: posterKey) == nil)
        #expect(cache.completedVideoFileURL(forKey: vidKey) == nil)
        #expect(cache.videoMeta(forKey: vidKey) == nil)
    }

    @MainActor
    @Test("P1-2: switchAccount and signOut clear media caches and switchAccount writes unpaired WidgetDeck snapshot before refreshAll completes")
    func switchAccountAndSignOutResetMediaCachesAndWidgetSnapshot() async throws {
        let widgetSnapshotDuringRefresh = OSAllocatedUnfairLock<WidgetDeckSnapshot?>(initialState: nil)
        let widgetSuite = "w60-widget-\(UUID().uuidString)"
        let isolatedRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-w60-media-\(UUID().uuidString)", isDirectory: true)
        let isolatedMediaDir = isolatedRoot.appendingPathComponent("media", isDirectory: true)
        let isolatedTmpDir = isolatedRoot.appendingPathComponent("tmp", isDirectory: true)
        try FileManager.default.createDirectory(at: isolatedTmpDir, withIntermediateDirectories: true)
        let isolatedMediaCache = MediaDiskCache(rootDirectory: isolatedMediaDir)
        defer {
            UserDefaults(suiteName: widgetSuite)?.removePersistentDomain(forName: widgetSuite)
            isolatedMediaCache.clearAll()
            try? FileManager.default.removeItem(at: isolatedRoot)
        }

        let transport = Wave60MockTransport { req in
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
            if path == "/api/listAgents" && host.contains("host-b") {
                widgetSnapshotDuringRefresh.withLock { $0 = WidgetDeckSharedStore.load(suiteName: widgetSuite) }
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            if path == "/api/listAgents" {
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }

        let (session, _, _) = try await makeSession(
            transport: transport,
            widgetDeckSuiteName: widgetSuite,
            mediaDiskCache: isolatedMediaCache,
            temporaryAttachmentDirectory: isolatedTmpDir
        )
        var mediaCleanupCount = 0
        var widgetUpdateCount = 0
        session.mediaCacheCleanupHandler = {
            mediaCleanupCount += 1
        }
        session.onWidgetDeckUpdated = {
            widgetUpdateCount += 1
        }

        // Login to Host A, then Host B so both accounts exist in savedAccounts.
        try await session.login(
            hostURLString: "https://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: false
        )
        let accountA = try #require(session.savedAccounts.first(where: { $0.hostUrl.contains("host-a") }))

        try await session.login(
            hostURLString: "https://host-b.rokbot-unit-test.invalid",
            username: "bob",
            password: "pw",
            preferTailcat: false
        )
        let accountB = try #require(session.savedAccounts.first(where: { $0.hostUrl.contains("host-b") }))

        // Switch to Account A, seed paired WidgetDeckSnapshot + MediaDiskCache, then switch to Account B.
        #expect(await session.switchAccount(accountA) == true)

        let seededKey = MediaDiskCache.stableKey(hostKey: "https://host-a.rokbot-unit-test.invalid", agentId: "bot-a", path: "/secret.png", variant: "full")
        isolatedMediaCache.writeImageData(Data([0x01, 0x02, 0x03]), forKey: seededKey)
        #expect(isolatedMediaCache.readImageData(forKey: seededKey) != nil)

        let pairedDeck = WidgetDeckSnapshot(
            isPaired: true,
            generatedAtMs: 1_700_000_000_000,
            context: "workday",
            items: [
                WidgetDeckItem(
                    agentId: "bot-a",
                    name: "AliceBot",
                    tier: .unread,
                    statusKind: .unread,
                    preview: "Secret Host A preview",
                    unreadCount: 1,
                    deepLink: "rokbot-local://agent/bot-a"
                )
            ]
        )
        WidgetDeckSharedStore.save(pairedDeck, suiteName: widgetSuite)
        #expect(WidgetDeckSharedStore.load(suiteName: widgetSuite)?.isPaired == true)

        let cleanupBeforeSwitch = mediaCleanupCount
        let widgetUpdatesBeforeSwitch = widgetUpdateCount
        widgetSnapshotDuringRefresh.withLock { $0 = nil }

        let switched = await session.switchAccount(accountB)
        #expect(switched == true)
        #expect(mediaCleanupCount == cleanupBeforeSwitch + 1)
        #expect(widgetUpdateCount > widgetUpdatesBeforeSwitch)
        #expect(isolatedMediaCache.readImageData(forKey: seededKey) == nil)
        // Verify WidgetDeckSnapshot.unpaired() was written BEFORE refreshAll()'s /api/listAgents completed.
        let capturedMidSwitch = try #require(widgetSnapshotDuringRefresh.withLock { $0 })
        #expect(capturedMidSwitch.isPaired == false)
        #expect(capturedMidSwitch.items.isEmpty)

        // Seed again and verify signOut also clears MediaDiskCache + calls mediaCacheCleanupHandler.
        isolatedMediaCache.writeImageData(Data([0x04, 0x05, 0x06]), forKey: seededKey)
        let cleanupBeforeSignOut = mediaCleanupCount
        await session.signOut(revokeOnHost: false)
        #expect(mediaCleanupCount == cleanupBeforeSignOut + 1)
        #expect(isolatedMediaCache.readImageData(forKey: seededKey) == nil)
        #expect(WidgetDeckSharedStore.load(suiteName: widgetSuite)?.isPaired == false)
    }

    // MARK: - P1 #4: Update & Chat External Open URL Validation

    @Test("P1-4: WebViewURLPolicy validates update downloadUrl and itms-services OTA manifest URLs")
    func updateManifestURLValidation() throws {
        let validITMS = try #require(WebViewURLPolicy.safeAppUpdateTargetURL(
            provisioned: true,
            itmsServicesUrl: "itms-services://?action=download-manifest&url=https://updates.example.com/ios/manifest.plist",
            downloadUrl: "https://updates.example.com/ios/app.ipa"
        ))
        #expect(validITMS.scheme?.lowercased() == "itms-services")

        // Provisioned with non-HTTPS manifest url=, userinfo, duplicate url=, or non-itms scheme must fail closed.
        let rejectedITMS = [
            "itms-services://?action=download-manifest&url=http://updates.example.com/manifest.plist",
            "itms-services://?action=download-manifest&url=https://user:pass@updates.example.com/manifest.plist",
            "itms-services://user@host/?action=download-manifest&url=https://updates.example.com/manifest.plist",
            "itms-services://?action=download-manifest",
            "itms-services://?action=download-manifest&url=https://a.example/m.plist&url=https://b.example/m.plist",
            "javascript:alert(1)",
            "file:///tmp/manifest.plist",
        ]
        for bad in rejectedITMS {
            #expect(WebViewURLPolicy.safeAppUpdateTargetURL(
                provisioned: true,
                itmsServicesUrl: bad,
                downloadUrl: "https://updates.example.com/fallback.ipa"
            ) == nil)
        }

        // Non-provisioned (or nil itmsServicesUrl) validates downloadUrl via safeExternalBrowserURL and strips ticket=.
        let validDownload = try #require(WebViewURLPolicy.safeAppUpdateTargetURL(
            provisioned: false,
            itmsServicesUrl: "itms-services://?action=download-manifest&url=https://updates.example.com/manifest.plist",
            downloadUrl: "https://updates.example.com/download?ticket=secret123&channel=beta"
        ))
        #expect(validDownload.absoluteString == "https://updates.example.com/download?channel=beta")

        let rejectedDownloads = [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "itms-services://?action=download-manifest&url=https://updates.example.com/manifest.plist",
            "https://user:pass@updates.example.com/app.ipa",
            "mailto:support@example.com",
        ]
        for bad in rejectedDownloads {
            #expect(WebViewURLPolicy.safeAppUpdateTargetURL(
                provisioned: false,
                itmsServicesUrl: nil,
                downloadUrl: bad
            ) == nil)
        }
    }

    @Test("P1-4: ChatViewModel.safeExternalOpenURL and isAllowedExternalOpenURL reject userinfo, strip ticket=, and keep mailto:")
    func chatExternalOpenURLValidation() throws {
        let sanitizedHTTPS = try #require(ChatViewModel.safeExternalOpenURL(
            URL(string: "https://example.com/docs?ticket=secret-tok&page=2#sec")
        ))
        #expect(sanitizedHTTPS.absoluteString == "https://example.com/docs?page=2#sec")
        #expect(ChatViewModel.isAllowedExternalOpenURL(sanitizedHTTPS) == true)

        // Userinfo phishing URLs are rejected.
        #expect(ChatViewModel.safeExternalOpenURL(URL(string: "https://user@example.com/login")) == nil)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "https://user:pass@example.com/login")) == false)

        // Valid mailto: remains allowed; malformed mailto: is rejected.
        let mail = try #require(ChatViewModel.safeExternalOpenURL(URL(string: "mailto:support@example.com?subject=Hi")))
        #expect(mail.scheme?.lowercased() == "mailto")
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "mailto:")) == false)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "mailto://evil.example/user")) == false)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "javascript:alert(1)")) == false)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "file:///etc/passwd")) == false)
    }

    // MARK: - P2 #1: AudioHelper off-main async startDictationRecording, deinit cleanup & onDisappear dictation cancel

    @MainActor
    @Test("P2-1: AudioHelper.startDictationRecording does not synchronously block MainActor while audioSessionQueue is busy")
    func startDictationDoesNotBlockMainActor() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = OSAllocatedUnfairLock<[String]>(initialState: [])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, _ in
                events.withLock { $0.append(name) }
            }

            let helper = AudioHelper()
            let gate = DispatchSemaphore(value: 0)
            VoiceCallEngine.audioSessionQueue.async {
                events.withLock { $0.append("queue.blocked") }
                gate.wait()
                events.withLock { $0.append("queue.released") }
            }

            let startTask = Task { @MainActor in
                do {
                    try await helper.startDictationRecording()
                    _ = helper.stopDictationRecording()
                } catch {
                    // Headless/simulator AVAudioRecorder unavailability is acceptable; we verify non-blocking scheduling.
                }
            }

            // Wait until audioSessionQueue is blocked; MainActor must still run freely!
            for _ in 0..<50 {
                if events.withLock({ $0.contains("queue.blocked") }) { break }
                try await Task.sleep(nanoseconds: 5_000_000)
            }
            events.withLock { $0.append("main.unblocked") }
            gate.signal()

            await startTask.value
            let log = events.withLock { $0 }
            let blockedIdx = try #require(log.firstIndex(of: "queue.blocked"))
            let mainIdx = try #require(log.firstIndex(of: "main.unblocked"))
            let activateIdx = try #require(log.firstIndex(of: "dictation.activate"))
            #expect(blockedIdx < mainIdx)
            #expect(mainIdx < activateIdx)
        }
    }

    @MainActor
    @Test("P2-1: AudioHelper deinit cleans up active playback and observers without leaking")
    func audioHelperDeinitCleansUp() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, isMain in
                events.withLock { $0.append((name, isMain)) }
            }

            weak var weakHelper: AudioHelper?
            do {
                let helper = AudioHelper()
                weakHelper = helper
                let wav = VoiceCallToneSynthesizer.synthesizeWAV(kind: .connect)
                try await helper.playAudioDataAsync(wav, label: "Deinit Test")
                #expect(helper.isPlayingTTS == true)
            }
            #expect(weakHelper == nil)

            for _ in 0..<50 {
                if events.withLock({ $0.contains(where: { $0.0 == "audioHelper.deinit.deactivate" }) }) {
                    break
                }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            #expect(events.withLock { $0.contains(where: { $0.0 == "audioHelper.deinit.deactivate" && $0.1 == false }) })
        }
    }

    @MainActor
    @Test("P2-1: ChatViewModel.onDisappear cancels active dictation and preserves idle composerText")
    func chatViewModelOnDisappearCancelsDictation() async throws {
        try await withExclusiveAudioSessionQueue {
            let transport = Wave60MockTransport { _ in (200, Data("{}".utf8)) }
            let http = RokBotHTTPClient(baseURL: URL(string: "https://host-a.rokbot-unit-test.invalid"), token: "tok", transport: transport)
            let store = try PersistenceStore(databaseURL: nil)
            let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)
            let clock = ContinuousClock()
            let deadline = clock.now + .seconds(5)
            while session.isBootstrapping && clock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }

            let vm = ChatViewModel(agentId: "bot-1", session: session)
            vm.composerText = "Draft before dictation"
            vm.startDictationStreaming()
            vm.composerText = "Draft before dictation partial spoken text"

            vm.onDisappear()
            #expect(vm.composerText == "Draft before dictation")
            #expect(vm.audioHelper.isRecording == false)

            // Calling onDisappear again when NOT dictating must preserve subsequent user edits.
            vm.composerText = "New typed message"
            vm.onDisappear()
            #expect(vm.composerText == "New typed message")
        }
    }
}
