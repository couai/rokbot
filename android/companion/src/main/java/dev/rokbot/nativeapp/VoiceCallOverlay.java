package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.TextUtils;
import android.util.Base64;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.WindowInsets;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.WeakHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

/**
 * Native overlay helpers for React Native voice calls and saved voice-call receipts:
 *   1) In-place Host voice/speed settings card rendered over React Native's {@code voice-call-settings}
 *      panel (backed by GET /local/voice/options, PUT /local/voice/preference, and Storage).
 *   2) Click-to-replay pill buttons beside visible voice-call transcript bubbles backed by
 *      POST /local/voice/replay + MediaPlayer WAV playback.
 */
final class VoiceCallOverlay {
    private static final String TAG = "RokBotVoiceOverlay";
    private static final String SETTINGS_CARD_TAG = "rokbot_voice_settings_card";
    private static final String REPLAY_LAYER_TAG = "rokbot_voice_replay_layer";
    private static final long ACTIVE_CALL_WINDOW_MS = 30L * 60L * 1000L;
    private static final Pattern TIME_ONLY_RE = Pattern.compile("^\\d{1,2}:\\d{2}$");
    private static final Pattern RECEIPT_HEADER_RE = Pattern.compile(
            "^(?:语音聊天|Voice\\s*(?:call|chat))(?:\\s*[·•·]\\s*\\d{1,2}:\\d{2})?$",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern SPEED_LABEL_RE = Pattern.compile("^\\d+(?:\\.\\d+)?x$", Pattern.CASE_INSENSITIVE);

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private static final WeakHashMap<View, Boolean> HOOKED_DECORS = new WeakHashMap<>();
    private static final WeakHashMap<View, Boolean> HIDDEN_SETTINGS_CHILDREN = new WeakHashMap<>();

    private static int sReactTestIdRes = -1;
    private static boolean sReactTestIdResolved = false;

    private static WeakReference<Activity> sActivity = new WeakReference<>(null);
    private static boolean sResumed = false;
    private static boolean sScanScheduled = false;
    private static long sLastDrawScheduleMs = 0L;
    private static volatile boolean sCallScreenVisible = false;
    private static volatile String sCurrentAgentId = "";
    private static volatile String sCallAgentId = "";
    private static volatile long sLastVoiceMintMs = 0L;

    // In-place Host voice settings card state
    private static boolean sSettingsOpen = false;
    private static boolean sOptionsLoading = false;
    private static boolean sOptionsLoaded = false;
    private static JSONObject sCachedOptions = null;
    private static String sOptionsError = null;
    private static String sLastSettingsLayoutSig = "";
    private static WeakReference<LinearLayout> sVoiceListRef = new WeakReference<>(null);
    private static WeakReference<ProgressBar> sSpinnerRef = new WeakReference<>(null);
    private static WeakReference<TextView> sHintRef = new WeakReference<>(null);
    private static final List<Map<String, Object>> sVoiceRowRefs = new ArrayList<>();

    // Audio replay state
    private static MediaPlayer sMediaPlayer = null;
    private static File sActiveWavFile = null;
    private static String sLoadingKey = "";
    private static String sPlayingKey = "";
    private static String sErrorKey = "";
    private static String sLastReplaySig = "";

    private static final Runnable SCAN = new Runnable() {
        @Override
        public void run() {
            sScanScheduled = false;
            if (!sResumed) return;
            Activity act = sActivity.get();
            if (act == null || act.isFinishing() || act.isDestroyed() || act.getWindow() == null) return;
            if (!Storage.isPaired(act)) {
                hideAll(act.getWindow().getDecorView());
                return;
            }
            try {
                scanAndRender(act, act.getWindow().getDecorView());
            } catch (Throwable t) {
                Log.w(TAG, "scan failed: " + t.getClass().getSimpleName());
            }
        }
    };

    private VoiceCallOverlay() {}

    static void onReactResumed(Activity activity) {
        if (activity == null || activity.getWindow() == null) return;
        sActivity = new WeakReference<>(activity);
        sResumed = true;
        View decor = activity.getWindow().getDecorView();
        if (decor != null && !HOOKED_DECORS.containsKey(decor)) {
            HOOKED_DECORS.put(decor, Boolean.TRUE);
            ViewTreeObserver vto = decor.getViewTreeObserver();
            vto.addOnGlobalLayoutListener(() -> scheduleScan(40L));
            vto.addOnScrollChangedListener(() -> scheduleScan(40L));
            vto.addOnDrawListener(() -> {
                if (!sResumed || sScanScheduled) return;
                long now = SystemClock.uptimeMillis();
                if (now - sLastDrawScheduleMs >= 100L) {
                    sLastDrawScheduleMs = now;
                    scheduleScan(80L);
                }
            });
        }
        scheduleScan(140L);
    }

    static boolean isCallScreenActive() {
        return sCallScreenVisible;
    }

    static void onReactPaused(Activity activity) {
        sResumed = false;
        sCallScreenVisible = false;
        MAIN.removeCallbacks(SCAN);
        sScanScheduled = false;
        stopPlayback(false);
        if (activity != null && activity.getWindow() != null) {
            hideAll(activity.getWindow().getDecorView());
        }
    }

    static void onGatewayRequest(String path, String agentId) {
        if (agentId == null || agentId.trim().isEmpty()) return;
        String clean = agentId.trim();
        if ("/api/openAgentWindowed".equals(path)
                || "/api/sendPrompt".equals(path)
                || "/api/markAgentViewed".equals(path)) {
            sCurrentAgentId = clean;
            scheduleScan(100L);
        }
    }

    static void onVoiceCallMinted(Context context, String agentId) {
        sLastVoiceMintMs = SystemClock.uptimeMillis();
        if (agentId != null && !agentId.trim().isEmpty()) {
            sCallAgentId = agentId.trim();
        }
        if (sResumed) {
            scheduleScan(180L);
            MAIN.postDelayed(() -> scheduleScan(0L), 900L);
        }
    }

    private static String activeAgentId() {
        if (sCurrentAgentId != null && !sCurrentAgentId.isEmpty()) return sCurrentAgentId;
        if (sCallAgentId != null && !sCallAgentId.isEmpty()) return sCallAgentId;
        String id = RokBotBootstrap.getLastAgentId();
        if (id == null || id.isEmpty()) id = RokBotBootstrap.getViewingAgentId();
        return id != null ? id : "";
    }

    private static String testIdOf(Context ctx, View v) {
        if (ctx == null || v == null) return "";
        if (!sReactTestIdResolved) {
            sReactTestIdResolved = true;
            try {
                sReactTestIdRes = ctx.getResources().getIdentifier("react_test_id", "id", ctx.getPackageName());
            } catch (Throwable ignored) {}
        }
        if (sReactTestIdRes > 0) {
            Object tag = v.getTag(sReactTestIdRes);
            if (tag instanceof String) return (String) tag;
        }
        Object viewTag = v.getTag();
        return viewTag instanceof String ? (String) viewTag : "";
    }

    private static void scheduleScan(long delayMs) {
        if (!sResumed) return;
        if (delayMs <= 0L) {
            MAIN.removeCallbacks(SCAN);
            sScanScheduled = true;
            MAIN.post(SCAN);
            return;
        }
        if (sScanScheduled) return;
        sScanScheduled = true;
        MAIN.postDelayed(SCAN, delayMs);
    }

    private static void hideAll(View decor) {
        if (sCallScreenVisible) {
            sCallScreenVisible = false;
            TaskProgressOverlay.onVoiceCallScreenChanged();
        }
        resetSettingsState(decor);
        sLastReplaySig = "";
        if (decor instanceof ViewGroup) {
            View layer = decor.findViewWithTag(REPLAY_LAYER_TAG);
            if (layer instanceof ViewGroup) ((ViewGroup) layer).removeAllViews();
        }
    }

    private static void resetSettingsState(View decor) {
        sSettingsOpen = false;
        sOptionsLoading = false;
        sOptionsLoaded = false;
        sCachedOptions = null;
        sOptionsError = null;
        sLastSettingsLayoutSig = "";
        restoreHiddenSettingsChildren();
        if (decor instanceof ViewGroup) {
            View card = decor.findViewWithTag(SETTINGS_CARD_TAG);
            if (card != null) card.setVisibility(View.GONE);
        }
    }

    private static void restoreHiddenSettingsChildren() {
        if (HIDDEN_SETTINGS_CHILDREN.isEmpty()) return;
        for (View v : new ArrayList<>(HIDDEN_SETTINGS_CHILDREN.keySet())) {
            if (v != null) {
                try {
                    if (v.getVisibility() == View.INVISIBLE) v.setVisibility(View.VISIBLE);
                } catch (Throwable ignored) {}
            }
        }
        HIDDEN_SETTINGS_CHILDREN.clear();
    }

    private static final class TurnCandidate {
        final String key;
        final String text;
        final String speaker;
        final int left;
        final int top;
        final int right;
        final int bottom;
        final int containerLeft;
        final int containerRight;

        TurnCandidate(String key, String text, String speaker, int left, int top, int right, int bottom, int cLeft, int cRight) {
            this.key = key;
            this.text = text;
            this.speaker = speaker;
            this.left = left;
            this.top = top;
            this.right = right;
            this.bottom = bottom;
            this.containerLeft = cLeft;
            this.containerRight = cRight;
        }
    }

    private static final class ScanState {
        boolean hasComposer = false;
        boolean hasSearchBar = false;
        boolean hasHomeSection = false;
        boolean hasSettingsSheet = false;
        int profileHits = 0;
        boolean hasVoiceReceipt = false;
        boolean hasFullCallChrome = false;
        boolean hasCallStatusText = false;
        boolean hasCenteredCallTimer = false;
        boolean hasBottomCallLeft = false;
        boolean hasBottomCallRight = false;
        int toolbarTop = -1;
        ViewGroup settingsPanel = null;
        final Rect settingsRect = new Rect();
        final List<ViewGroup> transcriptContainers = new ArrayList<>();
        final List<View> turnViews = new ArrayList<>();
        final List<TextView> receiptHeaders = new ArrayList<>();
        final List<TextView> textNodes = new ArrayList<>();
    }

    private static void scanAndRender(Activity act, View decor) {
        if (!(decor instanceof ViewGroup)) return;
        ViewGroup decorGroup = (ViewGroup) decor;

        int screenW = act.getResources().getDisplayMetrics().widthPixels;
        int screenH = act.getResources().getDisplayMetrics().heightPixels;
        int topInset = topInsetPx(decor, act);
        int bottomInset = bottomInsetPx(decor, act);
        int headerMinY = Math.max(0, topInset - UiChrome.dp(act, 4));
        int headerMaxY = topInset + UiChrome.dp(act, 68);

        ScanState st = new ScanState();
        walkTree(act, decorGroup, st, screenW, screenH, headerMinY, headerMaxY, 0);

        boolean recentMint = sLastVoiceMintMs > 0L && (SystemClock.uptimeMillis() - sLastVoiceMintMs) < ACTIVE_CALL_WINDOW_MS;
        boolean hasActiveAgent = !activeAgentId().isEmpty();
        boolean isHomeScreen = !st.hasComposer && (st.hasSearchBar || st.hasHomeSection);
        boolean isBotProfile = !st.hasSettingsSheet && st.profileHits >= 2;
        boolean isCallScreen = !isHomeScreen && !isBotProfile && !st.hasSettingsSheet && !st.hasComposer
                && (st.hasFullCallChrome || st.hasCallStatusText || st.hasCenteredCallTimer
                || (recentMint && st.hasBottomCallLeft && st.hasBottomCallRight));

        boolean prevCall = sCallScreenVisible;
        sCallScreenVisible = isCallScreen;
        if (prevCall != isCallScreen) {
            TaskProgressOverlay.onVoiceCallScreenChanged();
        }

        boolean showSettings = hasActiveAgent && st.settingsPanel != null && st.settingsRect.width() > 0 && st.settingsRect.height() > 0;
        renderSettingsCard(act, decorGroup, st, showSettings, screenW, screenH, headerMaxY, bottomInset);

        boolean allowReplay = hasActiveAgent && !isHomeScreen && !isCallScreen && !isBotProfile
                && (st.hasVoiceReceipt || !st.transcriptContainers.isEmpty() || !st.turnViews.isEmpty());
        if (Log.isLoggable(TAG, Log.DEBUG)
                && (st.hasVoiceReceipt || !st.transcriptContainers.isEmpty() || !st.turnViews.isEmpty())) {
            Log.d(TAG, "scan allowReplay=" + allowReplay + " agent=" + activeAgentId()
                    + " home=" + isHomeScreen + " call=" + isCallScreen + " composer=" + st.hasComposer
                    + " receipt=" + st.hasVoiceReceipt + " headers=" + st.receiptHeaders.size()
                    + " turns=" + st.turnViews.size() + " texts=" + st.textNodes.size());
        }
        renderReplayButtons(act, decorGroup, st, allowReplay, screenW, screenH, headerMaxY, bottomInset);
    }

    private static void walkTree(
            Activity act, View v, ScanState st,
            int screenW, int screenH, int headerMinY, int headerMaxY, int depth) {
        if (v == null || depth > 40 || v.getVisibility() != View.VISIBLE || v.getAlpha() <= 0.05f) return;
        Object tag = v.getTag();
        if (SETTINGS_CARD_TAG.equals(tag) || REPLAY_LAYER_TAG.equals(tag)) return;

        int w = v.getWidth();
        int h = v.getHeight();
        if (w <= 0 || h <= 0) return;

        int[] loc = new int[2];
        v.getLocationOnScreen(loc);
        int left = loc[0];
        int top = loc[1];
        int right = left + w;
        int bottom = top + h;
        if (right <= 0 || left >= screenW || bottom <= 0 || top >= screenH) return;
        Rect visibleRect = new Rect();
        if (!v.getGlobalVisibleRect(visibleRect) || !visibleRect.intersect(0, 0, screenW, screenH)) return;

        String testId = testIdOf(act, v);
        if ("voice-call-settings".equals(testId) && v instanceof ViewGroup) {
            st.settingsPanel = (ViewGroup) v;
            st.settingsRect.set(left, top, right, bottom);
            return;
        }
        if ("voice-call-island".equals(testId)) {
            return;
        }
        if ("voice-call-head".equals(testId)) {
            st.hasFullCallChrome = true;
        } else if ("voice-call-toolbar".equals(testId)) {
            st.hasFullCallChrome = true;
            if (st.toolbarTop < 0 || top < st.toolbarTop) st.toolbarTop = top;
        } else if ("voice-call-transcript".equals(testId) && v instanceof ViewGroup) {
            st.transcriptContainers.add((ViewGroup) v);
        } else if ("voice-call-turn".equals(testId)) {
            st.turnViews.add(v);
        } else if ("voice-call-receipt-pill".equals(testId)) {
            st.hasVoiceReceipt = true;
        }

        if (v instanceof EditText) {
            CharSequence hintCs = ((EditText) v).getHint();
            CharSequence txtCs = ((EditText) v).getText();
            String combined = ((hintCs != null ? hintCs.toString() : "") + " " + (txtCs != null ? txtCs.toString() : "")).trim().toLowerCase(Locale.US);
            if (combined.contains("搜索") || combined.contains("search")) {
                st.hasSearchBar = true;
            } else if (top > screenH * 0.45f) {
                st.hasComposer = true;
            }
        }

        if (v.isClickable() && w >= UiChrome.dp(act, 24) && h >= UiChrome.dp(act, 24)) {
            if (top >= screenH * 0.76f && w <= UiChrome.dp(act, 76) && h <= UiChrome.dp(act, 76)) {
                int cx = (left + right) / 2;
                if (cx < screenW * 0.42f) st.hasBottomCallLeft = true;
                else if (cx > screenW * 0.58f) st.hasBottomCallRight = true;
            }
        }

        if (v instanceof TextView && !(v instanceof EditText)) {
            CharSequence cs = ((TextView) v).getText();
            String text = cs != null ? cs.toString().trim() : "";
            if (!text.isEmpty()) {
                if ("Model Settings".equalsIgnoreCase(text) || "模型设置".equals(text)
                        || "Connection & Diagnostics".equalsIgnoreCase(text) || "连接与诊断".equals(text)) {
                    st.hasSettingsSheet = true;
                }
                if ("Library".equalsIgnoreCase(text) || "资料库".equals(text)
                        || "Routines".equalsIgnoreCase(text) || "例行任务".equals(text)
                        || "Instructions".equalsIgnoreCase(text) || "指令".equals(text)
                        || "Computer".equalsIgnoreCase(text) || "电脑".equals(text)) {
                    st.profileHits++;
                }
                if (("搜索".equals(text) || "Search".equalsIgnoreCase(text)) && top > screenH * 0.65f) {
                    st.hasSearchBar = true;
                }
                if (("进行中".equals(text) || "已读".equals(text)) && left < screenW * 0.45f
                        && top > headerMaxY && top < screenH * 0.85f) {
                    st.hasHomeSection = true;
                }
                if (TIME_ONLY_RE.matcher(text).matches() && top > headerMaxY && bottom <= screenH * 0.50f) {
                    int cx = (left + right) / 2;
                    if (cx >= screenW * 0.30f && cx <= screenW * 0.70f) {
                        st.hasCenteredCallTimer = true;
                    }
                }
                if (RECEIPT_HEADER_RE.matcher(text).matches()) {
                    st.hasVoiceReceipt = true;
                    st.receiptHeaders.add((TextView) v);
                }
                if (isCallStatusLabel(text)) {
                    st.hasCallStatusText = true;
                }
                if (bottom > 0 && top < screenH && h < Math.round(screenH * 0.55f)) {
                    st.textNodes.add((TextView) v);
                }
            }
        }

        if (v instanceof ViewGroup) {
            ViewGroup vg = (ViewGroup) v;
            String clsName = vg.getClass().getSimpleName();
            boolean isScreenStack = clsName.contains("ScreenStack") || clsName.contains("ScreenContainer");
            int count = vg.getChildCount();
            for (int i = count - 1; i >= 0; i--) {
                View child = vg.getChildAt(i);
                if (child == null || child.getVisibility() != View.VISIBLE || child.getAlpha() <= 0.05f) continue;
                int cw = child.getWidth();
                int ch = child.getHeight();
                if (cw <= 0 || ch <= 0) continue;
                int[] cLoc = new int[2];
                child.getLocationOnScreen(cLoc);
                int cLeft = cLoc[0];
                int cTop = cLoc[1];
                int cRight = cLeft + cw;
                int cBottom = cTop + ch;
                if (cRight <= 0 || cLeft >= screenW || cBottom <= 0 || cTop >= screenH) continue;
                walkTree(act, child, st, screenW, screenH, headerMinY, headerMaxY, depth + 1);
                boolean coversScreen = cw >= screenW * 0.85f && ch >= screenH * 0.72f
                        && cLeft <= screenW * 0.15f && cRight >= screenW * 0.85f && cTop <= screenH * 0.20f;
                boolean activeFullScreenContent = st.hasFullCallChrome
                        || st.hasCenteredCallTimer
                        || st.hasCallStatusText
                        || (!st.hasComposer && (st.hasVoiceReceipt || !st.transcriptContainers.isEmpty() || !st.turnViews.isEmpty()));
                if (isScreenStack
                        || (coversScreen && activeFullScreenContent)
                        || isOccludingFullScreenChild(child, cw, ch, cLeft, cTop, cRight, screenW, screenH)) {
                    break;
                }
            }
        }
    }

    private static boolean isOccludingFullScreenChild(
            View child, int cw, int ch, int cLeft, int cTop, int cRight, int screenW, int screenH) {
        Object tag = child.getTag();
        if (SETTINGS_CARD_TAG.equals(tag) || REPLAY_LAYER_TAG.equals(tag)) return false;
        if (cw < screenW * 0.85f || ch < screenH * 0.72f) return false;
        if (cLeft > screenW * 0.15f || cRight < screenW * 0.85f || cTop > screenH * 0.20f) return false;
        if (child.getAlpha() < 0.90f) return false;
        if (child.getClass().getSimpleName().contains("Screen")) return true;
        if (child.isOpaque()) return true;
        Drawable bg = child.getBackground();
        if (bg instanceof ColorDrawable) {
            return ((ColorDrawable) bg).getAlpha() >= 220;
        }
        return bg != null && bg.getOpacity() == PixelFormat.OPAQUE && bg.getAlpha() >= 220;
    }

    private static boolean isCallStatusLabel(String text) {
        return "通话中".equals(text) || "正在聆听".equals(text) || "正在连接".equals(text)
                || "挂断".equals(text) || "免提".equals(text) || "静音".equals(text)
                || "Voice call".equalsIgnoreCase(text) || "In call".equalsIgnoreCase(text)
                || "Listening".equalsIgnoreCase(text) || "Connecting".equalsIgnoreCase(text)
                || "Connecting...".equalsIgnoreCase(text) || "End call".equalsIgnoreCase(text);
    }

    private static void renderSettingsCard(
            Activity act, ViewGroup decorGroup, ScanState st,
            boolean show, int screenW, int screenH, int headerMaxY, int bottomInset) {
        if (!show) {
            if (sSettingsOpen) {
                resetSettingsState(decorGroup);
            } else {
                View existing = decorGroup.findViewWithTag(SETTINGS_CARD_TAG);
                if (existing != null && existing.getVisibility() != View.GONE) {
                    existing.setVisibility(View.GONE);
                }
            }
            return;
        }

        // Hide React Native's upstream Altair/Ara/Liora rows inside voice-call-settings while keeping the
        // container itself VISIBLE so walkTree keeps tracking its lifecycle and screen bounds cleanly.
        ViewGroup panel = st.settingsPanel;
        for (int i = 0; i < panel.getChildCount(); i++) {
            View child = panel.getChildAt(i);
            if (child != null && child.getVisibility() == View.VISIBLE) {
                child.setVisibility(View.INVISIBLE);
                HIDDEN_SETTINGS_CHILDREN.put(child, Boolean.TRUE);
            }
        }

        boolean newlyOpened = !sSettingsOpen;
        sSettingsOpen = true;

        int horizontalPad = UiChrome.dp(act, 16);
        int leftPx = st.settingsRect.left >= 0 && st.settingsRect.width() >= Math.round(screenW * 0.65f)
                ? st.settingsRect.left
                : horizontalPad;
        int cardW = st.settingsRect.width() >= Math.round(screenW * 0.65f)
                ? Math.min(st.settingsRect.width(), screenW - leftPx - UiChrome.dp(act, 8))
                : (screenW - 2 * horizontalPad);
        cardW = Math.max(UiChrome.dp(act, 260), Math.min(cardW, screenW - leftPx));

        int toolbarCeiling = st.toolbarTop > headerMaxY
                ? st.toolbarTop - UiChrome.dp(act, 12)
                : (screenH - bottomInset - UiChrome.dp(act, 96));
        int topPx = Math.max(headerMaxY + UiChrome.dp(act, 4), st.settingsRect.top);
        topPx = Math.min(topPx, Math.max(headerMaxY + UiChrome.dp(act, 4), toolbarCeiling - UiChrome.dp(act, 180)));
        int availH = Math.max(UiChrome.dp(act, 180), toolbarCeiling - topPx);

        LinearLayout card;
        View existing = decorGroup.findViewWithTag(SETTINGS_CARD_TAG);
        if (existing instanceof LinearLayout) {
            card = (LinearLayout) existing;
        } else {
            if (existing != null) decorGroup.removeView(existing);
            card = buildSettingsCardView(act);
            decorGroup.addView(card);
        }

        if (newlyOpened) {
            sOptionsLoaded = false;
            sOptionsLoading = false;
            sCachedOptions = null;
            sOptionsError = null;
            rebuildSettingsCardContents(act, card, availH);
            fetchHostVoiceOptions(act);
        }

        String layoutSig = leftPx + ":" + topPx + ":" + cardW + ":" + availH + ":" + st.settingsRect.height();
        if (!layoutSig.equals(sLastSettingsLayoutSig) || card.getVisibility() != View.VISIBLE) {
            sLastSettingsLayoutSig = layoutSig;
            UiChrome.Palette p = UiChrome.palette(act);
            card.setBackground(UiChrome.roundRect(p.bgCard, UiChrome.dp(act, 18), p.border, UiChrome.dp(act, 1)));
            card.setMinimumHeight(Math.min(availH, Math.max(st.settingsRect.height(), UiChrome.dp(act, 150))));
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(cardW, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.gravity = Gravity.TOP | Gravity.START;
            lp.leftMargin = leftPx;
            lp.topMargin = topPx;
            card.setLayoutParams(lp);
            card.setElevation(UiChrome.dp(act, 8));
            card.setVisibility(View.VISIBLE);
            card.bringToFront();
        }
    }

    private static LinearLayout buildSettingsCardView(Activity act) {
        LinearLayout card = new LinearLayout(act);
        card.setTag(SETTINGS_CARD_TAG);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setClickable(true);
        card.setFocusable(true);
        int pad = UiChrome.dp(act, 16);
        card.setPadding(pad, UiChrome.dp(act, 14), pad, UiChrome.dp(act, 14));
        return card;
    }

    private static void rebuildSettingsCardContents(Activity act, LinearLayout card, int availH) {
        card.removeAllViews();
        sVoiceRowRefs.clear();

        final UiChrome.Palette p = UiChrome.palette(act);
        final String[] selectedId = new String[] { Storage.getVoicePreferenceId(act) };
        final float[] selectedSpeed = new float[] { Storage.getVoicePreferenceSpeed(act) };

        LinearLayout headerRow = new LinearLayout(act);
        headerRow.setOrientation(LinearLayout.HORIZONTAL);
        headerRow.setGravity(Gravity.CENTER_VERTICAL);
        TextView titleView = new TextView(act);
        titleView.setText(Localize.t(act, "Host 语音设置", "Host voice settings"));
        titleView.setTextColor(p.textPrimary);
        titleView.setTextSize(15);
        titleView.setTypeface(null, Typeface.BOLD);
        headerRow.addView(titleView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView badgeView = new TextView(act);
        badgeView.setText("Host");
        badgeView.setTextColor(p.blueAccent);
        badgeView.setTextSize(11);
        badgeView.setPadding(UiChrome.dp(act, 8), UiChrome.dp(act, 2), UiChrome.dp(act, 8), UiChrome.dp(act, 2));
        badgeView.setBackground(UiChrome.roundRect(p.dark ? 0x2660A5FA : 0x1A2563EB, UiChrome.dp(act, 10), p.blueAccent, UiChrome.dp(act, 1)));
        headerRow.addView(badgeView);
        card.addView(headerRow);

        TextView voiceHeader = new TextView(act);
        voiceHeader.setTextColor(p.textSecondary);
        voiceHeader.setTextSize(12.5f);
        voiceHeader.setText(Localize.t(act, "通话音色（点击立即切换）", "Voice (tap to switch immediately)"));
        LinearLayout.LayoutParams vhLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        vhLp.topMargin = UiChrome.dp(act, 10);
        vhLp.bottomMargin = UiChrome.dp(act, 6);
        card.addView(voiceHeader, vhLp);

        ProgressBar spinner = new ProgressBar(act);
        LinearLayout.LayoutParams spinLp = new LinearLayout.LayoutParams(UiChrome.dp(act, 22), UiChrome.dp(act, 22));
        spinLp.bottomMargin = UiChrome.dp(act, 6);
        card.addView(spinner, spinLp);
        sSpinnerRef = new WeakReference<>(spinner);

        TextView hint = new TextView(act);
        hint.setTextColor(p.textSecondary);
        hint.setTextSize(12);
        hint.setPadding(0, UiChrome.dp(act, 4), 0, UiChrome.dp(act, 6));
        hint.setVisibility(View.GONE);
        hint.setOnClickListener(v -> {
            if (!sOptionsLoading && sOptionsError != null) {
                sOptionsError = null;
                sOptionsLoaded = false;
                spinner.setVisibility(View.VISIBLE);
                hint.setVisibility(View.GONE);
                fetchHostVoiceOptions(act);
            }
        });
        card.addView(hint, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        sHintRef = new WeakReference<>(hint);

        ScrollView scroll = new ScrollView(act);
        LinearLayout voiceList = new LinearLayout(act);
        voiceList.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(voiceList);
        sVoiceListRef = new WeakReference<>(voiceList);

        int maxListH = Math.max(UiChrome.dp(act, 110), Math.min(UiChrome.dp(act, 230), availH - UiChrome.dp(act, 175)));
        LinearLayout.LayoutParams scrollLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, maxListH);
        card.addView(scroll, scrollLp);

        View divider = new View(act);
        divider.setBackgroundColor(p.border);
        LinearLayout.LayoutParams divLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, UiChrome.dp(act, 1)));
        divLp.topMargin = UiChrome.dp(act, 8);
        divLp.bottomMargin = UiChrome.dp(act, 10);
        card.addView(divider, divLp);

        TextView speedHeader = new TextView(act);
        speedHeader.setTextColor(p.textPrimary);
        speedHeader.setTextSize(13.5f);
        speedHeader.setText(formatSpeedTitle(act, selectedSpeed[0]));
        card.addView(speedHeader);

        SeekBar seekBar = new SeekBar(act);
        seekBar.setMax(30); // 0.50 .. 2.00 step 0.05
        seekBar.setProgress(Math.max(0, Math.min(30, Math.round((selectedSpeed[0] - 0.5f) / 0.05f))));
        LinearLayout.LayoutParams seekLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        seekLp.topMargin = UiChrome.dp(act, 4);
        card.addView(seekBar, seekLp);

        LinearLayout speedChips = new LinearLayout(act);
        speedChips.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams chipsLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        chipsLp.topMargin = UiChrome.dp(act, 4);
        card.addView(speedChips, chipsLp);

        final List<TextView> chipViews = new ArrayList<>();
        final float[] presets = new float[] { 0.75f, 1.0f, 1.25f, 1.5f };
        for (float preset : presets) {
            TextView chip = new TextView(act);
            chip.setText(String.format(Locale.US, "%.2fx", preset).replaceAll("\\.?0+x$", "x"));
            chip.setTextSize(12);
            chip.setGravity(Gravity.CENTER);
            chip.setPadding(UiChrome.dp(act, 8), UiChrome.dp(act, 5), UiChrome.dp(act, 8), UiChrome.dp(act, 5));
            LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            clp.setMargins(UiChrome.dp(act, 3), 0, UiChrome.dp(act, 3), 0);
            chip.setTag(preset);
            chip.setOnClickListener(v -> {
                selectedSpeed[0] = preset;
                seekBar.setProgress(Math.round((preset - 0.5f) / 0.05f));
                speedHeader.setText(formatSpeedTitle(act, preset));
                refreshSpeedChips(act, p, chipViews, preset);
                applyVoicePreference(act, selectedId[0], selectedSpeed[0]);
            });
            speedChips.addView(chip, clp);
            chipViews.add(chip);
        }
        refreshSpeedChips(act, p, chipViews, selectedSpeed[0]);

        seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                float val = 0.5f + progress * 0.05f;
                selectedSpeed[0] = val;
                speedHeader.setText(formatSpeedTitle(act, val));
                refreshSpeedChips(act, p, chipViews, val);
            }
            @Override public void onStartTrackingTouch(SeekBar bar) {}
            @Override
            public void onStopTrackingTouch(SeekBar bar) {
                applyVoicePreference(act, selectedId[0], selectedSpeed[0]);
            }
        });

        populateVoiceRows(act, p, voiceList, null, null, hint, selectedId, selectedSpeed);
    }

    private static void fetchHostVoiceOptions(Activity act) {
        if (sOptionsLoading || sOptionsLoaded) return;
        sOptionsLoading = true;
        final Context appCtx = act.getApplicationContext();
        IO.execute(() -> {
            JSONObject opts = null;
            String err = null;
            try {
                opts = HostApiClient.getVoiceOptions(appCtx);
            } catch (Throwable t) {
                err = t.getMessage();
            }
            final JSONObject fOpts = opts;
            final String fErr = err;
            MAIN.post(() -> {
                sOptionsLoading = false;
                if (!sSettingsOpen) return;
                sOptionsLoaded = (fErr == null);
                sCachedOptions = fOpts;
                sOptionsError = fErr;
                ProgressBar sp = sSpinnerRef.get();
                if (sp != null) sp.setVisibility(View.GONE);
                LinearLayout list = sVoiceListRef.get();
                TextView hint = sHintRef.get();
                if (list != null && hint != null) {
                    String[] selId = new String[] { Storage.getVoicePreferenceId(act) };
                    float[] selSpeed = new float[] { Storage.getVoicePreferenceSpeed(act) };
                    populateVoiceRows(act, UiChrome.palette(act), list, fOpts, fErr, hint, selId, selSpeed);
                }
            });
        });
    }

    private static void populateVoiceRows(
            Activity act, UiChrome.Palette p, LinearLayout container,
            JSONObject opts, String err, TextView hint, String[] selectedId, float[] selectedSpeed) {
        container.removeAllViews();
        sVoiceRowRefs.clear();

        List<String[]> items = new ArrayList<>();
        boolean allowAuto = opts == null || opts.optBoolean("automatic", true);
        if (allowAuto) {
            items.add(new String[] { "", Localize.t(act, "自动（Host 默认）", "Automatic (Host default)"), "" });
        }

        JSONArray voices = opts != null ? opts.optJSONArray("voices") : null;
        if (voices != null) {
            for (int i = 0; i < voices.length(); i++) {
                JSONObject v = voices.optJSONObject(i);
                if (v == null) continue;
                String id = v.optString("id", "").trim();
                String name = v.optString("name", id).trim();
                if (id.isEmpty()) continue;
                String langs = "";
                JSONArray la = v.optJSONArray("languages");
                if (la != null && la.length() > 0) {
                    StringBuilder sb = new StringBuilder();
                    for (int j = 0; j < la.length(); j++) {
                        if (j > 0) sb.append(", ");
                        sb.append(la.optString(j, ""));
                    }
                    langs = sb.toString();
                }
                items.add(new String[] { id, name, langs });
            }
        }

        if (err != null && !err.trim().isEmpty()) {
            hint.setText(Localize.t(act, "加载音色失败（点击重试）：", "Load failed (tap to retry): ") + err);
            hint.setTextColor(p.danger);
            hint.setVisibility(View.VISIBLE);
        } else if (opts != null && (voices == null || voices.length() == 0)) {
            hint.setText(Localize.t(act, "Host 暂未配置可选音色，可先调节语速。", "No Host voices configured; speed still applies."));
            hint.setTextColor(p.textSecondary);
            hint.setVisibility(View.VISIBLE);
        } else {
            hint.setVisibility(View.GONE);
        }

        for (String[] item : items) {
            final String id = item[0];
            final String label = item[1];
            final String sub = item[2];

            LinearLayout row = new LinearLayout(act);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setClickable(true);
            row.setPadding(UiChrome.dp(act, 10), UiChrome.dp(act, 9), UiChrome.dp(act, 10), UiChrome.dp(act, 9));

            TextView titleView = new TextView(act);
            titleView.setText(sub.isEmpty() ? label : (label + "  ·  " + sub));
            titleView.setTextSize(13.5f);
            LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            row.addView(titleView, tlp);

            TextView checkView = new TextView(act);
            checkView.setText("✓");
            checkView.setTextSize(14);
            row.addView(checkView);

            Map<String, Object> ref = new HashMap<>();
            ref.put("id", id);
            ref.put("row", row);
            ref.put("title", titleView);
            ref.put("check", checkView);
            sVoiceRowRefs.add(ref);

            row.setOnClickListener(v -> {
                selectedId[0] = id;
                refreshVoiceRowStyles(act, p, sVoiceRowRefs, selectedId[0]);
                applyVoicePreference(act, id, Storage.getVoicePreferenceSpeed(act));
            });

            LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            rlp.bottomMargin = UiChrome.dp(act, 6);
            container.addView(row, rlp);
        }

        refreshVoiceRowStyles(act, p, sVoiceRowRefs, selectedId[0]);
    }

    private static void refreshVoiceRowStyles(
            Activity act, UiChrome.Palette p, List<Map<String, Object>> rowRefs, String selectedId) {
        for (Map<String, Object> ref : rowRefs) {
            String id = (String) ref.get("id");
            boolean active = selectedId != null ? selectedId.equals(id) : "".equals(id);
            LinearLayout row = (LinearLayout) ref.get("row");
            TextView title = (TextView) ref.get("title");
            TextView check = (TextView) ref.get("check");
            row.setBackground(UiChrome.roundRect(
                    active ? (p.dark ? 0x2660A5FA : 0x1A2563EB) : p.bgSurface2,
                    UiChrome.dp(act, 10),
                    active ? p.blueAccent : p.border,
                    UiChrome.dp(act, 1)));
            title.setTextColor(active ? p.textPrimary : p.textSecondary);
            check.setTextColor(p.blueAccent);
            check.setVisibility(active ? View.VISIBLE : View.INVISIBLE);
        }
    }

    private static void refreshSpeedChips(Activity act, UiChrome.Palette p, List<TextView> chips, float speed) {
        for (TextView chip : chips) {
            float val = (Float) chip.getTag();
            boolean active = Math.abs(val - speed) < 0.025f;
            chip.setBackground(UiChrome.roundRect(
                    active ? p.accent : p.bgSurface2,
                    UiChrome.dp(act, 8),
                    active ? p.accent : p.border,
                    UiChrome.dp(act, 1)));
            chip.setTextColor(active ? p.accentText : p.textSecondary);
        }
    }

    private static String formatSpeedTitle(Context ctx, float speed) {
        String s = String.format(Locale.US, "%.2fx", speed).replaceAll("0+x$", "x").replace(".x", ".0x");
        return Localize.t(ctx, "语速：", "Speed: ") + s;
    }

    private static void applyVoicePreference(Activity act, String voiceId, float speed) {
        Storage.saveVoicePreference(act, voiceId, speed);
        String agentId = activeAgentId();
        JSONObject pref = Storage.getVoicePreferenceObject(act);
        if (agentId.isEmpty()) {
            toast(act, Localize.t(act, "已保存语音通话设置。", "Saved voice call settings."));
            return;
        }
        final Context appCtx = act.getApplicationContext();
        IO.execute(() -> {
            try {
                JSONObject res = HostApiClient.putVoicePreference(appCtx, agentId, pref);
                boolean applied = res != null && res.optBoolean("applied", false);
                MAIN.post(() -> toast(act, applied
                        ? Localize.t(act, "已切换音色，下一句实时生效。", "Applied to active call.")
                        : Localize.t(act, "已保存语音设置，将在通话中使用。", "Saved for voice calls.")));
            } catch (Throwable t) {
                MAIN.post(() -> toast(act, Localize.t(act, "已本地保存（未能同步 Host）。", "Saved locally.")));
            }
        });
    }

    private static void renderReplayButtons(
            Activity act, ViewGroup decorGroup, ScanState st,
            boolean allowReplay,
            int screenW, int screenH, int headerMaxY, int bottomInset) {
        FrameLayout layer;
        View existingLayer = decorGroup.findViewWithTag(REPLAY_LAYER_TAG);
        if (existingLayer instanceof FrameLayout) {
            layer = (FrameLayout) existingLayer;
        } else {
            if (existingLayer != null) decorGroup.removeView(existingLayer);
            layer = new FrameLayout(act);
            layer.setTag(REPLAY_LAYER_TAG);
            decorGroup.addView(layer, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }

        if (!allowReplay) {
            if (layer.getChildCount() > 0) layer.removeAllViews();
            sLastReplaySig = "";
            return;
        }

        int minY = headerMaxY + UiChrome.dp(act, 4);
        int maxY = screenH - bottomInset - UiChrome.dp(act, st.hasComposer ? 84 : 24);
        List<TurnCandidate> turns = new ArrayList<>();
        Set<String> seenCoords = new HashSet<>();

        if (!st.turnViews.isEmpty()) {
            collectTurnCandidatesFromTurnViews(act, st, turns, seenCoords, screenW, screenH, minY, maxY);
        } else {
            collectTurnCandidatesFromTextNodes(act, st, turns, seenCoords, screenW, screenH, minY, maxY);
        }

        if (turns.isEmpty()) {
            if (layer.getChildCount() > 0) layer.removeAllViews();
            sLastReplaySig = "";
            return;
        }

        UiChrome.Palette p = UiChrome.palette(act);
        int btnSize = UiChrome.dp(act, 24);
        int gap = UiChrome.dp(act, 6);
        int bubblePad = UiChrome.dp(act, 14);
        int safeMargin = UiChrome.dp(act, 6);

        StringBuilder sigBuilder = new StringBuilder();
        sigBuilder.append(p.dark ? 'D' : 'L').append('|').append(sLoadingKey).append('|').append(sPlayingKey).append('|').append(sErrorKey);
        List<int[]> placements = new ArrayList<>(turns.size());
        for (TurnCandidate turn : turns) {
            int bx;
            if ("user".equals(turn.speaker)) {
                bx = Math.max(turn.containerLeft + safeMargin, turn.left - bubblePad - btnSize - gap);
            } else {
                bx = Math.min(turn.containerRight - btnSize - safeMargin, turn.right + bubblePad + gap);
            }
            bx = Math.max(safeMargin, Math.min(bx, screenW - btnSize - safeMargin));
            int by = Math.max(minY, Math.min((turn.top + turn.bottom - btnSize) / 2, maxY - btnSize));
            placements.add(new int[] { bx, by });
            sigBuilder.append(';').append(turn.key).append('@').append(bx).append(',').append(by);
        }

        String nextSig = sigBuilder.toString();
        if (nextSig.equals(sLastReplaySig) && layer.getChildCount() == turns.size()) {
            return;
        }
        sLastReplaySig = nextSig;

        layer.removeAllViews();
        for (int i = 0; i < turns.size(); i++) {
            final TurnCandidate turn = turns.get(i);
            int[] pos = placements.get(i);
            String state = "idle";
            if (turn.key.equals(sLoadingKey)) state = "loading";
            else if (turn.key.equals(sPlayingKey)) state = "playing";
            else if (turn.key.equals(sErrorKey)) state = "error";

            ReplayButtonView btn = new ReplayButtonView(act, p, state);
            String preview = turn.text.length() > 16 ? turn.text.substring(0, 16) : turn.text;
            btn.setContentDescription(Localize.t(act, "重播语音: ", "Replay voice: ") + preview);
            btn.setClickable(true);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(btnSize, btnSize);
            lp.gravity = Gravity.TOP | Gravity.START;
            lp.leftMargin = pos[0];
            lp.topMargin = pos[1];
            btn.setElevation(UiChrome.dp(act, 6));
            btn.setOnClickListener(v -> onReplayButtonClicked(act, turn));
            layer.addView(btn, lp);
        }
        layer.bringToFront();
    }

    private static void collectTurnCandidatesFromTurnViews(
            Activity act, ScanState st, List<TurnCandidate> turns, Set<String> seenCoords,
            int screenW, int screenH, int minY, int maxY) {
        for (View tvRoot : st.turnViews) {
            TextView primary = findBestTurnTextView(act, tvRoot, screenW, screenH);
            if (primary == null) continue;
            String text = primary.getText() != null ? primary.getText().toString().trim() : "";
            int[] loc = new int[2];
            primary.getLocationOnScreen(loc);
            int left = loc[0];
            int top = loc[1];
            int right = left + primary.getWidth();
            int bottom = top + primary.getHeight();
            if (top < minY || bottom > maxY) continue;

            ViewGroup container = findTranscriptContainer(primary, st.transcriptContainers, tvRoot);
            addCandidate(act, text, left, top, right, bottom, container, screenW, seenCoords, turns);
        }
    }

    private static void collectTurnCandidatesFromTextNodes(
            Activity act, ScanState st, List<TurnCandidate> turns, Set<String> seenCoords,
            int screenW, int screenH, int minY, int maxY) {
        boolean isModalTranscriptSheet = !st.hasComposer
                && !st.hasSettingsSheet
                && st.hasVoiceReceipt;
        Set<ViewGroup> containers = new HashSet<>(st.transcriptContainers);
        if (!isModalTranscriptSheet && containers.isEmpty()) {
            for (TextView header : st.receiptHeaders) {
                ViewGroup container = findReceiptContainer(act, header, screenW, screenH);
                if (container != null) containers.add(container);
            }
        }
        if (!isModalTranscriptSheet && containers.isEmpty()) return;

        for (TextView tv : st.textNodes) {
            String text = tv.getText() != null ? tv.getText().toString().trim() : "";
            if (!isEligibleTurnText(act, tv, text, screenW, screenH)) continue;

            int[] loc = new int[2];
            tv.getLocationOnScreen(loc);
            int left = loc[0];
            int top = loc[1];
            int right = left + tv.getWidth();
            int bottom = top + tv.getHeight();
            if (top < minY || bottom > maxY) continue;

            ViewGroup matched = isModalTranscriptSheet ? null : findTranscriptContainer(tv, containers, null);
            if (!isModalTranscriptSheet && matched == null) continue;

            addCandidate(act, text, left, top, right, bottom, matched, screenW, seenCoords, turns);
        }
    }

    private static void addCandidate(
            Activity act, String text, int left, int top, int right, int bottom,
            ViewGroup container, int screenW, Set<String> seenCoords, List<TurnCandidate> turns) {
        int cLeft = 0;
        int cRight = screenW;
        if (container != null && container.getWidth() >= UiChrome.dp(act, 140)) {
            int[] cLoc = new int[2];
            container.getLocationOnScreen(cLoc);
            cLeft = cLoc[0];
            cRight = cLoc[0] + container.getWidth();
        }
        int centerContainer = (cLeft + cRight) / 2;
        int centerBubble = (left + right) / 2;
        String speaker = centerBubble > centerContainer + UiChrome.dp(act, 14) ? "user" : "assistant";

        String dedupCoord = speaker + "@" + (top / 6) + ":" + text;
        if (!seenCoords.add(dedupCoord)) return;

        String key = activeAgentId() + "|" + speaker + "|" + text;
        turns.add(new TurnCandidate(key, text, speaker, left, top, right, bottom, cLeft, cRight));
    }

    private static TextView findBestTurnTextView(Activity act, View root, int screenW, int screenH) {
        if (root instanceof TextView && !(root instanceof EditText)) {
            TextView tv = (TextView) root;
            String text = tv.getText() != null ? tv.getText().toString().trim() : "";
            return isEligibleTurnText(act, tv, text, screenW, screenH) ? tv : null;
        }
        if (!(root instanceof ViewGroup)) return null;
        TextView best = null;
        int bestLen = -1;
        ViewGroup vg = (ViewGroup) root;
        for (int i = 0; i < vg.getChildCount(); i++) {
            View child = vg.getChildAt(i);
            if (child == null || child.getVisibility() != View.VISIBLE) continue;
            TextView cand = findBestTurnTextView(act, child, screenW, screenH);
            if (cand != null) {
                int len = cand.getText() != null ? cand.getText().length() : 0;
                if (len > bestLen) {
                    bestLen = len;
                    best = cand;
                }
            }
        }
        return best;
    }

    private static ViewGroup findTranscriptContainer(View leaf, Iterable<ViewGroup> containers, View stopAt) {
        for (ViewGroup rc : containers) {
            if (isDescendantOf(leaf, rc)) return rc;
        }
        if (stopAt != null && stopAt.getParent() instanceof ViewGroup) {
            return (ViewGroup) stopAt.getParent();
        }
        return null;
    }

    private static ViewGroup findReceiptContainer(Activity act, View leaf, int screenW, int screenH) {
        View cur = leaf;
        ViewGroup best = null;
        int minW = Math.round(screenW * 0.42f);
        int minH = UiChrome.dp(act, 72);
        int maxH = Math.round(screenH * 0.62f);
        for (int i = 0; i < 8; i++) {
            if (!(cur.getParent() instanceof ViewGroup)) break;
            ViewGroup parent = (ViewGroup) cur.getParent();
            String cls = parent.getClass().getSimpleName().toLowerCase(Locale.US);
            if (cls.contains("scroll") || cls.contains("recycler")) break;
            if (parent.getWidth() >= minW && parent.getHeight() >= minH && parent.getHeight() <= maxH) {
                best = parent;
            }
            cur = parent;
        }
        return best;
    }

    private static boolean isDescendantOf(View child, ViewGroup ancestor) {
        View cur = child;
        for (int i = 0; i < 16; i++) {
            if (!(cur.getParent() instanceof View)) return false;
            View p = (View) cur.getParent();
            if (p == ancestor) return true;
            cur = p;
        }
        return false;
    }

    private static boolean isEligibleTurnText(Activity act, TextView tv, String text, int screenW, int screenH) {
        if (text.length() < 2) return false;
        if (text.length() > 2400) return false;
        if (TIME_ONLY_RE.matcher(text).matches()) return false;
        if (RECEIPT_HEADER_RE.matcher(text).matches()) return false;
        if (SPEED_LABEL_RE.matcher(text).matches()) return false;
        if (isCallStatusLabel(text)) return false;
        if ("正在发送...".equals(text) || "发送".equals(text) || "取消".equals(text)
                || "确定".equals(text) || "复制".equals(text) || "重新生成".equals(text)
                || "Couldn't load this call.".equalsIgnoreCase(text) || "Retry".equalsIgnoreCase(text)
                || "无法加载此通话".equals(text) || "重试".equals(text)
                || "👍".equals(text) || "👎".equals(text) || "•••".equals(text) || "...".equals(text)
                || "今天".equals(text) || "昨天".equals(text) || "Today".equals(text) || "Yesterday".equals(text)) {
            return false;
        }
        if (tv.getWidth() < UiChrome.dp(act, 28) || tv.getHeight() < UiChrome.dp(act, 14)) return false;
        if (tv.getWidth() > Math.round(screenW * 0.88f) && tv.getHeight() < UiChrome.dp(act, 30)) return false;
        return tv.getHeight() <= Math.round(screenH * 0.45f);
    }

    private static void onReplayButtonClicked(Activity act, TurnCandidate turn) {
        if (turn.key.equals(sPlayingKey) || turn.key.equals(sLoadingKey)) {
            stopPlayback(true);
            return;
        }
        String agentId = activeAgentId();
        if (agentId.isEmpty()) {
            toast(act, Localize.t(act, "请先选择 Bot。", "Choose a Bot first."));
            return;
        }
        stopPlayback(false);
        sLoadingKey = turn.key;
        sErrorKey = "";
        scheduleScan(0L);

        final JSONObject voicePref = Storage.getVoicePreferenceObject(act);
        final Context appCtx = act.getApplicationContext();
        IO.execute(() -> {
            try {
                JSONObject res = HostApiClient.fetchVoiceReplay(appCtx, agentId, turn.speaker, turn.text, voicePref);
                String b64 = res != null ? res.optString("audioBase64", "") : "";
                if (b64.isEmpty()) {
                    throw new IllegalStateException(Localize.t(appCtx, "未返回音频。", "No audio returned."));
                }
                byte[] wavBytes = Base64.decode(b64, Base64.DEFAULT);
                File wavFile = new File(appCtx.getCacheDir(), "voice_replay_" + Integer.toHexString(turn.key.hashCode()) + ".wav");
                try (FileOutputStream fos = new FileOutputStream(wavFile)) {
                    fos.write(wavBytes);
                }
                MAIN.post(() -> {
                    if (!turn.key.equals(sLoadingKey)) {
                        try { wavFile.delete(); } catch (Throwable ignored) {}
                        return;
                    }
                    startMediaPlayback(act, turn.key, wavFile);
                });
            } catch (Throwable t) {
                String msg = t.getMessage();
                MAIN.post(() -> {
                    if (turn.key.equals(sLoadingKey)) {
                        sLoadingKey = "";
                        sErrorKey = turn.key;
                        scheduleScan(0L);
                    }
                    toast(act, msg != null && !msg.trim().isEmpty()
                            ? msg
                            : Localize.t(act, "重播失败，请稍后再试。", "Replay failed."));
                });
            }
        });
    }

    private static void startMediaPlayback(Activity act, String turnKey, File wavFile) {
        stopMediaPlayerOnly();
        try {
            MediaPlayer mp = new MediaPlayer();
            mp.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build());
            mp.setDataSource(wavFile.getAbsolutePath());
            mp.setOnCompletionListener(player -> {
                sLoadingKey = "";
                sPlayingKey = "";
                stopMediaPlayerOnly();
                scheduleScan(0L);
            });
            mp.setOnErrorListener((player, what, extra) -> {
                sLoadingKey = "";
                sPlayingKey = "";
                sErrorKey = turnKey;
                stopMediaPlayerOnly();
                scheduleScan(0L);
                toast(act, Localize.t(act, "音频播放失败。", "Audio playback failed."));
                return true;
            });
            mp.prepare();
            sMediaPlayer = mp;
            sActiveWavFile = wavFile;
            sLoadingKey = "";
            sPlayingKey = turnKey;
            mp.start();
            scheduleScan(0L);
        } catch (Throwable t) {
            sLoadingKey = "";
            sPlayingKey = "";
            sErrorKey = turnKey;
            try { wavFile.delete(); } catch (Throwable ignored) {}
            scheduleScan(0L);
            toast(act, Localize.t(act, "无法播放语音缓存。", "Could not play audio."));
        }
    }

    private static void stopPlayback(boolean rescan) {
        sLoadingKey = "";
        sPlayingKey = "";
        stopMediaPlayerOnly();
        if (rescan) scheduleScan(0L);
    }

    private static void stopMediaPlayerOnly() {
        MediaPlayer mp = sMediaPlayer;
        sMediaPlayer = null;
        if (mp != null) {
            try { if (mp.isPlaying()) mp.stop(); } catch (Throwable ignored) {}
            try { mp.release(); } catch (Throwable ignored) {}
        }
        File f = sActiveWavFile;
        sActiveWavFile = null;
        if (f != null) {
            try { f.delete(); } catch (Throwable ignored) {}
        }
    }

    private static void toast(Activity act, String msg) {
        if (act == null || act.isFinishing() || msg == null || msg.isEmpty()) return;
        Toast.makeText(act, msg, Toast.LENGTH_SHORT).show();
    }

    private static int topInsetPx(View decor, Activity act) {
        try {
            WindowInsets insets = decor.getRootWindowInsets();
            if (insets != null) {
                int top = insets.getSystemWindowInsetTop();
                if (top > 0) return top;
            }
        } catch (Throwable ignored) {}
        int resId = act.getResources().getIdentifier("status_bar_height", "dimen", "android");
        return resId > 0 ? act.getResources().getDimensionPixelSize(resId) : UiChrome.dp(act, 28);
    }

    private static int bottomInsetPx(View decor, Activity act) {
        try {
            WindowInsets insets = decor.getRootWindowInsets();
            if (insets != null) return insets.getSystemWindowInsetBottom();
        } catch (Throwable ignored) {}
        return UiChrome.dp(act, 12);
    }

    /** Crisp 24dp circular transcript bubble replay pill (▶ play, … loading, ■ stop). */
    private static final class ReplayButtonView extends View {
        private final Paint bgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint borderPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint fgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path triPath = new Path();
        private final RectF stopRect = new RectF();
        private final String state;

        ReplayButtonView(Context context, UiChrome.Palette p, String state) {
            super(context);
            this.state = state;
            borderPaint.setStyle(Paint.Style.STROKE);
            borderPaint.setStrokeWidth(UiChrome.dp(context, 1));
            if ("playing".equals(state)) {
                bgPaint.setColor(0x2610A37F);
                borderPaint.setColor(0xB310A37F);
                fgPaint.setColor(0xFF10A37F);
            } else if ("error".equals(state)) {
                bgPaint.setColor(0x22DC4446);
                borderPaint.setColor(0xB3DC4446);
                fgPaint.setColor(0xFFDC4446);
            } else {
                bgPaint.setColor(p.dark ? 0xD924242B : 0xEBFFFFFF);
                borderPaint.setColor(p.border);
                fgPaint.setColor(p.textPrimary);
            }
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float w = getWidth();
            float h = getHeight();
            float cx = w * 0.5f;
            float cy = h * 0.5f;
            float r = Math.min(w, h) * 0.5f - UiChrome.dp(getContext(), 0.8f);
            canvas.drawCircle(cx, cy, r, bgPaint);
            canvas.drawCircle(cx, cy, r, borderPaint);

            if ("playing".equals(state)) {
                float hs = r * 0.34f;
                stopRect.set(cx - hs, cy - hs, cx + hs, cy + hs);
                canvas.drawRoundRect(stopRect, hs * 0.25f, hs * 0.25f, fgPaint);
            } else if ("loading".equals(state)) {
                float dr = Math.max(1.5f, r * 0.13f);
                canvas.drawCircle(cx - r * 0.36f, cy, dr, fgPaint);
                canvas.drawCircle(cx, cy, dr, fgPaint);
                canvas.drawCircle(cx + r * 0.36f, cy, dr, fgPaint);
            } else {
                float dx = r * 0.38f;
                float dy = r * 0.42f;
                triPath.reset();
                triPath.moveTo(cx - dx * 0.55f, cy - dy);
                triPath.lineTo(cx + dx * 0.95f, cy);
                triPath.lineTo(cx - dx * 0.55f, cy + dy);
                triPath.close();
                canvas.drawPath(triPath, fgPaint);
            }
        }
    }
}
