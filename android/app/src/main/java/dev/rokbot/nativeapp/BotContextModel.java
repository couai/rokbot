package dev.rokbot.nativeapp;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * Pure JVM-testable data model and formatters for Bot Context Window inspection,
 * backend compaction threshold display, and manual forced compaction.
 */
public final class BotContextModel {
    private BotContextModel() {}

    public static final class PromptCacheInfo {
        public final boolean supported;
        public final double hitRatePercent;
        public final long cacheReadTokens;
        public final long cacheWriteTokens;
        public final long uncachedInputTokens;

        public PromptCacheInfo(boolean supported, double hitRatePercent, long cacheReadTokens,
                               long cacheWriteTokens, long uncachedInputTokens) {
            this.supported = supported;
            this.hitRatePercent = hitRatePercent;
            this.cacheReadTokens = cacheReadTokens;
            this.cacheWriteTokens = cacheWriteTokens;
            this.uncachedInputTokens = uncachedInputTokens;
        }
    }

    public static final class WorkerPolicyInfo {
        public final double resumeThresholdPercent;
        public final double stepThresholdPercent;
        public final boolean idleCompactionEnabled;
        public final boolean overflowRetryEnabled;

        public WorkerPolicyInfo(double resumeThresholdPercent, double stepThresholdPercent,
                                boolean idleCompactionEnabled, boolean overflowRetryEnabled) {
            this.resumeThresholdPercent = resumeThresholdPercent;
            this.stepThresholdPercent = stepThresholdPercent;
            this.idleCompactionEnabled = idleCompactionEnabled;
            this.overflowRetryEnabled = overflowRetryEnabled;
        }
    }

    public static final class WorkerUsageTotals {
        public final long requests;
        public final long input;
        public final long output;
        public final long cached;
        public final long cacheWrite;
        public final long total;
        public final Double costUsd;

        public WorkerUsageTotals(long requests, long input, long output, long cached,
                                 long cacheWrite, long total, Double costUsd) {
            this.requests = requests;
            this.input = input;
            this.output = output;
            this.cached = cached;
            this.cacheWrite = cacheWrite;
            this.total = total;
            this.costUsd = costUsd;
        }
    }

    public static final class AggregateInfo {
        public final double mainUsagePercent;
        public final String mainHealth;
        public final int workerCount;
        public final int activeWorkerCount;
        public final int stickyWorkerCount;
        public final double maxWorkerUsagePercent;
        public final double maxUsagePercent;
        public final long totalUsedTokens;
        public final String overallHealth;
        public final String highestWorkerId;

        public AggregateInfo(double mainUsagePercent, String mainHealth, int workerCount,
                             int activeWorkerCount, int stickyWorkerCount,
                             double maxWorkerUsagePercent, double maxUsagePercent,
                             long totalUsedTokens, String overallHealth, String highestWorkerId) {
            this.mainUsagePercent = mainUsagePercent;
            this.mainHealth = mainHealth != null ? mainHealth : "ok";
            this.workerCount = workerCount;
            this.activeWorkerCount = activeWorkerCount;
            this.stickyWorkerCount = stickyWorkerCount;
            this.maxWorkerUsagePercent = maxWorkerUsagePercent;
            this.maxUsagePercent = maxUsagePercent;
            this.totalUsedTokens = totalUsedTokens;
            this.overallHealth = overallHealth != null ? overallHealth : "ok";
            this.highestWorkerId = highestWorkerId != null ? highestWorkerId : "";
        }
    }

    public static final class CompactionInfo {
        public final boolean enabled;
        public final long thresholdTokens;
        public final long rawThresholdTokens;
        public final double thresholdPercentOfWindow;
        public final String thresholdSource;
        public final long capTokens;
        public final String capSource;
        public final boolean capped;
        public final long outputReserve;
        public final long inputBudget;
        public final long idleMs;
        public final long minGrowthTokens;
        public final boolean compacting;
        public final long lastCompactedAt;
        public final long lastCompactedBeforeTokens;
        public final String lastCompactedSource;
        public final WorkerPolicyInfo workerPolicy;

        public CompactionInfo(boolean enabled, long thresholdTokens, long rawThresholdTokens,
                              double thresholdPercentOfWindow, String thresholdSource,
                              long capTokens, String capSource, boolean capped,
                              long outputReserve, long inputBudget, long idleMs,
                              long minGrowthTokens, boolean compacting, long lastCompactedAt,
                              long lastCompactedBeforeTokens, String lastCompactedSource) {
            this(enabled, thresholdTokens, rawThresholdTokens, thresholdPercentOfWindow, thresholdSource,
                    capTokens, capSource, capped, outputReserve, inputBudget, idleMs, minGrowthTokens,
                    compacting, lastCompactedAt, lastCompactedBeforeTokens, lastCompactedSource, null);
        }

