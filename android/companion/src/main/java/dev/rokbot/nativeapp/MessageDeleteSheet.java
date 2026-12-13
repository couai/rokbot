package dev.rokbot.nativeapp;

import android.app.Activity;
import android.app.Dialog;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.Insets;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.WeakHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Integrates message single-delete and multi-select actions directly into the
 * native message bottom sheet using official CursorIcons16 glyphs and Sand
 * row geometry, provides floating Sand capsule controls and monochrome checkboxes
 * for in-place multi-select, and confirms destructive actions via centered
 * Sand modal alert dialogs.
 */
final class MessageDeleteSheet {
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private static final long POLL_INTERVAL_MS = 160L;
    private static final String TAG_SHEET_CARD = "msg_delete_sheet_card";
    private static final String TAG_INLINE_ROOT = "msg_delete_inline_root";
    private static final String ICON_LIST_CHECKS = "\uEAB3";
    private static final String ICON_TRASH = "\uEA81";
    private static final String ICON_CLOSE = "\uED82";

    private static Typeface sCursorIconsFont = null;
    private static boolean sCursorIconsChecked = false;

    private static Typeface getCursorIconsTypeface(Context context) {
        if (sCursorIconsChecked) return sCursorIconsFont;
        sCursorIconsChecked = true;
        if (context != null) {
            try {
                sCursorIconsFont = Typeface.createFromAsset(context.getAssets(), "fonts/CursorIcons16-Regular.ttf");
            } catch (Throwable ignored) {}
        }
        return sCursorIconsFont;
    }

    private static int sandDangerColor(UiChrome.Palette p) {
        return p != null && p.dark ? 0xFFFF6161 : 0xFFCD2834;
    }

    private static int sandDangerFill() {
        return 0xFFE72E3B;
    }

    private static int resolveStatusBarTopInset(Activity activity, View anchor) {
        int insetTop = 0;
        if (anchor != null) {
            try {
                WindowInsets wi = anchor.getRootWindowInsets();
                if (wi != null) {
                    if (Build.VERSION.SDK_INT >= 30) {
                        insetTop = wi.getInsets(WindowInsets.Type.statusBars() | WindowInsets.Type.displayCutout()).top;
                    } else {
                        insetTop = wi.getSystemWindowInsetTop();
                    }
                }
            } catch (Throwable ignored) {}
        }
        int resTop = 0;
        if (activity != null) {
            try {
                int resId = activity.getResources().getIdentifier("status_bar_height", "dimen", "android");
                if (resId > 0) resTop = activity.getResources().getDimensionPixelSize(resId);
            } catch (Throwable ignored) {}
        }
        return Math.max(insetTop, resTop);
    }

    private static int resolveNavBarBottomInset(Activity activity, View anchor) {
        int insetBottom = 0;
        if (anchor != null) {
            try {
                WindowInsets wi = anchor.getRootWindowInsets();
                if (wi != null) {
                    if (Build.VERSION.SDK_INT >= 30) {
                        insetBottom = wi.getInsets(WindowInsets.Type.navigationBars() | WindowInsets.Type.displayCutout()).bottom;
                    } else {
                        insetBottom = wi.getSystemWindowInsetBottom();
                    }
                }
            } catch (Throwable ignored) {}
        }
        int resBottom = 0;
        if (activity != null) {
            try {
                int resId = activity.getResources().getIdentifier("navigation_bar_height", "dimen", "android");
                if (resId > 0) resBottom = activity.getResources().getDimensionPixelSize(resId);
            } catch (Throwable ignored) {}
        }
        return Math.max(insetBottom, resBottom);
    }

    private static WeakReference<Activity> sResumedActivity = new WeakReference<>(null);
    private static boolean sWatching = false;
    private static long sBurstWatchUntilMs = 0L;
    private static SheetAttachment sActiveSheetAttachment = null;
    private static InlineMultiSelectController sInlineMulti = null;
    private static long sSuppressAttachUntilMs = 0L;

    private static final Runnable WATCH_TICK = new Runnable() {
        @Override
        public void run() {
            if (!sWatching) return;
            Activity act = sResumedActivity.get();
            if (act != null && !act.isFinishing() && !act.isDestroyed()) {
                try {
                    tickWatch(act);
                } catch (Throwable ignored) {}
            }
            if (sWatching) {
                long delay = SystemClock.uptimeMillis() < sBurstWatchUntilMs ? 16L : POLL_INTERVAL_MS;
                MAIN.postDelayed(this, delay);
            }
        }
    };

    private MessageDeleteSheet() {}

    static void onReactResumed(Activity activity) {
        if (activity == null) return;
        sResumedActivity = new WeakReference<>(activity);
        if (!sWatching) {
            sWatching = true;
            MAIN.removeCallbacks(WATCH_TICK);
            MAIN.postDelayed(WATCH_TICK, 160L);
        }
    }

    /**
     * Switches watcher to 16ms frame cadence temporarily after chat touch so our Delete/Select card
     * attaches on the first frame alongside native bottom-sheet options.
     */
    static void pokeBurstWatch() {
        sBurstWatchUntilMs = Math.max(sBurstWatchUntilMs, SystemClock.uptimeMillis() + 1_400L);
        if (sWatching) {
            MAIN.removeCallbacks(WATCH_TICK);
            MAIN.post(WATCH_TICK);
        }
    }

    static void onReactPaused(Activity activity) {
        Activity cur = sResumedActivity.get();
        if (cur == null || cur == activity) {
            sWatching = false;
            MAIN.removeCallbacks(WATCH_TICK);
            detachActiveSheetCard();
            if (sInlineMulti != null) {
                sInlineMulti.exit();
                sInlineMulti = null;
            }
        }
    }

    static boolean isMultiSelectActive() {
        return sInlineMulti != null && sInlineMulti.isAttached();
    }

    static boolean handleBackPressed(Activity activity) {
        if (sInlineMulti != null && sInlineMulti.isAttached()) {
            sInlineMulti.exit();
            sInlineMulti = null;
            return true;
        }
        return false;
    }

    /**
     * Tracks pointer gestures while inline multi-select is open. Returns true when a quick
     * tap on a chat row toggled selection (caller should dispatch ACTION_CANCEL to downstream).
     */
    static boolean shouldInterceptChatTap(Activity activity, View decor, MotionEvent ev) {
        if (sInlineMulti == null || !sInlineMulti.isAttached()) return false;
        return sInlineMulti.onTouchEvent(activity, decor, ev);
    }

    private static void tickWatch(Activity activity) {
        if (!Storage.isPaired(activity)) {
            detachActiveSheetCard();
            return;
        }
        if (sInlineMulti != null && !sInlineMulti.isAttached()) {
            sInlineMulti = null;
        }
        if (sInlineMulti != null) {
            detachActiveSheetCard();
            return;
        }
        if (SystemClock.uptimeMillis() < sSuppressAttachUntilMs) {
            detachActiveSheetCard();
            return;
        }
        MessageDeleteHelper.UpstreamSheetInfo info = MessageDeleteHelper.detectUpstreamMessageSheet(activity);
        if (info == null) {
            detachActiveSheetCard();
            return;
        }
        if (sActiveSheetAttachment != null && sActiveSheetAttachment.matches(info)) {
            sActiveSheetAttachment.syncPositions();
            return;
        }
        detachActiveSheetCard();
        sActiveSheetAttachment = attachSheetCard(activity, info);
    }

    private static void detachActiveSheetCard() {
        if (sActiveSheetAttachment != null) {
            sActiveSheetAttachment.detach();
            sActiveSheetAttachment = null;
        }
    }

    private static SheetAttachment attachSheetCard(Activity activity, MessageDeleteHelper.UpstreamSheetInfo info) {
        if (info.sheetFrame == null || info.scrollView == null || info.contentView == null) {
            return null;
        }
        View existing = info.sheetFrame.findViewWithTag(TAG_SHEET_CARD);
        if (existing != null && existing.getParent() instanceof ViewGroup) {
            ((ViewGroup) existing.getParent()).removeView(existing);
        }
        SheetAttachment att = new SheetAttachment(activity, info);
        att.attach();
        return att;
    }

    /**
     * Attaches the grouped [Multi-select | Delete] card directly inside the upstream bottom
     * sheet's ViewGroup wrapper without modifying Fabric's ReactViewGroup child list.
     */
    private static final class SheetAttachment {
        private final Activity mActivity;
        private final MessageDeleteHelper.UpstreamSheetInfo mInfo;
        private final float mDensity;
        private final UiChrome.Palette mPalette;
        private final int mOrigScrollBottomPad;
        private final List<Float> mOrigEmojiTy = new ArrayList<>();
        private final float mOrigReplyTy;
        private final float mOrigCopyTy;
        private final float mOrigReportTy;
        private LinearLayout mCard;
        private int mCardHeightPx;
        private int mDesiredScrollBottomPad = 0;
        private int mLastSvTop = -1;
        private int mPopoverRowExtentPx = -1;
        private boolean mAutoScrollDone = false;
        private ViewTreeObserver.OnPreDrawListener mPreDrawListener;
        private boolean mDetached = false;

        SheetAttachment(Activity activity, MessageDeleteHelper.UpstreamSheetInfo info) {
            mActivity = activity;
            mInfo = info;
            mDensity = RokBotBootstrap.resolveDensity(info.rootDecor);
            mPalette = UiChrome.palette(activity);
            mOrigScrollBottomPad = info.scrollView.getPaddingBottom();
            for (View ev : info.emojiViews) {
                mOrigEmojiTy.add(ev.getTranslationY());
            }
            mOrigReplyTy = info.replyCardView != null ? info.replyCardView.getTranslationY() : 0f;
            mOrigCopyTy = info.copyCardView != null ? info.copyCardView.getTranslationY() : 0f;
            mOrigReportTy = info.reportCardView != null ? info.reportCardView.getTranslationY() : 0f;
        }

        boolean matches(MessageDeleteHelper.UpstreamSheetInfo info) {
            return !mDetached
                    && info != null
                    && mInfo.rootDecor == info.rootDecor
                    && mInfo.sheetFrame == info.sheetFrame
                    && mCard != null
                    && mCard.getParent() == mInfo.sheetFrame;
        }

