package dev.rokbot.nativeapp;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.LinearGradient;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.LinearInterpolator;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputConnectionWrapper;
import android.view.inputmethod.InputMethodManager;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

import dev.rokbot.app.ui.components.RokBotHaptics;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;

import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * 1:1 Pure #000000 Cloud Computer Viewer matching RokBot's original mobile design:
 * - Minimal floating SandHeader: [<] + [Bot Avatar + Name] on left, [?] (or [⋯] + [?] in control) on right
 * - Floating DesktopActionBar over subtle bottom gradient scrim (rides above soft keyboard when open)
 *   - Watch mode: centered [Take control / 取得控制权]
 *   - Control mode: [Clipboard] [Stop / I'm done] ([Esc] [Tab] when keyboard open) [Keyboard]
 * - [⋯] Overflow menu (Control mode only): Trackpad mode switch, Recenter pointer, Reset zoom
 * - [?] Help sheet: "Using the computer / 使用电脑说明"
 */
public class ComputerViewerActivity extends Activity {
    public static final String EXTRA_AGENT_ID = "agentId";
    public static final String EXTRA_AGENT_NAME = "agentName";
    public static final String EXTRA_INTERACTIVE = "interactive";
    public static final String EXTRA_HANDOFF_REQUEST_ID = "handoffRequestId";

    public static final class ImeDeltaResult {
        public final int backspaceCount;
        public final String textToInsert;
        public final String nextCommittedText;
        public final boolean shouldClearBuffer;

        public ImeDeltaResult(int backspaceCount, String textToInsert, String nextCommittedText, boolean shouldClearBuffer) {
            this.backspaceCount = backspaceCount;
            this.textToInsert = textToInsert;
            this.nextCommittedText = nextCommittedText;
            this.shouldClearBuffer = shouldClearBuffer;
        }
    }

    /**
     * Pure CJK-safe composing-span delta extractor:
     * - Never clears the EditText buffer while an IME composing span is active (`composingStart >= 0`).
     * - Emits only the committed prefix delta before `composingStart` while composing, and finalizes + clears when `composingStart == -1`.
     */
    public static ImeDeltaResult extractComposingDelta(String lastCommitted, String fullText, int composingStart) {
        String prev = lastCommitted != null ? lastCommitted : "";
        String curr = fullText != null ? fullText : "";
        if (composingStart >= 0) {
            int safeEnd = Math.min(composingStart, curr.length());
            String committedPrefix = curr.substring(0, safeEnd);
            int common = commonPrefixLength(prev, committedPrefix);
            int bs = prev.length() - common;
            String insert = committedPrefix.substring(common);
            return new ImeDeltaResult(bs, insert, committedPrefix, false);
        }
        int common = commonPrefixLength(prev, curr);
        int bs = prev.length() - common;
        String insert = curr.substring(common);
        boolean shouldClear = !curr.isEmpty();
        return new ImeDeltaResult(bs, insert, "", shouldClear);
    }

    private static int commonPrefixLength(String a, String b) {
        int max = Math.min(a.length(), b.length());
        int i = 0;
        while (i < max && a.charAt(i) == b.charAt(i)) {
            i++;
        }
        if (i > 0 && Character.isHighSurrogate(a.charAt(i - 1))) {
            i--;
        }
        return i;
    }

    private static final int COLOR_BG_ROOT = 0xFF000000;
    private static final int COLOR_CIRCLE_BTN_FILL = 0xE6222226;
    private static final int COLOR_CIRCLE_BTN_STROKE = 0x24FFFFFF;
    private static final int COLOR_PILL_FILL = 0xE6222226;
    private static final int COLOR_PILL_STROKE = 0x24FFFFFF;
    private static final int COLOR_PILL_PRIMARY_FILL = 0xFFFDFDFD;
    private static final int COLOR_PILL_PRIMARY_TEXT = 0xFF141414;
    private static final int COLOR_PILL_ACTIVE_FILL = 0xFFFFFFFF;
    private static final int COLOR_PILL_ACTIVE_TEXT = 0xFF141414;
    private static final int COLOR_TEXT_PRIMARY = 0xFFFFFFFF;
    private static final int COLOR_TEXT_SECONDARY = 0xB8FFFFFF;

    private static final Pattern SECURE_ATTR_PATTERN = Pattern.compile(";\\s*secure\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern DOMAIN_ATTR_PATTERN = Pattern.compile(";\\s*domain=[^;]*", Pattern.CASE_INSENSITIVE);
    private static final Pattern VNC_STATIC_SUFFIX_PATTERN = Pattern.compile(
            "^/(?:[A-Za-z0-9_.@-]+/)*(?:[A-Za-z0-9_.@-]+\\.(?:js|mjs|css|html|json|svg|png|gif|jpg|jpeg|webp|ico|woff2?|ttf|otf|mp3|ogg|oga|wav|map))?$",
            Pattern.CASE_INSENSITIVE
    );

    private static final String PREFS_VNC = "rokbot_vnc_prefs";
    private static final String KEY_POINTER_MODE = "rokbot.vncPointerMode";
    private static final Pattern HTML_HEAD_OPEN_PATTERN =
            Pattern.compile("<head(?:\\s[^>]*)?>", Pattern.CASE_INSENSITIVE);
    private static final String VNC_NO_H264_PROBE_SCRIPT =
            "<script id=\"rokbot-vnc-no-h264\">try{delete window.VideoDecoder;}catch(_e){try{Object.defineProperty(window,'VideoDecoder',{value:undefined,configurable:true});}catch(_e2){}}</script>";

    public static String injectVncHtmlPatches(String html, String bridgeHtml) {
        String bodyStr = html != null ? html : "";
        if (!bodyStr.contains("rokbot-vnc-no-h264") && !bodyStr.contains("delete window.VideoDecoder")) {
            java.util.regex.Matcher headOpen = HTML_HEAD_OPEN_PATTERN.matcher(bodyStr);
            if (headOpen.find()) {
                bodyStr = bodyStr.substring(0, headOpen.end())
                        + VNC_NO_H264_PROBE_SCRIPT
                        + bodyStr.substring(headOpen.end());
            } else {
                bodyStr = VNC_NO_H264_PROBE_SCRIPT + "\n" + bodyStr;
            }
        }
        if (bridgeHtml != null && !bridgeHtml.isEmpty() && !bodyStr.contains("rokbot-vnc-embed-bridge")) {
            int headClose = bodyStr.toLowerCase(Locale.US).indexOf("</head>");
            if (headClose >= 0) {
                bodyStr = bodyStr.substring(0, headClose) + "\n" + bridgeHtml + "\n" + bodyStr.substring(headClose);
            } else {
                bodyStr = bridgeHtml + "\n" + bodyStr;
            }
        }
        return bodyStr;
    }

    public static String normalizeVncSocketPathParam(String rawVal) {
        if (rawVal == null || rawVal.isEmpty()) return rawVal;
        if (rawVal.matches("^(?:%2[Ff]|/){2,}.*")) {
            String prefix = rawVal.startsWith("/") ? "/" : "%2F";
            return prefix + rawVal.replaceFirst("^(?:%2[Ff]|/)+", "");
        }
        if (rawVal.matches("^vnc(?:%2[Ff]|/).*")) {
            String prefix = rawVal.startsWith("vnc/") ? "/" : "%2F";
            return prefix + rawVal;
        }
        return rawVal;
    }

    public static boolean shouldAutoBootBox(String state, String boxState, boolean autoBootAttempted, boolean bootRequested) {
        if (autoBootAttempted || bootRequested) return false;
        return "stopped".equalsIgnoreCase(state)
                || "absent".equalsIgnoreCase(state)
                || "sleeping".equalsIgnoreCase(state)
                || "hibernating".equalsIgnoreCase(state)
                || "stopped".equalsIgnoreCase(boxState)
                || "absent".equalsIgnoreCase(boxState);
    }

    private String mAgentId;
    private String mAgentName;
    private boolean mInteractive = false;
    private boolean mHasActiveHandoff = false;
    private String mHandoffRequestId = null;
    private final String mResizeMode = "scale";
    private String mPointerMode = "trackpad";
    private boolean mLandscapeForced = false;
    private double mZoomScale = 1.0;
    private String mRemoteClipboard = "";
    private boolean mKeyboardVisible = false;
    private boolean mSuppressInputWatcher = false;
    private String mLastCommittedText = "";

    private boolean mStickyCtrl = false;
    private boolean mStickyAlt = false;
    private boolean mStickyCmd = false;

    private String mVncPhase = "connecting";
    private String mStatusError = null;
    private boolean mBoxReady = false;
    private boolean mSyncedOnConnect = false;
    private boolean mHasHoldFrame = false;

    private volatile String mVncOrigin = null;
    private volatile String mVncTicket = null;
    private volatile String mVncSlot = "desktop";
    private volatile String mCachedBridgeAsset = null;
    private static final VncAssetCache VNC_ASSETS = new VncAssetCache();
    private final String mLoopbackSecret = generateLoopbackSecret();
    private final Runnable mConnectWatchdogRunnable = this::runConnectWatchdog;

    private void runConnectWatchdog() {
        if (mDestroyed || mWebView == null) return;
        if ("connected".equals(mVncPhase) || "reconnected".equals(mVncPhase) || !mBoxReady) return;
        try {
            mWebView.evaluateJavascript(
                    "(function(){try{var c=document.documentElement&&document.documentElement.classList&&document.documentElement.classList.contains('noVNC_connected');var s=document.getElementById('noVNC_status');var e=s&&String(s.className||'').indexOf('noVNC_status_error')>=0;return JSON.stringify({c:!!c,e:!!e,t:s?String(s.textContent||'').trim():''});}catch(x){return '{}';}})()",
                    value -> {
                        if (mDestroyed || "connected".equals(mVncPhase) || "reconnected".equals(mVncPhase)) return;
                        try {
                            String raw = value;
                            if (raw != null && raw.startsWith("\"") && raw.endsWith("\"")) {
                                raw = new org.json.JSONTokener(raw).nextValue().toString();
                            }
                            JSONObject o = raw != null && !raw.isEmpty() ? new JSONObject(raw) : new JSONObject();
                            if (o.optBoolean("c", false)) {
                                mVncPhase = "connected";
                                mStatusError = null;
                                updateStageAndChrome();
                                return;
                            }
                            String errMsg = o.optString("t", "").trim();
                            mVncPhase = "error";
                            mStatusError = !errMsg.isEmpty()
                                    ? errMsg
                                    : Localize.t(ComputerViewerActivity.this, "桌面连接超时，请重试", "Desktop connection timed out");
                            updateStageAndChrome();
                        } catch (Throwable ignored) {
                            mVncPhase = "error";
                            mStatusError = Localize.t(ComputerViewerActivity.this, "桌面连接超时，请重试", "Desktop connection timed out");
                            updateStageAndChrome();
                        }
                    }
            );
        } catch (Throwable ignored) {}
    }

    private final List<AgentOption> mSwitchableBots = new ArrayList<>();

    private FrameLayout mRootLayout;
    private FrameLayout mAvatarSlot;
    private TextView mTitleLabel;
    private LinearLayout mHeaderTitleRow;
    private ImageView mRotateButton;
    private ImageView mMoreButton;
    private ImageView mHelpButton;

    private LinearLayout mCenterLoadingView;
    private BoxScreensaverView mScreensaverView;
    private TextView mCenterLoadingLabel;
    private LinearLayout mCenterErrorView;
    private TextView mCenterErrorText;
    private TextView mCenterRetryBtn;

    private FrameLayout mReconnectOverlay;
    private ImageView mHoldFrameImage;
    private HoldFrameShimmerView mHoldShimmerView;
    private TextView mReconnectLabel;
    private TextView mReconnectRetryBtn;
    private TextView mReconnectRecoverBtn;
    private WatchTapHaloView mWatchHaloView;

    private FrameLayout mBottomBarScrim;
    private LinearLayout mBottomBarsStack;
    private HorizontalScrollView mKeyStripScroll;
    private LinearLayout mKeyStripRow;
    private LinearLayout mActionRow;
    private LinearLayout mZoomResetBtn;
    private LinearLayout mWatchTakeControlBtn;
    private TextView mPointerModeBtn;
    private TextView mCopyBtn;
    private TextView mPasteBtn;
    private ImageView mClipboardBtn;
    private TextView mControlStopOrDoneBtn;
    private TextView mCtrlKeyBtn;
    private TextView mAltKeyBtn;
    private TextView mCmdKeyBtn;
    private ImageView mKeyboardBtn;
    private TextView mZoomResetText;
    private VectorIconDrawable mKeyboardIconDrawable;
    private EditText mHiddenImeInput;

    private WebView mWebView;

    public static final int MAX_VNC_BODY_BYTES = 16 * 1024 * 1024;
    public static final int MAX_VNC_CHUNK_BYTES = 4 * 1024 * 1024;
    public static final int MAX_VNC_HEADER_LINE_BYTES = 16 * 1024;
    public static final int MAX_VNC_CHUNK_HEADER_LINE_BYTES = 4096;
    private static final int MAX_PROXY_WORKERS = 32;

    private ServerSocket mProxySocket;
    private int mProxyPort = -1;
    private volatile boolean mProxyRunning = false;
    private ExecutorService mProxyAcceptExecutor;
    private ExecutorService mProxyExecutor;
    private ExecutorService mWsPumpExecutor;
    private final Set<Socket> mActiveSockets = ConcurrentHashMap.newKeySet();
    private volatile boolean mDestroyed = false;
    private int mStartPollCount = 0;
    private boolean mBootRequested = false;
    private boolean mAutoBootAttempted = false;
    private final Handler mMain = new Handler(Looper.getMainLooper());
    private final Runnable mPollRunnable = this::refreshStatus;

    private static final class AgentOption {
        final String id;
        final String name;
        final RokBotAvatars.Look look;

        AgentOption(String id, String name, RokBotAvatars.Look look) {
            this.id = id;
            this.name = name;
            this.look = look;
        }
    }

    private static String generateLoopbackSecret() {
        byte[] bytes = new byte[24];
        new SecureRandom().nextBytes(bytes);
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.US, "%02x", b & 0xff));
        }
        return sb.toString();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        try {
            setTheme(dev.rokbot.app.R.style.Theme_RokBot_Dark);
            requestWindowFeature(Window.FEATURE_NO_TITLE);
        } catch (Throwable ignored) {}
        super.onCreate(savedInstanceState);

        mAgentId = getIntent().getStringExtra(EXTRA_AGENT_ID);
        mAgentName = getIntent().getStringExtra(EXTRA_AGENT_NAME);
        if (mAgentName == null || mAgentName.isEmpty()) {
            mAgentName = Localize.t(this, "Bot", "Bot");
        }
        mInteractive = getIntent().getBooleanExtra(EXTRA_INTERACTIVE, false);
        mHandoffRequestId = getIntent().getStringExtra(EXTRA_HANDOFF_REQUEST_ID);
        mHasActiveHandoff = mInteractive || (mHandoffRequestId != null && !mHandoffRequestId.isEmpty());
        mPointerMode = loadPointerModePref();

        buildUi();
        loadBotAvatarAndRoster();
        startLoopbackProxy();
        refreshStatus();
    }

    private String loadPointerModePref() {
        try {
            SharedPreferences sp = getSharedPreferences(PREFS_VNC, Context.MODE_PRIVATE);
            String saved = sp.getString(KEY_POINTER_MODE, "trackpad");
            return "direct".equals(saved) ? "direct" : "trackpad";
        } catch (Throwable ignored) {
            return "trackpad";
        }
    }

    private void savePointerModePref(String mode) {
        try {
            getSharedPreferences(PREFS_VNC, Context.MODE_PRIVATE)
                    .edit()
                    .putString(KEY_POINTER_MODE, mode)
                    .apply();
        } catch (Throwable ignored) {}
    }

    private void finishWithTransition() {
        hideSoftKeyboard();
        finish();
        try {
            overridePendingTransition(android.R.anim.fade_in, android.R.anim.slide_out_right);
        } catch (Throwable ignored) {}
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (mKeyboardVisible) {
            setKeyboardVisible(false);
            return;
        }
        finishWithTransition();
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        mMain.postDelayed(() -> {
            if (mDestroyed || mWebView == null) return;
            try {
                mWebView.evaluateJavascript("window.dispatchEvent(new Event('resize'));", null);
            } catch (Throwable ignored) {}
        }, 120L);
    }

    @Override
    protected void onDestroy() {
        mDestroyed = true;
        mMain.removeCallbacks(mPollRunnable);
        mMain.removeCallbacks(mConnectWatchdogRunnable);
        stopLoopbackProxy();
        if (mWebView != null) {
            try {
                mWebView.removeJavascriptInterface("RokBotVncBridge");
                mWebView.removeJavascriptInterface("RokBotVNCBridge");
                mWebView.destroy();
            } catch (Throwable ignored) {}
        }
        super.onDestroy();
    }

    private void buildUi() {
        FrameLayout root = new FrameLayout(this);
        mRootLayout = root;
        root.setBackgroundColor(COLOR_BG_ROOT);

        // 1. Pure #000000 Full-screen VNC WebView Canvas
        mWebView = new WebView(this);
        mWebView.setBackgroundColor(COLOR_BG_ROOT);
        WebSettings ws = mWebView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(false);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        ws.setSupportZoom(false);
        ws.setBuiltInZoomControls(false);
        ws.setDisplayZoomControls(false);
        ws.setLoadWithOverviewMode(true);
        ws.setUseWideViewPort(true);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(mWebView, false);
        RokBotVncJsBridge jsBridge = new RokBotVncJsBridge();
        mWebView.addJavascriptInterface(jsBridge, "RokBotVncBridge");
        mWebView.addJavascriptInterface(jsBridge, "RokBotVNCBridge");
        mWebView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage consoleMessage) {
                if (consoleMessage != null) {
                    String msg = consoleMessage.message();
                    if (msg != null && msg.contains("ResizeObserver loop")) {
                        return true;
                    }
                }
                return super.onConsoleMessage(consoleMessage);
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                if (result != null) result.confirm();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                if (result != null) result.cancel();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
                if (result != null) result.cancel();
                return true;
            }
        });
        mWebView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = (request != null && request.getUrl() != null)
                        ? request.getUrl().toString()
                        : null;
                return !isAllowedVncWebViewUrl(url, mProxyPort);
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return !isAllowedVncWebViewUrl(url, mProxyPort);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (mDestroyed) return;
                mMain.postDelayed(() -> {
                    if (mDestroyed) return;
                    syncBridgeState();
                }, 250L);
            }

            @Override
            public void onReceivedError(WebView view, android.webkit.WebResourceRequest req, android.webkit.WebResourceError err) {
                if (req != null && req.isForMainFrame()) {
                    mMain.post(() -> {
                        if (mDestroyed) return;
                        mVncPhase = "error";
                        mStatusError = err != null && err.getDescription() != null
                                ? err.getDescription().toString()
                                : Localize.t(ComputerViewerActivity.this, "连接失败", "Connection failed");
                        updateStageAndChrome();
                    });
                }
            }

            @Override
            public void onReceivedHttpError(WebView view, android.webkit.WebResourceRequest req, android.webkit.WebResourceResponse resp) {
                if (req != null && req.isForMainFrame()) {
                    mMain.post(() -> {
                        if (mDestroyed) return;
                        mVncPhase = "error";
                        mStatusError = "HTTP " + resp.getStatusCode();
                        updateStageAndChrome();
                    });
                }
            }
        });
        mWebView.setContentDescription("computer_vnc_webview");
        root.addView(mWebView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 1b. Watch-mode tap ripple halo overlay
        mWatchHaloView = new WatchTapHaloView(this);
        root.addView(mWatchHaloView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 1c. Frozen holdFrame shimmer overlay during VNC reconnect with Retry & Recover actions
        mReconnectOverlay = new FrameLayout(this);
        mReconnectOverlay.setVisibility(View.GONE);
        mHoldFrameImage = new ImageView(this);
        mHoldFrameImage.setScaleType(ImageView.ScaleType.FIT_CENTER);
        mHoldFrameImage.setAlpha(0.75f);
        mReconnectOverlay.addView(mHoldFrameImage, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        mHoldShimmerView = new HoldFrameShimmerView(this);
        mReconnectOverlay.addView(mHoldShimmerView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout reconnectCard = new LinearLayout(this);
        reconnectCard.setOrientation(LinearLayout.VERTICAL);
        reconnectCard.setGravity(Gravity.CENTER);
        reconnectCard.setPadding(dp(20), dp(16), dp(20), dp(16));
        reconnectCard.setBackground(roundRect(0xDC18181B, dp(20), 0x33FFFFFF, Math.max(1, dp(0.75f))));

        mReconnectLabel = new TextView(this);
        mReconnectLabel.setText(Localize.t(this, "桌面连接恢复中…", "Reconnecting desktop…"));
        mReconnectLabel.setTextColor(COLOR_TEXT_PRIMARY);
        mReconnectLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        mReconnectLabel.setTypeface(Typeface.DEFAULT_BOLD);
        mReconnectLabel.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams reconLblLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        reconLblLp.bottomMargin = dp(12);
        reconnectCard.addView(mReconnectLabel, reconLblLp);

        LinearLayout reconActions = new LinearLayout(this);
        reconActions.setOrientation(LinearLayout.HORIZONTAL);
        reconActions.setGravity(Gravity.CENTER);
        mReconnectRetryBtn = makePillButton(
                Localize.t(this, "重试", "Retry"),
                0x26FFFFFF,
                0x38FFFFFF,
                COLOR_TEXT_PRIMARY,
                v -> {
                    RokBotHaptics.INSTANCE.tick(v);
                    retryConnection();
                }
        );
        mReconnectRetryBtn.setContentDescription("reconnect_retry_button");
        reconActions.addView(mReconnectRetryBtn, makeActionGapLp());

        mReconnectRecoverBtn = makePillButton(
                Localize.t(this, "唤醒恢复", "Recover"),
                COLOR_PILL_PRIMARY_FILL,
                COLOR_PILL_PRIMARY_FILL,
                COLOR_PILL_PRIMARY_TEXT,
                v -> {
                    RokBotHaptics.INSTANCE.tick(v);
                    recoverBox();
                }
        );
        mReconnectRecoverBtn.setContentDescription("reconnect_recover_button");
        reconActions.addView(mReconnectRecoverBtn);
        reconnectCard.addView(reconActions);

        FrameLayout.LayoutParams reconCardLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        reconCardLp.gravity = Gravity.CENTER;
        mReconnectOverlay.addView(reconnectCard, reconCardLp);
        root.addView(mReconnectOverlay, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 2. Centered Animated BoxScreensaver / Booting Overlay (opaque full-screen backdrop so raw noVNC never flashes)
        mCenterLoadingView = new LinearLayout(this);
        mCenterLoadingView.setOrientation(LinearLayout.VERTICAL);
        mCenterLoadingView.setGravity(Gravity.CENTER);
        mCenterLoadingView.setBackgroundColor(COLOR_BG_ROOT);
        mCenterLoadingView.setClickable(true);
        mCenterLoadingView.setVisibility(View.GONE);
        mScreensaverView = new BoxScreensaverView(this);
        LinearLayout.LayoutParams ssLp = new LinearLayout.LayoutParams(dp(96), dp(96));
        ssLp.bottomMargin = dp(14);
        mCenterLoadingView.addView(mScreensaverView, ssLp);
        mCenterLoadingLabel = new TextView(this);
        mCenterLoadingLabel.setText(Localize.t(this, "正在唤醒云电脑…", "Waking cloud computer…"));
        mCenterLoadingLabel.setTextColor(COLOR_TEXT_SECONDARY);
        mCenterLoadingLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        mCenterLoadingLabel.setGravity(Gravity.CENTER);
        mCenterLoadingLabel.setPadding(dp(24), 0, dp(24), 0);
        mCenterLoadingView.addView(mCenterLoadingLabel, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(mCenterLoadingView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        mCenterErrorView = new LinearLayout(this);
        mCenterErrorView.setOrientation(LinearLayout.VERTICAL);
        mCenterErrorView.setGravity(Gravity.CENTER);
        mCenterErrorView.setPadding(dp(28), dp(16), dp(28), dp(16));
        mCenterErrorView.setVisibility(View.GONE);
        mCenterErrorText = new TextView(this);
        mCenterErrorText.setTextColor(0xE6FFFFFF);
        mCenterErrorText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        mCenterErrorText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams errTxtLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        errTxtLp.bottomMargin = dp(14);
        mCenterErrorView.addView(mCenterErrorText, errTxtLp);

        mCenterRetryBtn = makePillButton(
                Localize.t(this, "重试", "Retry"),
                0x26FFFFFF,
                0x38FFFFFF,
                COLOR_TEXT_PRIMARY,
                v -> retryConnection()
        );
        mCenterRetryBtn.setPadding(dp(22), dp(9), dp(22), dp(9));
        mCenterRetryBtn.setContentDescription("retry_computer_button");
        mCenterErrorView.addView(mCenterRetryBtn);
        FrameLayout.LayoutParams errLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        errLp.gravity = Gravity.CENTER;
        root.addView(mCenterErrorView, errLp);

        // 3. Minimal Floating SandHeader: [<] [Avatar + BotName] ... ([⋯]) [?]
        LinearLayout topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(dp(16), dp(10), dp(16), dp(10));

        ImageView backBtn = makeCircleIconButton("chevron_left", "back_computer_button", v -> finishWithTransition());
        topBar.addView(backBtn);

        mHeaderTitleRow = new LinearLayout(this);
        mHeaderTitleRow.setOrientation(LinearLayout.HORIZONTAL);
        mHeaderTitleRow.setGravity(Gravity.CENTER_VERTICAL);
        mHeaderTitleRow.setOnClickListener(v -> maybeOpenComputerSwitcher());
        LinearLayout.LayoutParams titleRowLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        titleRowLp.leftMargin = dp(14);
        titleRowLp.rightMargin = dp(12);
        mHeaderTitleRow.setLayoutParams(titleRowLp);

        mAvatarSlot = new FrameLayout(this);
        LinearLayout.LayoutParams avatarLp = new LinearLayout.LayoutParams(dp(26), dp(26));
        avatarLp.rightMargin = dp(10);
        mHeaderTitleRow.addView(mAvatarSlot, avatarLp);
        renderAvatarSlot(null);

        mTitleLabel = new TextView(this);
        mTitleLabel.setText(mAgentName);
        mTitleLabel.setTextColor(COLOR_TEXT_PRIMARY);
        mTitleLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        mTitleLabel.setTypeface(Typeface.DEFAULT_BOLD);
        mTitleLabel.setSingleLine(true);
        mTitleLabel.setEllipsize(TextUtils.TruncateAt.END);
        mHeaderTitleRow.addView(mTitleLabel, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        topBar.addView(mHeaderTitleRow);

        mRotateButton = makeCircleIconButton("rotate", "rotate_computer_button", v -> {
            RokBotHaptics.INSTANCE.tick(v);
            toggleOrientation();
        });
        LinearLayout.LayoutParams rotLp = new LinearLayout.LayoutParams(dp(38), dp(38));
        rotLp.rightMargin = dp(10);
        topBar.addView(mRotateButton, rotLp);

        mMoreButton = makeCircleIconButton("more_horizontal", "more_computer_button", v -> showOverflowMenu());
        mMoreButton.setVisibility(View.GONE);
        LinearLayout.LayoutParams moreLp = new LinearLayout.LayoutParams(dp(38), dp(38));
        moreLp.rightMargin = dp(10);
        topBar.addView(mMoreButton, moreLp);

        mHelpButton = makeCircleIconButton("help_circle", "help_computer_button", v -> showUsingComputerHelpSheet());
        topBar.addView(mHelpButton);

        FrameLayout.LayoutParams topLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        topLp.gravity = Gravity.TOP;
        root.addView(topBar, topLp);

        // 4. Hidden soft-keyboard text forwarder (CJK ComposingSpan-safe + empty-buffer Backspace support)
        mHiddenImeInput = new VncHiddenEditText(this);
        mHiddenImeInput.setBackgroundColor(Color.TRANSPARENT);
        mHiddenImeInput.setTextColor(Color.TRANSPARENT);
        mHiddenImeInput.setCursorVisible(false);
        mHiddenImeInput.setSingleLine(true);
        mHiddenImeInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        mHiddenImeInput.setImeOptions(EditorInfo.IME_ACTION_SEND | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        mHiddenImeInput.setAlpha(0.01f);
        mHiddenImeInput.setOnEditorActionListener((tv, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_SEND || actionId == EditorInfo.IME_ACTION_DONE
                    || (event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER && event.getAction() == KeyEvent.ACTION_DOWN)) {
                sendRemoteKey("Enter", "Enter");
                return true;
            }
            return false;
        });
        mHiddenImeInput.setOnKeyListener((v, keyCode, event) -> {
            if (event != null && event.getAction() == KeyEvent.ACTION_DOWN) {
                if (keyCode == KeyEvent.KEYCODE_DEL) {
                    Editable cur = mHiddenImeInput.getText();
                    if (cur == null || cur.length() == 0) {
                        sendRemoteKey("Backspace", "Backspace");
                        return true;
                    }
                    return false;
                }
                if (keyCode == KeyEvent.KEYCODE_ESCAPE) {
                    sendRemoteKey("Escape", "Escape");
                    return true;
                }
                if (keyCode == KeyEvent.KEYCODE_TAB) {
                    sendRemoteKey("Tab", "Tab");
                    return true;
                }
            }
            return false;
        });
        mHiddenImeInput.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {}

            @Override
            public void afterTextChanged(Editable s) {
                if (mSuppressInputWatcher || s == null) return;
                int compStart = BaseInputConnection.getComposingSpanStart(s);
                ImeDeltaResult delta = extractComposingDelta(mLastCommittedText, s.toString(), compStart);
                mLastCommittedText = delta.nextCommittedText;
                if (delta.shouldClearBuffer) {
                    mSuppressInputWatcher = true;
                    s.clear();
                    mSuppressInputWatcher = false;
                }
                for (int i = 0; i < delta.backspaceCount; i++) {
                    sendRemoteKey("Backspace", "Backspace");
                }
                if (!delta.textToInsert.isEmpty()) {
                    sendTypeText(delta.textToInsert);
                }
            }
        });
        FrameLayout.LayoutParams imeLp = new FrameLayout.LayoutParams(dp(1), dp(1));
        imeLp.gravity = Gravity.BOTTOM | Gravity.START;
        root.addView(mHiddenImeInput, imeLp);

        // 5. Floating Bottom DesktopActionBar over subtle bottom gradient scrim
        mBottomBarScrim = new FrameLayout(this);
        GradientDrawable scrim = new GradientDrawable(
                GradientDrawable.Orientation.BOTTOM_TOP,
                new int[]{0x8C000000, 0x4D000000, 0x00000000}
        );
        mBottomBarScrim.setBackground(scrim);
        mBottomBarScrim.setPadding(dp(16), dp(16), dp(16), dp(14));

        mBottomBarsStack = new LinearLayout(this);
        mBottomBarsStack.setOrientation(LinearLayout.VERTICAL);
        mBottomBarsStack.setGravity(Gravity.CENTER_HORIZONTAL);

        // 5.0 Always-accessible Fit / 100% zoom reset pill when live
        mZoomResetBtn = new LinearLayout(this);
        mZoomResetBtn.setOrientation(LinearLayout.HORIZONTAL);
        mZoomResetBtn.setGravity(Gravity.CENTER_VERTICAL);
        mZoomResetBtn.setPadding(dp(12), dp(6), dp(12), dp(6));
        mZoomResetBtn.setBackground(roundRect(COLOR_PILL_FILL, dp(17), COLOR_PILL_STROKE, Math.max(1, dp(0.75f))));
        mZoomResetBtn.setContentDescription("reset_zoom_computer_button");
        mZoomResetBtn.setVisibility(View.GONE);
        mZoomResetBtn.setOnClickListener(v -> {
            RokBotHaptics.INSTANCE.tick(v);
            resetRemoteZoom();
        });
        ImageView zoomResetIcon = new ImageView(this);
        zoomResetIcon.setImageDrawable(new VectorIconDrawable("rotate_ccw", COLOR_TEXT_PRIMARY, dp(1.75f)));
        LinearLayout.LayoutParams zrIconLp = new LinearLayout.LayoutParams(dp(14), dp(14));
        zrIconLp.rightMargin = dp(6);
        mZoomResetBtn.addView(zoomResetIcon, zrIconLp);
        mZoomResetText = new TextView(this);
        mZoomResetText.setText("Fit / 100%");
        mZoomResetText.setTextColor(COLOR_TEXT_PRIMARY);
        mZoomResetText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        mZoomResetText.setTypeface(Typeface.DEFAULT_BOLD);
        mZoomResetBtn.addView(mZoomResetText);
        LinearLayout.LayoutParams zoomResetLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(34));
        zoomResetLp.bottomMargin = dp(8);
        zoomResetLp.gravity = Gravity.CENTER_HORIZONTAL;
        mBottomBarsStack.addView(mZoomResetBtn, zoomResetLp);

        // 5a. Horizontally scrollable Special Key Strip: Esc, Tab, Ctrl, Alt, Cmd, ←, ↑, ↓, →, Del (keyboard-only)
        mKeyStripScroll = new HorizontalScrollView(this);
        mKeyStripScroll.setHorizontalScrollBarEnabled(false);
        mKeyStripRow = new LinearLayout(this);
        mKeyStripRow.setOrientation(LinearLayout.HORIZONTAL);
        mKeyStripRow.setGravity(Gravity.CENTER_VERTICAL);
        mKeyStripRow.setPadding(dp(2), 0, dp(2), dp(8));

        mKeyStripRow.addView(makeKeyStripChip("Esc", v -> sendRemoteKey("Escape", "Escape")), makeKeyStripGapLp());
        mKeyStripRow.addView(makeKeyStripChip("Tab", v -> sendRemoteKey("Tab", "Tab")), makeKeyStripGapLp());
        mCtrlKeyBtn = makeKeyStripChip("Ctrl", v -> toggleStickyModifier("ctrl"));
        mKeyStripRow.addView(mCtrlKeyBtn, makeKeyStripGapLp());
        mAltKeyBtn = makeKeyStripChip("Alt", v -> toggleStickyModifier("alt"));
        mKeyStripRow.addView(mAltKeyBtn, makeKeyStripGapLp());
        mCmdKeyBtn = makeKeyStripChip("Cmd", v -> toggleStickyModifier("cmd"));
        mKeyStripRow.addView(mCmdKeyBtn, makeKeyStripGapLp());
        mKeyStripRow.addView(makeKeyStripChip("←", v -> sendRemoteKey("ArrowLeft", "ArrowLeft")), makeKeyStripGapLp());
        mKeyStripRow.addView(makeKeyStripChip("↑", v -> sendRemoteKey("ArrowUp", "ArrowUp")), makeKeyStripGapLp());
        mKeyStripRow.addView(makeKeyStripChip("↓", v -> sendRemoteKey("ArrowDown", "ArrowDown")), makeKeyStripGapLp());
        mKeyStripRow.addView(makeKeyStripChip("→", v -> sendRemoteKey("ArrowRight", "ArrowRight")), makeKeyStripGapLp());
        mKeyStripRow.addView(makeKeyStripChip("Del", v -> sendRemoteKey("Delete", "Delete")));
        mKeyStripScroll.addView(mKeyStripRow);

        LinearLayout.LayoutParams stripLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        stripLp.gravity = Gravity.CENTER_HORIZONTAL;
        mBottomBarsStack.addView(mKeyStripScroll, stripLp);

        // 5b. Primary Action Row: Watch pill OR [Copy] [Paste] [Stop / I'm done] [Keyboard]
        mActionRow = new LinearLayout(this);
        mActionRow.setOrientation(LinearLayout.HORIZONTAL);
        mActionRow.setGravity(Gravity.CENTER);

        mWatchTakeControlBtn = new LinearLayout(this);
        mWatchTakeControlBtn.setOrientation(LinearLayout.HORIZONTAL);
        mWatchTakeControlBtn.setGravity(Gravity.CENTER_VERTICAL);
        mWatchTakeControlBtn.setMinimumHeight(dp(40));
        mWatchTakeControlBtn.setPadding(dp(14), dp(4), dp(5), dp(4));
        mWatchTakeControlBtn.setBackground(roundRect(COLOR_PILL_FILL, dp(20), COLOR_PILL_STROKE, Math.max(1, dp(0.75f))));
        mWatchTakeControlBtn.setContentDescription("toggle_control_button");
        mWatchTakeControlBtn.setOnClickListener(v -> {
            RokBotHaptics.INSTANCE.lightClick(v);
            setInteractiveMode(true, false);
        });
        ImageView watchEyeIcon = new ImageView(this);
        watchEyeIcon.setImageDrawable(new VectorIconDrawable("eye", COLOR_TEXT_SECONDARY, dp(1.75f)));
        LinearLayout.LayoutParams eyeLp = new LinearLayout.LayoutParams(dp(16), dp(16));
        eyeLp.rightMargin = dp(6);
        mWatchTakeControlBtn.addView(watchEyeIcon, eyeLp);
        TextView watchLabel = new TextView(this);
        watchLabel.setText(Localize.t(this, "仅观看", "Watching"));
        watchLabel.setTextColor(COLOR_TEXT_SECONDARY);
        watchLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        watchLabel.setSingleLine(true);
        LinearLayout.LayoutParams watchLabelLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        watchLabelLp.rightMargin = dp(10);
        mWatchTakeControlBtn.addView(watchLabel, watchLabelLp);
        TextView takeControlChip = new TextView(this);
        takeControlChip.setText(Localize.t(this, "取得控制权", "Take control"));
        takeControlChip.setTextColor(COLOR_PILL_PRIMARY_TEXT);
        takeControlChip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        takeControlChip.setTypeface(Typeface.DEFAULT_BOLD);
        takeControlChip.setSingleLine(true);
        takeControlChip.setGravity(Gravity.CENTER);
        takeControlChip.setMinHeight(dp(30));
        takeControlChip.setPadding(dp(12), dp(5), dp(12), dp(5));
        takeControlChip.setBackground(roundRect(COLOR_PILL_PRIMARY_FILL, dp(15), COLOR_PILL_PRIMARY_FILL, 0));
        mWatchTakeControlBtn.addView(takeControlChip);
        mActionRow.addView(mWatchTakeControlBtn);

        mPointerModeBtn = makePillButton(
                Localize.t(this, "触控板", "Trackpad"),
                COLOR_PILL_FILL,
                COLOR_PILL_STROKE,
                COLOR_TEXT_PRIMARY,
                v -> {
                    RokBotHaptics.INSTANCE.tick(v);
                    togglePointerModeQuick();
                }
        );
        mPointerModeBtn.setContentDescription("pointer_mode_computer_button");
        mPointerModeBtn.setVisibility(View.GONE);
        mActionRow.addView(mPointerModeBtn, makeActionGapLp());

        mCopyBtn = makePillButton(
                Localize.t(this, "复制", "Copy"),
                COLOR_PILL_FILL,
                COLOR_PILL_STROKE,
                COLOR_TEXT_PRIMARY,
                v -> {
                    RokBotHaptics.INSTANCE.tick(v);
                    copySelectionFromRemote();
                }
        );
        mCopyBtn.setContentDescription("copy_computer_button");
        mCopyBtn.setVisibility(View.GONE);
        mActionRow.addView(mCopyBtn, makeActionGapLp());

        mPasteBtn = makePillButton(
                Localize.t(this, "粘贴", "Paste"),
                COLOR_PILL_FILL,
                COLOR_PILL_STROKE,
                COLOR_TEXT_PRIMARY,
                v -> {
                    RokBotHaptics.INSTANCE.tick(v);
                    pastePhoneToRemote();
                }
        );
        mPasteBtn.setContentDescription("paste_computer_button");
        mPasteBtn.setVisibility(View.GONE);
        mActionRow.addView(mPasteBtn, makeActionGapLp());

        mClipboardBtn = makeCircleIconButton("clipboard", "clipboard_computer_button", v -> {
            RokBotHaptics.INSTANCE.tick(v);
            showClipboardMenu();
        });
        mClipboardBtn.setBackground(roundRect(COLOR_PILL_FILL, dp(19), COLOR_PILL_STROKE, Math.max(1, dp(0.75f))));
        mActionRow.addView(mClipboardBtn, makeActionGapLp(dp(42), dp(38)));

        mControlStopOrDoneBtn = makePillButton(
                Localize.t(this, "停止", "Stop"),
                COLOR_PILL_FILL,
                COLOR_PILL_STROKE,
                COLOR_TEXT_PRIMARY,
                v -> {
                    RokBotHaptics.INSTANCE.tick(v);
                    onStopOrDoneClicked();
                }
        );
        mControlStopOrDoneBtn.setContentDescription("stop_or_done_computer_button");
        mActionRow.addView(mControlStopOrDoneBtn, makeActionGapLp());

        mKeyboardIconDrawable = new VectorIconDrawable("keyboard", COLOR_TEXT_PRIMARY, dp(1.75f));
        mKeyboardBtn = new ImageView(this);
        mKeyboardBtn.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        int kPad = dp(9);
        mKeyboardBtn.setPadding(kPad, kPad, kPad, kPad);
        mKeyboardBtn.setImageDrawable(mKeyboardIconDrawable);
        mKeyboardBtn.setContentDescription("keyboard_computer_button");
        mKeyboardBtn.setBackground(roundRect(COLOR_PILL_FILL, dp(19), COLOR_PILL_STROKE, Math.max(1, dp(0.75f))));
        mKeyboardBtn.setOnClickListener(v -> {
            RokBotHaptics.INSTANCE.tick(v);
            setKeyboardVisible(!mKeyboardVisible);
        });
        mActionRow.addView(mKeyboardBtn, new LinearLayout.LayoutParams(dp(42), dp(38)));

        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowLp.gravity = Gravity.CENTER_HORIZONTAL;
        mBottomBarsStack.addView(mActionRow, rowLp);

        FrameLayout.LayoutParams stackLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        stackLp.gravity = Gravity.CENTER_HORIZONTAL | Gravity.BOTTOM;
        mBottomBarScrim.addView(mBottomBarsStack, stackLp);

        FrameLayout.LayoutParams bottomLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        bottomLp.gravity = Gravity.BOTTOM;
        root.addView(mBottomBarScrim, bottomLp);

        setContentView(root);
        applyPureBlackInsets(root, topBar, mBottomBarScrim);
        updateStageAndChrome();
    }

    private LinearLayout.LayoutParams makeActionGapLp() {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(38));
        lp.rightMargin = dp(8);
        return lp;
    }

    private LinearLayout.LayoutParams makeKeyStripGapLp() {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(32));
        lp.rightMargin = dp(6);
        return lp;
    }

    private TextView makeKeyStripChip(String label, View.OnClickListener onClick) {
        TextView chip = new TextView(this);
        chip.setText(label);
        chip.setTextColor(COLOR_TEXT_PRIMARY);
        chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        chip.setTypeface(Typeface.DEFAULT_BOLD);
        chip.setSingleLine(true);
        chip.setGravity(Gravity.CENTER);
        chip.setMinHeight(dp(32));
        chip.setMinWidth(dp(38));
        chip.setPadding(dp(11), dp(5), dp(11), dp(5));
        chip.setBackground(roundRect(COLOR_PILL_FILL, dp(16), COLOR_PILL_STROKE, Math.max(1, dp(0.75f))));
        chip.setOnClickListener(v -> {
            RokBotHaptics.INSTANCE.tick(v);
            onClick.onClick(v);
        });
        return chip;
    }

    private void toggleStickyModifier(String mod) {
        switch (mod) {
            case "ctrl":
                mStickyCtrl = !mStickyCtrl;
                break;
            case "alt":
                mStickyAlt = !mStickyAlt;
                break;
            case "cmd":
                mStickyCmd = !mStickyCmd;
                break;
        }
        updateModifierHighlights();
        try {
            execVncCommand(new JSONObject()
                    .put("rokbotVncCmd", "setModifiers")
                    .put("ctrl", mStickyCtrl)
                    .put("alt", mStickyAlt)
                    .put("meta", mStickyCmd));
        } catch (Throwable ignored) {}
    }

    private void clearStickyModifiersIfAny() {
        if (!mStickyCtrl && !mStickyAlt && !mStickyCmd) return;
        mStickyCtrl = false;
        mStickyAlt = false;
        mStickyCmd = false;
        updateModifierHighlights();
        try {
            execVncCommand(new JSONObject()
                    .put("rokbotVncCmd", "setModifiers")
                    .put("ctrl", false)
                    .put("alt", false)
                    .put("meta", false));
        } catch (Throwable ignored) {}
    }

    private void updateModifierHighlights() {
        applyModifierChipStyle(mCtrlKeyBtn, mStickyCtrl);
        applyModifierChipStyle(mAltKeyBtn, mStickyAlt);
        applyModifierChipStyle(mCmdKeyBtn, mStickyCmd);
    }

    private void applyModifierChipStyle(TextView chip, boolean active) {
        if (chip == null) return;
        chip.setTextColor(active ? COLOR_PILL_ACTIVE_TEXT : COLOR_TEXT_PRIMARY);
        chip.setBackground(roundRect(
                active ? COLOR_PILL_ACTIVE_FILL : COLOR_PILL_FILL,
                dp(16),
                active ? COLOR_PILL_ACTIVE_FILL : COLOR_PILL_STROKE,
                Math.max(1, dp(0.75f))
        ));
    }

    private void renderAvatarSlot(RokBotAvatars.Look look) {
        if (mAvatarSlot == null) return;
        mAvatarSlot.removeAllViews();
        if (look != null && look.imageDataUrl != null) {
            View v = RokBotAvatars.makeView(this, look, 26, UiChrome.palette(this));
            mAvatarSlot.addView(v, new FrameLayout.LayoutParams(dp(26), dp(26)));
            return;
        }
        RokBotAvatarView avatar = new RokBotAvatarView(this);
        avatar.setStyleId(RokBotAvatarManager.getStyle(this));
        avatar.setShape(look != null ? look.shape : RokBotAvatarShapes.defaultShapeForId(mAgentId));
        avatar.setBaseColor(RokBotAvatarShapes.color(look != null ? look.color : RokBotAvatarShapes.defaultColorForId(mAgentId)));
        avatar.setActive(true);
        mAvatarSlot.addView(avatar, new FrameLayout.LayoutParams(dp(26), dp(26)));
    }

    private void loadBotAvatarAndRoster() {
        new Thread(() -> {
            RokBotAvatars.Look look = RokBotAvatars.lookForAgent(this, mAgentId);
            List<AgentOption> bots = new ArrayList<>();
            try {
                JSONArray agents = HostApiClient.listAgents(this);
                if (agents != null) {
                    RokBotAvatars.remember(this, agents);
                    for (int i = 0; i < agents.length(); i++) {
                        JSONObject a = agents.optJSONObject(i);
                        if (a == null || a.optBoolean("isGroup", false)) continue;
                        String id = UiChrome.jsonStr(a, "id");
                        String name = UiChrome.jsonStr(a, "name");
                        if (!id.isEmpty()) {
                            bots.add(new AgentOption(id, name.isEmpty() ? id : name, RokBotAvatars.lookOf(a)));
                        }
                    }
                    if (look == null) {
                        look = RokBotAvatars.lookForAgent(this, mAgentId);
                    }
                }
            } catch (Throwable ignored) {}
            final RokBotAvatars.Look resolvedLook = look;
            mMain.post(() -> {
                if (mDestroyed) return;
                renderAvatarSlot(resolvedLook);
                if (resolvedLook != null && resolvedLook.name != null && !resolvedLook.name.isEmpty()) {
                    mAgentName = resolvedLook.name;
                    if (mTitleLabel != null) mTitleLabel.setText(mAgentName);
                }
                mSwitchableBots.clear();
                mSwitchableBots.addAll(bots);
            });
        }, "RokBotComputerMeta").start();
    }

    private void maybeOpenComputerSwitcher() {
        if (mSwitchableBots.size() <= 1) return;
        String[] labels = new String[mSwitchableBots.size()];
        for (int i = 0; i < mSwitchableBots.size(); i++) {
            AgentOption opt = mSwitchableBots.get(i);
            labels[i] = opt.id.equals(mAgentId) ? (opt.name + " ✓") : opt.name;
        }
        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle(Localize.t(this, "切换云电脑", "Switch computer"))
                .setItems(labels, (d, which) -> {
                    AgentOption picked = mSwitchableBots.get(which);
                    if (!picked.id.equals(mAgentId)) {
                        switchAgentComputer(picked);
                    }
                })
                .show();
    }

    private void switchAgentComputer(AgentOption picked) {
        mAgentId = picked.id;
        mAgentName = picked.name;
        if (mTitleLabel != null) mTitleLabel.setText(mAgentName);
        renderAvatarSlot(picked.look);
        mMain.removeCallbacks(mConnectWatchdogRunnable);
        mVncOrigin = null;
        mVncTicket = null;
        mVncSlot = "desktop";
        mBoxReady = false;
        mStatusError = null;
        mVncPhase = "connecting";
        mAutoBootAttempted = false;
        mBootRequested = false;
        mStartPollCount = 0;
        mSyncedOnConnect = false;
        updateStageAndChrome();
        refreshStatus();
    }

    private LinearLayout.LayoutParams makeActionGapLp(int widthPx, int heightPx) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(widthPx, heightPx);
        lp.rightMargin = dp(8);
        return lp;
    }

    private ImageView makeCircleIconButton(String iconName, String contentDesc, View.OnClickListener onClick) {
        ImageView btn = new ImageView(this);
        btn.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        int pad = dp(9);
        btn.setPadding(pad, pad, pad, pad);
        btn.setImageDrawable(new VectorIconDrawable(iconName, COLOR_TEXT_PRIMARY, dp(1.75f)));
        btn.setContentDescription(contentDesc);
        int size = dp(38);
        btn.setLayoutParams(new LinearLayout.LayoutParams(size, size));
        GradientDrawable bg = new GradientDrawable();
        bg.setShape(GradientDrawable.OVAL);
        bg.setColor(COLOR_CIRCLE_BTN_FILL);
        bg.setStroke(Math.max(1, dp(0.75f)), COLOR_CIRCLE_BTN_STROKE);
        btn.setBackground(bg);
        btn.setOnClickListener(onClick);
        return btn;
    }

    private TextView makePillButton(String label, int fillColor, int strokeColor, int textColor, View.OnClickListener onClick) {
        TextView pill = new TextView(this);
        pill.setText(label);
        pill.setTextColor(textColor);
        pill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        pill.setTypeface(Typeface.DEFAULT_BOLD);
        pill.setSingleLine(true);
        pill.setGravity(Gravity.CENTER);
        pill.setMinHeight(dp(38));
        pill.setPadding(dp(15), dp(8), dp(15), dp(8));
        pill.setBackground(roundRect(fillColor, dp(19), strokeColor, Math.max(1, dp(0.75f))));
        pill.setOnClickListener(onClick);
        return pill;
    }

    private static GradientDrawable roundRect(int fill, float radiusPx, int stroke, int strokePx) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setCornerRadius(radiusPx);
        if (strokePx > 0) {
            d.setStroke(strokePx, stroke);
        }
        return d;
    }

    private int dp(float val) {
        return UiChrome.dp(this, val);
    }

    @SuppressWarnings("deprecation")
    private void applyPureBlackInsets(View root, View topBar, View bottomBar) {
        try {
            if (getActionBar() != null) {
                getActionBar().hide();
            }
            Window window = getWindow();
            if (window != null) {
                View decor = window.getDecorView();
                decor.setBackgroundColor(COLOR_BG_ROOT);
                window.setBackgroundDrawable(new ColorDrawable(COLOR_BG_ROOT));
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    window.setStatusBarColor(COLOR_BG_ROOT);
                    window.setNavigationBarColor(COLOR_BG_ROOT);
                }
                if (Build.VERSION.SDK_INT >= 30) {
                    WindowInsetsController controller = window.getInsetsController();
                    if (controller != null) {
                        int lightFlags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                        controller.setSystemBarsAppearance(0, lightFlags);
                    }
                } else if (Build.VERSION.SDK_INT >= 23) {
                    int flags = decor.getSystemUiVisibility();
                    flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                    if (Build.VERSION.SDK_INT >= 26) {
                        flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                    }
                    decor.setSystemUiVisibility(flags);
                }
            }

            ViewCompat.setOnApplyWindowInsetsListener(root, (v, windowInsets) -> {
                Insets bars = windowInsets.getInsets(
                        WindowInsetsCompat.Type.systemBars()
                                | WindowInsetsCompat.Type.displayCutout()
                                | WindowInsetsCompat.Type.ime()
                );
                Insets sysBars = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars());
                Insets imeInsets = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
                int imeDelta = Math.max(0, imeInsets.bottom - sysBars.bottom);
                if (mWebView != null) {
                    float targetTy = imeDelta > 0 ? -imeDelta * 0.42f : 0f;
                    mWebView.animate().translationY(targetTy).setDuration(180L).start();
                }
                if (topBar != null) {
                    topBar.setPadding(bars.left + dp(16), bars.top + dp(10), bars.right + dp(16), dp(10));
                }
                if (bottomBar != null) {
                    bottomBar.setPadding(bars.left + dp(16), dp(14), bars.right + dp(16), bars.bottom + dp(14));
                }
                return WindowInsetsCompat.CONSUMED;
            });
            ViewCompat.requestApplyInsets(root);
        } catch (Throwable ignored) {}
    }

    private void updateStageAndChrome() {
        boolean hasError = mStatusError != null && !mStatusError.isEmpty();
        boolean isConnected = "connected".equals(mVncPhase) || "reconnected".equals(mVncPhase);
        boolean isReconnecting = mBoxReady && !hasError && ("reconnecting".equals(mVncPhase) || mHasHoldFrame);
        boolean isLive = mBoxReady && !hasError;

        if (mCenterErrorView != null) {
            mCenterErrorView.setVisibility(hasError ? View.VISIBLE : View.GONE);
            if (hasError && mCenterErrorText != null) {
                mCenterErrorText.setText(Localize.t(
                        this,
                        "无法连接 " + mAgentName + " 的屏幕",
                        "Can't reach " + mAgentName + "'s screen"
                ));
            }
        }
        if (mReconnectOverlay != null) {
            mReconnectOverlay.setVisibility(isReconnecting ? View.VISIBLE : View.GONE);
            if (mHoldShimmerView != null) {
                mHoldShimmerView.setAnimating(isReconnecting);
            }
        }
        if (mCenterLoadingView != null) {
            boolean showLoading = !hasError && !isReconnecting && (!mBoxReady || !isConnected);
            mCenterLoadingView.setVisibility(showLoading ? View.VISIBLE : View.GONE);
            if (showLoading && mCenterLoadingLabel != null) {
                mCenterLoadingLabel.setText(
                        !mBoxReady
                                ? Localize.t(this, "正在唤醒云电脑…", "Waking cloud computer…")
                                : Localize.t(this, "正在连接桌面…", "Connecting desktop…")
                );
            }
            if (mScreensaverView != null) {
                mScreensaverView.setAnimating(showLoading);
            }
        }
        if (isConnected) {
            mMain.removeCallbacks(mConnectWatchdogRunnable);
        }

        // Top bar right: [?] only in Watch/Error/Loading; [⋯] + [?] in Control mode
        if (mMoreButton != null) {
            mMoreButton.setVisibility((isLive && mInteractive) ? View.VISIBLE : View.GONE);
        }

        // Bottom DesktopActionBar
        if (mBottomBarScrim != null) {
            mBottomBarScrim.setVisibility(isLive ? View.VISIBLE : View.GONE);
        }
        if (mZoomResetBtn != null) {
            mZoomResetBtn.setVisibility(isLive ? View.VISIBLE : View.GONE);
            if (isLive && mZoomResetText != null) {
                mZoomResetText.setText(mZoomScale > 1.05 ? ("Fit · " + Math.round(mZoomScale * 100) + "%") : "Fit / 100%");
            }
        }
        if (isLive) {
            if (!mInteractive) {
                mWatchTakeControlBtn.setVisibility(View.VISIBLE);
                mPointerModeBtn.setVisibility(View.GONE);
                mCopyBtn.setVisibility(View.GONE);
                mPasteBtn.setVisibility(View.GONE);
                mClipboardBtn.setVisibility(View.GONE);
                mControlStopOrDoneBtn.setVisibility(View.GONE);
                mKeyStripScroll.setVisibility(View.GONE);
                mKeyboardBtn.setVisibility(View.GONE);
            } else {
                mWatchTakeControlBtn.setVisibility(View.GONE);
                // Surface Trackpad / Direct toggle chip directly on the control bar synced with mPointerMode
                mPointerModeBtn.setVisibility(View.VISIBLE);
                boolean isTrackpad = "trackpad".equals(mPointerMode);
                mPointerModeBtn.setText(isTrackpad
                        ? Localize.t(this, "触控板", "Trackpad")
                        : Localize.t(this, "直触", "Direct"));
                mPointerModeBtn.setTextColor(isTrackpad ? COLOR_PILL_ACTIVE_TEXT : COLOR_TEXT_PRIMARY);
                mPointerModeBtn.setBackground(roundRect(
                        isTrackpad ? COLOR_PILL_ACTIVE_FILL : COLOR_PILL_FILL,
                        dp(19),
                        isTrackpad ? COLOR_PILL_ACTIVE_FILL : COLOR_PILL_STROKE,
                        Math.max(1, dp(0.75f))
                ));
                mCopyBtn.setVisibility(View.GONE);
                mPasteBtn.setVisibility(View.GONE);
                mClipboardBtn.setVisibility(View.VISIBLE);
                mControlStopOrDoneBtn.setVisibility(View.VISIBLE);
                if (mHasActiveHandoff) {
                    mControlStopOrDoneBtn.setText(Localize.t(this, "我完成了", "I'm done"));
                    mControlStopOrDoneBtn.setTextColor(COLOR_PILL_PRIMARY_TEXT);
                    mControlStopOrDoneBtn.setBackground(roundRect(COLOR_PILL_PRIMARY_FILL, dp(19), COLOR_PILL_PRIMARY_FILL, 0));
                } else {
                    mControlStopOrDoneBtn.setText(Localize.t(this, "停止", "Stop"));
                    mControlStopOrDoneBtn.setTextColor(COLOR_TEXT_PRIMARY);
                    mControlStopOrDoneBtn.setBackground(roundRect(COLOR_PILL_FILL, dp(19), COLOR_PILL_STROKE, Math.max(1, dp(0.75f))));
                }
                mKeyStripScroll.setVisibility(mKeyboardVisible ? View.VISIBLE : View.GONE);
                updateModifierHighlights();
                mKeyboardBtn.setVisibility(View.VISIBLE);
                if (mKeyboardIconDrawable != null) {
                    mKeyboardIconDrawable.setColor(mKeyboardVisible ? COLOR_PILL_ACTIVE_TEXT : COLOR_TEXT_PRIMARY);
                }
                mKeyboardBtn.setBackground(roundRect(
                        mKeyboardVisible ? COLOR_PILL_ACTIVE_FILL : COLOR_PILL_FILL,
                        dp(19),
                        mKeyboardVisible ? COLOR_PILL_ACTIVE_FILL : COLOR_PILL_STROKE,
                        Math.max(1, dp(0.75f))
                ));
            }
        }
    }

    private void toggleOrientation() {
        mLandscapeForced = !mLandscapeForced;
        setRequestedOrientation(mLandscapeForced
                ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                : ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
    }

    private void togglePointerModeQuick() {
        mPointerMode = "trackpad".equals(mPointerMode) ? "direct" : "trackpad";
        savePointerModePref(mPointerMode);
        updateStageAndChrome();
        try {
            execVncCommand(new JSONObject()
                    .put("rokbotVncCmd", "setPointerMode")
                    .put("mode", mPointerMode));
        } catch (Throwable ignored) {}
    }

    private void onStopOrDoneClicked() {
        setKeyboardVisible(false);
        if (mHasActiveHandoff) {
            mHasActiveHandoff = false;
            setInteractiveMode(false, true);
            finishWithTransition();
        } else {
            setInteractiveMode(false, false);
        }
    }

    private void setInteractiveMode(boolean interactive, boolean callHandBackRpc) {
        mInteractive = interactive;
        if (!interactive) {
            setKeyboardVisible(false);
        }
        updateStageAndChrome();
        try {
            JSONObject cmd = new JSONObject()
                    .put("rokbotVncCmd", "setViewOnly")
                    .put("value", !interactive);
            execVncCommand(cmd);
            if (interactive) {
                execVncCommand(new JSONObject().put("rokbotVncCmd", "focus"));
            }
        } catch (Throwable ignored) {}

        if (callHandBackRpc && !interactive && mAgentId != null && !mAgentId.isEmpty()) {
            callHandBackForeverBox();
        }
    }

    private void setKeyboardVisible(boolean visible) {
        mKeyboardVisible = visible;
        updateStageAndChrome();
        InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (visible) {
            mHiddenImeInput.requestFocus();
            if (imm != null) {
                imm.showSoftInput(mHiddenImeInput, InputMethodManager.SHOW_IMPLICIT);
            }
        } else {
            hideSoftKeyboard();
        }
    }

    private void hideSoftKeyboard() {
        try {
            InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
            if (imm != null && mHiddenImeInput != null) {
                imm.hideSoftInputFromWindow(mHiddenImeInput.getWindowToken(), 0);
            }
        } catch (Throwable ignored) {}
    }

    private void showOverflowMenu() {
        final Dialog sheet = new Dialog(this, android.R.style.Theme_Translucent_NoTitleBar);
        Window win = sheet.getWindow();
        if (win != null) {
            win.setBackgroundDrawable(new ColorDrawable(0x80000000));
            win.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        }

        FrameLayout overlay = new FrameLayout(this);
        overlay.setOnClickListener(v -> sheet.dismiss());

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setColor(0xFF1C1C1E);
        float r = dp(20);
        cardBg.setCornerRadii(new float[]{r, r, r, r, 0, 0, 0, 0});
        card.setBackground(cardBg);
        card.setPadding(dp(18), dp(16), dp(18), dp(26));
        card.setOnClickListener(v -> {});

        boolean isTrackpad = "trackpad".equals(mPointerMode);

        LinearLayout trackpadRow = new LinearLayout(this);
        trackpadRow.setOrientation(LinearLayout.HORIZONTAL);
        trackpadRow.setGravity(Gravity.CENTER_VERTICAL);
        trackpadRow.setPadding(dp(8), dp(12), dp(8), dp(12));

        TextView trackpadTitle = new TextView(this);
        trackpadTitle.setText(Localize.t(this, "触控板模式", "Trackpad mode"));
        trackpadTitle.setTextColor(COLOR_TEXT_PRIMARY);
        trackpadTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
        trackpadTitle.setTypeface(Typeface.DEFAULT_BOLD);
        trackpadRow.addView(trackpadTitle, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Switch sw = new Switch(this);
        sw.setChecked(isTrackpad);
        sw.setOnCheckedChangeListener((btn, checked) -> {
            mPointerMode = checked ? "trackpad" : "direct";
            savePointerModePref(mPointerMode);
            updateStageAndChrome();
            try {
                execVncCommand(new JSONObject()
                        .put("rokbotVncCmd", "setPointerMode")
                        .put("mode", mPointerMode));
            } catch (Throwable ignored) {}
            sheet.dismiss();
        });
        trackpadRow.addView(sw);
        card.addView(trackpadRow);

        if (isTrackpad) {
            card.addView(makeMenuDivider());
            card.addView(makeOverflowActionRow(
                    Localize.t(this, "指针回中", "Recenter pointer"),
                    v -> {
                        sheet.dismiss();
                        recenterRemoteCursor();
                    }
            ));
        }

        if (mZoomScale > 1.05) {
            card.addView(makeMenuDivider());
            card.addView(makeOverflowActionRow(
                    Localize.t(this, "重置缩放 (" + Math.round(mZoomScale * 100) + "%)", "Reset zoom (" + Math.round(mZoomScale * 100) + "%)"),
                    v -> {
                        sheet.dismiss();
                        resetRemoteZoom();
                    }
            ));
        }

        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        cardLp.gravity = Gravity.BOTTOM;
        overlay.addView(card, cardLp);
        sheet.setContentView(overlay);
        sheet.show();
    }

    private View makeMenuDivider() {
        View v = new View(this);
        v.setBackgroundColor(0x1FFFFFFF);
        v.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(1))));
        return v;
    }

    private TextView makeOverflowActionRow(String label, View.OnClickListener onClick) {
        TextView tv = new TextView(this);
        tv.setText(label);
        tv.setTextColor(COLOR_TEXT_PRIMARY);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
        tv.setPadding(dp(8), dp(14), dp(8), dp(14));
        tv.setOnClickListener(onClick);
        return tv;
    }

    private void showClipboardMenu() {
        String[] options = new String[]{
                Localize.t(this, "复制选中内容 (Ctrl+C)", "Copy selection (Ctrl+C)"),
                Localize.t(this, "粘贴到电脑 (Ctrl+V)", "Paste to computer (Ctrl+V)"),
                Localize.t(this, "读取远端剪贴板到手机", "Sync remote clipboard to phone"),
        };
        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setItems(options, (d, which) -> {
                    if (which == 0) {
                        copySelectionFromRemote();
                    } else if (which == 1) {
                        pastePhoneToRemote();
                    } else {
                        copyRemoteToPhone();
                    }
                })
                .show();
    }

    private void copySelectionFromRemote() {
        try {
            JSONObject cmd = new JSONObject().put("rokbotVncCmd", "copySelection");
            if (mDestroyed || mWebView == null) return;
            String payload = cmd.toString()
                    .replace("\u2028", "\\u2028")
                    .replace("\u2029", "\\u2029");
            String js = "(async function(){try{var r=window.__rokbotVncExec&&await window.__rokbotVncExec(" + payload + ");"
                    + "var t=(typeof r==='string')?r:(r&&r.text?r.text:'');"
                    + "if(t&&window.RokBotVncBridge&&window.RokBotVncBridge.onClipboard){window.RokBotVncBridge.onClipboard(t);}"
                    + "return t||'';}catch(e){return '';}})();";
            mWebView.evaluateJavascript(js, value -> {
                if (mDestroyed) return;
                if (value != null && !"null".equals(value) && value.length() >= 2) {
                    try {
                        String decoded = new JSONObject("{\"v\":" + value + "}").optString("v", "");
                        if (!decoded.isEmpty()) {
                            writePhoneClipboard(decoded, false);
                        }
                    } catch (Throwable ignored) {}
                }
            });
            Toast.makeText(this, Localize.t(this, "已发送复制指令 (Ctrl+C)", "Copy requested (Ctrl+C)"), Toast.LENGTH_SHORT).show();
        } catch (Throwable ignored) {}
    }

    private void writePhoneClipboard(String text, boolean showToast) {
        if (text == null || text.isEmpty()) return;
        mRemoteClipboard = text;
        try {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) {
                cm.setPrimaryClip(ClipData.newPlainText("RokBot Remote", text));
                if (showToast) {
                    Toast.makeText(this, Localize.t(this, "已复制到手机", "Copied to phone"), Toast.LENGTH_SHORT).show();
                }
            }
        } catch (Throwable ignored) {}
    }

    private void copyRemoteToPhone() {
        if (mRemoteClipboard == null || mRemoteClipboard.isEmpty()) {
            Toast.makeText(this, Localize.t(this, "云电脑剪贴板为空", "Remote clipboard is empty"), Toast.LENGTH_SHORT).show();
            return;
        }
        writePhoneClipboard(mRemoteClipboard, true);
    }

    private void pastePhoneToRemote() {
        String clipInitial = "";
        try {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null && cm.hasPrimaryClip()) {
                ClipData clip = cm.getPrimaryClip();
                if (clip != null && clip.getItemCount() > 0) {
                    CharSequence seq = clip.getItemAt(0).coerceToText(this);
                    if (seq != null) clipInitial = seq.toString();
                }
            }
        } catch (Throwable ignored) {}

        if (!clipInitial.isEmpty()) {
            try {
                execVncCommand(new JSONObject()
                        .put("rokbotVncCmd", "pasteText")
                        .put("text", clipInitial)
                        .put("autoPaste", true));
                Toast.makeText(this, Localize.t(this, "已粘贴到云电脑 (Ctrl+V)", "Pasted to computer (Ctrl+V)"), Toast.LENGTH_SHORT).show();
                return;
            } catch (Throwable ignored) {}
        }

        final EditText edit = new EditText(this);
        edit.setHint(Localize.t(this, "输入或粘贴文本", "Type or paste text"));
        edit.setTextColor(COLOR_TEXT_PRIMARY);
        edit.setHintTextColor(COLOR_TEXT_SECONDARY);
        edit.setPadding(dp(16), dp(12), dp(16), dp(12));
        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle(Localize.t(this, "从手机粘贴", "Paste from phone"))
                .setView(edit)
                .setPositiveButton(Localize.t(this, "粘贴", "Paste"), (d, w) -> {
                    String txt = edit.getText() != null ? edit.getText().toString() : "";
                    if (txt.isEmpty()) return;
                    try {
                        execVncCommand(new JSONObject()
                                .put("rokbotVncCmd", "pasteText")
                                .put("text", txt)
                                .put("autoPaste", true));
                        Toast.makeText(this, Localize.t(this, "已粘贴到云电脑 (Ctrl+V)", "Pasted to computer (Ctrl+V)"), Toast.LENGTH_SHORT).show();
                    } catch (Throwable ignored) {}
                })
                .setNegativeButton(Localize.t(this, "取消", "Cancel"), null)
                .show();
    }

    private void recenterRemoteCursor() {
        try {
            execVncCommand(new JSONObject().put("rokbotVncCmd", "recenter"));
            Toast.makeText(this, Localize.t(this, "指针已回中", "Pointer recentered"), Toast.LENGTH_SHORT).show();
        } catch (Throwable ignored) {}
    }

    private void resetRemoteZoom() {
        mZoomScale = 1.0;
        updateStageAndChrome();
        try {
            execVncCommand(new JSONObject().put("rokbotVncCmd", "resetZoom"));
        } catch (Throwable ignored) {}
    }

    private void syncBridgeState() {
        try {
            execVncCommand(new JSONObject()
                    .put("rokbotVncCmd", "setViewOnly")
                    .put("value", !mInteractive));
            execVncCommand(new JSONObject()
                    .put("rokbotVncCmd", "setResizeMode")
                    .put("mode", mResizeMode));
            execVncCommand(new JSONObject()
                    .put("rokbotVncCmd", "setPointerMode")
                    .put("mode", mPointerMode));
            if (mInteractive) {
                execVncCommand(new JSONObject().put("rokbotVncCmd", "focus"));
            }
        } catch (Throwable ignored) {}
    }

    private void showUsingComputerHelpSheet() {
        final Dialog sheet = new Dialog(this, android.R.style.Theme_Translucent_NoTitleBar);
        Window win = sheet.getWindow();
        if (win != null) {
            win.setBackgroundDrawable(new ColorDrawable(0x99000000));
            win.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
            win.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            win.setDimAmount(0.55f);
        }

        FrameLayout overlay = new FrameLayout(this);
        overlay.setOnClickListener(v -> sheet.dismiss());

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setColor(0xFFF4F4F5);
        float r = dp(24);
        cardBg.setCornerRadii(new float[]{r, r, r, r, 0, 0, 0, 0});
        card.setBackground(cardBg);
        card.setPadding(dp(20), dp(18), dp(20), dp(24));
        card.setOnClickListener(v -> {});

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        ImageView closeBtn = new ImageView(this);
        closeBtn.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        int cPad = dp(10);
        closeBtn.setPadding(cPad, cPad, cPad, cPad);
        closeBtn.setImageDrawable(new VectorIconDrawable("close", 0xFF141414, dp(1.8f)));
        closeBtn.setContentDescription("close_help_button");
        GradientDrawable closeBg = new GradientDrawable();
        closeBg.setShape(GradientDrawable.OVAL);
        closeBg.setColor(0xFFFFFFFF);
        closeBg.setStroke(Math.max(1, dp(0.75f)), 0xFFE4E4E7);
        closeBtn.setBackground(closeBg);
        closeBtn.setOnClickListener(v -> sheet.dismiss());
        header.addView(closeBtn, new LinearLayout.LayoutParams(dp(40), dp(40)));

        TextView sheetTitle = new TextView(this);
        sheetTitle.setText(Localize.t(this, "使用电脑说明", "Using the computer"));
        sheetTitle.setTextColor(0xFF141414);
        sheetTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f);
        sheetTitle.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        titleLp.leftMargin = dp(14);
        header.addView(sheetTitle, titleLp);
        card.addView(header);

        ScrollView scroll = new ScrollView(this);
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(0, dp(14), 0, dp(8));

        body.addView(makeHelpSectionHeader(Localize.t(this, "操作方式", "Moving around")));
        LinearLayout movingGroup = makeHelpGroupCard();
        movingGroup.addView(makeHelpRow("eye",
                Localize.t(this, "接管控制", "Take control"),
                Localize.t(this, "默认处于观看模式，点击底部「取得控制权」即可点击与输入；Bot 请求协助时将自动进入控制模式。",
                        "You start out watching. Tap Take control in the bottom bar to click and type. When the Bot asks for help, you start in control.")));
        movingGroup.addView(makeHelpDivider());
        movingGroup.addView(makeHelpRow("arrows_up_down",
                Localize.t(this, "滚动", "Scroll"),
                Localize.t(this, "双指滑动即可滚动。",
                        "Drag with two fingers.")));
        movingGroup.addView(makeHelpDivider());
        movingGroup.addView(makeHelpRow("mouse_pointer",
                Localize.t(this, "点击与拖拽", "Click and drag"),
                Localize.t(this, "轻点即可点击所指位置，单指拖动即可拖拽。",
                        "Tap to click where you tapped. One finger drags.")));
        movingGroup.addView(makeHelpDivider());
        movingGroup.addView(makeHelpRow("right_click",
                Localize.t(this, "右键点击", "Right-click"),
                Localize.t(this, "双指轻点，或长按触发右键。",
                        "Tap with two fingers, or press and hold.")));
        movingGroup.addView(makeHelpDivider());
        movingGroup.addView(makeHelpRow("zoom_in",
                Localize.t(this, "双指缩放", "Zoom in"),
                Localize.t(this, "双指捏合放大画面；放大后双指滑动变为平移画布。",
                        "Pinch to zoom. Zoomed in, two fingers pan instead of scrolling.")));
        body.addView(movingGroup);

        body.addView(makeHelpSectionHeader(Localize.t(this, "输入与剪贴板", "Typing and the clipboard")));
        LinearLayout typingGroup = makeHelpGroupCard();
        typingGroup.addView(makeHelpRow("keyboard",
                Localize.t(this, "键盘", "Keyboard"),
                Localize.t(this, "点击底部栏中的键盘按钮即可输入。",
                        "Tap the keyboard button in the bottom bar.")));
        typingGroup.addView(makeHelpDivider());
        typingGroup.addView(makeHelpRow("clipboard",
                Localize.t(this, "复制和粘贴", "Copy and paste"),
                Localize.t(this, "点击底部栏中的剪贴板按钮可使用「复制到手机」和「从手机粘贴」。",
                        "Tap the clipboard button in the bottom bar for Copy to phone and Paste from phone.")));
        body.addView(typingGroup);

        body.addView(makeHelpSectionHeader(Localize.t(this, "使用指针更顺手时", "When a pointer is easier")));
        LinearLayout pointerGroup = makeHelpGroupCard();
        pointerGroup.addView(makeHelpRow("touchpad",
                Localize.t(this, "触控板模式", "Trackpad mode"),
                Localize.t(this, "在 ⋯ 菜单中开启。单指移动指针，轻点点击，双击并按住拖拽；指针偏移时可点击指针回中。",
                        "Turn on from the ⋯ menu. Your finger moves the pointer; tap to click there, double-tap and hold to drag. Recenter pointer if it drifts.")));
        if (mHasActiveHandoff) {
            pointerGroup.addView(makeHelpDivider());
            pointerGroup.addView(makeHelpRow("corner_down_left",
                    Localize.t(this, "我完成了", "I'm done"),
                    Localize.t(this, "Bot 等待你操作时点击「我完成了」交还控制权；直接返回会让它继续等待。",
                            "Tap I'm done when the Bot is waiting. Going back leaves it waiting.")));
        }
        body.addView(pointerGroup);

        scroll.addView(body);
        card.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        cardLp.gravity = Gravity.BOTTOM;
        overlay.addView(card, cardLp);
        sheet.setContentView(overlay);
        sheet.show();
    }

    private TextView makeHelpSectionHeader(String title) {
        TextView tv = new TextView(this);
        tv.setText(title);
        tv.setTextColor(0xFF71717A);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(10);
        lp.bottomMargin = dp(8);
        lp.leftMargin = dp(4);
        tv.setLayoutParams(lp);
        return tv;
    }

    private LinearLayout makeHelpGroupCard() {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(roundRect(0xFFFFFFFF, dp(16), 0xFFE4E4E7, Math.max(1, dp(0.75f))));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(10);
        card.setLayoutParams(lp);
        return card;
    }

    private LinearLayout makeHelpRow(String iconName, String title, String desc) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.TOP);
        row.setPadding(dp(14), dp(13), dp(14), dp(13));

        ImageView icon = new ImageView(this);
        icon.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        icon.setImageDrawable(new VectorIconDrawable(iconName, 0xFF52525B, dp(1.75f)));
        LinearLayout.LayoutParams iconLp = new LinearLayout.LayoutParams(dp(22), dp(22));
        iconLp.topMargin = dp(2);
        iconLp.rightMargin = dp(14);
        row.addView(icon, iconLp);

        LinearLayout textCol = new LinearLayout(this);
        textCol.setOrientation(LinearLayout.VERTICAL);
        TextView titleTv = new TextView(this);
        titleTv.setText(title);
        titleTv.setTextColor(0xFF141414);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        titleTv.setTypeface(Typeface.DEFAULT_BOLD);
        textCol.addView(titleTv);

        TextView descTv = new TextView(this);
        descTv.setText(desc);
        descTv.setTextColor(0xFF71717A);
        descTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        LinearLayout.LayoutParams descLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        descLp.topMargin = dp(3);
        textCol.addView(descTv, descLp);

        row.addView(textCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        return row;
    }

    private View makeHelpDivider() {
        View v = new View(this);
        v.setBackgroundColor(0xFFF4F4F5);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(1)));
        lp.leftMargin = dp(54);
        v.setLayoutParams(lp);
        return v;
    }

    private void callHandBackForeverBox() {
        final String agentId = mAgentId;
        final String handoffReqId = mHandoffRequestId;
        new Thread(() -> {
            try {
                String server = HostApiClient.resolveServer(this);
                String token = Storage.getToken(this);
                if (server == null || server.isEmpty() || token == null || token.isEmpty()) return;
                JSONObject body = new JSONObject().put("id", agentId);
                if (handoffReqId != null && !handoffReqId.isEmpty()) {
                    body.put("handoffRequestId", handoffReqId);
                    body.put("requestId", handoffReqId);
                }
                byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
                HostApiClient.rawRequest(
                        server + "/api/handBackForeverBox",
                        "POST",
                        token,
                        payload,
                        "application/json",
                        15000,
                        20000,
                        true
                );
                mMain.post(() -> {
                    if (mDestroyed) return;
                    Toast.makeText(this, Localize.t(this, "已交还控制权给 Bot", "Handed control back to Bot"), Toast.LENGTH_SHORT).show();
                });
            } catch (Throwable ignored) {}
        }, "RokBotHandBack").start();
    }

    private void sendTypeText(String text) {
        if (text == null || text.isEmpty()) return;
        try {
            if ((mStickyCtrl || mStickyAlt || mStickyCmd) && text.length() == 1) {
                String ch = text;
                sendRemoteKey(ch, ch);
                return;
            }
            execVncCommand(new JSONObject()
                    .put("rokbotVncCmd", "typeText")
                    .put("text", text));
        } catch (Throwable ignored) {}
    }

    private void sendRemoteKey(String key, String code) {
        try {
            JSONObject cmd = new JSONObject()
                    .put("rokbotVncCmd", "sendKey")
                    .put("key", key)
                    .put("code", code);
            if (mStickyCtrl) cmd.put("ctrl", true);
            if (mStickyAlt) cmd.put("alt", true);
            if (mStickyCmd) cmd.put("meta", true);
            execVncCommand(cmd);
            clearStickyModifiersIfAny();
        } catch (Throwable ignored) {}
    }

    private void execVncCommand(JSONObject cmd) {
        if (mDestroyed || mWebView == null || cmd == null) return;
        String payload = cmd.toString()
                .replace("\u2028", "\\u2028")
                .replace("\u2029", "\\u2029");
        String js = "window.__rokbotVncExec && window.__rokbotVncExec(" + payload + ");";
        mWebView.evaluateJavascript(js, null);
    }

    private void triggerWatchModeHalo(float normX, float normY) {
        if (mDestroyed) return;
        if (mWatchTakeControlBtn != null) {
            RokBotHaptics.INSTANCE.tick(mWatchTakeControlBtn);
            mWatchTakeControlBtn.animate().cancel();
            mWatchTakeControlBtn.animate()
                    .scaleX(1.08f)
                    .scaleY(1.08f)
                    .setDuration(140L)
                    .withEndAction(() -> {
                        if (mWatchTakeControlBtn != null) {
                            mWatchTakeControlBtn.animate().scaleX(1f).scaleY(1f).setDuration(180L).start();
                        }
                    })
                    .start();
        }
        if (mWatchHaloView != null) {
            mWatchHaloView.triggerAt(normX, normY);
        }
    }

    private void applyHoldFrameDataUrl(String dataUrl) {
        if (mHoldFrameImage == null || dataUrl == null || dataUrl.isEmpty()) return;
        try {
            int comma = dataUrl.indexOf(',');
            String b64 = comma >= 0 ? dataUrl.substring(comma + 1) : dataUrl;
            byte[] decoded = Base64.decode(b64, Base64.DEFAULT);
            Bitmap bmp = BitmapFactory.decodeByteArray(decoded, 0, decoded.length);
            if (bmp != null) {
                mHoldFrameImage.setImageBitmap(bmp);
            }
        } catch (Throwable ignored) {}
    }

    /**
     * The bridge says "disconnected" only until the page's first connection; a lost one is
     * "reconnecting". The first is ordinary loading and must not offer Retry, which restarts it.
     */
    public static String viewerPhase(String bridgePhase) {
        return "disconnected".equals(bridgePhase) ? "connecting" : bridgePhase;
    }

    private void recoverBox() {
        mHasHoldFrame = false;
        mStatusError = null;
        mVncPhase = "connecting";
        mBoxReady = false;
        updateStageAndChrome();
        ensureDesktop();
    }

    private final class RokBotVncJsBridge {
        @JavascriptInterface
        public void onHaptic(String type) {
            if (mDestroyed || mWebView == null) return;
            String kind = "tap";
            if (type != null) {
                String trimmed = type.trim();
                if (trimmed.startsWith("{")) {
                    try {
                        JSONObject o = new JSONObject(trimmed);
                        kind = o.optString("kind", o.optString("haptic", "tap"));
                    } catch (Throwable ignored) {}
                } else if (!trimmed.isEmpty()) {
                    kind = trimmed;
                }
            }
            final String resolvedKind = kind.trim().toLowerCase(Locale.US);
            mMain.post(() -> {
                if (mDestroyed || mWebView == null) return;
                switch (resolvedKind) {
                    case "click":
                        RokBotHaptics.INSTANCE.lightClick(mWebView);
                        break;
                    case "heavy":
                        RokBotHaptics.INSTANCE.heavyClick(mWebView);
                        break;
                    case "success":
                        RokBotHaptics.INSTANCE.confirm(mWebView);
                        break;
                    case "error":
                        RokBotHaptics.INSTANCE.reject(mWebView);
                        break;
                    case "tap":
                    case "detent":
                    default:
                        RokBotHaptics.INSTANCE.tick(mWebView);
                        break;
                }
            });
        }

        @JavascriptInterface
        public void haptic(String type) {
            onHaptic(type);
        }

        @JavascriptInterface
        public void onClipboard(String text) {
            if (mDestroyed || text == null || text.isEmpty()) return;
            String resolved = text;
            String trimmed = text.trim();
            if (trimmed.startsWith("{")) {
                try {
                    JSONObject o = new JSONObject(trimmed);
                    resolved = o.optString("remoteClipboard", o.optString("text", ""));
                } catch (Throwable ignored) {}
            }
            if (resolved == null || resolved.isEmpty()) return;
            final String clipValue = resolved;
            mMain.post(() -> {
                if (mDestroyed) return;
                writePhoneClipboard(clipValue, true);
            });
        }

        @JavascriptInterface
        public void onWatchClick(float normX, float normY) {
            if (mDestroyed) return;
            mMain.post(() -> triggerWatchModeHalo(normX, normY));
        }

        @JavascriptInterface
        public void onState(String rawJson) {
            if (rawJson == null || rawJson.isEmpty() || mDestroyed) return;
            try {
                JSONObject obj = new JSONObject(rawJson);
                if (obj.optInt("rokbotVnc", 0) != 1 && !obj.has("event") && !obj.has("type")) return;
                String eventName = obj.optString("event", obj.optString("type", ""));
                if ("haptic".equalsIgnoreCase(eventName)) {
                    onHaptic(obj.optString("kind", obj.optString("haptic", "tap")));
                    return;
                }
                String phase = viewerPhase(obj.optString("phase", ""));
                if ("reconnecting".equalsIgnoreCase(eventName)) phase = "reconnecting";
                else if ("reconnected".equalsIgnoreCase(eventName)) phase = "reconnected";

                boolean watchClick = "watchClick".equalsIgnoreCase(eventName) || obj.optBoolean("watchClick", false);
                float tapX = (float) obj.optDouble("nx", obj.optDouble("normX", obj.optDouble("x", 0.5)));
                float tapY = (float) obj.optDouble("ny", obj.optDouble("normY", obj.optDouble("y", 0.5)));
                boolean hasHoldFrameFlag = obj.has("holdFrame") || "holdFrame".equalsIgnoreCase(eventName) || !obj.optString("holdFrameDataUrl", "").isEmpty();
                boolean holdFrameActive = obj.optBoolean("holdFrame", "reconnecting".equals(phase));
                String holdFrameDataUrl = obj.optString("holdFrameDataUrl", obj.optString("snapshot", ""));

                boolean hasViewOnly = obj.has("viewOnly");
                boolean bridgeViewOnly = obj.optBoolean("viewOnly", !mInteractive);
                double bridgeZoom = obj.has("zoom") ? obj.optDouble("zoom", mZoomScale) : mZoomScale;
                String bridgePointerMode = obj.optString("pointerMode", "");
                boolean hasRemoteClip = obj.has("remoteClipboard");
                String bridgeRemoteClip = obj.optString("remoteClipboard", "");
                final String resolvedPhase = phase;
                mMain.post(() -> {
                    if (mDestroyed) return;
                    if (!resolvedPhase.isEmpty()) {
                        mVncPhase = resolvedPhase;
                        if ("connected".equals(resolvedPhase) || "reconnected".equals(resolvedPhase)) {
                            mStatusError = null;
                            mHasHoldFrame = false;
                            if (mHoldFrameImage != null) mHoldFrameImage.setImageDrawable(null);
                        } else if ("reconnecting".equals(resolvedPhase)) {
                            mHasHoldFrame = true;
                        }
                    }
                    if (hasHoldFrameFlag) {
                        mHasHoldFrame = holdFrameActive;
                        if (!holdFrameDataUrl.isEmpty()) {
                            applyHoldFrameDataUrl(holdFrameDataUrl);
                        }
                    }
                    if (watchClick) {
                        triggerWatchModeHalo(tapX, tapY);
                    }
                    if (Double.isFinite(bridgeZoom) && bridgeZoom >= 1.0 && bridgeZoom <= 4.0) {
                        mZoomScale = bridgeZoom;
                    }
                    if ("trackpad".equals(bridgePointerMode) || "direct".equals(bridgePointerMode)) {
                        if (!bridgePointerMode.equals(mPointerMode)) {
                            mPointerMode = bridgePointerMode;
                            savePointerModePref(mPointerMode);
                        }
                    }
                    if (hasRemoteClip) {
                        mRemoteClipboard = bridgeRemoteClip;
                    }
                    if (("connected".equals(resolvedPhase) || "reconnected".equals(resolvedPhase)) && !mSyncedOnConnect) {
                        mSyncedOnConnect = true;
                        if (hasViewOnly && bridgeViewOnly != !mInteractive) {
                            syncBridgeState();
                        }
                    }
                    updateStageAndChrome();
                });
            } catch (Throwable ignored) {}
        }
    }

    private final class VncHiddenEditText extends EditText {
        VncHiddenEditText(Context context) {
            super(context);
        }

        @Override
        public InputConnection onCreateInputConnection(EditorInfo outAttrs) {
            InputConnection base = super.onCreateInputConnection(outAttrs);
            if (base == null) return null;
            return new InputConnectionWrapper(base, true) {
                @Override
                public boolean deleteSurroundingText(int beforeLength, int afterLength) {
                    Editable cur = getText();
                    if ((cur == null || cur.length() == 0) && beforeLength > 0) {
                        for (int i = 0; i < beforeLength; i++) {
                            sendRemoteKey("Backspace", "Backspace");
                        }
                        return true;
                    }
                    return super.deleteSurroundingText(beforeLength, afterLength);
                }

                @Override
                public boolean sendKeyEvent(KeyEvent event) {
                    if (event != null && event.getAction() == KeyEvent.ACTION_DOWN
                            && event.getKeyCode() == KeyEvent.KEYCODE_DEL) {
                        Editable cur = getText();
                        if (cur == null || cur.length() == 0) {
                            sendRemoteKey("Backspace", "Backspace");
                            return true;
                        }
                    }
                    return super.sendKeyEvent(event);
                }
            };
        }
    }

    private static final class WatchTapHaloView extends View {
        private final Paint mRingPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mFillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private float mCenterX = -1f;
        private float mCenterY = -1f;
        private float mProgress = 0f;
        private boolean mActive = false;
        private ValueAnimator mAnim;

        WatchTapHaloView(Context context) {
            super(context);
            mRingPaint.setStyle(Paint.Style.STROKE);
            mRingPaint.setStrokeWidth(context.getResources().getDisplayMetrics().density * 2.2f);
            mFillPaint.setStyle(Paint.Style.FILL);
        }

        void triggerAt(float normX, float normY) {
            int w = getWidth();
            int h = getHeight();
            float clampedX = normX > 1.0f ? normX : Math.max(0f, Math.min(1f, normX)) * Math.max(1, w);
            float clampedY = normY > 1.0f ? normY : Math.max(0f, Math.min(1f, normY)) * Math.max(1, h);
            mCenterX = clampedX;
            mCenterY = clampedY;
            mActive = true;
            if (mAnim != null) mAnim.cancel();
            mAnim = ValueAnimator.ofFloat(0f, 1f);
            mAnim.setDuration(520L);
            mAnim.setInterpolator(new DecelerateInterpolator());
            mAnim.addUpdateListener(a -> {
                mProgress = (float) a.getAnimatedValue();
                invalidate();
            });
            mAnim.addListener(new android.animation.AnimatorListenerAdapter() {
                @Override
                public void onAnimationEnd(android.animation.Animator animation) {
                    mActive = false;
                    invalidate();
                }
            });
            mAnim.start();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            if (!mActive || mCenterX < 0f || mCenterY < 0f) return;
            float density = getResources().getDisplayMetrics().density;
            float radius = density * (14f + 46f * mProgress);
            int alpha = Math.round((1f - mProgress) * 180f);
            mRingPaint.setColor(Color.argb(alpha, 255, 255, 255));
            mFillPaint.setColor(Color.argb(Math.round((1f - mProgress) * 48f), 255, 255, 255));
            canvas.drawCircle(mCenterX, mCenterY, radius, mFillPaint);
            canvas.drawCircle(mCenterX, mCenterY, radius, mRingPaint);
        }
    }

    private static final class HoldFrameShimmerView extends View {
        private final Paint mPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private float mShift = 0f;
        private ValueAnimator mAnim;

        HoldFrameShimmerView(Context context) {
            super(context);
        }

        void setAnimating(boolean active) {
            if (active && mAnim == null) {
                mAnim = ValueAnimator.ofFloat(0f, 1f);
                mAnim.setDuration(1400L);
                mAnim.setRepeatCount(ValueAnimator.INFINITE);
                mAnim.setInterpolator(new LinearInterpolator());
                mAnim.addUpdateListener(a -> {
                    mShift = (float) a.getAnimatedValue();
                    invalidate();
                });
                mAnim.start();
            } else if (!active && mAnim != null) {
                mAnim.cancel();
                mAnim = null;
            }
        }

        @Override
        protected void onDetachedFromWindow() {
            setAnimating(false);
            super.onDetachedFromWindow();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            int w = getWidth();
            int h = getHeight();
            if (w <= 0 || h <= 0) return;
            canvas.drawColor(0x55000000);
            float startX = (mShift * 2f - 0.5f) * w;
            mPaint.setShader(new LinearGradient(
                    startX, 0f, startX + w * 0.45f, h * 0.35f,
                    new int[]{0x00FFFFFF, 0x24FFFFFF, 0x00FFFFFF},
                    new float[]{0f, 0.5f, 1f},
                    Shader.TileMode.CLAMP
            ));
            canvas.drawRect(0f, 0f, w, h, mPaint);
        }
    }

    private static final class BoxScreensaverView extends View {
        private final Paint mPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private float mPhase = 0f;
        private ValueAnimator mAnim;

        BoxScreensaverView(Context context) {
            super(context);
        }

        void setAnimating(boolean active) {
            if (active && mAnim == null) {
                mAnim = ValueAnimator.ofFloat(0f, 1f);
                mAnim.setDuration(2200L);
                mAnim.setRepeatCount(ValueAnimator.INFINITE);
                mAnim.setInterpolator(new LinearInterpolator());
                mAnim.addUpdateListener(a -> {
                    mPhase = (float) a.getAnimatedValue();
                    invalidate();
                });
                mAnim.start();
            } else if (!active && mAnim != null) {
                mAnim.cancel();
                mAnim = null;
            }
        }

        @Override
        protected void onDetachedFromWindow() {
            setAnimating(false);
            super.onDetachedFromWindow();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float w = getWidth();
            float h = getHeight();
            float cx = w * 0.5f;
            float cy = h * 0.5f;
            float maxR = Math.min(w, h) * 0.46f;
            for (int i = 0; i < 3; i++) {
                float t = (mPhase + i / 3f) % 1f;
                float r = maxR * (0.28f + 0.72f * t);
                int alpha = Math.round((1f - t) * 140f);
                mPaint.setStyle(Paint.Style.STROKE);
                mPaint.setStrokeWidth(getResources().getDisplayMetrics().density * 2f);
                mPaint.setColor(Color.argb(alpha, 96, 165, 250));
                canvas.drawCircle(cx, cy, r, mPaint);
            }
            float coreR = maxR * (0.24f + 0.04f * (float) Math.sin(mPhase * 2.0 * Math.PI));
            mPaint.setStyle(Paint.Style.FILL);
            mPaint.setColor(0xFF2563EB);
            canvas.drawCircle(cx, cy, coreR, mPaint);
        }
    }

    public static String enforceVncQueryParams(String pathAndQuery, boolean interactive, String resizeMode) {
        return enforceVncQueryParams(pathAndQuery, interactive, resizeMode, null);
    }

    public static String enforceVncQueryParams(String pathAndQuery, boolean interactive, String resizeMode, String pointerMode) {
        if (pathAndQuery == null || pathAndQuery.isEmpty()) return "/";
        int qIdx = pathAndQuery.indexOf('?');
        String basePath = qIdx >= 0 ? pathAndQuery.substring(0, qIdx) : pathAndQuery;
        String rawQuery = qIdx >= 0 ? pathAndQuery.substring(qIdx + 1) : "";

        List<String> kept = new ArrayList<>();
        if (!rawQuery.isEmpty()) {
            for (String part : rawQuery.split("&")) {
                if (part.isEmpty()) continue;
                int eq = part.indexOf('=');
                String key = eq >= 0 ? part.substring(0, eq) : part;
                if ("autoconnect".equals(key)
                        || "resize".equals(key)
                        || "view_only".equals(key)
                        || "reconnect".equals(key)
                        || "encrypt".equals(key)
                        || "host".equals(key)
                        || "port".equals(key)) {
                    continue;
                }
                if ("path".equals(key) && eq >= 0) {
                    String rawVal = normalizeVncSocketPathParam(part.substring(eq + 1));
                    kept.add("path=" + rawVal);
                    continue;
                }
                kept.add(part);
            }
        }
        kept.add("encrypt=0");
        kept.add("autoconnect=true");
        kept.add("reconnect=true");
        kept.add("resize=" + ("off".equals(resizeMode) ? "off" : "scale"));
        kept.add("view_only=" + (interactive ? "false" : "true"));
        if (pointerMode != null && !pointerMode.isEmpty() && !rawQuery.contains("pointer_mode=")) {
            kept.add("pointer_mode=" + pointerMode);
        }
        return basePath + "?" + String.join("&", kept);
    }

    public static String normalizeVncDoubleSlashTarget(String target) {
        if (target != null && target.matches("^//vnc/(?:desktop|fork)/websockify(?:\\?.*)?$")) {
            return target.substring(1);
        }
        return target;
    }

    static String extractQueryParamFromRaw(String rawQuery, String key) {
        if (rawQuery == null || rawQuery.isEmpty()) return null;
        for (String part : rawQuery.split("&")) {
            int eq = part.indexOf('=');
            String k = eq >= 0 ? part.substring(0, eq) : part;
            if (key.equals(k) && eq >= 0) {
                try {
                    return URLDecoder.decode(part.substring(eq + 1), "UTF-8");
                } catch (Throwable ignored) {
                    return part.substring(eq + 1);
                }
            }
        }
        return null;
    }

    public static boolean targetCarriesVncTicket(String target) {
        if (target == null) return false;
        int qIdx = target.indexOf('?');
        if (qIdx < 0) return false;
        String rawQuery = target.substring(qIdx + 1);
        String direct = extractQueryParamFromRaw(rawQuery, "ticket");
        if (direct != null && !direct.isEmpty()) return true;
        String nestedPath = extractQueryParamFromRaw(rawQuery, "path");
        if (nestedPath != null) {
            int nq = nestedPath.indexOf('?');
            if (nq >= 0) {
                String nestedTicket = extractQueryParamFromRaw(nestedPath.substring(nq + 1), "ticket");
                if (nestedTicket != null && !nestedTicket.isEmpty()) return true;
            }
        }
        return false;
    }

    private void retryConnection() {
        mMain.removeCallbacks(mConnectWatchdogRunnable);
        mHasHoldFrame = false;
        if (mHoldFrameImage != null) mHoldFrameImage.setImageDrawable(null);
        mVncOrigin = null;
        mVncTicket = null;
        mVncSlot = "desktop";
        mStatusError = null;
        mVncPhase = "connecting";
        mBoxReady = false;
        mAutoBootAttempted = false;
        updateStageAndChrome();
        refreshStatus();
    }

    private void refreshStatus() {
        if (mAgentId == null || mAgentId.isEmpty()) {
            mStatusError = Localize.t(this, "未指定 Bot", "No Bot specified");
            updateStageAndChrome();
            return;
        }
        mStatusError = null;
        if (!"connected".equals(mVncPhase) && !"reconnected".equals(mVncPhase)) {
            mVncPhase = "connecting";
        }
        updateStageAndChrome();
        new Thread(() -> {
            try {
                JSONObject st = HostApiClient.getForeverBoxStatus(this, mAgentId);
                applyBoxStatus(st);
            } catch (Throwable t) {
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mVncPhase = "error";
                    mStatusError = t.getMessage() != null ? t.getMessage() : "Error";
                    updateStageAndChrome();
                });
            }
        }).start();
    }

    private void ensureDesktop() {
        if (mAgentId == null || mAgentId.isEmpty()) {
            mStatusError = Localize.t(this, "未指定 Bot", "No Bot specified");
            updateStageAndChrome();
            return;
        }
        mBootRequested = true;
        mStatusError = null;
        mVncPhase = "connecting";
        updateStageAndChrome();
        new Thread(() -> {
            try {
                JSONObject st = HostApiClient.ensureForeverBox(this, mAgentId);
                applyBoxStatus(st);
            } catch (Throwable t) {
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mBootRequested = false;
                    mVncPhase = "error";
                    mStatusError = t.getMessage() != null ? t.getMessage() : "Boot error";
                    updateStageAndChrome();
                });
            }
        }).start();
    }

    private void applyBoxStatus(JSONObject st) {
        mMain.removeCallbacks(mPollRunnable);
        mMain.removeCallbacks(mConnectWatchdogRunnable);
        String state = UiChrome.jsonStr(st, "state");
        if (state.isEmpty()) state = "unknown";
        String vncUrl = UiChrome.jsonStr(st, "vncUrl");
        if (vncUrl.isEmpty() && st != null) {
            org.json.JSONArray windows = st.optJSONArray("windows");
            if (windows != null && windows.length() > 0) {
                JSONObject firstWin = windows.optJSONObject(0);
                if (firstWin != null) vncUrl = UiChrome.jsonStr(firstWin, "vncUrl");
            }
        }
        JSONObject boxStateObj = st != null ? st.optJSONObject("boxState") : null;
        String boxStateStr = boxStateObj != null ? UiChrome.jsonStr(boxStateObj, "state") : "";
        JSONObject handoffObj = st != null ? st.optJSONObject("handoff") : null;
        boolean hasHandoff = st != null && st.opt("handoff") != null && !JSONObject.NULL.equals(st.opt("handoff"));
        String statusHandoffReqId = handoffObj != null
                ? handoffObj.optString("requestId", handoffObj.optString("id", ""))
                : "";

        final String finalState = state;
        final String finalVncUrl = vncUrl;
        final String finalBoxState = boxStateStr;
        mMain.post(() -> {
            if (mDestroyed) return;
            if (hasHandoff) {
                mHasActiveHandoff = true;
                if ((mHandoffRequestId == null || mHandoffRequestId.isEmpty()) && !statusHandoffReqId.isEmpty()) {
                    mHandoffRequestId = statusHandoffReqId;
                }
            }
            boolean isRunning = "running".equalsIgnoreCase(finalState) || "ready".equalsIgnoreCase(finalState);
            boolean ready = isRunning && !finalVncUrl.isEmpty();
            mBoxReady = ready;
            if (ready && mBootRequested) {
                mBootRequested = false;
            }
            if (ready && mProxyPort <= 0) {
                mBoxReady = false;
                mVncPhase = "error";
                mStatusError = Localize.t(this, "本地桌面代理启动失败", "Local desktop proxy failed");
                updateStageAndChrome();
                return;
            }

            if (ready && mProxyPort > 0) {
                try {
                    String normalizedVncUrl = finalVncUrl.startsWith("//")
                            ? finalVncUrl.replaceFirst("^/+", "/")
                            : finalVncUrl;
                    URI u = URI.create(normalizedVncUrl);
                    String rawPath = u.getRawPath() != null ? u.getRawPath() : "/";
                    if (!isAllowedVncPath(rawPath, false)) {
                        mBoxReady = false;
                        mVncPhase = "error";
                        mStatusError = Localize.t(this, "桌面地址无效", "Invalid desktop URL");
                        updateStageAndChrome();
                        return;
                    }
                    mStartPollCount = 0;
                    mVncSlot = rawPath.startsWith("/vnc/fork/") ? "fork" : "desktop";
                    mVncOrigin = (u.getScheme() != null && u.getAuthority() != null)
                            ? (u.getScheme() + "://" + u.getAuthority())
                            : null;
                    String query = u.getRawQuery();
                    String parsedTicket = extractQueryParamFromRaw(query, "ticket");
                    if (parsedTicket == null || parsedTicket.isEmpty()) {
                        String nestedPath = extractQueryParamFromRaw(query, "path");
                        if (nestedPath != null) {
                            int nq = nestedPath.indexOf('?');
                            if (nq >= 0) {
                                parsedTicket = extractQueryParamFromRaw(nestedPath.substring(nq + 1), "ticket");
                            }
                        }
                    }
                    mVncTicket = (parsedTicket != null && !parsedTicket.isEmpty()) ? parsedTicket : null;
                    String pathAndQuery = rawPath
                            + (query != null && !query.isEmpty() ? "?" + query : "");
                    pathAndQuery = enforceVncQueryParams(pathAndQuery, mInteractive, mResizeMode, mPointerMode);
                    String bootUrl = "http://127.0.0.1:" + mProxyPort + "/__gb_auth/"
                            + mLoopbackSecret + "?next=" + URLEncoder.encode(pathAndQuery, "UTF-8");
                    mSyncedOnConnect = false;
                    mStatusError = null;
                    mVncPhase = "connecting";
                    updateStageAndChrome();
                    mWebView.loadUrl(bootUrl);
                    mMain.postDelayed(mConnectWatchdogRunnable, 15000L);
                } catch (Throwable t) {
                    mBoxReady = false;
                    mVncPhase = "error";
                    mStatusError = t.getMessage() != null ? t.getMessage() : "URL error";
                    updateStageAndChrome();
                }
            } else if (shouldAutoBootBox(finalState, finalBoxState, mAutoBootAttempted, mBootRequested)) {
                mAutoBootAttempted = true;
                ensureDesktop();
            } else if ("absent".equalsIgnoreCase(finalState) || "absent".equalsIgnoreCase(finalBoxState)) {
                mBootRequested = false;
                mVncPhase = "error";
                mStatusError = Localize.t(this, "桌面不可用", "Desktop unavailable");
                updateStageAndChrome();
            } else if ((isRunning && finalVncUrl.isEmpty())
                    || "starting".equalsIgnoreCase(finalState)
                    || "booting".equalsIgnoreCase(finalState)
                    || "initializing".equalsIgnoreCase(finalState)
                    || "starting".equalsIgnoreCase(finalBoxState)
                    || "booting".equalsIgnoreCase(finalBoxState)) {
                mVncPhase = "connecting";
                updateStageAndChrome();
                if (mStartPollCount < 30) {
                    mStartPollCount++;
                    mMain.postDelayed(mPollRunnable, 2000L);
                } else {
                    mBootRequested = false;
                    mVncPhase = "error";
                    mStatusError = Localize.t(this, "桌面启动超时", "Desktop timed out");
                    updateStageAndChrome();
                }
            } else {
                mBootRequested = false;
                if ("error".equalsIgnoreCase(finalState)) {
                    mStatusError = Localize.t(this, "桌面不可用", "Desktop unavailable");
                }
                updateStageAndChrome();
            }
        });
    }

    static boolean isAllowedVncWebViewUrl(String url, int proxyPort) {
        if (proxyPort <= 0 || url == null) return false;
        String trimmed = url.trim();
        if (trimmed.isEmpty()) return false;
        try {
            URI uri = URI.create(trimmed);
            String scheme = uri.getScheme();
            if (scheme == null || !"http".equalsIgnoreCase(scheme)) return false;
            if (uri.getUserInfo() != null) return false;
            String host = uri.getHost();
            if (!"127.0.0.1".equals(host)) return false;
            return uri.getPort() == proxyPort;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean isAllowedVncPath(String rawPath, boolean upgrade) {
        if (rawPath == null || rawPath.isEmpty() || rawPath.contains("\\")) return false;
        if (!rawPath.startsWith("/vnc/")) return false;
        String rest = rawPath.substring("/vnc/".length());
        String sub;
        if (rest.startsWith("desktop/")) {
            sub = rest.substring("desktop".length());
        } else if (rest.startsWith("fork/")) {
            sub = rest.substring("fork".length());
        } else {
            return false;
        }
        if (sub.contains("//")) return false;
        String[] parts = sub.split("/");
        for (String part : parts) {
            if (".".equals(part) || "..".equals(part)) return false;
        }
        if (upgrade) {
            return "/websockify".equals(sub);
        }
        return "/".equals(sub) || VNC_STATIC_SUFFIX_PATTERN.matcher(sub).matches();
    }

    public static ExecutorService newProxyAcceptExecutor(String threadName) {
        return Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, threadName);
            t.setDaemon(true);
            return t;
        });
    }

    public static ExecutorService newBoundedProxyExecutor(String threadPrefix) {
        AtomicInteger seq = new AtomicInteger(1);
        ThreadFactory tf = r -> {
            Thread t = new Thread(r, threadPrefix + "-" + seq.getAndIncrement());
            t.setDaemon(true);
            return t;
        };
        return new ThreadPoolExecutor(
                0,
                MAX_PROXY_WORKERS,
                30L,
                TimeUnit.SECONDS,
                new SynchronousQueue<>(),
                tf
        );
    }

    public static boolean trackProxySocket(Set<Socket> activeSockets, Socket socket, boolean proxyRunning) {
        if (socket == null) return false;
        activeSockets.add(socket);
        if (!proxyRunning) {
            activeSockets.remove(socket);
            try { socket.close(); } catch (Throwable ignored) {}
            return false;
        }
        return true;
    }

    public static void untrackAndCloseSocket(Set<Socket> activeSockets, Socket socket) {
        if (socket == null) return;
        activeSockets.remove(socket);
        try { socket.close(); } catch (Throwable ignored) {}
    }

    public static void shutdownProxyResources(
            ServerSocket server,
            ExecutorService acceptExec,
            ExecutorService workerExec,
            Set<Socket> activeSockets
    ) {
        shutdownProxyResources(server, acceptExec, workerExec, null, activeSockets);
    }

    public static void shutdownProxyResources(
            ServerSocket server,
            ExecutorService acceptExec,
            ExecutorService workerExec,
            ExecutorService wsPumpExec,
            Set<Socket> activeSockets
    ) {
        if (server != null) {
            try { server.close(); } catch (Throwable ignored) {}
        }
        if (acceptExec != null) {
            acceptExec.shutdownNow();
        }
        if (workerExec != null) {
            workerExec.shutdownNow();
        }
        if (wsPumpExec != null) {
            wsPumpExec.shutdownNow();
        }
        if (activeSockets != null) {
            for (Socket sock : activeSockets) {
                try { sock.close(); } catch (Throwable ignored) {}
            }
            activeSockets.clear();
        }
    }

    private void startLoopbackProxy() {
        try {
            mProxySocket = new ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"));
            mProxyPort = mProxySocket.getLocalPort();
            mProxyRunning = true;
            mProxyExecutor = newBoundedProxyExecutor("RokBotVncConn");
            mWsPumpExecutor = newBoundedProxyExecutor("RokBotVncWsPump");
            mProxyAcceptExecutor = newProxyAcceptExecutor("RokBotVncProxy");
            mProxyAcceptExecutor.execute(() -> {
                while (mProxyRunning) {
                    try {
                        ServerSocket server = mProxySocket;
                        if (server == null || server.isClosed()) break;
                        Socket client = server.accept();
                        if (!trackProxySocket(mActiveSockets, client, mProxyRunning)) {
                            continue;
                        }
                        ExecutorService exec = mProxyExecutor;
                        if (exec == null || exec.isShutdown()) {
                            untrackAndCloseSocket(mActiveSockets, client);
                            continue;
                        }
                        try {
                            exec.execute(() -> handleProxyClient(client));
                        } catch (RejectedExecutionException rejected) {
                            try { sendSimpleResponse(client.getOutputStream(), 503, "Service Unavailable", null); } catch (Throwable ignored) {}
                            untrackAndCloseSocket(mActiveSockets, client);
                        }
                    } catch (Throwable ignored) {
                        if (!mProxyRunning) break;
                    }
                }
            });
        } catch (Throwable t) {
            stopLoopbackProxy();
            mProxyPort = -1;
            mVncPhase = "error";
            mStatusError = t.getMessage() != null ? t.getMessage() : "Proxy failed";
            updateStageAndChrome();
        }
    }

    private void stopLoopbackProxy() {
        mProxyRunning = false;
        ServerSocket server = mProxySocket;
        mProxySocket = null;
        ExecutorService acceptExec = mProxyAcceptExecutor;
        mProxyAcceptExecutor = null;
        ExecutorService workerExec = mProxyExecutor;
        mProxyExecutor = null;
        ExecutorService wsPumpExec = mWsPumpExecutor;
        mWsPumpExecutor = null;
        shutdownProxyResources(server, acceptExec, workerExec, wsPumpExec, mActiveSockets);
    }

    private static void sendSimpleResponse(OutputStream out, int code, String reason, String extraHeaders) {
        try {
            String resp = "HTTP/1.1 " + code + " " + reason + "\r\n"
                    + "Content-Length: 0\r\n"
                    + "Cache-Control: no-store\r\n"
                    + "Connection: close\r\n"
                    + (extraHeaders != null ? extraHeaders : "")
                    + "\r\n";
            out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
        } catch (Throwable ignored) {}
    }

    private boolean isValidLoopbackSecret(String candidate) {
        if (candidate == null || candidate.isEmpty()) return false;
        return MessageDigest.isEqual(
                candidate.getBytes(StandardCharsets.UTF_8),
                mLoopbackSecret.getBytes(StandardCharsets.UTF_8)
        );
    }

    private void handleProxyClient(Socket client) {
        try {
            client.setSoTimeout(30000);
            InputStream in = client.getInputStream();
            OutputStream out = client.getOutputStream();

            byte[] reqHeaderBytes = readHttpHeaderBlock(in, 32768);
            if (reqHeaderBytes == null || reqHeaderBytes.length == 0) return;

            String headerText = new String(reqHeaderBytes, StandardCharsets.ISO_8859_1);
            String[] lines = headerText.split("\r\n");
            if (lines.length == 0) return;

            String requestLine = lines[0];
            String[] reqParts = requestLine.split(" ");
            if (reqParts.length != 3) {
                sendSimpleResponse(out, 400, "Bad Request", null);
                return;
            }
            String method = reqParts[0].toUpperCase(Locale.US);
            String target = normalizeVncDoubleSlashTarget(reqParts[1]);
            if (!target.equals(reqParts[1])) {
                requestLine = reqParts[0] + " " + target + " " + reqParts[2];
            }
            if (!"GET".equals(method) && !"HEAD".equals(method)) {
                sendSimpleResponse(out, 405, "Method Not Allowed", null);
                return;
            }
            if (!target.startsWith("/") || target.startsWith("//") || target.indexOf('\r') >= 0 || target.indexOf('\n') >= 0) {
                sendSimpleResponse(out, 403, "Forbidden", null);
                return;
            }

            if (target.startsWith("/__gb_auth/")) {
                if (!"GET".equals(method)) {
                    sendSimpleResponse(out, 405, "Method Not Allowed", null);
                    return;
                }
                int qIdx = target.indexOf('?');
                String authPath = qIdx >= 0 ? target.substring(0, qIdx) : target;
                String candidateSecret = authPath.substring("/__gb_auth/".length());
                if (!isValidLoopbackSecret(candidateSecret)) {
                    sendSimpleResponse(out, 403, "Forbidden", null);
                    return;
                }
                String nextTarget = "/";
                if (qIdx >= 0) {
                    String qs = target.substring(qIdx + 1);
                    for (String param : qs.split("&")) {
                        int eq = param.indexOf('=');
                        if (eq > 0 && "next".equals(param.substring(0, eq))) {
                            nextTarget = URLDecoder.decode(param.substring(eq + 1), "UTF-8");
                            break;
                        }
                    }
                }
                int nextQ = nextTarget.indexOf('?');
                String nextPath = nextQ >= 0 ? nextTarget.substring(0, nextQ) : nextTarget;
                if (!nextTarget.startsWith("/") || nextTarget.startsWith("//")
                        || nextTarget.indexOf('\r') >= 0 || nextTarget.indexOf('\n') >= 0
                        || !isAllowedVncPath(nextPath, false)) {
                    sendSimpleResponse(out, 403, "Forbidden", null);
                    return;
                }
                String headers = "Set-Cookie: gb_vnc_gate=" + mLoopbackSecret + "; Path=/; HttpOnly; SameSite=Lax\r\n"
                        + "Location: " + nextTarget + "\r\n";
                sendSimpleResponse(out, 302, "Found", headers);
                return;
            }

            boolean isUpgrade = false;
            boolean hasGateCookie = false;
            StringBuilder forwardedCookie = new StringBuilder();
            StringBuilder otherHeaders = new StringBuilder();

            for (int i = 1; i < lines.length; i++) {
                String line = lines[i];
                if (line.isEmpty()) continue;
                String lower = line.toLowerCase(Locale.US);
                if (lower.startsWith("host:")) continue;
                if (lower.startsWith("origin:")) continue;
                if (lower.startsWith("authorization:")) continue;
                if (lower.startsWith("cookie:")) {
                    String rawCookie = line.substring("cookie:".length()).trim();
                    for (String pair : rawCookie.split(";")) {
                        String trimmed = pair.trim();
                        if (trimmed.isEmpty()) continue;
                        if (trimmed.startsWith("gb_vnc_gate=")) {
                            String val = trimmed.substring("gb_vnc_gate=".length());
                            if (isValidLoopbackSecret(val)) {
                                hasGateCookie = true;
                            }
                        } else {
                            if (forwardedCookie.length() > 0) forwardedCookie.append("; ");
                            forwardedCookie.append(trimmed);
                        }
                    }
                    continue;
                }
                if (lower.startsWith("connection:")) {
                    if (lower.contains("upgrade")) isUpgrade = true;
                    else continue;
                }
                if (lower.startsWith("upgrade:")) isUpgrade = true;
                otherHeaders.append(line).append("\r\n");
            }

            if (!hasGateCookie) {
                sendSimpleResponse(out, 403, "Forbidden", null);
                return;
            }
            if (isUpgrade && !"GET".equals(method)) {
                sendSimpleResponse(out, 405, "Method Not Allowed", null);
                return;
            }
            int qIdx = target.indexOf('?');
            String rawPath = qIdx >= 0 ? target.substring(0, qIdx) : target;
            if (!isAllowedVncPath(rawPath, isUpgrade)) {
                sendSimpleResponse(out, 403, "Forbidden", null);
                return;
            }

            String server = HostApiClient.resolveServer(this);
            String token = Storage.getToken(this);
            if (server == null || server.isEmpty() || token == null || token.isEmpty()) {
                sendSimpleResponse(out, 503, "Service Unavailable", null);
                return;
            }

            boolean isHtmlGet = !isUpgrade && "GET".equals(method)
                    && rawPath.toLowerCase(Locale.US).endsWith(".html");
            boolean isAssetGet = !isUpgrade && "GET".equals(method) && VncAssetCache.isAssetPath(rawPath);
            if (isHtmlGet) VNC_ASSETS.onPageLoad(System.currentTimeMillis());
            StringBuilder cleanedOtherHeaders = new StringBuilder();
            for (String hLine : otherHeaders.toString().split("\r\n")) {
                if (hLine.isEmpty()) continue;
                if (isHtmlGet && hLine.toLowerCase(Locale.US).startsWith("accept-encoding:")) continue;
                if ((isHtmlGet || isAssetGet) && hLine.toLowerCase(Locale.US).startsWith("if-none-match:")) continue;
                if ((isHtmlGet || isAssetGet) && hLine.toLowerCase(Locale.US).startsWith("if-modified-since:")) continue;
                if (isAssetGet && hLine.toLowerCase(Locale.US).startsWith("range:")) continue;
                cleanedOtherHeaders.append(hLine).append("\r\n");
            }
            if (isHtmlGet) {
                cleanedOtherHeaders.append("Accept-Encoding: identity\r\n");
            }

            URI targetUri = URI.create(server);
            boolean tls = "https".equalsIgnoreCase(targetUri.getScheme());
            int port = targetUri.getPort() != -1 ? targetUri.getPort() : (tls ? 443 : 80);
            String hostHeader = targetUri.getHost() + ((tls && port == 443) || (!tls && port == 80) ? "" : ":" + port);
            String liveOrigin = targetUri.getScheme() + "://" + hostHeader;
            boolean useLiveOrigin = GatewayEndpointRouter.isLoopbackHost(targetUri.getHost())
                    || mVncOrigin == null || mVncOrigin.isEmpty()
                    || !mVncOrigin.equalsIgnoreCase(liveOrigin);
            String originHeader = useLiveOrigin ? liveOrigin : mVncOrigin;

            String slotCookiePrefix = "rokbot_vnc_" + (mVncSlot != null ? mVncSlot : "desktop") + "=";
            boolean hasTicketInCookie = forwardedCookie.toString().contains(slotCookiePrefix);
            boolean hasTicketInTarget = targetCarriesVncTicket(target);
            if (!hasTicketInCookie && !hasTicketInTarget && mVncTicket != null && !mVncTicket.isEmpty()) {
                if (forwardedCookie.length() > 0) forwardedCookie.append("; ");
                forwardedCookie.append(slotCookiePrefix).append(mVncTicket);
                hasTicketInCookie = true;
            }
            boolean hasTicketAuth = hasTicketInTarget || hasTicketInCookie;

            StringBuilder rebuilt = new StringBuilder();
            rebuilt.append(requestLine).append("\r\n");
            rebuilt.append(cleanedOtherHeaders);
            if (forwardedCookie.length() > 0) {
                rebuilt.append("Cookie: ").append(forwardedCookie).append("\r\n");
            }
            rebuilt.append("Host: ").append(hostHeader).append("\r\n");
            rebuilt.append("Origin: ").append(originHeader).append("\r\n");
            // Never send Authorization: Bearer when ticket/cookie auth is present: Legacy Host skips
            // ticket validation when Authorization is set, wiping display token & botId.
            if (!hasTicketAuth) {
                rebuilt.append("Authorization: Bearer ").append(token).append("\r\n");
            }
            if (!isUpgrade) {
                rebuilt.append("Connection: close\r\n");
            } else {
                client.setSoTimeout(0);
            }
            rebuilt.append("\r\n");

            byte[] upstreamRequest = rebuilt.toString().getBytes(StandardCharsets.ISO_8859_1);
            if (isAssetGet) {
                VncAssetCache.Response asset;
                try {
                    asset = VNC_ASSETS.get(server + "|" + target,
                            () -> fetchVncAsset(targetUri.getHost(), port, tls, upstreamRequest));
                } catch (Throwable fetchErr) {
                    if (Storage.isTailcatEnabled(this)) {
                        try { TailcatManager.get().onRequestFailure(this); } catch (Throwable ignored) {}
                    }
                    sendSimpleResponse(out, 502, "Bad Gateway", null);
                    return;
                }
                out.write(asset.head);
                out.write(asset.body);
                out.flush();
                return;
            }

            if (isUpgrade) {
                ExecutorService wsExec = mWsPumpExecutor;
                if (wsExec == null || wsExec.isShutdown()) {
                    sendSimpleResponse(out, 503, "Service Unavailable", null);
                    return;
                }
            }

            Socket upstream;
            try {
                upstream = openUpstream(targetUri.getHost(), port, tls, 15000);
                if (!trackProxySocket(mActiveSockets, upstream, mProxyRunning)) {
                    sendSimpleResponse(out, 503, "Service Unavailable", null);
                    return;
                }
            } catch (Throwable connectErr) {
                if (Storage.isTailcatEnabled(this)) {
                    try { TailcatManager.get().onRequestFailure(this); } catch (Throwable ignored) {}
                }
                sendSimpleResponse(out, 502, "Bad Gateway", null);
                return;
            }
            boolean sentResponseHeaders = false;
            try {
                upstream.setSoTimeout(isUpgrade ? 0 : 15000);
                OutputStream upOut = upstream.getOutputStream();
                InputStream upIn = upstream.getInputStream();
                upOut.write(upstreamRequest);
                upOut.flush();

                byte[] upHeaders = readHttpHeaderBlock(upIn, 65536);
                if (upHeaders != null && upHeaders.length > 0) {
                    String upHeaderStr = new String(upHeaders, StandardCharsets.ISO_8859_1);
                    if (isHtmlGet && upHeaderStr.startsWith("HTTP/1.") && upHeaderStr.contains(" 200")) {
                        boolean isChunked = upHeaderStr.toLowerCase(Locale.US).contains("transfer-encoding: chunked");
                        byte[] rawBody = isChunked ? readChunkedBody(upIn) : readAllBytes(upIn);
                        String bodyStr = new String(rawBody, StandardCharsets.UTF_8);
                        bodyStr = injectVncHtmlPatches(bodyStr, loadVncBridgeAsset());
                        byte[] finalBytes = bodyStr.getBytes(StandardCharsets.UTF_8);
                        String htmlHeaders = rewriteResponseHeadersForBody(upHeaderStr, finalBytes.length);
                        out.write(htmlHeaders.getBytes(StandardCharsets.ISO_8859_1));
                        out.write(finalBytes);
                        out.flush();
                        sentResponseHeaders = true;
                        return;
                    }
                    String rewrittenUp = rewriteResponseHeaders(upHeaderStr);
                    byte[] rewrittenBytes = rewrittenUp.getBytes(StandardCharsets.ISO_8859_1);
                    if (isUpgrade && upHeaderStr.startsWith("HTTP/1.") && upHeaderStr.contains(" 101")) {
                        sentResponseHeaders = true;
                        relayUpgradedWebSocket(mWsPumpExecutor, rewrittenBytes, in, out, upIn, upOut);
                        return;
                    }
                    out.write(rewrittenBytes);
                    out.flush();
                    sentResponseHeaders = true;
                } else if (isUpgrade) {
                    sendSimpleResponse(out, 502, "Bad Gateway", null);
                    return;
                }

                pipe(upIn, out);
            } catch (Throwable upstreamErr) {
                if (Storage.isTailcatEnabled(this)) {
                    try { TailcatManager.get().onRequestFailure(this); } catch (Throwable ignored) {}
                }
                if (!sentResponseHeaders) {
                    sendSimpleResponse(out, 502, "Bad Gateway", null);
                }
            } finally {
                untrackAndCloseSocket(mActiveSockets, upstream);
            }
        } catch (Throwable ignored) {} finally {
            untrackAndCloseSocket(mActiveSockets, client);
        }
    }

    public static boolean relayUpgradedWebSocket(
            ExecutorService wsPumpExecutor,
            byte[] rewrittenHeaders,
            InputStream clientIn,
            OutputStream clientOut,
            InputStream upstreamIn,
            OutputStream upstreamOut
    ) throws IOException {
        if (wsPumpExecutor == null || wsPumpExecutor.isShutdown()) {
            sendSimpleResponse(clientOut, 503, "Service Unavailable", null);
            return false;
        }
        CountDownLatch pumpStartGate = new CountDownLatch(1);
        AtomicBoolean pumpCancelled = new AtomicBoolean(false);
        Future<?> upPump;
        try {
            upPump = wsPumpExecutor.submit(() -> {
                try {
                    pumpStartGate.await();
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return;
                }
                if (!pumpCancelled.get()) {
                    pipe(clientIn, upstreamOut);
                }
            });
        } catch (RejectedExecutionException rejected) {
            sendSimpleResponse(clientOut, 503, "Service Unavailable", null);
            return false;
        }
        try {
            clientOut.write(rewrittenHeaders);
            clientOut.flush();
            pumpStartGate.countDown();
            pipe(upstreamIn, clientOut);
            return true;
        } finally {
            pumpCancelled.set(true);
            upPump.cancel(true);
            pumpStartGate.countDown();
        }
    }

    private static Socket openUpstream(String host, int port, boolean tls, int timeoutMs) throws Exception {
        Socket rawSock = new Socket();
        try {
            rawSock.connect(new java.net.InetSocketAddress(host, port), timeoutMs);
            if (!tls) return rawSock;
            rawSock.setSoTimeout(timeoutMs);
            SSLSocket ssl = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault())
                    .createSocket(rawSock, host, port, true);
            SSLParameters params = ssl.getSSLParameters();
            params.setEndpointIdentificationAlgorithm("HTTPS");
            ssl.setSSLParameters(params);
            ssl.startHandshake();
            return ssl;
        } catch (Throwable t) {
            try { rawSock.close(); } catch (Throwable ignored) {}
            throw t;
        }
    }

    /** One file over its own connection; a tunnel stream that stalls gets a second try on a new one. */
    private static VncAssetCache.Response fetchVncAsset(String host, int port, boolean tls, byte[] request) throws Exception {
        try {
            return fetchVncAssetOnce(host, port, tls, request);
        } catch (java.io.IOException stalled) {
            return fetchVncAssetOnce(host, port, tls, request);
        }
    }

    private static VncAssetCache.Response fetchVncAssetOnce(String host, int port, boolean tls, byte[] request) throws Exception {
        try (Socket upstream = openUpstream(host, port, tls, 5000)) {
            upstream.setSoTimeout(5000);
            upstream.getOutputStream().write(request);
            upstream.getOutputStream().flush();
            return VncAssetCache.read(upstream.getInputStream());
        }
    }

    public static byte[] readHttpHeaderBlock(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int state = 0;
        int lineLen = 0;
        boolean eof = false;
        while (buf.size() < maxBytes) {
            int b = in.read();
            if (b == -1) {
                eof = true;
                break;
            }
            buf.write(b);
            if (b == '\n') {
                lineLen = 0;
            } else if (b != '\r') {
                lineLen++;
                if (lineLen > MAX_VNC_HEADER_LINE_BYTES) {
                    throw new IOException("HTTP header line too long");
                }
            }
            if ((state == 0 && b == '\r') || (state == 2 && b == '\r')) {
                state++;
            } else if ((state == 1 && b == '\n') || (state == 3 && b == '\n')) {
                state++;
                if (state == 4) break;
            } else {
                state = (b == '\r') ? 1 : 0;
            }
        }
        if (!eof && state != 4) {
            throw new IOException("HTTP header block exceeds max size");
        }
        return buf.toByteArray();
    }

    private static String rewriteResponseHeaders(String rawHeaderBlock) {
        String trimmed = rawHeaderBlock.endsWith("\r\n\r\n")
                ? rawHeaderBlock.substring(0, rawHeaderBlock.length() - 4)
                : rawHeaderBlock;
        String[] respLines = trimmed.split("\r\n");
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < respLines.length; i++) {
            String line = respLines[i];
            if (line.regionMatches(true, 0, "set-cookie:", 0, "set-cookie:".length())) {
                line = SECURE_ATTR_PATTERN.matcher(line).replaceAll("");
                line = DOMAIN_ATTR_PATTERN.matcher(line).replaceAll("");
            }
            out.append(line).append("\r\n");
        }
        out.append("\r\n");
        return out.toString();
    }

    private String loadVncBridgeAsset() {
        String cached = mCachedBridgeAsset;
        if (cached != null) return cached;
        try (InputStream is = getAssets().open("vnc_embed_bridge.html")) {
            byte[] bytes = readAllBytes(is);
            String s = new String(bytes, StandardCharsets.UTF_8);
            mCachedBridgeAsset = s;
            return s;
        } catch (Throwable ignored) {
            return "";
        }
    }

    public static byte[] readAllBytes(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while ((n = in.read(buf)) != -1) {
            if (n == 0) continue;
            if (total + n > MAX_VNC_BODY_BYTES) {
                throw new IOException("Response body exceeds max size");
            }
            out.write(buf, 0, n);
            total += n;
        }
        return out.toByteArray();
    }

    public static byte[] readChunkedBody(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int totalRead = 0;
        while (true) {
            StringBuilder lineBuf = new StringBuilder();
            while (true) {
                int c = in.read();
                if (c == -1) throw new EOFException("Chunked body ended early");
                if (c == '\n') break;
                if (c != '\r') {
                    if (lineBuf.length() >= MAX_VNC_CHUNK_HEADER_LINE_BYTES) {
                        throw new IOException("Chunk header line too long");
                    }
                    lineBuf.append((char) c);
                }
            }
            String line = lineBuf.toString().trim();
            int semi = line.indexOf(';');
            if (semi >= 0) line = line.substring(0, semi).trim();
            if (line.isEmpty() || line.startsWith("+") || line.startsWith("-")) {
                throw new IOException("Invalid chunk size: " + line);
            }
            long parsedSize;
            try {
                parsedSize = Long.parseLong(line, 16);
            } catch (NumberFormatException nfe) {
                throw new IOException("Invalid chunk size: " + line, nfe);
            }
            if (parsedSize < 0 || parsedSize > MAX_VNC_CHUNK_BYTES) {
                throw new IOException("Chunk size out of bounds: " + parsedSize);
            }
            int size = (int) parsedSize;
            if (size == 0) break;
            if (totalRead + size > MAX_VNC_BODY_BYTES) {
                throw new IOException("Chunked body exceeds max size");
            }
            int remaining = size;
            while (remaining > 0) {
                int r = in.read(buf, 0, Math.min(buf.length, remaining));
                if (r == -1) throw new EOFException("Chunked body ended early");
                if (r > 0) {
                    out.write(buf, 0, r);
                    remaining -= r;
                    totalRead += r;
                }
            }
            int cr = in.read();
            if (cr == -1) throw new EOFException("Chunked body ended early");
            if (cr == '\r') {
                int lf = in.read();
                if (lf == -1) throw new EOFException("Chunked body ended early");
                if (lf != '\n') throw new IOException("Malformed chunk terminator");
            } else if (cr != '\n') {
                throw new IOException("Malformed chunk terminator");
            }
        }
        return out.toByteArray();
    }

    private static String rewriteResponseHeadersForBody(String rawHeaderBlock, int contentLength) {
        String trimmed = rawHeaderBlock.endsWith("\r\n\r\n")
                ? rawHeaderBlock.substring(0, rawHeaderBlock.length() - 4)
                : rawHeaderBlock;
        String[] respLines = trimmed.split("\r\n");
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < respLines.length; i++) {
            String line = respLines[i];
            if (i > 0) {
                String lower = line.toLowerCase(Locale.US);
                if (lower.startsWith("content-length:")
                        || lower.startsWith("transfer-encoding:")
                        || lower.startsWith("content-encoding:")
                        || lower.startsWith("etag:")) {
                    continue;
                }
                if (lower.startsWith("set-cookie:")) {
                    line = SECURE_ATTR_PATTERN.matcher(line).replaceAll("");
                    line = DOMAIN_ATTR_PATTERN.matcher(line).replaceAll("");
                }
            }
            out.append(line).append("\r\n");
        }
        out.append("Content-Length: ").append(contentLength).append("\r\n");
        out.append("\r\n");
        return out.toString();
    }

    private static void pipe(InputStream src, OutputStream dst) {
        byte[] buf = new byte[8192];
        try {
            int n;
            while ((n = src.read(buf)) != -1) {
                dst.write(buf, 0, n);
                dst.flush();
            }
        } catch (Throwable ignored) {}
    }

    /** Crisp 24x24 viewport monochrome vector icon matching Lucide / Sand icons across Web, Desktop & Android. */
    private static final class VectorIconDrawable extends Drawable {
        private final String mName;
        private final Paint mStrokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mFillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path mPath = new Path();
        private final RectF mRectF = new RectF();

        VectorIconDrawable(String name, int color, float strokeWidthPx) {
            mName = name != null ? name : "";
            mStrokePaint.setStyle(Paint.Style.STROKE);
            mStrokePaint.setStrokeCap(Paint.Cap.ROUND);
            mStrokePaint.setStrokeJoin(Paint.Join.ROUND);
            mStrokePaint.setColor(color);
            mStrokePaint.setStrokeWidth(Math.max(2f, strokeWidthPx));
            mFillPaint.setStyle(Paint.Style.FILL);
            mFillPaint.setColor(color);
        }

        void setColor(int color) {
            mStrokePaint.setColor(color);
            mFillPaint.setColor(color);
            invalidateSelf();
        }

        @Override
        public void draw(Canvas canvas) {
            Rect b = getBounds();
            int w = b.width();
            int h = b.height();
            if (w <= 0 || h <= 0) return;
            float size = Math.min(w, h);
            float scale = size / 24f;
            float dx = b.left + (w - size) * 0.5f;
            float dy = b.top + (h - size) * 0.5f;
            float baseStroke = mStrokePaint.getStrokeWidth();
            mStrokePaint.setStrokeWidth(1.85f);

            canvas.save();
            canvas.translate(dx, dy);
            canvas.scale(scale, scale);
            mPath.reset();

            switch (mName) {
                case "chevron_left":
                    mPath.moveTo(15f, 18f);
                    mPath.lineTo(9f, 12f);
                    mPath.lineTo(15f, 6f);
                    canvas.drawPath(mPath, mStrokePaint);
                    break;
                case "rotate":
                    mPath.moveTo(15f, 3f);
                    mPath.lineTo(21f, 3f);
                    mPath.lineTo(21f, 9f);
                    mPath.moveTo(21f, 3f);
                    mPath.lineTo(14f, 10f);
                    mPath.moveTo(9f, 21f);
                    mPath.lineTo(3f, 21f);
                    mPath.lineTo(3f, 15f);
                    mPath.moveTo(3f, 21f);
                    mPath.lineTo(10f, 14f);
                    canvas.drawPath(mPath, mStrokePaint);
                    break;
                case "more_horizontal":
                    canvas.drawCircle(5.5f, 12f, 1.5f, mFillPaint);
                    canvas.drawCircle(12f, 12f, 1.5f, mFillPaint);
                    canvas.drawCircle(18.5f, 12f, 1.5f, mFillPaint);
                    break;
                case "help_circle":
                    canvas.drawCircle(12f, 12f, 9.2f, mStrokePaint);
                    mRectF.set(9.1f, 7.2f, 14.9f, 12.6f);
                    mPath.arcTo(mRectF, 200f, 195f, true);
                    mPath.lineTo(12f, 13.8f);
                    canvas.drawPath(mPath, mStrokePaint);
                    canvas.drawCircle(12f, 17f, 1.0f, mFillPaint);
                    break;
                case "eye":
                    mPath.moveTo(2.2f, 12f);
                    mPath.cubicTo(4.8f, 7.2f, 8.2f, 5.5f, 12f, 5.5f);
                    mPath.cubicTo(15.8f, 5.5f, 19.2f, 7.2f, 21.8f, 12f);
                    mPath.cubicTo(19.2f, 16.8f, 15.8f, 18.5f, 12f, 18.5f);
                    mPath.cubicTo(8.2f, 18.5f, 4.8f, 16.8f, 2.2f, 12f);
                    mPath.close();
                    canvas.drawPath(mPath, mStrokePaint);
                    canvas.drawCircle(12f, 12f, 2.75f, mStrokePaint);
                    break;
                case "mouse_pointer":
                    mPath.moveTo(4.5f, 4.5f);
                    mPath.lineTo(10.8f, 19.8f);
                    mPath.lineTo(13.3f, 13.3f);
                    mPath.lineTo(19.8f, 10.8f);
                    mPath.close();
                    canvas.drawPath(mPath, mStrokePaint);
                    break;
                case "clipboard":
                    mRectF.set(5.5f, 4.5f, 18.5f, 20.5f);
                    canvas.drawRoundRect(mRectF, 2.2f, 2.2f, mStrokePaint);
                    mRectF.set(9f, 2.5f, 15f, 5.8f);
                    canvas.drawRoundRect(mRectF, 1.1f, 1.1f, mStrokePaint);
                    canvas.drawLine(9f, 10.5f, 15f, 10.5f, mStrokePaint);
                    canvas.drawLine(9f, 14.5f, 13.5f, 14.5f, mStrokePaint);
                    break;
                case "keyboard":
                    mRectF.set(2.5f, 5.5f, 21.5f, 18.5f);
                    canvas.drawRoundRect(mRectF, 2.5f, 2.5f, mStrokePaint);
                    canvas.drawLine(6.5f, 9.5f, 7.5f, 9.5f, mStrokePaint);
                    canvas.drawLine(10.5f, 9.5f, 11.5f, 9.5f, mStrokePaint);
                    canvas.drawLine(14.5f, 9.5f, 15.5f, 9.5f, mStrokePaint);
                    canvas.drawLine(17.5f, 9.5f, 18f, 9.5f, mStrokePaint);
                    canvas.drawLine(7.5f, 12.5f, 8.5f, 12.5f, mStrokePaint);
                    canvas.drawLine(11.5f, 12.5f, 12.5f, 12.5f, mStrokePaint);
                    canvas.drawLine(15.5f, 12.5f, 16.5f, 12.5f, mStrokePaint);
                    canvas.drawLine(7.5f, 15.5f, 16.5f, 15.5f, mStrokePaint);
                    break;
                case "close":
                    canvas.drawLine(6.5f, 6.5f, 17.5f, 17.5f, mStrokePaint);
                    canvas.drawLine(17.5f, 6.5f, 6.5f, 17.5f, mStrokePaint);
                    break;
                case "touchpad":
                    mRectF.set(2.5f, 4.5f, 21.5f, 19.5f);
                    canvas.drawRoundRect(mRectF, 2.5f, 2.5f, mStrokePaint);
                    canvas.drawLine(2.5f, 14.5f, 21.5f, 14.5f, mStrokePaint);
                    canvas.drawLine(12f, 14.5f, 12f, 19.5f, mStrokePaint);
                    break;
                case "rotate_ccw":
                    mRectF.set(4.5f, 4.5f, 19.5f, 19.5f);
                    mPath.arcTo(mRectF, -145f, 285f, true);
                    canvas.drawPath(mPath, mStrokePaint);
                    mPath.reset();
                    mPath.moveTo(4f, 4.5f);
                    mPath.lineTo(4.5f, 9.5f);
                    mPath.lineTo(9.5f, 9f);
                    canvas.drawPath(mPath, mStrokePaint);
                    break;
                case "arrows_up_down":
                    canvas.drawLine(8f, 4.5f, 8f, 19.5f, mStrokePaint);
                    mPath.moveTo(5f, 7.5f);
                    mPath.lineTo(8f, 4.5f);
                    mPath.lineTo(11f, 7.5f);
                    canvas.drawPath(mPath, mStrokePaint);
                    mPath.reset();
                    canvas.drawLine(16f, 4.5f, 16f, 19.5f, mStrokePaint);
                    mPath.moveTo(13f, 16.5f);
                    mPath.lineTo(16f, 19.5f);
                    mPath.lineTo(19f, 16.5f);
                    canvas.drawPath(mPath, mStrokePaint);
                    break;
                case "right_click":
                    mRectF.set(6f, 3f, 18f, 21f);
                    canvas.drawRoundRect(mRectF, 6f, 6f, mStrokePaint);
                    canvas.drawLine(12f, 3f, 12f, 11f, mStrokePaint);
                    canvas.drawLine(6f, 11f, 18f, 11f, mStrokePaint);
                    break;
                case "zoom_in":
                    canvas.drawCircle(10.5f, 10.5f, 6.5f, mStrokePaint);
                    canvas.drawLine(15.2f, 15.2f, 20.2f, 20.2f, mStrokePaint);
                    canvas.drawLine(10.5f, 7.8f, 10.5f, 13.2f, mStrokePaint);
                    canvas.drawLine(7.8f, 10.5f, 13.2f, 10.5f, mStrokePaint);
                    break;
                case "corner_down_left":
                    mPath.moveTo(9f, 10f);
                    mPath.lineTo(4.5f, 14.5f);
                    mPath.lineTo(9f, 19f);
                    mPath.moveTo(19.5f, 5f);
                    mPath.lineTo(19.5f, 11.5f);
                    mPath.quadTo(19.5f, 14.5f, 16f, 14.5f);
                    mPath.lineTo(4.5f, 14.5f);
                    canvas.drawPath(mPath, mStrokePaint);
                    break;
                default:
                    canvas.drawCircle(12f, 12f, 6f, mStrokePaint);
                    break;
            }
            canvas.restore();
            mStrokePaint.setStrokeWidth(baseStroke);
        }

        @Override
        public void setAlpha(int alpha) {
            mStrokePaint.setAlpha(alpha);
            mFillPaint.setAlpha(alpha);
        }

        @Override
        public void setColorFilter(ColorFilter colorFilter) {
            mStrokePaint.setColorFilter(colorFilter);
            mFillPaint.setColorFilter(colorFilter);
        }

        @Override
        @SuppressWarnings("deprecation")
        public int getOpacity() {
            return PixelFormat.TRANSLUCENT;
        }
    }
}
