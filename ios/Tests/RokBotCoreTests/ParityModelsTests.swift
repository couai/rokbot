import Foundation
import Testing
@testable import RokBotCore

@Suite("iOS vs Android Parity Models Tests")
struct ParityModelsTests {
    @Test("ProactiveModelsParser reads nested settings.defaults.enabled defaulting to true")
    func proactiveDefaultsAndPayloadBuilders() throws {
        let raw = try JSONValue.decode(Data("""
        {
          "ok": true,
          "settings": {
            "defaults": {
              "mode": "full",
              "personaAdapt": true,
              "quietHours": { "enabled": true, "start": "23:00", "end": "07:30" },
              "maxDailyPerBot": 5
            },
            "bots": {
              "bot-1": { "mode": "task_only", "styleOverride": "concise", "customHint": "Brief" }
            }
          },
          "bots": [
            {
              "agentId": "bot-1",
              "name": "Alpha",
              "persona": { "archetype": "executive", "labelZh": "执行助理", "labelEn": "Executive Assistant" },
              "effective": { "maxDaily": 5 },
              "state": { "dailySentCount": 2, "unansweredCount": 0 }
            }
          ]
        }
        """.utf8))

        let bundle = ProactiveModelsParser.parseSettings(raw)
        #expect(bundle.defaults.enabled == true)
        #expect(bundle.defaults.mode == "full")
        #expect(bundle.defaults.quietStart == "23:00")
        #expect(bundle.defaults.maxDailyPerBot == 5)
        #expect(bundle.bots.count == 1)
        #expect(bundle.bots[0].mode == "task_only")
        #expect(bundle.bots[0].quietMode == "inherit")

        let globalPayload = ProactiveModelsParser.buildGlobalUpdatePayload(
            bundle: bundle,
            enabled: false,
            personaAdapt: true,
            mode: "task_only",
            quietEnabled: false,
            quietStart: "22:00",
            quietEnd: "08:00",
            maxDailyPerBot: 8
        )
        #expect(globalPayload["defaults"]?["enabled"]?.bool == false)
        #expect(globalPayload["defaults"]?["maxDailyPerBot"]?.int == 8)
        // Sibling bots preserved!
        #expect(globalPayload["bots"]?["bot-1"]?["mode"]?.text == "task_only")

        let perBotPayload = ProactiveModelsParser.buildPerBotUpdatePayload(
            bundle: bundle,
            agentId: "bot-1",
            mode: "full",
            styleOverride: "coach",
            quietMode: "inherit",
            quietStart: "21:00",
            quietEnd: "07:00",
            customHint: "Check in"
        )
        #expect(perBotPayload["bots"]?["bot-1"]?["quietHours"]?["mode"]?.text == "inherit")
        #expect(perBotPayload["defaults"]?["mode"]?.text == "full")
    }

    @Test("UsageReportV2Parser parses v2 totals, legacy periods fallback, and formatting")
    func usageV2AndLegacyFallback() throws {
        let v2 = try JSONValue.decode(Data("""
        {
          "version": 2,
          "timeZone": "Asia/Shanghai",
          "range": { "id": "today", "from": "2026-12-24", "to": "2026-12-24", "unit": "hour", "days": 1 },
          "priced": true,
          "currency": "USD",
          "canViewAllUsers": true,
          "scope": "self",
          "totals": { "requests": 12, "input": 10000, "output": 2300, "total": 12300, "cost": 0.42 },
          "series": ["gpt-5"],
          "buckets": [{ "start": "2026-12-24T10:00", "total": 12300, "requests": 12, "models": [{ "model": "gpt-5", "total": 12300 }] }]
        }
        """.utf8))
        let report = UsageReportV2Parser.parse(v2, requestedRange: "today", requestedScope: "self", usedLegacyFallback: false)
        #expect(report.rangeId == "today")
        #expect(report.totals.total == 12300)
        #expect(report.buckets.count == 1)
        #expect(UsageFormatting.formatCount(12_300, isZh: true) == "1.23 万")
        #expect(UsageFormatting.formatCount(12_300, isZh: false) == "12.3K")

        let legacy = try JSONValue.decode(Data("""
        {
          "date": "2026-12-24",
          "periods": [
            { "id": "today", "totalTokens": 5000, "requests": 4, "costUsd": 0.1 },
            { "id": "7d", "totalTokens": 99000, "requests": 50 }
          ]
        }
        """.utf8))
        let parsedLegacy = UsageReportV2Parser.parse(legacy, requestedRange: "today", requestedScope: "self", usedLegacyFallback: true)
        #expect(parsedLegacy.totals.total == 5000)
        #expect(parsedLegacy.totals.requests == 4)
    }

