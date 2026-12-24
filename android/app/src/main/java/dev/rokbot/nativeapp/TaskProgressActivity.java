package dev.rokbot.nativeapp;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Native Android 3-layer Task Progress screen.
 * Opens either for a specific Bot (from the chat progress overlay / Bot Profile pill)
 * or as the Global Multi-Bot Task Board (when launched without EXTRA_AGENT_ID).
 */
public class TaskProgressActivity extends Activity {
    public static final String EXTRA_AGENT_ID = "agentId";
    public static final String EXTRA_AGENT_NAME = "agentName";

    private String mSelectedAgentId = "";
    private String mSelectedAgentName = "";
    private View mRefreshBtn;
    private LinearLayout mBody;
    private TextView mStatusLine;
    private boolean mLoading = false;
    private final Handler mMain = new Handler(Looper.getMainLooper());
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

        ScrollView scroll = new ScrollView(this);
        mBody = new LinearLayout(this);
        mBody.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(mBody);
        root.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);
        UiChrome.applyRootInsets(this, root);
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
            for (TaskProgressModel.TaskItem item : currentTasks) {
                LinearLayout row = new LinearLayout(this);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setBackground(UiChrome.roundRect(p.bgSurface2, UiChrome.dp(this, 14), 0, 0));
                row.setPadding(UiChrome.dp(this, 12), UiChrome.dp(this, 10), UiChrome.dp(this, 12), UiChrome.dp(this, 10));
                LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                rLp.topMargin = UiChrome.dp(this, 8);

                boolean isDone = "done".equals(item.status);
                boolean isCanceled = "canceled".equals(item.status);
                row.setContentDescription(TaskProgressModel.statusLabel(item.status, zh));
                TaskProgressOverlay.TaskStatusIconView statusIcon =
                        new TaskProgressOverlay.TaskStatusIconView(this, item.status, p);
                int chkSize = UiChrome.dp(this, 20);
                LinearLayout.LayoutParams chkLp = new LinearLayout.LayoutParams(chkSize, chkSize);
                chkLp.rightMargin = UiChrome.dp(this, 10);
                row.addView(statusIcon, chkLp);

                LinearLayout copy = new LinearLayout(this);
                copy.setOrientation(LinearLayout.VERTICAL);
                TextView titleView = new TextView(this);
                titleView.setText(item.title.isEmpty() ? item.key : item.title);
                titleView.setTextColor(p.textPrimary);
                titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
                titleView.setTypeface(Typeface.DEFAULT_BOLD);
                if (isDone) titleView.setAlpha(0.72f);
                copy.addView(titleView);
                if (!item.notes.isEmpty()) {
                    TextView notesView = new TextView(this);
                    notesView.setText(item.notes);
                    notesView.setTextColor(p.textSecondary);
                    notesView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
                    if (isDone || isCanceled) notesView.setAlpha(0.72f);
                    copy.addView(notesView);
                }
                row.addView(copy, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                row.setOnClickListener(v -> {
                    String next = isDone ? "in_progress" : "done";
                    mutateTask(item.key, "update", next, "");
                });
                tasksCard.addView(row, rLp);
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

        // Layer 3: Activity Timeline
        if (!mSnapshot.activity.isEmpty()) {
            LinearLayout aCard = UiChrome.makeCard(this, p);
            TextView aHeading = new TextView(this);
            aHeading.setText(zh ? "最近动态" : "Recent Activity");
            aHeading.setTextColor(p.textPrimary);
            aHeading.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            aHeading.setTypeface(Typeface.DEFAULT_BOLD);
            aCard.addView(aHeading);

            int start = Math.max(0, mSnapshot.activity.size() - 8);
            for (int i = mSnapshot.activity.size() - 1; i >= start; i--) {
                TaskProgressModel.ActivityStep step = mSnapshot.activity.get(i);
                String label = TaskProgressModel.humanizeProgressText(step.label, zh);
                if (label.isEmpty()) continue;
                TextView line = new TextView(this);
                line.setText("• " + label);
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
                    if (!title.isEmpty()) mutateTask("", "create", "queued", title);
                })
                .show();
        UiChrome.styleAlertDialog(dialog, this);
    }

    private void mutateTask(String key, String op, String status, String title) {
        if (mSelectedAgentId.isEmpty()) return;
        new Thread(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("op", op);
                if (!key.isEmpty()) body.put("key", key);
                if (!status.isEmpty()) body.put("status", status);
                if (!title.isEmpty()) body.put("title", title);
                JSONObject res = HostApiClient.mutateAgentTask(this, mSelectedAgentId, body);
                TaskProgressModel.AgentProgressSnapshot snap = TaskProgressModel.parseSnapshot(res);
                mMain.post(() -> {
                    if (snap != null) mSnapshot = snap;
                    render();
                });
            } catch (Throwable err) {
                mMain.post(() -> Toast.makeText(this, err.getMessage(), Toast.LENGTH_SHORT).show());
            }
        }).start();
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

    @Override
    public void finish() {
        super.finish();
        UiChrome.applyExitTransition(this);
    }
}
