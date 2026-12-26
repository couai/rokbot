package dev.rokbot.nativeapp;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;

/**
 * Beautified native Android Plugin Marketplace showing connected desktop machines, custom or
 * vector plugin icons, category filters, engine chips, and full-screen workbench launch CTA.
 */
public class PluginsActivity extends Activity {
    static final String TITLE_ZH = "插件";
    static final String TITLE_EN = "Plugins";

    private static final int MAX_ICON_BYTES = 256 * 1024;
    private static final String FILTER_ALL = "all";
    private static final String FILTER_DEV = "development";
    private static final String FILTER_AUTO = "automation";
    private static final String FILTER_PROD = "productivity";
    private static final String FILTER_UTIL = "utilities";
    private static final String TAB_INSTALLED = "installed";
    private static final String TAB_MARKETPLACE = "marketplace";

    private LinearLayout mContainer;
    private TextView mStatus;
    private View mRefreshButton;
    private EditText mSearchInput;
    private boolean mLoading;
    private boolean mMarketLoading;
    private int mMarketReqSeq = 0;
    private JSONArray mLastMachines;
    private JSONObject mLastMarketplace;
    private String mActiveTab = TAB_INSTALLED;
    private String mSelectedCategory = FILTER_ALL;
    private String mSearchQuery = "";
    private String mBusyPluginAction = "";
    private final Handler mMain = new Handler(Looper.getMainLooper());
    private final Runnable mMarketSearchRunnable = this::loadMarketplace;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        UiChrome.applyThemeBeforeCreate(this);
        UiChrome.prepareWindow(this);
        super.onCreate(savedInstanceState);
        buildUi();
        reload();
    }

    private String t(String zh, String en) {
        return Localize.t(this, zh, en);
    }

    private void buildUi() {
        UiChrome.Palette p = UiChrome.palette(this);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(p.bgPaper);
        root.setPadding(UiChrome.dp(this, 16), UiChrome.dp(this, 10), UiChrome.dp(this, 16), UiChrome.dp(this, 16));

        mRefreshButton = UiChrome.makeVectorIconButton(
                this, "refresh", "refresh_plugins_button", p, v -> reloadActiveTab());
        root.addView(UiChrome.makeHeaderBar(this, Localize.t(this, TITLE_ZH, TITLE_EN), p, v -> finish(), mRefreshButton));

        // Top segmented tabs: 已安装 | 插件市场
        LinearLayout tabRow = new LinearLayout(this);
        tabRow.setOrientation(LinearLayout.HORIZONTAL);
        tabRow.setPadding(UiChrome.dp(this, 4), UiChrome.dp(this, 4), UiChrome.dp(this, 4), UiChrome.dp(this, 4));
        tabRow.setBackground(UiChrome.roundRect(p.bgSurface2, UiChrome.dp(this, 14), p.border, Math.max(1, UiChrome.dp(this, 0.8f))));
        LinearLayout.LayoutParams trLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        trLp.topMargin = UiChrome.dp(this, 4);
        trLp.bottomMargin = UiChrome.dp(this, 8);
        root.addView(tabRow, trLp);
        buildModeTabs(tabRow, p);

        // Unified Search input
        LinearLayout searchWrap = new LinearLayout(this);
        searchWrap.setOrientation(LinearLayout.HORIZONTAL);
        searchWrap.setGravity(Gravity.CENTER_VERTICAL);
        searchWrap.setPadding(UiChrome.dp(this, 12), UiChrome.dp(this, 2), UiChrome.dp(this, 8), UiChrome.dp(this, 2));
        searchWrap.setBackground(UiChrome.roundRect(p.bgCard, UiChrome.dp(this, 12), p.border, Math.max(1, UiChrome.dp(this, 0.9f))));
        LinearLayout.LayoutParams swLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        swLp.bottomMargin = UiChrome.dp(this, 6);

        mSearchInput = new EditText(this);
        mSearchInput.setHint(t("搜索插件名称、标签或能力…", "Search plugins by name, tag, or skill…"));
        mSearchInput.setHintTextColor(p.textMuted);
        mSearchInput.setTextColor(p.textPrimary);
        mSearchInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        mSearchInput.setSingleLine(true);
        mSearchInput.setInputType(android.text.InputType.TYPE_CLASS_TEXT
                | android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        mSearchInput.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH);
        mSearchInput.setBackground(null);
        mSearchInput.setPadding(0, UiChrome.dp(this, 8), UiChrome.dp(this, 6), UiChrome.dp(this, 8));
        mSearchInput.setContentDescription("plugins_search_input");
        mSearchInput.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId == android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH
                    || (event != null && event.getKeyCode() == android.view.KeyEvent.KEYCODE_ENTER)) {
                mMain.removeCallbacks(mMarketSearchRunnable);
                if (TAB_MARKETPLACE.equals(mActiveTab)) {
                    loadMarketplace();
                } else {
                    renderCurrentTab();
                }
                android.view.inputmethod.InputMethodManager imm =
                        (android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                if (imm != null) imm.hideSoftInputFromWindow(mSearchInput.getWindowToken(), 0);
                return true;
            }
            return false;
        });
        mSearchInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                mSearchQuery = s != null ? s.toString().trim() : "";
                if (TAB_MARKETPLACE.equals(mActiveTab)) {
                    mMain.removeCallbacks(mMarketSearchRunnable);
                    mMain.postDelayed(mMarketSearchRunnable, 220L);
                } else {
                    renderCurrentTab();
                }
            }
        });
        searchWrap.addView(mSearchInput, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        root.addView(searchWrap, swLp);

        mStatus = new TextView(this);
        mStatus.setText(t("正在读取插件市场…", "Loading plugin marketplace…"));
        mStatus.setTextColor(p.textSecondary);
        mStatus.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        mStatus.setPadding(UiChrome.dp(this, 4), UiChrome.dp(this, 2), UiChrome.dp(this, 4), UiChrome.dp(this, 8));
        root.addView(mStatus);

        ScrollView scroll = new ScrollView(this);
        scroll.setVerticalScrollBarEnabled(false);
        mContainer = new LinearLayout(this);
        mContainer.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(mContainer);
        root.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);
        UiChrome.applyRootInsets(this, root);
    }

    private LinearLayout mModeTabRow;

    private void buildModeTabs(LinearLayout row, UiChrome.Palette p) {
        mModeTabRow = row;
        renderModeTabs(p);
    }

    private void renderModeTabs(UiChrome.Palette p) {
        if (mModeTabRow == null) return;
        mModeTabRow.removeAllViews();
        String[][] tabs = {
                { TAB_INSTALLED, t("已安装", "Installed") },
                { TAB_MARKETPLACE, t("插件市场", "Marketplace") },
        };
        for (int i = 0; i < tabs.length; i++) {
            final String key = tabs[i][0];
            String label = tabs[i][1];
            boolean selected = key.equals(mActiveTab);
            TextView tv = new TextView(this);
            tv.setText(label);
            tv.setGravity(Gravity.CENTER);
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
            tv.setTypeface(selected ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
            tv.setTextColor(selected ? p.textPrimary : p.textSecondary);
            tv.setPadding(0, UiChrome.dp(this, 7), 0, UiChrome.dp(this, 7));
            tv.setBackground(selected
                    ? UiChrome.roundRect(p.bgCard, UiChrome.dp(this, 10), p.border, Math.max(1, UiChrome.dp(this, 0.7f)))
                    : null);
            tv.setContentDescription("plugins_tab_" + key);
            tv.setOnClickListener(v -> {
                if (!key.equals(mActiveTab)) {
                    mActiveTab = key;
                    mSelectedCategory = FILTER_ALL;
                    mSearchQuery = "";
                    mMain.removeCallbacks(mMarketSearchRunnable);
                    if (mSearchInput != null && mSearchInput.getText().length() > 0) {
                        mSearchInput.setText("");
                        mMain.removeCallbacks(mMarketSearchRunnable);
                    }
                    renderModeTabs(UiChrome.palette(this));
                    if (TAB_MARKETPLACE.equals(key)) {
                        loadMarketplace();
                    } else {
                        renderCurrentTab();
                    }
                }
            });
            mModeTabRow.addView(tv, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        }
    }

    private void reloadActiveTab() {
        reload();
        if (TAB_MARKETPLACE.equals(mActiveTab)) {
            loadMarketplace();
        }
    }

    private void renderCurrentTab() {
        if (TAB_MARKETPLACE.equals(mActiveTab)) {
            renderMarketplace(mLastMarketplace);
        } else {
            renderMachines(mLastMachines);
        }
    }

    private void reload() {
        if (mLoading) return;
        mLoading = true;
        UiChrome.setIconButtonBusy(mRefreshButton, true);
        new Thread(() -> {
            try {
                JSONObject res = HostApiClient.getPlugins(this);
                JSONArray machines = res.optJSONArray("machines");
                mMain.post(() -> {
                    if (isDestroyed()) return;
                    mLoading = false;
                    UiChrome.setIconButtonBusy(mRefreshButton, false);
                    mLastMachines = machines;
                    if (TAB_INSTALLED.equals(mActiveTab)) {
                        renderMachines(machines);
                    }
                });
            } catch (Throwable err) {
                mMain.post(() -> {
                    if (isDestroyed()) return;
                    mLoading = false;
                    UiChrome.setIconButtonBusy(mRefreshButton, false);
                    if (TAB_INSTALLED.equals(mActiveTab)) {
                        renderError(err);
                    }
                });
            }
        }).start();
    }

    private void loadMarketplace() {
        final int reqSeq = ++mMarketReqSeq;
        mMarketLoading = true;
        UiChrome.setIconButtonBusy(mRefreshButton, true);
        final String query = mSearchQuery;
        final String category = mSelectedCategory;
        new Thread(() -> {
            try {
                JSONObject res = HostApiClient.searchPluginMarketplace(this, query, category);
                mMain.post(() -> {
                    if (isDestroyed() || reqSeq != mMarketReqSeq) return;
                    mMarketLoading = false;
                    UiChrome.setIconButtonBusy(mRefreshButton, false);
                    mLastMarketplace = res;
                    if (TAB_MARKETPLACE.equals(mActiveTab)) {
                        renderMarketplace(res);
                    }
                });
            } catch (Throwable err) {
                mMain.post(() -> {
                    if (isDestroyed() || reqSeq != mMarketReqSeq) return;
                    mMarketLoading = false;
                    UiChrome.setIconButtonBusy(mRefreshButton, false);
                    if (TAB_MARKETPLACE.equals(mActiveTab)) {
                        renderError(err);
                    }
                });
            }
        }).start();
    }

    private void renderMachines(JSONArray machines) {
        UiChrome.Palette p = UiChrome.palette(this);
        mContainer.removeAllViews();

        int machineCount = machines != null ? machines.length() : 0;
        int pluginCount = 0;
        int activeCount = 0;
        if (machines != null) {
            for (int i = 0; i < machines.length(); i++) {
                JSONObject m = machines.optJSONObject(i);
                boolean conn = m != null && m.optBoolean("connected", true);
                JSONArray plugs = m != null ? m.optJSONArray("plugins") : null;
                if (plugs == null) continue;
                for (int j = 0; j < plugs.length(); j++) {
                    JSONObject plug = plugs.optJSONObject(j);
                    if (plug == null) continue;
                    pluginCount++;
                    boolean enabled = plug.optBoolean("enabled", true);
                    if (conn && plug.optBoolean("running", enabled)) {
                        activeCount++;
                    }
                }
            }
        }

        addMarketplaceHero(p, machineCount, pluginCount, activeCount);

        if (machineCount == 0 || pluginCount == 0) {
            mStatus.setText(t("当前未发现已接入的桌面插件宿主机", "No desktop plugin hosts connected"));
            addEmptyGuidanceCard(p);
            return;
        }

        mStatus.setText(t(
                "已连接 " + machineCount + " 台桌面设备 · " + activeCount + "/" + pluginCount + " 个插件就绪",
                machineCount + " desktop host(s) · " + activeCount + "/" + pluginCount + " ready"));

        addCategoryFilterStrip(p);

        int renderedCards = 0;
        for (int i = 0; i < machines.length(); i++) {
            JSONObject m = machines.optJSONObject(i);
            if (m == null) continue;
            JSONArray plugins = m.optJSONArray("plugins");
            if (plugins == null || plugins.length() == 0) continue;

            List<JSONObject> filtered = new ArrayList<>();
            for (int j = 0; j < plugins.length(); j++) {
                JSONObject plugin = plugins.optJSONObject(j);
                if (plugin == null) continue;
                String pid = plugin.optString("id", plugin.optString("pluginId", ""));
                if ("cua-driver".equals(pid) || "cua".equals(pid)) continue;
                if (matchesFilter(plugin)) {
                    filtered.add(plugin);
                }
            }
            if (filtered.isEmpty()) continue;

            String machineId = m.optString("machineId", "");
            String label = m.optString("hostname", "");
            if (label.isEmpty()) label = m.optString("label", machineId);
            if (label.isEmpty()) label = t("桌面设备", "Desktop Host");
            String platform = prettyPlatform(m.optString("platform", ""));
            boolean connected = m.optBoolean("connected", true);

            addHostHeader(p, label, platform, connected, filtered.size());
            for (JSONObject plugin : filtered) {
                addPluginCard(p, machineId, plugin, connected);
                renderedCards++;
            }
        }

        if (renderedCards == 0) {
            addNoFilterMatchesCard(p);
        }
    }

    private boolean matchesFilter(JSONObject plugin) {
        if (!FILTER_ALL.equals(mSelectedCategory) && !resolveCategoryKey(plugin).equals(mSelectedCategory)) {
            return false;
        }
        if (!mSearchQuery.isEmpty()) {
            String q = mSearchQuery.toLowerCase(Locale.US);
            String id = plugin.optString("id", plugin.optString("pluginId", "")).toLowerCase(Locale.US);
            String name = plugin.optString("name", plugin.optString("title", "")).toLowerCase(Locale.US);
            String desc = plugin.optString("description", "").toLowerCase(Locale.US);
            return id.contains(q) || name.contains(q) || desc.contains(q);
        }
        return true;
    }

    private String resolveCategoryKey(JSONObject plugin) {
        String cat = plugin.optString("category", "").trim().toLowerCase(Locale.US);
        if (FILTER_DEV.equals(cat) || "coding".equals(cat)) return FILTER_DEV;
        if (FILTER_AUTO.equals(cat) || "gui".equals(cat)) return FILTER_AUTO;
        if (FILTER_PROD.equals(cat)) return FILTER_PROD;
        if (FILTER_UTIL.equals(cat)) return FILTER_UTIL;
        String id = plugin.optString("id", plugin.optString("pluginId", "")).toLowerCase(Locale.US);
        if (id.contains("cua") || id.contains("native-computer")) return FILTER_AUTO;
        if (id.contains("note")) return FILTER_PROD;
        if (id.contains("hello")) return FILTER_UTIL;
        return FILTER_DEV;
    }

    private String resolveFirstConnectedMachineId() {
        if (mLastMachines == null) return "";
        for (int i = 0; i < mLastMachines.length(); i++) {
            JSONObject m = mLastMachines.optJSONObject(i);
            if (m != null && m.optBoolean("connected", true)) {
                String id = m.optString("machineId", "");
                if (!id.isEmpty()) return id;
            }
        }
        if (mLastMachines.length() > 0 && mLastMachines.optJSONObject(0) != null) {
            return mLastMachines.optJSONObject(0).optString("machineId", "");
        }
        return "";
    }

    private void renderMarketplace(JSONObject data) {
        UiChrome.Palette p = UiChrome.palette(this);
        mContainer.removeAllViews();

        JSONArray items = data != null ? data.optJSONArray("items") : null;
        int itemCount = items != null ? items.length() : 0;
        int installedCount = 0;
        if (items != null) {
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it != null && it.optBoolean("installed", false)) installedCount++;
            }
        }
        addMarketplaceHero(p, mLastMachines != null ? mLastMachines.length() : 0, itemCount, installedCount);

        LinearLayout mktActionRow = new LinearLayout(this);
        mktActionRow.setOrientation(LinearLayout.HORIZONTAL);
        mktActionRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams marLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        marLp.bottomMargin = UiChrome.dp(this, 8);
        TextView regCount = new TextView(this);
        int regLen = data != null && data.optJSONArray("registries") != null ? data.optJSONArray("registries").length() : 1;
        regCount.setText(t("开放插件市场 · " + regLen + " 个插件源", "Open Marketplace · " + regLen + " registry source(s)"));
        regCount.setTextColor(p.textSecondary);
        regCount.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        mktActionRow.addView(regCount, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView addRegBtn = UiChrome.makePillButton(this, t("+ 第三方源", "+ Add Registry"), false, p, v -> promptAddRegistry());
        addRegBtn.setContentDescription("add_registry_button");
        addRegBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        addRegBtn.setPadding(UiChrome.dp(this, 11), UiChrome.dp(this, 5), UiChrome.dp(this, 11), UiChrome.dp(this, 5));
        mktActionRow.addView(addRegBtn);
        mContainer.addView(mktActionRow, marLp);

        addCategoryFilterStrip(p);

        if (data == null) {
            mStatus.setText(t("正在加载开放插件市场…", "Loading open marketplace…"));
            LinearLayout loadingCard = makeStyledCard(p, 16);
            TextView tv = new TextView(this);
            tv.setText(t("正在从 Host 获取官方与第三方插件目录…", "Fetching official & third-party plugin catalog from Host…"));
            tv.setTextColor(p.textSecondary);
            loadingCard.addView(tv);
            mContainer.addView(loadingCard);
            return;
        }

        mStatus.setText(t("找到 " + itemCount + " 个可扩展插件", "Found " + itemCount + " plugin(s) in marketplace"));
        if (itemCount == 0) {
            addNoFilterMatchesCard(p);
            return;
        }

        boolean chinese = Localize.isChinese(this);
        String defaultMachineId = resolveFirstConnectedMachineId();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            addMarketplaceCard(p, item, defaultMachineId, chinese);
        }
    }

    private void addMarketplaceCard(UiChrome.Palette p, JSONObject item, String defaultMachineId, boolean chinese) {
        String pluginId = item.optString("id", "");
        JSONObject nameObj = item.optJSONObject("name");
        String displayName = nameObj != null
                ? nameObj.optString(chinese ? "zh" : "en", nameObj.optString("en", pluginId))
                : item.optString("name", pluginId);
        JSONObject descObj = item.optJSONObject("description");
        String desc = descObj != null
                ? descObj.optString(chinese ? "zh" : "en", descObj.optString("en", ""))
                : item.optString("description", "");
        String version = item.optString("version", "1.0.0");
        String author = item.optString("author", "Community");
        String iconKey = item.optString("icon", "puzzle");
        String registryUrl = item.optString("registryUrl", "");
        boolean builtin = item.optBoolean("builtin", false);
        boolean installed = item.optBoolean("installed", false);
        boolean experimental = item.optBoolean("experimental", false);

        LinearLayout card = makeStyledCard(p, 16);
        card.setContentDescription("marketplace_card_" + pluginId);

        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);

        View iconBox = makePluginIconBox(p, pluginId, iconKey, "", 44);
        LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(UiChrome.dp(this, 44), UiChrome.dp(this, 44));
        ilp.rightMargin = UiChrome.dp(this, 12);
        top.addView(iconBox, ilp);

        LinearLayout meta = new LinearLayout(this);
        meta.setOrientation(LinearLayout.VERTICAL);
        LinearLayout titleLine = new LinearLayout(this);
        titleLine.setOrientation(LinearLayout.HORIZONTAL);
        titleLine.setGravity(Gravity.CENTER_VERTICAL);

        TextView nameTv = new TextView(this);
        nameTv.setText(displayName);
        nameTv.setTextColor(p.textPrimary);
        nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        nameTv.setTypeface(Typeface.DEFAULT_BOLD);
        nameTv.setSingleLine(true);
        nameTv.setEllipsize(TextUtils.TruncateAt.END);
        titleLine.addView(nameTv, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        if (experimental) {
            titleLine.addView(makeBadge(t("实验", "Exp"), p.warning,
                    p.dark ? 0x26FBBF24 : 0x1AD97706, p.dark ? 0x66FBBF24 : 0x44D97706));
        }
        meta.addView(titleLine);

        TextView subTv = new TextView(this);
        subTv.setText("v" + version + " · " + (builtin ? t("官方内置", "Built-in") : author));
        subTv.setTextColor(p.textMuted);
        subTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        subTv.setPadding(0, UiChrome.dp(this, 2), 0, 0);
        meta.addView(subTv);
        top.addView(meta, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView actionBtn;
        boolean busy = pluginId.equals(mBusyPluginAction);
        if (builtin) {
            actionBtn = UiChrome.makePillButton(this, t("已内置", "Built-in"), false, p, v -> {});
            actionBtn.setEnabled(false);
        } else if (installed) {
            actionBtn = UiChrome.makePillButton(this, busy ? t("卸载中…", "Removing…") : t("卸载", "Uninstall"), false, p, v -> {
                if (busy) return;
                runInstallOrUninstall(defaultMachineId, pluginId, registryUrl, false);
            });
            actionBtn.setContentDescription("marketplace_uninstall_" + pluginId);
        } else {
            actionBtn = UiChrome.makePillButton(this, busy ? t("安装中…", "Installing…") : t("安装", "Install"), true, p, v -> {
                if (busy) return;
                runInstallOrUninstall(defaultMachineId, pluginId, registryUrl, true);
            });
            actionBtn.setContentDescription("marketplace_install_" + pluginId);
        }
        actionBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        actionBtn.setPadding(UiChrome.dp(this, 13), UiChrome.dp(this, 6), UiChrome.dp(this, 13), UiChrome.dp(this, 6));
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        blp.leftMargin = UiChrome.dp(this, 8);
        top.addView(actionBtn, blp);
        card.addView(top);

        if (!desc.isEmpty()) {
            TextView descTv = new TextView(this);
            descTv.setText(desc);
            descTv.setTextColor(p.textSecondary);
            descTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.8f);
            descTv.setLineSpacing(0f, 1.25f);
            descTv.setPadding(0, UiChrome.dp(this, 8), 0, 0);
            card.addView(descTv);
        }

        mContainer.addView(card);
    }

    private void runInstallOrUninstall(String machineId, String pluginId, String registryUrl, boolean install) {
        if (machineId == null || machineId.isEmpty()) {
            Toast.makeText(this, t("请先在线连接一台桌面宿主机后再安装/卸载插件。", "Connect a desktop host first."), Toast.LENGTH_SHORT).show();
            return;
        }
        mBusyPluginAction = pluginId;
        renderCurrentTab();
        new Thread(() -> {
            try {
                if (install) {
                    HostApiClient.installMarketplacePlugin(this, machineId, pluginId, registryUrl);
                } else {
                    HostApiClient.uninstallMarketplacePlugin(this, machineId, pluginId);
                }
                JSONObject updatedMachines = HostApiClient.getPlugins(this);
                JSONObject updatedMarket = HostApiClient.searchPluginMarketplace(this, mSearchQuery, mSelectedCategory);
                mMain.post(() -> {
                    if (isDestroyed()) return;
                    mBusyPluginAction = "";
                    mLastMachines = updatedMachines.optJSONArray("machines");
                    mLastMarketplace = updatedMarket;
                    Toast.makeText(this, install ? t("插件已安装并启用", "Plugin installed") : t("插件已卸载", "Plugin uninstalled"), Toast.LENGTH_SHORT).show();
                    renderCurrentTab();
                });
            } catch (Throwable err) {
                mMain.post(() -> {
                    if (isDestroyed()) return;
                    mBusyPluginAction = "";
                    renderCurrentTab();
                    String msg = err.getMessage() != null ? err.getMessage() : "Error";
                    Toast.makeText(this, (install ? t("安装失败：", "Install failed: ") : t("卸载失败：", "Uninstall failed: ")) + msg, Toast.LENGTH_LONG).show();
                });
            }
        }).start();
    }

    private void promptAddRegistry() {
        EditText input = new EditText(this);
        input.setHint("https://example.com/rokbot-plugins.json");
        input.setSingleLine(true);
        new AlertDialog.Builder(this)
                .setTitle(t("添加第三方插件市场源", "Add Third-Party Plugin Registry"))
                .setMessage(t("输入兼容 RokBot 注册表格式的 HTTPS JSON 地址。", "Enter an HTTPS JSON URL conforming to RokBot's marketplace schema."))
                .setView(input)
                .setNegativeButton(t("取消", "Cancel"), null)
                .setPositiveButton(t("添加", "Add"), (d, w) -> {
                    String url = input.getText() != null ? input.getText().toString().trim() : "";
                    if (url.isEmpty()) return;
                    new Thread(() -> {
                        try {
                            HostApiClient.addPluginRegistry(this, url, "");
                            mMain.post(() -> {
                                Toast.makeText(this, t("已添加插件源", "Registry added"), Toast.LENGTH_SHORT).show();
                                loadMarketplace();
                            });
                        } catch (Throwable err) {
                            mMain.post(() -> Toast.makeText(this, String.valueOf(err.getMessage()), Toast.LENGTH_LONG).show());
                        }
                    }).start();
                })
                .show();
    }

    private void renderError(Throwable err) {
        UiChrome.Palette p = UiChrome.palette(this);
        mContainer.removeAllViews();
        addMarketplaceHero(p, 0, 0, 0);
        String msg = err != null && err.getMessage() != null ? err.getMessage() : "Unknown error";
        mStatus.setText(t("读取插件失败：", "Failed to load plugins: ") + msg);
        Toast.makeText(this, mStatus.getText(), Toast.LENGTH_SHORT).show();

        LinearLayout card = makeStyledCard(p, 16);
        card.setContentDescription("plugins_error_card");

        TextView desc = new TextView(this);
        desc.setText(t(
                "请确认已连接的 Host 已升级到支持插件路由的版本（v2026.12.07+），或点击下方按钮重试。",
                "Ensure your Host supports plugin routes (v2026.12.07+), then tap Retry."));
        desc.setTextColor(p.textSecondary);
        desc.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        desc.setLineSpacing(0f, 1.25f);
        card.addView(desc);

        TextView retryBtn = UiChrome.makePillButton(this, t("重试", "Retry"), true, p, v -> reload());
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rlp.topMargin = UiChrome.dp(this, 14);
        card.addView(retryBtn, rlp);

        mContainer.addView(card);
    }

    private void addMarketplaceHero(UiChrome.Palette p, int machineCount, int pluginCount, int activeCount) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(UiChrome.dp(this, 16), UiChrome.dp(this, 15), UiChrome.dp(this, 16), UiChrome.dp(this, 15));
        int heroFill = p.dark ? 0xFF1B1D26 : 0xFFF4F6FB;
        int heroStroke = p.dark ? 0xFF2D3244 : 0xFFE2E8F0;
        card.setBackground(UiChrome.roundRect(heroFill, UiChrome.dp(this, 20), heroStroke, Math.max(1, UiChrome.dp(this, 1))));
        card.setContentDescription("plugins_experimental_notice");
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = UiChrome.dp(this, 12);
        card.setLayoutParams(lp);

        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);

        View heroIcon = makePluginIconBox(p, "marketplace", "marketplace", "", 44);
        LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(
                UiChrome.dp(this, 44), UiChrome.dp(this, 44));
        ilp.rightMargin = UiChrome.dp(this, 12);
        top.addView(heroIcon, ilp);

        LinearLayout copy = new LinearLayout(this);
        copy.setOrientation(LinearLayout.VERTICAL);

        LinearLayout titleRow = new LinearLayout(this);
        titleRow.setOrientation(LinearLayout.HORIZONTAL);
        titleRow.setGravity(Gravity.CENTER_VERTICAL);

        TextView title = new TextView(this);
        title.setText(t("插件市场", "Plugin Marketplace"));
        title.setTextColor(p.textPrimary);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16.5f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        titleRow.addView(title);

        TextView expPill = makeBadge(t("实验性质", "Experimental"), p.warning,
                p.dark ? 0x26FBBF24 : 0x1AD97706, p.dark ? 0x66FBBF24 : 0x44D97706);
        LinearLayout.LayoutParams elp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        elp.leftMargin = UiChrome.dp(this, 8);
        titleRow.addView(expPill, elp);
        copy.addView(titleRow);

        TextView sub = new TextView(this);
        sub.setText(t(
                "连接你的桌面插件宿主机，远程调度编码工作台与 GUI 自动化能力",
                "Connect desktop plugin hosts for Coding Workbench and GUI automation"));
        sub.setTextColor(p.textSecondary);
        sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        sub.setLineSpacing(0f, 1.25f);
        sub.setPadding(0, UiChrome.dp(this, 4), 0, 0);
        copy.addView(sub);

        top.addView(copy, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        card.addView(top);

        LinearLayout metrics = new LinearLayout(this);
        metrics.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams mlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        mlp.topMargin = UiChrome.dp(this, 12);
        metrics.addView(makeMetricChip(p, t("在线宿主机", "Online Hosts"), String.valueOf(machineCount)),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        View gap = new View(this);
        metrics.addView(gap, new LinearLayout.LayoutParams(UiChrome.dp(this, 8), 1));
        metrics.addView(makeMetricChip(p, t("可用插件", "Active Plugins"), activeCount + " / " + pluginCount),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        card.addView(metrics, mlp);

        mContainer.addView(card);
    }

    private LinearLayout makeMetricChip(UiChrome.Palette p, String label, String value) {
        LinearLayout chip = new LinearLayout(this);
        chip.setOrientation(LinearLayout.VERTICAL);
        chip.setPadding(UiChrome.dp(this, 12), UiChrome.dp(this, 8), UiChrome.dp(this, 12), UiChrome.dp(this, 8));
        chip.setBackground(UiChrome.roundRect(p.bgCard, UiChrome.dp(this, 12), p.border, Math.max(1, UiChrome.dp(this, 0.8f))));

        TextView lbl = new TextView(this);
        lbl.setText(label);
        lbl.setTextColor(p.textMuted);
        lbl.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        chip.addView(lbl);

        TextView val = new TextView(this);
        val.setText(value);
        val.setTextColor(p.textPrimary);
        val.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        val.setTypeface(Typeface.DEFAULT_BOLD);
        val.setPadding(0, UiChrome.dp(this, 2), 0, 0);
        chip.addView(val);
        return chip;
    }

    private void addCategoryFilterStrip(UiChrome.Palette p) {
        HorizontalScrollView hsv = new HorizontalScrollView(this);
        hsv.setHorizontalScrollBarEnabled(false);
        LinearLayout.LayoutParams hlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        hlp.bottomMargin = UiChrome.dp(this, 10);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        String[][] filters = {
                { FILTER_ALL, t("全部", "All") },
                { FILTER_DEV, t("编码开发", "Coding") },
                { FILTER_AUTO, t("自动化", "Automation") },
                { FILTER_PROD, t("效率", "Productivity") },
                { FILTER_UTIL, t("工具", "Utilities") },
        };
        for (int i = 0; i < filters.length; i++) {
            final String key = filters[i][0];
            String text = filters[i][1];
            boolean selected = key.equals(mSelectedCategory);
            TextView pill = new TextView(this);
            pill.setText(text);
            pill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            pill.setTypeface(selected ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
            pill.setTextColor(selected ? p.accentText : p.textSecondary);
            pill.setPadding(UiChrome.dp(this, 14), UiChrome.dp(this, 6), UiChrome.dp(this, 14), UiChrome.dp(this, 6));
            pill.setBackground(UiChrome.roundRect(
                    selected ? p.accent : p.bgCard,
                    UiChrome.dp(this, 999),
                    selected ? 0 : p.border,
                    selected ? 0 : Math.max(1, UiChrome.dp(this, 0.8f))));
            pill.setContentDescription("plugin_filter_" + key);
            pill.setOnClickListener(v -> {
                if (!key.equals(mSelectedCategory)) {
                    mSelectedCategory = key;
                    if (TAB_MARKETPLACE.equals(mActiveTab)) {
                        loadMarketplace();
                    } else {
                        renderMachines(mLastMachines);
                    }
                }
            });
            LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            if (i > 0) plp.leftMargin = UiChrome.dp(this, 8);
            row.addView(pill, plp);
        }
        hsv.addView(row);
        mContainer.addView(hsv, hlp);
    }

    private void addHostHeader(UiChrome.Palette p, String label, String platform, boolean connected, int count) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = UiChrome.dp(this, 6);
        lp.bottomMargin = UiChrome.dp(this, 8);
        row.setLayoutParams(lp);

        View dot = new View(this);
        dot.setBackground(UiChrome.roundRect(connected ? p.success : p.textMuted, UiChrome.dp(this, 999), 0, 0));
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(UiChrome.dp(this, 7), UiChrome.dp(this, 7));
        dlp.rightMargin = UiChrome.dp(this, 7);
        row.addView(dot, dlp);

        TextView title = new TextView(this);
        title.setText(label + (platform.isEmpty() ? "" : " · " + platform)
                + (connected ? "" : t("（离线）", " (Offline)")));
        title.setTextColor(p.textSecondary);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        row.addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView countTv = new TextView(this);
        countTv.setText(t(count + " 项", count + " item(s)"));
        countTv.setTextColor(p.textMuted);
        countTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        row.addView(countTv);

        mContainer.addView(row);
    }

    private void addNoFilterMatchesCard(UiChrome.Palette p) {
        LinearLayout card = makeStyledCard(p, 16);
        TextView msg = new TextView(this);
        msg.setText(t("该分类下暂无插件，可切换「全部插件」查看。", "No plugins in this category."));
        msg.setTextColor(p.textSecondary);
        msg.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        card.addView(msg);
        mContainer.addView(card);
    }

    private void addEmptyGuidanceCard(UiChrome.Palette p) {
        LinearLayout card = makeStyledCard(p, 16);
        card.setContentDescription("plugins_empty_card");

        TextView title = new TextView(this);
        title.setText(t("如何启用桌面插件与编码工作台", "How to Enable Plugins & Workbench"));
        title.setTextColor(p.textPrimary);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(title);

        TextView steps = new TextView(this);
        steps.setText(t(
                "1. 在 Mac / Windows / Linux 上启动 RokBot 桌面端并配对至同一 Host。\n"
                        + "2. 在桌面端「设置 › 插件管理」启用所需插件并完成权限授权。\n"
                        + "3. 连接后即可在此查看插件图标、引擎状态或打开编码工作台。",
                "1. Launch RokBot Desktop on Mac / Windows / Linux and pair to this Host.\n"
                        + "2. Enable extensions in Desktop Settings → Manage plugins.\n"
                        + "3. Return here to monitor plugin status or open Coding Workbench."));
        steps.setTextColor(p.textSecondary);
        steps.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        steps.setLineSpacing(0f, 1.3f);
        steps.setPadding(0, UiChrome.dp(this, 6), 0, 0);
        card.addView(steps);

        TextView openWbBtn = UiChrome.makePillButton(
                this, t("打开编码工作台", "Open Coding Workbench"), true, p, v -> openWorkbench(""));
        openWbBtn.setContentDescription("open_coding_workbench_button");
        LinearLayout.LayoutParams wlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        wlp.topMargin = UiChrome.dp(this, 14);
        card.addView(openWbBtn, wlp);

        TextView computersBtn = UiChrome.makePillButton(
                this, t("查看 Bot 电脑", "View Bot Computers"), false, p, v -> {
                    startActivity(new Intent(this, ComputersActivity.class));
                });
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        clp.topMargin = UiChrome.dp(this, 8);
        card.addView(computersBtn, clp);

        mContainer.addView(card);
    }

    private LinearLayout makeStyledCard(UiChrome.Palette p, int padDp) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(UiChrome.dp(this, padDp), UiChrome.dp(this, padDp - 1),
                UiChrome.dp(this, padDp), UiChrome.dp(this, padDp - 1));
        card.setBackground(UiChrome.roundRect(p.bgCard, UiChrome.dp(this, 18), p.border, Math.max(1, UiChrome.dp(this, 0.9f))));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = UiChrome.dp(this, 10);
        card.setLayoutParams(lp);
        return card;
    }

    private void addPluginCard(UiChrome.Palette p, String machineId, JSONObject plugin, boolean machineConnected) {
        boolean chinese = Localize.isChinese(this);
        String pluginId = plugin.optString("id", plugin.optString("pluginId", ""));
        String rawName = plugin.optString("name", plugin.optString("title", ""));
        String displayName = PluginModel.displayName(pluginId, rawName, chinese);
        String version = plugin.optString("version", "");
        String desc = localizedPluginDescription(pluginId, plugin.optString("description", ""), chinese);
        String iconKey = plugin.optString("icon", "");
        String iconDataUrl = plugin.optString("iconDataUrl", "");
        boolean enabled = plugin.optBoolean("enabled", true);
        boolean running = machineConnected && plugin.optBoolean("running", enabled);
        boolean experimental = plugin.optBoolean("experimental",
                PluginModel.CODING_AGENTS_ID.equalsIgnoreCase(pluginId)
                        || PluginModel.CUA_ID.equalsIgnoreCase(pluginId)
                        || "cua-driver".equalsIgnoreCase(pluginId));

        LinearLayout card = makeStyledCard(p, 16);
        card.setContentDescription("plugin_card_" + pluginId);

        LinearLayout headerRow = new LinearLayout(this);
        headerRow.setOrientation(LinearLayout.HORIZONTAL);
        headerRow.setGravity(Gravity.TOP);

        View iconBox = makePluginIconBox(p, pluginId, iconKey, iconDataUrl, 46);
        LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(
                UiChrome.dp(this, 46), UiChrome.dp(this, 46));
        ilp.rightMargin = UiChrome.dp(this, 12);
        headerRow.addView(iconBox, ilp);

        LinearLayout metaCol = new LinearLayout(this);
        metaCol.setOrientation(LinearLayout.VERTICAL);

        LinearLayout titleLine = new LinearLayout(this);
        titleLine.setOrientation(LinearLayout.HORIZONTAL);
        titleLine.setGravity(Gravity.CENTER_VERTICAL);

        TextView nameTv = new TextView(this);
        nameTv.setText(displayName);
        nameTv.setTextColor(p.textPrimary);
        nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
        nameTv.setTypeface(Typeface.DEFAULT_BOLD);
        nameTv.setSingleLine(true);
        titleLine.addView(nameTv, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        String stateText = running
                ? t("● 运行中", "● Running")
                : (enabled ? t("未连接", "Offline") : t("已停用", "Disabled"));
        int stateColor = running ? p.success : p.textMuted;
        int stateBg = running ? (p.dark ? 0x244ADE80 : 0x1A16A34A) : p.bgSurface2;
        int stateStroke = running ? (p.dark ? 0x554ADE80 : 0x4416A34A) : p.border;
        titleLine.addView(makeBadge(stateText, stateColor, stateBg, stateStroke));
        metaCol.addView(titleLine);

        LinearLayout subLine = new LinearLayout(this);
        subLine.setOrientation(LinearLayout.HORIZONTAL);
        subLine.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        slp.topMargin = UiChrome.dp(this, 4);

        String catLabel = FILTER_AUTO.equals(resolveCategoryKey(plugin))
                ? t("桌面自动化", "Automation")
                : t("编码开发", "Coding");
        TextView subMeta = new TextView(this);
        subMeta.setText(catLabel + (version.isEmpty() ? "" : " · v" + version));
        subMeta.setTextColor(p.textMuted);
        subMeta.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        subLine.addView(subMeta);

        if (experimental) {
            TextView expPill = makeBadge(t("实验性质", "Exp."), p.warning,
                    p.dark ? 0x26FBBF24 : 0x1AD97706, p.dark ? 0x66FBBF24 : 0x44D97706);
            LinearLayout.LayoutParams elp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            elp.leftMargin = UiChrome.dp(this, 6);
            subLine.addView(expPill, elp);
        }
        metaCol.addView(subLine, slp);

        headerRow.addView(metaCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        card.addView(headerRow);

        if (!desc.isEmpty()) {
            TextView descTv = new TextView(this);
            descTv.setText(desc);
            descTv.setTextColor(p.textSecondary);
            descTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            descTv.setLineSpacing(0f, 1.25f);
            descTv.setPadding(0, UiChrome.dp(this, 10), 0, 0);
            card.addView(descTv);
        }

        List<EngineItem> engines = extractEngines(plugin);
        if (!engines.isEmpty()) {
            LinearLayout chipsRow = new LinearLayout(this);
            chipsRow.setOrientation(LinearLayout.HORIZONTAL);
            LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            clp.topMargin = UiChrome.dp(this, 10);
            for (int i = 0; i < engines.size(); i++) {
                EngineItem item = engines.get(i);
                TextView chip = makeEngineChip(p, item.label, item.available);
                LinearLayout.LayoutParams itemLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                if (i > 0) itemLp.leftMargin = UiChrome.dp(this, 6);
                chipsRow.addView(chip, itemLp);
            }
            card.addView(chipsRow, clp);
        }

        boolean hasUi = PluginModel.CODING_AGENTS_ID.equalsIgnoreCase(pluginId)
                || plugin.optBoolean("hasUi", false)
                || plugin.optJSONObject("ui") != null;
        boolean removable = plugin.optBoolean("removable", false) || plugin.optBoolean("thirdParty", false);
        if (hasUi) {
            String btnLabel = PluginModel.CODING_AGENTS_ID.equalsIgnoreCase(pluginId)
                    ? t("打开编码工作台", "Open Coding Workbench")
                    : t("打开插件界面", "Open Plugin UI");
            TextView openBtn = UiChrome.makePillButton(
                    this,
                    btnLabel,
                    true,
                    p,
                    v -> openPluginUi(pluginId, machineId, displayName));
            if (PluginModel.CODING_AGENTS_ID.equalsIgnoreCase(pluginId)) {
                openBtn.setContentDescription("open_coding_workbench_button");
            }
            LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            blp.topMargin = UiChrome.dp(this, 12);
            card.addView(openBtn, blp);
        }
        if (removable) {
            TextView rmBtn = UiChrome.makePillButton(
                    this, t("卸载插件", "Uninstall"), false, p,
                    v -> runInstallOrUninstall(machineId, pluginId, "", false));
            LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            rlp.topMargin = UiChrome.dp(this, 8);
            card.addView(rmBtn, rlp);
        }
        if (!hasUi) {
            TextView foot = new TextView(this);
            foot.setText(running
                    ? t("桌面宿主机就绪 · 对话时可由 Bot 自动调用", "Desktop host ready · available to Bots")
                    : t("桌面端启用后即可在对话中自动调度", "Enable on Desktop host to allow Bot calls"));
            foot.setTextColor(p.textMuted);
            foot.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            foot.setPadding(0, UiChrome.dp(this, 10), 0, 0);
            card.addView(foot);
        }

        mContainer.addView(card);
    }

    private View makePluginIconBox(UiChrome.Palette p, String pluginId, String iconKey, String iconDataUrl, int sizeDp) {
        String preset = resolveIconPreset(pluginId, iconKey);
        int bgColor;
        int strokeColor;
        int fgColor;
        if ("terminal".equals(preset)) {
            bgColor = p.dark ? 0x246366F1 : 0x164F46E5;
            strokeColor = p.dark ? 0x556366F1 : 0x334F46E5;
            fgColor = p.dark ? 0xFFA5B4FC : 0xFF4338CA;
        } else if ("desktop".equals(preset) || "monitor".equals(preset)) {
            bgColor = p.dark ? 0x2410B981 : 0x16059669;
            strokeColor = p.dark ? 0x5510B981 : 0x33059669;
            fgColor = p.dark ? 0xFF6EE7B7 : 0xFF047857;
        } else if ("code".equals(preset)) {
            bgColor = p.dark ? 0x248B5CF6 : 0x167C3AED;
            strokeColor = p.dark ? 0x558B5CF6 : 0x337C3AED;
            fgColor = p.dark ? 0xFFC4B5FD : 0xFF6D28D9;
        } else {
            bgColor = p.dark ? 0x243B82F6 : 0x142563EB;
            strokeColor = p.dark ? 0x553B82F6 : 0x332563EB;
            fgColor = p.dark ? 0xFF93C5FD : 0xFF1D4ED8;
        }

        Bitmap customBmp = decodeIconDataUrl(iconDataUrl);
        if (customBmp != null) {
            ImageView iv = new ImageView(this);
            iv.setScaleType(ImageView.ScaleType.CENTER_CROP);
            iv.setImageBitmap(customBmp);
            iv.setBackground(UiChrome.roundRect(bgColor, UiChrome.dp(this, 13), strokeColor, Math.max(1, UiChrome.dp(this, 0.9f))));
            iv.setClipToOutline(true);
            iv.setContentDescription("plugin_icon_" + pluginId);
            return iv;
        }

        PluginIconView icon = new PluginIconView(this, preset, fgColor, bgColor, strokeColor, UiChrome.dp(this, 13));
        icon.setContentDescription("plugin_icon_" + pluginId);
        return icon;
    }

    static String resolveIconPreset(String pluginId, String iconKey) {
        String key = iconKey == null ? "" : iconKey.trim().toLowerCase(Locale.US);
        if ("terminal".equals(key) || "desktop".equals(key) || "monitor".equals(key)
                || "code".equals(key) || "marketplace".equals(key) || "puzzle".equals(key)) {
            return key;
        }
        String id = pluginId == null ? "" : pluginId.trim().toLowerCase(Locale.US);
        if ("coding-agents".equals(id)) return "terminal";
        if ("cua".equals(id) || "cua-driver".equals(id)) return "desktop";
        if ("native-computer".equals(id)) return "monitor";
        if ("codex-legacy".equals(id)) return "code";
        if ("marketplace".equals(id)) return "marketplace";
        return "puzzle";
    }

    private static Bitmap decodeIconDataUrl(String dataUrl) {
        if (dataUrl == null || dataUrl.isEmpty()) return null;
        String trimmed = dataUrl.trim();
        int comma = trimmed.indexOf(',');
        if (comma <= 0) return null;
        String header = trimmed.substring(0, comma).toLowerCase(Locale.US);
        if (!header.startsWith("data:image/") || !header.endsWith(";base64")) return null;
        if (header.contains("svg")) return null;
        try {
            byte[] raw = Base64.decode(trimmed.substring(comma + 1), Base64.DEFAULT);
            if (raw == null || raw.length == 0 || raw.length > MAX_ICON_BYTES) return null;
            return BitmapFactory.decodeByteArray(raw, 0, raw.length);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private String localizedPluginDescription(String pluginId, String rawDesc, boolean chinese) {
        if (!chinese) return rawDesc;
        if (PluginModel.CODING_AGENTS_ID.equalsIgnoreCase(pluginId)) {
            return "调度本机 Antigravity、Claude Code 与 Codex，支持 Git Worktree 隔离、行级 Diff 审查与终端控制。";
        }
        if (PluginModel.CUA_ID.equalsIgnoreCase(pluginId) || "cua-driver".equalsIgnoreCase(pluginId)) {
            return "跨平台桌面视觉识别与键鼠自动化驱动，助力远程操作桌面软件。";
        }
        if ("native-computer".equalsIgnoreCase(pluginId)) {
            return "内置 macOS 原生屏幕与输入辅助控制驱动。";
        }
        if ("codex-legacy".equalsIgnoreCase(pluginId)) {
            return "保留旧版 Codex 桥接工具以兼容历史自动化工作流。";
        }
        return rawDesc;
    }

    private String prettyPlatform(String raw) {
        if ("darwin".equalsIgnoreCase(raw)) return "macOS";
        if ("win32".equalsIgnoreCase(raw)) return "Windows";
        if ("linux".equalsIgnoreCase(raw)) return "Linux";
        return raw;
    }

    private static final class EngineItem {
        final String label;
        final boolean available;
        EngineItem(String label, boolean available) {
            this.label = label;
            this.available = available;
        }
    }

    private List<EngineItem> extractEngines(JSONObject plugin) {
        List<EngineItem> out = new ArrayList<>();
        JSONObject status = plugin.optJSONObject("status");
        Object rawEngines = plugin.opt("engines");
        if (rawEngines == null && status != null) {
            rawEngines = status.opt("engines");
        }
        if (rawEngines instanceof JSONObject) {
            JSONObject obj = (JSONObject) rawEngines;
            Iterator<String> keys = obj.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                JSONObject item = obj.optJSONObject(k);
                boolean avail = item != null && (item.optBoolean("available", false)
                        || item.optBoolean("installed", false)
                        || item.optBoolean("detected", false));
                out.add(new EngineItem(prettyEngineName(k), avail));
            }
        } else if (rawEngines instanceof JSONArray) {
            JSONArray arr = (JSONArray) rawEngines;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject item = arr.optJSONObject(i);
                if (item == null) continue;
                boolean avail = item.optBoolean("available", false)
                        || item.optBoolean("installed", false)
                        || item.optBoolean("detected", false);
                String id = item.optString("id", item.optString("engine", ""));
                if (!id.isEmpty()) {
                    out.add(new EngineItem(prettyEngineName(id), avail));
                }
            }
        }
        return out;
    }

    private TextView makeEngineChip(UiChrome.Palette p, String label, boolean avail) {
        TextView chip = new TextView(this);
        chip.setText((avail ? "● " : "○ ") + label);
        chip.setTextColor(avail ? p.textPrimary : p.textMuted);
        chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        chip.setTypeface(avail ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        chip.setPadding(UiChrome.dp(this, 9), UiChrome.dp(this, 4), UiChrome.dp(this, 9), UiChrome.dp(this, 4));
        chip.setBackground(UiChrome.roundRect(p.bgSurface2, UiChrome.dp(this, 999), p.border, Math.max(1, UiChrome.dp(this, 0.7f))));
        return chip;
    }

    private static String prettyEngineName(String id) {
        if ("antigravity".equalsIgnoreCase(id)) return "Antigravity";
        if ("claude".equalsIgnoreCase(id)) return "Claude Code";
        if ("codex".equalsIgnoreCase(id)) return "Codex";
        return id;
    }

    private TextView makeBadge(String text, int fg, int bg, int stroke) {
        TextView badge = new TextView(this);
        badge.setText(text);
        badge.setTextColor(fg);
        badge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        badge.setTypeface(Typeface.DEFAULT_BOLD);
        badge.setPadding(UiChrome.dp(this, 8), UiChrome.dp(this, 2.5f), UiChrome.dp(this, 8), UiChrome.dp(this, 2.5f));
        badge.setBackground(UiChrome.roundRect(bg, UiChrome.dp(this, 999), stroke, Math.max(1, UiChrome.dp(this, 0.8f))));
        return badge;
    }

    private void openWorkbench(String machineId) {
        openPluginUi(PluginModel.CODING_AGENTS_ID, machineId, null);
    }

    private void openPluginUi(String pluginId, String machineId, String title) {
        Intent i = new Intent(this, PluginWorkbenchActivity.class);
        i.putExtra(PluginWorkbenchActivity.EXTRA_PLUGIN_ID, pluginId);
        if (machineId != null && !machineId.isEmpty()) {
            i.putExtra(PluginWorkbenchActivity.EXTRA_MACHINE_ID, machineId);
        }
        if (title != null && !title.isEmpty()) {
            i.putExtra(PluginWorkbenchActivity.EXTRA_TITLE, title);
        }
        startActivity(i);
    }

    /** Crisp custom Canvas vector icon tile matching Desktop Marketplace icon presets. */
    private static final class PluginIconView extends View {
        private final String mPreset;
        private final Paint mBg = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mBorder = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint mStroke = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final float mCorner;

        PluginIconView(Context ctx, String preset, int fgColor, int bgColor, int strokeColor, float cornerPx) {
            super(ctx);
            mPreset = preset;
            mCorner = cornerPx;
            mBg.setColor(bgColor);
            mBg.setStyle(Paint.Style.FILL);
            mBorder.setColor(strokeColor);
            mBorder.setStyle(Paint.Style.STROKE);
            mBorder.setStrokeWidth(Math.max(1f, UiChrome.dp(ctx, 0.9f)));

            mStroke.setColor(fgColor);
            mStroke.setStyle(Paint.Style.STROKE);
            mStroke.setStrokeCap(Paint.Cap.ROUND);
            mStroke.setStrokeJoin(Paint.Join.ROUND);
        }

        @Override
        protected void onDraw(Canvas c) {
            float w = getWidth();
            float h = getHeight();
            if (w <= 0f || h <= 0f) return;
            float pad = mBorder.getStrokeWidth() * 0.5f;
            RectF tile = new RectF(pad, pad, w - pad, h - pad);
            c.drawRoundRect(tile, mCorner, mCorner, mBg);
            c.drawRoundRect(tile, mCorner, mCorner, mBorder);

            float iconSize = Math.min(w, h) * 0.54f;
            float ox = (w - iconSize) * 0.5f;
            float oy = (h - iconSize) * 0.5f;
            float s = iconSize / 24f;
            c.save();
            c.translate(ox, oy);
            c.scale(s, s);
            mStroke.setStrokeWidth(1.9f);

            if ("terminal".equals(mPreset)) {
                c.drawRoundRect(new RectF(3f, 4f, 21f, 20f), 3f, 3f, mStroke);
                Path ch = new Path();
                ch.moveTo(7.5f, 9.5f);
                ch.lineTo(10.8f, 12f);
                ch.lineTo(7.5f, 14.5f);
                c.drawPath(ch, mStroke);
                c.drawLine(12.5f, 14.5f, 16.8f, 14.5f, mStroke);
            } else if ("desktop".equals(mPreset)) {
                c.drawRoundRect(new RectF(3f, 4f, 21f, 17f), 2.5f, 2.5f, mStroke);
                c.drawLine(8f, 20f, 16f, 20f, mStroke);
                c.drawLine(12f, 17f, 12f, 20f, mStroke);
                Path cur = new Path();
                cur.moveTo(10f, 8.2f);
                cur.lineTo(15.2f, 10.8f);
                cur.lineTo(13f, 11.7f);
                cur.lineTo(12.1f, 14f);
                cur.close();
                c.drawPath(cur, mStroke);
            } else if ("monitor".equals(mPreset)) {
                c.drawRoundRect(new RectF(3f, 4f, 21f, 17f), 2.5f, 2.5f, mStroke);
                c.drawLine(8f, 20f, 16f, 20f, mStroke);
                c.drawLine(12f, 17f, 12f, 20f, mStroke);
                Path wave = new Path();
                wave.moveTo(7f, 12f);
                wave.lineTo(10f, 9f);
                wave.lineTo(12.5f, 11.5f);
                wave.lineTo(16.8f, 7.5f);
                c.drawPath(wave, mStroke);
            } else if ("code".equals(mPreset)) {
                Path left = new Path();
                left.moveTo(8.5f, 8.2f);
                left.lineTo(4f, 12f);
                left.lineTo(8.5f, 15.8f);
                c.drawPath(left, mStroke);
                Path right = new Path();
                right.moveTo(15.5f, 8.2f);
                right.lineTo(20f, 12f);
                right.lineTo(15.5f, 15.8f);
                c.drawPath(right, mStroke);
                c.drawLine(13.4f, 6.5f, 10.6f, 17.5f, mStroke);
            } else {
                // Marketplace / 4-module grid
                c.drawRoundRect(new RectF(3.5f, 3.5f, 10.5f, 10.5f), 2f, 2f, mStroke);
                c.drawRoundRect(new RectF(13.5f, 3.5f, 20.5f, 10.5f), 2f, 2f, mStroke);
                c.drawRoundRect(new RectF(3.5f, 13.5f, 10.5f, 20.5f), 2f, 2f, mStroke);
                c.drawLine(13.5f, 17f, 20.5f, 17f, mStroke);
                c.drawLine(17f, 13.5f, 17f, 20.5f, mStroke);
            }
            c.restore();
        }
    }

    @Override
    public void finish() {
        super.finish();
        UiChrome.applyExitTransition(this);
    }
}