    @Test("UsageRequestItemV2 parses perf fields with fallbacks and UsageFormatting.formatTokenShort matches Web")
    func usageRequestPerfAndTokenShort() throws {
        let json = try JSONValue.decode(Data("""
        {
          "version": 2,
          "range": { "id": "today", "from": "2026-12-27", "to": "2026-12-27", "unit": "hour", "days": 1 },
          "totals": { "requests": 3, "input": 138400, "output": 4060, "total": 142460 },
          "requests": {
            "total": 3,
            "offset": 0,
            "limit": 20,
            "items": [
              {
                "id": "r1",
                "model": "claude-sonnet-4",
                "input": 128400,
                "cached": 100152,
                "output": 3860,
                "durationMs": 73600,
                "ttftMs": 250,
                "generationMs": 73350,
                "cacheHitRate": 0.78,
                "outputTokensPerSec": 52.6
              },
              {
                "id": "r2",
                "model": "gpt-5",
                "input": 10000,
                "cached": 5000,
                "output": 200,
                "durationMs": 2000,
                "ttftMs": 1999,
                "generationMs": 1
              },
              {
                "id": "r3",
                "model": "gpt-5",
                "input": 0,
                "cached": 0,
                "output": 0
              },
              {
                "id": "r4",
                "model": "auto/deepseek-v4.1-flash",
                "input": 1000,
                "cached": 0,
                "output": 1065,
                "reasoning": 943,
                "durationMs": 5051,
                "ttftMs": 5041,
                "generationMs": 10
              },
              {
                "id": "r5",
                "model": "auto/deepseek-v4.1-flash",
                "input": 1000,
                "cached": 0,
                "output": 426,
                "durationMs": 7800,
                "ttftMs": 7795,
                "generationMs": 5,
                "outputTokensPerSec": null
              }
            ]
          }
        }
        """.utf8))
        let report = UsageReportV2Parser.parse(json)
        #expect(report.items.count == 5)
        #expect(report.items[0].ttftMs == 250)
        #expect(report.items[0].effectiveCacheHitRate == 0.78)
        #expect(report.items[0].effectiveOutputTokensPerSec == 52.6)
        #expect(report.items[1].effectiveCacheHitRate == 0.5)
        #expect(report.items[1].effectiveOutputTokensPerSec == 100.0)
        #expect(report.items[2].effectiveCacheHitRate == nil)
        #expect(report.items[2].effectiveOutputTokensPerSec == nil)
        #expect(report.items[3].effectiveOutputTokensPerSec == 24.2)
        #expect(report.items[4].effectiveOutputTokensPerSec == nil)
        #expect(UsageFormatting.formatTokenShort(0) == "0")
        #expect(UsageFormatting.formatTokenShort(850) == "850")
        #expect(UsageFormatting.formatTokenShort(3_860) == "3.9K")
        #expect(UsageFormatting.formatTokenShort(128_400) == "128K")
        #expect(UsageFormatting.formatTokenShort(999_950) == "1M")
        #expect(UsageFormatting.formatTokenShort(1_048_576) == "1M")
        #expect(UsageFormatting.formatTokenShort(1_250_000_000) == "1.3B")
    }

    @Test("ContextWindowParser guards 0 window and formats tokens cleanly")
    func contextWindowZeroSafetyAndFormatting() throws {
        let zeroWin = try JSONValue.decode(Data("""
        { "usedTokens": 1200, "contextWindowTokens": 0 }
        """.utf8))
        let snap = ContextWindowParser.parse(zeroWin)
        #expect(snap.safeUsageRatio == 0)
        #expect(snap.usagePercent == 0)
        #expect(ContextWindowFormatting.formatTokens(64_912) == "64.9K")
        #expect(ContextWindowFormatting.formatTokens(128_400) == "128K")
        #expect(ContextWindowFormatting.formatTokens(1_000_000) == "1M")
    }

    @Test("HomeViewModel.markAgentReadLocally clears unread and advances lastViewedAt")
    @MainActor
    func markAgentReadLocallyAdvancesWatermark() async throws {
        let http = RokBotHTTPClient()
        let store = try PersistenceStore()
        let vm = HomeViewModel(http: http, store: store)
        let agent = AgentSummary(
            id: "bot-unread-1",
            name: "Unread Bot",
            hasUnread: true,
            unreadCount: 3,
            lastMessageAt: 1000,
            lastViewedAt: 100
        )
        await vm.applyFreshData(agents: [agent], settings: HostSettings())
        vm.markAgentReadLocally(id: "bot-unread-1", nowMs: 2500)
        let updated = vm.agent(for: "bot-unread-1")
        #expect(updated?.hasUnread == false)
        #expect(updated?.unreadCount == 0)
        #expect((updated?.lastViewedAt ?? 0) >= 2500)
    }

