package dev.rokbot.nativeapp;

import java.io.UnsupportedEncodingException;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure URL parsing, path allowlist validation, and localization helpers for RokBot desktop
 * plugins and the in-app coding workbench (`/plugin-ui/coding-agents/`).
 *
 * Kept free of Android framework dependencies so JVM unit tests exercise the exact runtime logic.
 */
public final class PluginModel {
    static final String CODING_AGENTS_ID = "coding-agents";
    static final String CUA_ID = "cua";

    private static final Pattern PLUGIN_ID_RE = Pattern.compile("^[a-z0-9][a-z0-9_-]{0,63}$");
    private static final Pattern MACHINE_ID_RE = Pattern.compile("^[^\\s/\\\\]{1,160}$");
    private static final Pattern SESSION_ID_RE = Pattern.compile("^[A-Za-z0-9._:-]{1,160}$");
    private static final Pattern PLUGIN_UI_PATH_RE = Pattern.compile(
            "^/plugin-ui/([a-z0-9][a-z0-9_-]{0,63})(?:/(.*))?$",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern PLUGIN_COMMAND_PATH_RE = Pattern.compile(
            "^/local/plugins/([^/]+)/([^/]+)/command$"
    );
    private static final Pattern PLUGIN_UI_ASSET_PATH_RE = Pattern.compile(
            "^/plugin-ui/([a-z0-9][a-z0-9_-]{0,63})(?:/([A-Za-z0-9._/-]*))?$"
    );
    private static final Set<String> ALLOWED_UI_EXTS = new HashSet<>(Arrays.asList(
            "html", "htm", "js", "mjs", "css", "json", "svg", "png", "jpg", "jpeg", "webp"
    ));

    static final class PluginLink {
        final String pluginId;
        final String sessionId;
        final String machineId;

        PluginLink(String pluginId, String sessionId, String machineId) {
            this.pluginId = pluginId;
            this.sessionId = sessionId;
            this.machineId = machineId;
        }
    }

    private PluginModel() {}

    static boolean isValidPluginId(String id) {
        return id != null && PLUGIN_ID_RE.matcher(id).matches();
    }

    static boolean isValidMachineId(String id) {
        return id != null && MACHINE_ID_RE.matcher(id).matches();
    }

    static boolean isValidSessionId(String id) {
        return id != null && SESSION_ID_RE.matcher(id).matches();
    }

    static String normalizePluginId(String raw) {
        if (raw == null) return "";
        String lower = raw.trim().toLowerCase(Locale.ROOT);
        return isValidPluginId(lower) ? lower : "";
    }

    static String sanitizeMachineId(String raw) {
        if (raw == null) return "";
        String trimmed = raw.trim();
        return isValidMachineId(trimmed) ? trimmed : "";
    }

    static String sanitizeSessionId(String raw) {
        if (raw == null) return "";
        String trimmed = raw.trim();
        return isValidSessionId(trimmed) ? trimmed : "";
    }

    /** Parses a chat/external `/plugin-ui/<pluginId>/...` or `rokbot-local://plugin-ui/...` link. */
    static PluginLink parseUiLink(String rawUrl) {
        if (rawUrl == null || rawUrl.length() > 2048) return null;
        String trimmed = rawUrl.trim();
        if (trimmed.isEmpty()) return null;
        URI uri;
        try {
            uri = URI.create(trimmed);
        } catch (Exception e) {
            return null;
        }
        String scheme = uri.getScheme();
        if (scheme == null) return null;
        String lowScheme = scheme.toLowerCase(Locale.US);
        String pluginId = null;

        if ("rokbot-local".equals(lowScheme) || "rokbot-local".equals(lowScheme)) {
            String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.US);
            if (!"plugin-ui".equals(host)) return null;
            String rawPath = uri.getRawPath() == null ? "" : uri.getRawPath();
            String clean = rawPath.startsWith("/") ? rawPath.substring(1) : rawPath;
            int slash = clean.indexOf('/');
            if (slash >= 0) clean = clean.substring(0, slash);
            pluginId = normalizePluginId(clean);
            if (pluginId.isEmpty()) return null;
        } else {
            if (!"http".equals(lowScheme) && !"https".equals(lowScheme)) {
                return null;
            }
            if (uri.getRawUserInfo() != null || uri.getHost() == null || uri.getHost().isEmpty()) {
                return null;
            }
            String path = uri.getRawPath();
            if (path == null) return null;
            Matcher pathMatch = PLUGIN_UI_PATH_RE.matcher(path);
            if (!pathMatch.matches()) return null;
            pluginId = pathMatch.group(1).toLowerCase(Locale.ROOT);
        }

        String rawQuery = uri.getRawQuery();
        String sessionId = "";
        String machineId = "";
        if (rawQuery != null && !rawQuery.isEmpty()) {
            for (String pair : rawQuery.split("&")) {
                int eq = pair.indexOf('=');
                String k = eq >= 0 ? pair.substring(0, eq) : pair;
                String v = eq >= 0 ? pair.substring(eq + 1) : "";
                String decoded = urlDecode(v);
                if (("session".equals(k) || "sessionId".equals(k)) && sessionId.isEmpty()) {
                    sessionId = sanitizeSessionId(decoded);
                } else if (("machine".equals(k) || "machineId".equals(k)) && machineId.isEmpty()) {
                    machineId = sanitizeMachineId(decoded);
                }
            }
        }
        return new PluginLink(pluginId, sessionId, machineId);
    }

