import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { locateTailcatBinary } from '../plugins/agy-tunnel.js';
import { badRequest, HttpError } from '../util/http.js';

export interface TailcatStoredConfig {
  version: 1;
  enabled: boolean;
  derpMapURL: string;
  relay: string;
  identity: Record<string, unknown> | null;
}

export type TailcatStatusReason =
  | 'ok'
  | 'disabled'
  | 'missing_binary'
  | 'external_dir_missing'
  | 'external_status_missing'
  | 'external_heartbeat_stale'
  | 'relay_unavailable'
  | 'helper_error'
  | 'connecting';

export interface TailcatRuntimeStatus {
  state: 'disabled' | 'connecting' | 'ready' | 'reconnecting' | 'unavailable' | 'error';
  reason: TailcatStatusReason;
  listening: boolean;
  path: string;
  publicKey: string;
  link: string | null;
  endpoints: string[];
  netcheck: string;
  target: string;
  virtualPort: number;
  pid: number | null;
  runnerPid?: number | null;
  relay?: string;
  derpMapURL?: string;
  accepted: number;
  forwarded: number;
  error: string;
  updatedAt: string | null;
}

export interface TailcatPublicConfig {
  enabled: boolean;
  external: boolean;
  externalDir: string | null;
  relayEditable: boolean;
  binaryAvailable: boolean;
  state: TailcatRuntimeStatus['state'];
  reason: TailcatStatusReason;
  listening: boolean;
  path: string;
  publicKey: string;
  endpoints: string[];
  netcheck: string;
  target: string;
  virtualPort: number;
  derpMapURL: string;
  relay: string;
  error: string;
  updatedAt: string | null;
  hasLink: boolean;
}

function classifyTailcatErrorReason(message: string): TailcatStatusReason {
  if (/relay|derp/i.test(message)) return 'relay_unavailable';
  return 'helper_error';
}

const DEFAULT_VIRTUAL_PORT = 8000;
const EXTERNAL_STALE_MS = 90_000;

function redactTailcat(raw: string): string {
  return String(raw ?? '')
    .replace(/(nodekey|discokey|privkey|nlpub|tc)[:A-Za-z0-9_-]{20,}/gi, '$1:<redacted>')
    .replace(/[A-Za-z0-9+/_-]{48,}/g, '<redacted>');
}

function writePrivateAtomic(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  fs.renameSync(tmp, filePath);
}

export function normalizeTailcatLink(rawInput: string | null | undefined): string {
  const input = String(rawInput ?? '').trim();
  if (/^tc[A-Za-z0-9_-]{30,16384}$/.test(input)) {
    return `tailcat://connect/${input}?port=${DEFAULT_VIRTUAL_PORT}`;
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw badRequest('Invalid Tailcat link');
  }
  if (
    url.protocol !== 'tailcat:' ||
    url.hostname !== 'connect' ||
    url.username ||
    url.password ||
    url.hash ||
    !/^\/tc[A-Za-z0-9_-]{30,16384}$/.test(url.pathname)
  ) {
    throw badRequest('Invalid Tailcat link');
  }
  const port = url.searchParams.get('port');
  if (!port || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    throw badRequest('Invalid Tailcat link port');
  }
  return url.href;
}

function safeParseLink(raw: string | null | undefined): string | null {
  try {
    return normalizeTailcatLink(raw);
  } catch {
    return null;
  }
}

