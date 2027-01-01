import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildCliProbeEnv, resolveWindowsCommandSpawn } from '../codex-bridge.js';
import type {
  WorkbenchApprovalDecision,
  WorkbenchApprovalResponse,
  WorkbenchEffort,
  WorkbenchItem,
  WorkbenchLocalSession,
  WorkbenchModelOption,
  WorkbenchPermissionMode,
  WorkbenchUserInputQuestion,
} from './types.js';

export const EFFORT_RE = /^(minimal|low|medium|high|xhigh)$/;

export interface CodexPermissionMapping {
  approvalPolicy: 'untrusted' | 'on-request' | 'never';
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  sandboxPolicy:
    | { type: 'readOnly' }
    | { type: 'workspaceWrite'; writableRoots: string[]; networkAccess: boolean }
    | { type: 'dangerFullAccess' };
}

/**
 * Maps UI permission mode to Codex App Server 0.175+ compatible approval & sandbox fields.
 * Never emits the removed `on-failure` variant.
 */
export function mapCodexPermissionConfig(
  permissionMode: WorkbenchPermissionMode | string | undefined,
  cwd: string,
): CodexPermissionMapping {
  const mode = String(permissionMode ?? 'acceptEdits').trim();
  if (mode === 'default') {
    return {
      approvalPolicy: 'untrusted',
      sandbox: 'workspace-write',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false },
    };
  }
  if (mode === 'plan') {
    return {
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      sandboxPolicy: { type: 'readOnly' },
    };
  }
  if (mode === 'fullAccess' || mode === 'full-access' || mode === 'bypassPermissions') {
    return {
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
    };
  }
  // acceptEdits & safe fallback
  return {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: true },
  };
}

export function normalizeEffort(raw: string | undefined): WorkbenchEffort | undefined {
  const cleaned = String(raw ?? '').trim().toLowerCase();
  return EFFORT_RE.test(cleaned) ? (cleaned as WorkbenchEffort) : undefined;
}

export function stripParentAgentEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(out)) {
    if (/^(CODEX_|CLAUDECODE$|CLAUDE_CODE_|AGY_)/.test(key)) {
      delete out[key];
    }
  }
  return out;
}