        public CompactionInfo(boolean enabled, long thresholdTokens, long rawThresholdTokens,
                              double thresholdPercentOfWindow, String thresholdSource,
                              long capTokens, String capSource, boolean capped,
                              long outputReserve, long inputBudget, long idleMs,
                              long minGrowthTokens, boolean compacting, long lastCompactedAt,
                              long lastCompactedBeforeTokens, String lastCompactedSource,
                              WorkerPolicyInfo workerPolicy) {
            this.enabled = enabled;
            this.thresholdTokens = thresholdTokens;
            this.rawThresholdTokens = rawThresholdTokens;
            this.thresholdPercentOfWindow = thresholdPercentOfWindow;
            this.thresholdSource = thresholdSource != null ? thresholdSource : "none";
            this.capTokens = capTokens;
            this.capSource = capSource != null ? capSource : "none";
            this.capped = capped;
            this.outputReserve = outputReserve;
            this.inputBudget = inputBudget;
            this.idleMs = idleMs;
            this.minGrowthTokens = minGrowthTokens;
            this.compacting = compacting;
            this.lastCompactedAt = lastCompactedAt;
            this.lastCompactedBeforeTokens = lastCompactedBeforeTokens;
            this.lastCompactedSource = lastCompactedSource != null ? lastCompactedSource : "";
            this.workerPolicy = workerPolicy;
        }
    }

    public static final class BreakdownInfo {
        public final long systemTokens;
        public final long toolsTokens;
        public final long toolResultsTokens;
        public final long conversationTokens;
        public final long remainingTokens;
        public final int systemCount;
        public final int toolsCount;
        public final int toolResultsCount;
        public final int conversationCount;

        public BreakdownInfo(long systemTokens, long toolsTokens, long toolResultsTokens,
                             long conversationTokens, long remainingTokens,
                             int systemCount, int toolsCount, int toolResultsCount,
                             int conversationCount) {
            this.systemTokens = systemTokens;
            this.toolsTokens = toolsTokens;
            this.toolResultsTokens = toolResultsTokens;
            this.conversationTokens = conversationTokens;
            this.remainingTokens = remainingTokens;
            this.systemCount = systemCount;
            this.toolsCount = toolsCount;
            this.toolResultsCount = toolResultsCount;
            this.conversationCount = conversationCount;
        }
    }

    public static final class ContextItem {
        public final String id;
        public final String category;
        public final String title;
        public final String subtitle;
        public final long tokens;
        public final int charCount;
        public final boolean truncated;
        public final String preview;
        public final String content;

        public ContextItem(String id, String category, String title, String subtitle,
                           long tokens, int charCount, boolean truncated,
                           String preview, String content) {
            this.id = id != null ? id : "";
            this.category = category != null ? category : "conversation";
            this.title = title != null ? title : "";
            this.subtitle = subtitle != null ? subtitle : "";
            this.tokens = tokens;
            this.charCount = charCount;
            this.truncated = truncated;
            this.preview = preview != null ? preview : "";
            this.content = content != null ? content : "";
        }
    }

    public static final class LegacyToolBloat {
        public final int toolEntries;
        public final int totalEntries;
        public final long toolTokens;
        public final long conversationTokens;
        public final double toolSharePercent;
        public final boolean recommendSlim;

        public LegacyToolBloat(int toolEntries, int totalEntries, long toolTokens,
                               long conversationTokens, double toolSharePercent, boolean recommendSlim) {
            this.toolEntries = toolEntries;
            this.totalEntries = totalEntries;
            this.toolTokens = toolTokens;
            this.conversationTokens = conversationTokens;
            this.toolSharePercent = toolSharePercent;
            this.recommendSlim = recommendSlim;
        }
    }

    public static final class WorkerSnapshot {
        public final String subagentId;
        public final String subagentType;
        public final String status;
        public final boolean isSticky;
        public final String model;
        public final long usedTokens;
        public final long contextWindowTokens;
        public final long remainingTokens;
        public final double usagePercent;
        public final String health;
        public final String source;
        public final boolean inFlight;
        public final int stepsCompleted;
        public final int messageCount;
        public final String promptPreview;
        public final double cacheHitRatio;
        public final long cacheReadTokens;
        public final BreakdownInfo breakdown;
        public final WorkerUsageTotals usageTotals;
        public final String worktreeBranch;
        public final long startedAtMs;
        public final long endedAtMs;
        public final long updatedAtMs;

