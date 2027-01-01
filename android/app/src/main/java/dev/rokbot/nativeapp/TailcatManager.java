package dev.rokbot.nativeapp;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONObject;

import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URI;
import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import dev.grokbot.local.TailcatBridge;

/**
 * Native Tailcat forward tunnel lifecycle manager, mirroring iOS RBNetwork.m and shell Tailcat.kt.
 * Provides lazy startup, localPort pinning, stale loopback port tracking, link normalization,
 * identity persistence, /health probing, capped backoff retry, network monitor, and foreground recovery.
 */
public final class TailcatManager {
    private static final String TAG = "RokBotTailcat";
    private static final long PEER_INITIAL_GRACE_MS = 25_000L;
    private static final long PEER_RECOVERY_GRACE_MS = 5_000L;
    private static final long PEER_TRANSIENT_ERROR_GRACE_MS = 10_000L;
    private static final long STALE_SOCKET_BACKGROUND_MS = 5_000L;
    private static final long LONG_BACKGROUND_MS = 30_000L;
    private static final long FRESH_TUNNEL_GRACE_MS = 12_000L;
    private static final int FRESH_TUNNEL_WAIT_BUDGET_MS = 8_000;
    private static final int DEFAULT_PROBE_TIMEOUT_MS = 3_500;
    private static final int POST_RESTART_PROBE_TIMEOUT_MS = 4_000;
    private static final int STALE_SOCKET_PROBE_TIMEOUT_MS = 2_000;
    private static final int WAIT_FOR_HEALTH_STEP_TIMEOUT_MS = 2_500;
    private static final String TRANSIENT_DEST_CONN_FAILED = "Destination connection failed";
    private static final int MAX_KNOWN_LOOPBACK_PORTS = 32;
    private static final Pattern RAW_ADDRESS = Pattern.compile("^tc[A-Za-z0-9_-]{30,16384}$");
    private static final Pattern PORT_QUERY = Pattern.compile("^port=([1-9][0-9]{0,4})$");

    public static final class TunnelSession {
        public final int handle;
        public final String localUrl;
        public final String link;
        public final String identityJson;
        public volatile String path;

        public TunnelSession(int handle, String localUrl, String link, String identityJson, String path) {
            this.handle = handle;
            this.localUrl = localUrl;
            this.link = link;
            this.identityJson = identityJson;
            this.path = path != null && !path.isEmpty() ? path : "unknown";
        }
    }

    public static final class ProbeResult {
        public final boolean reachable;
        public final boolean restarted;
        public final String localUrl;
        public final boolean portChanged;

        public ProbeResult(boolean reachable, boolean restarted) {
            this(reachable, restarted, "", false);
        }

        public ProbeResult(boolean reachable, boolean restarted, String localUrl, boolean portChanged) {
            this.reachable = reachable;
            this.restarted = restarted;
            this.localUrl = localUrl != null ? localUrl : "";
            this.portChanged = portChanged;
        }
    }

    public interface ResetListener {
        void onTunnelReset();
    }

    public interface NetworkChangeListener {
        void onNetworkChanged(boolean hasInternet);
    }

    public interface Bridge {
        boolean isAvailable();
        String safeIdentity();
        String safeStart(String configJson);
        String safeStatus(int handle);
        void safeStop(int handle);
    }

    private static final Bridge DEFAULT_BRIDGE = new Bridge() {
        @Override public boolean isAvailable() { return TailcatBridge.isAvailable(); }
        @Override public String safeIdentity() { return TailcatBridge.safeIdentity(); }
        @Override public String safeStart(String configJson) { return TailcatBridge.safeStart(configJson); }
        @Override public String safeStatus(int handle) { return TailcatBridge.safeStatus(handle); }
        @Override public void safeStop(int handle) { TailcatBridge.safeStop(handle); }
    };

    private static final TailcatManager INSTANCE = new TailcatManager();
    public static TailcatManager get() {
        return INSTANCE;
    }

    private volatile Bridge bridge = DEFAULT_BRIDGE;

