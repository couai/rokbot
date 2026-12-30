package dev.rokbot.nativeapp;

import android.content.Context;
import android.media.audiofx.AcousticEchoCanceler;
import org.json.JSONObject;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * Pure gateway routing & endpoint classification helpers (zero okhttp3.* imports).
 */
public final class GatewayEndpointRouter {
    private GatewayEndpointRouter() {}

    public static String getLastAgentId() {
        return AppContextHolder.getLastAgentId();
    }

    public static void setLastAgentId(String agentId) {
        AppContextHolder.setLastAgentId(agentId);
    }

    public static JSONObject parseJsonObject(byte[] data) {
        if (data == null || data.length == 0) return null;
        try {
            return new JSONObject(new String(data, StandardCharsets.UTF_8));
        } catch (Throwable ignored) {
            return null;
        }
    }

    public static boolean hasSseAcceptHeader(String acceptHeader) {
        return acceptHeader != null && acceptHeader.toLowerCase(Locale.US).contains("text/event-stream");
    }

    public static String resolveGatewayBaseUrl(Context context) {
        if (context == null) return null;
        String directFallback = Storage.getDirectFallbackUrl(context);
        boolean wantsTailcat = TailcatManager.shouldUseTailcatRoute(
                Storage.isTailcatEnabled(context),
                Storage.isPreferTailcat(context),
                directFallback);
        if (wantsTailcat) {
            if (!TailcatManager.get().isFallbackActive()) {
                try {
                    String tcUrl = TailcatManager.get().resolveServerUrl(context);
                    if (tcUrl != null && !tcUrl.isEmpty()) {
                        return tcUrl;
                    }
                } catch (RuntimeException ignored) {
                    // Fall through to direct HTTP(S) fallback without wiping tailcatLink.
                }
                if (directFallback != null && !directFallback.isEmpty()) {
                    TailcatManager.get().markFallbackActive(20_000L);
                    return directFallback;
                }
            } else if (directFallback != null && !directFallback.isEmpty()) {
                return directFallback;
            }
            return TailcatManager.get().resolveServerUrl(context);
        }
        if (directFallback != null && !directFallback.isEmpty()) {
            if (Storage.isTailcatEnabled(context)
                    && TailcatManager.get().isDirectFallbackUnhealthy()
                    && !TailcatManager.get().isFallbackActive()) {
                try {
                    String tcUrl = TailcatManager.get().resolveServerUrl(context);
                    if (tcUrl != null && !tcUrl.isEmpty()) {
                        return tcUrl;
                    }
                } catch (RuntimeException ignored) {
                    // Tailcat also failed; clear direct bypass and return directFallback.
                }
                TailcatManager.get().clearDirectFallbackUnhealthy();
                TailcatManager.get().markFallbackActive(20_000L);
            }
            return directFallback;
        }
        return Storage.getGatewayUrl(context);
    }

    public static String recoverAfterTransportFailure(Context context, String failedUrl) {
        if (context == null) return null;
        String directFallback = Storage.getDirectFallbackUrl(context);
        boolean failedLoopback = false;
        if (failedUrl != null && !failedUrl.isEmpty()) {
            try {
                URI u = URI.create(failedUrl.trim());
                failedLoopback = isLoopbackHost(u.getHost());
            } catch (Throwable ignored) {}
        }
        if (failedLoopback && directFallback != null && !directFallback.isEmpty()) {
            TailcatManager.get().markFallbackActive(20_000L);
            return directFallback;
        }
        boolean tailcatConfigured = Storage.isTailcatEnabled(context)
                && Storage.getTailcatLink(context) != null
                && !Storage.getTailcatLink(context).trim().isEmpty();
        if (!failedLoopback && (TailcatManager.shouldUseTailcatRoute(
                Storage.isTailcatEnabled(context),
                Storage.isPreferTailcat(context),
                directFallback) || tailcatConfigured)) {
            TailcatManager.get().clearFallback();
            if (!Storage.isPreferTailcat(context) && directFallback != null && !directFallback.isEmpty()) {
                TailcatManager.get().markDirectFallbackUnhealthy(20_000L);
            }
            try {
                String tcUrl = TailcatManager.get().resolveServerUrl(context);
                if (tcUrl != null && !tcUrl.isEmpty()) {
                    return tcUrl;
                }
            } catch (RuntimeException ignored) {
                TailcatManager.get().clearDirectFallbackUnhealthy();
                TailcatManager.get().markFallbackActive(20_000L);
            }
        }
        return (directFallback != null && !directFallback.isEmpty()) ? directFallback : Storage.getGatewayUrl(context);
    }

