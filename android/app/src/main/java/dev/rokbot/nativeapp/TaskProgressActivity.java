package dev.rokbot.nativeapp;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Typeface;
import android.graphics.drawable.RippleDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.Executor;

/**
 * Native Android 3-layer Task Progress screen.
 * Opens either for a specific Bot (from the chat progress overlay / Bot Profile pill)
 * or as the Global Multi-Bot Task Board (when launched without EXTRA_AGENT_ID).
 */
public class TaskProgressActivity extends Activity {
    public static final String EXTRA_AGENT_ID = "agentId";
    public static final String EXTRA_AGENT_NAME = "agentName";

    interface TaskMutator {
        JSONObject mutate(String agentId, JSONObject body) throws Exception;
    }

    private static final long UNDO_BANNER_TIMEOUT_MS = 6500L;

    private String mSelectedAgentId = "";
    private String mSelectedAgentName = "";
    private View mRefreshBtn;
    private LinearLayout mBody;
    private TextView mStatusLine;
    private FrameLayout mUndoBanner;
    private TextView mUndoMessageView;
    private TextView mUndoActionBtn;
    private boolean mLoading = false;
    private final Handler mMain = new Handler(Looper.getMainLooper());
    private final Set<String> mExpandedTaskKeys = new HashSet<>();
    private TaskProgressModel.UndoTaskMutation mPendingUndo;
    private final Runnable mAutoHideUndo = this::hideUndoBanner;
    private Executor mIoExecutor = runnable -> new Thread(runnable, "rokbot-task-progress").start();
    private TaskMutator mTaskMutator = (agentId, body) -> HostApiClient.mutateAgentTask(this, agentId, body);
    private List<TaskProgressModel.BotOverviewItem> mOverview = new ArrayList<>();
    private TaskProgressModel.AgentProgressSnapshot mSnapshot;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        UiChrome.applyThemeBeforeCreate(this);
        UiChrome.prepareWindow(this);
        super.onCreate(savedInstanceState);
        Intent intent = getIntent();
        if (intent != null) {
            String id = intent.getStringExtra(EXTRA_AGENT_ID);
            String name = intent.getStringExtra(EXTRA_AGENT_NAME);
            if (id != null) mSelectedAgentId = id.trim();
            if (name != null) mSelectedAgentName = name.trim();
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

        mRefreshBtn = UiChrome.makeVectorIconButton(this, "refresh", "refresh_tasks", p, v -> reload());
        String title = mSelectedAgentName.isEmpty()
                ? Localize.t(this, "Bot 任务进度", "Bot Task Progress")
                : (mSelectedAgentName + " · " + Localize.t(this, "任务进度", "Tasks"));
        root.addView(UiChrome.makeHeaderBar(this, title, p, v -> finish(), mRefreshBtn));

        mStatusLine = new TextView(this);
        mStatusLine.setTextColor(p.textSecondary);
        mStatusLine.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        mStatusLine.setPadding(UiChrome.dp(this, 4), UiChrome.dp(this, 4), UiChrome.dp(this, 4), UiChrome.dp(this, 10));
        root.addView(mStatusLine);

        FrameLayout bodyFrame = new FrameLayout(this);
        ScrollView scroll = new ScrollView(this);
        mBody = new LinearLayout(this);
        mBody.setOrientation(LinearLayout.VERTICAL);
        mBody.setPadding(0, 0, 0, UiChrome.dp(this, 68));
        scroll.addView(mBody);
        bodyFrame.addView(scroll, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        mUndoBanner = buildUndoBanner(p);
        mUndoBanner.setVisibility(View.GONE);
        FrameLayout.LayoutParams undoLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM);
        undoLp.setMargins(UiChrome.dp(this, 2), 0, UiChrome.dp(this, 2), UiChrome.dp(this, 4));
        bodyFrame.addView(mUndoBanner, undoLp);

        root.addView(bodyFrame, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);
        UiChrome.applyRootInsets(this, root);
    }

    void bindSnapshotForTest(String agentId, TaskProgressModel.AgentProgressSnapshot snap,
                             TaskMutator mutator, Executor ioExecutor) {
        mSelectedAgentId = agentId != null ? agentId : "";
        mSnapshot = snap;
        if (mutator != null) mTaskMutator = mutator;
        if (ioExecutor != null) mIoExecutor = ioExecutor;
        mLoading = false;
        render();
    }

