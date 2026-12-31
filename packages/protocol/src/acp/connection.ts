import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface SharedAcpMcpConfig {
  url: string;
  token: string;
  name?: string;
  stdioBridgeCommand?: {
    command: string;
    args: string[];
    env?: Record<string, string>;
  };
}

export interface SharedAcpModeInfo {
  id: string;
  name?: string;
  description?: string;
}

export interface SharedAcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface SharedAcpConfigOption {
  id: string;
  name?: string;
  description?: string;
  type?: string;
  currentValue?: string;
  category?: string;
  options?: SharedAcpConfigOptionValue[];
}

export interface SharedAcpAuthMethod {
  id: string;
  name?: string;
  description?: string;
}

export interface SharedAcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities: Record<string, unknown>;
  authMethods: SharedAcpAuthMethod[];
}

export interface SharedAcpPlanEntry {
  content: string;
  priority?: string;
  status?: string;
}

export interface SharedAcpToolCallLocation {
  path: string;
  line?: number;
}

export interface SharedAcpToolCallState {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  command?: string;
  locations?: SharedAcpToolCallLocation[];
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
  text?: string;
  changes?: Array<{ path: string; kind?: string; diff?: string }>;
}

export interface SharedAcpUsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  used?: number;
  size?: number;
  costUsd?: number;
  currency?: string;
}

export type SharedAcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource_link'; uri: string; name?: string; mimeType?: string };

export type SharedAcpSessionUpdate =
  | { type: 'agent_message_chunk'; text: string }
  | { type: 'agent_thought_chunk'; text: string }
  | { type: 'tool_call'; toolCall: SharedAcpToolCallState }
  | { type: 'tool_call_update'; toolCall: SharedAcpToolCallState }
  | { type: 'plan'; entries: SharedAcpPlanEntry[] }
  | { type: 'current_mode_update'; modeId: string }
  | { type: 'config_option_update'; configOptions: SharedAcpConfigOption[] }
  | { type: 'usage_update'; usage: SharedAcpUsageInfo }
  | { type: 'available_commands_update'; commands: Array<{ name: string; description?: string }> }
  | { type: 'session_info_update'; title?: string; info?: Record<string, unknown> }
  | { type: 'notice'; level?: string; message: string };

export interface SharedAcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface SharedAcpPermissionRequest {
  id: string;
  method: 'session/request_permission' | 'fs/write_text_file';
  title: string;
  detail: string;
  kind: string;
  command?: string;
  filePath?: string;
  cwd: string;
  options: SharedAcpPermissionOption[];
  rawToolCall?: Record<string, unknown>;
}

export type SharedAcpPermissionDecision =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' };

export interface SharedAcpElicitationRequest {
  id: string;
  mode: 'form' | 'url';
  message: string;
  url?: string;
  requestedSchema?: Record<string, unknown>;
  rawParams: Record<string, unknown>;
}

export type SharedAcpElicitationDecision =
  | { action: 'accept'; content?: Record<string, unknown> }
  | { action: 'decline' }
  | { action: 'cancel' };

export interface SharedAcpConnectionCallbacks {
  onUpdate?: (update: SharedAcpSessionUpdate) => void;
  onPermissionRequest?: (req: SharedAcpPermissionRequest) => Promise<SharedAcpPermissionDecision>;
  onElicitationRequest?: (req: SharedAcpElicitationRequest) => Promise<SharedAcpElicitationDecision>;
  onExit?: (err?: Error, stderrTail?: string) => void;
}

export interface SharedAcpConnectionOptions {
  command: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  mcpConfig?: SharedAcpMcpConfig | null;
  clientName?: string;
  clientVersion?: string;
  validatePath?: (relPath: string) => string;
  scrubOutput?: (text: string) => string;
  callbacks?: SharedAcpConnectionCallbacks;
  /** Maximum un-delimited stdout JSON-RPC line length in characters (default: 16 MiB). */
  maxLineChars?: number;
}

const MAX_STDERR_BYTES = 16 * 1024;
const MAX_READ_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_ACP_LINE_CHARS = 16 * 1024 * 1024;
const KILL_GRACE_MS = 3_000;
const MAX_SYMLINK_DEPTH = 40;

function isPathInsideDir(candidate: string, root: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (process.platform === 'win32') {
    const c = candidate.toLowerCase();
    const r = root.toLowerCase();
    const p = prefix.toLowerCase();
    return c === r || c.startsWith(p);
  }
  return candidate === root || candidate.startsWith(prefix);
}

