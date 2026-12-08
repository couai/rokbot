package dev.rokbot.nativeapp;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.AnimatorSet;
import android.animation.ObjectAnimator;
import android.app.Activity;
import android.app.Dialog;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.Insets;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.os.Build;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.animation.AccelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.PathInterpolator;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.graphics.drawable.RippleDrawable;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Native RokBot bottom sheet triggered by the chat composer's left "+" button.
 * Preserves all Level-1 attachment actions (Photos / Camera / Files) right at top,
 * followed by a "Plugins" subheading for one-tap `@plugin` mention insertion and UI launch.
 */
final class ComposerPlusSheet {
    interface Listener {
        void onNativeAttachOption(String kind);
        void onInsertPluginReference(PluginOption option, String displayName);
        void onOpenPluginUi(String pluginId, String machineId);
        void onOpenMarketplace();
    }

    static final class PluginOption {
        final String id;
        final String titleZh;
        final String titleEn;
        final String descZh;
        final String descEn;
        final String icon;
        final String version;
        final String author;
        final String category;
        final boolean experimental;
        final boolean thirdParty;
        final boolean running;
        final boolean hasUi;
        final String machineId;
        final List<String> engines;

        PluginOption(String id, String titleZh, String titleEn, String descZh, String descEn,
                     String icon, String version, String author, String category,
                     boolean experimental, boolean thirdParty, boolean running,
                     boolean hasUi, String machineId, List<String> engines) {
            this.id = id;
            this.titleZh = titleZh;
            this.titleEn = titleEn;
            this.descZh = descZh;
            this.descEn = descEn;
            this.icon = icon;
            this.version = version;
            this.author = author;
            this.category = category;
            this.experimental = experimental;
            this.thirdParty = thirdParty;
            this.running = running;
            this.hasUi = hasUi;
            this.machineId = machineId;
            this.engines = engines != null ? engines : Collections.emptyList();
        }
    }

    private static final long CACHE_TTL_MS = 15_000L;
    private static volatile List<PluginOption> sCachedOptions = Collections.emptyList();
    private static volatile long sCachedAtMs = 0L;
    private static volatile boolean sPrefetching = false;
    private static WeakReference<SheetDialog> sActive = new WeakReference<>(null);

    private ComposerPlusSheet() {}

    static List<PluginOption> getCachedOptions() {
        return sCachedOptions;
    }

    static PluginOption findPluginById(String pluginId) {
        if (pluginId == null || pluginId.isEmpty()) return null;
        for (PluginOption opt : sCachedOptions) {
            if (pluginId.equals(opt.id)) return opt;
        }
        return null;
    }

