package dev.rokbot.nativeapp;

import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowAlertDialog;
import org.robolectric.shadows.ShadowLooper;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class TaskProgressModelAndActivityTest {

    @Test
    public void closedStatusAndLabelsDistinguishDoneVsCanceled() {
        assertTrue(TaskProgressModel.isClosedTaskStatus("done"));
        assertTrue(TaskProgressModel.isClosedTaskStatus("completed"));
        assertTrue(TaskProgressModel.isClosedTaskStatus("canceled"));
        assertTrue(TaskProgressModel.isClosedTaskStatus("cancelled"));
        assertFalse(TaskProgressModel.isClosedTaskStatus("in_progress"));
        assertFalse(TaskProgressModel.isClosedTaskStatus("queued"));
        assertFalse(TaskProgressModel.isClosedTaskStatus("for_review"));

        assertEquals("已完成", TaskProgressModel.statusLabel("done", true));
        assertEquals("Done", TaskProgressModel.statusLabel("done", false));
        assertEquals("已取消", TaskProgressModel.statusLabel("canceled", true));
        assertEquals("Canceled", TaskProgressModel.statusLabel("canceled", false));
        assertEquals("标记为已完成", TaskProgressModel.resolveTaskCompletionActionLabel("in_progress", true));
        assertEquals("Mark as done", TaskProgressModel.resolveTaskCompletionActionLabel("queued", false));
        assertEquals("恢复为进行中", TaskProgressModel.resolveTaskCompletionActionLabel("done", true));
    }

    @Test
    public void filterRecentFinishedTasksKeepsClosedSortedByUpdatedDesc() {
        long now = 1_700_000_000_000L;
        List<TaskProgressModel.TaskItem> tasks = Arrays.asList(
                new TaskProgressModel.TaskItem("k1", "Active", "in_progress", "", now),
                new TaskProgressModel.TaskItem("k2", "Older Done", "done", "", now - 5000L),
                new TaskProgressModel.TaskItem("k3", "Newest Canceled", "canceled", "", now - 1000L),
                new TaskProgressModel.TaskItem("k4", "Mid Done", "done", "", now - 2000L)
        );
        List<TaskProgressModel.TaskItem> recent = TaskProgressModel.filterRecentFinishedTasks(tasks, 2);
        assertEquals(2, recent.size());
        assertEquals("k3", recent.get(0).key);
        assertEquals("k4", recent.get(1).key);
    }

    @Test
    public void formatActivityLabelLocalizesStatusSuffixes() {
        assertEquals("修复任务卡片 · 已完成", TaskProgressModel.formatActivityLabel("修复任务卡片 (done)", true));
        assertEquals("Fix card · Canceled", TaskProgressModel.formatActivityLabel("Fix card (canceled)", false));
        assertEquals("编译 APK · 进行中", TaskProgressModel.formatActivityLabel("编译 APK (in_progress)", true));
        assertEquals("等待审批 · 待确认", TaskProgressModel.formatActivityLabel("等待审批 (for_review)", true));
        assertEquals("梳理需求 · 排队中", TaskProgressModel.formatActivityLabel("梳理需求 (queued)", true));
    }

    @Test
    public void undoHelpersPreservePreviousActiveStatusAndClearMessages() {
        TaskProgressModel.UndoTaskMutation fromQueued = new TaskProgressModel.UndoTaskMutation(
                "bot-1", "k-q", "写单测", "queued", "done");
        assertEquals("queued", TaskProgressModel.resolvePreviousStatusForUndo(fromQueued));
        assertEquals("已标记完成：写单测", TaskProgressModel.buildUndoBannerMessage(fromQueued, true));
        assertEquals("Marked done: 写单测", TaskProgressModel.buildUndoBannerMessage(fromQueued, false));

        TaskProgressModel.UndoTaskMutation fromCancel = new TaskProgressModel.UndoTaskMutation(
                "bot-1", "k-c", "旧任务", "for_review", "canceled");
        assertEquals("for_review", TaskProgressModel.resolvePreviousStatusForUndo(fromCancel));
        assertEquals("已取消任务：旧任务", TaskProgressModel.buildUndoBannerMessage(fromCancel, true));

        TaskProgressModel.UndoTaskMutation closedPrev = new TaskProgressModel.UndoTaskMutation(
                "bot-1", "k-x", "X", "done", "canceled");
        assertEquals("in_progress", TaskProgressModel.resolvePreviousStatusForUndo(closedPrev));

        assertTrue(TaskProgressModel.buildCancelConfirmMessage("写单测", true).contains("已取消"));
    }

    @Test
    public void tappingRowExpandsDetailsWithoutMutatingAndCheckboxSupportsUndoAndRestore() throws Exception {
        Intent intent = new Intent();
        intent.putExtra(TaskProgressActivity.EXTRA_AGENT_ID, "agent-fullstack");
        intent.putExtra(TaskProgressActivity.EXTRA_AGENT_NAME, "全栈开发工程师");

        TaskProgressActivity activity = Robolectric.buildActivity(TaskProgressActivity.class, intent)
                .create()
                .start()
                .resume()
                .get();

        long now = System.currentTimeMillis();
        final List<JSONObject> recordedMutations = new ArrayList<>();
        final List<TaskProgressModel.TaskItem> mutableTasks = new ArrayList<>(Arrays.asList(
                new TaskProgressModel.TaskItem("task-1", "排查任务卡片点击消失", "queued", "点击整行不应直接消失", now - 1000L),
                new TaskProgressModel.TaskItem("task-2", "补充回归单测", "in_progress", "覆盖撤销和恢复", now - 500L)
        ));

        TaskProgressActivity.TaskMutator fakeMutator = (agentId, body) -> {
            recordedMutations.add(new JSONObject(body.toString()));
            String key = body.optString("key", "");
            String nextStatus = body.optString("status", "");
            for (int i = 0; i < mutableTasks.size(); i++) {
                TaskProgressModel.TaskItem cur = mutableTasks.get(i);
                if (key.equals(cur.key)) {
                    mutableTasks.set(i, new TaskProgressModel.TaskItem(
                            cur.key, cur.title, nextStatus, cur.notes, System.currentTimeMillis()));
                }
            }
            return buildSnapshotJson(agentId, "全栈开发工程师", mutableTasks);
        };

        TaskProgressModel.AgentProgressSnapshot initialSnap =
                TaskProgressModel.parseSnapshot(buildSnapshotJson("agent-fullstack", "全栈开发工程师", mutableTasks));
        activity.bindSnapshotForTest("agent-fullstack", initialSnap, fakeMutator, Runnable::run);

        View root = activity.getWindow().getDecorView();

        // 1. Clicking the task row itself expands details and performs ZERO mutations
        View row1 = root.findViewWithTag("task_row_task-1");
        assertNotNull(row1);
        assertNull(root.findViewWithTag("task_expand_detail_task-1"));
        assertTrue(row1 instanceof LinearLayout);
        ((LinearLayout) row1).getChildAt(0).performClick();
        assertEquals(0, recordedMutations.size());
        assertNotNull(root.findViewWithTag("task_expand_detail_task-1"));
        assertNotNull(root.findViewWithTag("task_row_task-1"));

        // Clicking again collapses it without mutating
        ((LinearLayout) root.findViewWithTag("task_row_task-1")).getChildAt(0).performClick();
        assertEquals(0, recordedMutations.size());
        assertNull(root.findViewWithTag("task_expand_detail_task-1"));

        // 2. Clicking the dedicated left checkbox marks task-1 as done & shows Undo banner
        View check1 = root.findViewWithTag("task_check_task-1");
        assertNotNull(check1);
        check1.performClick();
        ShadowLooper.idleMainLooper();

        assertEquals(1, recordedMutations.size());
        assertEquals("done", recordedMutations.get(0).optString("status"));
        assertNull(root.findViewWithTag("task_row_task-1"));
        View undoBanner = root.findViewWithTag("task_undo_banner");
        assertNotNull(undoBanner);
        assertEquals(View.VISIBLE, undoBanner.getVisibility());
        assertNotNull(root.findViewWithTag("task_restore_btn_task-1"));

        // 3. Clicking Undo restores task-1 back to its original "queued" status (not hardcoded in_progress)
        View undoBtn = root.findViewWithTag("task_undo_btn");
        assertNotNull(undoBtn);
        undoBtn.performClick();
        ShadowLooper.idleMainLooper();

        assertEquals(2, recordedMutations.size());
        assertEquals("queued", recordedMutations.get(1).optString("status"));
        assertEquals(View.GONE, undoBanner.getVisibility());
        assertNotNull(root.findViewWithTag("task_row_task-1"));

        // 4. Expand task-2 and tap Cancel -> requires confirmation dialog, then marks "canceled"
        ((LinearLayout) root.findViewWithTag("task_row_task-2")).getChildAt(0).performClick();
        View cancelBtn = root.findViewWithTag("task_cancel_btn_task-2");
        assertNotNull(cancelBtn);
        cancelBtn.performClick();
        assertEquals(2, recordedMutations.size());

        AlertDialog confirmDialog = ShadowAlertDialog.getLatestAlertDialog();
        assertNotNull(confirmDialog);
        confirmDialog.getButton(DialogInterface.BUTTON_POSITIVE).performClick();
        ShadowLooper.idleMainLooper();

        assertEquals(3, recordedMutations.size());
        assertEquals("canceled", recordedMutations.get(2).optString("status"));
        assertNull(root.findViewWithTag("task_row_task-2"));

        // 5. Restore task-2 from Recent Activity
        View restoreBtn = root.findViewWithTag("task_restore_btn_task-2");
        assertNotNull(restoreBtn);
        restoreBtn.performClick();
        ShadowLooper.idleMainLooper();

        assertEquals(4, recordedMutations.size());
        assertEquals("in_progress", recordedMutations.get(3).optString("status"));
        assertNotNull(root.findViewWithTag("task_row_task-2"));
    }

    private static JSONObject buildSnapshotJson(String agentId, String name, List<TaskProgressModel.TaskItem> items) throws Exception {
        JSONArray tArr = new JSONArray();
        JSONArray aArr = new JSONArray();
        int open = 0;
        int done = 0;
        for (TaskProgressModel.TaskItem item : items) {
            tArr.put(new JSONObject()
                    .put("key", item.key)
                    .put("title", item.title)
                    .put("status", item.status)
                    .put("notes", item.notes)
                    .put("updatedAtMs", item.updatedAtMs));
            aArr.put(new JSONObject()
                    .put("kind", "task")
                    .put("label", item.title + " (" + item.status + ")")
                    .put("atMs", item.updatedAtMs));
            if ("done".equals(item.status)) done++;
            else if (!"canceled".equals(item.status)) open++;
        }
        return new JSONObject()
                .put("agentId", agentId)
                .put("name", name)
                .put("isRunning", false)
                .put("activeProgress", new JSONObject()
                        .put("summary", "处理中")
                        .put("phase", open > 0 ? "working" : "done")
                        .put("done", done)
                        .put("total", done + open)
                        .put("open", open)
                        .put("blocked", 0)
                        .put("runningWorkers", 0))
                .put("tasks", tArr)
                .put("workers", new JSONArray())
                .put("activity", aArr);
    }
}