export async function discoverCodexModels(options?: {
  home?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ models: WorkbenchModelOption[]; defaultModel?: string; defaultEffort?: string }> {
  const home = options?.home ?? os.homedir();
  const env = options?.env ?? process.env;
  const codexHome = env.CODEX_HOME?.trim() || path.join(home, '.codex');
  const models: WorkbenchModelOption[] = [];
  const seen = new Set<string>();
  let defaultModel: string | undefined;
  let defaultEffort: string | undefined;

  try {
    const toml = await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8');
    const m = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(toml);
    if (m?.[1]?.trim()) {
      defaultModel = m[1].trim();
      seen.add(defaultModel);
      models.push({ id: defaultModel, name: `${defaultModel} (CLI 默认)`, isDefault: true });
    }
    const eff = /^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m.exec(toml);
    if (eff?.[1]?.trim()) {
      defaultEffort = eff[1].trim().toLowerCase();
    }
  } catch {
    // ignore missing config.toml
  }

  try {
    const raw = JSON.parse(await fs.readFile(path.join(codexHome, 'models_cache.json'), 'utf8')) as
      | unknown[]
      | { models?: unknown[] };
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
    for (const entry of list) {
      const id =
        typeof entry === 'string'
          ? entry.trim()
          : String((entry as Record<string, unknown>)?.slug ?? (entry as Record<string, unknown>)?.id ?? '').trim();
      const name =
        typeof entry === 'string'
          ? entry.trim()
          : String((entry as Record<string, unknown>)?.display_name ?? (entry as Record<string, unknown>)?.name ?? id).trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({ id, name: name || id });
    }
  } catch {
    // ignore missing cache
  }

  return { models, defaultModel, defaultEffort };
}

async function collectRolloutFiles(rootDir: string, maxFiles = 200): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  const results: Array<{ filePath: string; mtimeMs: number }> = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 5) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && /^rollout-.*\.jsonl$/i.test(entry.name)) {
        try {
          const st = await fs.stat(full);
          results.push({ filePath: full, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };
  await walk(rootDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, maxFiles);
}

async function readFirstLine(filePath: string): Promise<string> {
  const fh = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(65536);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(0, nl) : text;
  } finally {
    await fh.close();
  }
}

export async function discoverLocalCodexSessions(options?: {
  home?: string;
  env?: NodeJS.ProcessEnv;
  limit?: number;
}): Promise<WorkbenchLocalSession[]> {
  const home = options?.home ?? os.homedir();
  const env = options?.env ?? process.env;
  const codexHome = env.CODEX_HOME?.trim() || path.join(home, '.codex');
  const limit = Math.max(1, Math.min(options?.limit ?? 40, 150));

  const indexMap = new Map<string, { title?: string; updatedAt?: string }>();
  try {
    const raw = await fs.readFile(path.join(codexHome, 'session_index.jsonl'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as { id?: string; thread_name?: string; updated_at?: string };
        if (obj.id) {
          indexMap.set(obj.id, {
            title: typeof obj.thread_name === 'string' ? obj.thread_name.trim() : undefined,
            updatedAt: typeof obj.updated_at === 'string' ? obj.updated_at : undefined,
          });
        }
      } catch {
        // skip malformed line
      }
    }
  } catch {
    // missing index is fine
  }

  const rolloutFiles = await collectRolloutFiles(path.join(codexHome, 'sessions'), limit * 2);
  const sessions: WorkbenchLocalSession[] = [];
  const seenIds = new Set<string>();

  for (const item of rolloutFiles) {
    if (sessions.length >= limit) break;
    try {
      const firstLine = await readFirstLine(item.filePath);
      if (!firstLine.trim()) continue;
      const meta = JSON.parse(firstLine) as {
        type?: string;
        timestamp?: string;
        payload?: {
          id?: string;
          session_id?: string;
          cwd?: string;
          timestamp?: string;
          git?: { branch?: string };
        };
      };
      const payload = meta.payload ?? {};
      const id = String(payload.id ?? payload.session_id ?? '').trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      const indexed = indexMap.get(id);
      sessions.push({
        id,
        engine: 'codex',
        title: indexed?.title || `Codex ${id.slice(0, 8)}`,
        cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
        branch: typeof payload.git?.branch === 'string' ? payload.git.branch : undefined,
        updatedAt: indexed?.updatedAt || payload.timestamp || meta.timestamp || new Date(item.mtimeMs).toISOString(),
        filePath: item.filePath,
      });
    } catch {
      // skip unreadable session
    }
  }

  sessions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return sessions.slice(0, limit);
}

export async function readLocalCodexSessionPreview(
  filePath: string,
  maxItems = 80,
): Promise<{
  id?: string;
  cwd?: string;
  branch?: string;
  items: WorkbenchItem[];
}> {
  const raw = await fs.readFile(filePath, 'utf8');
  let id: string | undefined;
  let cwd: string | undefined;
  let branch: string | undefined;
  const items: WorkbenchItem[] = [];
  let idx = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) || Date.now() : Date.now();
    const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : {}) as Record<string, unknown>;
    if (obj.type === 'session_meta') {
      if (typeof payload.id === 'string') id = payload.id;
      else if (typeof payload.session_id === 'string') id = payload.session_id;
      if (typeof payload.cwd === 'string') cwd = payload.cwd;
      const git = payload.git as { branch?: unknown } | undefined;
      if (typeof git?.branch === 'string') branch = git.branch;
      continue;
    }

    if (obj.type === 'response_item' && payload.type === 'message') {
      const role = String(payload.role ?? '');
      const content = Array.isArray(payload.content) ? payload.content : [];
      const textParts: string[] = [];
      for (const c of content) {
        if (typeof c === 'string') {
          textParts.push(c);
        } else if (c && typeof c === 'object') {
          const part = c as { type?: string; text?: string };
          if ((part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') && part.text) {
            textParts.push(part.text);
          }
        }
      }
      const text = textParts.join('\n').trim();
      if (!text) continue;
      if (role === 'user') {
        items.push({ id: `imp-${++idx}`, kind: 'user', text: text.slice(0, 8000), createdAt: ts });
      } else if (role === 'assistant') {
        items.push({ id: `imp-${++idx}`, kind: 'assistant', text: text.slice(0, 12000), status: 'completed', createdAt: ts });
      }
    }
  }

  return {
    id,
    cwd,
    branch,
    items: items.slice(-maxItems),
  };
}

