import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

export interface TryCuaMcpToolSpec {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface TryCuaCallResult {
  ok: boolean;
  tool: string;
  text?: string;
  structured?: Record<string, unknown>;
  screenshotBase64?: string;
  mimeType?: 'image/png' | 'image/jpeg';
  width?: number;
  height?: number;
  logicalWidth?: number;
  logicalHeight?: number;
  isError?: boolean;
  error?: string;
}

export interface TryCuaDriverClientOptions {
  spawnImpl?: typeof spawn;
  extraArgs?: string[];
  initTimeoutMs?: number;
  defaultTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * Tools hard-blocked for safety & license hygiene:
 * - `install_extension` downloads AGPL-3.0 OmniParser weights.
 * - Daemon self-modification / recording tools must not be triggered by agents directly.
 */
export const TRYCUA_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  'install_extension',
  'install_ffmpeg',
  'update',
  'set_config',
  'revoke',
  'stop',
  'start_recording',
  'stop_recording',
  'replay_trajectory',
]);

export const TRYCUA_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'list_apps',
  'list_windows',
  'get_window_state',
  'get_desktop_state',
  'get_screen_size',
  'get_cursor_position',
  'check_permissions',
  'health_report',
  'verify_state',
  'zoom',
  'get_browser_state',
  'page',
  'get_guide',
  'list_sessions',
  'get_session',
  'get_config',
  'get_agent_cursor_state',
  'get_recording_state',
  'check_for_update',
  'list_tools',
  'describe_tool',
]);

export function isTryCuaToolBlocked(toolName: string): boolean {
  const clean = toolName.trim();
  return !clean || TRYCUA_BLOCKED_TOOLS.has(clean);
}

export function isTryCuaToolReadOnly(toolName: string, args?: Record<string, unknown>): boolean {
  const clean = toolName.trim();
  if (!clean || TRYCUA_BLOCKED_TOOLS.has(clean)) return false;
  if (TRYCUA_READ_ONLY_TOOLS.has(clean)) return true;

  // Packed v0.87+ MCP surface: treat observation-only calls as read-only.
  const a = args ?? {};
  if (clean === 'computer') {
    const hasActions = Array.isArray(a.actions) && a.actions.length > 0;
    const hasStop = a.stop === true;
    return !hasActions && !hasStop;
  }
  if (clean === 'apps') {
    const hasLaunch = typeof a.launch === 'string' && a.launch.trim().length > 0;
    const hasFocus = a.focus === true;
    return !hasLaunch && !hasFocus;
  }
  if (clean === 'browser') {
    const hasSteps = Array.isArray(a.steps) && a.steps.length > 0;
    return !hasSteps;
  }

  return false;
}

function isExecutableFile(candidate: string): boolean {
  if (!candidate) return false;
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function findTryCuaDriverBinary(extraCandidates?: string[]): string | null {
  const disabled = String(process.env.ROKBOT_CUA_DRIVER_DISABLE ?? '').trim().toLowerCase();
  if (disabled === '1' || disabled === 'true') return null;

  const home = os.homedir();
  const exeName = process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver';
  const candidates: string[] = [];

  if (process.env.ROKBOT_CUA_DRIVER_BIN) {
    candidates.push(process.env.ROKBOT_CUA_DRIVER_BIN);
  }
  if (Array.isArray(extraCandidates)) {
    for (const c of extraCandidates) {
      if (c) candidates.push(c);
    }
  }

  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      path.join(home, 'Applications', 'CuaDriver.app', 'Contents', 'MacOS', 'cua-driver'),
      path.join(home, '.local', 'bin', 'cua-driver'),
      '/opt/homebrew/bin/cua-driver',
      '/usr/local/bin/cua-driver',
    );
  } else if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    const userProfile = process.env.USERPROFILE ?? home;
    candidates.push(
      path.join(localAppData, 'cua-driver', 'cua-driver.exe'),
      path.join(userProfile, '.local', 'bin', 'cua-driver.exe'),
    );
  } else {
    candidates.push(
      path.join(home, '.local', 'bin', 'cua-driver'),
      '/usr/local/bin/cua-driver',
    );
  }

  const rawPath = process.env.PATH ?? '';
  if (rawPath) {
    for (const dir of rawPath.split(path.delimiter)) {
      const trimmed = dir.trim();
      if (trimmed) candidates.push(path.join(trimmed, exeName));
    }
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = candidate.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    if (isExecutableFile(normalized)) return normalized;
  }
  return null;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

function createAbortError(message = 'cua-driver call aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function sanitizeStructured(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === 'screenshotBase64' || k === 'dataUrl') continue;
    out[k] = v;
  }
  return out;
}

function asFiniteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

const MAX_STDERR_CHARS = 4096;
export const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_INIT_TIMEOUT_MS = 12_000;
const DEFAULT_CALL_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_IMAGE_DIM = 1440;
const DEFAULT_KILL_GRACE_MS = 1_500;

function terminateTryCuaChild(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
  graceMs = DEFAULT_KILL_GRACE_MS,
): void {
  try {
    if (child.stdin && !child.stdin.destroyed) child.stdin.end();
  } catch {
    // ignore
  }
  let exited = child.exitCode != null || child.signalCode != null;
  if (exited) return;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const onExit = () => {
    exited = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };
  child.once('exit', onExit);
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  if (!exited && child.exitCode == null && child.signalCode == null) {
    killTimer = setTimeout(() => {
      killTimer = null;
      child.removeListener?.('exit', onExit);
      if (!exited && child.exitCode == null && child.signalCode == null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, graceMs);
    killTimer.unref?.();
  } else {
    child.removeListener?.('exit', onExit);
  }
}

export class TryCuaDriverClient {
  private readonly binPath: string;
  private readonly spawnImpl: typeof spawn;
  private readonly explicitExtraArgs?: string[];
  private readonly initTimeoutMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly env?: NodeJS.ProcessEnv;

  private proc: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private stdoutBuf = '';
  private stderrBuf = '';
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private initPromise: Promise<void> | null = null;
  private cachedTools: TryCuaMcpToolSpec[] = [];
  private activeExtraArgs: string[] = [];

  constructor(binPath: string, opts: TryCuaDriverClientOptions = {}) {
    this.binPath = binPath;
    this.spawnImpl = opts.spawnImpl ?? spawn;
    this.explicitExtraArgs = opts.extraArgs ? [...opts.extraArgs] : undefined;
    this.activeExtraArgs = this.explicitExtraArgs ? [...this.explicitExtraArgs] : [];
    this.initTimeoutMs = Math.max(1_000, opts.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS);
    this.defaultTimeoutMs = Math.max(1_000, opts.defaultTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
    this.env = opts.env;
  }

  getBinaryPath(): string {
    return this.binPath;
  }

  private appendStderr(chunk: Buffer | string): void {
    const text = String(chunk);
    if (!text) return;
    this.stderrBuf = (this.stderrBuf + text).slice(-MAX_STDERR_CHARS);
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  private spawnChild(extraArgs: string[]): ChildProcessByStdio<Writable, Readable, Readable> {
    this.stdoutBuf = '';
    this.stderrBuf = '';
    this.activeExtraArgs = [...extraArgs];

    const child = this.spawnImpl(this.binPath, ['mcp', ...extraArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(this.env ? { env: this.env } : {}),
    }) as ChildProcessByStdio<Writable, Readable, Readable>;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdin?.on('error', (err) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.initPromise = null;
      this.cachedTools = [];
      this.rejectAllPending(err instanceof Error ? err : new Error(String(err)));
    });

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (this.proc !== child) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (!text) return;
      this.stdoutBuf += text;
      if (
        this.stdoutBuf.length > MAX_STDOUT_BUFFER_BYTES ||
        (this.stdoutBuf.length * 3 > MAX_STDOUT_BUFFER_BYTES &&
          Buffer.byteLength(this.stdoutBuf, 'utf8') > MAX_STDOUT_BUFFER_BYTES)
      ) {
        this.stdoutBuf = '';
        this.proc = null;
        this.initPromise = null;
        this.cachedTools = [];
        this.rejectAllPending(
          new Error(`cua-driver mcp stdout buffer exceeded ${MAX_STDOUT_BUFFER_BYTES} bytes`),
        );
        terminateTryCuaChild(child);
        return;
      }
      let nl = this.stdoutBuf.indexOf('\n');
      while (nl !== -1) {
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        nl = this.stdoutBuf.indexOf('\n');
        if (!line) continue;
        this.handleStdoutLine(line);
      }
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      if (this.proc !== child) return;
      this.appendStderr(chunk);
    });

    child.on('error', (err) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.initPromise = null;
      this.cachedTools = [];
      this.rejectAllPending(err instanceof Error ? err : new Error(String(err)));
    });

    child.on('exit', (code, signal) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.initPromise = null;
      this.cachedTools = [];
      const stderrTail = this.stderrBuf.trim();
      const reason = `cua-driver mcp exited (code=${String(code)}, signal=${String(signal)})${
        stderrTail ? `: ${stderrTail.slice(-300)}` : ''
      }`;
      this.rejectAllPending(new Error(reason));
    });

    this.proc = child;
    return child;
  }

  private handleStdoutLine(line: string): void {
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }
    if (typeof msg.id !== 'number') return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error(msg.error.message || `JSON-RPC error ${String(msg.error.code ?? -1)}`));
      return;
    }
    entry.resolve(msg.result ?? {});
  }

  private sendNotification(method: string, params?: Record<string, unknown>): void {
    const stdin = this.proc?.stdin;
    if (!this.proc || !stdin || !stdin.writable || stdin.destroyed) return;
    const payload: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params) payload.params = params;
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // ignore broken pipe; pending request / exit handler surfaces failure
    }
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const child = this.proc;
    const stdin = child?.stdin;
    if (!child || !stdin || !stdin.writable || stdin.destroyed) {
      return Promise.reject(new Error('cua-driver mcp process is not running'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`cua-driver mcp timeout after ${timeoutMs}ms on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        const line = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
        stdin.write(line);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async handshake(extraArgs: string[]): Promise<TryCuaMcpToolSpec[]> {
    this.killCurrentChild();
    this.spawnChild(extraArgs);
    await this.sendRequest(
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'rokbot', version: '1.0.0' },
      },
      this.initTimeoutMs,
    );
    this.sendNotification('notifications/initialized');
    const listResp = (await this.sendRequest('tools/list', {}, this.initTimeoutMs)) as {
      tools?: Array<{ name?: unknown; description?: unknown; inputSchema?: unknown }>;
    };
    const tools: TryCuaMcpToolSpec[] = [];
    if (Array.isArray(listResp?.tools)) {
      for (const t of listResp.tools) {
        if (!t || typeof t.name !== 'string' || !t.name.trim()) continue;
        tools.push({
          name: t.name.trim(),
          ...(typeof t.description === 'string' ? { description: t.description } : {}),
          ...(t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)
            ? { inputSchema: t.inputSchema as Record<string, unknown> }
            : {}),
        });
      }
    }
    return tools;
  }

  private killCurrentChild(): void {
    const child = this.proc;
    this.proc = null;
    if (child) {
      terminateTryCuaChild(child);
    }
    this.rejectAllPending(new Error('cua-driver mcp restarted'));
  }

  async ensureReady(): Promise<void> {
    if (this.proc && this.cachedTools.length > 0 && !this.initPromise) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    const runInit = async (): Promise<void> => {
      const initialArgs = this.explicitExtraArgs ?? [];
      let tools = await this.handshake(initialArgs);

      // v0.87+ defaults to packed tools (`apps`, `computer`, `browser`).
      // Restart once with `--legacy-mcp` when explicit args were not provided so the
      // full 60+ tool registry stays available uniformly across v0.73 and v0.87+.
      if (!this.explicitExtraArgs) {
        const names = new Set(tools.map((t) => t.name));
        const looksPacked = names.has('apps') && names.has('computer') && !names.has('list_windows');
        if (looksPacked) {
          try {
            tools = await this.handshake(['--legacy-mcp']);
          } catch {
            tools = await this.handshake([]);
          }
        }
      }

      this.cachedTools = tools;
    };

    const promise = runInit()
      .catch((err) => {
        this.killCurrentChild();
        this.cachedTools = [];
        throw err;
      })
      .finally(() => {
        if (this.initPromise === promise) {
          this.initPromise = null;
        }
      });

    this.initPromise = promise;
    return promise;
  }

  async listTools(): Promise<TryCuaMcpToolSpec[]> {
    await this.ensureReady();
    return this.cachedTools.filter((t) => !isTryCuaToolBlocked(t.name));
  }

  async describeTool(name: string): Promise<TryCuaMcpToolSpec | null> {
    const clean = name.trim();
    if (!clean || isTryCuaToolBlocked(clean)) return null;
    await this.ensureReady();
    return this.cachedTools.find((t) => t.name === clean) ?? null;
  }

  async hasTool(name: string): Promise<boolean> {
    return (await this.describeTool(name)) !== null;
  }

  async callTool(
    toolName: string,
    rawArgs: Record<string, unknown> = {},
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<TryCuaCallResult> {
    const cleanTool = String(toolName ?? '').trim();
    if (!cleanTool) {
      return { ok: false, tool: cleanTool, isError: true, error: 'Tool name is required' };
    }
    if (isTryCuaToolBlocked(cleanTool)) {
      return {
        ok: false,
        tool: cleanTool,
        isError: true,
        error: `Tool "${cleanTool}" is blocked by RokBot safety policy`,
      };
    }
    if (opts?.signal?.aborted) {
      throw createAbortError(`cua-driver call aborted before start: ${cleanTool}`);
    }

    const args: Record<string, unknown> =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...rawArgs } : {};

    // Handle local cached meta tools directly without an extra RPC call.
    if (cleanTool === 'list_tools') {
      const tools = await this.listTools();
      return {
        ok: true,
        tool: 'list_tools',
        structured: {
          tools: tools.map((t) => ({
            name: t.name,
            readOnly: isTryCuaToolReadOnly(t.name),
            description: (t.description ?? '').split('\n')[0]?.slice(0, 160) ?? '',
          })),
        },
      };
    }
    if (cleanTool === 'describe_tool') {
      const target = String(args.name ?? args.tool ?? '').trim();
      if (!target) {
        return { ok: false, tool: 'describe_tool', isError: true, error: 'name is required' };
      }
      const spec = await this.describeTool(target);
      if (!spec) {
        return {
          ok: false,
          tool: 'describe_tool',
          isError: true,
          error: `Tool not found or blocked: ${target}`,
        };
      }
      return { ok: true, tool: 'describe_tool', structured: { tool: spec } };
    }

    if (
      (cleanTool === 'get_window_state' || cleanTool === 'get_desktop_state') &&
      args.max_image_dimension === undefined &&
      args.max_dimension === undefined
    ) {
      args.max_image_dimension = DEFAULT_MAX_IMAGE_DIM;
    }

    await this.ensureReady();
    if (opts?.signal?.aborted) {
      throw createAbortError(`cua-driver call aborted before dispatch: ${cleanTool}`);
    }

    const timeoutMs = Math.max(1_000, Math.min(120_000, opts?.timeoutMs ?? this.defaultTimeoutMs));
    let onAbort: (() => void) | null = null;
    const rpcPromise = this.sendRequest('tools/call', { name: cleanTool, arguments: args }, timeoutMs);

    let rawResult: Record<string, unknown>;
    if (opts?.signal) {
      const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => {
          reject(createAbortError(`cua-driver call aborted: ${cleanTool}`));
          this.dispose();
        };
        opts.signal!.addEventListener('abort', onAbort, { once: true });
      });
      try {
        rawResult = (await Promise.race([rpcPromise, abortPromise])) as Record<string, unknown>;
      } finally {
        if (onAbort) opts.signal.removeEventListener('abort', onAbort);
      }
    } else {
      rawResult = (await rpcPromise) as Record<string, unknown>;
    }

    const content = Array.isArray(rawResult?.content)
      ? (rawResult.content as Array<Record<string, unknown>>)
      : [];
    const textParts: string[] = [];
    let screenshotBase64: string | undefined;
    let mimeType: 'image/png' | 'image/jpeg' | undefined;

    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'text' && typeof item.text === 'string' && item.text.length > 0) {
        textParts.push(item.text);
      } else if (
        !screenshotBase64 &&
        item.type === 'image' &&
        typeof item.data === 'string' &&
        item.data.length > 0
      ) {
        screenshotBase64 = item.data;
        const rawMime = String(item.mimeType ?? '').toLowerCase();
        mimeType = rawMime.includes('jpeg') || rawMime.includes('jpg') ? 'image/jpeg' : 'image/png';
      }
    }

    const text = textParts.length > 0 ? textParts.join('\n') : undefined;
    const structured = sanitizeStructured(rawResult?.structuredContent);
    const width = asFiniteNumber(structured?.screenshot_width);
    const height = asFiniteNumber(structured?.screenshot_height);
    const logicalWidth = asFiniteNumber(structured?.screen_width);
    const logicalHeight = asFiniteNumber(structured?.screen_height);
    const isError = rawResult?.isError === true;

    return {
      ok: !isError,
      tool: cleanTool,
      ...(text !== undefined ? { text } : {}),
      ...(structured ? { structured } : {}),
      ...(screenshotBase64 ? { screenshotBase64, mimeType } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(logicalWidth !== undefined ? { logicalWidth } : {}),
      ...(logicalHeight !== undefined ? { logicalHeight } : {}),
      ...(isError ? { isError: true, error: text || 'cua-driver returned error' } : {}),
    };
  }

  getActiveArgs(): string[] {
    return [...this.activeExtraArgs];
  }

  dispose(): void {
    const child = this.proc;
    this.proc = null;
    this.initPromise = null;
    this.cachedTools = [];
    this.stdoutBuf = '';
    if (child) {
      terminateTryCuaChild(child);
    }
    this.rejectAllPending(new Error('cua-driver client disposed'));
  }
}
