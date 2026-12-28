package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Local OkHttp bridge for the RN Bot detail top "Model & Status" card
 * ({@code https://rokbot.local/bot/profile} and {@code https://rokbot.local/bot/action}).
 *
 * Pure formatting/parsing/routing helpers live as static methods using only {@code java.*} and
 * {@code org.json.*} so they can be unit-tested directly on a plain JVM.
 */
public final class BotProfileCardBridge {
    static final String BRIDGE_HOST = "rokbot.local";
    static final String PATH_PROFILE = "/bot/profile";
    static final String PATH_ACTION = "/bot/action";
    static final int MAX_ACTION_BYTES = 8192;

    static final String ACTION_MODEL = "model";
    static final String ACTION_USAGE = "usage";
    static final String ACTION_CONTEXT = "context";
    static final String ACTION_TASKS = "tasks";
    static final String ACTION_PROACTIVE = "proactive";

    private static final long MODEL_CACHE_TTL_MS = 30_000L;
    private static final long PROFILE_FRESH_TTL_MS = 8_000L;
    private static final long PROFILE_STALE_USABLE_TTL_MS = 90_000L;
    private static final long PREWARM_DEBOUNCE_MS = 3_000L;
    private static final long PARALLEL_FETCH_TIMEOUT_MS = 1_500L;

    private static final ExecutorService PREWARM_POOL = Executors.newCachedThreadPool();
    private static final Object CACHE_LOCK = new Object();
    private static String sCachedModelScope;
    private static JSONObject sCachedModelConfig;
    private static long sCachedModelAtMs;
    private static String sCachedProactiveScope;
    private static TaskProgressModel.ProactiveSettingsBundle sCachedProactiveBundle;
    private static long sCachedProactiveAtMs;

    private static final class CachedProfileEntry {
        final String payloadJson;
        final long updatedAtMs;
        final boolean partial;

        CachedProfileEntry(String payloadJson, long updatedAtMs, boolean partial) {
            this.payloadJson = payloadJson;
            this.updatedAtMs = updatedAtMs;
            this.partial = partial;
        }
    }

    private static final class InFlightProfile {
        final Object lock = new Object();
        boolean done;
        String payloadJson;
    }

    private static final Map<String, CachedProfileEntry> sProfileCache = new HashMap<>();
    private static final Map<String, InFlightProfile> sInFlightByKey = new HashMap<>();
    private static final Map<String, Long> sLastPrewarmTriggerMs = new HashMap<>();

    static final class BridgeResponse {
        final int statusCode;
        final String jsonBody;

        BridgeResponse(int statusCode, String jsonBody) {
            this.statusCode = statusCode;
            this.jsonBody = jsonBody != null ? jsonBody : "{}";
        }
    }

    static final class ActionRequest {
        final String action;
        final String agentId;
        final String agentName;

        ActionRequest(String action, String agentId, String agentName) {
            this.action = action != null ? action : "";
            this.agentId = agentId != null ? agentId : "";
            this.agentName = agentName != null ? agentName : "";
        }
    }

    private BotProfileCardBridge() {}

    static boolean isBridgeRequest(String scheme, String host, String path) {
        return "https".equalsIgnoreCase(scheme)
                && BRIDGE_HOST.equalsIgnoreCase(host)
                && (PATH_PROFILE.equals(path) || PATH_ACTION.equals(path));
    }

    static void invalidateCache() {
        synchronized (CACHE_LOCK) {
            sCachedModelScope = null;
            sCachedModelConfig = null;
            sCachedModelAtMs = 0L;
            sCachedProactiveScope = null;
            sCachedProactiveBundle = null;
            sCachedProactiveAtMs = 0L;
            sProfileCache.clear();
            sLastPrewarmTriggerMs.clear();
        }
    }

    private static String cacheScopeKey(Context context, String agentId, boolean zh) {
        String dev = "";
        try {
            dev = context != null ? Storage.getDeviceId(context) : "";
        } catch (Throwable ignored) {}
        return trimToEmpty(dev) + "|" + trimToEmpty(agentId) + "|" + (zh ? "zh" : "en");
    }

    /**
     * Proactively warms the per-Bot "Model & Status" snapshot in the background when a user opens a chat
     * so Bot Settings renders with zero delay on first paint.
     */
    static void prewarmAgentProfile(Context context, String agentId) {
        if (context == null) return;
        String cleanAgent = trimToEmpty(agentId);
        if (cleanAgent.isEmpty()) return;
        try {
            if (!Storage.isPaired(context)) return;
        } catch (Throwable ignored) {
            return;
        }
        final Context appCtx = context.getApplicationContext() != null ? context.getApplicationContext() : context;
        final boolean zh = Localize.isChinese(appCtx);
        final String key = cacheScopeKey(appCtx, cleanAgent, zh);
        final long now = System.currentTimeMillis();
        synchronized (CACHE_LOCK) {
            CachedProfileEntry cached = sProfileCache.get(key);
            if (cached != null && !cached.partial && (now - cached.updatedAtMs) < PROFILE_FRESH_TTL_MS) {
                return;
            }
            Long lastTrig = sLastPrewarmTriggerMs.get(key);
            if (lastTrig != null && (now - lastTrig) < PREWARM_DEBOUNCE_MS) {
                return;
            }
            sLastPrewarmTriggerMs.put(key, now);
        }
        ensureBackgroundFetch(appCtx, cleanAgent, zh, key);
    }

    private static InFlightProfile ensureBackgroundFetch(Context context, String agentId, boolean zh, String key) {
        final InFlightProfile flight;
        synchronized (CACHE_LOCK) {
            InFlightProfile existing = sInFlightByKey.get(key);
            if (existing != null) return existing;
            flight = new InFlightProfile();
            sInFlightByKey.put(key, flight);
        }
        final Context appCtx = context != null && context.getApplicationContext() != null
                ? context.getApplicationContext()
                : context;
        PREWARM_POOL.execute(() -> {
            String fullJson = null;
            try {
                fullJson = fetchFullProfilePayloadJson(appCtx, agentId, zh, PARALLEL_FETCH_TIMEOUT_MS, false);
                if (fullJson != null) {
                    synchronized (CACHE_LOCK) {
                        sProfileCache.put(key, new CachedProfileEntry(fullJson, System.currentTimeMillis(), false));
                    }
                }
            } catch (Throwable ignored) {
            } finally {
                synchronized (flight.lock) {
                    flight.done = true;
                    flight.payloadJson = fullJson;
                    flight.lock.notifyAll();
                }
                synchronized (CACHE_LOCK) {
                    if (sInFlightByKey.get(key) == flight) {
                        sInFlightByKey.remove(key);
                    }
                }
            }
        });
        return flight;
    }

    static void prewarmSharedCaches(Context context) {
        if (context == null) return;
        try {
            if (!Storage.isPaired(context)) return;
        } catch (Throwable ignored) {
            return;
        }
        final Context appCtx = context.getApplicationContext() != null ? context.getApplicationContext() : context;
        PREWARM_POOL.execute(() -> {
            try { fetchModelConfigWithCache(appCtx); } catch (Throwable ignored) {}
            try { fetchProactiveBundleWithCache(appCtx); } catch (Throwable ignored) {}
        });
    }

    static BridgeResponse handleHttpRequest(Context context, String method, String path, String rawUrl, byte[] bodyBytes) {
        if (PATH_PROFILE.equals(path)) {
            if (method != null && !"GET".equalsIgnoreCase(method)) {
                return new BridgeResponse(405, "{\"ok\":false,\"error\":\"method_not_allowed\"}");
            }
            return handleProfile(context, rawUrl);
        }
        if (PATH_ACTION.equals(path)) {
            if (!"POST".equalsIgnoreCase(method)) {
                return new BridgeResponse(405, "{\"ok\":false,\"error\":\"method_not_allowed\"}");
            }
            return handleAction(context, bodyBytes);
        }
        return new BridgeResponse(404, "{\"ok\":false,\"error\":\"not_found\"}");
    }

    private static BridgeResponse handleProfile(Context context, String rawUrl) {
        Map<String, String> query = parseQueryParams(rawUrl);
        String agentId = trimToEmpty(query.get("agentId"));
        String isGroup = trimToEmpty(query.get("isGroup"));
        if (agentId.isEmpty() || "1".equals(isGroup) || "true".equalsIgnoreCase(isGroup)) {
            return new BridgeResponse(200, "{\"ok\":false,\"reason\":\"not_bot\"}");
        }

        boolean zh = Localize.isChinese(context);
        boolean paired = false;
        try {
            paired = context != null && Storage.isPaired(context);
        } catch (Throwable ignored) {}

        if (!paired) {
            String notPaired = zh ? "未配对" : "Not paired";
            JSONObject payload = buildProfilePayload(notPaired, notPaired, notPaired, notPaired, notPaired, zh);
            return new BridgeResponse(200, payload.toString());
        }

        String key = cacheScopeKey(context, agentId, zh);
        long now = System.currentTimeMillis();
        CachedProfileEntry cached;
        synchronized (CACHE_LOCK) {
            cached = sProfileCache.get(key);
        }
        if (cached != null && !cached.partial && (now - cached.updatedAtMs) < PROFILE_FRESH_TTL_MS) {
            return new BridgeResponse(200, cached.payloadJson);
        }
        if (cached != null && (now - cached.updatedAtMs) < PROFILE_STALE_USABLE_TTL_MS) {
            // Serve instant cached card (< 1ms) with stale-while-revalidate refresh in background
            ensureBackgroundFetch(context, agentId, zh, key);
            return new BridgeResponse(200, cached.payloadJson);
        }

        // Cold open: join the in-flight prewarm/fetch (usually already started on chat open).
        InFlightProfile flight = ensureBackgroundFetch(context, agentId, zh, key);
        synchronized (flight.lock) {
            if (!flight.done) {
                try {
                    flight.lock.wait(PARALLEL_FETCH_TIMEOUT_MS + 350L);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                }
            }
            if (flight.done && flight.payloadJson != null) {
                return new BridgeResponse(200, flight.payloadJson);
            }
        }
        synchronized (CACHE_LOCK) {
            CachedProfileEntry afterWait = sProfileCache.get(key);
            if (afterWait != null && afterWait.payloadJson != null) {
                return new BridgeResponse(200, afterWait.payloadJson);
            }
        }
        String fallback = fetchFullProfilePayloadJson(context, agentId, zh, PARALLEL_FETCH_TIMEOUT_MS, false);
        return new BridgeResponse(200, fallback);
    }

    private static String fetchFullProfilePayloadJson(
            Context context,
            String agentId,
            boolean zh,
            long timeoutMs,
            boolean allowPartial) {
        // Fetch model, usage, context, task progress, and proactive settings in parallel so the card paints promptly.
        final JSONObject[] usageHolder = new JSONObject[1];
        final int[] usageErr = new int[1];
        final boolean[] usageDone = new boolean[1];
        Thread usageThread = new Thread(() -> {
            try {
                usageHolder[0] = HostApiClient.getUsageReport(
                        context,
                        "today",
                        null,
                        null,
                        Collections.singletonMap("agent", agentId),
                        0,
                        0);
            } catch (HostApiClient.ApiException ae) {
                usageErr[0] = ae.statusCode;
            } catch (Throwable t) {
                usageErr[0] = -1;
            } finally {
                usageDone[0] = true;
            }
        }, "RokBotCardUsage");
        usageThread.start();

        final BotContextModel.ContextSnapshot[] contextHolder = new BotContextModel.ContextSnapshot[1];
        final int[] contextErr = new int[1];
        final boolean[] contextDone = new boolean[1];
        Thread contextThread = new Thread(() -> {
            try {
                JSONObject res = HostApiClient.getAgentContext(context, agentId, false);
                contextHolder[0] = BotContextModel.parseSnapshot(res);
            } catch (HostApiClient.ApiException ae) {
                contextErr[0] = ae.statusCode;
            } catch (Throwable t) {
                contextErr[0] = -1;
            } finally {
                contextDone[0] = true;
            }
        }, "RokBotCardContext");
        contextThread.start();

        final TaskProgressModel.AgentProgressSnapshot[] tasksHolder = new TaskProgressModel.AgentProgressSnapshot[1];
        final int[] tasksErr = new int[1];
        final boolean[] tasksDone = new boolean[1];
        Thread tasksThread = new Thread(() -> {
            try {
                JSONObject res = HostApiClient.getAgentTaskProgress(context, agentId);
                tasksHolder[0] = TaskProgressModel.parseSnapshot(res);
            } catch (HostApiClient.ApiException ae) {
                tasksErr[0] = ae.statusCode;
            } catch (Throwable t) {
                tasksErr[0] = -1;
            } finally {
                tasksDone[0] = true;
            }
        }, "RokBotCardTasks");
        tasksThread.start();

        final TaskProgressModel.ProactiveSettingsBundle[] proactiveHolder = new TaskProgressModel.ProactiveSettingsBundle[1];
        final int[] proactiveErr = new int[1];
        final boolean[] proactiveDone = new boolean[1];
        Thread proactiveThread = new Thread(() -> {
            try {
                proactiveHolder[0] = fetchProactiveBundleWithCache(context);
            } catch (HostApiClient.ApiException ae) {
                proactiveErr[0] = ae.statusCode;
            } catch (Throwable t) {
                proactiveErr[0] = -1;
            } finally {
                proactiveDone[0] = true;
            }
        }, "RokBotCardProactive");
        proactiveThread.start();

        JSONObject modelConfig = null;
        int modelErr = 0;
        try {
            modelConfig = fetchModelConfigWithCache(context);
        } catch (HostApiClient.ApiException ae) {
            modelErr = ae.statusCode;
        } catch (Throwable t) {
            modelErr = -1;
        }

        long deadlineMs = System.currentTimeMillis() + timeoutMs;
        joinThreadBounded(usageThread, deadlineMs);
        joinThreadBounded(contextThread, deadlineMs);
        joinThreadBounded(tasksThread, deadlineMs);
        joinThreadBounded(proactiveThread, deadlineMs);

        String loading = zh ? "加载中…" : "Loading...";
        String modelDetail = formatModelDetail(modelConfig, agentId, modelErr, zh);
        String usageDetail = (allowPartial && !usageDone[0]) ? loading : formatUsageDetail(usageHolder[0], usageErr[0], zh);
        String contextDetail = (allowPartial && !contextDone[0]) ? loading : formatContextDetail(contextHolder[0], contextErr[0], zh);
        String tasksDetail = (allowPartial && !tasksDone[0]) ? loading : formatTasksDetail(tasksHolder[0], tasksErr[0], zh);
        String proactiveDetail = (allowPartial && !proactiveDone[0]) ? loading : formatProactiveDetail(proactiveHolder[0], agentId, proactiveErr[0], zh);
        JSONObject payload = buildProfilePayload(modelDetail, usageDetail, contextDetail, tasksDetail, proactiveDetail, zh);
        if (allowPartial && (!usageDone[0] || !contextDone[0] || !tasksDone[0] || !proactiveDone[0])) {
            try { payload.put("partial", true); } catch (Throwable ignored) {}
        }
        return payload.toString();
    }

    private static void joinThreadBounded(Thread thread, long deadlineMs) {
        long remaining = deadlineMs - System.currentTimeMillis();
        if (remaining <= 0L) return;
        try {
            thread.join(remaining);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
        }
    }

    private static TaskProgressModel.ProactiveSettingsBundle fetchProactiveBundleWithCache(Context context) throws Exception {
        String scope = "";
        try {
            String dev = Storage.getDeviceId(context);
            scope = dev != null ? dev : "";
        } catch (Throwable ignored) {}
        long now = System.currentTimeMillis();
        synchronized (CACHE_LOCK) {
            if (sCachedProactiveBundle != null
                    && scope.equals(sCachedProactiveScope)
                    && now >= sCachedProactiveAtMs
                    && (now - sCachedProactiveAtMs) < MODEL_CACHE_TTL_MS) {
                return sCachedProactiveBundle;
            }
        }
        JSONObject fresh = HostApiClient.getProactiveSettings(context);
        TaskProgressModel.ProactiveSettingsBundle parsed = TaskProgressModel.parseProactiveSettings(fresh);
        if (parsed != null) {
            synchronized (CACHE_LOCK) {
                sCachedProactiveScope = scope;
                sCachedProactiveBundle = parsed;
                sCachedProactiveAtMs = System.currentTimeMillis();
            }
        }
        return parsed;
    }

    private static JSONObject fetchModelConfigWithCache(Context context) throws Exception {
        String scope = "";
        try {
            String dev = Storage.getDeviceId(context);
            scope = dev != null ? dev : "";
        } catch (Throwable ignored) {}
        long now = System.currentTimeMillis();
        synchronized (CACHE_LOCK) {
            if (sCachedModelConfig != null
                    && scope.equals(sCachedModelScope)
                    && now >= sCachedModelAtMs
                    && (now - sCachedModelAtMs) < MODEL_CACHE_TTL_MS) {
                return sCachedModelConfig;
            }
        }
        JSONObject fresh;
        try {
            fresh = HostApiClient.getModelSummary(context);
        } catch (HostApiClient.ApiException ae) {
            if (ae.statusCode == 404 || ae.statusCode == 501) {
                fresh = HostApiClient.getModelConfig(context, null);
            } else {
                throw ae;
            }
        }
        if (fresh != null) {
            synchronized (CACHE_LOCK) {
                sCachedModelScope = scope;
                sCachedModelConfig = fresh;
                sCachedModelAtMs = System.currentTimeMillis();
            }
        }
        return fresh;
    }

    private static BridgeResponse handleAction(Context context, byte[] bodyBytes) {
        ActionRequest req = parseActionRequest(bodyBytes);
        String target = resolveActionTarget(req.action);
        if (target == null) {
            return new BridgeResponse(400, "{\"ok\":false,\"error\":\"unknown_action\"}");
        }
        if (context != null) {
            dispatchAction(context, req);
        }
        try {
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("action", req.action);
            return new BridgeResponse(200, out.toString());
        } catch (Throwable t) {
            return new BridgeResponse(200, "{\"ok\":true}");
        }
    }

    static void invalidateAgentFreshness(String agentId, String action) {
        String cleanAgent = trimToEmpty(agentId);
        synchronized (CACHE_LOCK) {
            if (ACTION_MODEL.equals(action)) {
                sCachedModelScope = null;
                sCachedModelConfig = null;
                sCachedModelAtMs = 0L;
            } else if (ACTION_PROACTIVE.equals(action)) {
                sCachedProactiveScope = null;
                sCachedProactiveBundle = null;
                sCachedProactiveAtMs = 0L;
            }
            if (!cleanAgent.isEmpty()) {
                String token = "|" + cleanAgent + "|";
                java.util.Iterator<String> it = sProfileCache.keySet().iterator();
                while (it.hasNext()) {
                    if (it.next().contains(token)) {
                        it.remove();
                    }
                }
                java.util.Iterator<String> trigIt = sLastPrewarmTriggerMs.keySet().iterator();
                while (trigIt.hasNext()) {
                    if (trigIt.next().contains(token)) {
                        trigIt.remove();
                    }
                }
            } else {
                sProfileCache.clear();
                sLastPrewarmTriggerMs.clear();
            }
        }
    }

    private static void dispatchAction(Context context, ActionRequest req) {
        invalidateAgentFreshness(req.agentId, req.action);
        new Handler(Looper.getMainLooper()).post(() -> {
            try {
                Activity active = AppContextHolder.getActiveActivity();
                Context launcher = active != null ? active : context.getApplicationContext();
                if (launcher == null) return;

                Intent intent;
                if (ACTION_MODEL.equals(req.action)) {
                    intent = new Intent(launcher, ModelsActivity.class);
                    if (!req.agentId.isEmpty()) intent.putExtra(ModelsActivity.EXTRA_AGENT_ID, req.agentId);
                    if (!req.agentName.isEmpty()) intent.putExtra(ModelsActivity.EXTRA_AGENT_NAME, req.agentName);
                } else if (ACTION_USAGE.equals(req.action)) {
                    intent = new Intent(launcher, UsageActivity.class);
                    intent.putExtra(UsageActivity.EXTRA_RANGE, "today");
                    if (!req.agentId.isEmpty()) intent.putExtra(UsageActivity.EXTRA_AGENT_ID, req.agentId);
                } else if (ACTION_CONTEXT.equals(req.action)) {
                    intent = new Intent(launcher, BotContextActivity.class);
                    if (!req.agentId.isEmpty()) intent.putExtra(BotContextActivity.EXTRA_AGENT_ID, req.agentId);
                    if (!req.agentName.isEmpty()) intent.putExtra(BotContextActivity.EXTRA_AGENT_NAME, req.agentName);
                } else if (ACTION_TASKS.equals(req.action)) {
                    intent = new Intent(launcher, TaskProgressActivity.class);
                    if (!req.agentId.isEmpty()) intent.putExtra(TaskProgressActivity.EXTRA_AGENT_ID, req.agentId);
                    if (!req.agentName.isEmpty()) intent.putExtra(TaskProgressActivity.EXTRA_AGENT_NAME, req.agentName);
                } else if (ACTION_PROACTIVE.equals(req.action)) {
                    intent = new Intent(launcher, ProactiveSettingsActivity.class);
                    if (!req.agentId.isEmpty()) intent.putExtra(ProactiveSettingsActivity.EXTRA_AGENT_ID, req.agentId);
                    if (!req.agentName.isEmpty()) intent.putExtra(ProactiveSettingsActivity.EXTRA_AGENT_NAME, req.agentName);
                } else {
                    return;
                }

                if (active == null) {
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                }
                launcher.startActivity(intent);
            } catch (Throwable ignored) {}
        });
    }

    // ---------------------------------------------------------------- pure helpers (JVM testable)

    static Map<String, String> parseQueryParams(String rawUrl) {
        Map<String, String> out = new LinkedHashMap<>();
        if (rawUrl == null || rawUrl.isEmpty()) return out;
        int q = rawUrl.indexOf('?');
        if (q < 0 || q + 1 >= rawUrl.length()) return out;
        int hash = rawUrl.indexOf('#', q);
        String query = hash > q ? rawUrl.substring(q + 1, hash) : rawUrl.substring(q + 1);
        for (String pair : query.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            String rawKey = eq >= 0 ? pair.substring(0, eq) : pair;
            String rawVal = eq >= 0 ? pair.substring(eq + 1) : "";
            String key = urlDecode(rawKey);
            if (!key.isEmpty()) {
                out.put(key, urlDecode(rawVal));
            }
        }
        return out;
    }

    private static String urlDecode(String value) {
        if (value == null || value.isEmpty()) return "";
        try {
            return URLDecoder.decode(value, StandardCharsets.UTF_8.name());
        } catch (Throwable t) {
            return value;
        }
    }

    static ActionRequest parseActionRequest(byte[] bodyBytes) {
        if (bodyBytes == null || bodyBytes.length == 0) {
            return new ActionRequest("", "", "");
        }
        try {
            JSONObject obj = new JSONObject(new String(bodyBytes, StandardCharsets.UTF_8));
            return new ActionRequest(
                    trimToEmpty(obj.optString("action", "")),
                    trimToEmpty(obj.optString("agentId", "")),
                    trimToEmpty(obj.optString("agentName", "")));
        } catch (Throwable t) {
            return new ActionRequest("", "", "");
        }
    }

    static String resolveActionTarget(String action) {
        if (ACTION_MODEL.equals(action)) return "ModelsActivity";
        if (ACTION_USAGE.equals(action)) return "UsageActivity";
        if (ACTION_CONTEXT.equals(action)) return "BotContextActivity";
        if (ACTION_TASKS.equals(action)) return "TaskProgressActivity";
        if (ACTION_PROACTIVE.equals(action)) return "ProactiveSettingsActivity";
        return null;
    }

    static String formatModelDetail(JSONObject modelConfig, String agentId, int errorStatusCode, boolean zh) {
        if (errorStatusCode == 403) {
            return zh ? "需管理员权限查看" : "Admin permission required";
        }
        if (modelConfig == null) {
            return zh ? "暂无法获取模型配置" : "Model config unavailable";
        }
        JSONObject cfg = modelConfig.optJSONObject("config");
        if (cfg == null) cfg = modelConfig;

        if (modelConfig.optBoolean("adminRequired", false)
                || (modelConfig.has("canConfigureModel")
                && !modelConfig.optBoolean("canConfigureModel", true)
                && cfg.optJSONObject("defaultRoute") == null
                && (cfg.optJSONArray("profiles") == null || cfg.optJSONArray("profiles").length() == 0)
                && trimToEmpty(cfg.optString("model", "")).isEmpty())) {
            return zh ? "需管理员权限查看" : "Admin permission required";
        }

        Map<String, JSONObject> profilesById = new HashMap<>();
        JSONArray profiles = cfg.optJSONArray("profiles");
        if (profiles != null) {
            for (int i = 0; i < profiles.length(); i++) {
                JSONObject pf = profiles.optJSONObject(i);
                if (pf == null) continue;
                String id = trimToEmpty(pf.optString("id", ""));
                if (!id.isEmpty()) profilesById.put(id, pf);
            }
        }

        String safeAgentId = trimToEmpty(agentId);
        JSONObject botRoutes = cfg.optJSONObject("botRoutes");
        JSONObject botRoute = (botRoutes != null && !safeAgentId.isEmpty()) ? botRoutes.optJSONObject(safeAgentId) : null;
        if (botRoute != null) {
            String dedicated = formatRouteSummary(botRoute, profilesById, zh);
            if (!dedicated.isEmpty()) {
                return dedicated;
            }
        }

        JSONObject defaultRoute = cfg.optJSONObject("defaultRoute");
        String defaultSummary = formatRouteSummary(defaultRoute, profilesById, zh);
        if (defaultSummary.isEmpty()) {
            String legacyModel = trimToEmpty(cfg.optString("model", ""));
            if (!legacyModel.isEmpty()) defaultSummary = legacyModel;
        }
        if (!defaultSummary.isEmpty()) {
            return zh
                    ? ("跟随默认模型（" + defaultSummary + "）")
                    : ("Follow default (" + defaultSummary + ")");
        }
        return zh ? "未配置模型" : "Model not configured";
    }

    private static String formatRouteSummary(JSONObject route, Map<String, JSONObject> profilesById, boolean zh) {
        if (route == null) return "";
        String profileId = trimToEmpty(route.optString("profileId", ""));
        if (profileId.isEmpty()) return "";
        JSONObject profile = profilesById != null ? profilesById.get(profileId) : null;
        String display = "";
        if (profile != null) {
            display = trimToEmpty(profile.optString("name", ""));
            if (display.isEmpty()) display = trimToEmpty(profile.optString("model", ""));
        }
        if (display.isEmpty()) display = profileId;

        String effort = trimToEmpty(route.optString("effort", ""));
        String effortLabel = formatEffort(effort, zh);
        return effortLabel.isEmpty() ? display : (display + " · " + effortLabel);
    }

    private static String formatEffort(String effort, boolean zh) {
        if (effort == null || effort.isEmpty() || "default".equals(effort)) return "";
        if (!zh) return effort;
        switch (effort) {
            case "none": return "无推理";
            case "minimal": return "极低";
            case "low": return "低";
            case "medium": return "中";
            case "high": return "高";
            case "xhigh": return "极高";
            case "max": return "最大";
            case "ultra": return "超高";
            case "persistent": return "持久";
            default: return effort;
        }
    }

    static String formatUsageDetail(JSONObject usageJson, int errorStatusCode, boolean zh) {
        if (errorStatusCode == 404) {
            return zh ? "今日用量暂不可用（需升级 Host）" : "Today's usage unavailable (update Host)";
        }
        if (errorStatusCode == 403) {
            return zh ? "需管理员权限查看" : "Admin permission required";
        }
        if (usageJson == null) {
            return zh ? "今日用量暂不可用" : "Today's usage unavailable";
        }
        JSONObject totals = usageJson.optJSONObject("totals");
        if (totals == null) totals = usageJson;
        long total = totals.has("total")
                ? Math.max(0L, totals.optLong("total", 0L))
                : Math.max(0L, totals.optLong("input", 0L)) + Math.max(0L, totals.optLong("output", 0L));
        long requests = Math.max(0L, totals.optLong("requests", 0L));
        String tokText = UsageModel.formatCount(total, zh);
        String reqText = UsageModel.withRequestUnit(UsageModel.formatCount(requests, zh), requests, zh);
        return zh
                ? ("今日 " + tokText + " tokens · " + reqText)
                : ("Today " + tokText + " tokens · " + reqText);
    }

    static String formatTasksDetail(TaskProgressModel.AgentProgressSnapshot snap, int errorStatusCode, boolean zh) {
        if (errorStatusCode == 404) {
            return zh ? "任务进度暂不可用（需升级 Host）" : "Task progress unavailable (update Host)";
        }
        if (errorStatusCode == 403) {
            return zh ? "需管理员权限查看" : "Admin permission required";
        }
        if (snap == null) {
            return zh ? "查看任务进度与后台状态" : "View task progress & background status";
        }
        int runningWorkers = 0;
        if (snap.workers != null) {
            for (TaskProgressModel.WorkerItem w : snap.workers) {
                if (w != null && "running".equals(w.status)) runningWorkers++;
            }
            if (runningWorkers == 0 && !snap.workers.isEmpty()) {
                runningWorkers = snap.workers.size();
            }
        }
        int total = snap.activeProgress != null ? snap.activeProgress.total : (snap.tasks != null ? snap.tasks.size() : 0);
        int open = 0;
        int blocked = 0;
        if (snap.activeProgress != null) {
            open = Math.max(0, snap.activeProgress.open);
            blocked = Math.max(0, snap.activeProgress.blocked);
        } else if (snap.tasks != null) {
            for (TaskProgressModel.TaskItem t : snap.tasks) {
                if (t == null) continue;
                if ("for_review".equals(t.status) || "blocked".equals(t.status)) {
                    blocked++;
                    open++;
                } else if (!"done".equals(t.status) && !"canceled".equals(t.status)) {
                    open++;
                }
            }
        }
        if (runningWorkers > 0 && open > 0) {
            return zh
                    ? ("执行中 · " + runningWorkers + " 个后台任务 · " + open + " 项待办")
                    : ("Running · " + runningWorkers + " workers · " + open + " open");
        }
        if (runningWorkers > 0) {
            return zh
                    ? ("执行中 · " + runningWorkers + " 个后台任务")
                    : ("Running · " + runningWorkers + " workers");
        }
        if (snap.isRunning) {
            return zh ? "任务进行中" : "Task in progress";
        }
        if (blocked > 0) {
            return zh
                    ? (open + " 项待办 · " + blocked + " 项受阻")
                    : (open + " open · " + blocked + " blocked");
        }
        if (open > 0) {
            return zh ? (open + " 项待完成") : (open + " open");
        }
        if (total > 0) {
            return zh ? ("全部完成（" + total + " 项）") : ("All done (" + total + ")");
        }
        return zh ? "暂无进行中的任务" : "No active tasks";
    }

    static String formatProactiveDetail(
            TaskProgressModel.ProactiveSettingsBundle bundle,
            String agentId,
            int errorStatusCode,
            boolean zh) {
        if (errorStatusCode == 404) {
            return zh ? "主动互动暂不可用（需升级 Host）" : "Proactive settings unavailable (update Host)";
        }
        if (errorStatusCode == 403) {
            return zh ? "需管理员权限查看" : "Admin permission required";
        }
        if (bundle == null || bundle.defaults == null) {
            return zh ? "管理主动互动与人格策略" : "Manage proactive interactions";
        }
        String safeAgentId = trimToEmpty(agentId);
        TaskProgressModel.BotProactiveConfig bot = null;
        if (bundle.bots != null && !safeAgentId.isEmpty()) {
            for (TaskProgressModel.BotProactiveConfig item : bundle.bots) {
                if (item != null && safeAgentId.equals(item.agentId)) {
                    bot = item;
                    break;
                }
            }
        }
        String rawMode = bot != null ? trimToEmpty(bot.mode) : "inherit";
        String effectiveMode = ("inherit".equals(rawMode) || rawMode.isEmpty())
                ? trimToEmpty(bundle.defaults.mode)
                : rawMode;
        if (!bundle.defaults.enabled || "off".equals(effectiveMode)) {
            return zh ? "已关闭" : "Off";
        }
        String modeText = TaskProgressModel.modeLabel(effectiveMode, zh);
        String personaText = "";
        if (bot != null) {
            String style = trimToEmpty(bot.styleOverride);
            if (!style.isEmpty() && !"auto".equals(style)) {
                personaText = TaskProgressModel.archetypeLabel(style, zh);
            } else if (bot.persona != null) {
                personaText = trimToEmpty(zh ? bot.persona.labelZh : bot.persona.labelEn);
            }
        }
        String prefix = zh ? "已开启" : "On";
        if (personaText.isEmpty()) {
            return prefix + " · " + modeText;
        }
        return prefix + " · " + modeText + " · " + personaText;
    }

    static String formatContextDetail(BotContextModel.ContextSnapshot snap, int errorStatusCode, boolean zh) {
        return BotContextModel.formatCardDetail(snap, errorStatusCode, zh);
    }

    static JSONObject buildProfilePayload(
            String modelDetail,
            String usageDetail,
            boolean zh) {
        return buildProfilePayload(
                modelDetail,
                usageDetail,
                formatContextDetail(null, 0, zh),
                formatTasksDetail(null, 0, zh),
                formatProactiveDetail(null, "", 0, zh),
                zh);
    }

    static JSONObject buildProfilePayload(
            String modelDetail,
            String usageDetail,
            String tasksDetail,
            String proactiveDetail,
            boolean zh) {
        return buildProfilePayload(
                modelDetail,
                usageDetail,
                formatContextDetail(null, 0, zh),
                tasksDetail,
                proactiveDetail,
                zh);
    }

    static JSONObject buildProfilePayload(
            String modelDetail,
            String usageDetail,
            String contextDetail,
            String tasksDetail,
            String proactiveDetail,
            boolean zh) {
        JSONObject root = new JSONObject();
        try {
            root.put("ok", true);
            root.put("header", zh ? "模型与状态" : "Model & Status");
            JSONArray rows = new JSONArray();
            rows.put(buildRow(ACTION_MODEL, zh ? "模型" : "Model", modelDetail, ACTION_MODEL));
            rows.put(buildRow(ACTION_USAGE, zh ? "用量" : "Usage", usageDetail, ACTION_USAGE));
            rows.put(buildRow(ACTION_CONTEXT, zh ? "上下文窗口" : "Context Window", contextDetail, ACTION_CONTEXT));
            rows.put(buildRow(ACTION_TASKS, zh ? "任务进度" : "Task Progress", tasksDetail, ACTION_TASKS));
            rows.put(buildRow(ACTION_PROACTIVE, zh ? "主动互动" : "Proactive Interaction", proactiveDetail, ACTION_PROACTIVE));
            root.put("rows", rows);
        } catch (Throwable ignored) {}
        return root;
    }

    private static JSONObject buildRow(String key, String label, String detail, String action) throws Exception {
        JSONObject row = new JSONObject();
        row.put("key", key);
        row.put("label", label);
        row.put("detail", detail != null ? detail : "");
        row.put("action", action);
        return row;
    }

    private static String trimToEmpty(String s) {
        return s == null ? "" : s.trim();
    }
}
