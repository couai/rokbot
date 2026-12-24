import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture, commandExists, ensurePrivateDir, fail, safeJsonParse, writePrivateFile } from '../lib/util.mjs';
import { probeTailcatLink } from './probe.mjs';
import { probeStunNat } from './stun.mjs';

export const DEFAULT_TAILCAT_LABEL = 'dev.rokbot.tailcat';
export const DEFAULT_TAILCAT_TARGET = '127.0.0.1:18990';
export const DEFAULT_TAILCAT_PORT = 8000;
const STALE_MS = 90_000;
const RUNNER_SRC = fileURLToPath(new URL('./runner.mjs', import.meta.url));

export function defaultTailcatDir(env = process.env) {
  return env.TAILCAT_DIR?.trim()
    ? path.resolve(env.TAILCAT_DIR.trim())
    : path.join(os.homedir(), 'rokbot-tailcat');
}

export function normalizeTailcatLink(rawInput) {
  const input = String(rawInput ?? '').trim();
  if (/^tc[A-Za-z0-9_-]{30,16384}$/.test(input)) {
    return `tailcat://connect/${input}?port=${DEFAULT_TAILCAT_PORT}`;
  }
  const u = new URL(input);
  if (
    u.protocol !== 'tailcat:' ||
    u.hostname !== 'connect' ||
    u.username ||
    u.password ||
    u.hash ||
    !/^\/tc[A-Za-z0-9_-]{30,16384}$/.test(u.pathname)
  ) {
    fail('无效的 tailcat:// 链接格式', 2);
  }
  const port = u.searchParams.get('port');
  if (!port || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    fail('无效的 tailcat:// 链接端口', 2);
  }
  return u.href;
}

