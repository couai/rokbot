package dev.rokbot.nativeapp;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapShader;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.Insets;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.text.TextUtils;
import android.util.Base64;
import android.util.LruCache;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.animation.OvershootInterpolator;
import android.widget.Checkable;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

/**
 * Adaptive Light/Dark theme palette, dpi scaling, rounded cards, circular glass pills,
 * window insets handling, and circular avatar rendering for production native screens.
 */
public final class UiChrome {
    public static final class Palette {
        public final boolean dark;
        public final int bgPaper;
        public final int bgCard;
        public final int bgSurface2;
        public final int bgHeader;
        public final int textPrimary;
        public final int textSecondary;
        public final int textMuted;
        public final int border;
        public final int accent;
        public final int accentText;
        public final int blueAccent;
        public final int userBubble;
        public final int userBubbleText;
        public final int assistantBubble;
        public final int assistantBubbleText;
        public final int toolBubble;
        public final int danger;
        public final int success;
        public final int warning;
        public final int switchTrackOn;
        public final int switchThumbOn;
        public final int switchTrackOff;
        public final int switchThumbOff;

        private Palette(boolean dark) {
            this.dark = dark;
            if (dark) {
                this.bgPaper = 0xFF141414;
                this.bgCard = 0xFF1E1E22;
                this.bgSurface2 = 0xFF2C2C32;
                this.bgHeader = 0xFF1A1A1E;
                this.textPrimary = 0xFFF5F5F7;
                this.textSecondary = 0xFFA1A1AA;
                this.textMuted = 0xFF71717A;
                this.border = 0xFF303038;
                this.accent = 0xFFF5F5F7;
                this.accentText = 0xFF141414;
                this.blueAccent = 0xFF60A5FA;
                this.userBubble = 0xFF2563EB;
                this.userBubbleText = 0xFFFFFFFF;
                this.assistantBubble = 0xFF1E1E24;
                this.assistantBubbleText = 0xFFF5F5F7;
                this.toolBubble = 0xFF25262E;
                this.danger = 0xFFF87171;
                this.success = 0xFF4ADE80;
                this.warning = 0xFFFBBF24;
                this.switchTrackOn = 0xFFF5F5F7;
                this.switchThumbOn = 0xFF141414;
                this.switchTrackOff = 0xFF2C2C32;
                this.switchThumbOff = 0xFFA1A1AA;
            } else {
                this.bgPaper = 0xFFFCFCFC;
                this.bgCard = 0xFFFFFFFF;
                this.bgSurface2 = 0xFFF2F2F7;
                this.bgHeader = 0xFFF8F9FB;
                this.textPrimary = 0xFF141414;
                this.textSecondary = 0xFF6E6E73;
                this.textMuted = 0xFF8E8E93;
                this.border = 0xFFE5E5EA;
                this.accent = 0xFF141414;
                this.accentText = 0xFFFFFFFF;
                this.blueAccent = 0xFF2563EB;
                this.userBubble = 0xFF141414;
                this.userBubbleText = 0xFFFFFFFF;
                this.assistantBubble = 0xFFF2F2F7;
                this.assistantBubbleText = 0xFF141414;
                this.toolBubble = 0xFFECEEF3;
                this.danger = 0xFFDC2626;
                this.success = 0xFF16A34A;
                this.warning = 0xFFD97706;
                this.switchTrackOn = 0xFF141414;
                this.switchThumbOn = 0xFFFFFFFF;
                this.switchTrackOff = 0xFFE5E5EA;
                this.switchThumbOff = 0xFFFFFFFF;
            }
        }
    }

    private static final int[] AVATAR_PALETTE = new int[] {
        0xFF2563EB, 0xFF7C3AED, 0xFF059669, 0xFFD97706, 0xFFDB2777, 0xFF0891B2, 0xFF4F46E5
    };

    private static final int AVATAR_CACHE_MAX_BYTES = 4 * 1024 * 1024;
    private static volatile LruCache<String, Bitmap> sAvatarCache;

    private static LruCache<String, Bitmap> getAvatarCache() {
        LruCache<String, Bitmap> c = sAvatarCache;
        if (c == null) {
            synchronized (UiChrome.class) {
                c = sAvatarCache;
                if (c == null) {
                    c = new LruCache<String, Bitmap>(AVATAR_CACHE_MAX_BYTES) {
                        @Override
                        protected int sizeOf(String key, Bitmap value) {
                            return Math.max(1, value.getAllocationByteCount());
                        }
                    };
                    sAvatarCache = c;
                }
            }
        }
        return c;
    }

    public static void clearAvatarCache() {
        LruCache<String, Bitmap> c = sAvatarCache;
        if (c != null) {
            c.evictAll();
        }
    }

    private UiChrome() {}

    static final String PREF_RN_APPEARANCE = "rn_appearance";

    /**
     * Native pages follow the app's appearance setting once paired; before pairing, the pairing page's own switch.
     */
    public static boolean isDark(Context context) {
        if (context == null) return false;
        String pref = Storage.isPaired(context) ? observedAppearance(context) : null;
        if (pref == null) pref = Storage.getThemePreference(context);
        if ("dark".equals(pref)) return true;
        if ("light".equals(pref)) return false;
        int mode = context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return mode == Configuration.UI_MODE_NIGHT_YES;
    }

