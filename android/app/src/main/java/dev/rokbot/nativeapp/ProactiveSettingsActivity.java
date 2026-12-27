package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.content.res.ColorStateList;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.IOException;
import java.net.ConnectException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Native Android Persona-Adaptive Proactive Interaction settings screen.
 * Supports Per-Bot mode (with EXTRA_AGENT_ID: shows inferred persona card, mode/style ChoiceFields,
 * custom hint, Save, and "Test Check-in") and Global mode (master toggles, quiet hours, limits,
 * per-Bot list, and recent history).
 */
public class ProactiveSettingsActivity extends Activity {
    public static final String EXTRA_AGENT_ID = "agentId";
    public static final String EXTRA_AGENT_NAME = "agentName";
    public static final String EXTRA_DEBUG_PREVIEW = "debugPreview";

    private static final List<String> MODE_KEYS = Arrays.asList("inherit", "full", "task_only", "off");
    private static final List<String> GLOBAL_MODE_KEYS = Arrays.asList("full", "task_only", "off");
    private static final List<String> STYLE_KEYS = Arrays.asList("auto", "executive", "companion", "coach", "researcher", "concise");
    private static final List<String> CALL_MODE_KEYS = Arrays.asList("inherit", "on", "off");
    private static final List<String> QUIET_MODE_KEYS = Arrays.asList("inherit", "custom", "off");

    private String mAgentId = "";
    private String mAgentName = "";
    private View mRefreshBtn;
    private TextView mStatusLine;
    private LinearLayout mBody;
    private boolean mLoading = false;
    private volatile boolean mDestroyed = false;
    private int mLoadGen = 0;
    private final Handler mMain = new Handler(Looper.getMainLooper());

