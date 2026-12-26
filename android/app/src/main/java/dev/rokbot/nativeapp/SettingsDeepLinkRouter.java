package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.util.Log;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * Routes RokBot settings deep links (`rokbot://settings/<anchor>`, `rokbot-local://settings/<anchor>`)
 * to the corresponding native RokBot Activity.
 *
 * Compose-handled settings (appearance, theme, language, timezone, notification-sound,
 * haptics, auto-review, avatar-style, connectors, connection, account, input-suggestions,
 * suggestions) return {@code null} from {@link #resolveTargetActivity(String)} when owned by Compose.
 */
final class SettingsDeepLinkRouter {
    private static final String TAG = "RokBotSettingsDeepLink";

    private SettingsDeepLinkRouter() {}

    static String parseAnchor(Uri uri) {
        return uri == null ? null : parseAnchor(uri.toString());
    }

    static String parseAnchor(String rawUrl) {
        if (rawUrl == null) return null;
        String trimmed = rawUrl.trim();
        if (trimmed.isEmpty()) return null;
        URI uri;
        try {
            uri = URI.create(trimmed);
        } catch (Throwable ignored) {
            return null;
        }
        String scheme = uri.getScheme();
        if (scheme == null) return null;
        String lowScheme = scheme.toLowerCase(Locale.US);
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.US);
        String path = uri.getPath() == null ? "" : uri.getPath();

        if ("rokbot".equals(lowScheme) || "rokbot-local".equals(lowScheme)) {
            if ("app".equals(host) && "/v1/settings".equals(path)) {
                return extractQueryParam(uri.getRawQuery(), "id");
            }
            if (!"settings".equals(host)) return null;
            String clean = path.startsWith("/") ? path.substring(1) : path;
            int slash = clean.indexOf('/');
            if (slash >= 0) clean = clean.substring(0, slash);
            String normalized = normalizeAnchor(clean);
            return normalized.isEmpty() ? null : normalized;
        }
        return null;
    }

    private static String extractQueryParam(String rawQuery, String key) {
        if (rawQuery == null || rawQuery.isEmpty()) return null;
        for (String pair : rawQuery.split("&")) {
            int eq = pair.indexOf('=');
            String k = eq >= 0 ? pair.substring(0, eq) : pair;
            if (!key.equals(k)) continue;
            String rawVal = eq >= 0 ? pair.substring(eq + 1) : "";
            try {
                String decoded = URLDecoder.decode(rawVal, StandardCharsets.UTF_8.name());
                String normalized = normalizeAnchor(decoded);
                return normalized.isEmpty() ? null : normalized;
            } catch (Throwable ignored) {
                String normalized = normalizeAnchor(rawVal);
                return normalized.isEmpty() ? null : normalized;
            }
        }
        return null;
    }

    private static String normalizeAnchor(String raw) {
        return raw == null ? "" : raw.trim().toLowerCase(Locale.US);
    }

    static Class<?> resolveTargetActivity(String anchor) {
        String key = normalizeAnchor(anchor);
        if (key.isEmpty()) return null;
        switch (key) {
            case "usage":
            case "usage-breakdown":
            case "personal-usage":
                return UsageActivity.class;
            case "model":
                return ModelsActivity.class;
            case "proactive-interaction":
                return ProactiveSettingsActivity.class;
            case "tasks":
            case "task-progress":
                return TaskProgressActivity.class;
            case "migrate":
                return MigrateActivity.class;
            case "updates":
            case "update-status":
            case "rokbot-updates":
            case "update-channel":
            case "automatic-updates":
                return UpdateActivity.class;
            case "about":
            case "rokbot-about":
                return AboutActivity.class;
            // Handled directly by Compose MainActivity:
            case "avatar-style":
            case "haptics":
            case "appearance":
            case "theme":
            case "language":
            case "timezone":
            case "notification-sound":
            case "sound":
            case "auto-review":
            case "connectors":
            case "input-suggestions":
            case "suggestions":
            case "notifications":
            case "push":
            case "push-settings":
                return null;
            case "computer":
            case "computers":
            case "remote-desktop":
            case "your-computer":
            case "manage-devices":
            case "computer-use":
            case "bot-computer":
            case "update-computer":
            case "reset-computer":
            case "local-execution":
            case "egress":
            case "cua":
            case "cua-driver":
            case "desktop-control":
                return ComputersActivity.class;
            case "plugins":
            case "coding-agents":
                return PluginsActivity.class;
            case "coding-workbench":
                return PluginWorkbenchActivity.class;
            case "context":
                return BotContextActivity.class;
            case "connection":
                return PairingActivity.class;
            case "account":
                return ProfileActivity.class;
            default:
                return null;
        }
    }

    static boolean tryOpen(Context from, Uri uri) {
        return uri != null && tryOpen(from, uri.toString());
    }

    static boolean tryOpen(Context from, String rawUrl) {
        if (from == null || rawUrl == null) return false;
        String anchor = parseAnchor(rawUrl);
        if (anchor == null) return false;
        Class<?> target = resolveTargetActivity(anchor);
        if (target == null) return false;
        Class<?> dest = (Storage.isPaired(from) || target == AboutActivity.class) ? target : PairingActivity.class;
        Intent intent = new Intent(from, dest);
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (!(from instanceof Activity)) {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        }
        if (dest == PairingActivity.class) {
            intent.putExtra(PairingActivity.EXTRA_FROM_RN_MODAL, true);
        }
        if (dest == BotContextActivity.class) {
            try {
                URI u = URI.create(rawUrl.trim());
                String agentId = extractQueryParam(u.getRawQuery(), "agentId");
                String agentName = extractQueryParam(u.getRawQuery(), "name");
                intent.putExtra(BotContextActivity.EXTRA_AGENT_ID, agentId != null ? agentId : "main");
                if (agentName != null && !agentName.isEmpty()) {
                    intent.putExtra(BotContextActivity.EXTRA_AGENT_NAME, agentName);
                }
            } catch (Throwable ignored) {
                intent.putExtra(BotContextActivity.EXTRA_AGENT_ID, "main");
            }
        }
        try {
            from.startActivity(intent);
            if (from instanceof Activity) {
                UiChrome.applyEnterTransition((Activity) from);
            }
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "Failed to open settings target " + dest.getSimpleName() + " for anchor=" + anchor, t);
            return false;
        }
    }
}