        public WorkerSnapshot(String subagentId, String subagentType, String status, boolean isSticky,
                              String model, long usedTokens, long contextWindowTokens, long remainingTokens,
                              double usagePercent, String health, String source, boolean inFlight,
                              int stepsCompleted, int messageCount, String promptPreview,
                              double cacheHitRatio, long cacheReadTokens, String worktreeBranch,
                              long startedAtMs, long endedAtMs, long updatedAtMs) {
            this(subagentId, subagentType, status, isSticky, model, usedTokens, contextWindowTokens,
                    remainingTokens, usagePercent, health, source, inFlight, stepsCompleted, messageCount,
                    promptPreview, cacheHitRatio, cacheReadTokens, null, null, worktreeBranch,
                    startedAtMs, endedAtMs, updatedAtMs);
        }

        public WorkerSnapshot(String subagentId, String subagentType, String status, boolean isSticky,
                              String model, long usedTokens, long contextWindowTokens, long remainingTokens,
                              double usagePercent, String health, String source, boolean inFlight,
                              int stepsCompleted, int messageCount, String promptPreview,
                              double cacheHitRatio, long cacheReadTokens, BreakdownInfo breakdown,
                              WorkerUsageTotals usageTotals, String worktreeBranch,
                              long startedAtMs, long endedAtMs, long updatedAtMs) {
            this.subagentId = subagentId != null ? subagentId : "";
            this.subagentType = subagentType != null ? subagentType : "generalPurpose";
            this.status = status != null ? status : "done";
            this.isSticky = isSticky;
            this.model = model != null ? model : "";
            this.usedTokens = usedTokens;
            this.contextWindowTokens = contextWindowTokens;
            this.remainingTokens = remainingTokens;
            this.usagePercent = usagePercent;
            this.health = health != null ? health : "ok";
            this.source = source != null ? source : "estimated";
            this.inFlight = inFlight;
            this.stepsCompleted = stepsCompleted;
            this.messageCount = messageCount;
            this.promptPreview = promptPreview != null ? promptPreview : "";
            this.cacheHitRatio = cacheHitRatio;
            this.cacheReadTokens = cacheReadTokens;
            this.breakdown = breakdown;
            this.usageTotals = usageTotals;
            this.worktreeBranch = worktreeBranch != null ? worktreeBranch : "";
            this.startedAtMs = startedAtMs;
            this.endedAtMs = endedAtMs;
            this.updatedAtMs = updatedAtMs;
        }
    }

    public static final class ContextSnapshot {
        public final boolean ok;
        public final String agentId;
        public final String agentName;
        public final boolean isRunning;
        public final boolean inFlight;
        public final String source;
        public final long observedAt;
        public final String model;
        public final String reportedModel;
        public final String providerName;
        public final String apiFormat;
        public final long usedTokens;
        public final long contextWindowTokens;
        public final double usagePercent;
        public final long remainingTokens;
        public final long estimatedRemainingRequests;
        public final String health;
        public final PromptCacheInfo promptCache;
        public final CompactionInfo compaction;
        public final BreakdownInfo breakdown;
        public final List<ContextItem> items;
        public final LegacyToolBloat legacyToolBloat;
        public final String stickyWorkerId;
        public final List<WorkerSnapshot> workers;
        public final AggregateInfo aggregate;
        public final String selectedWorkerId;
        public final List<ContextItem> workerItems;

        public ContextSnapshot(boolean ok, String agentId, String agentName, boolean isRunning,
                               boolean inFlight, String source, long observedAt,
                               String model, String reportedModel, String providerName, String apiFormat,
                               long usedTokens, long contextWindowTokens, double usagePercent,
                               long remainingTokens, long estimatedRemainingRequests, String health,
                               PromptCacheInfo promptCache, CompactionInfo compaction,
                               BreakdownInfo breakdown, List<ContextItem> items) {
            this(ok, agentId, agentName, isRunning, inFlight, source, observedAt, model, reportedModel,
                    providerName, apiFormat, usedTokens, contextWindowTokens, usagePercent, remainingTokens,
                    estimatedRemainingRequests, health, promptCache, compaction, breakdown, items,
                    null, "", Collections.emptyList(), null, "", null);
        }

