package dev.rokbot.nativeapp;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure-Java data model, JSON parsers, and bilingual formatters for Bot Task Progress
 * and Persona-Adaptive Proactive Interactions. Zero Android framework dependencies so it
 * can be unit-tested directly on a host JVM.
 */
public final class TaskProgressModel {
    private TaskProgressModel() {}

    public static final long STALE_IN_PROGRESS_MS = 6L * 3600_000L;
    public static final long STALE_OPEN_MS = 24L * 3600_000L;

    public static final class TaskItem {
        public final String key;
        public final String title;
        public final String status;
        public final String notes;
        public final long updatedAtMs;

        public TaskItem(String key, String title, String status, String notes, long updatedAtMs) {
            this.key = key;
            this.title = title;
            this.status = status;
            this.notes = notes;
            this.updatedAtMs = updatedAtMs;
        }
    }

    public static final class WorkerItem {
        public final String kind;
        public final String workId;
        public final String title;
        public final String status;
        public final long elapsedMs;
        public final int toolCallCount;
        public final String lastActivity;
        public final boolean stalled;

        public WorkerItem(String kind, String workId, String title, String status,
                          long elapsedMs, int toolCallCount, String lastActivity, boolean stalled) {
            this.kind = kind;
            this.workId = workId;
            this.title = title;
            this.status = status;
            this.elapsedMs = elapsedMs;
            this.toolCallCount = toolCallCount;
            this.lastActivity = lastActivity;
            this.stalled = stalled;
        }
    }

    public static final class ActivityStep {
        public final String kind;
        public final String label;
        public final long atMs;

        public ActivityStep(String kind, String label, long atMs) {
            this.kind = kind;
            this.label = label;
            this.atMs = atMs;
        }
    }

    public static final class ActiveProgress {
        public final String summary;
        public final String phase;
        public final int done;
        public final int total;
        public final int open;
        public final int blocked;
        public final int runningWorkers;

        public ActiveProgress(String summary, String phase, int done, int total, int open, int blocked, int runningWorkers) {
            this.summary = summary;
            this.phase = phase;
            this.done = done;
            this.total = total;
            this.open = open;
            this.blocked = blocked;
            this.runningWorkers = runningWorkers;
        }
    }

    public static final class AgentProgressSnapshot {
        public final String agentId;
        public final String name;
        public final boolean isRunning;
        public final ActiveProgress activeProgress;
        public final List<TaskItem> tasks;
        public final List<WorkerItem> workers;
        public final List<ActivityStep> activity;

        public AgentProgressSnapshot(String agentId, String name, boolean isRunning, ActiveProgress activeProgress,
                                     List<TaskItem> tasks, List<WorkerItem> workers, List<ActivityStep> activity) {
            this.agentId = agentId;
            this.name = name;
            this.isRunning = isRunning;
            this.activeProgress = activeProgress;
            this.tasks = tasks;
            this.workers = workers;
            this.activity = activity;
        }
    }

    public static final class BotOverviewItem {
        public final String agentId;
        public final String name;
        public final boolean isRunning;
        public final boolean isGroup;
        public final int openTaskCount;
        public final int blockedTaskCount;
        public final int runningWorkerCount;
        public final ActiveProgress activeProgress;

        public BotOverviewItem(String agentId, String name, boolean isRunning, boolean isGroup,
                               int openTaskCount, int blockedTaskCount, int runningWorkerCount, ActiveProgress activeProgress) {
            this.agentId = agentId;
            this.name = name;
            this.isRunning = isRunning;
            this.isGroup = isGroup;
            this.openTaskCount = openTaskCount;
            this.blockedTaskCount = blockedTaskCount;
            this.runningWorkerCount = runningWorkerCount;
            this.activeProgress = activeProgress;
        }
    }

    public static final class PersonaProfile {
        public final String archetype;
        public final String labelZh;
        public final String labelEn;
        public final String toneZh;
        public final String toneEn;

        public PersonaProfile(String archetype, String labelZh, String labelEn, String toneZh, String toneEn) {
            this.archetype = archetype;
            this.labelZh = labelZh;
            this.labelEn = labelEn;
            this.toneZh = toneZh;
            this.toneEn = toneEn;
        }
    }

    public static final class BotProactiveConfig {
        public final String agentId;
        public final String name;
        public final String mode;
        public final String styleOverride;
        public final String proactiveCallMode;
        public final boolean effectiveProactiveCallEnabled;
        public final String customHint;
        public final String quietMode;
        public final String quietStart;
        public final String quietEnd;
        public final PersonaProfile persona;
        public final int dailySentCount;
        public final int maxDaily;
        public final int unansweredCount;
        public final boolean inQuietHours;
        public final boolean backedOff;

        public BotProactiveConfig(String agentId, String name, String mode, String styleOverride, String customHint,
                                  PersonaProfile persona, int dailySentCount, int maxDaily, int unansweredCount,
                                  boolean inQuietHours, boolean backedOff) {
            this(agentId, name, mode, styleOverride, "inherit", false, customHint, "inherit", "22:30", "08:00",
                    persona, dailySentCount, maxDaily, unansweredCount, inQuietHours, backedOff);
        }