    @Test("HomeArrangement suppresses unread dots for running/pending and user-authored messages")
    func homeArrangementUnreadDotAndUserAuthorRules() {
        let runningUnread = AgentSummary(id: "r1", name: "Running", isRunning: true, hasUnread: true, unreadCount: 2)
        #expect(HomeArrangement.groupFor(runningUnread) == .running)
        #expect(HomeArrangement.shouldShowUnreadDot(runningUnread) == false)
        #expect(HomeArrangement.matchesUnreadFilter(runningUnread, filter: .unread) == false)

        let pendingUnread = AgentSummary(
            id: "p1",
            name: "Pending",
            hasUnread: true,
            unreadCount: 1,
            pendingAction: PendingAction(kind: .question, since: 100, entryId: nil)
        )
        #expect(HomeArrangement.groupFor(pendingUnread) == .pending)
        #expect(HomeArrangement.shouldShowUnreadDot(pendingUnread) == false)
        #expect(HomeArrangement.matchesUnreadFilter(pendingUnread, filter: .unread) == true)

        let genuineUnread = AgentSummary(id: "u1", name: "Unread", hasUnread: true, unreadCount: 1)
        #expect(HomeArrangement.groupFor(genuineUnread) == .unread)
        #expect(HomeArrangement.shouldShowUnreadDot(genuineUnread) == true)
        #expect(HomeArrangement.matchesUnreadFilter(genuineUnread, filter: .unread) == true)

        #expect(HostSettings().highRiskCommandApprovalEnabled == true)
        #expect(HostSettings(raw: .object(["highRiskCommandApprovalEnabled": .bool(false)])).highRiskCommandApprovalEnabled == false)

        var userDirect = AgentSummary(id: "d1", name: "Direct", lastMessageAt: 2000, lastViewedAt: 1000)
        userDirect.lastMessageAuthorId = "user"
        #expect(HomeArrangement.groupFor(userDirect) == .read)
        #expect(HomeArrangement.shouldShowUnreadDot(userDirect) == false)

        var userGroup = AgentSummary(id: "g1", name: "Group", lastMessageAt: 2000, lastViewedAt: 1000, isGroup: true)
        userGroup.lastMessagePreviewSource = "user"
        #expect(HomeArrangement.groupFor(userGroup) == .read)
        #expect(HomeArrangement.shouldShowUnreadDot(userGroup) == false)
    }

    @Test("HomeViewModel read watermarks prevent stale host snapshots from resurrecting unread dots")
    @MainActor
    func homeViewModelWatermarkSanitization() async throws {
        let http = RokBotHTTPClient()
        let store = try PersistenceStore()
        let vm = HomeViewModel(http: http, store: store)

        let initial = AgentSummary(id: "bot-w1", name: "Bot W1", hasUnread: true, unreadCount: 2, lastMessageAt: 1000, lastViewedAt: 500)
        await vm.applyFreshData(agents: [initial], settings: HostSettings())
        vm.setActiveChatAgentId("bot-w1", nowMs: 2000)
        #expect(vm.agent(for: "bot-w1")?.hasUnread == false)

        // While active, even a newer message stays read
        let activeIncoming = AgentSummary(id: "bot-w1", name: "Bot W1", hasUnread: true, unreadCount: 1, lastMessageAt: 2500, lastViewedAt: 500)
        vm.upsertAgent(activeIncoming)
        #expect(vm.agent(for: "bot-w1")?.hasUnread == false)
        #expect(vm.agent(for: "bot-w1")?.unreadCount == 0)

        // Close chat and verify stale snapshot behind watermark stays read
        vm.setActiveChatAgentId(nil, nowMs: 3000)
        let staleBehind = AgentSummary(id: "bot-w1", name: "Bot W1", hasUnread: true, unreadCount: 3, lastMessageAt: 2500, lastViewedAt: 500)
        vm.replaceRoster([staleBehind])
        #expect(vm.agent(for: "bot-w1")?.hasUnread == false)
        #expect(vm.agent(for: "bot-w1")?.unreadCount == 0)

        await vm.applyFreshData(agents: [staleBehind], settings: HostSettings())
        #expect(vm.agent(for: "bot-w1")?.hasUnread == false)

        // Strictly newer message after watermark is allowed to mark unread
        let strictlyNewer = AgentSummary(id: "bot-w1", name: "Bot W1", hasUnread: true, unreadCount: 1, lastMessageAt: 4000, lastViewedAt: 500)
        vm.upsertAgent(strictlyNewer)
        #expect(vm.agent(for: "bot-w1")?.hasUnread == true)
        #expect(vm.agent(for: "bot-w1")?.unreadCount == 1)
    }

