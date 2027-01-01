package dev.rokbot.nativeapp;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.app.Activity;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.animation.AccelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import dev.rokbot.app.CoilImageAuthPolicy;
import dev.rokbot.app.RokBotApp;
import dev.rokbot.app.ui.plugins.WebViewDownloadHelper;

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
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Collection;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * In-app Coding Workbench viewer backed by a local authenticated loopback HTTP/SSE proxy
 * so the Host's `/plugin-ui/coding-agents/` SPA loads cleanly over LAN, HTTPS, or Tailcat
 * without dropping to an unauthenticated external browser.
 */
public class PluginWorkbenchActivity extends Activity {
    public static final String EXTRA_PLUGIN_ID = "pluginId";
    public static final String EXTRA_SESSION_ID = "sessionId";
    public static final String EXTRA_MACHINE_ID = "machineId";
    public static final String EXTRA_TITLE = "title";

    private static final int MAX_POST_BODY_BYTES = 2 * 1024 * 1024;
    private static final long MAX_DOWNLOAD_BYTES = 512L * 1024L * 1024L;
    private static final int MAX_DOWNLOAD_REDIRECTS = 5;
    private static final int REQ_FILE_CHOOSER = 4109;
    private static final Pattern SECURE_ATTR_PATTERN = Pattern.compile(";\\s*secure\\b", Pattern.CASE_INSENSITIVE);

    private final Handler mMain = new Handler(Looper.getMainLooper());
    private final String mLoopbackSecret = generateLoopbackSecret();

    private UiChrome.Palette p;
    private boolean mDrawerMode = false;
    private boolean mDismissing = false;
    private int mDrawerBaseHeight = 0;
    private ValueCallback<Uri[]> mFilePathCallback;
    private String mPluginId = PluginModel.CODING_AGENTS_ID;
    private String mSessionId = "";
    private String mMachineId = "";
    private FrameLayout mWindowRoot;
    private View mScrim;
    private LinearLayout mSheetContainer;
    private LinearLayout mDragHandleWrap;
    private View mBackBtn;
    private View mCloseBtn;
    private TextView mTitleView;
    private TextView mExpandBtn;
    private TextView mPluginsBtn;
    private View mRefreshButton;
    private TextView mMessageView;
    private WebView mWebView;

    private ServerSocket mProxySocket;
    private int mProxyPort = -1;
    private volatile boolean mProxyRunning = false;
    private ExecutorService mProxyAcceptExecutor;
    private ExecutorService mProxyExecutor;
    private final Set<Socket> mActiveSockets = ConcurrentHashMap.newKeySet();
    private volatile boolean mDestroyed = false;
    private volatile boolean mMainFrameFailed = false;

    protected boolean startInDrawerMode() {
        return false;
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
        mDrawerMode = startInDrawerMode();
        if (mDrawerMode) {
            prepareDrawerWindow();
        } else {
            UiChrome.applyThemeBeforeCreate(this);
            UiChrome.prepareWindow(this);
        }
        super.onCreate(savedInstanceState);
        if (mDrawerMode) {
            overridePendingTransition(0, 0);
        }
        p = UiChrome.palette(this);
        readExtras(getIntent());
        buildUi(getIntent().getStringExtra(EXTRA_TITLE));
        startLoopbackProxy();
        loadWorkbench();
    }

    private void prepareDrawerWindow() {
        try {
            Window w = getWindow();
            if (w != null) {
                w.requestFeature(Window.FEATURE_NO_TITLE);
                w.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
                w.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
                w.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
                w.setStatusBarColor(Color.TRANSPARENT);
                w.setNavigationBarColor(Color.TRANSPARENT);
                if (Build.VERSION.SDK_INT >= 30) {
                    w.setDecorFitsSystemWindows(false);
                }
                if (Build.VERSION.SDK_INT >= 29) {
                    w.setNavigationBarContrastEnforced(false);
                }
            }
            if (getActionBar() != null) {
                getActionBar().hide();
            }
        } catch (Throwable ignored) {}
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String prevPlugin = mPluginId;
        String prevSession = mSessionId;
        String prevMachine = mMachineId;
        readExtras(intent);
        String customTitle = intent != null ? intent.getStringExtra(EXTRA_TITLE) : null;
        if (customTitle != null && !customTitle.trim().isEmpty()) {
            mTitleView.setText(customTitle.trim());
        }
        if (!prevPlugin.equals(mPluginId) || !prevSession.equals(mSessionId) || !prevMachine.equals(mMachineId)) {
            loadWorkbench();
        }
    }

