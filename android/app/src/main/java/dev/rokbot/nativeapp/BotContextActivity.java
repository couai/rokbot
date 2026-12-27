package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * Native Android Bot Context Window Inspector & Forced Compaction screen.
 * Modeled on Magpie's Context Window UI:
 *   1. Used / Window capacity, health pill, prompt cache hit rate, and Treemap/Grid breakdown
 *   2. Backend auto-compaction threshold visibility + Manual Forced Compaction action
 *   3. Filterable context content explorer (All / System Prompt / Tools / Tool Results / Conversation)
 */
public class BotContextActivity extends Activity {
    public static final String EXTRA_AGENT_ID = "agentId";
    public static final String EXTRA_AGENT_NAME = "agentName";

    private String mAgentId = "";
    private String mAgentName = "";
    private String mSelectedCategory = "all";
    private int mChartMode = BotContextChartView.MODE_TREEMAP;

    private View mRefreshBtn;
    private TextView mStatusLine;
    private LinearLayout mBody;
    private boolean mLoading = false;
    private boolean mCompacting = false;
    private boolean mSlimming = false;
    private String mBusyWorkerId = null;
    private String mSelectedWorkerId = null;
    private volatile boolean mDestroyed = false;
    private final Handler mMain = new Handler(Looper.getMainLooper());

    private BotContextModel.ContextSnapshot mSnapshot;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        UiChrome.applyThemeBeforeCreate(this);
        UiChrome.prepareWindow(this);
        super.onCreate(savedInstanceState);
        Storage.init(this);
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

    @Override
    protected void onDestroy() {
        mDestroyed = true;
        mMain.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    private void buildUi() {
        UiChrome.Palette p = UiChrome.palette(this);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(p.bgPaper);
        root.setPadding(UiChrome.dp(this, 16), UiChrome.dp(this, 10), UiChrome.dp(this, 16), UiChrome.dp(this, 16));

        mRefreshBtn = UiChrome.makeVectorIconButton(this, "refresh", "refresh_context", p, v -> reload());
        String title = mAgentName.isEmpty()
                ? Localize.t(this, "上下文窗口", "Context Window")
                : (mAgentName + " · " + Localize.t(this, "上下文窗口", "Context"));
        root.addView(UiChrome.makeHeaderBar(this, title, p, v -> finish(), mRefreshBtn));

        mStatusLine = new TextView(this);
        mStatusLine.setTextColor(p.textSecondary);
        mStatusLine.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        mStatusLine.setPadding(UiChrome.dp(this, 4), UiChrome.dp(this, 4), UiChrome.dp(this, 4), UiChrome.dp(this, 8));
        root.addView(mStatusLine);

        ScrollView scroll = new ScrollView(this);
        mBody = new LinearLayout(this);
        mBody.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(mBody);
        root.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);
        UiChrome.applyRootInsets(this, root);
    }

