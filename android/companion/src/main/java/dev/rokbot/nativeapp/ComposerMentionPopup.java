package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.PopupWindow;
import android.widget.ScrollView;
import android.widget.TextView;

import java.lang.ref.WeakReference;
import java.util.List;

/**
 * Floating non-focusable `@` mention picker anchored dynamically above the chat composer EditText.
 * Tracks keyboard open/close transitions and layout changes in real time so the popup stays
 * cleanly pinned right above the input bar with zero Marketplace/attachment clutter.
 */
final class ComposerMentionPopup {
    interface Listener {
        void onSelectBot(ComposerPlusSheet.BotOption bot);
        void onSelectPlugin(ComposerPlusSheet.PluginOption option, String displayName);
        void onOpenPluginUi(ComposerPlusSheet.PluginOption option);
    }

    private static WeakReference<PopupController> sActive = new WeakReference<>(null);

    private ComposerMentionPopup() {}

    static boolean isShowing() {
        PopupController ctrl = sActive.get();
        return ctrl != null && ctrl.isShowing();
    }

    static boolean isPointInside(float rawX, float rawY) {
        PopupController ctrl = sActive.get();
        return ctrl != null && ctrl.isPointInside(rawX, rawY);
    }

    static void dismiss() {
        PopupController ctrl = sActive.get();
        if (ctrl != null) {
            ctrl.dismiss();
            sActive.clear();
        }
    }

