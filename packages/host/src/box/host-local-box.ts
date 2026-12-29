import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex, uuid } from '../util/ids.js';
import { BoxdError, type BoxdExecRequest, type BoxdExecResult, type BoxdFork } from './boxd-types.js';
import { classifyShellCommandSafety, resolveHostSandboxMode, sandboxRuntimePath, wrapCommandWithOsSandbox } from './os-sandbox.js';
import {
  clearHostGuiCapabilityCache,
  createHostOsDriver,
  detectHostGuiCapabilities,
  MODIFIER_KEYS,
  type HostGuiCapability,
  type HostOsDriver,
} from './host-os-drivers.js';

export { clearHostGuiCapabilityCache, detectHostGuiCapabilities, type HostGuiCapability };

export interface BoxClientLike {
  health(authenticated?: boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  exec(req: BoxdExecRequest, signal?: AbortSignal): Promise<BoxdExecResult>;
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
    logicalWidth?: number;
    logicalHeight?: number;
    scaleFactor?: number;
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

export interface HostIsolatedParentGuard {
  parentRoot: string;
  exceptSubtree: string;
  alsoAllowSubtree?: string;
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
  isolatedParentGuards?: HostIsolatedParentGuard[];
  osDriver?: HostOsDriver;
}

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES_LIMIT = 16 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 45_000;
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

export function isSubPathOrSame(candidate: string, root: string): boolean {
  const normCand = path.resolve(candidate);
  const normRoot = path.resolve(root);
  if (process.platform === 'win32') {
    const c = normCand.toLowerCase();
    const r = normRoot.toLowerCase();
    return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  }
  return normCand === normRoot || normCand.startsWith(normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep);
}

export function resolveLongestExistingRealPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const parts: string[] = [];
  let cur = abs;
  while (true) {
    // existsSync follows links and mistakes a dangling link for an absent file.
    // Never let mkdir/open follow such a link to create a target outside the root.
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st) {
      try {
        const real = fs.realpathSync.native(cur);
        return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
      } catch {
        throw new BoxdError(403, 'path_forbidden', 'Access denied to unresolved filesystem entry');
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    parts.push(path.basename(cur));
    cur = parent;
  }
}

export function assertNotProtectedHostPath(resolvedPath: string, blockedPaths: readonly string[] = []): void {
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
  for (const blocked of blockedPaths) {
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
  readonly workspaceRealRoot: string;
  private readonly allowedRoots: string[];
  private readonly blockedPaths: string[];
  private readonly isolatedParentGuards: HostIsolatedParentGuard[];
  private driver?: HostOsDriver;
  private pendingOperations = 0;
  private retired = false;
  private timezone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  private readonly startedAtMs = Date.now();

  constructor(
    private readonly cfg: HostLocalBoxConfig,
    private onIdle?: () => void,
  ) {
    this.driver = cfg.osDriver;
    fs.mkdirSync(this.cfg.workspaceRoot, { recursive: true });
    fs.mkdirSync(this.cfg.agentHomeDir, { recursive: true });
    this.workspaceRealRoot = resolveLongestExistingRealPath(this.cfg.workspaceRoot);
    const rawRoots = [
      this.cfg.agentHomeDir,
      ...this.cfg.allowedRoots,
    ];
    const dedup = new Set([this.workspaceRealRoot]);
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
    this.isolatedParentGuards = (this.cfg.isolatedParentGuards ?? []).map((g) => ({
      parentRoot: resolveLongestExistingRealPath(path.resolve(g.parentRoot)),
      exceptSubtree: resolveLongestExistingRealPath(path.resolve(g.exceptSubtree)),
      ...(g.alsoAllowSubtree
        ? { alsoAllowSubtree: resolveLongestExistingRealPath(path.resolve(g.alsoAllowSubtree)) }
        : {}),
    }));
  }

  // Capability probes and filesystem-only clients need no OS helper processes.
  private get osDriver(): HostOsDriver {
    this.assertAvailable();
    return this.driver ??= createHostOsDriver();
  }

  private assertAvailable(): void {
    if (this.retired && !this.pendingOperations) {
      throw new BoxdError(503, 'unavailable', 'Host client has been released');
    }
  }

  get released(): boolean { return this.retired; }

  get busy(): boolean {
    return this.runningExecs.size > 0 || this.pendingOperations > 0;
  }

  /** Explicit invalidation removes the cache entry immediately. Keep the
   * underlying driver alive until outstanding calls and execs have drained. */
  disposeWhenIdle(): void {
    this.retired = true;
    this.onIdle = undefined;
    this.notifyIdle();
  }

  private notifyIdle(): void {
    if (this.busy) return;
    if (this.retired) {
      const driver = this.driver;
      this.driver = undefined;
      try {
        driver?.dispose?.();
      } catch {
        // A helper that already exited must not prevent an exec from settling.
      }
    } else {
      this.onIdle?.();
    }
  }

  /** A multi-step tool can await a settle delay between two driver calls. */
  async withOperation<T>(run: () => Promise<T>): Promise<T> {
    this.assertAvailable();
    this.pendingOperations++;
    try {
      return await run();
    } finally {
      this.pendingOperations--;
      this.notifyIdle();
    }
  }

  private withDriver<T>(run: (driver: HostOsDriver) => Promise<T>): Promise<T> {
    return this.withOperation(() => run(this.osDriver));
  }

  getWorkspaceRoot(): string {
    return this.cfg.workspaceRoot;
  }

  /** Batch tools are restricted to the pinned workspace, even with fullFs or extra roots. */
  resolveWorkspaceFile(input: string, openedFd?: number): string {
    const name = input.replace(/\\/g, '/');
    const root = this.workspaceRealRoot;
    let target: string;
    if (path.isAbsolute(name) && isSubPathOrSame(name, this.cfg.workspaceRoot)) {
      target = path.resolve(root, path.relative(this.cfg.workspaceRoot, name));
    } else if (name.startsWith('/workspace/')) {
      target = path.resolve(root, name.slice('/workspace/'.length));
    } else {
      target = path.resolve(root, name);
    }
    if (!isSubPathOrSame(target, root) || target === root || this.checkPath(target, input) !== target) {
      throw new BoxdError(403, 'path_forbidden', 'Expected a workspace file without symlinks');
    }
    const st = fs.lstatSync(target, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink > 1)) {
      throw new BoxdError(403, 'path_forbidden', 'Expected a regular workspace file without links');
    }
    if (openedFd !== undefined) {
      // Revalidate the opened inode before reading or truncating, including
      // platforms where O_NOFOLLOW is unavailable.
      const opened = fs.fstatSync(openedFd);
      if (!st || opened.nlink !== 1 || opened.dev !== st.dev || opened.ino !== st.ino) {
        throw new BoxdError(403, 'path_forbidden', 'Workspace file changed while opening');
      }
    }
    return target;
  }

  /** Undo only directories this call created, and only while they remain empty. */
  createWorkspaceParents(filePath: string): (() => void) | undefined {
    const parent = path.dirname(this.resolveWorkspaceFile(filePath));
    const first = fs.mkdirSync(parent, { recursive: true });
    if (!first) return;
    return () => {
      for (let dir = parent; isSubPathOrSame(dir, first); dir = path.dirname(dir)) {
        if (this.checkPath(dir, dir) !== dir) throw new Error('Workspace directory changed');
        fs.rmdirSync(dir);
        if (dir === first) break;
      }
    };
  }

  getAllowedRoots(): readonly string[] {
    return this.allowedRoots;
  }

  getOsDriver(): HostOsDriver {
    return this.osDriver;
  }

  getGuiCapability(): HostGuiCapability {
    return this.osDriver.getCapabilities(this.cfg.guiEnabled);
  }

  private assertNotDenied(resolvedPath: string): void {
    assertNotProtectedHostPath(resolvedPath, this.blockedPaths);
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

    return this.checkPath(candidate, trimmed);
  }

  private checkPath(candidate: string, trimmed: string): string {
    const real = resolveLongestExistingRealPath(candidate);
    this.assertNotDenied(candidate);
    this.assertNotDenied(real);

    if (!this.cfg.fullFs) {
      for (const guard of this.isolatedParentGuards) {
        if (
          isSubPathOrSame(real, guard.parentRoot) &&
          !isSubPathOrSame(real, guard.exceptSubtree) &&
          (!guard.alsoAllowSubtree || !isSubPathOrSame(real, guard.alsoAllowSubtree))
        ) {
          throw new BoxdError(
            403,
            'path_forbidden',
            `Path outside isolated bot workspace: ${trimmed}`,
          );
        }
      }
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

  private buildChildEnv(extra: Record<string, string> | undefined, confined: boolean): NodeJS.ProcessEnv {
    // A scoped child should not inherit Host credentials or a user-level startup script.
    const env: NodeJS.ProcessEnv = confined
      ? { PATH: process.env.PATH, LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, TZ: process.env.TZ }
      : sanitizeHostChildEnv(process.env);
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (!SCRUBBED_HOST_ENV_KEYS.includes(k) && !/^ROKBOT_.*(KEY|SECRET|TOKEN|PASSWORD)$/i.test(k)) {
          env[k] = String(v);
        }
      }
    }
    env.ROKBOT_WORKSPACE = this.cfg.workspaceRoot;
    env.ROKBOT_BOX_MODE = 'host';
    if (confined) {
      // Keep temporary files private to this agent. Ignore session overrides of these
      // paths and dynamic loader variables that could affect the sandbox launcher.
      const home = this.resolvePath('/home/box');
      env.PATH = sandboxRuntimePath(env.PATH);
      env.HOME = home;
      env.TMPDIR = env.TMP = env.TEMP = home;
      for (const key of Object.keys(env)) {
        if (/^(?:DYLD_|LD_|GCONV_PATH$|GLIBC_TUNABLES$)/.test(key)) delete env[key];
      }
    } else {
      env.HOME ||= this.cfg.agentHomeDir;
    }
    return env;
  }

  /** All local launches, including managed jobs, use the same roots, environment and OS policy. */
  prepareExec(req: BoxdExecRequest, opts: { managed?: boolean } = {}) {
    const cwd = this.resolvePath(req.cwd?.trim() || this.cfg.workspaceRoot);
    const argv = Array.isArray(req.cmd)
      ? req.cmd.map(String)
      : process.platform === 'win32'
        ? [process.env.ComSpec || 'cmd.exe', '/c', req.cmd]
        : ['/bin/sh', '-c', req.cmd];
    if (!argv[0]) throw new BoxdError(400, 'bad_request', 'Empty command array');
    const mode = req.sandbox ??
      (resolveHostSandboxMode() === 'off' &&
       process.env.ROKBOT_HOST_SANDBOX_AUTO_READONLY === '1' &&
       typeof req.cmd === 'string' && classifyShellCommandSafety(req.cmd).readOnly
        ? 'read-only'
        : undefined);
    // Roots were canonicalized when the client was created. Never follow a root
    // replaced with a symlink between launches into a newly granted directory.
    if (!this.cfg.fullFs && this.allowedRoots.some((r) => resolveLongestExistingRealPath(r) !== r)) {
      throw new BoxdError(403, 'path_forbidden', 'Workspace access denied: allowed root changed');
    }
    const wrapped = wrapCommandWithOsSandbox(argv[0], argv.slice(1), {
      mode,
      workspaceRoot: this.resolvePath(this.cfg.workspaceRoot),
      allowedRoots: this.allowedRoots,
      blockedPaths: this.blockedPaths,
      fullFs: this.cfg.fullFs,
    });
    const env = this.buildChildEnv(req.env, wrapped.applied);
    // Managed jobs report spawn failure for an explicit nonexistent cwd.
    if (!opts.managed || !req.cwd || cwd === this.resolvePath(this.cfg.workspaceRoot)) fs.mkdirSync(cwd, { recursive: true });
    return { cmd: wrapped.cmd, args: wrapped.args, cwd, env };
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

  async exec(req: BoxdExecRequest, signal?: AbortSignal): Promise<BoxdExecResult> {
    const id = req.id?.trim() || `hexec-${uuid().slice(0, 12)}`;
    const started = Date.now();
    const timeoutMs = Math.max(100, Math.min(MAX_TIMEOUT_MS_LIMIT, req.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    const maxOutputBytes = Math.max(1024, Math.min(MAX_OUTPUT_BYTES_LIMIT, req.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES));

    if (signal?.aborted) {
      return {
        id,
        stdout: '',
        stderr: 'Command aborted before launch',
        stdoutBase64: false,
        stderrBase64: false,
        exitCode: -1,
        signal: null,
        timedOut: false,
        cancelled: true,
        truncated: false,
        durationMs: Date.now() - started,
      };
    }

    if (Array.isArray(req.cmd) && req.cmd.length === 0) {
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
    const { cmd, args, cwd, env } = this.prepareExec(req);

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

      const onExternalAbort = () => {
        if (settled) return;
        (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = true;
        killProcessGroup(child, 'SIGTERM');
        if (!killTimer) {
          killTimer = setTimeout(() => killProcessGroup(child, 'SIGKILL'), 2000);
          killTimer.unref?.();
        }
      };
      if (signal) {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      const finish = (exitCode: number | null, signalName: NodeJS.Signals | null, errText?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (signal) signal.removeEventListener('abort', onExternalAbort);
        this.runningExecs.delete(id);
        this.notifyIdle();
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
          signal: signalName ? String(signalName) : null,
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
    const { cmd, args, cwd, env } = this.prepareExec(req);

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
      this.notifyIdle();
      done = true;
      push({ type: 'error', error: { code: 'internal', message: err.message } });
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.runningExecs.delete(id);
      this.notifyIdle();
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
    workspaceOnly = false,
  ): Promise<{
    path: string;
    offset: number;
    length: number;
    size: number;
    eof: boolean;
    data: string;
    sha256: string;
  }> {
    const resolved = workspaceOnly ? this.resolveWorkspaceFile(filePath) : this.resolvePath(filePath);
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
    const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (workspaceOnly) this.resolveWorkspaceFile(resolved, fd);
      const read = fs.readSync(fd, buf, 0, toRead, safeOffset);
      if (workspaceOnly && read !== toRead) throw new BoxdError(409, 'short_read', 'Incomplete workspace read');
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
    workspaceOnly?: boolean;
  }): Promise<Record<string, unknown>> {
    const resolved = params.workspaceOnly ? this.resolveWorkspaceFile(params.path) : this.resolvePath(params.path);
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
    const fd = fs.openSync(resolved, fs.constants.O_RDWR | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (params.workspaceOnly) this.resolveWorkspaceFile(resolved, fd);
      if (params.truncate) {
        fs.ftruncateSync(fd, safeOffset);
      }
      if (buf.length > 0) {
        const written = fs.writeSync(fd, buf, 0, buf.length, safeOffset);
        if (params.workspaceOnly && written !== buf.length) throw new BoxdError(409, 'short_write', 'Incomplete workspace write');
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

  async removeFile(filePath: string, recursive = false, workspaceOnly = false): Promise<{ ok: boolean }> {
    const resolved = workspaceOnly ? this.resolveWorkspaceFile(filePath) : this.resolvePath(filePath);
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
    try {
      const displays = await this.withDriver((driver) => driver.getDisplays());
      const primary = displays.find((d) => d.isPrimary) ?? displays[0];
      if (primary) {
        return {
          display: gui.display || primary.id || ':0',
          width: primary.width,
          height: primary.height,
        };
      }
    } catch {
      // fallback below
    }
    return { display: gui.display || ':0', width: 1280, height: 800 };
  }

  async screenshot(
    format: 'png' | 'jpeg' = 'png',
    quality = 80,
    scale = 1,
  ): Promise<{
    bytes: Buffer;
    contentType: string;
    width: number;
    height: number;
    logicalWidth?: number;
    logicalHeight?: number;
    scaleFactor?: number;
  }> {
    const gui = this.getGuiCapability();
    if (!gui.available) {
      throw new BoxdError(501, 'unsupported', 'Host screenshot is unavailable on this machine (headless/disabled)');
    }
    try {
      const shot = await this.withDriver((driver) => driver.screenshot({ format, quality, scale }));
      return {
        bytes: shot.bytes,
        contentType: shot.contentType,
        width: shot.width,
        height: shot.height,
        logicalWidth: shot.logicalWidth,
        logicalHeight: shot.logicalHeight,
        scaleFactor: shot.scaleFactor,
      };
    } catch (err) {
      if (err instanceof BoxdError) throw err;
      throw new BoxdError(503, 'unavailable', err instanceof Error ? err.message : 'Host screenshot failed');
    }
  }

  async listWindows(): Promise<{ windows: Record<string, unknown>[] }> {
    const gui = this.getGuiCapability();
    if (!gui.available) {
      return { windows: [] };
    }
    try {
      const windows = await this.withDriver((driver) => driver.listWindows());
      return { windows: windows as unknown as Record<string, unknown>[] };
    } catch {
      return { windows: [] };
    }
  }

  async focusWindow(id: string): Promise<{ ok: boolean }> {
    const gui = this.getGuiCapability();
    if (!gui.available) {
      throw new BoxdError(501, 'unsupported', 'Host GUI is unavailable');
    }
    const ok = await this.withDriver((driver) => driver.focusWindow({ windowId: id, appName: id, title: id }));
    return { ok };
  }

  async windowAction(
    route: string,
    body: Record<string, unknown> = {},
    method?: 'GET' | 'POST',
  ): Promise<Record<string, unknown>> {
    void method;
    return this.withDriver(() => this.performWindowAction(route, body));
  }

  private async performWindowAction(route: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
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

    try {
      if (route === '/v1/windows/active') {
        return { window: await this.osDriver.getActiveWindow() };
      }
      if (route === '/v1/ui_tree') {
        return await this.osDriver.getUiTree({
          maxDepth: typeof body.maxDepth === 'number' ? body.maxDepth : undefined,
          maxNodes: typeof body.maxNodes === 'number' ? body.maxNodes : undefined,
        });
      }
      if (route === '/v1/app/launch') {
        return await this.osDriver.launchApp({
          appName: typeof body.appName === 'string' ? body.appName : undefined,
          path: typeof body.path === 'string' ? body.path : undefined,
          args: Array.isArray(body.args) ? body.args.map(String) : undefined,
        });
      }
      if (route === '/v1/open_url') {
        return await this.osDriver.openUrl(String(body.url ?? ''));
      }
      if (route === '/v1/mouse/move') {
        await this.osDriver.executeInput({
          type: 'mouseMove',
          x: Number(body.x ?? 0),
          y: Number(body.y ?? 0),
        });
        return { ok: true };
      }
      if (route === '/v1/mouse/click' || route === '/v1/mouse/double') {
        const button = body.button === 'right' ? 'right' : body.button === 'middle' ? 'middle' : 'left';
        const rawCount = route === '/v1/mouse/double' ? 2 : Number(body.count ?? body.clickCount ?? 1);
        const clickCount: 1 | 2 | 3 = rawCount >= 3 ? 3 : rawCount === 2 ? 2 : 1;
        await this.osDriver.executeInput({
          type: 'mouseClick',
          x: Number(body.x ?? 0),
          y: Number(body.y ?? 0),
          button,
          clickCount,
        });
        return { ok: true };
      }
      if (route === '/v1/mouse/drag') {
        const button = body.button === 'right' ? 'right' : 'left';
        const durationMs =
          typeof body.durationMs === 'number' && Number.isFinite(body.durationMs) ? body.durationMs : 250;
        await this.osDriver.executeInput({
          type: 'mouseDrag',
          fromX: Number(body.fromX ?? 0),
          fromY: Number(body.fromY ?? 0),
          toX: Number(body.toX ?? 0),
          toY: Number(body.toY ?? 0),
          button,
          durationMs,
        });
        return { ok: true };
      }
      if (route === '/v1/mouse/scroll') {
        await this.osDriver.executeInput({
          type: 'mouseScroll',
          x: Number(body.x ?? 0),
          y: Number(body.y ?? 0),
          deltaX: Number(body.dx ?? body.deltaX ?? 0),
          deltaY: Number(body.dy ?? body.deltaY ?? 0),
        });
        return { ok: true };
      }
      if (route === '/v1/keyboard/type') {
        const res = await this.osDriver.executeInput({
          type: 'typeText',
          text: String(body.text ?? ''),
          delayMs: typeof body.delayMs === 'number' ? body.delayMs : 0,
        });
        return { ok: true, ...(res.method ? { method: res.method } : {}) };
      }
      if (route === '/v1/keyboard/hotkey') {
        const keys = Array.isArray(body.keys) ? body.keys.map(String) : [String(body.keys ?? '')];
        await this.osDriver.executeInput(
          { type: 'hotkey', keys },
          { allowDangerous: body.allowDangerous === true },
        );
        return { ok: true };
      }
      if (route === '/v1/keyboard/key') {
        const keys = Array.isArray(body.keys) ? body.keys.map(String).filter(Boolean) : [String(body.keys ?? '')].filter(Boolean);
        if (keys.length === 0) {
          throw new BoxdError(400, 'bad_request', 'keys is required');
        }
        const hasModifierPrefix = keys.length > 1 && keys.slice(0, -1).every((k) => MODIFIER_KEYS.has(k.trim().toLowerCase()));
        if (hasModifierPrefix) {
          await this.osDriver.executeInput(
            { type: 'hotkey', keys },
            { allowDangerous: body.allowDangerous === true },
          );
          return { ok: true };
        }
        for (const k of keys) {
          try {
            await this.osDriver.executeInput(
              { type: 'hotkey', keys: [k] },
              { allowDangerous: body.allowDangerous === true },
            );
          } catch {
            if (k.length === 1) {
              await this.osDriver.executeInput({ type: 'typeText', text: k, delayMs: 0 });
            } else {
              throw new Error(`Unsupported key name: ${k}`);
            }
          }
        }
        return { ok: true };
      }
    } catch (err) {
      if (err instanceof BoxdError) throw err;
      throw new BoxdError(503, 'unavailable', err instanceof Error ? err.message : `Host GUI action ${route} failed`);
    }

    throw new BoxdError(501, 'unsupported', `Host GUI action ${route} is not supported`);
  }

  async clipboardGet(): Promise<{ text: string }> {
    return await this.withDriver((driver) => driver.clipboardGet());
  }

  async clipboardSet(text: string): Promise<{ ok: boolean }> {
    try {
      return await this.withDriver((driver) => driver.clipboardSet(text));
    } catch (err) {
      throw new BoxdError(503, 'unavailable', err instanceof Error ? err.message : 'Clipboard write failed');
    }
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
