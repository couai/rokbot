package dev.rokbot.nativeapp;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import dev.rokbot.app.PublicUrlValidator;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * In-app incremental APK updater for RokBot Android.
 * Checks update manifests (paired Host /local/updates/android.json with Bearer auth,
 * direct external URLs, or Host /local/updates/fetch proxy), prefers RBDELTA1 incremental
 * patches matched by installed APK SHA-256, verifies target SHA-256 + signing certificate,
 * and launches PackageInstaller.
 */
public final class UpdateManager {
    private static final String TAG = "RokBotUpdater";
    private static final String EXPECTED_SCHEMA = "rokbot-android-native-update/v1";
    private static final String LEGACY_SCHEMA = "rokbot-android-native-update/v1";
    public static final String DEFAULT_PUBLIC_FEED_URL = "https://updates.rokbot.cosfoc.com/android.json";
    private static final String UPDATER_USER_AGENT = "RokBot-Updater/1.0";
    private static final long MAX_APK_BYTES = 512L * 1024L * 1024L;
    private static final int MAX_REDIRECTS = 5;

    public interface Callback {
        void onStage(String message, int progressPercent);
        void onUpToDate(String currentVersion, String shortSha);
        void onReady(File stagedApk, String versionLabel, boolean usedDelta, long downloadBytes, long fullBytes, String notes);
        void onError(String message);
    }

    public interface CheckCallback {
        void onUpToDate(String currentVersion, String shortSha);
        void onUpdateAvailable(UpdateManifestInfo info);
        void onError(String message);
    }

    public static final class UpdateManifestInfo {
        public final String currentVersionLabel;
        public final long currentVersionCode;
        public final String installedSha256;
        public final String installedCertSha256;
        public final String availableVersionName;
        public final long availableVersionCode;
        public final String versionLabel;
        public final String releaseNotes;
        public final String releaseNotesZh;
        public final String releaseNotesEn;
        public final String releaseNotesByLocaleJson;
        public final String targetSha256;
        public final String fullUrl;
        public final long fullSize;
        public final boolean hasDelta;
        public final String deltaUrl;
        public final String deltaSha256;
        public final long deltaSize;
        public final boolean alreadyStaged;
        public final File stagedFile;
        public final String feedUrl;
        public final String rawManifestJson;

        UpdateManifestInfo(
                String currentVersionLabel,
                long currentVersionCode,
                String installedSha256,
                String installedCertSha256,
                String availableVersionName,
                long availableVersionCode,
                String versionLabel,
                String releaseNotes,
                String targetSha256,
                String fullUrl,
                long fullSize,
                boolean hasDelta,
                String deltaUrl,
                String deltaSha256,
                long deltaSize,
                boolean alreadyStaged,
                File stagedFile,
                String feedUrl,
                String rawManifestJson) {
            this(
                    currentVersionLabel,
                    currentVersionCode,
                    installedSha256,
                    installedCertSha256,
                    availableVersionName,
                    availableVersionCode,
                    versionLabel,
                    releaseNotes,
                    "",
                    "",
                    "",
                    targetSha256,
                    fullUrl,
                    fullSize,
                    hasDelta,
                    deltaUrl,
                    deltaSha256,
                    deltaSize,
                    alreadyStaged,
                    stagedFile,
                    feedUrl,
                    rawManifestJson
            );
        }

        UpdateManifestInfo(
                String currentVersionLabel,
                long currentVersionCode,
                String installedSha256,
                String installedCertSha256,
                String availableVersionName,
                long availableVersionCode,
                String versionLabel,
                String releaseNotes,
                String releaseNotesZh,
                String releaseNotesEn,
                String releaseNotesByLocaleJson,
                String targetSha256,
                String fullUrl,
                long fullSize,
                boolean hasDelta,
                String deltaUrl,
                String deltaSha256,
                long deltaSize,
                boolean alreadyStaged,
                File stagedFile,
                String feedUrl,
                String rawManifestJson) {
            this.currentVersionLabel = currentVersionLabel;
            this.currentVersionCode = currentVersionCode;
            this.installedSha256 = installedSha256;
            this.installedCertSha256 = installedCertSha256;
            this.availableVersionName = availableVersionName;
            this.availableVersionCode = availableVersionCode;
            this.versionLabel = versionLabel;
            this.releaseNotes = releaseNotes;
            this.releaseNotesZh = releaseNotesZh != null ? releaseNotesZh : "";
            this.releaseNotesEn = releaseNotesEn != null ? releaseNotesEn : "";
            this.releaseNotesByLocaleJson = releaseNotesByLocaleJson != null ? releaseNotesByLocaleJson : "";
            this.targetSha256 = targetSha256;
            this.fullUrl = fullUrl;
            this.fullSize = fullSize;
            this.hasDelta = hasDelta;
            this.deltaUrl = deltaUrl;
            this.deltaSha256 = deltaSha256;
            this.deltaSize = deltaSize;
            this.alreadyStaged = alreadyStaged;
            this.stagedFile = stagedFile;
            this.feedUrl = feedUrl;
            this.rawManifestJson = rawManifestJson;
        }

        public String localizedReleaseNotes(Context ctx) {
            return resolveLocalizedReleaseNotes(
                    Localize.getEffectiveLocaleCode(ctx),
                    releaseNotes,
                    releaseNotesZh,
                    releaseNotesEn,
                    releaseNotesByLocaleJson
            );
        }
    }

    public static String resolveLocalizedReleaseNotes(
            String localeCode,
            String releaseNotes,
            String releaseNotesZh,
            String releaseNotesEn,
            String releaseNotesByLocaleJson) {
        java.util.Map<String, String> parsedMap = null;
        if (releaseNotesByLocaleJson != null && !releaseNotesByLocaleJson.trim().isEmpty()) {
            try {
                JSONObject map = new JSONObject(releaseNotesByLocaleJson);
                java.util.Iterator<String> keys = map.keys();
                if (keys != null) {
                    parsedMap = new java.util.HashMap<>();
                    while (keys.hasNext()) {
                        String k = keys.next();
                        if (k == null) continue;
                        String val = map.optString(k, "").trim();
                        if (!val.isEmpty()) parsedMap.put(k, val);
                    }
                }
            } catch (Throwable ignored) {}
        }
        return resolveLocalizedReleaseNotes(localeCode, releaseNotes, releaseNotesZh, releaseNotesEn, parsedMap);
    }

    public static String resolveLocalizedReleaseNotes(
            String localeCode,
            String releaseNotes,
            String releaseNotesZh,
            String releaseNotesEn,
            java.util.Map<String, String> releaseNotesByLocale) {
        String norm = Localize.normalizeLocaleCode(localeCode);
        String lowerNorm = norm.toLowerCase(Locale.US);
        String primary = lowerNorm.contains("-") ? lowerNorm.substring(0, lowerNorm.indexOf('-')) : lowerNorm;
        boolean isZh = primary.equals("zh");

        String mapZh = "";
        String mapEn = "";
        if (releaseNotesByLocale != null && !releaseNotesByLocale.isEmpty()) {
            String exactHit = "";
            String primaryHit = "";
            for (java.util.Map.Entry<String, String> entry : releaseNotesByLocale.entrySet()) {
                String k = entry.getKey();
                String rawVal = entry.getValue();
                if (k == null || rawVal == null) continue;
                String val = rawVal.trim();
                if (val.isEmpty()) continue;
                String nk = k.trim().replace('_', '-').toLowerCase(Locale.US);
                if (nk.equals(lowerNorm)) exactHit = val;
                if (nk.equals(primary)) primaryHit = val;
                if (nk.equals("zh-cn") || nk.equals("zh")) {
                    if (mapZh.isEmpty() || nk.equals("zh-cn")) mapZh = val;
                }
                if (nk.equals("en") && mapEn.isEmpty()) mapEn = val;
            }
            if (!exactHit.isEmpty()) return exactHit;
            if (!primaryHit.isEmpty()) return primaryHit;
            if (isZh && !mapZh.isEmpty() && (releaseNotesZh == null || releaseNotesZh.trim().isEmpty())) {
                return mapZh;
            }
        }

        String zh = (releaseNotesZh != null && !releaseNotesZh.trim().isEmpty()) ? releaseNotesZh.trim() : mapZh;
        String en = (releaseNotesEn != null && !releaseNotesEn.trim().isEmpty()) ? releaseNotesEn.trim() : mapEn;
        String base = releaseNotes != null ? releaseNotes.trim() : "";

        if (isZh) {
            if (!zh.isEmpty()) return zh;
            if (!base.isEmpty()) return base;
            return en;
        }
        if (!en.isEmpty()) return en;
        if (!base.isEmpty()) return base;
        return zh;
    }