    /** "light" / "dark" / "auto" for the official Appearance values, else null. */
    static String appearanceModeForLabel(String text) {
        if (text == null) return null;
        String s = text.trim();
        if (s.equals("浅色") || s.equals("淺色") || s.equalsIgnoreCase("Light")) return "light";
        if (s.equals("深色") || s.equalsIgnoreCase("Dark")) return "dark";
        if (s.equals("系统") || s.equals("系統") || s.equalsIgnoreCase("System")) return "auto";
        return null;
    }

    static String observedAppearance(Context context) {
        String v = Storage.getStringPref(context, PREF_RN_APPEARANCE, "");
        return "light".equals(v) || "dark".equals(v) || "auto".equals(v) ? v : null;
    }

    public static void setObservedAppearance(Context context, String mode) {
        if (context == null || mode == null || mode.equals(observedAppearance(context))) return;
        Storage.setStringPref(context, PREF_RN_APPEARANCE, mode);
    }

    public static Palette palette(Context context) {
        return new Palette(isDark(context));
    }

    public static int dp(Context context, float dp) {
        float density = context != null ? context.getResources().getDisplayMetrics().density : 2.625f;
        return Math.round(dp * density);
    }

    public static float sp(Context context, float sp) {
        return sp;
    }

    /**
     * Call BEFORE super.onCreate(savedInstanceState) in every Activity so the window theme
     * (light #FCFCFC vs dark #141414) is resolved before the very first frame is drawn.
     */
    public static void applyThemeBeforeCreate(Activity activity) {
        if (activity == null) return;
        try {
            boolean dark = isDark(activity);
            activity.setTheme(dark ? dev.rokbot.app.R.style.Theme_RokBot_Dark : dev.rokbot.app.R.style.Theme_RokBot);
            Window window = activity.getWindow();
            if (window != null) {
                int bg = dark ? 0xFF141414 : 0xFFFCFCFC;
                window.setBackgroundDrawable(new ColorDrawable(bg));
            }
        } catch (Throwable ignored) {}
    }

    public static void prepareWindow(Activity activity) {
        if (activity == null) return;
        try {
            Palette p = palette(activity);
            activity.requestWindowFeature(Window.FEATURE_NO_TITLE);
            if (activity.getActionBar() != null) {
                activity.getActionBar().hide();
            }
            Window window = activity.getWindow();
            if (window != null) {
                window.setBackgroundDrawable(new ColorDrawable(p.bgPaper));
                window.getDecorView().setBackgroundColor(p.bgPaper);
            }
            if (Build.VERSION.SDK_INT >= 34) {
                activity.overrideActivityTransition(
                    Activity.OVERRIDE_TRANSITION_OPEN,
                    dev.rokbot.app.R.anim.rok_slide_in_right,
                    dev.rokbot.app.R.anim.rok_slide_out_left_parallax
                );
                activity.overrideActivityTransition(
                    Activity.OVERRIDE_TRANSITION_CLOSE,
                    dev.rokbot.app.R.anim.rok_slide_in_left_parallax,
                    dev.rokbot.app.R.anim.rok_slide_out_right
                );
            }
        } catch (Throwable ignored) {}
    }

    @SuppressWarnings("deprecation")
    public static void applyEnterTransition(Activity activity) {
        if (activity == null) return;
        try {
            activity.overridePendingTransition(
                dev.rokbot.app.R.anim.rok_slide_in_right,
                dev.rokbot.app.R.anim.rok_slide_out_left_parallax
            );
        } catch (Throwable ignored) {}
    }

    @SuppressWarnings("deprecation")
    public static void applyExitTransition(Activity activity) {
        if (activity == null) return;
        try {
            activity.overridePendingTransition(
                dev.rokbot.app.R.anim.rok_slide_in_left_parallax,
                dev.rokbot.app.R.anim.rok_slide_out_right
            );
        } catch (Throwable ignored) {}
    }

