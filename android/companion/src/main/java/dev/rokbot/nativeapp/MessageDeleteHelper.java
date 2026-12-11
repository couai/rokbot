package dev.rokbot.nativeapp;

import android.app.Activity;
import android.graphics.Matrix;
import android.graphics.Rect;
import android.graphics.RectF;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Pure parsing, bubble text capture (supporting inverted RN FlatLists),
 * and upstream Compose sheet detection for chat message deletion.
 */
final class MessageDeleteHelper {
    static final class MessageEntry {
        final String id;
        final String kind;
        final String role;
        final String text;
        final long timestampMs;
        final String senderName;

        MessageEntry(String id, String kind, String role, String text, long timestampMs, String senderName) {
            this.id = id != null ? id : "";
            this.kind = kind != null ? kind : "";
            this.role = role != null ? role : "";
            this.text = text != null ? text : "";
            this.timestampMs = timestampMs;
            this.senderName = senderName != null ? senderName : "";
        }
    }

    static final class UpstreamSheetInfo {
        final View rootDecor;
        final View closeScrimView;
        final int sheetTopPx;

        UpstreamSheetInfo(View rootDecor, View closeScrimView, int sheetTopPx) {
            this.rootDecor = rootDecor;
            this.closeScrimView = closeScrimView;
            this.sheetTopPx = sheetTopPx;
        }
    }

    private static volatile String sActiveAgentId = "";
    private static volatile String sLastTouchedText = "";
    private static volatile long sLastTouchAtMs = 0L;

    private static final long TOUCH_CAPTURE_TTL_MS = 12_000L;
    private static final int MAX_SHEET_SCAN_DEPTH = 32;
    private static final int MAX_SHEET_SCAN_NODES = 600;

    private MessageDeleteHelper() {}

    static void onGatewayRequest(String path, String agentId) {
        if (path == null || agentId == null) return;
        String clean = agentId.trim();
        if (clean.isEmpty() || clean.length() > 256) return;
        if ("/api/openAgentWindowed".equals(path)
                || "/api/getAgentTranscriptWindow".equals(path)
                || "/api/sendPrompt".equals(path)
                || "/api/markAgentViewed".equals(path)) {
            sActiveAgentId = clean;
        }
    }

    static String activeAgentId() {
        String id = sActiveAgentId;
        if (id != null && !id.isEmpty()) return id;
        return GatewayEndpointRouter.getLastAgentId();
    }

    static String lastTouchedText() {
        if (System.currentTimeMillis() - sLastTouchAtMs > TOUCH_CAPTURE_TTL_MS) {
            return "";
        }
        return sLastTouchedText != null ? sLastTouchedText : "";
    }

    static void clearLastTouchedText() {
        sLastTouchedText = "";
        sLastTouchAtMs = 0L;
    }

    static void onChatTouchDown(Activity activity, View decor, float rawX, float rawY) {
        if (activity == null || decor == null) return;
        if (RokBotBootstrap.findSingleChatComposerInput(activity, decor) == null) return;
        String captured = captureMessageTextAtPoint(decor, rawX, rawY);
        sLastTouchedText = captured;
        sLastTouchAtMs = System.currentTimeMillis();
    }