    /**
     * Converts Markdown release notes into clean, readable plain text for native
     * {@link android.app.AlertDialog} popups so raw syntax such as `###`, `| :--- |`,
     * `---`, `**`, and backticks never leaks into dialog messages.
     */
    public static String formatReleaseNotesPlainText(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "";
        final int maxLines = 18;
        final int maxChars = 900;
        String[] lines = raw.replace("\r\n", "\n").replace('\r', '\n').trim().split("\n", -1);
        List<String> out = new ArrayList<>();
        boolean prevBlank = true;
        boolean truncated = false;

        for (String rawLine : lines) {
            String trimmed = rawLine.trim();
            if (trimmed.isEmpty()) {
                if (!prevBlank && !out.isEmpty()) {
                    out.add("");
                    prevBlank = true;
                }
                continue;
            }
            if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
                continue;
            }
            if (isPlainTextThematicBreak(trimmed)) {
                continue;
            }
            if (isPlainTextTableSeparator(trimmed)) {
                continue;
            }
            String formatted;
            if (trimmed.contains("|") && !trimmed.startsWith(">")) {
                String t = trimmed;
                if (t.startsWith("|")) t = t.substring(1);
                if (t.endsWith("|")) t = t.substring(0, t.length() - 1);
                String[] cells = t.split("\\|", -1);
                StringBuilder row = new StringBuilder();
                for (String cell : cells) {
                    String c = stripInlineMarkdown(cell.trim());
                    if (c.isEmpty()) continue;
                    if (row.length() > 0) row.append(" · ");
                    row.append(c);
                }
                formatted = row.toString();
            } else if (trimmed.matches("^#{1,6}\\s+.*$")) {
                formatted = stripInlineMarkdown(trimmed.replaceFirst("^#{1,6}\\s+", "").trim());
            } else if (rawLine.matches("^\\s*[-*+]\\s+.*$")) {
                int indent = 0;
                while (indent < rawLine.length() && rawLine.charAt(indent) == ' ') indent++;
                String prefix = indent >= 2 ? "  • " : "• ";
                String body = rawLine.replaceFirst("^\\s*[-*+]\\s+", "").trim();
                formatted = prefix + stripInlineMarkdown(body);
            } else {
                formatted = stripInlineMarkdown(trimmed);
            }
            if (formatted.trim().isEmpty()) {
                continue;
            }
            if (out.size() >= maxLines) {
                truncated = true;
                break;
            }
            out.add(formatted);
            prevBlank = false;
        }

