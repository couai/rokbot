import assert from 'node:assert/strict';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = path.join(ROOT, 'android/companion/src/main/java/dev/rokbot/nativeapp');

const ORG_JSON_SHIM = {
  'org/json/JSONException.java': `package org.json;
public class JSONException extends Exception {
  public JSONException(String message) { super(message); }
}`,
  'org/json/JSONArray.java': `package org.json;
import java.util.*;
public class JSONArray {
  final List<Object> items = new ArrayList<>();
  public JSONArray() {}
  public JSONArray(String src) { /* parsed by helper */ }
  public JSONArray put(Object v) { items.add(v); return this; }
  public int length() { return items.size(); }
  public Object opt(int i) { return i >= 0 && i < items.size() ? items.get(i) : null; }
  public JSONObject optJSONObject(int i) { Object v = opt(i); return v instanceof JSONObject ? (JSONObject) v : null; }
  public String optString(int i, String def) { Object v = opt(i); return v == null ? def : String.valueOf(v); }
}`,
  'org/json/JSONObject.java': `package org.json;
import java.util.*;
public class JSONObject {
  public static final Object NULL = new Object();
  final Map<String, Object> map = new LinkedHashMap<>();
  public JSONObject() {}
  public JSONObject(String src) {}
  public JSONObject put(String k, Object v) { map.put(k, v); return this; }
  public JSONObject put(String k, boolean v) { map.put(k, v); return this; }
  public JSONObject put(String k, int v) { map.put(k, v); return this; }
  public JSONObject put(String k, long v) { map.put(k, v); return this; }
  public Object opt(String k) { return map.get(k); }
  public String optString(String k, String def) { Object v = map.get(k); return v == null || v == NULL ? def : String.valueOf(v); }
  public boolean optBoolean(String k, boolean def) { Object v = map.get(k); return v instanceof Boolean ? (Boolean) v : def; }
  public int optInt(String k, int def) { Object v = map.get(k); return v instanceof Number ? ((Number) v).intValue() : def; }
  public long optLong(String k, long def) { Object v = map.get(k); return v instanceof Number ? ((Number) v).longValue() : def; }
  public JSONObject optJSONObject(String k) { Object v = map.get(k); return v instanceof JSONObject ? (JSONObject) v : null; }
  public JSONArray optJSONArray(String k) { Object v = map.get(k); return v instanceof JSONArray ? (JSONArray) v : null; }
}`,
};