    static void showOrUpdate(Activity activity, EditText anchor, String query,
                             List<ComposerPlusSheet.BotOption> bots,
                             List<ComposerPlusSheet.PluginOption> options,
                             Listener listener) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()
                || anchor == null || !anchor.isAttachedToWindow()) {
            dismiss();
            return;
        }
        boolean hasBots = bots != null && !bots.isEmpty();
        boolean hasPlugins = options != null && !options.isEmpty();
        if (!hasBots && !hasPlugins) {
            dismiss();
            return;
        }

        PopupController ctrl = sActive.get();
        if (ctrl != null && ctrl.isShowing() && ctrl.isSameAnchor(activity, anchor)) {
            ctrl.update(bots, options, listener);
            return;
        }
        if (ctrl != null) {
            ctrl.dismiss();
        }
        ctrl = new PopupController(activity, anchor, bots, options, listener);
        sActive = new WeakReference<>(ctrl);
        ctrl.show();
    }

    private static final class PopupController {
        private static final int ICON_TERMINAL = 1;
        private static final int ICON_PLUGIN = 2;

        private final Activity mActivity;
        private final WeakReference<EditText> mAnchorRef;
        private final WeakReference<View> mDecorRef;
        private final UiChrome.Palette mPalette;
        private final PopupWindow mPopup;
        private final LinearLayout mCard;
        private final ScrollView mScroll;
        private final LinearLayout mRowsGroup;
        private final int mPopWidth;
        private final int mMaxCardHeight;
        private Listener mListener;
        private boolean mDismissed = false;
        private int mLastX = Integer.MIN_VALUE;
        private int mLastY = Integer.MIN_VALUE;
        private int mLastH = Integer.MIN_VALUE;
        private static int sReactTestIdKey = -1;
        private final java.util.List<WeakReference<View>> mSuppressedRnMenus = new java.util.ArrayList<>();

        private final ViewTreeObserver.OnGlobalLayoutListener mGlobalLayoutListener;
        private final ViewTreeObserver.OnPreDrawListener mPreDrawListener;
        private final View.OnLayoutChangeListener mLayoutChangeListener;
        private final View.OnAttachStateChangeListener mAttachListener;

        PopupController(Activity activity, EditText anchor,
                        List<ComposerPlusSheet.BotOption> bots,
                        List<ComposerPlusSheet.PluginOption> options, Listener listener) {
            mActivity = activity;
            mAnchorRef = new WeakReference<>(anchor);
            View decor = activity.getWindow() != null ? activity.getWindow().getDecorView() : anchor.getRootView();
            mDecorRef = new WeakReference<>(decor);
            mPalette = UiChrome.palette(activity);
            mListener = listener;

            int screenW = activity.getResources().getDisplayMetrics().widthPixels;
            int screenH = activity.getResources().getDisplayMetrics().heightPixels;
            mPopWidth = Math.max(UiChrome.dp(activity, 260), screenW - UiChrome.dp(activity, 32));
            mMaxCardHeight = Math.max(UiChrome.dp(activity, 260), Math.round(screenH * 0.44f));

            mCard = new LinearLayout(activity);
            mCard.setOrientation(LinearLayout.VERTICAL);
            mCard.setContentDescription("composer_mention_popup");
            mCard.setBackground(makeCardBg(activity, mPalette));
            mCard.setElevation(UiChrome.dp(activity, 18));
            if (Build.VERSION.SDK_INT >= 28) {
                mCard.setOutlineAmbientShadowColor(mPalette.dark ? 0x99000000 : 0x24000000);
                mCard.setOutlineSpotShadowColor(mPalette.dark ? 0xCC000000 : 0x38000000);
            }
            mCard.setClipToOutline(true);
            mCard.setPadding(0, UiChrome.dp(activity, 6), 0, UiChrome.dp(activity, 6));

            mScroll = new ScrollView(activity);
            mScroll.setOverScrollMode(View.OVER_SCROLL_NEVER);
            mRowsGroup = new LinearLayout(activity);
            mRowsGroup.setOrientation(LinearLayout.VERTICAL);
            mScroll.addView(mRowsGroup);
            mCard.addView(mScroll, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            mPopup = new PopupWindow(mCard, mPopWidth, ViewGroup.LayoutParams.WRAP_CONTENT, false);
            mPopup.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            mPopup.setFocusable(false);
            mPopup.setOutsideTouchable(true);
            mPopup.setTouchable(true);
            mPopup.setInputMethodMode(PopupWindow.INPUT_METHOD_NEEDED);
            mPopup.setClippingEnabled(true);
            if (Build.VERSION.SDK_INT >= 29) {
                mPopup.setTouchModal(false);
            }

            renderRows(bots, options);

            mGlobalLayoutListener = this::updatePosition;
            mPreDrawListener = () -> {
                updatePosition();
                return true;
            };
            mLayoutChangeListener = (v, l, t, r, b, ol, ot, or, ob) -> updatePosition();
            mAttachListener = new View.OnAttachStateChangeListener() {
                @Override public void onViewAttachedToWindow(View v) {}
                @Override public void onViewDetachedFromWindow(View v) { dismiss(); }
            };
        }

        boolean isShowing() {
            return !mDismissed && mPopup.isShowing();
        }

        boolean isSameAnchor(Activity activity, EditText anchor) {
            return mActivity == activity && mAnchorRef.get() == anchor;
        }

        boolean isPointInside(float rawX, float rawY) {
            if (!isShowing()) return false;
            int[] loc = new int[2];
            mCard.getLocationOnScreen(loc);
            int w = mCard.getWidth();
            int h = mCard.getHeight();
            return w > 0 && h > 0
                    && rawX >= loc[0] && rawX <= loc[0] + w
                    && rawY >= loc[1] && rawY <= loc[1] + h;
        }

        void show() {
            EditText anchor = mAnchorRef.get();
            View decor = mDecorRef.get();
            if (anchor == null || decor == null || !anchor.isAttachedToWindow()) return;

            int[] pos = computePopupPosition();
            mPopup.setWidth(mPopWidth);
            mPopup.setHeight(pos[2]);
            mLastX = pos[0];
            mLastY = pos[1];
            mLastH = pos[2];
            try {
                mPopup.showAtLocation(decor, Gravity.NO_GRAVITY, pos[0], pos[1]);
                android.util.Log.i("RokBotMention", "Popup shown at x=" + pos[0] + " y=" + pos[1] + " h=" + pos[2]);
            } catch (Throwable t) {
                android.util.Log.w("RokBotMention", "showAtLocation failed", t);
                dismiss();
                return;
            }

            try {
                decor.getViewTreeObserver().addOnGlobalLayoutListener(mGlobalLayoutListener);
            } catch (Throwable ignored) {}
            try {
                anchor.getViewTreeObserver().addOnPreDrawListener(mPreDrawListener);
            } catch (Throwable ignored) {}
            try {
                anchor.addOnLayoutChangeListener(mLayoutChangeListener);
                anchor.addOnAttachStateChangeListener(mAttachListener);
                View parent = (anchor.getParent() instanceof View) ? (View) anchor.getParent() : null;
                if (parent != null) parent.addOnLayoutChangeListener(mLayoutChangeListener);
            } catch (Throwable ignored) {}

            anchor.post(this::updatePosition);
            anchor.postDelayed(this::updatePosition, 80L);
            suppressRnMentionMenu(decor);
        }

        void update(List<ComposerPlusSheet.BotOption> bots,
                    List<ComposerPlusSheet.PluginOption> options, Listener listener) {
            mListener = listener;
            renderRows(bots, options);
            updatePosition();
            suppressRnMentionMenu(mDecorRef.get());
        }

        void updatePosition() {
            if (!isShowing()) return;
            EditText anchor = mAnchorRef.get();
            if (anchor == null || !anchor.isAttachedToWindow() || mActivity.isFinishing() || mActivity.isDestroyed()) {
                dismiss();
                return;
            }
            suppressRnMentionMenu(mDecorRef.get());
            int[] pos = computePopupPosition();
            if (pos[0] == mLastX && pos[1] == mLastY && pos[2] == mLastH) {
                return;
            }
            mLastX = pos[0];
            mLastY = pos[1];
            mLastH = pos[2];
            try {
                mPopup.update(pos[0], pos[1], mPopWidth, pos[2]);
            } catch (Throwable ignored) {}
        }

        void dismiss() {
            if (mDismissed) return;
            mDismissed = true;
            View decor = mDecorRef.get();
            EditText anchor = mAnchorRef.get();
            if (decor != null) {
                try { decor.getViewTreeObserver().removeOnGlobalLayoutListener(mGlobalLayoutListener); } catch (Throwable ignored) {}
            }
            if (anchor != null) {
                try { anchor.getViewTreeObserver().removeOnPreDrawListener(mPreDrawListener); } catch (Throwable ignored) {}
                try { anchor.removeOnLayoutChangeListener(mLayoutChangeListener); } catch (Throwable ignored) {}
                try { anchor.removeOnAttachStateChangeListener(mAttachListener); } catch (Throwable ignored) {}
                try {
                    View parent = (anchor.getParent() instanceof View) ? (View) anchor.getParent() : null;
                    if (parent != null) parent.removeOnLayoutChangeListener(mLayoutChangeListener);
                } catch (Throwable ignored) {}
            }
            try {
                if (mPopup.isShowing()) mPopup.dismiss();
            } catch (Throwable ignored) {}
            restoreRnMentionMenus();
        }

        private void suppressRnMentionMenu(View root) {
            if (root == null) return;
            hideMentionMenuTree(root, 0);
        }

        private void hideMentionMenuTree(View v, int depth) {
            if (v == null || depth > 72 || v.getVisibility() == View.GONE) return;
            String testId = reactTestIdOf(mActivity, v);
            if ("mention-menu".equals(testId)) {
                if (v.getVisibility() == View.VISIBLE) {
                    v.setVisibility(View.INVISIBLE);
                    mSuppressedRnMenus.add(new WeakReference<>(v));
                }
                return;
            }
            if (v instanceof ViewGroup) {
                ViewGroup vg = (ViewGroup) v;
                for (int i = 0; i < vg.getChildCount(); i++) {
                    hideMentionMenuTree(vg.getChildAt(i), depth + 1);
                }
            }
        }

        private void restoreRnMentionMenus() {
            for (WeakReference<View> ref : mSuppressedRnMenus) {
                View v = ref.get();
                if (v != null && v.getVisibility() == View.INVISIBLE) {
                    v.setVisibility(View.VISIBLE);
                }
            }
            mSuppressedRnMenus.clear();
        }

        private static String reactTestIdOf(Context ctx, View v) {
            if (ctx == null || v == null) return null;
            if (sReactTestIdKey == -1) {
                int key = 0;
                for (String pkg : new String[]{ctx.getPackageName(), "ai.x.grok.bot", "co.anysphere.sand"}) {
                    try {
                        key = ctx.getResources().getIdentifier("react_test_id", "id", pkg);
                    } catch (Throwable ignored) {}
                    if (key != 0) break;
                }
                sReactTestIdKey = key;
            }
            if (sReactTestIdKey == 0) return null;
            Object tag = v.getTag(sReactTestIdKey);
            return tag instanceof String ? (String) tag : null;
        }

        private int[] computePopupPosition() {
            EditText anchor = mAnchorRef.get();
            View decor = mDecorRef.get();
            int screenW = mActivity.getResources().getDisplayMetrics().widthPixels;
            int screenH = mActivity.getResources().getDisplayMetrics().heightPixels;
            if (decor != null && decor.getWidth() > 0) screenW = decor.getWidth();
            if (decor != null && decor.getHeight() > 0) screenH = decor.getHeight();

            // Measure desired height constrained by mMaxCardHeight
            int wSpec = View.MeasureSpec.makeMeasureSpec(mPopWidth, View.MeasureSpec.EXACTLY);
            int hSpec = View.MeasureSpec.makeMeasureSpec(mMaxCardHeight, View.MeasureSpec.AT_MOST);
            mCard.measure(wSpec, hSpec);
            int popH = Math.min(mMaxCardHeight, Math.max(UiChrome.dp(mActivity, 64), mCard.getMeasuredHeight()));

            int compX = UiChrome.dp(mActivity, 16);
            int compY = screenH - UiChrome.dp(mActivity, 96);
            if (anchor != null && anchor.isAttachedToWindow()) {
                int[] loc = new int[2];
                anchor.getLocationInWindow(loc);
                compX = loc[0];
                compY = loc[1];
                // Anchor to outer composer pill wrapper when present so card sits cleanly above the pill border
                if (anchor.getParent() instanceof View) {
                    View p = (View) anchor.getParent();
                    int[] pLoc = new int[2];
                    p.getLocationInWindow(pLoc);
                    if (p.getHeight() > 0 && p.getHeight() < UiChrome.dp(mActivity, 140)) {
                        compY = Math.min(compY, pLoc[1]);
                        compX = Math.min(compX, Math.max(UiChrome.dp(mActivity, 16), pLoc[0]));
                    }
                }
            }

            int x = Math.max(UiChrome.dp(mActivity, 16), (screenW - mPopWidth) / 2);
            int y = Math.max(UiChrome.dp(mActivity, 56), compY - popH - UiChrome.dp(mActivity, 12));
            return new int[]{x, y, popH};
        }

        private TextView makeSectionHeading(String text, String contentDesc, boolean topGap) {
            TextView heading = new TextView(mActivity);
            heading.setContentDescription(contentDesc);
            heading.setText(text);
            heading.setTextColor(mPalette.textSecondary);
            heading.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            heading.setTypeface(Typeface.DEFAULT_BOLD);
            heading.setPadding(UiChrome.dp(mActivity, 20), UiChrome.dp(mActivity, topGap ? 8 : 4),
                    UiChrome.dp(mActivity, 20), UiChrome.dp(mActivity, 3));
            return heading;
        }

        private View makeDivider() {
            View div = new View(mActivity);
            LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, Math.round(mActivity.getResources().getDisplayMetrics().density * 0.6f)));
            dlp.leftMargin = UiChrome.dp(mActivity, 18);
            dlp.rightMargin = UiChrome.dp(mActivity, 18);
            div.setLayoutParams(dlp);
            div.setBackgroundColor(mPalette.dark ? 0xFF2C313B : 0xFFECEEF2);
            return div;
        }

        private View makeBotRow(ComposerPlusSheet.BotOption bot) {
            LinearLayout row = new LinearLayout(mActivity);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setContentDescription("composer_mention_bot_" + bot.id);
            row.setMinimumHeight(UiChrome.dp(mActivity, 48));
            row.setPadding(UiChrome.dp(mActivity, 16), UiChrome.dp(mActivity, 8), UiChrome.dp(mActivity, 16), UiChrome.dp(mActivity, 8));
            row.setClickable(true);
            row.setFocusable(true);
            row.setBackground(new RippleDrawable(
                    ColorStateList.valueOf((mPalette.textPrimary & 0x00FFFFFF) | 0x14000000),
                    null,
                    new ColorDrawable(0xFFFFFFFF)));
            row.setOnClickListener(v -> {
                Listener l = mListener;
                dismiss();
                if (l != null) l.onSelectBot(bot);
            });

            View avatarView;
            if (bot.isEveryone) {
                ImageView iv = new ImageView(mActivity);
                iv.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
                iv.setImageDrawable(new EveryoneIconDrawable(
                        mActivity,
                        mPalette,
                        UiChrome.dp(mActivity, 28)));
                avatarView = iv;
            } else {
                avatarView = RokBotAvatars.makeView(
                        mActivity,
                        new RokBotAvatars.Look(bot.avatarShape, bot.avatarColor, bot.avatarDataUrl, bot.name),
                        28,
                        mPalette);
            }
            LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(
                    UiChrome.dp(mActivity, 28), UiChrome.dp(mActivity, 28));
            alp.rightMargin = UiChrome.dp(mActivity, 12);
            avatarView.setLayoutParams(alp);
            row.addView(avatarView);

            TextView nameTv = new TextView(mActivity);
            nameTv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            nameTv.setText(bot.isEveryone ? "everyone" : bot.name);
            nameTv.setTextColor(mPalette.textPrimary);
            nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
            nameTv.setSingleLine(true);
            nameTv.setEllipsize(TextUtils.TruncateAt.END);
            row.addView(nameTv);
            return row;
        }

        private void renderRows(List<ComposerPlusSheet.BotOption> bots,
                                List<ComposerPlusSheet.PluginOption> options) {
            mRowsGroup.removeAllViews();
            boolean hasBots = bots != null && !bots.isEmpty();
            boolean hasPlugins = options != null && !options.isEmpty();

            if (hasBots) {
                for (int i = 0; i < bots.size(); i++) {
                    if (i > 0) mRowsGroup.addView(makeDivider());
                    mRowsGroup.addView(makeBotRow(bots.get(i)));
                }
            }

            if (hasPlugins) {
                if (hasBots) mRowsGroup.addView(makeDivider());
                mRowsGroup.addView(makeSectionHeading(
                        Localize.t(mActivity, "插件", "Plugins"),
                        "composer_mention_heading",
                        hasBots));
                int limit = Math.min(options.size(), 6);
                for (int i = 0; i < limit; i++) {
                    if (i > 0) mRowsGroup.addView(makeDivider());
                    ComposerPlusSheet.PluginOption opt = options.get(i);
                    String displayTitle = ComposerPlusSheet.resolveDisplayName(mActivity, opt);
                    int iconKind = PluginModel.CODING_AGENTS_ID.equals(opt.id) ? ICON_TERMINAL : ICON_PLUGIN;

                    String uiBtnText = null;
                    Runnable onUiClick = null;
                    if (opt.hasUi) {
                        uiBtnText = PluginModel.CODING_AGENTS_ID.equals(opt.id)
                                ? Localize.t(mActivity, "工作台", "Workbench")
                                : Localize.t(mActivity, "打开", "Open");
                        onUiClick = () -> {
                            Listener l = mListener;
                            dismiss();
                            if (l != null) l.onOpenPluginUi(opt);
                        };
                    }

                    mRowsGroup.addView(makeMenuRow(
                            mActivity,
                            "composer_mention_plugin_" + opt.id,
                            iconKind,
                            displayTitle,
                            uiBtnText,
                            onUiClick,
                            () -> {
                                Listener l = mListener;
                                dismiss();
                                if (l != null) l.onSelectPlugin(opt, displayTitle);
                            }
                    ));
                }
            }
        }

        private View makeMenuRow(Context ctx, String contentDesc, int iconKind,
                                 String titleText, String secondaryLabel, Runnable onSecondary,
                                 Runnable onClick) {
            LinearLayout row = new LinearLayout(ctx);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setContentDescription(contentDesc);
            row.setMinimumHeight(UiChrome.dp(ctx, 46));
            row.setPadding(UiChrome.dp(ctx, 20), UiChrome.dp(ctx, 10), UiChrome.dp(ctx, 16), UiChrome.dp(ctx, 10));
            row.setClickable(true);
            row.setFocusable(true);
            row.setBackground(new RippleDrawable(
                    ColorStateList.valueOf((mPalette.textPrimary & 0x00FFFFFF) | 0x14000000),
                    null,
                    new ColorDrawable(0xFFFFFFFF)));
            row.setOnClickListener(v -> onClick.run());

            int iconColor = mPalette.dark ? 0xFFAEAEB2 : 0xFF6B6B70;
            int iconSize = UiChrome.dp(ctx, 20);
            ImageView iconView = new ImageView(ctx);
            LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(iconSize, iconSize);
            ilp.rightMargin = UiChrome.dp(ctx, 14);
            iconView.setLayoutParams(ilp);
            iconView.setScaleType(ImageView.ScaleType.CENTER);
            iconView.setImageDrawable(new MentionIconDrawable(iconKind, iconColor, iconSize, UiChrome.dp(ctx, 1.55f)));
            row.addView(iconView);

            TextView titleTv = new TextView(ctx);
            titleTv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            titleTv.setText(titleText);
            titleTv.setTextColor(mPalette.textPrimary);
            titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
            titleTv.setSingleLine(true);
            titleTv.setEllipsize(TextUtils.TruncateAt.END);
            row.addView(titleTv);

            if (secondaryLabel != null && onSecondary != null) {
                TextView pill = new TextView(ctx);
                pill.setText(secondaryLabel);
                pill.setContentDescription(contentDesc.replace("composer_mention_plugin_", "composer_mention_open_ui_"));
                pill.setTextColor(mPalette.textSecondary);
                pill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
                pill.setPadding(UiChrome.dp(ctx, 9), UiChrome.dp(ctx, 4f),
                        UiChrome.dp(ctx, 9), UiChrome.dp(ctx, 4f));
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

        private static Drawable makeCardBg(Context ctx, UiChrome.Palette p) {
            GradientDrawable bg = new GradientDrawable();
            bg.setShape(GradientDrawable.RECTANGLE);
            bg.setColor(p.dark ? 0xFF232329 : 0xFFFFFFFF);
            bg.setStroke(Math.max(1, UiChrome.dp(ctx, 0.7f)), p.dark ? 0x26FFFFFF : 0x12000000);
            bg.setCornerRadius(UiChrome.dp(ctx, 20));
            return bg;
        }

        private static final class MentionIconDrawable extends Drawable {
            private final int mKind;
            private final int mSize;
            private final Paint mPaint;

            MentionIconDrawable(int kind, int color, int sizePx, float strokeWidth) {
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
                if (mKind == ICON_TERMINAL) {
                    RectF box = new RectF(ox + 3f * u, oy + 4.5f * u, ox + 21f * u, oy + 19.5f * u);
                    canvas.drawRoundRect(box, 3f * u, 3f * u, mPaint);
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
            @Override public void setAlpha(int alpha) { mPaint.setAlpha(alpha); }
            @Override public void setColorFilter(ColorFilter cf) { mPaint.setColorFilter(cf); }
            @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
        }

        private static final class EveryoneIconDrawable extends Drawable {
            private final int mSize;
            private final Paint mBgPaint;
            private final Paint mInkPaint;

            EveryoneIconDrawable(Context ctx, UiChrome.Palette p, int sizePx) {
                mSize = sizePx;
                mBgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
                mBgPaint.setStyle(Paint.Style.FILL);
                mBgPaint.setColor(p.dark ? 0xFF33363E : 0xFFECEEF2);

                mInkPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
                mInkPaint.setColor(p.textSecondary);
                mInkPaint.setStyle(Paint.Style.STROKE);
                mInkPaint.setStrokeWidth(Math.max(1.4f, UiChrome.dp(ctx, 1.5f)));
                mInkPaint.setStrokeCap(Paint.Cap.ROUND);
                mInkPaint.setStrokeJoin(Paint.Join.ROUND);
            }

            @Override
            public void draw(Canvas canvas) {
                android.graphics.Rect b = getBounds();
                float s = Math.min(b.width(), b.height());
                float cx = b.exactCenterX();
                float cy = b.exactCenterY();
                canvas.drawCircle(cx, cy, s / 2f, mBgPaint);

                float ox = cx - s / 2f;
                float oy = cy - s / 2f;
                float u = s / 28f;
                // Side heads & shoulders
                canvas.drawCircle(ox + 8.5f * u, oy + 11.2f * u, 2.0f * u, mInkPaint);
                canvas.drawArc(new RectF(ox + 5.0f * u, oy + 14.5f * u, ox + 11.5f * u, oy + 20.0f * u),
                        195f, 125f, false, mInkPaint);
                canvas.drawCircle(ox + 19.5f * u, oy + 11.2f * u, 2.0f * u, mInkPaint);
                canvas.drawArc(new RectF(ox + 16.5f * u, oy + 14.5f * u, ox + 23.0f * u, oy + 20.0f * u),
                        220f, 125f, false, mInkPaint);
                // Center head & shoulders
                canvas.drawCircle(ox + 14.0f * u, oy + 10.0f * u, 2.5f * u, mInkPaint);
                canvas.drawArc(new RectF(ox + 9.2f * u, oy + 14.2f * u, ox + 18.8f * u, oy + 21.5f * u),
                        190f, 160f, false, mInkPaint);
            }

            @Override public int getIntrinsicWidth() { return mSize; }
            @Override public int getIntrinsicHeight() { return mSize; }
            @Override public void setAlpha(int alpha) {
                mBgPaint.setAlpha(alpha);
                mInkPaint.setAlpha(alpha);
            }
            @Override public void setColorFilter(ColorFilter cf) {
                mBgPaint.setColorFilter(cf);
                mInkPaint.setColorFilter(cf);
            }
            @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
        }
    }
}