        while (!out.isEmpty() && out.get(out.size() - 1).isEmpty()) {
            out.remove(out.size() - 1);
        }
        String joined = String.join("\n", out).trim();
        if (joined.length() > maxChars) {
            joined = joined.substring(0, maxChars).trim() + "…";
        } else if (truncated && !joined.isEmpty()) {
            joined = joined + "\n…";
        }
        return joined;
    }

    private static boolean isPlainTextThematicBreak(String trimmed) {
        if (trimmed.length() < 3) return false;
        char ch = trimmed.charAt(0);
        if (ch != '-' && ch != '*' && ch != '_') return false;
        int count = 0;
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c == ch) {
                count++;
            } else if (c != ' ' && c != '\t') {
                return false;
            }
        }
        return count >= 3;
    }

    private static boolean isPlainTextTableSeparator(String trimmed) {
        if (!trimmed.contains("|") || !trimmed.contains("-")) return false;
        String t = trimmed;
        if (t.startsWith("|")) t = t.substring(1);
        if (t.endsWith("|")) t = t.substring(0, t.length() - 1);
        String[] cells = t.split("\\|", -1);
        if (cells.length == 0) return false;
        for (String cell : cells) {
            if (!cell.trim().matches("^:?-{3,}:?$")) return false;
        }
        return true;
    }

    private static String stripInlineMarkdown(String text) {
        if (text == null || text.isEmpty()) return "";
        String s = text;
        // [label](url) -> label
        s = s.replaceAll("\\[([^\\]]+)\\]\\([^)]+\\)", "$1");
        // `code` -> code
        s = s.replaceAll("`([^`]+)`", "$1");
        // **bold** / **bold ** -> bold
        s = s.replaceAll("\\*\\*([^*\n]+?)\\s*\\*\\*", "$1");
        // __bold__ -> bold
        s = s.replaceAll("__([^_\n]+?)\\s*__", "$1");
        // ~~strike~~ -> strike
        s = s.replaceAll("~~([^~\n]+?)~~", "$1");
        // Fallback stray ** or `` markers
        s = s.replace("**", "").replace("`", "");
        return s.trim();
    }

    /** Non-2xx answer from the update feed or download endpoint (404 = nothing published yet). */
    public static final class HttpStatusException extends IOException {
        public final int status;

        HttpStatusException(int status, String message) {
            super(message);
            this.status = status;
        }
    }

    private UpdateManager() {}

    /** Android only replaces an installed package with an equal or higher versionCode; we only offer strictly higher ones. */
    public static boolean isNewerVersionCode(long installedVersionCode, long availableVersionCode) {
        return availableVersionCode > 0 && availableVersionCode > installedVersionCode;
    }

    public static String getInstalledVersionName(Context context) {
        try {
            PackageInfo pi = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return pi.versionName != null ? pi.versionName : "";
        } catch (Throwable ignored) {
            return "";
        }
    }

    public static String getCurrentVersionLabel(Context context) {
        try {
            PackageInfo pi = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            long vc = Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
            return (pi.versionName != null ? pi.versionName : "1.0.0") + " (" + vc + ")";
        } catch (Throwable ignored) {
            return "unknown";
        }
    }

    @SuppressWarnings("deprecation")
    public static long getInstalledVersionCode(Context context) {
        try {
            PackageInfo pi = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
        } catch (Throwable ignored) {
            return -1L;
        }
    }

    public static String computeInstalledApkSha256(Context context) {
        try {
            String src = context.getApplicationInfo().sourceDir;
            if (src == null || src.isEmpty()) return "";
            return sha256Hex(new File(src));
        } catch (Throwable ignored) {
            return "";
        }
    }

    private static String readBundledUpdateConfigUrl(Context context) {
        if (context == null) return "";
        try (InputStream is = context.getAssets().open("recipes/update-config.json")) {
            byte[] raw = readAllBytes(is, 64 * 1024);
            JSONObject obj = new JSONObject(new String(raw, StandardCharsets.UTF_8));
            String url = UiChrome.jsonStr(obj, "updateFeedUrl").trim();
            if (url.startsWith("http://") || url.startsWith("https://")) {
                return url;
            }
        } catch (Throwable ignored) {}
        return "";
    }

    private static boolean isLoopbackHttpUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        try {
            URI u = URI.create(rawUrl.trim());
            return GatewayEndpointRouter.isLoopbackHost(u.getHost());
        } catch (Throwable ignored) {
            return false;
        }
    }

    public static boolean isCompatibleManifestPackage(String installedPkg, String manifestPkg) {
        if (installedPkg == null || manifestPkg == null) return false;
        String a = installedPkg.trim();
        String b = manifestPkg.trim();
        return !a.isEmpty() && a.equals(b);
    }

    public static boolean shouldFallbackFromPairedHost(
            boolean isPairedHostFeed,
            String primaryFeedUrl,
            String externalFallbackUrl) {
        if (!isPairedHostFeed) return false;
        if (externalFallbackUrl == null || externalFallbackUrl.trim().isEmpty()) return false;
        String ext = externalFallbackUrl.trim();
        if (!ext.startsWith("http://") && !ext.startsWith("https://")) return false;
        if (primaryFeedUrl == null || primaryFeedUrl.trim().isEmpty()) return true;
        try {
            return !sameOrigin(URI.create(primaryFeedUrl.trim()), URI.create(ext));
        } catch (Throwable ignored) {
            return !primaryFeedUrl.trim().equals(ext);
        }
    }

    private static String resolveExternalFallbackFeedUrl(Context context) {
        if (context == null) return DEFAULT_PUBLIC_FEED_URL;
        String saved = Storage.getUpdateFeedUrl(context);
        if (saved != null) {
            String trimmed = saved.trim();
            if ((trimmed.startsWith("http://") || trimmed.startsWith("https://"))
                    && !isLoopbackHttpUrl(trimmed)
                    && !isPairedHostUrl(context, trimmed)) {
                return trimmed;
            }
        }
        String bundled = readBundledUpdateConfigUrl(context);
        if (!bundled.isEmpty()) return bundled;
        return DEFAULT_PUBLIC_FEED_URL;
    }

    public static String resolveDefaultFeedUrl(Context context) {
        if (context != null && Storage.isPaired(context)) {
            String base = resolvePairedHostBase(context);
            if (!base.isEmpty()) {
                return base + "/local/updates/android.json";
            }
        }
        String external = resolveExternalFallbackFeedUrl(context);
        if (!external.isEmpty()) return external;
        if (context != null) {
            String saved = Storage.getUpdateFeedUrl(context);
            if (saved != null && !saved.trim().isEmpty()) return saved.trim();
        }
        return "";
    }

    public static String resolveEffectiveFeedUrl(Context context, String rawUrl) {
        String trimmed = rawUrl != null ? rawUrl.trim() : "";
        if (trimmed.isEmpty()) {
            return resolveDefaultFeedUrl(context);
        }
        if (trimmed.startsWith("/")) {
            String base = resolvePairedHostBase(context);
            if (!base.isEmpty()) {
                return base + trimmed;
            }
            String fallback = resolveExternalFallbackFeedUrl(context);
            if (!fallback.isEmpty()) {
                return resolveRelativeUrl(fallback, trimmed);
            }
            return trimmed;
        }
        if (context != null && Storage.isPaired(context) && isPairedHostUrl(context, trimmed)) {
            String base = resolvePairedHostBase(context);
            if (!base.isEmpty()) {
                return rewriteUrlToBase(trimmed, base);
            }
        }
        return trimmed;
    }

    private static String resolvePairedHostBase(Context context) {
        if (context == null || !Storage.isPaired(context)) return "";
        String base = null;
        try {
            base = HostApiClient.resolveServer(context);
        } catch (Throwable ignored) {}
        if ((base == null || base.isEmpty()) && !Storage.isTailcatEnabled(context)) {
            base = Storage.getGatewayUrl(context);
        }
        if (base == null) return "";
        base = base.trim();
        if (!base.startsWith("http://") && !base.startsWith("https://")) {
            return "";
        }
        while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
        return base;
    }

    public static void checkManifestAsync(Context context, String feedUrl, CheckCallback cb) {
        final Context appCtx = context.getApplicationContext();
        new Thread(() -> {
            try {
                String effectiveUrl = resolveEffectiveFeedUrl(appCtx, feedUrl);
                ParsedManifest parsed = fetchAndParseManifest(appCtx, effectiveUrl);
                if (parsed.upToDate) {
                    cb.onUpToDate(getCurrentVersionLabel(appCtx), parsed.shortSha);
                } else {
                    cb.onUpdateAvailable(parsed.info);
                }
            } catch (Throwable t) {
                Log.w(TAG, "Manifest check failed", t);
                cb.onError(t.getMessage() != null && !t.getMessage().isEmpty() ? t.getMessage() : t.getClass().getSimpleName());
            }
        }, "RokBotUpdateCheck").start();
    }

    public static void stageFromInfoAsync(Context context, UpdateManifestInfo info, Callback cb) {
        final Context appCtx = context.getApplicationContext();
        new Thread(() -> {
            try {
                if (info == null) {
                    throw new IllegalArgumentException(Localize.t(appCtx, "缺少更新信息", "Missing update metadata"));
                }
                File baseApk = new File(appCtx.getApplicationInfo().sourceDir);
                if (!baseApk.isFile()) {
                    throw new IOException(Localize.t(appCtx, "无法读取当前安装包路径", "Cannot read installed APK"));
                }
                stageUpdateFromInfo(appCtx, baseApk, info, cb);
            } catch (Throwable t) {
                Log.w(TAG, "Update staging failed", t);
                cb.onError(t.getMessage() != null && !t.getMessage().isEmpty() ? t.getMessage() : t.getClass().getSimpleName());
            }
        }, "RokBotUpdateStage").start();
    }

    public static void checkAndStageAsync(Context context, String feedUrl, Callback cb) {
        final Context appCtx = context.getApplicationContext();
        new Thread(() -> {
            try {
                performCheckAndStage(appCtx, feedUrl, cb);
            } catch (Throwable t) {
                Log.w(TAG, "Update failed", t);
                cb.onError(t.getMessage() != null && !t.getMessage().isEmpty() ? t.getMessage() : t.getClass().getSimpleName());
            }
        }, "RokBotUpdater").start();
    }

    private static final class ParsedManifest {
        final boolean upToDate;
        final String shortSha;
        final UpdateManifestInfo info;

        ParsedManifest(boolean upToDate, String shortSha, UpdateManifestInfo info) {
            this.upToDate = upToDate;
            this.shortSha = shortSha;
            this.info = info;
        }
    }

    private static void performCheckAndStage(Context ctx, String rawFeedUrl, Callback cb) throws Exception {
        String feedUrl = resolveEffectiveFeedUrl(ctx, rawFeedUrl);
        if (feedUrl.isEmpty() || (!feedUrl.startsWith("https://") && !feedUrl.startsWith("http://"))) {
            throw new IllegalArgumentException(Localize.t(ctx, "请先填写有效的更新源地址（http/https）", "Enter a valid update feed URL (http/https)"));
        }

        cb.onStage(Localize.t(ctx, "正在计算当前安装包指纹…", "Fingerprinting installed APK…"), 5);
        File baseApk = new File(ctx.getApplicationInfo().sourceDir);
        if (!baseApk.isFile()) {
            throw new IOException(Localize.t(ctx, "无法读取当前安装包路径", "Cannot read installed APK"));
        }

        cb.onStage(Localize.t(ctx, "正在检查更新清单…", "Checking update manifest…"), 12);
        ParsedManifest parsed = fetchAndParseManifest(ctx, feedUrl);
        if (parsed.upToDate) {
            cb.onUpToDate(getCurrentVersionLabel(ctx), parsed.shortSha);
            return;
        }
        stageUpdateFromInfo(ctx, baseApk, parsed.info, cb);
    }

    private static ParsedManifest fetchAndParseManifest(Context ctx, String rawFeedUrl) throws Exception {
        String feedUrl = resolveEffectiveFeedUrl(ctx, rawFeedUrl);
        if (feedUrl.isEmpty() || (!feedUrl.startsWith("https://") && !feedUrl.startsWith("http://"))) {
            throw new IllegalArgumentException(Localize.t(ctx, "请先填写有效的更新源地址（http/https）", "Enter a valid update feed URL (http/https)"));
        }

        try {
            return fetchAndParseSingleManifest(ctx, feedUrl);
        } catch (Exception primaryErr) {
            String fallbackUrl = resolveExternalFallbackFeedUrl(ctx);
            if (shouldFallbackFromPairedHost(isPairedHostUrl(ctx, feedUrl), feedUrl, fallbackUrl)) {
                Log.w(TAG, "Paired Host manifest rejected/unavailable (" + primaryErr.getMessage()
                        + "); falling back to public feed: " + fallbackUrl);
                return fetchAndParseSingleManifest(ctx, fallbackUrl);
            }
            throw primaryErr;
        }
    }

    private static ParsedManifest fetchAndParseSingleManifest(Context ctx, String feedUrl) throws Exception {
        if (feedUrl == null || feedUrl.isEmpty() || (!feedUrl.startsWith("https://") && !feedUrl.startsWith("http://"))) {
            throw new IllegalArgumentException(Localize.t(ctx, "请先填写有效的更新源地址（http/https）", "Enter a valid update feed URL (http/https)"));
        }

        File baseApk = new File(ctx.getApplicationInfo().sourceDir);
        if (!baseApk.isFile()) {
            throw new IOException(Localize.t(ctx, "无法读取当前安装包路径", "Cannot read installed APK"));
        }
        String installedSha = sha256Hex(baseApk);
        long installedVersionCode = getInstalledVersionCode(ctx);
        String installedCert = getInstalledCertSha256(ctx);
        if (installedCert == null || installedCert.isEmpty()) {
            throw new IOException(Localize.t(ctx, "无法读取当前应用签名证书", "Cannot read installed app signing certificate"));
        }

        String sep = feedUrl.contains("?") ? "&" : "?";
        byte[] manifestBytes = fetchBytesWithHostFallback(ctx, feedUrl + sep + "t=" + System.currentTimeMillis(), 2 * 1024 * 1024);
        String rawJson = new String(manifestBytes, StandardCharsets.UTF_8);
        JSONObject manifest = new JSONObject(rawJson);

        if (manifest.optBoolean("disabled", false)) {
            return new ParsedManifest(true, installedSha.substring(0, Math.min(8, installedSha.length())), null);
        }

        String schema = UiChrome.jsonStr(manifest, "schema");
        JSONObject latest = manifest.optJSONObject("latest");
        JSONObject meta = latest != null ? latest : manifest;

        String pkgName = optStringAny(meta, manifest, "packageName");
        String versionName = optStringAny(meta, manifest, "versionName");
        long versionCode = optLongAny(meta, manifest, "versionCode", -1L);
        String buildId = optStringAny(meta, manifest, "buildId");
        String targetSha = optStringAny(meta, manifest, "apkSha256", "sha256").toLowerCase(Locale.US);
        long targetSize = optLongAny(meta, manifest, "apkSize", "size", -1L);
        String certSha = normalizeCertSha(optStringAny(meta, manifest, "certificateSha256"));
        String fullUrl = optStringAny(meta, manifest, "apkUrl", "fullUrl", "url").trim();
        String notesRaw = optStringAny(meta, manifest, "releaseNotes", "notes").trim();
        String notesZh = optStringAny(meta, manifest, "releaseNotesZh").trim();
        String notesEn = optStringAny(meta, manifest, "releaseNotesEn").trim();
        JSONObject byLocaleObj = meta.optJSONObject("releaseNotesByLocale");
        if (byLocaleObj == null) byLocaleObj = manifest.optJSONObject("releaseNotesByLocale");
        String notesByLocaleJson = byLocaleObj != null ? byLocaleObj.toString() : "";
        String notes = resolveLocalizedReleaseNotes(
                Localize.getEffectiveLocaleCode(ctx),
                notesRaw,
                notesZh,
                notesEn,
                notesByLocaleJson
        );

        if ((!EXPECTED_SCHEMA.equals(schema) && !LEGACY_SCHEMA.equals(schema))
                || targetSha.length() != 64 || targetSize <= 0 || targetSize > MAX_APK_BYTES) {
            throw new IOException(Localize.t(ctx, "更新清单格式无效", "Malformed update manifest"));
        }
        if (!isCompatibleManifestPackage(ctx.getPackageName(), pkgName)) {
            throw new IOException(Localize.t(ctx,
                    "包名不匹配：当前为 " + ctx.getPackageName() + "，更新包为 " + pkgName,
                    "Package mismatch: installed " + ctx.getPackageName() + ", update " + pkgName));
        }
        if (!certSha.isEmpty() && !certSha.equalsIgnoreCase(installedCert)) {
            throw new IOException(Localize.t(ctx, "签名证书不匹配，已拒绝更新", "Signing certificate mismatch"));
        }

        String shortSha = installedSha.length() >= 12 ? installedSha.substring(0, 12) : installedSha;
        if (targetSha.equalsIgnoreCase(installedSha)) {
            return new ParsedManifest(true, shortSha, null);
        }
        if (versionCode > 0 && installedVersionCode > 0 && versionCode < installedVersionCode) {
            return new ParsedManifest(true, shortSha, null);
        }

        String versionLabel = versionName;
        if (!buildId.isEmpty()) {
            versionLabel = versionLabel + " · " + buildId;
        } else if (versionCode > 0) {
            versionLabel = versionLabel + " (" + versionCode + ")";
        }

        File updatesDir = new File(ctx.getFilesDir(), "updates");
        if (!updatesDir.exists()) updatesDir.mkdirs();
        File readyApk = new File(updatesDir, "ready-" + targetSha.substring(0, 12) + ".apk");
        boolean alreadyStaged = false;
        if (readyApk.isFile() && readyApk.length() == targetSize && sha256Hex(readyApk).equalsIgnoreCase(targetSha)) {
            try {
                verifyStagedApk(ctx, readyApk, installedCert);
                alreadyStaged = true;
            } catch (Throwable ignored) {
                readyApk.delete();
            }
        }

        JSONArray deltas = meta.optJSONArray("deltas");
        if (deltas == null) deltas = manifest.optJSONArray("deltas");
        String deltaUrl = "";
        String deltaSha = "";
        long deltaSize = -1L;
        JSONObject preferredDelta = selectPreferredDelta(deltas, installedVersionCode, installedSha);
        if (preferredDelta != null) {
            deltaUrl = resolveManifestResourceUrl(ctx, feedUrl, UiChrome.jsonStr(preferredDelta, "url").trim());
            deltaSha = UiChrome.jsonStr(preferredDelta, "sha256").trim().toLowerCase(Locale.US);
            deltaSize = preferredDelta.optLong("size", -1L);
        }

        String resolvedFull = fullUrl.isEmpty() ? "" : resolveManifestResourceUrl(ctx, feedUrl, fullUrl);
        UpdateManifestInfo info = new UpdateManifestInfo(
                getCurrentVersionLabel(ctx),
                installedVersionCode,
                installedSha,
                installedCert,
                versionName,
                versionCode,
                versionLabel,
                notes,
                notesZh,
                notesEn,
                notesByLocaleJson,
                targetSha,
                resolvedFull,
                targetSize,
                !deltaUrl.isEmpty(),
                deltaUrl,
                deltaSha,
                deltaSize,
                alreadyStaged,
                alreadyStaged ? readyApk : null,
                feedUrl,
                rawJson
        );
        return new ParsedManifest(false, shortSha, info);
    }

    public static JSONObject selectPreferredDelta(JSONArray deltas, long installedVersionCode, String installedSha) {
        if (deltas == null) return null;
        JSONObject shaFallback = null;
        for (int i = 0; i < deltas.length(); i++) {
            JSONObject d = deltas.optJSONObject(i);
            if (d == null) continue;
            String format = UiChrome.jsonStr(d, "format").trim();
            if (!format.isEmpty() && !"RBDELTA1".equalsIgnoreCase(format) && !"GBDELTA1".equalsIgnoreCase(format)) {
                continue;
            }
            String dUrl = UiChrome.jsonStr(d, "url").trim();
            String dSha = UiChrome.jsonStr(d, "sha256").trim().toLowerCase(Locale.US);
            long dSize = d.optLong("size", -1L);
            if (dUrl.isEmpty() || dSha.length() != 64 || dSize <= 0) continue;

            long fromCode = d.optLong("fromVersionCode", -1L);
            String fromSha = UiChrome.jsonStr(d, "fromApkSha256",
                    UiChrome.jsonStr(d, "fromSha256", UiChrome.jsonStr(d, "baseSha256"))).trim().toLowerCase(Locale.US);
            if (installedVersionCode > 0 && fromCode > 0) {
                if (fromCode == installedVersionCode
                        && (fromSha.isEmpty() || installedSha == null || fromSha.equalsIgnoreCase(installedSha))) {
                    return d;
                }
                continue;
            }
            if (shaFallback == null && installedSha != null && !installedSha.isEmpty() && fromSha.equalsIgnoreCase(installedSha)) {
                shaFallback = d;
            }
        }
        return shaFallback;
    }

    public static boolean verifyExistingStagedApk(Context ctx, File apkFile, String expectedSha256, long expectedSize) {
        if (ctx == null || apkFile == null || !apkFile.isFile()) return false;
        if (expectedSha256 == null || expectedSha256.length() != 64) return false;
        if (expectedSize > 0 && apkFile.length() != expectedSize) return false;
        try {
            if (!sha256Hex(apkFile).equalsIgnoreCase(expectedSha256)) {
                apkFile.delete();
                return false;
            }
            String installedCert = getInstalledCertSha256(ctx);
            if (installedCert == null || installedCert.isEmpty()) return false;
            verifyStagedApk(ctx, apkFile, installedCert);
            return true;
        } catch (Throwable ignored) {
            apkFile.delete();
            return false;
        }
    }

    private static void stageUpdateFromInfo(Context ctx, File baseApk, UpdateManifestInfo info, Callback cb) throws Exception {
        File updatesDir = new File(ctx.getFilesDir(), "updates");
        if (!updatesDir.exists()) updatesDir.mkdirs();
        String targetPrefix = info.targetSha256.substring(0, 12);
        File readyApk = new File(updatesDir, "ready-" + targetPrefix + ".apk");

        if (readyApk.isFile() && readyApk.length() == info.fullSize && sha256Hex(readyApk).equalsIgnoreCase(info.targetSha256)) {
            verifyStagedApk(ctx, readyApk, info.installedCertSha256);
            cb.onReady(readyApk, info.versionLabel, true, 0L, info.fullSize, info.releaseNotes);
            return;
        }

        File tmpApk = new File(updatesDir, "staging-" + targetPrefix + ".apk.tmp");
        tmpApk.delete();
        String deltaPrefix = info.deltaSha256 != null && info.deltaSha256.length() >= 12
                ? info.deltaSha256.substring(0, 12) : "delta";
        File partDelta = new File(updatesDir, "dl-delta-" + targetPrefix + "-" + deltaPrefix + ".rbdelta.part");
        File partFull = new File(updatesDir, "dl-full-" + targetPrefix + ".apk.part");

        boolean usedDelta = false;
        long downloadedBytes = 0L;

        if (info.hasDelta && !info.deltaUrl.isEmpty()) {
            boolean deltaSucceeded = false;
            try {
                String sizeLabel = formatBytes(info.deltaSize) + " / " + formatBytes(info.fullSize);
                cb.onStage(Localize.t(ctx, "正在下载增量补丁 (" + sizeLabel + ")…", "Downloading delta patch (" + sizeLabel + ")…"), 20);
                downloadToFileWithHostFallback(ctx, info.deltaUrl, info.deltaSize, partDelta, (done, total) -> {
                    int pct = 20 + (int) (total > 0 ? (done * 40L / total) : 0L);
                    cb.onStage(Localize.t(ctx, "正在下载增量补丁 (" + formatBytes(done) + " / " + formatBytes(info.deltaSize) + ")…",
                            "Downloading delta (" + formatBytes(done) + " / " + formatBytes(info.deltaSize) + ")…"), Math.min(60, pct));
                });
                String actualDeltaSha = sha256Hex(partDelta);
                if (!actualDeltaSha.equalsIgnoreCase(info.deltaSha256)) {
                    partDelta.delete();
                    throw new IOException("Delta SHA-256 mismatch");
                }
                cb.onStage(Localize.t(ctx, "正在本地合并增量更新包…", "Applying incremental delta locally…"), 65);
                DeltaPatcher.apply(baseApk, partDelta, tmpApk, (written, total) -> {
                    int pct = 65 + (int) (total > 0 ? (written * 25L / total) : 0L);
                    cb.onStage(Localize.t(ctx, "正在合并增量包 (" + Math.min(100, (int) (written * 100L / Math.max(1L, total))) + "%)…",
                            "Applying delta (" + Math.min(100, (int) (written * 100L / Math.max(1L, total))) + "%)…"), Math.min(90, pct));
                });
                usedDelta = true;
                downloadedBytes = info.deltaSize;
                deltaSucceeded = true;
                partDelta.delete();
            } catch (Throwable deltaErr) {
                Log.w(TAG, "Delta update failed, falling back to full APK if available", deltaErr);
                tmpApk.delete();
                if (!deltaSucceeded && deltaErr instanceof IOException && String.valueOf(deltaErr.getMessage()).contains("mismatch")) {
                    partDelta.delete();
                }
                if (info.fullUrl.isEmpty()) {
                    throw new IOException(Localize.t(ctx, "增量补丁应用失败：" + deltaErr.getMessage(), "Delta apply failed: " + deltaErr.getMessage()));
                }
            }
        }

        if (!usedDelta) {
            if (info.fullUrl.isEmpty()) {
                throw new IOException(Localize.t(ctx, "未找到匹配当前版本的增量补丁，且未配置完整包地址", "No matching delta or full APK URL"));
            }
            cb.onStage(Localize.t(ctx, "正在下载完整安装包 (" + formatBytes(info.fullSize) + ")…",
                    "Downloading full APK (" + formatBytes(info.fullSize) + ")…"), 20);
            downloadToFileWithHostFallback(ctx, info.fullUrl, info.fullSize, partFull, (done, total) -> {
                int pct = 20 + (int) (total > 0 ? (done * 70L / total) : 0L);
                cb.onStage(Localize.t(ctx, "正在下载完整包 (" + formatBytes(done) + " / " + formatBytes(info.fullSize) + ")…",
                        "Downloading full APK (" + formatBytes(done) + " / " + formatBytes(info.fullSize) + ")…"), Math.min(90, pct));
            });
            if (!partFull.renameTo(tmpApk)) {
                try (InputStream in = new BufferedInputStream(new FileInputStream(partFull));
                     FileOutputStream out = new FileOutputStream(tmpApk)) {
                    byte[] copyBuf = new byte[32768];
                    int n;
                    while ((n = in.read(copyBuf)) != -1) out.write(copyBuf, 0, n);
                }
                partFull.delete();
            }
            downloadedBytes = info.fullSize;
        }

        cb.onStage(Localize.t(ctx, "正在校验安装包哈希与签名…", "Verifying APK checksum and signature…"), 93);
        try {
            if (tmpApk.length() != info.fullSize || !sha256Hex(tmpApk).equalsIgnoreCase(info.targetSha256)) {
                throw new IOException(Localize.t(ctx, "合并后的 APK 校验失败（SHA-256 不一致）", "Reconstructed APK SHA-256 mismatch"));
            }
            verifyStagedApk(ctx, tmpApk, info.installedCertSha256);
        } catch (Throwable verifyErr) {
            tmpApk.delete();
            partDelta.delete();
            partFull.delete();
            throw verifyErr;
        }

        partDelta.delete();
        partFull.delete();
        File[] existing = updatesDir.listFiles();
        if (existing != null) {
            for (File f : existing) {
                String n = f.getName();
                if ((n.startsWith("ready-") || n.startsWith("dl-")) && !f.equals(readyApk)) {
                    f.delete();
                }
            }
        }
        if (readyApk.exists()) readyApk.delete();
        if (!tmpApk.renameTo(readyApk)) {
            tmpApk.delete();
            throw new IOException("Failed to stage verified APK");
        }

        cb.onReady(readyApk, info.versionLabel, usedDelta, downloadedBytes, info.fullSize, info.releaseNotes);
    }

    private static String optStringAny(JSONObject primary, JSONObject secondary, String... keys) {
        for (String key : keys) {
            String v = UiChrome.jsonStr(primary, key);
            if (!v.isEmpty()) return v;
        }
        if (secondary != null && secondary != primary) {
            for (String key : keys) {
                String v = UiChrome.jsonStr(secondary, key);
                if (!v.isEmpty()) return v;
            }
        }
        return "";
    }

    private static long optLongAny(JSONObject primary, JSONObject secondary, String k1, String k2, long fallback) {
        if (primary != null) {
            if (primary.has(k1) && !primary.isNull(k1)) return primary.optLong(k1, fallback);
            if (k2 != null && primary.has(k2) && !primary.isNull(k2)) return primary.optLong(k2, fallback);
        }
        if (secondary != null && secondary != primary) {
            if (secondary.has(k1) && !secondary.isNull(k1)) return secondary.optLong(k1, fallback);
            if (k2 != null && secondary.has(k2) && !secondary.isNull(k2)) return secondary.optLong(k2, fallback);
        }
        return fallback;
    }

    private static long optLongAny(JSONObject primary, JSONObject secondary, String k1, long fallback) {
        return optLongAny(primary, secondary, k1, null, fallback);
    }

    private static String normalizeCertSha(String raw) {
        if (raw == null) return "";
        return raw.replace(":", "").trim().toLowerCase(Locale.US);
    }

    /** REQUEST_INSTALL_PACKAGES is an app-op on Android 8+: the user must allow "install unknown apps" for RokBot. */
    public static boolean canInstallPackages(Context context) {
        if (Build.VERSION.SDK_INT < 26) return true;
        try {
            return context.getPackageManager().canRequestPackageInstalls();
        } catch (Throwable ignored) {
            return false;
        }
    }

    /** Opens the per-app "Install unknown apps" switch for RokBot. */
    public static void openInstallPermissionSettings(Context context) {
        Intent perm = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + context.getPackageName()));
        perm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(perm);
    }

    public static boolean launchInstaller(Context context, File apkFile) throws IOException {
        if (apkFile == null || !apkFile.isFile()) {
            throw new IOException(Localize.t(context, "更新包文件不存在", "Staged APK missing"));
        }
        if (!canInstallPackages(context)) {
            openInstallPermissionSettings(context);
            return false;
        }
        Uri contentUri = ApkUpdateProvider.uriFor(context, apkFile);
        Intent install = new Intent(Intent.ACTION_VIEW);
        install.setDataAndType(contentUri, "application/vnd.android.package-archive");
        install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(install);
        return true;
    }

    @SuppressWarnings("deprecation")
    private static void verifyStagedApk(Context ctx, File apkFile, String expectedCertSha256) throws IOException {
        PackageManager pm = ctx.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo info = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), flags);
        if (info == null) {
            throw new IOException(Localize.t(ctx, "无法解析更新包信息", "Cannot parse staged APK"));
        }
        if (!ctx.getPackageName().equals(info.packageName)) {
            throw new IOException(Localize.t(ctx, "更新包包名不一致", "Staged APK package mismatch"));
        }
        String stagedCert = extractCertSha256(info);
        if (stagedCert == null || !stagedCert.equalsIgnoreCase(expectedCertSha256)) {
            throw new IOException(Localize.t(ctx, "更新包签名证书与当前应用不一致，已拒绝安装", "Staged APK certificate mismatch; refusing to install"));
        }
        long stagedVersionCode = Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
        long installedVersionCode = getInstalledVersionCode(ctx);
        if (stagedVersionCode > 0 && installedVersionCode > 0 && stagedVersionCode < installedVersionCode) {
            throw new IOException(Localize.t(ctx,
                    "更新包版本号 " + stagedVersionCode + " 低于当前版本 " + installedVersionCode + "，系统无法覆盖安装",
                    "Staged APK versionCode " + stagedVersionCode + " is lower than installed " + installedVersionCode));
        }
    }

    @SuppressWarnings("deprecation")
    static String getInstalledCertSha256(Context ctx) {
        try {
            PackageManager pm = ctx.getPackageManager();
            int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
            PackageInfo info = pm.getPackageInfo(ctx.getPackageName(), flags);
            return extractCertSha256(info);
        } catch (Throwable ignored) {
            return null;
        }
    }

    @SuppressWarnings("deprecation")
    private static String extractCertSha256(PackageInfo info) {
        if (info == null) return null;
        Signature[] sigs = null;
        if (Build.VERSION.SDK_INT >= 28) {
            SigningInfo si = info.signingInfo;
            if (si != null) {
                sigs = si.hasMultipleSigners() ? si.getApkContentsSigners() : si.getSigningCertificateHistory();
            }
        }
        if (sigs == null || sigs.length == 0) {
            sigs = info.signatures;
        }
        if (sigs == null || sigs.length == 0) return null;
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] dig = md.digest(sigs[0].toByteArray());
            return toHex(dig);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String resolveRelativeUrl(String baseUrl, String maybeRelative) {
        if (maybeRelative.startsWith("http://") || maybeRelative.startsWith("https://")) {
            return maybeRelative;
        }
        try {
            return new URL(new URL(baseUrl), maybeRelative).toString();
        } catch (Throwable ignored) {
            return maybeRelative;
        }
    }

    private static boolean isLocalUpdatesPath(String urlStr) {
        if (urlStr == null || urlStr.isEmpty()) return false;
        try {
            String path = URI.create(urlStr.trim()).getRawPath();
            return path != null && (path.equals("/local/updates") || path.startsWith("/local/updates/"));
        } catch (Throwable ignored) {
            return false;
        }
    }

    static String resolveManifestResourceUrl(Context ctx, String feedUrl, String rawResourceUrl) {
        String resolved = resolveRelativeUrl(feedUrl, rawResourceUrl);
        if (ctx != null && Storage.isPaired(ctx)) {
            String activeBase = resolvePairedHostBase(ctx);
            if (!activeBase.isEmpty() && (isPairedHostUrl(ctx, resolved)
                    || (isPairedHostUrl(ctx, feedUrl) && isLocalUpdatesPath(resolved)))) {
                return rewriteUrlToBase(resolved, activeBase);
            }
        }
        return resolved;
    }

    private static boolean isReportedGatewayUrl(Context ctx, String targetUrl) {
        if (ctx == null || targetUrl == null || targetUrl.isEmpty()) return false;
        try {
            String reported = Storage.getReportedGatewayUrl(ctx);
            if (reported != null && (reported.startsWith("http://") || reported.startsWith("https://"))) {
                return sameOrigin(URI.create(targetUrl.trim()), URI.create(reported.trim()));
            }
        } catch (Throwable ignored) {}
        return false;
    }

    public static boolean isPairedHostUrl(Context ctx, String targetUrl) {
        if (ctx == null || targetUrl == null || targetUrl.isEmpty() || !Storage.isPaired(ctx)) {
            return false;
        }
        try {
            URI target = URI.create(targetUrl.trim());
            String path = target.getRawPath();
            String resolved = resolvePairedHostBase(ctx);
            if (!resolved.isEmpty() && sameOrigin(target, URI.create(resolved))) {
                return true;
            }
            String gw = Storage.getGatewayUrl(ctx);
            if (gw != null && (gw.startsWith("http://") || gw.startsWith("https://")) && sameOrigin(target, URI.create(gw))) {
                return true;
            }
            String reported = Storage.getReportedGatewayUrl(ctx);
            if (reported != null && (reported.startsWith("http://") || reported.startsWith("https://")) && sameOrigin(target, URI.create(reported))) {
                return true;
            }
            String bundled = readBundledUpdateConfigUrl(ctx);
            if (!bundled.isEmpty() && sameOrigin(target, URI.create(bundled)) && isLocalUpdatesPath(targetUrl)) {
                return true;
            }
            String saved = Storage.getUpdateFeedUrl(ctx);
            if (saved != null && !saved.isEmpty() && !isLoopbackHttpUrl(saved)
                    && (saved.startsWith("http://") || saved.startsWith("https://"))
                    && sameOrigin(target, URI.create(saved)) && isLocalUpdatesPath(targetUrl)) {
                return true;
            }
            int port = TailcatManager.extractLoopbackPort(targetUrl);
            if (port > 0 && TailcatManager.get().isKnownTailcatPort(port) && isLocalUpdatesPath(targetUrl)) {
                return true;
            }
            if (target.getScheme() == null && target.getHost() == null
                    && path != null && (path.equals("/local/updates/android.json") || path.startsWith("/local/updates/files/"))) {
                return true;
            }
        } catch (Throwable ignored) {}
        return false;
    }

    private static boolean sameOrigin(URI a, URI b) {
        if (a == null || b == null) return false;
        String sa = a.getScheme() != null ? a.getScheme().toLowerCase(Locale.US) : "";
        String sb = b.getScheme() != null ? b.getScheme().toLowerCase(Locale.US) : "";
        String ha = a.getHost() != null ? a.getHost().toLowerCase(Locale.US) : "";
        String hb = b.getHost() != null ? b.getHost().toLowerCase(Locale.US) : "";
        if (sa.isEmpty() || !sa.equals(sb) || ha.isEmpty() || !ha.equals(hb)) return false;
        int pa = a.getPort() != -1 ? a.getPort() : ("https".equals(sa) ? 443 : 80);
        int pb = b.getPort() != -1 ? b.getPort() : ("https".equals(sb) ? 443 : 80);
        return pa == pb;
    }

    private static String rewriteUrlToBase(String targetUrl, String baseOrigin) {
        if (baseOrigin == null || baseOrigin.isEmpty()) return targetUrl;
        String cleanBase = baseOrigin.trim();
        while (cleanBase.endsWith("/")) cleanBase = cleanBase.substring(0, cleanBase.length() - 1);
        try {
            URI baseUri = URI.create(cleanBase);
            String origin = baseUri.getScheme() + "://" + baseUri.getHost()
                    + (baseUri.getPort() != -1 ? (":" + baseUri.getPort()) : "");
            URI target = URI.create(targetUrl.trim());
            String path = target.getRawPath();
            if (path == null || path.isEmpty()) path = "/";
            String query = target.getRawQuery();
            return origin + path + (query != null && !query.isEmpty() ? ("?" + query) : "");
        } catch (Throwable ignored) {
            return targetUrl;
        }
    }

    private static String rewriteUrlToResolvedHost(Context ctx, String targetUrl) {
        String resolved = resolvePairedHostBase(ctx);
        return rewriteUrlToBase(targetUrl, resolved);
    }

    private static String resolveExternalFallbackUrlForTarget(Context ctx, String targetUrl, String activeBase) {
        String externalFeed = resolveExternalFallbackFeedUrl(ctx);
        if (externalFeed.isEmpty()) return "";
        try {
            URI extUri = URI.create(externalFeed);
            if (!activeBase.isEmpty() && sameOrigin(extUri, URI.create(activeBase))) {
                return "";
            }
            if (isLocalUpdatesPath(targetUrl)) {
                URI targetUri = URI.create(targetUrl.trim());
                String path = targetUri.getRawPath();
                if (path != null && path.endsWith("/android.json")) {
                    String query = targetUri.getRawQuery();
                    if (query != null && !query.isEmpty() && !externalFeed.contains("?")) {
                        return externalFeed + "?" + query;
                    }
                    return externalFeed;
                }
                return rewriteUrlToBase(targetUrl, externalFeed);
            }
        } catch (Throwable ignored) {}
        return "";
    }

    private static boolean isTerminalHostStatus(IOException err) {
        if (!(err instanceof HttpStatusException)) return false;
        int status = ((HttpStatusException) err).status;
        // 404 is NOT terminal: an older Host without /local/updates/android.json should
        // fall back cleanly to the bundled Cloudflare update feed (while our new Host
        // returns HTTP 200 with manifest or { disabled: true }).
        return status == 401 || status == 403;
    }

    static boolean isSameOriginUrl(String urlA, String urlB) {
        if (urlA == null || urlB == null) return false;
        try {
            URL a = new URL(urlA);
            URL b = new URL(urlB);
            String sa = a.getProtocol() != null ? a.getProtocol().toLowerCase(Locale.US) : "";
            String sb = b.getProtocol() != null ? b.getProtocol().toLowerCase(Locale.US) : "";
            String ha = a.getHost() != null ? a.getHost().toLowerCase(Locale.US) : "";
            String hb = b.getHost() != null ? b.getHost().toLowerCase(Locale.US) : "";
            if (sa.isEmpty() || !sa.equals(sb) || ha.isEmpty() || !ha.equals(hb)) return false;
            int pa = a.getPort() != -1 ? a.getPort() : ("https".equals(sa) ? 443 : 80);
            int pb = b.getPort() != -1 ? b.getPort() : ("https".equals(sb) ? 443 : 80);
            return pa == pb;
        } catch (Throwable ignored) {
            return false;
        }
    }

    static byte[] fetchBytesWithHostFallback(Context ctx, String targetUrl, int maxBytes) throws IOException {
        return fetchBytesWithHostFallback(ctx, targetUrl, maxBytes, null);
    }

    static byte[] fetchBytesWithHostFallback(
            Context ctx, String targetUrl, int maxBytes, String externalFallbackOverride) throws IOException {
        if (isPairedHostUrl(ctx, targetUrl)) {
            String token = Storage.getToken(ctx);
            String resolved = resolvePairedHostBase(ctx);
            if (!resolved.isEmpty()) {
                String directHostUrl = rewriteUrlToBase(targetUrl, resolved);
                try {
                    return fetchBytesDirect(ctx, directHostUrl, token, maxBytes);
                } catch (IOException hostErr) {
                    if (isTerminalHostStatus(hostErr)) throw hostErr;
                    String extUrl = externalFallbackOverride != null
                            ? externalFallbackOverride
                            : resolveExternalFallbackUrlForTarget(ctx, targetUrl, resolved);
                    if (!extUrl.isEmpty()) {
                        try {
                            return fetchBytesDirect(ctx, extUrl, null, maxBytes);
                        } catch (IOException ignored) {}
                    }
                    throw hostErr;
                }
            }
            boolean tailcatBlockedReported = Storage.isTailcatEnabled(ctx)
                    && isReportedGatewayUrl(ctx, targetUrl)
                    && readBundledUpdateConfigUrl(ctx).isEmpty()
                    && (Storage.getUpdateFeedUrl(ctx) == null || Storage.getUpdateFeedUrl(ctx).trim().isEmpty());
            String extUrl = externalFallbackOverride != null
                    ? externalFallbackOverride
                    : (tailcatBlockedReported ? "" : resolveExternalFallbackUrlForTarget(ctx, targetUrl, ""));
            if (!extUrl.isEmpty()) {
                return fetchBytesDirect(ctx, extUrl, null, maxBytes);
            }
            throw new IOException("Paired Host unavailable");
        }
        // For external public feeds (e.g. Cloudflare R2), always try direct HTTPS first so an
        // older paired Host without /local/updates/fetch never adds latency or returns 404/HTML.
        try {
            return fetchBytesDirect(ctx, targetUrl, null, maxBytes);
        } catch (IOException directErr) {
            if (Storage.isPaired(ctx)) {
                try {
                    return fetchBytesViaHostProxy(ctx, targetUrl, maxBytes);
                } catch (IOException ignored) {}
            }
            throw directErr;
        }
    }

    static void downloadToFileWithHostFallback(
            Context ctx, String targetUrl, long expectedSize, File outFile,
            DeltaPatcher.ProgressListener listener) throws IOException {
        downloadToFileWithHostFallback(ctx, targetUrl, expectedSize, outFile, listener, null);
    }

    static void downloadToFileWithHostFallback(
            Context ctx, String targetUrl, long expectedSize, File outFile,
            DeltaPatcher.ProgressListener listener, String externalFallbackOverride) throws IOException {
        if (isPairedHostUrl(ctx, targetUrl)) {
            String token = Storage.getToken(ctx);
            String resolved = resolvePairedHostBase(ctx);
            if (!resolved.isEmpty()) {
                String directHostUrl = rewriteUrlToBase(targetUrl, resolved);
                try {
                    downloadDirect(ctx, directHostUrl, token, expectedSize, outFile, listener);
                    return;
                } catch (IOException hostErr) {
                    if (isTerminalHostStatus(hostErr)) throw hostErr;
                    String extUrl = externalFallbackOverride != null
                            ? externalFallbackOverride
                            : resolveExternalFallbackUrlForTarget(ctx, targetUrl, resolved);
                    if (!extUrl.isEmpty()) {
                        try {
                            downloadDirect(ctx, extUrl, null, expectedSize, outFile, listener);
                            return;
                        } catch (IOException ignored) {}
                    }
                    throw hostErr;
                }
            }
            boolean tailcatBlockedReported = Storage.isTailcatEnabled(ctx)
                    && isReportedGatewayUrl(ctx, targetUrl)
                    && readBundledUpdateConfigUrl(ctx).isEmpty()
                    && (Storage.getUpdateFeedUrl(ctx) == null || Storage.getUpdateFeedUrl(ctx).trim().isEmpty());
            String extUrl = externalFallbackOverride != null
                    ? externalFallbackOverride
                    : (tailcatBlockedReported ? "" : resolveExternalFallbackUrlForTarget(ctx, targetUrl, ""));
            if (!extUrl.isEmpty()) {
                downloadDirect(ctx, extUrl, null, expectedSize, outFile, listener);
                return;
            }
            throw new IOException("Paired Host unavailable");
        }
        // For external public feeds (e.g. Cloudflare R2), always try direct HTTPS first so an
        // older paired Host without /local/updates/fetch never adds latency or returns 404/HTML.
        try {
            downloadDirect(ctx, targetUrl, null, expectedSize, outFile, listener);
            return;
        } catch (IOException directErr) {
            if (Storage.isPaired(ctx)) {
                try {
                    downloadViaHostProxy(ctx, targetUrl, expectedSize, outFile, listener);
                    return;
                } catch (IOException ignored) {}
            }
            throw directErr;
        }
    }

    private static String buildHostProxyUrl(Context ctx, String targetUrl) throws IOException {
        String base = resolvePairedHostBase(ctx);
        if (base.isEmpty()) throw new IOException("Paired Host unavailable");
        return base + "/local/updates/fetch?url=" + URLEncoder.encode(targetUrl, "UTF-8");
    }

    private static byte[] fetchBytesViaHostProxy(Context ctx, String targetUrl, int maxBytes) throws IOException {
        String proxyUrl = buildHostProxyUrl(ctx, targetUrl);
        return fetchBytesDirect(ctx, proxyUrl, Storage.getToken(ctx), maxBytes);
    }

    private static void downloadViaHostProxy(
            Context ctx, String targetUrl, long expectedSize, File outFile,
            DeltaPatcher.ProgressListener listener) throws IOException {
        String proxyUrl = buildHostProxyUrl(ctx, targetUrl);
        downloadDirect(ctx, proxyUrl, Storage.getToken(ctx), expectedSize, outFile, listener);
    }

    public static byte[] fetchBytesDirect(String urlStr, String bearerToken, int maxBytes) throws IOException {
        return fetchBytesDirect(null, urlStr, bearerToken, maxBytes);
    }

    public static byte[] fetchBytesDirect(Context ctx, String urlStr, String bearerToken, int maxBytes) throws IOException {
        HttpURLConnection conn = openConnectionFollowingRedirects(ctx, urlStr, bearerToken, null);
        try {
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new HttpStatusException(code, "HTTP " + code + " fetching " + urlStr);
            }
            try (InputStream is = new BufferedInputStream(conn.getInputStream())) {
                return readAllBytes(is, maxBytes);
            }
        } finally {
            conn.disconnect();
        }
    }

    public static void downloadDirect(
            String urlStr, String bearerToken, long expectedSize, File outFile,
            DeltaPatcher.ProgressListener listener) throws IOException {
        downloadDirect(null, urlStr, bearerToken, expectedSize, outFile, listener);
    }

    public static void downloadDirect(
            Context ctx, String urlStr, String bearerToken, long expectedSize, File outFile,
            DeltaPatcher.ProgressListener listener) throws IOException {
        final int maxAttempts = 3;
        IOException lastErr = null;
        for (int attempt = 1; attempt <= maxAttempts; attempt++) {
            long resumeFrom = (outFile.isFile() && expectedSize > 0 && outFile.length() > 0 && outFile.length() < expectedSize)
                    ? outFile.length()
                    : 0L;
            if (expectedSize > 0 && outFile.isFile() && outFile.length() == expectedSize) {
                if (listener != null) listener.onProgress(expectedSize, expectedSize);
                return;
            }
            if (expectedSize > 0 && outFile.isFile() && outFile.length() > expectedSize) {
                outFile.delete();
                resumeFrom = 0L;
            }
            String rangeHeader = resumeFrom > 0L ? ("bytes=" + resumeFrom + "-") : null;
            HttpURLConnection conn = openConnectionFollowingRedirects(ctx, urlStr, bearerToken, rangeHeader);
            try {
                int code = conn.getResponseCode();
                if (code == 416) {
                    if (expectedSize > 0 && outFile.isFile() && outFile.length() == expectedSize) {
                        if (listener != null) listener.onProgress(expectedSize, expectedSize);
                        return;
                    }
                    outFile.delete();
                    throw new IOException("HTTP 416 restarting partial download");
                }
                if (code < 200 || code >= 300) {
                    throw new HttpStatusException(code, "HTTP " + code + " downloading update");
                }
                boolean append = (code == 206 && resumeFrom > 0L);
                long done = append ? resumeFrom : 0L;
                long contentLen = conn.getContentLengthLong();
                long total = expectedSize > 0 ? expectedSize : (contentLen > 0 ? done + contentLen : -1L);
                byte[] buf = new byte[32768];
                long lastReported = done;
                if (append && listener != null) {
                    listener.onProgress(done, total);
                }
                try (InputStream is = new BufferedInputStream(conn.getInputStream());
                     FileOutputStream fos = new FileOutputStream(outFile, append)) {
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        fos.write(buf, 0, n);
                        done += n;
                        if (done > MAX_APK_BYTES) {
                            throw new IOException("Download exceeded size limit");
                        }
                        if (listener != null && (done - lastReported >= 65536L || done == total)) {
                            lastReported = done;
                            listener.onProgress(done, total);
                        }
                    }
                    fos.flush();
                }
                if (expectedSize > 0 && outFile.length() < expectedSize) {
                    throw new IOException("Incomplete download (" + outFile.length() + "/" + expectedSize + ")");
                }
                return;
            } catch (IOException err) {
                if (isTerminalHostStatus(err)) throw err;
                lastErr = err;
                if (attempt < maxAttempts) {
                    try { Thread.sleep(300L * attempt); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); throw err; }
                }
            } finally {
                conn.disconnect();
            }
        }
        throw lastErr != null ? lastErr : new IOException("Download failed");
    }

    private static boolean isHttpLocalhostTestRedirect(Context ctx, String initialUrl, String nextUrl) {
        if (ctx != null) return false;
        try {
            URL init = new URL(initialUrl);
            URL next = new URL(nextUrl);
            return "http".equalsIgnoreCase(init.getProtocol())
                    && "http".equalsIgnoreCase(next.getProtocol())
                    && "localhost".equalsIgnoreCase(init.getHost())
                    && "localhost".equalsIgnoreCase(next.getHost());
        } catch (Throwable ignored) {
            return false;
        }
    }

    static HttpURLConnection openConnectionFollowingRedirects(
            Context ctx, String urlStr, String bearerToken, String rangeHeader) throws IOException {
        String currentUrl = urlStr;
        String currentBearer = bearerToken;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            HttpURLConnection conn = openConnection(currentUrl, currentBearer);
            if (rangeHeader != null && !rangeHeader.isEmpty()) {
                conn.setRequestProperty("Range", rangeHeader);
            }
            int code;
            try {
                code = conn.getResponseCode();
            } catch (IOException err) {
                conn.disconnect();
                throw err;
            }
            if (code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307
                    || code == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.trim().isEmpty()) {
                    throw new HttpStatusException(code, "Redirect missing Location: HTTP " + code);
                }
                if (hop == MAX_REDIRECTS) {
                    throw new HttpStatusException(code, "Too many redirects (" + MAX_REDIRECTS + ")");
                }
                URL nextParsed = new URL(new URL(currentUrl), location.trim());
                String nextProtocol = nextParsed.getProtocol();
                if (!"http".equalsIgnoreCase(nextProtocol) && !"https".equalsIgnoreCase(nextProtocol)) {
                    throw new IOException("Unsupported redirect scheme: " + nextProtocol);
                }
                if (nextParsed.getUserInfo() != null) {
                    throw new IOException("Blocked redirect with embedded credentials");
                }
                String nextUrl = nextParsed.toString();
                if (PublicUrlValidator.isHttpsDowngradeRedirect(currentUrl, nextUrl)) {
                    throw new IOException("Blocked HTTPS to HTTP downgrade redirect");
                }
                if (!isSameOriginUrl(currentUrl, nextUrl)) {
                    boolean isPairedRedirect = ctx != null && isPairedHostUrl(ctx, nextUrl);
                    if (!isPairedRedirect
                            && !PublicUrlValidator.isSafePublicHttpUrl(nextUrl)
                            && !isHttpLocalhostTestRedirect(ctx, urlStr, nextUrl)) {
                        throw new IOException("Blocked unsafe redirect target: " + nextParsed.getHost());
                    }
                    currentBearer = null;
                }
                currentUrl = nextUrl;
                continue;
            }
            return conn;
        }
        throw new IOException("Too many redirects");
    }

    private static HttpURLConnection openConnection(String urlStr, String bearerToken) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(60000);
        conn.setInstanceFollowRedirects(false);
        conn.setRequestProperty("Cache-Control", "no-store");
        conn.setRequestProperty("User-Agent", UPDATER_USER_AGENT);
        conn.setRequestProperty("x-rokbot-client", "android-native/1.26.0");
        if (bearerToken != null && !bearerToken.isEmpty()) {
            conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
        }
        return conn;
    }

    private static byte[] readAllBytes(InputStream is, int maxBytes) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        int total = 0;
        while ((n = is.read(buf)) != -1) {
            total += n;
            if (total > maxBytes) throw new IOException("Response too large");
            baos.write(buf, 0, n);
        }
        return baos.toByteArray();
    }

    public static String sha256Hex(File file) throws IOException {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[65536];
            try (InputStream is = new BufferedInputStream(new FileInputStream(file))) {
                int n;
                while ((n = is.read(buf)) != -1) {
                    md.update(buf, 0, n);
                }
            }
            return toHex(md.digest());
        } catch (IOException e) {
            throw e;
        } catch (Throwable t) {
            throw new IOException("SHA-256 unavailable", t);
        }
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >>> 4) & 0xf, 16));
            sb.append(Character.forDigit(b & 0xf, 16));
        }
        return sb.toString();
    }

    public static String formatBytes(long bytes) {
        if (bytes < 1024L) return bytes + " B";
        if (bytes < 1024L * 1024L) return String.format(Locale.US, "%.1f KB", bytes / 1024.0);
        return String.format(Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0));
    }
}