test('Android TaskProgressModel JVM unit tests: JSON parsing and zh/en formatting', (t) => {
  const javac = ['javac', '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac']
    .find((bin) => { try { return cp.spawnSync(bin, ['-version']).status === 0; } catch { return false; } });
  if (!javac) return t.skip('JDK javac is required');
  const java = javac.endsWith('javac') ? javac.slice(0, -1) : 'java';

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-android-tp-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const classes = path.join(tmp, 'classes');
  const srcOut = path.join(tmp, 'src');
  fs.mkdirSync(classes);
  fs.mkdirSync(srcOut);

  const javaFiles = [];
  for (const [rel, body] of Object.entries(ORG_JSON_SHIM)) {
    const out = path.join(srcOut, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, body);
    javaFiles.push(out);
  }
  const modelSrc = path.join(SRC, 'TaskProgressModel.java');
  const harness = path.join(tmp, 'TaskProgressHarness.java');
  fs.writeFileSync(harness, `package dev.rokbot.nativeapp;
import org.json.JSONArray;
import org.json.JSONObject;

public class TaskProgressHarness {
  static void eq(Object actual, Object expected, String label) {
    if (actual == null ? expected != null : !actual.equals(expected)) {
      throw new AssertionError(label + ": expected <" + expected + "> got <" + actual + ">");
    }
  }
  static void ok(boolean cond, String label) {
    if (!cond) throw new AssertionError(label);
  }
  public static void main(String[] args) throws Exception {
    JSONObject ap = new JSONObject()
      .put("summary", "调研酒店")
      .put("phase", "working")
      .put("done", 1)
      .put("total", 3)
      .put("open", 2)
      .put("runningWorkers", 1);
    JSONObject task1 = new JSONObject().put("key", "T-1").put("title", "步骤一").put("status", "done");
    JSONObject task2 = new JSONObject().put("key", "T-2").put("title", "调研酒店").put("status", "in_progress");
    JSONObject worker1 = new JSONObject().put("kind", "subagent").put("workId", "w-1").put("title", "查价格").put("status", "running").put("elapsedMs", 65000L).put("toolCallCount", 3).put("stalled", false);
    JSONObject snapObj = new JSONObject()
      .put("agentId", "bot-1")
      .put("name", "Mimi")
      .put("isRunning", true)
      .put("activeProgress", ap)
      .put("tasks", new JSONArray().put(task1).put(task2))
      .put("workers", new JSONArray().put(worker1))
      .put("activity", new JSONArray().put(new JSONObject().put("kind", "tool").put("label", "打开网页")));
    TaskProgressModel.AgentProgressSnapshot snap = TaskProgressModel.parseSnapshot(new JSONObject().put("snapshot", snapObj));
    eq(snap.agentId, "bot-1", "agentId");
    eq(snap.tasks.size(), 2, "tasks size");
    eq(snap.workers.size(), 1, "workers size");
    eq(TaskProgressModel.formatStripSummary(snap, true), "1/3 · 调研酒店", "strip summary");
    eq(TaskProgressModel.formatDuration(65000L, true), "1分5秒", "duration zh");
    eq(TaskProgressModel.archetypeLabel("companion", true), "温暖伙伴", "archetype zh");
    eq(TaskProgressModel.statusLabel("for_review", false), "Needs Review", "status en");

    JSONObject proactiveRes = new JSONObject()
      .put("settings", new JSONObject()
        .put("defaults", new JSONObject().put("enabled", true).put("mode", "full").put("maxDailyPerBot", 5))
        .put("bots", new JSONObject().put("bot-1", new JSONObject()
          .put("quietHours", new JSONObject().put("enabled", true).put("start", "23:00").put("end", "07:00")))))
      .put("bots", new JSONArray().put(new JSONObject()
        .put("agentId", "bot-1")
        .put("name", "Mimi")
        .put("persona", new JSONObject().put("archetype", "companion").put("labelZh", "温暖伙伴").put("labelEn", "Warm Companion"))
        .put("state", new JSONObject().put("dailySentCount", 1).put("unansweredCount", 0))));
    TaskProgressModel.ProactiveSettingsBundle bundle = TaskProgressModel.parseProactiveSettings(proactiveRes);
    eq(bundle.defaults.maxDailyPerBot, 5, "maxDailyPerBot");
    eq(bundle.bots.size(), 1, "bots size");
    eq(bundle.bots.get(0).persona.archetype, "companion", "bot archetype");
    eq(bundle.bots.get(0).quietMode, "custom", "bot quietMode");
    eq(bundle.bots.get(0).quietStart, "23:00", "bot quietStart");
    eq(bundle.bots.get(0).quietEnd, "07:00", "bot quietEnd");

    long nowMs = 1_800_000_000_000L;
    java.util.List<TaskProgressModel.TaskItem> rawTasks = java.util.Arrays.asList(
      new TaskProgressModel.TaskItem("T-1", "Done", "done", "", nowMs - 1000L),
      new TaskProgressModel.TaskItem("T-2", "Old", "for_review", "", nowMs - TaskProgressModel.STALE_OPEN_MS - 1000L),
      new TaskProgressModel.TaskItem("T-3", "Stale", "in_progress", "", nowMs - TaskProgressModel.STALE_IN_PROGRESS_MS - 1000L),
      new TaskProgressModel.TaskItem("T-4", "Older", "in_progress", "", nowMs - 60_000L),
      new TaskProgressModel.TaskItem("T-5", "Newest", "in_progress", "", nowMs - 5_000L)
    );
    java.util.List<TaskProgressModel.TaskItem> filtered = TaskProgressModel.filterCurrentTasks(rawTasks, false, false, nowMs);
    eq(filtered.size(), 2, "filtered current tasks size");
    eq(filtered.get(0).key, "T-5", "filtered newest first");
    eq(filtered.get(1).key, "T-4", "filtered second");
  }
}`);

  cp.execFileSync(javac, ['--release', '17', '-encoding', 'UTF-8', '-d', classes, ...javaFiles, modelSrc, harness], { stdio: 'pipe' });
  cp.execFileSync(java, ['-cp', classes, 'dev.rokbot.nativeapp.TaskProgressHarness'], { stdio: 'pipe' });
});

