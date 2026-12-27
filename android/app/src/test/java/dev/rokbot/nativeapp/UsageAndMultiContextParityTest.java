package dev.rokbot.nativeapp;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class UsageAndMultiContextParityTest {
    @Test
    public void usageKindLabelsIncludeWorkerDecisionAndSidecar() {
        assertEquals("主线程对话", UsageReport.kindLabel("chat", true));
        assertEquals("Main Chat", UsageReport.kindLabel("chat", false));
        assertEquals("压缩摘要", UsageReport.kindLabel("summary", true));
        assertEquals("Compaction", UsageReport.kindLabel("compaction", false));
        assertEquals("工作子线程", UsageReport.kindLabel("subagent", true));
        assertEquals("Workers", UsageReport.kindLabel("subagent", false));
        assertEquals("智能决策", UsageReport.kindLabel("decision", true));
        assertEquals("Decision", UsageReport.kindLabel("decision", false));
        assertEquals("旁路快回复", UsageReport.kindLabel("sidecar", true));
        assertEquals("Quick Sidecar", UsageReport.kindLabel("sidecar", false));
        assertEquals("语音", UsageReport.kindLabel("voice", true));
    }

    @Test
    public void parseSnapshotReadsLegacyBloatWorkersAndV2Fallbacks() throws Exception {
        JSONObject root = new JSONObject()
                .put("agentId", "bot-1")
                .put("usedTokens", 42000)
                .put("contextWindowTokens", 128000)
                .put("remainingTokens", 86000)
                .put("usagePercent", 33)
                .put("promptCache", new JSONObject()
                        .put("cacheReadTokens", 30000)
                        .put("cacheWriteTokens", 1000)
                        .put("hitRatio", 0.714))
                .put("breakdown", new JSONObject()
                        .put("system", 4000)
                        .put("tools", 2000)
                        .put("conversation", 8000)
                        .put("toolResults", 28000))
                .put("compaction", new JSONObject()
                        .put("lastCompactedAtMs", 1700000000000L)
                        .put("thresholdTokens", 96000)
                        .put("workerPolicy", new JSONObject()
                                .put("resumeThresholdPercent", 70)
                                .put("stepThresholdPercent", 78)
                                .put("idleCompactionEnabled", true)
                                .put("overflowRetryEnabled", true)))
                .put("aggregate", new JSONObject()
                        .put("mainUsagePercent", 33)
                        .put("mainHealth", "ok")
                        .put("workerCount", 1)
                        .put("activeWorkerCount", 0)
                        .put("stickyWorkerCount", 1)
                        .put("maxWorkerUsagePercent", 78)
                        .put("maxUsagePercent", 78)
                        .put("totalUsedTokens", 57000)
                        .put("overallHealth", "warn")
                        .put("highestWorkerId", "sub-1"))
                .put("selectedWorkerId", "sub-1")
                .put("workerItems", new JSONArray().put(new JSONObject()
                        .put("id", "wi-1")
                        .put("category", "conversation")
                        .put("label", "user")
                        .put("tokens", 500)
                        .put("preview", "Inspect auth flow")))
                .put("legacyToolBloat", new JSONObject()
                        .put("toolEntries", 48)
                        .put("totalEntries", 100)
                        .put("toolTokens", 28000)
                        .put("conversationTokens", 8000)
                        .put("toolSharePercent", 78)
                        .put("recommendSlim", true))
                .put("stickyWorkerId", "sub-1")
                .put("workers", new JSONArray().put(new JSONObject()
                        .put("subagentId", "sub-1")
                        .put("subagentType", "generalPurpose")
                        .put("status", "done")
                        .put("isSticky", true)
                        .put("model", "codex/gpt-6.3-astra")
                        .put("usedTokens", 15000)
                        .put("contextWindowTokens", 200000)
                        .put("remainingTokens", 185000)
                        .put("usagePercent", 8)
                        .put("stepsCompleted", 4)
                        .put("promptPreview", "Refactor auth")
                        .put("promptCache", new JSONObject()
                                .put("hitRatio", 0.82)
                                .put("cacheReadTokens", 12300))
                        .put("breakdown", new JSONObject()
                                .put("system", 1500)
                                .put("conversation", 13500))
                        .put("usageTotals", new JSONObject()
                                .put("requests", 3)
                                .put("inputTokens", 12000)
                                .put("outputTokens", 3000)
                                .put("cachedTokens", 9800)
                                .put("totalTokens", 15000)
                                .put("costUsd", 0.025))));

        BotContextModel.ContextSnapshot snap = BotContextModel.parseSnapshot(root);
        assertNotNull(snap);
        assertTrue(snap.promptCache.supported);
        assertEquals(71.4, snap.promptCache.hitRatePercent, 0.2);
        assertEquals(4000L, snap.breakdown.systemTokens);
        assertEquals(28000L, snap.breakdown.toolResultsTokens);
        assertEquals(1700000000000L, snap.compaction.lastCompactedAt);
        assertNotNull(snap.compaction.workerPolicy);
        assertEquals(78.0, snap.compaction.workerPolicy.stepThresholdPercent, 0.01);
        assertNotNull(snap.aggregate);
        assertEquals(1, snap.aggregate.workerCount);
        assertEquals("warn", snap.aggregate.overallHealth);
        assertEquals("sub-1", snap.selectedWorkerId);
        assertNotNull(snap.workerItems);
        assertEquals(1, snap.workerItems.size());
        assertNotNull(snap.legacyToolBloat);
        assertEquals(48, snap.legacyToolBloat.toolEntries);
        assertTrue(snap.legacyToolBloat.recommendSlim);
        assertEquals("sub-1", snap.stickyWorkerId);
        assertEquals(1, snap.workers.size());
        assertEquals("codex/gpt-6.3-astra", snap.workers.get(0).model);
        assertTrue(snap.workers.get(0).isSticky);
        assertEquals(0.82, snap.workers.get(0).cacheHitRatio, 0.01);
        assertNotNull(snap.workers.get(0).breakdown);
        assertEquals(1500L, snap.workers.get(0).breakdown.systemTokens);
        assertNotNull(snap.workers.get(0).usageTotals);
        assertEquals(15000L, snap.workers.get(0).usageTotals.total);
        assertEquals(0.025, snap.workers.get(0).usageTotals.costUsd, 0.001);
        String cardDetail = BotContextModel.formatCardDetail(snap, 0, true);
        assertTrue(cardDetail.contains("+1 子线程"));
        assertTrue(cardDetail.contains("78%"));
    }

    @Test
    public void usageReportParsesRoleBreakdownAndSubagentId() throws Exception {
        JSONObject json = new JSONObject()
                .put("version", 2)
                .put("roleBreakdown", new JSONArray().put(new JSONObject()
                        .put("role", "worker")
                        .put("labelZh", "工作子线程")
                        .put("labelEn", "Workers")
                        .put("share", 0.6)
                        .put("total", 3000)
                        .put("cacheHitRate", 0.25)))
                .put("requests", new JSONObject()
                        .put("total", 1)
                        .put("offset", 0)
                        .put("limit", 20)
                        .put("items", new JSONArray().put(new JSONObject()
                                .put("id", "r1")
                                .put("kind", "subagent")
                                .put("role", "worker")
                                .put("subagentId", "sub-abc-123"))));
        UsageReport.Report rep = UsageReport.parse(json);
        assertEquals(1, rep.roleBreakdown.size());
        assertEquals("worker", rep.roleBreakdown.get(0).role);
        assertEquals(0.25, rep.roleBreakdown.get(0).cacheHitRate, 0.001);
        assertEquals("sub-abc-123", rep.items.get(0).subagentId);
    }
}