    static List<MessageEntry> parseMessages(JSONArray arr) {
        if (arr == null || arr.length() == 0) return Collections.emptyList();
        List<MessageEntry> out = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject obj = arr.optJSONObject(i);
            if (obj == null) continue;
            String id = UiChrome.jsonStr(obj, "id").trim();
            if (id.isEmpty()) continue;
            String kind = UiChrome.jsonStr(obj, "kind").trim();
            String role = UiChrome.jsonStr(obj, "role").trim();
            String text = UiChrome.jsonStr(obj, "text").trim();
            String senderName = UiChrome.jsonStr(obj, "senderName").trim();
            long ts = obj.optLong("timestampMs", 0L);
            if (ts <= 0L) ts = obj.optLong("createdAtMs", 0L);
            out.add(new MessageEntry(id, kind, role, text, ts, senderName));
        }
        return out;
    }

    static MessageEntry matchMessageEntry(List<MessageEntry> messages, String pressedText) {
        if (messages == null || messages.isEmpty()) return null;
        String target = normalizeText(pressedText);
        if (target.isEmpty()) return null;

        List<MessageEntry> exact = new ArrayList<>();
        for (MessageEntry m : messages) {
            if (normalizeText(m.text).equals(target)) exact.add(m);
        }
        if (exact.size() == 1) return exact.get(0);
        if (exact.size() > 1) return null;

        String lowTarget = target.toLowerCase(Locale.US);
        List<MessageEntry> ci = new ArrayList<>();
        for (MessageEntry m : messages) {
            if (normalizeText(m.text).toLowerCase(Locale.US).equals(lowTarget)) ci.add(m);
        }
        if (ci.size() == 1) return ci.get(0);
        if (ci.size() > 1) return null;

        if (lowTarget.length() >= 4) {
            List<MessageEntry> partial = new ArrayList<>();
            for (MessageEntry m : messages) {
                String cand = normalizeText(m.text).toLowerCase(Locale.US);
                if (!cand.isEmpty() && (cand.contains(lowTarget) || lowTarget.contains(cand))) {
                    partial.add(m);
                }
            }
            if (partial.size() == 1) return partial.get(0);
        }
        return null;
    }

    static String normalizeText(String raw) {
        if (raw == null) return "";
        return raw.replaceAll("\\s+", " ").trim();
    }

    /**
     * Transforms [0, 0, w, h] through ancestor View matrices so inverted RN FlatLists (scaleY=-1)
     * produce exact screen coordinates.
     */
    static Rect getTransformedScreenRect(View v) {
        if (v == null || v.getWidth() <= 0 || v.getHeight() <= 0) return null;
        RectF r = new RectF(0f, 0f, v.getWidth(), v.getHeight());
        View cur = v;
        View root = v;
        int guard = 0;
        while (cur != null && guard++ < 96) {
            Matrix m = cur.getMatrix();
            if (m != null && !m.isIdentity()) {
                m.mapRect(r);
            }
            ViewParent vp = cur.getParent();
            if (!(vp instanceof View)) {
                root = cur;
                break;
            }
            View p = (View) vp;
            r.offset(cur.getLeft() - p.getScrollX(), cur.getTop() - p.getScrollY());
            cur = p;
        }
        if (root != null) {
            int[] rootLoc = new int[2];
            root.getLocationOnScreen(rootLoc);
            r.offset(rootLoc[0], rootLoc[1]);
        }
        return new Rect(Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom));
    }

    static String captureMessageTextAtPoint(View decor, float rawX, float rawY) {
        if (decor == null) return "";
        float density = RokBotBootstrap.resolveDensity(decor);
        View hitContainer = findBubbleContainerRecursive(decor, rawX, rawY, density, false, 0);
        if (hitContainer == null) return "";
        List<TextSnippet> snippets = new ArrayList<>();
        collectTextSnippets(hitContainer, snippets, 0, new int[1]);
        if (snippets.isEmpty()) return "";
        Collections.sort(snippets, Comparator.comparingInt(s -> s.rect.top));
        StringBuilder sb = new StringBuilder();
        for (TextSnippet s : snippets) {
            if (looksLikeTimestampOrCounter(s.text)) continue;
            if (sb.length() > 0) sb.append(' ');
            sb.append(s.text);
        }
        return normalizeText(sb.toString());
    }

    private static View findBubbleContainerRecursive(View v, float rawX, float rawY, float density,
                                                     boolean insideScroll, int depth) {
        if (v == null || depth > 48 || v.getVisibility() != View.VISIBLE || !v.isShown() || v.getAlpha() <= 0.05f) {
            return null;
        }
        Rect r = getTransformedScreenRect(v);
        if (r == null || !r.contains(Math.round(rawX), Math.round(rawY))) return null;

        boolean nowInsideScroll = insideScroll || (RokBotBootstrap.isScrollableContainer(v) && !(v instanceof android.widget.HorizontalScrollView));
        if (v instanceof ViewGroup && depth < 48) {
            ViewGroup vg = (ViewGroup) v;
            for (int i = vg.getChildCount() - 1; i >= 0; i--) {
                View child = vg.getChildAt(i);
                View found = findBubbleContainerRecursive(child, rawX, rawY, density, nowInsideScroll, depth + 1);
                if (found != null) return found;
            }
        }

        if (nowInsideScroll && (v.isClickable() || v.hasOnClickListeners() || v instanceof TextView)) {
            float dpW = r.width() / density;
            float dpH = r.height() / density;
            float dpTop = r.top / density;
            if (dpTop >= 80f && dpW >= 32f && dpH >= 24f && dpH <= 640f) {
                List<TextSnippet> snippets = new ArrayList<>();
                collectTextSnippets(v, snippets, 0, new int[1]);
                for (TextSnippet s : snippets) {
                    if (!looksLikeTimestampOrCounter(s.text)) {
                        return v;
                    }
                }
            }
        }
        return null;
    }

    private static final class TextSnippet {
        final String text;
        final Rect rect;

        TextSnippet(String text, Rect rect) {
            this.text = text;
            this.rect = rect;
        }
    }

    private static void collectTextSnippets(View v, List<TextSnippet> out, int depth, int[] visited) {
        if (v == null || depth > 12 || visited[0] >= 64 || v.getVisibility() != View.VISIBLE || v.getAlpha() <= 0.05f) {
            return;
        }
        visited[0]++;
        if (v instanceof TextView) {
            CharSequence cs = ((TextView) v).getText();
            if (cs != null) {
                String t = cs.toString().trim();
                if (!t.isEmpty()) {
                    Rect r = getTransformedScreenRect(v);
                    if (r != null) out.add(new TextSnippet(t, r));
                }
            }
        }
        if (v instanceof ViewGroup && depth < 12) {
            ViewGroup vg = (ViewGroup) v;
            for (int i = 0; i < vg.getChildCount(); i++) {
                collectTextSnippets(vg.getChildAt(i), out, depth + 1, visited);
            }
        }
    }

    private static boolean looksLikeTimestampOrCounter(String s) {
        if (s == null) return true;
        String t = s.trim();
        if (t.isEmpty()) return true;
        if (t.matches("^\\d{1,2}:\\d{2}(\\s?[APap][Mm])?$")) return true;
        if (t.matches("^\\d{1,3}$")) return true;
        return false;
    }

    /**
     * Scans active application windows via WindowManagerGlobal to find the upstream
     * RN message action bottom sheet (Reply / Mark as unread / Copy / Select Text).
     */
    static UpstreamSheetInfo detectUpstreamMessageSheet(Activity activity) {
        if (activity == null) return null;
        View activityDecor = activity.getWindow() != null ? activity.getWindow().getDecorView() : null;
        List<View> windowRoots = getApplicationWindowViews();
        if (windowRoots.isEmpty()) return null;

        String pkg = activity.getPackageName();
        for (int i = windowRoots.size() - 1; i >= 0; i--) {
            View root = windowRoots.get(i);
            if (root == null || root == activityDecor || root.getVisibility() != View.VISIBLE) continue;
            if (root.getContext() != null && pkg != null && !pkg.equals(root.getContext().getPackageName())) {
                continue;
            }
            String desc = root.getContentDescription() != null ? root.getContentDescription().toString() : "";
            if ("msg_delete_action_dock".equals(desc) || "msg_delete_multi_sheet".equals(desc)) {
                continue;
            }
            SheetScanState state = new SheetScanState();
            scanSheetRoot(root, state, 0, new int[1]);
            if (state.isUpstreamMessageMenu()) {
                int topPx = state.resolveSheetTopPx(root.getHeight(), RokBotBootstrap.resolveDensity(root));
                return new UpstreamSheetInfo(root, state.closeScrimView, topPx);
            }
        }
        return null;
    }

    private static final class SheetScanState {
        boolean hasReply;
        boolean hasCopy;
        boolean hasSelectText;
        boolean hasMarkUnread;
        boolean hasOurDockMarker;
        View closeScrimView;
        int dragHandleBottom = -1;
        int interopTopPx = Integer.MAX_VALUE;
        int minActionTop = Integer.MAX_VALUE;

        boolean isUpstreamMessageMenu() {
            if (hasOurDockMarker) return false;
            return (hasReply && hasCopy) || (hasCopy && hasSelectText) || (hasReply && hasMarkUnread);
        }

        int resolveSheetTopPx(int screenH, float density) {
            if (closeScrimView != null && closeScrimView.getHeight() > 0 && closeScrimView.getHeight() < screenH) {
                return closeScrimView.getHeight();
            }
            if (interopTopPx < screenH && interopTopPx > 120) {
                return Math.max(0, interopTopPx - Math.round(48f * density));
            }
            if (dragHandleBottom > 0) {
                return Math.max(0, dragHandleBottom - Math.round(24f * density));
            }
            if (minActionTop < screenH && minActionTop > 120) {
                return Math.max(0, minActionTop - Math.round(92f * density));
            }
            return Math.round(screenH * 0.5f);
        }
    }

    private static void scanSheetRoot(View v, SheetScanState state, int depth, int[] visited) {
        if (v == null || depth > MAX_SHEET_SCAN_DEPTH || visited[0] >= MAX_SHEET_SCAN_NODES || v.getVisibility() != View.VISIBLE) {
            return;
        }
        visited[0]++;
        String clsName = v.getClass().getName();
        if (clsName.startsWith("androidx.compose.ui.viewinterop.") || v instanceof android.widget.ScrollView) {
            Rect ir = getTransformedScreenRect(v);
            if (ir != null && ir.top > 120 && ir.top < state.interopTopPx) {
                state.interopTopPx = ir.top;
            }
        }
        CharSequence cd = v.getContentDescription();
        if (cd != null) {
            String cds = cd.toString().trim();
            if ("msg_delete_action_dock".equals(cds) || "msg_delete_multi_sheet".equals(cds)) {
                state.hasOurDockMarker = true;
                return;
            }
            if ("Close sheet".equalsIgnoreCase(cds) || "关闭".equals(cds)) {
                if (state.closeScrimView == null && v.isClickable()) {
                    state.closeScrimView = v;
                }
            }
            if ("Drag handle".equalsIgnoreCase(cds)) {
                Rect hr = getTransformedScreenRect(v);
                if (hr != null) state.dragHandleBottom = hr.bottom;
            }
        }

        String txt = RokBotBootstrap.extractViewText(v);
        if (txt != null && !txt.isEmpty()) {
            String low = txt.trim().toLowerCase(Locale.US);
            if ("reply".equals(low) || "回复".equals(txt.trim()) || "回覆".equals(txt.trim())) {
                state.hasReply = true;
                Rect r = getTransformedScreenRect(v);
                if (r != null && r.top < state.minActionTop) state.minActionTop = r.top;
            } else if ("copy".equals(low) || "复制".equals(txt.trim()) || "複製".equals(txt.trim())) {
                state.hasCopy = true;
                Rect r = getTransformedScreenRect(v);
                if (r != null && r.top < state.minActionTop) state.minActionTop = r.top;
            } else if ("select text".equals(low) || "选择文本".equals(txt.trim()) || "選擇文字".equals(txt.trim())) {
                state.hasSelectText = true;
            } else if ("mark as unread".equals(low) || "mark unread".equals(low)
                    || "标为未读".equals(txt.trim()) || "標為未讀".equals(txt.trim())) {
                state.hasMarkUnread = true;
            }
        }

        if (v instanceof ViewGroup && depth < MAX_SHEET_SCAN_DEPTH) {
            ViewGroup vg = (ViewGroup) v;
            for (int i = 0; i < vg.getChildCount(); i++) {
                scanSheetRoot(vg.getChildAt(i), state, depth + 1, visited);
                if (state.hasOurDockMarker) return;
            }
        }
    }

    @SuppressWarnings("unchecked")
    private static List<View> getApplicationWindowViews() {
        List<View> out = new ArrayList<>();
        try {
            Class<?> wmgCls = Class.forName("android.view.WindowManagerGlobal");
            Method getInst = wmgCls.getMethod("getInstance");
            Object wmg = getInst.invoke(null);
            if (wmg == null) return out;
            try {
                Method getViews = wmgCls.getMethod("getWindowViews");
                Object list = getViews.invoke(wmg);
                if (list instanceof List<?>) {
                    for (Object item : (List<?>) list) {
                        if (item instanceof View) out.add((View) item);
                    }
                    if (!out.isEmpty()) return out;
                }
            } catch (Throwable ignored) {}
            try {
                Field f = wmgCls.getDeclaredField("mViews");
                f.setAccessible(true);
                Object views = f.get(wmg);
                if (views instanceof List<?>) {
                    for (Object item : (List<?>) views) {
                        if (item instanceof View) out.add((View) item);
                    }
                } else if (views instanceof View[]) {
                    for (View item : (View[]) views) {
                        if (item != null) out.add(item);
                    }
                }
            } catch (Throwable ignored) {}
        } catch (Throwable ignored) {}
        return out;
    }

    static Set<String> idSetOf(List<MessageEntry> entries) {
        Set<String> set = new HashSet<>();
        if (entries != null) {
            for (MessageEntry e : entries) {
                if (!e.id.isEmpty()) set.add(e.id);
            }
        }
        return set;
    }
}