    @Test("VoiceCallEngine cycles audio route and initializes 18-slot RMS history")
    @MainActor
    func voiceCallEngineRouteAndRMS() {
        let http = RokBotHTTPClient()
        let engine = VoiceCallEngine(http: http)
        #expect(engine.rmsHistory.count == 18)
        #expect(engine.outputRoute == .speaker)
        engine.cycleAudioRoute()
        #expect(engine.outputRoute == .earpiece)
        engine.cycleAudioRoute()
        #expect(engine.outputRoute == .speaker)
        engine.commitInputAudio()
        #expect(engine.hasUncommittedSpeech == false)
    }

    @Test("SSEStreamClient.buildStreamURL preserves baseURL path prefix")
    func sseStreamURLPreservesPrefix() {
        let base = URL(string: "https://example.com/rokbot")!
        let url = SSEStreamClient.buildStreamURL(baseURL: base, path: "/events")
        #expect(url?.absoluteString == "https://example.com/rokbot/events")
        let notifUrl = SSEStreamClient.buildStreamURL(baseURL: base, path: "/notifications/events?a=1")
        #expect(notifUrl?.absoluteString == "https://example.com/rokbot/notifications/events?a=1")
    }

    @Test("SilenceWatchdog returns true on expiry and false on cancel")
    func silenceWatchdogExpiryAndCancel() async {
        let watchdog = SilenceWatchdog(timeout: 0.12)
        let expired = await watchdog.waitForTimeout()
        #expect(expired == true)

        let cancelWatchdog = SilenceWatchdog(timeout: 5.0)
        let task = Task { await cancelWatchdog.waitForTimeout() }
        try? await Task.sleep(nanoseconds: 50_000_000)
        task.cancel()
        let result = await task.value
        #expect(result == false)
    }

    @Test("Legacy Host summary-only voice-call receipt parses duration, startedAtMs, turnCount and getVoiceCall shapes")
    func legacyVoiceCallReceiptAndRPC() throws {
        let entryJson = try JSONValue.decode(Data(#"""
        {
          "kind": "voice-call",
          "id": "voice-call-abc-123",
          "timestampMs": 1735000077000,
          "call": {
            "callId": "abc-123",
            "durationMs": 77000,
            "endedAtMs": 1735000077000,
            "ending": "hung-up",
            "turnCount": 2
          }
        }
        """#.utf8))
        let entry = try #require(TranscriptNormaliser.normalise(entryJson))
        let receipt = try #require(entry.voiceCallReceipt)
        #expect(receipt.callId == "abc-123")
        #expect(receipt.durationMs == 77000)
        #expect(receipt.endedAtMs == 1735000077000)
        #expect(receipt.startedAtMs == 1735000000000)
        #expect(receipt.turnCount == 2)
        #expect(receipt.turns.isEmpty)

        let legacyRpc = try JSONValue.decode(Data(#"""
        {
          "callId": "abc-123",
          "startedAtMs": 1735000000000,
          "endedAtMs": 1735000077000,
          "durationMs": 77000,
          "turns": [
            { "id": "t1", "speaker": "user", "text": "你好", "atMs": 1735000005000 },
            { "id": "t2", "speaker": "assistant", "text": "你好！", "atMs": 1735000008000 }
          ]
        }
        """#.utf8))
        let parsedLegacy = RokBotHTTPClient.parseGetVoiceCallResponse(legacyRpc, callId: "abc-123")
        #expect(parsedLegacy?.turns.count == 2)

        let nativeRpc = try JSONValue.decode(Data(#"""
        {
          "active": false,
          "lastCall": {
            "id": "abc-123",
            "turns": [
              { "id": "t1", "speaker": "user", "text": "hi", "atMs": 1735000005000 }
            ]
          }
        }
        """#.utf8))
        let parsedNative = RokBotHTTPClient.parseGetVoiceCallResponse(nativeRpc, callId: "abc-123")
        #expect(parsedNative?.turns.count == 1)
    }

    @Test("NotificationSettings tracks explicit field presence and NotificationSoundCatalog normalizes keys")
    func notificationSettingsAndCatalog() throws {
        let legacyJson = try JSONValue.decode(Data(#"{"frequency":"action-needed"}"#.utf8))
        let legacy = NotificationSettings(json: legacyJson)
        #expect(legacy.frequency == "action-needed")
        #expect(legacy.hasSoundField == false)
        #expect(legacy.hasPlaySoundField == false)

        let nativeJson = try JSONValue.decode(Data(#"{"frequency":"every-reply","sound":"ping_4_chime_a","playSound":false}"#.utf8))
        let native = NotificationSettings(json: nativeJson)
        #expect(native.hasSoundField == true)
        #expect(native.hasPlaySoundField == true)
        #expect(native.sound == "ping-4-chime-a")
        #expect(native.playSound == false)

        #expect(NotificationSoundCatalog.normalize("3_double_tick") == "ping-3-double-tick")
        #expect(NotificationSoundCatalog.normalize("custom") == "custom")
        #expect(NotificationSoundCatalog.normalize("unknown-sound") == "ping-1-open-blip")
    }
}
