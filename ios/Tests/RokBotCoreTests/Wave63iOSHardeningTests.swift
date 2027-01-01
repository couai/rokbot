import Foundation
import os
import Testing
@testable import RokBotCore

@Suite("Wave 63: iOS Vault Expiring Clipboard, VoiceReplay AudioSession Offload, PersistenceStore knownTailKeys LRU Eviction", .serialized)
struct Wave63iOSHardeningTests {

    // MARK: - P2 #1: Local-only expiring clipboard for revealed Vault secrets

    @MainActor
    @Test("P2-1: RokBotSensitiveClipboard builds localOnly=true 120s-expiring payload and invokes copySecret")
    func sensitiveClipboardUsesLocalOnlyAnd120sExpiration() {
        let fixedNow = Date(timeIntervalSince1970: 1_700_000_000)
        let payload = RokBotSensitiveClipboard.makePayload(secret: "sk-vault-secret-123", now: fixedNow)
        #expect(payload.value == "sk-vault-secret-123")
        #expect(payload.localOnly == true)
        #expect(RokBotSensitiveClipboard.defaultExpirationInterval == 120)
        #expect(payload.expirationDate == fixedNow.addingTimeInterval(120))

        var captured: [RokBotSensitiveClipboard.CopyPayload] = []
        RokBotSensitiveClipboard.onCopyForTesting = { captured.append($0) }
        defer { RokBotSensitiveClipboard.onCopyForTesting = nil }

        RokBotSensitiveClipboard.copySecret("ghp_abc987", now: fixedNow)
        #expect(captured.count == 1)
        #expect(captured.first?.value == "ghp_abc987")
        #expect(captured.first?.localOnly == true)
        #expect(captured.first?.expirationDate == fixedNow.addingTimeInterval(120))
    }

    // MARK: - P2 #2: VoiceReplayController AVAudioSession offload & deactivation