export function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return false;
    fs.accessSync(filePath, process.platform === 'win32' ? fs.constants.R_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function locateTailcatBinary(explicitPath, tailcatDir = defaultTailcatDir()) {
  const binName = process.platform === 'win32' ? 'rokbot-tailcat.exe' : 'rokbot-tailcat';
  if (explicitPath) {
    return isExecutableFile(explicitPath) ? path.resolve(explicitPath) : null;
  }
  const candidates = [
    process.env.ROKBOT_TAILCAT_BIN?.trim(),
    process.env.ROKBOT_TAILCAT_BINARY?.trim(),
    path.join(tailcatDir, 'bin', binName),
    '/Applications/RokBot.app/Contents/Resources/rokbot-tailcat',
    path.resolve(process.cwd(), 'host', 'bin', binName),
    path.resolve(process.cwd(), 'desktop', 'build', 'tailcat-win', 'rokbot-tailcat.exe'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (isExecutableFile(c)) return path.resolve(c);
  }
  const which = capture(process.platform === 'win32' ? 'where' : 'which', [binName], { timeout: 3_000 });
  if (which.status === 0) {
    const found = which.stdout.split(/\r?\n/)[0]?.trim();
    if (found && isExecutableFile(found)) return found;
  }
  return null;
}

export function tailcatPaths(dir = defaultTailcatDir()) {
  const root = path.resolve(dir);
  const stateDir = path.join(root, 'state');
  const publicDir = path.join(root, 'public');
  const logsDir = path.join(root, 'logs');
  const binDir = path.join(root, 'bin');
  return {
    root,
    stateDir,
    publicDir,
    logsDir,
    binDir,
    configFile: path.join(stateDir, 'tailcat.json'),
    statusFile: path.join(stateDir, 'status.json'),
    linkFile: path.join(stateDir, 'link'),
    runnerFile: path.join(root, 'runner.mjs'),
    logFile: path.join(logsDir, 'tailcat.log'),
    pidFile: path.join(stateDir, 'runner.pid'),
    plistFile: path.join(os.homedir(), 'Library', 'LaunchAgents', `${DEFAULT_TAILCAT_LABEL}.plist`),
    systemdFile: path.join(os.homedir(), '.config', 'systemd', 'user', 'rokbot-tailcat.service'),
  };
}

function readJsonOrNull(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return safeJsonParse(fs.readFileSync(filePath, 'utf8'), null);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function renderLaunchdPlist({ nodeBin, dir, binary, target, port, label = DEFAULT_TAILCAT_LABEL }) {
  const esc = (s) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(nodeBin)}</string>
    <string>${esc(path.join(dir, 'runner.mjs'))}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TAILCAT_DIR</key><string>${esc(dir)}</string>
    <key>TAILCAT_BINARY</key><string>${esc(binary)}</string>
    <key>TAILCAT_TARGET</key><string>${esc(target)}</string>
    <key>TAILCAT_PORT</key><string>${esc(port)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${esc(path.join(dir, 'logs', 'tailcat.log'))}</string>
  <key>StandardErrorPath</key><string>${esc(path.join(dir, 'logs', 'tailcat.log'))}</string>
</dict>
</plist>
`;
}

function renderSystemdUnit({ nodeBin, dir, binary, target, port }) {
  return `[Unit]
Description=RokBot External Tailcat P2P Node
After=network-online.target

[Service]
Type=simple
ExecStart=${nodeBin} ${path.join(dir, 'runner.mjs')}
Environment="TAILCAT_DIR=${dir}"
Environment="TAILCAT_BINARY=${binary}"
Environment="TAILCAT_TARGET=${target}"
Environment="TAILCAT_PORT=${port}"
Restart=on-failure
RestartSec=5
UMask=0077
StandardOutput=append:${path.join(dir, 'logs', 'tailcat.log')}
StandardError=append:${path.join(dir, 'logs', 'tailcat.log')}

[Install]
WantedBy=default.target
`;
}

export function getExternalTailcatStatus(dir = defaultTailcatDir()) {
  const p = tailcatPaths(dir);
  const cfg = readJsonOrNull(p.configFile) || {};
  const st = readJsonOrNull(p.statusFile) || {};
  const link = fs.existsSync(p.linkFile) ? fs.readFileSync(p.linkFile, 'utf8').trim() : '';
  const pid = fs.existsSync(p.pidFile) ? Number.parseInt(fs.readFileSync(p.pidFile, 'utf8').trim(), 10) : null;
  const binaryPath = locateTailcatBinary(undefined, p.root);
  const ageMs = st.updatedAt ? Date.now() - Date.parse(st.updatedAt) : Number.POSITIVE_INFINITY;
  const fresh = Number.isFinite(ageMs) && ageMs < STALE_MS;
  const ready = fresh && st.state === 'ready' && st.listening !== false && Boolean(link);
  const launchdInstalled = process.platform === 'darwin' && fs.existsSync(p.plistFile);
  const systemdInstalled = process.platform === 'linux' && fs.existsSync(p.systemdFile);

  let serviceMode = 'detached';
  if (launchdInstalled) serviceMode = 'launchd';
  else if (systemdInstalled) serviceMode = 'systemd';

  const runnerAlive = isPidAlive(pid) || isPidAlive(st.runnerPid) || isPidAlive(st.pid);

  return {
    dir: p.root,
    installed: fs.existsSync(p.runnerFile) && fs.existsSync(p.configFile),
    enabled: cfg.enabled !== false,
    serviceMode,
    binaryPath,
    binaryAvailable: Boolean(binaryPath),
    runnerAlive,
    pid: st.pid || pid || null,
    runnerPid: st.runnerPid || pid || null,
    state: ready ? 'ready' : !binaryPath ? 'no-binary' : cfg.enabled === false ? 'disabled' : fresh ? st.state || 'connecting' : runnerAlive ? 'connecting' : 'stopped',
    listening: Boolean(fresh && st.listening !== false),
    fresh,
    path: st.path || 'unknown',
    publicKey: st.publicKey || '',
    target: cfg.target || st.target || DEFAULT_TAILCAT_TARGET,
    virtualPort: Number(cfg.port || st.virtualPort || DEFAULT_TAILCAT_PORT),
    relay: cfg.relay || '',
    derpMapURL: cfg.derpMapURL || '',
    endpoints: Array.isArray(st.endpoints) ? st.endpoints : [],
    netcheck: st.netcheck || '',
    error: st.error || '',
    updatedAt: st.updatedAt || null,
    hasLink: Boolean(link),
    link: link || null,
    publicDir: p.publicDir,
    logFile: p.logFile,
  };
}

export function installExternalTailcat({
  dir = defaultTailcatDir(),
  binaryPath,
  target = DEFAULT_TAILCAT_TARGET,
  port = DEFAULT_TAILCAT_PORT,
  relay = '',
  derpMapURL = '',
  installService = false,
} = {}) {
  const p = tailcatPaths(dir);
  ensurePrivateDir(p.root);
  ensurePrivateDir(p.stateDir);
  ensurePrivateDir(p.publicDir);
  ensurePrivateDir(p.logsDir);
  ensurePrivateDir(p.binDir);

  fs.copyFileSync(RUNNER_SRC, p.runnerFile);
  fs.chmodSync(p.runnerFile, 0o755);

  let resolvedBinary = locateTailcatBinary(binaryPath, p.root);
  if (binaryPath && isExecutableFile(binaryPath)) {
    const destBin = path.join(p.binDir, process.platform === 'win32' ? 'rokbot-tailcat.exe' : 'rokbot-tailcat');
    if (path.resolve(binaryPath) !== destBin) {
      fs.copyFileSync(binaryPath, destBin);
      fs.chmodSync(destBin, 0o755);
    }
    resolvedBinary = destBin;
  }

  const existing = readJsonOrNull(p.configFile) || {};
  const nextCfg = {
    version: 1,
    enabled: existing.enabled !== undefined ? existing.enabled : true,
    target,
    port: Number(port) || DEFAULT_TAILCAT_PORT,
    relay: relay || existing.relay || '',
    derpMapURL: derpMapURL || existing.derpMapURL || '',
    identity: existing.identity ?? null,
  };
  writePrivateFile(p.configFile, `${JSON.stringify(nextCfg, null, 2)}\n`);

  let serviceInstalled = null;
  if (installService) {
    const binForSvc = resolvedBinary || path.join(p.binDir, 'rokbot-tailcat');
    if (process.platform === 'darwin') {
      ensurePrivateDir(path.dirname(p.plistFile));
      const plist = renderLaunchdPlist({
        nodeBin: process.execPath,
        dir: p.root,
        binary: binForSvc,
        target: nextCfg.target,
        port: nextCfg.port,
      });
      writePrivateFile(p.plistFile, plist);
      if (commandExists('plutil')) capture('plutil', ['-lint', p.plistFile]);
      serviceInstalled = 'launchd';
    } else if (process.platform === 'linux') {
      ensurePrivateDir(path.dirname(p.systemdFile));
      const unit = renderSystemdUnit({
        nodeBin: process.execPath,
        dir: p.root,
        binary: binForSvc,
        target: nextCfg.target,
        port: nextCfg.port,
      });
      writePrivateFile(p.systemdFile, unit);
      serviceInstalled = 'systemd';
    }
  }

  return { ok: true, dir: p.root, publicDir: p.publicDir, binaryPath: resolvedBinary, serviceInstalled, config: nextCfg };
}

export async function startExternalTailcat({ dir = defaultTailcatDir(), binaryPath, waitMs = 15_000 } = {}) {
  const p = tailcatPaths(dir);
  if (!fs.existsSync(p.runnerFile) || !fs.existsSync(p.configFile)) {
    installExternalTailcat({ dir: p.root, binaryPath });
  }
  const cfg = readJsonOrNull(p.configFile) || {};
  cfg.enabled = true;
  writePrivateFile(p.configFile, `${JSON.stringify(cfg, null, 2)}\n`);

  const resolvedBin = locateTailcatBinary(binaryPath, p.root);
  if (!resolvedBin) {
    fail(`未找到 rokbot-tailcat 可执行文件。请将二进制放到 ${path.join(p.binDir, 'rokbot-tailcat')} 或通过 --binary 指定。`);
  }

  if (process.platform === 'darwin' && fs.existsSync(p.plistFile) && commandExists('launchctl')) {
    const uid = process.getuid?.();
    capture('launchctl', ['bootout', `gui/${uid}/${DEFAULT_TAILCAT_LABEL}`]);
    const res = capture('launchctl', ['bootstrap', `gui/${uid}`, p.plistFile]);
    if (res.status !== 0) {
      fail(`launchctl 启动失败：${res.stderr || res.stdout}`);
    }
  } else if (process.platform === 'linux' && fs.existsSync(p.systemdFile) && commandExists('systemctl')) {
    capture('systemctl', ['--user', 'daemon-reload']);
    const res = capture('systemctl', ['--user', 'enable', '--now', 'rokbot-tailcat.service']);
    if (res.status !== 0) {
      fail(`systemctl 启动失败：${res.stderr || res.stdout}`);
    }
  } else {
    const existingPid = fs.existsSync(p.pidFile) ? Number.parseInt(fs.readFileSync(p.pidFile, 'utf8').trim(), 10) : null;
    if (isPidAlive(existingPid)) {
      return getExternalTailcatStatus(p.root);
    }
    ensurePrivateDir(p.logsDir);
    const logFd = fs.openSync(p.logFile, 'a', 0o600);
    const child = spawn(process.execPath, [p.runnerFile], {
      cwd: p.root,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        TAILCAT_DIR: p.root,
        TAILCAT_BINARY: resolvedBin,
        TAILCAT_TARGET: cfg.target || DEFAULT_TAILCAT_TARGET,
        TAILCAT_PORT: String(cfg.port || DEFAULT_TAILCAT_PORT),
      },
    });
    fs.closeSync(logFd);
    if (!child.pid) fail('启动外部 Tailcat runner 失败');
    writePrivateFile(p.pidFile, `${child.pid}\n`);
    child.unref();
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const st = getExternalTailcatStatus(p.root);
    if (st.state === 'ready' || st.state === 'error') return st;
    await new Promise((r) => setTimeout(r, 300));
  }
  return getExternalTailcatStatus(p.root);
}

export async function stopExternalTailcat({ dir = defaultTailcatDir(), disable = false } = {}) {
  const p = tailcatPaths(dir);
  if (disable && fs.existsSync(p.configFile)) {
    const cfg = readJsonOrNull(p.configFile) || {};
    cfg.enabled = false;
    writePrivateFile(p.configFile, `${JSON.stringify(cfg, null, 2)}\n`);
  }
  if (process.platform === 'darwin' && fs.existsSync(p.plistFile) && commandExists('launchctl')) {
    const uid = process.getuid?.();
    capture('launchctl', ['bootout', `gui/${uid}/${DEFAULT_TAILCAT_LABEL}`]);
  }
  if (process.platform === 'linux' && fs.existsSync(p.systemdFile) && commandExists('systemctl')) {
    capture('systemctl', ['--user', 'stop', 'rokbot-tailcat.service']);
  }
  const st = readJsonOrNull(p.statusFile) || {};
  const pids = new Set();
  if (fs.existsSync(p.pidFile)) {
    const parsed = Number.parseInt(fs.readFileSync(p.pidFile, 'utf8').trim(), 10);
    if (parsed > 0) pids.add(parsed);
  }
  if (st.runnerPid > 0) pids.add(Number(st.runnerPid));
  for (const pid of pids) {
    if (!isPidAlive(pid)) continue;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && Array.from(pids).some(isPidAlive)) {
    await new Promise((r) => setTimeout(r, 150));
  }
  fs.rmSync(p.pidFile, { force: true });
  const stoppedPayload = `${JSON.stringify(
    {
      ...st,
      pid: null,
      runnerPid: null,
      updatedAt: new Date().toISOString(),
      state: disable ? 'disabled' : 'stopped',
      listening: false,
    },
    null,
    2,
  )}\n`;
  if (fs.existsSync(p.stateDir)) writePrivateFile(p.statusFile, stoppedPayload);
  if (fs.existsSync(p.publicDir)) writePrivateFile(path.join(p.publicDir, 'status.json'), stoppedPayload);
  return getExternalTailcatStatus(p.root);
}

export async function updateExternalTailcatConfig({ dir = defaultTailcatDir(), relay, derpMapURL, target, port } = {}) {
  const p = tailcatPaths(dir);
  ensurePrivateDir(p.stateDir);
  const cfg = readJsonOrNull(p.configFile) || { version: 1, enabled: true, target: DEFAULT_TAILCAT_TARGET, port: DEFAULT_TAILCAT_PORT, relay: '', derpMapURL: '', identity: null };
  if (relay !== undefined && derpMapURL !== undefined && relay && derpMapURL) {
    fail('relay 与 derpMapURL 只能二选一', 2);
  }
  if (derpMapURL) {
    const u = new URL(derpMapURL);
    if (u.protocol !== 'https:' || u.username || u.password || u.hash) {
      fail('derpMapURL 必须是无凭证的 HTTPS 地址', 2);
    }
  }
  if (relay && !/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(relay)) {
    fail('无效的 relay 地址（格式 host[:port]）', 2);
  }
  if (relay !== undefined) cfg.relay = relay;
  if (derpMapURL !== undefined) cfg.derpMapURL = derpMapURL;
  if (target !== undefined) cfg.target = target;
  if (port !== undefined) cfg.port = Number(port) || DEFAULT_TAILCAT_PORT;
  writePrivateFile(p.configFile, `${JSON.stringify(cfg, null, 2)}\n`);
  return cfg;
}

export async function rotateExternalTailcatIdentity({ dir = defaultTailcatDir(), restart = true } = {}) {
  const p = tailcatPaths(dir);
  const cfg = readJsonOrNull(p.configFile) || { version: 1, enabled: true, target: DEFAULT_TAILCAT_TARGET, port: DEFAULT_TAILCAT_PORT, relay: '', derpMapURL: '' };
  cfg.identity = null;
  writePrivateFile(p.configFile, `${JSON.stringify(cfg, null, 2)}\n`);
  fs.rmSync(p.linkFile, { force: true });
  fs.rmSync(path.join(p.publicDir, 'link'), { force: true });
  if (restart) {
    await stopExternalTailcat({ dir: p.root });
    return await startExternalTailcat({ dir: p.root });
  }
  return getExternalTailcatStatus(p.root);
}

export async function cutoverFromDockerContainer({
  container = 'rokbot-host-native',
  dir = defaultTailcatDir(),
  hostClient,
  binaryPath,
} = {}) {
  if (!commandExists('docker')) fail('未检测到 docker CLI');
  const p = tailcatPaths(dir);
  installExternalTailcat({ dir: p.root, binaryPath });
  const cp = capture('docker', ['exec', container, 'cat', '/data/tailcat.json']);
  if (cp.status !== 0 || !cp.stdout.trim()) {
    fail(`无法从容器 ${container} 读取 /data/tailcat.json：${cp.stderr || '文件不存在'}`);
  }
  const containerCfg = safeJsonParse(cp.stdout, null);
  if (!containerCfg) fail('容器内 tailcat.json 格式无效');
  writePrivateFile(path.join(p.stateDir, `container-tailcat.json.bak-${Date.now()}`), cp.stdout);
  const localCfg = readJsonOrNull(p.configFile) || {};
  writePrivateFile(
    p.configFile,
    `${JSON.stringify({ ...localCfg, ...containerCfg, enabled: true, target: localCfg.target || DEFAULT_TAILCAT_TARGET, port: localCfg.port || DEFAULT_TAILCAT_PORT }, null, 2)}\n`,
  );
  if (hostClient) {
    await hostClient.saveNetwork({ enabled: false }).catch(() => {});
  }
  const st = await startExternalTailcat({ dir: p.root, binaryPath });
  if (st.state !== 'ready') {
    if (hostClient) {
      await hostClient.saveNetwork({ enabled: true }).catch(() => {});
    }
    fail(`外部 Tailcat 切换失败（state=${st.state}, error=${st.error || 'timeout'}），已尝试恢复容器模式`);
  }
  return st;
}

export function uninstallExternalTailcat({ dir = defaultTailcatDir(), keepIdentity = true } = {}) {
  const p = tailcatPaths(dir);
  if (process.platform === 'darwin' && fs.existsSync(p.plistFile)) {
    const uid = process.getuid?.();
    capture('launchctl', ['bootout', `gui/${uid}/${DEFAULT_TAILCAT_LABEL}`]);
    fs.rmSync(p.plistFile, { force: true });
  }
  if (process.platform === 'linux' && fs.existsSync(p.systemdFile)) {
    capture('systemctl', ['--user', 'disable', '--now', 'rokbot-tailcat.service']);
    fs.rmSync(p.systemdFile, { force: true });
  }
  if (!keepIdentity) {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
  return { ok: true, keepIdentity, dir: p.root };
}

export { probeStunNat, probeTailcatLink };
