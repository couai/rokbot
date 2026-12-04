package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Bundle;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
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
        hero.addView(UiChrome.makeRokLogoView(this, 64, p));

        TextView name = new TextView(this);
        name.setText("RokBot");
        name.setTextColor(p.textPrimary);
        name.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        name.setGravity(Gravity.CENTER);
        name.setPadding(0, UiChrome.dp(this, 10), 0, UiChrome.dp(this, 2));
        hero.addView(name);

        TextView version = new TextView(this);
        version.setText(Localize.t(this, "当前版本 ", "Version ") + AppUpdater.installedVersionLabel(this));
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
        root.addView(hero);

        appendAboutSections(this, root, p);

        setContentView(scroll);
        UiChrome.applyRootInsets(this, scroll);
    }

    /** Appends the About & Links card and the Disclaimer card to a ScrollView's root LinearLayout. */
    static void appendAboutSections(Activity activity, LinearLayout root, UiChrome.Palette p) {
        if (activity == null || root == null || p == null) return;

        root.addView(UiChrome.makeSectionLabel(activity,
                Localize.t(activity, "关于与开源", "About & Links"), p));

        LinearLayout linksCard = UiChrome.makeRowGroup(activity, p);
        addLinkRow(activity, linksCard, p,
                Localize.t(activity, "GitHub 仓库", "GitHub Repository"),
                "github.com/hongfaqiu/rokbot", URL_GITHUB, true);
        addLinkRow(activity, linksCard, p,
                Localize.t(activity, "问题反馈", "Issues & Feedback"),
                "github.com/hongfaqiu/rokbot/issues", URL_ISSUES, true);
        addLinkRow(activity, linksCard, p,
                Localize.t(activity, "官方网站", "Website"),
                "rokbot.cosfoc.com", URL_WEBSITE, true);
        addLinkRow(activity, linksCard, p,
                Localize.t(activity, "开源许可", "License"),
                Localize.t(activity, "RokBot Noncommercial License 1.0 · 仅限个人与非商业使用",
                        "RokBot Noncommercial License 1.0 · Noncommercial use only"),
                URL_LICENSE, true);
        addLinkRow(activity, linksCard, p,
                Localize.t(activity, "安全报告", "Security"),
                Localize.t(activity, "SECURITY.md · 漏洞请私下报告",
                        "SECURITY.md · Report vulnerabilities privately"),
                URL_SECURITY, false);
        root.addView(linksCard);

        root.addView(UiChrome.makeSectionLabel(activity,
                Localize.t(activity, "免责声明", "Disclaimer"), p));

        LinearLayout disclaimerCard = UiChrome.makeCard(activity, p);
        TextView d1 = new TextView(activity);
        d1.setText(Localize.t(activity,
                "RokBot 是独立的开源项目，与 xAI、官方 Grok Bot 及 Cursor / Anysphere 没有任何关联，也未获得其认可；Grok、Grok Bot 及相关名称和标志归各自的权利人所有。",
                "RokBot is an independent open-source project and is not affiliated with or endorsed by xAI, official Grok Bot, or Cursor / Anysphere. Grok, Grok Bot, and related names and marks belong to their respective owners."));
        d1.setTextColor(p.textSecondary);
        d1.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        d1.setLineSpacing(0f, 1.25f);
        disclaimerCard.addView(d1);

        TextView d2 = new TextView(activity);
        d2.setText(Localize.t(activity,
                "本软件按「现状」（AS IS）提供，不作任何明示或默示担保。本软件仅限个人学习、自托管与非商业用途，使用前请遵守适用法律法规及所接入模型服务商的使用条款。",
                "This software is provided \"as is\", without warranty of any kind. It is intended for personal, self-hosted, and noncommercial use only. Please comply with applicable laws and your model provider's terms of service."));
        d2.setTextColor(p.textSecondary);
        d2.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        d2.setLineSpacing(0f, 1.25f);
        d2.setPadding(0, UiChrome.dp(activity, 8), 0, 0);
        disclaimerCard.addView(d2);

        root.addView(disclaimerCard);
    }

    private static void addLinkRow(Activity activity, LinearLayout group, UiChrome.Palette p,
                                   String title, String subtitle, String url, boolean withDivider) {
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

        TextView subView = new TextView(activity);
        subView.setText(subtitle);
        subView.setTextColor(p.blueAccent);
        subView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        subView.setSingleLine(true);
        subView.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        subView.setPadding(0, UiChrome.dp(activity, 2), 0, 0);
        row.addView(subView);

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
}