export class ExternalTailcatWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private status: TailcatRuntimeStatus = {
    state: 'connecting',
    reason: 'connecting',
    listening: false,
    path: 'unknown',
    publicKey: '',
    link: null,
    endpoints: [],
    netcheck: '',
    target: '',
    virtualPort: DEFAULT_VIRTUAL_PORT,
    pid: null,
    accepted: 0,
    forwarded: 0,
    error: '',
    updatedAt: null,
  };

  constructor(
    readonly directory: string,
    private readonly opts: { staleMs?: number; intervalMs?: number } = {},
  ) {}

  getStatus(): TailcatRuntimeStatus {
    return { ...this.status, endpoints: [...this.status.endpoints] };
  }

  async refresh(): Promise<TailcatRuntimeStatus> {
    const staleMs = this.opts.staleMs ?? EXTERNAL_STALE_MS;
    try {
      const dirStat = await fsp.stat(this.directory);
      if (!dirStat.isDirectory()) {
        throw new Error('not a directory');
      }
    } catch {
      this.status = {
        ...this.status,
        state: 'unavailable',
        reason: 'external_dir_missing',
        listening: false,
        link: null,
        error: `外部 Tailcat 状态目录不可用（目录不存在或未挂载：${this.directory}）。请检查 Docker 卷挂载（如 ~/rokbot-tailcat/public:/tailcat-public:ro）与 ROKBOT_TAILCAT_EXTERNAL_DIR 配置。`,
      };
      return this.getStatus();
    }

    let statusRaw: string;
    try {
      statusRaw = await fsp.readFile(path.join(this.directory, 'status.json'), 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        this.status = {
          ...this.status,
          state: 'unavailable',
          reason: 'external_status_missing',
          listening: false,
          link: null,
          error: `外部状态目录已挂载但尚无 status.json（${this.directory}）。请在宿主机执行 rokbot tailcat status 检查 rokbot-tailcat 二进制并运行 rokbot tailcat start。`,
        };
      } else {
        this.status = {
          ...this.status,
          state: 'error',
          reason: 'helper_error',
          listening: false,
          link: null,
          error: redactTailcat(`读取外部 Tailcat status.json 失败：${err instanceof Error ? err.message : String(err)}`),
        };
      }
      return this.getStatus();
    }

    let value: Record<string, unknown>;
    try {
      const parsed = JSON.parse(statusRaw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('status.json must be a JSON object');
      }
      value = parsed as Record<string, unknown>;
    } catch (err) {
      this.status = {
        ...this.status,
        state: 'error',
        reason: 'helper_error',
        listening: false,
        link: null,
        error: redactTailcat(`外部 Tailcat status.json 解析失败：${err instanceof Error ? err.message : String(err)}`),
      };
      return this.getStatus();
    }

    const linkRaw = await fsp.readFile(path.join(this.directory, 'link'), 'utf8').catch(() => '');
    const validLink = safeParseLink(linkRaw);
    const updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : null;
    const age = updatedAt ? Date.now() - Date.parse(updatedAt) : Number.POSITIVE_INFINITY;
    const fresh = Number.isFinite(age) && age < staleMs;
    const reportedState = typeof value.state === 'string' ? value.state : 'connecting';
    const rawErrMsg = typeof value.error === 'string' ? value.error.trim() : '';
    const listening = value.listening !== false;
    const ready = fresh && reportedState === 'ready' && listening && Boolean(validLink);

    let state: TailcatRuntimeStatus['state'];
    let reason: TailcatStatusReason;
    let errorMsg: string;

    if (!fresh) {
      state = 'reconnecting';
      reason = 'external_heartbeat_stale';
      errorMsg = '外部 Tailcat 节点未上报心跳（请检查宿主机 rokbot tailcat status）';
    } else if (ready) {
      state = 'ready';
      reason = 'ok';
      errorMsg = '';
    } else if (reportedState === 'no-binary') {
      state = 'unavailable';
      reason = 'missing_binary';
      errorMsg = rawErrMsg
        ? redactTailcat(rawErrMsg)
        : '宿主机外部 Tailcat 缺少 rokbot-tailcat 二进制，请运行 rokbot tailcat install 或通过 --binary 指定。';
    } else if (reportedState === 'error' || (rawErrMsg && reportedState !== 'disabled')) {
      state = 'error';
      reason = classifyTailcatErrorReason(rawErrMsg);
      errorMsg = rawErrMsg ? redactTailcat(rawErrMsg) : '外部 Tailcat 节点运行异常';
    } else if (reportedState === 'disabled') {
      state = 'disabled';
      reason = 'disabled';
      errorMsg = '';
    } else {
      state = reportedState === 'reconnecting' ? 'reconnecting' : 'connecting';
      reason = 'connecting';
      errorMsg = '';
    }

    this.status = {
      state,
      reason,
      listening: fresh ? listening : false,
      path: typeof value.path === 'string' && value.path ? value.path : 'unknown',
      publicKey: typeof value.publicKey === 'string' ? value.publicKey : '',
      link: ready ? validLink : null,
      endpoints: Array.isArray(value.endpoints)
        ? value.endpoints.filter((e): e is string => typeof e === 'string' && e.length > 0).slice(0, 32)
        : [],
      netcheck: typeof value.netcheck === 'string' ? redactTailcat(value.netcheck).slice(0, 600) : '',
      target: typeof value.target === 'string' ? value.target : '',
      virtualPort: Number.isFinite(Number(value.virtualPort)) ? Number(value.virtualPort) : DEFAULT_VIRTUAL_PORT,
      pid: Number.isInteger(Number(value.pid)) && Number(value.pid) > 0 ? Number(value.pid) : null,
      runnerPid:
        Number.isInteger(Number(value.runnerPid)) && Number(value.runnerPid) > 0
          ? Number(value.runnerPid)
          : null,
      relay: typeof value.relay === 'string' ? value.relay.trim() : '',
      derpMapURL: typeof value.derpMapURL === 'string' ? value.derpMapURL.trim() : '',
      accepted: Number.isFinite(Number(value.accepted)) ? Number(value.accepted) : 0,
      forwarded: Number.isFinite(Number(value.forwarded)) ? Number(value.forwarded) : 0,
      error: errorMsg,
      updatedAt,
    };
    return this.getStatus();
  }

  async start(): Promise<TailcatRuntimeStatus> {
    await this.refresh();
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      void this.refresh();
    }, this.opts.intervalMs ?? 5_000);
    this.timer.unref?.();
    return this.getStatus();
  }

  async close(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.status = {
      ...this.status,
      state: 'disabled',
      reason: 'disabled',
      listening: false,
      link: null,
    };
  }
}

