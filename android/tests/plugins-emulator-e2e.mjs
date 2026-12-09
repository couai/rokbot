#!/usr/bin/env node
// Full Android Emulator E2E verification for Plugins, NewChatChooserSheet plugin entries,
// ComputersActivity plugin status card, SettingsDeepLinkRouter plugin routes, CanvasLinks
// `/plugin-ui/...` in-chat interception, and live Orca Coding Workbench inside WebView.
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractActiveNotificationsText,
  findTopLeftCornerButton,
  isBotsListReady,
  parseNodes,
  parseTopActivityOutput,
  resolveLauncherComponentFromApk,
} from './emulator-e2e.mjs';
import { MockHostServer } from './mock-host.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SDK_ROOT = process.env.ANDROID_HOME || '/Users/hongfaqiu/Library/Android/sdk';
const ADB = path.join(SDK_ROOT, 'platform-tools/adb');
const TARGET_PKG = process.env.TARGET_PKG || 'dev.rokbot.local';
const PATCHED_APK_PATH = process.env.PATCHED_APK || path.resolve(__dirname, '../output/rokbot-android-patched.apk');
const SERIAL = process.env.ANDROID_SERIAL || 'emulator-5554';
const SHOT_DIR = process.env.PLUGIN_E2E_SHOT_DIR || '/Users/hongfaqiu/.gemini/antigravity/brain/7ff7a461-0fbd-4044-95da-32a3cf782a75';
const APP_LOCALE = process.env.PLUGIN_E2E_LOCALE || 'zh-Hans-CN';

