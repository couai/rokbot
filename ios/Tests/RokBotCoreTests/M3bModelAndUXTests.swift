import Foundation
import Testing
@testable import RokBotCore

private final class M3bBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Value

    init(_ value: Value) {
        self._value = value
    }

    func get() -> Value {
        lock.lock()
        defer { lock.unlock() }
        return _value
    }

    func set(_ value: Value) {
        lock.lock()
        defer { lock.unlock() }
        _value = value
    }

    func modify(_ body: (inout Value) -> Void) {
        lock.lock()
        defer { lock.unlock() }
        body(&_value)
    }
}

@Suite("M3b R1/R2 Model Switcher & R3 UX Parity Tests")
struct M3bModelAndUXTests {
    @MainActor
    private func makeSession(
        handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    ) throws -> (AppSessionViewModel, MockTransport) {
        let transport = MockTransport(handler: handler)
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "m", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        return (session, transport)
    }

    private func sampleSummaryJSON(
        canEditDefaultRoute: Bool = false,
        defaultProfileId: String = "prof-sonnet",
        defaultEffort: String = "medium",
        botRouteProfileId: String? = nil,
        botRouteEffort: String = "high",
        revision: String = "rev-1"
    ) -> Data {
        let botRoutesObj: String
        if let botRouteProfileId {
            botRoutesObj = """
            "bot-alpha": { "profileId": "\(botRouteProfileId)", "effort": "\(botRouteEffort)", "fallbacks": [] }
            """
        } else {
            botRoutesObj = ""
        }
        let json = """
        {
          "ok": true,
          "revision": "\(revision)",
          "canEditDefaultRoute": \(canEditDefaultRoute ? "true" : "false"),
          "defaultRoute": {
            "profileId": "\(defaultProfileId)",
            "effort": "\(defaultEffort)",
            "fallbacks": []
          },
          "botRoutes": { \(botRoutesObj) },
          "profiles": [
            {
              "id": "prof-sonnet",
              "name": "Claude Sonnet 4.6",
              "providerId": "anthropic",
              "providerName": "Anthropic",
              "model": "claude-sonnet-4-6",
              "authType": "oauth",
              "efforts": ["default", "low", "medium", "high"],
              "contextWindowTokens": 200000
            },
            {
              "id": "prof-gpt5",
              "name": "GPT-5.4",
              "providerId": "openai",
              "providerName": "OpenAI",
              "model": "gpt-5.4",
              "authType": "api-key",
              "efforts": ["minimal", "low", "medium", "high", "xhigh"]
            },
            {
              "id": "prof-local",
              "name": "Qwen Local",
              "providerId": "local",
              "providerName": "Local LM",
              "model": "qwen-2.5-coder",
              "authType": "none",
              "efforts": []
            }
          ]
        }
        """
        return Data(json.utf8)
    }

