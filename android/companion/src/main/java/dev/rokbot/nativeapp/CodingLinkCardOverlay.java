package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.TextPaint;
import android.text.TextUtils;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.widget.EditText;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.WeakHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Non-invasive ViewGroupOverlay decorator that renders RN in-chat coding workbench link previews
 * as rich monochrome Coding Task Cards (icon badge, title, Experimental & status pills, engine ·
 * repo · branch metadata, and trailing chevron) without mutating the RN Fabric view tree.
 */
final class CodingLinkCardOverlay {
    private static final long MIN_SCAN_INTERVAL_MS = 350L;
    private static final long SESSION_TTL_MS = 12_000L;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final ExecutorService IO = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "rokbot-coding-card-overlay");
        t.setDaemon(true);
        return t;
    });

    private static final WeakHashMap<View, Boolean> HOOKED = new WeakHashMap<>();
    private static final WeakHashMap<ViewGroup, CardEntry> ACTIVE_CARDS = new WeakHashMap<>();
    private static final int TAG_ON_SCREEN_POS = 0;

    private static WeakReference<Activity> sActivity = new WeakReference<>(null);
    private static boolean sResumed = false;
    private static boolean sScanScheduled = false;
    private static long sLastScanAt = 0L;

    private static volatile long sLastSessionFetchAt = 0L;
    private static volatile boolean sSessionFetchInFlight = false;
    private static volatile SessionSummary sLatestSession = null;

    static final class SessionSummary {
        final String title;
        final String engine;
        final String repoName;
        final String branch;
        final String status;

        SessionSummary(String title, String engine, String repoName, String branch, String status) {
            this.title = title;
            this.engine = engine;
            this.repoName = repoName;
            this.branch = branch;
            this.status = status;
        }
    }

    private static final class CardEntry {
        final CodingCardDrawable drawable;
        final List<WeakReference<View>> hiddenChildren = new ArrayList<>();
        int width;
        int height;

        CardEntry(CodingCardDrawable drawable) {
            this.drawable = drawable;
        }
    }

    private static final Runnable SCAN = () -> {
        sScanScheduled = false;
        sLastScanAt = SystemClock.uptimeMillis();
        Activity act = sActivity.get();
        if (act != null && !act.isFinishing() && !act.isDestroyed() && sResumed) {
            try {
                scan(act);
            } catch (Throwable ignored) {}
        }
    };

    private CodingLinkCardOverlay() {}

    static void onReactResumed(Activity activity) {
        if (activity == null || activity.getWindow() == null) return;
        sActivity = new WeakReference<>(activity);
        sResumed = true;
        View decor = activity.getWindow().getDecorView();
        if (decor != null && !HOOKED.containsKey(decor)) {
            HOOKED.put(decor, Boolean.TRUE);
            ViewTreeObserver vto = decor.getViewTreeObserver();
            vto.addOnGlobalLayoutListener(() -> scheduleScan(0L));
            vto.addOnScrollChangedListener(() -> scheduleScan(120L));
        }
        if (Storage.isPaired(activity)) {
            refreshSessionMetadata(activity, false);
        }
        scheduleScan(120L);
    }

    static void onReactPaused(Activity activity) {
        Activity cur = sActivity.get();
        if (cur == null || cur == activity) {
            sResumed = false;
            MAIN.removeCallbacks(SCAN);
            sScanScheduled = false;
        }
    }

    static void onGatewayRequest(String path, String agentId) {
        if ("/api/openAgentWindowed".equals(path) || "/api/getAgentTranscriptWindow".equals(path)) {
            Activity act = sActivity.get();
            if (act != null && !act.isFinishing() && !act.isDestroyed() && Storage.isPaired(act)) {
                refreshSessionMetadata(act, false);
                scheduleScan(160L);
            }
        }
    }

    private static void scheduleScan(long delayMs) {
        if (!sResumed) return;
        long now = SystemClock.uptimeMillis();
        if (delayMs <= 0L && now - sLastScanAt < MIN_SCAN_INTERVAL_MS) {
            if (!sScanScheduled) {
                sScanScheduled = true;
                MAIN.postDelayed(SCAN, MIN_SCAN_INTERVAL_MS);
            }
            return;
        }
        MAIN.removeCallbacks(SCAN);
        sScanScheduled = true;
        MAIN.postDelayed(SCAN, Math.max(0L, delayMs));
    }

    private static void refreshSessionMetadata(Context context, boolean force) {
        long now = SystemClock.uptimeMillis();
        if (!force && (sSessionFetchInFlight || now - sLastSessionFetchAt < SESSION_TTL_MS)) {
            return;
        }
        if (sSessionFetchInFlight) return;
        sSessionFetchInFlight = true;
        final Context appCtx = context.getApplicationContext();
        IO.execute(() -> {
            try {
                JSONObject pluginsRes = HostApiClient.getPlugins(appCtx);
                JSONArray machines = pluginsRes.optJSONArray("machines");
                String machineId = "";
                if (machines != null) {
                    for (int i = 0; i < machines.length(); i++) {
                        JSONObject m = machines.optJSONObject(i);
                        if (m == null) continue;
                        JSONArray plugs = m.optJSONArray("plugins");
                        if (plugs == null) continue;
                        for (int j = 0; j < plugs.length(); j++) {
                            JSONObject p = plugs.optJSONObject(j);
                            if (p != null && PluginModel.CODING_AGENTS_ID.equalsIgnoreCase(
                                    p.optString("id", p.optString("pluginId", "")))) {
                                machineId = m.optString("machineId", "");
                                break;
                            }
                        }
                        if (!machineId.isEmpty()) break;
                    }
                }
                if (!machineId.isEmpty()) {
                    JSONObject sessRes = HostApiClient.sendPluginCommand(
                            appCtx, machineId, PluginModel.CODING_AGENTS_ID, "sessions.list", new JSONObject());
                    JSONObject data = sessRes.optJSONObject("data");
                    JSONArray list = data != null ? data.optJSONArray("sessions") : sessRes.optJSONArray("sessions");
                    if (list != null && list.length() > 0) {
                        JSONObject chosen = list.optJSONObject(0);
                        for (int i = 0; i < list.length(); i++) {
                            JSONObject cand = list.optJSONObject(i);
                            if (cand == null) continue;
                            String st = cand.optString("status", "");
                            if ("running".equalsIgnoreCase(st)
                                    || "needs_approval".equalsIgnoreCase(st)
                                    || "needs_input".equalsIgnoreCase(st)) {
                                chosen = cand;
                                break;
                            }
                        }
                        if (chosen != null) {
                            String branch = optCleanString(chosen, "branch", "worktreeBranch");
                            if (branch.isEmpty()) {
                                branch = optCleanString(chosen.optJSONObject("worktree"), "branch");
                            }
                            String status = optCleanString(chosen, "status");
                            sLatestSession = new SessionSummary(
                                    optCleanString(chosen, "title"),
                                    optCleanString(chosen, "engine"),
                                    optCleanString(chosen, "repoName"),
                                    branch,
                                    status.isEmpty() ? "idle" : status
                            );
                        }
                    }
                }
                sLastSessionFetchAt = SystemClock.uptimeMillis();
            } catch (Throwable ignored) {
                sLastSessionFetchAt = SystemClock.uptimeMillis();
            } finally {
                sSessionFetchInFlight = false;
                MAIN.post(() -> scheduleScan(0L));
            }
        });
    }

    private static String optCleanString(JSONObject obj, String... keys) {
        if (obj == null || keys == null) return "";
        for (String key : keys) {
            if (key == null || obj.isNull(key)) continue;
            String val = obj.optString(key, "").trim();
            if (!val.isEmpty() && !"null".equalsIgnoreCase(val) && !"undefined".equalsIgnoreCase(val)) {
                return val;
            }
        }
        return "";
    }

    private static EditText findChatComposerInput(Activity act, View root) {
        int screenW = act.getResources().getDisplayMetrics().widthPixels;
        int screenH = act.getResources().getDisplayMetrics().heightPixels;
        float density = Math.max(1f, act.getResources().getDisplayMetrics().density);

        List<EditText> visibleInputs = new ArrayList<>();
        collectVisibleEditTexts(root, visibleInputs);
        if (visibleInputs.size() != 1) return null;

        EditText candidate = visibleInputs.get(0);
        if (candidate.getWidth() < Math.round(120f * density)) return null;
        if (candidate.getHeight() <= 0 || candidate.getHeight() > Math.round(180f * density)) return null;

        int[] loc = new int[2];
        candidate.getLocationOnScreen(loc);
        int top = loc[1];
        int bottom = top + candidate.getHeight();
        if (bottom < screenH * 0.25f || top < Math.round(100f * density)) return null;
        if (loc[0] < 0 || loc[0] + candidate.getWidth() > screenW + Math.round(24f * density)) return null;

        CharSequence hint = candidate.getHint();
        if (hint != null) {
            String h = hint.toString().toLowerCase(Locale.US);
            if (h.contains("search") || h.contains("搜索") || h.contains("搜尋")
                    || h.contains("name") || h.contains("名称") || h.contains("名稱")) {
                return null;
            }
        }
        return candidate;
    }

    private static void collectVisibleEditTexts(View v, List<EditText> out) {
        if (v == null || v.getVisibility() != View.VISIBLE || !v.isShown()) return;
        if (v instanceof EditText) {
            if (v.getWidth() > 0 && v.getHeight() > 0) out.add((EditText) v);
            return;
        }
        if (v instanceof ViewGroup) {
            ViewGroup vg = (ViewGroup) v;
            for (int i = 0; i < vg.getChildCount(); i++) {
                collectVisibleEditTexts(vg.getChildAt(i), out);
            }
        }
    }

    private static void scan(Activity activity) {
        if (!Storage.isPaired(activity)) {
            releaseAll();
            return;
        }
        View decor = activity.getWindow() != null ? activity.getWindow().getDecorView() : null;
        if (!(decor instanceof ViewGroup)) return;

        // Strict active-chat conversation screen guard: never decorate Bot List or Settings screens.
        EditText composer = findChatComposerInput(activity, decor);
        if (composer == null) {
            releaseAll();
            return;
        }

        float density = activity.getResources().getDisplayMetrics().density;
        int screenW = activity.getResources().getDisplayMetrics().widthPixels;
        int screenH = activity.getResources().getDisplayMetrics().heightPixels;
        int minHeaderY = Math.round(96f * density);
        int[] compLoc = new int[2];
        composer.getLocationOnScreen(compLoc);
        int maxComposerY = Math.min(screenH - Math.round(84f * density), compLoc[1] - Math.round(4f * density));

        List<ViewGroup> matched = new ArrayList<>();
        List<String> matchedTitles = new ArrayList<>();
        Rect visRect = new Rect();

        collectCards((ViewGroup) decor, density, screenW, minHeaderY, maxComposerY, visRect, matched, matchedTitles);

        // Restore any cards that scrolled off screen or ceased to match
        Iterator<Map.Entry<ViewGroup, CardEntry>> it = ACTIVE_CARDS.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<ViewGroup, CardEntry> e = it.next();
            ViewGroup vg = e.getKey();
            if (vg == null || !matched.contains(vg) || !vg.isAttachedToWindow()) {
                restoreCard(vg, e.getValue());
                it.remove();
            }
        }

        UiChrome.Palette p = UiChrome.palette(activity);
        boolean chinese = Localize.isChinese(activity);
        SessionSummary sess = sLatestSession;

        for (int i = 0; i < matched.size(); i++) {
            ViewGroup vg = matched.get(i);
            String title = matchedTitles.get(i);
            applyCardOverlay(activity, vg, title, sess, p, chinese);
        }
    }

    private static void collectCards(ViewGroup parent, float density, int screenW, int minHeaderY, int maxComposerY,
                                     Rect visRect, List<ViewGroup> outViews, List<String> outTitles) {
        if (parent == null || parent.getVisibility() != View.VISIBLE) return;

        if (parent.isClickable() && parent.getChildCount() >= 1) {
            int w = parent.getWidth();
            int h = parent.getHeight();
            float dpW = w / Math.max(1f, density);
            float dpH = h / Math.max(1f, density);
            boolean hasChatMargins = w < screenW - Math.round(24f * density);
            if (hasChatMargins && dpW >= 150f && dpW <= 390f && dpH >= 44f && dpH <= 125f) {
                if (parent.getGlobalVisibleRect(visRect)) {
                    int topY = Math.min(visRect.top, visRect.bottom);
                    int botY = Math.max(visRect.top, visRect.bottom);
                    if (topY >= minHeaderY && botY <= maxComposerY && visRect.left <= screenW * 0.25f) {
                        List<String> texts = new ArrayList<>();
                        collectTexts(parent, texts, 0);
                        if (!texts.isEmpty() && !hasProseBlock(texts)) {
                            String primary = firstReadableText(texts);
                            String secondary = findSecondaryCandidate(texts, primary);
                            boolean matched = PluginModel.isCodingLinkCardCandidate(primary, secondary);
                            if (!matched) {
                                outer:
                                for (int a = 0; a < texts.size(); a++) {
                                    String ta = texts.get(a);
                                    if (ta == null || isIconGlyph(ta)) continue;
                                    for (int b = 0; b < texts.size(); b++) {
                                        if (a == b) continue;
                                        String tb = texts.get(b);
                                        if (tb == null || isIconGlyph(tb)) continue;
                                        if (PluginModel.isCodingLinkCardCandidate(ta, tb)) {
                                            primary = ta;
                                            matched = true;
                                            break outer;
                                        }
                                    }
                                }
                            }
                            if (matched) {
                                outViews.add(parent);
                                outTitles.add(primary);
                                return;
                            }
                        }
                    }
                }
            }
        }

        for (int i = 0; i < parent.getChildCount(); i++) {
            View child = parent.getChildAt(i);
            if (child instanceof ViewGroup) {
                collectCards((ViewGroup) child, density, screenW, minHeaderY, maxComposerY, visRect, outViews, outTitles);
            }
        }
    }

    private static boolean isIconGlyph(String item) {
        if (item == null || item.isEmpty()) return false;
        if (Character.codePointCount(item, 0, item.length()) == 1) {
            int cp = item.codePointAt(0);
            if ((cp >= 0xE000 && cp <= 0xF8FF) || (cp >= 0xF0000 && cp <= 0x10FFFF)) return true;
            if (!Character.isLetterOrDigit(cp)) return true;
        }
        return false;
    }

    private static boolean hasProseBlock(List<String> texts) {
        for (String item : texts) {
            if (item == null || isIconGlyph(item)) continue;
            if (item.length() > 64 || item.indexOf('\n') >= 0) return true;
        }
        return false;
    }

    private static String firstReadableText(List<String> texts) {
        for (String item : texts) {
            if (item == null || item.isEmpty() || isIconGlyph(item)) {
                continue;
            }
            return item;
        }
        return texts.get(0);
    }

    private static String findSecondaryCandidate(List<String> texts, String primary) {
        for (String item : texts) {
            if (item == null || item.isEmpty() || isIconGlyph(item)) continue;
            String lower = item.toLowerCase(Locale.US);
            if (lower.contains("/plugin-ui/coding-agents") || lower.contains("coding-workbench")) {
                return item;
            }
        }
        for (String item : texts) {
            if (item == null || item.isEmpty() || isIconGlyph(item)) continue;
            if (!item.equals(primary)) return item;
        }
        return "";
    }

    private static void collectTexts(View view, List<String> out, int depth) {
        if (view == null || depth > 8 || out.size() >= 6) return;
        if (view instanceof TextView) {
            CharSequence cs = ((TextView) view).getText();
            if (cs != null) {
                String s = cs.toString().trim();
                if (!s.isEmpty()) out.add(s);
            }
        }
        CharSequence desc = view.getContentDescription();
        if (desc != null && !(view instanceof ViewGroup && ((ViewGroup) view).isClickable() && depth == 0)) {
            String d = desc.toString().trim();
            if (!d.isEmpty() && !out.contains(d) && d.contains("/plugin-ui/")) {
                out.add(d);
            }
        }
        if (view instanceof ViewGroup) {
            ViewGroup vg = (ViewGroup) view;
            for (int i = 0; i < vg.getChildCount(); i++) {
                collectTexts(vg.getChildAt(i), out, depth + 1);
            }
        }
    }

    private static void applyCardOverlay(Context ctx, ViewGroup vg, String rnTitle,
                                         SessionSummary sess, UiChrome.Palette p, boolean chinese) {
        CardEntry entry = ACTIVE_CARDS.get(vg);
        int w = vg.getWidth();
        int h = vg.getHeight();
        if (w <= 0 || h <= 0) return;

        if (entry == null) {
            entry = new CardEntry(new CodingCardDrawable(ctx));
            ACTIVE_CARDS.put(vg, entry);
            try {
                vg.getOverlay().add(entry.drawable);
            } catch (Throwable ignored) {}
        }

        for (int i = 0; i < vg.getChildCount(); i++) {
            View child = vg.getChildAt(i);
            if (child.getVisibility() == View.VISIBLE) {
                child.setVisibility(View.INVISIBLE);
                boolean tracked = false;
                for (WeakReference<View> ref : entry.hiddenChildren) {
                    if (ref.get() == child) { tracked = true; break; }
                }
                if (!tracked) entry.hiddenChildren.add(new WeakReference<>(child));
            }
        }

        String displayTitle = resolveCardTitle(rnTitle, sess, chinese);
        String subtitle = resolveCardSubtitle(sess, chinese);
        String statusText = resolveStatusLabel(sess != null ? sess.status : "ready", chinese);
        int statusTone = resolveStatusTone(sess != null ? sess.status : "ready", p);

        entry.width = w;
        entry.height = h;
        entry.drawable.setBounds(0, 0, w, h);
        entry.drawable.update(p, chinese, displayTitle, subtitle, statusText, statusTone);
    }

    private static void restoreCard(ViewGroup vg, CardEntry entry) {
        if (entry == null) return;
        for (WeakReference<View> ref : entry.hiddenChildren) {
            View v = ref.get();
            if (v != null && v.getVisibility() == View.INVISIBLE) {
                try { v.setVisibility(View.VISIBLE); } catch (Throwable ignored) {}
            }
        }
        if (vg != null) {
            try { vg.getOverlay().remove(entry.drawable); } catch (Throwable ignored) {}
        }
    }

    private static void releaseAll() {
        Iterator<Map.Entry<ViewGroup, CardEntry>> it = ACTIVE_CARDS.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<ViewGroup, CardEntry> e = it.next();
            restoreCard(e.getKey(), e.getValue());
            it.remove();
        }
    }

    private static String resolveCardTitle(String rnTitle, SessionSummary sess, boolean chinese) {
        if (sess != null && sess.title != null && !sess.title.trim().isEmpty()) {
            return sess.title.trim();
        }
        if (rnTitle != null && !rnTitle.trim().isEmpty()) {
            return rnTitle.trim();
        }
        return chinese ? "打开编码工作台" : "Open Coding Workbench";
    }

    private static String resolveCardSubtitle(SessionSummary sess, boolean chinese) {
        if (sess != null) {
            StringBuilder sb = new StringBuilder();
            String eng = prettyEngine(sess.engine);
            if (!eng.isEmpty()) sb.append(eng);
            if (sess.repoName != null && !sess.repoName.isEmpty()) {
                if (sb.length() > 0) sb.append(" · ");
                sb.append(sess.repoName);
            }
            if (sess.branch != null && !sess.branch.isEmpty()) {
                if (sb.length() > 0) sb.append(" · ");
                sb.append(sess.branch);
            }
            if (sb.length() > 0) return sb.toString();
        }
        return chinese ? "本地编码代理 · 点击进入工作台" : "Coding Agent · Tap to open workbench";
    }

    private static String prettyEngine(String engine) {
        if (engine == null) return "";
        String low = engine.trim().toLowerCase(Locale.US);
        if ("claude".equals(low)) return "Claude Code";
        if ("codex".equals(low)) return "Codex";
        if ("antigravity".equals(low)) return "Antigravity";
        return engine.trim();
    }

    private static String resolveStatusLabel(String status, boolean chinese) {
        String low = status == null ? "" : status.trim().toLowerCase(Locale.US);
        if ("running".equals(low) || "starting".equals(low)) return chinese ? "运行中" : "Running";
        if ("needs_approval".equals(low)) return chinese ? "待审批" : "Approve";
        if ("needs_input".equals(low)) return chinese ? "待输入" : "Input";
        if ("completed".equals(low)) return chinese ? "已完成" : "Done";
        if ("failed".equals(low)) return chinese ? "失败" : "Failed";
        return chinese ? "就绪" : "Ready";
    }

    private static int resolveStatusTone(String status, UiChrome.Palette p) {
        String low = status == null ? "" : status.trim().toLowerCase(Locale.US);
        if ("needs_approval".equals(low) || "needs_input".equals(low)) return p.warning;
        if ("failed".equals(low)) return p.danger;
        if ("running".equals(low) || "starting".equals(low) || "completed".equals(low) || "idle".equals(low) || "ready".equals(low)) {
            return p.success;
        }
        return p.blueAccent;
    }

    /** Crisp vector Coding Task Card drawn directly inside the RN link wrapper's ViewGroupOverlay. */
    private static final class CodingCardDrawable extends Drawable {
        private final float mDensity;
        private final Paint mCardFill = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mCardStroke = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mIconBg = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mIconStroke = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mGlyphStroke = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mExpFill = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mExpStroke = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mStatusFill = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mStatusDot = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mChevronPaint = new Paint(Paint.ANTI_ALIAS_FLAG);

        private final TextPaint mTitlePaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
        private final TextPaint mSubPaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
        private final TextPaint mExpTextPaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
        private final TextPaint mStatusTextPaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);

        private boolean mChinese = true;
        private String mTitle = "";
        private String mSubtitle = "";
        private String mStatusText = "";
        private int mStatusColor = 0xFF16A34A;

        CodingCardDrawable(Context ctx) {
            mDensity = ctx.getResources().getDisplayMetrics().density;
            mCardStroke.setStyle(Paint.Style.STROKE);
            mIconStroke.setStyle(Paint.Style.STROKE);
            mExpStroke.setStyle(Paint.Style.STROKE);
            mGlyphStroke.setStyle(Paint.Style.STROKE);
            mGlyphStroke.setStrokeCap(Paint.Cap.ROUND);
            mGlyphStroke.setStrokeJoin(Paint.Join.ROUND);
            mChevronPaint.setStyle(Paint.Style.STROKE);
            mChevronPaint.setStrokeCap(Paint.Cap.ROUND);
            mChevronPaint.setStrokeJoin(Paint.Join.ROUND);

            mTitlePaint.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
            mTitlePaint.setTextSize(13.8f * mDensity);
            mSubPaint.setTextSize(11.3f * mDensity);
            mExpTextPaint.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
            mExpTextPaint.setTextSize(9.5f * mDensity);
            mStatusTextPaint.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
            mStatusTextPaint.setTextSize(9.8f * mDensity);
        }

        void update(UiChrome.Palette p, boolean chinese, String title, String subtitle, String statusText, int statusColor) {
            mChinese = chinese;
            mTitle = title;
            mSubtitle = subtitle;
            mStatusText = statusText;
            mStatusColor = statusColor;

            mCardFill.setColor(p.dark ? 0xFF1B1C20 : 0xFFFFFFFF);
            mCardStroke.setColor(p.border);
            mCardStroke.setStrokeWidth(Math.max(1f, 1.0f * mDensity));

            mIconBg.setColor(p.dark ? 0xFF282A30 : 0xFFF3F4F6);
            mIconStroke.setColor(p.border);
            mIconStroke.setStrokeWidth(Math.max(1f, 0.8f * mDensity));

            mGlyphStroke.setColor(p.textPrimary);
            mGlyphStroke.setStrokeWidth(1.75f * mDensity);

            mExpFill.setColor(p.dark ? 0x26FBBF24 : 0x1AD97706);
            mExpStroke.setColor(p.dark ? 0x66FBBF24 : 0x44D97706);
            mExpStroke.setStrokeWidth(Math.max(0.8f, 0.75f * mDensity));
            mExpTextPaint.setColor(p.warning);

            mStatusFill.setColor((statusColor & 0x00FFFFFF) | (p.dark ? 0x24000000 : 0x18000000));
            mStatusDot.setColor(statusColor);
            mStatusTextPaint.setColor(statusColor);

            mTitlePaint.setColor(p.textPrimary);
            mSubPaint.setColor(p.textSecondary);
            mChevronPaint.setColor(p.textMuted);
            mChevronPaint.setStrokeWidth(1.7f * mDensity);
            invalidateSelf();
        }

        private float dp(float v) {
            return v * mDensity;
        }

        @Override
        public void draw(Canvas canvas) {
            Rect b = getBounds();
            if (b.width() <= 0 || b.height() <= 0) return;

            float pad = dp(1f);
            RectF cardRect = new RectF(b.left + pad, b.top + pad, b.right - pad, b.bottom - pad);
            float radius = dp(15f);
            canvas.drawRoundRect(cardRect, radius, radius, mCardFill);
            canvas.drawRoundRect(cardRect, radius, radius, mCardStroke);

            boolean compactWidth = b.width() < dp(260f);
            float iconSize = dp(compactWidth ? 34f : 38f);
            float iconLeft = cardRect.left + dp(compactWidth ? 9f : 12f);
            float iconTop = cardRect.centerY() - iconSize * 0.5f;
            RectF iconRect = new RectF(iconLeft, iconTop, iconLeft + iconSize, iconTop + iconSize);
            canvas.drawRoundRect(iconRect, dp(10f), dp(10f), mIconBg);
            canvas.drawRoundRect(iconRect, dp(10f), dp(10f), mIconStroke);

            // Terminal `>_` vector glyph inside iconRect
            float gx = iconRect.centerX();
            float gy = iconRect.centerY();
            float gScale = compactWidth ? 0.9f : 1.0f;
            Path term = new Path();
            term.moveTo(gx - dp(7f * gScale), gy - dp(4.5f * gScale));
            term.lineTo(gx - dp(2.2f * gScale), gy);
            term.lineTo(gx - dp(7f * gScale), gy + dp(4.5f * gScale));
            canvas.drawPath(term, mGlyphStroke);
            canvas.drawLine(gx + dp(0.5f * gScale), gy + dp(4.5f * gScale), gx + dp(7.2f * gScale), gy + dp(4.5f * gScale), mGlyphStroke);

            // Trailing chevron
            float chevX = cardRect.right - dp(compactWidth ? 11f : 15f);
            float chevY = cardRect.centerY();
            Path chev = new Path();
            chev.moveTo(chevX - dp(2.3f), chevY - dp(4.2f));
            chev.lineTo(chevX + dp(2.0f), chevY);
            chev.lineTo(chevX - dp(2.3f), chevY + dp(4.2f));
            canvas.drawPath(chev, mChevronPaint);

            float contentLeft = iconRect.right + dp(compactWidth ? 8.5f : 11f);
            float contentRight = cardRect.right - dp(compactWidth ? 18f : 26f);
            float availW = Math.max(dp(40f), contentRight - contentLeft);

            // Compute top pills width: [实验] (only when wide enough) + [status]
            String expLabel = mChinese ? "实验" : "Exp";
            float expPadH = dp(5f);
            float expW = mExpTextPaint.measureText(expLabel) + expPadH * 2f;
            float pillH = dp(15.5f);

            float stPadLeft = dp(10.5f);
            float stPadRight = dp(5.5f);
            float stW = mStatusTextPaint.measureText(mStatusText) + stPadLeft + stPadRight;
            float pillsTotalW = (compactWidth ? 0f : expW + dp(4f)) + stW + dp(4f);

            float topBaseline = cardRect.centerY() - dp(3.5f);
            float maxTitleW = Math.max(dp(40f), availW - pillsTotalW);
            CharSequence clippedTitle = TextUtils.ellipsize(mTitle, mTitlePaint, maxTitleW, TextUtils.TruncateAt.END);
            canvas.drawText(clippedTitle, 0, clippedTitle.length(), contentLeft, topBaseline, mTitlePaint);

            // Draw [status] pill flush right, and [实验] left of it when width >= 260dp
            float stRight = contentRight;
            float stLeft = Math.max(contentLeft + dp(40f), stRight - stW);
            float pillTop = topBaseline - dp(11.5f);
            RectF stRect = new RectF(stLeft, pillTop, stRight, pillTop + pillH);
            canvas.drawRoundRect(stRect, pillH * 0.5f, pillH * 0.5f, mStatusFill);
            canvas.drawCircle(stRect.left + dp(5.5f), stRect.centerY(), dp(2.0f), mStatusDot);
            Paint.FontMetrics stFm = mStatusTextPaint.getFontMetrics();
            float stBase = stRect.centerY() - (stFm.ascent + stFm.descent) * 0.5f;
            canvas.drawText(mStatusText, stRect.left + stPadLeft, stBase, mStatusTextPaint);

            if (!compactWidth) {
                float expRight = stRect.left - dp(4f);
                float expLeft = expRight - expW;
                if (expLeft > contentLeft + dp(30f)) {
                    RectF expRect = new RectF(expLeft, pillTop, expRight, pillTop + pillH);
                    canvas.drawRoundRect(expRect, pillH * 0.5f, pillH * 0.5f, mExpFill);
                    canvas.drawRoundRect(expRect, pillH * 0.5f, pillH * 0.5f, mExpStroke);
                    Paint.FontMetrics expFm = mExpTextPaint.getFontMetrics();
                    float expBase = expRect.centerY() - (expFm.ascent + expFm.descent) * 0.5f;
                    canvas.drawText(expLabel, expRect.left + expPadH, expBase, mExpTextPaint);
                }
            }

            // Subtitle metadata row (prefix 实验 · on compact cards so experimental tag is always visible)
            String subText = compactWidth
                    ? ((mChinese ? "实验 · " : "Exp · ") + mSubtitle)
                    : mSubtitle;
            float subBaseline = cardRect.centerY() + dp(13.5f);
            CharSequence clippedSub = TextUtils.ellipsize(subText, mSubPaint, availW, TextUtils.TruncateAt.END);
            canvas.drawText(clippedSub, 0, clippedSub.length(), contentLeft, subBaseline, mSubPaint);
        }

        @Override public void setAlpha(int alpha) {}
        @Override public void setColorFilter(ColorFilter colorFilter) {}
        @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
    }
}