        void attach() {
            final boolean isPopover = mInfo.isFloatingPopover;
            mCard = isPopover ? buildPopoverMenuSection() : buildSheetMenuCard();
            int sideMargin = isPopover ? 0 : dp(16);
            int availW = isPopover && mInfo.scrollView.getWidth() > dp(100)
                    ? mInfo.scrollView.getWidth()
                    : (mInfo.sheetFrame.getWidth() > sideMargin * 2
                        ? mInfo.sheetFrame.getWidth() - sideMargin * 2
                        : Math.max(dp(240), mActivity.getResources().getDisplayMetrics().widthPixels - sideMargin * 2));
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                    availW, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.leftMargin = sideMargin;
            lp.rightMargin = sideMargin;
            mInfo.sheetFrame.addView(mCard, lp);
            mCard.bringToFront();

            mCard.measure(
                    View.MeasureSpec.makeMeasureSpec(availW, View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
            mCardHeightPx = mCard.getMeasuredHeight();
            mCard.layout(sideMargin, 0, sideMargin + availW, mCardHeightPx);

            if (isPopover) {
                mDesiredScrollBottomPad = mOrigScrollBottomPad + mCardHeightPx;
            } else {
                // Preserve 100% official vertical spacing on Emojis / Reply / Copy (zero row squishing).
                int gapPx = dpf(12f);
                if (mInfo.reportCardView != null && mInfo.reportCardView != mInfo.copyCardView) {
                    mInfo.reportCardView.setTranslationY(mOrigReportTy + mCardHeightPx + gapPx);
                }
                int navBottom = resolveNavBarBottomInset(mActivity, mInfo.sheetFrame);
                int extraScrollPad = Math.max(dpf(20f), navBottom + dpf(12f));
                mDesiredScrollBottomPad = mOrigScrollBottomPad + mCardHeightPx + gapPx + extraScrollPad;
            }
            mInfo.scrollView.setPadding(
                    mInfo.scrollView.getPaddingLeft(),
                    mInfo.scrollView.getPaddingTop(),
                    mInfo.scrollView.getPaddingRight(),
                    mDesiredScrollBottomPad);
            mInfo.scrollView.requestLayout();

            syncPositions();

            mPreDrawListener = () -> {
                if (!mDetached) {
                    syncPositions();
                }
                return true;
            };
            mInfo.sheetFrame.getViewTreeObserver().addOnPreDrawListener(mPreDrawListener);
            if (!isPopover) {
                mInfo.sheetFrame.postOnAnimation(this::ensureInitialCardVisible);
                mInfo.sheetFrame.postDelayed(this::ensureInitialCardVisible, 80L);
                mInfo.sheetFrame.postDelayed(this::ensureInitialCardVisible, 180L);
                mInfo.sheetFrame.postDelayed(this::ensureInitialCardVisible, 300L);
                mInfo.sheetFrame.postDelayed(this::ensureInitialCardVisible, 450L);
                mInfo.sheetFrame.postDelayed(this::ensureInitialCardVisible, 620L);
            }
        }

        private void ensureInitialCardVisible() {
            if (mDetached || mAutoScrollDone || mCard == null || mInfo.scrollView == null || mInfo.contentView == null) {
                return;
            }
            syncPositions();

            int[] svLoc = new int[2];
            int[] cardLoc = new int[2];
            int[] decorLoc = new int[2];
            mInfo.scrollView.getLocationOnScreen(svLoc);
            mCard.getLocationOnScreen(cardLoc);
            mInfo.rootDecor.getLocationOnScreen(decorLoc);
            int screenH = mActivity.getResources().getDisplayMetrics().heightPixels;
            int visibleWindowBottom = mInfo.rootDecor.getHeight() > 0
                    ? Math.min(screenH, decorLoc[1] + mInfo.rootDecor.getHeight())
                    : screenH;
            int svH = mInfo.scrollView.getHeight();
            int contentH = mInfo.contentView.getHeight();
            int cardTop = cardLoc[1];
            int cardBottom = cardTop + mCardHeightPx;
            int navBottom = resolveNavBarBottomInset(mActivity, mInfo.sheetFrame);
            int safeBottom = Math.min(svLoc[1] + svH, visibleWindowBottom) - Math.max(dpf(16f), navBottom + dpf(4f));
            boolean settled = mLastSvTop >= 0
                    && Math.abs(svLoc[1] - mLastSvTop) <= dpf(1f)
                    && svLoc[1] <= Math.round(visibleWindowBottom * 0.74f);
            mLastSvTop = svLoc[1];
            if (!settled || svH <= dpf(200f) || cardBottom <= cardTop + dpf(40f)) {
                return;
            }

            int overflow = cardBottom - safeBottom;
            if (overflow <= dpf(2f)) {
                mAutoScrollDone = true;
                return;
            }
            int beforeY = mInfo.scrollView.getScrollY();
            int targetY = beforeY + overflow;
            int requiredPad = Math.max(0, svH - contentH) + Math.max(targetY + dpf(24f), mCardHeightPx + dpf(96f));
            mDesiredScrollBottomPad = Math.max(mDesiredScrollBottomPad, requiredPad);
            if (mInfo.scrollView.getPaddingBottom() < mDesiredScrollBottomPad) {
                mInfo.scrollView.setPadding(
                        mInfo.scrollView.getPaddingLeft(),
                        mInfo.scrollView.getPaddingTop(),
                        mInfo.scrollView.getPaddingRight(),
                        mDesiredScrollBottomPad);
                mInfo.scrollView.requestLayout();
            }
            mAutoScrollDone = true;
            mInfo.scrollView.post(() -> {
                if (mDetached || mInfo.scrollView == null) return;
                mInfo.scrollView.scrollTo(0, targetY);
                syncPositions();
            });
        }

        private static boolean isRenderVisible(View v, View stopAncestor) {
            if (v == null || !v.isShown()) return false;
            Rect vis = new Rect();
            if (!v.getGlobalVisibleRect(vis) || vis.isEmpty()) return false;
            float alpha = 1f;
            View cur = v;
            for (int i = 0; cur != null && i < 16; i++) {
                if (cur.getVisibility() != View.VISIBLE) return false;
                alpha *= cur.getAlpha();
                if (alpha <= 0.05f) return false;
                if (Math.abs(cur.getScaleX()) <= 0.05f || Math.abs(cur.getScaleY()) <= 0.05f) return false;
                Rect cb = cur.getClipBounds();
                if (cb != null && cb.isEmpty()) return false;
                if (cur == stopAncestor) break;
                android.view.ViewParent p = cur.getParent();
                cur = p instanceof View ? (View) p : null;
            }
            return true;
        }

        private int findPopoverLastRowScreenBottom(ViewGroup contentView) {
            if (contentView == null) return 0;
            int maxBottom = 0;
            int maxHeightLimit = dpf(96f);
            int fallbackPad = dpf(10f);
            java.util.ArrayDeque<View> queue = new java.util.ArrayDeque<>();
            java.util.ArrayDeque<Integer> depths = new java.util.ArrayDeque<>();
            queue.add(contentView);
            depths.add(0);
            int visited = 0;
            while (!queue.isEmpty() && visited < 200) {
                View cur = queue.poll();
                int depth = depths.poll();
                visited++;
                if (cur == null || cur.getHeight() <= 0 || !isRenderVisible(cur, contentView)) {
                    continue;
                }
                if (cur instanceof TextView) {
                    CharSequence text = ((TextView) cur).getText();
                    if (text != null && text.length() > 0) {
                        android.view.ViewParent parent = cur.getParent();
                        if (parent instanceof View) {
                            View pv = (View) parent;
                            if (pv.getHeight() > 0 && pv.getHeight() <= maxHeightLimit
                                    && isRenderVisible(pv, contentView)) {
                                Rect pr = MessageDeleteHelper.getTransformedScreenRect(pv);
                                if (pr != null) {
                                    maxBottom = Math.max(maxBottom, pr.bottom);
                                    continue;
                                }
                            }
                        }
                        Rect tr = MessageDeleteHelper.getTransformedScreenRect(cur);
                        if (tr != null) {
                            maxBottom = Math.max(maxBottom, tr.bottom + fallbackPad);
                        }
                    }
                    continue;
                }
                if (cur instanceof ViewGroup && depth < 10) {
                    ViewGroup vg = (ViewGroup) cur;
                    for (int i = 0; i < vg.getChildCount(); i++) {
                        View ch = vg.getChildAt(i);
                        if (ch != null) {
                            queue.add(ch);
                            depths.add(depth + 1);
                        }
                    }
                }
            }
            return maxBottom;
        }

        void syncPositions() {
            if (mDetached || mCard == null || mCard.getParent() != mInfo.sheetFrame) return;
            if (mDesiredScrollBottomPad > 0 && mInfo.scrollView != null
                    && mInfo.scrollView.getPaddingBottom() < mDesiredScrollBottomPad) {
                mInfo.scrollView.setPadding(
                        mInfo.scrollView.getPaddingLeft(),
                        mInfo.scrollView.getPaddingTop(),
                        mInfo.scrollView.getPaddingRight(),
                        mDesiredScrollBottomPad);
            }
            if (mInfo.isFloatingPopover) {
                int svW = mInfo.scrollView != null ? mInfo.scrollView.getWidth() : 0;
                int svH = mInfo.scrollView != null ? mInfo.scrollView.getHeight() : 0;
                if (svW <= dp(100) || svH <= dp(60)) {
                    mCard.setVisibility(View.INVISIBLE);
                    return;
                }
                int[] svLoc = new int[2];
                int[] sfLoc = new int[2];
                mInfo.scrollView.getLocationOnScreen(svLoc);
                mInfo.sheetFrame.getLocationOnScreen(sfLoc);
                int svLeft = svLoc[0] - sfLoc[0];
                int svTop = svLoc[1] - sfLoc[1];
                if (mCard.getWidth() != svW || mCard.getMeasuredHeight() != mCardHeightPx || mCard.getLeft() != svLeft) {
                    FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) mCard.getLayoutParams();
                    if (lp != null) {
                        lp.width = svW;
                        lp.leftMargin = svLeft;
                        lp.rightMargin = 0;
                        mCard.setLayoutParams(lp);
                    }
                    mCard.measure(
                            View.MeasureSpec.makeMeasureSpec(svW, View.MeasureSpec.EXACTLY),
                            View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
                    mCardHeightPx = mCard.getMeasuredHeight();
                    mCard.layout(svLeft, 0, svLeft + svW, mCardHeightPx);
                    mDesiredScrollBottomPad = mOrigScrollBottomPad + mCardHeightPx;
                }
                int lastRowScreenBottom = findPopoverLastRowScreenBottom(mInfo.contentView);
                int scrollY = mInfo.scrollView.getScrollY();
                if (lastRowScreenBottom > 0) {
                    mPopoverRowExtentPx = (lastRowScreenBottom - svLoc[1]) + scrollY;
                }
                float targetY = mPopoverRowExtentPx > 0
                        ? (svTop + mPopoverRowExtentPx - scrollY)
                        : (svTop + mInfo.contentView.getHeight() - scrollY);
                if (Math.abs(mCard.getTranslationY() - targetY) >= 0.5f) {
                    mCard.setTranslationY(targetY);
                }
                int visTop = Math.max(0, Math.round(svTop - targetY));
                int visBottom = Math.min(mCardHeightPx, Math.round((svTop + svH) - targetY));
                if (visBottom <= visTop + dp(4)) {
                    mCard.setVisibility(View.INVISIBLE);
                } else {
                    mCard.setVisibility(View.VISIBLE);
                    mCard.setClipBounds(new Rect(0, visTop, svW, visBottom));
                }
                return;
            }
            View anchor = mInfo.copyCardView != null
                    ? mInfo.copyCardView
                    : (mInfo.replyCardView != null ? mInfo.replyCardView : mInfo.contentView);
            if (anchor == null) return;

            int anchorLeft = anchor != mInfo.contentView && anchor.getWidth() > dp(120) ? anchor.getLeft() : dp(16);
            int anchorW = anchor != mInfo.contentView && anchor.getWidth() > dp(120)
                    ? anchor.getWidth()
                    : Math.max(dp(240), mInfo.sheetFrame.getWidth() - dp(32));

            // Compose AndroidViewHolder often skips FrameLayout child re-layout when views are added post-mount;
            // explicitly enforce exact measure & layout so the injected card always has real clickable bounds.
            if (mCard.getWidth() != anchorW || mCard.getMeasuredHeight() != mCardHeightPx
                    || mCard.getLeft() != anchorLeft) {
                FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) mCard.getLayoutParams();
                if (lp != null) {
                    lp.width = anchorW;
                    lp.leftMargin = anchorLeft;
                    lp.rightMargin = 0;
                    mCard.setLayoutParams(lp);
                }
                mCard.measure(
                        View.MeasureSpec.makeMeasureSpec(anchorW, View.MeasureSpec.EXACTLY),
                        View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
                mCardHeightPx = mCard.getMeasuredHeight();
                mCard.layout(anchorLeft, 0, anchorLeft + anchorW, mCardHeightPx);
            }

            int bottomInContent = anchor == mInfo.contentView
                    ? mInfo.contentView.getHeight()
                    : anchor.getBottom() + Math.round(anchor.getTranslationY());
            float targetY = mInfo.contentView.getTop() + bottomInContent + dpf(12f) - mInfo.scrollView.getScrollY();
            if (Math.abs(mCard.getTranslationY() - targetY) >= 0.5f) {
                mCard.setTranslationY(targetY);
            }
        }

        void detach() {
            if (mDetached) return;
            mDetached = true;
            try {
                if (mPreDrawListener != null && mInfo.sheetFrame != null) {
                    mInfo.sheetFrame.getViewTreeObserver().removeOnPreDrawListener(mPreDrawListener);
                }
            } catch (Throwable ignored) {}
            mPreDrawListener = null;
            try {
                for (int i = 0; i < mInfo.emojiViews.size() && i < mOrigEmojiTy.size(); i++) {
                    mInfo.emojiViews.get(i).setTranslationY(mOrigEmojiTy.get(i));
                }
                if (mInfo.replyCardView != null) mInfo.replyCardView.setTranslationY(mOrigReplyTy);
                if (mInfo.copyCardView != null) mInfo.copyCardView.setTranslationY(mOrigCopyTy);
                if (mInfo.reportCardView != null) mInfo.reportCardView.setTranslationY(mOrigReportTy);
                if (mInfo.scrollView != null) {
                    mInfo.scrollView.setPadding(
                            mInfo.scrollView.getPaddingLeft(),
                            mInfo.scrollView.getPaddingTop(),
                            mInfo.scrollView.getPaddingRight(),
                            mOrigScrollBottomPad);
                }
                if (mCard != null && mCard.getParent() instanceof ViewGroup) {
                    ((ViewGroup) mCard.getParent()).removeView(mCard);
                }
            } catch (Throwable ignored) {}
            mCard = null;
        }

        private LinearLayout buildPopoverMenuSection() {
            LinearLayout card = new LinearLayout(mActivity);
            card.setTag(TAG_SHEET_CARD);
            card.setContentDescription(TAG_SHEET_CARD);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setBackgroundColor(Color.TRANSPARENT);
            card.setClickable(true);
            card.setPadding(0, dpf(4f), 0, dpf(8f));

            View divider = new View(mActivity);
            divider.setBackgroundColor(mPalette.dark ? 0x1FFFFFFF : 0x14000000);
            LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, Math.round(0.75f * mDensity)));
            dlp.leftMargin = dpf(24f);
            dlp.rightMargin = dpf(24f);
            dlp.topMargin = dpf(2f);
            dlp.bottomMargin = dpf(6f);
            divider.setLayoutParams(dlp);
            card.addView(divider);

            card.addView(makeCardRow(
                    "msg_delete_multi",
                    ICON_LIST_CHECKS,
                    GlyphDrawable.MULTI,
                    Localize.t(mActivity, "多选", "Select"),
                    mPalette.textPrimary,
                    () -> onSelectMultiClicked(),
                    true));
            card.addView(makeCardRow(
                    "msg_delete_single",
                    ICON_TRASH,
                    GlyphDrawable.TRASH,
                    Localize.t(mActivity, "删除", "Delete"),
                    sandDangerColor(mPalette),
                    () -> onDeleteSingleClicked(),
                    true));
            return card;
        }

