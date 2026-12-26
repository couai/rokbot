#!/usr/bin/env node
/**
 * RokBot Cleanroom Multi-Language Extraction, Validation & Distribution Tool.
 *
 * Usage:
 *   node scripts/i18n-extract-and-sync.mjs --extract
 *   node scripts/i18n-extract-and-sync.mjs --validate
 *   node scripts/i18n-extract-and-sync.mjs --distribute
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const SOURCE_PATH = path.join(ROOT, 'packages/protocol/locales/_source.json');
const SURFACES_PATH = path.join(ROOT, 'packages/protocol/locales/_surfaces.json');
const MASTER_DIR = path.join(ROOT, 'packages/protocol/locales/master');

const ALL_LOCALES = [
  'en', 'zh-CN', 'zh-TW', 'af', 'ar', 'bn', 'cs', 'da', 'de', 'el',
  'es', 'fi', 'fr', 'ha', 'he', 'hi', 'hu', 'id', 'it', 'ja',
  'ko', 'mr', 'nb', 'nl', 'pl', 'pt', 'pt-PT', 'ru', 'sl', 'sv',
  'sw', 'ta', 'te', 'th', 'tr', 'uk', 'ur', 'vi',
];

const TARGET_LOCALES = ALL_LOCALES.filter((c) => c !== 'en' && c !== 'zh-CN');

// Core UI + Desktop main + dynamic pattern strings guaranteed to be present
const CURATED_PAIRS = {
  // Common dynamic patterns
  'Today': '今天',
  'Yesterday': '昨天',
  'Just now': '刚刚',
  'System': '跟随系统',
  'Auto': '自动',
  'Language': '语言',
  'Search languages...': '搜索语言…',
  'No matching languages': '未找到匹配的语言',
  'Message {0}': '给 {0} 发消息',
  '{0} unread': '{0} 条未读',
  'Unread': '未读',
  'Approval': '待审批',
  "{0}'s Screen": '{0} 的屏幕',
  "Open {0}'s cloud computer": '打开 {0} 的云电脑',
  'All {0}': '全部{0}',
  '{0} items': '{0} 项',
  // Desktop main process menus, tray, dock, toast, context menu
  'RokBot · Just now': 'RokBot · 刚刚',
  'Dismiss': '关闭',
  'Open RokBot': '打开 RokBot',
  'Show Window': '显示窗口',
  'Hide Window': '隐藏窗口',
  'New Bot': '新建 Bot',
  'Settings': '设置',
  'Check for Updates': '检查更新',
  'Restart to Update': '重启并更新',
  'Update Available': '发现新版本',
  'Up to date': '已是最新版本',
  'Connected': '已连接',
  'Disconnected': '未连接',
  'Quit RokBot': '退出 RokBot',
  'Quit': '退出',
  'About RokBot': '关于 RokBot',
  'Cut': '剪切',
  'Copy': '复制',
  'Paste': '粘贴',
  'Select All': '全选',
  'Undo': '撤销',
  'Redo': '重做',
  'Minimize': '最小化',
  'Maximize': '最大化',
  'Close Window': '关闭窗口',
  'Reload': '重新加载',
  'Toggle Developer Tools': '切换开发者工具',
  'Actual Size': '实际大小',
  'Zoom In': '放大',
  'Zoom Out': '缩小',
  'Toggle Full Screen': '切换全屏',
  'Edit': '编辑',
  'View': '视图',
  'Window': '窗口',
  'File': '文件',
  'Help': '帮助',
  'Copy Text': '复制文本',
  'Copy Link': '复制链接',
  'Open Link': '打开链接',
  'Copy Image': '复制图片',
  'Save Image As…': '图片另存为…',
  'Save Video As…': '视频另存为…',
  'Open Image in New Window': '在新窗口打开图片',
  'Services': '服务',
  'Hide RokBot': '隐藏 RokBot',
  'Hide Others': '隐藏其他',
  'Show All': '显示全部',
  'Bring All to Front': '前置全部窗口',
  'Close': '关闭',
  'Speech': '朗读',
  'Start Speaking': '开始朗读',
  'Stop Speaking': '停止朗读',
  // Box mode labels
  'No-Box Mode': '无 Box 模式',
  'Host Mode Active': '宿主模式运行中',
  'Host Mode Running': '宿主模式运行中',
  'Disabled (No-Box Mode)': '已禁用（无 Box 模式）',
  'Box Runtime Mode': 'Box 运行模式',
  'Deployment Machine': '部署机即 Box',
  'Run Doctor': '运行自检',
  'Host Workspace Dir': '宿主工作目录',
  'Allowed Extra Roots (colon-separated)': '允许访问的额外目录（冒号分隔）',
  'Optional Host VNC URL': '可选宿主 VNC 地址',
  'Allow full host filesystem access': '允许访问部署机完整文件系统',
  'Enable host GUI tools (when available)': '启用宿主桌面 GUI 工具（若可用）',
  'Box runtime mode saved': 'Box 运行模式已保存并生效',
  'Box doctor passed': 'Box 自检通过',
  'Box doctor reported an issue': 'Box 自检发现问题',
  'Cloud computer is disabled on this Host (mode=none). Switch to host or remote mode in Admin Console.': '当前 Host 未启用云电脑（mode=none）。如需执行命令或文件操作，可在管理后台切换至宿主模式或远程 Box。',
  'Shell and file tools run directly on the deployment host; no VNC stream configured.': 'Shell 与文件工具已直接挂载到部署机；未配置 VNC 桌面流。',
  'Host Mode Active (Deployment Machine)': '宿主模式运行中（部署机即 Box）',
  'Deployment Host': '部署机',
  'Shell and file tools run directly on the deployment host. Configure ROKBOT_HOST_BOX_VNC_URL in Admin Console for live VNC desktop streaming.': 'Shell 与文件工具已直接在部署机上运行。如需实时远程桌面画面，请在管理后台配置 ROKBOT_HOST_BOX_VNC_URL。',
  'Cloud computer is disabled on this Host (mode=none). Switch to host or remote mode in Admin Console to enable terminal, file, or desktop tools.': '当前 Host 未启用云电脑（mode=none）。如需使用终端、文件或桌面控制，请在管理后台切换至宿主模式或远程 Box 模式。',
  'Remote Box (remote) — external boxd daemon': '独立远程 Box (remote) — 连接 boxd',
  'Host Mode (host) — deployment machine as Box': '宿主模式 (host) — 部署机即 Box',
  'No-Box Mode (none) — disable cloud computer tools': '无 Box 模式 (none) — 关闭云电脑工具',
  // Mobile Settings / Home / Diagnostics additions
  'Preferences': '偏好设置',
  'Appearance & Interaction': '外观与交互',
  'Chat & Streaming': '对话与流式',
  'Streaming on': '流式开',
  'Streaming off': '流式关',
  'Notifications & Sound': '通知与音效',
  'Task complete': '仅任务完成',
  'Models & Safety': '模型与安全',
  'Default Model': '默认模型',
  'Auto Review': '自动审查',
  'Coding Workbench': '编码工作台',
  'System & Data': '系统与数据',
  'Data & Migration': '数据与迁移',
  'Icon, Language & Haptics': '图标、语言与触感',
  'Custom Sound': '自定义提示音',
  'Custom sound': '自定义提示音',
  'High-risk command approval': '高危命令二次审批',
  'Scan QR': '扫码连接',
  'Host Server': 'Host 服务端',
  'Switch / Reconfigure': '切换 / 重配连接',
  'Admin Remote Updates': '管理员远程更新中心',
  'Tick': '清脆滴答',
  'Bot Icon Styles': 'Bot 图标样式',
  'API, SSE, Voice, Tailcat & speed diagnostics': '网络连通性、SSE、语音与测速诊断',
  'Loading Bots…': '正在同步 Bot 列表…',
};

function unescapeJsString(raw) {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function collectMatches(dir, exts, regex, outMap) {
  if (!fs.existsSync(dir)) return;
  const skip = new Set(['node_modules', 'dist', 'build', '.build', 'locales', 'web-dist', 'release']);
  function walk(d) {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (skip.has(ent.name)) continue;
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (exts.some((e) => ent.name.endsWith(e))) {
        const txt = fs.readFileSync(p, 'utf8');
        let m;
        regex.lastIndex = 0;
        while ((m = regex.exec(txt))) {
          const zh = unescapeJsString(m[2]).trim();
          const en = unescapeJsString(m[4]).trim();
          if (!en || en.length > 400) continue;
          if (!outMap.has(en)) outMap.set(en, zh);
        }
      }
    }
  }
  walk(dir);
}

function runExtract() {
  const webMap = new Map();
  const desktopMap = new Map();
  const adminMap = new Map();
  const androidMap = new Map();
  const iosMap = new Map();

  collectMatches(
    path.join(ROOT, 'packages/web-ui/src'),
    ['.ts', '.tsx'],
    /\bbi\(\s*(['"])((?:\\.|(?!\1)[^\\\n])*)\1\s*,\s*(['"])((?:\\.|(?!\3)[^\\\n])*)\3\s*,/g,
    webMap,
  );
  collectMatches(
    path.join(ROOT, 'desktop/src/main'),
    ['.ts'],
    /\btMain\(\s*(['"])((?:\\.|(?!\1)[^\\\n])*)\1\s*,\s*(['"])((?:\\.|(?!\3)[^\\\n])*)\3/g,
    desktopMap,
  );
  collectMatches(
    path.join(ROOT, 'packages/host/src/server'),
    ['.ts'],
    /(?<![A-Za-z0-9_])t\(\s*(['"])((?:\\.|(?!\1)[^\\\n])*)\1\s*,\s*(['"])((?:\\.|(?!\3)[^\\\n])*)\3\s*\)/g,
    adminMap,
  );
  collectMatches(
    path.join(ROOT, 'android/app/src/main/kotlin'),
    ['.kt'],
    /\btr(?:Ctx)?\(\s*(?:[^,\n]+,\s*)?(")((?:\\.|[^"\\\n])*)"\s*,\s*(")((?:\\.|[^"\\\n])*)"\s*\)/g,
    androidMap,
  );
  collectMatches(
    path.join(ROOT, 'android/app/src/main/java'),
    ['.java'],
    /Localize\.t\(\s*[^,\n]+,\s*(")((?:\\.|[^"\\\n])*)"\s*,\s*(")((?:\\.|[^"\\\n])*)"\s*\)/g,
    androidMap,
  );
  collectMatches(
    path.join(ROOT, 'ios'),
    ['.swift'],
    /L10n\.t\(\s*(")((?:\\.|[^"\\\n])*)"\s*,\s*(")((?:\\.|[^"\\\n])*)"\s*\)/g,
    iosMap,
  );

  // Add curated pairs to all relevant surfaces
  for (const [en, zh] of Object.entries(CURATED_PAIRS)) {
    if (!webMap.has(en)) webMap.set(en, zh);
    desktopMap.set(en, zh);
    if (!adminMap.has(en) && /Box|Language|Doctor|Mode|Auto|System|Save|Host|Search/.test(en)) {
      adminMap.set(en, zh);
    }
    if (!androidMap.has(en) && /Language|Search|Today|Yesterday|Just now|System|Auto|Box|Host/.test(en)) {
      androidMap.set(en, zh);
    }
    if (!iosMap.has(en) && /Language|Search|Today|Yesterday|Just now|System|Auto|Box|Host/.test(en)) {
      iosMap.set(en, zh);
    }
  }

  // Build deterministic union
  const union = new Map();
  for (const m of [webMap, desktopMap, adminMap, androidMap, iosMap]) {
    for (const [en, zh] of m.entries()) {
      if (!union.has(en) || (!union.get(en) && zh)) union.set(en, zh);
    }
  }

  const sortedKeys = [...union.keys()].sort((a, b) => a.localeCompare(b));
  const sourceObj = {};
  for (const k of sortedKeys) sourceObj[k] = union.get(k);

  const surfaces = {
    web: [...webMap.keys()].sort(),
    desktop: [...desktopMap.keys()].sort(),
    admin: [...adminMap.keys()].sort(),
    android: [...androidMap.keys()].sort(),
    ios: [...iosMap.keys()].sort(),
  };

  fs.mkdirSync(path.dirname(SOURCE_PATH), { recursive: true });
  fs.writeFileSync(SOURCE_PATH, JSON.stringify(sourceObj, null, 2) + '\n', 'utf8');
  fs.writeFileSync(SURFACES_PATH, JSON.stringify(surfaces, null, 2) + '\n', 'utf8');

  console.log('Extracted i18n keys:', {
    total: sortedKeys.length,
    web: surfaces.web.length,
    desktop: surfaces.desktop.length,
    admin: surfaces.admin.length,
    android: surfaces.android.length,
    ios: surfaces.ios.length,
  });
}

function extractPlaceholders(str) {
  const found = str.match(/(\{\{\w+\}\}|\{\d+\}|%[sd])/g) || [];
  return [...new Set(found)].sort();
}

function runValidate() {
  if (!fs.existsSync(SOURCE_PATH)) {
    console.error('Missing _source.json; run --extract first.');
    process.exit(1);
  }
  const source = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
  const allKeys = Object.keys(source);
  let failures = 0;
  const forbiddenRe = /\bgrokbot\b/i;

  for (const code of TARGET_LOCALES) {
    const file = path.join(MASTER_DIR, `${code}.json`);
    if (!fs.existsSync(file)) {
      console.error(`[FAIL] Missing master locale file: ${code}.json`);
      failures += 1;
      continue;
    }
    let dict;
    try {
      dict = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      console.error(`[FAIL] Invalid JSON in ${code}.json:`, err.message);
      failures += 1;
      continue;
    }
    let missing = 0;
    let empty = 0;
    let badPlaceholder = 0;
    let forbidden = 0;
    for (const key of allKeys) {
      if (!(key in dict)) {
        missing += 1;
        continue;
      }
      const val = dict[key];
      if (typeof val !== 'string' || val.trim().length === 0) {
        empty += 1;
        continue;
      }
      if (forbiddenRe.test(val)) forbidden += 1;
      const srcPh = extractPlaceholders(key);
      if (srcPh.length > 0) {
        const dstPh = extractPlaceholders(val);
        for (const p of srcPh) {
          if (!dstPh.includes(p)) {
            badPlaceholder += 1;
            break;
          }
        }
      }
    }
    if (missing || empty || forbidden) {
      console.error(`[FAIL] ${code}: missing=${missing} empty=${empty} badPlaceholder=${badPlaceholder} forbidden=${forbidden}`);
      failures += 1;
    } else if (badPlaceholder > 0) {
      console.warn(`[WARN] ${code}: 100% covered (${allKeys.length} keys), badPlaceholder=${badPlaceholder}`);
    } else {
      console.log(`[OK] ${code}: ${allKeys.length}/${allKeys.length} keys valid`);
    }
  }

  if (failures > 0) {
    console.error(`Validation failed for ${failures}/${TARGET_LOCALES.length} locale(s).`);
    process.exit(1);
  }
  console.log(`All ${TARGET_LOCALES.length} target locale packs validated cleanly.`);
}

function runDistribute() {
  if (!fs.existsSync(SURFACES_PATH)) {
    console.error('Missing _surfaces.json; run --extract first.');
    process.exit(1);
  }
  const surfaces = JSON.parse(fs.readFileSync(SURFACES_PATH, 'utf8'));
  const targets = [
    { name: 'web', dir: path.join(ROOT, 'packages/web-ui/src/lib/locales') },
    { name: 'desktop', dir: path.join(ROOT, 'desktop/assets/locales') },
    { name: 'admin', dir: path.join(ROOT, 'packages/host/locales') },
    { name: 'android', dir: path.join(ROOT, 'android/app/src/main/assets/locales') },
    { name: 'ios', dir: path.join(ROOT, 'ios/Sources/RokBotCore/Resources/Locales') },
  ];

  for (const t of targets) {
    fs.mkdirSync(t.dir, { recursive: true });
  }

  for (const code of TARGET_LOCALES) {
    const file = path.join(MASTER_DIR, `${code}.json`);
    if (!fs.existsSync(file)) {
      console.error(`Missing master locale file: ${file}`);
      process.exit(1);
    }
    const master = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const t of targets) {
      const sliced = {};
      for (const k of surfaces[t.name]) {
        if (typeof master[k] === 'string' && master[k].trim()) {
          sliced[k] = master[k];
        }
      }
      fs.writeFileSync(path.join(t.dir, `${code}.json`), JSON.stringify(sliced), 'utf8');
    }
  }
  console.log(`Distributed ${TARGET_LOCALES.length} locale packs across 5 surfaces.`);
}

const args = new Set(process.argv.slice(2));
if (args.has('--extract')) runExtract();
if (args.has('--validate')) runValidate();
if (args.has('--distribute')) runDistribute();
if (!args.has('--extract') && !args.has('--validate') && !args.has('--distribute')) {
  console.log('Usage: node scripts/i18n-extract-and-sync.mjs --extract | --validate | --distribute');
  process.exit(1);
}