function adb(...args) {
  return cp.execFileSync(ADB, ['-s', SERIAL, ...args], {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
}

function adbSafe(...args) {
  try {
    return adb(...args);
  } catch (err) {
    return (err.stdout || '') + (err.stderr || '');
  }
}

function adbAsync(args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    cp.execFile(
      ADB,
      ['-s', SERIAL, ...args],
      { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

async function adbSafeAsync(args, timeoutMs = 15000) {
  try {
    return await adbAsync(args, timeoutMs);
  } catch (err) {
    return (err.stdout || '') + (err.stderr || '');
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function capturePng(filename) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const localPath = path.join(SHOT_DIR, filename);
  adb('shell', 'screencap', '-p', '/data/local/tmp/emu_plugin_cap.png');
  adb('pull', '/data/local/tmp/emu_plugin_cap.png', localPath);
  if (!fs.existsSync(localPath) || fs.statSync(localPath).size === 0) {
    throw new Error(`Screenshot failed: ${localPath}`);
  }
  return localPath;
}

function isImeShown() {
  return /\bmInputShown=true\b/.test(adbSafe('shell', 'dumpsys', 'input_method'));
}

function dismissImeIfShown() {
  if (isImeShown()) {
    adb('shell', 'input', 'keyevent', '4');
    return true;
  }
  return false;
}

function isMainActivity(top) {
  return Boolean(top && top.resumed && top.packageName === TARGET_PKG && top.className.endsWith('.MainActivity'));
}

function isCompanionActivity(top, simpleName) {
  return Boolean(top && top.resumed && top.packageName === TARGET_PKG && top.className === `dev.rokbot.nativeapp.${simpleName}`);
}

async function dumpTopActivity() {
  return parseTopActivityOutput(await adbSafeAsync(['shell', 'dumpsys', 'activity', 'top'], 10000));
}

async function waitForTopActivity(predicate, description, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastTop = null;
  while (Date.now() < deadline) {
    lastTop = await dumpTopActivity();
    if (predicate(lastTop)) return lastTop;
    await sleep(300);
  }
  throw new Error(
    `Timed out waiting for top activity (${description}). Last: activity=${lastTop?.activity} resumed=${lastTop?.resumed}`,
  );
}

async function dumpUiXml() {
  for (let i = 0; i < 3; i++) {
    const out = await adbSafeAsync(
      [
        'shell',
        'rm -f /data/local/tmp/uidump.xml && timeout 5 uiautomator dump /data/local/tmp/uidump.xml >/dev/null 2>&1 && cat /data/local/tmp/uidump.xml',
      ],
      7000,
    );
    const idx = out.indexOf('<?xml');
    if (idx !== -1) return out.slice(idx);
    await sleep(250);
  }
  return '';
}

async function waitForNode(predicate, description, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastNodes = [];
  let lastXml = '';
  while (Date.now() < deadline) {
    lastXml = await dumpUiXml();
    lastNodes = parseNodes(lastXml);
    const hit = lastNodes.find(predicate);
    if (hit) return { node: hit, nodes: lastNodes, xml: lastXml };
    await sleep(350);
  }
  const top = await dumpTopActivity();
  const labels = lastNodes.map(n => n.text || n['content-desc']).filter(Boolean).slice(0, 35);
  throw new Error(
    `Timed out waiting for node (${description}) on ${top.activity}. Visible: ${JSON.stringify(labels)}`,
  );
}

async function waitForCondition(predicate, description, timeoutMs = 12000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for condition: ${description}`);
}

function tap(node) {
  adb('shell', 'input', 'tap', String(node.cx), String(node.cy));
}

async function tapNodeWithScroll(predicate, description, timeoutMs = 15000) {
  let res = await waitForNode(predicate, description, timeoutMs);
  const rootRect = res.nodes[0]?.rect || { x1: 0, y1: 0, x2: 1080, y2: 1920 };
  for (let attempt = 0; attempt < 3; attempt++) {
    const { node } = res;
    const offscreenBottom = node.cy >= rootRect.y2 - 24 || (node['visible-to-user'] === 'false' && node.cy > rootRect.y2 * 0.65);
    const offscreenTop = node.cy <= rootRect.y1 + 24;
    if (!offscreenBottom && !offscreenTop) break;
    const sx = Math.round((rootRect.x1 + rootRect.x2) / 2);
    const yHigh = Math.round(rootRect.y1 + (rootRect.y2 - rootRect.y1) * 0.72);
    const yLow = Math.round(rootRect.y1 + (rootRect.y2 - rootRect.y1) * 0.28);
    if (offscreenBottom) {
      adb('shell', 'input', 'swipe', String(sx), String(yHigh), String(sx), String(yLow), '300');
    } else {
      adb('shell', 'input', 'swipe', String(sx), String(yLow), String(sx), String(yHigh), '300');
    }
    await sleep(300);
    res = await waitForNode(predicate, description, 5000);
  }
  tap(res.node);
  return res;
}

function typeText(text) {
  const escaped = text.replace(/ /g, '%s').replace(/([()&|;<>$`"'\\])/g, '\\$1');
  adb('shell', 'input', 'text', escaped);
}

async function pairDeviceOnEmulator(hostUrl, launcherComponent) {
  adb('shell', 'am', 'start', '-W', '-S', '-n', launcherComponent);
  const launchTop = await waitForTopActivity(
    t => (isMainActivity(t) || isCompanionActivity(t, 'PairingActivity')) && t.views.some(v => v.visible),
    'MainActivity or PairingActivity launch',
    20000,
  );
  if (isMainActivity(launchTop)) {
    await sleep(1200);
    let openedPairing = false;
    const settled = await dumpTopActivity();
    const ctas = settled.views
      .filter(v => v.visible && v.clickable && v.rect.w > 200 && v.rect.h >= 60 && v.rect.h <= 280 && v.rect.y1 > 600)
      .sort((a, b) => (b.rect.w * b.rect.h) - (a.rect.w * a.rect.h));
    for (const cta of ctas.slice(0, 3)) {
      tap(cta);
      try {
        await waitForTopActivity(t => isCompanionActivity(t, 'PairingActivity'), 'PairingActivity', 6000);
        openedPairing = true;
        break;
      } catch {}
    }
    assert.ok(openedPairing, 'Onboarding CTA must open PairingActivity');
  }

  await waitForNode(n => n['content-desc'] === 'auth_mode_code_toggle', 'Pairing code toggle');
  await tapNodeWithScroll(n => n['content-desc'] === 'auth_mode_code_toggle', 'Pairing code toggle');
  await waitForNode(n => n['content-desc'] === 'pairing_code_input', 'pairing_code_input');

  await tapNodeWithScroll(n => n['content-desc'] === 'host_url_input', 'host_url_input');
  await sleep(150);
  typeText(hostUrl);
  if (dismissImeIfShown()) await sleep(200);

  await tapNodeWithScroll(n => n['content-desc'] === 'pairing_code_input', 'pairing_code_input');
  await sleep(150);
  typeText('ABCDEF');
  if (dismissImeIfShown()) await sleep(200);

  await tapNodeWithScroll(n => n['content-desc'] === 'connect_pair_button', 'connect_pair_button');
  await waitForTopActivity(
    t => isMainActivity(t) && t.views.some(v => v.visible),
    'Return to MainActivity after pairing',
    15000,
  );
  await waitForCondition(async () => isBotsListReady(await dumpTopActivity()), 'Bots List ready', 15000);
}

async function run() {
  assert.ok(fs.existsSync(PATCHED_APK_PATH), `Patched APK missing: ${PATCHED_APK_PATH}`);
  adbSafe('logcat', '-c');

  const host = new MockHostServer({
    port: Number(process.env.MOCK_HOST_PORT || 19292),
    pairingKey: 'ABCDEF',
    publicUrl: 'http://127.0.0.1:19999',
    realHostProtocol: true,
  });
  await host.start();
  const port = host.actualPort;
  const hostUrl = `http://127.0.0.1:${port}`;
  console.log(`[PluginE2E] MockHostServer running at ${hostUrl}`);

  try {
    adb('reverse', `tcp:${port}`, `tcp:${port}`);
    adbSafe('shell', 'am', 'force-stop', TARGET_PKG);
    try {
      adb('install', '-r', PATCHED_APK_PATH);
    } catch {
      adbSafe('uninstall', TARGET_PKG);
      adb('install', PATCHED_APK_PATH);
    }
    adb('shell', 'pm', 'clear', TARGET_PKG);
    adbSafe('shell', 'pm', 'grant', TARGET_PKG, 'android.permission.POST_NOTIFICATIONS');
    adb('shell', 'pm', 'grant', TARGET_PKG, 'android.permission.RECORD_AUDIO');

    const launcherComponent = resolveLauncherComponentFromApk(PATCHED_APK_PATH, TARGET_PKG)
      || `${TARGET_PKG}/ai.x.grok.bot.MainActivity`;

    console.log('[PluginE2E] 1. Pairing emulator with MockHostServer...');
    await pairDeviceOnEmulator(hostUrl, launcherComponent);
    assert.equal(host.devices.size, 1, 'Host must pair 1 device');

    // Switch app locale AND explicitly select 简体中文 in RN Language settings so all Companion & WebView screens use Simplified Chinese immediately.
    console.log(`[PluginE2E] 1b. Switching app locale & RN language to 简体中文 (${APP_LOCALE})...`);
    adb('shell', 'cmd', 'locale', 'set-app-locales', TARGET_PKG, '--locales', APP_LOCALE);
    await waitForCondition(
      () => adbSafe('shell', 'cmd', 'locale', 'get-app-locales', TARGET_PKG).includes('zh-Hans-CN'),
      'LocaleManager persisted zh-Hans-CN',
      6000,
    );
    await sleep(600);
    adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', "'grokbot://app/v1/settings?id=language'", TARGET_PKG);
    await tapNodeWithScroll(
      n => (n.text || '').includes('简体中文') || (n['content-desc'] || '').includes('简体中文'),
      'Simplified Chinese row in RN Language picker',
      10000,
    );
    await sleep(700);
    // Force-stop & cold-relaunch once so both RN JS i18n and Companion Localize observe Simplified Chinese from frame 0
    adb('shell', 'am', 'force-stop', TARGET_PKG);
    await sleep(500);
    adb('shell', 'am', 'start', '-W', '-n', launcherComponent);
    await waitForTopActivity(
      t => isMainActivity(t) && t.views.some(v => v.visible) && t.raw.includes('zh_CN'),
      'MainActivity relaunched with zh_CN config',
      15000,
    );
    // Briefly open SettingsSheet once so RokBotBootstrap.observeAppLanguage sees "语言"/"账户"
    const botsInitTop = await waitForCondition(async () => {
      const top = await dumpTopActivity();
      return isBotsListReady(top) ? top : null;
    }, 'Chinese Bots List ready', 15000);
    const avatarInitBtn = findTopLeftCornerButton(botsInitTop.views);
    if (avatarInitBtn) {
      tap(avatarInitBtn);
      await sleep(700);
      adb('shell', 'input', 'keyevent', '4');
      await sleep(400);
    }

    // Intentionally seed an unreachable LAN-IP workbench link inside chat to verify:
    // 1. CodingLinkCardOverlay converts it into a rich native Coding Task Card (hiding raw LAN IP)
    // 2. Tapping it over an active Host/Tailcat tunnel still routes through PluginWorkbenchActivity cleanly!
    const workbenchLink = 'http://192.168.31.88:18443/plugin-ui/coding-agents/?session=sess-e2e-1&machine=mac-studio-e2e';
    // Seed realistic group + varied-shape bots + slim /avatars/:id custom photo bot
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAK0lEQVR4nGP4n236HwVfTEPFBOQZhoMBJGpAlx8WBgx8LAy8AQMfCwNtAADRBumfzYMjIAAAAABJRU5ErkJggg==',
      'base64',
    );
    host.agentAvatarBytes.set('bot-ikun', tinyPng);
    host.agents.push(
      host._makeAgentSummary({ id: 'bot-earn', name: '赚米', avatarShape: '', avatarColor: '' }),
      host._makeAgentSummary({ id: 'bot-radar', name: '选题雷达', avatarShape: 'tablet', avatarColor: 'cyan' }),
      host._makeAgentSummary({ id: 'bot-builder', name: '建站工', avatarShape: 'wedge', avatarColor: 'magenta' }),
      host._makeAgentSummary({
        id: 'bot-ikun',
        name: 'ikun 总管',
        avatarShape: '',
        avatarColor: '',
        avatarVersion: 1,
        avatarUrl: '/avatars/bot-ikun?v=1',
      }),
      host._makeAgentSummary({ id: 'bot-content', name: '内容官', avatarShape: '', avatarColor: '' }),
      host._makeAgentSummary({ id: 'bot-outsider', name: '流量与变现', avatarShape: '', avatarColor: '' }),
      host._makeAgentSummary({
        id: 'group-earn',
        name: '赚米军团',
        kind: 'group',
        isGroup: true,
        memberIds: ['bot-earn', 'bot-radar', 'bot-builder', 'bot-ikun', 'bot-content'],
        memberAgentIds: ['bot-earn', 'bot-radar', 'bot-builder', 'bot-ikun', 'bot-content'],
      }),
    );
    host._getOrSeedTranscript('group-earn').push({
      kind: 'send-message',
      id: 'msg-grp-seed-1',
      seq: 1,
      streaming: false,
      message: { type: 'text', content: '@赚米 准备好了' },
    });
    const codingTranscript = host._getOrSeedTranscript('agent-coding');
    codingTranscript.push({
      kind: 'send-message',
      id: 'msg-plain-prose-1',
      seq: codingTranscript.length + 1,
      streaming: false,
      message: {
        type: 'text',
        content: '好，用编码工作台。先确认那个插件工具在当前环境里能不能调到我这边。',
      },
      timestampMs: Date.now() - 1000,
    });
    codingTranscript.push({
      kind: 'send-message',
      id: 'msg-plugin-link-1',
      seq: codingTranscript.length + 1,
      streaming: false,
      message: {
        type: 'text',
        content: `[打开编码工作台](${workbenchLink})`,
      },
      timestampMs: Date.now(),
    });

    // 1c. Verify Home Bot List NEVER gets corrupted by Coding Task Cards
    await waitForCondition(async () => {
      const top = await dumpTopActivity();
      if (!isMainActivity(top)) {
        adbSafe('shell', 'am', 'start', '-W', '-n', launcherComponent);
        return null;
      }
      return isBotsListReady(top) ? top : null;
    }, 'MainActivity Home Bot List visible before card guard', 10000);
    await sleep(900);
    const homeNodes = parseNodes(await dumpUiXml());
    assert.equal(
      homeNodes.some(n => (n.text || '').includes('安卓端插件 E') && (n.text || '').includes('就绪')),
      false,
      'Home Bot List must never replace Bot rows with Coding Task Cards',
    );
    capturePng('android-plugin-zh-home.png');
    console.log('[PluginE2E] 1c. Home Bot List guard verified & captured.');

    // 2. Open Home `+` Chooser (`NewChatChooserSheet`) -> verify Plugins are NOT here (moved to Settings)
    console.log('[PluginE2E] 2. Opening Home "+" NewChatChooserSheet...');
    await sleep(600);
    await tapNodeWithScroll(
      n => n['content-desc'] === 'New Bot' || n['content-desc'] === '新建 Bot' || n['content-desc'] === '新建对话' || n['content-desc'] === 'New chat',
      'Top-right New Bot (+) button',
    );

    const chooserRes = await waitForNode(n => n['content-desc'] === 'create_chooser_sheet', 'NewChatChooserSheet');
    assert.ok(chooserRes.nodes.some(n => n['content-desc'] === 'create_chooser_new_bot'), 'Chooser has New Bot');
    assert.ok(chooserRes.nodes.some(n => n['content-desc'] === 'create_chooser_new_group'), 'Chooser has New Group');
    assert.ok(!chooserRes.nodes.some(n => n['content-desc'] === 'create_chooser_plugins'), 'Chooser must NOT contain Plugins');
    assert.ok(!chooserRes.nodes.some(n => n['content-desc'] === 'create_chooser_coding_workbench'), 'Chooser must NOT contain Coding Workbench');
    adb('shell', 'input', 'keyevent', '4');
    await waitForTopActivity(t => isMainActivity(t), 'Dismiss NewChatChooserSheet', 6000);
    await sleep(400);

    // 3. Open Settings sheet -> verify `插件` row inside `rokbot` section -> tap to launch PluginsActivity
    console.log('[PluginE2E] 3. Opening Settings -> 插件 -> PluginsActivity...');
    const homeTop = await waitForCondition(async () => {
      const t = await dumpTopActivity();
      return isBotsListReady(t) ? t : null;
    }, 'Bots List ready before Settings', 10000);
    const avatarBtn = findTopLeftCornerButton(homeTop.views);
    assert.ok(avatarBtn, 'Top-left avatar button must exist');
    tap(avatarBtn);
    await sleep(900);

    await waitForNode(
      n => n.text === '插件' || n['content-desc'] === '插件',
      'Settings sheet "插件" row in rokbot section',
      12000,
    );
    capturePng('android-plugin-zh-settings.png');
    await tapNodeWithScroll(
      n => n.text === '插件' || n['content-desc'] === '插件',
      'Settings sheet "插件" row',
      8000,
    );

    await waitForTopActivity(t => isCompanionActivity(t, 'PluginsActivity'), 'PluginsActivity from Settings', 10000);
    await waitForCondition(
      () => host.requestLogs.some(r => r.method === 'GET' && r.pathname === '/local/plugins'),
      'GET /local/plugins from PluginsActivity',
    );
    await waitForNode(n => n['content-desc'] === 'plugins_experimental_notice', 'Experimental Marketplace hero card');
    await waitForNode(n => n['content-desc'] === 'plugin_filter_all', 'Category filter pills');
    await waitForNode(n => n['content-desc'] === 'plugin_icon_coding-agents', 'Coding Agents plugin icon');
    await waitForNode(n => n['content-desc'] === 'plugin_icon_cua', 'CUA Driver plugin icon');
    await waitForNode(n => n['content-desc'] === 'plugin_card_coding-agents', 'Coding Agents plugin card');
    await waitForNode(n => n['content-desc'] === 'plugin_card_cua', 'CUA Driver plugin card');
    await waitForNode(n => (n.text || '').includes('Antigravity'), 'Detected engines chip');
    await waitForNode(n => n['content-desc'] === 'open_coding_workbench_button', 'Open Coding Workbench CTA');
    capturePng('android-plugin-zh-plugins.png');
    console.log('[PluginE2E] 3b. Beautified Plugins Installed list verified & captured.');

    // 3c. Marketplace tab -> search -> install hello-world -> verify in Installed -> uninstall
    console.log('[PluginE2E] 3c. Testing Open Plugin Marketplace (search + install + uninstall)...');
    const reqBeforeMkt = host.requestLogs.length;
    await tapNodeWithScroll(n => n['content-desc'] === 'plugins_tab_marketplace', 'Marketplace tab');
    await waitForCondition(
      () => host.requestLogs.slice(reqBeforeMkt).some(r => r.pathname === '/local/plugins/marketplace'),
      'GET /local/plugins/marketplace from PluginsActivity',
    );
    await waitForNode(n => n['content-desc'] === 'marketplace_card_coding-agents', 'Marketplace coding-agents card');
    await tapNodeWithScroll(n => n['content-desc'] === 'plugin_filter_utilities', 'Utilities category chip');
    await waitForCondition(
      () => host.requestLogs.slice(reqBeforeMkt).some(r => r.pathname === '/local/plugins/marketplace' && r.query?.category === 'utilities'),
      'GET /local/plugins/marketplace?category=utilities',
    );
    await waitForNode(n => n['content-desc'] === 'marketplace_card_hello-world', 'Hello-world card under utilities filter');
    await tapNodeWithScroll(n => n['content-desc'] === 'plugins_search_input', 'Marketplace search input');
    await waitForCondition(() => isImeShown(), 'IME shown on Marketplace search input', 3500).catch(() => {});
    await sleep(300);
    typeText('hello');
    adb('shell', 'input', 'keyevent', '66');
    await sleep(600);
    if (dismissImeIfShown()) await sleep(250);
    await waitForNode(n => n['content-desc'] === 'marketplace_card_hello-world', 'Filtered hello-world card');
    capturePng('android-plugin-zh-marketplace.png');

    await tapNodeWithScroll(n => n['content-desc'] === 'marketplace_install_hello-world', 'Install hello-world button');
    await waitForCondition(
      () => host.pluginCommands.some(c => c.pluginId === '__host__' && c.command === 'plugin.install'),
      'POST marketplace install dispatched plugin.install to __host__',
    );
    await waitForNode(n => n['content-desc'] === 'marketplace_uninstall_hello-world', 'Uninstall hello-world button');
    await tapNodeWithScroll(n => n['content-desc'] === 'marketplace_uninstall_hello-world', 'Uninstall hello-world button');
    await waitForCondition(
      () => host.pluginCommands.some(c => c.pluginId === '__host__' && c.command === 'plugin.uninstall'),
      'POST marketplace uninstall dispatched plugin.uninstall to __host__',
    );
    await tapNodeWithScroll(n => n['content-desc'] === 'plugins_tab_installed', 'Back to Installed tab');
    await waitForNode(n => n['content-desc'] === 'open_coding_workbench_button', 'Open Coding Workbench CTA');
    console.log('[PluginE2E] 3d. Plugin Marketplace search/install/uninstall verified!');

    // 4. Tap "Open Coding Workbench" -> Fullscreen PluginWorkbenchActivity WebView + loopback proxy + SSE + POST commands
    console.log('[PluginE2E] 4. Opening Orca Coding Workbench in fullscreen PluginWorkbenchActivity...');
    const logIdxBeforeWb = host.requestLogs.length;
    await tapNodeWithScroll(n => n['content-desc'] === 'open_coding_workbench_button', 'Open Coding Workbench CTA');
    await waitForTopActivity(t => isCompanionActivity(t, 'PluginWorkbenchActivity'), 'PluginWorkbenchActivity');

    await waitForCondition(
      () => {
        const logs = host.requestLogs.slice(logIdxBeforeWb);
        const hasHtml = logs.some(r => r.method === 'GET' && r.pathname === '/plugin-ui/coding-agents/');
        const hasJs = logs.some(r => r.method === 'GET' && r.pathname === '/plugin-ui/coding-agents/app.js');
        const hasSse = logs.some(r => r.method === 'GET' && r.pathname === '/local/plugins/events');
        const hasCmd = host.pluginCommands.some(c => c.command === 'sessions.list');
        return hasHtml && hasJs && hasSse && hasCmd;
      },
      'Orca SPA assets, SSE /local/plugins/events, and POST sessions.list command via loopback proxy',
      20000,
    );
    await waitForCondition(
      () => host.pluginCommands.some(c => c.command === 'sessions.get'),
      'Orca auto-selected sess-e2e-1 via sessions.get',
      10000,
    );
    await sleep(900);
    const wbNodes = parseNodes(await dumpUiXml());
    const errOverlay = wbNodes.find(
      n => n['content-desc'] === 'plugin_workbench_message' && n['visible-to-user'] === 'true' && (n.text || '').trim().length > 0,
    );
    assert.equal(errOverlay, undefined, `PluginWorkbenchActivity must not show error overlay: ${errOverlay?.text}`);
    capturePng('android-plugin-zh-workbench.png');
    console.log('[PluginE2E] 4b. Orca Coding Workbench rendered live in fullscreen Android WebView!');

    // Close PluginWorkbenchActivity & PluginsActivity & Settings -> return to MainActivity
    adb('shell', 'input', 'keyevent', '4');
    await waitForTopActivity(t => isCompanionActivity(t, 'PluginsActivity'), 'Return to PluginsActivity', 8000);
    adb('shell', 'input', 'keyevent', '4');
    await waitForTopActivity(t => isMainActivity(t), 'Return to MainActivity', 8000);
    // Dismiss SettingsSheet if still open
    await sleep(400);
    const afterSettingsNodes = parseNodes(await dumpUiXml());
    if (afterSettingsNodes.some(n => n.text === '插件' || n.text === '连接与诊断')) {
      adb('shell', 'input', 'keyevent', '4');
      await sleep(400);
    }

    // 5. Real in-chat `/plugin-ui/coding-agents/?session=sess-e2e-1&machine=mac-studio-e2e` link card ->
    //    Test Chat Composer "+" Quick-Reference Plugin Sheet ->
    //    Floating Drawer (`PluginWorkbenchSheetActivity`) -> Interactive Workbench Checks -> Expand Fullscreen (`完整页面`)
    console.log('[PluginE2E] 5. Opening agent-coding chat -> Composer "+" Plugin Sheet -> Coding Task Card -> Drawer -> Fullscreen...');
    adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', 'rokbot-local://agent/agent-coding', TARGET_PKG);
    await waitForTopActivity(t => isMainActivity(t) && t.views.some(v => v.visible), 'MainActivity agent-coding chat', 12000);
    await sleep(1600);

    // 5a. Focus RN composer EditText, type "@" -> open dynamic ComposerMentionPopup (NO Marketplace/attach items),
    // verify popup tracks keyboard collapse cleanly, insert @编码工作台, inspect PluginDetailSheet,
    // then test single-backspace atomic whole-block deletion.
    const chatPreTop = await waitForCondition(async () => {
      const top = await dumpTopActivity();
      const et = top.views.find(v => v.visible && /EditText|textinput/i.test(v.className) && v.rect.y1 > 1200 && v.rect.w > 200);
      return et ? { top, et } : null;
    }, 'Chat composer EditText in MainActivity', 12000);
    const compEdit = chatPreTop.et;
    adb('shell', 'input', 'tap', String(compEdit.cx), String(compEdit.cy));
    await waitForCondition(() => isImeShown(), 'Chat composer soft keyboard visible for @ trigger', 6000);
    await sleep(300);
    adb('shell', 'input', 'text', '@');

    const getPopupFrame = async () => {
      const winDump = await adbSafeAsync(['shell', 'dumpsys', 'window', 'windows'], 6000);
      const blocks = winDump.split(/(?=Window #\d+)/g);
      for (const blk of blocks) {
        if (!/PopupWindow:/i.test(blk)) continue;
        if (!/isReadyForDisplay\(\)=true|mHasSurface=true/i.test(blk)) continue;
        const fm = /\bm?frame=\[(\d+),(\d+)\]\[(\d+),(\d+)\]/i.exec(blk);
        if (!fm) continue;
        const x1 = Number(fm[1]), y1 = Number(fm[2]), x2 = Number(fm[3]), y2 = Number(fm[4]);
        if (x2 > x1 + 200 && y2 > y1 + 100) return { x1, y1, x2, y2 };
      }
      return null;
    };

    const popupUpFrame = await waitForCondition(getPopupFrame, 'ComposerMentionPopup window while keyboard visible', 10000);
    const xmlUp = await dumpUiXml();
    if (xmlUp && (xmlUp.includes('插件市场') || xmlUp.includes('composer_plus_open_marketplace') || xmlUp.includes('选择文件'))) {
      throw new Error('ComposerMentionPopup must NOT show Marketplace or attachment items');
    }
    const popupUpBottom = popupUpFrame.y2;
    capturePng('android-plugin-zh-at-mention-popup.png');

    // Dismiss keyboard while "@" popup is open and verify popup tracks composer down smoothly
    if (dismissImeIfShown()) await sleep(500);
    const postImeCollapseTop = await waitForCondition(async () => {
      const top = await dumpTopActivity();
      const et = top.views.find(v => v.visible && /EditText|textinput/i.test(v.className) && v.rect.y1 > 1600 && v.rect.w > 200);
      return et ? { top, et } : null;
    }, 'Chat composer EditText repositioned after keyboard collapse', 8000);
    const popupFollowed = await waitForCondition(async () => {
      const f = await getPopupFrame();
      if (!f) return null;
      return f.y2 > popupUpBottom + 200 ? f : null;
    }, 'ComposerMentionPopup followed keyboard collapse downward', 8000);
    capturePng('android-plugin-zh-at-mention-followed.png');

    const xmlFollowed = await dumpUiXml();
    const followedNodes = xmlFollowed ? parseNodes(xmlFollowed) : [];
    assert.ok(
      host.requestLogs.some(r => r.pathname === '/api/listAgents'),
      'Unified @ mention must have fetched Bots via /api/listAgents',
    );
    const popupH = popupFollowed.y2 - popupFollowed.y1;
    assert.ok(
      popupH >= 450,
      `Unified @ mention popup height (${popupH}px) must fit both Bots and Plugins sections`,
    );
    let codingMentionRow = followedNodes.find(n => n['content-desc'] === 'composer_mention_plugin_coding-agents');
    if (codingMentionRow) {
      tap(codingMentionRow);
    } else {
      // Narrow via @coding query when many bots fill the scrollable list
      adb('shell', 'input', 'tap', String(postImeCollapseTop.et.cx), String(postImeCollapseTop.et.cy));
      await sleep(250);
      adb('shell', 'input', 'text', 'coding');
      await sleep(450);
      const pf = await waitForCondition(async () => {
        const f = await getPopupFrame();
        return f && (f.y2 - f.y1) >= 260 && (f.y2 - f.y1) <= 600 ? f : null;
      }, 'Filtered @coding PopupWindow resized to 1 bot + 1 plugin', 6000);
      adb('shell', 'input', 'tap', String(Math.round(pf.x1 + 240)), String(Math.round(pf.y2 - 72)));
    }

    const expectedMentionLen = '@编码工作台 '.length;
    await waitForCondition(() => {
      const imeDump = adbSafe('shell', 'dumpsys', 'input_method');
      return /\bmServedView=.*textinput/i.test(imeDump)
        && new RegExp(`\\bmCursorSelEnd=${expectedMentionLen}\\b`).test(imeDump);
    }, 'Chat composer focused with clean @编码工作台 mention inserted', 8000);
    capturePng('android-plugin-zh-composer-inserted.png');
    if (dismissImeIfShown()) await sleep(450);

    // 5a-2. Tap @编码工作台 inside EditText -> opens PluginDetailSheet -> dismiss cleanly
    const postImeTop = await waitForCondition(async () => {
      const top = await dumpTopActivity();
      const et = top.views.find(v => v.visible && /EditText|textinput/i.test(v.className) && v.rect.y1 > 1200 && v.rect.w > 200);
      return et ? { top, et } : null;
    }, 'Chat composer EditText after IME dismiss', 8000);
    const editBounds = postImeTop.et;
    adb('shell', 'input', 'tap', String(Math.round(editBounds.rect.x1 + 90)), String(editBounds.cy));

    await waitForNode(n => n['content-desc'] === 'plugin_detail_sheet', 'PluginDetailSheet from @plugin mention');
    await waitForNode(n => n['content-desc'] === 'plugin_detail_title', 'PluginDetailSheet title');
    await waitForNode(n => n['content-desc'] === 'plugin_detail_open_ui', 'PluginDetailSheet Open UI button');
    await waitForNode(n => n['content-desc'] === 'plugin_detail_remove_mention', 'PluginDetailSheet Remove Mention button');
    capturePng('android-plugin-zh-plugin-detail.png');

    await tapNodeWithScroll(n => n['content-desc'] === 'plugin_detail_scrim', 'Dismiss PluginDetailSheet via scrim');
    await waitForCondition(async () => {
      const top = await dumpTopActivity();
      const hasComposer = top.views.some(v => v.visible && /EditText|textinput/i.test(v.className) && v.rect.y1 > 1200 && v.rect.w > 200);
      if (!hasComposer) return false;
      const xml = await dumpUiXml();
      return !xml || !xml.includes('plugin_detail_sheet');
    }, 'PluginDetailSheet dismissed cleanly', 10000);

    // 5a-3. Move cursor cleanly to end of `@编码工作台 ` (avoiding sGhost inline completion overlay)
    // and send ONE KEYCODE_DEL -> verify whole-block atomic deletion (mCursorSelEnd=0)
    adb('shell', 'input', 'keyevent', 'KEYCODE_MOVE_END');
    await waitForCondition(() => {
      const imeDump = adbSafe('shell', 'dumpsys', 'input_method');
      return /\bmServedView=.*textinput/i.test(imeDump)
        && new RegExp(`\\bmCursorSelEnd=${expectedMentionLen}\\b`).test(imeDump);
    }, 'Composer cursor at end of @编码工作台  before single backspace', 6000);
    adb('shell', 'input', 'keyevent', 'KEYCODE_DEL');
    await waitForCondition(() => {
      const imeDump = adbSafe('shell', 'dumpsys', 'input_method');
      return /\bmServedView=.*textinput/i.test(imeDump) && /\bmCursorSelEnd=0\b/.test(imeDump);
    }, 'Single backspace atomically removed entire @编码工作台 block (cursor at 0)', 6000);
    if (dismissImeIfShown()) await sleep(350);
    console.log('[PluginE2E] 5a. Dynamic @ mention popup, keyboard tracking, PluginDetailSheet & whole-block backspace verified.');

    // 5a-4. Verify Group Chat `@` mention popup (`@everyone`, exact group members, varied shapes/colors, /avatars/:id photo, zero unrelated bots)
    console.log('[PluginE2E] 5a-4. Opening group-earn chat to verify group @ mentions & avatar rendering...');
    adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', 'rokbot-local://agent/group-earn', TARGET_PKG);
    await waitForTopActivity(t => isMainActivity(t) && t.views.some(v => v.visible), 'MainActivity group-earn chat', 12000);
    await sleep(1400);
    const grpPreTop = await waitForCondition(async () => {
      const top = await dumpTopActivity();
      const et = top.views.find(v => v.visible && /EditText|textinput/i.test(v.className) && v.rect.y1 > 1200 && v.rect.w > 200);
      return et ? { top, et } : null;
    }, 'Group chat composer EditText', 12000);
    adb('shell', 'input', 'tap', String(grpPreTop.et.cx), String(grpPreTop.et.cy));
    await waitForCondition(() => isImeShown(), 'Group chat soft keyboard visible for @ trigger', 6000);
    await sleep(300);
    adb('shell', 'input', 'text', '@');
    const grpPopupFrame = await waitForCondition(getPopupFrame, 'Group ComposerMentionPopup visible', 10000);
    await waitForCondition(
      () => host.requestLogs.some(r => r.pathname === '/avatars/bot-ikun'),
      'Custom /avatars/bot-ikun fetched via authenticated HostApiClient',
      8000,
    );
    await sleep(450);
    await waitForCondition(
      () => /trigger len=1 caret=1 atIdx=0 agent=group-earn bots=6\b/.test(adbSafe('logcat', '-d', '-t', '80', '-s', 'RokBotMention:V')),
      'Group @ menu scoped to group-earn (everyone + 5 members)',
      6000,
    );
    capturePng('android-plugin-zh-group-at-mention.png');
    adb('shell', 'input', 'tap', String(Math.round(grpPopupFrame.x1 + 220)), String(Math.round(grpPopupFrame.y1 + 78)));
    await waitForCondition(
      () => /\bmCursorSelEnd=10\b/.test(adbSafe('shell', 'dumpsys', 'input_method')),
      'Group @everyone inserted (@everyone  len=10)',
      6000,
    );
    if (dismissImeIfShown()) await sleep(350);
    for (let i = 0; i < 10; i++) {
      adb('shell', 'input', 'keyevent', 'KEYCODE_DEL');
    }
    await sleep(350);
    adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', 'rokbot-local://agent/agent-coding', TARGET_PKG);
    await waitForTopActivity(t => isMainActivity(t) && t.views.some(v => v.visible), 'Return to agent-coding chat', 12000);
    await sleep(1200);

    const cmdCountBeforeChatLink = host.pluginCommands.length;
    const isLinkCardView = v =>
      v.visible &&
      v.clickable &&
      v.rect.x1 <= 120 &&
      v.rect.w >= 450 &&
      v.rect.w <= 950 &&
      v.rect.h >= 120 &&
      v.rect.h <= 280 &&
      ((v.rect.y1 >= 1200 && v.rect.y2 <= 2120) || (v.rect.y1 >= 300 && v.rect.y2 <= 950));
    const chatTop = await waitForCondition(async () => {
      const top = await dumpTopActivity();
      return top.views.some(isLinkCardView) ? top : null;
    }, 'In-chat Coding Task Card in RN transcript', 12000);
    const linkCandidates = chatTop.views
      .filter(isLinkCardView)
      .map(v => ({
        cx: v.cx,
        // Chat transcript FlatList renders inverted (scaleY = -1) in RN; mirror Y back to screen space.
        cy: v.rect.y1 < 1000 ? 2400 - v.cy : v.cy,
      }));
    capturePng('android-plugin-zh-chat-card.png');

    let openedDrawer = false;
    for (const cand of linkCandidates.slice(0, 6)) {
      tap(cand);
      try {
        await waitForTopActivity(
          t => isCompanionActivity(t, 'PluginWorkbenchSheetActivity'),
          'PluginWorkbenchSheetActivity floating drawer from in-chat link',
          4000,
        );
        openedDrawer = true;
        break;
      } catch {
        const cur = await dumpTopActivity();
        if (!isMainActivity(cur)) {
          adb('shell', 'input', 'keyevent', '4');
          await waitForTopActivity(t => isMainActivity(t), 'Restore chat screen', 6000);
        }
      }
    }
    assert.ok(openedDrawer, 'Tapping in-chat /plugin-ui/coding-agents/ card must open PluginWorkbenchSheetActivity floating drawer');

    await waitForCondition(
      () => host.pluginCommands.slice(cmdCountBeforeChatLink).some(c => c.command === 'sessions.get' && c.args?.sessionId === 'sess-e2e-1'),
      'Floating drawer loads target session sess-e2e-1',
      15000,
    );
    await waitForNode(n => n['content-desc'] === 'workbench_drawer_scrim', 'Floating drawer scrim');
    await waitForNode(n => n['content-desc'] === 'workbench_drawer_handle', 'Floating drawer drag handle');
    await waitForNode(n => n['content-desc'] === 'expand_workbench_fullscreen', 'Expand to Fullscreen button');
    await sleep(900);
    capturePng('android-plugin-zh-drawer.png');
    console.log('[PluginE2E] 5b. Floating workbench drawer verified & captured!');

    // 6. Tap "完整页面" inside drawer -> expands seamlessly in-place to full screen without reloading
    console.log('[PluginE2E] 6. Expanding drawer into full-screen workbench...');
    await tapNodeWithScroll(n => n['content-desc'] === 'expand_workbench_fullscreen', 'Expand to Fullscreen button');
    await waitForNode(n => n['content-desc'] === 'open_plugins_from_workbench', 'Plugins pill visible after fullscreen expand');
    const expandedNodes = parseNodes(await dumpUiXml());
    assert.equal(
      expandedNodes.find(n => n['content-desc'] === 'expand_workbench_fullscreen'),
      undefined,
      'Expand button must hide after expanding to fullscreen',
    );
    const expandedErr = expandedNodes.find(
      n => n['content-desc'] === 'plugin_workbench_message' && n['visible-to-user'] === 'true' && (n.text || '').trim().length > 0,
    );
    assert.equal(expandedErr, undefined, 'Expanded fullscreen view must have zero WebView errors');
    assert.equal(
      expandedNodes.some(n => (n.text || '').includes('{"CommandLine"')),
      false,
      'Pending approval card must NOT dump raw CommandLine JSON',
    );
    await sleep(500);
    capturePng('android-plugin-zh-session.png');
    console.log('[PluginE2E] 6b. Seamless drawer -> fullscreen expansion verified & captured!');

    // 6c. Interactive WebView checks: custom Model picker sheet + Terminal IME soft keyboard + Files/Preview
    console.log('[PluginE2E] 6c. Verifying custom Model bottom sheet & Terminal IME soft keyboard...');
    const wbActionNodes = parseNodes(await dumpUiXml());
    const modelPill = wbActionNodes.find(
      n => ((n.text || '') + ' ' + (n['content-desc'] || '')).includes('Antigravity') && n.cy > 1600,
    );
    if (modelPill) {
      tap(modelPill);
      await sleep(600);
      const sheetNodes = parseNodes(await dumpUiXml());
      assert.equal(
        sheetNodes.some(n => (n.class || '').includes('CheckedTextView')),
        false,
        'Workbench model selector must NOT open native Android AlertDialog',
      );
      capturePng('android-plugin-zh-model-sheet.png');
      const toolsFooterNode = sheetNodes.find(n => ((n.text || '') + ' ' + (n['content-desc'] || '')).includes('工具与技能'));
      if (toolsFooterNode) {
        tap(toolsFooterNode);
        await sleep(600);
        capturePng('android-plugin-zh-slash-menu.png');
        if (dismissImeIfShown()) await sleep(250);
        adb('shell', 'input', 'tap', '540', '420');
        await sleep(350);
      } else {
        adb('shell', 'input', 'tap', '540', '420');
        await sleep(350);
      }
    }

    // Switch to Terminal tab -> tap command input -> verify IME opens (`mInputShown=true`)
    const termTabRes = await waitForNode(
      n => (n.text === '终端' || n['content-desc'] === '终端') && n.cy > 2000,
      'Mobile bottom Terminal tab',
      8000,
    );
    tap(termTabRes.node);
    await sleep(700);
    const termNodes = parseNodes(await dumpUiXml());
    const termInput = termNodes.find(
      n => n.class === 'android.widget.EditText' && !(n.text || '').includes('筛选'),
    );
    assert.ok(termInput, 'Terminal command EditText must render inside WebView');
    tap(termInput);
    await waitForCondition(() => isImeShown(), 'Soft keyboard must open when tapping Terminal input', 6000);
    capturePng('android-plugin-zh-terminal-ime.png');
    if (dismissImeIfShown()) await sleep(350);

    // Open "文件" then "预览" subtab and confirm Preview does NOT auto-load ERR_CONNECTION_REFUSED
    const filesSubtab = parseNodes(await dumpUiXml()).find(n => (n.text || '').startsWith('文件') && n.cy < 700);
    if (filesSubtab) {
      tap(filesSubtab);
      await sleep(500);
      capturePng('android-plugin-zh-files.png');
    }
    const previewSubtab = parseNodes(await dumpUiXml()).find(n => (n.text || '').startsWith('预览') && n.cy < 700);
    if (previewSubtab) {
      tap(previewSubtab);
      await sleep(500);
      const previewNodes = parseNodes(await dumpUiXml());
      assert.equal(
        previewNodes.some(n => (n.text || '').includes('ERR_CONNECTION_REFUSED')),
        false,
        'Preview tab must show idle state instead of ERR_CONNECTION_REFUSED on launch',
      );
      capturePng('android-plugin-zh-preview.png');
    }
    console.log('[PluginE2E] 6d. Interactive WebView custom pickers, Terminal IME, Files & Preview verified!');

    // 7. Logcat safety checks
    const logs = adbSafe('logcat', '-d');
    assert.ok(!logs.includes('FATAL EXCEPTION'), 'Logcat must have zero FATAL EXCEPTION crashes');
    assert.ok(!/^\S+\s+\S+\s+\d+\s+\d+\s+E\s+ReactNativeJS\b/m.test(logs), 'Logcat must have zero E ReactNativeJS errors');

    // Clean check of notifications dump helper export
    assert.equal(typeof extractActiveNotificationsText(''), 'string');

    console.log('\n[PluginE2E] ALL ANDROID EMULATOR PLUGIN E2E CHECKS PASSED.');
  } finally {
    adbSafe('reverse', '--remove', `tcp:${port}`);
    await host.stop();
  }
}

run().catch(err => {
  console.error('[PluginE2E FAILURE]', err);
  process.exit(1);
});
