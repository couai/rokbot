package dev.rokbot.nativeapp;

import android.app.Activity;
import android.app.Application;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;

import java.lang.ref.WeakReference;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.WeakHashMap;

/**
 * Process-wide Android application/activity context holder, foreground tracker,
 * deep-link normalizer, and pluggable navigation bridge for pure-native RokBot.
 */
public final class AppContextHolder {

    /** Host-app navigation & state callbacks registered by the Kotlin application layer. */
    public interface Navigator {
        Intent buildLauncherIntent(Context context);
        void openAgent(Context context, String agentId);
        void onPairingChanged();
        void onUpdateStateChanged();
    }

    public interface TransportRecoveryListener {
        void onTransportChanged(boolean recovered);
    }

    public interface ForegroundListener {
        void onForegroundChanged(boolean foreground);
    }

    public interface AgentCompletionPushListener {
        void onAgentCompletionPush(String agentId);
    }

    private static volatile Application sApplication;
    private static volatile boolean sInitialized = false;
    private static volatile boolean sAppCreated = false;
    private static volatile int sStartedCount = 0;
    private static volatile boolean sChangingConfig = false;
    private static volatile String sViewingAgentId = null;
    private static volatile String sLastAgentId = null;
    private static volatile WeakReference<Activity> sCurrentActivity = new WeakReference<>(null);
    private static volatile WeakReference<Activity> sLastMainActivity = new WeakReference<>(null);
    private static volatile Navigator sNavigator = null;
    private static volatile TransportRecoveryListener sTransportRecoveryListener = null;
    private static volatile ForegroundListener sForegroundListener = null;
    private static volatile AgentCompletionPushListener sCompletionPushListener = null;

    private static final Set<Activity> sStartedActivities =
            Collections.synchronizedSet(Collections.newSetFromMap(new WeakHashMap<>()));

    private AppContextHolder() {}

    public static void setNavigator(Navigator navigator) {
        sNavigator = navigator;
    }

    public static void setTransportRecoveryListener(TransportRecoveryListener listener) {
        sTransportRecoveryListener = listener;
    }

    public static void setForegroundListener(ForegroundListener listener) {
        sForegroundListener = listener;
    }

    public static void setAgentCompletionPushListener(AgentCompletionPushListener listener) {
        sCompletionPushListener = listener;
    }

    public static void onAgentCompletionPush(String agentId) {
        if (agentId == null || agentId.isEmpty()) return;
        AgentCompletionPushListener l = sCompletionPushListener;
        if (l != null) {
            try {
                l.onAgentCompletionPush(agentId);
            } catch (Throwable ignored) {}
        }
    }

    private static void notifyForegroundChanged(boolean foreground) {
        ForegroundListener l = sForegroundListener;
        if (l != null) {
            try {
                l.onForegroundChanged(foreground);
            } catch (Throwable ignored) {}
        }
    }

    private static void notifyTransportChanged(boolean recovered) {
        TransportRecoveryListener l = sTransportRecoveryListener;
        if (l != null) {
            try {
                l.onTransportChanged(recovered);
            } catch (Throwable ignored) {}
        }
    }

    public static Navigator getNavigator() {
        return sNavigator;
    }