        public BotProactiveConfig(String agentId, String name, String mode, String styleOverride, String customHint,
                                  String quietMode, String quietStart, String quietEnd,
                                  PersonaProfile persona, int dailySentCount, int maxDaily, int unansweredCount,
                                  boolean inQuietHours, boolean backedOff) {
            this(agentId, name, mode, styleOverride, "inherit", false, customHint, quietMode, quietStart, quietEnd,
                    persona, dailySentCount, maxDaily, unansweredCount, inQuietHours, backedOff);
        }

        public BotProactiveConfig(String agentId, String name, String mode, String styleOverride,
                                  String proactiveCallMode, boolean effectiveProactiveCallEnabled,
                                  String customHint, String quietMode, String quietStart, String quietEnd,
                                  PersonaProfile persona, int dailySentCount, int maxDaily, int unansweredCount,
                                  boolean inQuietHours, boolean backedOff) {
            this.agentId = agentId;
            this.name = name;
            this.mode = mode;
            this.styleOverride = styleOverride;
            this.proactiveCallMode = proactiveCallMode != null && !proactiveCallMode.isEmpty() ? proactiveCallMode : "inherit";
            this.effectiveProactiveCallEnabled = effectiveProactiveCallEnabled;
            this.customHint = customHint;
            this.quietMode = quietMode;
            this.quietStart = quietStart;
            this.quietEnd = quietEnd;
            this.persona = persona;
            this.dailySentCount = dailySentCount;
            this.maxDaily = maxDaily;
            this.unansweredCount = unansweredCount;
            this.inQuietHours = inQuietHours;
            this.backedOff = backedOff;
        }
    }

    public static final class ProactiveDefaults {
        public final boolean enabled;
        public final String mode;
        public final boolean personaAdapt;
        public final boolean proactiveCallEnabled;
        public final boolean quietEnabled;
        public final String quietStart;
        public final String quietEnd;
        public final int maxDailyPerBot;
        public final int minIntervalMinutes;
        public final int checkInIntervalMinutes;
        public final int milestoneReportMinutes;
        public final int backoffAfterUnanswered;

        public ProactiveDefaults(boolean enabled, String mode, boolean personaAdapt,
                                 boolean quietEnabled, String quietStart, String quietEnd,
                                 int maxDailyPerBot, int minIntervalMinutes, int checkInIntervalMinutes,
                                 int milestoneReportMinutes, int backoffAfterUnanswered) {
            this(enabled, mode, personaAdapt, false, quietEnabled, quietStart, quietEnd,
                    maxDailyPerBot, minIntervalMinutes, checkInIntervalMinutes,
                    milestoneReportMinutes, backoffAfterUnanswered);
        }

        public ProactiveDefaults(boolean enabled, String mode, boolean personaAdapt, boolean proactiveCallEnabled,
                                 boolean quietEnabled, String quietStart, String quietEnd,
                                 int maxDailyPerBot, int minIntervalMinutes, int checkInIntervalMinutes,
                                 int milestoneReportMinutes, int backoffAfterUnanswered) {
            this.enabled = enabled;
            this.mode = mode;
            this.personaAdapt = personaAdapt;
            this.proactiveCallEnabled = proactiveCallEnabled;
            this.quietEnabled = quietEnabled;
            this.quietStart = quietStart;
            this.quietEnd = quietEnd;
            this.maxDailyPerBot = maxDailyPerBot;
            this.minIntervalMinutes = minIntervalMinutes;
            this.checkInIntervalMinutes = checkInIntervalMinutes;
            this.milestoneReportMinutes = milestoneReportMinutes;
            this.backoffAfterUnanswered = backoffAfterUnanswered;
        }
    }

    public static final class ProactiveSettingsBundle {
        public final JSONObject rawSettings;
        public final ProactiveDefaults defaults;
        public final List<BotProactiveConfig> bots;

        public ProactiveSettingsBundle(JSONObject rawSettings, ProactiveDefaults defaults, List<BotProactiveConfig> bots) {
            this.rawSettings = rawSettings;
            this.defaults = defaults;
            this.bots = bots;
        }
    }

    public static final class ProactiveLogItem {
        public final String agentId;
        public final String botName;
        public final String trigger;
        public final String archetype;
        public final String decision;
        public final String preview;
        public final boolean manualTest;
        public final long atMs;

        public ProactiveLogItem(String agentId, String botName, String trigger, String archetype,
                                String decision, String preview, boolean manualTest, long atMs) {
            this.agentId = agentId;
            this.botName = botName;
            this.trigger = trigger;
            this.archetype = archetype;
            this.decision = decision;
            this.preview = preview;
            this.manualTest = manualTest;
            this.atMs = atMs;
        }
    }

