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

        public CompactionInfo(boolean enabled, long thresholdTokens, long rawThresholdTokens,
                              double thresholdPercentOfWindow, String thresholdSource,
                              long capTokens, String capSource, boolean capped,
                              long outputReserve, long inputBudget, long idleMs,
                              long minGrowthTokens, boolean compacting, long lastCompactedAt,
                              long lastCompactedBeforeTokens, String lastCompactedSource) {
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

        public ContextSnapshot(boolean ok, String agentId, String agentName, boolean isRunning,
                               boolean inFlight, String source, long observedAt,
                               String model, String reportedModel, String providerName, String apiFormat,
                               long usedTokens, long contextWindowTokens, double usagePercent,
                               long remainingTokens, long estimatedRemainingRequests, String health,
                               PromptCacheInfo promptCache, CompactionInfo compaction,
                               BreakdownInfo breakdown, List<ContextItem> items) {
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
        }
    }

    public static ContextSnapshot parseSnapshot(JSONObject root) {
        if (root == null) return null;
        JSONObject pcObj = root.optJSONObject("promptCache");
        PromptCacheInfo promptCache = pcObj != null
                ? new PromptCacheInfo(
                        pcObj.optBoolean("supported", false),
                        pcObj.optDouble("hitRatePercent", 0.0),
                        pcObj.optLong("cacheReadTokens", 0L),
                        pcObj.optLong("cacheWriteTokens", 0L),
                        pcObj.optLong("uncachedInputTokens", 0L))
                : new PromptCacheInfo(false, 0.0, 0L, 0L, 0L);

        JSONObject cObj = root.optJSONObject("compaction");
        CompactionInfo compaction;
        if (cObj != null) {
            JSONObject last = cObj.optJSONObject("lastCompacted");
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
                    last != null ? last.optLong("at", 0L) : 0L,
                    last != null ? last.optLong("inputTokensAtCompaction", 0L) : 0L,
                    last != null ? jsonStr(last, "source") : "");
        } else {
            compaction = new CompactionInfo(true, 0L, 0L, 0.0, "none", 0L, "none",
                    false, 0L, 0L, 0L, 0L, false, 0L, 0L, "");
        }

        JSONObject bObj = root.optJSONObject("breakdown");
        BreakdownInfo breakdown = bObj != null
                ? new BreakdownInfo(
                        bObj.optLong("systemTokens", 0L),
                        bObj.optLong("toolsTokens", 0L),
                        bObj.optLong("toolResultsTokens", 0L),
                        bObj.optLong("conversationTokens", 0L),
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
                items.add(new ContextItem(
                        jsonStr(it, "id"),
                        jsonStr(it, "category"),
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
                items);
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
