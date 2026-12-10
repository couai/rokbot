package dev.rokbot.nativeapp;

import android.app.Activity;
import android.app.Dialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/**
 * RokBot Sand-themed bottom sheet modal helper (replaces stock android.app.AlertDialog).
 */
public final class RokBotSheet {
    private RokBotSheet() {}

    public static void showConfirm(Activity activity, String title, String message,
                                   String confirmLabel, boolean danger, Runnable onConfirm) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        UiChrome.Palette p = UiChrome.palette(activity);
        SheetHost host = createSheetHost(activity, p);

        TextView titleTv = new TextView(activity);
        titleTv.setText(title != null ? title : "");
        titleTv.setTextColor(p.textPrimary);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f);
        titleTv.setTypeface(Typeface.DEFAULT_BOLD);
        titleTv.setPadding(0, 0, 0, UiChrome.dp(activity, 8));
        host.card.addView(titleTv);

        if (message != null && !message.isEmpty()) {
            TextView msgTv = new TextView(activity);
            msgTv.setText(message);
            msgTv.setTextColor(p.textSecondary);
            msgTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
            msgTv.setLineSpacing(UiChrome.dp(activity, 3), 1f);
            msgTv.setPadding(0, 0, 0, UiChrome.dp(activity, 18));
            host.card.addView(msgTv);
        }

        LinearLayout actions = new LinearLayout(activity);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setGravity(Gravity.CENTER_VERTICAL);

        TextView cancelBtn = UiChrome.makePillButton(activity, Localize.t(activity, "取消", "Cancel"),
                false, p, v -> host.dialog.dismiss());
        cancelBtn.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        actions.addView(cancelBtn);

        View gap = new View(activity);
        gap.setLayoutParams(new LinearLayout.LayoutParams(UiChrome.dp(activity, 10), 1));
        actions.addView(gap);

        TextView confirmBtn = UiChrome.makePillButton(activity, confirmLabel, !danger, p, v -> {
            host.dialog.dismiss();
            if (onConfirm != null) onConfirm.run();
        });
        if (danger) {
            confirmBtn.setBackground(UiChrome.roundRect(p.danger, UiChrome.dp(activity, 20), 0, 0));
            confirmBtn.setTextColor(Color.WHITE);
        }
        confirmBtn.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        actions.addView(confirmBtn);

        host.card.addView(actions);
        present(host);
    }

    public static void showContentViewer(Activity activity, String title, String meta, String bodyText,
                                         String copyLabel, String copiedToast, String closeLabel) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        UiChrome.Palette p = UiChrome.palette(activity);
        SheetHost host = createSheetHost(activity, p);

        TextView titleTv = new TextView(activity);
        titleTv.setText(title != null ? title : "");
        titleTv.setTextColor(p.textPrimary);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16.5f);
        titleTv.setTypeface(Typeface.DEFAULT_BOLD);
        titleTv.setPadding(0, 0, 0, UiChrome.dp(activity, 4));
        host.card.addView(titleTv);

        if (meta != null && !meta.isEmpty()) {
            TextView metaTv = new TextView(activity);
            metaTv.setText(meta);
            metaTv.setTextColor(p.textMuted);
            metaTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            metaTv.setPadding(0, 0, 0, UiChrome.dp(activity, 12));
            host.card.addView(metaTv);
        }

        DisplayMetrics dm = activity.getResources().getDisplayMetrics();
        int maxBodyH = Math.max(UiChrome.dp(activity, 180), Math.round(dm.heightPixels * 0.46f));

        ScrollView sv = new ScrollView(activity) {
            @Override
            protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
                int cappedH = MeasureSpec.makeMeasureSpec(maxBodyH, MeasureSpec.AT_MOST);
                super.onMeasure(widthMeasureSpec, cappedH);
            }
        };
        sv.setBackground(UiChrome.roundRect(p.bgSurface2, UiChrome.dp(activity, 12), p.border, Math.max(1, UiChrome.dp(activity, 0.8f))));
        sv.setPadding(UiChrome.dp(activity, 12), UiChrome.dp(activity, 10), UiChrome.dp(activity, 12), UiChrome.dp(activity, 10));

        TextView bodyTv = new TextView(activity);
        bodyTv.setText(bodyText != null ? bodyText : "");
        bodyTv.setTextColor(p.textPrimary);
        bodyTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.2f);
        bodyTv.setTypeface(Typeface.MONOSPACE);
        bodyTv.setTextIsSelectable(true);
        sv.addView(bodyTv);

        LinearLayout.LayoutParams svLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        svLp.bottomMargin = UiChrome.dp(activity, 16);
        host.card.addView(sv, svLp);

        LinearLayout actions = new LinearLayout(activity);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setGravity(Gravity.CENTER_VERTICAL);

        TextView closeBtn = UiChrome.makePillButton(activity, closeLabel, false, p, v -> host.dialog.dismiss());
        closeBtn.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        actions.addView(closeBtn);

        View gap = new View(activity);
        gap.setLayoutParams(new LinearLayout.LayoutParams(UiChrome.dp(activity, 10), 1));
        actions.addView(gap);

        TextView copyBtn = UiChrome.makePillButton(activity, copyLabel, true, p, v -> {
            ClipboardManager cm = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) {
                cm.setPrimaryClip(ClipData.newPlainText(title != null ? title : "context", bodyText != null ? bodyText : ""));
                Toast.makeText(activity, copiedToast, Toast.LENGTH_SHORT).show();
            }
        });
        copyBtn.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        actions.addView(copyBtn);

        host.card.addView(actions);
        present(host);
    }

    private static final class SheetHost {
        final Dialog dialog;
        final LinearLayout card;
        final int padB;

        SheetHost(Dialog dialog, LinearLayout card, int padB) {
            this.dialog = dialog;
            this.card = card;
            this.padB = padB;
        }
    }

    private static SheetHost createSheetHost(Activity activity, UiChrome.Palette p) {
        Dialog dialog = new Dialog(activity, android.R.style.Theme_Translucent_NoTitleBar);
        Window win = dialog.getWindow();
        if (win != null) {
            win.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            win.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
            win.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            if (Build.VERSION.SDK_INT >= 30) {
                win.setDecorFitsSystemWindows(false);
            } else {
                win.getDecorView().setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
            }
        }
        dialog.setCanceledOnTouchOutside(true);

        FrameLayout scrim = new FrameLayout(activity);
        scrim.setBackgroundColor(0x66000000);
        scrim.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        scrim.setOnClickListener(v -> dialog.dismiss());

        LinearLayout card = new LinearLayout(activity);
        card.setOrientation(LinearLayout.VERTICAL);
        float cr = UiChrome.dp(activity, 24);
        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setColor(p.bgCard);
        cardBg.setCornerRadii(new float[]{cr, cr, cr, cr, 0, 0, 0, 0});
        card.setBackground(cardBg);

        int padH = UiChrome.dp(activity, 20);
        int padB = UiChrome.dp(activity, 24);
        card.setPadding(padH, UiChrome.dp(activity, 10), padH, padB);
        card.setClickable(true);

        View handle = new View(activity);
        GradientDrawable hBg = new GradientDrawable();
        hBg.setColor(p.border);
        hBg.setCornerRadius(UiChrome.dp(activity, 2));
        handle.setBackground(hBg);
        LinearLayout.LayoutParams hLp = new LinearLayout.LayoutParams(
                UiChrome.dp(activity, 36), UiChrome.dp(activity, 4));
        hLp.gravity = Gravity.CENTER_HORIZONTAL;
        hLp.bottomMargin = UiChrome.dp(activity, 14);
        card.addView(handle, hLp);

        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM);
        scrim.addView(card, cardLp);

        scrim.setOnApplyWindowInsetsListener((v, insets) -> {
            int bottomInset = insets.getSystemWindowInsetBottom();
            if (Build.VERSION.SDK_INT >= 30) {
                bottomInset = Math.max(bottomInset,
                        insets.getInsets(WindowInsets.Type.navigationBars() | WindowInsets.Type.ime()).bottom);
            }
            card.setPadding(padH, UiChrome.dp(activity, 10), padH, padB + bottomInset);
            return insets;
        });

        dialog.setContentView(scrim);
        return new SheetHost(dialog, card, padB);
    }

    private static void present(SheetHost host) {
        host.dialog.show();
        host.card.post(() -> {
            int h = host.card.getHeight();
            if (h <= 0) h = UiChrome.dp(host.card.getContext(), 280);
            host.card.setTranslationY(h);
            host.card.animate().translationY(0f).setDuration(210L)
                    .setInterpolator(new DecelerateInterpolator(2f)).start();
        });
    }
}