    private final Object lock = new Object();
    private final Object probeLock = new Object();
    private final Object startLock = new Object();
    private TunnelSession active;
    private long tunnelGeneration = 0L;
    private int preferredPort = 0;
    private final LinkedHashSet<Integer> knownLoopbackPorts = new LinkedHashSet<>();
    private long activeStartedAtMs = 0L;
    private final AtomicLong backgroundedAtMs = new AtomicLong(0L);
    private long lastForegroundReturnAtMs = 0L;
    private long lastHealthyProbeAtMs = 0L;
    private ProbeResult lastHealthyProbeResult = null;
    private long unhealthySinceMs = 0L;
    private boolean wasReady = false;
    private long lastAttemptMs = 0L;
    private int failures = 0;
    private volatile ResetListener resetListener;
    private volatile Runnable recoveryListener;
    private volatile NetworkChangeListener networkChangeListener;
    private volatile Context appContext;
    private volatile boolean monitorRegistered = false;
    private volatile ConnectivityManager connectivityManager;
    private volatile TailcatReconnectStateMachine reconnectEngine;
    private volatile boolean fallbackActive = false;
    private volatile long nextRecoveryAttemptMs = 0L;
    private volatile long directFallbackBypassUntilMs = 0L;
    private final AtomicBoolean recoveryInFlight = new AtomicBoolean(false);
    private final ScheduledExecutorService reconnectExecutor = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "RokBotTailcatRecover");
        t.setDaemon(true);
        return t;
    });

    private TailcatManager() {}

    public void setBridgeForTest(Bridge testBridge) {
        this.bridge = testBridge != null ? testBridge : DEFAULT_BRIDGE;
    }

    public void resetBridgeForTest() {
        this.bridge = DEFAULT_BRIDGE;
    }

    public long getTunnelGenerationForTest() {
        synchronized (lock) {
            return tunnelGeneration;
        }
    }

    public int getFailuresForTest() {
        synchronized (lock) {
            return failures;
        }
    }

    public long getLastAttemptMsForTest() {
        synchronized (lock) {
            return lastAttemptMs;
        }
    }

    public void setResetListener(ResetListener listener) {
        this.resetListener = listener;
    }

    public void setRecoveryListener(Runnable listener) {
        this.recoveryListener = listener;
    }

    private TailcatReconnectStateMachine ensureReconnectEngine(Context context) {
        if (context != null && this.appContext == null) {
            Context app = context.getApplicationContext();
            this.appContext = app != null ? app : context;
        }
        TailcatReconnectStateMachine engine = this.reconnectEngine;
        if (engine != null) return engine;
        synchronized (lock) {
            if (this.reconnectEngine == null) {
                this.reconnectEngine = new TailcatReconnectStateMachine(
                        SystemClock::elapsedRealtime,
                        (delayMs, task) -> {
                            ScheduledFuture<?> f = reconnectExecutor.schedule(task, Math.max(0L, delayMs), TimeUnit.MILLISECONDS);
                            return () -> f.cancel(false);
                        },
                        new TailcatReconnectStateMachine.Actions() {
                            @Override
                            public boolean isPaired() {
                                Context ctx = appContext;
                                return ctx != null && Storage.isPaired(ctx);
                            }

                            @Override
                            public boolean isTailcatEnabled() {
                                Context ctx = appContext;
                                return ctx != null && TailcatManager.shouldUseTailcatRoute(
                                        Storage.isTailcatEnabled(ctx),
                                        Storage.isPreferTailcat(ctx),
                                        Storage.getDirectFallbackUrl(ctx));
                            }

                            @Override
                            public boolean hasActiveInternet() {
                                ConnectivityManager cm = resolveConnectivityManager();
                                if (cm == null) return true;
                                TailcatReconnectStateMachine.NetworkSnapshot snap = snapshotActiveNetwork(cm);
                                return snap.available && snap.hasInternet;
                            }

                            @Override
                            public TailcatReconnectStateMachine.ProbeOutcome probeAndRecover() {
                                Context ctx = appContext;
                                if (ctx == null) {
                                    return new TailcatReconnectStateMachine.ProbeOutcome(false, false, "", false);
                                }
                                ProbeResult res = TailcatManager.this.probeAndRecover(ctx, DEFAULT_PROBE_TIMEOUT_MS, true);
                                return new TailcatReconnectStateMachine.ProbeOutcome(
                                        res.reachable, res.restarted, res.localUrl, res.portChanged);
                            }

                            @Override
                            public void onRecovered(boolean restarted, String localUrl, boolean portChanged) {
                                Runnable l = recoveryListener;
                                if (l != null) {
                                    try { l.run(); } catch (Throwable ignored) {}
                                }
                            }

                            @Override
                            public void onDirectNetworkRestored() {
                                Runnable l = recoveryListener;
                                if (l != null) {
                                    try { l.run(); } catch (Throwable ignored) {}
                                }
                            }

                            @Override
                            public void onNetworkAvailabilityChanged(boolean hasInternet) {
                                NetworkChangeListener l = networkChangeListener;
                                if (l != null) {
                                    try { l.onNetworkChanged(hasInternet); } catch (Throwable ignored) {}
                                }
                            }
                        }
                );
            }
            return this.reconnectEngine;
        }
    }

    private ConnectivityManager resolveConnectivityManager() {
        ConnectivityManager cm = connectivityManager;
        if (cm != null) return cm;
        Context ctx = appContext;
        if (ctx != null) {
            try {
                cm = ctx.getSystemService(ConnectivityManager.class);
                if (cm != null) connectivityManager = cm;
            } catch (Throwable ignored) {}
        }
        return cm;
    }

    public static String normalizeHalfWidth(String input) {
        if (input == null) return "";
        StringBuilder sb = new StringBuilder(input.length());
        for (int i = 0; i < input.length(); i++) {
            char c = input.charAt(i);
            if (c == '\u3000') {
                sb.append(' ');
            } else if (c >= '\uFF01' && c <= '\uFF5E') {
                sb.append((char) (c - 0xFEE0));
            } else {
                sb.append(c);
            }
        }
        return sb.toString().trim();
    }

    public static boolean looksLikeTailcatInput(String input) {
        String raw = normalizeHalfWidth(input);
        if (raw.isEmpty()) return false;
        if (raw.toLowerCase(Locale.US).startsWith("tailcat://")) return true;
        return RAW_ADDRESS.matcher(raw).matches();
    }

    public static String normalizeLink(Context context, String input) throws IllegalArgumentException {
        String raw = normalizeHalfWidth(input);
        if (RAW_ADDRESS.matcher(raw).matches()) {
            return "tailcat://connect/" + raw + "?port=8000";
        }
        URI uri;
        try {
            uri = new URI(raw);
        } catch (Exception e) {
            throw new IllegalArgumentException(Localize.t(context,
                    "请输入有效的 Tailcat 连接链接。",
                    "Enter a valid Tailcat connection link."));
        }
        String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.US) : "";
        String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.US) : "";
        String address = uri.getRawPath() != null ? uri.getRawPath() : "";
        if (address.startsWith("/")) address = address.substring(1);
        String query = uri.getRawQuery() != null ? uri.getRawQuery() : "";
        Matcher pm = PORT_QUERY.matcher(query);
        int port = -1;
        if (pm.matches()) {
            try {
                port = Integer.parseInt(pm.group(1));
            } catch (NumberFormatException ignored) {}
        }
        if (!"tailcat".equals(scheme)
                || !"connect".equals(host)
                || uri.getRawUserInfo() != null
                || uri.getRawFragment() != null
                || !RAW_ADDRESS.matcher(address).matches()
                || port < 1 || port > 65535) {
            throw new IllegalArgumentException(Localize.t(context,
                    "请输入有效的 Tailcat 连接链接。",
                    "Enter a valid Tailcat connection link."));
        }
        return "tailcat://connect/" + address + "?port=" + port;
    }

    public static int extractLoopbackPort(String url) {
        if (url == null || url.isEmpty()) return 0;
        try {
            String trimmed = url.trim();
            int q = trimmed.indexOf('?');
            if (q >= 0) trimmed = trimmed.substring(0, q);
            int h = trimmed.indexOf('#');
            if (h >= 0) trimmed = trimmed.substring(0, h);
            URI uri = URI.create(trimmed);
            String host = uri.getHost();
            if (!GatewayEndpointRouter.isLoopbackHost(host)) return 0;
            int port = uri.getPort();
            return (port >= 1 && port <= 65535) ? port : 0;
        } catch (Throwable ignored) {
            return 0;
        }
    }

    public void rememberLoopbackUrl(String url) {
        int port = extractLoopbackPort(url);
        if (port > 0) {
            rememberLoopbackPort(port);
        }
    }

    public void rememberLoopbackPort(int port) {
        if (port < 1 || port > 65535) return;
        synchronized (lock) {
            recordLoopbackPortLocked(port);
            if (preferredPort <= 0) {
                preferredPort = port;
            }
        }
    }

    public String getActiveLocalUrl() {
        synchronized (lock) {
            return active != null ? active.localUrl : null;
        }
    }

    public boolean isKnownTailcatPort(int port) {
        if (port < 1 || port > 65535) return false;
        synchronized (lock) {
            if (active != null && extractLoopbackPort(active.localUrl) == port) {
                return true;
            }
            return knownLoopbackPorts.contains(port);
        }
    }

    private void recordLoopbackPortLocked(int port) {
        if (port < 1 || port > 65535) return;
        knownLoopbackPorts.remove(port);
        knownLoopbackPorts.add(port);
        Iterator<Integer> it = knownLoopbackPorts.iterator();
        while (knownLoopbackPorts.size() > MAX_KNOWN_LOOPBACK_PORTS && it.hasNext()) {
            it.next();
            it.remove();
        }
    }

    public TunnelSession startPending(Context context, String input, String reuseIdentity) {
        return startTunnelInternal(context, input, reuseIdentity, 0);
    }

    private TunnelSession startTunnelInternal(Context context, String input, String reuseIdentity, int desiredPort) {
        Bridge b = this.bridge;
        if (!b.isAvailable()) {
            throw new IllegalStateException(Localize.t(context,
                    "当前设备不支持 Tailcat 原生库。",
                    "Tailcat native library is unavailable on this device ABI."));
        }
        String link = normalizeLink(context, input);
        String identityJson = reuseIdentity != null && !reuseIdentity.trim().isEmpty()
                ? reuseIdentity.trim()
                : b.safeIdentity();
        JSONObject identityObj;
        try {
            identityObj = new JSONObject(identityJson);
        } catch (Exception e) {
            try {
                identityObj = new JSONObject(b.safeIdentity());
            } catch (Exception e2) {
                throw new IllegalStateException("Tailcat identity invalid", e2);
            }
        }

        TunnelSession started = tryStartOnce(b, link, identityObj, desiredPort);
        if (started == null && desiredPort > 0) {
            Log.i(TAG, "Tailcat localPort " + desiredPort + " unavailable; falling back to ephemeral port");
            started = tryStartOnce(b, link, identityObj, 0);
        }
        if (started == null) {
            throw new IllegalStateException(Localize.t(context,
                    "无法连接，请检查 Tailcat 链接后重试。",
                    "Could not connect. Check the Tailcat link and try again."));
        }
        return started;
    }

    private TunnelSession tryStartOnce(Bridge b, String link, JSONObject identityObj, int localPort) {
        JSONObject config = new JSONObject();
        try {
            config.put("mode", "forward");
            config.put("link", link);
            config.put("identity", identityObj);
            if (localPort >= 1 && localPort <= 65535) {
                config.put("localPort", localPort);
            }
        } catch (Exception e) {
            throw new IllegalStateException("Tailcat config build failed", e);
        }

        JSONObject reply;
        try {
            reply = new JSONObject(b.safeStart(config.toString()));
        } catch (Exception e) {
            return null;
        }
        int handle = reply.optInt("handle", 0);
        JSONObject status = reply.optJSONObject("status");
        String localUrl = status != null ? status.optString("localURL", "") : "";
        boolean listening = status != null && status.optBoolean("listening", false);
        if (handle <= 0 || !listening || !localUrl.startsWith("http://127.0.0.1:")) {
            if (handle > 0) b.safeStop(handle);
            return null;
        }
        String path = status != null ? status.optString("path", "unknown") : "unknown";
        return new TunnelSession(handle, localUrl, link, identityObj.toString(), path);
    }

    public void commitPending(TunnelSession pending) {
        commitPendingInternal(pending, false, 0L);
    }

    public boolean commitPendingIfGeneration(TunnelSession pending, long expectedGeneration) {
        return commitPendingInternal(pending, true, expectedGeneration);
    }

    private boolean commitPendingInternal(TunnelSession pending, boolean checkGeneration, long expectedGeneration) {
        if (pending == null) return false;
        TunnelSession old = null;
        boolean stale = false;
        synchronized (lock) {
            if (checkGeneration && expectedGeneration != tunnelGeneration) {
                stale = true;
            } else {
                old = active;
                active = pending;
                if (old != null) {
                    recordLoopbackPortLocked(extractLoopbackPort(old.localUrl));
                }
                int nextPort = extractLoopbackPort(pending.localUrl);
                if (nextPort > 0) {
                    recordLoopbackPortLocked(nextPort);
                    preferredPort = nextPort;
                }
                unhealthySinceMs = 0L;
                activeStartedAtMs = SystemClock.elapsedRealtime();
                lastHealthyProbeAtMs = 0L;
                lastHealthyProbeResult = null;
                wasReady = false;
                lastAttemptMs = 0L;
                failures = 0;
            }
        }
        if (stale) {
            dropPending(pending);
            return false;
        }
        TailcatReconnectStateMachine engine = reconnectEngine;
        if (engine != null) {
            engine.onTunnelCommitted();
        }
        if (old != null && old.handle != pending.handle) {
            bridge.safeStop(old.handle);
            ResetListener l = resetListener;
            if (l != null) l.onTunnelReset();
        }
        return true;
    }

    public void dropPending(TunnelSession pending) {
        if (pending == null) return;
        boolean isActive;
        synchronized (lock) {
            isActive = active != null && active.handle == pending.handle;
        }
        if (!isActive) {
            bridge.safeStop(pending.handle);
        }
    }

    /**
     * Resolves the usable HTTP base URL for API/SSE/Voice calls.
     * For direct mode returns normalized Host URL; for Tailcat mode returns http://127.0.0.1:<port>.
     */
    public String resolveServerUrl(Context context) {
        return resolveServerUrl(context, true);
    }

    private String reuseHealthyOrInGraceLocked(TunnelSession current, String tailcatLink, long now) {
        if (current == null || !tailcatLink.equals(current.link)) {
            return null;
        }
        int curPort = extractLoopbackPort(current.localUrl);
        if (curPort > 0) {
            recordLoopbackPortLocked(curPort);
            if (preferredPort <= 0) preferredPort = curPort;
        }
        JSONObject status = parseJson(bridge.safeStatus(current.handle));
        boolean listening = status != null && status.optBoolean("listening", false);
        if (!listening) {
            return null;
        }
        String path = status.optString("path", "");
        if (!path.isEmpty()) current.path = path;
        String state = status.optString("state", "");
        String error = status.optString("error", "");
        if ("ready".equals(state) && error.isEmpty()) {
            unhealthySinceMs = 0L;
            wasReady = true;
            failures = 0;
            return current.localUrl;
        }
        if (unhealthySinceMs == 0L || now < unhealthySinceMs) unhealthySinceMs = now;
        if (shouldReuseInGrace(state, error, wasReady, unhealthySinceMs, now)) {
            return current.localUrl;
        }
        return null;
    }

    public String resolveServerUrl(Context context, boolean notifyOnReset) {
        if (!Storage.isTailcatEnabled(context)) {
            return Storage.getHostUrl(context);
        }
        if (context != null && this.appContext == null) {
            Context app = context.getApplicationContext();
            this.appContext = app != null ? app : context;
        }
        String tailcatLink = Storage.getTailcatLink(context);
        if (tailcatLink.isEmpty()) {
            tailcatLink = Storage.getHostUrl(context);
        }
        if (tailcatLink.isEmpty()) return "";
        String storedIdentity = Storage.getTailcatIdentity(context);

        synchronized (lock) {
            long nowFast = SystemClock.elapsedRealtime();
            TunnelSession currentFast = active;
            if (currentFast != null && tailcatLink.equals(currentFast.link)) {
                String reusable = reuseHealthyOrInGraceLocked(currentFast, tailcatLink, nowFast);
                if (reusable != null) {
                    return reusable;
                }
            }
        }

        boolean restartedTunnel = false;
        String resolved;
        synchronized (startLock) {
            long now;
            long capturedGeneration;
            int desiredPort;
            TunnelSession toStop = null;
            synchronized (lock) {
                if (!Storage.isTailcatEnabled(context)) {
                    return Storage.getHostUrl(context);
                }
                now = SystemClock.elapsedRealtime();
                TunnelSession current = active;
                if (current != null && !tailcatLink.equals(current.link)) {
                    failures = 0;
                    lastAttemptMs = 0L;
                }
                String reusable = reuseHealthyOrInGraceLocked(current, tailcatLink, now);
                if (reusable != null) {
                    return reusable;
                }

                long backoffMs = computeResolverBackoffMs(failures);
                if (failures > 0 && lastAttemptMs > 0L && now >= lastAttemptMs && now - lastAttemptMs < backoffMs) {
                    if (current != null && tailcatLink.equals(current.link)) {
                        return current.localUrl;
                    }
                    throw new IllegalStateException(Localize.t(context,
                            "Tailcat 正在重连退避中，请稍后重试。",
                            "Tailcat reconnect backoff active; retrying shortly."));
                }
                lastAttemptMs = now;
                capturedGeneration = tunnelGeneration;
                desiredPort = preferredPort;
                if (current != null) {
                    int curPort = extractLoopbackPort(current.localUrl);
                    if (curPort > 0) {
                        recordLoopbackPortLocked(curPort);
                        desiredPort = curPort;
                    }
                    active = null;
                    toStop = current;
                    restartedTunnel = true;
                } else {
                    active = null;
                }
            }

            if (toStop != null) {
                bridge.safeStop(toStop.handle);
            }

            TunnelSession restarted;
            try {
                restarted = startTunnelInternal(context, tailcatLink, storedIdentity, desiredPort);
            } catch (RuntimeException e) {
                synchronized (lock) {
                    if (capturedGeneration == tunnelGeneration) {
                        failures = Math.min(failures + 1, 8);
                    }
                }
                Log.w(TAG, "Tailcat start failed: " + e.getMessage());
                throw e;
            }

            TunnelSession staleToStop = null;
            TunnelSession superseded = null;
            synchronized (lock) {
                if (capturedGeneration != tunnelGeneration || !Storage.isTailcatEnabled(context)) {
                    staleToStop = restarted;
                    resolved = null;
                } else {
                    superseded = active;
                    active = restarted;
                    int newPort = extractLoopbackPort(restarted.localUrl);
                    if (newPort > 0) {
                        recordLoopbackPortLocked(newPort);
                        preferredPort = newPort;
                    }
                    unhealthySinceMs = now;
                    activeStartedAtMs = now;
                    lastHealthyProbeAtMs = 0L;
                    lastHealthyProbeResult = null;
                    wasReady = false;
                    resolved = restarted.localUrl;
                }
            }

            if (superseded != null && superseded.handle != restarted.handle) {
                bridge.safeStop(superseded.handle);
            }
            if (staleToStop != null) {
                bridge.safeStop(staleToStop.handle);
                if (!Storage.isTailcatEnabled(context)) {
                    return Storage.getHostUrl(context);
                }
                throw new IllegalStateException("Tailcat cleared during tunnel start");
            }
            if (storedIdentity.isEmpty() && !restarted.identityJson.isEmpty()) {
                Storage.saveTailcatIdentity(context, restarted.identityJson);
            }
        }
        if (restartedTunnel && notifyOnReset) {
            ResetListener l = resetListener;
            if (l != null) l.onTunnelReset();
        }
        return resolved;
    }

    static boolean isTransientPerStreamError(String error) {
        return error != null && TRANSIENT_DEST_CONN_FAILED.equalsIgnoreCase(error.trim());
    }

    static boolean shouldReuseInGrace(
            String state,
            String error,
            boolean wasReady,
            long unhealthySinceMs,
            long nowMs
    ) {
        if (unhealthySinceMs <= 0L || nowMs < unhealthySinceMs) return false;
        long elapsed = nowMs - unhealthySinceMs;
        if ("ready".equals(state) && isTransientPerStreamError(error)) {
            return elapsed < PEER_TRANSIENT_ERROR_GRACE_MS;
        }
        if (error == null || error.isEmpty()) {
            long grace = wasReady ? PEER_RECOVERY_GRACE_MS : PEER_INITIAL_GRACE_MS;
            return elapsed < grace;
        }
        return false;
    }

    static long computeResolverBackoffMs(int failures) {
        if (failures <= 0) return 0L;
        return Math.min(10_000L, 500L << Math.min(failures - 1, 5));
    }

    static long consumeBackgroundElapsedMs(AtomicLong backgroundedAtRef, long nowMs) {
        long bgAt = backgroundedAtRef.getAndSet(0L);
        if (bgAt <= 0L) return 0L;
        return Math.max(0L, nowMs - bgAt);
    }

    static boolean shouldBypassFreshTunnelGrace(
            boolean longBackground,
            long startedAtMs,
            long nowMs,
            boolean listening,
            String error
    ) {
        if (longBackground) return true;
        if (!listening) return true;
        if (error != null && !error.isEmpty()) return true;
        if (startedAtMs <= 0L) return true;
        return (nowMs - startedAtMs) >= FRESH_TUNNEL_GRACE_MS;
    }

    private long consumeBackgroundElapsedMs() {
        return consumeBackgroundElapsedMs(backgroundedAtMs, SystemClock.elapsedRealtime());
    }

    static boolean canReuseHealthyProbe(
            boolean hasHealthyResult,
            long lastHealthyProbeAtMs,
            long lastForegroundReturnAtMs,
            long nowMs,
            boolean longBackground,
            boolean staleSocket
    ) {
        if (!hasHealthyResult || lastHealthyProbeAtMs <= 0L || nowMs < lastHealthyProbeAtMs) {
            return false;
        }
        long ageMs = nowMs - lastHealthyProbeAtMs;
        if (!longBackground && !staleSocket && ageMs < 1_500L) {
            return true;
        }
        return lastForegroundReturnAtMs > 0L
                && lastHealthyProbeAtMs >= lastForegroundReturnAtMs
                && ageMs < 2_500L;
    }

    public ProbeResult ensureReadyForForeground(Context context, boolean longBackground) {
        long bgElapsed = consumeBackgroundElapsedMs();
        if (bgElapsed > 0L) {
            synchronized (lock) {
                lastForegroundReturnAtMs = SystemClock.elapsedRealtime();
            }
        }
        boolean treatAsLong = longBackground || bgElapsed >= LONG_BACKGROUND_MS;
        boolean staleSocket = treatAsLong || bgElapsed >= STALE_SOCKET_BACKGROUND_MS;
        int probeTimeout = staleSocket ? STALE_SOCKET_PROBE_TIMEOUT_MS : DEFAULT_PROBE_TIMEOUT_MS;
        return probeAndRecoverInternal(context, probeTimeout, true, treatAsLong, staleSocket);
    }

    public ProbeResult probeAndRecover(Context context, int timeoutMs, boolean notifyOnReset) {
        long bgElapsed = consumeBackgroundElapsedMs();
        boolean longBg = bgElapsed >= LONG_BACKGROUND_MS;
        boolean staleSocket = longBg || bgElapsed >= STALE_SOCKET_BACKGROUND_MS;
        int effectiveTimeout = staleSocket ? Math.min(timeoutMs, STALE_SOCKET_PROBE_TIMEOUT_MS) : timeoutMs;
        return probeAndRecoverInternal(context, effectiveTimeout, notifyOnReset, longBg, staleSocket);
    }

    private boolean waitForHealthReady(String baseUrl, int totalBudgetMs, int perProbeTimeoutMs) {
        long deadline = SystemClock.elapsedRealtime() + Math.max(200, totalBudgetMs);
        while (true) {
            long remaining = deadline - SystemClock.elapsedRealtime();
            if (remaining <= 0L) return false;
            int stepTimeout = (int) Math.min(perProbeTimeoutMs, remaining);
            long attemptStart = SystemClock.elapsedRealtime();
            if (probeHealth(baseUrl, Math.max(200, stepTimeout))) {
                return true;
            }
            long elapsed = SystemClock.elapsedRealtime() - attemptStart;
            remaining = deadline - SystemClock.elapsedRealtime();
            if (remaining <= 50L) return false;
            if (elapsed < 100L) {
                try {
                    Thread.sleep(Math.min(100L - elapsed, remaining));
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return false;
                }
            }
        }
    }

    private ProbeResult probeAndRecoverInternal(Context context, int timeoutMs, boolean notifyOnReset, boolean longBackground, boolean staleSocket) {
        synchronized (probeLock) {
            int existingHandle;
            long startedAt;
            long probeGen;
            long nowBefore = SystemClock.elapsedRealtime();
            synchronized (lock) {
                probeGen = tunnelGeneration;
                existingHandle = active != null ? active.handle : 0;
                startedAt = activeStartedAtMs;
                if (canReuseHealthyProbe(
                        lastHealthyProbeResult != null,
                        lastHealthyProbeAtMs,
                        lastForegroundReturnAtMs,
                        nowBefore,
                        longBackground,
                        staleSocket
                ) && active != null && active.handle == existingHandle) {
                    return lastHealthyProbeResult;
                }
            }
            String base;
            try {
                base = resolveServerUrl(context, notifyOnReset);
            } catch (Exception e) {
                return new ProbeResult(false, false, "", false);
            }
            if (base == null || base.isEmpty()) return new ProbeResult(false, false, "", false);
            int resolvedHandle;
            synchronized (lock) {
                resolvedHandle = active != null ? active.handle : 0;
                startedAt = activeStartedAtMs;
            }
            boolean startedFreshInResolve = Storage.isTailcatEnabled(context)
                    && resolvedHandle > 0
                    && resolvedHandle != existingHandle;
            if (startedFreshInResolve) {
                boolean ready = waitForHealthReady(base, FRESH_TUNNEL_WAIT_BUDGET_MS, WAIT_FOR_HEALTH_STEP_TIMEOUT_MS);
                if (ready) {
                    ProbeResult ok = new ProbeResult(true, true, base, false);
                    synchronized (lock) {
                        if (probeGen != tunnelGeneration || !Storage.isTailcatEnabled(context)) {
                            return new ProbeResult(false, false, "", false);
                        }
                        unhealthySinceMs = 0L;
                        wasReady = true;
                        failures = 0;
                        lastHealthyProbeAtMs = SystemClock.elapsedRealtime();
                        lastHealthyProbeResult = ok;
                    }
                    clearFallback();
                    return ok;
                }
                synchronized (lock) {
                    if (probeGen == tunnelGeneration && Storage.isTailcatEnabled(context)) {
                        failures = Math.min(failures + 1, 8);
                        lastAttemptMs = SystemClock.elapsedRealtime();
                    }
                }
                return new ProbeResult(false, true, base, false);
            }

            int initialProbeTimeout = (longBackground || staleSocket)
                    ? Math.min(timeoutMs, STALE_SOCKET_PROBE_TIMEOUT_MS)
                    : timeoutMs;
            boolean initialHealthy = probeHealth(base, initialProbeTimeout);
            if (!initialHealthy && !longBackground && !staleSocket && Storage.isTailcatEnabled(context)) {
                // Retry once before tearing down a potentially live tunnel over a lossy relay.
                initialHealthy = waitForHealthReady(base, 3_000, 1_500);
            }
            if (initialHealthy) {
                ProbeResult ok = new ProbeResult(true, false, base, false);
                synchronized (lock) {
                    if (probeGen != tunnelGeneration) {
                        return new ProbeResult(false, false, "", false);
                    }
                    unhealthySinceMs = 0L;
                    wasReady = true;
                    failures = 0;
                    lastHealthyProbeAtMs = SystemClock.elapsedRealtime();
                    lastHealthyProbeResult = ok;
                }
                if (Storage.isTailcatEnabled(context)) {
                    clearFallback();
                }
                return ok;
            }
            if (!Storage.isTailcatEnabled(context)) {
                return new ProbeResult(false, false, base, false);
            }

            // Guard against killing a newer handle or a freshly started tunnel that is still dialing DERP/P2P.
            long nowAfterFail = SystemClock.elapsedRealtime();
            boolean shouldRestart = true;
            synchronized (lock) {
                if (probeGen != tunnelGeneration) {
                    return new ProbeResult(false, false, "", false);
                }
                if (active != null && active.handle != resolvedHandle) {
                    return new ProbeResult(false, true, active.localUrl, false);
                }
                JSONObject status = resolvedHandle > 0 ? parseJson(bridge.safeStatus(resolvedHandle)) : null;
                boolean listening = status != null && status.optBoolean("listening", false);
                String error = status != null ? status.optString("error", "") : "";
                if (!shouldBypassFreshTunnelGrace(longBackground, startedAt, nowAfterFail, listening, error)) {
                    shouldRestart = false;
                }
            }
            if (!shouldRestart) {
                if (waitForHealthReady(base, 4_500, WAIT_FOR_HEALTH_STEP_TIMEOUT_MS)) {
                    ProbeResult ok = new ProbeResult(true, false, base, false);
                    synchronized (lock) {
                        if (probeGen != tunnelGeneration || !Storage.isTailcatEnabled(context)) {
                            return new ProbeResult(false, false, "", false);
                        }
                        unhealthySinceMs = 0L;
                        wasReady = true;
                        failures = 0;
                        lastHealthyProbeAtMs = SystemClock.elapsedRealtime();
                        lastHealthyProbeResult = ok;
                    }
                    clearFallback();
                    return ok;
                }
                JSONObject statusAfterWait = resolvedHandle > 0 ? parseJson(bridge.safeStatus(resolvedHandle)) : null;
                boolean stillListening = statusAfterWait != null && statusAfterWait.optBoolean("listening", false);
                String errAfterWait = statusAfterWait != null ? statusAfterWait.optString("error", "") : "";
                if (stillListening && (errAfterWait.isEmpty() || isTransientPerStreamError(errAfterWait))) {
                    Log.i(TAG, "Tailcat tunnel on " + base + " is still dialing; keeping handle alive");
                    return new ProbeResult(false, false, base, false);
                }
            }

            Log.i(TAG, "Tailcat /health failed on " + base + "; restarting tunnel");
            int oldPort = extractLoopbackPort(base);
            TunnelSession old;
            synchronized (lock) {
                if (probeGen != tunnelGeneration || !Storage.isTailcatEnabled(context)) {
                    return new ProbeResult(false, false, "", false);
                }
                old = active;
                if (old != null) {
                    int p = extractLoopbackPort(old.localUrl);
                    if (p > 0) {
                        oldPort = p;
                        recordLoopbackPortLocked(p);
                        preferredPort = p;
                    }
                } else if (oldPort > 0) {
                    recordLoopbackPortLocked(oldPort);
                    preferredPort = oldPort;
                }
                active = null;
                activeStartedAtMs = 0L;
                lastHealthyProbeAtMs = 0L;
                lastHealthyProbeResult = null;
                unhealthySinceMs = 0L;
                wasReady = false;
                lastAttemptMs = 0L;
                failures = 0;
            }
            if (old != null) bridge.safeStop(old.handle);

            String next = "";
            try {
                String resolved = resolveServerUrl(context, false);
                if (resolved != null) next = resolved;
            } catch (Exception e) {
                Log.w(TAG, "Tailcat restart failed: " + e.getMessage());
            }
            int newPort = extractLoopbackPort(next);
            boolean portChanged = oldPort > 0 && newPort > 0 && oldPort != newPort;
            boolean healthy = !next.isEmpty() && waitForHealthReady(next, FRESH_TUNNEL_WAIT_BUDGET_MS, WAIT_FOR_HEALTH_STEP_TIMEOUT_MS);
            ProbeResult result = new ProbeResult(healthy, true, next, portChanged);
            synchronized (lock) {
                if (probeGen != tunnelGeneration || !Storage.isTailcatEnabled(context)) {
                    return new ProbeResult(false, false, "", false);
                }
                if (healthy) {
                    unhealthySinceMs = 0L;
                    wasReady = true;
                    failures = 0;
                    lastHealthyProbeAtMs = SystemClock.elapsedRealtime();
                    lastHealthyProbeResult = result;
                } else {
                    failures = Math.min(failures + 1, 8);
                    lastAttemptMs = SystemClock.elapsedRealtime();
                }
            }
            if (healthy) {
                clearFallback();
            }
            if (notifyOnReset) {
                ResetListener l = resetListener;
                if (l != null) l.onTunnelReset();
            }
            return result;
        }
    }

    public void registerNetworkMonitor(Context context, NetworkChangeListener listener) {
        if (context == null) return;
        this.networkChangeListener = listener;
        Context app = context.getApplicationContext();
        this.appContext = app != null ? app : context;
        TailcatReconnectStateMachine engine = ensureReconnectEngine(this.appContext);
        if (monitorRegistered) return;
        ConnectivityManager cm = this.appContext.getSystemService(ConnectivityManager.class);
        if (cm == null) return;
        this.connectivityManager = cm;
        monitorRegistered = true;
        engine.initNetworkSnapshot(snapshotActiveNetwork(cm));
        try {
            cm.registerDefaultNetworkCallback(new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    resetResolverBackoff();
                    engine.onNetworkAvailable(snapshotForNetwork(cm, network, null, null));
                }

                @Override
                public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) {
                    engine.onNetworkCapabilitiesChanged(snapshotForNetwork(cm, network, capabilities, null));
                }

                @Override
                public void onLinkPropertiesChanged(Network network, LinkProperties linkProperties) {
                    engine.onNetworkLinkPropertiesChanged(snapshotForNetwork(cm, network, null, linkProperties));
                }

                @Override
                public void onLost(Network network) {
                    resetResolverBackoff();
                    long lostHandle = network != null ? network.getNetworkHandle() : 0L;
                    engine.onNetworkLost(lostHandle, snapshotActiveNetwork(cm));
                }
            });
        } catch (Exception e) {
            monitorRegistered = false;
        }
    }

    public void onAppForeground(Context context) {
        if (context == null) return;
        synchronized (lock) {
            lastForegroundReturnAtMs = SystemClock.elapsedRealtime();
        }
        resetResolverBackoff();
        ensureReconnectEngine(context).onAppForeground();
    }

    public void onForegroundActivityResumed(Context context) {
        if (context == null) return;
        ensureReconnectEngine(context).onForegroundResumed();
    }

    public void onAppBackground() {
        backgroundedAtMs.set(SystemClock.elapsedRealtime());
        TailcatReconnectStateMachine engine = reconnectEngine;
        if (engine != null) {
            engine.onAppBackground();
        }
    }

    public boolean isFallbackActive() {
        return fallbackActive;
    }

    public void markFallbackActive(long cooldownMs) {
        fallbackActive = true;
        directFallbackBypassUntilMs = 0L;
        nextRecoveryAttemptMs = System.currentTimeMillis() + Math.max(2_000L, cooldownMs);
    }

    public void clearFallback() {
        fallbackActive = false;
        nextRecoveryAttemptMs = 0L;
    }

    public boolean isDirectFallbackUnhealthy() {
        long until = directFallbackBypassUntilMs;
        return until > 0L && System.currentTimeMillis() < until;
    }

    public void markDirectFallbackUnhealthy(long cooldownMs) {
        directFallbackBypassUntilMs = System.currentTimeMillis() + Math.max(2_000L, cooldownMs);
    }

    public void clearDirectFallbackUnhealthy() {
        directFallbackBypassUntilMs = 0L;
    }

    public void resetRecoveryBackoff() {
        nextRecoveryAttemptMs = 0L;
        directFallbackBypassUntilMs = 0L;
        resetResolverBackoff();
    }

    public static boolean shouldUseTailcatRoute(boolean tailcatEnabled, boolean preferTailcat, String directFallbackUrl) {
        if (!tailcatEnabled) return false;
        boolean hasDirectFallback = directFallbackUrl != null && !directFallbackUrl.trim().isEmpty();
        return preferTailcat || !hasDirectFallback;
    }

    public boolean shouldAttemptBackgroundRecovery(Context context) {
        if (context == null) return false;
        if (!shouldUseTailcatRoute(
                Storage.isTailcatEnabled(context),
                Storage.isPreferTailcat(context),
                Storage.getDirectFallbackUrl(context))) {
            return false;
        }
        if (!bridge.isAvailable()) return false;
        String link = Storage.getTailcatLink(context);
        if (link == null || link.trim().isEmpty()) return false;
        if (recoveryInFlight.get()) return false;
        if (!fallbackActive && active != null) return false;
        return System.currentTimeMillis() >= nextRecoveryAttemptMs;
    }

    public boolean hasActiveTunnel() {
        synchronized (lock) {
            return active != null;
        }
    }

    /**
     * Stops any lingering Tailcat failover tunnel once the user's preferred direct HTTPS route
     * is healthy again, returning true if an active tunnel handle was stopped.
     */
    public boolean stopFailoverTunnelIfDirectPreferred(Context context) {
        if (context == null) return false;
        if (shouldUseTailcatRoute(
                Storage.isTailcatEnabled(context),
                Storage.isPreferTailcat(context),
                Storage.getDirectFallbackUrl(context))) {
            return false;
        }
        clearDirectFallbackUnhealthy();
        TunnelSession old;
        synchronized (lock) {
            old = active;
            if (old == null) {
                return false;
            }
            active = null;
            unhealthySinceMs = 0L;
            wasReady = false;
            lastAttemptMs = 0L;
            failures = 0;
            lastHealthyProbeAtMs = 0L;
            lastHealthyProbeResult = null;
        }
        bridge.safeStop(old.handle);
        return true;
    }

    public String getRouteDescriptor(Context context) {
        if (context == null) {
            return "direct";
        }
        boolean useTailcat = shouldUseTailcatRoute(
                Storage.isTailcatEnabled(context),
                Storage.isPreferTailcat(context),
                Storage.getDirectFallbackUrl(context));
        boolean failoverActive = !useTailcat
                && Storage.isTailcatEnabled(context)
                && isDirectFallbackUnhealthy()
                && !isFallbackActive()
                && hasActiveTunnel();
        if (!useTailcat && !failoverActive) {
            return "direct";
        }
        String link = Storage.getTailcatLink(context);
        if (link == null || link.trim().isEmpty()) {
            return "direct";
        }
        if (fallbackActive) {
            return "fallback";
        }
        TunnelSession current;
        synchronized (lock) {
            current = active;
        }
        if (current == null) {
            return "tailcat-connecting";
        }
        String path = getTransportPath(context);
        if ("direct".equalsIgnoreCase(path)) {
            return "tailcat-direct";
        }
        if ("relay".equalsIgnoreCase(path)) {
            return "tailcat-relay";
        }
        return "tailcat-connecting";
    }

    public void warmUpAndVerify(Context context, String rawLink, String token, Runnable onReady) {
        if (context == null || rawLink == null || rawLink.trim().isEmpty() || !bridge.isAvailable()) {
            return;
        }
        if (!recoveryInFlight.compareAndSet(false, true)) {
            return;
        }
        final Context app = context.getApplicationContext() != null ? context.getApplicationContext() : context;
        reconnectExecutor.execute(() -> {
            boolean notifyReady = false;
            try {
                synchronized (probeLock) {
                    TunnelSession pending = null;
                    boolean committed = false;
                    try {
                        String normalized = normalizeLink(app, rawLink);
                        TunnelSession existing;
                        long warmGen;
                        synchronized (lock) {
                            existing = active;
                            warmGen = tunnelGeneration;
                        }
                        if (existing != null && normalized.equals(existing.link) && probeHealth(existing.localUrl, 2_500)) {
                            clearFallback();
                            notifyReady = true;
                        } else {
                            String storedIdentity = Storage.getTailcatIdentity(app);
                            pending = startPending(app, normalized, storedIdentity);
                            boolean ready = false;
                            if (token != null && !token.isEmpty()) {
                                try {
                                    HostApiClient.checkStatus(pending.localUrl, token, 4_000, 6_000);
                                    ready = true;
                                } catch (Throwable ignored) {
                                    ready = waitForHealthReady(pending.localUrl, 3_500, 1_000);
                                }
                            } else {
                                ready = waitForHealthReady(pending.localUrl, 5_000, 1_000);
                            }
                            boolean stillValid;
                            synchronized (lock) {
                                stillValid = warmGen == tunnelGeneration && Storage.isTailcatEnabled(app);
                            }
                            if (ready && stillValid) {
                                if (commitPendingIfGeneration(pending, warmGen)) {
                                    if (storedIdentity.isEmpty() && !pending.identityJson.isEmpty()) {
                                        Storage.saveTailcatIdentity(app, pending.identityJson);
                                    }
                                    committed = true;
                                    clearFallback();
                                    notifyReady = true;
                                } else {
                                    // Stale generation: commitPendingIfGeneration already stopped pending.
                                    pending = null;
                                }
                            } else if (stillValid) {
                                markFallbackActive(20_000L);
                            }
                        }
                    } finally {
                        if (pending != null && !committed) {
                            dropPending(pending);
                        }
                    }
                }
            } catch (Throwable t) {
                Log.w(TAG, "Tailcat warmUpAndVerify failed: " + t.getMessage());
                markFallbackActive(20_000L);
            } finally {
                recoveryInFlight.set(false);
            }
            if (notifyReady && onReady != null) {
                onReady.run();
            }
        });
    }

    public void onHealthyTraffic() {
        TailcatReconnectStateMachine engine = reconnectEngine;
        if (engine != null) {
            engine.onTrafficHealthy();
        }
    }

    public void onRequestFailure(Context context) {
        if (context == null || !Storage.isPaired(context)) return;
        String directFallback = Storage.getDirectFallbackUrl(context);
        if (!shouldUseTailcatRoute(
                Storage.isTailcatEnabled(context),
                Storage.isPreferTailcat(context),
                directFallback)) {
            return;
        }
        if (directFallback != null && !directFallback.isEmpty()) {
            markFallbackActive(20_000L);
        }
        ensureReconnectEngine(context).onRequestFailure();
    }

    private void resetResolverBackoff() {
        synchronized (lock) {
            unhealthySinceMs = 0L;
            failures = 0;
            lastAttemptMs = 0L;
        }
    }

    private static TailcatReconnectStateMachine.NetworkSnapshot snapshotActiveNetwork(ConnectivityManager cm) {
        if (cm == null) return TailcatReconnectStateMachine.NetworkSnapshot.offline();
        Network activeNet;
        try {
            activeNet = cm.getActiveNetwork();
        } catch (Throwable ignored) {
            return TailcatReconnectStateMachine.NetworkSnapshot.offline();
        }
        if (activeNet == null) {
            return TailcatReconnectStateMachine.NetworkSnapshot.offline();
        }
        return snapshotForNetwork(cm, activeNet, null, null);
    }

    private static TailcatReconnectStateMachine.NetworkSnapshot snapshotForNetwork(
            ConnectivityManager cm, Network network, NetworkCapabilities capsHint, LinkProperties lpHint) {
        if (network == null) {
            return TailcatReconnectStateMachine.NetworkSnapshot.offline();
        }
        NetworkCapabilities caps = capsHint;
        if (caps == null && cm != null) {
            try {
                caps = cm.getNetworkCapabilities(network);
            } catch (Throwable ignored) {}
        }
        LinkProperties lp = lpHint;
        if (lp == null && cm != null) {
            try {
                lp = cm.getLinkProperties(network);
            } catch (Throwable ignored) {}
        }
        StringBuilder transports = new StringBuilder();
        boolean hasInternet = true;
        boolean validated = false;
        if (caps != null) {
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) transports.append('W');
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) transports.append('C');
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) transports.append('E');
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) transports.append('V');
            hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
            validated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
        }
        String linkFp = buildLinkFingerprint(lp);
        return new TailcatReconnectStateMachine.NetworkSnapshot(
                true, network.getNetworkHandle(), transports.toString(), hasInternet, validated, linkFp);
    }

    private static String buildLinkFingerprint(LinkProperties lp) {
        if (lp == null) return "";
        List<String> parts = new ArrayList<>();
        try {
            String iface = lp.getInterfaceName();
            if (iface != null && !iface.isEmpty()) {
                parts.add("if=" + iface);
            }
        } catch (Throwable ignored) {}
        try {
            List<LinkAddress> addrs = lp.getLinkAddresses();
            if (addrs != null) {
                List<String> ips = new ArrayList<>();
                for (LinkAddress la : addrs) {
                    if (la == null) continue;
                    InetAddress addr = la.getAddress();
                    if (addr == null || addr.isLoopbackAddress() || addr.isLinkLocalAddress()) continue;
                    String host = addr.getHostAddress();
                    if (host != null && !host.isEmpty()) ips.add(host);
                }
                Collections.sort(ips);
                parts.addAll(ips);
            }
        } catch (Throwable ignored) {}
        if (parts.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < parts.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append(parts.get(i));
        }
        return sb.toString();
    }

    public String getTransportPath(Context context) {
        if (!Storage.isTailcatEnabled(context)) return "direct";
        TunnelSession current;
        synchronized (lock) {
            current = active;
        }
        if (current == null) return "unknown";
        JSONObject status = parseJson(bridge.safeStatus(current.handle));
        if (status == null) return current.path;
        String path = status.optString("path", "");
        if (!path.isEmpty()) current.path = path;
        return current.path;
    }

    public JSONObject getLiveStatusJson(Context context) {
        if (context == null || !Storage.isTailcatEnabled(context)) return null;
        TunnelSession current;
        synchronized (lock) {
            current = active;
        }
        if (current == null) return null;
        return parseJson(bridge.safeStatus(current.handle));
    }

    public void clear() {
        TunnelSession old;
        synchronized (lock) {
            tunnelGeneration++;
            old = active;
            active = null;
            preferredPort = 0;
            knownLoopbackPorts.clear();
            unhealthySinceMs = 0L;
            backgroundedAtMs.set(0L);
            wasReady = false;
            lastAttemptMs = 0L;
            failures = 0;
            fallbackActive = false;
            nextRecoveryAttemptMs = 0L;
            directFallbackBypassUntilMs = 0L;
        }
        TailcatReconnectStateMachine engine = reconnectEngine;
        if (engine != null) {
            engine.onClear();
        }
        if (old != null) {
            bridge.safeStop(old.handle);
            ResetListener l = resetListener;
            if (l != null) l.onTunnelReset();
        }
    }

    public static boolean probeHealth(String baseUrl, int timeoutMs) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(baseUrl + "/health").openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(false);
            conn.setRequestProperty("Connection", "close");
            int code = conn.getResponseCode();
            return code >= 200 && code < 300;
        } catch (Exception ignored) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static JSONObject parseJson(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        try {
            return new JSONObject(raw);
        } catch (Exception e) {
            return null;
        }
    }
}