test('Android companion DEX and manifest register TaskProgressActivity and ProactiveSettingsActivity cleanly', () => {
  const dex = fs.readFileSync(path.join(ROOT, 'android/bin/classes2.dex'));
  const manifestJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'android/recipes/manifest.json'), 'utf8'));
  const dexSha = crypto.createHash('sha256').update(dex).digest('hex');
  assert.equal(manifestJson.companionDexSha256, dexSha, 'manifest.json companionDexSha256 matches classes2.dex');
  assert.ok(dex.includes(Buffer.from('TaskProgressActivity')), 'classes2.dex includes TaskProgressActivity');
  assert.ok(dex.includes(Buffer.from('ProactiveSettingsActivity')), 'classes2.dex includes ProactiveSettingsActivity');
  assert.ok(dex.includes(Buffer.from('TaskProgressOverlay')), 'classes2.dex includes TaskProgressOverlay');

  const manifestPatcher = fs.readFileSync(path.join(ROOT, 'android/patchers/manifest.mjs'), 'utf8');
  assert.ok(manifestPatcher.includes('dev.rokbot.nativeapp.TaskProgressActivity'));
  assert.ok(manifestPatcher.includes('dev.rokbot.nativeapp.ProactiveSettingsActivity'));

  const boot = fs.readFileSync(path.join(SRC, 'RokBotBootstrap.java'), 'utf8');
  assert.ok(boot.includes('TaskProgressOverlay.onReactResumed'));
  assert.ok(!boot.includes('BotProfileModelOverlay.onReactResumed'));

  const storageJava = fs.readFileSync(path.join(SRC, 'Storage.java'), 'utf8');
  assert.ok(storageJava.includes('isTaskCapsuleEnabled') && storageJava.includes('setTaskCapsuleEnabled'));
  const overlayJava = fs.readFileSync(path.join(SRC, 'TaskProgressOverlay.java'), 'utf8');
  assert.ok(overlayJava.includes('Storage.isTaskCapsuleEnabled'));
  assert.ok(!overlayJava.includes('renderProfilePill'), 'TaskProgressOverlay must not render bottom capsule pill on Bot profile');
  assert.match(overlayJava, /if\s*\(screen\.isBotProfile\)\s*\{\s*hideOverlay\(decor\);\s*removePopoverImmediate\(decor\);\s*return;\s*\}/);
  assert.ok(overlayJava.includes('fitsInline') && overlayJava.includes('rightControlBottom'), 'TaskProgressOverlay must drop below header controls when inline space is narrow');
  const bridgeJava = fs.readFileSync(path.join(SRC, 'BotProfileCardBridge.java'), 'utf8');
  assert.ok(bridgeJava.includes('TaskProgressActivity.class') && bridgeJava.includes('ProactiveSettingsActivity.class'));
  const proactiveJava = fs.readFileSync(path.join(SRC, 'ProactiveSettingsActivity.java'), 'utf8');
  assert.ok(proactiveJava.includes('Storage.isTaskCapsuleEnabled') && proactiveJava.includes('Storage.setTaskCapsuleEnabled'));
  assert.ok(proactiveJava.includes('BotProfileCardBridge.invalidateCache()'));
});
