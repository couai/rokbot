import Foundation
import Testing
@testable import RokBotCore

@Suite("Round 6 Track D Jump-to-Unread, Group Composer Hint & Clear Search Tests")
struct TrackDRound6Tests {
    @MainActor
    private func makeSession(
        handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    ) throws -> (AppSessionViewModel, RokBotHTTPClient) {
        let transport = MockTransport(handler: handler)
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "6", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        return (session, client)
    }

    @Test("D1: firstNewEntryId anchors unread position in visibleEntries and supports precedes check")
    @MainActor
    func firstNewEntryIdAndPrecedesCheck() async throws {
        let (session, _) = try makeSession { req in
            switch req.url?.path {
            case "/api/openAgentWindowed":
                return (200, [:], Data("""
                {
                  "entries": [
                    { "id": "e1", "kind": "message", "role": "user", "content": "hi", "timestampMs": 1000, "seq": 1 },
                    { "id": "e2", "kind": "message", "role": "assistant", "content": "hello", "timestampMs": 2000, "seq": 2 },
                    { "id": "e3", "kind": "message", "role": "assistant", "content": "unread item", "timestampMs": 3000, "seq": 3 },
                    { "id": "e4", "kind": "message", "role": "assistant", "content": "latest item", "timestampMs": 4000, "seq": 4 }
                  ],
                  "reachesBoundary": true
                }
                """.utf8))
            case "/api/setAgentUnread":
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            default:
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
        }

        let vm = ChatViewModel(agentId: "main", session: session)
        await vm.loadInitialWindow()
        #expect(vm.visibleEntries.map(\.id) == ["e1", "e2", "e3", "e4"])

        let target = try #require(vm.visibleEntries.first { $0.id == "e3" })
        await vm.markAsUnread(from: target)
        #expect(vm.firstNewEntryId == "e3")

        let firstIdx = vm.visibleEntries.firstIndex(where: { $0.id == vm.firstNewEntryId })
        let scrolledLaterIdx = vm.visibleEntries.firstIndex(where: { $0.id == "e4" })
        let scrolledEarlierIdx = vm.visibleEntries.firstIndex(where: { $0.id == "e1" })
        #expect(firstIdx != nil && scrolledLaterIdx != nil && firstIdx! < scrolledLaterIdx!)
        #expect(firstIdx != nil && scrolledEarlierIdx != nil && !(firstIdx! < scrolledEarlierIdx!))
    }

    @Test("D2: Group AgentSummary detection and SearchScoring empty-query restoration")
    func groupAgentAndClearSearchBehavior() throws {
        let groupJSON = JSONValue.object([
            "id": .string("grp-1"),
            "name": .string("Design Council"),
            "isGroup": .bool(true),
            "type": .string("group"),
            "memberAgentIds": .array([.string("a1"), .string("a2")]),
        ])
        let soloJSON = JSONValue.object([
            "id": .string("a1"),
            "name": .string("Coder"),
            "isGroup": .bool(false),
        ])

        let groupAgent = try #require(AgentSummary(json: groupJSON))
        let soloAgent = try #require(AgentSummary(json: soloJSON))
        #expect(groupAgent.isGroup == true)
        #expect(soloAgent.isGroup == false)

        let agents = [groupAgent, soloAgent]
        let noMatch = SearchScoring.rankAgents(agents, pinnedIds: [], query: "nonexistent-xyz", filter: .all)
        #expect(noMatch.isEmpty)
        #expect(!SearchScoring.normalize("nonexistent-xyz").isEmpty)

        // Resetting query to "" (Clear Search CTA) restores non-empty ranking and clears active query
        #expect(SearchScoring.normalize("").isEmpty)
        let restored = SearchScoring.rankAgents(agents, pinnedIds: [], query: "", filter: .all)
        #expect(restored.count == 2)
    }

    @Test("R8: parseDiskPressureWarning ignores empty, 0MB, inactive, or healthy payloads")
    @MainActor
    func diskPressureValidation() {
        #expect(AppSessionViewModel.parseDiskPressureWarning(.null) == nil)
        #expect(AppSessionViewModel.parseDiskPressureWarning(.object([:])) == nil)
        #expect(AppSessionViewModel.parseDiskPressureWarning(.object([
            "level": .string("warn"),
            "freeBytes": .number(0),
            "totalBytes": .number(0),
        ])) == nil)
        #expect(AppSessionViewModel.parseDiskPressureWarning(.object([
            "level": .string("ok"),
            "freeBytes": .number(1024.0 * 1024.0 * 500.0),
        ])) == nil)
        #expect(AppSessionViewModel.parseDiskPressureWarning(.object([
            "level": .string("warn"),
            "active": .bool(false),
            "freeBytes": .number(1024.0 * 1024.0 * 500.0),
        ])) == nil)
        let valid = AppSessionViewModel.parseDiskPressureWarning(.object([
            "level": .string("critical"),
            "freeMb": .number(256),
            "totalMb": .number(4096),
        ]))
        #expect(valid != nil)
        #expect(valid?.contains("256 MB") == true)
    }

    @Test("R8: already-read agent with lastMessageAt does not trigger stale NEW divider on open")
    @MainActor
    func alreadyReadAgentHasNoStaleNewDivider() async throws {
        let (session, _) = try makeSession { req in
            switch req.url?.path {
            case "/api/openAgentWindowed":
                return (200, [:], Data("""
                {
                  "entries": [
                    { "id": "e1", "kind": "message", "role": "user", "content": "hi", "timestampMs": 1000, "seq": 1 },
                    { "id": "e2", "kind": "message", "role": "assistant", "content": "hello", "timestampMs": 4000, "seq": 2 }
                  ],
                  "reachesBoundary": true
                }
                """.utf8))
            default:
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
        }
        let readAgent = try #require(AgentSummary(json: .object([
            "id": .string("bot-read"),
            "name": .string("BotRead"),
            "lastViewedAt": .number(2500),
            "lastMessageAt": .number(4000),
            "hasUnread": .bool(false),
            "unreadCount": .number(0),
            "isGroup": .bool(false),
        ])))
        session.home.replaceRoster([readAgent])

        let vm = ChatViewModel(agentId: "bot-read", session: session)
        await vm.onAppear()
        #expect(vm.firstNewEntryId == nil)
    }

    @Test("R10: response.done keeps .botSpeaking while MP3 playback or queue is active and enters .listening once drained")
    @MainActor
    func voiceResponseDoneWaitsForMP3QueueDrain() {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        engine.mp3PlaybackFactoryForTesting = { _ in true }

        let chunk1 = Data([0x49, 0x44, 0x33, 0x01])
        let chunk2 = Data([0x49, 0x44, 0x33, 0x02])
        engine.handleServerJSON(#"{"type":"response.output_audio_transcript.delta","delta":"Testing audio tail"}"#)
        engine.handleServerJSON(#"{"type":"response.audio.mp3","audio":"\#(chunk1.base64EncodedString())"}"#)
        engine.handleServerJSON(#"{"type":"response.audio.mp3","audio":"\#(chunk2.base64EncodedString())"}"#)
        #expect(engine.state == .botSpeaking)

        // response.done arrives before audio playback finishes: must stay in .botSpeaking
        engine.handleServerJSON(#"{"type":"response.done"}"#)
        #expect(engine.state == .botSpeaking)

        // Drain first chunk -> still playing second chunk -> must stay in .botSpeaking
        engine.finishCurrentMP3ChunkForTesting()
        #expect(engine.state == .botSpeaking)

        // Drain final chunk -> now returns to .listening
        engine.finishCurrentMP3ChunkForTesting()
        #expect(engine.state == .listening)
    }

    @Test("R11: legacy host 404 fallbacks on getModelSummary and getModelConfig return structured defaults")
    @MainActor
    func legacyHostModelEndpoints404Fallback() async throws {
        let (_, client) = try makeSession { req in
            switch req.url?.path {
            case "/local/model/summary", "/local/model":
                return (404, [:], Data(#"{"error":"not found"}"#.utf8))
            default:
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
        }
        let summary = try await client.getModelSummary()
        #expect(summary.ok == false)
        #expect(summary.profiles.isEmpty)
        let cfg = try await client.getModelConfig()
        #expect(cfg["ok"] == .bool(false))
    }

    @Test("R18: strippedMarkdownPreview strips bold, code ticks, and list bullets for Home/Notification snippets")
    func markdownPreviewStripping() {
        let sample = "**杭州今天**：\n- `晴` 10~18°C [详情](https://example.com)"
        #expect(sample.strippedMarkdownPreview == "杭州今天： 晴 10~18°C 详情")
        let codeBlock = "```\nSECRET=OK\n```"
        #expect(codeBlock.strippedMarkdownPreview == "SECRET=OK")
        let snake = "MIMO_TOKEN a__b__c 中文_foo_中文 __粗体__ _斜体_"
        #expect(TranscriptNormaliser.stripMarkdownForPreview(snake) == "MIMO_TOKEN a__b__c 中文_foo_中文 粗体 斜体")
        #expect(TranscriptNormaliser.stripMarkdownForPreview("你好*斜体*世界 2 * 3") == "你好斜体世界 2 * 3")
    }

    @Test("Notification banner formatting strips Markdown and truncated 200-char syntax cleanly")
    func notificationBannerFormatting() {
        let rich = "### **部署完成**\n- 状态：`ok` *已验证*\n- 查看 [构建日志](https://example.com/123)"
        #expect(TranscriptNormaliser.formatNotificationBody(rich) == "部署完成 状态：ok 已验证 查看 构建日志")
        #expect(rich.strippedMarkdownPreview == "部署完成 状态：ok 已验证 查看 构建日志")

        let truncatedBold = "<think>hidden</think>任务完成：**正在同步生产"
        #expect(TranscriptNormaliser.formatNotificationBody(truncatedBold) == "任务完成：正在同步生产")

        let truncatedCode = "运行 `swift test"
        #expect(TranscriptNormaliser.formatNotificationBody(truncatedCode) == "运行 swift test")

        let truncatedFence = "代码：\n```swift\nlet ok = true"
        #expect(TranscriptNormaliser.formatNotificationBody(truncatedFence) == "代码： let ok = true")

        let truncatedLink = "请看 [详情](https://example.com/very/long"
        #expect(TranscriptNormaliser.formatNotificationBody(truncatedLink) == "请看 详情")

        #expect(TranscriptNormaliser.formatNotificationBody("[image]") == "[image]")
        #expect(TranscriptNormaliser.formatNotificationBody("MIMO_TOKEN a__b__c") == "MIMO_TOKEN a__b__c")
    }

    @Test("R24: normalizedRichPreviewMarkdown preserves inline styles and closes truncated markers cleanly")
    func richPreviewMarkdownNormalization() {
        let sample = "- **杭州** 今天 `3~6°C` [详情](https://example.com)"
        #expect(sample.normalizedRichPreviewMarkdown == "**杭州** 今天 `3~6°C` 详情")
        let truncatedBold = "**杭州今天阴有雨"
        #expect(truncatedBold.normalizedRichPreviewMarkdown == "**杭州今天阴有雨**")
        let danglingTrailing = "杭州天气 **"
        #expect(danglingTrailing.normalizedRichPreviewMarkdown == "杭州天气")
        let truncatedLink = "<think>hmm</think>看这里<br>[文档](https://example.com/lo"
        #expect(truncatedLink.normalizedRichPreviewMarkdown == "看这里 文档")
        #expect("foo__bar_baz".normalizedRichPreviewMarkdown == "foo__bar_baz")
    }

    @Test("Rich preview parser extracts voice/media badges, prosody tone tags, and preserves transcripts")
    func parsedRichPreview() {
        let voiceEcho = PreviewRichParser.parse("[Voice note]: [轻快]第二条来了，听听看")
        #expect(voiceEcho.mediaKind == .voice)
        #expect(voiceEcho.toneTags == ["轻快"])
        #expect(voiceEcho.body == "第二条来了，听听看")

        let whisper = PreviewRichParser.parse("[小声呢喃] 对不起嘛……刚才是我")
        #expect(whisper.mediaKind == nil)
        #expect(whisper.toneTags == ["小声呢喃"])
        #expect(whisper.body == "对不起嘛……刚才是我")

        var voiceAgent = AgentSummary(id: "v1", name: "VoiceBot")
        voiceAgent.lastEntryAttachmentCount = 1
        voiceAgent.lastEntryAttachmentKind = "audio"
        voiceAgent.lastMessagePreview = "[轻快]第二条来了"
        let voiceParsed = voiceAgent.parsedRichPreview
        #expect(voiceParsed.mediaKind == .voice)
        #expect(voiceParsed.toneTags == ["轻快"])
        #expect(voiceParsed.body == "第二条来了")

        var imgAgent = AgentSummary(id: "i1", name: "PhotoBot")
        imgAgent.lastEntryAttachmentCount = 3
        imgAgent.lastEntryAttachmentKind = "image"
        imgAgent.lastMessagePreview = "7 张实机配图"
        let imgParsed = imgAgent.parsedRichPreview
        #expect(imgParsed.mediaKind == .image)
        #expect(imgParsed.mediaCount == 3)
        #expect(imgParsed.body == "7 张实机配图")
    }
}