    @SuppressWarnings("deprecation")
    public static void applyRootInsets(Activity activity, View root) {
        if (activity == null || root == null) return;
        Palette p = palette(activity);
        try {
            if (activity.getActionBar() != null) {
                activity.getActionBar().hide();
            }
            Window window = activity.getWindow();
            if (window != null) {
                View decor = window.getDecorView();
                decor.setBackgroundColor(p.bgPaper);
                root.setBackgroundColor(p.bgPaper);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    window.setStatusBarColor(p.bgPaper);
                    window.setNavigationBarColor(p.bgPaper);
                }
                if (Build.VERSION.SDK_INT >= 30) {
                    WindowInsetsController controller = window.getInsetsController();
                    if (controller != null) {
                        int lightFlags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                        controller.setSystemBarsAppearance(p.dark ? 0 : lightFlags, lightFlags);
                    }
                } else if (Build.VERSION.SDK_INT >= 23) {
                    int flags = decor.getSystemUiVisibility();
                    if (p.dark) {
                        flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                    } else {
                        flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                    }
                    decor.setSystemUiVisibility(flags);
                }
            }

            final int baseLeft = root.getPaddingLeft();
            final int baseTop = root.getPaddingTop();
            final int baseRight = root.getPaddingRight();
            final int baseBottom = root.getPaddingBottom();

            if (Build.VERSION.SDK_INT >= 30) {
                root.setOnApplyWindowInsetsListener((v, insets) -> {
                    Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout()
                        | WindowInsets.Type.ime()
                    );
                    v.setPadding(
                        baseLeft + bars.left,
                        baseTop + bars.top,
                        baseRight + bars.right,
                        baseBottom + bars.bottom
                    );
                    return WindowInsets.CONSUMED;
                });
                root.requestApplyInsets();
            } else {
                int topFallback = getStatusBarHeight(activity);
                root.setPadding(baseLeft, Math.max(baseTop, topFallback), baseRight, baseBottom);
            }
        } catch (Throwable ignored) {}
    }

    private static int getStatusBarHeight(Activity activity) {
        int resId = activity.getResources().getIdentifier("status_bar_height", "dimen", "android");
        return resId > 0 ? activity.getResources().getDimensionPixelSize(resId) : dp(activity, 28);
    }

    public static GradientDrawable roundRect(int fillColor, float radiusPx, int strokeColor, int strokePx) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fillColor);
        d.setCornerRadius(radiusPx);
        if (strokePx > 0 && strokeColor != 0) {
            d.setStroke(strokePx, strokeColor);
        }
        return d;
    }

    public static GradientDrawable circle(int fillColor, int strokeColor, int strokePx) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(fillColor);
        if (strokePx > 0 && strokeColor != 0) {
            d.setStroke(strokePx, strokeColor);
        }
        return d;
    }

    public static ImageView makeVectorIconButton(Context context, final String kind, String contentDesc, final Palette p, View.OnClickListener onClick) {
        ImageView btn = new ImageView(context);
        int size = dp(context, 40);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(size, size);
        btn.setLayoutParams(lp);
        btn.setContentDescription(contentDesc);
        btn.setScaleType(ImageView.ScaleType.CENTER);
        btn.setBackground(circle(p.bgCard, p.border, dp(context, 1)));
        final float strokeW = Math.max(2f, dp(context, 2));
        btn.setImageDrawable(new Drawable() {
            @Override
            public void draw(Canvas canvas) {
                int w = getBounds().width();
                int h = getBounds().height();
                if (w <= 0 || h <= 0) return;
                float cx = w * 0.5f;
                float cy = h * 0.5f;
                float r = Math.min(w, h) * 0.23f;
                Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
                paint.setColor(p.textPrimary);
                paint.setStyle(Paint.Style.STROKE);
                paint.setStrokeWidth(strokeW);
                paint.setStrokeCap(Paint.Cap.ROUND);
                paint.setStrokeJoin(Paint.Join.ROUND);

                if ("back".equals(kind)) {
                    Path path = new Path();
                    path.moveTo(cx + r * 0.35f, cy - r * 0.9f);
                    path.lineTo(cx - r * 0.55f, cy);
                    path.lineTo(cx + r * 0.35f, cy + r * 0.9f);
                    canvas.drawPath(path, paint);
                } else if ("close".equals(kind)) {
                    float d = r * 0.72f;
                    canvas.drawLine(cx - d, cy - d, cx + d, cy + d, paint);
                    canvas.drawLine(cx + d, cy - d, cx - d, cy + d, paint);
                } else if ("refresh".equals(kind)) {
                    RectF arc = new RectF(cx - r * 0.85f, cy - r * 0.85f, cx + r * 0.85f, cy + r * 0.85f);
                    canvas.drawArc(arc, -40f, 290f, false, paint);
                    float ax = (float) (cx + r * 0.85f * Math.cos(Math.toRadians(-40)));
                    float ay = (float) (cy + r * 0.85f * Math.sin(Math.toRadians(-40)));
                    Path arrow = new Path();
                    arrow.moveTo(ax - r * 0.45f, ay - r * 0.08f);
                    arrow.lineTo(ax, ay + r * 0.08f);
                    arrow.lineTo(ax + r * 0.1f, ay - r * 0.42f);
                    canvas.drawPath(arrow, paint);
                } else if ("download".equals(kind)) {
                    // Arrow into a tray (export / save).
                    canvas.drawLine(cx, cy - r * 0.95f, cx, cy + r * 0.25f, paint);
                    Path head = new Path();
                    head.moveTo(cx - r * 0.5f, cy - r * 0.2f);
                    head.lineTo(cx, cy + r * 0.3f);
                    head.lineTo(cx + r * 0.5f, cy - r * 0.2f);
                    canvas.drawPath(head, paint);
                    Path tray = new Path();
                    tray.moveTo(cx - r * 0.9f, cy + r * 0.35f);
                    tray.lineTo(cx - r * 0.9f, cy + r * 0.9f);
                    tray.lineTo(cx + r * 0.9f, cy + r * 0.9f);
                    tray.lineTo(cx + r * 0.9f, cy + r * 0.35f);
                    canvas.drawPath(tray, paint);
                } else if ("filter".equals(kind)) {
                    // Funnel.
                    Path funnel = new Path();
                    funnel.moveTo(cx - r * 0.95f, cy - r * 0.75f);
                    funnel.lineTo(cx + r * 0.95f, cy - r * 0.75f);
                    funnel.lineTo(cx + r * 0.2f, cy + r * 0.1f);
                    funnel.lineTo(cx + r * 0.2f, cy + r * 0.85f);
                    funnel.lineTo(cx - r * 0.2f, cy + r * 0.6f);
                    funnel.lineTo(cx - r * 0.2f, cy + r * 0.1f);
                    funnel.close();
                    canvas.drawPath(funnel, paint);
                } else if ("moon".equals(kind)) {
                    Path moon = new Path();
                    moon.addCircle(cx, cy, r * 0.78f, Path.Direction.CW);
                    Path cut = new Path();
                    cut.addCircle(cx + r * 0.42f, cy - r * 0.32f, r * 0.68f, Path.Direction.CW);
                    moon.op(cut, Path.Op.DIFFERENCE);
                    paint.setStyle(Paint.Style.FILL);
                    canvas.drawPath(moon, paint);
                } else {
                    canvas.drawCircle(cx, cy, r * 0.42f, paint);
                    for (int i = 0; i < 8; i++) {
                        double a = Math.PI * 0.25 * i;
                        float x1 = (float) (cx + r * 0.72f * Math.cos(a));
                        float y1 = (float) (cy + r * 0.72f * Math.sin(a));
                        float x2 = (float) (cx + r * 0.98f * Math.cos(a));
                        float y2 = (float) (cy + r * 0.98f * Math.sin(a));
                        canvas.drawLine(x1, y1, x2, y2, paint);
                    }
                }
            }

            @Override public void setAlpha(int alpha) {}
            @Override public void setColorFilter(ColorFilter colorFilter) {}
            @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
            @Override public int getIntrinsicWidth() { return size; }
            @Override public int getIntrinsicHeight() { return size; }
        });
        // Pressed state: a ripple over the round button, so a tap visibly lands.
        btn.setForeground(new android.graphics.drawable.RippleDrawable(
                android.content.res.ColorStateList.valueOf((p.textPrimary & 0x00FFFFFF) | 0x2A000000), null, circle(0xFFFFFFFF, 0, 0)));
        btn.setClickable(true);
        btn.setOnClickListener(onClick);
        return btn;
    }

    private static final int TAG_BUSY_ANIMATOR = 0x0e0c7a01;
    private static final long BUSY_TURN_MS = 700L;

    /**
     * Loading feedback for a header icon button (refresh): while `busy` it spins, is dimmed and
     * ignores taps; when the work ends it finishes its current turn (so even a fast reload shows
     * a full spin) and comes back enabled. Safe to call repeatedly.
     */
    public static void setIconButtonBusy(View btn, boolean busy) {
        if (btn == null) return;
        Object prev = btn.getTag(TAG_BUSY_ANIMATOR);
        if (busy) {
            if (prev instanceof android.animation.ValueAnimator && ((android.animation.ValueAnimator) prev).isRunning()
                    && !btn.isEnabled()) return;
            if (prev instanceof android.animation.Animator) ((android.animation.Animator) prev).cancel();
            btn.animate().cancel();
            btn.setEnabled(false);
            btn.setAlpha(0.55f);
            btn.setRotation(0f);
            android.animation.ObjectAnimator spin = android.animation.ObjectAnimator.ofFloat(btn, View.ROTATION, 0f, 360f);
            spin.setDuration(BUSY_TURN_MS);
            spin.setRepeatCount(android.animation.ValueAnimator.INFINITE);
            spin.setInterpolator(new android.view.animation.LinearInterpolator());
            btn.setTag(TAG_BUSY_ANIMATOR, spin);
            spin.start();
            return;
        }
        if (prev instanceof android.animation.Animator) ((android.animation.Animator) prev).cancel();
        btn.setTag(TAG_BUSY_ANIMATOR, null);
        float from = btn.getRotation() % 360f;
        btn.setEnabled(true);
        btn.setAlpha(1f);
        if (from <= 0.5f) {
            btn.setRotation(0f);
            return;
        }
        long rest = (long) (BUSY_TURN_MS * (360f - from) / 360f);
        btn.setRotation(from);
        btn.animate().rotation(360f).setDuration(Math.max(80L, rest))
                .setInterpolator(new android.view.animation.DecelerateInterpolator())
                .withEndAction(() -> btn.setRotation(0f)).start();
    }

    /** The white-tile RokBot logo (assets/logo/rokbot-logo.svg), drawn as vectors at any size. */
    public static ImageView makeRokLogoView(Context context, int sizeDp, final Palette p) {
        final int size = dp(context, sizeDp);
        ImageView view = new ImageView(context);
        view.setLayoutParams(new LinearLayout.LayoutParams(size, size));
        view.setImageDrawable(new RokBotLogo.LogoDrawable(size));
        view.setContentDescription("RokBot");
        return view;
    }

    public static TextView makeCircleButton(Context context, String glyph, String contentDesc, Palette p, View.OnClickListener onClick) {
        TextView btn = new TextView(context);
        int size = dp(context, 40);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(size, size);
        btn.setLayoutParams(lp);
        btn.setText(glyph);
        btn.setContentDescription(contentDesc);
        btn.setTextColor(p.textPrimary);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setGravity(Gravity.CENTER);
        btn.setBackground(circle(p.bgCard, p.border, dp(context, 1)));
        btn.setOnClickListener(onClick);
        return btn;
    }

    public static TextView makePillButton(Context context, String text, boolean primary, Palette p, View.OnClickListener onClick) {
        TextView btn = new TextView(context);
        btn.setText(text);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setGravity(Gravity.CENTER);
        btn.setPadding(dp(context, 16), dp(context, 10), dp(context, 16), dp(context, 10));
        int bg = primary ? p.accent : p.bgCard;
        int fg = primary ? p.accentText : p.textPrimary;
        int stroke = primary ? 0 : p.border;
        btn.setTextColor(fg);
        btn.setBackground(roundRect(bg, dp(context, 22), stroke, stroke == 0 ? 0 : dp(context, 1)));
        btn.setOnClickListener(onClick);
        return btn;
    }

    public static LinearLayout makeCard(Context context, Palette p) {
        LinearLayout card = new LinearLayout(context);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(context, 16), dp(context, 14), dp(context, 16), dp(context, 14));
        card.setBackground(roundRect(p.bgCard, dp(context, 18), p.border, dp(context, 1)));
        return card;
    }

    public static LinearLayout makeHeaderBar(Activity activity, String title, Palette p,
                                             View.OnClickListener onBack, View... rightActions) {
        LinearLayout bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(activity, 14), dp(activity, 10), dp(activity, 14), dp(activity, 10));
        bar.setBackgroundColor(p.bgPaper);

        if (onBack != null) {
            View back = makeVectorIconButton(activity, "back", "back_button", p, onBack);
            LinearLayout.LayoutParams blp = (LinearLayout.LayoutParams) back.getLayoutParams();
            blp.rightMargin = dp(activity, 12);
            back.setLayoutParams(blp);
            bar.addView(back);
        }

        TextView titleView = new TextView(activity);
        titleView.setText(title);
        titleView.setTextColor(p.textPrimary);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 19);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        titleView.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        bar.addView(titleView);

        if (rightActions != null) {
            for (View action : rightActions) {
                if (action == null) continue;
                LinearLayout.LayoutParams alp = action.getLayoutParams() instanceof LinearLayout.LayoutParams
                        ? (LinearLayout.LayoutParams) action.getLayoutParams()
                        : new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
                alp.leftMargin = dp(activity, 8);
                action.setLayoutParams(alp);
                bar.addView(action);
            }
        }
        return bar;
    }

    public static String jsonStr(JSONObject obj, String key) {
        if (obj == null || key == null || obj.isNull(key)) return "";
        String v = obj.optString(key, "");
        return "null".equals(v) ? "" : v;
    }

    public static String jsonStr(JSONObject obj, String key, String fallback) {
        String v = jsonStr(obj, key);
        return v.isEmpty() ? (fallback != null ? fallback : "") : v;
    }

    public static ImageView makeAvatarView(Context context, String label, String avatarDataUrl, int sizeDp, Palette p) {
        int px = dp(context, sizeDp);
        ImageView iv = new ImageView(context);
        iv.setLayoutParams(new LinearLayout.LayoutParams(px, px));
        iv.setScaleType(ImageView.ScaleType.CENTER_CROP);
        Bitmap bmp = decodeCircleAvatar(label, avatarDataUrl, px);
        iv.setImageBitmap(bmp);
        return iv;
    }

    public static int avatarColorForKey(String key) {
        if (key == null || key.isEmpty()) return AVATAR_PALETTE[0];
        int hash = 0;
        for (int i = 0; i < key.length(); i++) {
            hash = (hash * 31 + key.charAt(i));
        }
        int idx = ((hash % AVATAR_PALETTE.length) + AVATAR_PALETTE.length) % AVATAR_PALETTE.length;
        return AVATAR_PALETTE[idx];
    }

    public static Bitmap decodeCircleAvatar(String label, String avatarDataUrl, int sizePx) {
        return decodeCircleAvatar(label, avatarDataUrl, sizePx, null);
    }

    public static Bitmap decodeCircleAvatar(String label, String avatarDataUrl, int sizePx, String colorKey) {
        int px = Math.max(48, sizePx);
        String safeLabel = (label != null && !label.trim().isEmpty()) ? label.trim() : "G";
        String resolvedKey = (colorKey != null && !colorKey.trim().isEmpty()) ? colorKey.trim() : safeLabel;
        boolean hasDataUri = avatarDataUrl != null && avatarDataUrl.startsWith("data:");
        String cacheKey = (hasDataUri ? ("img:" + avatarDataUrl.hashCode()) : ("mono:" + safeLabel + ":" + resolvedKey)) + "@" + px;
        Bitmap cached = getAvatarCache().get(cacheKey);
        if (cached != null && !cached.isRecycled()) return cached;

        Bitmap src = hasDataUri ? decodeDataUrlBitmap(avatarDataUrl) : null;
        if (src == null && hasDataUri) {
            cacheKey = "mono:" + safeLabel + ":" + resolvedKey + "@" + px;
            Bitmap monoCached = getAvatarCache().get(cacheKey);
            if (monoCached != null && !monoCached.isRecycled()) return monoCached;
        }

        Bitmap out = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(out);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

        if (src != null) {
            Bitmap cropped = null;
            Bitmap scaled = null;
            try {
                int sw = src.getWidth();
                int sh = src.getHeight();
                int min = Math.min(sw, sh);
                int x = Math.max(0, (sw - min) / 2);
                int y = Math.max(0, (sh - min) / 2);
                cropped = (sw == sh) ? src : Bitmap.createBitmap(src, x, y, min, min);
                scaled = (min == px) ? cropped : Bitmap.createScaledBitmap(cropped, px, px, true);
                paint.setShader(new BitmapShader(scaled, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP));
                canvas.drawCircle(px / 2f, px / 2f, px / 2f, paint);
                paint.setShader(null);
            } finally {
                if (scaled != null && scaled != cropped && scaled != src && !scaled.isRecycled()) scaled.recycle();
                if (cropped != null && cropped != src && !cropped.isRecycled()) cropped.recycle();
                if (!src.isRecycled()) src.recycle();
            }
        } else {
            int bgColor = avatarColorForKey(resolvedKey);
            paint.setColor(bgColor);
            canvas.drawCircle(px / 2f, px / 2f, px / 2f, paint);

            String initial = extractInitials(safeLabel);
            Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            textPaint.setColor(Color.WHITE);
            textPaint.setTypeface(Typeface.DEFAULT_BOLD);
            textPaint.setTextAlign(Paint.Align.CENTER);
            textPaint.setTextSize(px * 0.42f);
            Paint.FontMetrics fm = textPaint.getFontMetrics();
            float cy = px / 2f - (fm.ascent + fm.descent) / 2f;
            canvas.drawText(initial, px / 2f, cy, textPaint);
        }
        getAvatarCache().put(cacheKey, out);
        return out;
    }

    public static Bitmap decodeDataUrlBitmap(String dataUrl) {
        if (dataUrl == null || !dataUrl.startsWith("data:")) return null;
        int comma = dataUrl.indexOf(',');
        if (comma <= 0) return null;
        try {
            byte[] raw = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT);
            BitmapFactory.Options boundsOpts = new BitmapFactory.Options();
            boundsOpts.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(raw, 0, raw.length, boundsOpts);
            if (boundsOpts.outWidth <= 0 || boundsOpts.outHeight <= 0) return null;
            int sampleSize = 1;
            int maxDim = Math.max(boundsOpts.outWidth, boundsOpts.outHeight);
            while (maxDim / (sampleSize * 2) >= 256) {
                sampleSize *= 2;
            }
            BitmapFactory.Options decodeOpts = new BitmapFactory.Options();
            decodeOpts.inSampleSize = sampleSize;
            decodeOpts.inPreferredConfig = Bitmap.Config.ARGB_8888;
            return BitmapFactory.decodeByteArray(raw, 0, raw.length, decodeOpts);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String extractInitials(String name) {
        if (name == null || name.isEmpty()) return "B";
        char first = name.charAt(0);
        if (first > 127) {
            return String.valueOf(first);
        }
        String[] parts = name.split("\\s+");
        if (parts.length >= 2 && !parts[0].isEmpty() && !parts[1].isEmpty()) {
            return (String.valueOf(parts[0].charAt(0)) + parts[1].charAt(0)).toUpperCase();
        }
        return String.valueOf(Character.toUpperCase(first));
    }

    public static void styleEditText(android.widget.EditText et, Palette p, Context ctx) {
        et.setTextColor(p.textPrimary);
        et.setHintTextColor(p.textMuted);
        et.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        et.setPadding(dp(ctx, 14), dp(ctx, 12), dp(ctx, 14), dp(ctx, 12));
        et.setBackground(roundRect(p.bgSurface2, dp(ctx, 14), p.border, dp(ctx, 1)));
    }

    /** Inset-group card for list rows (same surface as makeCard, rows supply their own padding). */
    public static LinearLayout makeRowGroup(Context ctx, Palette p) {
        LinearLayout group = new LinearLayout(ctx);
        group.setOrientation(LinearLayout.VERTICAL);
        group.setBackground(roundRect(p.bgCard, dp(ctx, 18), p.border, dp(ctx, 1)));
        group.setClipToOutline(true);
        return group;
    }

    /** Full-width list row: label on the left, optional chevron on the right, ripple on press. */
    public static TextView makeNavRow(Context ctx, String label, int color, boolean chevron, Palette p, View.OnClickListener onClick) {
        TextView row = new TextView(ctx);
        row.setText(label);
        row.setTextColor(color);
        row.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        row.setSingleLine(true);
        row.setEllipsize(TextUtils.TruncateAt.END);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setMinHeight(dp(ctx, 52));
        row.setPadding(dp(ctx, 16), dp(ctx, 12), dp(ctx, 14), dp(ctx, 12));
        if (chevron) {
            Drawable d = new ChevronDrawable(p.textMuted, dp(ctx, 1.6f));
            d.setBounds(0, 0, dp(ctx, 16), dp(ctx, 16));
            row.setCompoundDrawables(null, null, d, null);
            row.setCompoundDrawablePadding(dp(ctx, 8));
        }
        row.setBackground(new android.graphics.drawable.RippleDrawable(
                android.content.res.ColorStateList.valueOf((p.textPrimary & 0x00FFFFFF) | 0x1F000000), null,
                new android.graphics.drawable.ColorDrawable(0xFFFFFFFF)));
        row.setClickable(true);
        row.setOnClickListener(onClick);
        row.setLayoutParams(new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        return row;
    }

    /** Hairline between rows of a makeRowGroup, inset like the label. */
    public static View makeRowDivider(Context ctx, Palette p) {
        View d = new View(ctx);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, Math.max(1, dp(ctx, 0.7f)));
        lp.leftMargin = dp(ctx, 16);
        d.setLayoutParams(lp);
        d.setBackgroundColor(p.border);
        return d;
    }

    private static final class ChevronDrawable extends Drawable {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

        ChevronDrawable(int color, float strokePx) {
            paint.setColor(color);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(strokePx);
            paint.setStrokeCap(Paint.Cap.ROUND);
            paint.setStrokeJoin(Paint.Join.ROUND);
        }

        @Override public void draw(Canvas canvas) {
            android.graphics.Rect b = getBounds();
            float cx = b.exactCenterX(), cy = b.exactCenterY(), r = Math.min(b.width(), b.height()) * 0.5f;
            Path path = new Path();
            path.moveTo(cx - r * 0.25f, cy - r * 0.6f);
            path.lineTo(cx + r * 0.35f, cy);
            path.lineTo(cx - r * 0.25f, cy + r * 0.6f);
            canvas.drawPath(path, paint);
        }

        @Override public void setAlpha(int alpha) { paint.setAlpha(alpha); }
        @Override public void setColorFilter(android.graphics.ColorFilter cf) { paint.setColorFilter(cf); }
        @Override public int getOpacity() { return android.graphics.PixelFormat.TRANSLUCENT; }
    }

    public static TextView makeSectionLabel(Context ctx, String text, Palette p) {
        TextView tv = new TextView(ctx);
        tv.setText(text);
        tv.setTextColor(p.textSecondary);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(ctx, 14);
        lp.bottomMargin = dp(ctx, 6);
        tv.setLayoutParams(lp);
        return tv;
    }

    public static RectF safeRect(float w, float h) {
        return new RectF(0, 0, w, h);
    }

    /**
     * Unified RokBot monochrome capsule switch (50x28dp) matching RokBotTokens & Compose RokBotSwitch.
     */
    public static RokBotSwitchView makeRokBotSwitch(Context ctx, Palette p) {
        return new RokBotSwitchView(ctx, p);
    }

    public static final class RokBotSwitchView extends View implements Checkable {
        public interface OnCheckedChangeListener {
            void onCheckedChanged(RokBotSwitchView view, boolean isChecked);
        }

        private Palette mPalette;
        private boolean mChecked = false;
        private float mProgress = 0f;
        private ValueAnimator mAnimator;
        private OnCheckedChangeListener mListener;
        private final Paint mPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF mTrackRect = new RectF();

        public RokBotSwitchView(Context context) {
            this(context, palette(context));
        }

        public RokBotSwitchView(Context context, Palette p) {
            super(context);
            mPalette = p != null ? p : palette(context);
            setClickable(true);
            setFocusable(true);
            setOnClickListener(v -> {
                if (!isEnabled()) return;
                if (isHapticsEnabled(getContext())) {
                    performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
                }
                setChecked(!mChecked, true, true);
            });
        }

        public void setPalette(Palette p) {
            if (p != null) {
                mPalette = p;
                invalidate();
            }
        }

        @Override
        public boolean isChecked() {
            return mChecked;
        }

        @Override
        public void setChecked(boolean checked) {
            setChecked(checked, false, false);
        }

        public void setChecked(boolean checked, boolean animate) {
            setChecked(checked, animate, false);
        }

        private void setChecked(boolean checked, boolean animate, boolean notifyListener) {
            if (mChecked == checked) {
                if (!animate) mProgress = checked ? 1f : 0f;
                invalidate();
                return;
            }
            mChecked = checked;
            if (mAnimator != null) {
                mAnimator.cancel();
                mAnimator = null;
            }
            float target = checked ? 1f : 0f;
            if (animate && isAttachedToWindow()) {
                mAnimator = ValueAnimator.ofFloat(mProgress, target);
                mAnimator.setDuration(220L);
                mAnimator.setInterpolator(new OvershootInterpolator(1.05f));
                mAnimator.addUpdateListener(a -> {
                    mProgress = (Float) a.getAnimatedValue();
                    invalidate();
                });
                mAnimator.start();
            } else {
                mProgress = target;
                invalidate();
            }
            if (notifyListener && mListener != null) {
                mListener.onCheckedChanged(this, mChecked);
            }
        }

        @Override
        public void toggle() {
            setChecked(!mChecked, true, true);
        }

        public void setOnCheckedChangeListener(OnCheckedChangeListener listener) {
            mListener = listener;
        }

        @Override
        protected void onDetachedFromWindow() {
            if (mAnimator != null) {
                mAnimator.cancel();
                mAnimator = null;
            }
            super.onDetachedFromWindow();
        }

        @Override
        protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
            int w = dp(getContext(), 50);
            int h = dp(getContext(), 28);
            setMeasuredDimension(resolveSize(w, widthMeasureSpec), resolveSize(h, heightMeasureSpec));
        }

        @Override
        protected void onDraw(Canvas canvas) {
            int w = getWidth();
            int h = getHeight();
            if (w <= 0 || h <= 0) return;

            float t = Math.max(0f, Math.min(1f, mProgress));
            int trackColor = blendColor(mPalette.switchTrackOff, mPalette.switchTrackOn, t);
            int thumbColor = blendColor(mPalette.switchThumbOff, mPalette.switchThumbOn, t);

            float alphaMul = isEnabled() ? 1f : 0.45f;
            float radius = h * 0.5f;
            mTrackRect.set(0f, 0f, w, h);

            mPaint.setStyle(Paint.Style.FILL);
            mPaint.setColor(withAlpha(trackColor, alphaMul));
            canvas.drawRoundRect(mTrackRect, radius, radius, mPaint);

            if (!mPalette.dark && t < 0.5f) {
                mPaint.setStyle(Paint.Style.STROKE);
                mPaint.setStrokeWidth(Math.max(1f, dp(getContext(), 1)));
                mPaint.setColor(withAlpha(mPalette.border, (1f - t * 2f) * alphaMul));
                float inset = mPaint.getStrokeWidth() * 0.5f;
                mTrackRect.set(inset, inset, w - inset, h - inset);
                canvas.drawRoundRect(mTrackRect, radius, radius, mPaint);
                mPaint.setStyle(Paint.Style.FILL);
            }

            float pad = dp(getContext(), 3f);
            float thumbRadius = (h - pad * 2f) * 0.5f;
            float minCx = pad + thumbRadius;
            float maxCx = w - pad - thumbRadius;
            float cx = minCx + (maxCx - minCx) * Math.max(0f, Math.min(1.04f, mProgress));
            float cy = h * 0.5f;

            // Subtle thumb shadow
            mPaint.setColor(withAlpha(0x28000000, alphaMul));
            canvas.drawCircle(cx, cy + dp(getContext(), 0.8f), thumbRadius, mPaint);

            mPaint.setColor(withAlpha(thumbColor, alphaMul));
            canvas.drawCircle(cx, cy, thumbRadius, mPaint);
        }

        private static int blendColor(int c0, int c1, float t) {
            float inv = 1f - t;
            int a = Math.round(Color.alpha(c0) * inv + Color.alpha(c1) * t);
            int r = Math.round(Color.red(c0) * inv + Color.red(c1) * t);
            int g = Math.round(Color.green(c0) * inv + Color.green(c1) * t);
            int b = Math.round(Color.blue(c0) * inv + Color.blue(c1) * t);
            return Color.argb(a, r, g, b);
        }

        private static int withAlpha(int color, float mul) {
            int a = Math.max(0, Math.min(255, Math.round(Color.alpha(color) * mul)));
            return (color & 0x00FFFFFF) | (a << 24);
        }
    }

    /** Returns true iff the user has not disabled haptics in Settings -> Haptics. */
    public static boolean isHapticsEnabled(Context ctx) {
        if (ctx == null) return true;
        try {
            return !"0".equals(Storage.getStringPref(ctx, "haptics_enabled", "1"));
        } catch (Throwable ignored) {
            return true;
        }
    }

    /** Package bridge so Compose PairingScreen can rename saved connections without modifying ConnectionHistory.java. */
    public static void renameSavedConnection(Context ctx, String id, String newName) {
        ConnectionHistory.rename(ctx, id, newName);
    }

    /** Package bridge so Compose PairingScreen can delete non-active saved connections. */
    public static boolean deleteSavedConnection(Context ctx, String id) {
        return ConnectionHistory.delete(ctx, id);
    }

    /** Applies monochrome RokBot button/surface colors to an AlertDialog after show(). */
    public static void styleAlertDialog(android.app.AlertDialog dialog, Context ctx) {
        if (dialog == null || ctx == null) return;
        Palette p = palette(ctx);
        try {
            if (dialog.getWindow() != null) {
                dialog.getWindow().setBackgroundDrawable(roundRect(p.bgCard, dp(ctx, 20), p.border, Math.max(1, dp(ctx, 0.8f))));
            }
            android.widget.Button pos = dialog.getButton(android.content.DialogInterface.BUTTON_POSITIVE);
            if (pos != null) pos.setTextColor(p.textPrimary);
            android.widget.Button neg = dialog.getButton(android.content.DialogInterface.BUTTON_NEGATIVE);
            if (neg != null) neg.setTextColor(p.textSecondary);
            android.widget.Button neu = dialog.getButton(android.content.DialogInterface.BUTTON_NEUTRAL);
            if (neu != null) neu.setTextColor(p.textSecondary);
        } catch (Throwable ignored) {}
    }

    /** Unified monochrome error card with an explicit Retry pill CTA. */
    public static LinearLayout makeErrorRetryCard(Context ctx, String message, String retryLabel,
                                                  Palette p, View.OnClickListener onRetry) {
        LinearLayout card = makeCard(ctx, p);
        TextView tv = new TextView(ctx);
        tv.setText(message != null ? message : "");
        tv.setTextColor(p.danger);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        card.addView(tv);

        TextView retryBtn = makePillButton(ctx, retryLabel, true, p, onRetry);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(ctx, 12);
        card.addView(retryBtn, lp);
        return card;
    }
}
