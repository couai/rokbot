import XCTest
@testable import RokBotCore

final class UsageAndMultiContextParityTests: XCTestCase {
    func testUsageSceneLabelsIncludeWorkerDecisionAndSidecar() {
        XCTAssertEqual(UsageFormatting.sceneLabel("chat", isZh: true), "主线程对话")
        XCTAssertEqual(UsageFormatting.sceneLabel("chat", isZh: false), "Main Chat")
        XCTAssertEqual(UsageFormatting.sceneLabel("summary", isZh: true), "压缩摘要")
        XCTAssertEqual(UsageFormatting.sceneLabel("compaction", isZh: false), "Compaction")
        XCTAssertEqual(UsageFormatting.sceneLabel("subagent", isZh: true), "工作子线程")
        XCTAssertEqual(UsageFormatting.sceneLabel("subagent", isZh: false), "Worker")
        XCTAssertEqual(UsageFormatting.sceneLabel("decision", isZh: true), "智能决策")
        XCTAssertEqual(UsageFormatting.sceneLabel("classifier", isZh: false), "Decision")
        XCTAssertEqual(UsageFormatting.sceneLabel("sidecar", isZh: true), "旁路快回复")
        XCTAssertEqual(UsageFormatting.sceneLabel("sidecar", isZh: false), "Quick Sidecar")
        XCTAssertEqual(UsageFormatting.sceneLabel("review", isZh: true), "自动审查")
    }

    func testContextWindowParserParsesLegacyBloatWorkersAndV2Fallbacks() {
        let payload: JSONValue = .object([
            "agentId": .string("bot-1"),
            "usedTokens": .number(42000),
            "contextWindowTokens": .number(128000),
            "remainingTokens": .number(86000),
            "usagePercent": .number(33),
            "promptCache": .object([
                "cacheReadTokens": .number(30000),
                "cacheWriteTokens": .number(1000),
                "hitRatio": .number(0.714)
            ]),
            "breakdown": .object([
                "system": .number(4000),
                "tools": .number(2000),
                "conversation": .number(8000),
                "toolResults": .number(28000)
            ]),
            "compaction": .object([
                "lastCompactedAtMs": .number(1700000000000),
                "thresholdTokens": .number(96000),
                "workerPolicy": .object([
                    "resumeThresholdPercent": .number(70),
                    "stepThresholdPercent": .number(78),
                    "idleCompactionEnabled": .bool(true),
                    "overflowRetryEnabled": .bool(true)
                ])
            ]),
            "aggregate": .object([
                "mainUsagePercent": .number(33),
                "mainHealth": .string("ok"),
                "workerCount": .number(1),
                "activeWorkerCount": .number(0),
                "stickyWorkerCount": .number(1),
                "maxWorkerUsagePercent": .number(78),
                "maxUsagePercent": .number(78),
                "totalUsedTokens": .number(57000),
                "overallHealth": .string("warn"),
                "highestWorkerId": .string("sub-1")
            ]),
            "selectedWorkerId": .string("sub-1"),
            "workerItems": .array([
                .object([
                    "id": .string("wi-1"),
                    "category": .string("conversation"),
                    "label": .string("user"),
                    "tokens": .number(500),
                    "preview": .string("Inspect auth flow")
                ])
            ]),
            "legacyToolBloat": .object([
                "toolEntries": .number(48),
                "totalEntries": .number(100),
                "toolTokens": .number(28000),
                "conversationTokens": .number(8000),
                "toolSharePercent": .number(78),
                "recommendSlim": .bool(true)
            ]),
            "stickyWorkerId": .string("sub-1"),
            "workers": .array([
                .object([
                    "subagentId": .string("sub-1"),
                    "subagentType": .string("generalPurpose"),
                    "status": .string("done"),
                    "isSticky": .bool(true),
                    "model": .string("codex/gpt-6.3-astra"),
                    "usedTokens": .number(15000),
                    "contextWindowTokens": .number(200000),
                    "remainingTokens": .number(185000),
                    "usagePercent": .number(8),
                    "stepsCompleted": .number(4),
                    "promptPreview": .string("Refactor auth"),
                    "promptCache": .object([
                        "hitRatio": .number(0.82),
                        "cacheReadTokens": .number(12300)
                    ]),
                    "breakdown": .object([
                        "system": .number(1500),
                        "conversation": .number(13500)
                    ]),
                    "usageTotals": .object([
                        "requests": .number(3),
                        "inputTokens": .number(12000),
                        "outputTokens": .number(3000),
                        "cachedTokens": .number(9800),
                        "totalTokens": .number(15000),
                        "costUsd": .number(0.025)
                    ])
                ])
            ])
        ])

        let snap = ContextWindowParser.parse(payload)
        XCTAssertTrue(snap.promptCache.supported)
        XCTAssertEqual(snap.promptCache.hitRatePercent, 71.4, accuracy: 0.2)
        XCTAssertEqual(snap.breakdown.systemTokens, 4000)
        XCTAssertEqual(snap.breakdown.toolResultsTokens, 28000)
        XCTAssertEqual(snap.compaction.lastCompactedAt, 1700000000000)
        XCTAssertEqual(snap.compaction.workerPolicy?.stepThresholdPercent, 78)
        XCTAssertEqual(snap.aggregate?.workerCount, 1)
        XCTAssertEqual(snap.aggregate?.overallHealth, "warn")
        XCTAssertEqual(snap.selectedWorkerId, "sub-1")
        XCTAssertEqual(snap.workerItems?.count, 1)
        XCTAssertEqual(snap.legacyToolBloat?.toolEntries, 48)
        XCTAssertEqual(snap.legacyToolBloat?.recommendSlim, true)
        XCTAssertEqual(snap.stickyWorkerId, "sub-1")
        XCTAssertEqual(snap.workers.count, 1)
        XCTAssertEqual(snap.workers[0].model, "codex/gpt-6.3-astra")
        XCTAssertTrue(snap.workers[0].isSticky)
        XCTAssertEqual(snap.workers[0].cacheHitRatio, 0.82, accuracy: 0.01)
        XCTAssertEqual(snap.workers[0].breakdown?.systemTokens, 1500)
        XCTAssertEqual(snap.workers[0].usageTotals?.total, 15000)
        XCTAssertEqual(snap.workers[0].usageTotals?.costUsd ?? 0, 0.025, accuracy: 0.001)
    }

    func testUsageReportParsesRoleBreakdownAndSubagentId() {
        let json: JSONValue = .object([
            "version": .number(2),
            "roleBreakdown": .array([
                .object([
                    "role": .string("worker"),
                    "labelZh": .string("工作子线程"),
                    "labelEn": .string("Workers"),
                    "share": .number(0.6),
                    "total": .number(3000),
                    "cacheHitRate": .number(0.25)
                ])
            ]),
            "requests": .object([
                "total": .number(1),
                "offset": .number(0),
                "limit": .number(20),
                "items": .array([
                    .object([
                        "id": .string("r1"),
                        "kind": .string("subagent"),
                        "role": .string("worker"),
                        "subagentId": .string("sub-abc-123")
                    ])
                ])
            ])
        ])
        let rep = UsageReportV2Parser.parse(json)
        XCTAssertEqual(rep.roleBreakdown.count, 1)
        XCTAssertEqual(rep.roleBreakdown[0].role, "worker")
        XCTAssertEqual(rep.roleBreakdown[0].totals.cacheHitRate ?? 0, 0.25, accuracy: 0.001)
        XCTAssertEqual(rep.items.first?.subagentId, "sub-abc-123")
    }
}
