package dev.rokbot.nativeapp;

import dev.rokbot.app.ui.chat.FilePreviewSheetKt;

import java.net.URI;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Canvas links and labels shared by CanvasActivity, the Library "画布" section and the link router.
 *
 * A RokBot canvas link is the Host's in-app link `http(s)://<host>/canvas/app/<id>`. It opens
 * in CanvasActivity with this device's credential. The public link `/canvas/<token>` exists only
 * while the user shares the canvas and stays an ordinary web link.
 */
final class CanvasModel {
    private CanvasModel() {}

    static final ZoneId BEIJING = ZoneId.of("Asia/Shanghai");
    private static final Pattern ID = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$");
    private static final Pattern APP_PATH = Pattern.compile("^/canvas/app/([A-Za-z0-9][A-Za-z0-9_-]{5,63})/?$");
    private static final Pattern PUBLIC_PATH = Pattern.compile("^/canvas/[A-Za-z0-9_-]{43}/?$");
    private static final Pattern SCRIPT_NONCE = Pattern.compile("<script\\s+nonce=\"([A-Za-z0-9+/=]{8,64})\">");
    private static final Pattern HEAD_OPEN = Pattern.compile("<head(?:\\s[^>]*)?>", Pattern.CASE_INSENSITIVE);

    static boolean isCanvasId(String value) {
        return value != null && !value.contains("..") && ID.matcher(value).matches();
    }

    /** The canvas id of an in-app canvas link on any Host address or custom scheme, or null. */
    static String appLinkId(String url) {
        if (url == null || url.length() > 2048) return null;
        try {
            String trimmed = url.trim();
            if (trimmed.regionMatches(true, 0, "canvas://", 0, "canvas://".length())) {
                String id = trimmed.substring("canvas://".length()).split("[/?#]", 2)[0];
                return isCanvasId(id) ? id.toLowerCase(Locale.ROOT) : null;
            }
            if (trimmed.startsWith("/canvas/app/")) {
                Matcher rel = APP_PATH.matcher(trimmed.split("[?#]", 2)[0]);
                return rel.matches() ? rel.group(1).toLowerCase(Locale.ROOT) : null;
            }
            URI uri = new URI(trimmed);
            String scheme = uri.getScheme();
            if (scheme == null) return null;
            if (scheme.equalsIgnoreCase("rokbot")) {
                String full = (uri.getAuthority() == null ? "" : uri.getAuthority()) + (uri.getRawPath() == null ? "" : uri.getRawPath());
                Matcher deep = Pattern.compile("^(?:app/v\\d+/)?canvas/([A-Za-z0-9][A-Za-z0-9_-]{5,63})/?$", Pattern.CASE_INSENSITIVE).matcher(full);
                return deep.matches() ? deep.group(1).toLowerCase(Locale.ROOT) : null;
            }
            if (!(scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))) return null;
            if (uri.getRawUserInfo() != null || uri.getHost() == null) return null;
            String path = uri.getRawPath();
            if (path == null) return null;
            Matcher m = APP_PATH.matcher(path);
            return m.matches() ? m.group(1).toLowerCase(Locale.ROOT) : null;
        } catch (Exception e) {
            return null;
        }
    }

    /** Whether `url` is a public canvas link (`/canvas/<token>`), the only canvas link that may leave the app. */
    static boolean isPublicLink(String url) {
        try {
            URI uri = new URI(url);
            String scheme = uri.getScheme();
            return scheme != null && (scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))
                    && uri.getRawUserInfo() == null && uri.getRawPath() != null && PUBLIC_PATH.matcher(uri.getRawPath()).matches();
        } catch (Exception e) {
            return false;
        }
    }

    /** Short update time in Beijing time: 今天 14:05, 11月26日 09:30, 2025年3月2日. */
    static String shortTime(long ms, long nowMs, boolean chinese) {
        if (ms <= 0) return "";
        ZonedDateTime at = Instant.ofEpochMilli(ms).atZone(BEIJING);
        ZonedDateTime now = Instant.ofEpochMilli(nowMs).atZone(BEIJING);
        String time = String.format(Locale.ROOT, "%02d:%02d", at.getHour(), at.getMinute());
        if (at.toLocalDate().equals(now.toLocalDate())) return chinese ? "今天 " + time : "Today " + time;
        if (at.getYear() == now.getYear()) {
            return chinese ? at.getMonthValue() + "月" + at.getDayOfMonth() + "日 " + time
                    : at.getMonthValue() + "/" + at.getDayOfMonth() + " " + time;
        }
        return chinese ? at.getYear() + "年" + at.getMonthValue() + "月" + at.getDayOfMonth() + "日"
                : at.getYear() + "/" + at.getMonthValue() + "/" + at.getDayOfMonth();
    }

    static String visibilityLabel(String visibility, boolean chinese) {
        boolean pub = "public".equals(visibility);
        return chinese ? (pub ? "公开" : "私有") : (pub ? "Public" : "Private");
    }

    /**
     * The Host's frame page for a WebView without the response headers: its sandbox CSP becomes a
     * meta CSP (scripts by nonce, no network, no forms, no frames). The WebView itself also blocks
     * network loads, so the canvas stays offline as it is in the desktop frame.
     */
    static String withMetaCsp(String html) {
        if (html == null) return "";
        String sanitized = FilePreviewSheetKt.stripUnsafeHtmlHeadTags(html);
        Matcher nonce = SCRIPT_NONCE.matcher(sanitized);
        String scripts = nonce.find() ? "'nonce-" + nonce.group(1) + "'" : "'none'";
        String csp = "default-src 'none'; script-src " + scripts + "; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; "
                + "font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'";
        String meta = "<meta http-equiv=\"Content-Security-Policy\" content=\"" + csp + "\">";
        Matcher head = HEAD_OPEN.matcher(sanitized);
        if (head.find()) {
            int insertAt = head.end();
            return sanitized.substring(0, insertAt) + meta + sanitized.substring(insertAt);
        }
        return meta + sanitized;
    }
}
