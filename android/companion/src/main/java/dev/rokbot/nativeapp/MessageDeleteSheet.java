package dev.rokbot.nativeapp;

import android.app.Activity;
import android.app.AlertDialog;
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
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.Editable;
import android.text.TextUtils;
import android.text.TextWatcher;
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
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.ref.WeakReference;
import java.text.DateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Docks native "Delete message" + "Select to delete" actions cleanly above the upstream
 * React Native chat message long-press sheet, and provides a native multi-select sheet.
 */
final class MessageDeleteSheet {
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final long WATCH_INTERVAL_MS = 180L;

    private static WeakReference<Activity> sActivityRef = new WeakReference<>(null);
    private static ViewTreeObserver.OnWindowFocusChangeListener sFocusListener;
    private static WeakReference<View> sObservedDecor = new WeakReference<>(null);
    private static WeakReference<ActionDockDialog> sDockDialog = new WeakReference<>(null);
    private static WeakReference<Dialog> sModalDialog = new WeakReference<>(null);
    private static final Runnable sPollRunnable = MessageDeleteSheet::pollUpstreamSheet;

    private MessageDeleteSheet() {}

    static void onReactResumed(Activity activity) {
        if (activity == null) return;
        sActivityRef = new WeakReference<>(activity);
        attachFocusListener(activity);
    }

    static void onReactPaused(Activity activity) {
        MAIN.removeCallbacks(sPollRunnable);
        dismissDock();
        if (activity != null && sActivityRef.get() == activity) {
            sActivityRef = new WeakReference<>(null);
        }
    }

    private static void attachFocusListener(Activity activity) {
        View decor = activity.getWindow() != null ? activity.getWindow().getDecorView() : null;
        if (decor == null) return;
        View prev = sObservedDecor.get();
        if (prev == decor && sFocusListener != null) return;
        if (prev != null && sFocusListener != null) {
            try {
                prev.getViewTreeObserver().removeOnWindowFocusChangeListener(sFocusListener);
            } catch (Throwable ignored) {}
        }
        sFocusListener = hasFocus -> {
            if (!hasFocus && Storage.isPaired(activity)) {
                MAIN.removeCallbacks(sPollRunnable);
                MAIN.postDelayed(sPollRunnable, 80L);
                MAIN.postDelayed(sPollRunnable, 220L);
            } else if (hasFocus) {
                MAIN.removeCallbacks(sPollRunnable);
                dismissDock();
            }
        };
        try {
            decor.getViewTreeObserver().addOnWindowFocusChangeListener(sFocusListener);
            sObservedDecor = new WeakReference<>(decor);
        } catch (Throwable ignored) {}
    }

