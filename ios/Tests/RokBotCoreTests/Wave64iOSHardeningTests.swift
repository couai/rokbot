import Foundation
import os
import PDFKit
import Testing
@testable import RokBotCore

@Suite("Wave 64: iOS VoiceCall Reconnect/Fallback Guard, Off-Main PDFKit, Preview AudioSession Guard & LiveActivity Tail Pruning", .serialized)
struct Wave64iOSHardeningTests {

    // MARK: - P1 #2: VoiceCallEngine.isCallActive state transitions & fallback TTS audio session gating

    @MainActor
    @Test("P1-2: VoiceCallEngine.isCallActive and isCallActiveOffMain are false on .idle, .ended, and .error and gate fallback TTS")
    func voiceCallActiveFlagsGateFallbackTTSOnErrorAndEnded() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, isMain in
                events.withLock { $0.append((name, isMain)) }
            }

            let store = try PersistenceStore(databaseURL: nil)
            let http = RokBotHTTPClient(baseURL: URL(string: "http://rokbot-unit-test.invalid"), token: "tok-w64")
            let engine = VoiceCallEngine(http: http, store: store)

            #expect(engine.state == .idle)
            #expect(engine.isCallActive == false)
            #expect(engine.isCallActiveOffMain == false)

            for activeState: VoiceCallState in [.connecting, .listening, .userSpeaking, .botSpeaking] {
                engine.setCallIdentityForTesting(agentId: "bot-w64", callId: "call-w64", state: activeState)
                #expect(engine.isCallActive == true)
                #expect(engine.isCallActiveOffMain == true)
            }

            // Simulate fallback TTS while call is active -> permitted.
            if engine.isCallActive {
                await engine.prepareAudioSessionForFallbackTTS()
            }
            #expect(events.withLock { $0.contains(where: { $0.0.hasPrefix("fallbackTTS:") && !$0.1 }) })

            // Transition to .error -> isCallActive immediately drops to false; fallback TTS must NOT reactivate AVAudioSession.
            events.withLock { $0.removeAll() }
            engine.setCallIdentityForTesting(agentId: "bot-w64", callId: "call-w64", state: .error)
            #expect(engine.isCallActive == false)
            #expect(engine.isCallActiveOffMain == false)
            if engine.isCallActive {
                await engine.prepareAudioSessionForFallbackTTS()
            }
            #expect(events.withLock { $0.isEmpty })

            // Transition to .ended -> isCallActive remains false; fallback TTS must NOT reactivate AVAudioSession.
            engine.setCallIdentityForTesting(agentId: "bot-w64", callId: "call-w64", state: .ended)
            #expect(engine.isCallActive == false)
            #expect(engine.isCallActiveOffMain == false)
            if engine.isCallActive {
                await engine.prepareAudioSessionForFallbackTTS()
            }
            #expect(events.withLock { $0.isEmpty })
        }
    }

    // MARK: - P1 #3: Off-Main PDFDocument(url:) parsing & cancellation

    @MainActor
    @Test("P1-3: PDFDocument(url:) parses off MainActor in Task.detached and respects cancellation")
    func pdfDocumentParsesOffMainActor() async throws {
        let fm = FileManager.default
        let tempURL = fm.temporaryDirectory.appendingPathComponent("rokbot-w64-\(UUID().uuidString).pdf")
        defer { try? fm.removeItem(at: tempURL) }

        // Create a valid 2-page PDF on disk.
        let doc = PDFDocument()
        doc.insert(PDFPage(), at: 0)
        doc.insert(PDFPage(), at: 1)
        #expect(doc.write(to: tempURL))

        let parsedOffMain = OSAllocatedUnfairLock<Bool>(initialState: false)
        let loadTask = Task.detached(priority: .userInitiated) { () -> Int? in
            guard !Task.isCancelled else { return nil }
            parsedOffMain.withLock { $0 = !Thread.isMainThread }
            let loaded = PDFDocument(url: tempURL)
            guard !Task.isCancelled else { return nil }
            return loaded?.pageCount
        }
        let pageCount = await loadTask.value
        #expect(parsedOffMain.withLock { $0 } == true)
        #expect(pageCount == 2)

        // Cancelled task drops result before MainActor application.
        let gateStream = AsyncStream<Void>.makeStream()
        let cancelledApplied = OSAllocatedUnfairLock<Bool>(initialState: false)
        let cancelledTask = Task.detached(priority: .userInitiated) {
            for await _ in gateStream.stream { break }
            guard !Task.isCancelled else { return }
            _ = PDFDocument(url: tempURL)
            guard !Task.isCancelled else { return }
            await MainActor.run {
                guard !Task.isCancelled else { return }
                cancelledApplied.withLock { $0 = true }
            }
        }
        cancelledTask.cancel()
        gateStream.continuation.yield(())
        gateStream.continuation.finish()
        await cancelledTask.value
        #expect(cancelledApplied.withLock { $0 } == false)
    }

    // MARK: - P2 #1: Notification preview audio session guard against active VoiceCallEngine

    @MainActor
    @Test("P2-1: enqueueAudioSessionPreviewIfCallInactive skips audio session work when call is active and runs off-main when inactive")
    func notificationPreviewAudioSessionRespectsActiveVoiceCall() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, isMain in
                events.withLock { $0.append((name, isMain)) }
            }

            let store = try PersistenceStore(databaseURL: nil)
            let http = RokBotHTTPClient(baseURL: URL(string: "http://rokbot-unit-test.invalid"), token: "tok-w64")
            let engine = VoiceCallEngine(http: http, store: store)

            // 1. Inactive call (.idle): configure & deactivate both enqueue onto audioSessionQueue off MainActor.
            var completionRan = false
            let workRan = OSAllocatedUnfairLock<Bool>(initialState: false)
            let enqueuedIdle = engine.enqueueAudioSessionPreviewIfCallInactive(
                eventName: "notifPreview.activate",
                work: {
                    workRan.withLock { $0 = true }
                },
                onComplete: {
                    completionRan = true
                }
            )
            #expect(enqueuedIdle == true)

            for _ in 0..<50 {
                if completionRan && workRan.withLock({ $0 }) { break }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            #expect(workRan.withLock { $0 } == true)
            #expect(completionRan == true)

            let deactivatedIdle = engine.enqueueAudioSessionPreviewIfCallInactive(
                eventName: "notifPreview.deactivate",
                work: {}
            )
            #expect(deactivatedIdle == true)
            for _ in 0..<50 {
                if events.withLock({ $0.contains(where: { $0.0 == "notifPreview.deactivate" }) }) { break }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            let idleEvents = events.withLock { $0 }
            #expect(idleEvents.map(\.0) == ["notifPreview.activate", "notifPreview.deactivate"])
            #expect(idleEvents.allSatisfy { !$0.1 })

            // 2. Active call (.listening): returns false, never mutates AVAudioSession, and still runs onComplete gracefully.
            events.withLock { $0.removeAll() }
            engine.setCallIdentityForTesting(agentId: "bot-w64", callId: "call-w64", state: .listening)
            var activeCompletionRan = false
            let activeWorkRan = OSAllocatedUnfairLock<Bool>(initialState: false)
            let enqueuedWhileActive = engine.enqueueAudioSessionPreviewIfCallInactive(
                eventName: "notifPreview.activate",
                work: {
                    activeWorkRan.withLock { $0 = true }
                },
                onComplete: {
                    activeCompletionRan = true
                }
            )
            #expect(enqueuedWhileActive == false)
            #expect(activeCompletionRan == true)
            #expect(activeWorkRan.withLock { $0 } == false)

            let deactivateWhileActive = engine.enqueueAudioSessionPreviewIfCallInactive(
                eventName: "notifPreview.deactivate",
                work: {
                    activeWorkRan.withLock { $0 = true }
                }
            )
            #expect(deactivateWhileActive == false)
            try await Task.sleep(nanoseconds: 30_000_000)
            #expect(activeWorkRan.withLock { $0 } == false)
            #expect(events.withLock { $0.isEmpty })

            // 3. TOCTOU race: enqueued while .ended, then call becomes .connecting before audioSessionQueue runs -> skipped off-main!
            engine.setCallIdentityForTesting(agentId: "bot-w64", callId: "call-w64", state: .ended)
            let gate = DispatchSemaphore(value: 0)
            VoiceCallEngine.audioSessionQueue.async {
                gate.wait()
            }
            var raceCompletionRan = false
            let raceWorkRan = OSAllocatedUnfairLock<Bool>(initialState: false)
            let enqueuedRace = engine.enqueueAudioSessionPreviewIfCallInactive(
                eventName: "notifPreview.activate",
                work: {
                    raceWorkRan.withLock { $0 = true }
                },
                onComplete: {
                    raceCompletionRan = true
                }
            )
            #expect(enqueuedRace == true)
            engine.setCallIdentityForTesting(agentId: "bot-w64", callId: "call-w64-2", state: .connecting)
            gate.signal()

            for _ in 0..<50 {
                if raceCompletionRan { break }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            #expect(raceCompletionRan == true)
            #expect(raceWorkRan.withLock { $0 } == false)
            #expect(events.withLock { $0.isEmpty })
        }
    }

    // MARK: - P2 #3: LiveActivityOperationCoordinator tailTaskById pruning

    @MainActor
    @Test("P2-3: LiveActivityOperationCoordinator prunes finished tailTaskById entries on upsert, endActivity, and bumpAllGenerations")
    func liveActivityCoordinatorPrunesFinishedTailTasks() async throws {
        let coordinator = LiveActivityOperationCoordinator()
        #expect(coordinator.pendingTailTaskCountForTesting == 0)

        // 1. Single upsert operation removes tailTaskById[id] when finished.
        let singleTask = coordinator.enqueue(activityId: "run:bot-a") { gen in
            #expect(coordinator.isCurrent(generation: gen, for: "run:bot-a"))
            #expect(coordinator.hasPendingTailTaskForTesting(activityId: "run:bot-a") == true)
        }
        await singleTask.value
        #expect(coordinator.pendingTailTaskCountForTesting == 0)
        #expect(coordinator.hasPendingTailTaskForTesting(activityId: "run:bot-a") == false)

        // 2. Overlapping upsert-1 -> upsert-2 -> endActivity: superseded tasks do not clear newer tailTask,
        // and final endActivity prunes tailTaskById[id] on completion.
        var log: [String] = []
        var upsert1Started = false
        let t1 = coordinator.enqueue(activityId: "run:bot-b") { gen in
            upsert1Started = true
            log.append("start-1")
            try? await Task.sleep(nanoseconds: 25_000_000)
            if coordinator.isCurrent(generation: gen, for: "run:bot-b") {
                log.append("commit-1")
            } else {
                log.append("superseded-1")
            }
        }
        while !upsert1Started {
            await Task.yield()
        }

        let t2 = coordinator.enqueue(activityId: "run:bot-b") { _ in
            log.append("unexpected-2")
        }
        let endTask = coordinator.enqueue(activityId: "run:bot-b") { gen in
            #expect(coordinator.isCurrent(generation: gen, for: "run:bot-b"))
            #expect(coordinator.hasPendingTailTaskForTesting(activityId: "run:bot-b") == true)
            log.append("endActivity")
        }

        await t1.value
        // While endActivity hasn't finished (or right before it completes), t1 must never clear t2/endTask.
        _ = await t2.value
        await endTask.value

        #expect(log == ["start-1", "superseded-1", "endActivity"])
        #expect(coordinator.pendingTailTaskCountForTesting == 0)
        #expect(coordinator.hasPendingTailTaskForTesting(activityId: "run:bot-b") == false)

        // 3. bumpAllGenerations + drainAll also leaves tailTaskById completely pruned across ephemeral IDs.
        for idx in 0..<20 {
            let id = "run:ephemeral-\(idx)"
            coordinator.enqueue(activityId: id) { _ in
                try? await Task.sleep(nanoseconds: 5_000_000)
            }
        }
        coordinator.bumpAllGenerations()
        await coordinator.drainAll()
        #expect(coordinator.pendingTailTaskCountForTesting == 0)
    }
}