        private LinearLayout buildSheetMenuCard() {
            int cardColor = mInfo.cardBgColor != 0
                    ? mInfo.cardBgColor
                    : (mPalette.dark ? 0xFF26262A : 0xFFF4F4F6);

            LinearLayout card = new LinearLayout(mActivity);
            card.setTag(TAG_SHEET_CARD);
            card.setContentDescription(TAG_SHEET_CARD);
            card.setOrientation(LinearLayout.VERTICAL);
            GradientDrawable bg = new GradientDrawable();
            bg.setColor(cardColor);
            bg.setCornerRadius(dp(16));
            card.setBackground(bg);

            // Row 1: Multi-select (exact Sand 52dp row & CursorIcons16 glyph)
            LinearLayout multiRow = makeCardRow(
                    "msg_delete_multi",
                    ICON_LIST_CHECKS,
                    GlyphDrawable.MULTI,
                    Localize.t(mActivity, "多选", "Select"),
                    mPalette.textPrimary,
                    () -> onSelectMultiClicked(),
                    false);
            card.addView(multiRow);

            // Hairline divider inset matching sibling Reply/Copy cards
            View divider = new View(mActivity);
            divider.setBackgroundColor(mPalette.dark ? 0x1FFFFFFF : 0x14000000);
            LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, Math.round(0.75f * mDensity)));
            dlp.leftMargin = dpf(54f);
            divider.setLayoutParams(dlp);
            card.addView(divider);

            // Row 2: Single delete (Sand red primary)
            LinearLayout deleteRow = makeCardRow(
                    "msg_delete_single",
                    ICON_TRASH,
                    GlyphDrawable.TRASH,
                    Localize.t(mActivity, "删除", "Delete"),
                    sandDangerColor(mPalette),
                    () -> onDeleteSingleClicked(),
                    false);
            card.addView(deleteRow);

