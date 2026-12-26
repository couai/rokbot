package dev.rokbot.nativeapp;

import android.content.Context;
import android.content.res.Configuration;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Date;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Multi-language localization helper supporting all 38 RokBot locales.
 * Reads explicit preference ("auto", "zh-CN", "zh-TW", "en", "ja", ...) from Storage,
 * keeping full backward compatibility with legacy "zh" + "interface_language_variant".
 */
public final class Localize {
    public static final String LANG_AUTO = "auto";
    public static final String LANG_ZH = "zh";
    public static final String LANG_ZH_CN = "zh-CN";
    public static final String LANG_EN = "en";

    public static final class LocaleEntry {
        public final String code;
        public final String nativeName;
        public final String englishName;
        public final boolean rtl;

        public LocaleEntry(String code, String nativeName, String englishName, boolean rtl) {
            this.code = code;
            this.nativeName = nativeName;
            this.englishName = englishName;
            this.rtl = rtl;
        }
    }

    public static final LocaleEntry[] SUPPORTED_LOCALES = new LocaleEntry[] {
        new LocaleEntry("zh-CN", "简体中文", "Chinese (Simplified)", false),
        new LocaleEntry("zh-TW", "繁體中文", "Chinese (Traditional)", false),
        new LocaleEntry("en", "English", "English", false),
        new LocaleEntry("af", "Afrikaans", "Afrikaans", false),
        new LocaleEntry("ar", "العربية", "Arabic", true),
        new LocaleEntry("bn", "বাংলা", "Bengali", false),
        new LocaleEntry("cs", "Čeština", "Czech", false),
        new LocaleEntry("da", "Dansk", "Danish", false),
        new LocaleEntry("de", "Deutsch", "German", false),
        new LocaleEntry("el", "Ελληνικά", "Greek", false),
        new LocaleEntry("es", "Español", "Spanish", false),
        new LocaleEntry("fi", "Suomi", "Finnish", false),
        new LocaleEntry("fr", "Français", "French", false),
        new LocaleEntry("ha", "Hausa", "Hausa", false),
        new LocaleEntry("he", "עברית", "Hebrew", true),
        new LocaleEntry("hi", "हिन्दी", "Hindi", false),
        new LocaleEntry("hu", "Magyar", "Hungarian", false),
        new LocaleEntry("id", "Bahasa Indonesia", "Indonesian", false),
        new LocaleEntry("it", "Italiano", "Italian", false),
        new LocaleEntry("ja", "日本語", "Japanese", false),
        new LocaleEntry("ko", "한국어", "Korean", false),
        new LocaleEntry("mr", "मराठी", "Marathi", false),
        new LocaleEntry("nb", "Norsk bokmål", "Norwegian Bokmål", false),
        new LocaleEntry("nl", "Nederlands", "Dutch", false),
        new LocaleEntry("pl", "Polski", "Polish", false),
        new LocaleEntry("pt", "Português (Brasil)", "Portuguese (Brazil)", false),
        new LocaleEntry("pt-PT", "Português (Portugal)", "Portuguese (Portugal)", false),
        new LocaleEntry("ru", "Русский", "Russian", false),
        new LocaleEntry("sl", "Slovenščina", "Slovenian", false),
        new LocaleEntry("sv", "Svenska", "Swedish", false),
        new LocaleEntry("sw", "Kiswahili", "Swahili", false),
        new LocaleEntry("ta", "தமிழ்", "Tamil", false),
        new LocaleEntry("te", "తెలుగు", "Telugu", false),
        new LocaleEntry("th", "ไทย", "Thai", false),
        new LocaleEntry("tr", "Türkçe", "Turkish", false),
        new LocaleEntry("uk", "Українська", "Ukrainian", false),
        new LocaleEntry("ur", "اردو", "Urdu", true),
        new LocaleEntry("vi", "Tiếng Việt", "Vietnamese", false),
    };

    private static final ConcurrentHashMap<String, Map<String, String>> PACK_CACHE = new ConcurrentHashMap<>();
    private static volatile String sObservedLanguage = null;

    private Localize() {}