    public static boolean isLoopbackHost(String host) {
        String h = normalizeHost(host);
        return "127.0.0.1".equals(h) || "localhost".equals(h) || "::1".equals(h) || "[::1]".equals(h);
    }

    private static String unwrapHost(String host) {
        String h = normalizeHost(host);
        if (h.startsWith("[") && h.endsWith("]") && h.length() >= 2) {
            return h.substring(1, h.length() - 1);
        }
        return h;
    }

    private static String stripTrailingSlashes(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        int end = s.length();
        while (end > 0 && s.charAt(end - 1) == '/') {
            end--;
        }
        return s.substring(0, end);
    }

    private static boolean isPrivateOrLoopbackIpv4(int a, int b) {
        if (a == 0 || a == 10 || a == 127) return true;
        if (a == 169 && b == 254) return true;
        if (a == 172 && b >= 16 && b <= 31) return true;
        if (a == 192 && b == 168) return true;
        if (a == 100 && b >= 64 && b <= 127) return true;
        return false;
    }

    private static int[] parseIpv4Octets(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        String[] parts = raw.split("\\.", -1);
        if (parts.length != 4) return null;
        int[] out = new int[4];
        for (int i = 0; i < 4; i++) {
            String p = parts[i];
            if (p.isEmpty() || p.length() > 3) return null;
            int val = 0;
            for (int j = 0; j < p.length(); j++) {
                char c = p.charAt(j);
                if (c < '0' || c > '9') return null;
                val = val * 10 + (c - '0');
            }
            if (val > 255) return null;
            out[i] = val;
        }
        return out;
    }