    private TaskProgressModel.ProactiveSettingsBundle mBundle;
    private List<TaskProgressModel.ProactiveLogItem> mHistory = java.util.Collections.emptyList();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        UiChrome.applyThemeBeforeCreate(this);
        UiChrome.prepareWindow(this);
        super.onCreate(savedInstanceState);
        Intent intent = getIntent();
        if (intent != null) {
            String id = intent.getStringExtra(EXTRA_AGENT_ID);
            String name = intent.getStringExtra(EXTRA_AGENT_NAME);
            if (id != null) mAgentId = id.trim();
            if (name != null) mAgentName = name.trim();
        }
        buildUi();
        reload();
    }

    private void buildUi() {
        UiChrome.Palette p = UiChrome.palette(this);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(p.bgPaper);
        root.setPadding(UiChrome.dp(this, 16), UiChrome.dp(this, 10), UiChrome.dp(this, 16), UiChrome.dp(this, 16));

        mRefreshBtn = UiChrome.makeVectorIconButton(this, "refresh", "refresh_proactive", p, v -> reload());
        String title = mAgentId.isEmpty()
                ? Localize.t(this, "主动互动设置", "Proactive Settings")
                : ((mAgentName.isEmpty() ? mAgentId : mAgentName) + " · " + Localize.t(this, "主动互动", "Proactive"));
        root.addView(UiChrome.makeHeaderBar(this, title, p, v -> finish(), mRefreshBtn));

        mStatusLine = new TextView(this);
        mStatusLine.setTextColor(p.textSecondary);
        mStatusLine.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        mStatusLine.setPadding(UiChrome.dp(this, 4), UiChrome.dp(this, 4), UiChrome.dp(this, 4), UiChrome.dp(this, 10));
        root.addView(mStatusLine);

        ScrollView scroll = new ScrollView(this);
        mBody = new LinearLayout(this);
        mBody.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(mBody);
        root.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);
        UiChrome.applyRootInsets(this, root);
    }

    static String formatLoadError(Throwable err, boolean zh) {
        if (err instanceof SocketTimeoutException) {
            return zh
                    ? "连接超时，请检查网络或 Host 状态后重试"
                    : "Connection timed out. Check network or Host status and retry.";
        }
        if (err instanceof HostApiClient.ApiException) {
            HostApiClient.ApiException ae = (HostApiClient.ApiException) err;
            if (ae.statusCode == 401) {
                return zh
                        ? "登录凭证已失效，请重新连接 Host"
                        : "Session expired. Please reconnect to the Host.";
            }
            String msg = ae.getMessage();
            if (msg != null && !msg.trim().isEmpty()) {
                return (zh ? "加载失败: " : "Load failed: ") + msg.trim();
            }
            return (zh ? "加载失败 (HTTP " : "Load failed (HTTP ") + ae.statusCode + ")";
        }
        if (err instanceof ConnectException || err instanceof UnknownHostException || err instanceof IOException) {
            String base = zh ? "连接失败，无法连接到 Host" : "Connection failed. Unable to reach Host";
            String detail = err.getMessage();
            if (detail != null) {
                String trimmed = detail.trim();
                if (!trimmed.isEmpty() && trimmed.length() <= 120) {
                    return base + " (" + trimmed + ")";
                }
            }
            return base;
        }
        String detail = err != null ? err.getMessage() : null;
        if (detail != null && !detail.trim().isEmpty()) {
            return (zh ? "加载失败: " : "Load failed: ") + detail.trim();
        }
        return zh ? "连接失败，请稍后重试" : "Connection failed. Please try again.";
    }

    private void reload() {
        if (dev.rokbot.app.BuildConfig.DEBUG
                && getIntent() != null
                && getIntent().getBooleanExtra(EXTRA_DEBUG_PREVIEW, false)) {
            TaskProgressModel.ProactiveDefaults defs = new TaskProgressModel.ProactiveDefaults(
                    true, "full", true, false, true, "22:30", "08:00", 3, 60, 120, 5, 2);
            java.util.List<TaskProgressModel.BotProactiveConfig> sampleBots = Arrays.asList(
                    new TaskProgressModel.BotProactiveConfig(
                            "nova", "Nova", "inherit", "auto", "inherit", false, "",
                            "inherit", "22:30", "08:00",
                            new TaskProgressModel.PersonaProfile("executive", "执行助理", "Executive Assistant", "", ""),
                            1, 3, 0, false, false),
                    new TaskProgressModel.BotProactiveConfig(
                            "atlas", "Atlas", "task_only", "auto", "inherit", false, "",
                            "inherit", "22:30", "08:00",
                            new TaskProgressModel.PersonaProfile("researcher", "研究情报员", "Research Analyst", "", ""),
                            0, 3, 0, false, false));
            mBundle = new TaskProgressModel.ProactiveSettingsBundle(new JSONObject(), defs, sampleBots);
            mHistory = Collections.emptyList();
            mStatusLine.setText("");
            render();
            return;
        }
        if (mLoading) return;
        mLoading = true;
        final int gen = ++mLoadGen;
        UiChrome.setIconButtonBusy(mRefreshBtn, true);
        mStatusLine.setText(Localize.t(this, "正在读取配置…", "Loading proactive settings…"));
        new Thread(() -> {
            final CountDownLatch historyLatch = new CountDownLatch(1);
            @SuppressWarnings("unchecked")
            final List<TaskProgressModel.ProactiveLogItem>[] historyHolder = new List[1];
            historyHolder[0] = Collections.emptyList();
            final String agentIdSnap = mAgentId;
            Thread historyThread = new Thread(() -> {
                try {
                    JSONObject hJson = HostApiClient.getProactiveHistory(this, agentIdSnap, 25);
                    historyHolder[0] = TaskProgressModel.parseProactiveHistory(hJson);
                } catch (Throwable ignored) {
                    historyHolder[0] = Collections.emptyList();
                } finally {
                    historyLatch.countDown();
                }
            }, "RokBotProactiveHistory");
            historyThread.setDaemon(true);
            historyThread.start();

            try {
                JSONObject sJson = HostApiClient.getProactiveSettings(this);
                TaskProgressModel.ProactiveSettingsBundle bundle = TaskProgressModel.parseProactiveSettings(sJson);
                try {
                    historyLatch.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                }
                final List<TaskProgressModel.ProactiveLogItem> history =
                        historyHolder[0] != null ? historyHolder[0] : Collections.emptyList();
                mMain.post(() -> {
                    if (mDestroyed || isFinishing() || isDestroyed() || gen != mLoadGen) return;
                    mBundle = bundle;
                    mHistory = history;
                    mLoading = false;
                    UiChrome.setIconButtonBusy(mRefreshBtn, false);
                    mStatusLine.setText("");
                    render();
                });
            } catch (Throwable err) {
                mMain.post(() -> {
                    if (mDestroyed || isFinishing() || isDestroyed() || gen != mLoadGen) return;
                    mLoading = false;
                    UiChrome.setIconButtonBusy(mRefreshBtn, false);
                    String msg = formatLoadError(err, Localize.isChinese(this));
                    mStatusLine.setText(msg);
                    if (mBundle != null) {
                        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
                    } else {
                        mBody.removeAllViews();
                        UiChrome.Palette p = UiChrome.palette(this);
                        mBody.addView(UiChrome.makeErrorRetryCard(
                                this,
                                msg,
                                Localize.t(this, "重试", "Retry"),
                                p,
                                v -> reload()));
                    }
                });
            }
        }, "RokBotProactiveLoad").start();
    }

    private void render() {
        if (mBundle == null) return;
        boolean zh = Localize.isChinese(this);
        UiChrome.Palette p = UiChrome.palette(this);
        mBody.removeAllViews();

        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = UiChrome.dp(this, 14);

        if (!mAgentId.isEmpty()) {
            renderPerBotMode(zh, p, cardLp);
        } else {
            renderGlobalMode(zh, p, cardLp);
        }

        // History card
        LinearLayout hCard = UiChrome.makeCard(this, p);
        TextView hTitle = new TextView(this);
        hTitle.setText(zh ? "最近主动互动记录" : "Recent Proactive History");
        hTitle.setTextColor(p.textPrimary);
        hTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        hTitle.setTypeface(Typeface.DEFAULT_BOLD);
        hCard.addView(hTitle);

        if (mHistory.isEmpty()) {
            TextView empty = new TextView(this);
            empty.setText(zh ? "暂无主动互动记录" : "No proactive check-ins yet");
            empty.setTextColor(p.textSecondary);
            empty.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            empty.setPadding(0, UiChrome.dp(this, 8), 0, 0);
            hCard.addView(empty);
        } else {
            for (TaskProgressModel.ProactiveLogItem item : mHistory) {
                TextView row = new TextView(this);
                String line = (item.botName.isEmpty() ? item.agentId : item.botName)
                        + " · " + TaskProgressModel.archetypeLabel(item.archetype, zh)
                        + " · " + TaskProgressModel.decisionLabel(item.decision, zh)
                        + (item.preview.isEmpty() ? "" : ("\n" + item.preview));
                row.setText(line);
                row.setTextColor("sent".equals(item.decision) ? p.textPrimary : p.textSecondary);
                row.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
                row.setPadding(0, UiChrome.dp(this, 8), 0, UiChrome.dp(this, 4));
                hCard.addView(row);
            }
        }
        mBody.addView(hCard, cardLp);
    }

    private void renderPerBotMode(boolean zh, UiChrome.Palette p, LinearLayout.LayoutParams cardLp) {
        TaskProgressModel.BotProactiveConfig target = null;
        for (TaskProgressModel.BotProactiveConfig b : mBundle.bots) {
            if (mAgentId.equals(b.agentId)) {
                target = b;
                break;
            }
        }
        final TaskProgressModel.BotProactiveConfig bot = target;

        LinearLayout personaCard = UiChrome.makeCard(this, p);
        TextView pHead = new TextView(this);
        pHead.setText(zh ? "当前人设风格识别" : "Inferred Persona Style");
        pHead.setTextColor(p.textSecondary);
        pHead.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        personaCard.addView(pHead);

        TextView pBadge = new TextView(this);
        String archLabel = bot != null
                ? (zh ? bot.persona.labelZh : bot.persona.labelEn)
                : TaskProgressModel.archetypeLabel("executive", zh);
        pBadge.setText(archLabel);
        pBadge.setTextColor(p.textPrimary);
        pBadge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        pBadge.setTypeface(Typeface.DEFAULT_BOLD);
        pBadge.setPadding(0, UiChrome.dp(this, 4), 0, UiChrome.dp(this, 4));
        personaCard.addView(pBadge);

        if (bot != null) {
            TextView tone = new TextView(this);
            tone.setText(zh ? bot.persona.toneZh : bot.persona.toneEn);
            tone.setTextColor(p.textSecondary);
            tone.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            personaCard.addView(tone);

            TextView stats = new TextView(this);
            stats.setText((zh ? "今日已发 " : "Sent today ") + bot.dailySentCount + "/" + bot.maxDaily
                    + " · " + (zh ? "连续未回复 " : "Unanswered ") + bot.unansweredCount
                    + (bot.inQuietHours ? (zh ? " · 免打扰中" : " · Quiet hours") : "")
                    + (bot.backedOff ? (zh ? " · 已退避" : " · Backed off") : ""));
            stats.setTextColor(p.textMuted);
            stats.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            stats.setPadding(0, UiChrome.dp(this, 6), 0, 0);
            personaCard.addView(stats);
        }
        mBody.addView(personaCard, cardLp);

        LinearLayout capsuleGroup = UiChrome.makeRowGroup(this, p);
        UiChrome.RokBotSwitchView perBotCapsuleSw = makeSwitchRow(capsuleGroup,
                zh ? "显示顶部任务进度胶囊" : "Show Task Progress Capsule",
                zh ? "默认关闭；开启后在聊天顶栏显示悬浮任务胶囊，关闭后仍可从 Bot 详情查看任务"
                        : "Off by default; show floating task capsule in chat header; tasks remain accessible in Bot Details",
                Storage.isTaskCapsuleEnabled(this), p);
        perBotCapsuleSw.setOnCheckedChangeListener((buttonView, isChecked) -> {
            Storage.setTaskCapsuleEnabled(this, isChecked);
            TaskProgressOverlay.onTaskCapsulePreferenceChanged();
        });
        mBody.addView(capsuleGroup, cardLp);

        LinearLayout cfgCard = UiChrome.makeCard(this, p);
        cfgCard.addView(UiChrome.makeSectionLabel(this, zh ? "互动模式" : "Proactive Mode", p));
        ChoiceField modeField = new ChoiceField(this);
        modeField.setTitle(zh ? "选择主动互动模式" : "Select Mode");
        java.util.List<String> modeLabels = new java.util.ArrayList<>();
        for (String k : MODE_KEYS) modeLabels.add(TaskProgressModel.modeLabel(k, zh));
        modeField.setOptions(modeLabels);
        String curMode = bot != null ? bot.mode : "inherit";
        modeField.setSelection(Math.max(0, MODE_KEYS.indexOf(curMode)));
        cfgCard.addView(modeField);

        cfgCard.addView(UiChrome.makeSectionLabel(this, zh ? "互动性格风格" : "Persona Style Override", p));
        ChoiceField styleField = new ChoiceField(this);
        styleField.setTitle(zh ? "选择互动性格" : "Select Style");
        java.util.List<String> styleLabels = new java.util.ArrayList<>();
        for (String k : STYLE_KEYS) styleLabels.add(TaskProgressModel.archetypeLabel(k, zh));
        styleField.setOptions(styleLabels);
        String curStyle = bot != null ? bot.styleOverride : "auto";
        styleField.setSelection(Math.max(0, STYLE_KEYS.indexOf(curStyle)));
        cfgCard.addView(styleField);

        cfgCard.addView(UiChrome.makeSectionLabel(this, zh ? "主动语音来电" : "Proactive Voice Calls", p));
        ChoiceField callModeField = new ChoiceField(this);
        callModeField.setTitle(zh ? "选择主动来电策略" : "Select Call Rule");
        java.util.List<String> callModeLabels = new java.util.ArrayList<>();
        for (String k : CALL_MODE_KEYS) {
            callModeLabels.add(TaskProgressModel.proactiveCallModeLabel(k, mBundle.defaults.proactiveCallEnabled, zh));
        }
        callModeField.setOptions(callModeLabels);
        String curCallMode = bot != null ? bot.proactiveCallMode : "inherit";
        callModeField.setSelection(Math.max(0, CALL_MODE_KEYS.indexOf(curCallMode)));
        cfgCard.addView(callModeField);

        cfgCard.addView(UiChrome.makeSectionLabel(this, zh ? "免打扰时段" : "Quiet Hours Override", p));
        ChoiceField quietField = new ChoiceField(this);
        quietField.setTitle(zh ? "选择免打扰策略" : "Select Quiet Hours Rule");
        String globalRange = mBundle.defaults.quietEnabled
                ? (mBundle.defaults.quietStart + "–" + mBundle.defaults.quietEnd)
                : "";
        java.util.List<String> quietLabels = new java.util.ArrayList<>();
        for (String k : QUIET_MODE_KEYS) quietLabels.add(TaskProgressModel.quietModeLabel(k, globalRange, zh));
        quietField.setOptions(quietLabels);
        String curQMode = bot != null ? bot.quietMode : "inherit";
        quietField.setSelection(Math.max(0, QUIET_MODE_KEYS.indexOf(curQMode)));
        cfgCard.addView(quietField);

        LinearLayout qTimeRow = new LinearLayout(this);
        qTimeRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams qTimeRowLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        qTimeRowLp.topMargin = UiChrome.dp(this, 8);
        EditText bqStart = new EditText(this);
        UiChrome.styleEditText(bqStart, p, this);
        bqStart.setText(bot != null ? bot.quietStart : mBundle.defaults.quietStart);
        bqStart.setHint("22:30");
        EditText bqEnd = new EditText(this);
        UiChrome.styleEditText(bqEnd, p, this);
        bqEnd.setText(bot != null ? bot.quietEnd : mBundle.defaults.quietEnd);
        bqEnd.setHint("08:00");
        LinearLayout.LayoutParams bqlp1 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        LinearLayout.LayoutParams bqlp2 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        bqlp2.leftMargin = UiChrome.dp(this, 8);
        qTimeRow.addView(bqStart, bqlp1);
        qTimeRow.addView(bqEnd, bqlp2);
        qTimeRow.setVisibility("custom".equals(curQMode) ? View.VISIBLE : View.GONE);
        quietField.setOnChoiceListener(pos -> {
            String sel = QUIET_MODE_KEYS.get(Math.max(0, Math.min(QUIET_MODE_KEYS.size() - 1, pos)));
            qTimeRow.setVisibility("custom".equals(sel) ? View.VISIBLE : View.GONE);
        });
        cfgCard.addView(qTimeRow, qTimeRowLp);

        cfgCard.addView(UiChrome.makeSectionLabel(this, zh ? "自定义主动提示（可选）" : "Custom Proactive Hint (optional)", p));
        EditText hintInput = new EditText(this);
        UiChrome.styleEditText(hintInput, p, this);
        hintInput.setText(bot != null ? bot.customHint : "");
        cfgCard.addView(hintInput);

        LinearLayout btns = new LinearLayout(this);
        btns.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        blp.topMargin = UiChrome.dp(this, 12);

        TextView saveBtn = UiChrome.makePillButton(this, zh ? "保存设置" : "Save", false, p, v -> {
            String mode = MODE_KEYS.get(Math.max(0, modeField.getSelectedItemPosition()));
            String style = STYLE_KEYS.get(Math.max(0, styleField.getSelectedItemPosition()));
            String callMode = CALL_MODE_KEYS.get(Math.max(0, callModeField.getSelectedItemPosition()));
            String qMode = QUIET_MODE_KEYS.get(Math.max(0, quietField.getSelectedItemPosition()));
            String qStartVal = bqStart.getText() != null ? bqStart.getText().toString().trim() : mBundle.defaults.quietStart;
            String qEndVal = bqEnd.getText() != null ? bqEnd.getText().toString().trim() : mBundle.defaults.quietEnd;
            String hint = hintInput.getText() != null ? hintInput.getText().toString().trim() : "";
            savePerBot(mode, style, callMode, qMode, qStartVal, qEndVal, hint);
        });
        TextView testBtn = UiChrome.makePillButton(this, zh ? "立即测试互动" : "Test Check-in", true, p, v -> {
            String hint = hintInput.getText() != null ? hintInput.getText().toString().trim() : "";
            triggerTest(hint);
        });
        LinearLayout.LayoutParams gap = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        LinearLayout.LayoutParams gap2 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        gap2.leftMargin = UiChrome.dp(this, 10);
        btns.addView(saveBtn, gap);
        btns.addView(testBtn, gap2);
        cfgCard.addView(btns, blp);

        TextView callTestBtn = UiChrome.makePillButton(this, zh ? "测试来电弹窗" : "Test Incoming Call Popup", false, p, v -> {
            Toast.makeText(this, zh ? "正在发起测试来电…" : "Starting test call…", Toast.LENGTH_SHORT).show();
            new Thread(() -> {
                try {
                    HostApiClient.triggerProactiveCall(
                            this,
                            mAgentId,
                            zh ? "这是一次主动语音来电测试" : "This is a test proactive voice call",
                            true);
                } catch (Throwable err) {
                    mMain.post(() -> Toast.makeText(this, err.getMessage(), Toast.LENGTH_SHORT).show());
                }
            }).start();
        });
        LinearLayout.LayoutParams ctlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        ctlp.topMargin = UiChrome.dp(this, 8);
        cfgCard.addView(callTestBtn, ctlp);
        mBody.addView(cfgCard, cardLp);
    }

    private UiChrome.RokBotSwitchView makeSwitchRow(LinearLayout group, String title, String subtitle, boolean checked, UiChrome.Palette p) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(UiChrome.dp(this, 16), UiChrome.dp(this, 12), UiChrome.dp(this, 14), UiChrome.dp(this, 12));

        LinearLayout copy = new LinearLayout(this);
        copy.setOrientation(LinearLayout.VERTICAL);
        TextView tvTitle = new TextView(this);
        tvTitle.setText(title);
        tvTitle.setTextColor(p.textPrimary);
        tvTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        copy.addView(tvTitle);
        if (subtitle != null && !subtitle.isEmpty()) {
            TextView tvSub = new TextView(this);
            tvSub.setText(subtitle);
            tvSub.setTextColor(p.textSecondary);
            tvSub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            tvSub.setPadding(0, UiChrome.dp(this, 2), 0, 0);
            copy.addView(tvSub);
        }
        row.addView(copy, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        UiChrome.RokBotSwitchView sw = UiChrome.makeRokBotSwitch(this, p);
        sw.setChecked(checked);
        LinearLayout.LayoutParams swLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        swLp.leftMargin = UiChrome.dp(this, 10);
        row.addView(sw, swLp);
        row.setOnClickListener(v -> sw.toggle());
        group.addView(row);
        return sw;
    }

    private void renderGlobalMode(boolean zh, UiChrome.Palette p, LinearLayout.LayoutParams cardLp) {
        TaskProgressModel.ProactiveDefaults d = mBundle.defaults;

        LinearLayout switchGroup = UiChrome.makeRowGroup(this, p);
        UiChrome.RokBotSwitchView enabledSw = makeSwitchRow(switchGroup,
                zh ? "启用全局主动互动" : "Enable Proactive Interactions",
                zh ? "长任务阶段同步或空闲时按人设轻触达" : "Task milestone updates & persona check-ins",
                d.enabled, p);
        switchGroup.addView(UiChrome.makeRowDivider(this, p));
        UiChrome.RokBotSwitchView adaptSw = makeSwitchRow(switchGroup,
                zh ? "按 Bot 人设自动适配风格" : "Adapt Style to Bot Persona",
                zh ? "自动识别简介/记忆特征并调整语气" : "Auto-detect tone & cadence from profile",
                d.personaAdapt, p);
        switchGroup.addView(UiChrome.makeRowDivider(this, p));
        UiChrome.RokBotSwitchView quietSw = makeSwitchRow(switchGroup,
                zh ? "夜间免打扰时段" : "Enable Quiet Hours",
                zh ? "非阻塞主动互动将在夜间静默延后" : "Pause non-blocking check-ins during quiet hours",
                d.quietEnabled, p);
        switchGroup.addView(UiChrome.makeRowDivider(this, p));
        UiChrome.RokBotSwitchView callSw = makeSwitchRow(switchGroup,
                zh ? "允许 Bot 主动打电话" : "Allow Proactive Bot Calls",
                zh ? "默认关闭；开启后 Bot 遇到紧急阻塞或重要确认时会弹出电话弹窗"
                        : "Off by default; allow Bots to ring you with an incoming call popup",
                d.proactiveCallEnabled, p);
        switchGroup.addView(UiChrome.makeRowDivider(this, p));
        UiChrome.RokBotSwitchView capsuleSw = makeSwitchRow(switchGroup,
                zh ? "显示顶部任务进度胶囊" : "Show Task Progress Capsule",
                zh ? "默认关闭；开启后在聊天顶栏显示悬浮任务胶囊，关闭后仍可从 Bot 详情查看任务"
                        : "Off by default; show floating task capsule in chat header; tasks remain accessible in Bot Details",
                Storage.isTaskCapsuleEnabled(this), p);
        capsuleSw.setOnCheckedChangeListener((buttonView, isChecked) -> {
            Storage.setTaskCapsuleEnabled(this, isChecked);
            TaskProgressOverlay.onTaskCapsulePreferenceChanged();
        });
        mBody.addView(switchGroup, cardLp);

        LinearLayout card = UiChrome.makeCard(this, p);

        TextView modeLbl = UiChrome.makeSectionLabel(this, zh ? "默认互动模式" : "Default Mode", p);
        modeLbl.setPadding(0, 0, 0, 0);
        ((LinearLayout.LayoutParams) modeLbl.getLayoutParams()).topMargin = 0;
        card.addView(modeLbl);
        ChoiceField modeField = new ChoiceField(this);
        java.util.List<String> modeLabels = new java.util.ArrayList<>();
        for (String k : GLOBAL_MODE_KEYS) modeLabels.add(TaskProgressModel.modeLabel(k, zh));
        modeField.setOptions(modeLabels);
        modeField.setSelection(Math.max(0, GLOBAL_MODE_KEYS.indexOf(d.mode)));
        card.addView(modeField);

        card.addView(UiChrome.makeSectionLabel(this, zh ? "免打扰起止 (HH:MM)" : "Quiet Hours Start / End", p));
        LinearLayout qRow = new LinearLayout(this);
        qRow.setOrientation(LinearLayout.HORIZONTAL);
        EditText qStart = new EditText(this);
        UiChrome.styleEditText(qStart, p, this);
        qStart.setText(d.quietStart);
        EditText qEnd = new EditText(this);
        UiChrome.styleEditText(qEnd, p, this);
        qEnd.setText(d.quietEnd);
        LinearLayout.LayoutParams qlp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        LinearLayout.LayoutParams qlp2 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        qlp2.leftMargin = UiChrome.dp(this, 8);
        qRow.addView(qStart, qlp);
        qRow.addView(qEnd, qlp2);
        card.addView(qRow);

        card.addView(UiChrome.makeSectionLabel(this, zh ? "单 Bot 每日上限" : "Max Daily Per Bot", p));
        EditText maxDailyInput = new EditText(this);
        UiChrome.styleEditText(maxDailyInput, p, this);
        maxDailyInput.setText(String.valueOf(d.maxDailyPerBot));
        card.addView(maxDailyInput);

        TextView saveBtn = UiChrome.makePillButton(this, zh ? "保存全局配置" : "Save Global Settings", true, p, v -> {
            try {
                JSONObject raw = new JSONObject(mBundle.rawSettings.toString());
                JSONObject defs = raw.optJSONObject("defaults");
                if (defs == null) defs = new JSONObject();
                defs.put("enabled", enabledSw.isChecked());
                defs.put("personaAdapt", adaptSw.isChecked());
                defs.put("proactiveCallEnabled", callSw.isChecked());
                defs.put("mode", GLOBAL_MODE_KEYS.get(Math.max(0, modeField.getSelectedItemPosition())));
                JSONObject qh = new JSONObject();
                qh.put("enabled", quietSw.isChecked());
                qh.put("start", qStart.getText() != null ? qStart.getText().toString().trim() : "22:30");
                qh.put("end", qEnd.getText() != null ? qEnd.getText().toString().trim() : "08:00");
                defs.put("quietHours", qh);
                int maxD = d.maxDailyPerBot;
                try { maxD = Integer.parseInt(maxDailyInput.getText().toString().trim()); } catch (Throwable ignored) {}
                defs.put("maxDailyPerBot", Math.max(1, Math.min(50, maxD)));
                raw.put("defaults", defs);
                savePayload(raw);
            } catch (Throwable err) {
                Toast.makeText(this, err.getMessage(), Toast.LENGTH_SHORT).show();
            }
        });
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        slp.topMargin = UiChrome.dp(this, 14);
        card.addView(saveBtn, slp);

        TextView modelRouteBtn = UiChrome.makePillButton(this, zh ? "配置任务进度与主动提醒模型 ›" : "Proactive & Progress Model ›", false, p, v -> {
            startActivity(new Intent(this, ModelsActivity.class));
        });
        LinearLayout.LayoutParams mlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        mlp.topMargin = UiChrome.dp(this, 8);
        card.addView(modelRouteBtn, mlp);
        mBody.addView(card, cardLp);

        if (!mBundle.bots.isEmpty()) {
            mBody.addView(UiChrome.makeSectionLabel(this, zh ? "按 Bot 人设配置" : "Per-Bot Persona Rules", p));
            LinearLayout botsGroup = UiChrome.makeRowGroup(this, p);
            for (int idx = 0; idx < mBundle.bots.size(); idx++) {
                if (idx > 0) botsGroup.addView(UiChrome.makeRowDivider(this, p));
                TaskProgressModel.BotProactiveConfig bot = mBundle.bots.get(idx);
                LinearLayout row = new LinearLayout(this);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setPadding(UiChrome.dp(this, 16), UiChrome.dp(this, 12), UiChrome.dp(this, 14), UiChrome.dp(this, 12));
                row.setBackground(new android.graphics.drawable.RippleDrawable(
                        android.content.res.ColorStateList.valueOf((p.textPrimary & 0x00FFFFFF) | 0x1F000000), null,
                        new android.graphics.drawable.ColorDrawable(0xFFFFFFFF)));

                LinearLayout copy = new LinearLayout(this);
                copy.setOrientation(LinearLayout.VERTICAL);
                TextView name = new TextView(this);
                name.setText(bot.name);
                name.setTextColor(p.textPrimary);
                name.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
                name.setTypeface(Typeface.DEFAULT_BOLD);
                copy.addView(name);

                TextView sub = new TextView(this);
                sub.setText(TaskProgressModel.modeLabel(bot.mode, zh) + " · "
                        + (zh ? "今日 " : "Today ") + bot.dailySentCount + "/" + bot.maxDaily);
                sub.setTextColor(p.textSecondary);
                sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
                sub.setPadding(0, UiChrome.dp(this, 2), 0, 0);
                copy.addView(sub);
                row.addView(copy, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                TextView pill = new TextView(this);
                pill.setText(zh ? bot.persona.labelZh : bot.persona.labelEn);
                pill.setTextColor(p.textPrimary);
                pill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
                pill.setTypeface(Typeface.DEFAULT_BOLD);
                pill.setPadding(UiChrome.dp(this, 10), UiChrome.dp(this, 4), UiChrome.dp(this, 10), UiChrome.dp(this, 4));
                pill.setBackground(UiChrome.roundRect(p.bgSurface2, UiChrome.dp(this, 10), 0, 0));
                LinearLayout.LayoutParams pLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                pLp.rightMargin = UiChrome.dp(this, 8);
                row.addView(pill, pLp);

                TextView chev = new TextView(this);
                chev.setText("›");
                chev.setTextColor(p.textMuted);
                chev.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
                row.addView(chev);

                row.setOnClickListener(v -> {
                    Intent i = new Intent(this, ProactiveSettingsActivity.class);
                    i.putExtra(EXTRA_AGENT_ID, bot.agentId);
                    i.putExtra(EXTRA_AGENT_NAME, bot.name);
                    startActivity(i);
                });
                botsGroup.addView(row);
            }
            mBody.addView(botsGroup, cardLp);
        }
    }

    private void savePerBot(String mode, String style, String callMode, String qMode, String qStart, String qEnd, String hint) {
        try {
            JSONObject raw = new JSONObject(mBundle.rawSettings.toString());
            JSONObject bots = raw.optJSONObject("bots");
            if (bots == null) bots = new JSONObject();
            JSONObject entry = bots.optJSONObject(mAgentId);
            if (entry == null) entry = new JSONObject();
            entry.put("mode", mode);
            entry.put("styleOverride", style);
            entry.put("proactiveCallMode", callMode);
            entry.put("customHint", hint);
            if ("inherit".equals(qMode)) {
                entry.remove("quietHours");
            } else {
                JSONObject qh = new JSONObject();
                qh.put("enabled", !"off".equals(qMode));
                qh.put("start", qStart.isEmpty() ? mBundle.defaults.quietStart : qStart);
                qh.put("end", qEnd.isEmpty() ? mBundle.defaults.quietEnd : qEnd);
                entry.put("quietHours", qh);
            }
            bots.put(mAgentId, entry);
            raw.put("bots", bots);
            savePayload(raw);
        } catch (Throwable err) {
            Toast.makeText(this, err.getMessage(), Toast.LENGTH_SHORT).show();
        }
    }

    private void savePayload(JSONObject raw) {
        mStatusLine.setText(Localize.t(this, "正在保存…", "Saving…"));
        new Thread(() -> {
            try {
                JSONObject res = HostApiClient.updateProactiveSettings(this, raw);
                BotProfileCardBridge.invalidateCache();
                TaskProgressModel.ProactiveSettingsBundle bundle = TaskProgressModel.parseProactiveSettings(res);
                mMain.post(() -> {
                    mBundle = bundle;
                    mStatusLine.setText("");
                    Toast.makeText(this, Localize.t(this, "已保存", "Saved"), Toast.LENGTH_SHORT).show();
                    render();
                });
            } catch (Throwable err) {
                mMain.post(() -> {
                    mStatusLine.setText(err.getMessage());
                    Toast.makeText(this, err.getMessage(), Toast.LENGTH_SHORT).show();
                });
            }
        }).start();
    }

    private void triggerTest(String hint) {
        Toast.makeText(this, Localize.t(this, "正在测试主动互动…", "Testing proactive check-in…"), Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            try {
                JSONObject res = HostApiClient.triggerProactiveCheckIn(this, mAgentId, hint);
                String decision = res.optString("decision", "silent");
                String preview = res.optString("preview", "");
                mMain.post(() -> {
                    boolean zh = Localize.isChinese(this);
                    String msg = "sent".equals(decision) && !preview.isEmpty()
                            ? (zh ? "已发送: " : "Sent: ") + preview
                            : TaskProgressModel.decisionLabel(decision, zh);
                    Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
                    reload();
                });
            } catch (Throwable err) {
                mMain.post(() -> Toast.makeText(this, err.getMessage(), Toast.LENGTH_SHORT).show());
            }
        }).start();
    }

    @Override
    protected void onDestroy() {
        mDestroyed = true;
        mMain.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    @Override
    public void finish() {
        super.finish();
        UiChrome.applyExitTransition(this);
    }
}