    private void reload() {
        if (mAgentId.isEmpty()) {
            String msg = Localize.t(this, "未指定 Bot，无法读取上下文", "No Bot specified — can't load context");
            mStatusLine.setText(msg);
            renderErrorState(msg);
            return;
        }
        if (mLoading) return;
        mLoading = true;
        UiChrome.setIconButtonBusy(mRefreshBtn, true);
        mStatusLine.setText(Localize.t(this, "正在读取上下文信息…", "Loading context window…"));

        new Thread(() -> {
            try {
                JSONObject res = HostApiClient.getAgentContext(this, mAgentId, true, mSelectedWorkerId);
                BotContextModel.ContextSnapshot snap = BotContextModel.parseSnapshot(res);
                if (mDestroyed) return;
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mLoading = false;
                    UiChrome.setIconButtonBusy(mRefreshBtn, false);
                    mSnapshot = snap;
                    mStatusLine.setText("");
                    render();
                });
            } catch (Throwable err) {
                if (mDestroyed) return;
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mLoading = false;
                    UiChrome.setIconButtonBusy(mRefreshBtn, false);
                    String msg = Localize.t(this, "读取上下文失败: ", "Failed to load context: ") + err.getMessage();
                    mStatusLine.setText(msg);
                    Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
                    if (mSnapshot == null) renderErrorState(msg);
                });
            }
        }, "BotContextLoad").start();
    }

    private void renderErrorState(String msg) {
        mBody.removeAllViews();
        UiChrome.Palette p = UiChrome.palette(this);
        mBody.addView(UiChrome.makeErrorRetryCard(
                this,
                msg,
                Localize.t(this, "重试", "Retry"),
                p,
                v -> reload()));
    }

    private void render() {
        mBody.removeAllViews();
        BotContextModel.ContextSnapshot snap = mSnapshot;
        if (snap == null) return;
        UiChrome.Palette p = UiChrome.palette(this);
        boolean zh = Localize.isChinese(this);

        BotContextModel.WorkerSnapshot activeWorker = null;
        if (mSelectedWorkerId != null && snap.workers != null) {
            for (BotContextModel.WorkerSnapshot w : snap.workers) {
                if (mSelectedWorkerId.equals(w.subagentId)) {
                    activeWorker = w;
                    break;
                }
            }
            if (activeWorker == null) {
                mSelectedWorkerId = null;
            }
        }
        BotContextModel.ContextSnapshot displaySnap = activeWorker != null ? workerDisplaySnapshot(snap, activeWorker) : snap;

        if (snap.workers != null && !snap.workers.isEmpty()) {
            mBody.addView(buildAggregateAndSwitcher(snap, p, zh));
            addGap(mBody, 12);
        }

        // 1. Magpie-style Context Window Card
        mBody.addView(buildSummaryCard(displaySnap, activeWorker, p, zh));
        addGap(mBody, 12);

        // 2. Backend Compaction Threshold + Manual Force Compact Card
        mBody.addView(buildCompactionCard(snap, p, zh));
        addGap(mBody, 12);

        // 2.5. Legacy Tool Context Slimming Card
        if (activeWorker == null && snap.legacyToolBloat != null && snap.legacyToolBloat.toolEntries > 0) {
            mBody.addView(buildLegacySlimCard(snap.legacyToolBloat, p, zh));
            addGap(mBody, 12);
        }

        // 2.6. Worker Sub-Thread Contexts Card
        if (snap.workers != null && !snap.workers.isEmpty()) {
            mBody.addView(buildWorkerContextsCard(snap.workers, p, zh));
            addGap(mBody, 12);
        }

        // 3. Context Content Explorer ("内容")
        mBody.addView(buildContentExplorerCard(displaySnap, p, zh));
        addGap(mBody, 20);
    }

    private BotContextModel.ContextSnapshot workerDisplaySnapshot(BotContextModel.ContextSnapshot base, BotContextModel.WorkerSnapshot w) {
        BotContextModel.PromptCacheInfo pc = new BotContextModel.PromptCacheInfo(
                w.cacheReadTokens > 0L || w.cacheHitRatio > 0.0,
                Math.max(0.0, Math.min(100.0, w.cacheHitRatio * 100.0)),
                w.cacheReadTokens,
                0L,
                0L);
        BotContextModel.BreakdownInfo bd = w.breakdown != null ? w.breakdown : base.breakdown;
        List<BotContextModel.ContextItem> items = (w.subagentId.equals(base.selectedWorkerId) && base.workerItems != null)
                ? base.workerItems
                : java.util.Collections.emptyList();
        return new BotContextModel.ContextSnapshot(
                base.ok, base.agentId, base.agentName, base.isRunning, w.inFlight,
                w.source, base.observedAt, w.model.isEmpty() ? base.model : w.model,
                base.reportedModel, base.providerName, base.apiFormat,
                w.usedTokens, w.contextWindowTokens, w.usagePercent, w.remainingTokens,
                -1L, w.health, pc, base.compaction, bd, items,
                null, base.stickyWorkerId, base.workers, base.aggregate, base.selectedWorkerId, base.workerItems);
    }

    private LinearLayout buildAggregateAndSwitcher(BotContextModel.ContextSnapshot snap, UiChrome.Palette p, boolean zh) {
        LinearLayout wrap = new LinearLayout(this);
        wrap.setOrientation(LinearLayout.VERTICAL);

        BotContextModel.AggregateInfo agg = snap.aggregate;
        int mainPct = (int) Math.round(agg != null ? agg.mainUsagePercent : snap.usagePercent);
        int wCount = agg != null ? agg.workerCount : snap.workers.size();
        int activeCount = agg != null ? agg.activeWorkerCount : 0;
        double maxPctVal = agg != null ? agg.maxUsagePercent : snap.usagePercent;
        long totalUsed = agg != null ? agg.totalUsedTokens : snap.usedTokens;
        if (agg == null) {
            for (BotContextModel.WorkerSnapshot w : snap.workers) {
                if ("running".equals(w.status)) activeCount++;
                if (w.usagePercent > maxPctVal) maxPctVal = w.usagePercent;
                totalUsed += w.usedTokens;
            }
        }
        int maxPct = (int) Math.round(maxPctVal);

        LinearLayout aggBar = new LinearLayout(this);
        aggBar.setOrientation(LinearLayout.HORIZONTAL);
        aggBar.setGravity(Gravity.CENTER_VERTICAL);
        aggBar.setPadding(UiChrome.dp(this, 12), UiChrome.dp(this, 8), UiChrome.dp(this, 12), UiChrome.dp(this, 8));
        aggBar.setBackground(UiChrome.roundRect(p.bgCard, UiChrome.dp(this, 12), p.border, Math.max(1, UiChrome.dp(this, 0.8f))));
        aggBar.setContentDescription("context_aggregate_bar");

        TextView aggLeft = new TextView(this);
        aggLeft.setText(zh
                ? ("主 " + mainPct + "% · 子线程 " + wCount + "（运行 " + activeCount + "）· 最高 " + maxPct + "%")
                : ("Main " + mainPct + "% · " + wCount + " workers (" + activeCount + " active) · Max " + maxPct + "%"));
        aggLeft.setTextColor(maxPct >= 90 ? p.danger : (maxPct >= 75 ? p.warning : p.textSecondary));
        aggLeft.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        aggLeft.setTypeface(Typeface.DEFAULT_BOLD);
        aggLeft.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        aggBar.addView(aggLeft);

        TextView aggRight = new TextView(this);
        aggRight.setText(BotContextModel.formatTokens(totalUsed));
        aggRight.setTextColor(p.textMuted);
        aggRight.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        aggBar.addView(aggRight);
        wrap.addView(aggBar);

        addGap(wrap, 8);

        HorizontalScrollView scroller = new HorizontalScrollView(this);
        scroller.setHorizontalScrollBarEnabled(false);
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);

        boolean mainActive = mSelectedWorkerId == null;
        TextView mainChip = makeThreadChip(
                zh ? ("主线程 " + mainPct + "%") : ("Main " + mainPct + "%"),
                mainActive, p, v -> {
                    if (mSelectedWorkerId != null) {
                        mSelectedWorkerId = null;
                        render();
                    }
                });
        row.addView(mainChip);

        for (BotContextModel.WorkerSnapshot w : snap.workers) {
            final String wid = w.subagentId;
            boolean active = wid.equals(mSelectedWorkerId);
            String labelBase = w.promptPreview.isEmpty() ? w.subagentType : w.promptPreview;
            if (labelBase.length() > 12) labelBase = labelBase.substring(0, 12);
            String label = labelBase + (w.isSticky ? " · Sticky" : "") + " " + Math.round(w.usagePercent) + "%";
            TextView wChip = makeThreadChip(label, active, p, v -> {
                if (!wid.equals(mSelectedWorkerId)) {
                    mSelectedWorkerId = wid;
                    render();
                    reload();
                }
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.leftMargin = UiChrome.dp(this, 8);
            row.addView(wChip, lp);
        }

        scroller.addView(row);
        wrap.addView(scroller);
        return wrap;
    }

    private TextView makeThreadChip(String text, boolean active, UiChrome.Palette p, View.OnClickListener listener) {
        TextView chip = new TextView(this);
        chip.setText(text);
        chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        chip.setTypeface(Typeface.DEFAULT_BOLD);
        chip.setTextColor(active ? p.accentText : p.textPrimary);
        chip.setSingleLine(true);
        chip.setPadding(UiChrome.dp(this, 12), UiChrome.dp(this, 6), UiChrome.dp(this, 12), UiChrome.dp(this, 6));
        chip.setBackground(UiChrome.roundRect(active ? p.accent : p.bgCard, UiChrome.dp(this, 999), active ? 0 : p.border, active ? 0 : Math.max(1, UiChrome.dp(this, 0.8f))));
        chip.setOnClickListener(listener);
        return chip;
    }

    private LinearLayout buildSummaryCard(BotContextModel.ContextSnapshot snap, BotContextModel.WorkerSnapshot activeWorker, UiChrome.Palette p, boolean zh) {
        LinearLayout card = UiChrome.makeCard(this, p);

        // Top meta row: Model + Source badge
        LinearLayout metaRow = new LinearLayout(this);
        metaRow.setOrientation(LinearLayout.HORIZONTAL);
        metaRow.setGravity(Gravity.CENTER_VERTICAL);

        String modelDisplay = snap.model.isEmpty() ? Localize.t(this, "未指定模型", "No model") : snap.model;
        if (!snap.providerName.isEmpty()) modelDisplay = snap.providerName + " / " + modelDisplay;
        TextView modelTv = new TextView(this);
        modelTv.setText(modelDisplay);
        modelTv.setTextColor(p.textSecondary);
        modelTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        modelTv.setSingleLine(true);
        modelTv.setEllipsize(TextUtils.TruncateAt.END);
        modelTv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        metaRow.addView(modelTv);

        boolean live = "live".equals(snap.source) || snap.inFlight;
        int srcColor = snap.compaction.compacting || mCompacting ? p.warning : (live ? p.success : p.blueAccent);
        metaRow.addView(makeBadge("● " + BotContextModel.sourceLabel(snap.source, snap.inFlight, snap.compaction.compacting || mCompacting, zh), srcColor, p));
        card.addView(metaRow);

        addGap(card, 10);

        // "已用上下文" + Health badge
        LinearLayout labelRow = new LinearLayout(this);
        labelRow.setOrientation(LinearLayout.HORIZONTAL);
        labelRow.setGravity(Gravity.CENTER_VERTICAL);
        TextView usedLabel = new TextView(this);
        usedLabel.setText(activeWorker == null
                ? Localize.t(this, "已用上下文", "Used Context")
                : Localize.t(this, "子线程已用上下文", "Worker Used Context"));
        usedLabel.setTextColor(p.textSecondary);
        usedLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        labelRow.addView(usedLabel);

        View sp = new View(this);
        sp.setLayoutParams(new LinearLayout.LayoutParams(UiChrome.dp(this, 8), 1));
        labelRow.addView(sp);

        int healthColor = p.success;
        if ("over_threshold".equals(snap.health)) healthColor = p.danger;
        else if ("near_threshold".equals(snap.health) || "elevated".equals(snap.health)) healthColor = p.warning;
        else if ("unknown".equals(snap.health)) healthColor = p.textMuted;
        labelRow.addView(makeBadge(BotContextModel.healthLabel(snap.health, zh), healthColor, p));
        card.addView(labelRow);

        if (activeWorker != null && activeWorker.usageTotals != null) {
            BotContextModel.WorkerUsageTotals ut = activeWorker.usageTotals;
            String costStr = ut.costUsd != null ? String.format(Locale.US, " · $%.4f", ut.costUsd) : "";
            TextView utTv = new TextView(this);
            utTv.setText(zh
                    ? ("累计消耗 " + BotContextModel.formatTokens(ut.total) + " tokens（" + ut.requests + " 次）" + costStr)
                    : ("Total " + BotContextModel.formatTokens(ut.total) + " tokens (" + ut.requests + " req)" + costStr));
            utTv.setTextColor(p.textMuted);
            utTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            utTv.setPadding(0, UiChrome.dp(this, 4), 0, 0);
            card.addView(utTv);
        }

        // Hero numbers: 64.9K / 1M token
        LinearLayout heroRow = new LinearLayout(this);
        heroRow.setOrientation(LinearLayout.HORIZONTAL);
        heroRow.setGravity(Gravity.BOTTOM);
        heroRow.setPadding(0, UiChrome.dp(this, 4), 0, UiChrome.dp(this, 2));

        TextView heroUsed = new TextView(this);
        heroUsed.setContentDescription("context_used_tokens");
        heroUsed.setText(BotContextModel.formatTokens(snap.usedTokens));
        heroUsed.setTextColor(p.textPrimary);
        heroUsed.setTextSize(TypedValue.COMPLEX_UNIT_SP, 28f);
        heroUsed.setTypeface(Typeface.DEFAULT_BOLD);
        heroRow.addView(heroUsed);

        TextView heroCap = new TextView(this);
        String capText = snap.contextWindowTokens > 0
                ? (" / " + BotContextModel.formatTokens(snap.contextWindowTokens) + " token")
                : " tokens";
        heroCap.setText(capText);
        heroCap.setTextColor(p.textSecondary);
        heroCap.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        heroCap.setPadding(UiChrome.dp(this, 4), 0, 0, UiChrome.dp(this, 4));
        heroRow.addView(heroCap);
        card.addView(heroRow);

        // Subline: 已用 X% · 约还能容纳 N 个请求
        StringBuilder sub = new StringBuilder();
        if (snap.contextWindowTokens > 0) {
            sub.append(zh ? "已用 " : "Used ").append(BotContextModel.formatPercent(snap.usagePercent));
            if (snap.estimatedRemainingRequests >= 0L) {
                sub.append(" · ").append(zh
                        ? ("约还能容纳 " + snap.estimatedRemainingRequests + " 个请求")
                        : ("~" + snap.estimatedRemainingRequests + " requests left"));
            }
        } else {
            sub.append(zh ? "模型上下文窗口未知，按当前消息估算" : "Model context window unknown");
        }
        TextView subTv = new TextView(this);
        subTv.setText(sub.toString());
        subTv.setTextColor(p.textMuted);
        subTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        card.addView(subTv);

        // Prompt Cache Block (if supported / observed)
        if (snap.promptCache != null && (snap.promptCache.supported || snap.promptCache.cacheReadTokens > 0L)) {
            addGap(card, 12);
            TextView pcTitle = new TextView(this);
            pcTitle.setText(Localize.t(this, "提示词缓存", "Prompt Cache"));
            pcTitle.setTextColor(p.textSecondary);
            pcTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            card.addView(pcTitle);

            LinearLayout pcNumRow = new LinearLayout(this);
            pcNumRow.setOrientation(LinearLayout.HORIZONTAL);
            pcNumRow.setGravity(Gravity.BOTTOM);
            TextView pcPct = new TextView(this);
            pcPct.setText(BotContextModel.formatPercent(snap.promptCache.hitRatePercent));
            pcPct.setTextColor(p.textPrimary);
            pcPct.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f);
            pcPct.setTypeface(Typeface.DEFAULT_BOLD);
            pcNumRow.addView(pcPct);

            TextView pcHit = new TextView(this);
            pcHit.setText(" " + Localize.t(this, "命中", "hit"));
            pcHit.setTextColor(p.textSecondary);
            pcHit.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            pcHit.setPadding(UiChrome.dp(this, 4), 0, 0, UiChrome.dp(this, 3));
            pcNumRow.addView(pcHit);
            card.addView(pcNumRow);

            // Cache hit bar (custom RokBot pill progress bar)
            RokBotProgressBar bar = new RokBotProgressBar(this);
            bar.setProgressFraction((float) Math.min(1.0, Math.max(0.0, snap.promptCache.hitRatePercent / 100.0)));
            bar.setFillColor(p.success);
            bar.setTrackColor(p.border);
            LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, UiChrome.dp(this, 6));
            blp.topMargin = UiChrome.dp(this, 6);
            card.addView(bar, blp);

            TextView pcDetail = new TextView(this);
            String pcDetailText = Localize.t(this,
                    "缓存读取 " + BotContextModel.formatTokens(snap.promptCache.cacheReadTokens)
                            + " · 缓存写入 " + BotContextModel.formatTokens(snap.promptCache.cacheWriteTokens),
                    "Cache read " + BotContextModel.formatTokens(snap.promptCache.cacheReadTokens)
                            + " · write " + BotContextModel.formatTokens(snap.promptCache.cacheWriteTokens));
            if (snap.inFlight) {
                pcDetailText += " · " + Localize.t(this, "上一个请求的 · 本次请求进行中", "Previous request · in progress");
            }
            pcDetail.setText(pcDetailText);
            pcDetail.setTextColor(p.textMuted);
            pcDetail.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            pcDetail.setPadding(0, UiChrome.dp(this, 3), 0, 0);
            card.addView(pcDetail);
        }

        addGap(card, 14);

        // Chart View (Treemap / Grid) — tapping a category block filters items below
        BotContextChartView chart = new BotContextChartView(this);
        chart.setMode(mChartMode);
        chart.setSnapshot(snap);
        chart.setOnCategorySelectedListener(cat -> {
            mSelectedCategory = cat;
            render();
        });
        card.addView(chart, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        addGap(card, 10);

        // Mode switcher (RokBot segmented capsule) + Legend
        LinearLayout legendHeader = new LinearLayout(this);
        legendHeader.setOrientation(LinearLayout.HORIZONTAL);
        legendHeader.setGravity(Gravity.CENTER_VERTICAL);

        TextView legendHint = new TextView(this);
        legendHint.setText(Localize.t(this, "分布明细", "Breakdown"));
        legendHint.setTextColor(p.textSecondary);
        legendHint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        legendHint.setTypeface(Typeface.DEFAULT_BOLD);
        legendHint.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        legendHeader.addView(legendHint);

        LinearLayout seg = new LinearLayout(this);
        seg.setOrientation(LinearLayout.HORIZONTAL);
        seg.setPadding(UiChrome.dp(this, 3), UiChrome.dp(this, 3), UiChrome.dp(this, 3), UiChrome.dp(this, 3));
        seg.setBackground(UiChrome.roundRect(p.bgSurface2, UiChrome.dp(this, 14), p.border, Math.max(1, UiChrome.dp(this, 0.8f))));
        seg.addView(makeSegmentTab(Localize.t(this, "区块", "Blocks"), mChartMode == BotContextChartView.MODE_TREEMAP, p, v -> {
            if (mChartMode != BotContextChartView.MODE_TREEMAP) {
                mChartMode = BotContextChartView.MODE_TREEMAP;
                render();
            }
        }));
        seg.addView(makeSegmentTab(Localize.t(this, "网格", "Grid"), mChartMode == BotContextChartView.MODE_GRID, p, v -> {
            if (mChartMode != BotContextChartView.MODE_GRID) {
                mChartMode = BotContextChartView.MODE_GRID;
                render();
            }
        }));
        legendHeader.addView(seg);
        card.addView(legendHeader);

        addGap(card, 8);
        BotContextModel.BreakdownInfo bd = snap.breakdown;
        addLegendRow(card, 0xFF9333EA, "system", Localize.t(this, "系统提示词", "System Prompt"), bd.systemTokens, bd.systemCount, p);
        addLegendRow(card, 0xFF0EA5E9, "tools", Localize.t(this, "工具", "Tools"), bd.toolsTokens, bd.toolsCount, p);
        addLegendRow(card, 0xFFEA580C, "tool_results", Localize.t(this, "工具结果", "Tool Results"), bd.toolResultsTokens, bd.toolResultsCount, p);
        addLegendRow(card, 0xFF4F46E5, "conversation", Localize.t(this, "会话内容", "Conversation"), bd.conversationTokens, bd.conversationCount, p);
        addLegendRow(card, p.textMuted, "all", Localize.t(this, "剩余空间", "Remaining"), bd.remainingTokens, -1, p);

        return card;
    }

    private LinearLayout buildCompactionCard(BotContextModel.ContextSnapshot snap, UiChrome.Palette p, boolean zh) {
        LinearLayout card = UiChrome.makeCard(this, p);
        BotContextModel.CompactionInfo comp = snap.compaction;

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = new TextView(this);
        title.setText(Localize.t(this, "后端上下文压缩策略", "Backend Compaction Policy"));
        title.setTextColor(p.textPrimary);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        header.addView(title);

        header.addView(makeBadge(
                comp.enabled ? Localize.t(this, "自动压缩已启用", "Auto On") : Localize.t(this, "自动压缩已关闭", "Auto Off"),
                comp.enabled ? p.success : p.textMuted,
                p));
        card.addView(header);

        addGap(card, 8);

        TextView thRow = new TextView(this);
        thRow.setContentDescription("context_compaction_threshold_text");
        thRow.setText(Localize.t(this, "当前压缩阈值：", "Compaction threshold: ")
                + BotContextModel.formatThresholdDetail(comp, zh));
        thRow.setTextColor(p.textPrimary);
        thRow.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        card.addView(thRow);

        if (comp.enabled) {
            StringBuilder meta = new StringBuilder();
            meta.append(BotContextModel.formatIdleDelay(comp.idleMs, zh));
            if (comp.capTokens > 0L) {
                meta.append(" · ").append(zh ? "保护上限 " : "Cap ").append(BotContextModel.formatTokens(comp.capTokens));
            }
            TextView idleTv = new TextView(this);
            idleTv.setText(meta.toString());
            idleTv.setTextColor(p.textSecondary);
            idleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            idleTv.setPadding(0, UiChrome.dp(this, 4), 0, 0);
            card.addView(idleTv);
        }

        if (comp.lastCompactedAt > 0L) {
            String timeStr = new SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(new Date(comp.lastCompactedAt));
            String lastMsg = zh
                    ? ("上次压缩：" + timeStr + (comp.lastCompactedBeforeTokens > 0L ? "（压缩前 " + BotContextModel.formatTokens(comp.lastCompactedBeforeTokens) + "）" : ""))
                    : ("Last compacted: " + timeStr + (comp.lastCompactedBeforeTokens > 0L ? " (was " + BotContextModel.formatTokens(comp.lastCompactedBeforeTokens) + ")" : ""));
            TextView lastTv = new TextView(this);
            lastTv.setText(lastMsg);
            lastTv.setTextColor(p.textMuted);
            lastTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            lastTv.setPadding(0, UiChrome.dp(this, 4), 0, 0);
            card.addView(lastTv);
        }

        if (comp.workerPolicy != null) {
            BotContextModel.WorkerPolicyInfo wp = comp.workerPolicy;
            TextView wpTv = new TextView(this);
            wpTv.setText(zh
                    ? ("子线程策略：" + Math.round(wp.resumeThresholdPercent) + "% 续接 / " + Math.round(wp.stepThresholdPercent) + "% 步前自动压缩"
                            + (wp.idleCompactionEnabled ? " · 闲置自动压缩" : "")
                            + (wp.overflowRetryEnabled ? " · 溢出自动重试" : ""))
                    : ("Worker policy: " + Math.round(wp.resumeThresholdPercent) + "% resume / " + Math.round(wp.stepThresholdPercent) + "% step compact"
                            + (wp.idleCompactionEnabled ? " · idle compact" : "")
                            + (wp.overflowRetryEnabled ? " · overflow retry" : "")));
            wpTv.setTextColor(p.textMuted);
            wpTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            wpTv.setPadding(0, UiChrome.dp(this, 4), 0, 0);
            card.addView(wpTv);
        }

        addGap(card, 12);

        TextView forceCompactBtn = UiChrome.makePillButton(
                this,
                mCompacting || comp.compacting
                        ? Localize.t(this, "正在压缩上下文…", "Compacting context…")
                        : Localize.t(this, "手动强制压缩上下文", "Force Compact Context"),
                true,
                p,
                v -> confirmForceCompact(snap));
        forceCompactBtn.setContentDescription("force_compact_context_button");
        forceCompactBtn.setEnabled(!mCompacting && !comp.compacting);
        if (mCompacting || comp.compacting) forceCompactBtn.setAlpha(0.6f);
        card.addView(forceCompactBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        return card;
    }

    private LinearLayout buildContentExplorerCard(BotContextModel.ContextSnapshot snap, UiChrome.Palette p, boolean zh) {
        LinearLayout card = UiChrome.makeCard(this, p);

        TextView title = new TextView(this);
        title.setText(Localize.t(this, "上下文内容", "Context Content"));
        title.setTextColor(p.textPrimary);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(title);

        addGap(card, 8);

        // Category filter chips ("全部", "系统提示词", "工具", "工具结果", "会话内容")
        HorizontalScrollView chipScroll = new HorizontalScrollView(this);
        chipScroll.setHorizontalScrollBarEnabled(false);
        LinearLayout chipRow = new LinearLayout(this);
        chipRow.setOrientation(LinearLayout.HORIZONTAL);

        BotContextModel.BreakdownInfo bd = snap.breakdown;
        int allCount = snap.items.size();
        addFilterChip(chipRow, "all", Localize.t(this, "全部", "All") + " (" + allCount + ")", p);
        addFilterChip(chipRow, "system", Localize.t(this, "系统提示词", "System") + " (" + bd.systemCount + ")", p);
        addFilterChip(chipRow, "tools", Localize.t(this, "工具", "Tools") + " (" + bd.toolsCount + ")", p);
        addFilterChip(chipRow, "tool_results", Localize.t(this, "工具结果", "Tool Results") + " (" + bd.toolResultsCount + ")", p);
        addFilterChip(chipRow, "conversation", Localize.t(this, "会话内容", "Conversation") + " (" + bd.conversationCount + ")", p);
        chipScroll.addView(chipRow);
        card.addView(chipScroll);

        addGap(card, 10);

        List<BotContextModel.ContextItem> items = snap.items;
        int rendered = 0;
        for (BotContextModel.ContextItem item : items) {
            if (!"all".equals(mSelectedCategory) && !mSelectedCategory.equals(item.category)) continue;
            if (rendered > 0) addGap(card, 8);
            card.addView(buildItemRow(item, p, zh));
            rendered++;
        }

        if (rendered == 0) {
            TextView empty = new TextView(this);
            empty.setText(Localize.t(this, "该分类下暂无上下文内容", "No context items in this category"));
            empty.setTextColor(p.textMuted);
            empty.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
            empty.setPadding(0, UiChrome.dp(this, 8), 0, UiChrome.dp(this, 4));
            card.addView(empty);
        }

        return card;
    }

    private LinearLayout buildItemRow(BotContextModel.ContextItem item, UiChrome.Palette p, boolean zh) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(UiChrome.dp(this, 12), UiChrome.dp(this, 10), UiChrome.dp(this, 12), UiChrome.dp(this, 10));
        box.setBackground(UiChrome.roundRect(p.bgSurface2, UiChrome.dp(this, 12), p.border, Math.max(1, UiChrome.dp(this, 0.8f))));

        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);

        View dot = new View(this);
        int dotSize = UiChrome.dp(this, 8);
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(dotSize, dotSize);
        dlp.rightMargin = UiChrome.dp(this, 8);
        GradientDrawable dBg = new GradientDrawable();
        dBg.setShape(GradientDrawable.OVAL);
        dBg.setColor(categoryColor(item.category));
        dot.setBackground(dBg);
        top.addView(dot, dlp);

        TextView titleTv = new TextView(this);
        titleTv.setText(item.title.isEmpty() ? BotContextModel.categoryLabel(item.category, zh) : item.title);
        titleTv.setTextColor(p.textPrimary);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        titleTv.setTypeface(Typeface.DEFAULT_BOLD);
        titleTv.setSingleLine(true);
        titleTv.setEllipsize(TextUtils.TruncateAt.END);
        titleTv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        top.addView(titleTv);

        TextView tokTv = new TextView(this);
        tokTv.setText(BotContextModel.formatTokens(item.tokens) + " tok");
        tokTv.setTextColor(p.textSecondary);
        tokTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        tokTv.setTypeface(Typeface.DEFAULT_BOLD);
        top.addView(tokTv);
        box.addView(top);

        if (!item.preview.isEmpty()) {
            TextView prevTv = new TextView(this);
            prevTv.setText(item.preview);
            prevTv.setTextColor(p.textSecondary);
            prevTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            prevTv.setMaxLines(3);
            prevTv.setEllipsize(TextUtils.TruncateAt.END);
            prevTv.setPadding(0, UiChrome.dp(this, 4), 0, 0);
            box.addView(prevTv);
        }

        box.setOnClickListener(v -> showItemDetailDialog(item, p, zh));
        return box;
    }

    private void showItemDetailDialog(BotContextModel.ContextItem item, UiChrome.Palette p, boolean zh) {
        String title = item.title.isEmpty() ? BotContextModel.categoryLabel(item.category, zh) : item.title;
        String meta = BotContextModel.categoryLabel(item.category, zh)
                + " · " + BotContextModel.formatTokens(item.tokens) + " tokens"
                + " · " + item.charCount + (zh ? " 字符" : " chars")
                + (item.truncated ? (zh ? "（已截断）" : " (truncated)") : "");
        String bodyText = item.content.isEmpty() ? item.preview : item.content;
        RokBotSheet.showContentViewer(
                this,
                title,
                meta,
                bodyText,
                Localize.t(this, "复制内容", "Copy"),
                Localize.t(this, "已复制内容", "Copied"),
                Localize.t(this, "关闭", "Close"));
    }

    private void confirmForceCompact(BotContextModel.ContextSnapshot snap) {
        if (mCompacting) return;
        if (snap.workers != null && !snap.workers.isEmpty()) {
            String[] items = new String[] {
                    Localize.t(this, "仅压缩主线程", "Compact main only"),
                    Localize.t(this, "仅压缩子线程", "Compact workers only"),
                    Localize.t(this, "压缩主线程并清理空闲子线程", "Compact main & reset idle workers")
            };
            new android.app.AlertDialog.Builder(this)
                    .setTitle(Localize.t(this, "选择压缩范围", "Choose Compaction Scope"))
                    .setItems(items, (dialog, which) -> {
                        if (which == 0) executeForceCompact("main", null);
                        else if (which == 1) executeForceCompact("workers", null);
                        else if (which == 2) executeForceCompact("all", Boolean.TRUE);
                    })
                    .setNegativeButton(Localize.t(this, "取消", "Cancel"), null)
                    .show();
            return;
        }
        String msg = snap.isRunning
                ? Localize.t(this,
                        "当前 Bot 正在执行任务。强制压缩将立即中断当前任务并生成上下文摘要（原始对话记录会保留，会消耗少量模型 Token）。确定继续吗？",
                        "This Bot is currently running. Force compaction will interrupt the active task and summarize the context (original transcript is preserved). Continue?")
                : Localize.t(this,
                        "将忽略后端自动压缩阈值与空闲等待时间，立即对此 Bot 执行上下文摘要压缩（原始对话记录会保留，会消耗少量模型 Token）。确定压缩吗？",
                        "This ignores the auto-compaction threshold and idle wait, and compacts this Bot's context immediately (original transcript is preserved). Continue?");

        RokBotSheet.showConfirm(
                this,
                Localize.t(this, "手动强制压缩上下文？", "Force Compact Context?"),
                msg,
                Localize.t(this, "立即压缩", "Compact Now"),
                true,
                () -> executeForceCompact(null, null));
    }

    private void executeForceCompact(String scope, Boolean resetIdleWorkers) {
        if (mCompacting || mAgentId.isEmpty()) return;
        mCompacting = true;
        render();
        mStatusLine.setText(Localize.t(this, "正在强制压缩上下文…", "Compacting context…"));

        new Thread(() -> {
            try {
                JSONObject res = HostApiClient.compactAgentContext(this, mAgentId, true, scope, resetIdleWorkers);
                BotProfileCardBridge.invalidateCache();
                if (mDestroyed) return;
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mCompacting = false;
                    String msg = UiChrome.jsonStr(res, "message");
                    if (msg.isEmpty()) {
                        if ("workers".equals(scope)) msg = Localize.t(this, "全部子线程已压缩", "All workers compacted");
                        else if ("all".equals(scope)) msg = Localize.t(this, "主线程已压缩并清理空闲子线程", "Main compacted & idle workers reset");
                        else msg = Localize.t(this, "上下文已压缩", "Context compacted");
                    }
                    if ("all".equals(scope)) mSelectedWorkerId = null;
                    Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
                    JSONObject freshSnap = res != null ? res.optJSONObject("snapshot") : null;
                    if (freshSnap != null) {
                        mSnapshot = BotContextModel.parseSnapshot(freshSnap);
                        mStatusLine.setText("");
                        render();
                    } else {
                        reload();
                    }
                });
            } catch (Throwable err) {
                if (mDestroyed) return;
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mCompacting = false;
                    String msg = Localize.t(this, "压缩失败: ", "Compaction failed: ") + err.getMessage();
                    mStatusLine.setText(msg);
                    Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
                    render();
                });
            }
        }, "BotContextCompact").start();
    }

    private void addFilterChip(LinearLayout row, String categoryKey, String label, UiChrome.Palette p) {
        boolean active = categoryKey.equals(mSelectedCategory);
        TextView chip = new TextView(this);
        chip.setText(label);
        chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        chip.setTypeface(active ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        chip.setTextColor(active ? p.accentText : p.textSecondary);
        chip.setPadding(UiChrome.dp(this, 12), UiChrome.dp(this, 6), UiChrome.dp(this, 12), UiChrome.dp(this, 6));
        chip.setBackground(UiChrome.roundRect(active ? p.accent : p.bgSurface2, UiChrome.dp(this, 16),
                active ? 0 : p.border, active ? 0 : Math.max(1, UiChrome.dp(this, 0.8f))));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.rightMargin = UiChrome.dp(this, 8);
        chip.setLayoutParams(lp);
        chip.setOnClickListener(v -> {
            mSelectedCategory = categoryKey;
            render();
        });
        row.addView(chip);
    }

    private TextView makeSegmentTab(String label, boolean active, UiChrome.Palette p, View.OnClickListener onClick) {
        TextView tv = new TextView(this);
        tv.setText(label);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        tv.setTypeface(active ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        tv.setTextColor(active ? p.textPrimary : p.textMuted);
        tv.setPadding(UiChrome.dp(this, 10), UiChrome.dp(this, 4), UiChrome.dp(this, 10), UiChrome.dp(this, 4));
        if (active) {
            tv.setBackground(UiChrome.roundRect(p.bgCard, UiChrome.dp(this, 10), p.border, Math.max(1, UiChrome.dp(this, 0.5f))));
        } else {
            tv.setBackground(null);
        }
        tv.setOnClickListener(onClick);
        return tv;
    }

    private void addLegendRow(LinearLayout parent, int dotColor, String categoryKey, String label, long tokens, int count, UiChrome.Palette p) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, UiChrome.dp(this, 3), 0, UiChrome.dp(this, 3));
        if (categoryKey != null && !categoryKey.isEmpty()) {
            row.setOnClickListener(v -> {
                mSelectedCategory = categoryKey;
                render();
            });
        }

        View dot = new View(this);
        int sz = UiChrome.dp(this, 8);
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(sz, sz);
        dlp.rightMargin = UiChrome.dp(this, 8);
        GradientDrawable dBg = new GradientDrawable();
        dBg.setShape(GradientDrawable.RECTANGLE);
        dBg.setCornerRadius(UiChrome.dp(this, 2));
        dBg.setColor(dotColor);
        dot.setBackground(dBg);
        row.addView(dot, dlp);

        TextView lbl = new TextView(this);
        lbl.setText(count >= 0 ? (label + " (" + count + ")") : label);
        lbl.setTextColor(p.textSecondary);
        lbl.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        lbl.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row.addView(lbl);

        TextView val = new TextView(this);
        val.setText(BotContextModel.formatTokens(tokens));
        val.setTextColor(p.textPrimary);
        val.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        val.setTypeface(Typeface.DEFAULT_BOLD);
        row.addView(val);

        parent.addView(row);
    }

    private TextView makeBadge(String text, int color, UiChrome.Palette p) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(color);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setPadding(UiChrome.dp(this, 8), UiChrome.dp(this, 3), UiChrome.dp(this, 8), UiChrome.dp(this, 3));
        int bg = (color & 0x00FFFFFF) | (p.dark ? 0x2A000000 : 0x18000000);
        tv.setBackground(UiChrome.roundRect(bg, UiChrome.dp(this, 10), 0, 0));
        return tv;
    }

    private LinearLayout buildLegacySlimCard(BotContextModel.LegacyToolBloat bloat, UiChrome.Palette p, boolean zh) {
        LinearLayout card = UiChrome.makeCard(this, p);
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);

        LinearLayout info = new LinearLayout(this);
        info.setOrientation(LinearLayout.VERTICAL);
        info.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView title = new TextView(this);
        title.setText(Localize.t(this, "旧工具上下文瘦身", "Slim Tool History"));
        title.setTextColor(p.textPrimary);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        info.addView(title);

        TextView sub = new TextView(this);
        sub.setText(zh
                ? ("历史工具记录 " + bloat.toolEntries + " 条（占比 " + Math.round(bloat.toolSharePercent) + "%）· 仅归档模型上下文，保留聊天记录")
                : (bloat.toolEntries + " tool entries (" + Math.round(bloat.toolSharePercent) + "% share) · keeps visual chat intact"));
        sub.setTextColor(p.textMuted);
        sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        sub.setPadding(0, UiChrome.dp(this, 3), UiChrome.dp(this, 8), 0);
        info.addView(sub);
        row.addView(info);

        TextView slimBtn = UiChrome.makePillButton(
                this,
                mSlimming ? Localize.t(this, "瘦身中…", "Slimming…") : Localize.t(this, "瘦身旧上下文", "Slim"),
                false,
                p,
                v -> executeSlimContext());
        slimBtn.setEnabled(!mSlimming);
        if (mSlimming) slimBtn.setAlpha(0.55f);
        row.addView(slimBtn);
        card.addView(row);
        return card;
    }

    private LinearLayout buildWorkerContextsCard(List<BotContextModel.WorkerSnapshot> workers, UiChrome.Palette p, boolean zh) {
        LinearLayout card = UiChrome.makeCard(this, p);
        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = new TextView(this);
        title.setText(Localize.t(this, "工作子线程上下文", "Worker Contexts"));
        title.setTextColor(p.textPrimary);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        header.addView(title);

        TextView cnt = new TextView(this);
        cnt.setText(String.valueOf(workers.size()));
        cnt.setTextColor(p.textMuted);
        cnt.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        header.addView(cnt);
        card.addView(header);

        for (BotContextModel.WorkerSnapshot w : workers) {
            addGap(card, 8);
            LinearLayout box = new LinearLayout(this);
            box.setOrientation(LinearLayout.VERTICAL);
            box.setPadding(UiChrome.dp(this, 10), UiChrome.dp(this, 10), UiChrome.dp(this, 10), UiChrome.dp(this, 10));
            box.setBackground(UiChrome.roundRect(p.bgSurface2, UiChrome.dp(this, 10), p.border, Math.max(1, UiChrome.dp(this, 0.5f))));

            LinearLayout top = new LinearLayout(this);
            top.setOrientation(LinearLayout.HORIZONTAL);
            top.setGravity(Gravity.CENTER_VERTICAL);

            View dot = new View(this);
            int dotColor = "running".equals(w.status) ? p.success : ("error".equals(w.status) ? p.danger : p.textMuted);
            LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(UiChrome.dp(this, 7), UiChrome.dp(this, 7));
            dlp.rightMargin = UiChrome.dp(this, 6);
            GradientDrawable gd = new GradientDrawable();
            gd.setShape(GradientDrawable.OVAL);
            gd.setColor(dotColor);
            dot.setBackground(gd);
            top.addView(dot, dlp);

            TextView nameTv = new TextView(this);
            nameTv.setText(w.promptPreview.isEmpty() ? w.subagentType : w.promptPreview);
            nameTv.setTextColor(p.textPrimary);
            nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            nameTv.setSingleLine(true);
            nameTv.setEllipsize(TextUtils.TruncateAt.END);
            nameTv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            top.addView(nameTv);

            if (w.isSticky) {
                TextView sticky = makeBadge("Sticky", p.blueAccent, p);
                LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                slp.leftMargin = UiChrome.dp(this, 6);
                top.addView(sticky, slp);
            }
            box.addView(top);

            int cachePct = (int) Math.round(w.cacheHitRatio * 100.0);
            String utSuffix = "";
            if (w.usageTotals != null) {
                String costPart = w.usageTotals.costUsd != null
                        ? String.format(Locale.US, " ($%.4f)", w.usageTotals.costUsd) : "";
                utSuffix = " · " + BotContextModel.formatTokens(w.usageTotals.total) + costPart;
            }
            String metaStr = (w.model.isEmpty() ? w.subagentType : w.model)
                    + " · " + (zh ? (w.stepsCompleted + " 步") : (w.stepsCompleted + " steps"))
                    + (cachePct > 0 ? (" · cache " + cachePct + "%") : "")
                    + utSuffix
                    + " · " + BotContextModel.formatTokens(w.usedTokens) + "/" + BotContextModel.formatTokens(w.contextWindowTokens)
                    + " (" + Math.round(w.usagePercent) + "%)";
            TextView metaTv = new TextView(this);
            metaTv.setText(metaStr);
            metaTv.setTextColor(p.textMuted);
            metaTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
            metaTv.setPadding(0, UiChrome.dp(this, 4), 0, UiChrome.dp(this, 4));
            box.addView(metaTv);

            RokBotProgressBar bar = new RokBotProgressBar(this);
            bar.setProgressFraction((float) Math.min(1.0, Math.max(0.0, w.usagePercent / 100.0)));
            bar.setFillColor(w.usagePercent >= 90 ? p.danger : (w.usagePercent >= 75 ? p.warning : p.success));
            bar.setTrackColor(p.bgCard);
            box.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, UiChrome.dp(this, 4)));

            LinearLayout actions = new LinearLayout(this);
            actions.setOrientation(LinearLayout.HORIZONTAL);
            actions.setGravity(Gravity.END);
            actions.setPadding(0, UiChrome.dp(this, 8), 0, 0);

            boolean isBusy = w.subagentId.equals(mBusyWorkerId);
            boolean canCompact = !"running".equals(w.status) && !"archived".equals(w.status);
            TextView cmpBtn = UiChrome.makePillButton(this, Localize.t(this, "压缩", "Compact"), false, p, v -> executeCompactWorker(w.subagentId));
            cmpBtn.setEnabled(canCompact && !isBusy && mBusyWorkerId == null);
            if (!cmpBtn.isEnabled()) cmpBtn.setAlpha(0.45f);
            LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            clp.rightMargin = UiChrome.dp(this, 8);
            actions.addView(cmpBtn, clp);

            TextView rstBtn = UiChrome.makePillButton(this, Localize.t(this, "重置", "Reset"), false, p, v -> executeResetWorker(w.subagentId));
            rstBtn.setEnabled(!isBusy && mBusyWorkerId == null);
            if (!rstBtn.isEnabled()) rstBtn.setAlpha(0.45f);
            actions.addView(rstBtn);

            box.addView(actions);
            card.addView(box);
        }
        return card;
    }

    private void executeSlimContext() {
        if (mSlimming) return;
        mSlimming = true;
        render();
        new Thread(() -> {
            try {
                JSONObject res = HostApiClient.slimAgentContext(this, mAgentId);
                JSONObject snapJson = res.optJSONObject("snapshot");
                BotContextModel.ContextSnapshot next = snapJson != null ? BotContextModel.parseSnapshot(snapJson) : null;
                boolean slimmed = res.optBoolean("slimmed", false);
                if (mDestroyed) return;
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mSlimming = false;
                    Toast.makeText(this, slimmed ? Localize.t(this, "旧工具上下文已瘦身归档", "Tool history slimmed") : Localize.t(this, "当前上下文已足够精简", "Context is already slim"), Toast.LENGTH_SHORT).show();
                    if (next != null) { mSnapshot = next; render(); } else reload();
                });
            } catch (Throwable err) {
                if (mDestroyed) return;
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mSlimming = false;
                    Toast.makeText(this, Localize.t(this, "瘦身失败: ", "Slim failed: ") + err.getMessage(), Toast.LENGTH_SHORT).show();
                    render();
                });
            }
        }, "BotContextSlim").start();
    }

    private void executeCompactWorker(String subagentId) {
        if (mBusyWorkerId != null) return;
        mBusyWorkerId = subagentId;
        render();
        new Thread(() -> {
            try {
                JSONObject res = HostApiClient.compactWorkerContext(this, mAgentId, subagentId);
                JSONObject snapJson = res.optJSONObject("snapshot");
                BotContextModel.ContextSnapshot next = snapJson != null ? BotContextModel.parseSnapshot(snapJson) : null;
                boolean compacted = res.optBoolean("compacted", false);
                if (mDestroyed) return;
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mBusyWorkerId = null;
                    Toast.makeText(this, compacted ? Localize.t(this, "子线程上下文已压缩", "Worker context compacted") : Localize.t(this, "子线程消息较短，无需压缩", "Worker history too short"), Toast.LENGTH_SHORT).show();
                    if (next != null) { mSnapshot = next; render(); } else reload();
                });
            } catch (Throwable err) {
                if (mDestroyed) return;
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mBusyWorkerId = null;
                    Toast.makeText(this, Localize.t(this, "子线程压缩失败: ", "Worker compact failed: ") + err.getMessage(), Toast.LENGTH_SHORT).show();
                    render();
                });
            }
        }, "WorkerContextCompact").start();
    }

    private void executeResetWorker(String subagentId) {
        if (mBusyWorkerId != null) return;
        mBusyWorkerId = subagentId;
        render();
        new Thread(() -> {
            try {
                JSONObject res = HostApiClient.resetWorkerContext(this, mAgentId, subagentId);
                JSONObject snapJson = res.optJSONObject("snapshot");
                BotContextModel.ContextSnapshot next = snapJson != null ? BotContextModel.parseSnapshot(snapJson) : null;
                if (mDestroyed) return;
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mBusyWorkerId = null;
                    Toast.makeText(this, Localize.t(this, "子线程上下文已重置", "Worker context reset"), Toast.LENGTH_SHORT).show();
                    if (next != null) { mSnapshot = next; render(); } else reload();
                });
            } catch (Throwable err) {
                if (mDestroyed) return;
                mMain.post(() -> {
                    if (mDestroyed) return;
                    mBusyWorkerId = null;
                    Toast.makeText(this, Localize.t(this, "重置失败: ", "Reset failed: ") + err.getMessage(), Toast.LENGTH_SHORT).show();
                    render();
                });
            }
        }, "WorkerContextReset").start();
    }

    private static int categoryColor(String category) {
        if ("system".equals(category)) return 0xFF9333EA;
        if ("tools".equals(category)) return 0xFF0EA5E9;
        if ("tool_results".equals(category)) return 0xFFEA580C;
        return 0xFF4F46E5;
    }

    private void addGap(LinearLayout parent, int dp) {
        View v = new View(this);
        v.setLayoutParams(new LinearLayout.LayoutParams(1, UiChrome.dp(this, dp)));
        parent.addView(v);
    }

    @Override
    public void finish() {
        super.finish();
        UiChrome.applyExitTransition(this);
    }
}