    public static synchronized void init(Application app) {
        if (sApplication == null && app != null) {
            sApplication = app;
        }
        if (sInitialized || app == null) return;
        sInitialized = true;

        Storage.init(app);
        RokBotAvatarManager.preload(app);
        NotificationService.createChannels(app);
        TailcatManager.get().setResetListener(() -> {
            NotificationService.poke(app);
            notifyTransportChanged(false);
        });
        TailcatManager.get().setRecoveryListener(() -> {
            NotificationService.poke(app);
            HostProfile.refresh(app, true);
            notifyTransportChanged(true);
        });
        TailcatManager.get().registerNetworkMonitor(app, hasInternet -> {
            if (hasInternet && Storage.isPaired(app)
                    && !TailcatManager.shouldUseTailcatRoute(
                            Storage.isTailcatEnabled(app),
                            Storage.isPreferTailcat(app),
                            Storage.getDirectFallbackUrl(app))) {
                NotificationService.poke(app);
                HostProfile.refresh(app, true);
                notifyTransportChanged(true);
            }
        });

        app.registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
            @Override
            public void onActivityCreated(Activity activity, Bundle savedInstanceState) {
                sCurrentActivity = new WeakReference<>(activity);
                if (isHostMainActivity(activity)) {
                    sLastMainActivity = new WeakReference<>(activity);
                }
                if (!sAppCreated) {
                    sAppCreated = true;
                    if (Storage.isPaired(app)) {
                        new Thread(() -> ConnectionHistory.ensureCurrentRecorded(app), "RokBotHistoryMigrate").start();
                    }
                }
            }

            @Override
            public void onActivityStarted(Activity activity) {
                if (activity == null) return;
                sCurrentActivity = new WeakReference<>(activity);
                if (isHostMainActivity(activity)) {
                    sLastMainActivity = new WeakReference<>(activity);
                }
                int prevCount;
                int nowCount;
                boolean wasChangingConfig;
                synchronized (sStartedActivities) {
                    prevCount = sStartedActivities.size();
                    sStartedActivities.add(activity);
                    nowCount = sStartedActivities.size();
                    sStartedCount = nowCount;
                    wasChangingConfig = sChangingConfig;
                    sChangingConfig = false;
                }
                if (prevCount == 0 && nowCount > 0 && !wasChangingConfig) {
                    Application a = activity.getApplication();
                    Context ctx = a != null ? a : activity.getApplicationContext();
                    PushManager.getInstance(ctx).onForegroundChanged(true);
                    notifyForegroundChanged(true);
                    HostProfile.refresh(ctx, true);
                    AppUpdater.onAppForeground(activity);
                    if (Storage.isPaired(ctx)) {
                        TailcatManager.get().onAppForeground(ctx);
                    }
                }
            }

            @Override
            public void onActivityResumed(Activity activity) {
                if (activity == null) return;
                sCurrentActivity = new WeakReference<>(activity);
                if (isHostMainActivity(activity)) {
                    sLastMainActivity = new WeakReference<>(activity);
                }
                if (Storage.isPaired(activity)) {
                    TailcatManager.get().onForegroundActivityResumed(activity);
                }
                AppUpdater.onForegroundActivityResumed(activity);
            }

            @Override
            public void onActivityPaused(Activity activity) {}

            @Override
            public void onActivityStopped(Activity activity) {
                if (activity == null) return;
                int prevCount;
                int nowCount;
                boolean isChanging = activity.isChangingConfigurations();
                synchronized (sStartedActivities) {
                    prevCount = sStartedActivities.size();
                    sStartedActivities.remove(activity);
                    nowCount = sStartedActivities.size();
                    sStartedCount = nowCount;
                    if (prevCount > 0 && nowCount == 0 && isChanging) {
                        sChangingConfig = true;
                        return;
                    }
                }
                if (prevCount > 0 && nowCount == 0) {
                    Application a = activity.getApplication();
                    Context ctx = a != null ? a : activity.getApplicationContext();
                    PushManager.getInstance(ctx).onForegroundChanged(false);
                    notifyForegroundChanged(false);
                    TailcatManager.get().onAppBackground();
                }
            }

            @Override
            public void onActivitySaveInstanceState(Activity activity, Bundle outState) {}

            @Override
            public void onActivityDestroyed(Activity activity) {
                synchronized (sStartedActivities) {
                    sStartedActivities.remove(activity);
                    sStartedCount = sStartedActivities.size();
                }
            }
        });
    }

    private static boolean isHostMainActivity(Activity activity) {
        return activity != null && !activity.getClass().getName().startsWith("dev.rokbot.nativeapp.");
    }

    public static Context getAppContext() {
        return sApplication;
    }

    public static boolean isForeground() {
        return sStartedCount > 0;
    }

    public static Activity getCurrentActivity() {
        return sCurrentActivity.get();
    }

    public static Activity getActiveActivity() {
        Activity cur = sCurrentActivity.get();
        if (cur != null && !cur.isFinishing() && !cur.isDestroyed()) {
            return cur;
        }
        Activity main = sLastMainActivity.get();
        if (main != null && !main.isFinishing() && !main.isDestroyed()) {
            return main;
        }
        return null;
    }

    public static String getViewingAgentId() {
        return sViewingAgentId;
    }

    public static void setViewingAgentId(String agentId) {
        if (agentId != null && !agentId.trim().isEmpty()) {
            String trimmed = agentId.trim();
            sViewingAgentId = trimmed;
            sLastAgentId = trimmed;
            Activity act = sCurrentActivity.get();
            if (act != null) {
                NotificationService.cancelAgent(act, trimmed);
            }
        } else {
            sViewingAgentId = null;
        }
    }

    public static String getLastAgentId() {
        return sLastAgentId;
    }

    public static void setLastAgentId(String agentId) {
        if (agentId != null && !agentId.trim().isEmpty()) {
            String trimmed = agentId.trim();
            sLastAgentId = trimmed;
            if (isForeground()) {
                Activity act = sCurrentActivity.get();
                if (act == null || isHostMainActivity(act)) {
                    sViewingAgentId = trimmed;
                    if (act != null) {
                        NotificationService.cancelAgent(act, trimmed);
                    }
                }
            }
        }
    }

    public static float resolveDensity(View v) {
        try {
            if (v != null && v.getResources() != null && v.getResources().getDisplayMetrics() != null) {
                float d = v.getResources().getDisplayMetrics().density;
                if (d > 0f) return d;
            }
            Context app = sApplication;
            if (app != null && app.getResources() != null && app.getResources().getDisplayMetrics() != null) {
                float d = app.getResources().getDisplayMetrics().density;
                if (d > 0f) return d;
            }
        } catch (Throwable ignored) {}
        return 2f;
    }

    /**
     * Normalizes legacy `rokbot://` & `sand://` settings and chat deep links into `rokbot-local://` URLs.
     */
    public static String normalizeDeepLink(String rawUrl) {
        if (rawUrl == null) return null;
        String trimmed = rawUrl.trim();
        if (trimmed.isEmpty()) return rawUrl;

        String settingsAnchor = SettingsDeepLinkRouter.parseAnchor(trimmed);
        if (settingsAnchor != null) {
            return "rokbot-local://settings/" + settingsAnchor;
        }

        URI parsed;
        try {
            parsed = URI.create(trimmed);
        } catch (Throwable ignored) {
            return rawUrl;
        }
        String scheme = parsed.getScheme();
        if (scheme == null) return rawUrl;
        String lowScheme = scheme.toLowerCase(Locale.US);
        String host = parsed.getHost() == null ? "" : parsed.getHost().toLowerCase(Locale.US);
        String path = parsed.getPath() == null ? "" : parsed.getPath();

        if ("sand".equals(lowScheme) || "rokbot".equals(lowScheme) || "rokbot-local".equals(lowScheme)) {
            if ("settings".equals(host)) {
                String clean = path.startsWith("/") ? path.substring(1) : path;
                int slash = clean.indexOf('/');
                if (slash >= 0) clean = clean.substring(0, slash);
                clean = clean.trim().toLowerCase(Locale.US);
                if (!clean.isEmpty()) {
                    return "rokbot-local://settings/" + clean;
                }
            }
            if ("app".equals(host)) {
                String[] rawSegs = path.split("/");
                java.util.ArrayList<String> segs = new java.util.ArrayList<>();
                for (String seg : rawSegs) {
                    if (seg != null && !seg.isEmpty()) segs.add(seg);
                }
                if (segs.size() >= 2 && segs.get(0).matches("^v\\d+$")) {
                    String route = segs.get(1).toLowerCase(Locale.US);
                    if ("chat".equals(route) || "agent".equals(route) || "bot".equals(route)) {
                        String id = segs.size() >= 3 ? segs.get(2) : extractQueryParam(parsed.getRawQuery(), "id");
                        if (id == null || id.isEmpty()) {
                            id = extractQueryParam(parsed.getRawQuery(), "agentId");
                        }
                        if (id != null && id.matches("^[A-Za-z0-9_.:-]{1,128}$") && !id.contains("..")) {
                            return "rokbot-local://agent/" + id + buildSafeAgentQuerySuffix(parsed.getRawQuery());
                        }
                    }
                }
            }
            if ("agent".equals(host) || "chat".equals(host) || "bot".equals(host)) {
                String clean = path.startsWith("/") ? path.substring(1) : path;
                int slash = clean.indexOf('/');
                if (slash >= 0) clean = clean.substring(0, slash);
                if (clean.isEmpty()) {
                    clean = extractQueryParam(parsed.getRawQuery(), "id");
                    if (clean == null || clean.isEmpty()) {
                        clean = extractQueryParam(parsed.getRawQuery(), "agentId");
                    }
                }
                if (clean != null && clean.matches("^[A-Za-z0-9_.:-]{1,128}$") && !clean.contains("..")) {
                    return "rokbot-local://agent/" + clean + buildSafeAgentQuerySuffix(parsed.getRawQuery());
                }
            }
        }
        return rawUrl;
    }

    private static final Set<String> SAFE_AGENT_DEEP_LINK_QUERY_KEYS = Collections.unmodifiableSet(
            new HashSet<>(Arrays.asList(
                    "voice", "incomingCallId", "callAction", "from", "reason", "threadId", "entryId"
            ))
    );

    private static String buildSafeAgentQuerySuffix(String rawQuery) {
        if (rawQuery == null || rawQuery.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        for (String pair : rawQuery.split("&")) {
            if (pair == null || pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            String rawKey = eq >= 0 ? pair.substring(0, eq) : pair;
            String key;
            try {
                key = URLDecoder.decode(rawKey, StandardCharsets.UTF_8.name());
            } catch (Throwable ignored) {
                key = rawKey;
            }
            if (!SAFE_AGENT_DEEP_LINK_QUERY_KEYS.contains(key)) continue;
            String rawVal = eq >= 0 ? pair.substring(eq + 1) : "";
            String val;
            try {
                val = URLDecoder.decode(rawVal, StandardCharsets.UTF_8.name());
            } catch (Throwable ignored) {
                val = rawVal;
            }
            if (val == null || val.isEmpty() || val.length() > 256) continue;
            if (val.indexOf('\r') >= 0 || val.indexOf('\n') >= 0 || val.indexOf('\0') >= 0) continue;
            try {
                String encodedKey = URLEncoder.encode(key, StandardCharsets.UTF_8.name()).replace("+", "%20");
                String encodedVal = URLEncoder.encode(val, StandardCharsets.UTF_8.name()).replace("+", "%20");
                sb.append(sb.length() == 0 ? '?' : '&').append(encodedKey).append('=').append(encodedVal);
            } catch (Throwable ignored) {}
        }
        return sb.toString();
    }

    public static Uri normalizeDeepLink(Uri uri) {
        if (uri == null) return null;
        String normalized = normalizeDeepLink(uri.toString());
        return normalized != null ? Uri.parse(normalized) : uri;
    }

    private static String extractQueryParam(String rawQuery, String key) {
        if (rawQuery == null || rawQuery.isEmpty()) return null;
        for (String pair : rawQuery.split("&")) {
            int eq = pair.indexOf('=');
            String k = eq >= 0 ? pair.substring(0, eq) : pair;
            if (!key.equals(k)) continue;
            String rawVal = eq >= 0 ? pair.substring(eq + 1) : "";
            try {
                return URLDecoder.decode(rawVal, StandardCharsets.UTF_8.name());
            } catch (Throwable ignored) {
                return rawVal;
            }
        }
        return null;
    }

    public static Intent buildLauncherIntent(Context context) {
        if (context == null) return new Intent();
        Navigator nav = sNavigator;
        if (nav != null) {
            try {
                Intent custom = nav.buildLauncherIntent(context);
                if (custom != null) return custom;
            } catch (Throwable ignored) {}
        }
        Intent launch = null;
        try {
            if (context.getPackageManager() != null) {
                launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
            }
        } catch (Throwable ignored) {}
        if (launch == null) {
            launch = new Intent(context, PairingActivity.class);
        } else {
            launch = new Intent(launch);
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_ACTIVITY_CLEAR_TOP
                | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return launch;
    }

    public static void openAgent(Context context, String agentId) {
        if (context == null || agentId == null) return;
        String trimmed = agentId.trim();
        if (trimmed.isEmpty()) return;
        setLastAgentId(trimmed);
        setViewingAgentId(trimmed);
        Navigator nav = sNavigator;
        if (nav != null) {
            try {
                nav.openAgent(context, trimmed);
                return;
            } catch (Throwable ignored) {}
        }
        Intent intent = new Intent(Intent.ACTION_VIEW,
                Uri.parse("rokbot-local://agent/" + Uri.encode(trimmed)));
        intent.setPackage(context.getPackageName());
        intent.putExtra("agentId", trimmed);
        if (!(context instanceof Activity)) {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        } else {
            intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        }
        context.startActivity(intent);
    }

    public static void openAgentFromDeepLink(Context context, Uri uri) {
        if (context == null || uri == null) return;
        String agentId = parseAgentId(uri);
        if (agentId != null && !agentId.isEmpty()) {
            openAgent(context, agentId);
        }
    }

    public static String parseAgentId(Uri uri) {
        if (uri == null) return null;
        Uri normalized = normalizeDeepLink(uri);
        String scheme = normalized.getScheme();
        if ("rokbot-local".equalsIgnoreCase(scheme)) {
            if ("agent".equalsIgnoreCase(normalized.getHost())
                    || "chat".equalsIgnoreCase(normalized.getHost())) {
                String path = normalized.getPath();
                if (path != null && path.startsWith("/")) {
                    String candidate = path.substring(1);
                    if (candidate.matches("^[A-Za-z0-9_.:-]{1,128}$") && !candidate.contains("..")) return candidate;
                }
            }
        }
        String id = normalized.getQueryParameter("id");
        if (id != null && id.matches("^[A-Za-z0-9_.:-]{1,128}$") && !id.contains("..")) return id;
        return null;
    }

    public static void onPairingChanged() {
        Navigator nav = sNavigator;
        if (nav != null) {
            try {
                nav.onPairingChanged();
            } catch (Throwable ignored) {}
        }
    }

    public static void onUpdateStateChanged() {
        Navigator nav = sNavigator;
        if (nav != null) {
            try {
                nav.onUpdateStateChanged();
            } catch (Throwable ignored) {}
        }
    }
}
