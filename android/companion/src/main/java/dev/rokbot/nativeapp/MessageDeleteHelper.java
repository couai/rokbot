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
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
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
        final android.widget.ScrollView scrollView;
        final android.widget.FrameLayout sheetFrame;
        final ViewGroup contentView;
        final List<View> emojiViews;
        final View replyCardView;
        final View copyCardView;
        final View reportCardView;
        final int cardBgColor;
        final boolean isFloatingPopover;

        UpstreamSheetInfo(View rootDecor, View closeScrimView, int sheetTopPx,
                          android.widget.ScrollView scrollView,
                          android.widget.FrameLayout sheetFrame,
                          ViewGroup contentView,
                          List<View> emojiViews,
                          View replyCardView,
                          View copyCardView,
                          View reportCardView,
                          int cardBgColor) {
            this(rootDecor, closeScrimView, sheetTopPx, scrollView, sheetFrame, contentView,
                    emojiViews, replyCardView, copyCardView, reportCardView, cardBgColor, false);
        }

        UpstreamSheetInfo(View rootDecor, View closeScrimView, int sheetTopPx,
                          android.widget.ScrollView scrollView,
                          android.widget.FrameLayout sheetFrame,
                          ViewGroup contentView,
                          List<View> emojiViews,
                          View replyCardView,
                          View copyCardView,
                          View reportCardView,
                          int cardBgColor,
                          boolean isFloatingPopover) {
            this.rootDecor = rootDecor;
            this.closeScrimView = closeScrimView;
            this.sheetTopPx = sheetTopPx;
            this.scrollView = scrollView;
            this.sheetFrame = sheetFrame;
            this.contentView = contentView;
            this.emojiViews = emojiViews != null ? emojiViews : Collections.emptyList();
            this.replyCardView = replyCardView;
            this.copyCardView = copyCardView;
            this.reportCardView = reportCardView;
            this.cardBgColor = cardBgColor;
            this.isFloatingPopover = isFloatingPopover;
        }
    }

    static final class ChatRowHit {
        final View rowView;
        final Rect screenRect;
        final Rect bubbleRect;
        final String text;
        final boolean isLeftSide;
        final boolean hasMedia;

        ChatRowHit(View rowView, Rect screenRect, Rect bubbleRect, String text, boolean isLeftSide) {
            this(rowView, screenRect, bubbleRect, text, isLeftSide, false);
        }

        ChatRowHit(View rowView, Rect screenRect, Rect bubbleRect, String text, boolean isLeftSide, boolean hasMedia) {
            this.rowView = rowView;
            this.screenRect = screenRect;
            this.bubbleRect = bubbleRect;
            this.text = text != null ? text : "";
            this.isLeftSide = isLeftSide;
            this.hasMedia = hasMedia;
        }
    }

    static final class TouchTargetSnapshot {
        final String text;
        final boolean isLeftSide;
        final boolean hasMedia;
        final String aboveText;
        final String belowText;
        final List<ChatRowHit> visibleRows;
        final int touchedRowIndex;

        TouchTargetSnapshot(String text, boolean isLeftSide, boolean hasMedia,
                            String aboveText, String belowText,
                            List<ChatRowHit> visibleRows, int touchedRowIndex) {
            this.text = text != null ? text : "";
            this.isLeftSide = isLeftSide;
            this.hasMedia = hasMedia;
            this.aboveText = aboveText != null ? aboveText : "";
            this.belowText = belowText != null ? belowText : "";
            this.visibleRows = visibleRows != null ? visibleRows : Collections.emptyList();
            this.touchedRowIndex = touchedRowIndex;
        }
    }

    private static volatile String sActiveAgentId = "";
    private static volatile String sLastTouchedText = "";
    private static volatile TouchTargetSnapshot sLastTouchSnapshot = null;
    private static volatile long sLastTouchAtMs = 0L;

    private static final long TOUCH_CAPTURE_TTL_MS = 12_000L;
    private static final int MAX_SHEET_SCAN_DEPTH = 48;
    private static final int MAX_SHEET_SCAN_NODES = 1200;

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

    static TouchTargetSnapshot lastTouchSnapshot() {
        if (System.currentTimeMillis() - sLastTouchAtMs > TOUCH_CAPTURE_TTL_MS) {
            return null;
        }
        return sLastTouchSnapshot;
    }

    static void clearLastTouchedText() {
        sLastTouchedText = "";
        sLastTouchSnapshot = null;
        sLastTouchAtMs = 0L;
    }

    static void onChatTouchDown(Activity activity, View decor, float rawX, float rawY) {
        if (activity == null || decor == null) return;
        if (RokBotBootstrap.findSingleChatComposerInput(activity, decor) == null) return;
        MessageDeleteSheet.pokeBurstWatch();
        float density = RokBotBootstrap.resolveDensity(decor);
        android.widget.ScrollView chatScroll = findChatScrollView(activity, decor);
        String captured = captureMessageTextAtPoint(decor, rawX, rawY);

        TouchTargetSnapshot snapshot = null;
        if (chatScroll != null) {
            List<ChatRowHit> visibleRows = collectVisibleChatRows(chatScroll, decor.getHeight(), density);
            int touchedIdx = -1;
            int ry = Math.round(rawY);
            int rx = Math.round(rawX);
            for (int i = 0; i < visibleRows.size(); i++) {
                Rect r = visibleRows.get(i).screenRect;
                if (r != null && ry >= r.top && ry <= r.bottom && rx >= r.left && rx <= r.right) {
                    touchedIdx = i;
                    break;
                }
            }
            if (touchedIdx < 0) {
                for (int i = 0; i < visibleRows.size(); i++) {
                    Rect br = visibleRows.get(i).bubbleRect;
                    if (br != null && ry >= br.top - Math.round(6f * density) && ry <= br.bottom + Math.round(6f * density)) {
                        touchedIdx = i;
                        break;
                    }
                }
            }
            if (touchedIdx >= 0) {
                ChatRowHit hit = visibleRows.get(touchedIdx);
                String rowText = !hit.text.isEmpty() ? hit.text : captured;
                String above = touchedIdx > 0 ? visibleRows.get(touchedIdx - 1).text : "";
                String below = touchedIdx + 1 < visibleRows.size() ? visibleRows.get(touchedIdx + 1).text : "";
                if (captured.isEmpty()) captured = rowText;
                snapshot = new TouchTargetSnapshot(
                        rowText, hit.isLeftSide, hit.hasMedia, above, below, visibleRows, touchedIdx);
            }
        }
        if (snapshot == null && !captured.isEmpty()) {
            snapshot = new TouchTargetSnapshot(captured, rawX < decor.getWidth() * 0.5f, false, "", "", null, -1);
        }

        sLastTouchedText = captured;
        sLastTouchSnapshot = snapshot;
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
        if (v == null || depth > 18 || visited[0] >= 96 || v.getVisibility() != View.VISIBLE || v.getAlpha() <= 0.05f) {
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
        if (v instanceof ViewGroup && depth < 18) {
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
        String low = t.toLowerCase(Locale.US);
        if (low.startsWith("today ") || low.startsWith("yesterday ")
                || t.startsWith("今天") || t.startsWith("昨天")) {
            return true;
        }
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
            if ("msg_delete_action_dock".equals(desc)
                    || "msg_delete_multi_sheet".equals(desc)
                    || "msg_delete_confirm_sheet".equals(desc)) {
                continue;
            }
            SheetScanState state = new SheetScanState();
            scanSheetRoot(root, state, 0, new int[1]);
            if (state.isUpstreamMessageMenu()) {
                int topPx = state.resolveSheetTopPx(root.getHeight(), RokBotBootstrap.resolveDensity(root));
                return state.buildInfo(root, topPx);
            }
        }
        return null;
    }

    private static final class SheetScanState {
        boolean hasReply;
        boolean hasCopy;
        boolean hasSelectText;
        boolean hasMarkUnread;
        boolean hasMessageLiftChrome;
        boolean hasOurDockMarker;
        View closeScrimView;
        android.widget.ScrollView scrollView;
        android.widget.FrameLayout sheetFrame;
        ViewGroup contentView;
        View replyView;
        View copyView;
        View reportView;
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

        UpstreamSheetInfo buildInfo(View root, int topPx) {
            ViewGroup cv = contentView;
            if (cv == null && scrollView != null && scrollView.getChildCount() > 0
                    && scrollView.getChildAt(0) instanceof ViewGroup) {
                cv = (ViewGroup) scrollView.getChildAt(0);
            }
            android.widget.FrameLayout frame = sheetFrame;
            if (frame == null && scrollView != null) {
                android.view.ViewParent p = scrollView.getParent();
                while (p != null) {
                    if (p instanceof android.widget.FrameLayout
                            && !(p instanceof android.widget.ScrollView)) {
                        frame = (android.widget.FrameLayout) p;
                        break;
                    }
                    if (p == root) break;
                    p = p.getParent();
                }
            }
            View replyCard = directChildContaining(cv, replyView);
            View copyCard = directChildContaining(cv, copyView);
            View reportCard = directChildContaining(cv, reportView);
            if (reportCard == null && cv != null && copyCard != null) {
                int copyIdx = cv.indexOfChild(copyCard);
                if (copyIdx >= 0 && copyIdx + 1 < cv.getChildCount()) {
                    reportCard = cv.getChildAt(copyIdx + 1);
                }
            }
            List<View> emojiViews = new ArrayList<>();
            if (cv != null) {
                int stopIdx = replyCard != null ? cv.indexOfChild(replyCard) : Math.min(12, cv.getChildCount());
                for (int i = 0; i < stopIdx; i++) {
                    View ch = cv.getChildAt(i);
                    if (ch != null) emojiViews.add(ch);
                }
            }
            int bgColor = extractCardBgColor(copyCard != null ? copyCard : replyCard);
            boolean floatingPopover = hasMessageLiftChrome
                    || (scrollView != null && frame != null
                        && scrollView.getWidth() > 0 && frame.getWidth() > 0
                        && scrollView.getWidth() < Math.round(frame.getWidth() * 0.85f));
            if (floatingPopover && bgColor == 0 && scrollView != null) {
                android.view.ViewParent p = scrollView.getParent();
                for (int i = 0; i < 4 && p instanceof View; i++) {
                    View pv = (View) p;
                    if (pv.getWidth() > scrollView.getWidth() + 8) break;
                    bgColor = extractCardBgColor(pv);
                    if (bgColor != 0) break;
                    p = pv.getParent();
                }
            }
            return new UpstreamSheetInfo(
                    root, closeScrimView, topPx, scrollView, frame, cv,
                    emojiViews, replyCard, copyCard, reportCard, bgColor, floatingPopover);
        }
    }

    private static View directChildContaining(ViewGroup parent, View descendant) {
        if (parent == null || descendant == null) return null;
        View cur = descendant;
        while (cur != null) {
            android.view.ViewParent p = cur.getParent();
            if (p == parent) return cur;
            if (!(p instanceof View)) return null;
            cur = (View) p;
        }
        return null;
    }

    private static int extractCardBgColor(View card) {
        if (card == null) return 0;
        android.graphics.drawable.Drawable bg = card.getBackground();
        if (bg == null && card instanceof ViewGroup && ((ViewGroup) card).getChildCount() > 0) {
            bg = ((ViewGroup) card).getChildAt(0).getBackground();
        }
        if (bg instanceof android.graphics.drawable.ColorDrawable) {
            int c = ((android.graphics.drawable.ColorDrawable) bg).getColor();
            if (android.graphics.Color.alpha(c) >= 200) return c;
        }
        if (bg instanceof android.graphics.drawable.GradientDrawable) {
            try {
                if (android.os.Build.VERSION.SDK_INT >= 24) {
                    android.content.res.ColorStateList csl = ((android.graphics.drawable.GradientDrawable) bg).getColor();
                    if (csl != null) {
                        int c = csl.getDefaultColor();
                        if (android.graphics.Color.alpha(c) >= 200) return c;
                    }
                }
            } catch (Throwable ignored) {}
        }
        if (bg != null) {
            try {
                android.graphics.Bitmap bmp = android.graphics.Bitmap.createBitmap(4, 4, android.graphics.Bitmap.Config.ARGB_8888);
                android.graphics.Canvas c = new android.graphics.Canvas(bmp);
                bg.setBounds(0, 0, Math.max(24, card.getWidth()), Math.max(24, card.getHeight()));
                c.translate(-Math.max(8, card.getWidth() / 2f), -Math.max(8, card.getHeight() / 2f));
                bg.draw(c);
                int px = bmp.getPixel(2, 2);
                bmp.recycle();
                if (android.graphics.Color.alpha(px) >= 200) return px;
            } catch (Throwable ignored) {}
        }
        return 0;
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
        if (v instanceof android.widget.ScrollView && state.scrollView == null) {
            android.widget.ScrollView sv = (android.widget.ScrollView) v;
            state.scrollView = sv;
            if (sv.getChildCount() > 0 && sv.getChildAt(0) instanceof ViewGroup) {
                state.contentView = (ViewGroup) sv.getChildAt(0);
            }
            android.view.ViewParent p = sv.getParent();
            while (p != null) {
                if (p instanceof android.widget.FrameLayout && !(p instanceof android.widget.ScrollView)) {
                    state.sheetFrame = (android.widget.FrameLayout) p;
                    break;
                }
                p = p.getParent();
            }
        }
        CharSequence cd = v.getContentDescription();
        if (cd != null) {
            String cds = cd.toString().trim();
            if ("msg_delete_action_dock".equals(cds)
                    || "msg_delete_multi_sheet".equals(cds)
                    || "msg_delete_confirm_sheet".equals(cds)) {
                state.hasOurDockMarker = true;
                return;
            }
            if ("Close sheet".equalsIgnoreCase(cds) || "关闭".equals(cds)
                    || "Dismiss menu".equalsIgnoreCase(cds) || "关闭菜单".equals(cds)) {
                if ("Dismiss menu".equalsIgnoreCase(cds) || "关闭菜单".equals(cds)) {
                    state.hasMessageLiftChrome = true;
                }
                if (state.closeScrimView == null && v.isClickable()) {
                    state.closeScrimView = v;
                }
            }
            if ("Message preview".equalsIgnoreCase(cds) || "More emoji".equalsIgnoreCase(cds)) {
                state.hasMessageLiftChrome = true;
            }
            if ("Drag handle".equalsIgnoreCase(cds)) {
                Rect hr = getTransformedScreenRect(v);
                if (hr != null) state.dragHandleBottom = hr.bottom;
            }
        }
        Object tag = v.getTag();
        if (tag instanceof String && ((String) tag).startsWith("message-lift-")) {
            state.hasMessageLiftChrome = true;
        }

        String txt = RokBotBootstrap.extractViewText(v);
        if (txt != null && !txt.isEmpty()) {
            String low = txt.trim().toLowerCase(Locale.US);
            if ("reply".equals(low) || "回复".equals(txt.trim()) || "回覆".equals(txt.trim())) {
                state.hasReply = true;
                if (state.replyView == null) state.replyView = v;
                Rect r = getTransformedScreenRect(v);
                if (r != null && r.top < state.minActionTop) state.minActionTop = r.top;
            } else if ("copy".equals(low) || "复制".equals(txt.trim()) || "複製".equals(txt.trim())) {
                state.hasCopy = true;
                if (state.copyView == null) state.copyView = v;
                Rect r = getTransformedScreenRect(v);
                if (r != null && r.top < state.minActionTop) state.minActionTop = r.top;
            } else if ("select text".equals(low) || "选择文本".equals(txt.trim()) || "選擇文字".equals(txt.trim())) {
                state.hasSelectText = true;
                if (state.copyView == null) state.copyView = v;
            } else if ("mark as unread".equals(low) || "mark unread".equals(low)
                    || "标为未读".equals(txt.trim()) || "標為未讀".equals(txt.trim())) {
                state.hasMarkUnread = true;
            } else if ("report".equals(low) || "举报".equals(txt.trim()) || "檢舉".equals(txt.trim())) {
                if (state.reportView == null) state.reportView = v;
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

    static android.widget.ScrollView findChatScrollView(Activity activity, View decor) {
        if (decor == null) return null;
        android.widget.EditText composer = activity != null
                ? RokBotBootstrap.findSingleChatComposerInput(activity, decor)
                : null;
        int compTop = decor.getHeight();
        if (composer != null) {
            Rect cr = getTransformedScreenRect(composer);
            if (cr != null) compTop = cr.top;
        }
        List<android.widget.ScrollView> list = new ArrayList<>();
        collectScrollViews(decor, list, 0);
        android.widget.ScrollView best = null;
        int bestArea = 0;
        for (android.widget.ScrollView sv : list) {
            if (sv.getVisibility() != View.VISIBLE) continue;
            if ("msg_delete_inline_root".equals(String.valueOf(sv.getTag()))) continue;
            Rect r = getTransformedScreenRect(sv);
            if (r == null || r.height() < decor.getHeight() * 0.25f || r.width() < decor.getWidth() * 0.7f) {
                continue;
            }
            if (r.top >= compTop) continue;
            int area = r.width() * r.height();
            if (area > bestArea) {
                bestArea = area;
                best = sv;
            }
        }
        return best;
    }

    private static void collectScrollViews(View v, List<android.widget.ScrollView> out, int depth) {
        if (v == null || depth > 48 || v.getVisibility() != View.VISIBLE) return;
        if ("msg_delete_inline_root".equals(String.valueOf(v.getTag()))) return;
        if (v instanceof android.widget.ScrollView) {
            out.add((android.widget.ScrollView) v);
        }
        if (v instanceof ViewGroup) {
            ViewGroup vg = (ViewGroup) v;
            for (int i = 0; i < vg.getChildCount(); i++) {
                collectScrollViews(vg.getChildAt(i), out, depth + 1);
            }
        }
    }

    private static boolean isMediaViewCandidate(View v, Rect r, float density) {
        if (v == null || r == null) return false;
        float dpW = r.width() / density;
        float dpH = r.height() / density;
        if (dpW < 40f || dpH < 36f) return false;
        if (v instanceof android.widget.ImageView
                || v instanceof android.view.TextureView
                || v instanceof android.view.SurfaceView) {
            // Exclude small square bot avatars (typically 28-36dp) and full-screen backdrops.
            if (dpW <= 38f && dpH <= 38f) return false;
            return dpW <= 420f && dpH <= 640f;
        }
        String cls = v.getClass().getName().toLowerCase(Locale.US);
        if (cls.contains("image") || cls.contains("video") || cls.contains("media") || cls.contains("player") || cls.contains("lottie")) {
            if (dpW <= 38f && dpH <= 38f) return false;
            return dpW <= 420f && dpH <= 640f;
        }
        return false;
    }

    private static void collectMediaBounds(View v, float density, Rect outUnion, int depth, int[] visited) {
        if (v == null || depth > 14 || visited[0] >= 80 || v.getVisibility() != View.VISIBLE || v.getAlpha() <= 0.05f) {
            return;
        }
        visited[0]++;
        Rect r = getTransformedScreenRect(v);
        if (isMediaViewCandidate(v, r, density)) {
            if (outUnion.isEmpty()) outUnion.set(r);
            else outUnion.union(r);
        }
        if (v instanceof ViewGroup && depth < 14) {
            ViewGroup vg = (ViewGroup) v;
            for (int i = 0; i < vg.getChildCount(); i++) {
                collectMediaBounds(vg.getChildAt(i), density, outUnion, depth + 1, visited);
            }
        }
    }

    private static boolean isLikelyMediaSummaryText(String text) {
        if (text == null) return false;
        String t = text.trim();
        return "[图片]".equals(t) || "[视频]".equals(t) || "[语音]".equals(t)
                || "[附件]".equals(t) || "[消息]".equals(t)
                || t.startsWith("[图片] ") || t.startsWith("[附件] ");
    }

    static boolean matchesEntryTextLoosely(MessageEntry entry, String target) {
        if (entry == null) return false;
        String normTarget = normalizeText(target);
        String normEntry = normalizeText(entry.text);
        if (normTarget.isEmpty() || normEntry.isEmpty()) return false;
        if (normEntry.equalsIgnoreCase(normTarget)) return true;
        String lt = normTarget.toLowerCase(Locale.US);
        String le = normEntry.toLowerCase(Locale.US);
        return (lt.length() >= 4 || le.length() >= 4) && (le.contains(lt) || lt.contains(le));
    }

    static MessageEntry resolveSingleTouchedEntry(List<MessageEntry> entries, TouchTargetSnapshot snap) {
        if (entries == null || entries.isEmpty() || snap == null) return null;

        if (snap.visibleRows != null && snap.touchedRowIndex >= 0 && snap.touchedRowIndex < snap.visibleRows.size()) {
            List<MessageEntry> resolvedRows = resolveEntriesForVisibleRows(entries, snap.visibleRows);
            MessageEntry byRow = resolvedRows.get(snap.touchedRowIndex);
            if (byRow != null) {
                if (snap.text.isEmpty() || snap.hasMedia || matchesEntryTextLoosely(byRow, snap.text)
                        || isLikelyMediaSummaryText(byRow.text)) {
                    return byRow;
                }
            }
        }

        if (!snap.text.isEmpty()) {
            MessageEntry uniq = matchMessageEntry(entries, snap.text);
            if (uniq != null) return uniq;
        }

        String expectedRole = snap.isLeftSide ? "assistant" : "user";
        MessageEntry best = null;
        int bestScore = Integer.MIN_VALUE;
        for (int i = 0; i < entries.size(); i++) {
            MessageEntry m = entries.get(i);
            int score = 0;
            if (!snap.text.isEmpty()) {
                if (normalizeText(m.text).equalsIgnoreCase(normalizeText(snap.text))) score += 1000;
                else if (matchesEntryTextLoosely(m, snap.text)) score += 600;
                else continue;
            } else if (snap.hasMedia) {
                if (isLikelyMediaSummaryText(m.text) || "user-attachment".equals(m.kind)) score += 450;
            } else {
                continue;
            }

            if (expectedRole.equals(m.role)) score += 120;
            // entries is newest-first: above on screen is older (i+1), below on screen is newer (i-1).
            if (!snap.aboveText.isEmpty() && i + 1 < entries.size()
                    && matchesEntryTextLoosely(entries.get(i + 1), snap.aboveText)) {
                score += 400;
            }
            if (!snap.belowText.isEmpty() && i - 1 >= 0
                    && matchesEntryTextLoosely(entries.get(i - 1), snap.belowText)) {
                score += 400;
            }
            if (score > bestScore) {
                bestScore = score;
                best = m;
            }
        }
        return bestScore > 0 ? best : null;
    }

    static List<ChatRowHit> collectVisibleChatRows(android.widget.ScrollView chatScroll, int maxBottomPx, float density) {
        List<ChatRowHit> out = new ArrayList<>();
        if (chatScroll == null || chatScroll.getChildCount() == 0) return out;
        Rect scrollRect = getTransformedScreenRect(chatScroll);
        if (scrollRect == null) return out;
        int minTop = Math.min(scrollRect.top, Math.round(52f * density));
        int limitBottom = Math.max(scrollRect.bottom, maxBottomPx);
        int scrollLeft = scrollRect.left;
        int scrollCenterX = scrollRect.centerX();
        int minBubbleH = Math.round(22f * density);
        int leftThreshold = Math.round(48f * density);

        ViewGroup host = chatScroll.getChildAt(0) instanceof ViewGroup ? (ViewGroup) chatScroll.getChildAt(0) : null;
        if (host == null) return out;
        for (int peel = 0; peel < 4; peel++) {
            if (host.getChildCount() == 1 && host.getChildAt(0) instanceof ViewGroup) {
                ViewGroup only = (ViewGroup) host.getChildAt(0);
                if (only.getChildCount() >= 2 && only.getWidth() >= chatScroll.getWidth() * 0.85f) {
                    host = only;
                    continue;
                }
            }
            break;
        }
        for (int i = 0; i < host.getChildCount(); i++) {
            View row = host.getChildAt(i);
            if (row == null || row.getVisibility() != View.VISIBLE || row.getAlpha() <= 0.05f) continue;
            Rect r = getTransformedScreenRect(row);
            if (r == null || r.height() < minBubbleH || r.bottom <= minTop || r.top >= limitBottom) continue;
            List<TextSnippet> snippets = new ArrayList<>();
            collectTextSnippets(row, snippets, 0, new int[1]);
            Rect mediaBounds = new Rect();
            collectMediaBounds(row, density, mediaBounds, 0, new int[1]);
            boolean hasMedia = !mediaBounds.isEmpty();

            StringBuilder sb = new StringBuilder();
            int minSnippetLeft = Integer.MAX_VALUE;
            int maxSnippetRight = Integer.MIN_VALUE;
            int minBodyTop = Integer.MAX_VALUE;
            int maxBodyBottom = Integer.MIN_VALUE;
            for (TextSnippet s : snippets) {
                if (looksLikeTimestampOrCounter(s.text)) continue;
                if (sb.length() > 0) sb.append(' ');
                sb.append(s.text);
                if (s.rect != null) {
                    if (s.rect.left < minSnippetLeft) minSnippetLeft = s.rect.left;
                    if (s.rect.right > maxSnippetRight) maxSnippetRight = s.rect.right;
                    if (s.rect.top < minBodyTop) minBodyTop = s.rect.top;
                    if (s.rect.bottom > maxBodyBottom) maxBodyBottom = s.rect.bottom;
                }
            }
            String text = normalizeText(sb.toString());
            if (text.isEmpty() && !hasMedia) continue;

            if (hasMedia) {
                if (mediaBounds.left < minSnippetLeft) minSnippetLeft = mediaBounds.left;
                if (mediaBounds.right > maxSnippetRight) maxSnippetRight = mediaBounds.right;
                if (mediaBounds.top < minBodyTop) minBodyTop = mediaBounds.top;
                if (mediaBounds.bottom > maxBodyBottom) maxBodyBottom = mediaBounds.bottom;
            }

            int contentLeft = minSnippetLeft < Integer.MAX_VALUE ? minSnippetLeft : r.left;
            int contentRight = maxSnippetRight > Integer.MIN_VALUE ? maxSnippetRight : r.right;
            int bubbleTop = minBodyTop < Integer.MAX_VALUE
                    ? Math.max(r.top, minBodyTop - Math.round(8f * density))
                    : r.top;
            int bubbleBottom = maxBodyBottom > Integer.MIN_VALUE
                    ? Math.min(r.bottom, maxBodyBottom + Math.round(8f * density))
                    : r.bottom;
            Rect bubbleRect = new Rect(
                    contentLeft,
                    bubbleTop,
                    Math.max(contentLeft + Math.round(24f * density), contentRight),
                    Math.max(bubbleTop + minBubbleH, bubbleBottom));
            boolean isLeftSide = (contentLeft - scrollLeft) < leftThreshold
                    || (hasMedia && bubbleRect.centerX() <= scrollCenterX && (contentLeft - scrollLeft) < Math.round(68f * density));
            out.add(new ChatRowHit(row, r, bubbleRect, text, isLeftSide, hasMedia));
        }
        java.util.Collections.sort(out, (a, b) -> Integer.compare(a.bubbleRect.top, b.bubbleRect.top));
        return out;
    }

    static List<MessageEntry> resolveEntriesForVisibleRows(List<MessageEntry> entries, List<ChatRowHit> rows) {
        if (rows == null || rows.isEmpty()) return Collections.emptyList();
        int rowCount = rows.size();
        int entryCount = entries != null ? entries.size() : 0;
        List<MessageEntry> resolved = new ArrayList<>(rowCount);
        int[] resolvedIdx = new int[rowCount];
        for (int i = 0; i < rowCount; i++) {
            resolved.add(null);
            resolvedIdx[i] = -1;
        }
        if (entryCount == 0) return resolved;

        Map<String, Integer> idToIndex = new HashMap<>();
        for (int j = 0; j < entryCount; j++) {
            idToIndex.put(entries.get(j).id, j);
        }
        Set<String> used = new HashSet<>();

        // Pass 1: exact unambiguous text anchors
        for (int i = 0; i < rowCount; i++) {
            ChatRowHit hit = rows.get(i);
            if (hit.text.isEmpty()) continue;
            MessageEntry m = matchMessageEntry(entries, hit.text);
            if (m != null && !used.contains(m.id)) {
                Integer idx = idToIndex.get(m.id);
                resolved.set(i, m);
                resolvedIdx[i] = idx != null ? idx : -1;
                used.add(m.id);
            }
        }

        // Pass 2: bottom-up monotonic disambiguation for duplicate text rows (and substring matches)
        for (int i = rowCount - 1; i >= 0; i--) {
            if (resolved.get(i) != null) continue;
            ChatRowHit hit = rows.get(i);
            String norm = normalizeText(hit.text);
            if (norm.isEmpty()) continue;

            int minEntryIdx = 0;
            for (int d = i + 1; d < rowCount; d++) {
                if (resolvedIdx[d] >= 0) {
                    minEntryIdx = resolvedIdx[d] + 1;
                    break;
                }
            }
            int maxEntryIdx = entryCount - 1;
            for (int u = i - 1; u >= 0; u--) {
                if (resolvedIdx[u] >= 0) {
                    maxEntryIdx = resolvedIdx[u] - 1;
                    break;
                }
            }

            String expectedRole = hit.isLeftSide ? "assistant" : "user";
            MessageEntry best = null;
            int bestIdx = -1;
            int bestScore = Integer.MIN_VALUE;
            for (int j = Math.max(0, minEntryIdx); j <= Math.min(entryCount - 1, maxEntryIdx); j++) {
                MessageEntry cand = entries.get(j);
                if (used.contains(cand.id)) continue;
                if (!matchesEntryTextLoosely(cand, norm)) continue;
                int score = normalizeText(cand.text).equalsIgnoreCase(norm) ? 100 : 50;
                if (expectedRole.equals(cand.role)) score += 30;
                if (score > bestScore) {
                    bestScore = score;
                    best = cand;
                    bestIdx = j;
                }
            }
            if (best == null) {
                for (int j = entryCount - 1; j >= 0; j--) {
                    MessageEntry cand = entries.get(j);
                    if (used.contains(cand.id)) continue;
                    if (matchesEntryTextLoosely(cand, norm)) {
                        best = cand;
                        bestIdx = j;
                        break;
                    }
                }
            }
            if (best != null) {
                resolved.set(i, best);
                resolvedIdx[i] = bestIdx;
                used.add(best.id);
            }
        }

        // Pass 3: anchor-interpolated matching for image/media/non-text rows (newest-first entries vs top-to-bottom rows)
        for (int i = rowCount - 1; i >= 0; i--) {
            if (resolved.get(i) != null) continue;
            ChatRowHit hit = rows.get(i);
            if (!hit.hasMedia && hit.text.isEmpty()) continue;

            int minEntryIdx = 0;
            for (int d = i + 1; d < rowCount; d++) {
                if (resolvedIdx[d] >= 0) {
                    minEntryIdx = resolvedIdx[d] + 1;
                    break;
                }
            }
            int maxEntryIdx = entryCount - 1;
            for (int u = i - 1; u >= 0; u--) {
                if (resolvedIdx[u] >= 0) {
                    maxEntryIdx = resolvedIdx[u] - 1;
                    break;
                }
            }

            String expectedRole = hit.isLeftSide ? "assistant" : "user";
            MessageEntry best = null;
            int bestIdx = -1;
            int bestScore = Integer.MIN_VALUE;
            int searchLo = Math.max(0, minEntryIdx);
            int searchHi = Math.min(entryCount - 1, maxEntryIdx);
            for (int j = searchLo; j <= searchHi; j++) {
                MessageEntry cand = entries.get(j);
                if (used.contains(cand.id)) continue;
                int score = 10;
                if (expectedRole.equals(cand.role)) score += 60;
                if (hit.hasMedia && (isLikelyMediaSummaryText(cand.text) || "user-attachment".equals(cand.kind))) {
                    score += 80;
                }
                if (score > bestScore) {
                    bestScore = score;
                    best = cand;
                    bestIdx = j;
                }
            }
            if (best == null) {
                for (int j = entryCount - 1; j >= 0; j--) {
                    MessageEntry cand = entries.get(j);
                    if (used.contains(cand.id)) continue;
                    if (!expectedRole.equals(cand.role) && best != null) continue;
                    int score = expectedRole.equals(cand.role) ? 40 : 5;
                    if (hit.hasMedia && (isLikelyMediaSummaryText(cand.text) || "user-attachment".equals(cand.kind))) {
                        score += 50;
                    }
                    if (score > bestScore) {
                        bestScore = score;
                        best = cand;
                        bestIdx = j;
                    }
                }
            }
            if (best != null) {
                resolved.set(i, best);
                resolvedIdx[i] = bestIdx;
                used.add(best.id);
            }
        }

        return resolved;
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