    private void reload() {
        if (mLoading) return;
        mLoading = true;
        UiChrome.setIconButtonBusy(mRefreshBtn, true);
        mStatusLine.setText(Localize.t(this, "正在同步任务进度…", "Syncing task progress…"));

        new Thread(() -> {
            try {
                JSONObject ovJson = HostApiClient.getTasksOverview(this);
                List<TaskProgressModel.BotOverviewItem> overview = TaskProgressModel.parseOverview(ovJson);
                String targetId = mSelectedAgentId;
                if (targetId.isEmpty() && !overview.isEmpty()) {
                    for (TaskProgressModel.BotOverviewItem item : overview) {
                        if (item.openTaskCount > 0 || item.runningWorkerCount > 0 || item.isRunning) {
                            targetId = item.agentId;
                            break;
                        }
                    }
                    if (targetId.isEmpty()) targetId = overview.get(0).agentId;
                }
                TaskProgressModel.AgentProgressSnapshot snap = null;
                if (!targetId.isEmpty()) {
                    JSONObject snapJson = HostApiClient.getAgentTaskProgress(this, targetId);
                    snap = TaskProgressModel.parseSnapshot(snapJson);
                }
                final String finalTarget = targetId;
                final TaskProgressModel.AgentProgressSnapshot finalSnap = snap;
                mMain.post(() -> {
                    mOverview = overview;
                    mSelectedAgentId = finalTarget;
                    mSnapshot = finalSnap;
                    mLoading = false;
                    UiChrome.setIconButtonBusy(mRefreshBtn, false);
                    render();
                });
            } catch (Throwable err) {
                mMain.post(() -> {
                    mLoading = false;
                    UiChrome.setIconButtonBusy(mRefreshBtn, false);
                    String msg = Localize.t(this, "加载失败: ", "Load failed: ") + err.getMessage();
                    mStatusLine.setText(msg);
                    Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
                    if (mSnapshot == null) {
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
        }).start();
    }

    private void render() {
        boolean zh = Localize.isChinese(this);
        UiChrome.Palette p = UiChrome.palette(this);
        mBody.removeAllViews();

        LinearLayout capsuleGroup = UiChrome.makeRowGroup(this, p);
        LinearLayout capsuleRow = new LinearLayout(this);
        capsuleRow.setOrientation(LinearLayout.HORIZONTAL);
        capsuleRow.setGravity(Gravity.CENTER_VERTICAL);
        capsuleRow.setPadding(UiChrome.dp(this, 16), UiChrome.dp(this, 12), UiChrome.dp(this, 14), UiChrome.dp(this, 12));

        LinearLayout capCopy = new LinearLayout(this);
        capCopy.setOrientation(LinearLayout.VERTICAL);
        TextView capTitle = new TextView(this);
        capTitle.setText(zh ? "显示顶部任务进度胶囊" : "Show Task Progress Capsule");
        capTitle.setTextColor(p.textPrimary);
        capTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        capCopy.addView(capTitle);

        TextView capSub = new TextView(this);
        capSub.setText(zh ? "默认关闭；开启后在单聊/群聊顶栏显示悬浮进度胶囊" : "Off by default; show floating capsule in chat header");
        capSub.setTextColor(p.textSecondary);
        capSub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        capSub.setPadding(0, UiChrome.dp(this, 2), 0, 0);
        capCopy.addView(capSub);
        capsuleRow.addView(capCopy, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        UiChrome.RokBotSwitchView capsuleSw = UiChrome.makeRokBotSwitch(this, p);
        capsuleSw.setChecked(Storage.isTaskCapsuleEnabled(this));
        capsuleSw.setOnCheckedChangeListener((buttonView, isChecked) -> {
            Storage.setTaskCapsuleEnabled(this, isChecked);
            TaskProgressOverlay.onTaskCapsulePreferenceChanged();
        });
        LinearLayout.LayoutParams capSwLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        capSwLp.leftMargin = UiChrome.dp(this, 10);
        capsuleRow.addView(capsuleSw, capSwLp);
        capsuleRow.setOnClickListener(v -> capsuleSw.toggle());
        capsuleGroup.addView(capsuleRow);
        LinearLayout.LayoutParams capGrpLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        capGrpLp.bottomMargin = UiChrome.dp(this, 12);
        mBody.addView(capsuleGroup, capGrpLp);

        if (!mOverview.isEmpty()) {
            HorizontalScrollView botBarScroll = new HorizontalScrollView(this);
            botBarScroll.setHorizontalScrollBarEnabled(false);
            LinearLayout botBar = new LinearLayout(this);
            botBar.setOrientation(LinearLayout.HORIZONTAL);
            for (TaskProgressModel.BotOverviewItem bot : mOverview) {
                boolean selected = bot.agentId.equals(mSelectedAgentId);
                String chipLabel = bot.name + (bot.openTaskCount > 0 ? " (" + bot.openTaskCount + ")" : "");
                TextView chip = UiChrome.makePillButton(this, chipLabel, selected, p, v -> {
                    mSelectedAgentId = bot.agentId;
                    mSelectedAgentName = bot.name;
                    mExpandedTaskKeys.clear();
                    hideUndoBanner();
                    reload();
                });
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                lp.rightMargin = UiChrome.dp(this, 8);
                botBar.addView(chip, lp);
            }
            botBarScroll.addView(botBar);
            LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            slp.bottomMargin = UiChrome.dp(this, 12);
            mBody.addView(botBarScroll, slp);
        }

        if (mSnapshot == null) {
            mStatusLine.setText(zh ? "暂无选中的 Bot 任务数据" : "No Bot selected");
            return;
        }

        String summary = TaskProgressModel.formatStripSummary(mSnapshot, zh);
        mStatusLine.setText(summary.isEmpty() ? (zh ? "当前空闲" : "Idle") : summary);

        // Quick action bar
        LinearLayout actions = new LinearLayout(this);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        alp.bottomMargin = UiChrome.dp(this, 12);

        TextView nudgeBtn = UiChrome.makePillButton(this, zh ? "催看进度" : "Ask Update", true, p, v -> doNudge("status", ""));
        TextView resumeBtn = UiChrome.makePillButton(this, zh ? "继续推进" : "Resume", false, p, v -> doNudge("resume", ""));
        TextView proactiveBtn = UiChrome.makePillButton(this, zh ? "主动互动" : "Proactive", false, p, v -> {
            Intent i = new Intent(this, ProactiveSettingsActivity.class);
            i.putExtra(ProactiveSettingsActivity.EXTRA_AGENT_ID, mSelectedAgentId);
            i.putExtra(ProactiveSettingsActivity.EXTRA_AGENT_NAME, mSnapshot.name);
            startActivity(i);
        });
        TextView computerBtn = UiChrome.makePillButton(this, zh ? "电脑" : "Computer", false, p,
                v -> startActivity(new Intent(this, ComputersActivity.class)));

        LinearLayout.LayoutParams gap = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        gap.leftMargin = UiChrome.dp(this, 8);
        actions.addView(nudgeBtn);
        actions.addView(resumeBtn, gap);
        actions.addView(proactiveBtn, gap);
        actions.addView(computerBtn, gap);
        HorizontalScrollView actScroll = new HorizontalScrollView(this);
        actScroll.setHorizontalScrollBarEnabled(false);
        actScroll.addView(actions);
        mBody.addView(actScroll, alp);

        // Layer 2: Tracked Tasks card
        LinearLayout tasksCard = UiChrome.makeCard(this, p);
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        clp.bottomMargin = UiChrome.dp(this, 14);

        LinearLayout taskHead = new LinearLayout(this);
        taskHead.setOrientation(LinearLayout.HORIZONTAL);
        taskHead.setGravity(Gravity.CENTER_VERTICAL);
        TextView taskHeading = new TextView(this);
        taskHeading.setText(zh ? "当前任务" : "Current Tasks");
        taskHeading.setTextColor(p.textPrimary);
        taskHeading.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        taskHeading.setTypeface(Typeface.DEFAULT_BOLD);
        taskHead.addView(taskHeading, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView addStepBtn = UiChrome.makePillButton(this, zh ? "+ 添加步骤" : "+ Add", false, p, v -> showAddTaskDialog());
        taskHead.addView(addStepBtn);
        tasksCard.addView(taskHead);

        boolean hasRunningWorker = false;
        for (TaskProgressModel.WorkerItem w : mSnapshot.workers) {
            if (w != null && "running".equals(w.status)) {
                hasRunningWorker = true;
                break;
            }
        }
        List<TaskProgressModel.TaskItem> currentTasks = TaskProgressModel.filterCurrentTasks(
                mSnapshot.tasks, mSnapshot.isRunning, hasRunningWorker, System.currentTimeMillis());

        if (currentTasks.isEmpty()) {
            TextView empty = new TextView(this);
            empty.setText(zh ? "当前暂无进行中的任务" : "No active tasks");
            empty.setTextColor(p.textSecondary);
            empty.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            empty.setPadding(0, UiChrome.dp(this, 10), 0, 0);
            tasksCard.addView(empty);
        } else {
            TextView taskHint = new TextView(this);
            taskHint.setText(zh ? "点击任务展开详情 · 点左侧圆圈可标记完成" : "Tap row for details · Tap circle to mark done");
            taskHint.setTextColor(p.textMuted);
            taskHint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            taskHint.setPadding(0, UiChrome.dp(this, 4), 0, UiChrome.dp(this, 2));
            tasksCard.addView(taskHint);

            for (TaskProgressModel.TaskItem item : currentTasks) {
                String rowId = !item.key.isEmpty() ? item.key : item.title;
                boolean expanded = mExpandedTaskKeys.contains(rowId);
                boolean isDone = "done".equals(item.status);
                boolean isCanceled = "canceled".equals(item.status);
                String displayTitle = item.title.isEmpty() ? item.key : item.title;
                String statusText = TaskProgressModel.statusLabel(item.status, zh);

                LinearLayout rowCard = new LinearLayout(this);
                rowCard.setOrientation(LinearLayout.VERTICAL);
                rowCard.setTag("task_row_" + rowId);
                rowCard.setBackground(UiChrome.roundRect(p.bgSurface2, UiChrome.dp(this, 14),
                        expanded ? p.border : 0, expanded ? Math.max(1, UiChrome.dp(this, 1)) : 0));
                LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                rLp.topMargin = UiChrome.dp(this, 8);

                LinearLayout row = new LinearLayout(this);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setPadding(UiChrome.dp(this, 8), UiChrome.dp(this, 8), UiChrome.dp(this, 12), UiChrome.dp(this, 8));
                row.setContentDescription(displayTitle + " · " + statusText);

                // Dedicated circular checkbox control on the left — distinct from row tap
                FrameLayout checkBtn = new FrameLayout(this);
                checkBtn.setTag("task_check_" + rowId);
                checkBtn.setClickable(true);
                checkBtn.setFocusable(true);
                checkBtn.setContentDescription(TaskProgressModel.resolveTaskCompletionActionLabel(item.status, zh));
                checkBtn.setForeground(new RippleDrawable(
                        ColorStateList.valueOf((p.textPrimary & 0x00FFFFFF) | 0x24000000),
                        null,
                        UiChrome.circle(0xFFFFFFFF, 0, 0)));
                int checkBoxOuter = UiChrome.dp(this, 36);
                LinearLayout.LayoutParams chkOuterLp = new LinearLayout.LayoutParams(checkBoxOuter, checkBoxOuter);
                chkOuterLp.rightMargin = UiChrome.dp(this, 6);

                FrameLayout checkRing = new FrameLayout(this);
                checkRing.setBackground(UiChrome.circle(p.bgCard, p.border, Math.max(1, UiChrome.dp(this, 1))));
                int ringSize = UiChrome.dp(this, 28);
                checkBtn.addView(checkRing, new FrameLayout.LayoutParams(ringSize, ringSize, Gravity.CENTER));

                TaskProgressOverlay.TaskStatusIconView statusIcon =
                        new TaskProgressOverlay.TaskStatusIconView(this, item.status, p);
                int chkSize = UiChrome.dp(this, 18);
                checkRing.addView(statusIcon, new FrameLayout.LayoutParams(chkSize, chkSize, Gravity.CENTER));
                checkBtn.setOnClickListener(v -> {
                    v.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
                    completeTaskWithUndo(item);
                });
                row.addView(checkBtn, chkOuterLp);

                LinearLayout copy = new LinearLayout(this);
                copy.setOrientation(LinearLayout.VERTICAL);
                TextView titleView = new TextView(this);
                titleView.setText(displayTitle);
                titleView.setTextColor(p.textPrimary);
                titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
                titleView.setTypeface(Typeface.DEFAULT_BOLD);
                if (!expanded) {
                    titleView.setMaxLines(2);
                    titleView.setEllipsize(TextUtils.TruncateAt.END);
                }
                if (isDone) titleView.setAlpha(0.72f);
                copy.addView(titleView);

                TextView metaView = new TextView(this);
                String metaText = (!expanded && !item.notes.isEmpty())
                        ? (statusText + " · " + item.notes)
                        : statusText;
                metaView.setText(metaText);
                metaView.setTextColor("for_review".equals(item.status) ? p.warning
                        : ("in_progress".equals(item.status) ? p.blueAccent : p.textSecondary));
                metaView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
                metaView.setPadding(0, UiChrome.dp(this, 2), 0, 0);
                if (!expanded) {
                    metaView.setSingleLine(true);
                    metaView.setEllipsize(TextUtils.TruncateAt.END);
                }
                if (isDone || isCanceled) metaView.setAlpha(0.72f);
                copy.addView(metaView);
                row.addView(copy, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                ExpandChevronView chevron = new ExpandChevronView(this, expanded, p.textMuted);
                int chevSz = UiChrome.dp(this, 18);
                LinearLayout.LayoutParams chevLp = new LinearLayout.LayoutParams(chevSz, chevSz);
                chevLp.leftMargin = UiChrome.dp(this, 8);
                row.addView(chevron, chevLp);

                // Clicking the row itself expands/collapses details instead of silently mutating status
                row.setOnClickListener(v -> {
                    if (mExpandedTaskKeys.contains(rowId)) {
                        mExpandedTaskKeys.remove(rowId);
                    } else {
                        mExpandedTaskKeys.add(rowId);
                    }
                    render();
                });
                rowCard.addView(row);

                if (expanded) {
                    LinearLayout detailBox = new LinearLayout(this);
                    detailBox.setOrientation(LinearLayout.VERTICAL);
                    detailBox.setTag("task_expand_detail_" + rowId);
                    detailBox.setPadding(UiChrome.dp(this, 14), 0, UiChrome.dp(this, 14), UiChrome.dp(this, 12));

                    View divider = new View(this);
                    divider.setBackgroundColor(p.border);
                    LinearLayout.LayoutParams divLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 1);
                    divLp.bottomMargin = UiChrome.dp(this, 10);
                    detailBox.addView(divider, divLp);

                    TextView detailText = new TextView(this);
                    if (!item.notes.isEmpty()) {
                        detailText.setText(item.notes);
                    } else {
                        detailText.setText(zh
                                ? ("当前状态：" + statusText + " · 可在下方标记完成或取消任务")
                                : ("Status: " + statusText + " · Mark done or cancel below"));
                    }
                    detailText.setTextColor(p.textSecondary);
                    detailText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
                    detailBox.addView(detailText);

                    LinearLayout detailActions = new LinearLayout(this);
                    detailActions.setOrientation(LinearLayout.HORIZONTAL);
                    LinearLayout.LayoutParams daLp = new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                    daLp.topMargin = UiChrome.dp(this, 10);

                    TextView completeBtn = makeCompactActionButton(
                            zh ? "标记完成" : "Mark Done",
                            p.accent, p.accentText, 0,
                            v -> completeTaskWithUndo(item));
                    completeBtn.setTag("task_complete_btn_" + rowId);

                    TextView cancelBtn = makeCompactActionButton(
                            zh ? "取消任务" : "Cancel Task",
                            p.bgCard, p.danger, p.border,
                            v -> confirmCancelTask(item));
                    cancelBtn.setTag("task_cancel_btn_" + rowId);

                    detailActions.addView(completeBtn);
                    LinearLayout.LayoutParams cancelLp = new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                    cancelLp.leftMargin = UiChrome.dp(this, 8);
                    detailActions.addView(cancelBtn, cancelLp);
                    detailBox.addView(detailActions, daLp);

                    rowCard.addView(detailBox);
                }

                tasksCard.addView(rowCard, rLp);
            }
        }
        mBody.addView(tasksCard, clp);

        // Layer 3: Live Workers card
        List<TaskProgressModel.WorkerItem> visibleWorkers = new ArrayList<>();
        for (TaskProgressModel.WorkerItem w : mSnapshot.workers) {
            if (w != null && !"turn".equals(w.kind)) visibleWorkers.add(w);
        }
        if (!visibleWorkers.isEmpty()) {
            LinearLayout wCard = UiChrome.makeCard(this, p);
            TextView wHeading = new TextView(this);
            wHeading.setText(zh ? "后台运行子任务" : "Live Background Workers");
            wHeading.setTextColor(p.textPrimary);
            wHeading.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            wHeading.setTypeface(Typeface.DEFAULT_BOLD);
            wCard.addView(wHeading);

            for (TaskProgressModel.WorkerItem w : visibleWorkers) {
                LinearLayout wRow = new LinearLayout(this);
                wRow.setOrientation(LinearLayout.HORIZONTAL);
                wRow.setGravity(Gravity.CENTER_VERTICAL);
                wRow.setPadding(0, UiChrome.dp(this, 10), 0, UiChrome.dp(this, 6));

                LinearLayout wCopy = new LinearLayout(this);
                wCopy.setOrientation(LinearLayout.VERTICAL);
                TextView wTitle = new TextView(this);
                String wTitleText = TaskProgressModel.humanizeProgressText(w.title.isEmpty() ? w.workId : w.title, zh);
                if (wTitleText.isEmpty()) wTitleText = w.workId;
                wTitle.setText("[" + TaskProgressModel.workerKindLabel(w.kind, zh) + "] " + wTitleText);
                wTitle.setTextColor(p.textPrimary);
                wTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
                wCopy.addView(wTitle);

                String wLastAct = TaskProgressModel.humanizeProgressText(w.lastActivity, zh);
                String meta = TaskProgressModel.formatDuration(w.elapsedMs, zh)
                        + " · " + w.toolCallCount + (zh ? " 次调用" : " calls")
                        + (w.stalled ? (zh ? " · 疑似停滞" : " · Stalled") : "")
                        + (wLastAct.isEmpty() ? "" : (" · " + wLastAct));
                TextView wMeta = new TextView(this);
                wMeta.setText(meta);
                wMeta.setTextColor(w.stalled ? p.warning : p.textSecondary);
                wMeta.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
                wCopy.addView(wMeta);
                wRow.addView(wCopy, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                if ("running".equals(w.status)) {
                    TextView abortBtn = new TextView(this);
                    abortBtn.setText(zh ? "中止" : "Abort");
                    abortBtn.setTextColor(p.danger);
                    abortBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
                    abortBtn.setPadding(UiChrome.dp(this, 10), UiChrome.dp(this, 4), UiChrome.dp(this, 10), UiChrome.dp(this, 4));
                    abortBtn.setBackground(UiChrome.roundRect(p.bgSurface2, UiChrome.dp(this, 10), 0, 0));
                    abortBtn.setOnClickListener(v -> doNudge("cancel_worker", w.workId));
                    wRow.addView(abortBtn);
                }
                wCard.addView(wRow);
            }
            mBody.addView(wCard, clp);
        }

        // Layer 3: Activity Timeline + Restorable Finished Tasks
        List<TaskProgressModel.TaskItem> finishedTasks = TaskProgressModel.filterRecentFinishedTasks(mSnapshot.tasks, 8);
        if (!finishedTasks.isEmpty() || !mSnapshot.activity.isEmpty()) {
            LinearLayout aCard = UiChrome.makeCard(this, p);
            TextView aHeading = new TextView(this);
            aHeading.setText(zh ? "最近动态" : "Recent Activity");
            aHeading.setTextColor(p.textPrimary);
            aHeading.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            aHeading.setTypeface(Typeface.DEFAULT_BOLD);
            aCard.addView(aHeading);

            Set<String> finishedKeys = new HashSet<>();
            for (TaskProgressModel.TaskItem fItem : finishedTasks) {
                String fTitle = fItem.title.isEmpty() ? fItem.key : fItem.title;
                finishedKeys.add((fTitle + "|" + fItem.status).toLowerCase(Locale.US));
                boolean isCanceled = "canceled".equals(fItem.status) || "cancelled".equals(fItem.status);

                LinearLayout fRow = new LinearLayout(this);
                fRow.setOrientation(LinearLayout.HORIZONTAL);
                fRow.setGravity(Gravity.CENTER_VERTICAL);
                fRow.setBackground(UiChrome.roundRect(p.bgSurface2, UiChrome.dp(this, 12), 0, 0));
                fRow.setPadding(UiChrome.dp(this, 10), UiChrome.dp(this, 8), UiChrome.dp(this, 10), UiChrome.dp(this, 8));
                LinearLayout.LayoutParams fLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                fLp.topMargin = UiChrome.dp(this, 8);

                TaskProgressOverlay.TaskStatusIconView fIcon =
                        new TaskProgressOverlay.TaskStatusIconView(this, fItem.status, p);
                int fIconSz = UiChrome.dp(this, 16);
                LinearLayout.LayoutParams fiLp = new LinearLayout.LayoutParams(fIconSz, fIconSz);
                fiLp.rightMargin = UiChrome.dp(this, 8);
                fRow.addView(fIcon, fiLp);

                LinearLayout fCopy = new LinearLayout(this);
                fCopy.setOrientation(LinearLayout.VERTICAL);
                TextView fTitleView = new TextView(this);
                fTitleView.setText(fTitle);
                fTitleView.setTextColor(p.textPrimary);
                fTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
                fTitleView.setAlpha(isCanceled ? 0.62f : 0.8f);
                if (isCanceled) {
                    fTitleView.setPaintFlags(fTitleView.getPaintFlags() | Paint.STRIKE_THRU_TEXT_FLAG);
                }
                fCopy.addView(fTitleView);

                TextView fStatusView = new TextView(this);
                fStatusView.setText(TaskProgressModel.statusLabel(fItem.status, zh));
                fStatusView.setTextColor(isCanceled ? p.danger : p.success);
                fStatusView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
                fCopy.addView(fStatusView);
                fRow.addView(fCopy, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                String fId = !fItem.key.isEmpty() ? fItem.key : fItem.title;
                TextView restoreBtn = makeCompactActionButton(
                        zh ? "恢复" : "Restore",
                        p.bgCard, p.textPrimary, p.border,
                        v -> restoreTask(fItem));
                restoreBtn.setTag("task_restore_btn_" + fId);
                LinearLayout.LayoutParams rbLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                rbLp.leftMargin = UiChrome.dp(this, 8);
                fRow.addView(restoreBtn, rbLp);

                aCard.addView(fRow, fLp);
            }

            int start = Math.max(0, mSnapshot.activity.size() - 8);
            for (int i = mSnapshot.activity.size() - 1; i >= start; i--) {
                TaskProgressModel.ActivityStep step = mSnapshot.activity.get(i);
                String formatted = TaskProgressModel.formatActivityLabel(step.label, zh);
                if (formatted.isEmpty()) continue;
                String rawTrim = step.label != null ? step.label.trim() : "";
                boolean duplicatedInFinished = false;
                for (TaskProgressModel.TaskItem fItem : finishedTasks) {
                    String fTitle = fItem.title.isEmpty() ? fItem.key : fItem.title;
                    String expectedRaw = (fTitle + " (" + fItem.status + ")").toLowerCase(Locale.US);
                    if (rawTrim.toLowerCase(Locale.US).equals(expectedRaw)) {
                        duplicatedInFinished = true;
                        break;
                    }
                }
                if (duplicatedInFinished) continue;

                TextView line = new TextView(this);
                line.setText("• " + formatted);
                line.setTextColor(p.textSecondary);
                line.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
                line.setPadding(0, UiChrome.dp(this, 6), 0, 0);
                aCard.addView(line);
            }
            mBody.addView(aCard, clp);
        }
    }

    private void showAddTaskDialog() {
        boolean zh = Localize.isChinese(this);
        UiChrome.Palette p = UiChrome.palette(this);
        EditText input = new EditText(this);
        UiChrome.styleEditText(input, p, this);
        input.setSingleLine(true);
        input.setHint(zh ? "输入任务步骤标题" : "Enter step title");
        LinearLayout wrap = new LinearLayout(this);
        wrap.setOrientation(LinearLayout.VERTICAL);
        wrap.setPadding(UiChrome.dp(this, 20), UiChrome.dp(this, 12), UiChrome.dp(this, 20), UiChrome.dp(this, 4));
        wrap.addView(input);

        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle(zh ? "添加任务步骤" : "Add Task Step")
                .setView(wrap)
                .setNegativeButton(zh ? "取消" : "Cancel", null)
                .setPositiveButton(zh ? "添加" : "Add", (d, w) -> {
                    String title = input.getText() != null ? input.getText().toString().trim() : "";
                    if (!title.isEmpty()) mutateTask("", "create", "queued", title, null);
                })
                .show();
        UiChrome.styleAlertDialog(dialog, this);
    }

    private FrameLayout buildUndoBanner(UiChrome.Palette p) {
        boolean zh = Localize.isChinese(this);
        FrameLayout banner = new FrameLayout(this);
        banner.setTag("task_undo_banner");
        banner.setBackground(UiChrome.roundRect(p.bgCard, UiChrome.dp(this, 16), p.accent, Math.max(1, UiChrome.dp(this, 1))));
        banner.setElevation(UiChrome.dp(this, 6));

        LinearLayout inner = new LinearLayout(this);
        inner.setOrientation(LinearLayout.HORIZONTAL);
        inner.setGravity(Gravity.CENTER_VERTICAL);
        inner.setPadding(UiChrome.dp(this, 14), UiChrome.dp(this, 10), UiChrome.dp(this, 10), UiChrome.dp(this, 10));

        mUndoMessageView = new TextView(this);
        mUndoMessageView.setTextColor(p.textPrimary);
        mUndoMessageView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        mUndoMessageView.setMaxLines(2);
        mUndoMessageView.setEllipsize(TextUtils.TruncateAt.END);
        inner.addView(mUndoMessageView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        mUndoActionBtn = makeCompactActionButton(
                zh ? "撤销" : "Undo",
                p.accent, p.accentText, 0,
                v -> performUndo());
        mUndoActionBtn.setTag("task_undo_btn");
        LinearLayout.LayoutParams uLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        uLp.leftMargin = UiChrome.dp(this, 10);
        inner.addView(mUndoActionBtn, uLp);

        banner.addView(inner, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return banner;
    }

    private TextView makeCompactActionButton(String label, int bgColor, int fgColor, int borderColor, View.OnClickListener onClick) {
        TextView btn = new TextView(this);
        btn.setText(label);
        btn.setTextColor(fgColor);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setGravity(Gravity.CENTER);
        btn.setPadding(UiChrome.dp(this, 12), UiChrome.dp(this, 6), UiChrome.dp(this, 12), UiChrome.dp(this, 6));
        btn.setBackground(UiChrome.roundRect(bgColor, UiChrome.dp(this, 16), borderColor,
                borderColor == 0 ? 0 : Math.max(1, UiChrome.dp(this, 1))));
        btn.setClickable(true);
        btn.setFocusable(true);
        btn.setOnClickListener(onClick);
        return btn;
    }

    private void completeTaskWithUndo(TaskProgressModel.TaskItem item) {
        if (item == null || item.key.isEmpty()) return;
        String displayTitle = item.title.isEmpty() ? item.key : item.title;
        TaskProgressModel.UndoTaskMutation undo = new TaskProgressModel.UndoTaskMutation(
                mSelectedAgentId, item.key, displayTitle, item.status, "done");
        mExpandedTaskKeys.remove(item.key);
        mutateTask(item.key, "update", "done", "", undo);
    }

    private void confirmCancelTask(TaskProgressModel.TaskItem item) {
        if (item == null || item.key.isEmpty()) return;
        boolean zh = Localize.isChinese(this);
        String displayTitle = item.title.isEmpty() ? item.key : item.title;
        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle(zh ? "取消任务" : "Cancel Task")
                .setMessage(TaskProgressModel.buildCancelConfirmMessage(displayTitle, zh))
                .setNegativeButton(zh ? "返回" : "Back", null)
                .setPositiveButton(zh ? "确定取消" : "Cancel Task", (d, w) -> {
                    TaskProgressModel.UndoTaskMutation undo = new TaskProgressModel.UndoTaskMutation(
                            mSelectedAgentId, item.key, displayTitle, item.status, "canceled");
                    mExpandedTaskKeys.remove(item.key);
                    mutateTask(item.key, "update", "canceled", "", undo);
                })
                .show();
        UiChrome.styleAlertDialog(dialog, this);
    }

    private void restoreTask(TaskProgressModel.TaskItem item) {
        if (item == null || item.key.isEmpty()) return;
        boolean zh = Localize.isChinese(this);
        mutateTask(item.key, "update", "in_progress", "", null);
        Toast.makeText(this, zh ? "已恢复到当前任务" : "Restored to Current Tasks", Toast.LENGTH_SHORT).show();
    }

    private void showUndoBanner(TaskProgressModel.UndoTaskMutation undo) {
        if (undo == null || mUndoBanner == null || mUndoMessageView == null) return;
        boolean zh = Localize.isChinese(this);
        mPendingUndo = undo;
        mUndoMessageView.setText(TaskProgressModel.buildUndoBannerMessage(undo, zh));
        if (mUndoActionBtn != null) mUndoActionBtn.setText(zh ? "撤销" : "Undo");
        mUndoBanner.setVisibility(View.VISIBLE);
        mMain.removeCallbacks(mAutoHideUndo);
        mMain.postDelayed(mAutoHideUndo, UNDO_BANNER_TIMEOUT_MS);
    }

    private void hideUndoBanner() {
        mMain.removeCallbacks(mAutoHideUndo);
        mPendingUndo = null;
        if (mUndoBanner != null) mUndoBanner.setVisibility(View.GONE);
    }

    private void performUndo() {
        TaskProgressModel.UndoTaskMutation undo = mPendingUndo;
        if (undo == null || undo.key.isEmpty()) {
            hideUndoBanner();
            return;
        }
        String restoreStatus = TaskProgressModel.resolvePreviousStatusForUndo(undo);
        boolean zh = Localize.isChinese(this);
        hideUndoBanner();
        mutateTask(undo.key, "update", restoreStatus, "", null);
        Toast.makeText(this,
                zh ? ("已恢复任务为「" + TaskProgressModel.statusLabel(restoreStatus, true) + "」")
                        : ("Restored to " + TaskProgressModel.statusLabel(restoreStatus, false)),
                Toast.LENGTH_SHORT).show();
    }

    private void mutateTask(String key, String op, String status, String title, TaskProgressModel.UndoTaskMutation undoAfter) {
        if (mSelectedAgentId.isEmpty()) return;
        final String targetAgent = mSelectedAgentId;
        mIoExecutor.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("op", op);
                if (!key.isEmpty()) body.put("key", key);
                if (!status.isEmpty()) body.put("status", status);
                if (!title.isEmpty()) body.put("title", title);
                JSONObject res = mTaskMutator.mutate(targetAgent, body);
                TaskProgressModel.AgentProgressSnapshot snap = TaskProgressModel.parseSnapshot(res);
                mMain.post(() -> {
                    if (!targetAgent.equals(mSelectedAgentId)) return;
                    if (snap != null) mSnapshot = snap;
                    if (undoAfter != null) {
                        showUndoBanner(undoAfter);
                    }
                    render();
                });
            } catch (Throwable err) {
                mMain.post(() -> Toast.makeText(this, err.getMessage(), Toast.LENGTH_SHORT).show());
            }
        });
    }

    private void doNudge(String kind, String workId) {
        if (mSelectedAgentId.isEmpty()) return;
        Toast.makeText(this, Localize.t(this, "正在请求 Bot 处理…", "Notifying Bot…"), Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("kind", kind);
                if (!workId.isEmpty()) body.put("workId", workId);
                JSONObject res = HostApiClient.nudgeAgentTask(this, mSelectedAgentId, body);
                TaskProgressModel.AgentProgressSnapshot snap = TaskProgressModel.parseSnapshot(res);
                mMain.post(() -> {
                    if (snap != null) mSnapshot = snap;
                    Toast.makeText(this, Localize.t(this, "已更新", "Updated"), Toast.LENGTH_SHORT).show();
                    render();
                });
            } catch (Throwable err) {
                mMain.post(() -> Toast.makeText(this, err.getMessage(), Toast.LENGTH_SHORT).show());
            }
        }).start();
    }

    private static final class ExpandChevronView extends View {
        private final boolean expanded;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

        ExpandChevronView(Context ctx, boolean expanded, int color) {
            super(ctx);
            this.expanded = expanded;
            paint.setColor(color);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeCap(Paint.Cap.ROUND);
            paint.setStrokeJoin(Paint.Join.ROUND);
            paint.setStrokeWidth(Math.max(2.2f, UiChrome.dp(ctx, 1.6f)));
        }

        @Override
        protected void onDraw(Canvas canvas) {
            int w = getWidth(), h = getHeight();
            if (w <= 0 || h <= 0) return;
            float cx = w * 0.5f, cy = h * 0.5f;
            float r = Math.min(w, h) * 0.28f;
            Path p = new Path();
            if (expanded) {
                p.moveTo(cx - r, cy + r * 0.4f);
                p.lineTo(cx, cy - r * 0.5f);
                p.lineTo(cx + r, cy + r * 0.4f);
            } else {
                p.moveTo(cx - r, cy - r * 0.4f);
                p.lineTo(cx, cy + r * 0.5f);
                p.lineTo(cx + r, cy - r * 0.4f);
            }
            canvas.drawPath(p, paint);
        }
    }

    @Override
    protected void onDestroy() {
        mMain.removeCallbacks(mAutoHideUndo);
        super.onDestroy();
    }

    @Override
    public void finish() {
        super.finish();
        UiChrome.applyExitTransition(this);
    }
}
