import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HostAdminClient } from './lib/host-client.mjs';
import {
  dockerComposeDown,
  dockerComposeUp,
  downloadHostBundle,
  findNativeHostEntry,
  isManagedNativeHostEntry,
  logFile,
  probeHealthOnce,
  runNativeHostSubcommand,
  startNativeHost,
  stopNativeHost,
  tailFile,
} from './lib/host-runtime.mjs';
import { renderTerminalQr } from './lib/qr.mjs';
import {
  DEFAULT_BOX_IMAGE,
  DEFAULT_HOST_IMAGE,
  DEFAULT_NATIVE_PORT,
  DEFAULT_TZ,
  discoverLiveOrigin,
  envFilePath,
  renderDockerCompose,
  renderNativeEnv,
  resolveContext,
  writeState,
} from './lib/state.mjs';
import {
  askHidden,
  capture,
  checkPortOpen,
  CliError,
  commandExists,
  err,
  fail,
  fmtBytes,
  isInteractive,
  openBrowser,
  out,
  parseFlags,
  parsePort,
  readStdinTrimmed,
  redactSecrets,
  writePrivateFile,
} from './lib/util.mjs';
import {
  cutoverFromDockerContainer,
  defaultTailcatDir,
  ensureTailcatBinary,
  getExternalTailcatStatus,
  installExternalTailcat,
  probeStunNat,
  probeTailcatLink,
  rotateExternalTailcatIdentity,
  startExternalTailcat,
  stopExternalTailcat,
  tailcatPaths,
  uninstallExternalTailcat,
  updateExternalTailcatConfig,
} from './tailcat/manager.mjs';
import { runTui } from './tui/app.mjs';
import { cmdMcp, MCP_HELP } from './mcp/manager.mjs';

const PKG_JSON_PATH = fileURLToPath(new URL('../package.json', import.meta.url));

export function cliVersion() {
  try {
    return JSON.parse(fs.readFileSync(PKG_JSON_PATH, 'utf8')).version || '0.2.0';
  } catch {
    return '0.2.0';
  }
}

export const MAIN_HELP = `rokbot v${cliVersion()} — RokBot 自部署 CLI、全屏终端 GUI (TUI) 与外部 Tailcat 管理工具

用法：
  rokbot                    在交互式终端中直接打开全屏 GUI (TUI)
  rokbot <命令> [选项]

界面与入口：
  ui | tui | gui            启动全屏终端图形界面（支持 8 大模块与终端二维码）
  web | open                在浏览器打开 Admin 控制台或 WebUI

生命周期：
  init                      初始化 native（免 Docker）/ docker / source 实例
  up                        启动 Host 服务
  down                      停止 Host 服务（保留数据）
  restart                   重启 Host 服务
  status [--json]           查看 Host、Box 与外部 Tailcat 状态
  logs [host|box|tailcat]   查看日志（支持 -f --tail N）
  update [host|box|all]     检查或执行云端 Host / Box 镜像更新（--check / --yes）

配置与管理员：
  admin [status|setup|reset|setup-token]
  config [show|model|route|box|network|voice]
  bot [list|model|fallbacks|box]

外部 Tailcat P2P 管理：
  tailcat status|init|install|start|stop|restart|link|qr|probe|nat|config|rotate|cutover|uninstall|logs

编程工具 MCP 桥接（Antigravity / Claude Code / Codex / Cursor / Windsurf / Gemini CLI / VS Code / OpenCode）：
  mcp status|install|uninstall|print-config|serve

诊断：
  doctor [--json]           检查 Node、Host、Box、Docker、Tailcat 与端口

通用选项：
  --home <目录>             实例目录（默认 ~/rokbot，或 ROKBOT_HOME）
  --url <URL>               指定已运行的 Host 地址（默认自动探测 18990）
  --json                    JSON 输出
  -h, --help                显示帮助
  --version                 显示版本`;

export const TAILCAT_HELP = `用法：rokbot tailcat <子命令> [选项]

子命令：
  status [--json]           查看外部 Tailcat 状态、托管方式、endpoints 与心跳
  install [--binary <路径>] [--target 127.0.0.1:18990] [--port 8000] [--service] [--no-download] [--config-only] [--release-tag <tag>]
                            安装 runner.mjs、配置与 rokbot-tailcat 二进制（缺失时自动从 GitHub Release 下载并校验；--service 生成 launchd/systemd 自启）
  start                     启动外部 Tailcat 节点
  stop [--disable]          停止外部 Tailcat 节点
  restart                   重启外部 Tailcat 节点
  link                      打印当前 tailcat:// 链接
  qr                        在终端渲染 Unicode 二维码与链接
  probe                     通过临时 forward 客户端端到端探测 /health
  nat                       多 STUN 服务器单 Socket 检测 EIM vs Symmetric NAT
  config [--relay H:P] [--derp-map URL] [--target H:P] [--port N]
  rotate                    轮换外部 Tailcat 身份与链接
  cutover [--container C]   从 Docker 容器迁移身份到宿主机外部节点（无损保链）
  uninstall [--purge]       卸载 OS 自启服务（默认保留身份密钥）
  logs [-f] [--tail N]      查看脱敏日志`;