    public static String normalizeLocaleCode(String raw) {
        if (raw == null) return LANG_EN;
        String cleaned = raw.trim().replace('_', '-');
        if (cleaned.isEmpty()) return LANG_EN;
        String lower = cleaned.toLowerCase(Locale.US);
        if (lower.equals("zh") || lower.equals("zh-cn") || lower.equals("zh-sg") || lower.equals("zh-hans") || lower.startsWith("zh-hans-")) {
            return "zh-CN";
        }
        if (lower.equals("zh-tw") || lower.equals("zh-hk") || lower.equals("zh-mo") || lower.equals("zh-hant") || lower.startsWith("zh-hant-")) {
            return "zh-TW";
        }
        if (lower.equals("pt-pt") || lower.startsWith("pt-pt-")) return "pt-PT";
        if (lower.equals("pt") || lower.equals("pt-br") || lower.startsWith("pt-br-")) return "pt";
        if (lower.equals("no") || lower.equals("nb") || lower.equals("nn") || lower.startsWith("nb-") || lower.startsWith("nn-") || lower.startsWith("no-")) {
            return "nb";
        }
        if (lower.equals("iw") || lower.startsWith("iw-")) return "he";
        if (lower.equals("in") || lower.startsWith("in-")) return "id";
        for (LocaleEntry e : SUPPORTED_LOCALES) {
            if (e.code.toLowerCase(Locale.US).equals(lower)) return e.code;
        }
        String primary = lower.contains("-") ? lower.substring(0, lower.indexOf('-')) : lower;
        for (LocaleEntry e : SUPPORTED_LOCALES) {
            if (e.code.toLowerCase(Locale.US).equals(primary)) return e.code;
        }
        return LANG_EN;
    }

    public static LocaleEntry findEntry(String raw) {
        String code = normalizeLocaleCode(raw);
        for (LocaleEntry e : SUPPORTED_LOCALES) {
            if (e.code.equals(code)) return e;
        }
        return SUPPORTED_LOCALES[2]; // en
    }

    public static void observeAppLanguage(String label) {
        if (label == null) return;
        String s = label.trim();
        if ("账户".equals(s) || "调试".equals(s) || "用量".equals(s) || "语言".equals(s) || "外观".equals(s) || "连接服务端".equals(s)) {
            sObservedLanguage = LANG_ZH_CN;
        } else if ("Account".equals(s) || "Debug".equals(s) || "Usage".equals(s) || "Language".equals(s) || "Appearance".equals(s)
                || "Connect to Host".equals(s)) {
            sObservedLanguage = LANG_EN;
        }
    }

    public static String getObservedLanguage() {
        return sObservedLanguage;
    }

    public static String getPreferredLanguage(Context context) {
        if (context == null) return LANG_AUTO;
        String pref = Storage.getStringPref(context, "interface_language", LANG_AUTO);
        if (pref == null || pref.trim().isEmpty() || LANG_AUTO.equalsIgnoreCase(pref.trim())) {
            return LANG_AUTO;
        }
        if (LANG_ZH.equalsIgnoreCase(pref.trim())) {
            String variant = Storage.getStringPref(context, "interface_language_variant", "");
            return "zh-TW".equals(variant) ? "zh-TW" : "zh-CN";
        }
        return normalizeLocaleCode(pref);
    }

    public static void setPreferredLanguage(Context context, String lang) {
        if (context == null) return;
        String raw = lang == null ? LANG_AUTO : lang.trim();
        if (raw.isEmpty() || LANG_AUTO.equalsIgnoreCase(raw)) {
            Storage.setStringPref(context, "interface_language", LANG_AUTO);
            Storage.setStringPref(context, "interface_language_variant", "");
            sObservedLanguage = null;
            return;
        }
        String norm = normalizeLocaleCode(raw);
        Storage.setStringPref(context, "interface_language", norm);
        Storage.setStringPref(context, "interface_language_variant", "zh-TW".equals(norm) ? "zh-TW" : "");
        sObservedLanguage = norm;
    }

    public static void clearObservedLanguage() {
        sObservedLanguage = null;
    }

