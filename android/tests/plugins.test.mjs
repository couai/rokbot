import assert from 'node:assert/strict';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const NATIVE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(NATIVE_ROOT, 'companion/src/main/java/dev/rokbot/nativeapp');

test('manifest.mjs registers PluginsActivity, PluginWorkbenchActivity, and translucent PluginWorkbenchSheetActivity', () => {
  const manifestJs = fs.readFileSync(path.join(NATIVE_ROOT, 'patchers/manifest.mjs'), 'utf8');
  assert.match(manifestJs, /upsertAppChild\('activity',\s*'dev\.rokbot\.nativeapp\.PluginsActivity'/);
  assert.match(manifestJs, /upsertAppChild\('activity',\s*'dev\.rokbot\.nativeapp\.PluginWorkbenchActivity'[\s\S]*?windowSoftInputMode/);
  assert.match(manifestJs, /upsertAppChild\('activity',\s*'dev\.rokbot\.nativeapp\.PluginWorkbenchSheetActivity'[\s\S]*?makeAttrRef\('theme',\s*0x01030010\)/);
});

test('Android UI entry points, Settings menu, drawer sheet, link router, and HostApiClient wire plugins cleanly', () => {
  const chooser = fs.readFileSync(path.join(SRC, 'NewChatChooserSheet.java'), 'utf8');
  assert.ok(!chooser.includes('create_chooser_coding_workbench'), 'Home + chooser no longer carries Coding Workbench');
  assert.ok(!chooser.includes('create_chooser_plugins'), 'Home + chooser no longer carries Plugins');

  const boot = fs.readFileSync(path.join(SRC, 'RokBotBootstrap.java'), 'utf8');
  assert.match(boot, /matchesPluginsLabel\(s\)/);
  assert.match(boot, /PluginsActivity\.class/);
  assert.match(boot, /CodingLinkCardOverlay\.onReactResumed/);
  assert.match(boot, /CodingLinkCardOverlay\.onReactPaused/);

  const computers = fs.readFileSync(path.join(SRC, 'ComputersActivity.java'), 'utf8');
  assert.match(computers, /HostApiClient\.getPlugins\(this\)/);
  assert.match(computers, /PluginsActivity\.class/);
  assert.match(computers, /PluginWorkbenchActivity\.class/);
  assert.match(computers, /desktop_plugins_card/);

  const links = fs.readFileSync(path.join(SRC, 'CanvasLinks.java'), 'utf8');
  assert.match(links, /PluginModel\.parseUiLink/);
  assert.match(links, /pluginLinkOf\(intent\)/);
  assert.match(links, /PluginWorkbenchSheetActivity\.class/);
  assert.match(links, /PluginWorkbenchActivity\.class/);
  assert.match(links, /openPlugin\(/);

  const api = fs.readFileSync(path.join(SRC, 'HostApiClient.java'), 'utf8');
  assert.match(api, /getPlugins\(Context context\)/);
  assert.match(api, /\/local\/plugins/);
  assert.match(api, /sendPluginCommand\(/);

  const workbench = fs.readFileSync(path.join(SRC, 'PluginWorkbenchActivity.java'), 'utf8');
  assert.match(workbench, /__rb_plugin_auth/);
  assert.match(workbench, /PluginModel\.isAllowedProxyPath/);
  assert.match(workbench, /\/local\/plugins\/events/);
  assert.match(workbench, /expandToFullscreen/);
  assert.match(workbench, /expand_workbench_fullscreen/);
  assert.match(workbench, /dismissDrawerAnimated/);

  const sheet = fs.readFileSync(path.join(SRC, 'PluginWorkbenchSheetActivity.java'), 'utf8');
  assert.match(sheet, /extends PluginWorkbenchActivity/);
  assert.match(sheet, /startInDrawerMode\(\)\s*\{\s*return true;/);

  const plugins = fs.readFileSync(path.join(SRC, 'PluginsActivity.java'), 'utf8');
  assert.match(plugins, /实验性质/);
  assert.match(plugins, /Experimental/);
  assert.match(plugins, /PluginIconView/);
  assert.match(plugins, /decodeIconDataUrl/);
  assert.match(plugins, /"plugin_icon_" \+ pluginId/);
  assert.match(plugins, /open_coding_workbench_button/);
});

test('classes2.dex carries plugin classes and matches manifest companionDexSha256', () => {
  const dex = fs.readFileSync(path.join(NATIVE_ROOT, 'bin/classes2.dex'));
  for (const cls of ['PluginModel', 'PluginsActivity', 'PluginWorkbenchActivity', 'PluginWorkbenchSheetActivity', 'CodingLinkCardOverlay']) {
    assert.ok(dex.includes(Buffer.from(`Ldev/rokbot/nativeapp/${cls};`)), `${cls} missing from classes2.dex`);
  }
  const dexSha = crypto.createHash('sha256').update(dex).digest('hex');
  const manifest = JSON.parse(fs.readFileSync(path.join(NATIVE_ROOT, 'recipes/manifest.json'), 'utf8'));
  assert.equal(manifest.companionDexSha256, dexSha);
});

test('PluginModel (JVM): parses plugin-ui links, validates proxy allowlist, and builds workbench paths', () => {
  const javacBin = ['javac', '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac']
    .find(bin => { try { return cp.spawnSync(bin, ['-version']).status === 0; } catch { return false; } });
  assert.ok(javacBin, 'JDK required');
  const javaBin = javacBin.endsWith('javac') ? javacBin.slice(0, -1) : 'java';

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-plugins-model-'));
  try {
    const pkg = path.join(tmp, 'src/dev/rokbot/nativeapp');
    fs.mkdirSync(pkg, { recursive: true });
    fs.copyFileSync(path.join(SRC, 'PluginModel.java'), path.join(pkg, 'PluginModel.java'));

    fs.writeFileSync(path.join(pkg, 'PluginModelHarness.java'), `package dev.rokbot.nativeapp;
public class PluginModelHarness {
  private static String fmt(PluginModel.PluginLink l) {
    return l == null ? "null" : (l.pluginId + "|" + l.sessionId + "|" + l.machineId);
  }
  public static void main(String[] args) {
    String[] out = {
      fmt(PluginModel.parseUiLink("https://host.example:18443/plugin-ui/coding-agents/?session=sess-1&machine=mac_01")),
      fmt(PluginModel.parseUiLink("http://192.168.31.88:18443/plugin-ui/coding-agents/?session=s1&machine=m1")),
      fmt(PluginModel.parseUiLink("https://rokbot.local/plugin-ui/coding-agents/?session=s2&machine=m2")),
      fmt(PluginModel.parseUiLink("rokbot-local://plugin-ui/coding-agents?session=s3&machine=m3")),
      fmt(PluginModel.parseUiLink("http://127.0.0.1:4193/plugin-ui/Coding-Agents/index.html?sessionId=s2&machineId=m%20invalid")),
      fmt(PluginModel.parseUiLink("javascript:alert(1)")),
      fmt(PluginModel.parseUiLink("https://user:pass@host.example/plugin-ui/coding-agents/")),
      fmt(PluginModel.parseUiLink("https://host.example/canvas/app/123")),
      String.valueOf(PluginModel.isCodingLinkCardCandidate("打开编码工作台", "192.168.31.88")),
      String.valueOf(PluginModel.isCodingLinkCardCandidate("Open Coding Workbench", "rokbot.local")),
      String.valueOf(PluginModel.isCodingLinkCardCandidate("Open Example", "example.com")),
      String.valueOf(PluginModel.isCodingLinkCardCandidate("好，用编码工作台。", "")),
      String.valueOf(PluginModel.isCodingLinkCardCandidate("用编码工作台做 #271", "")),
      String.valueOf(PluginModel.isCodingLinkCardCandidate("编码工作台", "普通文本")),
      String.valueOf(PluginModel.isCodingLinkCardCandidate("用编码工作台起会话，我能看见", "用编码工作台起会话，我能看见")),
      String.valueOf(PluginModel.isAllowedProxyPath("/plugin-ui/coding-agents/", "GET")),
      String.valueOf(PluginModel.isAllowedProxyPath("/plugin-ui/coding-agents/app.js", "GET")),
      String.valueOf(PluginModel.isAllowedProxyPath("/plugin-ui/coding-agents/tokens.css", "HEAD")),
      String.valueOf(PluginModel.isAllowedProxyPath("/local/plugins", "GET")),
      String.valueOf(PluginModel.isAllowedProxyPath("/local/plugins/events", "GET")),
      String.valueOf(PluginModel.isAllowedProxyPath("/local/plugins/mac-1/coding-agents/command", "POST")),
      String.valueOf(PluginModel.isAllowedProxyPath("/local/plugins/mac-1/coding-agents/command", "GET")),
      String.valueOf(PluginModel.isAllowedProxyPath("/plugin-ui/coding-agents/../secrets", "GET")),
      String.valueOf(PluginModel.isAllowedProxyPath("/api/sendPrompt", "POST")),
      PluginModel.buildWorkbenchPath("coding-agents", "sess:1", "mac-1", true, true),
      PluginModel.buildWorkbenchPath("", "", "", false, false),
      PluginModel.displayName("coding-agents", "Raw", true),
      PluginModel.displayName("cua", "CUA", false),
    };
    System.out.print(String.join("\\n", out));
  }
}
`);

    fs.mkdirSync(path.join(tmp, 'classes'), { recursive: true });
    cp.execFileSync(
      javacBin,
      ['--release', '17', '-encoding', 'UTF-8', '-d', path.join(tmp, 'classes'),
        path.join(pkg, 'PluginModel.java'), path.join(pkg, 'PluginModelHarness.java')],
      { stdio: 'pipe' },
    );
    const lines = cp.execFileSync(
      javaBin,
      ['-cp', path.join(tmp, 'classes'), 'dev.rokbot.nativeapp.PluginModelHarness'],
      { encoding: 'utf8' },
    ).split('\n');
    assert.deepEqual(lines, [
      'coding-agents|sess-1|mac_01',
      'coding-agents|s1|m1',
      'coding-agents|s2|m2',
      'coding-agents|s3|m3',
      'coding-agents|s2|',
      'null',
      'null',
      'null',
      'true',
      'true',
      'false',
      'false',
      'false',
      'false',
      'false',
      'true',
      'true',
      'true',
      'true',
      'true',
      'true',
      'false',
      'false',
      'false',
      '/plugin-ui/coding-agents/?theme=dark&lang=zh&session=sess%3A1&machine=mac-1',
      '/plugin-ui/coding-agents/?theme=light&lang=en',
      '本地编码代理',
      'CUA GUI Driver',
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('Android companion sources enforce Home guard, WebView IME/file upload, Marketplace, and @ plugin mention popup', async () => {
  const { readFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const __dir = path.dirname(fileURLToPath(import.meta.url));
  const nativeDir = path.resolve(__dir, '../companion/src/main/java/dev/rokbot/nativeapp');

  const overlaySrc = await readFile(path.join(nativeDir, 'CodingLinkCardOverlay.java'), 'utf8');
  assert.ok(overlaySrc.includes('findChatComposerInput'));
  assert.ok(overlaySrc.includes('optCleanString'));

  const wbSrc = await readFile(path.join(nativeDir, 'PluginWorkbenchActivity.java'), 'utf8');
  assert.ok(wbSrc.includes('onShowFileChooser'));
  assert.ok(wbSrc.includes('setFocusableInTouchMode(true)'));

  const pluginsActSrc = await readFile(path.join(nativeDir, 'PluginsActivity.java'), 'utf8');
  assert.ok(pluginsActSrc.includes('searchPluginMarketplace'));
  assert.ok(pluginsActSrc.includes('installMarketplacePlugin'));
  assert.ok(pluginsActSrc.includes('uninstallMarketplacePlugin'));
  assert.ok(pluginsActSrc.includes('addPluginRegistry'));

  const mentionPopupSrc = await readFile(path.join(nativeDir, 'ComposerMentionPopup.java'), 'utf8');
  assert.ok(mentionPopupSrc.includes('composer_mention_popup'));
  assert.ok(mentionPopupSrc.includes('composer_mention_plugin_'));
  assert.ok(mentionPopupSrc.includes('OnGlobalLayoutListener'));
  assert.ok(mentionPopupSrc.includes('setFocusable(false)'));
  assert.ok(!mentionPopupSrc.includes('插件市场'));
  assert.ok(!mentionPopupSrc.includes('composer_plus_open_marketplace'));

  const mentionsSrc = await readFile(path.join(nativeDir, 'ComposerPluginMentions.java'), 'utf8');
  assert.ok(mentionsSrc.includes('ForegroundColorSpan'));
  assert.ok(!mentionsSrc.includes('UnderlineSpan'));
  assert.ok(mentionsSrc.includes('beforeTextChanged'));
  assert.ok(mentionsSrc.includes('findMentionAtPoint'));
  assert.ok(mentionsSrc.includes('ComposerMentionPopup'));

  const detailSheetSrc = await readFile(path.join(nativeDir, 'PluginDetailSheet.java'), 'utf8');
  assert.ok(detailSheetSrc.includes('plugin_detail_sheet'));
  assert.ok(detailSheetSrc.includes('plugin_detail_open_ui'));
  assert.ok(detailSheetSrc.includes('plugin_detail_remove_mention'));

  const bootSrc = await readFile(path.join(nativeDir, 'RokBotBootstrap.java'), 'utf8');
  assert.ok(!bootSrc.includes('ComposerPlusTarget'));
  assert.ok(!bootSrc.includes('ComposerPlusSheet.show'));
  assert.ok(bootSrc.includes('ComposerPluginMentions'));
  assert.ok(bootSrc.includes('ComposerMentionPopup'));
  assert.ok(bootSrc.includes('PluginDetailSheet'));
  assert.ok(bootSrc.includes('PluginMentionTarget'));
  assert.ok(!bootSrc.includes("'[@'"));

  // PluginModel embed=android overload + 5-arg backwards compatibility (verified via Java source & Host/JVM check)
  const modelSrc = await readFile(path.join(nativeDir, 'PluginModel.java'), 'utf8');
  assert.ok(modelSrc.includes('&embed=android'));
  assert.ok(modelSrc.includes('buildWorkbenchPath(pluginId, sessionId, machineId, dark, chinese, false)'));
});

test('Android @ mention picker supports group scoping, @everyone, identity shapes, and multi-EditText screens', async () => {
  const { readFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const __dir = path.dirname(fileURLToPath(import.meta.url));
  const nativeDir = path.resolve(__dir, '../companion/src/main/java/dev/rokbot/nativeapp');

  const plusSrc = await readFile(path.join(nativeDir, 'ComposerPlusSheet.java'), 'utf8');
  assert.ok(plusSrc.includes('boolean isEveryone'));
  assert.ok(plusSrc.includes('everyoneOption()'));
  assert.ok(plusSrc.includes('parseGroupIds('));
  assert.ok(plusSrc.includes('parseGroupMembers('));
  assert.ok(plusSrc.includes('getBotsForAgent('));
  assert.ok(plusSrc.includes('resolveBotsForAgent('));
  assert.ok(plusSrc.includes('RokBotAvatarShapes.defaultColorForId'));
  assert.ok(plusSrc.includes('RokBotAvatarShapes.defaultShapeForId'));

  const popupSrc = await readFile(path.join(nativeDir, 'ComposerMentionPopup.java'), 'utf8');
  assert.ok(popupSrc.includes('EveryoneIconDrawable'));
  assert.ok(popupSrc.includes('UiChrome.dp(mActivity, 48)'));
  assert.ok(popupSrc.includes('UiChrome.dp(mActivity, 28)'));
  assert.equal(popupSrc.includes('Math.min(bots.size(), 5)'), false, 'must not truncate bot mention list at 5');

  const mentionsSrc = await readFile(path.join(nativeDir, 'ComposerPluginMentions.java'), 'utf8');
  assert.ok(mentionsSrc.includes('ComposerPlusSheet.getBotsForAgent'));
  assert.ok(mentionsSrc.includes('ComposerSuggestionsOverlay.getActiveAgentId'));
  assert.ok(mentionsSrc.includes('extractAskHintName'));
  assert.ok(mentionsSrc.includes('bot.isEveryone'));
  assert.equal(mentionsSrc.includes('Zero plugins enabled'), false, 'must still show bot mentions when zero plugins are enabled');

  assert.ok(plusSrc.includes('fetchAvatarDataUrl'));
  assert.ok(plusSrc.includes('findUniqueConversationIdByName'));
  assert.ok(popupSrc.includes('suppressRnMentionMenu'));

  const hostApiSrc = await readFile(path.join(nativeDir, 'HostApiClient.java'), 'utf8');
  assert.ok(hostApiSrc.includes('fetchAvatarDataUrl'));

  const bootstrapSrc = await readFile(path.join(nativeDir, 'RokBotBootstrap.java'), 'utf8');
  const finderStart = bootstrapSrc.indexOf('private static EditText findSingleChatComposerInput');
  const finderEnd = bootstrapSrc.indexOf('private static void collectVisibleEditTexts');
  const finderBody = bootstrapSrc.slice(finderStart, finderEnd);
  assert.equal(finderBody.includes('allVisible.size() != 1'), false, 'composer finder must tolerate multiple visible EditTexts');
  assert.ok(finderBody.includes('isFocused()'));
  assert.ok(bootstrapSrc.includes('addOnGlobalFocusChangeListener'));
});