export interface CodexApprovalCallbackRequest {
  id: string | number;
  kind: 'command' | 'file_change' | 'permissions' | 'user_input';
  title: string;
  detail: string;
  command?: string;
  filePath?: string;
  cwd?: string;
  questions?: WorkbenchUserInputQuestion[];
}

export interface CodexAppServerCallbacks {
  onNotification: (msg: { method: string; params?: Record<string, unknown> }) => void;
  onApprovalRequest: (req: CodexApprovalCallbackRequest) => Promise<WorkbenchApprovalDecision | WorkbenchApprovalResponse>;
  onExit: (err?: Error) => void;
}

export interface CodexAppServerOptions {
  executable: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  callbacks: CodexAppServerCallbacks;
}

export const MAX_CODEX_STDOUT_BUFFER_CHARS = 16 * 1024 * 1024;
export const DEFAULT_SUBPROCESS_KILL_GRACE_MS = 1_500;

/**
 * Gracefully terminates a child process with SIGTERM, escalating to an unref'd
 * SIGKILL timer if it does not exit within `graceMs` (cleared cleanly on `'exit'`).
 */
export function terminateChildWithGrace(
  child: ChildProcess,
  graceMs = DEFAULT_SUBPROCESS_KILL_GRACE_MS,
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

function normalizeApprovalResponse(
  res: WorkbenchApprovalDecision | WorkbenchApprovalResponse | undefined,
): WorkbenchApprovalResponse {
  if (!res) return { decision: 'decline' };
  if (typeof res === 'string') return { decision: res };
  return { decision: res.decision ?? 'decline', answers: res.answers };
}

/**
 * Minimal t3code-style line-delimited JSON-RPC client for `codex app-server --listen stdio://`.
 */
export class CodexAppServerClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private discardingOversizedLine = false;
  private stderrTail = '';
  private nextId = 1;
  private closed = false;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(private readonly opts: CodexAppServerOptions) {}

  async start(): Promise<void> {
    if (this.proc) return;
    if (this.closed) throw new Error('Codex app-server client is closed');
    const cleanEnv = buildCliProbeEnv(this.opts.executable, stripParentAgentEnv(this.opts.env ?? process.env));
    const spawnArgs = this.opts.args ?? ['app-server', '--listen', 'stdio://', '-c', 'analytics.enabled=false'];
    const resolved = resolveWindowsCommandSpawn(this.opts.executable, spawnArgs, { env: cleanEnv });
    const child = spawn(resolved.command, resolved.args, {
      cwd: this.opts.cwd,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    this.proc = child;
    this.buffer = '';
    this.discardingOversizedLine = false;
    this.stderrTail = '';
    child.stdin?.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EPIPE' && code !== 'ERR_STREAM_DESTROYED') {
        this.stderrTail = (this.stderrTail + `[stdin error] ${err.message}\n`).slice(-4096);
      }
      if (this.proc !== child || this.closed) return;
      for (const [id, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(err instanceof Error ? err : new Error(String(err)));
        this.pending.delete(id);
      }
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.handleChunk(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4096);
    });
    child.on('error', (err) => this.handleClose(err));
    child.on('exit', (code, signal) => {
      if (this.closed) return;
      const tail = this.stderrTail.trim();
      const suffix = tail ? ` — ${tail.slice(-600)}` : '';
      this.handleClose(new Error(`codex app-server exited (code=${code}, signal=${signal ?? 'none'})${suffix}`));
    });

    await this.request('initialize', {
      clientInfo: { name: 'rokbot-desktop', version: '0.2.1' },
    });
  }

  private handleClose(err?: Error): void {
    this.proc = null;
    this.buffer = '';
    this.discardingOversizedLine = false;
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err ?? new Error('codex app-server closed'));
      this.pending.delete(id);
    }
    if (!this.closed) {
      this.opts.callbacks.onExit(err);
    }
  }

  private handleChunk(chunk: string): void {
    if (this.discardingOversizedLine) {
      const nlIdx = chunk.indexOf('\n');
      if (nlIdx < 0) return;
      this.buffer = chunk.slice(nlIdx + 1);
      this.discardingOversizedLine = false;
    } else if (this.buffer.length + chunk.length > MAX_CODEX_STDOUT_BUFFER_CHARS) {
      const nlIdx = chunk.indexOf('\n');
      if (nlIdx < 0 || this.buffer.length + nlIdx > MAX_CODEX_STDOUT_BUFFER_CHARS) {
        this.buffer = '';
        if (nlIdx < 0) {
          this.discardingOversizedLine = true;
          return;
        }
        this.buffer = chunk.slice(nlIdx + 1);
      } else {
        this.buffer += chunk;
      }
    } else {
      this.buffer += chunk;
    }
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = idx > MAX_CODEX_STDOUT_BUFFER_CHARS ? '' : this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (msg.method && typeof msg.method === 'string' && msg.id !== undefined) {
        void this.handleServerRequest(msg as { id: string | number; method: string; params?: Record<string, unknown> });
        continue;
      }
      if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
        const waiter = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error) {
          const eObj = msg.error as { message?: string };
          waiter.reject(new Error(eObj?.message || JSON.stringify(msg.error)));
        } else {
          waiter.resolve(msg.result);
        }
        continue;
      }
      if (typeof msg.method === 'string') {
        this.opts.callbacks.onNotification({
          method: msg.method,
          params: (msg.params ?? {}) as Record<string, unknown>,
        });
      }
    }
    if (this.buffer.length > MAX_CODEX_STDOUT_BUFFER_CHARS) {
      this.buffer = '';
      this.discardingOversizedLine = true;
    }
  }

  private async handleServerRequest(msg: {
    id: string | number;
    method: string;
    params?: Record<string, unknown>;
  }): Promise<void> {
    const p = msg.params ?? {};
    if (msg.method === 'item/commandExecution/requestApproval' || msg.method === 'item/fileChange/requestApproval') {
      const kind = msg.method === 'item/fileChange/requestApproval' ? 'file_change' : 'command';
      const title = kind === 'file_change' ? '审批文件修改' : '审批命令执行';
      const commandText =
        kind === 'command'
          ? Array.isArray(p.command)
            ? p.command.map(String).join(' ')
            : String(p.command ?? '').trim()
          : '';
      const filePath =
        kind === 'file_change' && Array.isArray(p.changes) && p.changes[0] && typeof p.changes[0] === 'object'
          ? String((p.changes[0] as { path?: unknown }).path ?? '')
          : '';
      const detail =
        kind === 'file_change'
          ? String(p.reason ?? JSON.stringify(p.changes ?? p))
          : commandText || String(p.reason ?? '');
      let response: WorkbenchApprovalResponse = { decision: 'decline' };
      try {
        response = normalizeApprovalResponse(
          await this.opts.callbacks.onApprovalRequest({
            id: msg.id,
            kind,
            title,
            detail,
            ...(commandText ? { command: commandText } : {}),
            ...(filePath ? { filePath } : {}),
            ...(p.cwd ? { cwd: String(p.cwd) } : {}),
          }),
        );
      } catch {
        response = { decision: 'decline' };
      }
      this.send({ id: msg.id, result: { decision: response.decision } });
      return;
    }

    if (msg.method === 'item/permissions/requestApproval') {
      const detail = String(p.reason ?? JSON.stringify(p.permissions ?? p, null, 2));
      let response: WorkbenchApprovalResponse = { decision: 'decline' };
      try {
        response = normalizeApprovalResponse(
          await this.opts.callbacks.onApprovalRequest({
            id: msg.id,
            kind: 'permissions',
            title: '审批额外权限',
            detail,
            ...(p.cwd ? { cwd: String(p.cwd) } : {}),
          }),
        );
      } catch {
        response = { decision: 'decline' };
      }
      const granted = response.decision === 'decline' ? {} : (p.permissions ?? {});
      const scope = response.decision === 'acceptForSession' ? 'session' : 'turn';
      this.send({ id: msg.id, result: { permissions: granted, scope } });
      return;
    }

    if (msg.method === 'item/tool/requestUserInput') {
      const rawQuestions = Array.isArray(p.questions) ? p.questions : [];
      const questions: WorkbenchUserInputQuestion[] = rawQuestions
        .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === 'object'))
        .map((q, i) => ({
          id: String(q.id ?? `q${i + 1}`),
          header: q.header ? String(q.header) : undefined,
          question: String(q.question ?? ''),
          isOther: Boolean(q.isOther),
          isSecret: Boolean(q.isSecret),
          options: Array.isArray(q.options)
            ? q.options
                .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
                .map((o) => ({
                  label: String(o.label ?? ''),
                  description: o.description ? String(o.description) : undefined,
                }))
            : null,
        }));
      const detail = questions
        .map((q, i) => `${i + 1}. ${q.header ? `[${q.header}] ` : ''}${q.question}`)
        .join('\n');
      let response: WorkbenchApprovalResponse = { decision: 'decline' };
      try {
        response = normalizeApprovalResponse(
          await this.opts.callbacks.onApprovalRequest({
            id: msg.id,
            kind: 'user_input',
            title: '需要你的输入',
            detail,
            questions,
          }),
        );
      } catch {
        response = { decision: 'decline' };
      }
      const formattedAnswers: Record<string, { answers: string[] }> = {};
      if (response.decision !== 'decline') {
        for (const q of questions) {
          const val = response.answers?.[q.id];
          if (typeof val === 'string' && val.trim()) {
            formattedAnswers[q.id] = { answers: [val.trim()] };
          }
        }
      }
      this.send({ id: msg.id, result: { answers: formattedAnswers } });
      return;
    }

    if (msg.method === 'mcpServer/elicitation/request') {
      this.send({ id: msg.id, result: { action: 'decline', content: null } });
      return;
    }
    this.send({ id: msg.id, error: { code: -32601, message: 'Unsupported server request' } });
  }

  private send(payload: Record<string, unknown>): void {
    const stdin = this.proc?.stdin;
    if (!this.proc || !stdin || !stdin.writable || stdin.destroyed) return;
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // ignore synchronous write error on closing pipe
    }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    const stdin = this.proc?.stdin;
    if (!this.proc || !stdin || !stdin.writable || stdin.destroyed) {
      return Promise.reject(new Error('codex app-server is not running'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async startThread(params: {
    cwd: string;
    permissionMode: WorkbenchPermissionMode;
    model?: string;
    externalSessionId?: string;
  }): Promise<string> {
    const perm = mapCodexPermissionConfig(params.permissionMode, params.cwd);
    if (params.externalSessionId) {
      await this.request('thread/resume', {
        threadId: params.externalSessionId,
        cwd: params.cwd,
        approvalPolicy: perm.approvalPolicy,
        sandbox: perm.sandbox,
        ...(params.model ? { model: params.model } : {}),
      });
      return params.externalSessionId;
    }
    const res = (await this.request('thread/start', {
      cwd: params.cwd,
      approvalPolicy: perm.approvalPolicy,
      sandbox: perm.sandbox,
      ...(params.model ? { model: params.model } : {}),
    })) as { thread?: { id?: string } };
    const threadId = res?.thread?.id;
    if (!threadId) throw new Error('codex app-server did not return a thread id');
    return threadId;
  }

  async startTurn(params: {
    threadId: string;
    cwd: string;
    prompt: string;
    images?: Array<{ filePath: string }>;
    permissionMode: WorkbenchPermissionMode;
    model?: string;
    effort?: string;
  }): Promise<string | undefined> {
    const perm = mapCodexPermissionConfig(params.permissionMode, params.cwd);
    const effort = normalizeEffort(params.effort);
    const input: Array<{ type: 'text'; text: string } | { type: 'localImage'; path: string }> = [];
    if (params.prompt.trim()) {
      input.push({ type: 'text', text: params.prompt });
    }
    for (const img of params.images ?? []) {
      if (img.filePath?.trim()) {
        input.push({ type: 'localImage', path: img.filePath.trim() });
      }
    }
    if (input.length === 0) {
      input.push({ type: 'text', text: 'Please inspect the attached image(s).' });
    }
    const res = (await this.request('turn/start', {
      threadId: params.threadId,
      input,
      cwd: params.cwd,
      approvalPolicy: perm.approvalPolicy,
      sandboxPolicy: perm.sandboxPolicy,
      ...(params.model ? { model: params.model } : {}),
      ...(effort ? { effort } : {}),
    })) as { turn?: { id?: string } };
    return res?.turn?.id;
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    await this.request('turn/interrupt', { threadId, turnId }).catch(() => {});
  }

  close(): void {
    this.closed = true;
    this.buffer = '';
    this.discardingOversizedLine = false;
    const p = this.proc;
    this.proc = null;
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('codex app-server closed'));
      this.pending.delete(id);
    }
    if (p) {
      terminateChildWithGrace(p);
    }
  }
}