    static void prefetchAsync(Activity activity) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        if (!Storage.isPaired(activity)) return;
        long now = System.currentTimeMillis();
        if (sPrefetching || (!sCachedOptions.isEmpty() && now - sCachedAtMs < CACHE_TTL_MS)) return;
        sPrefetching = true;
        final Context appCtx = activity.getApplicationContext();
        new Thread(() -> {
            try {
                JSONObject res = HostApiClient.getPlugins(appCtx);
                List<PluginOption> parsed = parsePlugins(res);
                sCachedOptions = parsed;
                sCachedAtMs = System.currentTimeMillis();
            } catch (Throwable ignored) {
            } finally {
                sPrefetching = false;
            }
        }, "rokbot-composer-plugins-prefetch").start();
    }

    static void show(Activity activity, Listener listener) {
        show(activity, null, listener);
    }

    static void show(Activity activity, Rect anchorRect, Listener listener) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed() || listener == null) return;
        SheetDialog prev = sActive.get();
        if (prev != null && prev.isShowing()) {
            return;
        }
        SheetDialog dialog = new SheetDialog(activity, anchorRect, listener);
        sActive = new WeakReference<>(dialog);
        dialog.show();
    }

    static List<PluginOption> parsePlugins(JSONObject res) {
        if (res == null) return Collections.emptyList();
        JSONArray machines = res.optJSONArray("machines");
        if (machines == null || machines.length() == 0) return Collections.emptyList();

        Map<String, PluginOption> byId = new LinkedHashMap<>();
        for (int i = 0; i < machines.length(); i++) {
            JSONObject m = machines.optJSONObject(i);
            if (m == null) continue;
            String machineId = PluginModel.sanitizeMachineId(m.optString("machineId", ""));
            JSONArray plugins = m.optJSONArray("plugins");
            if (plugins == null) continue;
            for (int j = 0; j < plugins.length(); j++) {
                JSONObject p = plugins.optJSONObject(j);
                if (p == null || !p.optBoolean("enabled", true)) continue;
                String id = PluginModel.normalizePluginId(p.optString("id", ""));
                if (id.isEmpty() || byId.containsKey(id)) continue;

                String nameZh = extractLocalized(p.opt("name"), "zh", id);
                String nameEn = extractLocalized(p.opt("name"), "en", id);
                String descZh = extractLocalized(p.opt("description"), "zh", "");
                String descEn = extractLocalized(p.opt("description"), "en", "");
                String icon = cleanOpt(p, "icon");
                String version = cleanOpt(p, "version");
                if (version.isEmpty()) version = "1.0.0";
                String author = cleanOpt(p, "author");
                String category = cleanOpt(p, "category");
                boolean experimental = p.optBoolean("experimental", false);
                boolean thirdParty = p.optBoolean("thirdParty", false);
                boolean running = p.optBoolean("running", p.optBoolean("available", true));
                boolean hasUi = p.optBoolean("hasUi", false) || p.opt("ui") != null
                        || PluginModel.CODING_AGENTS_ID.equals(id);

                List<String> engines = extractEngines(p);
                byId.put(id, new PluginOption(
                        id, nameZh, nameEn, descZh, descEn,
                        icon, version, author, category,
                        experimental, thirdParty, running,
                        hasUi, machineId, engines
                ));
            }
        }
        List<PluginOption> list = new ArrayList<>(byId.values());
        list.sort((a, b) -> {
            int pa = priorityFor(a.id);
            int pb = priorityFor(b.id);
            if (pa != pb) return Integer.compare(pa, pb);
            return a.id.compareTo(b.id);
        });
        return Collections.unmodifiableList(list);
    }

    private static List<String> extractEngines(JSONObject pluginObj) {
        JSONObject eng = pluginObj.optJSONObject("engines");
        if (eng == null) {
            JSONObject status = pluginObj.optJSONObject("status");
            if (status != null) eng = status.optJSONObject("engines");
        }
        if (eng == null) return Collections.emptyList();
        List<String> out = new ArrayList<>();
        Iterator<String> keys = eng.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            JSONObject info = eng.optJSONObject(key);
            if (info != null && info.optBoolean("available", false)) {
                out.add(prettyEngineName(key));
            }
        }
        return Collections.unmodifiableList(out);
    }

    private static String prettyEngineName(String raw) {
        if ("antigravity".equalsIgnoreCase(raw)) return "Antigravity";
        if ("claude".equalsIgnoreCase(raw)) return "Claude Code";
        if ("codex".equalsIgnoreCase(raw)) return "Codex";
        return raw;
    }

    private static int priorityFor(String id) {
        if (PluginModel.CODING_AGENTS_ID.equals(id)) return 0;
        if ("cua-driver".equals(id) || PluginModel.CUA_ID.equals(id)) return 1;
        return 2;
    }

    private static String extractLocalized(Object field, String key, String fallback) {
        if (field instanceof JSONObject) {
            JSONObject obj = (JSONObject) field;
            String primary = cleanOpt(obj, key);
            if (!primary.isEmpty()) return primary;
            String alt = cleanOpt(obj, "zh".equals(key) ? "en" : "zh");
            if (!alt.isEmpty()) return alt;
        } else if (field instanceof String) {
            String s = ((String) field).trim();
            if (!s.isEmpty() && !"null".equalsIgnoreCase(s)) return s;
        }
        return fallback;
    }

    private static String cleanOpt(JSONObject obj, String key) {
        if (obj == null || obj.isNull(key)) return "";
        String s = obj.optString(key, "").trim();
        return "null".equalsIgnoreCase(s) || "undefined".equalsIgnoreCase(s) ? "" : s;
    }

    static String resolveDisplayName(Context ctx, PluginOption opt) {
        if (opt == null) return "";
        if (PluginModel.CODING_AGENTS_ID.equals(opt.id)) {
            return Localize.t(ctx, "编码工作台", "Coding Workbench");
        }
        if ("cua-driver".equals(opt.id) || PluginModel.CUA_ID.equals(opt.id)) {
            return Localize.t(ctx, "桌面自动化", "Computer Use");
        }
        return Localize.t(ctx, opt.titleZh.isEmpty() ? opt.id : opt.titleZh,
                opt.titleEn.isEmpty() ? opt.id : opt.titleEn);
    }

    static String resolveSubtitle(Context ctx, PluginOption opt) {
        if (opt == null) return "";
        if (PluginModel.CODING_AGENTS_ID.equals(opt.id)) {
            return Localize.t(ctx, "插入 @编码工作台 引用并派发代码开发任务", "Insert @Coding Workbench mention for coding tasks");
        }
        if ("cua-driver".equals(opt.id) || PluginModel.CUA_ID.equals(opt.id)) {
            return Localize.t(ctx, "插入 @桌面自动化 引用并调用屏幕键鼠能力", "Insert @Computer Use mention for desktop automation");
        }
        String custom = Localize.t(ctx, opt.descZh, opt.descEn);
        if (!custom.isEmpty()) return custom;
        String title = resolveDisplayName(ctx, opt);
        return Localize.t(ctx, "点击插入 @" + title + " 引用", "Tap to insert @" + title);
    }

    private static final class SheetDialog extends Dialog {
        private static final int ICON_PHOTOS = 1;
        private static final int ICON_CAMERA = 2;
        private static final int ICON_FILES = 3;
        private static final int ICON_TERMINAL = 4;
        private static final int ICON_PLUGIN = 5;
        private static final int ICON_STORE = 6;

        private final Activity mActivity;
        private final Listener mListener;
        private final UiChrome.Palette mPalette;
        private final Rect mAnchorRect;
        private final View mScrim;
        private final LinearLayout mSheet;
        private final ScrollView mPluginScroll;
        private final LinearLayout mPluginsGroup;
        private boolean mDismissing = false;
        private Runnable mPendingAction = null;

        SheetDialog(Activity activity, Rect anchorRect, Listener listener) {
            super(activity, android.R.style.Theme_Translucent_NoTitleBar);
            mActivity = activity;
            mAnchorRect = anchorRect;
            mListener = listener;
            mPalette = UiChrome.palette(activity);

            Window w = getWindow();
            if (w != null) {
                w.requestFeature(Window.FEATURE_NO_TITLE);
                w.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
                w.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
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
            setCancelable(true);
            setCanceledOnTouchOutside(true);

            FrameLayout root = new FrameLayout(activity);
            root.setLayoutParams(new ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            root.setClipChildren(false);
            root.setClipToPadding(false);

            // Transparent tap-outside scrim to match original popover behavior (no dim overlay)
            mScrim = new View(activity);
            mScrim.setContentDescription("composer_plus_scrim");
            mScrim.setBackgroundColor(Color.TRANSPARENT);
            mScrim.setOnClickListener(v -> dismissAnimated(null));
            root.addView(mScrim, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            mSheet = new LinearLayout(activity);
            mSheet.setOrientation(LinearLayout.VERTICAL);
            mSheet.setContentDescription("composer_plus_sheet");
            mSheet.setBackground(makePopoverBackground(activity, mPalette));
            mSheet.setElevation(UiChrome.dp(activity, 18));
            if (Build.VERSION.SDK_INT >= 28) {
                mSheet.setOutlineAmbientShadowColor(mPalette.dark ? 0x99000000 : 0x24000000);
                mSheet.setOutlineSpotShadowColor(mPalette.dark ? 0xCC000000 : 0x38000000);
            }
            mSheet.setClipToOutline(true);
            mSheet.setClickable(true);
            mSheet.setPadding(0, UiChrome.dp(activity, 8), 0, UiChrome.dp(activity, 8));

            // 1. Original Level-1 items in exact visual order & lightweight style
            mSheet.addView(makeMenuRow(
                    activity,
                    "composer_plus_files",
                    ICON_FILES,
                    Localize.t(activity, "选择文件", "Choose files"),
                    null,
                    null,
                    () -> dismissAnimated(() -> mListener.onNativeAttachOption("files"))
            ));
            mSheet.addView(makeMenuRow(
                    activity,
                    "composer_plus_camera",
                    ICON_CAMERA,
                    Localize.t(activity, "拍照", "Take photo"),
                    null,
                    null,
                    () -> dismissAnimated(() -> mListener.onNativeAttachOption("camera"))
            ));
            mSheet.addView(makeMenuRow(
                    activity,
                    "composer_plus_photos",
                    ICON_PHOTOS,
                    Localize.t(activity, "照片或视频", "Photos or videos"),
                    null,
                    null,
                    () -> dismissAnimated(() -> mListener.onNativeAttachOption("photos"))
            ));

            // 2. Hairline divider + Plugins subheading + lightweight plugin items
            addSectionDivider(activity, mSheet);

            TextView secLabel = new TextView(activity);
            secLabel.setContentDescription("composer_plus_plugins_heading");
            secLabel.setText(Localize.t(activity, "插件", "Plugins"));
            secLabel.setTextColor(mPalette.textSecondary);
            secLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            secLabel.setTypeface(Typeface.DEFAULT_BOLD);
            secLabel.setPadding(UiChrome.dp(activity, 22), UiChrome.dp(activity, 2),
                    UiChrome.dp(activity, 22), UiChrome.dp(activity, 2));
            mSheet.addView(secLabel);

            mPluginScroll = new ScrollView(activity);
            mPluginScroll.setLayoutParams(new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            mPluginScroll.setOverScrollMode(View.OVER_SCROLL_NEVER);

            mPluginsGroup = new LinearLayout(activity);
            mPluginsGroup.setOrientation(LinearLayout.VERTICAL);
            mPluginScroll.addView(mPluginsGroup);
            mSheet.addView(mPluginScroll);

            // 3. Hairline divider + Marketplace entry
            addSectionDivider(activity, mSheet);
            mSheet.addView(makeMenuRow(
                    activity,
                    "composer_plus_open_marketplace",
                    ICON_STORE,
                    Localize.t(activity, "插件市场", "Plugin Marketplace"),
                    null,
                    null,
                    () -> dismissAnimated(mListener::onOpenMarketplace)
            ));

            int screenW = activity.getResources().getDisplayMetrics().widthPixels;
            int popW = Math.min(UiChrome.dp(activity, 266), Math.round(screenW * 0.72f));
            FrameLayout.LayoutParams slp = new FrameLayout.LayoutParams(
                    popW, ViewGroup.LayoutParams.WRAP_CONTENT);
            slp.gravity = Gravity.BOTTOM | Gravity.START;
            applyPopoverPosition(slp, 0, 0);
            root.addView(mSheet, slp);

            applySystemInsets(root, slp);
            setContentView(root);

            if (w != null && Build.VERSION.SDK_INT >= 30) {
                try {
                    WindowInsetsController ctrl = w.getInsetsController();
                    if (ctrl != null) {
                        int lightNav = WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                        ctrl.setSystemBarsAppearance(mPalette.dark ? 0 : lightNav, lightNav);
                    }
                } catch (Throwable ignored) {}
            }

            List<PluginOption> cached = sCachedOptions;
            renderPluginRows(cached, cached.isEmpty());
            refreshPluginsLive();

            mSheet.setVisibility(View.INVISIBLE);
            mSheet.getViewTreeObserver().addOnPreDrawListener(new ViewTreeObserver.OnPreDrawListener() {
                @Override
                public boolean onPreDraw() {
                    mSheet.getViewTreeObserver().removeOnPreDrawListener(this);
                    int wPx = Math.max(1, mSheet.getWidth());
                    int hPx = Math.max(1, mSheet.getHeight());
                    mSheet.setPivotX(wPx * 0.14f);
                    mSheet.setPivotY(hPx);
                    mSheet.setScaleX(0.92f);
                    mSheet.setScaleY(0.92f);
                    mSheet.setTranslationY(UiChrome.dp(activity, 10));
                    mSheet.setAlpha(0f);
                    mSheet.setVisibility(View.VISIBLE);

                    ObjectAnimator sx = ObjectAnimator.ofFloat(mSheet, View.SCALE_X, 0.92f, 1f);
                    ObjectAnimator sy = ObjectAnimator.ofFloat(mSheet, View.SCALE_Y, 0.92f, 1f);
                    ObjectAnimator ty = ObjectAnimator.ofFloat(mSheet, View.TRANSLATION_Y, UiChrome.dp(activity, 10), 0f);
                    ObjectAnimator alpha = ObjectAnimator.ofFloat(mSheet, View.ALPHA, 0f, 1f);

                    AnimatorSet set = new AnimatorSet();
                    set.playTogether(sx, sy, ty, alpha);
                    set.setDuration(175L);
                    set.setInterpolator(new PathInterpolator(0.2f, 0.9f, 0.2f, 1.0f));
                    set.start();
                    return true;
                }
            });
        }

        private void applyPopoverPosition(FrameLayout.LayoutParams slp, int leftBarInset, int bottomBarInset) {
            int screenW = mActivity.getResources().getDisplayMetrics().widthPixels;
            int screenH = mActivity.getResources().getDisplayMetrics().heightPixels;
            View decor = mActivity.getWindow() != null ? mActivity.getWindow().getDecorView() : null;
            if (decor != null && decor.getHeight() > 0) screenH = decor.getHeight();

            int fallbackLeft = leftBarInset + UiChrome.dp(mActivity, 16);
            int leftMargin = fallbackLeft;
            if (mAnchorRect != null && mAnchorRect.left > 0) {
                // Align popover card left edge cleanly with composer pill / + icon container
                leftMargin = Math.max(leftBarInset + UiChrome.dp(mActivity, 12),
                        Math.min(screenW - slp.width - UiChrome.dp(mActivity, 12),
                                mAnchorRect.left - UiChrome.dp(mActivity, 6)));
            }
            slp.leftMargin = leftMargin;

            int minBottom = bottomBarInset + UiChrome.dp(mActivity, 76);
            int bottomMargin = bottomBarInset + UiChrome.dp(mActivity, 82);
            if (mAnchorRect != null && mAnchorRect.top > 0) {
                bottomMargin = Math.max(minBottom, (screenH - mAnchorRect.top) + UiChrome.dp(mActivity, 16));
            }
            slp.bottomMargin = bottomMargin;
        }

        private void addSectionDivider(Context ctx, LinearLayout parent) {
            View divider = new View(ctx);
            LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, UiChrome.dp(ctx, 0.7f)));
            dlp.leftMargin = UiChrome.dp(ctx, 20);
            dlp.rightMargin = UiChrome.dp(ctx, 20);
            dlp.topMargin = UiChrome.dp(ctx, 4);
            dlp.bottomMargin = UiChrome.dp(ctx, 6);
            divider.setLayoutParams(dlp);
            divider.setBackgroundColor(mPalette.dark ? 0x1FFFFFFF : 0x12000000);
            parent.addView(divider);
        }

        private void refreshPluginsLive() {
            new Thread(() -> {
                try {
                    JSONObject res = HostApiClient.getPlugins(mActivity);
                    List<PluginOption> parsed = parsePlugins(res);
                    sCachedOptions = parsed;
                    sCachedAtMs = System.currentTimeMillis();
                    mActivity.runOnUiThread(() -> {
                        if (!mDismissing && isShowing() && !mActivity.isFinishing()) {
                            renderPluginRows(parsed, false);
                        }
                    });
                } catch (Throwable ignored) {
                    mActivity.runOnUiThread(() -> {
                        if (!mDismissing && isShowing() && !mActivity.isFinishing() && sCachedOptions.isEmpty()) {
                            renderPluginRows(Collections.emptyList(), false);
                        }
                    });
                }
            }, "rokbot-composer-plugins-live").start();
        }

        private void renderPluginRows(List<PluginOption> options, boolean loading) {
            mPluginsGroup.removeAllViews();
            if (options == null || options.isEmpty()) {
                TextView emptyTv = new TextView(mActivity);
                emptyTv.setText(loading
                        ? Localize.t(mActivity, "正在加载插件…", "Loading plugins…")
                        : Localize.t(mActivity, "暂无可用插件", "No plugins available"));
                emptyTv.setTextColor(mPalette.textSecondary);
                emptyTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
                emptyTv.setPadding(UiChrome.dp(mActivity, 22), UiChrome.dp(mActivity, 10),
                        UiChrome.dp(mActivity, 22), UiChrome.dp(mActivity, 10));
                mPluginsGroup.addView(emptyTv);
                return;
            }

            int limit = Math.min(options.size(), 5);
            if (limit > 3) {
                LinearLayout.LayoutParams sp = (LinearLayout.LayoutParams) mPluginScroll.getLayoutParams();
                sp.height = UiChrome.dp(mActivity, 150);
                mPluginScroll.setLayoutParams(sp);
            }
            for (int i = 0; i < limit; i++) {
                PluginOption opt = options.get(i);
                String displayTitle = resolveDisplayName(mActivity, opt);
                int iconKind = PluginModel.CODING_AGENTS_ID.equals(opt.id) ? ICON_TERMINAL : ICON_PLUGIN;

                String uiBtnText = null;
                Runnable onUiClick = null;
                if (opt.hasUi) {
                    uiBtnText = PluginModel.CODING_AGENTS_ID.equals(opt.id)
                            ? Localize.t(mActivity, "工作台", "Workbench")
                            : Localize.t(mActivity, "打开", "Open");
                    onUiClick = () -> dismissAnimated(() -> mListener.onOpenPluginUi(opt.id, opt.machineId));
                }

                mPluginsGroup.addView(makeMenuRow(
                        mActivity,
                        "composer_plus_plugin_" + opt.id,
                        iconKind,
                        displayTitle,
                        uiBtnText,
                        onUiClick,
                        () -> dismissAnimated(() -> mListener.onInsertPluginReference(opt, displayTitle))
                ));
            }
        }

        private void applySystemInsets(View root, FrameLayout.LayoutParams slp) {
            if (Build.VERSION.SDK_INT >= 30) {
                root.setOnApplyWindowInsetsListener((v, insets) -> {
                    Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    applyPopoverPosition(slp, bars.left, bars.bottom);
                    mSheet.setLayoutParams(slp);
                    return WindowInsets.CONSUMED;
                });
                root.requestApplyInsets();
            } else {
                int resId = mActivity.getResources().getIdentifier("navigation_bar_height", "dimen", "android");
                int navH = resId > 0 ? mActivity.getResources().getDimensionPixelSize(resId) : 0;
                applyPopoverPosition(slp, 0, navH);
                mSheet.setLayoutParams(slp);
            }
        }

        private View makeMenuRow(Context ctx, String contentDesc, int iconKind,
                                 String titleText, String secondaryLabel, Runnable onSecondary,
                                 Runnable onClick) {
            LinearLayout row = new LinearLayout(ctx);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setContentDescription(contentDesc);
            row.setMinimumHeight(UiChrome.dp(ctx, 48));
            row.setPadding(UiChrome.dp(ctx, 22), UiChrome.dp(ctx, 11), UiChrome.dp(ctx, 18), UiChrome.dp(ctx, 11));
            row.setClickable(true);
            row.setFocusable(true);
            row.setBackground(new RippleDrawable(
                    ColorStateList.valueOf((mPalette.textPrimary & 0x00FFFFFF) | 0x14000000),
                    null,
                    new ColorDrawable(0xFFFFFFFF)));
            row.setOnClickListener(v -> onClick.run());

            int iconColor = mPalette.dark ? 0xFFAEAEB2 : 0xFF6B6B70;
            int iconSize = UiChrome.dp(ctx, 21);
            ImageView iconView = new ImageView(ctx);
            LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(iconSize, iconSize);
            ilp.rightMargin = UiChrome.dp(ctx, 15);
            iconView.setLayoutParams(ilp);
            iconView.setScaleType(ImageView.ScaleType.CENTER);
            iconView.setImageDrawable(new SheetIconDrawable(iconKind, iconColor, iconSize, UiChrome.dp(ctx, 1.55f)));
            row.addView(iconView);

            TextView titleTv = new TextView(ctx);
            titleTv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            titleTv.setText(titleText);
            titleTv.setTextColor(mPalette.textPrimary);
            titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.8f);
            titleTv.setSingleLine(true);
            titleTv.setEllipsize(TextUtils.TruncateAt.END);
            row.addView(titleTv);

            if (secondaryLabel != null && onSecondary != null) {
                TextView pill = new TextView(ctx);
                pill.setText(secondaryLabel);
                pill.setContentDescription(contentDesc.replace("composer_plus_plugin_", "composer_plus_open_ui_"));
                pill.setTextColor(mPalette.textSecondary);
                pill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
                pill.setPadding(UiChrome.dp(ctx, 10), UiChrome.dp(ctx, 4.5f),
                        UiChrome.dp(ctx, 10), UiChrome.dp(ctx, 4.5f));
                pill.setBackground(UiChrome.roundRect(
                        mPalette.dark ? 0xFF303038 : 0xFFF3F4F6,
                        UiChrome.dp(ctx, 999),
                        mPalette.dark ? 0x28FFFFFF : 0x14000000,
                        Math.max(1, UiChrome.dp(ctx, 0.7f))));
                LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                plp.leftMargin = UiChrome.dp(ctx, 8);
                pill.setLayoutParams(plp);
                pill.setClickable(true);
                pill.setOnClickListener(v -> onSecondary.run());
                row.addView(pill);
            }
            return row;
        }

        private void dismissAnimated(Runnable afterDismiss) {
            if (mDismissing) {
                if (afterDismiss != null) mPendingAction = afterDismiss;
                return;
            }
            mDismissing = true;
            mPendingAction = afterDismiss;

            ObjectAnimator sx = ObjectAnimator.ofFloat(mSheet, View.SCALE_X, mSheet.getScaleX(), 0.94f);
            ObjectAnimator sy = ObjectAnimator.ofFloat(mSheet, View.SCALE_Y, mSheet.getScaleY(), 0.94f);
            ObjectAnimator ty = ObjectAnimator.ofFloat(mSheet, View.TRANSLATION_Y, mSheet.getTranslationY(), UiChrome.dp(mActivity, 6));
            ObjectAnimator alpha = ObjectAnimator.ofFloat(mSheet, View.ALPHA, mSheet.getAlpha(), 0f);

            AnimatorSet set = new AnimatorSet();
            set.playTogether(sx, sy, ty, alpha);
            set.setDuration(120L);
            set.setInterpolator(new AccelerateInterpolator(1.2f));
            set.addListener(new AnimatorListenerAdapter() {
                @Override public void onAnimationEnd(Animator animation) { finishDismiss(); }
                @Override public void onAnimationCancel(Animator animation) { finishDismiss(); }
            });
            set.start();
        }

        private void finishDismiss() {
            try { SheetDialog.super.dismiss(); } catch (Throwable ignored) {}
            Runnable act = mPendingAction;
            mPendingAction = null;
            if (act != null && !mActivity.isFinishing() && !mActivity.isDestroyed()) {
                act.run();
            }
        }

        @Override public void cancel() { dismissAnimated(null); }
        @Override public void dismiss() { dismissAnimated(null); }

        private static Drawable makePopoverBackground(Context ctx, UiChrome.Palette p) {
            android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
            bg.setShape(android.graphics.drawable.GradientDrawable.RECTANGLE);
            bg.setColor(p.dark ? 0xFF232329 : 0xFFFFFFFF);
            bg.setStroke(Math.max(1, UiChrome.dp(ctx, 0.7f)), p.dark ? 0x26FFFFFF : 0x12000000);
            bg.setCornerRadius(UiChrome.dp(ctx, 22));
            return bg;
        }

        private static final class SheetIconDrawable extends Drawable {
            private final int mKind;
            private final int mSize;
            private final Paint mPaint;

            SheetIconDrawable(int kind, int color, int sizePx, float strokeWidth) {
                mKind = kind;
                mSize = sizePx;
                mPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
                mPaint.setColor(color);
                mPaint.setStyle(Paint.Style.STROKE);
                mPaint.setStrokeWidth(strokeWidth);
                mPaint.setStrokeCap(Paint.Cap.ROUND);
                mPaint.setStrokeJoin(Paint.Join.ROUND);
            }

            @Override
            public void draw(Canvas canvas) {
                android.graphics.Rect b = getBounds();
                float s = Math.min(b.width(), b.height());
                float ox = b.exactCenterX() - s / 2f;
                float oy = b.exactCenterY() - s / 2f;
                float u = s / 24f;

                if (mKind == ICON_PHOTOS) {
                    RectF frame = new RectF(ox + 3.2f * u, oy + 4.2f * u, ox + 20.8f * u, oy + 19.8f * u);
                    canvas.drawRoundRect(frame, 3.2f * u, 3.2f * u, mPaint);
                    canvas.drawCircle(ox + 8.6f * u, oy + 9.2f * u, 1.55f * u, mPaint);
                    Path hill = new Path();
                    hill.moveTo(ox + 5.2f * u, oy + 17.5f * u);
                    hill.lineTo(ox + 10.2f * u, oy + 12.6f * u);
                    hill.lineTo(ox + 14.0f * u, oy + 16.0f * u);
                    hill.lineTo(ox + 16.8f * u, oy + 13.5f * u);
                    hill.lineTo(ox + 19.6f * u, oy + 17.5f * u);
                    canvas.drawPath(hill, mPaint);
                } else if (mKind == ICON_CAMERA) {
                    Path body = new Path();
                    body.moveTo(ox + 4.5f * u, oy + 8.0f * u);
                    body.lineTo(ox + 7.8f * u, oy + 8.0f * u);
                    body.lineTo(ox + 9.4f * u, oy + 5.2f * u);
                    body.lineTo(ox + 14.6f * u, oy + 5.2f * u);
                    body.lineTo(ox + 16.2f * u, oy + 8.0f * u);
                    body.lineTo(ox + 19.5f * u, oy + 8.0f * u);
                    body.quadTo(ox + 21.0f * u, oy + 8.0f * u, ox + 21.0f * u, oy + 9.5f * u);
                    body.lineTo(ox + 21.0f * u, oy + 17.8f * u);
                    body.quadTo(ox + 21.0f * u, oy + 19.3f * u, ox + 19.5f * u, oy + 19.3f * u);
                    body.lineTo(ox + 4.5f * u, oy + 19.3f * u);
                    body.quadTo(ox + 3.0f * u, oy + 19.3f * u, ox + 3.0f * u, oy + 17.8f * u);
                    body.lineTo(ox + 3.0f * u, oy + 9.5f * u);
                    body.quadTo(ox + 3.0f * u, oy + 8.0f * u, ox + 4.5f * u, oy + 8.0f * u);
                    body.close();
                    canvas.drawPath(body, mPaint);
                    canvas.drawCircle(ox + 12f * u, oy + 13.6f * u, 3.2f * u, mPaint);
                } else if (mKind == ICON_FILES) {
                    // Rounded folder outline matching native "选择文件" icon
                    Path folder = new Path();
                    folder.moveTo(ox + 4.5f * u, oy + 5.2f * u);
                    folder.lineTo(ox + 9.6f * u, oy + 5.2f * u);
                    folder.lineTo(ox + 11.6f * u, oy + 7.6f * u);
                    folder.lineTo(ox + 19.3f * u, oy + 7.6f * u);
                    folder.quadTo(ox + 21.0f * u, oy + 7.6f * u, ox + 21.0f * u, oy + 9.3f * u);
                    folder.lineTo(ox + 21.0f * u, oy + 17.5f * u);
                    folder.quadTo(ox + 21.0f * u, oy + 19.2f * u, ox + 19.3f * u, oy + 19.2f * u);
                    folder.lineTo(ox + 4.7f * u, oy + 19.2f * u);
                    folder.quadTo(ox + 3.0f * u, oy + 19.2f * u, ox + 3.0f * u, oy + 17.5f * u);
                    folder.lineTo(ox + 3.0f * u, oy + 6.9f * u);
                    folder.quadTo(ox + 3.0f * u, oy + 5.2f * u, ox + 4.5f * u, oy + 5.2f * u);
                    folder.close();
                    canvas.drawPath(folder, mPaint);
                } else if (mKind == ICON_TERMINAL) {
                    RectF box = new RectF(ox + 3f * u, oy + 4.5f * u, ox + 21f * u, oy + 19.5f * u);
                    canvas.drawRoundRect(box, 3f * u, 3f * u, mPaint);
                    Path chev = new Path();
                    chev.moveTo(ox + 7f * u, oy + 9.2f * u);
                    chev.lineTo(ox + 10.5f * u, oy + 12f * u);
                    chev.lineTo(ox + 7f * u, oy + 14.8f * u);
                    canvas.drawPath(chev, mPaint);
                    canvas.drawLine(ox + 12.5f * u, oy + 14.8f * u, ox + 17f * u, oy + 14.8f * u, mPaint);
                } else if (mKind == ICON_STORE) {
                    RectF r1 = new RectF(ox + 4f * u, oy + 4f * u, ox + 10.5f * u, oy + 10.5f * u);
                    RectF r2 = new RectF(ox + 13.5f * u, oy + 4f * u, ox + 20f * u, oy + 10.5f * u);
                    RectF r3 = new RectF(ox + 4f * u, oy + 13.5f * u, ox + 10.5f * u, oy + 20f * u);
                    RectF r4 = new RectF(ox + 13.5f * u, oy + 13.5f * u, ox + 20f * u, oy + 20f * u);
                    canvas.drawRoundRect(r1, 2f * u, 2f * u, mPaint);
                    canvas.drawRoundRect(r2, 2f * u, 2f * u, mPaint);
                    canvas.drawRoundRect(r3, 2f * u, 2f * u, mPaint);
                    canvas.drawRoundRect(r4, 2f * u, 2f * u, mPaint);
                } else {
                    Path star = new Path();
                    star.moveTo(ox + 12f * u, oy + 3f * u);
                    star.lineTo(ox + 14.5f * u, oy + 9.2f * u);
                    star.lineTo(ox + 21f * u, oy + 12f * u);
                    star.lineTo(ox + 14.5f * u, oy + 14.8f * u);
                    star.lineTo(ox + 12f * u, oy + 21f * u);
                    star.lineTo(ox + 9.5f * u, oy + 14.8f * u);
                    star.lineTo(ox + 3f * u, oy + 12f * u);
                    star.lineTo(ox + 9.5f * u, oy + 9.2f * u);
                    star.close();
                    canvas.drawPath(star, mPaint);
                }
            }

            @Override public int getIntrinsicWidth() { return mSize; }
            @Override public int getIntrinsicHeight() { return mSize; }
            @Override public void setAlpha(int alpha) { mPaint.setAlpha(alpha); }
            @Override public void setColorFilter(ColorFilter cf) { mPaint.setColorFilter(cf); }
            @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
        }
    }
}
