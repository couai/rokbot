package dev.rokbot.nativeapp;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewGroup;
import android.view.animation.OvershootInterpolator;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/**
 * "关于与免责声明 / About & Disclaimer" screen and reusable section builder for UpdateActivity.
 */
public class AboutActivity extends Activity {
    static final String TITLE_ZH = "关于与免责声明";
    static final String TITLE_EN = "About & Disclaimer";

    public static final String URL_GITHUB = "https://github.com/hongfaqiu/rokbot";
    public static final String URL_ISSUES = "https://github.com/hongfaqiu/rokbot/issues";
    public static final String URL_WEBSITE = "https://rokbot.cosfoc.com";
    public static final String URL_LICENSE = "https://github.com/hongfaqiu/rokbot/blob/main/LICENSE";
    public static final String URL_SECURITY = "https://github.com/hongfaqiu/rokbot/blob/main/SECURITY.md";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        UiChrome.applyThemeBeforeCreate(this);
        UiChrome.prepareWindow(this);
        super.onCreate(savedInstanceState);

        UiChrome.Palette p = UiChrome.palette(this);
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(p.bgPaper);
        scroll.setFillViewport(true);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(UiChrome.dp(this, 18), UiChrome.dp(this, 12), UiChrome.dp(this, 18), UiChrome.dp(this, 24));
        scroll.addView(root);

        root.addView(UiChrome.makeHeaderBar(this, Localize.t(this, TITLE_ZH, TITLE_EN), p, v -> finish()));

        LinearLayout hero = UiChrome.makeCard(this, p);
        hero.setGravity(Gravity.CENTER_HORIZONTAL);
        LinearLayout.LayoutParams hlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        hlp.topMargin = UiChrome.dp(this, 10);
        hero.setLayoutParams(hlp);
        hero.addView(makeInteractiveLivingLogo(this, 72, p));

        TextView name = new TextView(this);
        name.setText("RokBot");
        name.setTextColor(p.textPrimary);
        name.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        name.setGravity(Gravity.CENTER);
        name.setPadding(0, UiChrome.dp(this, 10), 0, UiChrome.dp(this, 2));
        hero.addView(name);

        String verLabel = AppUpdater.installedVersionLabel(this);
        TextView version = new TextView(this);
        version.setText(Localize.t(this, "当前版本 ", "Version ") + verLabel);
        version.setTextColor(p.textSecondary);
        version.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        version.setGravity(Gravity.CENTER);
        hero.addView(version);

        TextView summary = new TextView(this);
        summary.setText(Localize.t(this,
                "部署在你自己服务器上的私有 AI 助手：数据留在本地，模型自主选择，多端随时接力。",
                "A self-hosted private AI assistant: your data stays local, you choose your own models, and all clients stay in sync."));
        summary.setTextColor(p.textSecondary);
        summary.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        summary.setGravity(Gravity.CENTER);
        summary.setLineSpacing(0f, 1.2f);
        summary.setPadding(0, UiChrome.dp(this, 10), 0, 0);
        hero.addView(summary);

        TextView copyBtn = UiChrome.makePillButton(this,
                Localize.t(this, "点击复制版本与诊断摘要", "Tap to Copy Version & Diagnostics"),
                false, p, v -> copyDiagnosticsSummary(this));
        copyBtn.setContentDescription("about_copy_summary_button");
        copyBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        cLp.topMargin = UiChrome.dp(this, 12);
        hero.addView(copyBtn, cLp);
        root.addView(hero);

        appendAboutSections(this, root, p, false);