    private static boolean isHexSegment(String s) {
        if (s == null || s.isEmpty() || s.length() > 4) return false;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            boolean ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!ok) return false;
        }
        return true;
    }

    /**
     * Classifies loopback, RFC1918, CGNAT (100.64/10), link-local, IPv6 ULA/link-local,
     * internal DNS suffixes, and single-label Docker/service hostnames.
     */
    public static boolean isPrivateOrLoopbackHost(String host) {
        String h = unwrapHost(host);
        if (h.isEmpty()) return false;
        if ("localhost".equals(h)
                || h.endsWith(".localhost")
                || "::1".equals(h)
                || "0.0.0.0".equals(h)
                || "::".equals(h)
                || h.endsWith(".local")
                || h.endsWith(".internal")
                || h.endsWith(".lan")) {
            return true;
        }
        int[] ipv4 = parseIpv4Octets(h);
        if (ipv4 != null) {
            return isPrivateOrLoopbackIpv4(ipv4[0], ipv4[1]);
        }
        if (h.startsWith("::ffff:")) {
            String tail = h.substring("::ffff:".length());
            int[] mappedV4 = parseIpv4Octets(tail);
            if (mappedV4 != null) {
                return isPrivateOrLoopbackIpv4(mappedV4[0], mappedV4[1]);
            }
            String[] hexParts = tail.split(":", -1);
            if (hexParts.length == 2 && isHexSegment(hexParts[0]) && isHexSegment(hexParts[1])) {
                int hi = Integer.parseInt(hexParts[0], 16);
                return isPrivateOrLoopbackIpv4((hi >> 8) & 0xff, hi & 0xff);
            }
        }
        if (h.contains(":")) {
            if (h.matches("^f[cd][0-9a-f]{0,2}:.*")) return true;
            if (h.matches("^fe[89ab][0-9a-f]?:.*")) return true;
            return false;
        }
        // Single-label internal hostnames (e.g. Docker service name `http://rokbot:18990`).
        return !h.contains(".");
    }

    /**
     * Prevents a Host-reported `gatewayUrl` from replacing a reachable public FRP/reverse-proxy
     * URL with a loopback/private/Docker address or downgrading HTTPS to HTTP.
     */
    public static String resolveCanonicalGatewayUrl(String enteredUrl, String reportedGatewayUrl) {
        String entered = stripTrailingSlashes(enteredUrl);
        String reported = stripTrailingSlashes(reportedGatewayUrl);
        if (reported.isEmpty()) return entered;
        if (entered.isEmpty()) return reported;
        try {
            URI repUri = URI.create(reported);
            String repScheme = repUri.getScheme();
            String repHost = repUri.getHost();
            if (repHost == null || repHost.isEmpty()
                    || (!"http".equalsIgnoreCase(repScheme) && !"https".equalsIgnoreCase(repScheme))) {
                return entered;
            }
            URI entUri = URI.create(entered);
            String entScheme = entUri.getScheme();
            String entHost = entUri.getHost();
            if (entHost == null || entHost.isEmpty()
                    || (!"http".equalsIgnoreCase(entScheme) && !"https".equalsIgnoreCase(entScheme))) {
                return reported;
            }
            boolean repLoopback = isLoopbackHost(repHost);
            boolean entLoopback = isLoopbackHost(entHost);
            boolean repPrivate = isPrivateOrLoopbackHost(repHost);
            boolean entPrivate = isPrivateOrLoopbackHost(entHost);
            boolean sameHost = unwrapHost(repHost).equals(unwrapHost(entHost));
            boolean downgradesHttps = "https".equalsIgnoreCase(entScheme) && "http".equalsIgnoreCase(repScheme);

            if (repLoopback && !entLoopback) return entered;
            if (repPrivate && !entPrivate) return entered;
            if (repPrivate && !entLoopback && !sameHost) return entered;
            if (downgradesHttps) return entered;
            return reported;
        } catch (Throwable ignored) {
            return entered;
        }
    }

    public static String resolveDirectServerOriginIfCandidate(Context context, String reqHost) {
        if (context == null || reqHost == null || reqHost.isEmpty()) return null;
        if (Storage.isTailcatEnabled(context)) {
            if (!isLoopbackHost(reqHost)) {
                return null;
            }
            try {
                return TailcatManager.get().resolveServerUrl(context);
            } catch (RuntimeException ignored) {
                return null;
            }
        }
        return Storage.getGatewayUrl(context);
    }

    public static int effectivePort(URI uri) {
        if (uri == null) return -1;
        int port = uri.getPort();
        if (port > 0) return port;
        String scheme = uri.getScheme();
        if ("https".equalsIgnoreCase(scheme) || "wss".equalsIgnoreCase(scheme)) return 443;
        if ("http".equalsIgnoreCase(scheme) || "ws".equalsIgnoreCase(scheme)) return 80;
        return -1;
    }

    private static String stripQueryAndFragment(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        int q = s.indexOf('?');
        if (q >= 0) s = s.substring(0, q);
        int h = s.indexOf('#');
        if (h >= 0) s = s.substring(0, h);
        return s;
    }

    public static boolean matchesServerOrigin(String requestUrl, String serverUrl) {
        if (requestUrl == null || requestUrl.isEmpty() || serverUrl == null || serverUrl.isEmpty()) {
            return false;
        }
        try {
            URI req = URI.create(stripQueryAndFragment(requestUrl));
            URI srv = URI.create(stripQueryAndFragment(serverUrl));
            String rScheme = req.getScheme();
            String sScheme = srv.getScheme();
            String rHost = normalizeHost(req.getHost());
            String sHost = normalizeHost(srv.getHost());
            if (rScheme == null || sScheme == null || !rScheme.equalsIgnoreCase(sScheme)) {
                return false;
            }
            if (rHost.isEmpty() || sHost.isEmpty() || !rHost.equals(sHost)) {
                return false;
            }
            int rPort = effectivePort(req);
            int sPort = effectivePort(srv);
            return rPort > 0 && rPort == sPort;
        } catch (Throwable ignored) {
            return false;
        }
    }

    interface PortPredicate {
        boolean test(int port);
    }

    public static String rewriteStaleTailcatLoopbackUrl(Context context, String requestUrl, String serverOriginUrl) {
        if (context == null || !Storage.isTailcatEnabled(context)) {
            return null;
        }
        return rewriteStaleLoopbackUrlWithKnownPorts(requestUrl, serverOriginUrl,
                TailcatManager.get()::isKnownTailcatPort);
    }

    static String rewriteStaleLoopbackUrlWithKnownPorts(String requestUrl, String serverOriginUrl, PortPredicate isKnownPort) {
        if (requestUrl == null || requestUrl.isEmpty()
                || serverOriginUrl == null || serverOriginUrl.isEmpty()
                || isKnownPort == null) {
            return null;
        }
        try {
            String trimmedReq = requestUrl.trim();
            URI req = URI.create(stripQueryAndFragment(trimmedReq));
            URI srv = URI.create(stripQueryAndFragment(serverOriginUrl));
            String rScheme = req.getScheme();
            String sScheme = srv.getScheme();
            String rHost = normalizeHost(req.getHost());
            String sHost = normalizeHost(srv.getHost());
            if (rScheme == null || sScheme == null || !isLoopbackHost(rHost) || !isLoopbackHost(sHost)) {
                return null;
            }
            String rSchemeLower = rScheme.toLowerCase(Locale.US);
            boolean isWs = "ws".equals(rSchemeLower) || "wss".equals(rSchemeLower);
            boolean isHttp = "http".equals(rSchemeLower) || "https".equals(rSchemeLower);
            if (!isWs && !isHttp) {
                return null;
            }
            int rPort = effectivePort(req);
            int sPort = effectivePort(srv);
            if (rPort <= 0 || sPort <= 0 || rPort == sPort) {
                return null;
            }
            if (!isKnownPort.test(rPort)) {
                return null;
            }
            int schemeEnd = trimmedReq.indexOf("://");
            if (schemeEnd < 0) return null;
            int authStart = schemeEnd + 3;
            int suffixStart = trimmedReq.length();
            for (int i = authStart; i < trimmedReq.length(); i++) {
                char c = trimmedReq.charAt(i);
                if (c == '/' || c == '?' || c == '#') {
                    suffixStart = i;
                    break;
                }
            }
            String suffix = trimmedReq.substring(suffixStart);
            String targetScheme = isWs
                    ? ("https".equalsIgnoreCase(sScheme) ? "wss" : "ws")
                    : sScheme.toLowerCase(Locale.US);
            return targetScheme + "://" + sHost + ":" + sPort + suffix;
        } catch (Throwable ignored) {
            return null;
        }
    }

    public static String resolveAudioProcessingMode() {
        boolean aecAvail = false;
        try {
            aecAvail = AcousticEchoCanceler.isAvailable();
        } catch (Throwable ignored) {}
        return aecAvail ? "native-aec3-buffered-v1" : "legacy";
    }

    public static void rewriteVoiceCredentialUrls(Context context, JSONObject cred) {
        if (cred == null) return;
        try {
            for (String key : new String[]{"websocketUrl", "wsUrl", "url"}) {
                String wsVal = cred.optString(key, "");
                if (!wsVal.isEmpty()) {
                    cred.put(key, HostApiClient.rewriteVoiceWebsocketUrl(context, wsVal));
                }
            }
        } catch (Throwable ignored) {}
    }

    public static void attachVoicePreference(Context context, JSONObject payload) {
        if (context == null || payload == null) return;
        String agentId = payload.optString("agentId", "").trim();
        JSONObject pref = Storage.getVoicePreferenceObject(context, agentId);
        if (pref != null) {
            try {
                payload.put("voice", pref);
            } catch (Throwable ignored) {}
        }
    }

    public static String normalizeHost(String host) {
        if (host == null) return "";
        String h = host.trim().toLowerCase(Locale.US);
        while (h.endsWith(".")) {
            h = h.substring(0, h.length() - 1);
        }
        return h;
    }
}
