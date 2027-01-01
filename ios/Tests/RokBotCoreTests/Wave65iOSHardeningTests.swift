import AVFoundation
import Foundation
import os
import SQLite3
import Testing
@testable import RokBotCore

@Suite("Wave 65: VoiceCallEngine Barge-In Epoch/Base, Atomic SQLite Migration, Speaker Tap Churn & LIKE Escaping", .serialized)
struct Wave65iOSHardeningTests {

    // MARK: - Helpers

    private static let transientDestructor = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    private func makeOfflinePlaybackPipeline() throws -> (AVAudioEngine, AVAudioPlayerNode, AVAudioFormat) {
        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 4096)
        try engine.start()
        return (engine, player, format)
    }

    private func renderFrames(_ count: AVAudioFrameCount, on audioEngine: AVAudioEngine, format: AVAudioFormat) throws {
        guard let renderBuffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count) else {
            return
        }
        var remaining = count
        while remaining > 0 {
            let chunk = min(remaining, audioEngine.manualRenderingMaximumFrameCount)
            let status = try audioEngine.renderOffline(chunk, to: renderBuffer)
            if status == .error {
                break
            }
            remaining -= chunk
        }
    }

    private func seedUncheckpointedWALDatabase(
        into legacyDir: URL,
        hostId: String,
        agentId: String,
        draftText: String
    ) async throws {
        let fm = FileManager.default
        let seedDir = fm.temporaryDirectory.appendingPathComponent("rokbot-w65-seed-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: seedDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: seedDir) }

        let seedDBURL = seedDir.appendingPathComponent("rokbot-cache.sqlite")
        let seedStore = try PersistenceStore(databaseURL: seedDBURL)
        try await seedStore.saveDraft(AgentDraft(text: "checkpointed-base"), hostId: hostId, agentId: "base-bot")

        // Open a separate handle with autocheckpoint disabled so the target draft lives only in -wal.
        var handle: OpaquePointer?
        let rcOpen = sqlite3_open_v2(seedDBURL.path, &handle, SQLITE_OPEN_READWRITE, nil)
        #expect(rcOpen == SQLITE_OK)
        guard let handle else { return }
        defer { sqlite3_close(handle) }

        var errMsg: UnsafeMutablePointer<CChar>?
        let pragmaRC = sqlite3_exec(
            handle,
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;",
            nil,
            nil,
            &errMsg
        )
        if let errMsg { sqlite3_free(errMsg) }
        #expect(pragmaRC == SQLITE_OK)

        let payload = try JSONEncoder().encode(AgentDraft(text: draftText))
        let sql = "INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?);"
        var stmt: OpaquePointer?
        #expect(sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK)
        defer { sqlite3_finalize(stmt) }
        let key = "rb:\(hostId):draft:\(agentId)"
        sqlite3_bind_text(stmt, 1, key, -1, Self.transientDestructor)
        _ = payload.withUnsafeBytes { raw in
            sqlite3_bind_blob(stmt, 2, raw.baseAddress, Int32(payload.count), Self.transientDestructor)
        }
        sqlite3_bind_double(stmt, 3, Date().timeIntervalSince1970 * 1000)
        #expect(sqlite3_step(stmt) == SQLITE_DONE)

        // Snapshot .sqlite + -wal + -shm into legacyDir BEFORE sqlite3_close checkpoints the WAL.
        try fm.createDirectory(at: legacyDir, withIntermediateDirectories: true)
        for fileName in ["rokbot-cache.sqlite", "rokbot-cache.sqlite-wal", "rokbot-cache.sqlite-shm"] {
            let src = seedDir.appendingPathComponent(fileName)
            let dst = legacyDir.appendingPathComponent(fileName)
            if fm.fileExists(atPath: src.path) {
                try fm.copyItem(at: src, to: dst)
            }
        }
        #expect(fm.fileExists(atPath: legacyDir.appendingPathComponent("rokbot-cache.sqlite-wal").path))
    }

    // MARK: - P1 #1: VoiceCallEngine playbackEpoch Guard & playedSampleFramesBase Reset

    @MainActor
    @Test("P1-1: playbackEpoch ignores stale .dataPlayedBack completion callbacks after barge-in")
    func playbackEpochPreventsStaleCompletionFromEndingNewTurn() async throws {
        let (audioEngine, player, _) = try makeOfflinePlaybackPipeline()
        defer {
            player.stop()
            audioEngine.stop()
        }

        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        engine.setCallIdentityForTesting(agentId: "bot-w65", callId: "call-w65-epoch", state: .listening)
        engine.setAudioEngineForTesting(audioEngine, player: player)

        let epoch0 = engine.playbackEpochForTesting
        // Turn 1 schedules a PCM buffer -> pendingPCMBufferCount becomes 1.
        let pcmBase64 = Data(repeating: 0x08, count: 24_000).base64EncodedString()
        engine.processServerEventJSON(#"{"type":"response.created","response":{"id":"resp-1"}}"#)
        let epochAfterReset = engine.playbackEpochForTesting
        #expect(epochAfterReset > epoch0)

        engine.processServerEventJSON(#"{"type":"response.audio.delta","response_id":"resp-1","item_id":"item-1","delta":"\#(pcmBase64)"}"#)
        #expect(engine.pendingPCMBufferCountForTesting == 1)
        #expect(engine.state == .botSpeaking)
        let turn1Completion = try #require(engine.lastScheduledPCMCompletionForTesting)

        // Barge-in stops player and increments playbackEpoch.
        engine.interruptAssistant()
        let epochAfterBargeIn = engine.playbackEpochForTesting
        #expect(epochAfterBargeIn > epochAfterReset)
        #expect(engine.pendingPCMBufferCountForTesting == 0)

        // Immediately start Turn 2 and receive response.done BEFORE Turn 1's stale completion runs.
        engine.processServerEventJSON(#"{"type":"response.created","response":{"id":"resp-2"}}"#)
        engine.processServerEventJSON(#"{"type":"response.audio.delta","response_id":"resp-2","item_id":"item-2","delta":"\#(pcmBase64)"}"#)
        engine.processServerEventJSON(#"{"type":"response.done","response":{"id":"resp-2"},"item":{"id":"item-2"}}"#)

        let epochTurn2 = engine.playbackEpochForTesting
        #expect(epochTurn2 > epochAfterBargeIn)
        #expect(engine.pendingPCMBufferCountForTesting == 1)
        #expect(engine.state == .botSpeaking)
        let turn2Completion = try #require(engine.lastScheduledPCMCompletionForTesting)

        // Fire Turn 1's stale completion closure and let MainActor drain.
        turn1Completion()
        try await Task.sleep(nanoseconds: 50_000_000)

        // Stale callback from Turn 1 must NOT decrement Turn 2's pendingPCMBufferCount or exit .botSpeaking.
        #expect(engine.pendingPCMBufferCountForTesting == 1)
        #expect(engine.state == .botSpeaking)

        // Fire Turn 2's valid epoch completion closure and verify playback finishes cleanly.
        turn2Completion()
        for _ in 0..<40 {
            if engine.pendingPCMBufferCountForTesting == 0 && engine.state == .listening {
                break
            }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(engine.pendingPCMBufferCountForTesting == 0)
        #expect(engine.state == .listening)

        _ = engine.stopCall(ending: "test-done", recordReceipt: false, playChimeSound: false)
    }

    @MainActor
    @Test("P1-1: stopPlaybackForBargeIn resets playedSampleFramesBase = 0 after player.stop() so second barge-in reports positive audio_end_ms")
    func consecutiveBargeInsReportPositiveAudioEndMs() throws {
        let (audioEngine, player, format) = try makeOfflinePlaybackPipeline()
        defer {
            player.stop()
            audioEngine.stop()
        }

        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        engine.setCallIdentityForTesting(agentId: "bot-w65", callId: "call-w65-barge", state: .listening)
        engine.setAudioEngineForTesting(audioEngine, player: player)

        var truncateEvents: [(itemId: String?, audioEndMs: Int)] = []
        engine.onOutboundEventForTesting = { payload in
            if (payload["type"] as? String) == "conversation.item.truncate" {
                truncateEvents.append((
                    itemId: payload["item_id"] as? String,
                    audioEndMs: payload["audio_end_ms"] as? Int ?? -1
                ))
            }
        }

        // Turn 1: 48,000 bytes = 1000ms at 24kHz PCM16. Render 12,000 frames (~500ms).
        let pcm1000ms = Data(repeating: 0x10, count: 48_000).base64EncodedString()
        engine.processServerEventJSON(#"{"type":"response.created","response":{"id":"resp-1"}}"#)
        engine.processServerEventJSON(#"{"type":"response.audio.delta","response_id":"resp-1","item_id":"item-1","delta":"\#(pcm1000ms)"}"#)
        try renderFrames(12_000, on: audioEngine, format: format)

        engine.interruptAssistant()
        #expect(engine.playedSampleFramesBaseForTesting == 0)
        #expect(truncateEvents.count == 1)
        #expect(truncateEvents[0].itemId == "item-1")
        #expect(truncateEvents[0].audioEndMs > 0)

        // Turn 2: schedule another 1000ms, render 6,000 frames (~250ms), then barge in again.
        // Without resetting playedSampleFramesBase = 0 after player.stop(), sampleTime (6,000) < old base (12,000) clamped to 0.
        engine.processServerEventJSON(#"{"type":"response.created","response":{"id":"resp-2"}}"#)
        engine.processServerEventJSON(#"{"type":"response.audio.delta","response_id":"resp-2","item_id":"item-2","delta":"\#(pcm1000ms)"}"#)
        try renderFrames(6_000, on: audioEngine, format: format)

        engine.interruptAssistant()
        #expect(engine.playedSampleFramesBaseForTesting == 0)
        #expect(truncateEvents.count == 2)
        #expect(truncateEvents[1].itemId == "item-2")
        #expect(truncateEvents[1].audioEndMs > 0)
    }

    // MARK: - P1 #5: Atomic RokBotNative -> RokBot SQLite + WAL + SHM Migration

    @Test("P1-5: resolveDatabaseURL migrates .sqlite, -wal, and -shm atomically preserving uncheckpointed WAL rows")
    func atomicMigrationPreservesWALData() async throws {
        let fm = FileManager.default
        let baseDir = fm.temporaryDirectory.appendingPathComponent("rokbot-w65-mig-ok-\(UUID().uuidString)", isDirectory: true)
        defer { try? fm.removeItem(at: baseDir) }

        let legacyDir = baseDir.appendingPathComponent("RokBotNative", isDirectory: true)
        let newDir = baseDir.appendingPathComponent("RokBot", isDirectory: true)
        try await seedUncheckpointedWALDatabase(
            into: legacyDir,
            hostId: "host-mig",
            agentId: "wal-agent",
            draftText: "unsynced-wal-draft"
        )

        let resolved = PersistenceStore.resolveDatabaseURL(baseDirectory: baseDir, fileManager: fm)
        #expect(resolved == newDir.appendingPathComponent("rokbot-cache.sqlite"))
        #expect(fm.fileExists(atPath: newDir.appendingPathComponent("rokbot-cache.sqlite").path))
        #expect(!fm.fileExists(atPath: legacyDir.appendingPathComponent("rokbot-cache.sqlite").path))
        #expect(!fm.fileExists(atPath: legacyDir.appendingPathComponent("rokbot-cache.sqlite-wal").path))
        #expect(!fm.fileExists(atPath: legacyDir.appendingPathComponent("rokbot-cache.sqlite-shm").path))

        let store = try PersistenceStore(databaseURL: resolved)
        let walDraft = await store.loadDraft(hostId: "host-mig", agentId: "wal-agent")
        let baseDraft = await store.loadDraft(hostId: "host-mig", agentId: "base-bot")
        #expect(walDraft?.text == "unsynced-wal-draft")
        #expect(baseDraft?.text == "checkpointed-base")
    }

    @Test("P1-5: resolveDatabaseURL rolls back .sqlite on -wal move failure without stranding WAL or creating empty legacy DB")
    func partialMigrationFailureRollsBackCleanly() async throws {
        let fm = FileManager.default
        let baseDir = fm.temporaryDirectory.appendingPathComponent("rokbot-w65-mig-fail-\(UUID().uuidString)", isDirectory: true)
        defer { try? fm.removeItem(at: baseDir) }

        let legacyDir = baseDir.appendingPathComponent("RokBotNative", isDirectory: true)
        let newDir = baseDir.appendingPathComponent("RokBot", isDirectory: true)
        try await seedUncheckpointedWALDatabase(
            into: legacyDir,
            hostId: "host-rollback",
            agentId: "wal-agent",
            draftText: "must-survive-rollback"
        )

        // Pre-create a conflicting entry at newDir/rokbot-cache.sqlite-wal so moving -wal fails AFTER .sqlite moves.
        try fm.createDirectory(at: newDir, withIntermediateDirectories: true)
        try Data("conflict".utf8).write(to: newDir.appendingPathComponent("rokbot-cache.sqlite-wal"))

        let resolved = PersistenceStore.resolveDatabaseURL(baseDirectory: baseDir, fileManager: fm)
        let expectedLegacyURL = legacyDir.appendingPathComponent("rokbot-cache.sqlite")
        #expect(resolved == expectedLegacyURL)

        // Rollback must have moved .sqlite back to legacyDir so no partial .sqlite sits in newDir
        // and opening legacyURL recovers the full DB + WAL instead of creating a new empty DB.
        #expect(!fm.fileExists(atPath: newDir.appendingPathComponent("rokbot-cache.sqlite").path))
        #expect(fm.fileExists(atPath: expectedLegacyURL.path))
        #expect(fm.fileExists(atPath: legacyDir.appendingPathComponent("rokbot-cache.sqlite-wal").path))

        let store = try PersistenceStore(databaseURL: resolved)
        let walDraft = await store.loadDraft(hostId: "host-rollback", agentId: "wal-agent")
        let baseDraft = await store.loadDraft(hostId: "host-rollback", agentId: "base-bot")
        #expect(walDraft?.text == "must-survive-rollback")
        #expect(baseDraft?.text == "checkpointed-base")
    }

    // MARK: - P2 #2: Speaker Mixer Tap Skips Idle @MainActor Task Churn

    @MainActor
    @Test("P2-2: speaker meter handler skips @MainActor Task spawns during silence and dispatches once on active-to-idle decay")
    func speakerTapSkipsIdleTasksAndDecaysOnTransition() async throws {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        engine.setCallIdentityForTesting(agentId: "bot-w65", callId: "call-w65-rms", state: .listening)
        let generation = engine.callGenerationForTesting
        let handler = VoiceCallEngine.makeSpeakerRMSHandler(engine: engine, generation: generation)

        let spawnedTasks = OSAllocatedUnfairLock<Int>(initialState: 0)
        VoiceCallEngine.onSpeakerMeterTaskSpawnedForTesting = {
            spawnedTasks.withLock { $0 += 1 }
        }
        defer { VoiceCallEngine.onSpeakerMeterTaskSpawnedForTesting = nil }

        let silentBins = Array(repeating: Float(0), count: 12)
        // 100 pure silence frames must spawn 0 MainActor tasks.
        for _ in 0..<100 {
            handler(0.0, silentBins)
            handler(0.009, silentBins)
        }
        #expect(spawnedTasks.withLock { $0 } == 0)

        // Active frame (rms > 0.01) spawns a Task and updates outputLevel.
        let activeBins = Array(repeating: Float(0.45), count: 12)
        handler(0.45, activeBins)
        #expect(spawnedTasks.withLock { $0 } == 1)

        for _ in 0..<40 {
            if engine.outputLevel > 0.1 { break }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        #expect(engine.outputLevel > 0.1)

        // Active -> idle transition spawns exactly 1 decay Task and subsequent silence frames spawn 0.
        let countBeforeDecay = spawnedTasks.withLock { $0 }
        handler(0.004, silentBins)
        for _ in 0..<50 {
            handler(0.0, silentBins)
        }
        #expect(spawnedTasks.withLock { $0 } == countBeforeDecay + 1)

        for _ in 0..<40 {
            if engine.outputLevel == 0 { break }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        #expect(engine.outputLevel == 0)
        #expect(engine.speakerWaveformBins == silentBins)
    }

    // MARK: - P2 #3: PersistenceStore SQLite LIKE Wildcard Escaping

    @Test("P2-3: purgeHostData and listKeys escape SQLite LIKE wildcards (_, %, \\) so hostIds stay isolated")
    func persistenceStoreEscapesLikeWildcards() async throws {
        let store = try PersistenceStore(databaseURL: nil)

        try await store.saveDraft(AgentDraft(text: "draft-underscore"), hostId: "host_a", agentId: "bot-1")
        try await store.saveDraft(AgentDraft(text: "draft-x"), hostId: "hostXa", agentId: "bot-1")
        try await store.saveDraft(AgentDraft(text: "draft-percent"), hostId: "host%a", agentId: "bot-2")
        try await store.saveDraft(AgentDraft(text: "draft-zzz"), hostId: "hostZZZa", agentId: "bot-2")
        try await store.saveDraft(AgentDraft(text: "draft-slash"), hostId: "host\\a", agentId: "bot-3")

        try await store.saveOutbox([OutboxItem(id: "o1", agentId: "bot-1", clientNonce: "n1", prompt: "outbox-x", createdAtMs: 1)], hostId: "hostXa")
        try await store.saveOutbox([OutboxItem(id: "o2", agentId: "bot-2", clientNonce: "n2", prompt: "outbox-zzz", createdAtMs: 2)], hostId: "hostZZZa")
        try await store.saveTail([TranscriptEntry(id: "m1", kind: "message", timestampMs: 1, role: "assistant", content: "tail-x")], hostId: "hostXa", agentId: "bot-1")

        // listKeys via loadAllDrafts must not leak wildcard-matched hosts.
        let draftsUnderscore = await store.loadAllDrafts(hostId: "host_a")
        #expect(draftsUnderscore.count == 1)
        #expect(draftsUnderscore["bot-1"]?.text == "draft-underscore")

        let draftsPercent = await store.loadAllDrafts(hostId: "host%a")
        #expect(draftsPercent.count == 1)
        #expect(draftsPercent["bot-2"]?.text == "draft-percent")

        let draftsSlash = await store.loadAllDrafts(hostId: "host\\a")
        #expect(draftsSlash.count == 1)
        #expect(draftsSlash["bot-3"]?.text == "draft-slash")

        // purgeHostData("host_a") must only delete host_a, leaving hostXa intact.
        await store.purgeHostData(hostId: "host_a")
        #expect(await store.loadDraft(hostId: "host_a", agentId: "bot-1") == nil)
        #expect(await store.loadDraft(hostId: "hostXa", agentId: "bot-1")?.text == "draft-x")
        #expect(await store.loadOutbox(hostId: "hostXa").count == 1)
        #expect(await store.loadTail(hostId: "hostXa", agentId: "bot-1").count == 1)

        // purgeHostData("host%a") must only delete host%a, leaving hostZZZa and host\a intact.
        await store.purgeHostData(hostId: "host%a")
        #expect(await store.loadDraft(hostId: "host%a", agentId: "bot-2") == nil)
        #expect(await store.loadDraft(hostId: "hostZZZa", agentId: "bot-2")?.text == "draft-zzz")
        #expect(await store.loadOutbox(hostId: "hostZZZa").count == 1)
        #expect(await store.loadDraft(hostId: "host\\a", agentId: "bot-3")?.text == "draft-slash")
    }
}