function resolveLongestExistingRealPath(targetPath: string, depth = 0): string {
  const abs = path.resolve(targetPath);
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error('Path outside workspace root');
  }
  const parts: string[] = [];
  let cur = abs;
  while (true) {
    const st = fsSync.lstatSync(cur, { throwIfNoEntry: false });
    if (st) {
      try {
        const real = fsSync.realpathSync.native ? fsSync.realpathSync.native(cur) : fsSync.realpathSync(cur);
        return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if ((code === 'ENOENT' || code === 'ENOTDIR') && st.isSymbolicLink()) {
          try {
            const linkTarget = fsSync.readlinkSync(cur);
            const nextTarget = path.resolve(path.dirname(cur), linkTarget);
            const resolvedLink = resolveLongestExistingRealPath(nextTarget, depth + 1);
            return parts.length > 0 ? path.join(resolvedLink, ...parts.reverse()) : resolvedLink;
          } catch {
            throw new Error('Path outside workspace root');
          }
        }
        throw new Error('Path outside workspace root');
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    parts.push(path.basename(cur));
    cur = parent;
  }
}

/**
 * Resolves `relPath` relative to `rootDir` and enforces both lexical and
 * canonical (`realpathSync` / longest-existing-realpath) containment within
 * `rootDir`, preventing `..` traversal and symlink escapes.
 */
export function resolveContainedAcpPath(rootDir: string, relPath: string): string {
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) {
    throw new Error('Path outside workspace root');
  }
  const absRoot = path.resolve(rootDir);
  const absCand = path.resolve(absRoot, relPath);
  if (!isPathInsideDir(absCand, absRoot)) {
    throw new Error('Path outside workspace root');
  }
  const realRoot = resolveLongestExistingRealPath(absRoot);
  const realCand = resolveLongestExistingRealPath(absCand);
  if (!isPathInsideDir(realCand, realRoot)) {
    throw new Error('Path outside workspace root');
  }
  return realCand;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => extractTextFromContent(item))
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (obj.content && typeof obj.content === 'object') return extractTextFromContent(obj.content);
    if (obj.type === 'diff' && typeof obj.path === 'string') return `diff ${obj.path}`;
  }
  return '';
}

function extractChangesFromContent(content: unknown): Array<{ path: string; kind?: string; diff?: string }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ path: string; kind?: string; diff?: string }> = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === 'diff' && typeof obj.path === 'string') {
      const oldText = typeof obj.oldText === 'string' ? obj.oldText : '';
      const newText = typeof obj.newText === 'string' ? obj.newText : '';
      out.push({
        path: obj.path,
        kind: oldText ? 'modify' : 'create',
        diff: newText ? newText.slice(0, 4000) : undefined,
      });
    }
  }
  return out;
}

function parseLocations(raw: unknown): SharedAcpToolCallLocation[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SharedAcpToolCallLocation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.path === 'string' && obj.path.trim()) {
      out.push({
        path: obj.path,
        ...(typeof obj.line === 'number' && Number.isFinite(obj.line) ? { line: obj.line } : {}),
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseModes(raw: unknown): { modes: SharedAcpModeInfo[]; currentModeId: string | null } {
  if (!raw || typeof raw !== 'object') return { modes: [], currentModeId: null };
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.availableModes) ? obj.availableModes : [];
  const modes: SharedAcpModeInfo[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const id = String(m.id ?? '').trim();
    if (!id) continue;
    modes.push({
      id,
      ...(typeof m.name === 'string' ? { name: m.name } : {}),
      ...(typeof m.description === 'string' ? { description: m.description } : {}),
    });
  }
  const currentModeId = typeof obj.currentModeId === 'string' && obj.currentModeId.trim() ? obj.currentModeId.trim() : null;
  return { modes, currentModeId };
}

function parseConfigOptions(raw: unknown): SharedAcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: SharedAcpConfigOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    const id = String(c.id ?? '').trim();
    if (!id) continue;
    const options = Array.isArray(c.options)
      ? c.options
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
          .map((o) => ({
            value: String(o.value ?? ''),
            ...(typeof o.name === 'string' ? { name: o.name } : {}),
            ...(typeof o.description === 'string' ? { description: o.description } : {}),
          }))
      : undefined;
    out.push({
      id,
      ...(typeof c.name === 'string' ? { name: c.name } : {}),
      ...(typeof c.description === 'string' ? { description: c.description } : {}),
      ...(typeof c.type === 'string' ? { type: c.type } : {}),
      ...(typeof c.currentValue === 'string' ? { currentValue: c.currentValue } : {}),
      ...(typeof c.category === 'string' ? { category: c.category } : {}),
      ...(options && options.length > 0 ? { options } : {}),
    });
  }
  return out;
}