    @Test("ModelSummaryResponse decodes profiles, effective routes, badges, efforts, and search grouping")
    func modelSummaryDecodingAndGrouping() throws {
        let val = try JSONValue.decode(sampleSummaryJSON(
            canEditDefaultRoute: false,
            defaultProfileId: "prof-sonnet",
            defaultEffort: "medium",
            botRouteProfileId: "prof-gpt5",
            botRouteEffort: "high"
        ))
        let summary = ModelSummaryResponse(json: val)
        #expect(summary.ok == true)
        #expect(summary.revision == "rev-1")
        #expect(summary.canEditDefaultRoute == false)
        #expect(summary.profiles.count == 3)

        let alphaEff = summary.effectiveRoute(forAgent: "bot-alpha")
        #expect(alphaEff.isCustom == true)
        #expect(alphaEff.route?.profileId == "prof-gpt5")
        #expect(alphaEff.route?.effort == "high")

        let betaEff = summary.effectiveRoute(forAgent: "bot-beta")
        #expect(betaEff.isCustom == false)
        #expect(betaEff.route?.profileId == "prof-sonnet")
        #expect(betaEff.route?.effort == "medium")

        let sonnet = try #require(summary.profile(for: "prof-sonnet"))
        #expect(sonnet.authBadgeLabel == "OAuth")
        #expect(sonnet.supportedEfforts == ["default", "low", "medium", "high"])

        let gpt = try #require(summary.profile(for: "prof-gpt5"))
        #expect(gpt.authBadgeLabel == "API")
        #expect(gpt.supportedEfforts == ["default", "minimal", "low", "medium", "high", "xhigh"])

        let groupedAll = summary.groupedProfiles()
        #expect(groupedAll.map(\.providerId) == ["anthropic", "openai", "local"])

        let oauthFiltered = summary.groupedProfiles(matching: "oauth")
        #expect(oauthFiltered.count == 1)
        #expect(oauthFiltered[0].profiles.first?.id == "prof-sonnet")

        let voiceJSON = """
        {
          "ok": true,
          "revision": "rev-voice",
          "voiceCallRoute": { "profileId": "prof-sonnet", "effort": "low" },
          "botVoiceRoutes": { "bot-alpha": { "profileId": "prof-gpt5", "effort": "minimal" } },
          "profiles": [],
          "canEditDefaultRoute": true
        }
        """
        let voiceSummary = ModelSummaryResponse(json: try JSONValue.decode(Data(voiceJSON.utf8)))
        #expect(voiceSummary.voiceCallRoute?.profileId == "prof-sonnet")
        #expect(voiceSummary.voiceCallRoute?.effort == "low")
        #expect(voiceSummary.botVoiceRoutes["bot-alpha"]?.profileId == "prof-gpt5")
        #expect(voiceSummary.botVoiceRoutes["bot-alpha"]?.effort == "minimal")
    }

    @Test("HTTP client encodes explicit null on Use Host Default and handles immediate vs next_turn switches")
    @MainActor
    func httpModelRouteSwitchingAndChatViewModelFeedback() async throws {
        let busyBox = M3bBox(false)
        let summaryData = sampleSummaryJSON(canEditDefaultRoute: true)
        let (session, transport) = try makeSession { req in
            switch req.url?.path {
            case "/local/model/summary":
                return (200, [:], summaryData)
            case "/local/agents/bot-alpha/model":
                let body = try JSONValue.decode(req.httpBody ?? Data())
                let isBusy = busyBox.get()
                let applied = isBusy ? "next_turn" : "immediate"
                if body["profileId"] == .null {
                    return (200, [:], Data("""
                    {
                      "ok": true,
                      "agentId": "bot-alpha",
                      "applied": "\(applied)",
                      "wasBusy": \(isBusy ? "true" : "false"),
                      "route": null,
                      "revision": "rev-3"
                    }
                    """.utf8))
                }
                let pid = body["profileId"]?.string ?? "prof-gpt5"
                let eff = body["effort"]?.string ?? "default"
                return (200, [:], Data("""
                {
                  "ok": true,
                  "agentId": "bot-alpha",
                  "applied": "\(applied)",
                  "wasBusy": \(isBusy ? "true" : "false"),
                  "route": { "profileId": "\(pid)", "effort": "\(eff)", "fallbacks": [] },
                  "revision": "rev-2"
                }
                """.utf8))
            default:
                return (404, [:], Data())
            }
        }

        await session.loadModelSummary()
        let chatVM = ChatViewModel(agentId: "bot-alpha", session: session)
        #expect(chatVM.activeModelDisplayLabel == "Claude Sonnet 4.6")
        #expect(chatVM.activeEffortDisplayLabel == ModelSummaryProfile.effortLabel("medium"))

        // 1. Immediate switch to GPT-5.4 with high effort
        let res1 = try await chatVM.switchModelRoute(profileId: "prof-gpt5", effort: "high")
        #expect(res1.applied == "immediate")
        #expect(res1.isNextTurn == false)
        #expect(chatVM.effectiveModelRoute.isCustom == true)
        #expect(chatVM.effectiveModelRoute.route?.profileId == "prof-gpt5")
        #expect(chatVM.effectiveModelRoute.route?.effort == "high")
        #expect(chatVM.modelSwitchNotice?.isNextTurn == false)
        #expect(chatVM.modelSwitchNotice?.message.contains("GPT-5.4") == true)

        // 2. Busy turn -> Applied for next turn
        busyBox.set(true)
        let res2 = try await chatVM.switchModelRoute(profileId: "prof-sonnet", effort: "low")
        #expect(res2.applied == "next_turn")
        #expect(res2.isNextTurn == true)
        #expect(chatVM.modelSwitchNotice?.isNextTurn == true)
        #expect(chatVM.modelSwitchNotice?.message.contains("next turn") == true || chatVM.modelSwitchNotice?.message.contains("下一轮") == true)

        // 3. Reset to Host Default sends explicit `"profileId": null`
        busyBox.set(false)
        let res3 = try await chatVM.switchModelRoute(profileId: nil)
        #expect(res3.route == nil)
        #expect(chatVM.effectiveModelRoute.isCustom == false)
        #expect(chatVM.effectiveModelRoute.route?.profileId == "prof-sonnet")

        let resetReq = try #require(transport.recordedRequests.last(where: { $0.url?.path == "/local/agents/bot-alpha/model" }))
        let rawResetString = String(data: resetReq.httpBody ?? Data(), encoding: .utf8) ?? ""
        #expect(rawResetString.contains(#""profileId":null"#) || rawResetString.contains(#""profileId": null"#))
    }

