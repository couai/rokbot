import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HostAdminClient } from '../lib/host-client.mjs';
import {
  downloadHostBundle,
  findNativeHostEntry,
  isManagedNativeHostEntry,
  logFile,
  startNativeHost,
  stopNativeHost,
} from '../lib/host-runtime.mjs';
import { renderTerminalQr } from '../lib/qr.mjs';
import {
  DEFAULT_NATIVE_PORT,
  DEFAULT_TZ,
  discoverLiveOrigin,
  envFilePath,
  renderDockerCompose,
  renderNativeEnv,
  resolveContext,
  writeState,
} from '../lib/state.mjs';
import { commandExists, openBrowser, redactSecrets, writePrivateFile } from '../lib/util.mjs';
import {
  defaultTailcatDir,
  ensureTailcatBinary,
  getExternalTailcatStatus,
  installExternalTailcat,
  probeStunNat,
  probeTailcatLink,
  rotateExternalTailcatIdentity,
  startExternalTailcat,
  stopExternalTailcat,
  uninstallExternalTailcat,
  updateExternalTailcatConfig,
} from '../tailcat/manager.mjs';
import {
  boxLines,
  displayWidth,
  mergeColumns,
  overlayCenter,
  padRight,
  parseKeypress,
  Screen,
  style,
  truncateWidth,
} from './engine.mjs';

export const TUI_PANELS = [
  { id: 'dashboard', key: '1', label: '总览与状态' },
  { id: 'init', key: '2', label: '初始化向导' },
  { id: 'models', key: '3', label: '模型与路由' },
  { id: 'bots', key: '4', label: 'Bot 与回退' },
  { id: 'box', key: '5', label: 'Box 执行环境' },
  { id: 'tailcat', key: '6', label: 'Tailcat 网络' },
  { id: 'media', key: '7', label: '语音与媒体' },
  { id: 'ops', key: '8', label: '更新 / 运维' },
];