    private static String s(JSONObject obj, String key, String def) {
        if (obj == null) return def;
        Object val = obj.opt(key);
        if (val == null || val == JSONObject.NULL) return def;
        String str = String.valueOf(val).trim();
        return str.isEmpty() ? def : str;
    }

    public static ActiveProgress parseActiveProgress(JSONObject obj) {
        if (obj == null) return null;
        return new ActiveProgress(
                s(obj, "summary", ""),
                s(obj, "phase", "idle"),
                obj.optInt("done", 0),
                obj.optInt("total", 0),
                obj.optInt("open", 0),
                obj.optInt("blocked", 0),
                obj.optInt("runningWorkers", 0)
        );
    }

    public static AgentProgressSnapshot parseSnapshot(JSONObject res) {
        if (res == null) return null;
        JSONObject snap = res.optJSONObject("snapshot");
        if (snap == null) snap = res;
        String agentId = s(snap, "agentId", "");
        if (agentId.isEmpty()) return null;

        List<TaskItem> tasks = new ArrayList<>();
        JSONArray tArr = snap.optJSONArray("tasks");
        if (tArr != null) {
            for (int i = 0; i < tArr.length(); i++) {
                JSONObject item = tArr.optJSONObject(i);
                if (item == null) continue;
                tasks.add(new TaskItem(
                        s(item, "key", s(item, "id", "")),
                        s(item, "title", ""),
                        s(item, "status", "queued"),
                        s(item, "notes", ""),
                        item.optLong("updatedAtMs", 0L)
                ));
            }
        }

        List<WorkerItem> workers = new ArrayList<>();
        JSONArray wArr = snap.optJSONArray("workers");
        if (wArr != null) {
            for (int i = 0; i < wArr.length(); i++) {
                JSONObject w = wArr.optJSONObject(i);
                if (w == null) continue;
                workers.add(new WorkerItem(
                        s(w, "kind", "subagent"),
                        s(w, "workId", ""),
                        s(w, "title", ""),
                        s(w, "status", "running"),
                        w.optLong("elapsedMs", 0L),
                        w.optInt("toolCallCount", 0),
                        s(w, "lastActivity", ""),
                        w.optBoolean("stalled", false)
                ));
            }
        }

        List<ActivityStep> activity = new ArrayList<>();
        JSONArray aArr = snap.optJSONArray("activity");
        if (aArr != null) {
            for (int i = 0; i < aArr.length(); i++) {
                JSONObject a = aArr.optJSONObject(i);
                if (a == null) continue;
                activity.add(new ActivityStep(
                        s(a, "kind", "activity"),
                        s(a, "label", ""),
                        a.optLong("atMs", 0L)
                ));
            }
        }

        return new AgentProgressSnapshot(
                agentId,
                s(snap, "name", agentId),
                snap.optBoolean("isRunning", false),
                parseActiveProgress(snap.optJSONObject("activeProgress")),
                tasks,
                workers,
                activity
        );
    }