        public ContextSnapshot(boolean ok, String agentId, String agentName, boolean isRunning,
                               boolean inFlight, String source, long observedAt,
                               String model, String reportedModel, String providerName, String apiFormat,
                               long usedTokens, long contextWindowTokens, double usagePercent,
                               long remainingTokens, long estimatedRemainingRequests, String health,
                               PromptCacheInfo promptCache, CompactionInfo compaction,
                               BreakdownInfo breakdown, List<ContextItem> items,
                               LegacyToolBloat legacyToolBloat, String stickyWorkerId,
                               List<WorkerSnapshot> workers) {
            this(ok, agentId, agentName, isRunning, inFlight, source, observedAt, model, reportedModel,
                    providerName, apiFormat, usedTokens, contextWindowTokens, usagePercent, remainingTokens,
                    estimatedRemainingRequests, health, promptCache, compaction, breakdown, items,
                    legacyToolBloat, stickyWorkerId, workers, null, "", null);
        }

        public ContextSnapshot(boolean ok, String agentId, String agentName, boolean isRunning,
                               boolean inFlight, String source, long observedAt,
                               String model, String reportedModel, String providerName, String apiFormat,
                               long usedTokens, long contextWindowTokens, double usagePercent,
                               long remainingTokens, long estimatedRemainingRequests, String health,
                               PromptCacheInfo promptCache, CompactionInfo compaction,
                               BreakdownInfo breakdown, List<ContextItem> items,
                               LegacyToolBloat legacyToolBloat, String stickyWorkerId,
                               List<WorkerSnapshot> workers, AggregateInfo aggregate,
                               String selectedWorkerId, List<ContextItem> workerItems) {
            this.ok = ok;
            this.agentId = agentId != null ? agentId : "";
            this.agentName = agentName != null ? agentName : "";
            this.isRunning = isRunning;
            this.inFlight = inFlight;
            this.source = source != null ? source : "empty";
            this.observedAt = observedAt;
            this.model = model != null ? model : "";
            this.reportedModel = reportedModel != null ? reportedModel : "";
            this.providerName = providerName != null ? providerName : "";
            this.apiFormat = apiFormat != null ? apiFormat : "";
            this.usedTokens = usedTokens;
            this.contextWindowTokens = contextWindowTokens;
            this.usagePercent = usagePercent;
            this.remainingTokens = remainingTokens;
            this.estimatedRemainingRequests = estimatedRemainingRequests;
            this.health = health != null ? health : "unknown";
            this.promptCache = promptCache;
            this.compaction = compaction;
            this.breakdown = breakdown;
            this.items = items != null ? Collections.unmodifiableList(items) : Collections.emptyList();
            this.legacyToolBloat = legacyToolBloat;
            this.stickyWorkerId = stickyWorkerId != null ? stickyWorkerId : "";
            this.workers = workers != null ? Collections.unmodifiableList(workers) : Collections.emptyList();
            this.aggregate = aggregate;
            this.selectedWorkerId = selectedWorkerId != null ? selectedWorkerId : "";
            this.workerItems = workerItems != null ? Collections.unmodifiableList(workerItems) : null;
        }
    }