            return card;
        }

        private LinearLayout makeCardRow(String contentDesc, String fontGlyph, int glyphKind, String label, int tint, Runnable onClick, boolean compactPopover) {
            LinearLayout row = new LinearLayout(mActivity);
            row.setContentDescription(contentDesc);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setMinimumHeight(dpf(compactPopover ? 44f : 52f));
            if (compactPopover) {
                row.setPadding(dpf(25f), dpf(8f), dpf(20f), dpf(8f));
            } else {
                row.setPadding(dpf(20.6f), dpf(10f), dpf(20.6f), dpf(10f));
            }
            row.setClickable(true);
            row.setFocusable(true);
            row.setOnTouchListener((v, ev) -> {
                if (ev.getActionMasked() == MotionEvent.ACTION_DOWN) v.setAlpha(0.55f);
                else if (ev.getActionMasked() == MotionEvent.ACTION_UP || ev.getActionMasked() == MotionEvent.ACTION_CANCEL) v.setAlpha(1f);
                return false;
            });
            row.setOnClickListener(v -> onClick.run());

            Typeface iconsTf = getCursorIconsTypeface(mActivity);
            int iconBoxW = dpf(22f);
            LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(iconBoxW, dpf(22f));
            ilp.rightMargin = dpf(12f);
            if (iconsTf != null && fontGlyph != null) {
                TextView glyph = new TextView(mActivity);
                glyph.setTypeface(iconsTf);
                glyph.setText(fontGlyph);
                glyph.setTextColor(tint);
                glyph.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18.5f);
                glyph.setIncludeFontPadding(false);
                glyph.setGravity(Gravity.CENTER);
                glyph.setLayoutParams(ilp);
                row.addView(glyph);
            } else {
                ImageView icon = new ImageView(mActivity);
                int iconSize = dpf(18.5f);
                icon.setLayoutParams(ilp);
                icon.setScaleType(ImageView.ScaleType.CENTER);
                icon.setImageDrawable(new GlyphDrawable(glyphKind, tint, iconSize, Math.max(2, Math.round(1.6f * mDensity))));
                row.addView(icon);
            }

            TextView tv = new TextView(mActivity);
            tv.setText(label);
            tv.setTextColor(tint);
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
            tv.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.NORMAL));
            tv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            row.addView(tv);

            return row;
        }

        private void onDeleteSingleClicked() {
            final String agentId = MessageDeleteHelper.activeAgentId();
            final String capturedText = MessageDeleteHelper.lastTouchedText();
            final MessageDeleteHelper.TouchTargetSnapshot capturedSnap = MessageDeleteHelper.lastTouchSnapshot();
            final MessageDeleteHelper.UpstreamSheetInfo sheetInfo = mInfo;
            sSuppressAttachUntilMs = SystemClock.uptimeMillis() + 750L;
            detachActiveSheetCard();
            if (agentId.isEmpty()) {
                dismissUpstreamSheetThen(mActivity, sheetInfo, () ->
                        Toast.makeText(mActivity, Localize.t(mActivity, "当前对话未就绪", "Chat is not ready yet"), Toast.LENGTH_SHORT).show());
                return;
            }
            dismissUpstreamSheetThen(mActivity, sheetInfo, () ->
                    loadMessages(mActivity, agentId, (entries, err) -> {
                        if (entries == null || entries.isEmpty()) {
                            Toast.makeText(mActivity,
                                    err != null && !err.isEmpty() ? err : Localize.t(mActivity, "没有可删除的消息", "No messages to delete"),
                                    Toast.LENGTH_SHORT).show();
                            return;
                        }
                        MessageDeleteHelper.MessageEntry matched =
                                MessageDeleteHelper.resolveSingleTouchedEntry(entries, capturedSnap);
                        if (matched == null && capturedText != null && !capturedText.isEmpty()) {
                            matched = MessageDeleteHelper.matchMessageEntry(entries, capturedText);
                        }
                        if (matched != null) {
                            confirmSingleDelete(mActivity, agentId, matched);
                        } else {
                            Toast.makeText(mActivity,
                                    Localize.t(mActivity, "未能精准定位该消息，可使用「多选」选择删除", "Could not locate that message. Use Select instead."),
                                    Toast.LENGTH_SHORT).show();
                        }
                    }));
        }

        private void onSelectMultiClicked() {
            final String agentId = MessageDeleteHelper.activeAgentId();
            final String capturedText = MessageDeleteHelper.lastTouchedText();
            final MessageDeleteHelper.TouchTargetSnapshot capturedSnap = MessageDeleteHelper.lastTouchSnapshot();
            final MessageDeleteHelper.UpstreamSheetInfo sheetInfo = mInfo;
            sSuppressAttachUntilMs = SystemClock.uptimeMillis() + 750L;
            detachActiveSheetCard();
            if (agentId.isEmpty()) {
                dismissUpstreamSheetThen(mActivity, sheetInfo, () ->
                        Toast.makeText(mActivity, Localize.t(mActivity, "当前对话未就绪", "Chat is not ready yet"), Toast.LENGTH_SHORT).show());
                return;
            }
            dismissUpstreamSheetThen(mActivity, sheetInfo, () ->
                    loadMessages(mActivity, agentId, (entries, err) -> {
                        if (entries == null || entries.isEmpty()) {
                            Toast.makeText(mActivity,
                                    err != null && !err.isEmpty() ? err : Localize.t(mActivity, "没有可删除的消息", "No messages to delete"),
                                    Toast.LENGTH_SHORT).show();
                            return;
                        }
                        enterInlineMultiSelect(mActivity, agentId, entries, capturedText, capturedSnap);
                    }));
        }

        private int dp(int v) {
            return Math.max(1, Math.round(v * mDensity));
        }

        private int dpf(float v) {
            return Math.max(1, Math.round(v * mDensity));
        }
    }

    private interface MessagesCallback {
        void onResult(List<MessageDeleteHelper.MessageEntry> entries, String errMsg);
    }

    private static void loadMessages(Activity activity, String agentId, MessagesCallback cb) {
        final Context appCtx = activity.getApplicationContext();
        IO.execute(() -> {
            List<MessageDeleteHelper.MessageEntry> entries = null;
            String errMsg = null;
            try {
                JSONArray arr = HostApiClient.listMessages(appCtx, agentId, 160);
                entries = MessageDeleteHelper.parseMessages(arr);
            } catch (Throwable t) {
                errMsg = t.getMessage();
            }
            final List<MessageDeleteHelper.MessageEntry> finalEntries = entries;
            final String finalErr = errMsg;
            MAIN.post(() -> {
                if (activity.isFinishing() || activity.isDestroyed()) return;
                cb.onResult(finalEntries, finalErr);
            });
        });
    }

    private static void confirmSingleDelete(Activity activity, String agentId, MessageDeleteHelper.MessageEntry entry) {
        String preview = entry.text != null ? entry.text.trim() : "";
        if (preview.length() > 140) preview = preview.substring(0, 139) + "…";
        showSandConfirmModal(
                activity,
                Localize.t(activity, "删除这条消息？", "Delete this message?"),
                preview,
                Localize.t(activity, "删除后将无法恢复。", "Deleted messages cannot be recovered."),
                Localize.t(activity, "删除", "Delete"),
                true,
                () -> executeDeleteIds(activity, agentId, Collections.singletonList(entry.id), null));
    }

    /**
     * Renders a centered rounded Sand modal confirmation card over a dimmed backdrop,
     * matching upstream base-dialog-popup / Sand confirmation modal proportions rather than a bottom drawer.
     */
    private static void showSandConfirmModal(Activity activity,
                                             String title,
                                            String quotePreview,
                                            String message,
                                            String confirmLabel,
                                            boolean danger,
                                            Runnable onConfirm) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        final UiChrome.Palette p = UiChrome.palette(activity);
        final float d = activity.getResources().getDisplayMetrics().density;
        final Dialog dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

        FrameLayout backdrop = new FrameLayout(activity);
        backdrop.setBackgroundColor(Color.TRANSPARENT);
        int sidePad = Math.round(24 * d);
        backdrop.setPadding(sidePad, sidePad, sidePad, sidePad);
        backdrop.setOnClickListener(v -> dialog.dismiss());

        int screenW = activity.getResources().getDisplayMetrics().widthPixels;
        int cardW = Math.min(Math.round(320 * d), Math.max(Math.round(240 * d), screenW - sidePad * 2));

        LinearLayout card = new LinearLayout(activity);
        card.setContentDescription("msg_delete_confirm_dialog");
        card.setOrientation(LinearLayout.VERTICAL);
        int cardBg = p.dark ? 0xFF1F1F24 : 0xFFFFFFFF;
        int cardStroke = p.dark ? 0x24FFFFFF : 0x141C1C1C;
        GradientDrawable cardBgDrawable = new GradientDrawable();
        cardBgDrawable.setColor(cardBg);
        cardBgDrawable.setCornerRadius(20f * d);
        cardBgDrawable.setStroke(Math.max(1, Math.round(0.75f * d)), cardStroke);
        card.setBackground(cardBgDrawable);
        if (Build.VERSION.SDK_INT >= 21) {
            card.setElevation(18f * d);
        }
        card.setPadding(Math.round(22 * d), Math.round(20 * d), Math.round(22 * d), Math.round(20 * d));
        card.setClickable(true);
        card.setOnClickListener(v -> {});

        TextView titleTv = new TextView(activity);
        titleTv.setText(title);
        titleTv.setTextColor(p.dark ? 0xFFF5F5F7 : 0xFF1C1C1C);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f);
        titleTv.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(titleTv);

        if (quotePreview != null && !quotePreview.trim().isEmpty()) {
            TextView quoteTv = new TextView(activity);
            quoteTv.setText("“" + quotePreview.trim() + "”");
            quoteTv.setTextColor(p.dark ? 0xFFE4E4E7 : 0xFF1C1C1C);
            quoteTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            quoteTv.setMaxLines(2);
            quoteTv.setEllipsize(TextUtils.TruncateAt.END);
            quoteTv.setPadding(Math.round(12 * d), Math.round(9 * d), Math.round(12 * d), Math.round(9 * d));
            GradientDrawable quoteBg = new GradientDrawable();
            quoteBg.setColor(p.dark ? 0xFF2B2B31 : 0xFFF4F4F6);
            quoteBg.setCornerRadius(12f * d);
            quoteTv.setBackground(quoteBg);
            LinearLayout.LayoutParams qlp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            qlp.topMargin = Math.round(12 * d);
            card.addView(quoteTv, qlp);
        }

        if (message != null && !message.trim().isEmpty()) {
            TextView bodyTv = new TextView(activity);
            bodyTv.setText(message);
            bodyTv.setTextColor(p.dark ? 0xFFA1A1AA : 0xAD1C1C1C);
            bodyTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
            LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            blp.topMargin = Math.round(8 * d);
            card.addView(bodyTv, blp);
        }

        LinearLayout actions = new LinearLayout(activity);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        alp.topMargin = Math.round(20 * d);
        card.addView(actions, alp);

        TextView cancelBtn = new TextView(activity);
        cancelBtn.setContentDescription("msg_delete_confirm_cancel");
        cancelBtn.setText(Localize.t(activity, "取消", "Cancel"));
        cancelBtn.setTextColor(p.dark ? 0xFFF5F5F7 : 0xFF1C1C1C);
        cancelBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        cancelBtn.setTypeface(Typeface.DEFAULT_BOLD);
        cancelBtn.setGravity(Gravity.CENTER);
        cancelBtn.setMinimumHeight(Math.round(42 * d));
        cancelBtn.setBackground(UiChrome.roundRect(p.dark ? 0xFF2D2D33 : 0xFFF2F2F4, Math.round(999 * d), 0, 0));
        cancelBtn.setOnClickListener(v -> dialog.dismiss());
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(0, Math.round(42 * d), 1f);
        clp.rightMargin = Math.round(10 * d);
        actions.addView(cancelBtn, clp);

        TextView okBtn = new TextView(activity);
        okBtn.setContentDescription("msg_delete_confirm_ok");
        okBtn.setText(confirmLabel);
        okBtn.setTextColor(danger ? Color.WHITE : (p.dark ? 0xFF1C1C1C : Color.WHITE));
        okBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        okBtn.setTypeface(Typeface.DEFAULT_BOLD);
        okBtn.setGravity(Gravity.CENTER);
        okBtn.setMinimumHeight(Math.round(42 * d));
        int okBg = danger ? sandDangerFill() : (p.dark ? 0xFFF5F5F7 : 0xFF1C1C1C);
        okBtn.setBackground(UiChrome.roundRect(okBg, Math.round(999 * d), 0, 0));
        okBtn.setOnClickListener(v -> {
            dialog.dismiss();
            if (onConfirm != null) onConfirm.run();
        });
        LinearLayout.LayoutParams olp = new LinearLayout.LayoutParams(0, Math.round(42 * d), 1f);
        actions.addView(okBtn, olp);

        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(cardW, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
        backdrop.addView(card, cardLp);

        dialog.setContentView(backdrop);
        dialog.setCanceledOnTouchOutside(true);
        Window win = dialog.getWindow();
        if (win != null) {
            win.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            win.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.WRAP_CONTENT);
            win.setGravity(Gravity.CENTER);
            win.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            WindowManager.LayoutParams wlp = win.getAttributes();
            wlp.dimAmount = p.dark ? 0.58f : 0.44f;
            win.setAttributes(wlp);
        }
        dialog.show();
    }

    private interface DeleteDoneCallback {
        void onDone(boolean ok, int deletedCount, String errMsg);
    }

    private static void executeDeleteIds(Activity activity, String agentId, List<String> ids, DeleteDoneCallback cb) {
        if (ids == null || ids.isEmpty()) return;
        final Context appCtx = activity.getApplicationContext();
        IO.execute(() -> {
            boolean ok = false;
            int deletedCount = ids.size();
            String errMsg = null;
            try {
                JSONObject res = HostApiClient.deleteMessages(appCtx, agentId, ids);
                if (res != null && res.has("deletedIds")) {
                    JSONArray arr = res.optJSONArray("deletedIds");
                    if (arr != null) deletedCount = arr.length();
                }
                ok = true;
            } catch (Throwable t) {
                errMsg = t.getMessage();
            }
            final boolean finalOk = ok;
            final int finalCount = deletedCount;
            final String finalErr = errMsg;
            MAIN.post(() -> {
                if (activity.isFinishing() || activity.isDestroyed()) return;
                if (finalOk) {
                    MessageDeleteHelper.clearLastTouchedText();
                    Toast.makeText(activity,
                            finalCount == 1
                                    ? Localize.t(activity, "已删除消息", "Message deleted")
                                    : Localize.t(activity, "已删除 " + finalCount + " 条消息", "Deleted " + finalCount + " messages"),
                            Toast.LENGTH_SHORT).show();
                } else {
                    Toast.makeText(activity,
                            finalErr != null && !finalErr.isEmpty()
                                    ? finalErr
                                    : Localize.t(activity, "删除失败，请稍后重试", "Could not delete. Try again."),
                            Toast.LENGTH_SHORT).show();
                }
                if (cb != null) cb.onDone(finalOk, finalCount, finalErr);
            });
        });
    }

    private static void enterInlineMultiSelect(Activity activity, String agentId,
                                               List<MessageDeleteHelper.MessageEntry> entries,
                                               String preselectText,
                                               MessageDeleteHelper.TouchTargetSnapshot preselectSnap) {
        if (sInlineMulti != null) {
            sInlineMulti.exit();
            sInlineMulti = null;
        }
        InlineMultiSelectController ctrl = new InlineMultiSelectController(activity, agentId, entries, preselectText, preselectSnap);
        if (ctrl.enter()) {
            sInlineMulti = ctrl;
        } else {
            Toast.makeText(activity, Localize.t(activity, "请先打开对话页面", "Open a conversation first"), Toast.LENGTH_SHORT).show();
        }
    }

    private static void dismissUpstreamSheetThen(Activity activity,
                                                 MessageDeleteHelper.UpstreamSheetInfo info,
                                                 Runnable next) {
        if (info != null && info.rootDecor != null) {
            try {
                int scrimH = info.closeScrimView != null && info.closeScrimView.getHeight() > 40
                        ? info.closeScrimView.getHeight()
                        : Math.max(80, info.sheetTopPx);
                float tapX = Math.max(40f, info.rootDecor.getWidth() * 0.5f);
                float tapY = Math.max(24f, Math.min(scrimH * 0.5f, 240f));
                long downTime = SystemClock.uptimeMillis();
                MotionEvent down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, tapX, tapY, 0);
                MotionEvent up = MotionEvent.obtain(downTime, downTime + 20L, MotionEvent.ACTION_UP, tapX, tapY, 0);
                info.rootDecor.dispatchTouchEvent(down);
                info.rootDecor.dispatchTouchEvent(up);
                down.recycle();
                up.recycle();
            } catch (Throwable ignored) {}
        }
        MAIN.postDelayed(() -> {
            if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
            if (MessageDeleteHelper.detectUpstreamMessageSheet(activity) != null
                    && info != null && info.rootDecor != null && info.rootDecor.isAttachedToWindow()) {
                try {
                    long now = SystemClock.uptimeMillis();
                    info.rootDecor.dispatchKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK, 0));
                    info.rootDecor.dispatchKeyEvent(new KeyEvent(now, now + 10L, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_BACK, 0));
                } catch (Throwable ignored) {}
                MAIN.postDelayed(() -> {
                    if (!activity.isFinishing() && !activity.isDestroyed()) {
                        next.run();
                    }
                }, 180L);
                return;
            }
            next.run();
        }, 200L);
    }

    /**
     * In-place inline multi-select overlay rendered directly on the live conversation screen:
     * shifts left-aligned message bubbles cleanly rightward, draws circular left-gutter
     * checkboxes synced with the chat ScrollView, toggles rows via quick taps without blocking
     * scrolling, and presents a native Sand bottom bar.
     */
    private static final class InlineMultiSelectController {
        private final Activity mActivity;
        private final String mAgentId;
        private final List<MessageDeleteHelper.MessageEntry> mEntries;
        private final Set<String> mSelected = new LinkedHashSet<>();
        private final UiChrome.Palette mPalette;
        private final float mDensity;
        private final float mShiftPx;
        private final Map<View, Float> mOrigTx = new WeakHashMap<>();
        private final Map<View, Float> mSignedShiftPx = new WeakHashMap<>();
        private final Map<View, Boolean> mCurrentlyShifted = new WeakHashMap<>();
        private final Map<View, CachedRowBinding> mRowBindings = new WeakHashMap<>();
        private final List<VisibleRowSlot> mVisibleSlots = new ArrayList<>();

        private ViewGroup mDecor;
        private ScrollView mChatScroll;
        private FrameLayout mInlineRoot;
        private CheckboxCanvasView mCanvasView;
        private FrameLayout mA11yOverlayLayer;
        private FrameLayout mTopBar;
        private TextView mHeaderPill;
        private LinearLayout mBottomBar;
        private LinearLayout mBottomCapsule;
        private TextView mSelectAllBtn;
        private TextView mCountLabel;
        private TextView mDeleteBtn;
        private ViewTreeObserver.OnPreDrawListener mPreDrawListener;
        private ViewTreeObserver.OnScrollChangedListener mScrollListener;
        private boolean mAttached = false;
        private boolean mBusy = false;
        private String mLastSlotSignature = "";
        private int mLastScrollY = Integer.MIN_VALUE;
        private long mScrollActiveUntilMs = 0L;
        private final Runnable mRebuildA11yTask = this::rebuildA11yMarkers;
        private final Runnable mTrailInvalidateTask = new Runnable() {
            @Override
            public void run() {
                if (!isAttached() || mCanvasView == null) return;
                if (SystemClock.uptimeMillis() < mScrollActiveUntilMs) {
                    mCanvasView.postInvalidateOnAnimation();
                    MAIN.postDelayed(this, 16L);
                }
            }
        };

        private float mDownX;
        private float mDownY;
        private long mDownAt;
        private boolean mTrackingTap = false;

        private static final class CachedRowBinding {
            final String textSnapshot;
            final boolean hasMedia;
            final boolean isLeftSide;
            final String entryId;

            CachedRowBinding(String textSnapshot, boolean hasMedia, boolean isLeftSide, String entryId) {
                this.textSnapshot = textSnapshot != null ? textSnapshot : "";
                this.hasMedia = hasMedia;
                this.isLeftSide = isLeftSide;
                this.entryId = entryId != null ? entryId : "";
            }
        }

        private static final class VisibleRowSlot {
            final Rect screenRect;
            final String entryId;
            final int checkboxCx;
            final int checkboxCy;
            final int checkboxRadius;

            VisibleRowSlot(Rect screenRect, String entryId, int checkboxCx, int checkboxCy, int checkboxRadius) {
                this.screenRect = screenRect;
                this.entryId = entryId;
                this.checkboxCx = checkboxCx;
                this.checkboxCy = checkboxCy;
                this.checkboxRadius = checkboxRadius;
            }
        }

        InlineMultiSelectController(Activity activity, String agentId,
                                    List<MessageDeleteHelper.MessageEntry> entries,
                                    String preselectText,
                                    MessageDeleteHelper.TouchTargetSnapshot preselectSnap) {
            mActivity = activity;
            mAgentId = agentId != null ? agentId : "";
            mEntries = entries != null ? new ArrayList<>(entries) : new ArrayList<>();
            mPalette = UiChrome.palette(activity);
            mDensity = activity.getResources().getDisplayMetrics().density;
            mShiftPx = 38f * mDensity;

            MessageDeleteHelper.MessageEntry initial = MessageDeleteHelper.resolveSingleTouchedEntry(mEntries, preselectSnap);
            if (initial == null) {
                initial = MessageDeleteHelper.matchMessageEntry(mEntries, preselectText);
            }
            if (initial == null && preselectText != null && !preselectText.trim().isEmpty()) {
                String norm = MessageDeleteHelper.normalizeText(preselectText);
                for (int i = mEntries.size() - 1; i >= 0; i--) {
                    String en = MessageDeleteHelper.normalizeText(mEntries.get(i).text);
                    if (en.equals(norm) || (!en.isEmpty() && norm.contains(en))) {
                        initial = mEntries.get(i);
                        break;
                    }
                }
            }
            if (initial != null && !initial.id.isEmpty()) {
                mSelected.add(initial.id);
            }
        }

        boolean isAttached() {
            return mAttached && mInlineRoot != null && mInlineRoot.isAttachedToWindow();
        }

        boolean enter() {
            View rawDecor = mActivity.getWindow() != null ? mActivity.getWindow().getDecorView() : null;
            if (!(rawDecor instanceof ViewGroup)) return false;
            mDecor = (ViewGroup) rawDecor;
            mChatScroll = MessageDeleteHelper.findChatScrollView(mActivity, mDecor);
            if (mChatScroll == null) return false;

            View old = mDecor.findViewWithTag(TAG_INLINE_ROOT);
            if (old != null && old.getParent() instanceof ViewGroup) {
                ((ViewGroup) old.getParent()).removeView(old);
            }

            mInlineRoot = new FrameLayout(mActivity);
            mInlineRoot.setTag(TAG_INLINE_ROOT);
            mInlineRoot.setContentDescription(TAG_INLINE_ROOT);
            mInlineRoot.setClickable(false);
            mInlineRoot.setFocusable(false);

            mCanvasView = new CheckboxCanvasView(mActivity);
            mCanvasView.setContentDescription("msg_delete_inline_checkboxes");
            mCanvasView.setClickable(false);
            mCanvasView.setFocusable(false);
            mInlineRoot.addView(mCanvasView, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            mA11yOverlayLayer = new FrameLayout(mActivity);
            mA11yOverlayLayer.setClickable(false);
            mA11yOverlayLayer.setFocusable(false);
            mInlineRoot.addView(mA11yOverlayLayer, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            buildTopHeaderBar();
            FrameLayout.LayoutParams tlp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            tlp.gravity = Gravity.TOP;
            mInlineRoot.addView(mTopBar, tlp);

            buildBottomBar();
            FrameLayout.LayoutParams blp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            blp.gravity = Gravity.BOTTOM;
            mInlineRoot.addView(mBottomBar, blp);

            applySystemInsets();

            mDecor.addView(mInlineRoot, new ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            mAttached = true;

            mScrollListener = () -> {
                if (!isAttached() || mCanvasView == null) return;
                mScrollActiveUntilMs = SystemClock.uptimeMillis() + 260L;
                mCanvasView.invalidate();
                MAIN.removeCallbacks(mTrailInvalidateTask);
                MAIN.postDelayed(mTrailInvalidateTask, 16L);
            };
            mChatScroll.getViewTreeObserver().addOnScrollChangedListener(mScrollListener);

            mPreDrawListener = () -> {
                if (!mAttached || mChatScroll == null) return true;
                syncChatRows(false);
                int sy = mChatScroll.getScrollY();
                if (sy != mLastScrollY || SystemClock.uptimeMillis() < mScrollActiveUntilMs) {
                    mLastScrollY = sy;
                    if (mCanvasView != null) mCanvasView.invalidate();
                }
                return true;
            };
            mDecor.getViewTreeObserver().addOnPreDrawListener(mPreDrawListener);

            updateBottomBarState();
            syncChatRows(false);
            if (mCanvasView != null) mCanvasView.invalidate();
            scheduleA11yRebuild(80L);
            return true;
        }

        void exit() {
            if (!mAttached) return;
            mAttached = false;
            MAIN.removeCallbacks(mRebuildA11yTask);
            MAIN.removeCallbacks(mTrailInvalidateTask);
            try {
                if (mPreDrawListener != null && mDecor != null) {
                    mDecor.getViewTreeObserver().removeOnPreDrawListener(mPreDrawListener);
                }
            } catch (Throwable ignored) {}
            mPreDrawListener = null;
            try {
                if (mScrollListener != null && mChatScroll != null) {
                    mChatScroll.getViewTreeObserver().removeOnScrollChangedListener(mScrollListener);
                }
            } catch (Throwable ignored) {}
            mScrollListener = null;

            for (Map.Entry<View, Float> e : mOrigTx.entrySet()) {
                View v = e.getKey();
                Float orig = e.getValue();
                if (v != null && orig != null) {
                    try {
                        v.setTranslationX(orig);
                    } catch (Throwable ignored) {}
                }
            }
            mOrigTx.clear();
            mSignedShiftPx.clear();
            mCurrentlyShifted.clear();
            mRowBindings.clear();
            mVisibleSlots.clear();

            try {
                if (mInlineRoot != null && mInlineRoot.getParent() instanceof ViewGroup) {
                    ((ViewGroup) mInlineRoot.getParent()).removeView(mInlineRoot);
                }
            } catch (Throwable ignored) {}
            mInlineRoot = null;
            mCanvasView = null;
            mA11yOverlayLayer = null;
            mTopBar = null;
            mHeaderPill = null;
            mBottomBar = null;
            mBottomCapsule = null;
        }

        private GradientDrawable makeSandFloatingPillBg() {
            int bg = mPalette.dark ? 0xF226262A : 0xF7FFFFFF;
            int stroke = mPalette.dark ? 0x22FFFFFF : 0x181C1C1C;
            GradientDrawable gd = new GradientDrawable();
            gd.setColor(bg);
            gd.setCornerRadius(dp(999));
            gd.setStroke(Math.max(1, Math.round(0.75f * mDensity)), stroke);
            return gd;
        }

        private void buildTopHeaderBar() {
            mTopBar = new FrameLayout(mActivity);
            mTopBar.setContentDescription("msg_delete_top_bar");
            mTopBar.setClickable(true);
            mTopBar.setFocusable(false);
            int solidBg = mPalette.dark ? 0xFF000000 : 0xFFFFFFFF;
            GradientDrawable veil = new GradientDrawable(
                    GradientDrawable.Orientation.TOP_BOTTOM,
                    new int[]{solidBg, solidBg, solidBg, solidBg, solidBg, Color.TRANSPARENT});
            mTopBar.setBackground(veil);
            int statusH = resolveStatusBarTopInset(mActivity, mDecor);
            mTopBar.setPadding(dp(16), statusH + dp(8), dp(16), dp(18));

            LinearLayout row = new LinearLayout(mActivity);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            mTopBar.addView(row, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            TextView closeBtn = new TextView(mActivity);
            closeBtn.setContentDescription("msg_delete_cancel_multi_top");
            Typeface iconsTf = getCursorIconsTypeface(mActivity);
            if (iconsTf != null) {
                closeBtn.setTypeface(iconsTf);
                closeBtn.setText(ICON_CLOSE);
                closeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
            } else {
                closeBtn.setTypeface(Typeface.DEFAULT_BOLD);
                closeBtn.setText("✕");
                closeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
            }
            closeBtn.setTextColor(mPalette.textPrimary);
            closeBtn.setIncludeFontPadding(false);
            closeBtn.setGravity(Gravity.CENTER);
            closeBtn.setBackground(makeSandFloatingPillBg());
            if (Build.VERSION.SDK_INT >= 21) closeBtn.setElevation(dp(4));
            closeBtn.setOnClickListener(v -> {
                if (!mBusy) {
                    exit();
                    sInlineMulti = null;
                }
            });
            LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(dp(44), dp(44));
            row.addView(closeBtn, clp);

            mHeaderPill = new TextView(mActivity);
            mHeaderPill.setTextColor(mPalette.textPrimary);
            mHeaderPill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            mHeaderPill.setTypeface(Typeface.DEFAULT_BOLD);
            mHeaderPill.setGravity(Gravity.CENTER);
            mHeaderPill.setPadding(dp(16), 0, dp(16), 0);
            mHeaderPill.setBackground(makeSandFloatingPillBg());
            if (Build.VERSION.SDK_INT >= 21) mHeaderPill.setElevation(dp(4));
            LinearLayout.LayoutParams hlp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, dp(44));
            hlp.leftMargin = dp(10);
            row.addView(mHeaderPill, hlp);

            View spacer = new View(mActivity);
            row.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1f));

            mSelectAllBtn = new TextView(mActivity);
            mSelectAllBtn.setContentDescription("msg_delete_select_all");
            mSelectAllBtn.setTextColor(mPalette.textPrimary);
            mSelectAllBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
            mSelectAllBtn.setTypeface(Typeface.DEFAULT_BOLD);
            mSelectAllBtn.setGravity(Gravity.CENTER);
            mSelectAllBtn.setPadding(dp(16), 0, dp(16), 0);
            mSelectAllBtn.setBackground(makeSandFloatingPillBg());
            if (Build.VERSION.SDK_INT >= 21) mSelectAllBtn.setElevation(dp(4));
            mSelectAllBtn.setOnClickListener(v -> toggleSelectAll());
            LinearLayout.LayoutParams salp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, dp(44));
            row.addView(mSelectAllBtn, salp);
        }

        private void buildBottomBar() {
            mBottomBar = new LinearLayout(mActivity);
            mBottomBar.setContentDescription("msg_delete_inline_bar");
            mBottomBar.setOrientation(LinearLayout.VERTICAL);
            int bgPaper = mPalette.bgPaper;
            GradientDrawable bottomMask = new GradientDrawable(
                    GradientDrawable.Orientation.TOP_BOTTOM,
                    new int[]{Color.TRANSPARENT, bgPaper, bgPaper, bgPaper, bgPaper, bgPaper});
            mBottomBar.setBackground(bottomMask);
            mBottomBar.setClickable(true);
            mBottomBar.setFocusable(false);
            int navH = resolveNavBarBottomInset(mActivity, mDecor);
            mBottomBar.setPadding(dp(16), dp(22), dp(16), Math.max(dp(16), navH + dp(8)));

            mBottomCapsule = new LinearLayout(mActivity);
            mBottomCapsule.setOrientation(LinearLayout.HORIZONTAL);
            mBottomCapsule.setGravity(Gravity.CENTER_VERTICAL);
            mBottomCapsule.setMinimumHeight(dp(56));
            mBottomCapsule.setPadding(dp(10), dp(8), dp(10), dp(8));
            mBottomCapsule.setBackground(makeSandFloatingPillBg());
            mBottomCapsule.setClickable(true);
            mBottomCapsule.setFocusable(true);
            if (Build.VERSION.SDK_INT >= 21) {
                mBottomCapsule.setElevation(dp(8));
            }
            mBottomBar.addView(mBottomCapsule, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            TextView cancelBtn = new TextView(mActivity);
            cancelBtn.setContentDescription("msg_delete_cancel_multi");
            cancelBtn.setText(Localize.t(mActivity, "取消", "Cancel"));
            cancelBtn.setTextColor(mPalette.textPrimary);
            cancelBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            cancelBtn.setTypeface(Typeface.DEFAULT_BOLD);
            cancelBtn.setGravity(Gravity.CENTER);
            cancelBtn.setMinimumHeight(dp(38));
            cancelBtn.setPadding(dp(16), dp(8), dp(16), dp(8));
            cancelBtn.setBackground(UiChrome.roundRect(mPalette.dark ? 0xFF34343A : 0xFFF2F2F4, dp(999), 0, 0));
            cancelBtn.setOnClickListener(v -> {
                if (!mBusy) {
                    exit();
                    sInlineMulti = null;
                }
            });
            mBottomCapsule.addView(cancelBtn);

            mCountLabel = new TextView(mActivity);
            mCountLabel.setContentDescription("msg_delete_selected_count");
            mCountLabel.setTextColor(mPalette.textSecondary);
            mCountLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            mCountLabel.setGravity(Gravity.CENTER);
            mCountLabel.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            mBottomCapsule.addView(mCountLabel);

            mDeleteBtn = new TextView(mActivity);
            mDeleteBtn.setContentDescription("msg_delete_confirm_multi");
            mDeleteBtn.setTextColor(Color.WHITE);
            mDeleteBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            mDeleteBtn.setTypeface(Typeface.DEFAULT_BOLD);
            mDeleteBtn.setGravity(Gravity.CENTER);
            mDeleteBtn.setMinimumHeight(dp(38));
            mDeleteBtn.setPadding(dp(18), dp(8), dp(18), dp(8));
            mDeleteBtn.setBackground(UiChrome.roundRect(sandDangerFill(), dp(999), 0, 0));
            mDeleteBtn.setOnClickListener(v -> onConfirmBatchDelete());
            mBottomCapsule.addView(mDeleteBtn);
        }

        private void applySystemInsets() {
            int fallbackTop = resolveStatusBarTopInset(mActivity, mDecor);
            int fallbackBottom = resolveNavBarBottomInset(mActivity, mDecor);
            if (mTopBar != null) {
                mTopBar.setPadding(dp(16), fallbackTop + dp(8), dp(16), dp(18));
            }
            if (mBottomBar != null) {
                mBottomBar.setPadding(dp(16), dp(22), dp(16), Math.max(dp(16), fallbackBottom + dp(8)));
            }
            if (Build.VERSION.SDK_INT >= 30) {
                mInlineRoot.setOnApplyWindowInsetsListener((v, insets) -> {
                    Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    int topPad = Math.max(fallbackTop, bars.top);
                    int botPad = Math.max(fallbackBottom, bars.bottom);
                    if (mTopBar != null) {
                        mTopBar.setPadding(Math.max(dp(16), bars.left + dp(12)),
                                topPad + dp(8),
                                Math.max(dp(16), bars.right + dp(12)),
                                dp(18));
                    }
                    if (mBottomBar != null) {
                        mBottomBar.setPadding(Math.max(dp(16), bars.left + dp(12)),
                                dp(22),
                                Math.max(dp(16), bars.right + dp(12)),
                                Math.max(dp(16), botPad + dp(8)));
                    }
                    return insets;
                });
                mInlineRoot.requestApplyInsets();
            }
        }

        private int mClipTopPx = 0;
        private int mClipBottomPx = Integer.MAX_VALUE;

        private void scheduleA11yRebuild(long delayMs) {
            MAIN.removeCallbacks(mRebuildA11yTask);
            MAIN.postDelayed(mRebuildA11yTask, delayMs);
        }

        private boolean syncRowShiftsOnly() {
            if (!isAttached() || mChatScroll == null || !mChatScroll.isAttachedToWindow()) return false;
            int barTopPx = resolveBarClipTop();
            List<MessageDeleteHelper.ChatRowHit> rows =
                    MessageDeleteHelper.collectVisibleChatRows(mChatScroll, barTopPx + dp(80), mDensity);
            for (MessageDeleteHelper.ChatRowHit hit : rows) {
                if (!mRowBindings.containsKey(hit.rowView)) {
                    return true;
                }
            }
            return false;
        }

        private int resolveTopClip() {
            int topClip = dp(64);
            if (mTopBar != null && mTopBar.getHeight() > 0) {
                int[] loc = new int[2];
                mTopBar.getLocationOnScreen(loc);
                topClip = Math.max(topClip, loc[1] + mTopBar.getHeight() - dp(12));
            }
            return topClip;
        }

        private int resolveBarClipTop() {
            int barTopPx = mDecor != null ? mDecor.getHeight() : 0;
            if (mBottomCapsule != null && mBottomCapsule.getHeight() > 0) {
                int[] loc = new int[2];
                mBottomCapsule.getLocationOnScreen(loc);
                if (loc[1] > 0) barTopPx = loc[1] + dp(2);
            } else if (barTopPx > dp(90)) {
                barTopPx -= dp(86);
            }
            return barTopPx;
        }

        private void syncChatRows(boolean triggerInvalidate) {
            if (!isAttached()) return;
            if (mChatScroll == null || !mChatScroll.isAttachedToWindow()) {
                mChatScroll = MessageDeleteHelper.findChatScrollView(mActivity, mDecor);
                if (mChatScroll == null) return;
            }
            int topSafePx = resolveTopClip();
            int barTopPx = resolveBarClipTop();
            mClipTopPx = topSafePx;
            mClipBottomPx = barTopPx;

            List<MessageDeleteHelper.ChatRowHit> rows =
                    MessageDeleteHelper.collectVisibleChatRows(mChatScroll, mDecor.getHeight(), mDensity);

            boolean needsResolve = false;
            for (MessageDeleteHelper.ChatRowHit hit : rows) {
                CachedRowBinding cached = mRowBindings.get(hit.rowView);
                if (cached == null || !cached.textSnapshot.equals(hit.text) || cached.hasMedia != hit.hasMedia) {
                    needsResolve = true;
                    break;
                }
            }

            List<MessageDeleteHelper.MessageEntry> freshResolved = needsResolve
                    ? MessageDeleteHelper.resolveEntriesForVisibleRows(mEntries, rows)
                    : null;

            int cbCx = dp(22);
            int cbR = dp(10.5f);
            List<VisibleRowSlot> nextSlots = new ArrayList<>(rows.size());
            StringBuilder sig = new StringBuilder();
            for (int i = 0; i < rows.size(); i++) {
                MessageDeleteHelper.ChatRowHit hit = rows.get(i);
                View v = hit.rowView;

                String entryId = "";
                CachedRowBinding cached = mRowBindings.get(v);
                if (cached != null && cached.textSnapshot.equals(hit.text) && cached.hasMedia == hit.hasMedia) {
                    entryId = cached.entryId;
                } else if (freshResolved != null) {
                    MessageDeleteHelper.MessageEntry entry = freshResolved.get(i);
                    entryId = entry != null ? entry.id : "";
                    if (!entryId.isEmpty()) {
                        mRowBindings.put(v, new CachedRowBinding(hit.text, hit.hasMedia, hit.isLeftSide, entryId));
                    }
                }

                Float orig = mOrigTx.get(v);
                Float signedShift = mSignedShiftPx.get(v);
                if (orig == null || signedShift == null) {
                    orig = v.getTranslationX();
                    Rect baseR = MessageDeleteHelper.getTransformedScreenRect(v);
                    v.setTranslationX(orig + mShiftPx);
                    Rect probeR = MessageDeleteHelper.getTransformedScreenRect(v);
                    v.setTranslationX(orig);
                    signedShift = (baseR != null && probeR != null && probeR.left < baseR.left)
                            ? -mShiftPx
                            : mShiftPx;
                    mOrigTx.put(v, orig);
                    mSignedShiftPx.put(v, signedShift);
                }
                boolean wasShifted = Boolean.TRUE.equals(mCurrentlyShifted.get(v));
                int unshiftedLeft = hit.bubbleRect.left - (wasShifted ? Math.round(mShiftPx) : 0);
                boolean shouldShiftLeft = unshiftedLeft < dp(52);
                float desiredTx = shouldShiftLeft ? (orig + signedShift) : orig;
                if (Math.abs(v.getTranslationX() - desiredTx) > 0.5f) {
                    v.setTranslationX(desiredTx);
                }
                mCurrentlyShifted.put(v, shouldShiftLeft);

                if (entryId.isEmpty()) continue;
                Rect targetRect = hit.bubbleRect;
                int clampedTop = Math.max(targetRect.top + dp(18), Math.min(targetRect.bottom - dp(18), targetRect.top + dp(24)));
                int cy = targetRect.height() <= dp(64) ? targetRect.centerY() : clampedTop;
                if (cy + cbR < topSafePx - dp(16) || cy - cbR > barTopPx + dp(16)) continue;
                nextSlots.add(new VisibleRowSlot(targetRect, entryId, cbCx, cy, cbR));
                sig.append(entryId).append('@').append(cy / 8)
                        .append(':').append(mSelected.contains(entryId) ? '1' : '0').append(';');
            }

            mVisibleSlots.clear();
            mVisibleSlots.addAll(nextSlots);
            if (triggerInvalidate && mCanvasView != null) {
                mCanvasView.invalidate();
            }

            String newSig = sig.toString();
            if (!newSig.equals(mLastSlotSignature)) {
                mLastSlotSignature = newSig;
                scheduleA11yRebuild(240L);
            }
        }

        private void rebuildA11yMarkers() {
            if (!isAttached() || mA11yOverlayLayer == null) return;
            mA11yOverlayLayer.removeAllViews();
            int size = dp(24);
            for (VisibleRowSlot slot : mVisibleSlots) {
                View marker = new View(mActivity);
                marker.setContentDescription("msg_delete_cb_" + slot.entryId + ":"
                        + (mSelected.contains(slot.entryId) ? "checked" : "unchecked"));
                marker.setClickable(false);
                marker.setFocusable(false);
                marker.setEnabled(false);
                FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(size, size);
                lp.leftMargin = Math.max(0, slot.checkboxCx - size / 2);
                lp.topMargin = Math.max(0, slot.checkboxCy - size / 2);
                mA11yOverlayLayer.addView(marker, lp);
            }
        }

        boolean onTouchEvent(Activity activity, View decor, MotionEvent ev) {
            if (!isAttached() || mBusy) return false;
            int action = ev.getActionMasked();
            float rawX = ev.getRawX();
            float rawY = ev.getRawY();

            if (mTopBar != null && mTopBar.getHeight() > 0) {
                int[] loc = new int[2];
                mTopBar.getLocationOnScreen(loc);
                if (rawY <= loc[1] + mTopBar.getHeight() - dp(6)) {
                    if (action == MotionEvent.ACTION_DOWN) mTrackingTap = false;
                    return false;
                }
            }
            if (mBottomBar != null && mBottomBar.getHeight() > 0) {
                int[] loc = new int[2];
                mBottomBar.getLocationOnScreen(loc);
                if (rawY >= loc[1]) {
                    if (action == MotionEvent.ACTION_DOWN) mTrackingTap = false;
                    return false;
                }
            }

            if (action == MotionEvent.ACTION_DOWN) {
                mDownX = rawX;
                mDownY = rawY;
                mDownAt = SystemClock.uptimeMillis();
                mTrackingTap = true;
                return false;
            }
            if (action == MotionEvent.ACTION_MOVE && mTrackingTap) {
                float slop = ViewConfiguration.get(activity).getScaledTouchSlop() * 1.4f;
                if (Math.hypot(rawX - mDownX, rawY - mDownY) > slop) {
                    mTrackingTap = false;
                }
                return false;
            }
            if (action == MotionEvent.ACTION_CANCEL) {
                mTrackingTap = false;
                return false;
            }
            if (action == MotionEvent.ACTION_UP && mTrackingTap) {
                mTrackingTap = false;
                long dt = SystemClock.uptimeMillis() - mDownAt;
                float slop = ViewConfiguration.get(activity).getScaledTouchSlop() * 1.5f;
                if (dt > 500L || Math.hypot(rawX - mDownX, rawY - mDownY) > slop) {
                    return false;
                }
                syncChatRows(false);
                VisibleRowSlot hit = findTappedSlot(rawY);
                if (hit != null) {
                    if (mSelected.contains(hit.entryId)) mSelected.remove(hit.entryId);
                    else mSelected.add(hit.entryId);
                    try {
                        if (mInlineRoot != null) {
                            mInlineRoot.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
                        }
                    } catch (Throwable ignored) {}
                    updateBottomBarState();
                    if (mCanvasView != null) mCanvasView.invalidate();
                    mLastSlotSignature = "";
                    scheduleA11yRebuild(40L);
                    return true;
                }
            }
            return false;
        }

        private VisibleRowSlot findTappedSlot(float rawY) {
            for (VisibleRowSlot slot : mVisibleSlots) {
                if (rawY >= slot.screenRect.top - dp(4) && rawY <= slot.screenRect.bottom + dp(4)) {
                    return slot;
                }
            }
            VisibleRowSlot nearest = null;
            float bestDist = dp(28);
            for (VisibleRowSlot slot : mVisibleSlots) {
                float d = Math.abs(rawY - slot.checkboxCy);
                if (d < bestDist) {
                    bestDist = d;
                    nearest = slot;
                }
            }
            return nearest;
        }

        private void toggleSelectAll() {
            if (mBusy || mEntries.isEmpty()) return;
            boolean allSelected = true;
            for (MessageDeleteHelper.MessageEntry m : mEntries) {
                if (!m.id.isEmpty() && !mSelected.contains(m.id)) {
                    allSelected = false;
                    break;
                }
            }
            if (allSelected) {
                mSelected.clear();
            } else {
                for (MessageDeleteHelper.MessageEntry m : mEntries) {
                    if (!m.id.isEmpty()) mSelected.add(m.id);
                }
            }
            updateBottomBarState();
            if (mCanvasView != null) mCanvasView.invalidate();
            mLastSlotSignature = "";
            scheduleA11yRebuild(40L);
        }

        private void updateBottomBarState() {
            if (mBottomBar == null) return;
            int n = mSelected.size();
            String selectedText = n > 0
                    ? Localize.t(mActivity, "已选 " + n + " 条", n + " selected")
                    : Localize.t(mActivity, "选择消息", "Select messages");
            if (mHeaderPill != null) {
                mHeaderPill.setText(selectedText);
            }
            mCountLabel.setText(n > 0
                    ? Localize.t(mActivity, "已选 " + n + " 条", n + " selected")
                    : Localize.t(mActivity, "轻点消息进行选择", "Tap messages to select"));
            mDeleteBtn.setText(n > 0
                    ? Localize.t(mActivity, "删除 (" + n + ")", "Delete (" + n + ")")
                    : Localize.t(mActivity, "删除", "Delete"));
            boolean enabled = n > 0 && !mBusy;
            mDeleteBtn.setEnabled(enabled);
            if (enabled) {
                mDeleteBtn.setBackground(UiChrome.roundRect(sandDangerFill(), dp(999), 0, 0));
                mDeleteBtn.setTextColor(Color.WHITE);
                mDeleteBtn.setAlpha(1f);
            } else {
                mDeleteBtn.setBackground(UiChrome.roundRect(mPalette.dark ? 0x22FFFFFF : 0x121C1C1C, dp(999), 0, 0));
                mDeleteBtn.setTextColor(mPalette.dark ? 0x66FFFFFF : 0x521C1C1C);
                mDeleteBtn.setAlpha(1f);
            }

            boolean allSelected = !mEntries.isEmpty();
            for (MessageDeleteHelper.MessageEntry m : mEntries) {
                if (!m.id.isEmpty() && !mSelected.contains(m.id)) {
                    allSelected = false;
                    break;
                }
            }
            mSelectAllBtn.setText(allSelected
                    ? Localize.t(mActivity, "取消全选", "Deselect all")
                    : Localize.t(mActivity, "全选", "Select all"));
        }

        private void onConfirmBatchDelete() {
            if (mBusy || mSelected.isEmpty()) return;
            final List<String> ids = new ArrayList<>(mSelected);
            int n = ids.size();
            String title = n == 1
                    ? Localize.t(mActivity, "删除已选消息？", "Delete selected message?")
                    : Localize.t(mActivity, "删除已选的 " + n + " 条消息？", "Delete " + n + " messages?");
            String body = Localize.t(mActivity,
                    "所选消息将被永久删除，此操作无法撤销。",
                    "Selected messages will be permanently deleted. This cannot be undone.");
            showSandConfirmModal(
                    mActivity,
                    title,
                    null,
                    body,
                    Localize.t(mActivity, "删除", "Delete"),
                    true,
                    () -> {
                        if (!isAttached()) return;
                        mBusy = true;
                        mDeleteBtn.setEnabled(false);
                        mDeleteBtn.setAlpha(0.6f);
                        mDeleteBtn.setText(Localize.t(mActivity, "正在删除…", "Deleting…"));
                        executeDeleteIds(mActivity, mAgentId, ids, (ok, deletedCount, err) -> {
                            mBusy = false;
                            if (ok) {
                                exit();
                                sInlineMulti = null;
                            } else {
                                updateBottomBarState();
                            }
                        });
                    });
        }

        private int dp(float v) {
            return Math.max(1, Math.round(v * mDensity));
        }

        private final class CheckboxCanvasView extends View {
            private final Paint mPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            private final Path mCheckPath = new Path();

            CheckboxCanvasView(Context context) {
                super(context);
            }

            @Override
            protected void onDraw(Canvas canvas) {
                super.onDraw(canvas);
                if (!mAttached) return;
                // Compute row geometry inside onDraw so checkboxes read exact post-computeScroll coordinates
                // in the very same frame as the chat bubbles without 1-frame fling lag or edge popping.
                syncChatRows(false);
                int clipTop = Math.max(0, mClipTopPx);
                int clipBottom = Math.min(getHeight(), mClipBottomPx);
                int[] canvasLoc = new int[2];
                getLocationOnScreen(canvasLoc);
                canvas.save();
                if (clipBottom > clipTop) {
                    canvas.clipRect(0, clipTop - canvasLoc[1], getWidth(), clipBottom - canvasLoc[1]);
                }
                int checkedFill = mPalette.dark ? 0xFFF5F5F7 : 0xFF1C1C1C;
                int checkStroke = mPalette.dark ? 0xFF1C1C1C : Color.WHITE;
                int uncheckedFill = mPalette.dark ? 0x3326262A : 0xE6FFFFFF;
                int uncheckedStroke = mPalette.dark ? 0x80FFFFFF : 0x521C1C1C;
                for (VisibleRowSlot slot : mVisibleSlots) {
                    boolean checked = mSelected.contains(slot.entryId);
                    float cx = slot.checkboxCx - canvasLoc[0];
                    float cy = slot.checkboxCy - canvasLoc[1];
                    float r = slot.checkboxRadius;
                    if (checked) {
                        mPaint.setStyle(Paint.Style.FILL);
                        mPaint.setColor(checkedFill);
                        canvas.drawCircle(cx, cy, r, mPaint);

                        mPaint.setStyle(Paint.Style.STROKE);
                        mPaint.setStrokeWidth(Math.max(2f, r * 0.21f));
                        mPaint.setStrokeCap(Paint.Cap.ROUND);
                        mPaint.setStrokeJoin(Paint.Join.ROUND);
                        mPaint.setColor(checkStroke);
                        mCheckPath.reset();
                        mCheckPath.moveTo(cx - r * 0.40f, cy + r * 0.03f);
                        mCheckPath.lineTo(cx - r * 0.10f, cy + r * 0.32f);
                        mCheckPath.lineTo(cx + r * 0.42f, cy - r * 0.28f);
                        canvas.drawPath(mCheckPath, mPaint);
                    } else {
                        mPaint.setStyle(Paint.Style.FILL);
                        mPaint.setColor(uncheckedFill);
                        canvas.drawCircle(cx, cy, r, mPaint);

                        mPaint.setStyle(Paint.Style.STROKE);
                        mPaint.setStrokeWidth(Math.max(1.5f, r * 0.14f));
                        mPaint.setColor(uncheckedStroke);
                        canvas.drawCircle(cx, cy, r, mPaint);
                    }
                }
                canvas.restore();
            }
        }
    }

    private static final class GlyphDrawable extends Drawable {
        static final int TRASH = 1;
        static final int MULTI = 2;

        private final int mKind;
        private final int mSizePx;
        private final Paint mPaint = new Paint(Paint.ANTI_ALIAS_FLAG);

        GlyphDrawable(int kind, int color, int sizePx, int strokePx) {
            mKind = kind;
            mSizePx = sizePx;
            mPaint.setColor(color);
            mPaint.setStyle(Paint.Style.STROKE);
            mPaint.setStrokeWidth(strokePx);
            mPaint.setStrokeCap(Paint.Cap.ROUND);
            mPaint.setStrokeJoin(Paint.Join.ROUND);
        }

        @Override public int getIntrinsicWidth() { return mSizePx; }
        @Override public int getIntrinsicHeight() { return mSizePx; }

        @Override
        public void draw(Canvas canvas) {
            Rect b = getBounds();
            float s = Math.min(b.width(), b.height()) / 24f;
            float ox = b.left + (b.width() - 24f * s) * 0.5f;
            float oy = b.top + (b.height() - 24f * s) * 0.5f;
            canvas.save();
            canvas.translate(ox, oy);
            canvas.scale(s, s);
            if (mKind == TRASH) {
                canvas.drawLine(3f, 6f, 21f, 6f, mPaint);
                canvas.drawLine(9f, 3f, 15f, 3f, mPaint);
                Path body = new Path();
                body.moveTo(6f, 6f);
                body.lineTo(7f, 20f);
                body.lineTo(17f, 20f);
                body.lineTo(18f, 6f);
                canvas.drawPath(body, mPaint);
            } else {
                canvas.drawCircle(5.5f, 7.5f, 1.8f, mPaint);
                canvas.drawLine(10.5f, 7.5f, 20f, 7.5f, mPaint);
                canvas.drawCircle(5.5f, 16.5f, 1.8f, mPaint);
                canvas.drawLine(10.5f, 16.5f, 20f, 16.5f, mPaint);
            }
            canvas.restore();
        }

        @Override public void setAlpha(int alpha) {}
        @Override public void setColorFilter(ColorFilter colorFilter) {}
        @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
    }
}