        setContentView(scroll);
        UiChrome.applyRootInsets(this, scroll);
    }

    private static ImageView makeInteractiveLivingLogo(Activity activity, int sizeDp, UiChrome.Palette p) {
        ImageView logo = UiChrome.makeRokLogoView(activity, sizeDp, p);
        logo.setContentDescription("about_living_logo");
        logo.setClickable(true);
        logo.setFocusable(true);

        // Gentle breathing loop mimicking RokBotLivingLogo
        final ValueAnimator breathe = ValueAnimator.ofFloat(1.0f, 1.045f);
        breathe.setDuration(1800L);
        breathe.setRepeatMode(ValueAnimator.REVERSE);
        breathe.setRepeatCount(ValueAnimator.INFINITE);
        breathe.addUpdateListener(anim -> {
            float s = (Float) anim.getAnimatedValue();
            if (logo.getTag() == null) {
                logo.setScaleX(s);
                logo.setScaleY(s);
            }
        });
        logo.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            @Override public void onViewAttachedToWindow(View v) { breathe.start(); }
            @Override public void onViewDetachedFromWindow(View v) { breathe.cancel(); }
        });

        final int[] taps = new int[] { 0 };
        logo.setOnClickListener(v -> {
            if (UiChrome.isHapticsEnabled(activity)) {
                v.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
            }
            taps[0]++;
            v.setTag(Boolean.TRUE);
            v.animate().cancel();
            v.animate()
                    .scaleX(1.16f)
                    .scaleY(1.16f)
                    .rotationBy(taps[0] % 3 == 0 ? 360f : 12f)
                    .setDuration(220L)
                    .setInterpolator(new OvershootInterpolator(2.2f))
                    .withEndAction(() -> v.animate()
                            .scaleX(1.0f)
                            .scaleY(1.0f)
                            .rotation(0f)
                            .setDuration(260L)
                            .withEndAction(() -> v.setTag(null))
                            .start())
                    .start();
        });
        return logo;
    }

    private static void copyDiagnosticsSummary(Activity activity) {
        String ver = AppUpdater.installedVersionLabel(activity);
        String host = Storage.getGatewayUrl(activity);
        String deviceId = Storage.getDeviceId(activity);
        String user = Storage.getAccountUsername(activity);
        String role = Storage.getAccountRole(activity);
        StringBuilder sb = new StringBuilder();
        sb.append("RokBot Android ").append(TextUtils.isEmpty(ver) ? "unknown" : ver);
        sb.append("\nAndroid ").append(Build.VERSION.RELEASE).append(" (API ").append(Build.VERSION.SDK_INT).append(") · ")
                .append(Build.MANUFACTURER).append(" ").append(Build.MODEL);
        if (!TextUtils.isEmpty(host)) sb.append("\nHost: ").append(host);
        if (!TextUtils.isEmpty(user)) sb.append("\nAccount: @").append(user).append(TextUtils.isEmpty(role) ? "" : " (" + role + ")");
        if (!TextUtils.isEmpty(deviceId)) sb.append("\nDevice ID: ").append(deviceId);
        ClipboardManager cm = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null) {
            cm.setPrimaryClip(ClipData.newPlainText("RokBot Diagnostics", sb.toString()));
            if (UiChrome.isHapticsEnabled(activity) && activity.getWindow() != null) {
                activity.getWindow().getDecorView().performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
            }
            Toast.makeText(activity, Localize.t(activity, "已复制版本与诊断信息", "Copied version & diagnostics"), Toast.LENGTH_SHORT).show();
        }
    }

    /** Appends the About & Links card (with summary row) and Disclaimer card to a ScrollView's root LinearLayout. */
    static void appendAboutSections(Activity activity, LinearLayout root, UiChrome.Palette p) {
        appendAboutSections(activity, root, p, true);
    }

    /** Appends the About & Links card and the Disclaimer card to a ScrollView's root LinearLayout. */
    static void appendAboutSections(Activity activity, LinearLayout root, UiChrome.Palette p, boolean includeSummaryRow) {
        if (activity == null || root == null || p == null) return;

        root.addView(UiChrome.makeSectionLabel(activity,
                Localize.t(activity, "关于 RokBot", "About RokBot"), p));

        LinearLayout linksCard = UiChrome.makeRowGroup(activity, p);
        if (includeSummaryRow) {
            addSummaryRow(activity, linksCard, p);
            linksCard.addView(UiChrome.makeRowDivider(activity, p));
        }
        addLinkRow(activity, linksCard, p,
                Localize.t(activity, "GitHub 仓库", "GitHub Repository"),
                Localize.t(activity, "源代码、发布记录与文档", "Source code, releases, and documentation"),
                "github.com/hongfaqiu/rokbot", URL_GITHUB, true);
        addLinkRow(activity, linksCard, p,
                Localize.t(activity, "问题反馈", "Issues & Feedback"),
                Localize.t(activity, "提交 Bug 报告或功能建议", "Report bugs or request features"),
                "github.com/hongfaqiu/rokbot/issues", URL_ISSUES, true);
        addLinkRow(activity, linksCard, p,
                Localize.t(activity, "官方网站", "Website"),
                Localize.t(activity, "项目介绍与在线演示", "Project overview and live demo"),
                "rokbot.cosfoc.com", URL_WEBSITE, true);
        addLinkRow(activity, linksCard, p,
                Localize.t(activity, "开源许可", "License"),
                Localize.t(activity, "Apache License 2.0 开源许可", "Licensed under the Apache License 2.0"),
                "Apache-2.0", URL_LICENSE, true);
        addLinkRow(activity, linksCard, p,
                Localize.t(activity, "安全报告", "Security"),
                Localize.t(activity, "漏洞请通过安全说明私下报告", "Report vulnerabilities privately via SECURITY.md"),
                "SECURITY.md", URL_SECURITY, false);
        root.addView(linksCard);

        root.addView(UiChrome.makeSectionLabel(activity,
                Localize.t(activity, "免责声明", "Disclaimer"), p));

        LinearLayout disclaimerCard = UiChrome.makeCard(activity, p);
        TextView d1 = new TextView(activity);
        d1.setText(Localize.t(activity,
                "RokBot 是独立的开源 AI 助手项目，与任何第三方商业服务没有任何关联，也未获得其认可；相关第三方名称和标志归各自的权利人所有。",
                "RokBot is an independent open-source project and is not affiliated with or endorsed by any third-party commercial service. All third-party names and marks belong to their respective owners."));
        d1.setTextColor(p.textSecondary);
        d1.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        d1.setLineSpacing(0f, 1.25f);
        disclaimerCard.addView(d1);

        TextView d2 = new TextView(activity);
        d2.setText(Localize.t(activity,
                "本软件按「现状」（AS IS）提供，不作任何明示或默示担保。使用前请遵守适用法律法规及所接入模型服务商的使用条款。",
                "This software is provided \"as is\", without warranty of any kind. Please comply with applicable laws and your model provider's terms of service."));
        d2.setTextColor(p.textSecondary);
        d2.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        d2.setLineSpacing(0f, 1.25f);
        d2.setPadding(0, UiChrome.dp(activity, 8), 0, 0);
        disclaimerCard.addView(d2);

        root.addView(disclaimerCard);
    }

    private static void addSummaryRow(Activity activity, LinearLayout group, UiChrome.Palette p) {
        LinearLayout row = new LinearLayout(activity);
        row.setOrientation(LinearLayout.VERTICAL);
        row.setPadding(UiChrome.dp(activity, 16), UiChrome.dp(activity, 12), UiChrome.dp(activity, 16), UiChrome.dp(activity, 12));

        String ver = AppUpdater.installedVersionLabel(activity);
        TextView titleView = new TextView(activity);
        titleView.setText(TextUtils.isEmpty(ver) ? "RokBot" : "RokBot " + ver);
        titleView.setTextColor(p.textPrimary);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        row.addView(titleView);

        TextView descView = new TextView(activity);
        descView.setText(Localize.t(activity,
                "部署在你自己服务器上的私有 AI 助手：数据留在本地，模型自主选择，多端随时接力。",
                "A self-hosted private AI assistant: your data stays local, you choose your own models, and all clients stay in sync."));
        descView.setTextColor(p.textSecondary);
        descView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        descView.setLineSpacing(0f, 1.2f);
        descView.setPadding(0, UiChrome.dp(activity, 4), 0, 0);
        row.addView(descView);

        group.addView(row);
    }

    private static void addLinkRow(Activity activity, LinearLayout group, UiChrome.Palette p,
                                   String title, String desc, String displayValue, String url, boolean withDivider) {
        LinearLayout row = new LinearLayout(activity);
        row.setOrientation(LinearLayout.VERTICAL);
        row.setPadding(UiChrome.dp(activity, 16), UiChrome.dp(activity, 12), UiChrome.dp(activity, 16), UiChrome.dp(activity, 12));
        row.setBackground(new android.graphics.drawable.RippleDrawable(
                android.content.res.ColorStateList.valueOf((p.textPrimary & 0x00FFFFFF) | 0x1F000000), null,
                new android.graphics.drawable.ColorDrawable(0xFFFFFFFF)));
        row.setClickable(true);
        row.setContentDescription(title + ": " + url);
        row.setOnClickListener(v -> openExternalUrl(activity, url));

        TextView titleView = new TextView(activity);
        titleView.setText(title);
        titleView.setTextColor(p.textPrimary);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        row.addView(titleView);

        TextView descView = new TextView(activity);
        descView.setText(desc);
        descView.setTextColor(p.textSecondary);
        descView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        descView.setPadding(0, UiChrome.dp(activity, 2), 0, 0);
        row.addView(descView);

        TextView valueView = new TextView(activity);
        valueView.setText(displayValue + " \u2197");
        valueView.setTextColor(p.blueAccent);
        valueView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        valueView.setSingleLine(true);
        valueView.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        valueView.setPadding(0, UiChrome.dp(activity, 4), 0, 0);
        row.addView(valueView);

        group.addView(row);
        if (withDivider) {
            group.addView(UiChrome.makeRowDivider(activity, p));
        }
    }

    private static void openExternalUrl(Activity activity, String url) {
        if (activity == null || TextUtils.isEmpty(url)) return;
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            activity.startActivity(intent);
        } catch (ActivityNotFoundException e) {
            Toast.makeText(activity, Localize.t(activity,
                    "未找到可用的浏览器打开链接",
                    "No browser app found to open link"), Toast.LENGTH_SHORT).show();
        } catch (Throwable t) {
            Toast.makeText(activity, Localize.t(activity,
                    "无法打开链接",
                    "Could not open link"), Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    public void finish() {
        super.finish();
        UiChrome.applyExitTransition(this);
    }
}