function parsePlanEntries(raw: unknown): SharedAcpPlanEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: SharedAcpPlanEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    const content = String(e.content ?? e.title ?? '').trim();
    if (!content) continue;
    out.push({
      content,
      ...(typeof e.priority === 'string' ? { priority: e.priority } : {}),
      ...(typeof e.status === 'string' ? { status: e.status } : {}),
    });
  }
  return out;
}

function parseUsageInfo(raw: unknown): SharedAcpUsageInfo {
  const u = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const costObj = u.cost && typeof u.cost === 'object' ? (u.cost as Record<string, unknown>) : undefined;
  return {
    ...(num(u.inputTokens ?? u.input_tokens) !== undefined ? { inputTokens: num(u.inputTokens ?? u.input_tokens) } : {}),
    ...(num(u.outputTokens ?? u.output_tokens) !== undefined ? { outputTokens: num(u.outputTokens ?? u.output_tokens) } : {}),
    ...(num(u.cachedTokens ?? u.cached_tokens) !== undefined ? { cachedTokens: num(u.cachedTokens ?? u.cached_tokens) } : {}),
    ...(num(u.totalTokens ?? u.total_tokens) !== undefined ? { totalTokens: num(u.totalTokens ?? u.total_tokens) } : {}),
    ...(num(u.used) !== undefined ? { used: num(u.used) } : {}),
    ...(num(u.size) !== undefined ? { size: num(u.size) } : {}),
    ...(num(costObj?.amount ?? u.costUsd ?? u.cost_usd) !== undefined
      ? { costUsd: num(costObj?.amount ?? u.costUsd ?? u.cost_usd) }
      : {}),
    ...(typeof costObj?.currency === 'string' ? { currency: costObj.currency } : {}),
  };
}

/**
 * Shared zero-dependency line-delimited JSON-RPC 2.0 ACP v1 transport used by
 * both `@rokbot/host` and `@rokbot/desktop`. Keep isolated under `@rokbot/protocol/acp`
 * so browser bundles never pull Node built-ins.
 */
export class SharedAcpConnection {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private stderrBuf = '';
  private nextId = 1;
  private closed = false;
  private pending = new Map<number, PendingRpc>();
  private pendingCancelers = new Set<() => void>();
  private killTimer: NodeJS.Timeout | null = null;
  private reqCounter = 0;
  private callbacks: SharedAcpConnectionCallbacks;
  private _scrubOutput: (text: string) => string;

  private _initResult: SharedAcpInitializeResult | null = null;
  private _sessionId: string | null = null;
  private _availableModes: SharedAcpModeInfo[] = [];
  private _currentModeId: string | null = null;
  private _configOptions: SharedAcpConfigOption[] = [];
  private _availableModels: Array<{ id: string; name?: string }> = [];
  private _currentModelId: string | null = null;

  constructor(private readonly opts: SharedAcpConnectionOptions) {
    this.callbacks = opts.callbacks ?? {};
    this._scrubOutput = opts.scrubOutput ?? ((t) => t);
  }

  setCallbacks(next: SharedAcpConnectionCallbacks): void {
    this.callbacks = next;
  }

  setScrubOutput(fn: (text: string) => string): void {
    this._scrubOutput = fn;
  }

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  get isAlive(): boolean {
    return Boolean(this.proc && !this.closed && this.proc.exitCode === null && !this.proc.killed);
  }

  get activeSessionId(): string | null {
    return this._sessionId;
  }

  get initResult(): SharedAcpInitializeResult | null {
    return this._initResult;
  }

  get availableModes(): readonly SharedAcpModeInfo[] {
    return this._availableModes;
  }

  get currentModeId(): string | null {
    return this._currentModeId;
  }

  get configOptions(): readonly SharedAcpConfigOption[] {
    return this._configOptions;
  }

  get availableModels(): readonly { id: string; name?: string }[] {
    return this._availableModels;
  }

  get currentModelId(): string | null {
    return this._currentModelId;
  }

  get stderrTail(): string {
    return this._scrubOutput(this.stderrBuf.trim());
  }

  scrub(text: string): string {
    return this._scrubOutput(text);
  }