class EmbeddedTailcatProcess {
  private child: ChildProcess | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private failures = 0;
  private endpoints: string[] = [];
  private netcheck = '';
  private status: TailcatRuntimeStatus = {
    state: 'connecting',
    reason: 'connecting',
    listening: false,
    path: 'unknown',
    publicKey: '',
    link: null,
    endpoints: [],
    netcheck: '',
    target: '',
    virtualPort: DEFAULT_VIRTUAL_PORT,
    pid: null,
    accepted: 0,
    forwarded: 0,
    error: '',
    updatedAt: null,
  };

  constructor(
    private readonly binaryPath: string,
    private readonly config: {
      target: string;
      port: number;
      identity: Record<string, unknown> | null;
      derpMapURL: string;
      relay: string;
      debug?: boolean;
    },
    private readonly onIdentity: (identity: Record<string, unknown>) => void,
  ) {
    this.status.target = config.target;
    this.status.virtualPort = config.port;
  }

  getStatus(): TailcatRuntimeStatus {
    return { ...this.status, endpoints: [...this.endpoints], netcheck: this.netcheck };
  }

  start(): void {
    if (this.closed || this.child) return;
    if (!this.status.error) {
      this.status.state = 'connecting';
      this.status.reason = 'connecting';
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (this.config.debug === true) {
      env.ROKBOT_TAILCAT_DEBUG = '1';
    } else if (this.config.debug === false) {
      delete env.ROKBOT_TAILCAT_DEBUG;
    }

    const child = spawn(this.binaryPath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    });
    this.child = child;
    this.status.pid = child.pid ?? null;

    const payload = {
      mode: 'serve',
      target: this.config.target,
      port: this.config.port,
      ...(this.config.identity ? { identity: this.config.identity } : {}),
      derpMapURL: this.config.derpMapURL || '',
      relay: this.config.relay || '',
    };
    child.stdin?.on('error', () => {});
    child.stdin?.write(`${JSON.stringify(payload)}\n`);

    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        if (this.closed || child !== this.child || line.length > 65536) return;
        let val: Record<string, unknown>;
        try {
          val = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (val.error) {
          this.status.state = 'error';
          this.status.error = redactTailcat(String(val.error));
          this.status.reason = classifyTailcatErrorReason(this.status.error);
          this.status.updatedAt = new Date().toISOString();
          return;
        }
        if (val.ready && val.identity && typeof val.identity === 'object') {
          this.config.identity = val.identity as Record<string, unknown>;
          this.onIdentity(this.config.identity);
          this.failures = 0;
        }
        if (val.status && typeof val.status === 'object') {
          const st = val.status as Record<string, unknown>;
          const link = safeParseLink(typeof st.link === 'string' ? st.link : null);
          const nextErr = typeof st.error === 'string' ? redactTailcat(st.error) : '';
          const nextState: TailcatRuntimeStatus['state'] =
            st.state === 'ready' ? 'ready' : st.state === 'error' ? 'error' : 'connecting';
          const nextReason: TailcatStatusReason =
            nextState === 'ready'
              ? 'ok'
              : nextErr
                ? classifyTailcatErrorReason(nextErr)
                : nextState === 'error'
                  ? 'helper_error'
                  : 'connecting';
          this.status = {
            state: nextState,
            reason: nextReason,
            listening: st.listening !== false,
            path: typeof st.path === 'string' ? st.path : 'unknown',
            publicKey: typeof st.publicKey === 'string' ? st.publicKey : '',
            link: link ?? this.status.link,
            endpoints: this.endpoints,
            netcheck: this.netcheck,
            target: this.config.target,
            virtualPort: this.config.port,
            pid: child.pid ?? null,
            accepted: Number.isFinite(Number(st.accepted)) ? Number(st.accepted) : 0,
            forwarded: Number.isFinite(Number(st.forwarded)) ? Number(st.forwarded) : 0,
            error: nextState === 'ready' ? '' : nextErr,
            updatedAt: new Date().toISOString(),
          };
        }
      });
    }

    if (child.stderr) {
      const rlErr = readline.createInterface({ input: child.stderr });
      rlErr.on('line', (line) => {
        if (this.closed || child !== this.child) return;
        const epMatch = /endpoints changed: (.*)$/.exec(line);
        if (epMatch?.[1]) {
          this.endpoints = epMatch[1]
            .split(/,\s*/)
            .map((s) => redactTailcat(s.trim()))
            .filter(Boolean)
            .slice(0, 32);
          return;
        }
        const ncMatch = /netcheck: (?:\[v\d\] )?report: (.*)$/.exec(line);
        if (ncMatch?.[1]) {
          this.netcheck = redactTailcat(ncMatch[1]).slice(0, 600);
        }
      });
    }

    child.on('error', (err) => {
      if (child !== this.child || this.closed) return;
      this.status.state = 'error';
      this.status.error = redactTailcat(err.message);
      this.status.reason = classifyTailcatErrorReason(this.status.error);
    });

    child.once('close', () => {
      if (child !== this.child || this.closed) return;
      this.child = null;
      if (!this.status.error) {
        this.status.state = 'reconnecting';
        this.status.reason = 'connecting';
      } else {
        this.status.state = 'error';
      }
      this.status.listening = false;
      this.status.pid = null;
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.failures++, 5));
      this.restartTimer = setTimeout(() => this.start(), delay);
      this.restartTimer.unref?.();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 3_000);
        timer.unref?.();
        child.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    this.status.state = 'disabled';
    this.status.reason = 'disabled';
    this.status.listening = false;
    this.status.pid = null;
  }
}

