import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex, uuid } from '../util/ids.js';
import type { BoxdExecRequest, BoxdExecResult, BoxdFork } from './client.js';
import { BoxdError } from './client.js';

export interface BoxClientLike {
  health(authenticated?: boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  exec(req: BoxdExecRequest): Promise<BoxdExecResult>;
  execStream(req: BoxdExecRequest, signal?: AbortSignal): AsyncIterable<Record<string, unknown>>;
  cancelExec(id: string, signal?: 'TERM' | 'KILL'): Promise<{ ok: boolean }>;
  statFile(filePath: string, hash?: boolean): Promise<Record<string, unknown>>;
  listFiles(dirPath: string, hidden?: boolean): Promise<Record<string, unknown>>;
  readFileChunk(filePath: string, offset?: number, length?: number): Promise<{
    path: string;
    offset: number;
    length: number;
    size: number;
    eof: boolean;
    data: string;
    sha256: string;
  }>;
  writeFileChunk(params: {
    path: string;
    offset: number;
    data: string;
    sha256?: string;
    truncate?: boolean;
    mkdirs?: boolean;
    final?: boolean;
    fileSha256?: string;
  }): Promise<Record<string, unknown>>;
  mkdir(dirPath: string, parents?: boolean): Promise<{ ok: boolean }>;
  removeFile(filePath: string, recursive?: boolean): Promise<{ ok: boolean }>;
  screenshot(format?: 'png' | 'jpeg', quality?: number, scale?: number): Promise<{
    bytes: Buffer;
    contentType: string;
    width: number;
    height: number;
  }>;
  screenInfo(): Promise<{ display: string; width: number; height: number }>;
  listWindows(): Promise<{ windows: Record<string, unknown>[] }>;
  focusWindow(id: string): Promise<{ ok: boolean }>;
  windowAction(route: string, body?: Record<string, unknown>, method?: 'GET' | 'POST'): Promise<Record<string, unknown>>;
  clipboardGet(): Promise<{ text: string }>;
  clipboardSet(text: string): Promise<{ ok: boolean }>;
  setTimezone(timezone: string): Promise<{ ok: boolean; timezone: string }>;
  doctor(): Promise<Record<string, unknown>>;
  createFork(opts?: { name?: string; gui?: boolean; width?: number; height?: number }): Promise<BoxdFork>;
  listForks(): Promise<{ forks: BoxdFork[] }>;
  deleteFork(id: number, purge?: boolean): Promise<{ ok: boolean }>;
  parkFork(id: number, parked?: boolean): Promise<BoxdFork & { parked?: boolean }>;
}

export interface HostGuiCapability {
  available: boolean;
  backend: 'macos' | 'x11' | 'windows' | 'headless' | 'disabled';
  display?: string;
  hasCliclick?: boolean;
  hasXdotool?: boolean;
  hasWmctrl?: boolean;
  hasScrot?: boolean;
  hasImport?: boolean;
  hasXclip?: boolean;
  hasXsel?: boolean;
}

export interface HostLocalBoxConfig {
  agentId: string;
  workspaceRoot: string;
  agentHomeDir: string;
  allowedRoots: string[];
  fullFs: boolean;
  guiEnabled: boolean;
  vncAvailable: boolean;
  blockedPaths: string[];
  hostDataDir: string;
}

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES_LIMIT = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS_LIMIT = 3_600_000;
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;

const SCRUBBED_HOST_ENV_KEYS = [
  'ROKBOT_ADMIN_PASSWORD',
  'ROKBOT_VAULT_KEY',
  'ROKBOT_VAULT_MASTER_KEY',
  'ROKBOT_BOX_TOKEN',
  'BOXD_TOKEN',
];

export function sanitizeHostChildEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (SCRUBBED_HOST_ENV_KEYS.includes(k)) continue;
    if (/^ROKBOT_.*(KEY|SECRET|TOKEN|PASSWORD)$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

const ALWAYS_DENIED_PREFIXES = [
  '/proc',
  '/sys',
  '/dev',
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
  '/run/boxd',
];

function commandExists(cmd: string): boolean {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(checker, [cmd], { stdio: 'ignore', timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

const cachedHostGuiCaps = new Map<string, HostGuiCapability>();

export function detectHostGuiCapabilities(guiEnabled: boolean): HostGuiCapability {
  if (!guiEnabled) {
    return { available: false, backend: 'disabled' };
  }
  const cacheKey = `${process.platform}:${process.env.DISPLAY?.trim() ?? ''}`;
  const cached = cachedHostGuiCaps.get(cacheKey);
  if (cached) return cached;

  let result: HostGuiCapability;
  if (process.platform === 'darwin') {
    const hasScreenCapture = commandExists('screencapture');
    const hasOsa = commandExists('osascript');
    result = {
      available: hasScreenCapture || hasOsa,
      backend: hasScreenCapture || hasOsa ? 'macos' : 'headless',
      display: ':0',
      hasCliclick: commandExists('cliclick'),
    };
  } else if (process.platform === 'linux') {
    const display = process.env.DISPLAY?.trim();
    if (!display) {
      result = { available: false, backend: 'headless' };
    } else {
      const hasImport = commandExists('import');
      const hasScrot = commandExists('scrot');
      const hasXdotool = commandExists('xdotool');
      const hasWmctrl = commandExists('wmctrl');
      const hasXclip = commandExists('xclip');
      const hasXsel = commandExists('xsel');
      result = {
        available: hasImport || hasScrot || hasXdotool,
        backend: hasImport || hasScrot || hasXdotool ? 'x11' : 'headless',
        display,
        hasImport,
        hasScrot,
        hasXdotool,
        hasWmctrl,
        hasXclip,
        hasXsel,
      };
    }
  } else if (process.platform === 'win32') {
    result = {
      available: false,
      backend: 'windows',
    };
  } else {
    result = { available: false, backend: 'headless' };
  }
  cachedHostGuiCaps.set(cacheKey, result);
  return result;
}

function isValidUtf8Buffer(buf: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

function encodeStreamOutput(buf: Buffer): { text: string; isBase64: boolean } {
  if (buf.length === 0) return { text: '', isBase64: false };
  if (isValidUtf8Buffer(buf)) {
    return { text: buf.toString('utf8'), isBase64: false };
  }
  return { text: buf.toString('base64'), isBase64: true };
}

function isSubPathOrSame(candidate: string, root: string): boolean {
  const normCand = path.resolve(candidate);
  const normRoot = path.resolve(root);
  if (process.platform === 'win32') {
    const c = normCand.toLowerCase();
    const r = normRoot.toLowerCase();
    return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  }
  return normCand === normRoot || normCand.startsWith(normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep);
}

function resolveLongestExistingRealPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const parts: string[] = [];
  let cur = abs;
  while (true) {
    if (fs.existsSync(cur)) {
      try {
        const real = fs.realpathSync(cur);
        return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
      } catch {
        return abs;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    parts.push(path.basename(cur));
    cur = parent;
  }
}

function formatOctalMode(mode: number): string {
  return '0' + (mode & 0o777).toString(8).padStart(3, '0');
}

function statType(st: fs.Stats): 'file' | 'dir' | 'symlink' | 'other' {
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isDirectory()) return 'dir';
  if (st.isFile()) return 'file';
  return 'other';
}

function killProcessGroup(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (!child.pid) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already exited
    }
  }
}

export class HostLocalBoxClient implements BoxClientLike {
  private readonly runningExecs = new Map<string, ChildProcess>();
  private readonly allowedRoots: string[];
  private readonly blockedPaths: string[];
  private timezone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  private readonly startedAtMs = Date.now();

  constructor(private readonly cfg: HostLocalBoxConfig) {
    fs.mkdirSync(this.cfg.workspaceRoot, { recursive: true });
    fs.mkdirSync(this.cfg.agentHomeDir, { recursive: true });
    const rawRoots = [
      this.cfg.workspaceRoot,
      this.cfg.agentHomeDir,
      os.tmpdir(),
      ...this.cfg.allowedRoots,
    ];
    const dedup = new Set<string>();
    for (const r of rawRoots) {
      if (!r || !r.trim()) continue;
      dedup.add(resolveLongestExistingRealPath(path.resolve(r)));
    }
    this.allowedRoots = [...dedup];

    const defaultBlocked = [
      path.join(this.cfg.hostDataDir, 'host.db'),
      path.join(this.cfg.hostDataDir, 'host.db-wal'),
      path.join(this.cfg.hostDataDir, 'host.db-shm'),
      path.join(this.cfg.hostDataDir, 'host.sqlite'),
      path.join(this.cfg.hostDataDir, 'host.sqlite-wal'),
      path.join(this.cfg.hostDataDir, 'host.sqlite-shm'),
      path.join(this.cfg.hostDataDir, '.vault-key'),
      path.join(this.cfg.hostDataDir, 'vault.key'),
    ];
    this.blockedPaths = [
      ...new Set(
        [...defaultBlocked, ...this.cfg.blockedPaths].map((p) => resolveLongestExistingRealPath(path.resolve(p))),
      ),
    ];
  }

  getWorkspaceRoot(): string {
    return this.cfg.workspaceRoot;
  }

  getGuiCapability(): HostGuiCapability {
    return detectHostGuiCapabilities(this.cfg.guiEnabled);
  }

  private assertNotDenied(resolvedPath: string): void {
    const abs = path.resolve(resolvedPath);
    if (process.platform !== 'win32') {
      for (const prefix of ALWAYS_DENIED_PREFIXES) {
        if (abs === prefix || abs.startsWith(prefix + '/')) {
          throw new BoxdError(403, 'path_forbidden', `Access denied to protected system path: ${abs}`);
        }
      }
      // Also handle macOS /private/etc/...
      if (abs.startsWith('/private/')) {
        const stripped = abs.slice('/private'.length);
        for (const prefix of ALWAYS_DENIED_PREFIXES) {
          if (stripped === prefix || stripped.startsWith(prefix + '/')) {
            throw new BoxdError(403, 'path_forbidden', `Access denied to protected system path: ${abs}`);
          }
        }
      }
    }
    for (const blocked of this.blockedPaths) {
      if (isSubPathOrSame(abs, blocked)) {
        throw new BoxdError(403, 'path_forbidden', `Access denied to protected Host file: ${path.basename(blocked)}`);
      }
    }
    const base = path.basename(abs).toLowerCase();
    if (
      base === '.vault-key' ||
      base === 'vault.key' ||
      base === 'host.db' ||
      base === 'host.db-wal' ||
      base === 'host.db-shm' ||
      base === 'host.sqlite' ||
      base === 'host.sqlite-wal' ||
      base === 'host.sqlite-shm'
    ) {
      throw new BoxdError(403, 'path_forbidden', `Access denied to protected Host credential/database file: ${base}`);
    }
  }

  resolvePath(inputPath: string): string {
    if (!inputPath || typeof inputPath !== 'string' || inputPath.includes('\0')) {
      throw new BoxdError(400, 'bad_request', 'Invalid path');
    }
    const trimmed = inputPath.trim();
    if (!trimmed) {
      throw new BoxdError(400, 'bad_request', 'Empty path');
    }

    let candidate: string;
    const normPosix = trimmed.replace(/\\/g, '/');

    if (normPosix === '/workspace' || normPosix.startsWith('/workspace/')) {
      if (path.resolve(this.cfg.workspaceRoot) === '/workspace' || (fs.existsSync(trimmed) && this.allowedRoots.some((r) => isSubPathOrSame(trimmed, r)))) {
        candidate = path.resolve(trimmed);
      } else {
        const rel = normPosix === '/workspace' ? '' : normPosix.slice('/workspace/'.length);
        candidate = path.resolve(this.cfg.workspaceRoot, rel);
      }
    } else if (normPosix === '/home/box' || normPosix.startsWith('/home/box/')) {
      if (path.resolve(this.cfg.agentHomeDir) === '/home/box' || (fs.existsSync(trimmed) && this.allowedRoots.some((r) => isSubPathOrSame(trimmed, r)))) {
        candidate = path.resolve(trimmed);
      } else {
        const rel = normPosix === '/home/box' ? '' : normPosix.slice('/home/box/'.length);
        candidate = path.resolve(this.cfg.agentHomeDir, rel);
      }
    } else if (path.isAbsolute(trimmed)) {
      candidate = path.resolve(trimmed);
    } else {
      candidate = path.resolve(this.cfg.workspaceRoot, trimmed);
    }

    const real = resolveLongestExistingRealPath(candidate);
    this.assertNotDenied(candidate);
    this.assertNotDenied(real);

    if (!this.cfg.fullFs) {
      const ok = this.allowedRoots.some((root) => isSubPathOrSame(real, root));
      if (!ok) {
        throw new BoxdError(
          403,
          'path_forbidden',
          `Path outside allowed host roots: ${trimmed}`,
        );
      }
    }
    return real;
  }

  private buildChildEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = sanitizeHostChildEnv(process.env);
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (!SCRUBBED_HOST_ENV_KEYS.includes(k) && !/^ROKBOT_.*(KEY|SECRET|TOKEN|PASSWORD)$/i.test(k)) {
          env[k] = String(v);
        }
      }
    }
    env.ROKBOT_WORKSPACE = this.cfg.workspaceRoot;
    env.ROKBOT_BOX_MODE = 'host';
    env.HOME = env.HOME || this.cfg.agentHomeDir;
    return env;
  }

  async health(_authenticated = true, _timeoutMs = 2500): Promise<Record<string, unknown>> {
    const gui = this.getGuiCapability();
    return {
      protocol: 'rokbot-box/v1',
      ready: true,
      mode: 'host',
      version: '0.1.0-host',
      os: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      startedAtMs: this.startedAtMs,
      workspaceRoot: this.cfg.workspaceRoot,
      fullFs: this.cfg.fullFs,
      fsRoots: this.allowedRoots,
      fork: null,
      services: {
        exec: { available: true },
        files: { available: true },
        window: { available: gui.available, backend: gui.backend, ...(gui.display ? { display: gui.display } : {}) },
        vnc: { available: this.cfg.vncAvailable },
      },
      limits: {
        maxOutputBytes: MAX_OUTPUT_BYTES_LIMIT,
        maxTimeoutMs: MAX_TIMEOUT_MS_LIMIT,
        maxChunkBytes: MAX_CHUNK_BYTES,
      },
    };
  }

  async exec(req: BoxdExecRequest): Promise<BoxdExecResult> {
    const id = req.id?.trim() || `hexec-${uuid().slice(0, 12)}`;
    const started = Date.now();
    const timeoutMs = Math.max(100, Math.min(MAX_TIMEOUT_MS_LIMIT, req.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    const maxOutputBytes = Math.max(1024, Math.min(MAX_OUTPUT_BYTES_LIMIT, req.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES));

    let cwd = this.cfg.workspaceRoot;
    if (req.cwd && req.cwd.trim()) {
      cwd = this.resolvePath(req.cwd);
    }
    fs.mkdirSync(cwd, { recursive: true });

    const env = this.buildChildEnv(req.env);
    let cmd: string;
    let args: string[];
    if (Array.isArray(req.cmd)) {
      if (req.cmd.length === 0) {
        return {
          id,
          stdout: '',
          stderr: 'Empty command array',
          stdoutBase64: false,
          stderrBase64: false,
          exitCode: -1,
          signal: null,
          timedOut: false,
          cancelled: false,
          truncated: false,
          durationMs: Date.now() - started,
        };
      }
      cmd = String(req.cmd[0]);
      args = req.cmd.slice(1).map(String);
    } else if (process.platform === 'win32') {
      cmd = process.env.ComSpec || 'cmd.exe';
      args = ['/c', String(req.cmd ?? '')];
    } else {
      cmd = '/bin/sh';
      args = ['-c', String(req.cmd ?? '')];
    }

    return await new Promise<BoxdExecResult>((resolve) => {
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let truncated = false;
      let timedOut = false;
      let cancelled = false;
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;

      let child: ChildProcess;
      try {
        child = spawn(cmd, args, {
          cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
      } catch (err) {
        resolve({
          id,
          stdout: '',
          stderr: err instanceof Error ? err.message : String(err),
          stdoutBase64: false,
          stderrBase64: false,
          exitCode: -1,
          signal: null,
          timedOut: false,
          cancelled: false,
          truncated: false,
          durationMs: Date.now() - started,
        });
        return;
      }

      this.runningExecs.set(id, child);
      (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = false;

      const finish = (exitCode: number | null, signal: NodeJS.Signals | null, errText?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        this.runningExecs.delete(id);
        cancelled = Boolean((child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled);
        if (errText && stderrBytes === 0) {
          stderrChunks.push(Buffer.from(errText, 'utf8'));
        }
        const outEnc = encodeStreamOutput(Buffer.concat(stdoutChunks));
        const errEnc = encodeStreamOutput(Buffer.concat(stderrChunks));
        resolve({
          id,
          stdout: outEnc.text,
          stderr: errEnc.text,
          stdoutBase64: outEnc.isBase64,
          stderrBase64: errEnc.isBase64,
          exitCode: exitCode ?? -1,
          signal: signal ? String(signal) : null,
          timedOut,
          cancelled,
          truncated,
          durationMs: Date.now() - started,
        });
      };

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child, 'SIGTERM');
        killTimer = setTimeout(() => killProcessGroup(child, 'SIGKILL'), 2000);
        killTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBytes >= maxOutputBytes) {
          truncated = true;
          return;
        }
        const remaining = maxOutputBytes - stdoutBytes;
        if (chunk.length > remaining) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += remaining;
          truncated = true;
        } else {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.length;
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBytes >= maxOutputBytes) {
          truncated = true;
          return;
        }
        const remaining = maxOutputBytes - stderrBytes;
        if (chunk.length > remaining) {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrBytes += remaining;
          truncated = true;
        } else {
          stderrChunks.push(chunk);
          stderrBytes += chunk.length;
        }
      });

      if (req.stdin) {
        try {
          child.stdin?.write(Buffer.from(req.stdin, 'base64'));
        } catch {
          // ignore broken pipe
        }
      }
      child.stdin?.end();

      child.on('error', (err) => {
        finish(-1, null, err.message);
      });

      child.on('close', (code, signal) => {
        finish(code, signal);
      });
    });
  }

  async *execStream(req: BoxdExecRequest, signal?: AbortSignal): AsyncIterable<Record<string, unknown>> {
    const id = req.id?.trim() || `hexec-${uuid().slice(0, 12)}`;
    const started = Date.now();
    const timeoutMs = Math.max(100, Math.min(MAX_TIMEOUT_MS_LIMIT, req.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    let cwd = this.cfg.workspaceRoot;
    if (req.cwd && req.cwd.trim()) {
      cwd = this.resolvePath(req.cwd);
    }
    fs.mkdirSync(cwd, { recursive: true });

    const env = this.buildChildEnv(req.env);
    let cmd: string;
    let args: string[];
    if (Array.isArray(req.cmd)) {
      cmd = String(req.cmd[0] ?? '');
      args = req.cmd.slice(1).map(String);
    } else if (process.platform === 'win32') {
      cmd = process.env.ComSpec || 'cmd.exe';
      args = ['/c', String(req.cmd ?? '')];
    } else {
      cmd = '/bin/sh';
      args = ['-c', String(req.cmd ?? '')];
    }

    const queue: Record<string, unknown>[] = [];
    let notify: (() => void) | null = null;
    let done = false;
    const push = (ev: Record<string, unknown>) => {
      queue.push(ev);
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    this.runningExecs.set(id, child);
    push({ type: 'start', id, pid: child.pid ?? 0 });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child, 'SIGTERM');
      const k = setTimeout(() => killProcessGroup(child, 'SIGKILL'), 2000);
      k.unref?.();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = true;
      killProcessGroup(child, 'SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => push({ type: 'stdout', data: chunk.toString('base64') }));
    child.stderr?.on('data', (chunk: Buffer) => push({ type: 'stderr', data: chunk.toString('base64') }));
    if (req.stdin) {
      try {
        child.stdin?.write(Buffer.from(req.stdin, 'base64'));
      } catch {
        // ignore
      }
    }
    child.stdin?.end();
    child.on('error', (err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.runningExecs.delete(id);
      done = true;
      push({ type: 'error', error: { code: 'internal', message: err.message } });
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.runningExecs.delete(id);
      const cancelled = Boolean((child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled);
      done = true;
      push({
        type: 'exit',
        exitCode: code ?? -1,
        signal: sig ? String(sig) : null,
        timedOut,
        cancelled,
        truncated: false,
        durationMs: Date.now() - started,
      });
    });

    try {
      while (!done || queue.length > 0) {
        if (queue.length > 0) {
          yield queue.shift()!;
        } else {
          await new Promise<void>((r) => {
            notify = r;
          });
        }
      }
    } finally {
      if (!done) {
        killProcessGroup(child, 'SIGTERM');
      }
    }
  }

  async cancelExec(id: string, signal: 'TERM' | 'KILL' = 'TERM'): Promise<{ ok: boolean }> {
    const child = this.runningExecs.get(id);
    if (!child) {
      throw new BoxdError(404, 'not_found', `Exec job not found: ${id}`);
    }
    (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = true;
    killProcessGroup(child, signal === 'KILL' ? 'SIGKILL' : 'SIGTERM');
    if (signal === 'TERM') {
      const k = setTimeout(() => killProcessGroup(child, 'SIGKILL'), 2000);
      k.unref?.();
    }
    return { ok: true };
  }

  async statFile(filePath: string, hash = false): Promise<Record<string, unknown>> {
    const resolved = this.resolvePath(filePath);
    if (!fs.existsSync(resolved)) {
      return { path: filePath, exists: false };
    }
    const st = fs.lstatSync(resolved);
    const out: Record<string, unknown> = {
      path: filePath,
      exists: true,
      type: statType(st),
      size: st.size,
      mode: formatOctalMode(st.mode),
      mtimeMs: Math.round(st.mtimeMs),
    };
    if (hash && st.isFile()) {
      out.sha256 = sha256Hex(fs.readFileSync(resolved));
    }
    return out;
  }

  async listFiles(dirPath: string, hidden = false): Promise<Record<string, unknown>> {
    const resolved = this.resolvePath(dirPath);
    if (!fs.existsSync(resolved)) {
      throw new BoxdError(404, 'not_found', `Directory not found: ${dirPath}`);
    }
    const st = fs.statSync(resolved);
    if (!st.isDirectory()) {
      throw new BoxdError(400, 'bad_request', `Not a directory: ${dirPath}`);
    }
    const names = fs.readdirSync(resolved).sort((a, b) => a.localeCompare(b));
    const entries: Record<string, unknown>[] = [];
    for (const name of names) {
      if (!hidden && name.startsWith('.')) continue;
      const full = path.join(resolved, name);
      try {
        const est = fs.lstatSync(full);
        entries.push({
          name,
          type: statType(est),
          size: est.size,
          mode: formatOctalMode(est.mode),
          mtimeMs: Math.round(est.mtimeMs),
        });
      } catch {
        // skip unreadable entry
      }
    }
    return { path: dirPath, entries };
  }

  async readFileChunk(
    filePath: string,
    offset = 0,
    length = 1048576,
  ): Promise<{
    path: string;
    offset: number;
    length: number;
    size: number;
    eof: boolean;
    data: string;
    sha256: string;
  }> {
    const resolved = this.resolvePath(filePath);
    if (!fs.existsSync(resolved)) {
      throw new BoxdError(404, 'not_found', `File not found: ${filePath}`);
    }
    const st = fs.statSync(resolved);
    if (!st.isFile()) {
      throw new BoxdError(400, 'bad_request', `Not a regular file: ${filePath}`);
    }
    const safeOffset = Math.max(0, Math.floor(offset));
    const safeLength = Math.max(1, Math.min(MAX_CHUNK_BYTES, Math.floor(length)));
    if (safeOffset >= st.size) {
      const empty = Buffer.alloc(0);
      return {
        path: filePath,
        offset: safeOffset,
        length: 0,
        size: st.size,
        eof: true,
        data: '',
        sha256: sha256Hex(empty),
      };
    }
    const toRead = Math.min(safeLength, st.size - safeOffset);
    const buf = Buffer.alloc(toRead);
    const fd = fs.openSync(resolved, 'r');
    try {
      fs.readSync(fd, buf, 0, toRead, safeOffset);
    } finally {
      fs.closeSync(fd);
    }
    return {
      path: filePath,
      offset: safeOffset,
      length: buf.length,
      size: st.size,
      eof: safeOffset + buf.length >= st.size,
      data: buf.toString('base64'),
      sha256: sha256Hex(buf),
    };
  }

  async writeFileChunk(params: {
    path: string;
    offset: number;
    data: string;
    sha256?: string;
    truncate?: boolean;
    mkdirs?: boolean;
    final?: boolean;
    fileSha256?: string;
  }): Promise<Record<string, unknown>> {
    const resolved = this.resolvePath(params.path);
    const buf = Buffer.from(params.data ?? '', 'base64');
    if (buf.length > MAX_CHUNK_BYTES) {
      throw new BoxdError(413, 'too_large', `Chunk exceeds ${MAX_CHUNK_BYTES} bytes`);
    }
    const chunkSha = sha256Hex(buf);
    if (params.sha256 && params.sha256.toLowerCase() !== chunkSha.toLowerCase()) {
      throw new BoxdError(409, 'checksum_mismatch', 'Chunk sha256 mismatch');
    }
    if (params.mkdirs !== false) {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    const safeOffset = Math.max(0, Math.floor(params.offset ?? 0));
    const existed = fs.existsSync(resolved);
    const fd = fs.openSync(resolved, existed ? 'r+' : 'w+');
    try {
      if (params.truncate) {
        fs.ftruncateSync(fd, safeOffset);
      }
      if (buf.length > 0) {
        fs.writeSync(fd, buf, 0, buf.length, safeOffset);
      }
      if (params.final) {
        fs.ftruncateSync(fd, safeOffset + buf.length);
      }
    } finally {
      fs.closeSync(fd);
    }
    const st = fs.statSync(resolved);
    const out: Record<string, unknown> = {
      path: params.path,
      offset: safeOffset,
      written: buf.length,
      size: st.size,
      sha256: chunkSha,
    };
    if (params.final && params.fileSha256) {
      const actual = createHash('sha256').update(fs.readFileSync(resolved)).digest('hex');
      if (actual.toLowerCase() !== params.fileSha256.toLowerCase()) {
        throw new BoxdError(409, 'checksum_mismatch', 'Final file sha256 mismatch');
      }
      out.fileSha256 = actual;
    }
    return out;
  }

  async mkdir(dirPath: string, parents = true): Promise<{ ok: boolean }> {
    const resolved = this.resolvePath(dirPath);
    fs.mkdirSync(resolved, { recursive: parents });
    return { ok: true };
  }

  async removeFile(filePath: string, recursive = false): Promise<{ ok: boolean }> {
    const resolved = this.resolvePath(filePath);
    if (this.allowedRoots.some((r) => path.resolve(r) === path.resolve(resolved))) {
      throw new BoxdError(403, 'path_forbidden', 'Cannot remove allowed root directory itself');
    }
    if (!fs.existsSync(resolved)) {
      throw new BoxdError(404, 'not_found', `Path not found: ${filePath}`);
    }
    fs.rmSync(resolved, { recursive, force: false });
    return { ok: true };
  }

  async screenInfo(): Promise<{ display: string; width: number; height: number }> {
    const gui = this.getGuiCapability();
    if (!gui.available) {
      throw new BoxdError(501, 'unsupported', 'Host GUI is unavailable on this machine (headless/disabled)');
    }
    if (gui.backend === 'macos') {
      try {
        const out = execFileSync(
          'osascript',
          ['-e', 'tell application "Finder" to get bounds of window of desktop'],
          { encoding: 'utf8', timeout: 3000 },
        ).trim();
        const nums = out.split(',').map((s) => Number(s.trim()));
        if (nums.length === 4 && nums.every(Number.isFinite)) {
          return { display: ':0', width: Math.max(1, nums[2]! - nums[0]!), height: Math.max(1, nums[3]! - nums[1]!) };
        }
      } catch {
        // fallback below
      }
      return { display: ':0', width: 1440, height: 900 };
    }
    if (gui.backend === 'x11' && gui.hasXdotool) {
      try {
        const out = execFileSync('xdotool', ['getdisplaygeometry'], { encoding: 'utf8', timeout: 3000 }).trim();
        const [w, h] = out.split(/\s+/).map(Number);
        if (w && h) return { display: gui.display || ':0', width: w, height: h };
      } catch {
        // fallback below
      }
    }
    return { display: gui.display || ':0', width: 1280, height: 800 };
  }

  async screenshot(
    format: 'png' | 'jpeg' = 'png',
    _quality = 80,
    _scale = 1,
  ): Promise<{ bytes: Buffer; contentType: string; width: number; height: number }> {
    const gui = this.getGuiCapability();
    if (!gui.available) {
      throw new BoxdError(501, 'unsupported', 'Host screenshot is unavailable on this machine (headless/disabled)');
    }
    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const tmpFile = path.join(os.tmpdir(), `rokbot-host-shot-${uuid()}.${ext}`);
    try {
      if (gui.backend === 'macos') {
        execFileSync('screencapture', ['-x', '-t', format === 'jpeg' ? 'jpg' : 'png', tmpFile], { timeout: 10_000 });
      } else if (gui.backend === 'x11') {
        if (gui.hasImport) {
          execFileSync('import', ['-window', 'root', tmpFile], { timeout: 10_000 });
        } else if (gui.hasScrot) {
          execFileSync('scrot', [tmpFile], { timeout: 10_000 });
        } else {
          throw new BoxdError(501, 'unsupported', 'No X11 screenshot tool (import/scrot) installed');
        }
      } else {
        throw new BoxdError(501, 'unsupported', 'Host screenshot not supported on this platform');
      }
      const bytes = fs.readFileSync(tmpFile);
      const info = await this.screenInfo().catch(() => ({ width: 1280, height: 800 }));
      return {
        bytes,
        contentType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
        width: info.width,
        height: info.height,
      };
    } catch (err) {
      if (err instanceof BoxdError) throw err;
      throw new BoxdError(503, 'unavailable', err instanceof Error ? err.message : 'Host screenshot failed');
    } finally {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
    }
  }

  async listWindows(): Promise<{ windows: Record<string, unknown>[] }> {
    const gui = this.getGuiCapability();
    if (!gui.available) {
      return { windows: [] };
    }
    if (gui.backend === 'macos') {
      try {
        const script =
          'tell application "System Events" to get name of every process whose background only is false';
        const out = execFileSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 3000 }).trim();
        const names = out ? out.split(',').map((s) => s.trim()).filter(Boolean) : [];
        return {
          windows: names.map((name, idx) => ({
            id: name,
            title: name,
            x: 0,
            y: 0,
            width: 1280,
            height: 800,
            focused: idx === 0,
          })),
        };
      } catch {
        return { windows: [] };
      }
    }
    if (gui.backend === 'x11' && gui.hasWmctrl) {
      try {
        const out = execFileSync('wmctrl', ['-lG'], { encoding: 'utf8', timeout: 3000 }).trim();
        const windows = out
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const parts = line.trim().split(/\s+/);
            return {
              id: parts[0] || '',
              x: Number(parts[2] || 0),
              y: Number(parts[3] || 0),
              width: Number(parts[4] || 0),
              height: Number(parts[5] || 0),
              title: parts.slice(7).join(' '),
              focused: false,
            };
          });
        return { windows };
      } catch {
        return { windows: [] };
      }
    }
    return { windows: [] };
  }

  async focusWindow(id: string): Promise<{ ok: boolean }> {
    const gui = this.getGuiCapability();
    if (!gui.available) {
      throw new BoxdError(501, 'unsupported', 'Host GUI is unavailable');
    }
    if (gui.backend === 'macos') {
      execFileSync(
        'osascript',
        ['-e', 'on run argv\n  tell application (item 1 of argv) to activate\nend run', '--', id],
        { timeout: 3000 },
      );
      return { ok: true };
    }
    if (gui.backend === 'x11' && gui.hasWmctrl) {
      execFileSync('wmctrl', ['-ia', id], { timeout: 3000 });
      return { ok: true };
    }
    throw new BoxdError(501, 'unsupported', 'Focusing windows is not supported on this Host');
  }

  async windowAction(
    route: string,
    body: Record<string, unknown> = {},
    method?: 'GET' | 'POST',
  ): Promise<Record<string, unknown>> {
    void method;
    const gui = this.getGuiCapability();
    if (route === '/v1/screen') {
      return await this.screenInfo();
    }
    if (route === '/v1/windows') {
      return await this.listWindows();
    }
    if (!gui.available) {
      throw new BoxdError(501, 'unsupported', `Host GUI action ${route} is unavailable (headless/disabled)`);
    }
    if (gui.backend === 'macos') {
      if (route === '/v1/keyboard/type') {
        execFileSync(
          'osascript',
          ['-e', 'on run argv\n  tell application "System Events" to keystroke (item 1 of argv)\nend run', '--', String(body.text ?? '')],
          { timeout: 5000 },
        );
        return { ok: true };
      }
      if (route === '/v1/keyboard/key') {
        const MAC_KEY_CODES: Record<string, number> = {
          return: 36,
          enter: 36,
          tab: 48,
          space: 49,
          backspace: 51,
          delete: 51,
          escape: 53,
          esc: 53,
          left: 123,
          right: 124,
          down: 125,
          up: 126,
        };
        const keys = Array.isArray(body.keys) ? body.keys.map(String) : [String(body.keys ?? '')];
        for (const k of keys) {
          const code = MAC_KEY_CODES[k.trim().toLowerCase()];
          if (code !== undefined) {
            execFileSync('osascript', ['-e', `tell application "System Events" to key code ${code}`], { timeout: 3000 });
          } else {
            execFileSync(
              'osascript',
              ['-e', 'on run argv\n  tell application "System Events" to keystroke (item 1 of argv)\nend run', '--', k],
              { timeout: 3000 },
            );
          }
        }
        return { ok: true };
      }
      if (gui.hasCliclick) {
        if (route === '/v1/mouse/move') {
          execFileSync('cliclick', [`m:${Math.round(Number(body.x ?? 0))},${Math.round(Number(body.y ?? 0))}`], { timeout: 3000 });
          return { ok: true };
        }
        if (route === '/v1/mouse/click' || route === '/v1/mouse/double') {
          const verb = route === '/v1/mouse/double' ? 'dc' : body.button === 'right' ? 'rc' : 'c';
          execFileSync('cliclick', [`${verb}:${Math.round(Number(body.x ?? 0))},${Math.round(Number(body.y ?? 0))}`], { timeout: 3000 });
          return { ok: true };
        }
      }
      throw new BoxdError(501, 'unsupported', `Host macOS action ${route} requires Accessibility/cliclick`);
    }
    if (gui.backend === 'x11' && gui.hasXdotool) {
      if (route === '/v1/mouse/move') {
        execFileSync('xdotool', ['mousemove', String(Math.round(Number(body.x ?? 0))), String(Math.round(Number(body.y ?? 0)))], { timeout: 3000 });
        return { ok: true };
      }
      if (route === '/v1/mouse/click' || route === '/v1/mouse/double') {
        const btn = body.button === 'right' ? '3' : body.button === 'middle' ? '2' : '1';
        const args = ['mousemove', String(Math.round(Number(body.x ?? 0))), String(Math.round(Number(body.y ?? 0))), 'click'];
        if (route === '/v1/mouse/double') args.push('--repeat', '2');
        args.push(btn);
        execFileSync('xdotool', args, { timeout: 3000 });
        return { ok: true };
      }
      if (route === '/v1/keyboard/type') {
        execFileSync('xdotool', ['type', '--delay', String(Number(body.delayMs ?? 12)), '--', String(body.text ?? '')], { timeout: 5000 });
        return { ok: true };
      }
      if (route === '/v1/keyboard/key') {
        const keys = Array.isArray(body.keys) ? body.keys.map(String) : [String(body.keys ?? '')];
        execFileSync('xdotool', ['key', '--', ...keys], { timeout: 3000 });
        return { ok: true };
      }
    }
    throw new BoxdError(501, 'unsupported', `Host GUI action ${route} is not supported`);
  }

  async clipboardGet(): Promise<{ text: string }> {
    try {
      if (process.platform === 'darwin') {
        return { text: execFileSync('pbpaste', [], { encoding: 'utf8', timeout: 2000 }) };
      }
      if (process.platform === 'linux') {
        if (commandExists('xclip')) {
          return { text: execFileSync('xclip', ['-selection', 'clipboard', '-o'], { encoding: 'utf8', timeout: 2000 }) };
        }
        if (commandExists('xsel')) {
          return { text: execFileSync('xsel', ['--clipboard', '--output'], { encoding: 'utf8', timeout: 2000 }) };
        }
      }
      if (process.platform === 'win32') {
        return { text: execFileSync('powershell', ['-NoProfile', '-Command', 'Get-Clipboard'], { encoding: 'utf8', timeout: 3000 }) };
      }
    } catch {
      return { text: '' };
    }
    throw new BoxdError(501, 'unsupported', 'Clipboard unavailable on this Host');
  }

  async clipboardSet(text: string): Promise<{ ok: boolean }> {
    try {
      if (process.platform === 'darwin') {
        execFileSync('pbcopy', [], { input: text, timeout: 2000 });
        return { ok: true };
      }
      if (process.platform === 'linux') {
        if (commandExists('xclip')) {
          execFileSync('xclip', ['-selection', 'clipboard', '-i'], { input: text, timeout: 2000 });
          return { ok: true };
        }
        if (commandExists('xsel')) {
          execFileSync('xsel', ['--clipboard', '--input'], { input: text, timeout: 2000 });
          return { ok: true };
        }
      }
      if (process.platform === 'win32') {
        execFileSync('powershell', ['-NoProfile', '-Command', 'Set-Clipboard -Value ([Console]::In.ReadToEnd())'], {
          input: text,
          timeout: 3000,
        });
        return { ok: true };
      }
    } catch (err) {
      throw new BoxdError(503, 'unavailable', err instanceof Error ? err.message : 'Clipboard write failed');
    }
    throw new BoxdError(501, 'unsupported', 'Clipboard unavailable on this Host');
  }

  async setTimezone(timezone: string): Promise<{ ok: boolean; timezone: string }> {
    // Never mutate the deployment machine OS timezone
    this.timezone = timezone;
    return { ok: true, timezone: this.timezone };
  }

  async doctor(): Promise<Record<string, unknown>> {
    const gui = this.getGuiCapability();
    return {
      ok: true,
      mode: 'host',
      os: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      cpus: os.cpus().length,
      memoryTotalBytes: os.totalmem(),
      memoryFreeBytes: os.freemem(),
      workspaceRoot: this.cfg.workspaceRoot,
      agentHomeDir: this.cfg.agentHomeDir,
      allowedRoots: this.allowedRoots,
      fullFs: this.cfg.fullFs,
      gui,
      vncAvailable: this.cfg.vncAvailable,
      timezone: this.timezone,
    };
  }

  async createFork(_opts?: { name?: string; gui?: boolean; width?: number; height?: number }): Promise<BoxdFork> {
    throw new BoxdError(501, 'unsupported', 'Forks are only supported in remote boxd mode');
  }

  async listForks(): Promise<{ forks: BoxdFork[] }> {
    return { forks: [] };
  }

  async deleteFork(_id: number, _purge = false): Promise<{ ok: boolean }> {
    throw new BoxdError(501, 'unsupported', 'Forks are only supported in remote boxd mode');
  }

  async parkFork(_id: number, _parked = true): Promise<BoxdFork & { parked?: boolean }> {
    return { ok: true, parked: false } as unknown as BoxdFork & { parked?: boolean };
  }
}