    private static void pollUpstreamSheet() {
        Activity activity = sActivityRef.get();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            dismissDock();
            return;
        }
        if (!Storage.isPaired(activity)) {
            dismissDock();
            return;
        }
        Dialog activeModal = sModalDialog.get();
        if (activeModal != null && activeModal.isShowing()) {
            dismissDock();
            return;
        }
        MessageDeleteHelper.UpstreamSheetInfo info = MessageDeleteHelper.detectUpstreamMessageSheet(activity);
        if (info == null) {
            dismissDock();
            return;
        }
        String agentId = MessageDeleteHelper.activeAgentId();
        if (agentId == null || agentId.isEmpty()) {
            dismissDock();
            return;
        }
        showOrUpdateDock(activity, agentId, info);
        MAIN.removeCallbacks(sPollRunnable);
        MAIN.postDelayed(sPollRunnable, WATCH_INTERVAL_MS);
    }

    private static void showOrUpdateDock(Activity activity, String agentId, MessageDeleteHelper.UpstreamSheetInfo info) {
        ActionDockDialog existing = sDockDialog.get();
        if (existing != null && existing.isShowing() && existing.mActivity == activity) {
            existing.updateAnchor(info);
            return;
        }
        dismissDock();
        ActionDockDialog dock = new ActionDockDialog(activity, agentId, info, MessageDeleteHelper.lastTouchedText());
        sDockDialog = new WeakReference<>(dock);
        try {
            dock.show();
        } catch (Throwable ignored) {}
    }

    static void dismissDock() {
        ActionDockDialog dock = sDockDialog.get();
        if (dock != null) {
            try {
                if (dock.isShowing()) dock.dismiss();
            } catch (Throwable ignored) {}
            sDockDialog = new WeakReference<>(null);
        }
    }

    private static void closeUpstreamSheet(Activity activity, MessageDeleteHelper.UpstreamSheetInfo info) {
        if (info != null && info.closeScrimView != null) {
            try {
                if (info.closeScrimView.performClick()) return;
            } catch (Throwable ignored) {}
        }
        if (info != null && info.rootDecor != null) {
            try {
                int x = Math.max(100, info.rootDecor.getWidth() / 2);
                int y = Math.max(120, Math.min(360, info.sheetTopPx / 2));
                long now = SystemClock.uptimeMillis();
                MotionEvent down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, x, y, 0);
                MotionEvent up = MotionEvent.obtain(now, now + 25L, MotionEvent.ACTION_UP, x, y, 0);
                info.rootDecor.dispatchTouchEvent(down);
                info.rootDecor.dispatchTouchEvent(up);
                down.recycle();
                up.recycle();
                return;
            } catch (Throwable ignored) {}
        }
        if (activity != null) {
            try {
                activity.dispatchKeyEvent(new android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_BACK));
                activity.dispatchKeyEvent(new android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, android.view.KeyEvent.KEYCODE_BACK));
            } catch (Throwable ignored) {}
        }
    }

    static void startSingleDelete(Activity activity, String agentId, String touchedText) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        final Context appCtx = activity.getApplicationContext();
        IO.execute(() -> {
            List<MessageDeleteHelper.MessageEntry> loaded = Collections.emptyList();
            String errMsg = null;
            try {
                JSONArray arr = HostApiClient.listMessages(appCtx, agentId, 200);
                loaded = MessageDeleteHelper.parseMessages(arr);
            } catch (Throwable t) {
                errMsg = t.getMessage();
            }
            final List<MessageDeleteHelper.MessageEntry> messages = loaded;
            final String finalErr = errMsg;
            activity.runOnUiThread(() -> {
                if (activity.isFinishing() || activity.isDestroyed()) return;
                if (messages.isEmpty()) {
                    Toast.makeText(activity,
                            finalErr != null && !finalErr.isEmpty()
                                    ? finalErr
                                    : Localize.t(activity, "当前对话没有可删除的消息", "No deletable messages"),
                            Toast.LENGTH_SHORT).show();
                    return;
                }
                MessageDeleteHelper.MessageEntry matched = MessageDeleteHelper.matchMessageEntry(messages, touchedText);
                if (matched == null) {
                    showMultiSelect(activity, agentId, messages, null);
                    return;
                }
                confirmSingleDelete(activity, agentId, matched);
            });
        });
    }

    static void openMultiSelect(Activity activity, String agentId, String touchedText) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        final Context appCtx = activity.getApplicationContext();
        IO.execute(() -> {
            List<MessageDeleteHelper.MessageEntry> loaded = Collections.emptyList();
            String errMsg = null;
            try {
                JSONArray arr = HostApiClient.listMessages(appCtx, agentId, 200);
                loaded = MessageDeleteHelper.parseMessages(arr);
            } catch (Throwable t) {
                errMsg = t.getMessage();
            }
            final List<MessageDeleteHelper.MessageEntry> messages = loaded;
            final String finalErr = errMsg;
            activity.runOnUiThread(() -> {
                if (activity.isFinishing() || activity.isDestroyed()) return;
                if (messages.isEmpty()) {
                    Toast.makeText(activity,
                            finalErr != null && !finalErr.isEmpty()
                                    ? finalErr
                                    : Localize.t(activity, "暂时无法读取消息列表", "Unable to load messages"),
                            Toast.LENGTH_SHORT).show();
                    return;
                }
                MessageDeleteHelper.MessageEntry matched = MessageDeleteHelper.matchMessageEntry(messages, touchedText);
                showMultiSelect(activity, agentId, messages, matched != null ? matched.id : null);
            });
        });
    }

    private static void confirmSingleDelete(Activity activity, String agentId, MessageDeleteHelper.MessageEntry entry) {
        String snippet = entry.text.length() > 64 ? entry.text.substring(0, 64) + "\u2026" : entry.text;
        new AlertDialog.Builder(activity)
                .setTitle(Localize.t(activity, "删除这条消息？", "Delete this message?"))
                .setMessage(Localize.t(activity,
                        "“" + snippet + "”\n\n删除后无法恢复。",
                        "“" + snippet + "”\n\nThis cannot be undone."))
                .setNegativeButton(Localize.t(activity, "取消", "Cancel"), null)
                .setPositiveButton(Localize.t(activity, "删除", "Delete"), (d, w) -> {
                    final Context appCtx = activity.getApplicationContext();
                    IO.execute(() -> {
                        boolean ok = false;
                        String errMsg = null;
                        try {
                            HostApiClient.deleteMessages(appCtx, agentId, Collections.singletonList(entry.id));
                            ok = true;
                        } catch (Throwable t) {
                            errMsg = t.getMessage();
                        }
                        final boolean finalOk = ok;
                        final String finalErr = errMsg;
                        activity.runOnUiThread(() -> {
                            if (activity.isFinishing() || activity.isDestroyed()) return;
                            if (finalOk) {
                                MessageDeleteHelper.clearLastTouchedText();
                                Toast.makeText(activity,
                                        Localize.t(activity, "已删除消息", "Message deleted"),
                                        Toast.LENGTH_SHORT).show();
                            } else {
                                Toast.makeText(activity,
                                        finalErr != null && !finalErr.isEmpty()
                                                ? finalErr
                                                : Localize.t(activity, "删除失败，请稍后重试", "Could not delete message"),
                                        Toast.LENGTH_SHORT).show();
                            }
                        });
                    });
                })
                .show();
    }

    static void showMultiSelect(Activity activity, String agentId,
                                List<MessageDeleteHelper.MessageEntry> messages, String preselectedId) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        Dialog prev = sModalDialog.get();
        if (prev != null && prev.isShowing()) {
            try { prev.dismiss(); } catch (Throwable ignored) {}
        }
        MultiSelectDialog dialog = new MultiSelectDialog(activity, agentId, messages, preselectedId);
        sModalDialog = new WeakReference<>(dialog);
        dialog.show();
    }

    private static final class ActionDockDialog extends Dialog {
        final Activity mActivity;
        private MessageDeleteHelper.UpstreamSheetInfo mSheetInfo;
        private final String mAgentId;
        private final String mTouchedText;

        ActionDockDialog(Activity activity, String agentId,
                         MessageDeleteHelper.UpstreamSheetInfo info, String touchedText) {
            super(activity, android.R.style.Theme_Translucent_NoTitleBar);
            mActivity = activity;
            mAgentId = agentId;
            mSheetInfo = info;
            mTouchedText = touchedText;

            UiChrome.Palette p = UiChrome.palette(activity);
            Window w = getWindow();
            if (w != null) {
                w.requestFeature(Window.FEATURE_NO_TITLE);
                w.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
                w.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
                w.addFlags(WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN);
                w.setLayout(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                applyWindowPosition(w, info);
            }
            setCancelable(false);

            LinearLayout dock = new LinearLayout(activity);
            dock.setOrientation(LinearLayout.HORIZONTAL);
            dock.setGravity(Gravity.CENTER_VERTICAL);
            dock.setContentDescription("msg_delete_action_dock");
            dock.setPadding(UiChrome.dp(activity, 8), UiChrome.dp(activity, 6), UiChrome.dp(activity, 8), UiChrome.dp(activity, 6));
            GradientDrawable bg = new GradientDrawable();
            bg.setColor(p.dark ? 0xF5222226 : 0xF7FFFFFF);
            bg.setCornerRadius(UiChrome.dp(activity, 999));
            bg.setStroke(Math.max(1, UiChrome.dp(activity, 0.8f)), p.border);
            dock.setBackground(bg);
            dock.setElevation(UiChrome.dp(activity, 12));

            dock.addView(makePillBtn(activity, p, "msg_delete_single", true,
                    Localize.t(activity, "删除消息", "Delete message"), v -> {
                        dismissDock();
                        closeUpstreamSheet(mActivity, mSheetInfo);
                        MAIN.postDelayed(() -> startSingleDelete(mActivity, mAgentId, mTouchedText), 140L);
                    }));

            View div = new View(activity);
            div.setBackgroundColor(p.border);
            LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(Math.max(1, UiChrome.dp(activity, 0.8f)), UiChrome.dp(activity, 20));
            dlp.leftMargin = UiChrome.dp(activity, 4);
            dlp.rightMargin = UiChrome.dp(activity, 4);
            dock.addView(div, dlp);

            dock.addView(makePillBtn(activity, p, "msg_delete_multi", false,
                    Localize.t(activity, "多选删除", "Select to delete"), v -> {
                        dismissDock();
                        closeUpstreamSheet(mActivity, mSheetInfo);
                        MAIN.postDelayed(() -> openMultiSelect(mActivity, mAgentId, mTouchedText), 140L);
                    }));

            setContentView(dock);
        }

        void updateAnchor(MessageDeleteHelper.UpstreamSheetInfo info) {
            mSheetInfo = info;
            Window w = getWindow();
            if (w != null) applyWindowPosition(w, info);
        }

        private void applyWindowPosition(Window w, MessageDeleteHelper.UpstreamSheetInfo info) {
            int screenH = mActivity.getResources().getDisplayMetrics().heightPixels;
            int pillH = UiChrome.dp(mActivity, 52);
            int marginAbove = UiChrome.dp(mActivity, 14);
            int minTop = UiChrome.dp(mActivity, 92);
            int sheetTop = info != null ? info.sheetTopPx : Math.round(screenH * 0.5f);
            int yPos = Math.max(minTop, sheetTop - pillH - marginAbove);
            WindowManager.LayoutParams lp = w.getAttributes();
            lp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
            lp.x = 0;
            lp.y = yPos;
            w.setAttributes(lp);
        }

        private static View makePillBtn(Context ctx, UiChrome.Palette p, String contentDesc, boolean danger,
                                        String label, View.OnClickListener onClick) {
            LinearLayout btn = new LinearLayout(ctx);
            btn.setOrientation(LinearLayout.HORIZONTAL);
            btn.setGravity(Gravity.CENTER_VERTICAL);
            btn.setContentDescription(contentDesc);
            btn.setPadding(UiChrome.dp(ctx, 12), UiChrome.dp(ctx, 8), UiChrome.dp(ctx, 12), UiChrome.dp(ctx, 8));
            btn.setClickable(true);
            GradientDrawable mask = new GradientDrawable();
            mask.setColor(Color.WHITE);
            mask.setCornerRadius(UiChrome.dp(ctx, 999));
            btn.setBackground(new RippleDrawable(
                    ColorStateList.valueOf((p.textPrimary & 0x00FFFFFF) | 0x1A000000),
                    null, mask));
            btn.setOnClickListener(onClick);

            ImageView icon = new ImageView(ctx);
            int sz = UiChrome.dp(ctx, 18);
            LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(sz, sz);
            ilp.rightMargin = UiChrome.dp(ctx, 6);
            icon.setLayoutParams(ilp);
            icon.setImageDrawable(new GlyphDrawable(danger ? GlyphDrawable.TRASH : GlyphDrawable.MULTI,
                    danger ? p.danger : p.textPrimary, sz, Math.max(2, UiChrome.dp(ctx, 1.8f))));
            btn.addView(icon);

            TextView tv = new TextView(ctx);
            tv.setText(label);
            tv.setTextColor(danger ? p.danger : p.textPrimary);
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            tv.setTypeface(Typeface.DEFAULT_BOLD);
            btn.addView(tv);
            return btn;
        }
    }

    private static final class MultiSelectDialog extends Dialog {
        private final Activity mActivity;
        private final String mAgentId;
        private final UiChrome.Palette mPalette;
        private final List<MessageDeleteHelper.MessageEntry> mAllMessages;
        private final Set<String> mSelected = new LinkedHashSet<>();
        private final LinearLayout mListContainer;
        private final TextView mSelectAllBtn;
        private final TextView mCountLabel;
        private final TextView mDeleteBtn;
        private String mFilter = "";
        private boolean mBusy = false;

        MultiSelectDialog(Activity activity, String agentId,
                          List<MessageDeleteHelper.MessageEntry> messages, String preselectedId) {
            super(activity, android.R.style.Theme_Translucent_NoTitleBar);
            mActivity = activity;
            mAgentId = agentId;
            mPalette = UiChrome.palette(activity);
            mAllMessages = messages != null ? messages : Collections.emptyList();
            if (preselectedId != null && !preselectedId.isEmpty()) {
                mSelected.add(preselectedId);
            }
            configureSheetWindow(this, mPalette);
            setCancelable(true);
            setCanceledOnTouchOutside(true);

            FrameLayout root = new FrameLayout(activity);
            View scrim = new View(activity);
            scrim.setBackgroundColor(mPalette.dark ? 0x8A000000 : 0x66000000);
            scrim.setOnClickListener(v -> { if (!mBusy) dismiss(); });
            root.addView(scrim, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            LinearLayout sheet = new LinearLayout(activity);
            sheet.setOrientation(LinearLayout.VERTICAL);
            sheet.setContentDescription("msg_delete_multi_sheet");
            sheet.setBackground(makeSheetBg(activity, mPalette));
            sheet.setClickable(true);
            sheet.setElevation(UiChrome.dp(activity, 16));

            View handle = new View(activity);
            handle.setBackground(UiChrome.roundRect(mPalette.dark ? 0xFF4B4B55 : 0xFFD4D4D8, UiChrome.dp(activity, 2.5f), 0, 0));
            LinearLayout.LayoutParams hlp = new LinearLayout.LayoutParams(UiChrome.dp(activity, 38), UiChrome.dp(activity, 4.5f));
            hlp.gravity = Gravity.CENTER_HORIZONTAL;
            hlp.bottomMargin = UiChrome.dp(activity, 10);
            sheet.addView(handle, hlp);

            LinearLayout topBar = new LinearLayout(activity);
            topBar.setOrientation(LinearLayout.HORIZONTAL);
            topBar.setGravity(Gravity.CENTER_VERTICAL);
            topBar.setPadding(UiChrome.dp(activity, 14), UiChrome.dp(activity, 2), UiChrome.dp(activity, 14), UiChrome.dp(activity, 10));

            TextView cancelBtn = new TextView(activity);
            cancelBtn.setText(Localize.t(activity, "取消", "Cancel"));
            cancelBtn.setTextColor(mPalette.textSecondary);
            cancelBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            cancelBtn.setPadding(UiChrome.dp(activity, 6), UiChrome.dp(activity, 6), UiChrome.dp(activity, 6), UiChrome.dp(activity, 6));
            cancelBtn.setOnClickListener(v -> { if (!mBusy) dismiss(); });
            topBar.addView(cancelBtn);

            TextView titleTv = new TextView(activity);
            titleTv.setText(Localize.t(activity, "选择要删除的消息", "Select messages"));
            titleTv.setTextColor(mPalette.textPrimary);
            titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16.5f);
            titleTv.setTypeface(Typeface.DEFAULT_BOLD);
            titleTv.setGravity(Gravity.CENTER);
            titleTv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            topBar.addView(titleTv);

            mSelectAllBtn = new TextView(activity);
            mSelectAllBtn.setContentDescription("msg_delete_select_all");
            mSelectAllBtn.setTextColor(mPalette.blueAccent);
            mSelectAllBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
            mSelectAllBtn.setTypeface(Typeface.DEFAULT_BOLD);
            mSelectAllBtn.setPadding(UiChrome.dp(activity, 6), UiChrome.dp(activity, 6), UiChrome.dp(activity, 6), UiChrome.dp(activity, 6));
            mSelectAllBtn.setOnClickListener(v -> toggleSelectAll());
            topBar.addView(mSelectAllBtn);
            sheet.addView(topBar);

            if (mAllMessages.size() > 6) {
                EditText search = new EditText(activity);
                search.setHint(Localize.t(activity, "搜索消息内容", "Search messages"));
                search.setSingleLine(true);
                UiChrome.styleEditText(search, mPalette, activity);
                LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                slp.leftMargin = UiChrome.dp(activity, 14);
                slp.rightMargin = UiChrome.dp(activity, 14);
                slp.bottomMargin = UiChrome.dp(activity, 8);
                search.setLayoutParams(slp);
                search.addTextChangedListener(new TextWatcher() {
                    @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
                    @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
                    @Override public void afterTextChanged(Editable s) {
                        mFilter = s != null ? s.toString().trim().toLowerCase(Locale.US) : "";
                        renderRows();
                    }
                });
                sheet.addView(search);
            }

            ScrollView scroll = new ScrollView(activity);
            int maxListH = Math.round(activity.getResources().getDisplayMetrics().heightPixels * 0.56f);
            scroll.setLayoutParams(new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, Math.min(maxListH, UiChrome.dp(activity, 460))));

            mListContainer = new LinearLayout(activity);
            mListContainer.setOrientation(LinearLayout.VERTICAL);
            mListContainer.setPadding(UiChrome.dp(activity, 14), UiChrome.dp(activity, 4), UiChrome.dp(activity, 14), UiChrome.dp(activity, 8));
            scroll.addView(mListContainer);
            sheet.addView(scroll);

            sheet.addView(UiChrome.makeRowDivider(activity, mPalette));

            LinearLayout footer = new LinearLayout(activity);
            footer.setOrientation(LinearLayout.HORIZONTAL);
            footer.setGravity(Gravity.CENTER_VERTICAL);
            footer.setPadding(UiChrome.dp(activity, 18), UiChrome.dp(activity, 12), UiChrome.dp(activity, 18), UiChrome.dp(activity, 4));

            mCountLabel = new TextView(activity);
            mCountLabel.setTextColor(mPalette.textSecondary);
            mCountLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            mCountLabel.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            footer.addView(mCountLabel);

            mDeleteBtn = new TextView(activity);
            mDeleteBtn.setContentDescription("msg_delete_confirm_multi");
            mDeleteBtn.setTextColor(Color.WHITE);
            mDeleteBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
            mDeleteBtn.setTypeface(Typeface.DEFAULT_BOLD);
            mDeleteBtn.setGravity(Gravity.CENTER);
            mDeleteBtn.setPadding(UiChrome.dp(activity, 18), UiChrome.dp(activity, 10), UiChrome.dp(activity, 18), UiChrome.dp(activity, 10));
            mDeleteBtn.setBackground(UiChrome.roundRect(mPalette.danger, UiChrome.dp(activity, 999), 0, 0));
            mDeleteBtn.setOnClickListener(v -> onConfirmBatchDelete());
            footer.addView(mDeleteBtn);
            sheet.addView(footer);

            FrameLayout.LayoutParams sheetLp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            sheetLp.gravity = Gravity.BOTTOM;
            root.addView(sheet, sheetLp);
            applyBottomInsets(activity, root, sheet, UiChrome.dp(activity, 14));
            setContentView(root);

            renderRows();
            updateFooter();
        }

        private List<MessageDeleteHelper.MessageEntry> visibleMessages() {
            if (mFilter.isEmpty()) return mAllMessages;
            List<MessageDeleteHelper.MessageEntry> out = new ArrayList<>();
            for (MessageDeleteHelper.MessageEntry m : mAllMessages) {
                if (m.text.toLowerCase(Locale.US).contains(mFilter)
                        || m.senderName.toLowerCase(Locale.US).contains(mFilter)) {
                    out.add(m);
                }
            }
            return out;
        }

        private void toggleSelectAll() {
            if (mBusy) return;
            List<MessageDeleteHelper.MessageEntry> vis = visibleMessages();
            boolean allSelected = !vis.isEmpty();
            for (MessageDeleteHelper.MessageEntry m : vis) {
                if (!mSelected.contains(m.id)) {
                    allSelected = false;
                    break;
                }
            }
            if (allSelected) {
                for (MessageDeleteHelper.MessageEntry m : vis) mSelected.remove(m.id);
            } else {
                for (MessageDeleteHelper.MessageEntry m : vis) mSelected.add(m.id);
            }
            renderRows();
            updateFooter();
        }

        private void renderRows() {
            mListContainer.removeAllViews();
            List<MessageDeleteHelper.MessageEntry> vis = visibleMessages();
            DateFormat timeFmt = DateFormat.getTimeInstance(DateFormat.SHORT);
            for (int i = 0; i < vis.size(); i++) {
                final MessageDeleteHelper.MessageEntry entry = vis.get(i);
                final boolean checked = mSelected.contains(entry.id);

                LinearLayout row = new LinearLayout(mActivity);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setPadding(UiChrome.dp(mActivity, 12), UiChrome.dp(mActivity, 10), UiChrome.dp(mActivity, 12), UiChrome.dp(mActivity, 10));
                LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                rlp.bottomMargin = UiChrome.dp(mActivity, 6);
                row.setLayoutParams(rlp);
                int bg = checked
                        ? (mPalette.dark ? 0x26F87171 : 0x16DC2626)
                        : mPalette.bgSurface2;
                int stroke = checked ? mPalette.danger : mPalette.border;
                row.setBackground(UiChrome.roundRect(bg, UiChrome.dp(mActivity, 14), stroke, Math.max(1, UiChrome.dp(mActivity, 0.7f))));
                row.setOnClickListener(v -> {
                    if (mBusy) return;
                    if (mSelected.contains(entry.id)) mSelected.remove(entry.id);
                    else mSelected.add(entry.id);
                    renderRows();
                    updateFooter();
                });

                ImageView checkView = new ImageView(mActivity);
                int cbSize = UiChrome.dp(mActivity, 22);
                LinearLayout.LayoutParams cblp = new LinearLayout.LayoutParams(cbSize, cbSize);
                cblp.rightMargin = UiChrome.dp(mActivity, 12);
                checkView.setLayoutParams(cblp);
                checkView.setImageDrawable(new CheckboxDrawable(checked, mPalette));
                row.addView(checkView);

                LinearLayout col = new LinearLayout(mActivity);
                col.setOrientation(LinearLayout.VERTICAL);
                col.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                LinearLayout metaRow = new LinearLayout(mActivity);
                metaRow.setOrientation(LinearLayout.HORIZONTAL);
                metaRow.setGravity(Gravity.CENTER_VERTICAL);

                String roleText = !entry.senderName.isEmpty()
                        ? entry.senderName
                        : ("user".equals(entry.role)
                                ? Localize.t(mActivity, "你", "You")
                                : Localize.t(mActivity, "Bot", "Bot"));
                TextView roleTv = new TextView(mActivity);
                roleTv.setText(roleText);
                roleTv.setTextColor("user".equals(entry.role) ? mPalette.blueAccent : mPalette.textSecondary);
                roleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
                roleTv.setTypeface(Typeface.DEFAULT_BOLD);
                roleTv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
                metaRow.addView(roleTv);

                if (entry.timestampMs > 0L) {
                    TextView timeTv = new TextView(mActivity);
                    timeTv.setText(timeFmt.format(new Date(entry.timestampMs)));
                    timeTv.setTextColor(mPalette.textMuted);
                    timeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
                    metaRow.addView(timeTv);
                }
                col.addView(metaRow);

                TextView bodyTv = new TextView(mActivity);
                bodyTv.setText(entry.text);
                bodyTv.setTextColor(mPalette.textPrimary);
                bodyTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
                bodyTv.setMaxLines(2);
                bodyTv.setEllipsize(TextUtils.TruncateAt.END);
                bodyTv.setPadding(0, UiChrome.dp(mActivity, 3), 0, 0);
                col.addView(bodyTv);

                row.addView(col);
                mListContainer.addView(row);
            }
        }

        private void updateFooter() {
            int n = mSelected.size();
            mCountLabel.setText(Localize.t(mActivity, "已选 " + n + " 条消息", n + " selected"));
            mDeleteBtn.setText(n > 0
                    ? Localize.t(mActivity, "删除 (" + n + ")", "Delete (" + n + ")")
                    : Localize.t(mActivity, "删除", "Delete"));
            mDeleteBtn.setEnabled(n > 0 && !mBusy);
            mDeleteBtn.setAlpha(n > 0 && !mBusy ? 1f : 0.45f);

            List<MessageDeleteHelper.MessageEntry> vis = visibleMessages();
            boolean allSelected = !vis.isEmpty();
            for (MessageDeleteHelper.MessageEntry m : vis) {
                if (!mSelected.contains(m.id)) {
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
            new AlertDialog.Builder(mActivity)
                    .setTitle(n == 1
                            ? Localize.t(mActivity, "删除已选消息？", "Delete selected message?")
                            : Localize.t(mActivity, "删除已选的 " + n + " 条消息？", "Delete " + n + " messages?"))
                    .setMessage(Localize.t(mActivity,
                            "所选消息将被永久删除，此操作无法撤销。",
                            "Selected messages will be permanently deleted. This cannot be undone."))
                    .setNegativeButton(Localize.t(mActivity, "取消", "Cancel"), null)
                    .setPositiveButton(Localize.t(mActivity, "删除", "Delete"), (d, w) -> executeBatchDelete(ids))
                    .show();
        }

        private void executeBatchDelete(List<String> ids) {
            mBusy = true;
            mDeleteBtn.setEnabled(false);
            mDeleteBtn.setAlpha(0.6f);
            mDeleteBtn.setText(Localize.t(mActivity, "正在删除…", "Deleting…"));
            final Context appCtx = mActivity.getApplicationContext();
            IO.execute(() -> {
                boolean ok = false;
                int deletedCount = ids.size();
                String errMsg = null;
                try {
                    JSONObject res = HostApiClient.deleteMessages(appCtx, mAgentId, ids);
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
                mActivity.runOnUiThread(() -> {
                    if (mActivity.isFinishing() || mActivity.isDestroyed()) return;
                    mBusy = false;
                    if (finalOk) {
                        MessageDeleteHelper.clearLastTouchedText();
                        Toast.makeText(mActivity,
                                finalCount == 1
                                        ? Localize.t(mActivity, "已删除消息", "Message deleted")
                                        : Localize.t(mActivity, "已删除 " + finalCount + " 条消息", "Deleted " + finalCount + " messages"),
                                Toast.LENGTH_SHORT).show();
                        dismiss();
                    } else {
                        updateFooter();
                        Toast.makeText(mActivity,
                                finalErr != null && !finalErr.isEmpty()
                                        ? finalErr
                                        : Localize.t(mActivity, "删除失败，请稍后重试", "Could not delete. Try again."),
                                Toast.LENGTH_SHORT).show();
                    }
                });
            });
        }
    }

    private static void configureSheetWindow(Dialog dialog, UiChrome.Palette p) {
        Window w = dialog.getWindow();
        if (w == null) return;
        w.requestFeature(Window.FEATURE_NO_TITLE);
        w.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        w.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        w.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        w.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        w.setStatusBarColor(Color.TRANSPARENT);
        w.setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 30) {
            w.setDecorFitsSystemWindows(false);
            try {
                WindowInsetsController ctrl = w.getInsetsController();
                if (ctrl != null) {
                    int lightNav = WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                    ctrl.setSystemBarsAppearance(p.dark ? 0 : lightNav, lightNav);
                }
            } catch (Throwable ignored) {}
        }
        if (Build.VERSION.SDK_INT >= 29) {
            w.setNavigationBarContrastEnforced(false);
        }
    }

    private static void applyBottomInsets(Activity activity, View root, View sheet, int extraBottomPad) {
        if (Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                sheet.setPadding(bars.left, UiChrome.dp(activity, 10), bars.right, extraBottomPad + bars.bottom);
                return WindowInsets.CONSUMED;
            });
            root.requestApplyInsets();
        } else {
            int resId = activity.getResources().getIdentifier("navigation_bar_height", "dimen", "android");
            int navH = resId > 0 ? activity.getResources().getDimensionPixelSize(resId) : 0;
            sheet.setPadding(0, UiChrome.dp(activity, 10), 0, extraBottomPad + navH);
        }
    }

    private static Drawable makeSheetBg(Context ctx, UiChrome.Palette p) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(p.bgCard);
        float r = UiChrome.dp(ctx, 24);
        d.setCornerRadii(new float[]{r, r, r, r, 0f, 0f, 0f, 0f});
        d.setStroke(Math.max(1, UiChrome.dp(ctx, 0.7f)), p.border);
        return d;
    }

    private static final class CheckboxDrawable extends Drawable {
        private final boolean mChecked;
        private final UiChrome.Palette mPalette;
        private final Paint mPaint = new Paint(Paint.ANTI_ALIAS_FLAG);

        CheckboxDrawable(boolean checked, UiChrome.Palette palette) {
            mChecked = checked;
            mPalette = palette;
        }

        @Override
        public void draw(Canvas canvas) {
            android.graphics.Rect b = getBounds();
            float cx = b.exactCenterX();
            float cy = b.exactCenterY();
            float r = Math.min(b.width(), b.height()) * 0.44f;
            if (mChecked) {
                mPaint.setStyle(Paint.Style.FILL);
                mPaint.setColor(mPalette.danger);
                canvas.drawCircle(cx, cy, r, mPaint);

                mPaint.setStyle(Paint.Style.STROKE);
                mPaint.setStrokeWidth(Math.max(2f, r * 0.22f));
                mPaint.setStrokeCap(Paint.Cap.ROUND);
                mPaint.setStrokeJoin(Paint.Join.ROUND);
                mPaint.setColor(Color.WHITE);
                Path check = new Path();
                check.moveTo(cx - r * 0.42f, cy + r * 0.02f);
                check.lineTo(cx - r * 0.1f, cy + r * 0.34f);
                check.lineTo(cx + r * 0.44f, cy - r * 0.3f);
                canvas.drawPath(check, mPaint);
            } else {
                mPaint.setStyle(Paint.Style.STROKE);
                mPaint.setStrokeWidth(Math.max(1.5f, r * 0.16f));
                mPaint.setColor(mPalette.textMuted);
                canvas.drawCircle(cx, cy, r, mPaint);
            }
        }

        @Override public void setAlpha(int alpha) {}
        @Override public void setColorFilter(ColorFilter colorFilter) {}
        @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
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
            android.graphics.Rect b = getBounds();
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
