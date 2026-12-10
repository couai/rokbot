import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NATIVE_ROOT = path.resolve(__dirname, '..');
const SRC = path.join(NATIVE_ROOT, 'companion/src/main/java/dev/rokbot/nativeapp');

function findTool(name) {
  const fromPath = cp.spawnSync('which', [name], { encoding: 'utf8' });
  if (fromPath.status === 0 && fromPath.stdout.trim()) return fromPath.stdout.trim();
  const studio = `/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/${name}`;
  return fs.existsSync(studio) ? studio : null;
}

function findAndroidJar() {
  const candidates = [
    process.env.ANDROID_HOME && path.join(process.env.ANDROID_HOME, 'platforms/android-36/android.jar'),
    path.join(os.homedir(), 'Library/Android/sdk/platforms/android-36/android.jar'),
    '/Users/lianqishi/Library/Android/sdk/platforms/android-36/android.jar',
    '/Volumes/ORICO/android/sdk/platforms/android-36/android.jar',
  ].filter(Boolean);
  return candidates.find(p => fs.existsSync(p)) ?? null;
}

test('Android HostApiClient and ModelsActivity support force-applying waiting model reloads', () => {
  const client = fs.readFileSync(path.join(SRC, 'HostApiClient.java'), 'utf8');
  assert.match(client, /public static JSONObject forceReloadModel\(/);
  assert.match(client, /"\/local\/model\/reload\/force"/);
  assert.match(client, /public static JSONObject getAgentContext\(/);
  assert.match(client, /"\/local\/context\/"/);
  assert.match(client, /public static JSONObject compactAgentContext\(/);

  const models = fs.readFileSync(path.join(SRC, 'ModelsActivity.java'), 'utf8');
  assert.match(models, /mReloadForceable = reload\.optBoolean\("forceable", false\);/);
  assert.match(models, /setContentDescription\("force_reload_model_button"\)/);
  assert.match(models, /立即强制应用/);
  assert.match(models, /Force apply now/);
  assert.match(models, /这会中断当前正在运行的任务并重启 Host，被中断的会话会自动恢复。确定立即应用吗？/);
  assert.match(models, /HostApiClient\.forceReloadModel\(this, mAdminPassword\)/);
  assert.match(models, /RokBotSheet\.showConfirm\(/);
  assert.match(models, /private RokBotProgressBar mActionProgress;/);
  // Load automatically starts polling when reload is waiting.
  assert.match(models, /if \("waiting"\.equals\(mReloadStatus\) \|\| "pending"\.equals\(mReloadStatus\)\)[\s\S]*scheduleReloadPoll\(/);
});

test('Android companion DEX and manifest register BotContextActivity, BotContextModel, BotContextChartView, RokBotProgressBar, and RokBotSheet', () => {
  const dex = fs.readFileSync(path.join(NATIVE_ROOT, 'bin/classes2.dex'));
  assert.ok(dex.includes(Buffer.from('BotContextActivity')), 'classes2.dex includes BotContextActivity');
  assert.ok(dex.includes(Buffer.from('BotContextModel')), 'classes2.dex includes BotContextModel');
  assert.ok(dex.includes(Buffer.from('BotContextChartView')), 'classes2.dex includes BotContextChartView');
  assert.ok(dex.includes(Buffer.from('RokBotProgressBar')), 'classes2.dex includes RokBotProgressBar');
  assert.ok(dex.includes(Buffer.from('RokBotSheet')), 'classes2.dex includes RokBotSheet');

  const manifestPatcher = fs.readFileSync(path.join(NATIVE_ROOT, 'patchers/manifest.mjs'), 'utf8');
  assert.ok(manifestPatcher.includes('dev.rokbot.nativeapp.BotContextActivity'), 'manifest registers BotContextActivity');

  const contextAct = fs.readFileSync(path.join(SRC, 'BotContextActivity.java'), 'utf8');
  assert.doesNotMatch(contextAct, /\bAlertDialog\b/, 'BotContextActivity uses RokBotSheet instead of stock AlertDialog');
  assert.doesNotMatch(contextAct, /\bProgressBar\b/, 'BotContextActivity uses RokBotProgressBar instead of stock ProgressBar');
  assert.match(contextAct, /RokBotSheet\.showContentViewer\(/);
  assert.match(contextAct, /RokBotSheet\.showConfirm\(/);
  assert.match(contextAct, /new RokBotProgressBar\(/);
  assert.match(contextAct, /setContentDescription\("force_compact_context_button"\)/);
  assert.match(contextAct, /HostApiClient\.compactAgentContext\(this, mAgentId, true\)/);
  assert.match(contextAct, /BotProfileCardBridge\.invalidateCache\(\)/);
});

test('BotContextModel JVM unit tests: JSON parsing, token formatting, thresholds, and card summary', (t) => {
  const javac = findTool('javac');
  const java = findTool('java');
  const androidJar = findAndroidJar();
  if (!javac || !java || !androidJar) {
    t.skip('JDK or android-36 android.jar unavailable');
    return;
  }

  // Reuse ORG_JSON_SHIM from bot-profile-card.test.mjs so BotContextModel runs on plain JVM.
  const cardTestSrc = fs.readFileSync(path.join(__dirname, 'bot-profile-card.test.mjs'), 'utf8');
  const shimMatch = /const ORG_JSON_SHIM = \{([\s\S]*?)\n\};/.exec(cardTestSrc);
  assert.ok(shimMatch, 'extract ORG_JSON_SHIM from bot-profile-card.test.mjs');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-ctx-jvm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const classes = path.join(tmp, 'classes');
  fs.mkdirSync(classes);

  // Extract JSONObject / JSONArray / Mini from bot-profile-card.test.mjs via dynamic ESM shim generator
  const shimExtractor = path.join(tmp, 'extract.mjs');
  fs.writeFileSync(shimExtractor, `
    import fs from 'node:fs';
    import path from 'node:path';
    ${shimMatch[0]}
    for (const [rel, body] of Object.entries(ORG_JSON_SHIM)) {
      const out = path.join(${JSON.stringify(tmp)}, 'shim', rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, body);
    }
  `);
  cp.execFileSync(process.execPath, [shimExtractor], { stdio: 'pipe' });

  const shimFiles = [];
  const walk = (dir, out) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (entry.name.endsWith('.java')) out.push(full);
    }
  };
  walk(path.join(tmp, 'shim'), shimFiles);
  cp.execFileSync(javac, ['--release', '17', '-encoding', 'UTF-8', '-d', classes, ...shimFiles], { stdio: 'pipe' });

  const companionFiles = [];
  walk(path.join(NATIVE_ROOT, 'companion/compile-stubs/src/main/java'), companionFiles);
  walk(path.join(NATIVE_ROOT, 'companion/src/main/java'), companionFiles);

  const harness = path.join(tmp, 'BotContextHarness.java');
  fs.writeFileSync(harness, `package dev.rokbot.nativeapp;
import org.json.JSONObject;

public class BotContextHarness {
  static void eq(Object actual, Object expected, String label) {
    if (actual == null ? expected != null : !actual.equals(expected)) {
      throw new AssertionError(label + ": expected <" + expected + "> got <" + actual + ">");
    }
  }
  static void ok(boolean cond, String label) {
    if (!cond) throw new AssertionError(label);
  }
  public static void main(String[] args) throws Exception {
    eq(BotContextModel.formatTokens(0), "0", "0 tokens");
    eq(BotContextModel.formatTokens(850), "850", "850 tokens");
    eq(BotContextModel.formatTokens(2900), "2.9K", "2.9K");
    eq(BotContextModel.formatTokens(64900), "64.9K", "64.9K");
    eq(BotContextModel.formatTokens(200000), "200K", "200K");
    eq(BotContextModel.formatTokens(1000000), "1M", "1M");
    eq(BotContextModel.formatTokens(1200000), "1.2M", "1.2M");

    String json = "{"
      + "\\"ok\\":true,"
      + "\\"agentId\\":\\"bot-1\\","
      + "\\"agentName\\":\\"Coder\\","
      + "\\"isRunning\\":false,"
      + "\\"inFlight\\":false,"
      + "\\"source\\":\\"live\\","
      + "\\"model\\":\\"claude-sonnet-4-5\\","
      + "\\"providerName\\":\\"sub2api\\","
      + "\\"usedTokens\\":64900,"
      + "\\"contextWindowTokens\\":1000000,"
      + "\\"usagePercent\\":6.5,"
      + "\\"remainingTokens\\":935100,"
      + "\\"estimatedRemainingRequests\\":115,"
      + "\\"health\\":\\"healthy\\","
      + "\\"promptCache\\":{\\"supported\\":true,\\"hitRatePercent\\":98,\\"cacheReadTokens\\":63600,\\"cacheWriteTokens\\":1300,\\"uncachedInputTokens\\":0},"
      + "\\"compaction\\":{\\"enabled\\":true,\\"thresholdTokens\\":200000,\\"thresholdPercentOfWindow\\":20,\\"thresholdSource\\":\\"model\\",\\"idleMs\\":300000},"
      + "\\"breakdown\\":{\\"systemTokens\\":2900,\\"toolsTokens\\":3700,\\"toolResultsTokens\\":45100,\\"conversationTokens\\":13200,\\"remainingTokens\\":935100,\\"systemCount\\":1,\\"toolsCount\\":4,\\"toolResultsCount\\":3,\\"conversationCount\\":6},"
      + "\\"items\\":[{\\"id\\":\\"s-0\\",\\"category\\":\\"system\\",\\"title\\":\\"系统提示词\\",\\"tokens\\":2900,\\"charCount\\":4200,\\"truncated\\":false,\\"preview\\":\\"Be concise.\\",\\"content\\":\\"Be concise.\\"}]"
      + "}";
    BotContextModel.ContextSnapshot snap = BotContextModel.parseSnapshot(new JSONObject(json));
    eq(snap.usedTokens, 64900L, "parsed usedTokens");
    eq(snap.compaction.thresholdTokens, 200000L, "parsed thresholdTokens");
    eq(snap.breakdown.toolResultsTokens, 45100L, "parsed toolResultsTokens");
    eq(snap.items.size(), 1, "parsed items");
    eq(BotContextModel.healthLabel(snap.health, true), "健康", "health zh");
    eq(BotContextModel.sourceLabel(snap.source, false, false, true), "实时", "source zh");
    String thDetail = BotContextModel.formatThresholdDetail(snap.compaction, true);
    ok(thDetail.contains("200K") && thDetail.contains("模型单独阈值"), "threshold detail zh: " + thDetail);
    String cardDetail = BotContextModel.formatCardDetail(snap, 0, true);
    ok(cardDetail.contains("64.9K / 1M") && cardDetail.contains("阈值 200K"), "card detail zh: " + cardDetail);
    eq(BotContextModel.formatCardDetail(null, 404, true), "上下文查看暂不可用（需升级 Host）", "404 zh");
    eq(BotContextModel.formatCardDetail(null, 403, false), "Admin permission required", "403 en");
    System.out.println("BOT_CONTEXT_MODEL_JVM_OK");
  }
}
`);

  cp.execFileSync(
    javac,
    ['--release', '17', '-encoding', 'UTF-8', '-nowarn', '-cp', `${classes}:${androidJar}`, '-d', classes, ...companionFiles, harness],
    { stdio: 'pipe' },
  );
  const out = cp.execFileSync(java, ['-cp', `${classes}:${androidJar}`, 'dev.rokbot.nativeapp.BotContextHarness'], { encoding: 'utf8' });
  assert.match(out, /BOT_CONTEXT_MODEL_JVM_OK/);
});