    public static ContextSnapshot parseSnapshot(JSONObject root) {
        if (root == null) return null;
        JSONObject pcObj = root.optJSONObject("promptCache");
        PromptCacheInfo promptCache;
        if (pcObj != null) {
            long pcRead = pcObj.optLong("cacheReadTokens", 0L);
            long pcWrite = pcObj.optLong("cacheWriteTokens", 0L);
            double pcPct = pcObj.has("hitRatePercent") && !pcObj.isNull("hitRatePercent")
                    ? pcObj.optDouble("hitRatePercent", 0.0)
                    : (pcObj.has("hitRatio") && !pcObj.isNull("hitRatio")
                            ? pcObj.optDouble("hitRatio", 0.0) * 100.0
                            : 0.0);
            boolean pcSupported = pcObj.has("supported")
                    ? pcObj.optBoolean("supported", false)
                    : (pcRead > 0L || pcWrite > 0L || pcPct > 0.0);
            promptCache = new PromptCacheInfo(
                    pcSupported,
                    Math.max(0.0, Math.min(100.0, pcPct)),
                    pcRead,
                    pcWrite,
                    pcObj.optLong("uncachedInputTokens", 0L));
        } else {
            promptCache = new PromptCacheInfo(false, 0.0, 0L, 0L, 0L);
        }

        JSONObject cObj = root.optJSONObject("compaction");
        CompactionInfo compaction;
        if (cObj != null) {
            JSONObject last = cObj.optJSONObject("lastCompacted");
            JSONObject wpObj = cObj.optJSONObject("workerPolicy");
            WorkerPolicyInfo workerPolicy = wpObj != null
                    ? new WorkerPolicyInfo(
                            wpObj.optDouble("resumeThresholdPercent", 70.0),
                            wpObj.optDouble("stepThresholdPercent", 78.0),
                            wpObj.optBoolean("idleCompactionEnabled", true),
                            wpObj.optBoolean("overflowRetryEnabled", true))
                    : null;
            compaction = new CompactionInfo(
                    cObj.optBoolean("enabled", true),
                    cObj.optLong("thresholdTokens", 0L),
                    cObj.optLong("rawThresholdTokens", 0L),
                    cObj.has("thresholdPercentOfWindow") && !cObj.isNull("thresholdPercentOfWindow")
                            ? cObj.optDouble("thresholdPercentOfWindow", 0.0) : 0.0,
                    jsonStr(cObj, "thresholdSource"),
                    cObj.optLong("capTokens", 0L),
                    jsonStr(cObj, "capSource"),
                    cObj.optBoolean("capped", false),
                    cObj.optLong("outputReserve", 0L),
                    cObj.optLong("inputBudget", 0L),
                    cObj.optLong("idleMs", 0L),
                    cObj.optLong("minGrowthTokens", 0L),
                    cObj.optBoolean("compacting", false),
                    last != null ? last.optLong("at", 0L) : cObj.optLong("lastCompactedAtMs", 0L),
                    last != null ? last.optLong("inputTokensAtCompaction", 0L) : 0L,
                    last != null ? jsonStr(last, "source") : "",
                    workerPolicy);
        } else {
            compaction = new CompactionInfo(true, 0L, 0L, 0.0, "none", 0L, "none",
                    false, 0L, 0L, 0L, 0L, false, 0L, 0L, "", null);
        }

        JSONObject bObj = root.optJSONObject("breakdown");
        BreakdownInfo breakdown = bObj != null
                ? new BreakdownInfo(
                        bObj.has("systemTokens") ? bObj.optLong("systemTokens", 0L) : bObj.optLong("system", 0L),
                        bObj.has("toolsTokens") ? bObj.optLong("toolsTokens", 0L) : bObj.optLong("tools", 0L),
                        bObj.has("toolResultsTokens") ? bObj.optLong("toolResultsTokens", 0L) : bObj.optLong("toolResults", 0L),
                        bObj.has("conversationTokens") ? bObj.optLong("conversationTokens", 0L) : bObj.optLong("conversation", 0L),
                        bObj.optLong("remainingTokens", 0L),
                        bObj.optInt("systemCount", 0),
                        bObj.optInt("toolsCount", 0),
                        bObj.optInt("toolResultsCount", 0),
                        bObj.optInt("conversationCount", 0))
                : new BreakdownInfo(0L, 0L, 0L, 0L, 0L, 0, 0, 0, 0);

        List<ContextItem> items = new ArrayList<>();
        JSONArray arr = root.optJSONArray("items");
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject it = arr.optJSONObject(i);
                if (it == null) continue;
                String rawCat = jsonStr(it, "category");
                String normCat = "toolResults".equals(rawCat) ? "tool_results" : rawCat;
                items.add(new ContextItem(
                        jsonStr(it, "id"),
                        normCat,
                        jsonStr(it, "title"),
                        jsonStr(it, "subtitle"),
                        it.optLong("tokens", 0L),
                        it.optInt("charCount", 0),
                        it.optBoolean("truncated", false),
                        jsonStr(it, "preview"),
                        jsonStr(it, "content")));
            }
        }

        long estReqs = root.has("estimatedRemainingRequests") && !root.isNull("estimatedRemainingRequests")
                ? root.optLong("estimatedRemainingRequests", -1L) : -1L;

        JSONObject bloatObj = root.optJSONObject("legacyToolBloat");
        LegacyToolBloat legacyToolBloat = bloatObj != null
                ? new LegacyToolBloat(
                        bloatObj.optInt("toolEntries", 0),
                        bloatObj.optInt("totalEntries", 0),
                        bloatObj.optLong("toolTokens", 0L),
                        bloatObj.optLong("conversationTokens", 0L),
                        bloatObj.optDouble("toolSharePercent", 0.0),
                        bloatObj.optBoolean("recommendSlim", false))
                : null;

        String stickyWorkerId = jsonStr(root, "stickyWorkerId");
        List<WorkerSnapshot> workers = new ArrayList<>();
        JSONArray wArr = root.optJSONArray("workers");
        if (wArr != null) {
            for (int i = 0; i < wArr.length(); i++) {
                JSONObject wo = wArr.optJSONObject(i);
                if (wo == null) continue;
                String sid = jsonStr(wo, "subagentId");
                if (sid.isEmpty()) continue;
                JSONObject wPc = wo.optJSONObject("promptCache");
                long wUsed = wo.optLong("usedTokens", 0L);
                long wWin = wo.optLong("contextWindowTokens", 0L);
                long wRem = wo.optLong("remainingTokens", 0L);
                JSONObject wBdObj = wo.optJSONObject("breakdown");
                BreakdownInfo wBreakdown = wBdObj != null
                        ? new BreakdownInfo(
                                wBdObj.has("systemTokens") ? wBdObj.optLong("systemTokens", 0L) : wBdObj.optLong("system", 0L),
                                wBdObj.has("toolsTokens") ? wBdObj.optLong("toolsTokens", 0L) : wBdObj.optLong("tools", 0L),
                                wBdObj.has("toolResultsTokens") ? wBdObj.optLong("toolResultsTokens", 0L) : wBdObj.optLong("toolResults", 0L),
                                wBdObj.has("conversationTokens") ? wBdObj.optLong("conversationTokens", 0L) : wBdObj.optLong("conversation", 0L),
                                wRem > 0L ? wRem : Math.max(0L, wWin - wUsed),
                                wBdObj.optInt("systemCount", 0),
                                wBdObj.optInt("toolsCount", 0),
                                wBdObj.optInt("toolResultsCount", 0),
                                wBdObj.optInt("conversationCount", 0))
                        : null;
                JSONObject wUtObj = wo.optJSONObject("usageTotals");
                WorkerUsageTotals wUsageTotals = null;
                if (wUtObj != null) {
                    Double costUsd = wUtObj.has("costUsd") && !wUtObj.isNull("costUsd")
                            ? wUtObj.optDouble("costUsd", 0.0) : null;
                    wUsageTotals = new WorkerUsageTotals(
                            wUtObj.optLong("requests", 0L),
                            wUtObj.has("inputTokens") ? wUtObj.optLong("inputTokens", 0L) : wUtObj.optLong("input", 0L),
                            wUtObj.has("outputTokens") ? wUtObj.optLong("outputTokens", 0L) : wUtObj.optLong("output", 0L),
                            wUtObj.has("cachedTokens") ? wUtObj.optLong("cachedTokens", 0L) : wUtObj.optLong("cached", 0L),
                            wUtObj.has("cacheWriteTokens") ? wUtObj.optLong("cacheWriteTokens", 0L) : wUtObj.optLong("cacheWrite", 0L),
                            wUtObj.has("totalTokens") ? wUtObj.optLong("totalTokens", 0L) : wUtObj.optLong("total", 0L),
                            costUsd);
                }
                workers.add(new WorkerSnapshot(
                        sid,
                        jsonStr(wo, "subagentType"),
                        jsonStr(wo, "status"),
                        wo.optBoolean("isSticky", sid.equals(stickyWorkerId)),
                        jsonStr(wo, "model"),
                        wUsed,
                        wWin,
                        wRem,
                        wo.optDouble("usagePercent", 0.0),
                        jsonStr(wo, "health"),
                        jsonStr(wo, "source"),
                        wo.optBoolean("inFlight", false),
                        wo.optInt("stepsCompleted", 0),
                        wo.optInt("messageCount", 0),
                        jsonStr(wo, "promptPreview"),
                        wPc != null ? wPc.optDouble("hitRatio", 0.0) : 0.0,
                        wPc != null ? wPc.optLong("cacheReadTokens", 0L) : 0L,
                        wBreakdown,
                        wUsageTotals,
                        jsonStr(wo, "worktreeBranch"),
                        wo.optLong("startedAtMs", 0L),
                        wo.optLong("endedAtMs", 0L),
                        wo.optLong("updatedAtMs", 0L)));
            }
        }

        JSONObject aggObj = root.optJSONObject("aggregate");
        AggregateInfo aggregate = aggObj != null
                ? new AggregateInfo(
                        aggObj.optDouble("mainUsagePercent", root.optDouble("usagePercent", 0.0)),
                        jsonStr(aggObj, "mainHealth"),
                        aggObj.optInt("workerCount", workers.size()),
                        aggObj.optInt("activeWorkerCount", 0),
                        aggObj.optInt("stickyWorkerCount", 0),
                        aggObj.optDouble("maxWorkerUsagePercent", 0.0),
                        aggObj.optDouble("maxUsagePercent", root.optDouble("usagePercent", 0.0)),
                        aggObj.optLong("totalUsedTokens", 0L),
                        jsonStr(aggObj, "overallHealth"),
                        jsonStr(aggObj, "highestWorkerId"))
                : null;

        String selectedWorkerId = jsonStr(root, "selectedWorkerId");
        List<ContextItem> workerItems = null;
        JSONArray wiArr = root.optJSONArray("workerItems");
        if (wiArr != null) {
            workerItems = new ArrayList<>();
            for (int i = 0; i < wiArr.length(); i++) {
                JSONObject it = wiArr.optJSONObject(i);
                if (it == null) continue;
                String title = jsonStr(it, "title");
                if (title.isEmpty()) title = jsonStr(it, "label");
                workerItems.add(new ContextItem(
                        jsonStr(it, "id"),
                        jsonStr(it, "category"),
                        title,
                        jsonStr(it, "subtitle"),
                        it.optLong("tokens", 0L),
                        it.optInt("charCount", 0),
                        it.optBoolean("truncated", false),
                        jsonStr(it, "preview"),
                        jsonStr(it, "content")));
            }
        }

        return new ContextSnapshot(
                root.optBoolean("ok", true),
                jsonStr(root, "agentId"),
                jsonStr(root, "agentName"),
                root.optBoolean("isRunning", false),
                root.optBoolean("inFlight", false),
                jsonStr(root, "source"),
                root.optLong("observedAt", 0L),
                jsonStr(root, "model"),
                jsonStr(root, "reportedModel"),
                jsonStr(root, "providerName"),
                jsonStr(root, "apiFormat"),
                root.optLong("usedTokens", 0L),
                root.optLong("contextWindowTokens", 0L),
                root.optDouble("usagePercent", 0.0),
                root.optLong("remainingTokens", 0L),
                estReqs,
                jsonStr(root, "health"),
                promptCache,
                compaction,
                breakdown,
                items,
                legacyToolBloat,
                stickyWorkerId,
                workers,
                aggregate,
                selectedWorkerId,
                workerItems);
    }

    public static String formatTokens(long tokens) {
        if (tokens <= 0L) return "0";
        if (tokens < 1_000L) return String.valueOf(tokens);
        if (tokens < 1_000_000L) {
            double k = tokens / 1000.0;
            if (k < 100.0) {
                String formatted = String.format(Locale.US, "%.1f", k);
                if (formatted.endsWith(".0")) formatted = formatted.substring(0, formatted.length() - 2);
                return formatted + "K";
            }
            return Math.round(k) + "K";
        }
        double m = tokens / 1_000_000.0;
        if (Math.abs(m - Math.round(m)) < 0.05) {
            return Math.round(m) + "M";
        }
        String formatted = String.format(Locale.US, "%.1f", m);
        if (formatted.endsWith(".0")) formatted = formatted.substring(0, formatted.length() - 2);
        return formatted + "M";
    }

    public static String formatPercent(double pct) {
        if (pct <= 0.0) return "0%";
        if (pct < 1.0) return String.format(Locale.US, "%.1f%%", pct);
        return Math.round(pct) + "%";
    }

    public static String healthLabel(String health, boolean zh) {
        if ("over_threshold".equals(health)) return zh ? "超过阈值" : "Over threshold";
        if ("near_threshold".equals(health)) return zh ? "接近阈值" : "Near threshold";
        if ("elevated".equals(health)) return zh ? "偏高" : "Elevated";
        if ("healthy".equals(health)) return zh ? "健康" : "Healthy";
        return zh ? "未知" : "Unknown";
    }

    public static String sourceLabel(String source, boolean inFlight, boolean compacting, boolean zh) {
        if (compacting) return zh ? "压缩中" : "Compacting";
        if (inFlight) return zh ? "请求中" : "In flight";
        if ("live".equals(source)) return zh ? "实时" : "Live";
        if ("post-compaction".equals(source)) return zh ? "已压缩" : "Compacted";
        if ("cached".equals(source)) return zh ? "最近请求" : "Cached";
        if ("transcript".equals(source)) return zh ? "会话估算" : "Estimated";
        return zh ? "暂无" : "Empty";
    }

    public static String thresholdSourceLabel(String source, boolean zh) {
        if ("model".equals(source)) return zh ? "模型单独阈值" : "Model override";
        if ("percent".equals(source)) return zh ? "全局百分比" : "Global %";
        if ("absolute".equals(source)) return zh ? "全局固定阈值" : "Global fixed";
        if ("default-90%".equals(source)) return zh ? "默认 90%" : "Default 90%";
        if ("disabled".equals(source)) return zh ? "已关闭" : "Disabled";
        return zh ? "未配置" : "Unset";
    }

    public static String formatThresholdDetail(CompactionInfo c, boolean zh) {
        if (c == null) return zh ? "未知" : "Unknown";
        if (!c.enabled) return zh ? "已关闭（仅支持手动强制压缩）" : "Disabled (manual compact only)";
        if (c.thresholdTokens <= 0L) return zh ? "未确定（等待模型窗口信息）" : "Pending model window";
        String base = formatTokens(c.thresholdTokens) + " tokens";
        List<String> parts = new ArrayList<>();
        if (c.thresholdPercentOfWindow > 0.0) {
            parts.add(formatPercent(c.thresholdPercentOfWindow));
        }
        parts.add(thresholdSourceLabel(c.thresholdSource, zh));
        if (c.capped) {
            parts.add(zh ? "已受上限约束" : "capped");
        }
        return base + " (" + String.join(" · ", parts) + ")";
    }

    public static String formatIdleDelay(long idleMs, boolean zh) {
        if (idleMs <= 0L) return zh ? "达阈值后立即检查" : "Immediate after turn";
        long sec = Math.max(1L, Math.round(idleMs / 1000.0));
        if (sec < 60L) return zh ? ("空闲 " + sec + " 秒后自动触发") : ("After " + sec + "s idle");
        long min = Math.round(sec / 60.0);
        return zh ? ("空闲 " + min + " 分钟后自动触发") : ("After " + min + "m idle");
    }

    public static String formatCardDetail(ContextSnapshot snap, int errorStatusCode, boolean zh) {
        if (errorStatusCode == 404) {
            return zh ? "上下文查看暂不可用（需升级 Host）" : "Context viewer unavailable (update Host)";
        }
        if (errorStatusCode == 403) {
            return zh ? "需管理员权限查看" : "Admin permission required";
        }
        if (snap == null) {
            return zh ? "查看上下文用量、压缩阈值与内容" : "Inspect context usage, threshold & content";
        }
        StringBuilder sb = new StringBuilder();
        if (snap.contextWindowTokens > 0L) {
            sb.append(formatTokens(snap.usedTokens))
              .append(" / ")
              .append(formatTokens(snap.contextWindowTokens))
              .append(" (")
              .append(formatPercent(snap.usagePercent))
              .append(")");
        } else if (snap.usedTokens > 0L) {
            sb.append(formatTokens(snap.usedTokens)).append(" tokens");
        } else {
            sb.append(zh ? "暂无上下文记录" : "No context yet");
        }
        if (snap.compaction != null) {
            if (!snap.compaction.enabled) {
                sb.append(" · ").append(zh ? "自动压缩已关" : "Auto-compact off");
            } else if (snap.compaction.thresholdTokens > 0L) {
                sb.append(" · ").append(zh ? "阈值 " : "Limit ").append(formatTokens(snap.compaction.thresholdTokens));
            }
        }
        int workerCount = snap.aggregate != null ? snap.aggregate.workerCount : (snap.workers != null ? snap.workers.size() : 0);
        if (workerCount > 0) {
            double maxWorkerPct = 0.0;
            if (snap.aggregate != null) {
                maxWorkerPct = snap.aggregate.maxWorkerUsagePercent;
            } else if (snap.workers != null) {
                for (WorkerSnapshot w : snap.workers) {
                    if (w.usagePercent > maxWorkerPct) maxWorkerPct = w.usagePercent;
                }
            }
            sb.append(" · +").append(workerCount)
              .append(zh ? " 子线程 (最高 " : " workers (max ")
              .append(Math.round(maxWorkerPct)).append("%)");
        }
        return sb.toString();
    }

    public static String categoryLabel(String category, boolean zh) {
        if ("system".equals(category)) return zh ? "系统提示词" : "System Prompt";
        if ("tools".equals(category)) return zh ? "工具" : "Tools";
        if ("tool_results".equals(category)) return zh ? "工具结果" : "Tool Results";
        if ("conversation".equals(category)) return zh ? "会话内容" : "Conversation";
        return zh ? "全部" : "All";
    }

    private static String jsonStr(JSONObject obj, String key) {
        if (obj == null || key == null || obj.isNull(key)) return "";
        String v = obj.optString(key, "");
        return "null".equals(v) ? "" : v;
    }
}