  private appendStderr(chunk: string): void {
    const cleaned = this._scrubOutput(chunk);
    this.stderrBuf += cleaned;
    if (this.stderrBuf.length > MAX_STDERR_BYTES) {
      this.stderrBuf = this.stderrBuf.slice(this.stderrBuf.length - MAX_STDERR_BYTES);
    }
  }

  async start(): Promise<SharedAcpInitializeResult> {
    if (this._initResult && this.proc) return this._initResult;
    if (this.closed) throw new Error('ACP connection is closed');

    const child = spawn(this.opts.command, this.opts.args ?? [], {
      cwd: this.opts.cwd,
      env: this.opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;
    this.proc.stdin.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') return;
      this.appendStderr(`[stdin error] ${err.message}\n`);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.handleChunk(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => this.appendStderr(chunk));
    child.on('error', (err) => this.handleClose(err));
    child.on('exit', (code, signal) => {
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = null;
      }
      if (this.closed) return;
      const tail = this.stderrTail;
      const suffix = tail ? ` | stderr: ${tail.slice(-500)}` : '';
      this.handleClose(new Error(`ACP agent exited (code=${code}, signal=${signal ?? 'none'})${suffix}`));
    });

    const rawInit = (await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: false,
        plan: true,
        session: { configOptions: true },
        elicitation: { form: true, url: true },
      },
      clientInfo: {
        name: this.opts.clientName ?? 'rokbot-host',
        version: this.opts.clientVersion ?? '0.3.8',
      },
    })) as Record<string, unknown> | undefined;

    const authMethods: SharedAcpAuthMethod[] = Array.isArray(rawInit?.authMethods)
      ? (rawInit!.authMethods as Array<Record<string, unknown>>)
          .filter((m) => m && typeof m === 'object' && typeof m.id === 'string')
          .map((m) => ({
            id: String(m.id),
            ...(typeof m.name === 'string' ? { name: m.name } : {}),
            ...(typeof m.description === 'string' ? { description: m.description } : {}),
          }))
      : [];

    const agentInfoRaw =
      rawInit?.agentInfo && typeof rawInit.agentInfo === 'object'
        ? (rawInit.agentInfo as Record<string, unknown>)
        : undefined;

    this._initResult = {
      protocolVersion: typeof rawInit?.protocolVersion === 'number' ? rawInit.protocolVersion : 1,
      ...(agentInfoRaw
        ? {
            agentInfo: {
              ...(typeof agentInfoRaw.name === 'string' ? { name: agentInfoRaw.name } : {}),
              ...(typeof agentInfoRaw.title === 'string' ? { title: agentInfoRaw.title } : {}),
              ...(typeof agentInfoRaw.version === 'string' ? { version: agentInfoRaw.version } : {}),
            },
          }
        : {}),
      agentCapabilities: (rawInit?.agentCapabilities && typeof rawInit.agentCapabilities === 'object'
        ? rawInit.agentCapabilities
        : {}) as Record<string, unknown>,
      authMethods,
    };
    return this._initResult;
  }

  private buildMcpServersParam(): Array<Record<string, unknown>> {
    const cfg = this.opts.mcpConfig;
    if (!cfg) return [];
    const caps = (this._initResult?.agentCapabilities?.mcpCapabilities ?? {}) as { http?: boolean; sse?: boolean };
    const serverName = cfg.name || 'rokbot';
    if (caps.http !== false && cfg.url && cfg.token) {
      return [
        {
          type: 'http',
          name: serverName,
          url: cfg.url,
          headers: [{ name: 'Authorization', value: `Bearer ${cfg.token}` }],
        },
      ];
    }
    if (cfg.stdioBridgeCommand) {
      return [
        {
          name: serverName,
          command: cfg.stdioBridgeCommand.command,
          args: cfg.stdioBridgeCommand.args,
          env: Object.entries(cfg.stdioBridgeCommand.env ?? {}).map(([name, value]) => ({ name, value })),
        },
      ];
    }
    return [];
  }

  private applySessionMetadata(res: Record<string, unknown> | undefined): void {
    if (!res) return;
    if (res.modes) {
      const parsed = parseModes(res.modes);
      if (parsed.modes.length > 0) this._availableModes = parsed.modes;
      if (parsed.currentModeId) this._currentModeId = parsed.currentModeId;
    }
    if (res.configOptions) {
      this._configOptions = parseConfigOptions(res.configOptions);
    }
    if (res.models && typeof res.models === 'object') {
      const m = res.models as Record<string, unknown>;
      if (typeof m.currentModelId === 'string') this._currentModelId = m.currentModelId;
      if (Array.isArray(m.availableModels)) {
        this._availableModels = (m.availableModels as Array<Record<string, unknown>>)
          .filter((x) => x && typeof x === 'object' && typeof x.modelId === 'string')
          .map((x) => ({
            id: String(x.modelId),
            ...(typeof x.name === 'string' ? { name: x.name } : {}),
          }));
      }
    }
  }

  async ensureSession(cwd: string, externalSessionId?: string): Promise<string> {
    if (this._sessionId) return this._sessionId;
    const mcpServers = this.buildMcpServersParam();
    if (externalSessionId) {
      try {
        const loaded = (await this.request(
          'session/load',
          { sessionId: externalSessionId, cwd, mcpServers },
          15_000,
        )) as Record<string, unknown> | undefined;
        this._sessionId = externalSessionId;
        this.applySessionMetadata(loaded);
        return externalSessionId;
      } catch {
        // fall through to creating a new session if load is unsupported
      }
    }
    const created = (await this.request('session/new', { cwd, mcpServers }, 30_000)) as Record<string, unknown> | undefined;
    const sid = String(created?.sessionId ?? '').trim();
    if (!sid) throw new Error('ACP session/new returned no sessionId');
    this._sessionId = sid;
    this.applySessionMetadata(created);
    return sid;
  }

  async setMode(modeId: string): Promise<void> {
    const sid = this._sessionId;
    if (!sid) throw new Error('ACP session not initialized');
    await this.request('session/set_mode', { sessionId: sid, modeId }, 15_000);
    this._currentModeId = modeId;
  }

  async setConfigOption(configId: string, value: string): Promise<SharedAcpConfigOption[]> {
    const sid = this._sessionId;
    if (!sid) throw new Error('ACP session not initialized');
    const res = (await this.request(
      'session/set_config_option',
      { sessionId: sid, configId, value },
      15_000,
    )) as Record<string, unknown> | undefined;
    if (res?.configOptions) {
      this._configOptions = parseConfigOptions(res.configOptions);
    }
    return this._configOptions;
  }

  async setModel(modelId: string): Promise<void> {
    const sid = this._sessionId;
    if (!sid) throw new Error('ACP session not initialized');
    const modelCfg = this._configOptions.find((c) => c.category === 'model' || c.id === 'model');
    if (modelCfg) {
      await this.setConfigOption(modelCfg.id, modelId);
      this._currentModelId = modelId;
      return;
    }
    try {
      await this.request('session/set_model', { sessionId: sid, modelId }, 15_000);
      this._currentModelId = modelId;
    } catch {
      // Agent may not support runtime model switching
    }
  }

  async promptTurn(
    prompt: string | SharedAcpContentBlock[],
    opts?: { signal?: AbortSignal; timeoutMs?: number; meta?: Record<string, unknown> },
  ): Promise<{ stopReason?: string; usage?: SharedAcpUsageInfo }> {
    const sid = await this.ensureSession(this.opts.cwd);
    const timeoutMs = opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 10 * 60_000;
    const onAbort = () => this.cancel();
    if (opts?.signal) {
      if (opts.signal.aborted) {
        this.cancel();
        return { stopReason: 'cancelled' };
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    const contentBlocks: SharedAcpContentBlock[] =
      typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt;
    try {
      const res = (await this.request(
        'session/prompt',
        {
          sessionId: sid,
          prompt: contentBlocks,
          ...(opts?.meta ? { _meta: opts.meta } : {}),
        },
        timeoutMs,
      )) as Record<string, unknown> | undefined;
      return {
        stopReason: typeof res?.stopReason === 'string' ? res.stopReason : undefined,
        ...(res?.usage ? { usage: parseUsageInfo(res.usage) } : {}),
      };
    } finally {
      opts?.signal?.removeEventListener('abort', onAbort);
    }
  }

  cancel(): void {
    if (!this.proc || !this._sessionId || this.closed) return;
    this.sendRaw({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: this._sessionId },
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;

    for (const cancelFn of [...this.pendingCancelers]) {
      try {
        cancelFn();
      } catch {
        // ignore
      }
    }
    this.pendingCancelers.clear();

    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('ACP connection closed'));
    }
    this.pending.clear();

    const child = this.proc;
    this.proc = null;
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.killTimer = setTimeout(() => {
        this.killTimer = null;
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, KILL_GRACE_MS);
      this.killTimer.unref?.();
    }
  }

  private handleClose(err?: Error): void {
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }
    this.proc = null;
    for (const cancelFn of [...this.pendingCancelers]) {
      try {
        cancelFn();
      } catch {
        // ignore
      }
    }
    this.pendingCancelers.clear();
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err ?? new Error('ACP agent closed'));
    }
    this.pending.clear();
    if (!this.closed) {
      this.closed = true;
      this.callbacks.onExit?.(err, this.stderrTail || undefined);
    }
  }

  private sendRaw(obj: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin.writable) return;
    try {
      this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
    } catch {
      // ignore broken pipe on shutdown
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    if (!this.proc || this.closed) return Promise.reject(new Error('ACP agent is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request timeout on ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.sendRaw({ jsonrpc: '2.0', id, method, params });
    });
  }

  private abortOversizedBuffer(limit: number): void {
    this.buffer = '';
    const err = new Error(`ACP stdout line exceeded ${limit} character limit without newline`);
    const child = this.proc;
    try {
      child?.stdout?.destroy();
    } catch {
      // ignore
    }
    this.handleClose(err);
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.killTimer = setTimeout(() => {
        this.killTimer = null;
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, KILL_GRACE_MS);
      this.killTimer.unref?.();
    }
  }

  private handleChunk(chunk: string): void {
    if (this.closed) return;
    const maxLineChars =
      this.opts.maxLineChars !== undefined &&
      Number.isFinite(this.opts.maxLineChars) &&
      this.opts.maxLineChars > 0
        ? Math.floor(this.opts.maxLineChars)
        : MAX_ACP_LINE_CHARS;

    if (this.buffer.length + chunk.length > maxLineChars) {
      const firstNl = chunk.indexOf('\n');
      if (firstNl === -1 || this.buffer.length + firstNl > maxLineChars) {
        this.abortOversizedBuffer(maxLineChars);
        return;
      }
    }

    this.buffer += chunk;
    let cursor = 0;
    const len = this.buffer.length;
    while (cursor < len) {
      if (this.closed) {
        this.buffer = '';
        return;
      }
      const idx = this.buffer.indexOf('\n', cursor);
      if (idx === -1) break;
      if (idx - cursor > maxLineChars) {
        this.abortOversizedBuffer(maxLineChars);
        return;
      }
      const line = this.buffer.slice(cursor, idx).trim();
      cursor = idx + 1;
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof msg.id === 'number' && !msg.method) {
        const waiter = this.pending.get(msg.id);
        if (!waiter) continue;
        this.pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error && typeof msg.error === 'object') {
          const errObj = msg.error as { message?: string };
          waiter.reject(new Error(this._scrubOutput(errObj.message || 'ACP JSON-RPC error')));
        } else {
          waiter.resolve(msg.result);
        }
        continue;
      }
      if (typeof msg.method === 'string' && msg.id !== undefined) {
        void this.handleIncomingRequest(
          msg.id as string | number,
          msg.method,
          (msg.params ?? {}) as Record<string, unknown>,
        );
        continue;
      }
      if (typeof msg.method === 'string') {
        this.handleNotification(msg.method, (msg.params ?? {}) as Record<string, unknown>);
      }
    }
    if (this.closed) {
      this.buffer = '';
      return;
    }
    this.buffer = cursor === 0 ? this.buffer : cursor >= len ? '' : this.buffer.slice(cursor);
    if (this.buffer.length > maxLineChars) {
      this.abortOversizedBuffer(maxLineChars);
    }
  }

  private emit(update: SharedAcpSessionUpdate): void {
    this.callbacks.onUpdate?.(update);
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== 'session/update') return;
    const update = (params.update ?? params) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? update.type ?? '');

    if (kind === 'agent_message_chunk') {
      const text = this._scrubOutput(extractTextFromContent(update.content));
      if (text) this.emit({ type: 'agent_message_chunk', text });
      return;
    }
    if (kind === 'agent_thought_chunk') {
      const text = this._scrubOutput(extractTextFromContent(update.content));
      if (text) this.emit({ type: 'agent_thought_chunk', text });
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId ?? update.id ?? `acp-tc-${Date.now()}`);
      const rawInput =
        update.rawInput && typeof update.rawInput === 'object'
          ? (update.rawInput as Record<string, unknown>)
          : undefined;
      const command = typeof rawInput?.command === 'string' ? this._scrubOutput(rawInput.command) : undefined;
      const changes = extractChangesFromContent(update.content);
      const rawText = extractTextFromContent(update.content) || extractTextFromContent(update.rawOutput);
      const text = rawText ? this._scrubOutput(rawText) : undefined;
      const locations = parseLocations(update.locations);
      this.emit({
        type: kind,
        toolCall: {
          toolCallId,
          title: typeof update.title === 'string' ? this._scrubOutput(update.title) : command || undefined,
          name: typeof update.name === 'string' ? update.name : undefined,
          kind: typeof update.kind === 'string' ? update.kind : undefined,
          status: typeof update.status === 'string' ? update.status : undefined,
          command,
          ...(locations ? { locations } : {}),
          ...(rawInput ? { rawInput } : {}),
          ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
          ...(text ? { text } : {}),
          ...(changes.length > 0 ? { changes } : {}),
        },
      });
      return;
    }
    if (kind === 'plan' || kind === 'plan_update') {
      this.emit({ type: 'plan', entries: parsePlanEntries(update.entries) });
      return;
    }
    if (kind === 'current_mode_update') {
      const modeId = String(update.currentModeId ?? update.modeId ?? '').trim();
      if (modeId) {
        this._currentModeId = modeId;
        this.emit({ type: 'current_mode_update', modeId });
      }
      return;
    }
    if (kind === 'config_option_update') {
      const configOptions = parseConfigOptions(update.configOptions);
      this._configOptions = configOptions;
      this.emit({ type: 'config_option_update', configOptions });
      return;
    }
    if (kind === 'usage_update') {
      this.emit({ type: 'usage_update', usage: parseUsageInfo(update) });
      return;
    }
    if (kind === 'available_commands_update') {
      const cmds = Array.isArray(update.availableCommands)
        ? (update.availableCommands as Array<Record<string, unknown>>)
            .filter((c) => c && typeof c === 'object' && typeof c.name === 'string')
            .map((c) => ({
              name: String(c.name),
              ...(typeof c.description === 'string' ? { description: c.description } : {}),
            }))
        : [];
      this.emit({ type: 'available_commands_update', commands: cmds });
      return;
    }
    if (kind === 'session_info_update') {
      this.emit({
        type: 'session_info_update',
        title: typeof update.title === 'string' ? this._scrubOutput(update.title) : undefined,
        info: update,
      });
      return;
    }
    if (kind === 'notice') {
      const message = this._scrubOutput(String(update.message ?? extractTextFromContent(update.content) ?? ''));
      if (message) {
        this.emit({
          type: 'notice',
          level: typeof update.level === 'string' ? update.level : 'info',
          message,
        });
      }
    }
  }

  private async runCancelable<T>(
    fallback: T,
    executor: () => Promise<T>,
  ): Promise<T> {
    let settled = false;
    let cancelFn: (() => void) | null = null;
    try {
      return await new Promise<T>((resolve) => {
        cancelFn = () => {
          if (settled) return;
          settled = true;
          resolve(fallback);
        };
        this.pendingCancelers.add(cancelFn);
        Promise.resolve(executor())
          .then((res) => {
            if (settled) return;
            settled = true;
            resolve(res);
          })
          .catch(() => {
            if (settled) return;
            settled = true;
            resolve(fallback);
          });
      });
    } finally {
      if (cancelFn) this.pendingCancelers.delete(cancelFn);
    }
  }

  private resolveSafePath(rel: string): string {
    if (this.opts.validatePath) return this.opts.validatePath(rel);
    return resolveContainedAcpPath(this.opts.cwd, rel);
  }

  private async handleIncomingRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (method === 'session/request_permission') {
      const options: SharedAcpPermissionOption[] = Array.isArray(params.options)
        ? (params.options as Array<Record<string, unknown>>)
            .filter((o) => o && typeof o === 'object' && typeof o.optionId === 'string')
            .map((o) => ({
              optionId: String(o.optionId),
              ...(typeof o.name === 'string' ? { name: o.name } : {}),
              ...(typeof o.kind === 'string' ? { kind: o.kind } : {}),
            }))
        : [];
      const tc = (params.toolCall ?? {}) as Record<string, unknown>;
      const tcKind = String(tc.kind ?? 'other').toLowerCase();
      const title = this._scrubOutput(String(tc.title ?? 'ACP permission request'));
      const rawInput =
        tc.rawInput && typeof tc.rawInput === 'object' ? (tc.rawInput as Record<string, unknown>) : {};
      const command = typeof rawInput.command === 'string' ? this._scrubOutput(rawInput.command) : undefined;
      const detail = this._scrubOutput(command || extractTextFromContent(tc.content) || title);
      const handler = this.callbacks.onPermissionRequest;
      const decision: SharedAcpPermissionDecision = handler
        ? await this.runCancelable<SharedAcpPermissionDecision>({ outcome: 'cancelled' }, () =>
            handler({
              id: `acp-perm-${++this.reqCounter}-${Date.now()}`,
              method: 'session/request_permission',
              title,
              detail,
              kind: tcKind,
              command,
              cwd: this.opts.cwd,
              options,
              rawToolCall: tc,
            }),
          )
        : { outcome: 'cancelled' };
      this.sendRaw({ jsonrpc: '2.0', id, result: { outcome: decision } });
      return;
    }

    if (method === 'elicitation/create') {
      const handler = this.callbacks.onElicitationRequest;
      const mode: 'form' | 'url' = params.mode === 'url' ? 'url' : 'form';
      const message = this._scrubOutput(String(params.message ?? 'External agent requested input'));
      const url = typeof params.url === 'string' ? params.url : undefined;
      const requestedSchema =
        params.requestedSchema && typeof params.requestedSchema === 'object' && !Array.isArray(params.requestedSchema)
          ? (params.requestedSchema as Record<string, unknown>)
          : undefined;
      const decision: SharedAcpElicitationDecision = handler
        ? await this.runCancelable<SharedAcpElicitationDecision>({ action: 'cancel' }, () =>
            handler({
              id: `acp-elic-${++this.reqCounter}-${Date.now()}`,
              mode,
              message,
              ...(url ? { url } : {}),
              ...(requestedSchema ? { requestedSchema } : {}),
              rawParams: params,
            }),
          )
        : { action: 'cancel' };
      this.sendRaw({ jsonrpc: '2.0', id, result: decision });
      return;
    }

    if (method === 'fs/read_text_file') {
      const rel = String(params.path ?? '');
      let abs: string;
      try {
        abs = this.resolveSafePath(rel);
      } catch (err) {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: err instanceof Error ? err.message : 'Path denied' },
        });
        return;
      }
      try {
        const stat = await fs.stat(abs);
        if (stat.size > MAX_READ_FILE_BYTES) {
          this.sendRaw({ jsonrpc: '2.0', id, error: { code: -32602, message: 'File exceeds 5 MiB read limit' } });
          return;
        }
        let content = await fs.readFile(abs, 'utf8');
        const startLine = typeof params.line === 'number' && params.line > 0 ? Math.floor(params.line) : undefined;
        const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : undefined;
        if (startLine !== undefined || limit !== undefined) {
          const lines = content.split(/\r?\n/);
          const startIdx = Math.max(0, (startLine ?? 1) - 1);
          const endIdx = limit !== undefined ? startIdx + limit : lines.length;
          content = lines.slice(startIdx, endIdx).join('\n');
        }
        this.sendRaw({ jsonrpc: '2.0', id, result: { content: this._scrubOutput(content) } });
      } catch (err) {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: this._scrubOutput(err instanceof Error ? err.message : String(err)) },
        });
      }
      return;
    }

    if (method === 'fs/write_text_file') {
      const rel = String(params.path ?? '');
      let abs: string;
      try {
        abs = this.resolveSafePath(rel);
      } catch (err) {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: err instanceof Error ? err.message : 'Path denied' },
        });
        return;
      }
      const handler = this.callbacks.onPermissionRequest;
      if (!handler) {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32001,
            message: 'Permission denied: no permission handler configured for fs/write_text_file',
          },
        });
        return;
      }
      const decision = await this.runCancelable<SharedAcpPermissionDecision>({ outcome: 'cancelled' }, () =>
        handler({
          id: `acp-write-${++this.reqCounter}-${Date.now()}`,
          method: 'fs/write_text_file',
          title: `Write file: ${rel}`,
          detail: `ACP agent requested fs/write_text_file on ${rel}`,
          kind: 'edit',
          filePath: abs,
          cwd: this.opts.cwd,
          options: [
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        }),
      );
      if (decision.outcome !== 'selected' || decision.optionId.startsWith('reject')) {
        this.sendRaw({ jsonrpc: '2.0', id, error: { code: -32001, message: 'File write declined by user' } });
        return;
      }
      try {
        abs = this.resolveSafePath(rel);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, String(params.content ?? ''), 'utf8');
        this.sendRaw({ jsonrpc: '2.0', id, result: null });
      } catch (err) {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: this._scrubOutput(err instanceof Error ? err.message : String(err)) },
        });
      }
      return;
    }

    this.sendRaw({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not supported: ${method}` } });
  }
}