const MODEL_PRESETS = [
  { id: 'openai', name: 'OpenAI', apiFormat: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
  { id: 'anthropic', name: 'Anthropic', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-20250514' },
  { id: 'deepseek', name: 'DeepSeek', apiFormat: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'gemini', name: 'Gemini', apiFormat: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  { id: 'openrouter', name: 'OpenRouter', apiFormat: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/free' },
  { id: 'ollama', name: 'Ollama (本地)', apiFormat: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b' },
];

export function createTuiState(ctx) {
  return {
    ctx,
    activePanel: 0,
    focusPane: 'content', // 'sidebar' | 'content'
    actionIdx: 0,
    busy: '',
    toast: null, // { text, kind }
    modal: null, // { kind: 'input'|'secret'|'select'|'confirm'|'text', ... }
    data: {
      health: null,
      status: null,
      authenticated: false,
      authError: '',
      modelConfig: null,
      agents: [],
      boxConfig: null,
      boxDoctor: null,
      mediaConfig: null,
      hostNetwork: null,
      updates: null,
      devices: [],
      tailcat: null,
      natResult: null,
      probeResult: null,
      logLines: [],
    },
  };
}

export function getPanelActions(state) {
  const panel = TUI_PANELS[state.activePanel]?.id;
  const d = state.data;
  if (panel === 'dashboard') {
    return [
      { id: 'refresh', label: '刷新全部状态' },
      { id: 'host-start', label: '启动原生 Host (rokbot up)' },
      { id: 'host-restart', label: '重启原生 Host' },
      { id: 'host-stop', label: '停止原生 Host' },
      { id: 'check-updates', label: '检查云端 Host / Box 更新' },
      { id: 'open-admin', label: '浏览器打开 Admin 控制台' },
      { id: 'open-web', label: '浏览器打开 WebUI' },
      { id: 'login', label: d.authenticated ? '切换/重新登录管理员' : '登录管理员账号' },
    ];
  }
  if (panel === 'init') {
    return [
      { id: 'init-native', label: '向导初始化 Native 模式（单进程免 Docker）' },
      { id: 'init-docker', label: '生成 Docker Compose 部署文件（含 Socket & Tailcat）' },
      { id: 'download-host', label: '从云端下载最新 @rokbot/host 独立包' },
      { id: 'admin-setup', label: '首次创建管理员账号（CLI 隐藏输入）' },
      { id: 'admin-reset', label: '重置管理员密码' },
    ];
  }
  if (panel === 'models') {
    return [
      { id: 'model-add-provider', label: '+ 添加模型提供商（预设/自定义）' },
      { id: 'model-set-default', label: '设置默认主模型' },
      { id: 'model-add-fb', label: '+ 添加默认备用回退模型（最多 12 个）' },
      { id: 'model-del-fb', label: '移除最后一个默认备用模型' },
      { id: 'model-edit-ctx', label: '调整模型上下文窗口与输入/输出价格' },
      { id: 'model-test', label: '测试默认模型连通性与延迟' },
    ];
  }
  if (panel === 'bots') {
    return [
      { id: 'bot-set-primary', label: '设置 Bot 专属主模型' },
      { id: 'bot-add-fb', label: '+ 为 Bot 添加次选回退模型（最多 12 个）' },
      { id: 'bot-reorder-fb', label: '调整 Bot 次选回退顺序 / 移除' },
      { id: 'bot-reset-route', label: '重置 Bot 恢复沿用默认路由' },
    ];
  }
  if (panel === 'box') {
    return [
      { id: 'box-set-mode', label: '切换 Box 模式 (local / host / none / remote)' },
      { id: 'box-edit-ws', label: '配置宿主工作目录 / 权限' },
      { id: 'box-doctor', label: '运行 Box Doctor 环境诊断' },
      { id: 'box-set-image', label: '设置上游 Box 镜像地址' },
      { id: 'box-update', label: '一键更新 Box 镜像（自动回滚保护）' },
    ];
  }
  if (panel === 'tailcat') {
    return [
      { id: 'tc-install', label: '安装 / 更新外部 Tailcat runner + OS 自启服务' },
      { id: 'tc-start', label: '启动外部 Tailcat 节点' },
      { id: 'tc-stop', label: '停止外部 Tailcat 节点' },
      { id: 'tc-qr', label: '在终端显示 Tailcat 二维码与链接' },
      { id: 'tc-probe', label: '端到端 Forward 隧道探测' },
      { id: 'tc-nat', label: '运行 STUN NAT 类型检测 (EIM vs Symmetric)' },
      { id: 'tc-config', label: '配置 Relay / DERP / 转发目标端口' },
      { id: 'tc-rotate', label: '轮换外部 Tailcat 身份与链接' },
      { id: 'tc-logs', label: '查看外部 Tailcat 日志（脱敏）' },
      { id: 'tc-uninstall', label: '卸载 OS 自启服务（保留身份）' },
    ];
  }
  if (panel === 'media') {
    return [
      { id: 'media-reload', label: '刷新语音与媒体配置' },
      { id: 'media-set-tts', label: '配置 TTS（Fish Audio / OpenAI 兼容）' },
      { id: 'media-set-stt', label: '配置 STT 语音识别端点' },
      { id: 'media-set-img', label: '配置图像生成端点' },
    ];
  }
  return [
    { id: 'ops-changelog', label: '查看云端 Host 更新日志 (Changelog)' },
    { id: 'ops-apply-host', label: '一键升级 Host 并无感自动重启' },
    { id: 'ops-apply-box', label: '一键更新 Box 上游镜像' },
    { id: 'ops-logs', label: '查看最新 Host 日志' },
    { id: 'ops-devices', label: '管理已登录设备 / 吊销会话 / 去重' },
  ];
}

function panelContentLines(state, innerWidth) {
  const panel = TUI_PANELS[state.activePanel]?.id;
  const d = state.data;
  const lines = [];
  const kv = (k, v) => `${style.dim(padRight(k, 16))} ${v}`;

  if (panel === 'dashboard') {
    const hOk = Boolean(d.health?.ok);
    const updH = d.updates?.host?.updateAvailable;
    const updB = d.updates?.box?.updateAvailable;
    lines.push(style.bold('系统运行总览'));
    lines.push('');
    lines.push(kv('Host 地址', state.ctx.origin));
    lines.push(
      kv(
        'Host 状态',
        hOk
          ? style.badgeOk(`在线 v${d.health?.version || d.status?.hostVersion || '?'}${updH ? `  [可升级 v${d.updates.host.latestVersion}]` : ''}`)
          : style.badgeWarn('未连接 / 已停止'),
      ),
    );
    lines.push(kv('管理员鉴权', d.authenticated ? style.badgeOk('已登录') : style.badgeWarn(d.authError || '未登录（按 Enter 登录）')));
    if (d.updates?.box) {
      const b = d.updates.box;
      lines.push(
        kv(
          'Box 镜像',
          `${b.containerName || '-'} (${b.currentImage || b.configuredImage})${updB ? style.cyan('  [镜像可更新]') : ''}`,
        ),
      );
    }
    const tc = d.tailcat;
    lines.push(
      kv(
        '外部 Tailcat',
        tc?.state === 'ready'
          ? style.badgeOk(`ready (${tc.serviceMode})`)
          : style.badgeWarn(`${tc?.state || '未安装'} (${tc?.serviceMode || '-'})`),
      ),
    );
    const defRoute = d.modelConfig?.defaultRoute;
    const defProf = d.modelConfig?.profiles?.find((p) => p.id === defRoute?.profileId);
    lines.push(
      kv(
        '默认模型',
        defProf
          ? `${defProf.name} (${defProf.model}) · ${(defRoute.fallbacks || []).length} 个备用`
          : '(需登录管理员查看)',
      ),
    );
    lines.push(kv('Bot / 设备数', `${d.agents.length || '-'} 个 Bot · ${d.devices.length || '-'} 台设备`));
    lines.push(kv('实例目录', state.ctx.home));
  } else if (panel === 'init') {
    const found = findNativeHostEntry(state.ctx.home, state.ctx.state);
    lines.push(style.bold('系统初始化与部署向导'));
    lines.push('');
    lines.push(kv('实例目录', state.ctx.home));
    lines.push(kv('部署模式', state.ctx.mode));
    lines.push(kv('Host 独立包', found ? style.badgeOk(truncateWidth(found.entry, innerWidth - 20)) : style.badgeWarn('未找到，可执行下载')));
    lines.push(kv('Docker CLI', commandExists('docker') ? style.badgeOk('已安装') : style.badgeWarn('未安装')));
    lines.push(kv('管理端地址', `${state.ctx.origin}/admin/`));
    lines.push('');
    lines.push(style.dim('可直接在终端完成 Native 单进程部署、Docker 编排生成与管理员初始化。'));
  } else if (panel === 'models') {
    const cfg = d.modelConfig;
    lines.push(style.bold('模型提供商与默认路由（含最多 12 个备用）'));
    lines.push('');
    if (!cfg) {
      lines.push(style.yellow('请先在总览页登录管理员以管理模型与路由。'));
    } else {
      lines.push(style.bold(`已接入提供商 (${cfg.providers?.length || 0}):`));
      for (const p of (cfg.providers || []).slice(0, 5)) {
        lines.push(`  • ${p.name} [${p.apiFormat}] ${style.dim(p.baseUrl)} ${p.hasKey ? style.green('KEY✓') : style.yellow('NO KEY')}`);
      }
      lines.push('');
      const dr = cfg.defaultRoute;
      const dp = cfg.profiles?.find((x) => x.id === dr?.profileId);
      lines.push(style.bold(`主模型: `) + (dp ? `${dp.name} (${dp.model}) [${dr?.effort || 'default'}]` : '(未配置)'));
      const fbs = dr?.fallbacks || [];
      if (fbs.length === 0) lines.push(style.dim('  (暂无备用回退模型)'));
      else {
        for (let i = 0; i < Math.min(fbs.length, 6); i++) {
          const fp = cfg.profiles?.find((x) => x.id === fbs[i].profileId);
          lines.push(`  备用 ${i + 1}: ${fp ? `${fp.name} (${fp.model})` : fbs[i].profileId} [${fbs[i].effort || 'default'}]`);
        }
        if (fbs.length > 6) lines.push(style.dim(`  … 以及另外 ${fbs.length - 6} 个备用模型`));
      }
    }
  } else if (panel === 'bots') {
    lines.push(style.bold('Bot 专属模型与次选回退链'));
    lines.push('');
    if (!d.agents.length) {
      lines.push(style.yellow(d.authenticated ? '暂无 Bot 记录。' : '请先登录管理员以管理 Bot 路由。'));
    } else {
      const botRoutes = d.modelConfig?.botRoutes || {};
      const profiles = d.modelConfig?.profiles || [];
      for (const b of d.agents.filter((a) => !a.isGroup).slice(0, 8)) {
        const br = botRoutes[b.id];
        const prof = br?.profileId ? profiles.find((p) => p.id === br.profileId) : null;
        const fbCount = Array.isArray(br?.fallbacks) ? br.fallbacks.length : 0;
        lines.push(`  • ${style.bold(b.name || b.id)} ${style.dim(`(${b.id})`)}`);
        lines.push(`    主: ${prof ? prof.model : '沿用默认路由'}  |  次选: ${fbCount}/12`);
      }
    }
  } else if (panel === 'box') {
    const bc = d.boxConfig?.config || {};
    const bx = d.updates?.box;
    lines.push(style.bold('Box 执行环境与镜像更新'));
    lines.push('');
    lines.push(kv('当前模式', bc.mode || d.boxConfig?.mode || '-'));
    lines.push(kv('工作目录', bc.hostWorkspaceDir || '-'));
    lines.push(kv('完整 FS / GUI', `${bc.hostFullFs ? '开启' : '关闭'} / ${bc.hostGuiEnabled ? '开启' : '关闭'}`));
    if (bx) {
      lines.push(kv('容器名', bx.containerName || '未发现'));
      lines.push(kv('当前镜像', `${bx.currentImage || bx.configuredImage || '-'}`));
      lines.push(kv('Docker Socket', bx.dockerSocketAvailable ? style.badgeOk('可用（支持一键更新）') : style.badgeWarn('不可用')));
      lines.push(kv('上游状态', bx.updateAvailable ? style.badgeInfo(`有更新: ${bx.updateReason}`) : style.badgeOk('已最新')));
    }
    if (d.boxDoctor) {
      lines.push('');
      lines.push(style.bold('Box Doctor: ') + (d.boxDoctor.ok ? style.badgeOk('通过') : style.badgeWarn('告警')));
    }
  } else if (panel === 'tailcat') {
    const tc = d.tailcat || {};
    lines.push(style.bold('外部 Tailcat P2P 管理（宿主机直连）'));
    lines.push('');
    lines.push(kv('运行状态', tc.state === 'ready' ? style.badgeOk('ready') : style.badgeWarn(tc.state || 'stopped')));
    lines.push(kv('托管方式', `${tc.serviceMode || 'detached'} · 目录 ${tc.dir || defaultTailcatDir()}`));
    lines.push(kv('二进制', tc.binaryAvailable ? truncateWidth(tc.binaryPath, innerWidth - 20) : style.yellow('未找到 rokbot-tailcat')));
    lines.push(kv('转发目标', `${tc.target || '127.0.0.1:18990'} (虚拟端口 ${tc.virtualPort || 8000})`));
    lines.push(kv('Public 共享目录', tc.publicDir || '-'));
    lines.push(kv('Relay / DERP', tc.relay || tc.derpMapURL || '默认 DERP Map'));
    if (tc.endpoints?.length) {
      lines.push(kv('Endpoints', truncateWidth(tc.endpoints.slice(0, 3).join(', '), innerWidth - 20)));
    }
    if (d.natResult) {
      lines.push(kv('NAT 诊断', d.natResult.holePunchFriendly ? style.badgeOk(d.natResult.natType) : style.badgeWarn(d.natResult.natType)));
    }
    if (d.probeResult) {
      lines.push(kv('隧道探测', d.probeResult.ok ? style.badgeOk(`${d.probeResult.path} · ${d.probeResult.latencyMs}ms`) : style.badgeErr(d.probeResult.error)));
    }
  } else if (panel === 'media') {
    const mc = d.mediaConfig || {};
    lines.push(style.bold('语音与媒体配置 (STT / TTS / 图像)'));
    lines.push('');
    lines.push(kv('TTS 语音合成', `${mc.tts?.provider || 'default'} ${mc.tts?.enabled === false ? '(关闭)' : '(开启)'}`));
    lines.push(kv('STT 语音识别', `${mc.stt?.provider || 'default'} ${mc.stt?.enabled === false ? '(关闭)' : '(开启)'}`));
    lines.push(kv('图像生成', `${mc.imageGen?.provider || 'default'} ${mc.imageGen?.enabled === false ? '(关闭)' : '(开启)'}`));
  } else {
    const h = d.updates?.host;
    const b = d.updates?.box;
    lines.push(style.bold('系统更新、设备会话与日志'));
    lines.push('');
    lines.push(kv('Host 当前/最新', `v${h?.currentVersion || d.health?.version || '?'} → v${h?.latestVersion || '?'} ${h?.updateAvailable ? style.badgeInfo('可升级') : ''}`));
    lines.push(kv('Box 镜像更新', b ? (b.updateAvailable ? style.badgeInfo('可更新') : style.badgeOk('已同步')) : '-'));
    lines.push(kv('已登录设备', `${d.devices.length} 条记录`));
    if (d.logLines.length > 0) {
      lines.push('');
      lines.push(style.dim('── 最近日志 ──'));
      for (const l of d.logLines.slice(-6)) {
        lines.push(style.dim(truncateWidth(redactSecrets(l), innerWidth - 4)));
      }
    }
  }

  return lines;
}

export function renderFrame(state, cols = process.stdout.columns || 100, rows = process.stdout.rows || 30) {
  const safeCols = Math.max(70, cols);
  const safeRows = Math.max(20, rows);
  const sidebarW = 24;
  const contentW = safeCols - sidebarW - 1;
  const bodyH = safeRows - 3;

  const hVer = state.data.health?.version || state.data.status?.hostVersion || '-';
  const updFlag =
    state.data.updates?.host?.updateAvailable || state.data.updates?.box?.updateAvailable
      ? style.badgeInfo('有新版本可升级')
      : '';
  const headerLeft = `${style.bold(style.cyan('◆ RokBot Console'))}  ${style.dim(`v${hVer}`)}  ${style.dim(state.ctx.origin)}  ${updFlag}`;
  const headerLine = padRight(headerLeft, safeCols);

  const sidebarItems = TUI_PANELS.map((p, idx) => {
    const selected = idx === state.activePanel;
    const prefix = selected ? (state.focusPane === 'sidebar' ? '▸' : '●') : ' ';
    const raw = `${prefix} ${p.key}. ${p.label}`;
    return selected ? style.inverse(padRight(raw, sidebarW - 4)) : padRight(raw, sidebarW - 4);
  });
  while (sidebarItems.length < bodyH - 2) sidebarItems.push('');
  const sidebarBox = boxLines(sidebarItems.slice(0, bodyH - 2), sidebarW, {
    title: '导航',
    active: state.focusPane === 'sidebar',
  });

  const infoLines = panelContentLines(state, contentW - 4);
  const actions = getPanelActions(state);
  const actionHeader = [ '', style.bold(style.dim('── 操作（↑↓选择，Enter 执行）──')) ];
  const actionLines = actions.map((a, idx) => {
    const sel = state.focusPane === 'content' && idx === state.actionIdx;
    const text = `${sel ? '▸' : ' '} ${a.label}`;
    return sel ? style.inverse(padRight(text, contentW - 4)) : padRight(text, contentW - 4);
  });

  const mergedContent = [...infoLines, ...actionHeader, ...actionLines].slice(0, bodyH - 2);
  while (mergedContent.length < bodyH - 2) mergedContent.push('');
  const contentBox = boxLines(mergedContent, contentW, {
    title: TUI_PANELS[state.activePanel]?.label || '',
    active: state.focusPane === 'content',
  });

  const mid = mergeColumns(sidebarBox, contentBox, sidebarW, contentW, bodyH);
  const statusBar = state.busy
    ? style.cyan(`⟳ ${state.busy}`)
    : state.toast
      ? (state.toast.kind === 'error' ? style.red(`✗ ${state.toast.text}`) : state.toast.kind === 'ok' ? style.green(`✓ ${state.toast.text}`) : style.cyan(`ℹ ${state.toast.text}`))
      : style.dim('↑↓ 选择  Enter 执行  Tab 切换栏  1-8 切页  r 刷新  q 退出');
  const footerLine = padRight(style.dim('────────────────────────────────────────────────────────────────────────────────'), safeCols);
  let frame = [headerLine, ...mid, footerLine, padRight(statusBar, safeCols)];

  if (state.modal) {
    const m = state.modal;
    const mw = Math.min(safeCols - 8, Math.max(46, m.width || 62));
    let mLines = [];
    if (m.kind === 'input' || m.kind === 'secret') {
      const shown = m.kind === 'secret' ? '•'.repeat(m.value.length) : m.value;
      mLines = [
        m.prompt || '',
        '',
        style.inverse(padRight(`${shown}█`, mw - 4)),
        '',
        style.dim('Enter 确认  Esc 取消'),
      ];
    } else if (m.kind === 'select') {
      mLines = [
        ...(m.prompt ? [m.prompt, ''] : []),
        ...m.options.slice(0, 12).map((opt, idx) => {
          const t = `${idx === m.idx ? '▸' : ' '} ${opt.label}`;
          return idx === m.idx ? style.inverse(padRight(t, mw - 4)) : padRight(t, mw - 4);
        }),
        '',
        style.dim('↑↓ 选择  Enter 确认  Esc 取消'),
      ];
    } else if (m.kind === 'confirm') {
      mLines = [m.message || '', '', style.dim('Enter / y 确认   Esc / n 取消')];
    } else {
      mLines = [...(m.lines || []), '', style.dim('按 Enter 或 Esc 关闭')];
    }
    const mBox = boxLines(mLines, mw, { title: m.title || '提示', active: true });
    frame = overlayCenter(frame, mBox, safeCols, safeRows);
  }

  return frame.slice(0, safeRows);
}

export function createTuiKeyHandler({ state, repaint, cleanup, refreshAll, runAction }) {
  return (buf) => {
    const key = parseKeypress(buf);
    if (key.name === 'ctrl+c') { cleanup(); return; }

    if (state.modal) {
      const m = state.modal;
      if (m.kind === 'input' || m.kind === 'secret') {
        if (key.name === 'escape') { state.modal = null; m.resolve(null); repaint(); }
        else if (key.name === 'enter') { const v = m.value; state.modal = null; m.resolve(v); repaint(); }
        else if (key.name === 'backspace') { m.value = Array.from(m.value).slice(0, -1).join(''); repaint(); }
        else if (key.name === 'char') { m.value += key.char; repaint(); }
        return;
      }
      if (m.kind === 'select') {
        if (key.name === 'escape') { state.modal = null; m.resolve(null); repaint(); }
        else if (key.name === 'up') { m.idx = Math.max(0, m.idx - 1); repaint(); }
        else if (key.name === 'down') { m.idx = Math.min(m.options.length - 1, m.idx + 1); repaint(); }
        else if (key.name === 'enter') { const v = m.options[m.idx]?.value ?? null; state.modal = null; m.resolve(v); repaint(); }
        return;
      }
      if (m.kind === 'confirm') {
        if (key.name === 'enter' || (key.name === 'char' && key.char.toLowerCase() === 'y')) { state.modal = null; m.resolve(true); repaint(); }
        else if (key.name === 'escape' || (key.name === 'char' && key.char.toLowerCase() === 'n')) { state.modal = null; m.resolve(false); repaint(); }
        return;
      }
      if (key.name === 'enter' || key.name === 'escape' || (key.name === 'char' && key.char === 'q')) {
        state.modal = null; m.resolve(true); repaint();
      }
      return;
    }

    if (key.name === 'char' && key.char === 'q') { cleanup(); return; }
    if (state.busy) return;
    if (key.name === 'char' && key.char === 'r') { void refreshAll(false); return; }
    if (key.name === 'tab') { state.focusPane = state.focusPane === 'sidebar' ? 'content' : 'sidebar'; repaint(); return; }
    if (key.name === 'char' && /^[1-8]$/.test(key.char)) {
      state.activePanel = Number(key.char) - 1;
      state.actionIdx = 0;
      repaint();
      return;
    }
    if (key.name === 'left') { state.focusPane = 'sidebar'; repaint(); return; }
    if (key.name === 'right') { state.focusPane = 'content'; repaint(); return; }
    const acts = getPanelActions(state);
    if (key.name === 'up') {
      if (state.focusPane === 'sidebar') { state.activePanel = Math.max(0, state.activePanel - 1); state.actionIdx = 0; }
      else state.actionIdx = Math.max(0, state.actionIdx - 1);
      repaint();
      return;
    }
    if (key.name === 'down') {
      if (state.focusPane === 'sidebar') { state.activePanel = Math.min(TUI_PANELS.length - 1, state.activePanel + 1); state.actionIdx = 0; }
      else state.actionIdx = Math.min(Math.max(0, acts.length - 1), state.actionIdx + 1);
      repaint();
      return;
    }
    if (key.name === 'enter') {
      if (state.focusPane === 'sidebar') { state.focusPane = 'content'; repaint(); return; }
      const act = acts[state.actionIdx];
      if (act) void runAction(act.id);
    }
  };
}

export async function runTui({ homeFlag, urlFlag, signalTarget = process } = {}) {
  const initialCtx = resolveContext({ homeFlag, urlFlag });
  if (!urlFlag && !initialCtx.state?.url) {
    const live = await discoverLiveOrigin(initialCtx.origin);
    if (live) initialCtx.origin = live.origin;
  }

  const state = createTuiState(initialCtx);
  const screen = new Screen();
  let repaint = () => screen.paint(renderFrame(state));

  const setToast = (text, kind = 'info') => {
    state.toast = { text, kind };
    repaint();
  };

  const openModal = (spec) =>
    new Promise((resolve) => {
      state.modal = { ...spec, resolve, value: spec.value ?? '', idx: spec.idx ?? 0 };
      repaint();
    });

  const client = new HostAdminClient({
    origin: state.ctx.origin,
    home: state.ctx.home,
    passwordProvider: async () =>
      (await openModal({ kind: 'secret', title: '管理员登录', prompt: `输入 ${state.ctx.origin} 的 admin 密码：` })) || '',
  });

  const readMediaConfig = async () => {
    const r = await client._fetchJson('/admin/api/media-config');
    return r?.data?.config || r?.data || null;
  };

  const writeMediaConfig = async (patch) => {
    const r = await client._fetchJson('/admin/api/media-config', { method: 'PUT', body: patch });
    return r?.data?.config || r?.data || null;
  };

  const refreshAll = async (forceUpdates = false) => {
    state.busy = '刷新状态…';
    repaint();
    try {
      state.data.tailcat = getExternalTailcatStatus();
      state.data.health = await client.health();
      if (state.data.health?.ok) {
        state.data.status = await client.status().catch(() => null);
        const sess = await client.session().catch(() => null);
        state.data.authenticated = Boolean(sess?.authenticated);
        if (state.data.authenticated) {
          const [mc, ag, bc, mg, net, upd, dev] = await Promise.all([
            client.getModelConfig().catch(() => null),
            client.listAgents().catch(() => ({ agents: [] })),
            client.getBoxConfig().catch(() => null),
            readMediaConfig().catch(() => null),
            client.getNetwork().catch(() => null),
            client.getUpdatesOverview(forceUpdates).catch(() => null),
            client.listDevices().catch(() => ({ devices: [] })),
          ]);
          state.data.modelConfig = mc?.config || mc || null;
          state.data.agents = ag?.agents || [];
          state.data.boxConfig = bc;
          state.data.mediaConfig = mg;
          state.data.hostNetwork = net;
          state.data.updates = upd;
          state.data.devices = dev?.devices || [];
        }
      }
      state.toast = { text: '状态已更新', kind: 'ok' };
    } catch (err) {
      state.toast = { text: err?.message || String(err), kind: 'error' };
    } finally {
      state.busy = '';
      repaint();
    }
  };

  const runAction = async (actionId) => {
    if (state.busy) return;
    state.busy = '执行操作…';
    repaint();
    try {
      if (actionId === 'refresh') { await refreshAll(false); return; }
      if (actionId === 'check-updates') { await refreshAll(true); return; }
      if (actionId === 'open-admin') { openBrowser(`${state.ctx.origin}/admin/`); setToast('已在浏览器打开 Admin 控制台', 'ok'); return; }
      if (actionId === 'open-web') { openBrowser(`${state.ctx.origin}/web/`); setToast('已在浏览器打开 WebUI', 'ok'); return; }
      if (actionId === 'login') {
        const pw = await openModal({ kind: 'secret', title: '管理员登录', prompt: '输入管理员密码（不回显）：' });
        if (!pw) return;
        await client.login(pw, 'admin');
        state.data.authenticated = true;
        await refreshAll(false);
        return;
      }
      if (actionId === 'host-start') {
        state.busy = '启动原生 Host…'; repaint();
        const r = await startNativeHost(state.ctx.home, state.ctx.state || {}, { onProgress: (m) => { state.busy = m; repaint(); } });
        setToast(`Host 已运行 (PID ${r.pid})`, 'ok');
        await refreshAll(false);
        return;
      }
      if (actionId === 'host-stop') {
        await stopNativeHost(state.ctx.home);
        setToast('已停止原生 Host', 'ok');
        await refreshAll(false);
        return;
      }
      if (actionId === 'host-restart') {
        state.busy = '重启原生 Host…'; repaint();
        await stopNativeHost(state.ctx.home);
        await startNativeHost(state.ctx.home, state.ctx.state || {}, { onProgress: (m) => { state.busy = m; repaint(); } });
        setToast('Host 已重启', 'ok');
        await refreshAll(false);
        return;
      }
      if (actionId === 'download-host') {
        state.busy = '下载云端 @rokbot/host 独立包…'; repaint();
        const r = await downloadHostBundle(state.ctx.home, { onProgress: (m) => { state.busy = m; repaint(); } });
        const prevState = { ...(state.ctx.state || {}) };
        if (prevState.hostEntry && isManagedNativeHostEntry(state.ctx.home, prevState.hostEntry)) {
          delete prevState.hostEntry;
        }
        if (!isManagedNativeHostEntry(state.ctx.home, r.entry)) {
          prevState.hostEntry = r.entry;
        }
        state.ctx.state = writeState(state.ctx.home, { ...prevState, mode: 'native', port: DEFAULT_NATIVE_PORT });
        setToast(`已下载 Host v${r.version} 并校验 SHA-256`, 'ok');
        return;
      }
      if (actionId === 'init-native') {
        const port = (await openModal({ kind: 'input', title: 'Native 初始化', prompt: '监听端口：', value: String(DEFAULT_NATIVE_PORT) })) || String(DEFAULT_NATIVE_PORT);
        const boxMode = await openModal({
          kind: 'select',
          title: '选择 Box 执行模式',
          options: [
            { value: 'host', label: 'host（宿主机直接执行工具，推荐）' },
            { value: 'none', label: 'none（纯对话，无本地权限）' },
            { value: 'remote', label: 'remote（连接远程 boxd）' },
          ],
        });
        if (!boxMode) return;
        writePrivateFile(envFilePath(state.ctx.home), renderNativeEnv({ port: Number(port), boxMode, tz: DEFAULT_TZ }));
        state.ctx.state = writeState(state.ctx.home, { mode: 'native', port: Number(port), boxMode });
        setToast(`已写入 ${envFilePath(state.ctx.home)}`, 'ok');
        return;
      }
      if (actionId === 'init-docker') {
        const port = (await openModal({ kind: 'input', title: 'Docker Compose 生成', prompt: '映射端口：', value: String(DEFAULT_NATIVE_PORT) })) || String(DEFAULT_NATIVE_PORT);
        const tcDir = defaultTailcatDir();
        const compose = renderDockerCompose({ port: Number(port), tailcatPublicDir: path.join(tcDir, 'public') });
        writePrivateFile(path.join(state.ctx.home, 'docker-compose.yml'), compose);
        writePrivateFile(envFilePath(state.ctx.home), `BOXD_TOKEN=${crypto.randomBytes(24).toString('hex')}\n`);
        state.ctx.state = writeState(state.ctx.home, { mode: 'docker', port: Number(port) });
        setToast(`已生成 ${path.join(state.ctx.home, 'docker-compose.yml')}`, 'ok');
        return;
      }
      if (actionId === 'admin-setup') {
        const pw = await openModal({ kind: 'secret', title: '首次设置管理员', prompt: '设置 admin 密码（>=12 位）：' });
        if (!pw || pw.length < 12) { setToast('密码至少需要 12 个字符', 'error'); return; }
        await client.setupFirstRun({ username: 'admin', displayName: 'Admin', password: pw });
        state.data.authenticated = true;
        setToast('管理员已初始化并登录', 'ok');
        await refreshAll(false);
        return;
      }
      if (actionId === 'tc-install') {
        const bin = await openModal({ kind: 'input', title: '安装外部 Tailcat', prompt: 'rokbot-tailcat 路径（留空自动查找/下载）：', value: '' });
        const target = (await openModal({ kind: 'input', title: '转发目标', prompt: 'Host 目标地址：', value: `127.0.0.1:${DEFAULT_NATIVE_PORT}` })) || `127.0.0.1:${DEFAULT_NATIVE_PORT}`;
        const svc = await openModal({ kind: 'confirm', title: 'OS 开机自启', message: '同时安装 launchd / systemd 用户级自启服务？' });
        state.busy = bin ? '校验 rokbot-tailcat 二进制…' : '查找/下载 rokbot-tailcat 二进制…';
        repaint();
        const ensured = await ensureTailcatBinary({
          binaryPath: bin || undefined,
          download: !bin,
          onProgress: (m) => { state.busy = m; repaint(); },
        });
        const r = installExternalTailcat({
          binaryPath: ensured.binaryPath || bin || undefined,
          target,
          installService: Boolean(svc),
        });
        state.data.tailcat = getExternalTailcatStatus();
        if (!r.binaryAvailable) {
          setToast(
            `${r.warning}${ensured.downloadError ? ` (${ensured.downloadError})` : ''}`,
            'error',
          );
          return;
        }
        setToast(`已安装到 ${r.dir}${r.serviceInstalled ? ` (${r.serviceInstalled})` : ''}`, 'ok');
        return;
      }
      if (actionId === 'tc-start') {
        state.busy = '启动外部 Tailcat…'; repaint();
        state.data.tailcat = await startExternalTailcat();
        setToast(`Tailcat 状态: ${state.data.tailcat.state}`, state.data.tailcat.state === 'ready' ? 'ok' : 'info');
        return;
      }
      if (actionId === 'tc-stop') {
        state.data.tailcat = await stopExternalTailcat();
        setToast('已停止外部 Tailcat', 'ok');
        return;
      }
      if (actionId === 'tc-qr') {
        const st = getExternalTailcatStatus();
        const link = st.link || (state.data.authenticated ? (await client.getNetworkLink().catch(() => null))?.link : null);
        if (!link) { setToast('当前没有可用的 tailcat:// 链接', 'error'); return; }
        const qr = renderTerminalQr(link, { margin: 1 }).split('\n');
        await openModal({ kind: 'text', title: 'Tailcat 扫码直连', width: Math.min(82, Math.max(46, (qr[0]?.length || 40) + 6)), lines: [...qr, '', truncateWidth(link, 64)] });
        return;
      }
      if (actionId === 'tc-nat') {
        state.busy = '正在进行 STUN NAT 类型检测…'; repaint();
        const r = await probeStunNat();
        state.data.natResult = r;
        await openModal({
          kind: 'text',
          title: 'STUN NAT 诊断',
          lines: [
            `类型: ${r.natType}`,
            `打洞友好 (EIM): ${r.holePunchFriendly ? '是' : '否'}`,
            '',
            ...r.results.map((x) => `  • ${x.server} -> ${x.mapped || 'timeout'}`),
          ],
        });
        return;
      }
      if (actionId === 'tc-probe') {
        const st = getExternalTailcatStatus();
        if (!st.binaryPath || !st.link) { setToast('需要 rokbot-tailcat 二进制与就绪的 link', 'error'); return; }
        state.busy = '执行端到端 Forward 探测…'; repaint();
        const r = await probeTailcatLink({ binaryPath: st.binaryPath, link: st.link });
        state.data.probeResult = r;
        setToast(`探测成功: ${r.path} (${r.latencyMs}ms)`, 'ok');
        return;
      }
      if (actionId === 'tc-config') {
        const cur = getExternalTailcatStatus();
        const relay = await openModal({ kind: 'input', title: 'Tailcat Relay', prompt: '自定义 Relay host[:port]（留空使用默认）：', value: cur.relay });
        if (relay === null) return;
        const target = await openModal({ kind: 'input', title: 'Tailcat Target', prompt: '本机转发目标：', value: cur.target });
        if (target === null) return;
        await updateExternalTailcatConfig({ relay, target });
        state.data.tailcat = getExternalTailcatStatus();
        setToast('外部 Tailcat 配置已更新（重启生效）', 'ok');
        return;
      }
      if (actionId === 'tc-rotate') {
        const ok = await openModal({ kind: 'confirm', title: '轮换 Tailcat 身份', message: '旧 tailcat:// 链接将失效，确认轮换？' });
        if (!ok) return;
        state.data.tailcat = await rotateExternalTailcatIdentity();
        setToast('已轮换外部 Tailcat 身份', 'ok');
        return;
      }
      if (actionId === 'tc-logs') {
        const st = getExternalTailcatStatus();
        const lines = fs.existsSync(st.logFile) ? fs.readFileSync(st.logFile, 'utf8').trim().split('\n').slice(-18).map(redactSecrets) : ['(暂无日志)'];
        await openModal({ kind: 'text', title: 'Tailcat 日志（脱敏）', width: 84, lines });
        return;
      }
      if (actionId === 'tc-uninstall') {
        const ok = await openModal({ kind: 'confirm', title: '卸载自启服务', message: '卸载 launchd/systemd 自启服务（保留身份与密钥）？' });
        if (!ok) return;
        uninstallExternalTailcat({ keepIdentity: true });
        state.data.tailcat = getExternalTailcatStatus();
        setToast('已卸载自启服务', 'ok');
        return;
      }
      if (actionId === 'admin-reset') {
        if (!state.data.health?.ok) {
          setToast('Host 未在线，离线重置请运行: rokbot admin reset', 'info');
          return;
        }
        await client.ensureAuthenticated();
        state.data.authenticated = true;
        const usersRes = await client._fetchJson('/admin/api/users');
        const users = usersRes?.data?.users || [];
        if (!users.length) { setToast('未找到可重置的账号', 'error'); return; }
        const targetId = users.length === 1
          ? users[0].id
          : await openModal({
              kind: 'select',
              title: '选择要重置密码的账号',
              options: users.map((u) => ({ value: u.id, label: `${u.username} [${u.role}]` })),
            });
        if (!targetId) return;
        const pw = await openModal({ kind: 'secret', title: '重置管理员密码', prompt: '输入新密码（8..128 位）：' });
        if (!pw || pw.length < 8 || pw.length > 128) {
          setToast('密码长度须为 8..128 个字符', 'error');
          return;
        }
        const revoke = await openModal({ kind: 'confirm', title: '吊销设备会话', message: '同时吊销该账号的所有已登录设备会话？' });
        await client._fetchJson(`/admin/api/users/${encodeURIComponent(targetId)}/password`, {
          method: 'POST',
          body: { password: pw, revokeDevices: Boolean(revoke) },
        });
        setToast('管理员密码已重置', 'ok');
        return;
      }
      // Actions requiring admin authentication below
      await client.ensureAuthenticated();
      state.data.authenticated = true;

      if (actionId === 'model-add-provider') {
        const presetId = await openModal({
          kind: 'select',
          title: '选择提供商预设',
          options: MODEL_PRESETS.map((p) => ({ value: p.id, label: `${p.name} (${p.model})` })),
        });
        const preset = MODEL_PRESETS.find((p) => p.id === presetId);
        if (!preset) return;
        const apiKey = await openModal({ kind: 'secret', title: `输入 ${preset.name} API Key`, prompt: '留空跳过（Ollama 可留空）：' });
        const model = (await openModal({ kind: 'input', title: '模型 ID', prompt: '默认模型 ID：', value: preset.model })) || preset.model;
        const cfg = structuredClone((await client.getModelConfig()).config);
        const provId = `prov-${preset.id}`;
        const existing = cfg.providers.find((p) => p.id === provId);
        if (existing) {
          if (apiKey) existing.apiKey = apiKey;
        } else {
          cfg.providers.push({ id: provId, name: preset.name, apiFormat: preset.apiFormat, baseUrl: preset.baseUrl, ...(apiKey ? { apiKey } : {}) });
        }
        const profId = `prof-${preset.id}-${model.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24)}`;
        if (!cfg.profiles.some((p) => p.id === profId)) {
          cfg.profiles.push({ id: profId, name: `${preset.name} / ${model}`, providerId: provId, model });
        }
        await client.saveModelConfig(cfg);
        await refreshAll(false);
        setToast(`已添加 ${preset.name} (${model})`, 'ok');
        return;
      }
      if (actionId === 'model-set-default' || actionId === 'model-add-fb') {
        const cfg = structuredClone((await client.getModelConfig()).config);
        if (!cfg.profiles?.length) { setToast('暂无可用模型档案', 'error'); return; }
        const pick = await openModal({
          kind: 'select',
          title: actionId === 'model-set-default' ? '选择默认主模型' : '选择备用回退模型',
          options: cfg.profiles.map((p) => ({ value: p.id, label: `${p.name} (${p.model})` })),
        });
        if (!pick) return;
        cfg.defaultRoute = cfg.defaultRoute || { profileId: pick, effort: 'default', fallbacks: [] };
        if (actionId === 'model-set-default') cfg.defaultRoute.profileId = pick;
        else {
          cfg.defaultRoute.fallbacks = cfg.defaultRoute.fallbacks || [];
          if (cfg.defaultRoute.fallbacks.length >= 12) { setToast('最多 12 个备用模型', 'error'); return; }
          cfg.defaultRoute.fallbacks.push({ profileId: pick, effort: 'default', order: cfg.defaultRoute.fallbacks.length });
        }
        await client.saveModelConfig(cfg);
        await refreshAll(false);
        return;
      }
      if (actionId === 'model-del-fb') {
        const cfg = structuredClone((await client.getModelConfig()).config);
        if (cfg.defaultRoute?.fallbacks?.length) {
          cfg.defaultRoute.fallbacks.pop();
          await client.saveModelConfig(cfg);
          await refreshAll(false);
        }
        return;
      }
      if (actionId === 'model-edit-ctx') {
        const cfg = structuredClone((await client.getModelConfig()).config);
        if (!cfg.profiles?.length) { setToast('暂无可用模型档案', 'error'); return; }
        const pid = await openModal({
          kind: 'select',
          title: '选择要调整的模型档案',
          options: cfg.profiles.map((p) => ({ value: p.id, label: `${p.name} (${p.model})` })),
        });
        if (!pid) return;
        const prof = cfg.profiles.find((p) => p.id === pid);
        if (!prof) return;
        const ctxStr = await openModal({
          kind: 'input',
          title: '上下文窗口大小 (tokens)',
          prompt: `输入 ${prof.model} 的 contextWindowTokens：`,
          value: String(prof.contextWindowTokens ?? 128000),
        });
        if (ctxStr === null) return;
        const ctxTokens = Number(ctxStr.trim());
        if (!Number.isFinite(ctxTokens) || ctxTokens < 0) {
          setToast('上下文窗口必须为非负数字', 'error');
          return;
        }
        const inStr = await openModal({
          kind: 'input',
          title: '输入价格 (USD / 1M tokens)',
          prompt: '留空保持不变：',
          value: prof.pricing?.input !== undefined ? String(prof.pricing.input) : '',
        });
        if (inStr === null) return;
        const outStr = await openModal({
          kind: 'input',
          title: '输出价格 (USD / 1M tokens)',
          prompt: '留空保持不变：',
          value: prof.pricing?.output !== undefined ? String(prof.pricing.output) : '',
        });
        if (outStr === null) return;
        prof.contextWindowTokens = Math.round(ctxTokens);
        prof.contextMode = 'manual';
        const nextIn = inStr.trim() === '' ? prof.pricing?.input : Number(inStr.trim());
        const nextOut = outStr.trim() === '' ? prof.pricing?.output : Number(outStr.trim());
        if (
          (inStr.trim() !== '' && (!Number.isFinite(nextIn) || nextIn < 0)) ||
          (outStr.trim() !== '' && (!Number.isFinite(nextOut) || nextOut < 0))
        ) {
          setToast('价格必须为非负数字', 'error');
          return;
        }
        if (Number.isFinite(nextIn) && Number.isFinite(nextOut)) {
          prof.pricing = { ...(prof.pricing || {}), input: nextIn, output: nextOut, source: 'custom' };
        }
        await client.saveModelConfig(cfg);
        await refreshAll(false);
        setToast(`已更新 ${prof.model} 上下文与价格`, 'ok');
        return;
      }
      if (actionId === 'model-test') {
        const pid = state.data.modelConfig?.defaultRoute?.profileId;
        if (!pid) { setToast('未设置默认模型', 'error'); return; }
        state.busy = '测试默认模型连通性…'; repaint();
        const r = await client.testModelProfile(pid);
        setToast(`测试成功 (${r.latencyMs || 0}ms): ${truncateWidth(r.reply || 'OK', 40)}`, 'ok');
        return;
      }
      if (actionId === 'bot-set-primary' || actionId === 'bot-add-fb' || actionId === 'bot-reset-route') {
        const bots = (state.data.agents || []).filter((a) => !a.isGroup);
        if (!bots.length) { setToast('没有可配置的 Bot', 'error'); return; }
        const botId = await openModal({ kind: 'select', title: '选择 Bot', options: bots.map((b) => ({ value: b.id, label: `${b.name || b.id} (${b.id})` })) });
        if (!botId) return;
        const cfg = structuredClone((await client.getModelConfig()).config);
        cfg.botRoutes = cfg.botRoutes || {};
        if (actionId === 'bot-reset-route') {
          delete cfg.botRoutes[botId];
        } else {
          const profId = await openModal({ kind: 'select', title: '选择模型', options: cfg.profiles.map((p) => ({ value: p.id, label: `${p.name} (${p.model})` })) });
          if (!profId) return;
          if (actionId === 'bot-set-primary') {
            cfg.botRoutes[botId] = { profileId: profId, effort: cfg.botRoutes[botId]?.effort || 'default', fallbacks: cfg.botRoutes[botId]?.fallbacks || [] };
          } else {
            const br = cfg.botRoutes[botId] || { profileId: cfg.defaultRoute?.profileId || cfg.profiles[0].id, effort: 'default', fallbacks: [] };
            br.fallbacks = br.fallbacks || [];
            if (br.fallbacks.length >= 12) { setToast('每个 Bot 最多 12 个次选回退模型', 'error'); return; }
            br.fallbacks.push({ profileId: profId, effort: 'default', order: br.fallbacks.length });
            cfg.botRoutes[botId] = br;
          }
        }
        await client.saveModelConfig(cfg);
        await refreshAll(false);
        return;
      }
      if (actionId === 'bot-reorder-fb') {
        const bots = (state.data.agents || []).filter((a) => !a.isGroup);
        if (!bots.length) { setToast('没有可配置的 Bot', 'error'); return; }
        const botId = await openModal({ kind: 'select', title: '选择 Bot', options: bots.map((b) => ({ value: b.id, label: `${b.name || b.id} (${b.id})` })) });
        if (!botId) return;
        const cfg = structuredClone((await client.getModelConfig()).config);
        const br = cfg.botRoutes?.[botId];
        if (!br?.fallbacks?.length) { setToast('该 Bot 暂无次选回退模型', 'info'); return; }
        const idxStr = await openModal({
          kind: 'select',
          title: '选择要调整的次选模型',
          options: br.fallbacks.map((fb, idx) => {
            const p = cfg.profiles?.find((x) => x.id === fb.profileId);
            return { value: String(idx), label: `${idx + 1}. ${p ? `${p.name} (${p.model})` : fb.profileId}` };
          }),
        });
        if (idxStr === null) return;
        const idx = Number(idxStr);
        const op = await openModal({
          kind: 'select',
          title: '选择操作',
          options: [
            ...(idx > 0 ? [{ value: 'up', label: '上移一位' }] : []),
            ...(idx < br.fallbacks.length - 1 ? [{ value: 'down', label: '下移一位' }] : []),
            { value: 'remove', label: '移除该次选模型' },
          ],
        });
        if (!op) return;
        if (op === 'up' && idx > 0) {
          [br.fallbacks[idx - 1], br.fallbacks[idx]] = [br.fallbacks[idx], br.fallbacks[idx - 1]];
        } else if (op === 'down' && idx < br.fallbacks.length - 1) {
          [br.fallbacks[idx], br.fallbacks[idx + 1]] = [br.fallbacks[idx + 1], br.fallbacks[idx]];
        } else if (op === 'remove') {
          br.fallbacks.splice(idx, 1);
        }
        br.fallbacks.forEach((fb, i) => { fb.order = i; });
        await client.saveModelConfig(cfg);
        await refreshAll(false);
        setToast('已更新 Bot 次选回退顺序', 'ok');
        return;
      }
      if (actionId === 'box-set-mode') {
        const mode = await openModal({
          kind: 'select',
          title: '选择 Box 模式',
          options: [
            { value: 'local', label: 'local（内置 Docker Box）' },
            { value: 'host', label: 'host（部署机直跑）' },
            { value: 'none', label: 'none（纯对话，禁用执行）' },
            { value: 'remote', label: 'remote（远程 boxd）' },
          ],
        });
        if (!mode) return;
        await client.saveBoxConfig({ mode });
        await refreshAll(false);
        return;
      }
      if (actionId === 'box-edit-ws') {
        const cur = (await client.getBoxConfig())?.config || {};
        const wsDir = await openModal({
          kind: 'input',
          title: '宿主工作目录',
          prompt: '输入 hostWorkspaceDir（留空使用默认）：',
          value: cur.hostWorkspaceDir || '',
        });
        if (wsDir === null) return;
        const fullFs = await openModal({
          kind: 'select',
          title: '文件系统权限',
          options: [
            { value: 'false', label: '仅限工作区与允许目录 (推荐)' },
            { value: 'true', label: '完整文件系统 (hostFullFs=true)' },
          ],
        });
        if (fullFs === null) return;
        const guiEnabled = await openModal({
          kind: 'select',
          title: '宿主机 GUI 自动化',
          options: [
            { value: 'true', label: '启用 GUI 自动化 (hostGuiEnabled=true)' },
            { value: 'false', label: '禁用 GUI 自动化 (headless)' },
          ],
        });
        if (guiEnabled === null) return;
        await client.saveBoxConfig({
          hostWorkspaceDir: wsDir.trim(),
          hostFullFs: fullFs === 'true',
          hostGuiEnabled: guiEnabled === 'true',
        });
        await refreshAll(false);
        setToast('已更新宿主工作目录与权限', 'ok');
        return;
      }
      if (actionId === 'box-doctor') {
        state.busy = '运行 Box Doctor…'; repaint();
        state.data.boxDoctor = await client.runBoxDoctor();
        setToast(state.data.boxDoctor.ok ? 'Box Doctor 正常' : 'Box Doctor 发现告警', state.data.boxDoctor.ok ? 'ok' : 'info');
        return;
      }
      if (actionId === 'box-set-image') {
        const img = await openModal({ kind: 'input', title: '上游 Box 镜像', prompt: '输入镜像引用（如 ghcr.io/owner/rokbot-box:latest）：', value: state.data.updates?.box?.configuredImage || '' });
        if (img === null) return;
        await client.saveBoxUpdaterConfig({ upstreamImage: img });
        await refreshAll(true);
        return;
      }
      if (actionId === 'box-update' || actionId === 'ops-apply-box') {
        const ok = await openModal({ kind: 'confirm', title: '一键更新 Box 镜像', message: '保留全部数据卷无感重建，失败自动回滚。确认继续？' });
        if (!ok) return;
        state.busy = '拉取新镜像并重建 Box 容器…'; repaint();
        await client.applyBoxUpdate();
        setToast('Box 镜像更新完成', 'ok');
        await refreshAll(true);
        return;
      }
      if (actionId === 'ops-changelog') {
        const ov = await client.getUpdatesOverview(true);
        state.data.updates = ov;
        const notes = String(ov.host?.releaseNotes || '暂无详细更新日志').split(/\r?\n/).slice(0, 18);
        await openModal({ kind: 'text', title: `Host v${ov.host?.latestVersion || '?'} 更新日志`, width: 78, lines: notes });
        return;
      }
      if (actionId === 'ops-apply-host') {
        const ok = await openModal({ kind: 'confirm', title: '一键升级 Host', message: '下载并原子替换后无感自动重启，确认继续？' });
        if (!ok) return;
        state.busy = '正在升级 Host 并等待无感重启…'; repaint();
        const r = await client.applyHostUpdate();
        await new Promise((res) => setTimeout(res, 2_000));
        await refreshAll(false);
        setToast(`Host 已升级至 v${r.version}`, 'ok');
        return;
      }
      if (actionId === 'ops-logs') {
        const f = logFile(state.ctx.home);
        state.data.logLines = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').slice(-20) : ['(未找到本地 host.log；Docker 部署请用 docker logs)'];
        await openModal({ kind: 'text', title: 'Host 日志', width: 84, lines: state.data.logLines.map(redactSecrets) });
        return;
      }
      if (actionId === 'ops-devices') {
        const devs = (await client.listDevices()).devices || [];
        state.data.devices = devs;
        const lines = devs.slice(0, 12).map((dv) => `• ${dv.deviceName} [${dv.platform}] ${dv.online ? '在线' : '离线'}`);
        await openModal({ kind: 'text', title: `已登录设备 (${devs.length})`, width: 76, lines: lines.length ? lines : ['(无设备)'] });
        return;
      }
      if (actionId === 'media-reload') {
        await refreshAll(false);
        return;
      }
      if (actionId === 'media-set-tts' || actionId === 'media-set-stt' || actionId === 'media-set-img') {
        const mc = (await readMediaConfig().catch(() => null)) || state.data.mediaConfig || {};
        if (actionId === 'media-set-tts') {
          const cur = mc.tts || {};
          const provider = await openModal({ kind: 'input', title: 'TTS 提供商', prompt: '输入 provider (fish / openai / host-native)：', value: cur.provider || 'host-native' });
          if (provider === null) return;
          const baseUrl = await openModal({ kind: 'input', title: 'TTS Base URL / 端点', prompt: '留空使用默认：', value: cur.baseUrl || cur.endpoint || '' });
          if (baseUrl === null) return;
          const model = await openModal({ kind: 'input', title: 'TTS 模型', prompt: '输入模型名称：', value: cur.model || 'tts-1' });
          if (model === null) return;
          const voice = await openModal({ kind: 'input', title: 'TTS 音色 / Voice ID', prompt: '输入音色：', value: cur.voice || 'alloy' });
          if (voice === null) return;
          const apiKey = await openModal({ kind: 'secret', title: 'TTS API Key', prompt: '留空保持原有密钥不变：' });
          if (apiKey === null) return;
          await writeMediaConfig({
            tts: {
              enabled: true,
              provider: provider.trim() || 'host-native',
              baseUrl: baseUrl.trim(),
              model: model.trim() || 'tts-1',
              voice: voice.trim() || 'alloy',
              ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
            },
          });
        } else if (actionId === 'media-set-stt') {
          const cur = mc.stt || {};
          const provider = await openModal({ kind: 'input', title: 'STT 提供商', prompt: '输入 provider (openai / fish / host-native)：', value: cur.provider || 'host-native' });
          if (provider === null) return;
          const baseUrl = await openModal({ kind: 'input', title: 'STT Base URL / 端点', prompt: '留空使用默认：', value: cur.baseUrl || cur.endpoint || '' });
          if (baseUrl === null) return;
          const model = await openModal({ kind: 'input', title: 'STT 模型', prompt: '输入模型名称：', value: cur.model || 'whisper-1' });
          if (model === null) return;
          const language = await openModal({ kind: 'input', title: 'STT 语言', prompt: '输入语言代码 (如 auto / zh / en)：', value: cur.language || 'auto' });
          if (language === null) return;
          const apiKey = await openModal({ kind: 'secret', title: 'STT API Key', prompt: '留空保持原有密钥不变：' });
          if (apiKey === null) return;
          await writeMediaConfig({
            stt: {
              enabled: true,
              provider: provider.trim() || 'host-native',
              baseUrl: baseUrl.trim(),
              model: model.trim() || 'whisper-1',
              language: language.trim() || 'auto',
              ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
            },
          });
        } else {
          const cur = mc.imageGen || {};
          const provider = await openModal({ kind: 'input', title: '图像生成提供商', prompt: '输入 provider (openai / openrouter / demo)：', value: cur.provider || 'openai' });
          if (provider === null) return;
          const baseUrl = await openModal({ kind: 'input', title: '图像生成 Base URL / 端点', prompt: '留空使用默认：', value: cur.baseUrl || cur.endpoint || '' });
          if (baseUrl === null) return;
          const model = await openModal({ kind: 'input', title: '图像生成模型', prompt: '输入模型名称：', value: cur.model || 'gpt-image-1' });
          if (model === null) return;
          const size = await openModal({ kind: 'input', title: '默认分辨率', prompt: '输入尺寸 (如 1024x1024)：', value: cur.size || '1024x1024' });
          if (size === null) return;
          const apiKey = await openModal({ kind: 'secret', title: '图像生成 API Key', prompt: '留空保持原有密钥不变：' });
          if (apiKey === null) return;
          await writeMediaConfig({
            imageGen: {
              enabled: true,
              provider: provider.trim() || 'openai',
              baseUrl: baseUrl.trim(),
              model: model.trim() || 'gpt-image-1',
              size: size.trim() || '1024x1024',
              ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
            },
          });
        }
        await refreshAll(false);
        setToast('媒体配置已保存', 'ok');
        return;
      }
      setToast(`未知操作: ${actionId}`, 'error');
    } catch (err) {
      setToast(err?.message || String(err), 'error');
    } finally {
      state.busy = '';
      repaint();
    }
  };

  return await new Promise((resolve) => {
    const stdin = process.stdin;
    let cleaned = false;
    const cleanup = (exitCode = 0) => {
      if (cleaned) return;
      cleaned = true;
      signalTarget.off('SIGINT', onSigInt);
      signalTarget.off('SIGTERM', onSigTerm);
      stdin.off('data', onData);
      process.stdout.off('resize', repaint);
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
        try {
          stdin.setRawMode(false);
        } catch {
          // ignore if stdin is already closed
        }
      }
      if (typeof stdin.pause === 'function') {
        stdin.pause();
      }
      screen.leave();
      resolve(exitCode);
    };
    const onSigInt = () => cleanup(130);
    const onSigTerm = () => cleanup(143);

    const onData = createTuiKeyHandler({ state, repaint, cleanup, refreshAll, runAction });

    signalTarget.on('SIGINT', onSigInt);
    signalTarget.on('SIGTERM', onSigTerm);
    screen.enter();
    if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
    process.stdout.on('resize', repaint);
    repaint();
    void refreshAll(false);
  });
}
