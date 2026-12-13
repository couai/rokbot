package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Context;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Runtime UI chrome text rebrander for React Native screens, matching mac/clients/desktop/brand-text.cjs.
 * Keeps migration wizard copy, legal disclaimers, editable inputs, and chat transcripts untouched.
 */
public final class RokBotBrandText {
    private static final Pattern COMBINED_BRAND_RE = Pattern.compile(
            "\\bGrok\\s*Build(?:-\\s*|\\s+)(?:and|&|和|与|ve|et|y|e|und|og|och|en|ja|a|i|in|da|và|va|na)\\s+(?:de\\s+|da\\s+)?SpaceX(?:SI|AI)?\\b",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
    private static final Pattern GROK_BRAND_RE = Pattern.compile("\\bGrok\\s*(?:Bot|Build)\\b");
    private static final Pattern SPACEX_RE = Pattern.compile("\\bSpaceX(?:SI|AI)?\\b");
    private static final Pattern CURSOR_BRAND_RE = Pattern.compile(
            "\\bCursor(?=(?:'s|\u2019s|\\s+(?:account|needs|couldn't|couldn\u2019t|deletes|joined|reached|stops|team|checks|keeps|asked|can no longer|in Slack|to see|first|App|Bot|Pro|Business|Enterprise)\\b)|(?:\\s*[\\u4e00-\\u9fff]))");

    private static final Pattern PRESERVE_PHRASE_RE = Pattern.compile(
            "(?:从\\s*Grok\\s*Bot\\s*迁移|Migrate from Grok\\s*Bot|Grok\\s*Bot\\s*(?:数据目录|聊天记录|账号|云端|数据|Local|data folder|Bots)|让\\s*Grok\\s*Bot\\s*导出|发给\\s*Grok\\s*Bot|so Grok\\s*Bot exports|your Grok\\s*Bot|Application Support[\\\\/]Grok\\s*Bot|%APPDATA%[\\\\/]Grok\\s*Bot|\\.config[\\\\/]Grok\\s*Bot|Grok\\s*Bot\\.(?:app|exe)|not affiliated with|没有任何关联)",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);

    private static int sNativeIdKey = -1;

    private RokBotBrandText() {}

    public static String rebrandUiText(String text) {
        if (text == null || text.isEmpty()) return text;
        if (PRESERVE_PHRASE_RE.matcher(text).find()) return text;
        String out = COMBINED_BRAND_RE.matcher(text).replaceAll("RokBot");
        out = GROK_BRAND_RE.matcher(out).replaceAll("RokBot");
        out = SPACEX_RE.matcher(out).replaceAll("RokBot");
        out = CURSOR_BRAND_RE.matcher(out).replaceAll("RokBot");
        return out;
    }

    static void apply(Activity activity, TextView tv, boolean paired) {
        if (activity == null || tv == null || tv instanceof EditText) return;
        if (!RokBotBootstrap.isReactActivity(activity)) return;
        CharSequence cs = tv.getText();
        if (cs == null || cs.length() == 0) return;
        String orig = cs.toString();
        if (PRESERVE_PHRASE_RE.matcher(orig).find()) return;

        if (paired && !isAllowedPairedContainer(activity, tv)) {
            return;
        }

        String rewritten = rebrandUiText(orig);
        if (orig.equals(rewritten)) return;

        if (cs instanceof Spanned) {
            SpannableStringBuilder ssb = new SpannableStringBuilder(cs);
            replacePattern(ssb, COMBINED_BRAND_RE);
            replacePattern(ssb, GROK_BRAND_RE);
            replacePattern(ssb, SPACEX_RE);
            replacePattern(ssb, CURSOR_BRAND_RE);
            if (!orig.equals(ssb.toString())) {
                tv.setText(ssb);
            }
        } else {
            tv.setText(rewritten);
        }
    }

    private static void replacePattern(SpannableStringBuilder ssb, Pattern pattern) {
        Matcher m = pattern.matcher(ssb.toString());
        List<int[]> spans = new ArrayList<>();
        while (m.find()) {
            spans.add(new int[] { m.start(), m.end() });
        }
        for (int i = spans.size() - 1; i >= 0; i--) {
            ssb.replace(spans.get(i)[0], spans.get(i)[1], "RokBot");
        }
    }

    private static boolean isAllowedPairedContainer(Activity activity, View tv) {
        boolean inModalOrSheet = false;
        boolean inScroll = false;
        View root = activity.getWindow() != null ? activity.getWindow().getDecorView() : null;
        if (root != null && tv.getRootView() != null && tv.getRootView() != root) {
            inModalOrSheet = true;
        }
        View cur = tv;
        for (int depth = 0; cur != null && depth < 24; depth++) {
            String tid = RokBotAvatarManager.testIdOf(activity, cur);
            String nid = nativeIdOf(activity, cur);
            if (isTranscriptId(tid) || isTranscriptId(nid)) {
                return false;
            }
            if (isSheetOrModalId(tid) || isSheetOrModalId(nid)) {
                inModalOrSheet = true;
            }
            String cls = cur.getClass().getName();
            if (cur instanceof ScrollView || cur instanceof HorizontalScrollView
                    || cls.contains("ScrollView") || cls.contains("RecyclerView")) {
                inScroll = true;
            }
            ViewParent p = cur.getParent();
            cur = p instanceof ViewGroup ? (ViewGroup) p : null;
        }
        return inModalOrSheet || !inScroll;
    }

    private static boolean isTranscriptId(String id) {
        if (id == null || id.isEmpty()) return false;
        String lower = id.toLowerCase();
        return lower.contains("message") || lower.contains("transcript") || lower.contains("bubble");
    }

    private static boolean isSheetOrModalId(String id) {
        if (id == null || id.isEmpty()) return false;
        return "presented-sheet".equals(id)
                || "presented-sheet-host".equals(id)
                || "sand-sheet-scroll".equals(id)
                || "sand-page".equals(id)
                || "sand-page-body".equals(id);
    }

    private static String nativeIdOf(Context ctx, View v) {
        if (sNativeIdKey == -1) {
            int key = 0;
            for (String pkg : new String[] { ctx.getPackageName(), "ai.x.grok.bot", "co.anysphere.sand" }) {
                try {
                    key = ctx.getResources().getIdentifier("view_tag_native_id", "id", pkg);
                } catch (Throwable ignored) {}
                if (key != 0) break;
            }
            sNativeIdKey = key;
        }
        if (sNativeIdKey == 0) return null;
        Object tag = v.getTag(sNativeIdKey);
        return tag instanceof String ? (String) tag : null;
    }
}