export const INIT_HELP = `用法：rokbot init [选项]

初始化 native（免 Docker）/ docker / source 运行实例（不加 --start 时仅生成配置）。

选项：
  --mode <native|docker|source>   部署模式（默认 native）
  --home <目录>                   实例目录（默认 ~/rokbot，或 ROKBOT_HOME）
  --listen <地址>                 Host 监听地址（native 默认 127.0.0.1，docker 默认 0.0.0.0）
  --port <端口>                   Host 监听端口（默认 ${DEFAULT_NATIVE_PORT}）
  --box-mode <模式>               Box 模式（native 默认 host，docker 默认 local）
  --public-url <URL>              对外访问地址
  --tz <时区>                     时区（默认 ${DEFAULT_TZ}）
  --download-host                 native 模式下自动下载 Host 独立包
  --host-image <镜像>             docker 模式 Host 镜像
  --box-image <镜像>              docker 模式 Box 镜像
  --no-docker-sock                docker 模式不挂载 docker.sock
  --tailcat-public <目录>         挂载外部 Tailcat public 目录
  --start                         初始化完成后立即启动服务
  --dry-run                       仅打印计划配置，不写入磁盘
  -y, --yes                       跳过交互确认
  -h, --help                      显示帮助`;

const SUBCOMMAND_HELP = {
  init: INIT_HELP,
  tailcat: TAILCAT_HELP,
  mcp: MCP_HELP,
  up: `用法：rokbot up [--open] [--home <目录>] [--url <URL>] [-h|--help]\n\n启动 Host 服务。`,
  down: `用法：rokbot down [--remove] [--home <目录>] [--url <URL>] [-h|--help]\n\n停止 Host 服务（保留数据；docker 模式可用 --remove 移除容器）。`,
  restart: `用法：rokbot restart [--home <目录>] [--url <URL>] [-h|--help]\n\n重启 Host 服务。`,
  status: `用法：rokbot status [--json] [--qr] [--home <目录>] [--url <URL>] [-h|--help]\n\n查看 Host、Box 与外部 Tailcat 状态。`,
  logs: `用法：rokbot logs [host|box|tailcat] [-f|--follow] [--tail N] [--home <目录>] [-h|--help]\n\n查看日志输出。`,
  update: `用法：rokbot update [host|box|all] [--check] [--yes] [--json] [--home <目录>] [--url <URL>] [-h|--help]\n\n检查或执行云端 Host / Box 更新。`,
  doctor: `用法：rokbot doctor [--json] [--home <目录>] [--url <URL>] [-h|--help]\n\n检查 Node、Host、Box、Docker、Tailcat 与端口状态。`,
  config: `用法：rokbot config [show|model|route|box|network|voice] [--mode <模式>] [--json] [--home <目录>] [--url <URL>] [-h|--help]\n\n查看或修改 Host 配置。`,
  bot: `用法：rokbot bot [list|model|fallbacks|box] [botId] [--primary <id>] [--fallbacks id1,id2] [--box <boxId>] [--json] [-h|--help]\n\n查看或调整 Bot 模型与 Box 绑定。`,
  ui: `用法：rokbot ui|tui|gui [--home <目录>] [--url <URL>] [-h|--help]\n\n启动全屏终端图形界面 (TUI)。`,
  tui: `用法：rokbot ui|tui|gui [--home <目录>] [--url <URL>] [-h|--help]\n\n启动全屏终端图形界面 (TUI)。`,
  gui: `用法：rokbot ui|tui|gui [--home <目录>] [--url <URL>] [-h|--help]\n\n启动全屏终端图形界面 (TUI)。`,
  web: `用法：rokbot web|open [--home <目录>] [--url <URL>] [-h|--help]\n\n在浏览器打开 Admin 控制台。`,
  open: `用法：rokbot web|open [--home <目录>] [--url <URL>] [-h|--help]\n\n在浏览器打开 Admin 控制台。`,
};

function hasHelpFlag(argv = []) {
  for (const token of argv) {
    if (token === '--') break;
    if (token === '-h' || token === '--help') return true;
  }
  return false;
}

export function stripCliContextFlags(argv = []) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (token === '--home' || token === '--url') {
      i += 1;
      continue;
    }
    if (token.startsWith('--home=') || token.startsWith('--url=')) {
      continue;
    }
    out.push(token);
  }
  return out;
}

async function makeClient(values) {
  const ctx = resolveContext({ homeFlag: values.home, urlFlag: values.url });
  if (!values.url && !ctx.state?.url) {
    const live = await discoverLiveOrigin(ctx.origin);
    if (live) ctx.origin = live.origin;
  }
  const client = new HostAdminClient({
    origin: ctx.origin,
    home: ctx.home,
    passwordProvider: async () => (isInteractive() ? await askHidden(`输入 ${ctx.origin} admin 密码`) : ''),
  });
  return { ctx, client };
}

