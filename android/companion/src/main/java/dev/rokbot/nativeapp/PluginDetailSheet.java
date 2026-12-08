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
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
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
import android.widget.TextView;

import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.List;

/**
 * Native bottom sheet displaying plugin details when tapping a styled `@plugin` hyperlink
 * inside the chat composer (or chat message).
 */
final class PluginDetailSheet {
    interface Listener {
        void onOpenUi(ComposerPlusSheet.PluginOption option);
        void onRemoveMention(ComposerPlusSheet.PluginOption option);
        void onOpenSettings();
    }

    private static WeakReference<DetailDialog> sActive = new WeakReference<>(null);

    private PluginDetailSheet() {}

    static void show(Activity activity, ComposerPlusSheet.PluginOption option, Listener listener) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed() || option == null || listener == null) {
            return;
        }
        DetailDialog prev = sActive.get();
        if (prev != null && prev.isShowing()) {
            try { prev.dismiss(); } catch (Throwable ignored) {}
        }
        DetailDialog dlg = new DetailDialog(activity, option, listener);
        sActive = new WeakReference<>(dlg);
        dlg.show();
    }

    private static final class DetailDialog extends Dialog {
        private final Activity mActivity;
        private final UiChrome.Palette mPalette;
        private final View mScrim;
        private final LinearLayout mSheet;
        private final int mBaseBottomPad;
        private boolean mDismissing = false;
        private Runnable mPendingAction = null;

        private float mDownRawY;
        private boolean mDragging = false;
        private VelocityTracker mVelocityTracker;
        private final int mTouchSlop;

        DetailDialog(Activity activity, ComposerPlusSheet.PluginOption option, Listener listener) {
            super(activity, android.R.style.Theme_Translucent_NoTitleBar);
            mActivity = activity;
            mPalette = UiChrome.palette(activity);
            mTouchSlop = ViewConfiguration.get(activity).getScaledTouchSlop();
            mBaseBottomPad = UiChrome.dp(activity, 20);

            Window w = getWindow();
            if (w != null) {
                w.requestFeature(Window.FEATURE_NO_TITLE);
                w.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
                w.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
                w.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
                w.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
                w.setStatusBarColor(Color.TRANSPARENT);
                w.setNavigationBarColor(Color.TRANSPARENT);
                if (Build.VERSION.SDK_INT >= 30) w.setDecorFitsSystemWindows(false);
                if (Build.VERSION.SDK_INT >= 29) w.setNavigationBarContrastEnforced(false);
            }
            setCancelable(true);
            setCanceledOnTouchOutside(true);

            FrameLayout root = new FrameLayout(activity);
            root.setLayoutParams(new ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            mScrim = new View(activity);
            mScrim.setContentDescription("plugin_detail_scrim");
            mScrim.setBackgroundColor(mPalette.dark ? 0x8A000000 : 0x66000000);
            mScrim.setAlpha(0f);
            mScrim.setOnClickListener(v -> dismissAnimated(null));
            root.addView(mScrim, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            mSheet = new SheetContainer(activity);
            mSheet.setOrientation(LinearLayout.VERTICAL);
            mSheet.setContentDescription("plugin_detail_sheet");
            mSheet.setBackground(makeSheetBackground(activity, mPalette));
            mSheet.setElevation(UiChrome.dp(activity, 16));
            mSheet.setClickable(true);
            mSheet.setPadding(0, UiChrome.dp(activity, 10), 0, mBaseBottomPad);

            View handle = new View(activity);
            handle.setContentDescription("plugin_detail_handle");
            handle.setBackground(UiChrome.roundRect(
                    mPalette.dark ? 0xFF4B4B55 : 0xFFD4D4D8,
                    UiChrome.dp(activity, 2.5f), 0, 0));
            LinearLayout.LayoutParams hlp = new LinearLayout.LayoutParams(
                    UiChrome.dp(activity, 38), UiChrome.dp(activity, 4.5f));
            hlp.gravity = Gravity.CENTER_HORIZONTAL;
            hlp.bottomMargin = UiChrome.dp(activity, 14);
            mSheet.addView(handle, hlp);

            // Header row: vector icon + localized title + status pills
            LinearLayout head = new LinearLayout(activity);
            head.setOrientation(LinearLayout.HORIZONTAL);
            head.setGravity(Gravity.CENTER_VERTICAL);
            head.setPadding(UiChrome.dp(activity, 20), 0, UiChrome.dp(activity, 20), UiChrome.dp(activity, 12));

            ImageView iconBadge = new ImageView(activity);
            int iconSize = UiChrome.dp(activity, 48);
            LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(iconSize, iconSize);
            ilp.rightMargin = UiChrome.dp(activity, 14);
            iconBadge.setLayoutParams(ilp);
            iconBadge.setScaleType(ImageView.ScaleType.CENTER);
            iconBadge.setBackground(UiChrome.roundRect(
                    mPalette.dark ? 0xFF282832 : 0xFFF2F5FA,
                    UiChrome.dp(activity, 14),
                    mPalette.border,
                    Math.max(1, UiChrome.dp(activity, 0.8f))));
            iconBadge.setImageDrawable(new PluginBadgeDrawable(
                    PluginModel.CODING_AGENTS_ID.equals(option.id),
                    mPalette.blueAccent,
                    UiChrome.dp(activity, 22),
                    UiChrome.dp(activity, 1.9f)));
            head.addView(iconBadge);

            LinearLayout titleCol = new LinearLayout(activity);
            titleCol.setOrientation(LinearLayout.VERTICAL);
            titleCol.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

            TextView titleTv = new TextView(activity);
            titleTv.setContentDescription("plugin_detail_title");
            titleTv.setText(ComposerPlusSheet.resolveDisplayName(activity, option));
            titleTv.setTextColor(mPalette.textPrimary);
            titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18.5f);
            titleTv.setTypeface(Typeface.DEFAULT_BOLD);
            titleCol.addView(titleTv);

            TextView idTv = new TextView(activity);
            StringBuilder subMeta = new StringBuilder("@" + option.id + " · v" + option.version);
            if (!option.author.isEmpty()) subMeta.append(" · ").append(option.author);
            idTv.setText(subMeta.toString());
            idTv.setTextColor(mPalette.textSecondary);
            idTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            idTv.setPadding(0, UiChrome.dp(activity, 2), 0, 0);
            titleCol.addView(idTv);
            head.addView(titleCol);

            TextView statusPill = new TextView(activity);
            statusPill.setText(option.running
                    ? Localize.t(activity, "运行中", "Running")
                    : Localize.t(activity, "已启用", "Enabled"));
            statusPill.setTextColor(mPalette.success);
            statusPill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            statusPill.setTypeface(Typeface.DEFAULT_BOLD);
            statusPill.setPadding(UiChrome.dp(activity, 10), UiChrome.dp(activity, 4),
                    UiChrome.dp(activity, 10), UiChrome.dp(activity, 4));
            statusPill.setBackground(UiChrome.roundRect(
                    mPalette.dark ? 0x224ADE80 : 0x1816A34A,
                    UiChrome.dp(activity, 999), 0, 0));
            head.addView(statusPill);
            mSheet.addView(head);

            // Description card
            LinearLayout infoCard = new LinearLayout(activity);
            infoCard.setOrientation(LinearLayout.VERTICAL);
            LinearLayout.LayoutParams icLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            icLp.leftMargin = UiChrome.dp(activity, 16);
            icLp.rightMargin = UiChrome.dp(activity, 16);
            icLp.bottomMargin = UiChrome.dp(activity, 14);
            infoCard.setLayoutParams(icLp);
            infoCard.setPadding(UiChrome.dp(activity, 14), UiChrome.dp(activity, 12),
                    UiChrome.dp(activity, 14), UiChrome.dp(activity, 12));
            infoCard.setBackground(UiChrome.roundRect(
                    mPalette.dark ? 0xFF25252B : 0xFFF7F7F9,
                    UiChrome.dp(activity, 16),
                    mPalette.border,
                    Math.max(1, UiChrome.dp(activity, 0.8f))));

            TextView descTv = new TextView(activity);
            descTv.setContentDescription("plugin_detail_desc");
            String descText = resolveFullDescription(activity, option);
            descTv.setText(descText);
            descTv.setTextColor(mPalette.textPrimary);
            descTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
            descTv.setLineSpacing(0f, 1.25f);
            infoCard.addView(descTv);

            List<String> chips = new ArrayList<>(option.engines);
            if (chips.isEmpty() && !option.category.isEmpty()) chips.add(option.category);
            if (option.experimental) chips.add(Localize.t(activity, "实验性质", "Experimental"));
            if (option.thirdParty) chips.add(Localize.t(activity, "第三方扩展", "Third-party"));
            if (!chips.isEmpty()) {
                LinearLayout chipRow = new LinearLayout(activity);
                chipRow.setOrientation(LinearLayout.HORIZONTAL);
                chipRow.setPadding(0, UiChrome.dp(activity, 10), 0, 0);
                for (int i = 0; i < Math.min(chips.size(), 4); i++) {
                    TextView chip = new TextView(activity);
                    chip.setText(chips.get(i));
                    chip.setTextColor(mPalette.textSecondary);
                    chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
                    chip.setPadding(UiChrome.dp(activity, 9), UiChrome.dp(activity, 4),
                            UiChrome.dp(activity, 9), UiChrome.dp(activity, 4));
                    chip.setBackground(UiChrome.roundRect(
                            mPalette.bgCard,
                            UiChrome.dp(activity, 999),
                            mPalette.border,
                            Math.max(1, UiChrome.dp(activity, 0.7f))));
                    LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                    if (i > 0) clp.leftMargin = UiChrome.dp(activity, 6);
                    chipRow.addView(chip, clp);
                }
                infoCard.addView(chipRow);
            }
            mSheet.addView(infoCard);

            // Primary action if plugin has UI
            if (option.hasUi) {
                TextView openBtn = new TextView(activity);
                openBtn.setContentDescription("plugin_detail_open_ui");
                openBtn.setText(PluginModel.CODING_AGENTS_ID.equals(option.id)
                        ? Localize.t(activity, "打开编码工作台", "Open Coding Workbench")
                        : Localize.t(activity, "打开插件界面", "Open Plugin UI"));
                openBtn.setGravity(Gravity.CENTER);
                openBtn.setTextColor(mPalette.accentText);
                openBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
                openBtn.setTypeface(Typeface.DEFAULT_BOLD);
                openBtn.setPadding(UiChrome.dp(activity, 16), UiChrome.dp(activity, 13),
                        UiChrome.dp(activity, 16), UiChrome.dp(activity, 13));
                openBtn.setBackground(UiChrome.roundRect(mPalette.accent, UiChrome.dp(activity, 14), 0, 0));
                LinearLayout.LayoutParams obLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                obLp.leftMargin = UiChrome.dp(activity, 16);
                obLp.rightMargin = UiChrome.dp(activity, 16);
                obLp.bottomMargin = UiChrome.dp(activity, 10);
                openBtn.setLayoutParams(obLp);
                openBtn.setClickable(true);
                openBtn.setOnClickListener(v -> dismissAnimated(() -> listener.onOpenUi(option)));
                mSheet.addView(openBtn);
            }

            // Secondary row: Remove mention + Plugin Settings
            LinearLayout secRow = new LinearLayout(activity);
            secRow.setOrientation(LinearLayout.HORIZONTAL);
            LinearLayout.LayoutParams srLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            srLp.leftMargin = UiChrome.dp(activity, 16);
            srLp.rightMargin = UiChrome.dp(activity, 16);
            secRow.setLayoutParams(srLp);

            TextView removeBtn = makeSecondaryBtn(
                    activity,
                    "plugin_detail_remove_mention",
                    Localize.t(activity, "移除引用", "Remove Mention"),
                    mPalette.danger,
                    () -> dismissAnimated(() -> listener.onRemoveMention(option))
            );
            LinearLayout.LayoutParams rmLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            rmLp.rightMargin = UiChrome.dp(activity, 6);
            secRow.addView(removeBtn, rmLp);

            TextView settingsBtn = makeSecondaryBtn(
                    activity,
                    "plugin_detail_open_settings",
                    Localize.t(activity, "插件设置与市场", "Plugin Settings"),
                    mPalette.textPrimary,
                    () -> dismissAnimated(listener::onOpenSettings)
            );
            LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            stLp.leftMargin = UiChrome.dp(activity, 6);
            secRow.addView(settingsBtn, stLp);
            mSheet.addView(secRow);

            FrameLayout.LayoutParams slp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            slp.gravity = Gravity.BOTTOM;
            root.addView(mSheet, slp);

            applyBottomInsets(root);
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

            mSheet.setVisibility(View.INVISIBLE);
            mSheet.getViewTreeObserver().addOnPreDrawListener(new ViewTreeObserver.OnPreDrawListener() {
                @Override
                public boolean onPreDraw() {
                    mSheet.getViewTreeObserver().removeOnPreDrawListener(this);
                    int h = mSheet.getHeight();
                    if (h <= 0) h = UiChrome.dp(activity, 320);
                    mSheet.setTranslationY(h);
                    mSheet.setVisibility(View.VISIBLE);
                    ObjectAnimator slideIn = ObjectAnimator.ofFloat(mSheet, View.TRANSLATION_Y, h, 0f);
                    slideIn.setDuration(230L);
                    slideIn.setInterpolator(new PathInterpolator(0.2f, 0.9f, 0.2f, 1.0f));
                    ObjectAnimator fadeIn = ObjectAnimator.ofFloat(mScrim, View.ALPHA, 0f, 1f);
                    fadeIn.setDuration(190L);
                    fadeIn.setInterpolator(new DecelerateInterpolator());
                    AnimatorSet set = new AnimatorSet();
                    set.playTogether(slideIn, fadeIn);
                    set.start();
                    return true;
                }
            });
        }

        private TextView makeSecondaryBtn(Context ctx, String desc, String label, int textColor, Runnable onClick) {
            TextView tv = new TextView(ctx);
            tv.setContentDescription(desc);
            tv.setText(label);
            tv.setGravity(Gravity.CENTER);
            tv.setTextColor(textColor);
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
            tv.setTypeface(Typeface.DEFAULT_BOLD);
            tv.setSingleLine(true);
            tv.setEllipsize(TextUtils.TruncateAt.END);
            tv.setPadding(UiChrome.dp(ctx, 12), UiChrome.dp(ctx, 11.5f),
                    UiChrome.dp(ctx, 12), UiChrome.dp(ctx, 11.5f));
            tv.setBackground(new RippleDrawable(
                    ColorStateList.valueOf((mPalette.textPrimary & 0x00FFFFFF) | 0x16000000),
                    UiChrome.roundRect(mPalette.bgSurface2, UiChrome.dp(ctx, 13), mPalette.border,
                            Math.max(1, UiChrome.dp(ctx, 0.8f))),
                    null));
            tv.setClickable(true);
            tv.setOnClickListener(v -> onClick.run());
            return tv;
        }

        private static String resolveFullDescription(Context ctx, ComposerPlusSheet.PluginOption opt) {
            if (PluginModel.CODING_AGENTS_ID.equals(opt.id)) {
                return Localize.t(ctx,
                        "在对话中直接引用此插件即可编排本机 Antigravity、Claude Code 与 Codex 会话，支持 Git Worktree、行级 Diff 批注与终端实时接力。",
                        "Mentioning this plugin lets your Bot orchestrate local Antigravity, Claude Code & Codex sessions with Worktree, Diff review, and Terminal.");
            }
            if ("cua-driver".equals(opt.id) || PluginModel.CUA_ID.equals(opt.id)) {
                return Localize.t(ctx,
                        "授权 Bot 识别桌面画面并执行键鼠点击与输入操作，辅助完成跨软件 GUI 自动化流程。",
                        "Enables desktop screen perception and mouse/keyboard control for cross-app GUI automation.");
            }
            String d = Localize.t(ctx, opt.descZh, opt.descEn);
            if (!d.isEmpty()) return d;
            return Localize.t(ctx, "已启用的 RokBot 扩展插件，可在对话中通过 @ 引用触发能力。", "Enabled RokBot plugin ready for @-mention invocation.");
        }

        private void applyBottomInsets(View root) {
            if (Build.VERSION.SDK_INT >= 30) {
                root.setOnApplyWindowInsetsListener((v, insets) -> {
                    Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    mSheet.setPadding(bars.left, UiChrome.dp(mActivity, 10), bars.right, mBaseBottomPad + bars.bottom);
                    return WindowInsets.CONSUMED;
                });
                root.requestApplyInsets();
            } else {
                int resId = mActivity.getResources().getIdentifier("navigation_bar_height", "dimen", "android");
                int navH = resId > 0 ? mActivity.getResources().getDimensionPixelSize(resId) : 0;
                mSheet.setPadding(0, UiChrome.dp(mActivity, 10), 0, mBaseBottomPad + navH);
            }
        }

        private void dismissAnimated(Runnable afterDismiss) {
            if (mDismissing) {
                if (afterDismiss != null) mPendingAction = afterDismiss;
                return;
            }
            mDismissing = true;
            mPendingAction = afterDismiss;

            int h = mSheet.getHeight();
            if (h <= 0) h = UiChrome.dp(mActivity, 320);

            ObjectAnimator slideOut = ObjectAnimator.ofFloat(mSheet, View.TRANSLATION_Y, mSheet.getTranslationY(), h);
            slideOut.setDuration(180L);
            slideOut.setInterpolator(new AccelerateInterpolator(1.3f));
            ObjectAnimator fadeOut = ObjectAnimator.ofFloat(mScrim, View.ALPHA, mScrim.getAlpha(), 0f);
            fadeOut.setDuration(170L);
            AnimatorSet set = new AnimatorSet();
            set.playTogether(slideOut, fadeOut);
            set.addListener(new AnimatorListenerAdapter() {
                @Override public void onAnimationEnd(Animator a) { finishDismiss(); }
                @Override public void onAnimationCancel(Animator a) { finishDismiss(); }
            });
            set.start();
        }

        private void finishDismiss() {
            try { DetailDialog.super.dismiss(); } catch (Throwable ignored) {}
            Runnable act = mPendingAction;
            mPendingAction = null;
            if (act != null && !mActivity.isFinishing() && !mActivity.isDestroyed()) {
                act.run();
            }
        }

        @Override public void cancel() { dismissAnimated(null); }
        @Override public void dismiss() { dismissAnimated(null); }

        private final class SheetContainer extends LinearLayout {
            SheetContainer(Context ctx) { super(ctx); }

            @Override
            public boolean onInterceptTouchEvent(MotionEvent ev) {
                if (mDismissing) return true;
                int action = ev.getActionMasked();
                if (action == MotionEvent.ACTION_DOWN) {
                    mDownRawY = ev.getRawY();
                    mDragging = false;
                } else if (action == MotionEvent.ACTION_MOVE) {
                    if (ev.getRawY() - mDownRawY > mTouchSlop) {
                        mDragging = true;
                        if (mVelocityTracker == null) mVelocityTracker = VelocityTracker.obtain();
                        mVelocityTracker.addMovement(ev);
                        return true;
                    }
                }
                return super.onInterceptTouchEvent(ev);
            }

            @Override
            public boolean onTouchEvent(MotionEvent ev) {
                if (mDismissing) return true;
                if (mVelocityTracker == null) mVelocityTracker = VelocityTracker.obtain();
                mVelocityTracker.addMovement(ev);
                switch (ev.getActionMasked()) {
                    case MotionEvent.ACTION_MOVE: {
                        float dy = Math.max(0f, ev.getRawY() - mDownRawY);
                        if (dy > mTouchSlop) mDragging = true;
                        if (mDragging) {
                            setTranslationY(dy);
                            mScrim.setAlpha(Math.max(0.15f, 1f - (dy / Math.max(1f, getHeight()))));
                        }
                        return true;
                    }
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL: {
                        if (mDragging) {
                            mVelocityTracker.computeCurrentVelocity(1000);
                            float vy = mVelocityTracker.getYVelocity();
                            float dy = getTranslationY();
                            if (dy > getHeight() * 0.30f || vy > 900f) {
                                dismissAnimated(null);
                            } else {
                                AnimatorSet back = new AnimatorSet();
                                back.playTogether(
                                        ObjectAnimator.ofFloat(this, View.TRANSLATION_Y, dy, 0f),
                                        ObjectAnimator.ofFloat(mScrim, View.ALPHA, mScrim.getAlpha(), 1f));
                                back.setDuration(180L);
                                back.start();
                            }
                        }
                        if (mVelocityTracker != null) {
                            mVelocityTracker.recycle();
                            mVelocityTracker = null;
                        }
                        mDragging = false;
                        return true;
                    }
                    default:
                        return super.onTouchEvent(ev);
                }
            }
        }

        private static Drawable makeSheetBackground(Context ctx, UiChrome.Palette p) {
            android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
            bg.setShape(android.graphics.drawable.GradientDrawable.RECTANGLE);
            bg.setColor(p.dark ? 0xFF1A1A1F : 0xFFFFFFFF);
            float r = UiChrome.dp(ctx, 24);
            bg.setCornerRadii(new float[]{r, r, r, r, 0f, 0f, 0f, 0f});
            return bg;
        }

        private static final class PluginBadgeDrawable extends Drawable {
            private final boolean mTerminal;
            private final int mSize;
            private final Paint mPaint;

            PluginBadgeDrawable(boolean terminal, int color, int sizePx, float stroke) {
                mTerminal = terminal;
                mSize = sizePx;
                mPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
                mPaint.setColor(color);
                mPaint.setStyle(Paint.Style.STROKE);
                mPaint.setStrokeWidth(stroke);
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
                if (mTerminal) {
                    canvas.drawRoundRect(new RectF(ox + 3f * u, oy + 4.5f * u, ox + 21f * u, oy + 19.5f * u), 3f * u, 3f * u, mPaint);
                    Path chev = new Path();
                    chev.moveTo(ox + 7f * u, oy + 9.2f * u);
                    chev.lineTo(ox + 10.5f * u, oy + 12f * u);
                    chev.lineTo(ox + 7f * u, oy + 14.8f * u);
                    canvas.drawPath(chev, mPaint);
                    canvas.drawLine(ox + 12.5f * u, oy + 14.8f * u, ox + 17f * u, oy + 14.8f * u, mPaint);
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
            @Override public void setAlpha(int a) { mPaint.setAlpha(a); }
            @Override public void setColorFilter(ColorFilter cf) { mPaint.setColorFilter(cf); }
            @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
        }
    }
}