    @Override
    public void onBackPressed() {
        if (mWebView != null && mWebView.canGoBack()) {
            mWebView.goBack();
            return;
        }
        if (mDrawerMode) {
            dismissDrawerAnimated();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE_CHOOSER) {
            ValueCallback<Uri[]> cb = mFilePathCallback;
            mFilePathCallback = null;
            if (cb != null) {
                Uri[] results = null;
                if (resultCode == RESULT_OK && data != null) {
                    ClipData clip = data.getClipData();
                    if (clip != null && clip.getItemCount() > 0) {
                        results = new Uri[clip.getItemCount()];
                        for (int i = 0; i < clip.getItemCount(); i++) {
                            results[i] = clip.getItemAt(i).getUri();
                        }
                    } else if (data.getData() != null) {
                        results = new Uri[]{data.getData()};
                    }
                }
                try { cb.onReceiveValue(results); } catch (Throwable ignored) {}
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    protected void onDestroy() {
        mDestroyed = true;
        if (mFilePathCallback != null) {
            try { mFilePathCallback.onReceiveValue(null); } catch (Throwable ignored) {}
            mFilePathCallback = null;
        }
        stopLoopbackProxy();
        if (mWebView != null) {
            try { mWebView.destroy(); } catch (Throwable ignored) {}
        }
        super.onDestroy();
    }

    private String t(String zh, String en) {
        return Localize.t(this, zh, en);
    }

    private void readExtras(Intent intent) {
        String rawPlugin = intent != null ? intent.getStringExtra(EXTRA_PLUGIN_ID) : null;
        String normPlugin = PluginModel.normalizePluginId(rawPlugin);
        mPluginId = normPlugin.isEmpty() ? PluginModel.CODING_AGENTS_ID : normPlugin;
        mSessionId = PluginModel.sanitizeSessionId(intent != null ? intent.getStringExtra(EXTRA_SESSION_ID) : "");
        mMachineId = PluginModel.sanitizeMachineId(intent != null ? intent.getStringExtra(EXTRA_MACHINE_ID) : "");
    }

    private void buildUi(String initialTitle) {
        mWindowRoot = new FrameLayout(this);
        mWindowRoot.setBackgroundColor(mDrawerMode ? Color.TRANSPARENT : p.bgPaper);

        mScrim = new View(this);
        mScrim.setBackgroundColor(p.dark ? 0x99000000 : 0x7A000000);
        mScrim.setContentDescription("workbench_drawer_scrim");
        mScrim.setVisibility(mDrawerMode ? View.VISIBLE : View.GONE);
        mScrim.setOnClickListener(v -> dismissDrawerAnimated());
        mWindowRoot.addView(mScrim, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        mSheetContainer = new LinearLayout(this);
        mSheetContainer.setOrientation(LinearLayout.VERTICAL);
        mSheetContainer.setContentDescription("plugin_workbench_sheet");

        // Drag handle visible in floating drawer mode (swipe down to close, swipe up to expand)
        mDragHandleWrap = new LinearLayout(this);
        mDragHandleWrap.setOrientation(LinearLayout.VERTICAL);
        mDragHandleWrap.setGravity(Gravity.CENTER_HORIZONTAL);
        mDragHandleWrap.setPadding(0, UiChrome.dp(this, 8), 0, UiChrome.dp(this, 4));
        mDragHandleWrap.setBackgroundColor(p.bgHeader);
        mDragHandleWrap.setContentDescription("workbench_drawer_handle");
        mDragHandleWrap.setVisibility(mDrawerMode ? View.VISIBLE : View.GONE);
        View handlePill = new View(this);
        handlePill.setBackground(UiChrome.roundRect(
                p.dark ? 0x55FFFFFF : 0x33000000, UiChrome.dp(this, 999), 0, 0));
        mDragHandleWrap.addView(handlePill, new LinearLayout.LayoutParams(
                UiChrome.dp(this, 38), UiChrome.dp(this, 4)));
        attachHandleDragListener(mDragHandleWrap);
        mSheetContainer.addView(mDragHandleWrap);

        // Compact native chrome header
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setClickable(true);
        bar.setPadding(UiChrome.dp(this, 6), UiChrome.dp(this, 6), UiChrome.dp(this, 8), UiChrome.dp(this, 6));
        bar.setBackgroundColor(p.bgHeader);

        mBackBtn = CanvasUi.button(this, p, "back", null, 3, v -> finish());
        mBackBtn.setContentDescription(t("返回聊天", "Back"));
        mBackBtn.setVisibility(mDrawerMode ? View.GONE : View.VISIBLE);
        bar.addView(mBackBtn);

        mCloseBtn = CanvasUi.button(this, p, "close", null, 3, v -> dismissDrawerAnimated());
        mCloseBtn.setContentDescription("close_workbench_drawer");
        mCloseBtn.setVisibility(mDrawerMode ? View.VISIBLE : View.GONE);
        bar.addView(mCloseBtn);

        LinearLayout titleWrap = new LinearLayout(this);
        titleWrap.setOrientation(LinearLayout.HORIZONTAL);
        titleWrap.setGravity(Gravity.CENTER_VERTICAL);
        titleWrap.setPadding(UiChrome.dp(this, 6), 0, UiChrome.dp(this, 6), 0);

        mTitleView = new TextView(this);
        String resolvedTitle = (initialTitle != null && !initialTitle.trim().isEmpty())
                ? initialTitle.trim()
                : t("编码工作台", "Coding Workbench");
        mTitleView.setText(resolvedTitle);
        mTitleView.setTextColor(p.textPrimary);
        mTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        mTitleView.setTypeface(Typeface.DEFAULT_BOLD);
        mTitleView.setSingleLine(true);
        mTitleView.setEllipsize(TextUtils.TruncateAt.END);
        mTitleView.setContentDescription("plugin_workbench_title");
        titleWrap.addView(mTitleView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView expBadge = new TextView(this);
        expBadge.setText(t("实验", "Exp."));
        expBadge.setTextColor(p.warning);
        expBadge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        expBadge.setTypeface(Typeface.DEFAULT_BOLD);
        expBadge.setPadding(UiChrome.dp(this, 6), UiChrome.dp(this, 2), UiChrome.dp(this, 6), UiChrome.dp(this, 2));
        expBadge.setBackground(UiChrome.roundRect(
                p.dark ? 0x26FBBF24 : 0x1AD97706,
                UiChrome.dp(this, 999),
                p.dark ? 0x66FBBF24 : 0x44D97706,
                Math.max(1, UiChrome.dp(this, 0.8f))));
        LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        badgeLp.leftMargin = UiChrome.dp(this, 6);
        titleWrap.addView(expBadge, badgeLp);

        bar.addView(titleWrap, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        mExpandBtn = UiChrome.makePillButton(this, t("完整页面", "Full Page"), false, p, v -> expandToFullscreen());
        mExpandBtn.setContentDescription("expand_workbench_fullscreen");
        mExpandBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        mExpandBtn.setPadding(UiChrome.dp(this, 10), UiChrome.dp(this, 5), UiChrome.dp(this, 10), UiChrome.dp(this, 5));
        mExpandBtn.setVisibility(mDrawerMode ? View.VISIBLE : View.GONE);
        LinearLayout.LayoutParams elp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        elp.rightMargin = UiChrome.dp(this, 4);
        bar.addView(mExpandBtn, elp);

        mPluginsBtn = UiChrome.makePillButton(this, t("插件", "Plugins"), false, p, v -> {
            startActivity(new Intent(this, PluginsActivity.class));
        });
        mPluginsBtn.setContentDescription("open_plugins_from_workbench");
        mPluginsBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        mPluginsBtn.setPadding(UiChrome.dp(this, 11), UiChrome.dp(this, 5), UiChrome.dp(this, 11), UiChrome.dp(this, 5));
        mPluginsBtn.setVisibility(mDrawerMode ? View.GONE : View.VISIBLE);
        LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        plp.rightMargin = UiChrome.dp(this, 4);
        bar.addView(mPluginsBtn, plp);

        mRefreshButton = UiChrome.makeVectorIconButton(
                this, "refresh", "refresh_plugin_workbench_button", p, v -> loadWorkbench());
        bar.addView(mRefreshButton);

        TextView externalBtn = UiChrome.makePillButton(this, t("浏览器", "Browser"), false, p, v -> openInExternalBrowser());
        externalBtn.setContentDescription("open_workbench_external_button");
        externalBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        externalBtn.setPadding(UiChrome.dp(this, 10), UiChrome.dp(this, 5), UiChrome.dp(this, 10), UiChrome.dp(this, 5));
        LinearLayout.LayoutParams extLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        extLp.leftMargin = UiChrome.dp(this, 4);
        bar.addView(externalBtn, extLp);

        mSheetContainer.addView(bar);

        View divider = new View(this);
        divider.setBackgroundColor(p.border);
        mSheetContainer.addView(divider, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, UiChrome.dp(this, 0.6f))));

        FrameLayout stage = new FrameLayout(this);
        mWebView = new WebView(this);
        mWebView.setBackgroundColor(p.bgPaper);
        mWebView.setFocusable(true);
        mWebView.setFocusableInTouchMode(true);
        mWebView.setOnTouchListener((v, ev) -> {
            int action = ev.getActionMasked();
            if ((action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_UP) && !v.hasFocus()) {
                v.requestFocus();
            }
            return false;
        });
        WebSettings ws = mWebView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(false);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(false);
        ws.setGeolocationEnabled(false);
        ws.setSupportMultipleWindows(false);
        ws.setJavaScriptCanOpenWindowsAutomatically(false);
        ws.setLoadWithOverviewMode(true);
        ws.setUseWideViewPort(true);
        WebViewDownloadHelper.INSTANCE.syncJsBridge(this, mWebView, Localize.isChinese(this), true);
        mWebView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            if (url == null || url.isEmpty()) return;
            String safeMime = (mimeType != null && !mimeType.trim().isEmpty()) ? mimeType.trim() : "application/octet-stream";
            String fileName = resolveDownloadListenerFileName(url, contentDisposition, safeMime);
            if (url.regionMatches(true, 0, "blob:", 0, "blob:".length())) {
                WebViewDownloadHelper.INSTANCE.handleBlobDownload(mWebView, url, fileName, safeMime);
                return;
            }
            new Thread(() -> saveDownloadToMediaStore(url, fileName, safeMime), "RokBotWbDownload").start();
        });
        mWebView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, FileChooserParams fileChooserParams) {
                if (mFilePathCallback != null) {
                    try { mFilePathCallback.onReceiveValue(null); } catch (Throwable ignored) {}
                }
                mFilePathCallback = filePathCallback;
                try {
                    Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    String[] accepts = fileChooserParams != null ? fileChooserParams.getAcceptTypes() : null;
                    String mime = (accepts != null && accepts.length == 1 && accepts[0] != null && accepts[0].contains("/"))
                            ? accepts[0]
                            : "*/*";
                    intent.setType(mime);
                    startActivityForResult(
                            Intent.createChooser(intent, t("选择文件或图片", "Choose files or images")),
                            REQ_FILE_CHOOSER
                    );
                    return true;
                } catch (Throwable err) {
                    if (mFilePathCallback != null) {
                        try { mFilePathCallback.onReceiveValue(null); } catch (Throwable ignored) {}
                        mFilePathCallback = null;
                    }
                    return false;
                }
            }
        });
        mWebView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri uri = req != null ? req.getUrl() : null;
                if (uri == null) return true;
                String scheme = uri.getScheme();
                if ("http".equalsIgnoreCase(scheme)
                        && "127.0.0.1".equals(uri.getHost())
                        && uri.getPort() == mProxyPort) {
                    return false;
                }
                if (req.hasGesture() && req.isForMainFrame()
                        && scheme != null && ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))) {
                    PluginModel.PluginLink link = PluginModel.parseUiLink(uri.toString());
                    if (link != null) {
                        mPluginId = link.pluginId.isEmpty() ? mPluginId : link.pluginId;
                        mSessionId = link.sessionId;
                        mMachineId = link.machineId;
                        loadWorkbench();
                    } else {
                        try {
                            Uri safeUri = sanitizeExternalActionViewUri(uri);
                            startActivity(new Intent(Intent.ACTION_VIEW, safeUri)
                                    .putExtra(CanvasLinks.EXTRA_ALLOW_EXTERNAL, true));
                        } catch (Throwable ignored) {}
                    }
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (mDestroyed) return;
                UiChrome.setIconButtonBusy(mRefreshButton, false);
                if (!mMainFrameFailed) {
                    showMessage(null);
                }
                if (mProxyPort > 0 && url != null && url.startsWith("http://127.0.0.1:" + mProxyPort + "/")) {
                    WebViewDownloadHelper.INSTANCE.injectBlobInterceptor(view);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (mDestroyed || req == null || !req.isForMainFrame()) return;
                mMainFrameFailed = true;
                UiChrome.setIconButtonBusy(mRefreshButton, false);
                CharSequence desc = err != null ? err.getDescription() : "";
                showMessage(t("无法加载编码工作台：", "Could not load workbench: ") + desc);
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest req, android.webkit.WebResourceResponse resp) {
                if (mDestroyed || req == null || !req.isForMainFrame()) return;
                mMainFrameFailed = true;
                UiChrome.setIconButtonBusy(mRefreshButton, false);
                int code = resp != null ? resp.getStatusCode() : 500;
                showMessage(code == 404
                        ? t("当前 Host 尚未启用或不支持该插件界面（HTTP 404）。", "Plugin UI unavailable on connected Host (HTTP 404).")
                        : t("加载插件工作台失败（HTTP ", "Plugin workbench HTTP ") + code + (Localize.isChinese(PluginWorkbenchActivity.this) ? "）。" : ")"));
            }
        });
        mWebView.setContentDescription("plugin_workbench_webview");
        stage.addView(mWebView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        mMessageView = new TextView(this);
        mMessageView.setTextColor(p.textSecondary);
        mMessageView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        mMessageView.setGravity(Gravity.CENTER);
        mMessageView.setPadding(UiChrome.dp(this, 32), 0, UiChrome.dp(this, 32), 0);
        mMessageView.setBackgroundColor(p.bgPaper);
        mMessageView.setContentDescription("plugin_workbench_message");
        stage.addView(mMessageView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        mSheetContainer.addView(stage, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        if (mDrawerMode) {
            int screenH = getResources().getDisplayMetrics().heightPixels;
            int sheetH = Math.max(UiChrome.dp(this, 360), Math.round(screenH * 0.84f));
            mDrawerBaseHeight = sheetH;
            FrameLayout.LayoutParams slp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, sheetH);
            slp.gravity = Gravity.BOTTOM;
            applySheetSurface();
            mWindowRoot.addView(mSheetContainer, slp);
            setContentView(mWindowRoot);

            if (Build.VERSION.SDK_INT >= 30) {
                mWindowRoot.setOnApplyWindowInsetsListener((v, insets) -> {
                    if (!mDrawerMode) return insets;
                    Insets navBars = insets.getInsets(
                            WindowInsets.Type.navigationBars() | WindowInsets.Type.displayCutout());
                    int imeBottom = insets.getInsets(WindowInsets.Type.ime()).bottom;
                    int statusTop = insets.getInsets(WindowInsets.Type.statusBars()).top;
                    int bottomPad = Math.max(navBars.bottom, imeBottom);
                    int targetH = imeBottom > 0
                            ? Math.max(mDrawerBaseHeight, screenH - statusTop - UiChrome.dp(this, 8))
                            : mDrawerBaseHeight;
                    ViewGroup.LayoutParams rawLp = mSheetContainer.getLayoutParams();
                    if (rawLp != null && rawLp.height != targetH) {
                        rawLp.height = targetH;
                        mSheetContainer.setLayoutParams(rawLp);
                    }
                    mSheetContainer.setPadding(navBars.left, 0, navBars.right, bottomPad);
                    return WindowInsets.CONSUMED;
                });
                mWindowRoot.requestApplyInsets();
            }

            mScrim.setAlpha(0f);
            mSheetContainer.setTranslationY(sheetH);
            mSheetContainer.post(() -> {
                if (mDestroyed || !mDrawerMode) return;
                mScrim.animate().alpha(1f).setDuration(200L).start();
                mSheetContainer.animate()
                        .translationY(0f)
                        .setDuration(230L)
                        .setInterpolator(new DecelerateInterpolator(1.7f))
                        .start();
            });
        } else {
            mSheetContainer.setBackgroundColor(p.bgPaper);
            mWindowRoot.addView(mSheetContainer, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            setContentView(mWindowRoot);
            UiChrome.applyRootInsets(this, mSheetContainer);
        }
    }

    private void applySheetSurface() {
        float r = UiChrome.dp(this, 20);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(p.bgPaper);
        bg.setCornerRadii(new float[]{r, r, r, r, 0f, 0f, 0f, 0f});
        bg.setStroke(Math.max(1, UiChrome.dp(this, 0.8f)), p.border);
        mSheetContainer.setBackground(bg);
        mSheetContainer.setClipToOutline(true);
        if (Build.VERSION.SDK_INT >= 21) {
            mSheetContainer.setElevation(UiChrome.dp(this, 16));
        }
    }

    private void attachHandleDragListener(View handle) {
        final float[] downY = new float[1];
        handle.setOnTouchListener((v, ev) -> {
            if (!mDrawerMode || mDismissing) return false;
            int action = ev.getActionMasked();
            if (action == MotionEvent.ACTION_DOWN) {
                downY[0] = ev.getRawY();
                return true;
            }
            if (action == MotionEvent.ACTION_MOVE) {
                float dy = ev.getRawY() - downY[0];
                if (dy > 0f) {
                    mSheetContainer.setTranslationY(dy);
                    float h = Math.max(1f, mSheetContainer.getHeight());
                    mScrim.setAlpha(Math.max(0f, 1f - dy / h));
                }
                return true;
            }
            if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                float dy = ev.getRawY() - downY[0];
                float dismissThreshold = UiChrome.dp(this, 96);
                float expandThreshold = -UiChrome.dp(this, 64);
                if (dy > dismissThreshold) {
                    dismissDrawerAnimated();
                } else if (dy < expandThreshold) {
                    expandToFullscreen();
                } else {
                    mSheetContainer.animate().translationY(0f).setDuration(160L).start();
                    mScrim.animate().alpha(1f).setDuration(160L).start();
                }
                return true;
            }
            return false;
        });
    }

    /** Expands the floating workbench drawer cleanly into a full-screen page without reloading the WebView. */
    void expandToFullscreen() {
        if (!mDrawerMode || mDismissing || mDestroyed) return;
        mDrawerMode = false;
        mScrim.animate().cancel();
        mSheetContainer.animate().cancel();
        mScrim.setVisibility(View.GONE);
        mDragHandleWrap.setVisibility(View.GONE);
        mCloseBtn.setVisibility(View.GONE);
        mExpandBtn.setVisibility(View.GONE);
        mBackBtn.setVisibility(View.VISIBLE);
        mPluginsBtn.setVisibility(View.VISIBLE);

        mWindowRoot.setOnApplyWindowInsetsListener(null);
        mWindowRoot.setBackgroundColor(p.bgPaper);
        mSheetContainer.setTranslationY(0f);
        mSheetContainer.setClipToOutline(false);
        if (Build.VERSION.SDK_INT >= 21) {
            mSheetContainer.setElevation(0f);
        }
        mSheetContainer.setPadding(0, 0, 0, 0);
        FrameLayout.LayoutParams fullLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        mSheetContainer.setLayoutParams(fullLp);

        UiChrome.prepareWindow(this);
        UiChrome.applyRootInsets(this, mSheetContainer);
    }

    void dismissDrawerAnimated() {
        if (mDismissing || mDestroyed) return;
        if (!mDrawerMode) {
            finish();
            return;
        }
        mDismissing = true;
        int h = mSheetContainer.getHeight() > 0 ? mSheetContainer.getHeight() : getResources().getDisplayMetrics().heightPixels;
        mScrim.animate().alpha(0f).setDuration(160L).start();
        mSheetContainer.animate()
                .translationY(h)
                .setDuration(180L)
                .setInterpolator(new AccelerateInterpolator(1.3f))
                .setListener(new AnimatorListenerAdapter() {
                    @Override
                    public void onAnimationEnd(Animator animation) {
                        if (!isDestroyed()) {
                            finish();
                            overridePendingTransition(0, 0);
                        }
                    }
                })
                .start();
    }

    public static String selectEffectiveHttpGatewayUrl(
            String liveGatewayUrl,
            String directFallbackUrl,
            String storedGatewayUrl
    ) {
        String[] candidates = new String[] { liveGatewayUrl, directFallbackUrl, storedGatewayUrl };
        for (String raw : candidates) {
            if (raw == null) continue;
            String trimmed = raw.trim().replaceAll("/+$", "");
            String lower = trimmed.toLowerCase(Locale.US);
            if (!trimmed.isEmpty() && (lower.startsWith("http://") || lower.startsWith("https://"))) {
                return trimmed;
            }
        }
        return null;
    }

    public static String resolveEffectiveHttpGatewayUrl(Context context) {
        if (context == null) return null;
        String activeLocal = TailcatManager.get().getActiveLocalUrl();
        String directFallback = Storage.getDirectFallbackUrl(context);
        String stored = Storage.getGatewayUrl(context);
        boolean wantsTailcat = TailcatManager.shouldUseTailcatRoute(
                Storage.isTailcatEnabled(context),
                Storage.isPreferTailcat(context),
                directFallback);
        boolean tailcatUnhealthyFallback = TailcatManager.get().isFallbackActive();
        if ((wantsTailcat && !tailcatUnhealthyFallback)
                || (Storage.isTailcatEnabled(context)
                && TailcatManager.get().isDirectFallbackUnhealthy()
                && !tailcatUnhealthyFallback)) {
            return selectEffectiveHttpGatewayUrl(activeLocal, directFallback, stored);
        }
        return selectEffectiveHttpGatewayUrl(directFallback, activeLocal, stored);
    }

    public static Uri buildExternalBrowserUri(
            Context context,
            String pluginId,
            String sessionId,
            String machineId,
            boolean dark,
            boolean isZh
    ) {
        String base = resolveEffectiveHttpGatewayUrl(context);
        if (base == null || base.isEmpty()) return null;
        String path = PluginModel.buildWorkbenchPath(pluginId, sessionId, machineId, dark, isZh, false);
        return sanitizeExternalActionViewUri(Uri.parse(base + (path.startsWith("/") ? path : "/" + path)));
    }

    public static String resolveDownloadListenerFileName(String url, String contentDisposition, String mimeType) {
        return WebViewDownloadHelper.INSTANCE.resolveDownloadFileName(
                url != null ? url : "",
                contentDisposition,
                mimeType
        );
    }

    private void openInExternalBrowser() {
        final boolean dark = p.dark;
        final boolean chinese = Localize.isChinese(this);
        Uri syncUri = buildExternalBrowserUri(this, mPluginId, mSessionId, mMachineId, dark, chinese);
        if (syncUri != null) {
            launchExternalBrowserUri(syncUri);
            return;
        }
        final Context appCtx = getApplicationContext();
        final String pluginId = mPluginId;
        final String sessionId = mSessionId;
        final String machineId = mMachineId;
        new Thread(() -> {
            String resolved = null;
            try {
                resolved = GatewayEndpointRouter.resolveGatewayBaseUrl(appCtx);
            } catch (Throwable ignored) {}
            String base = selectEffectiveHttpGatewayUrl(
                    resolved,
                    Storage.getDirectFallbackUrl(appCtx),
                    Storage.getGatewayUrl(appCtx));
            if (base == null || base.isEmpty()) return;
            String path = PluginModel.buildWorkbenchPath(pluginId, sessionId, machineId, dark, chinese, false);
            Uri target = sanitizeExternalActionViewUri(Uri.parse(base + (path.startsWith("/") ? path : "/" + path)));
            if (target != null) {
                mMain.post(() -> {
                    if (!mDestroyed && !isDestroyed()) {
                        launchExternalBrowserUri(target);
                    }
                });
            }
        }, "RokBotWbExtUrl").start();
    }

    private void launchExternalBrowserUri(Uri target) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, target);
            intent.putExtra(CanvasLinks.EXTRA_ALLOW_EXTERNAL, true);
            startActivity(intent);
        } catch (Throwable ignored) {}
    }

    public static Uri sanitizeExternalActionViewUri(Uri uri) {
        if (uri == null) return null;
        return Uri.parse(PluginModel.stripTicketQueryParam(uri.toString()));
    }

    static String sanitizeDownloadFileName(String raw) {
        String candidate = raw != null ? raw.trim() : "";
        int lastSlash = Math.max(candidate.lastIndexOf('/'), candidate.lastIndexOf('\\'));
        if (lastSlash >= 0) {
            candidate = candidate.substring(lastSlash + 1);
        }
        candidate = candidate.replaceAll("[\\\\/:*?\"<>|\\r\\n\\t\\x00]+", "_");
        int start = 0;
        int end = candidate.length();
        while (start < end && (candidate.charAt(start) == ' ' || candidate.charAt(start) == '.')) {
            start++;
        }
        while (end > start && (candidate.charAt(end - 1) == ' ' || candidate.charAt(end - 1) == '.')) {
            end--;
        }
        candidate = candidate.substring(start, end);
        if (candidate.isEmpty() || ".".equals(candidate) || "..".equals(candidate)) {
            candidate = "download-" + System.currentTimeMillis();
        }
        if (candidate.length() > 140) {
            candidate = candidate.substring(0, 140);
        }
        return candidate;
    }

    static java.io.File resolveSafeDownloadTarget(java.io.File dir, String fileName) throws IOException {
        if (dir == null) throw new IOException("Download directory unavailable");
        String safeName = sanitizeDownloadFileName(fileName);
        java.io.File canonicalDir = dir.getCanonicalFile();
        java.io.File target = new java.io.File(canonicalDir, safeName).getCanonicalFile();
        String dirPath = canonicalDir.getPath();
        String targetPath = target.getPath();
        String prefix = dirPath.endsWith(java.io.File.separator) ? dirPath : (dirPath + java.io.File.separator);
        if (!targetPath.startsWith(prefix)) {
            throw new IOException("Unsafe download path: " + safeName);
        }
        return target;
    }

    static long copyBounded(InputStream in, OutputStream out, long maxBytes) throws IOException {
        byte[] buf = new byte[16 * 1024];
        long total = 0L;
        int n;
        while ((n = in.read(buf)) >= 0) {
            if (n == 0) continue;
            total += n;
            if (total > maxBytes) {
                throw new IOException("Download exceeds size limit");
            }
            out.write(buf, 0, n);
        }
        out.flush();
        return total;
    }

    private static OkHttpClient defaultDownloadBaseClient() {
        try {
            return RokBotApp.Companion.getInstance().getOkHttpClient();
        } catch (Throwable ignored) {
            return new OkHttpClient();
        }
    }

    public static OkHttpClient buildDownloadClient(
            android.content.Context context,
            OkHttpClient baseClient,
            Collection<String> allowedOrigins
    ) {
        final android.content.Context appCtx = context.getApplicationContext();
        OkHttpClient configuredBase = (baseClient != null ? baseClient : new OkHttpClient()).newBuilder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(60, TimeUnit.SECONDS)
                .followRedirects(true)
                .followSslRedirects(true)
                .build();
        return CoilImageAuthPolicy.INSTANCE.buildOriginScopedClient(
                configuredBase,
                allowedOrigins,
                targetUrl -> CoilImageAuthPolicy.INSTANCE.isKnownTailcatLoopback(appCtx, targetUrl),
                true
        );
    }

    public static Response executeScopedDownload(
            OkHttpClient client,
            String url,
            String cookieHeader
    ) throws IOException {
        URI parsed = URI.create(url);
        String scheme = parsed.getScheme();
        if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
            throw new IOException("Unsupported download scheme: " + scheme);
        }
        Request.Builder reqBuilder = new Request.Builder().url(url).get();
        if (cookieHeader != null && !cookieHeader.trim().isEmpty()) {
            reqBuilder.header("Cookie", cookieHeader);
        }
        Response resp = client.newCall(reqBuilder.build()).execute();
        if (!resp.isSuccessful()) {
            int code = resp.code();
            resp.close();
            throw new IOException("HTTP " + code);
        }
        ResponseBody body = resp.body();
        if (body == null) {
            resp.close();
            throw new IOException("Empty download response body");
        }
        long contentLength = body.contentLength();
        if (contentLength > MAX_DOWNLOAD_BYTES) {
            resp.close();
            throw new IOException("Download exceeds size limit");
        }
        return resp;
    }

    private void saveDownloadToMediaStore(String url, String fileName, String mimeType) {
        final String safeName = sanitizeDownloadFileName(fileName);
        mMain.post(() -> android.widget.Toast.makeText(
                this, t("开始下载 ", "Downloading ") + safeName, android.widget.Toast.LENGTH_SHORT).show());
        Response scopedResponse = null;
        InputStream in = null;
        try {
            if (url.startsWith("data:")) {
                int comma = url.indexOf(',');
                if (comma <= 5) throw new IllegalArgumentException("Invalid data URL");
                String header = url.substring(5, comma);
                String payload = url.substring(comma + 1);
                byte[] bytes;
                if (header.toLowerCase(Locale.US).contains(";base64")) {
                    if ((long) payload.length() > MAX_DOWNLOAD_BYTES * 2L + 16L) {
                        throw new IOException("Download exceeds size limit");
                    }
                    bytes = android.util.Base64.decode(payload, android.util.Base64.DEFAULT);
                } else {
                    if ((long) payload.length() > MAX_DOWNLOAD_BYTES * 3L) {
                        throw new IOException("Download exceeds size limit");
                    }
                    bytes = URLDecoder.decode(payload, "UTF-8").getBytes(StandardCharsets.UTF_8);
                }
                if ((long) bytes.length > MAX_DOWNLOAD_BYTES) {
                    throw new IOException("Download exceeds size limit");
                }
                in = new java.io.ByteArrayInputStream(bytes);
            } else {
                String extraOrigin = mProxyPort > 0 ? ("http://127.0.0.1:" + mProxyPort) : null;
                Collection<String> allowedOrigins = extraOrigin != null
                        ? CoilImageAuthPolicy.INSTANCE.pairedAllowedOrigins(this, extraOrigin)
                        : CoilImageAuthPolicy.INSTANCE.pairedAllowedOrigins(this);
                OkHttpClient client = buildDownloadClient(this, defaultDownloadBaseClient(), allowedOrigins);
                String cookie = null;
                if (CoilImageAuthPolicy.INSTANCE.isAllowedAuthUrl(
                        url,
                        allowedOrigins,
                        targetUrl -> CoilImageAuthPolicy.INSTANCE.isKnownTailcatLoopback(this, targetUrl))) {
                    try {
                        cookie = CookieManager.getInstance().getCookie(url);
                    } catch (Throwable ignored) {}
                }
                scopedResponse = executeScopedDownload(client, url, cookie);
                ResponseBody body = scopedResponse.body();
                if (body == null) {
                    throw new IOException("Empty download response body");
                }
                in = body.byteStream();
            }

            if (Build.VERSION.SDK_INT >= 29) {
                android.content.ContentValues values = new android.content.ContentValues();
                values.put(android.provider.MediaStore.Downloads.DISPLAY_NAME, safeName);
                values.put(android.provider.MediaStore.Downloads.MIME_TYPE, mimeType);
                values.put(android.provider.MediaStore.Downloads.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS);
                values.put(android.provider.MediaStore.Downloads.IS_PENDING, 1);
                Uri uri = getContentResolver().insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new IOException("MediaStore insert failed");
                try (OutputStream os = getContentResolver().openOutputStream(uri)) {
                    if (os == null) throw new IOException("OutputStream null");
                    copyBounded(in, os, MAX_DOWNLOAD_BYTES);
                } catch (Throwable writeErr) {
                    try { getContentResolver().delete(uri, null, null); } catch (Throwable ignored) {}
                    throw writeErr;
                }
                values.clear();
                values.put(android.provider.MediaStore.Downloads.IS_PENDING, 0);
                getContentResolver().update(uri, values, null, null);
            } else {
                java.io.File dir = android.os.Environment.getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS);
                if (!dir.exists()) dir.mkdirs();
                java.io.File f = resolveSafeDownloadTarget(dir, safeName);
                try (java.io.FileOutputStream fos = new java.io.FileOutputStream(f)) {
                    copyBounded(in, fos, MAX_DOWNLOAD_BYTES);
                } catch (Throwable writeErr) {
                    try { f.delete(); } catch (Throwable ignored) {}
                    throw writeErr;
                }
            }
            mMain.post(() -> android.widget.Toast.makeText(
                    this, t("已保存到下载目录：", "Saved to Downloads: ") + safeName, android.widget.Toast.LENGTH_SHORT).show());
        } catch (Throwable err) {
            mMain.post(() -> android.widget.Toast.makeText(
                    this, t("下载失败", "Download failed"), android.widget.Toast.LENGTH_SHORT).show());
        } finally {
            if (in != null) try { in.close(); } catch (Throwable ignored) {}
            if (scopedResponse != null) try { scopedResponse.close(); } catch (Throwable ignored) {}
        }
    }

    private void showMessage(String text) {
        if (mMessageView == null) return;
        if (text == null || text.isEmpty()) {
            mMessageView.setVisibility(View.GONE);
        } else {
            mMessageView.setText(text);
            mMessageView.setVisibility(View.VISIBLE);
        }
    }

    private void loadWorkbench() {
        mMainFrameFailed = false;
        if (!Storage.isPaired(this)) {
            UiChrome.setIconButtonBusy(mRefreshButton, false);
            showMessage(t("设备尚未配对，请先连接服务端 Host。", "Device not paired. Connect to a Host first."));
            return;
        }
        if (mProxyPort <= 0) {
            showMessage(t("本地安全代理未就绪，请点刷新重试。", "Local proxy not ready. Tap refresh."));
            return;
        }
        UiChrome.setIconButtonBusy(mRefreshButton, true);
        showMessage(t("正在加载编码工作台…", "Loading Coding Workbench…"));
        boolean chinese = Localize.isChinese(this);
        String nextTarget = PluginModel.buildWorkbenchPath(mPluginId, mSessionId, mMachineId, p.dark, chinese, true);
        String bootUrl = "http://127.0.0.1:" + mProxyPort + "/__rb_plugin_auth/"
                + mLoopbackSecret + "?next=" + PluginModel.urlEncode(nextTarget);
        mWebView.loadUrl(bootUrl);
    }

    private void startLoopbackProxy() {
        try {
            mProxySocket = new ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"));
            mProxyPort = mProxySocket.getLocalPort();
            mProxyRunning = true;
            mProxyExecutor = ComputerViewerActivity.newBoundedProxyExecutor("RokBotPluginConn");
            mProxyAcceptExecutor = ComputerViewerActivity.newProxyAcceptExecutor("RokBotPluginProxy");
            mProxyAcceptExecutor.execute(() -> {
                while (mProxyRunning) {
                    try {
                        ServerSocket server = mProxySocket;
                        if (server == null || server.isClosed()) break;
                        Socket client = server.accept();
                        if (!ComputerViewerActivity.trackProxySocket(mActiveSockets, client, mProxyRunning)) {
                            continue;
                        }
                        ExecutorService exec = mProxyExecutor;
                        if (exec == null || exec.isShutdown()) {
                            ComputerViewerActivity.untrackAndCloseSocket(mActiveSockets, client);
                            continue;
                        }
                        try {
                            exec.execute(() -> handleProxyClient(client));
                        } catch (RejectedExecutionException rejected) {
                            try { sendSimpleResponse(client.getOutputStream(), 503, "Service Unavailable", null); } catch (Throwable ignored) {}
                            ComputerViewerActivity.untrackAndCloseSocket(mActiveSockets, client);
                        }
                    } catch (Throwable ignored) {
                        if (!mProxyRunning) break;
                    }
                }
            });
        } catch (Throwable ignored) {
            stopLoopbackProxy();
            mProxyPort = -1;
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
        ComputerViewerActivity.shutdownProxyResources(server, acceptExec, workerExec, mActiveSockets);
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
            String target = reqParts[1];
            if (!"GET".equals(method) && !"HEAD".equals(method) && !"POST".equals(method)) {
                sendSimpleResponse(out, 405, "Method Not Allowed", null);
                return;
            }
            if (!target.startsWith("/") || target.startsWith("//") || target.indexOf('\r') >= 0 || target.indexOf('\n') >= 0) {
                sendSimpleResponse(out, 403, "Forbidden", null);
                return;
            }

            if (target.startsWith("/__rb_plugin_auth/")) {
                if (!"GET".equals(method)) {
                    sendSimpleResponse(out, 405, "Method Not Allowed", null);
                    return;
                }
                int qIdx = target.indexOf('?');
                String authPath = qIdx >= 0 ? target.substring(0, qIdx) : target;
                String candidateSecret = authPath.substring("/__rb_plugin_auth/".length());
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
                        || !PluginModel.isAllowedProxyPath(nextPath, "GET")) {
                    sendSimpleResponse(out, 403, "Forbidden", null);
                    return;
                }
                String headers = "Set-Cookie: rb_plugin_gate=" + mLoopbackSecret + "; Path=/; HttpOnly; SameSite=Lax\r\n"
                        + "Location: " + nextTarget + "\r\n";
                sendSimpleResponse(out, 302, "Found", headers);
                return;
            }

            boolean hasGateCookie = false;
            boolean isChunkedRequest = false;
            int contentLength = 0;
            StringBuilder forwardedCookie = new StringBuilder();
            StringBuilder otherHeaders = new StringBuilder();

            for (int i = 1; i < lines.length; i++) {
                String line = lines[i];
                if (line.isEmpty()) continue;
                String lower = line.toLowerCase(Locale.US);
                if (lower.startsWith("host:")
                        || lower.startsWith("origin:")
                        || lower.startsWith("authorization:")
                        || lower.startsWith("connection:")) {
                    continue;
                }
                if (lower.startsWith("transfer-encoding:")) {
                    if (lower.contains("chunked")) isChunkedRequest = true;
                    continue;
                }
                if (lower.startsWith("content-length:")) {
                    try {
                        contentLength = Integer.parseInt(line.substring("content-length:".length()).trim());
                    } catch (NumberFormatException nfe) {
                        sendSimpleResponse(out, 400, "Bad Request", null);
                        return;
                    }
                    if (contentLength < 0 || contentLength > MAX_POST_BODY_BYTES) {
                        sendSimpleResponse(out, contentLength < 0 ? 400 : 413,
                                contentLength < 0 ? "Bad Request" : "Payload Too Large", null);
                        return;
                    }
                    continue;
                }
                if (lower.startsWith("cookie:")) {
                    String rawCookie = line.substring("cookie:".length()).trim();
                    for (String pair : rawCookie.split(";")) {
                        String trimmed = pair.trim();
                        if (trimmed.isEmpty()) continue;
                        if (trimmed.startsWith("rb_plugin_gate=")) {
                            if (isValidLoopbackSecret(trimmed.substring("rb_plugin_gate=".length()))) {
                                hasGateCookie = true;
                            }
                        } else {
                            if (forwardedCookie.length() > 0) forwardedCookie.append("; ");
                            forwardedCookie.append(trimmed);
                        }
                    }
                    continue;
                }
                otherHeaders.append(line).append("\r\n");
            }

            if (!hasGateCookie || isChunkedRequest) {
                sendSimpleResponse(out, isChunkedRequest ? 400 : 403,
                        isChunkedRequest ? "Bad Request" : "Forbidden", null);
                return;
            }
            int qIdx = target.indexOf('?');
            String rawPath = qIdx >= 0 ? target.substring(0, qIdx) : target;
            if (!PluginModel.isAllowedProxyPath(rawPath, method)) {
                sendSimpleResponse(out, 403, "Forbidden", null);
                return;
            }

            byte[] postBody = null;
            if ("POST".equals(method) && contentLength > 0) {
                postBody = readExactBytes(in, contentLength);
            }

            String server = HostApiClient.resolveServer(this);
            String token = Storage.getToken(this);
            if (server == null || server.isEmpty() || token == null || token.isEmpty()) {
                sendSimpleResponse(out, 503, "Service Unavailable", null);
                return;
            }

            boolean isSse = "/local/plugins/events".equals(rawPath);
            boolean tailcat = Storage.isTailcatEnabled(this);
            Socket upstream = null;
            try {
                upstream = openUpstreamSocket(server);
            } catch (IOException firstErr) {
                if (!tailcat) throw firstErr;
                TailcatManager.get().onRequestFailure(this);
                String recovered = HostApiClient.resolveServer(this);
                if (recovered == null || recovered.isEmpty()) throw firstErr;
                server = recovered;
                upstream = openUpstreamSocket(server);
            }
            if (!ComputerViewerActivity.trackProxySocket(mActiveSockets, upstream, mProxyRunning)) {
                sendSimpleResponse(out, 503, "Service Unavailable", null);
                return;
            }

            URI targetUri = URI.create(server);
            boolean tls = "https".equalsIgnoreCase(targetUri.getScheme());
            int port = targetUri.getPort() != -1 ? targetUri.getPort() : (tls ? 443 : 80);
            String hostHeader = targetUri.getHost()
                    + ((tls && port == 443) || (!tls && port == 80) ? "" : ":" + port);
            String originHeader = targetUri.getScheme() + "://" + hostHeader;

            StringBuilder rebuilt = new StringBuilder();
            rebuilt.append(requestLine).append("\r\n");
            rebuilt.append(otherHeaders);
            if (forwardedCookie.length() > 0) {
                rebuilt.append("Cookie: ").append(forwardedCookie).append("\r\n");
            }
            if ("POST".equals(method)) {
                rebuilt.append("Content-Length: ").append(contentLength).append("\r\n");
            }
            rebuilt.append("Host: ").append(hostHeader).append("\r\n");
            rebuilt.append("Origin: ").append(originHeader).append("\r\n");
            rebuilt.append("Authorization: Bearer ").append(token).append("\r\n");
            rebuilt.append("Connection: close\r\n");
            rebuilt.append("\r\n");

            try {
                if (isSse) {
                    client.setSoTimeout(0);
                    upstream.setSoTimeout(0);
                } else {
                    upstream.setSoTimeout(30000);
                }
                OutputStream upOut = upstream.getOutputStream();
                InputStream upIn = upstream.getInputStream();
                upOut.write(rebuilt.toString().getBytes(StandardCharsets.ISO_8859_1));
                if (postBody != null && postBody.length > 0) {
                    upOut.write(postBody);
                }
                upOut.flush();

                byte[] upHeaders = readHttpHeaderBlock(upIn, 65536);
                if (upHeaders != null && upHeaders.length > 0) {
                    String upHeaderStr = new String(upHeaders, StandardCharsets.ISO_8859_1);
                    String rewrittenUp = rewriteResponseHeaders(upHeaderStr);
                    out.write(rewrittenUp.getBytes(StandardCharsets.ISO_8859_1));
                    out.flush();
                }

                pipe(upIn, out);
            } finally {
                ComputerViewerActivity.untrackAndCloseSocket(mActiveSockets, upstream);
            }
        } catch (Throwable ignored) {} finally {
            ComputerViewerActivity.untrackAndCloseSocket(mActiveSockets, client);
        }
    }

    private static Socket openUpstreamSocket(String server) throws IOException {
        URI targetUri = URI.create(server);
        boolean tls = "https".equalsIgnoreCase(targetUri.getScheme());
        int port = targetUri.getPort() != -1 ? targetUri.getPort() : (tls ? 443 : 80);
        if (tls) {
            SSLSocket ssl = (SSLSocket) SSLSocketFactory.getDefault().createSocket(targetUri.getHost(), port);
            SSLParameters params = ssl.getSSLParameters();
            params.setEndpointIdentificationAlgorithm("HTTPS");
            ssl.setSSLParameters(params);
            ssl.startHandshake();
            return ssl;
        }
        return new Socket(targetUri.getHost(), port);
    }

    private static byte[] readHttpHeaderBlock(InputStream in, int maxBytes) throws Exception {
        return ComputerViewerActivity.readHttpHeaderBlock(in, maxBytes);
    }

    private static byte[] readExactBytes(InputStream in, int length) throws Exception {
        byte[] data = new byte[length];
        int offset = 0;
        while (offset < length) {
            int n = in.read(data, offset, length - offset);
            if (n == -1) throw new EOFException("Truncated request body");
            offset += n;
        }
        return data;
    }

    private static String rewriteResponseHeaders(String rawHeaderBlock) {
        String trimmed = rawHeaderBlock.endsWith("\r\n\r\n")
                ? rawHeaderBlock.substring(0, rawHeaderBlock.length() - 4)
                : rawHeaderBlock;
        String[] respLines = trimmed.split("\r\n");
        StringBuilder out = new StringBuilder();
        for (String line : respLines) {
            if (line.regionMatches(true, 0, "set-cookie:", 0, "set-cookie:".length())) {
                line = SECURE_ATTR_PATTERN.matcher(line).replaceAll("");
            }
            out.append(line).append("\r\n");
        }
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

    @Override
    public void finish() {
        super.finish();
        if (!mDrawerMode) {
            UiChrome.applyExitTransition(this);
        }
    }
}