    public static String getEffectiveLocaleCode(Context context) {
        String pref = getPreferredLanguage(context);
        if (!LANG_AUTO.equals(pref)) {
            return normalizeLocaleCode(pref);
        }
        String observed = sObservedLanguage;
        if (observed != null && !observed.isEmpty()) {
            return normalizeLocaleCode(observed);
        }
        Locale locale = null;
        if (context != null) {
            try {
                Configuration cfg = context.getResources().getConfiguration();
                if (!cfg.getLocales().isEmpty()) {
                    locale = cfg.getLocales().get(0);
                }
            } catch (Exception ignored) {}
        }
        if (locale == null) locale = Locale.getDefault();
        if (locale == null) return LANG_EN;
        return normalizeLocaleCode(locale.toLanguageTag());
    }

    public static boolean isRtl(Context context) {
        return findEntry(getEffectiveLocaleCode(context)).rtl;
    }

    public static void clearPackCache() {
        PACK_CACHE.clear();
    }

    public static boolean isChinese(Context context) {
        String code = getEffectiveLocaleCode(context);
        return "zh-CN".equals(code);
    }

    private static Map<String, String> loadPack(Context context, String code) {
        if (context == null || "en".equals(code) || "zh-CN".equals(code)) {
            return null;
        }
        Map<String, String> cached = PACK_CACHE.get(code);
        if (cached != null) return cached;
        Map<String, String> map = new HashMap<>();
        try (InputStream is = context.getAssets().open("locales/" + code + ".json")) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = is.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            JSONObject obj = new JSONObject(new String(out.toByteArray(), StandardCharsets.UTF_8));
            Iterator<String> it = obj.keys();
            while (it.hasNext()) {
                String k = it.next();
                String v = obj.optString(k, "");
                if (!v.isEmpty()) map.put(k, v);
            }
        } catch (Throwable ignored) {
            // Fall back to English copy cleanly if asset is absent
        }
        if (!map.isEmpty()) {
            PACK_CACHE.put(code, map);
        }
        return map;
    }

    public static String tForCode(Context context, String code, String zh, String en) {
        String resolved;
        if (code == null || code.trim().isEmpty() || LANG_AUTO.equalsIgnoreCase(code.trim())) {
            resolved = getEffectiveLocaleCode(context);
        } else {
            resolved = normalizeLocaleCode(code);
        }
        if ("zh-CN".equals(resolved)) return zh;
        if ("en".equals(resolved)) return en;
        Map<String, String> pack = loadPack(context, resolved);
        if (pack != null) {
            String translated = pack.get(en);
            if (translated != null && !translated.isEmpty()) return translated;
        }
        return en;
    }

    public static String t(Context context, String zh, String en) {
        return tForCode(context, getEffectiveLocaleCode(context), zh, en);
    }

    public static String formatClockTime(long epochMs) {
        if (epochMs <= 0) return "";
        return new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date(epochMs));
    }

    public static String formatRelativeTime(Context context, long epochMs) {
        if (epochMs <= 0) return "";
        long now = System.currentTimeMillis();
        long diff = now - epochMs;
        if (diff >= 0 && diff < 60_000L) {
            return t(context, "刚刚", "Just now");
        }

        Calendar calMsg = Calendar.getInstance();
        calMsg.setTimeInMillis(epochMs);
        Calendar calNow = Calendar.getInstance();
        calNow.setTimeInMillis(now);

        boolean sameDay = calMsg.get(Calendar.YEAR) == calNow.get(Calendar.YEAR)
                && calMsg.get(Calendar.DAY_OF_YEAR) == calNow.get(Calendar.DAY_OF_YEAR);
        if (sameDay) {
            String hm = new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date(epochMs));
            return t(context, "今天", "Today") + " " + hm;
        }

        Calendar calYest = (Calendar) calNow.clone();
        calYest.add(Calendar.DAY_OF_YEAR, -1);
        boolean yesterday = calMsg.get(Calendar.YEAR) == calYest.get(Calendar.YEAR)
                && calMsg.get(Calendar.DAY_OF_YEAR) == calYest.get(Calendar.DAY_OF_YEAR);
        if (yesterday) {
            String hm = new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date(epochMs));
            return t(context, "昨天", "Yesterday") + " " + hm;
        }

        if (calMsg.get(Calendar.YEAR) == calNow.get(Calendar.YEAR)) {
            return new SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(new Date(epochMs));
        }
        return new SimpleDateFormat("yyyy-MM-dd", Locale.getDefault()).format(new Date(epochMs));
    }
}
