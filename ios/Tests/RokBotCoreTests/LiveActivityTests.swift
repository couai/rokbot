import Foundation
import RokBotLiveActivityKit
import Testing

@Suite("RokBot Live Activity Kit")
struct LiveActivityTests {
    @Test("Truncates compact shortText to 7 characters")
    func truncatesShortText() {
        #expect(RokBotLiveActivityFormatter.truncateShortText("  3/5  ") == "3/5")
        #expect(RokBotLiveActivityFormatter.truncateShortText("待审批") == "待审批")
        #expect(RokBotLiveActivityFormatter.truncateShortText("正在执行一个超长命令标题").count == 7)
    }

    @Test("Computes 5-segment progress bar flags")
    func segmentFlags() {
        let flags = RokBotLiveActivityFormatter.filledSegmentFlags(done: 3, total: 5, barSegments: 5)
        #expect(flags == [true, true, true, false, false])
        #expect(RokBotLiveActivityFormatter.filledSegmentFlags(done: 0, total: 0) == [false, false, false, false, false])
    }

    @Test("Content state encodes under APNs 4KB limit and round-trips cleanly")
    func codableRoundTripAndSizeBudget() throws {
        let state = RokBotLiveActivityContentState(
            kind: .agentRun,
            phase: .subagents,
            shortText: "3/5",
            headline: "执行命令: pnpm test",
            caption: "2 个子任务并行",
            progress: RokBotLiveActivityProgress(done: 3, total: 5),
            runningWorkers: 2,
            startedAtMs: 1_700_000_000_000,
            updatedAtMs: 1_700_000_005_000,
            deepLink: RokBotLiveActivityFormatter.deepLink(for: "atlas")
        )
        let data = try JSONEncoder().encode(state)
        #expect(data.count < RokBotLiveActivityConstants.apnsMaxPayloadBytes)
        let decoded = try JSONDecoder().decode(RokBotLiveActivityContentState.self, from: data)
        #expect(decoded == state)
        #expect(decoded.progress?.percent == 60)
        #expect(decoded.deepLink == "rokbot-local://agent/atlas")
    }
}