    @MainActor
    @Test("P2-2: VoiceReplayAudioSessionCoordinator activates and deactivates off MainActor on audioSessionQueue in FIFO order")
    func voiceReplayAudioSessionRunsOffMainAndDeactivates() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, isMain in
                events.withLock { $0.append((name, isMain)) }
            }

            let coordinator = VoiceReplayAudioSessionCoordinator()
            // Deactivating before any activation is a no-op.
            coordinator.deactivateIfActive()
            #expect(coordinator.isAudioSessionActive == false)

            // Block audioSessionQueue briefly so FIFO ordering is deterministic.
            VoiceCallEngine.audioSessionQueue.async {
                Thread.sleep(forTimeInterval: 0.02)
                events.withLock { $0.append(("sentinel.done", Thread.isMainThread)) }
            }

            let activated = await coordinator.activateForReplay()
            #expect(activated == true)
            #expect(coordinator.isAudioSessionActive == true)

            coordinator.deactivateIfActive()
            #expect(coordinator.isAudioSessionActive == false)
            // Second deactivation when already inactive must be a no-op.
            coordinator.deactivateIfActive()

            for _ in 0..<50 {
                if events.withLock({ $0.contains(where: { $0.0 == "replay.deactivate" }) }) {
                    break
                }
                try await Task.sleep(nanoseconds: 10_000_000)
            }

            let recorded = events.withLock { $0 }
            #expect(recorded.map(\.0) == ["sentinel.done", "replay.activate", "replay.deactivate"])
            #expect(recorded.allSatisfy { !$0.1 })
        }
    }

    @MainActor
    @Test("P2-2: VoiceReplayAudioSessionCoordinator deactivates in FIFO order if stopped while activation is in-flight, and on deinit")
    func voiceReplayCoordinatorCancelsInFlightActivationAndDeactivatesOnDeinit() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, isMain in
                events.withLock { $0.append((name, isMain)) }
            }

            // 1. In-flight activation superseded by stop -> deactivateIfActive()
            do {
                let coordinator = VoiceReplayAudioSessionCoordinator()
                let gate = DispatchSemaphore(value: 0)
                VoiceCallEngine.audioSessionQueue.async {
                    gate.wait()
                }

                let activateTask = Task { @MainActor in
                    await coordinator.activateForReplay()
                }
                // Let activateTask enqueue replay.activate behind the gate.
                try await Task.sleep(nanoseconds: 20_000_000)
                coordinator.deactivateIfActive()
                gate.signal()

                let stillValid = await activateTask.value
                #expect(stillValid == false)
                #expect(coordinator.isAudioSessionActive == false)

                for _ in 0..<50 {
                    if events.withLock({ $0.count >= 2 }) {
                        break
                    }
                    try await Task.sleep(nanoseconds: 10_000_000)
                }
                let recorded = events.withLock { $0 }
                #expect(recorded.map(\.0) == ["replay.activate", "replay.deactivate"])
                #expect(recorded.allSatisfy { !$0.1 })
            }

            // 2. Active coordinator released without explicit stop deactivates on deinit
            events.withLock { $0.removeAll() }
            do {
                var coordinator: VoiceReplayAudioSessionCoordinator? = VoiceReplayAudioSessionCoordinator()
                let ok = await coordinator?.activateForReplay()
                #expect(ok == true)
                coordinator = nil
            }
            for _ in 0..<50 {
                if events.withLock({ $0.contains(where: { $0.0 == "replay.deactivate" }) }) {
                    break
                }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            let deinitRecorded = events.withLock { $0 }
            #expect(deinitRecorded.map(\.0) == ["replay.activate", "replay.deactivate"])
            #expect(deinitRecorded.allSatisfy { !$0.1 })
        }
    }

    // MARK: - P2 #3: PersistenceStore.pruneTailLRU evicts deleted keys from knownTailKeys

    @Test("P2-3: PersistenceStore.pruneTailLRU evicts pruned agent keys from knownTailKeys after commit and re-triggers prune on re-save")
    func persistenceStorePruneTailLRUEvictsKnownTailKeys() async throws {
        let store = try PersistenceStore(databaseURL: nil)
        let hostA = "host-a"
        let hostB = "host-b"

        // Save 2 entries on hostB that must remain untouched.
        try await store.saveTail(
            [TranscriptEntry(id: "b1", kind: "message", role: "user", content: "b1")],
            hostId: hostB,
            agentId: "other-1"
        )
        try await store.saveTail(
            [TranscriptEntry(id: "b2", kind: "message", role: "user", content: "b2")],
            hostId: hostB,
            agentId: "other-2"
        )

        // Save 35 distinct agents on hostA with strictly increasing timestamps so bot-0..bot-4 are oldest.
        for i in 0..<35 {
            try await store.saveTail(
                [TranscriptEntry(id: "m-\(i)", kind: "message", role: "user", content: "msg \(i)")],
                hostId: hostA,
                agentId: "bot-\(i)"
            )
            // Small sleep ensures distinct last_accessed timestamps for deterministic LRU order.
            try await Task.sleep(nanoseconds: 1_500_000)
        }

        #expect(await store.tailCount(hostId: hostA) == 30)
        #expect(await store.tailCount(hostId: hostB) == 2)
        #expect(await store.knownTailKeysCountForTesting() == 32)

        // Verify knownTailKeys matches the exact rows remaining in tail_cache.
        var evictedIds: [String] = []
        var retainedIds: [String] = []
        for i in 0..<35 {
            let agentId = "bot-\(i)"
            let loaded = await store.loadTail(hostId: hostA, agentId: agentId)
            let hasKey = await store.hasKnownTailKeyForTesting(hostId: hostA, agentId: agentId)
            if loaded.isEmpty {
                evictedIds.append(agentId)
                #expect(hasKey == false)
            } else {
                retainedIds.append(agentId)
                #expect(hasKey == true)
            }
        }
        #expect(evictedIds.count == 5)
        #expect(retainedIds.count == 30)
        #expect(await store.hasKnownTailKeyForTesting(hostId: hostB, agentId: "other-1") == true)
        #expect(await store.hasKnownTailKeyForTesting(hostId: hostB, agentId: "other-2") == true)

        // Re-saving an evicted key must be recognized as a new key, immediately prune back to 30,
        // and keep knownTailKeysCountForTesting() == 32.
        let resurrected = try #require(evictedIds.first)
        try await Task.sleep(nanoseconds: 1_500_000)
        try await store.saveTail(
            [TranscriptEntry(id: "resurrected", kind: "message", role: "user", content: "back")],
            hostId: hostA,
            agentId: resurrected
        )
        #expect(await store.tailCount(hostId: hostA) == 30)
        #expect(await store.knownTailKeysCountForTesting() == 32)
        #expect(await store.hasKnownTailKeyForTesting(hostId: hostA, agentId: resurrected) == true)
        #expect(await store.loadTail(hostId: hostA, agentId: resurrected).map(\.id) == ["resurrected"])
    }
}