    public static List<BotOverviewItem> parseOverview(JSONObject res) {
        List<BotOverviewItem> out = new ArrayList<>();
        if (res == null) return out;
        JSONArray arr = res.optJSONArray("items");
        if (arr == null) return out;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject item = arr.optJSONObject(i);
            if (item == null) continue;
            String id = s(item, "agentId", "");
            if (id.isEmpty()) continue;
            out.add(new BotOverviewItem(
                    id,
                    s(item, "name", id),
                    item.optBoolean("isRunning", false),
                    item.optBoolean("isGroup", false),
                    item.optInt("openTaskCount", 0),
                    item.optInt("blockedTaskCount", 0),
                    item.optInt("runningWorkerCount", 0),
                    parseActiveProgress(item.optJSONObject("activeProgress"))
            ));
        }
        return out;
    }

    public static ProactiveSettingsBundle parseProactiveSettings(JSONObject res) {
        JSONObject settings = res != null ? res.optJSONObject("settings") : null;
        if (settings == null) settings = new JSONObject();
        JSONObject d = settings.optJSONObject("defaults");
        if (d == null) d = new JSONObject();
        JSONObject q = d.optJSONObject("quietHours");
        if (q == null) q = new JSONObject();
        ProactiveDefaults defaults = new ProactiveDefaults(
                d.optBoolean("enabled", true),
                s(d, "mode", "full"),
                d.optBoolean("personaAdapt", true),
                d.optBoolean("proactiveCallEnabled", false),
                q.optBoolean("enabled", true),
                s(q, "start", "22:30"),
                s(q, "end", "08:00"),
                d.optInt("maxDailyPerBot", 3),
                d.optInt("minIntervalMinutes", 60),
                d.optInt("checkInIntervalMinutes", 120),
                d.optInt("milestoneReportMinutes", 5),
                d.optInt("backoffAfterUnanswered", 2)
        );
        JSONObject botsCfg = settings.optJSONObject("bots");
        List<BotProactiveConfig> bots = new ArrayList<>();
        JSONArray arr = res != null ? res.optJSONArray("bots") : null;
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject b = arr.optJSONObject(i);
                if (b == null) continue;
                String id = s(b, "agentId", "");
                if (id.isEmpty()) continue;
                JSONObject cfg = botsCfg != null ? botsCfg.optJSONObject(id) : null;
                JSONObject p = b.optJSONObject("persona");
                JSONObject eff = b.optJSONObject("effective");
                JSONObject st = b.optJSONObject("state");
                PersonaProfile persona = new PersonaProfile(
                        s(p, "archetype", "executive"),
                        s(p, "labelZh", "执行助理"),
                        s(p, "labelEn", "Executive Assistant"),
                        s(p, "toneZh", ""),
                        s(p, "toneEn", "")
                );
                JSONObject bq = cfg != null ? cfg.optJSONObject("quietHours") : null;
                String quietMode = bq == null ? "inherit" : (bq.optBoolean("enabled", true) ? "custom" : "off");
                String quietStart = s(bq, "start", defaults.quietStart);
                String quietEnd = s(bq, "end", defaults.quietEnd);
                String callMode = s(cfg, "proactiveCallMode", "inherit");
                boolean effCall = eff != null && eff.has("proactiveCallEnabled")
                        ? eff.optBoolean("proactiveCallEnabled", false)
                        : ("on".equals(callMode) || (!"off".equals(callMode) && defaults.proactiveCallEnabled));
                bots.add(new BotProactiveConfig(
                        id,
                        s(b, "name", id),
                        s(cfg, "mode", "inherit"),
                        s(cfg, "styleOverride", "auto"),
                        callMode,
                        effCall,
                        s(cfg, "customHint", ""),
                        quietMode,
                        quietStart,
                        quietEnd,
                        persona,
                        st != null ? st.optInt("dailySentCount", 0) : 0,
                        eff != null ? eff.optInt("maxDaily", defaults.maxDailyPerBot) : defaults.maxDailyPerBot,
                        st != null ? st.optInt("unansweredCount", 0) : 0,
                        st != null && st.optBoolean("inQuietHours", false),
                        st != null && st.optBoolean("backedOff", false)
                ));
            }
        }
        return new ProactiveSettingsBundle(settings, defaults, bots);
    }

    public static List<ProactiveLogItem> parseProactiveHistory(JSONObject res) {
        List<ProactiveLogItem> out = new ArrayList<>();
        if (res == null) return out;
        JSONArray arr = res.optJSONArray("items");
        if (arr == null) return out;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject item = arr.optJSONObject(i);
            if (item == null) continue;
            out.add(new ProactiveLogItem(
                    s(item, "agentId", ""),
                    s(item, "botName", ""),
                    s(item, "trigger", "checkin"),
                    s(item, "archetype", "executive"),
                    s(item, "decision", "silent"),
                    s(item, "preview", ""),
                    item.optBoolean("manualTest", false),
                    item.optLong("atMs", 0L)
            ));
        }
        return out;
    }

    public static String formatDuration(long ms, boolean zh) {
        long sec = Math.max(0L, Math.round(ms / 1000.0));
        if (sec < 60L) return zh ? (sec + "秒") : (sec + "s");
        long min = sec / 60L;
        long remSec = sec % 60L;
        if (min < 60L) return zh ? (min + "分" + (remSec > 0 ? remSec + "秒" : "")) : (min + "m " + remSec + "s");
        long hr = min / 60L;
        long remMin = min % 60L;
        return zh ? (hr + "小时" + remMin + "分") : (hr + "h " + remMin + "m");
    }

    public static String statusLabel(String status, boolean zh) {
        if ("queued".equals(status) || "open".equals(status)) return zh ? "排队中" : "Queued";
        if ("in_progress".equals(status) || "running".equals(status)) return zh ? "进行中" : "In Progress";
        if ("for_review".equals(status) || "blocked".equals(status)) return zh ? "待确认" : "Needs Review";
        if ("done".equals(status) || "completed".equals(status)) return zh ? "已完成" : "Done";
        if ("canceled".equals(status) || "cancelled".equals(status)) return zh ? "已取消" : "Canceled";
        return status != null ? status : "";
    }

    public static boolean isClosedTaskStatus(String status) {
        if (status == null) return false;
        String s = status.trim().toLowerCase(Locale.US);
        return "done".equals(s)
                || "completed".equals(s)
                || "canceled".equals(s)
                || "cancelled".equals(s)
                || "dismissed".equals(s)
                || "archived".equals(s)
                || "closed".equals(s)
                || "failed".equals(s)
                || "skipped".equals(s);
    }

    public static String resolveTaskCompletionActionLabel(String status, boolean zh) {
        if (isClosedTaskStatus(status)) {
            return zh ? "恢复为进行中" : "Restore to active";
        }
        return zh ? "标记为已完成" : "Mark as done";
    }

    public static final class UndoTaskMutation {
        public final String agentId;
        public final String key;
        public final String title;
        public final String previousStatus;
        public final String targetStatus;

        public UndoTaskMutation(String agentId, String key, String title, String previousStatus, String targetStatus) {
            this.agentId = agentId != null ? agentId : "";
            this.key = key != null ? key : "";
            this.title = title != null ? title : "";
            this.previousStatus = previousStatus != null ? previousStatus : "";
            this.targetStatus = targetStatus != null ? targetStatus : "";
        }
    }

    public static String resolvePreviousStatusForUndo(UndoTaskMutation undo) {
        if (undo == null) return "in_progress";
        String prev = undo.previousStatus.trim();
        if (prev.isEmpty() || isClosedTaskStatus(prev)) return "in_progress";
        return prev;
    }

    public static String buildUndoBannerMessage(UndoTaskMutation undo, boolean zh) {
        if (undo == null) return "";
        String displayTitle = !undo.title.isEmpty() ? undo.title : undo.key;
        if ("canceled".equals(undo.targetStatus) || "cancelled".equals(undo.targetStatus)) {
            return zh ? ("已取消任务：" + displayTitle) : ("Canceled: " + displayTitle);
        }
        if ("done".equals(undo.targetStatus) || "completed".equals(undo.targetStatus)) {
            return zh ? ("已标记完成：" + displayTitle) : ("Marked done: " + displayTitle);
        }
        return zh ? ("已更新状态：" + displayTitle) : ("Updated: " + displayTitle);
    }

    public static String buildCancelConfirmMessage(String title, boolean zh) {
        String safeTitle = title != null ? title.trim() : "";
        if (safeTitle.isEmpty()) {
            return zh
                    ? "确定将此任务标记为「已取消」吗？取消后不会计入已完成，可在最近动态中恢复。"
                    : "Mark this task as Canceled? It will not count as completed, and can be restored from Recent Activity.";
        }
        return zh
                ? ("确定将「" + safeTitle + "」标记为「已取消」吗？取消后不会计入已完成，可在最近动态中恢复。")
                : ("Mark \"" + safeTitle + "\" as Canceled? It will not count as completed, and can be restored from Recent Activity.");
    }

    public static String archetypeLabel(String archetype, boolean zh) {
        if ("companion".equals(archetype)) return zh ? "温暖伙伴" : "Warm Companion";
        if ("coach".equals(archetype)) return zh ? "督促教练" : "Accountability Coach";
        if ("researcher".equals(archetype)) return zh ? "情报研究" : "Research Analyst";
        if ("concise".equals(archetype)) return zh ? "极简克制" : "Minimal & Quiet";
        if ("auto".equals(archetype)) return zh ? "跟随人设自动适配" : "Auto-Adapt from Persona";
        return zh ? "执行助理" : "Executive Assistant";
    }

    public static String modeLabel(String mode, boolean zh) {
        if ("inherit".equals(mode)) return zh ? "跟随默认" : "Inherit Default";
        if ("off".equals(mode)) return zh ? "关闭" : "Off";
        if ("task_only".equals(mode)) return zh ? "仅任务节点汇报" : "Task Milestones Only";
        return zh ? "完整主动互动" : "Full Proactive";
    }

    public static String proactiveCallModeLabel(String mode, boolean globalEnabled, boolean zh) {
        if ("on".equals(mode)) return zh ? "允许来电" : "Allow calls";
        if ("off".equals(mode)) return zh ? "关闭" : "Off";
        if (zh) {
            return "跟随全局（" + (globalEnabled ? "开启" : "关闭") + "）";
        }
        return "Follow global (" + (globalEnabled ? "On" : "Off") + ")";
    }

    public static String quietModeLabel(String mode, String globalRange, boolean zh) {
        if ("custom".equals(mode)) return zh ? "自定义时段" : "Custom hours";
        if ("off".equals(mode)) return zh ? "不免打扰（全天允许）" : "No quiet hours (24/7)";
        if (globalRange != null && !globalRange.isEmpty()) {
            return zh ? ("跟随全局 (" + globalRange + ")") : ("Follow global (" + globalRange + ")");
        }
        return zh ? "跟随全局 (已关闭)" : "Follow global (off)";
    }

    public static String decisionLabel(String decision, boolean zh) {
        if ("sent".equals(decision)) return zh ? "已发送" : "Sent";
        if ("superseded".equals(decision)) return zh ? "被打断" : "Superseded";
        if ("unavailable".equals(decision)) return zh ? "不可用" : "Unavailable";
        return zh ? "保持静默" : "Stayed Silent";
    }

    private static final Pattern PREFIX_TAG_RE = Pattern.compile("^\\[(?:running|done|error|pending)\\]\\s*", Pattern.CASE_INSENSITIVE);
    private static final Pattern TOOL_PREFIX_RE = Pattern.compile("^执行工具[:：]\\s*", Pattern.CASE_INSENSITIVE);
    private static final Pattern BARE_SHELL_RE = Pattern.compile("^(?:shell|bash|run_?shell|exec|terminal)$", Pattern.CASE_INSENSITIVE);
    private static final Pattern SHELL_WITH_ARG_RE = Pattern.compile("^(?:shell|bash|Background\\s+command)\\s*[:：]\\s*(.+)$", Pattern.CASE_INSENSITIVE);
    private static final Pattern PAREN_SHELL_RE = Pattern.compile("\\s*\\((?:shell|bash|执行工具[:：]\\s*shell|正在执行终端命令)\\)\\s*$", Pattern.CASE_INSENSITIVE);

    public static String workerKindLabel(String kind, boolean zh) {
        if ("shell".equals(kind)) return zh ? "后台命令" : "Command";
        if ("subagent".equals(kind)) return zh ? "后台子任务" : "Subagent";
        if (kind == null || kind.trim().isEmpty()) return zh ? "后台任务" : "Worker";
        return kind.trim();
    }

    public static String humanizeProgressText(String raw, boolean zh) {
        if (raw == null) return "";
        String original = raw.trim();
        if (original.isEmpty()) return "";
        String withoutParenShell = PAREN_SHELL_RE.matcher(original).replaceAll("").trim();
        String cleaned = PREFIX_TAG_RE.matcher(withoutParenShell).replaceFirst("").trim();
        cleaned = TOOL_PREFIX_RE.matcher(cleaned).replaceFirst("").trim();
        if (cleaned.isEmpty()) return "";
        if (BARE_SHELL_RE.matcher(cleaned).matches()) {
            return zh ? "正在执行终端命令" : "Running command";
        }
        if ("thinking".equalsIgnoreCase(cleaned)) {
            return zh ? "正在分析与思考" : "Thinking";
        }
        Matcher m = SHELL_WITH_ARG_RE.matcher(cleaned);
        if (m.matches()) {
            String cmd = m.group(1) != null ? m.group(1).trim() : "";
            if (cmd.isEmpty()) return zh ? "正在执行终端命令" : "Running command";
            return (zh ? "执行命令: " : "Command: ") + cmd;
        }
        if (cleaned.toLowerCase(java.util.Locale.US).startsWith("background command")) {
            return zh ? "正在执行后台命令" : "Running command";
        }
        return withoutParenShell;
    }

    private static final Pattern TRAILING_TASK_STATUS_RE = Pattern.compile(
            "^(.*?)\\s*\\((queued|in_progress|for_review|done|completed|canceled|cancelled|open|running|blocked)\\)\\s*$",
            Pattern.CASE_INSENSITIVE);

    public static String formatActivityLabel(String rawLabel, boolean zh) {
        String base = humanizeProgressText(rawLabel, zh);
        if (base.isEmpty()) return "";
        Matcher m = TRAILING_TASK_STATUS_RE.matcher(base);
        if (!m.matches()) return base;
        String prefix = m.group(1) != null ? m.group(1).trim() : "";
        String rawStatus = m.group(2) != null ? m.group(2).trim().toLowerCase(Locale.US) : "";
        String localizedStatus = statusLabel(rawStatus, zh);
        if (prefix.isEmpty()) return localizedStatus;
        return prefix + " · " + localizedStatus;
    }

    public static List<TaskItem> filterRecentFinishedTasks(List<TaskItem> tasks, int limit) {
        List<IndexedTask> indexed = new ArrayList<>();
        if (tasks != null) {
            for (int i = 0; i < tasks.size(); i++) {
                TaskItem t = tasks.get(i);
                if (t == null) continue;
                if (!isClosedTaskStatus(t.status)) continue;
                indexed.add(new IndexedTask(t, i));
            }
        }
        Collections.sort(indexed, (a, b) -> {
            int cmpTime = Long.compare(b.task.updatedAtMs, a.task.updatedAtMs);
            if (cmpTime != 0) return cmpTime;
            return Integer.compare(a.idx, b.idx);
        });
        int cap = limit > 0 ? Math.min(limit, indexed.size()) : indexed.size();
        List<TaskItem> out = new ArrayList<>(cap);
        for (int i = 0; i < cap; i++) {
            out.add(indexed.get(i).task);
        }
        return out;
    }

    private static int taskStatusRank(String status) {
        if ("in_progress".equals(status) || "for_review".equals(status)) return 0;
        return 1;
    }

    private static final class IndexedTask {
        final TaskItem task;
        final int idx;
        final int rank;

        IndexedTask(TaskItem task, int idx) {
            this.task = task;
            this.idx = idx;
            this.rank = taskStatusRank(task.status);
        }
    }

    public static List<TaskItem> filterCurrentTasks(List<TaskItem> tasks, boolean isRunning, boolean hasRunningWorker, long nowMs) {
        List<IndexedTask> indexed = new ArrayList<>();
        if (tasks != null) {
            boolean activeRun = isRunning || hasRunningWorker;
            for (int i = 0; i < tasks.size(); i++) {
                TaskItem t = tasks.get(i);
                if (t == null) continue;
                if (isClosedTaskStatus(t.status)) continue;
                if (t.updatedAtMs > 0 && nowMs > 0) {
                    long age = nowMs - t.updatedAtMs;
                    if (age > STALE_OPEN_MS) continue;
                    if ("in_progress".equals(t.status) && !activeRun && age > STALE_IN_PROGRESS_MS) continue;
                }
                indexed.add(new IndexedTask(t, i));
            }
        }
        Collections.sort(indexed, (a, b) -> {
            if (a.rank != b.rank) return Integer.compare(a.rank, b.rank);
            int cmpTime = Long.compare(b.task.updatedAtMs, a.task.updatedAtMs);
            if (cmpTime != 0) return cmpTime;
            return Integer.compare(a.idx, b.idx);
        });
        List<TaskItem> current = new ArrayList<>(indexed.size());
        for (IndexedTask entry : indexed) current.add(entry.task);
        return current;
    }

    public static String formatStripSummary(AgentProgressSnapshot snap, boolean zh) {
        if (snap == null) return "";
        long nowMs = System.currentTimeMillis();
        boolean hasRunningWorker = false;
        for (WorkerItem w : snap.workers) {
            if (w != null && "running".equals(w.status)) {
                hasRunningWorker = true;
                break;
            }
        }
        boolean hasStaleOpenTask = false;
        for (TaskItem t : snap.tasks) {
            if (t == null || isClosedTaskStatus(t.status)) continue;
            if (t.updatedAtMs > 0 && nowMs > 0) {
                long age = nowMs - t.updatedAtMs;
                if (age > STALE_OPEN_MS || ("in_progress".equals(t.status) && !snap.isRunning && !hasRunningWorker && age > STALE_IN_PROGRESS_MS)) {
                    hasStaleOpenTask = true;
                    break;
                }
            }
        }
        List<TaskItem> current = filterCurrentTasks(snap.tasks, snap.isRunning, hasRunningWorker, nowMs);
        boolean activeAndFresh = !hasStaleOpenTask && (!current.isEmpty() || hasRunningWorker || snap.isRunning);
        if (snap.activeProgress != null && !snap.activeProgress.summary.isEmpty() && activeAndFresh) {
            String ratio = snap.activeProgress.total > 0
                    ? (snap.activeProgress.done + "/" + snap.activeProgress.total)
                    : "";
            if (!ratio.isEmpty() && !snap.activeProgress.summary.contains(ratio)) {
                return ratio + " · " + snap.activeProgress.summary;
            }
            return snap.activeProgress.summary;
        }
        if (!current.isEmpty()) return current.get(0).title.isEmpty() ? current.get(0).key : current.get(0).title;
        if (hasRunningWorker) return snap.workers.size() + (zh ? " 个后台任务" : " active worker(s)");
        return snap.isRunning ? (zh ? "正在处理中…" : "Working…") : "";
    }

    public static final class InlineHeaderLayout {
        public final boolean fits;
        public final int botPillWidth;
        public final int capsuleWidth;

        public InlineHeaderLayout(boolean fits, int botPillWidth, int capsuleWidth) {
            this.fits = fits;
            this.botPillWidth = botPillWidth;
            this.capsuleWidth = capsuleWidth;
        }
    }

    public static InlineHeaderLayout computeInlineHeaderLayout(
            int totalRowW,
            int gap,
            int naturalBotPillW,
            int minBotPillW,
            int desiredCapsuleW,
            int minCapsuleW,
            int ultraMinBotPillW,
            int ultraMinCapsuleW) {
        return computeInlineHeaderLayout(
                totalRowW,
                gap,
                naturalBotPillW,
                minBotPillW,
                desiredCapsuleW,
                minCapsuleW,
                minCapsuleW,
                ultraMinBotPillW,
                ultraMinCapsuleW);
    }

    public static InlineHeaderLayout computeInlineHeaderLayout(
            int totalRowW,
            int gap,
            int naturalBotPillW,
            int minBotPillW,
            int desiredCapsuleW,
            int reservedCapsuleW,
            int minCapsuleW,
            int ultraMinBotPillW,
            int ultraMinCapsuleW) {
        int g = Math.max(0, gap);
        int sharedW = totalRowW - g;
        int natBot = Math.max(0, naturalBotPillW);
        int minBot = Math.min(natBot, Math.max(0, minBotPillW));
        int ultraBot = Math.min(minBot, Math.max(0, ultraMinBotPillW));
        int minCap = Math.max(0, minCapsuleW);
        int ultraCap = Math.min(minCap, Math.max(0, ultraMinCapsuleW));
        int desCap = Math.max(minCap, desiredCapsuleW);

        if (natBot <= 0 || sharedW < ultraBot + ultraCap) {
            return new InlineHeaderLayout(false, natBot, 0);
        }
        if (natBot + desCap <= sharedW) {
            return new InlineHeaderLayout(true, natBot, desCap);
        }
        if (sharedW >= minBot + minCap) {
            int resCap = Math.max(minCap, Math.min(desCap, reservedCapsuleW));
            int excess = (natBot + desCap) - sharedW;
            int capFirstTrim = Math.min(excess, Math.max(0, desCap - resCap));
            excess -= capFirstTrim;
            int capCur = desCap - capFirstTrim;
            if (excess == 0) {
                return new InlineHeaderLayout(true, natBot, capCur);
            }
            int botSlack = Math.max(0, natBot - minBot);
            int capSlack = Math.max(0, capCur - minCap);
            int totalSlack = botSlack + capSlack;
            int trimBot = totalSlack > 0 ? Math.round((float) excess * botSlack / totalSlack) : 0;
            trimBot = Math.max(0, Math.min(botSlack, trimBot));
            int trimCap = Math.max(0, Math.min(capSlack, excess - trimBot));
            int rem = excess - trimBot - trimCap;
            if (rem > 0) {
                int dBot = Math.min(rem, botSlack - trimBot);
                trimBot += dBot;
                rem -= dBot;
                if (rem > 0) {
                    int dCap = Math.min(rem, capSlack - trimCap);
                    trimCap += dCap;
                }
            }
            return new InlineHeaderLayout(true, natBot - trimBot, capCur - trimCap);
        }

        int extra = sharedW - (ultraBot + ultraCap);
        int botRoom = Math.max(0, minBot - ultraBot);
        int capRoom = Math.max(0, minCap - ultraCap);
        int totalRoom = botRoom + capRoom;
        int addBot = totalRoom > 0 ? Math.round((float) extra * botRoom / totalRoom) : 0;
        addBot = Math.max(0, Math.min(botRoom, addBot));
        int addCap = Math.max(0, Math.min(capRoom, extra - addBot));
        int rem = extra - addBot - addCap;
        if (rem > 0) {
            int dBot = Math.min(rem, botRoom - addBot);
            addBot += dBot;
            rem -= dBot;
            if (rem > 0) {
                int dCap = Math.min(rem, capRoom - addCap);
                addCap += dCap;
            }
        }
        return new InlineHeaderLayout(true, ultraBot + addBot, ultraCap + addCap);
    }

    public static int computeUnclippedTitleWidth(
            int currentWidth,
            int measuredTextWidth,
            int compoundPaddingH,
            int slackPx,
            int maxExtraPx,
            int maxWidthInPill,
            boolean isEllipsized) {
        if (currentWidth <= 0 || maxWidthInPill <= currentWidth) return currentWidth;
        int needed = Math.max(0, measuredTextWidth) + Math.max(0, compoundPaddingH) + Math.max(0, slackPx);
        if (isEllipsized && needed > maxWidthInPill) return currentWidth;
        if (needed <= currentWidth) return currentWidth;
        int capped = Math.min(needed, currentWidth + Math.max(0, maxExtraPx));
        int target = Math.min(maxWidthInPill, capped);
        return Math.max(currentWidth, target);
    }

    public static boolean isLikelyChatComposer(
            int widthPx,
            int heightPx,
            int topPx,
            int bottomPx,
            int screenH,
            int headerMaxY,
            int minWidthPx,
            int maxHeightPx,
            int minTopGapPx,
            String hint) {
        if (screenH <= 0 || widthPx < minWidthPx || heightPx <= 0 || heightPx > maxHeightPx) {
            return false;
        }
        int minTop = Math.max(headerMaxY + minTopGapPx, Math.round(screenH * 0.28f));
        if (topPx < minTop || bottomPx < Math.round(screenH * 0.35f)) {
            return false;
        }
        if (hint != null) {
            String h = hint.trim().toLowerCase(Locale.ROOT);
            if (h.contains("search") || h.contains("搜索") || h.contains("搜尋")
                    || h.contains("name") || h.contains("名称") || h.contains("名稱")
                    || h.contains("rename") || h.contains("重命名")
                    || h.contains("title") || h.contains("标题")
                    || h.contains("instructions") || h.contains("指令")
                    || h.contains("description") || h.contains("描述")
                    || h.contains("filter") || h.contains("筛选")) {
                return false;
            }
        }
        return true;
    }

    public static boolean matchesHeaderBotName(String headerName, String snapshotName, String agentId) {
        String h = headerName != null ? headerName.trim() : "";
        String s = snapshotName != null ? snapshotName.trim() : "";
        String id = agentId != null ? agentId.trim() : "";
        if (s.isEmpty() || s.equals(id)) {
            return !h.isEmpty();
        }
        if (h.isEmpty()) {
            return false;
        }
        String cleanHeader = h;
        while (cleanHeader.endsWith("...") || cleanHeader.endsWith("\u2026")) {
            if (cleanHeader.endsWith("...")) {
                cleanHeader = cleanHeader.substring(0, cleanHeader.length() - 3).trim();
            } else {
                cleanHeader = cleanHeader.substring(0, cleanHeader.length() - 1).trim();
            }
        }
        if (cleanHeader.isEmpty()) {
            return false;
        }
        String hLow = cleanHeader.toLowerCase(Locale.ROOT);
        String sLow = s.toLowerCase(Locale.ROOT);
        return hLow.equals(sLow) || sLow.startsWith(hLow) || hLow.startsWith(sLow);
    }
}