export class TailcatNetworkService {
  private readonly configPath: string;
  private readonly explicitExternalDir: string;
  private readonly explicitBinaryPath?: string;
  private stored: TailcatStoredConfig;
  private target = '127.0.0.1:18990';
  private watcher: ExternalTailcatWatcher | null = null;
  private embedded: EmbeddedTailcatProcess | null = null;
  private closed = false;

  constructor(
    private readonly dataDir: string,
    private readonly opts: {
      externalDir?: string;
      binaryPath?: string;
      staleMs?: number;
      intervalMs?: number;
      debug?: boolean;
      onExternalConfigUpdated?: (info: {
        enabled: boolean;
        relay: string;
        derpMapURL: string;
        rotate: boolean;
        stateFile: string;
      }) => Promise<void> | void;
    } = {},
  ) {
    this.configPath = path.join(dataDir, 'tailcat.json');
    this.explicitExternalDir = (opts.externalDir ?? process.env.ROKBOT_TAILCAT_EXTERNAL_DIR ?? '').trim();
    this.explicitBinaryPath = opts.binaryPath?.trim() || undefined;
    this.stored = this.loadStoredConfig();
  }

  private resolveExternalStateFile(extDir: string | null): string | null {
    const explicit = process.env.ROKBOT_TAILCAT_EXTERNAL_STATE_FILE?.trim();
    const candidates: string[] = [];
    if (explicit) {
      candidates.push(explicit);
    } else if (extDir && path.basename(path.resolve(extDir)) === 'public') {
      candidates.push(path.resolve(extDir, '..', 'state', 'tailcat.json'));
    }
    for (const candidate of candidates) {
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        fs.accessSync(candidate, fs.constants.R_OK | fs.constants.W_OK);
        return candidate;
      } catch {
        // Not present or not writable (e.g. Docker :ro mount)
      }
    }
    return null;
  }

  private readExternalStateConfig(stateFile: string): Record<string, unknown> | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore invalid JSON
    }
    return null;
  }

  private restartExternalRunner(enabled: boolean, status: TailcatRuntimeStatus): void {
    const isAlive = (pid: number | null | undefined): pid is number => {
      if (!Number.isInteger(pid) || !pid || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
      }
    };

    if (!enabled) {
      if (isAlive(status.runnerPid)) {
        try {
          process.kill(status.runnerPid, 'SIGTERM');
        } catch {
          // ignore
        }
      } else if (isAlive(status.pid)) {
        try {
          process.kill(status.pid, 'SIGTERM');
        } catch {
          // ignore
        }
      }
      return;
    }

    if (process.platform === 'darwin') {
      const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', 'dev.rokbot.tailcat.plist');
      if (fs.existsSync(plistPath)) {
        try {
          const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
          execFileSync('launchctl', ['kickstart', '-k', `gui/${uid}/dev.rokbot.tailcat`], {
            stdio: 'ignore',
            timeout: 8_000,
          });
          return;
        } catch {
          // fall through to signal restart
        }
      }
    } else if (process.platform === 'linux') {
      const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', 'rokbot-tailcat.service');
      if (fs.existsSync(unitPath)) {
        try {
          execFileSync('systemctl', ['--user', 'restart', 'rokbot-tailcat.service'], {
            stdio: 'ignore',
            timeout: 8_000,
          });
          return;
        } catch {
          // fall through to signal restart
        }
      }
    }

    // Signal fallback: runner respawns or launchd/systemd restarts after helper exit.
    if (isAlive(status.pid)) {
      try {
        process.kill(status.pid, 'SIGTERM');
      } catch {
        // ignore
      }
    } else if (isAlive(status.runnerPid)) {
      try {
        process.kill(status.runnerPid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
  }

  private resolveExternalDir(): string | null {
    if (this.explicitExternalDir) return this.explicitExternalDir;
    const autoDir = '/tailcat-public';
    try {
      if (fs.statSync(autoDir).isDirectory()) {
        return autoDir;
      }
    } catch {
      // not mounted
    }
    return null;
  }

  private loadStoredConfig(): TailcatStoredConfig {
    try {
      if (fs.existsSync(this.configPath)) {
        const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as Partial<TailcatStoredConfig>;
        return {
          version: 1,
          enabled: raw.enabled === true,
          derpMapURL: typeof raw.derpMapURL === 'string' ? raw.derpMapURL : '',
          relay: typeof raw.relay === 'string' ? raw.relay : '',
          identity:
            raw.identity && typeof raw.identity === 'object' && !Array.isArray(raw.identity)
              ? (raw.identity as Record<string, unknown>)
              : null,
        };
      }
    } catch {
      // fall through to default
    }
    return {
      version: 1,
      enabled: Boolean(this.resolveExternalDir()),
      derpMapURL: '',
      relay: '',
      identity: null,
    };
  }

  private saveStoredConfig(): void {
    writePrivateAtomic(this.configPath, `${JSON.stringify(this.stored, null, 2)}\n`);
  }

  isExternal(): boolean {
    return Boolean(this.resolveExternalDir());
  }

  getBinaryPath(): string | undefined {
    return locateTailcatBinary(this.explicitBinaryPath);
  }

  private currentStatus(): TailcatRuntimeStatus {
    if (this.watcher) return this.watcher.getStatus();
    if (this.embedded) return this.embedded.getStatus();
    const envLink = safeParseLink(process.env.ROKBOT_TAILCAT_LINK);
    if (envLink) {
      return {
        state: 'ready',
        reason: 'ok',
        listening: true,
        path: 'env',
        publicKey: '',
        link: envLink,
        endpoints: [],
        netcheck: '',
        target: this.target,
        virtualPort: DEFAULT_VIRTUAL_PORT,
        pid: null,
        accepted: 0,
        forwarded: 0,
        error: '',
        updatedAt: new Date().toISOString(),
      };
    }
    const missingBin = this.stored.enabled && !this.isExternal() && !this.getBinaryPath();
    return {
      state: this.stored.enabled ? (missingBin ? 'unavailable' : 'connecting') : 'disabled',
      reason: this.stored.enabled ? (missingBin ? 'missing_binary' : 'connecting') : 'disabled',
      listening: false,
      path: 'unknown',
      publicKey: '',
      link: null,
      endpoints: [],
      netcheck: '',
      target: this.target,
      virtualPort: DEFAULT_VIRTUAL_PORT,
      pid: null,
      accepted: 0,
      forwarded: 0,
      error: missingBin
        ? '未检测到 rokbot-tailcat 二进制。内置模式请挂载到 /usr/local/bin/rokbot-tailcat 或设置 ROKBOT_TAILCAT_BIN；外置模式请在宿主机运行 npx rokbot tailcat install && npx rokbot tailcat start 并挂载 ~/rokbot-tailcat/public:/tailcat-public:ro。'
        : '',
      updatedAt: null,
    };
  }

  getConfig(): TailcatPublicConfig {
    const extDir = this.resolveExternalDir();
    const st = this.currentStatus();
    const externalStateFile = extDir ? this.resolveExternalStateFile(extDir) : null;
    const extCfg = externalStateFile ? this.readExternalStateConfig(externalStateFile) : null;
    const relay = extDir
      ? (typeof extCfg?.relay === 'string'
          ? extCfg.relay.trim()
          : typeof st.relay === 'string' && st.relay
            ? st.relay.trim()
            : this.stored.relay)
      : this.stored.relay;
    const derpMapURL = extDir
      ? (typeof extCfg?.derpMapURL === 'string'
          ? extCfg.derpMapURL.trim()
          : typeof st.derpMapURL === 'string' && st.derpMapURL
            ? st.derpMapURL.trim()
            : this.stored.derpMapURL)
      : this.stored.derpMapURL;
    return {
      enabled: this.stored.enabled || Boolean(extDir && st.state === 'ready'),
      external: Boolean(extDir),
      externalDir: extDir,
      relayEditable: extDir ? Boolean(externalStateFile) : true,
      binaryAvailable: Boolean(this.getBinaryPath()),
      state: st.state,
      reason: st.reason,
      listening: st.listening,
      path: st.path,
      publicKey: st.publicKey,
      endpoints: st.endpoints,
      netcheck: st.netcheck,
      target: st.target || this.target,
      virtualPort: st.virtualPort || DEFAULT_VIRTUAL_PORT,
      derpMapURL,
      relay,
      error: st.error,
      updatedAt: st.updatedAt,
      hasLink: Boolean(st.link || safeParseLink(process.env.ROKBOT_TAILCAT_LINK)),
    };
  }

  getClientSummary(): {
    enabled: boolean;
    link: string | null;
    state: TailcatRuntimeStatus['state'];
    external: boolean;
  } {
    const st = this.currentStatus();
    const link = st.link || safeParseLink(process.env.ROKBOT_TAILCAT_LINK) || null;
    return {
      enabled: Boolean(link) || (this.stored.enabled && st.state === 'ready'),
      link,
      state: st.state,
      external: this.isExternal(),
    };
  }

  getLink(): { ok: true; link: string } {
    const st = this.currentStatus();
    const link = st.link || safeParseLink(process.env.ROKBOT_TAILCAT_LINK);
    if (!link) {
      throw new HttpError(409, 'Tailcat is not ready');
    }
    return { ok: true, link };
  }

  async start(target: string): Promise<void> {
    this.target = target;
    this.closed = false;
    await this.stopListeners();
    const extDir = this.resolveExternalDir();
    if (extDir) {
      // External node mode: watch status.json + link only; never spawn an in-container helper.
      if (this.stored.enabled || fs.existsSync(path.join(extDir, 'status.json'))) {
        this.stored.enabled = true;
        this.watcher = new ExternalTailcatWatcher(extDir, {
          staleMs: this.opts.staleMs,
          intervalMs: this.opts.intervalMs,
        });
        await this.watcher.start();
      }
      return;
    }
    if (!this.stored.enabled) return;
    const bin = this.getBinaryPath();
    if (!bin) return;
    this.embedded = new EmbeddedTailcatProcess(
      bin,
      {
        target: this.target,
        port: DEFAULT_VIRTUAL_PORT,
        identity: this.stored.identity,
        derpMapURL: this.stored.derpMapURL,
        relay: this.stored.relay,
        debug: this.opts.debug,
      },
      (identity) => {
        this.stored.identity = identity;
        this.saveStoredConfig();
      },
    );
    this.embedded.start();
  }

  private async stopListeners(): Promise<void> {
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
    if (this.embedded) {
      await this.embedded.close();
      this.embedded = null;
    }
  }

  async saveConfig(input: Record<string, unknown>): Promise<TailcatPublicConfig> {
    if (typeof input.enabled !== 'boolean') {
      throw badRequest('enabled must be a boolean');
    }
    const derpMapURL =
      input.derpMapURL !== undefined ? String(input.derpMapURL ?? '').trim() : this.stored.derpMapURL;
    const relay = input.relay !== undefined ? String(input.relay ?? '').trim() : this.stored.relay;

    if (derpMapURL) {
      let u: URL;
      try {
        u = new URL(derpMapURL);
      } catch {
        throw badRequest('Invalid DERP map URL');
      }
      if (u.protocol !== 'https:' || u.username || u.password || u.hash) {
        throw badRequest('DERP map URL must be HTTPS without credentials or hash');
      }
    }
    if (relay && !/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(relay)) {
      throw badRequest('Invalid DERP relay host[:port]');
    }
    if (relay && derpMapURL) {
      throw badRequest('Specify either relay or derpMapURL, not both');
    }

    const extDir = this.resolveExternalDir();
    if (extDir) {
      const externalStateFile = this.resolveExternalStateFile(extDir);
      if (!externalStateFile) {
        if (input.rotate === true) {
          throw new HttpError(409, 'Tailcat 身份由宿主机外部节点管理，请使用 rokbot tailcat rotate');
        }
        const curSt = this.currentStatus();
        const curRelay = curSt.relay ?? this.stored.relay;
        const curDerp = curSt.derpMapURL ?? this.stored.derpMapURL;
        if (derpMapURL !== curDerp || relay !== curRelay) {
          throw new HttpError(409, 'Relay/DERP 由宿主机外部节点管理，请使用 rokbot tailcat config');
        }
      } else {
        const extCfg = this.readExternalStateConfig(externalStateFile) ?? {
          version: 1,
          enabled: true,
          derpMapURL: '',
          relay: '',
          identity: null,
        };
        const prevRelay = typeof extCfg.relay === 'string' ? extCfg.relay.trim() : '';
        const prevDerp = typeof extCfg.derpMapURL === 'string' ? extCfg.derpMapURL.trim() : '';
        const relayChanged = relay !== prevRelay || derpMapURL !== prevDerp;
        const rotate = input.rotate === true;
        extCfg.enabled = input.enabled;
        extCfg.relay = relay;
        extCfg.derpMapURL = derpMapURL;
        if (rotate) {
          extCfg.identity = null;
        } else if (relayChanged && extCfg.identity && typeof extCfg.identity === 'object') {
          const pub = (extCfg.identity as Record<string, unknown>).Public;
          if (pub && typeof pub === 'object' && !Array.isArray(pub)) {
            delete (pub as Record<string, unknown>).Region;
            delete (pub as Record<string, unknown>).RegionID;
          }
        }
        writePrivateAtomic(externalStateFile, `${JSON.stringify(extCfg, null, 2)}\n`);
        if (relayChanged || rotate || !input.enabled) {
          for (const lf of [path.join(path.dirname(externalStateFile), 'link'), path.join(extDir, 'link')]) {
            try {
              fs.rmSync(lf, { force: true });
            } catch {
              // ignore best-effort cleanup
            }
          }
        }
        this.stored.enabled = input.enabled;
        this.stored.relay = relay;
        this.stored.derpMapURL = derpMapURL;
        if (fs.existsSync(this.configPath)) {
          this.saveStoredConfig();
        }
        const statusBeforeRestart = this.currentStatus();
        if (this.opts.onExternalConfigUpdated) {
          await this.opts.onExternalConfigUpdated({
            enabled: input.enabled,
            relay,
            derpMapURL,
            rotate,
            stateFile: externalStateFile,
          });
        } else {
          this.restartExternalRunner(input.enabled, statusBeforeRestart);
        }
        if (input.enabled && !this.closed) {
          if (!this.watcher) {
            this.watcher = new ExternalTailcatWatcher(extDir, {
              staleMs: this.opts.staleMs,
              intervalMs: this.opts.intervalMs,
            });
            await this.watcher.start();
          } else {
            await this.watcher.refresh();
          }
        } else {
          await this.stopListeners();
        }
        return this.getConfig();
      }
    }

    await this.stopListeners();
    if (input.rotate === true) {
      this.stored.identity = null;
    } else if (
      this.stored.identity &&
      (this.stored.derpMapURL !== derpMapURL || this.stored.relay !== relay)
    ) {
      const pub = this.stored.identity.Public;
      if (pub && typeof pub === 'object') {
        delete (pub as Record<string, unknown>).Region;
        delete (pub as Record<string, unknown>).RegionID;
      }
    }
    this.stored.enabled = input.enabled;
    this.stored.derpMapURL = derpMapURL;
    this.stored.relay = relay;
    this.saveStoredConfig();

    if (this.stored.enabled && !this.closed) {
      if (extDir) {
        this.watcher = new ExternalTailcatWatcher(extDir, {
          staleMs: this.opts.staleMs,
          intervalMs: this.opts.intervalMs,
        });
        await this.watcher.start();
      } else {
        const bin = this.getBinaryPath();
        if (bin) {
          this.embedded = new EmbeddedTailcatProcess(
            bin,
            {
              target: this.target,
              port: DEFAULT_VIRTUAL_PORT,
              identity: this.stored.identity,
              derpMapURL: this.stored.derpMapURL,
              relay: this.stored.relay,
              debug: this.opts.debug,
            },
            (identity) => {
              this.stored.identity = identity;
              this.saveStoredConfig();
            },
          );
          this.embedded.start();
        }
      }
    }
    return this.getConfig();
  }

  async testConnection(): Promise<{ ok: boolean; path: string; latencyMs: number; message?: string }> {
    const { link } = this.getLink();
    const bin = this.getBinaryPath();
    if (!bin) {
      throw new HttpError(
        503,
        this.isExternal()
          ? '当前容器未内置 rokbot-tailcat，请在宿主机运行 rokbot tailcat probe 进行端到端探测'
          : '未找到 rokbot-tailcat 可执行文件',
      );
    }

    const startMs = Date.now();
    const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const rl = child.stdout ? readline.createInterface({ input: child.stdout }) : null;
    let localURL = '';
    let tunnelPath = 'unknown';
    try {
      const ready = await new Promise<{ localURL: string; path: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Tailcat forward probe timed out')), 20_000);
        timer.unref?.();
        rl?.on('line', (line) => {
          try {
            const v = JSON.parse(line) as { error?: string; ready?: boolean; status?: { localURL?: string; path?: string } };
            if (v.error) {
              clearTimeout(timer);
              reject(new Error(redactTailcat(String(v.error))));
              return;
            }
            if (v.ready && v.status?.localURL) {
              clearTimeout(timer);
              resolve({ localURL: v.status.localURL, path: String(v.status.path || 'unknown') });
            }
          } catch {
            // ignore non-JSON
          }
        });
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('exit', () => {
          clearTimeout(timer);
          reject(new Error('Tailcat probe exited before ready'));
        });
        child.stdin?.on('error', () => {});
        child.stdout?.on('error', () => {});
        child.stdin?.write(`${JSON.stringify({ mode: 'forward', link })}\n`);
      });
      localURL = ready.localURL;
      tunnelPath = ready.path;
      const resp = await fetch(`${localURL}/health`, { signal: AbortSignal.timeout(10_000) });
      if (!resp.ok) throw new Error(`Health check returned HTTP ${resp.status}`);
      return { ok: true, path: tunnelPath, latencyMs: Date.now() - startMs };
    } finally {
      rl?.close();
      child.stdin?.destroy();
      child.stdout?.destroy();
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          let settled = false;
          let killTimer: ReturnType<typeof setTimeout> | undefined;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(termTimer);
            if (killTimer) clearTimeout(killTimer);
            resolve();
          };
          const termTimer = setTimeout(() => {
            try {
              if (child.exitCode === null && child.signalCode === null && child.kill('SIGKILL')) {
                killTimer = setTimeout(finish, 500);
                killTimer.unref?.();
                return;
              }
            } catch {
              // ignore
            }
            finish();
          }, 500);
          termTimer.unref?.();
          child.once('exit', finish);
          child.once('close', finish);
          try {
            if (!child.kill('SIGTERM')) {
              finish();
            }
          } catch {
            finish();
          }
        });
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stopListeners();
  }
}