    @Test("SettingsViewModel loads /local/model/summary cleanly for member without hitting /local/model, and admin updates default-route")
    @MainActor
    func settingsModelsMemberReadOnlyAndAdminDefaultRoute() async throws {
        let isAdminBox = M3bBox(false)
        let legacyAdminEndpointCalls = M3bBox(0)

        let (session, transport) = try makeSession { req in
            switch req.url?.path {
            case "/local/model":
                legacyAdminEndpointCalls.modify { $0 += 1 }
                if !isAdminBox.get() {
                    return (403, [:], Data(#"{"error":"Admin required"}"#.utf8))
                }
                return (200, [:], Data(#"{"ok":true,"config":{"profiles":[],"defaultRoute":{"profileId":"prof-gpt5","effort":"high","fallbacks":[]}}}"#.utf8))
            case "/local/model/summary":
                return (200, [:], self.sampleSummaryJSON(canEditDefaultRoute: isAdminBox.get()))
            case "/local/model/default-route":
                let body = try JSONValue.decode(req.httpBody ?? Data())
                let pid = body["profileId"]?.string ?? "prof-gpt5"
                let eff = body["effort"]?.string ?? "default"
                return (200, [:], Data("""
                {
                  "ok": true,
                  "defaultRoute": { "profileId": "\(pid)", "effort": "\(eff)", "fallbacks": [] },
                  "revision": "rev-99"
                }
                """.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }

        let settingsVM = SettingsViewModel(session: session)

        // Member role: succeeds cleanly via /local/model/summary, does NOT trigger /local/model 403
        try await settingsVM.loadModels()
        #expect(legacyAdminEndpointCalls.get() == 0)
        #expect(settingsVM.canConfigureModel == false)
        #expect(settingsVM.modelSummary?.canEditDefaultRoute == false)
        #expect(settingsVM.modelSummary?.profiles.count == 3)

        // Admin role: can edit default route via POST /local/model/default-route
        isAdminBox.set(true)
        try await settingsVM.loadModels()
        #expect(settingsVM.canConfigureModel == true)
        let defResult = try await settingsVM.setDefaultModelRoute(profileId: "prof-gpt5", effort: "high")
        #expect(defResult.defaultRoute?.profileId == "prof-gpt5")
        #expect(defResult.defaultRoute?.effort == "high")
        #expect(settingsVM.modelSummary?.defaultRoute?.profileId == "prof-gpt5")
        #expect(transport.recordedRequests.contains { $0.url?.path == "/local/model/default-route" })
    }

    @Test("SSE model-config event refreshes modelSummary and BotDetailViewModel tracks effort")
    @MainActor
    func sseModelConfigAndBotDetailEffort() async throws {
        let revBox = M3bBox("rev-10")
        let botRouteBox = M3bBox<String?>("prof-sonnet")

        let (session, _) = try makeSession { req in
            switch req.url?.path {
            case "/local/model/summary":
                return (200, [:], self.sampleSummaryJSON(
                    canEditDefaultRoute: true,
                    botRouteProfileId: botRouteBox.get(),
                    botRouteEffort: "high",
                    revision: revBox.get()
                ))
            case "/local/agents/bot-alpha/model":
                botRouteBox.set("prof-gpt5")
                return (200, [:], Data("""
                {
                  "ok": true,
                  "agentId": "bot-alpha",
                  "applied": "immediate",
                  "wasBusy": false,
                  "route": { "profileId": "prof-gpt5", "effort": "xhigh", "fallbacks": [] },
                  "revision": "rev-11"
                }
                """.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }

        let botVM = BotDetailViewModel(agentId: "bot-alpha", session: session)
        await botVM.load()
        #expect(botVM.modelProfileId == "prof-sonnet")
        #expect(botVM.modelEffort == "high")
        #expect(botVM.modelProfileName == "Claude Sonnet 4.6")

        let switched = try await botVM.setBotModelRoute(profileId: "prof-gpt5", effort: "xhigh")
        #expect(switched.route?.effort == "xhigh")
        #expect(botVM.modelProfileId == "prof-gpt5")
        #expect(botVM.modelEffort == "xhigh")
        #expect(botVM.modelProfileName == "GPT-5.4")

        // Simulate SSE model-config broadcast from host updating revision & summary
        revBox.set("rev-12")
        let prevRevisionCount = session.modelSummaryRevision
        await session.handleMainSSE(HostSSEEvent(
            id: "evt-model-1",
            channel: "model-config",
            payload: .object(["revision": .string("rev-12")]),
            rawData: #"{"revision":"rev-12"}"#
        ))
        // Wait briefly for detached refresh task inside handleMainSSE
        for _ in 0..<25 {
            if session.modelSummaryRevision > prevRevisionCount { break }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        #expect(session.modelSummaryRevision > prevRevisionCount)
        #expect(session.modelSummary?.revision == "rev-12")
    }

    @Test("ChatViewModel identifies group chats cleanly")
    @MainActor
    func groupChatModelHandling() throws {
        let (session, _) = try makeSession { _ in (200, [:], Data("{}".utf8)) }
        let groupAgent = AgentSummary(
            id: "grp-1",
            name: "Dev Squad",
            isGroup: true,
            memberIds: ["bot-a", "bot-b"]
        )
        session.home.replaceRoster([groupAgent])
        let chatVM = ChatViewModel(agentId: "grp-1", session: session)
        #expect(chatVM.isGroupChat == true)
    }

    @Test("R3 MarkdownBlockParser preserves escaped and inline-code pipes inside GFM tables")
    func markdownTableEscapedAndInlineCodePipes() {
        let md = """
        | Type | Syntax | Notes |
        | :--- | :--- | :--- |
        | Union | `string | number` | Inline code pipe |
        | Literal | a \\| b | Escaped pipe |
        """
        let blocks = MarkdownBlockParser.parse(md)
        #expect(blocks.count == 1)
        guard case .table(_, let headers, let alignments, let rows) = blocks[0] else {
            Issue.record("Expected table block")
            return
        }
        #expect(headers == ["Type", "Syntax", "Notes"])
        #expect(alignments == [.leading, .leading, .leading])
        #expect(rows.count == 2)
        #expect(rows[0] == ["Union", "`string | number`", "Inline code pipe"])
        #expect(rows[1] == ["Literal", "a | b", "Escaped pipe"])
    }

    @Test("R3 VoiceCallEngine streams live user ASR deltas, records text-only turns, and handles cancellation")
    @MainActor
    func voiceCallStreamingDeltasAndCancellation() throws {
        let (session, _) = try makeSession { _ in (200, [:], Data("{}".utf8)) }
        let engine = VoiceCallEngine(http: session.http)
        engine.setCallIdentityForTesting(agentId: "bot-alpha", callId: "call-1", state: .listening)

        // Streaming input audio transcription delta
        engine.handleServerJSON(#"{"type":"input_audio_buffer.speech_started"}"#)
        #expect(engine.state == .userSpeaking)
        engine.handleServerJSON(#"{"type":"conversation.item.input_audio_transcription.delta","delta":"Hello "}"#)
        engine.handleServerJSON(#"{"type":"conversation.item.input_audio_transcription.delta","delta":"RokBot"}"#)
        #expect(engine.userTranscript == "Hello RokBot")
        engine.handleServerJSON(#"{"type":"conversation.item.input_audio_transcription.completed","transcript":"Hello RokBot!"}"#)
        #expect(engine.recordedTurns.count == 1)
        #expect(engine.recordedTurns[0].speaker == "user")
        #expect(engine.recordedTurns[0].text == "Hello RokBot!")

        // Text-only assistant response turn capture without audio_transcript.done
        engine.handleServerJSON(#"{"type":"response.created"}"#)
        engine.handleServerJSON(#"{"type":"response.text.delta","delta":"Hi there."}"#)
        engine.handleServerJSON(#"{"type":"response.done"}"#)
        #expect(engine.recordedTurns.count == 2)
        #expect(engine.recordedTurns[1].speaker == "assistant")
        #expect(engine.recordedTurns[1].text == "Hi there.")

        // Cancellation resets speaking state cleanly
        engine.setCallIdentityForTesting(agentId: "bot-alpha", callId: "call-1", state: .botSpeaking)
        engine.handleServerJSON(#"{"type":"response.cancelled"}"#)
        #expect(engine.state == .listening)
        #expect(engine.outputLevel == 0)
    }

    @Test("R3 VNCBridgeMessage parses latencyMs and errorMessage while rejecting negative latency")
    func vncBridgeLatencyAndErrorParsing() {
        let valid = VNCBridgeMessage.parse([
            "rokbotVnc": 1,
            "event": "status",
            "phase": "connected",
            "latencyMs": 38,
        ])
        #expect(valid?.phase == "connected")
        #expect(valid?.latencyMs == 38)
        #expect(valid?.errorMessage == nil)

        let reconnecting = VNCBridgeMessage.parse([
            "rokbotVnc": 1,
            "event": "status",
            "phase": "reconnecting",
            "rttMs": -5,
            "error": "Socket reset",
        ])
        #expect(reconnecting?.phase == "reconnecting")
        #expect(reconnecting?.latencyMs == nil)
        #expect(reconnecting?.errorMessage == "Socket reset")
    }

    @Test("TranscriptNormaliser parses voice memo audioStatus and audioError without path")
    func voiceMemoAudioStatusParsing() throws {
        let synthData = Data("""
        {
          "kind": "send-message",
          "id": "voice-synth-1",
          "timestampMs": 1000,
          "voice_memo": true,
          "message": {
            "type": "voice",
            "voice_memo": true,
            "content": "",
            "attachments": [
              {
                "kind": "audio",
                "fileName": "voice-synth-1.mp3",
                "mimeType": "audio/mpeg",
                "durationMs": 2600,
                "transcript": "Synthesizing audio",
                "audioStatus": "synthesizing"
              }
            ]
          }
        }
        """.utf8)
        let synthEntry = try #require(TranscriptNormaliser.normalise(try JSONValue.decode(synthData)))
        #expect(synthEntry.voiceMemo == true)
        #expect(synthEntry.attachments.count == 1)
        #expect(synthEntry.attachments[0].path == nil)
        #expect(synthEntry.attachments[0].audioStatus == "synthesizing")
        #expect(synthEntry.attachments[0].audioError == nil)

        let failData = Data("""
        {
          "kind": "send-message",
          "id": "voice-fail-1",
          "timestampMs": 2000,
          "voice_memo": true,
          "message": {
            "type": "voice",
            "voice_memo": true,
            "content": "",
            "attachments": [
              {
                "kind": "audio",
                "fileName": "voice-fail-1.mp3",
                "mimeType": "audio/mpeg",
                "transcript": "Failed audio",
                "audio_status": "failed",
                "audio_error": "HTTP 401"
              }
            ]
          }
        }
        """.utf8)
        let failEntry = try #require(TranscriptNormaliser.normalise(try JSONValue.decode(failData)))
        #expect(failEntry.attachments[0].audioStatus == "failed")
        #expect(failEntry.attachments[0].audioError == "HTTP 401")
    }
}