    private static final Pattern IPV4_HOST_RE = Pattern.compile("^(?:\\d{1,3}\\.){3}\\d{1,3}(?::\\d{1,5})?(?:/.*)?$");
    private static final Pattern DOMAIN_HOST_RE = Pattern.compile("^[a-z0-9-]+(?:\\.[a-z0-9-]+)+(?::\\d{1,5})?(?:/.*)?$");

    private static boolean hasSentencePunctuation(String s) {
        if (s == null) return false;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '。' || c == '！' || c == '？' || c == '，' || c == '；' || c == '：'
                    || c == ',' || c == '!' || c == '?' || c == ';' || c == ':') {
                return true;
            }
        }
        return false;
    }

    static boolean looksLikeUrlOrHost(String raw) {
        if (raw == null) return false;
        String s = raw.trim();
        if (s.isEmpty() || s.length() > 120 || s.indexOf('\n') >= 0 || s.indexOf('\r') >= 0) return false;
        for (int i = 0; i < s.length(); i++) {
            if (Character.isWhitespace(s.charAt(i))) return false;
        }
        String lower = s.toLowerCase(Locale.US);
        if (lower.startsWith("http://") || lower.startsWith("https://")
                || lower.startsWith("rokbot-local://") || lower.contains("/plugin-ui/")) {
            return true;
        }
        if (hasSentencePunctuation(s)) {
            // Allow host:port only (single colon followed by digits, optional /path)
            if (!(lower.startsWith("localhost:") || IPV4_HOST_RE.matcher(lower).matches() || DOMAIN_HOST_RE.matcher(lower).matches())) {
                return false;
            }
        }
        return "localhost".equals(lower)
                || lower.startsWith("localhost:")
                || IPV4_HOST_RE.matcher(lower).matches()
                || DOMAIN_HOST_RE.matcher(lower).matches();
    }

    /** Returns true when a clickable RN chat link preview card represents a RokBot coding workbench link. */
    static boolean isCodingLinkCardCandidate(String title, String subtitle) {
        String t = title == null ? "" : title.trim();
        String s = subtitle == null ? "" : subtitle.trim();
        if (t.isEmpty() && s.isEmpty()) return false;
        String tLower = t.toLowerCase(Locale.US);
        String sLower = s.toLowerCase(Locale.US);
        if (tLower.contains("/plugin-ui/coding-agents") || sLower.contains("/plugin-ui/coding-agents")
                || tLower.contains("coding-workbench") || sLower.contains("coding-workbench")) {
            return true;
        }
        if (t.isEmpty() || t.length() > 48 || t.indexOf('\n') >= 0 || hasSentencePunctuation(t)) {
            return false;
        }
        boolean explicitLabel = "打开编码工作台".equals(t)
                || "编码工作台".equals(t)
                || "打开工作台".equals(t)
                || "本地编码代理".equals(t)
                || "open coding workbench".equals(tLower)
                || "coding workbench".equals(tLower)
                || "coding agents workbench".equals(tLower)
                || "orca workbench".equals(tLower)
                || "open orca workbench".equals(tLower);
        if (!explicitLabel) return false;
        if (s.isEmpty() || s.equalsIgnoreCase(t)) return false;
        return looksLikeUrlOrHost(s);
    }

    /** Strict allowlist for PluginWorkbenchActivity's embedded loopback proxy. */
    static boolean isAllowedProxyPath(String rawPath, String method) {
        if (rawPath == null || rawPath.isEmpty() || !rawPath.startsWith("/") || rawPath.startsWith("//")) {
            return false;
        }
        if (rawPath.indexOf('\\') >= 0 || rawPath.indexOf('\r') >= 0 || rawPath.indexOf('\n') >= 0) {
            return false;
        }
        for (String seg : rawPath.split("/", -1)) {
            if (".".equals(seg) || "..".equals(seg)) return false;
        }
        String m = method == null ? "" : method.toUpperCase(Locale.US);
        if ("GET".equals(m) || "HEAD".equals(m)) {
            if ("/local/plugins".equals(rawPath)
                    || "/local/plugins/events".equals(rawPath)
                    || "/local/plugins/marketplace".equals(rawPath)) {
                return true;
            }
            Matcher ui = PLUGIN_UI_ASSET_PATH_RE.matcher(rawPath);
            if (ui.matches()) {
                String rest = ui.group(2);
                if (rest == null || rest.isEmpty()) return true;
                int dot = rest.lastIndexOf('.');
                if (dot <= 0 || dot >= rest.length() - 1) return false;
                String ext = rest.substring(dot + 1).toLowerCase(Locale.US);
                return ALLOWED_UI_EXTS.contains(ext);
            }
            return false;
        }
        if ("POST".equals(m)) {
            Matcher cmd = PLUGIN_COMMAND_PATH_RE.matcher(rawPath);
            if (!cmd.matches()) return false;
            String machineId = urlDecode(cmd.group(1));
            String pluginId = urlDecode(cmd.group(2));
            return isValidMachineId(machineId) && isValidPluginId(pluginId);
        }
        return false;
    }

    /** Builds the relative URL passed to the loopback auth gate when opening the workbench. */
    static String buildWorkbenchPath(String pluginId, String sessionId, String machineId,
                                     boolean dark, boolean chinese) {
        return buildWorkbenchPath(pluginId, sessionId, machineId, dark, chinese, false);
    }

    static String buildWorkbenchPath(String pluginId, String sessionId, String machineId,
                                     boolean dark, boolean chinese, boolean embedAndroid) {
        String id = normalizePluginId(pluginId);
        if (id.isEmpty()) id = CODING_AGENTS_ID;
        StringBuilder sb = new StringBuilder();
        sb.append("/plugin-ui/").append(id).append("/?theme=").append(dark ? "dark" : "light")
                .append("&lang=").append(chinese ? "zh" : "en");
        if (embedAndroid) {
            sb.append("&embed=android");
        }
        String cleanSession = sanitizeSessionId(sessionId);
        if (!cleanSession.isEmpty()) {
            sb.append("&session=").append(urlEncode(cleanSession));
        }
        String cleanMachine = sanitizeMachineId(machineId);
        if (!cleanMachine.isEmpty()) {
            sb.append("&machine=").append(urlEncode(cleanMachine));
        }
        return sb.toString();
    }

    static String displayName(String pluginId, String rawName, boolean chinese) {
        String cleanId = pluginId == null ? "" : pluginId.trim().toLowerCase(Locale.ROOT);
        if (CODING_AGENTS_ID.equals(cleanId)) {
            return chinese ? "本地编码代理" : "Coding Agents";
        }
        if (CUA_ID.equals(cleanId)) {
            return chinese ? "CUA 图形驱动" : "CUA GUI Driver";
        }
        if (rawName != null && !rawName.trim().isEmpty()) {
            return rawName.trim();
        }
        return pluginId != null ? pluginId : "";
    }

    static String urlEncode(String value) {
        try {
            return URLEncoder.encode(value == null ? "" : value, StandardCharsets.UTF_8.name());
        } catch (UnsupportedEncodingException e) {
            throw new IllegalStateException(e);
        }
    }

    static String urlDecode(String value) {
        if (value == null) return "";
        try {
            return URLDecoder.decode(value, StandardCharsets.UTF_8.name());
        } catch (IllegalArgumentException | UnsupportedEncodingException e) {
            return "";
        }
    }

    public static String stripTicketQueryParam(String rawUrl) {
        if (rawUrl == null) return "";
        String trimmed = rawUrl.trim();
        if (trimmed.isEmpty()) return trimmed;
        int hashIdx = trimmed.indexOf('#');
        String fragment = hashIdx >= 0 ? trimmed.substring(hashIdx) : "";
        String withoutHash = hashIdx >= 0 ? trimmed.substring(0, hashIdx) : trimmed;
        int queryIdx = withoutHash.indexOf('?');
        if (queryIdx < 0) return trimmed;
        String basePart = withoutHash.substring(0, queryIdx);
        String rawQuery = withoutHash.substring(queryIdx + 1);
        if (rawQuery.isEmpty()) return trimmed;

        String[] pairs = rawQuery.split("&", -1);
        List<String> kept = new ArrayList<>();
        for (String pair : pairs) {
            if (pair.isEmpty()) continue;
            int eqIdx = pair.indexOf('=');
            String rawKey = eqIdx >= 0 ? pair.substring(0, eqIdx) : pair;
            String decodedKey;
            try {
                decodedKey = URLDecoder.decode(rawKey, StandardCharsets.UTF_8.name());
            } catch (Throwable ignored) {
                decodedKey = rawKey;
            }
            if (!"ticket".equalsIgnoreCase(decodedKey)) {
                kept.add(pair);
            }
        }
        if (kept.isEmpty()) {
            return basePart + fragment;
        }
        return basePart + "?" + String.join("&", kept) + fragment;
    }
}