async function cmdInit(argv) {
  if (hasHelpFlag(argv)) {
    out(INIT_HELP);
    return 0;
  }
  const { values } = parseFlags(argv, {
    mode: { type: 'string' },
    'box-mode': { type: 'string' },
    listen: { type: 'string' },
    port: { type: 'string' },
    'public-url': { type: 'string' },
    tz: { type: 'string' },
    'download-host': { type: 'boolean' },
    'host-image': { type: 'string' },
    'box-image': { type: 'string' },
    'no-docker-sock': { type: 'boolean' },
    'tailcat-public': { type: 'string' },
    start: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    yes: { type: 'boolean' },
  });
  const ctx = resolveContext({ homeFlag: values.home, urlFlag: values.url });
  const mode = (values.mode || 'native').toLowerCase();
  if (!['native', 'docker', 'source'].includes(mode)) fail(`不支持的 --mode: ${mode}`, 2);
  const port = parsePort(values.port, '--port') || DEFAULT_NATIVE_PORT;
  const listen = values.listen || (mode === 'docker' ? '0.0.0.0' : '127.0.0.1');
  const boxMode = values['box-mode'] || (mode === 'docker' ? 'local' : 'host');
  const tz = values.tz || DEFAULT_TZ;
  const publicUrl = values['public-url'] || `http://${listen === '0.0.0.0' ? '127.0.0.1' : listen}:${port}`;

  if (values['dry-run']) {
    out(
      JSON.stringify(
        {
          dryRun: true,
          home: ctx.home,
          mode,
          port,
          listen,
          publicUrl,
          boxMode,
          tz,
          downloadHost: Boolean(values['download-host']),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (mode === 'native') {
    const envContent = renderNativeEnv({
      listen,
      port,
      publicUrl,
      boxMode,
      tz,
      tailcatExternalDir: values['tailcat-public'] || '',
    });
    writePrivateFile(envFilePath(ctx.home), envContent);
    const foundHost = findNativeHostEntry(ctx.home, ctx.state);
    let hostEntry = foundHost?.entry || null;
    let hostEntrySource = foundHost?.source || null;
    if (values['download-host'] || !hostEntry) {
      if (values['download-host']) {
        const dl = await downloadHostBundle(ctx.home, { onProgress: (m) => out(`[init] ${m}`) });
        hostEntry = dl.entry;
        hostEntrySource = 'instance';
        out(`[init] 已下载 Host v${dl.version} (${fmtBytes(dl.size)})`);
      }
    }
    const persistHostEntry =
      hostEntry && !isManagedNativeHostEntry(ctx.home, { entry: hostEntry, source: hostEntrySource })
        ? hostEntry
        : null;
    const nextState = {
      mode: 'native',
      port,
      listen,
      publicUrl,
      boxMode,
      ...(persistHostEntry ? { hostEntry: persistHostEntry } : {}),
    };
    writeState(ctx.home, nextState);
    out(`[init] 已初始化 native 实例：${ctx.home}`);
    if (values.start) {
      const r = await startNativeHost(ctx.home, nextState, { onProgress: (m) => out(`[init] ${m}`) });
      out(`[up] Host 运行中：${r.origin}/admin/ (PID ${r.pid})`);
    }
    return 0;
  }

  if (mode === 'docker') {
    const compose = renderDockerCompose({
      port,
      publicUrl,
      tz,
      hostImage: values['host-image'] || DEFAULT_HOST_IMAGE,
      boxImage: values['box-image'] || DEFAULT_BOX_IMAGE,
      withDockerSock: !values['no-docker-sock'],
      tailcatPublicDir: values['tailcat-public'] || '',
    });
    writePrivateFile(path.join(ctx.home, 'docker-compose.yml'), compose);
    if (!fs.existsSync(envFilePath(ctx.home))) {
      writePrivateFile(envFilePath(ctx.home), `BOXD_TOKEN=${crypto.randomBytes(24).toString('hex')}\n`);
    }
    writeState(ctx.home, { mode: 'docker', port, publicUrl });
    out(`[init] 已生成 Docker Compose 配置：${path.join(ctx.home, 'docker-compose.yml')}`);
    if (values.start) {
      const res = dockerComposeUp(ctx.home);
      if (res.status !== 0) fail(res.stderr || res.stdout || 'docker compose up 失败');
      out(`[up] Docker 服务已启动：${publicUrl}/admin/`);
    }
    return 0;
  }

  out(`[init] source 模式请执行：pnpm install && pnpm --filter @rokbot/host build && rokbot up --home ${ctx.home}`);
  writeState(ctx.home, { mode: 'source', port, publicUrl, boxMode });
  return 0;
}

async function cmdStatus(argv) {
  const { values } = parseFlags(argv, { json: { type: 'boolean' }, qr: { type: 'boolean' } });
  const { ctx, client } = await makeClient(values);
  const health = await client.health();
  const status = health?.ok ? await client.status().catch(() => null) : null;
  const tailcat = getExternalTailcatStatus();
  const report = {
    ok: Boolean(health?.ok),
    origin: ctx.origin,
    home: ctx.home,
    mode: ctx.mode,
    health,
    hostVersion: status?.hostVersion || health?.fullVersion || health?.version || null,
    initialized: status?.initialized ?? health?.initialized ?? null,
    tailcat: {
      installed: tailcat.installed,
      state: tailcat.state,
      serviceMode: tailcat.serviceMode,
      target: tailcat.target,
      hasLink: tailcat.hasLink,
      endpointsCount: tailcat.endpoints.length,
    },
  };
  if (values.json) {
    out(JSON.stringify(report, null, 2));
    return 0;
  }
  out(
    `RokBot Host: ${report.ok ? `ONLINE (v${report.hostVersion || '?'})` : 'OFFLINE'}  [${ctx.origin}]`,
    `初始化状态:  ${report.initialized === true ? '已完成' : report.initialized === false ? '待初始化' : '未知'}`,
    `外部 Tailcat: ${tailcat.state} (${tailcat.serviceMode}, target=${tailcat.target})`,
    `管理控制台:  ${ctx.origin}/admin/`,
  );
  if (values.qr) {
    out('', renderTerminalQr(`${ctx.origin}/admin/`));
  }
  return 0;
}

async function cmdTailcat(argv) {
  const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'status';
  const rest = argv[0] && !argv[0].startsWith('-') ? argv.slice(1) : argv;
  if (sub === 'help' || rest.includes('-h') || rest.includes('--help')) {
    out(TAILCAT_HELP);
    return 0;
  }
  const { values } = parseFlags(rest, {
    dir: { type: 'string' },
    binary: { type: 'string' },
    target: { type: 'string' },
    port: { type: 'string' },
    relay: { type: 'string' },
    'derp-map': { type: 'string' },
    'no-download': { type: 'boolean' },
    'config-only': { type: 'boolean' },
    'release-tag': { type: 'string' },
    service: { type: 'boolean' },
    disable: { type: 'boolean' },
    purge: { type: 'boolean' },
    container: { type: 'string' },
    follow: { type: 'boolean' },
    tail: { type: 'string' },
    json: { type: 'boolean' },
  });
  const dir = values.dir ? path.resolve(values.dir) : defaultTailcatDir();

  if (sub === 'status') {
    const st = getExternalTailcatStatus(dir);
    if (values.json) {
      out(JSON.stringify(st, null, 2));
    } else {
      out(
        `外部 Tailcat: ${st.state} (${st.serviceMode})`,
        `目录:        ${st.dir}`,
        `Public 目录: ${st.publicDir}`,
        `二进制:      ${st.binaryPath || '(未找到)'}`,
        `转发目标:    ${st.target} (虚拟端口 ${st.virtualPort})`,
        `心跳时间:    ${st.updatedAt || '-'} (${st.fresh ? 'fresh' : 'stale'})`,
        ...(st.endpoints.length ? [`Endpoints:   ${st.endpoints.slice(0, 6).join(', ')}`] : []),
        ...(st.error ? [`错误:        ${st.error}`] : []),
        ...(!st.binaryAvailable
          ? [
              '提示:        未检测到 rokbot-tailcat 二进制，请运行 `rokbot tailcat install` 自动下载，或通过 `--binary <路径>` 指定。',
            ]
          : []),
      );
    }
    return 0;
  }
  if (sub === 'init' || sub === 'install') {
    const shouldDownload = !values['no-download'] && !values['config-only'] && !values.binary;
    const ensured = await ensureTailcatBinary({
      dir,
      binaryPath: values.binary,
      download: shouldDownload,
      releaseTag: values['release-tag'],
      onProgress: values.json ? undefined : (m) => out(`[tailcat] ${m}`),
    });
    const res = {
      ...installExternalTailcat({
        dir,
        binaryPath: ensured.binaryPath || values.binary,
        target: values.target,
        port: values.port ? Number(values.port) : undefined,
        relay: values.relay,
        derpMapURL: values['derp-map'],
        installService: Boolean(values.service),
      }),
      downloaded: ensured.downloaded,
      downloadError: ensured.downloadError,
    };
    if (values.json) {
      out(JSON.stringify(res, null, 2));
      return res.ok || values['config-only'] ? 0 : 1;
    }
    if (!res.ok) {
      err(`[tailcat] ${res.warning}`);
      if (res.downloadError) err(`[tailcat] 自动下载未成功：${res.downloadError}`);
      if (res.serviceSkippedReason === 'missing-binary') {
        err('[tailcat] 已跳过注册 launchd/systemd 自启服务（避免引用不存在的二进制路径）。');
      }
      for (const step of res.nextSteps || []) {
        err(`  - ${step}`);
      }
      return values['config-only'] ? 0 : 1;
    }
    out(
      `[tailcat] 已安装到 ${res.dir}${res.serviceInstalled ? ` (service=${res.serviceInstalled})` : ''}`,
      `[tailcat] 二进制: ${res.binaryPath}${res.downloaded ? ' (已自动下载并校验)' : ''}`,
      `[tailcat] Docker 挂载只读目录：${res.publicDir}:/tailcat-public:ro`,
    );
    return 0;
  }
  if (sub === 'start') {
    const st = await startExternalTailcat({ dir, binaryPath: values.binary });
    out(values.json ? JSON.stringify(st, null, 2) : `[tailcat] 状态: ${st.state} (pid=${st.pid || '-'})`);
    return 0;
  }
  if (sub === 'stop') {
    const st = await stopExternalTailcat({ dir, disable: Boolean(values.disable) });
    out(values.json ? JSON.stringify(st, null, 2) : `[tailcat] 已停止 (${st.state})`);
    return 0;
  }
  if (sub === 'restart') {
    await stopExternalTailcat({ dir });
    const st = await startExternalTailcat({ dir, binaryPath: values.binary });
    out(values.json ? JSON.stringify(st, null, 2) : `[tailcat] 已重启 (${st.state})`);
    return 0;
  }
  if (sub === 'link') {
    const st = getExternalTailcatStatus(dir);
    if (!st.link) fail('外部 Tailcat 尚未生成链接（请先启动并等待 ready）');
    out(st.link);
    return 0;
  }
  if (sub === 'qr') {
    const st = getExternalTailcatStatus(dir);
    if (!st.link) fail('外部 Tailcat 尚未生成链接');
    out(renderTerminalQr(st.link, { margin: 1 }), '', st.link);
    return 0;
  }
  if (sub === 'probe') {
    const st = getExternalTailcatStatus(dir);
    const bin = values.binary || st.binaryPath;
    if (!bin || !st.link) fail('probe 需要可用的 rokbot-tailcat 二进制和有效 link');
    const r = await probeTailcatLink({ binaryPath: bin, link: st.link });
    out(values.json ? JSON.stringify(r, null, 2) : `[tailcat] Probe OK: path=${r.path} latency=${r.latencyMs}ms version=${r.hostVersion || '-'}`);
    return 0;
  }
  if (sub === 'nat') {
    const r = await probeStunNat();
    if (values.json) out(JSON.stringify(r, null, 2));
    else {
      out(`NAT 类型: ${r.natType}`, `P2P 打洞友好: ${r.holePunchFriendly ? 'YES' : 'NO'}`);
      for (const item of r.results) out(`  - ${item.server} -> ${item.mapped || 'timeout'}`);
    }
    return 0;
  }
  if (sub === 'config') {
    const cfg = await updateExternalTailcatConfig({
      dir,
      relay: values.relay,
      derpMapURL: values['derp-map'],
      target: values.target,
      port: values.port ? Number(values.port) : undefined,
    });
    out(values.json ? JSON.stringify(cfg, null, 2) : `[tailcat] 配置已更新 (target=${cfg.target}, relay=${cfg.relay || 'default'})`);
    return 0;
  }
  if (sub === 'rotate') {
    const st = await rotateExternalTailcatIdentity({ dir });
    out(values.json ? JSON.stringify(st, null, 2) : `[tailcat] 已轮换身份并重启 (${st.state})`);
    return 0;
  }
  if (sub === 'cutover') {
    const { client } = await makeClient(values);
    await client.ensureAuthenticated().catch(() => null);
    const st = await cutoverFromDockerContainer({
      container: values.container || 'rokbot-host-native',
      dir,
      hostClient: client,
      binaryPath: values.binary,
    });
    out(values.json ? JSON.stringify(st, null, 2) : `[tailcat] 已无损切换至宿主机外部节点 (${st.state})`);
    return 0;
  }
  if (sub === 'uninstall') {
    const r = uninstallExternalTailcat({ dir, keepIdentity: !values.purge });
    out(values.json ? JSON.stringify(r, null, 2) : `[tailcat] 已卸载服务 (keepIdentity=${r.keepIdentity})`);
    return 0;
  }
  if (sub === 'logs') {
    const p = tailcatPaths(dir);
    await tailFile(p.logFile, { tail: values.tail || 100, follow: Boolean(values.follow) });
    return 0;
  }
  fail(`未知 tailcat 子命令: ${sub}（运行 rokbot tailcat --help 查看帮助）`, 2);
}

async function cmdUpdate(argv) {
  const target = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'all';
  const rest = argv[0] && !argv[0].startsWith('-') ? argv.slice(1) : argv;
  const { values } = parseFlags(rest, { check: { type: 'boolean' }, yes: { type: 'boolean' }, json: { type: 'boolean' } });
  const { client } = await makeClient(values);
  await client.ensureAuthenticated();
  const ov = await client.getUpdatesOverview(true);
  if (values.check || !values.yes) {
    if (values.json) out(JSON.stringify(ov, null, 2));
    else {
      out(
        `Host: v${ov.host?.currentVersion || '?'} → v${ov.host?.latestVersion || '?'} ${ov.host?.updateAvailable ? '[可升级]' : '[已最新]'}`,
        `Box:  ${ov.box?.currentImage || '-'} ${ov.box?.updateAvailable ? `[可更新: ${ov.box.updateReason}]` : '[已最新]'}`,
      );
      if (ov.host?.updateAvailable && ov.host?.releaseNotes) out('', ov.host.releaseNotes);
    }
    return 0;
  }
  const results = {};
  if ((target === 'host' || target === 'all') && ov.host?.updateAvailable) {
    results.host = await client.applyHostUpdate();
  }
  if ((target === 'box' || target === 'all') && ov.box?.updateAvailable && ov.box?.canAutoApply) {
    results.box = await client.applyBoxUpdate();
  }
  out(values.json ? JSON.stringify(results, null, 2) : `[update] 完成：${Object.keys(results).join(', ') || '无可用更新'}`);
  return 0;
}

async function cmdDoctor(argv) {
  const { values } = parseFlags(argv, { json: { type: 'boolean' } });
  const { ctx, client } = await makeClient(values);
  const nodeMajor = Number(process.versions.node.split('.')[0] || 0);
  const health = await client.health();
  const tc = getExternalTailcatStatus();
  const entry = findNativeHostEntry(ctx.home, ctx.state);
  const dockerOk = commandExists('docker');
  const u = new URL(ctx.origin);
  const portOpen = await checkPortOpen(u.hostname, Number(u.port || (u.protocol === 'https:' ? 443 : 80)));

  const checks = {
    node: { ok: nodeMajor >= 20, version: process.version, required: '>=20' },
    host: { ok: Boolean(health?.ok), origin: ctx.origin, version: health?.fullVersion || health?.version || null, portOpen },
    nativeBundle: { ok: Boolean(entry), entry: entry?.entry || null },
    docker: { ok: dockerOk, available: dockerOk },
    tailcat: { ok: tc.state === 'ready' || tc.binaryAvailable, state: tc.state, serviceMode: tc.serviceMode, binaryPath: tc.binaryPath },
  };
  const overallOk = checks.node.ok && (checks.host.ok || checks.nativeBundle.ok || checks.docker.ok);
  if (values.json) {
    out(JSON.stringify({ ok: overallOk, home: ctx.home, checks }, null, 2));
  } else {
    out(
      `[doctor] Node.js:       ${checks.node.ok ? 'OK' : 'FAIL'} (${process.version})`,
      `[doctor] Host 服务:     ${checks.host.ok ? `OK v${checks.host.version}` : 'OFFLINE'} (${ctx.origin})`,
      `[doctor] Native 独立包: ${checks.nativeBundle.ok ? `OK (${checks.nativeBundle.entry})` : '未安装'}`,
      `[doctor] Docker CLI:    ${checks.docker.ok ? 'OK' : '未安装'}`,
      `[doctor] 外部 Tailcat:  ${checks.tailcat.state} (${checks.tailcat.serviceMode}, bin=${checks.tailcat.binaryPath || 'none'})`,
    );
  }
  return overallOk ? 0 : 1;
}

async function cmdConfig(argv) {
  const { values } = parseFlags(argv, { json: { type: 'boolean' }, mode: { type: 'string' }, doctor: { type: 'boolean' } });
  const cleanArgv = stripCliContextFlags(argv);
  const sub = cleanArgv[0] && !cleanArgv[0].startsWith('-') ? cleanArgv[0] : 'show';
  const rest = cleanArgv[0] && !cleanArgv[0].startsWith('-') ? cleanArgv.slice(1) : cleanArgv;
  const { ctx, client } = await makeClient(values);

  if (sub === 'show') {
    await client.ensureAuthenticated();
    const [model, box, net] = await Promise.all([
      client.getModelConfig(),
      client.getBoxConfig(),
      client.getNetwork().catch(() => null),
    ]);
    const payload = {
      origin: ctx.origin,
      defaultRoute: model.config?.defaultRoute,
      providersCount: model.config?.providers?.length || 0,
      boxMode: box.mode || box.config?.mode,
      tailcat: net,
    };
    out(JSON.stringify(payload, null, 2));
    return 0;
  }
  if (sub === 'box' && values.mode) {
    await client.ensureAuthenticated();
    const res = await client.saveBoxConfig({ mode: values.mode });
    out(values.json ? JSON.stringify(res, null, 2) : `[config] Box 模式已切换为 ${values.mode}`);
    return 0;
  }
  // Delegate offline native subcommands when applicable
  const needsStdin = !process.stdin.isTTY && rest.some((arg) => /stdin/i.test(arg));
  const res = runNativeHostSubcommand(ctx.home, ctx.state || {}, ['config', sub, ...rest], {
    input: needsStdin ? readStdinTrimmed() : undefined,
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return res.status;
}

async function cmdBot(argv) {
  const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'list';
  const rest = argv[0] && !argv[0].startsWith('-') ? argv.slice(1) : argv;
  const { values, positionals } = parseFlags(rest, {
    json: { type: 'boolean' },
    primary: { type: 'string' },
    fallbacks: { type: 'string' },
    box: { type: 'string' },
  });
  const { client } = await makeClient(values);
  await client.ensureAuthenticated();

  if (sub === 'list') {
    const [ag, mc] = await Promise.all([client.listAgents(), client.getModelConfig()]);
    const routes = mc.config?.botRoutes || {};
    const items = (ag.agents || []).filter((a) => !a.isGroup).map((a) => ({
      id: a.id,
      name: a.name,
      primary: routes[a.id]?.profileId || '(default)',
      fallbacks: routes[a.id]?.fallbacks || [],
    }));
    if (values.json) out(JSON.stringify({ ok: true, bots: items }, null, 2));
    else for (const b of items) out(`• ${b.name} (${b.id})  主=${b.primary}  次选=${b.fallbacks.length}`);
    return 0;
  }
  if (sub === 'fallbacks' || sub === 'model') {
    const botId = positionals[0];
    if (!botId) fail('请指定 Bot ID：rokbot bot fallbacks <botId> --fallbacks id1,id2', 2);
    const mc = await client.getModelConfig();
    const cfg = structuredClone(mc.config);
    cfg.botRoutes = cfg.botRoutes || {};
    const cur = cfg.botRoutes[botId] || { profileId: cfg.defaultRoute?.profileId, effort: 'default', fallbacks: [] };
    if (values.primary) cur.profileId = values.primary;
    if (values.fallbacks !== undefined) {
      cur.fallbacks = values.fallbacks
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 12)
        .map((profileId, order) => ({ profileId, effort: 'default', order }));
    }
    cfg.botRoutes[botId] = cur;
    await client.saveModelConfig(cfg);
    out(values.json ? JSON.stringify({ ok: true, botId, route: cur }, null, 2) : `[bot] 已更新 ${botId}: 主=${cur.profileId} 次选=${cur.fallbacks.length}`);
    return 0;
  }
  if (sub === 'box') {
    const botId = positionals[0];
    if (!botId || !values.box) fail('用法：rokbot bot box <botId> --box <boxId|default|host|none>', 2);
    const r = await client.setBotBoxBinding(botId, values.box);
    out(JSON.stringify(r, null, 2));
    return 0;
  }
  fail(`未知 bot 子命令：${sub}`, 2);
}

export async function main(argv = process.argv.slice(2)) {
  const first = argv[0];
  const rest = argv.slice(1);
  try {
    if (!first) {
      if (isInteractive()) return await runTui();
      out(MAIN_HELP);
      return 0;
    }
    if (first === '--version' || first === 'version') {
      out(cliVersion());
      return 0;
    }
    if (first === '-h' || first === '--help' || first === 'help') {
      const target = rest[0];
      out((target && Object.hasOwn(SUBCOMMAND_HELP, target) ? SUBCOMMAND_HELP[target] : null) || MAIN_HELP);
      return 0;
    }
    if (first !== 'tailcat' && first !== 'mcp' && first !== 'admin' && Object.hasOwn(SUBCOMMAND_HELP, first) && hasHelpFlag(rest)) {
      out(SUBCOMMAND_HELP[first]);
      return 0;
    }
    if (first === 'ui' || first === 'tui' || first === 'gui') {
      const { values } = parseFlags(rest);
      return await runTui({ homeFlag: values.home, urlFlag: values.url });
    }
    if (first === 'web' || first === 'open') {
      const { values } = parseFlags(rest);
      const { ctx } = await makeClient(values);
      openBrowser(`${ctx.origin}/admin/`);
      out(`${ctx.origin}/admin/`);
      return 0;
    }
    if (first === 'init') return await cmdInit(rest);
    if (first === 'status') return await cmdStatus(rest);
    if (first === 'tailcat') return await cmdTailcat(rest);
    if (first === 'mcp') {
      return await cmdMcp(rest, {
        parseFlags,
        out,
        err,
        fail,
        resolveOrigin: async (vals) => {
          const ctx = resolveContext({ homeFlag: vals.home, urlFlag: vals.url });
          if (!vals.url && !ctx.state?.url) {
            const live = await discoverLiveOrigin(ctx.origin);
            if (live) ctx.origin = live.origin;
          }
          return ctx.origin;
        },
      });
    }
    if (first === 'update') return await cmdUpdate(rest);
    if (first === 'doctor') return await cmdDoctor(rest);
    if (first === 'config') return await cmdConfig(rest);
    if (first === 'bot') return await cmdBot(rest);
    if (first === 'up') {
      const { values } = parseFlags(rest, { open: { type: 'boolean' } });
      const ctx = resolveContext({ homeFlag: values.home, urlFlag: values.url });
      if (ctx.mode === 'docker') {
        const res = dockerComposeUp(ctx.home);
        if (res.status !== 0) fail(res.stderr || res.stdout || 'docker compose up 失败');
        out(`[up] Docker 服务已启动：${ctx.origin}/admin/`);
      } else {
        const r = await startNativeHost(ctx.home, ctx.state || {}, { onProgress: (m) => out(`[up] ${m}`) });
        if (r.alreadyRunning && !r.pid) {
          out(`[up] Host 已在运行：${r.origin}/admin/（未找到有效 host.pid，可能由自更新或外部方式启动）`);
        } else {
          out(`[up] Host 已运行：${r.origin}/admin/ (PID ${r.pid})`);
        }
        if (values.open) openBrowser(`${r.origin}/admin/`);
      }
      return 0;
    }
    if (first === 'down') {
      const { values } = parseFlags(rest, { remove: { type: 'boolean' } });
      const ctx = resolveContext({ homeFlag: values.home, urlFlag: values.url });
      if (ctx.mode === 'docker') {
        const res = dockerComposeDown(ctx.home, { remove: Boolean(values.remove) });
        if (res.status !== 0) fail(res.stderr || res.stdout || 'docker compose down 失败');
        out('[down] Docker 服务已停止');
      } else {
        const r = await stopNativeHost(ctx.home);
        out(r.stopped ? `[down] Host 已停止 (PID ${r.pid})` : '[down] Host 未在运行');
      }
      return 0;
    }
    if (first === 'restart') {
      const { values } = parseFlags(rest);
      const ctx = resolveContext({ homeFlag: values.home, urlFlag: values.url });
      if (ctx.mode === 'docker') {
        const downRes = dockerComposeDown(ctx.home);
        if (downRes.status !== 0) fail(downRes.stderr || downRes.stdout || 'docker compose stop 失败');
        const upRes = dockerComposeUp(ctx.home);
        if (upRes.status !== 0) fail(upRes.stderr || upRes.stdout || 'docker compose up 失败');
        out(`[restart] Docker 服务已重启：${ctx.origin}/admin/`);
      } else {
        const prevHealth = await probeHealthOnce(ctx.origin, { timeoutMs: 800 });
        const prevBootId = prevHealth?.bootId || null;
        await stopNativeHost(ctx.home);
        const stillAlive = await probeHealthOnce(ctx.origin, { timeoutMs: 800 });
        if (stillAlive && (!prevBootId || !stillAlive.bootId || stillAlive.bootId === prevBootId)) {
          fail(
            `旧 Host 进程仍在监听 ${ctx.origin}（host.pid 已过期或缺失），未执行重启。请先手动停止现有 Host 进程后再运行 \`rokbot up\`。`,
          );
        }
        const r = await startNativeHost(ctx.home, ctx.state || {}, { onProgress: (m) => out(`[restart] ${m}`) });
        if (r.alreadyRunning || (prevBootId && r.health?.bootId && r.health.bootId === prevBootId)) {
          fail(
            `未能完成重启：${ctx.origin} 上的原 Host 实例仍在运行（bootId 未变化），请先手动停止现有 Host 进程后再运行 \`rokbot up\`。`,
          );
        }
        out(`[restart] Host 已重启：${r.origin}/admin/ (PID ${r.pid})`);
      }
      return 0;
    }
    if (first === 'logs') {
      const target = rest[0] && !rest[0].startsWith('-') ? rest[0] : 'host';
      const args = rest[0] && !rest[0].startsWith('-') ? rest.slice(1) : rest;
      const { values } = parseFlags(args, { follow: { type: 'boolean' }, tail: { type: 'string' } });
      if (target === 'tailcat') {
        await tailFile(tailcatPaths().logFile, { tail: values.tail || 100, follow: Boolean(values.follow) });
      } else {
        const ctx = resolveContext({ homeFlag: values.home, urlFlag: values.url });
        await tailFile(logFile(ctx.home), { tail: values.tail || 100, follow: Boolean(values.follow) });
      }
      return 0;
    }
    if (first === 'admin') {
      const { values } = parseFlags(rest);
      const ctx = resolveContext({ homeFlag: values.home, urlFlag: values.url });
      const forwarded = stripCliContextFlags(rest);
      const res = runNativeHostSubcommand(ctx.home, ctx.state || {}, ['admin', ...forwarded]);
      if (res.stdout) process.stdout.write(redactSecrets(res.stdout));
      if (res.stderr) process.stderr.write(redactSecrets(res.stderr));
      return res.status;
    }
    fail(`未知命令：${first}（运行 rokbot --help 查看帮助）`, 2);
  } catch (error) {
    if (error instanceof CliError) {
      err(`错误：${error.message}`);
      return error.exitCode;
    }
    err(`错误：${error?.message || error}`);
    return 1;
  }
}
