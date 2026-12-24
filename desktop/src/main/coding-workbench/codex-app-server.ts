import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  WorkbenchApprovalDecision,
  WorkbenchEffort,
  WorkbenchModelOption,
  WorkbenchPermissionMode,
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

export interface CodexAppServerCallbacks {
  onNotification: (msg: { method: string; params?: Record<string, unknown> }) => void;
  onApprovalRequest: (req: {
    id: string | number;
    kind: 'command' | 'file_change';
    title: string;
    detail: string;
    command?: string;
    filePath?: string;
    cwd?: string;
  }) => Promise<WorkbenchApprovalDecision>;
  onExit: (err?: Error) => void;
}

export interface CodexAppServerOptions {
  executable: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  callbacks: CodexAppServerCallbacks;
}

/**
 * Minimal t3code-style line-delimited JSON-RPC client for `codex app-server --listen stdio://`.
 */
export class CodexAppServerClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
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
    const cleanEnv = stripParentAgentEnv(this.opts.env ?? process.env);
    const exeDir = path.dirname(this.opts.executable);
    if (process.platform !== 'win32') {
      const existingPath = cleanEnv.PATH ?? '';
      cleanEnv.PATH = [exeDir, '/opt/homebrew/bin', '/usr/local/bin', existingPath].filter(Boolean).join(':');
    }
    const spawnArgs = this.opts.args ?? ['app-server', '--listen', 'stdio://', '-c', 'analytics.enabled=false'];
    const child = spawn(this.opts.executable, spawnArgs, {
      cwd: this.opts.cwd,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.handleChunk(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', () => {
      // Drain stderr to prevent pipe backpressure; protocol errors arrive on stdout JSON-RPC.
    });
    child.on('error', (err) => this.handleClose(err));
    child.on('exit', (code, signal) => {
      if (this.closed) return;
      this.handleClose(new Error(`codex app-server exited (code=${code}, signal=${signal ?? 'none'})`));
    });

    await this.request('initialize', {
      clientInfo: { name: 'rokbot-desktop', version: '0.1.9' },
    });
  }

  private handleClose(err?: Error): void {
    this.proc = null;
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
    this.buffer += chunk;
    if (this.buffer.length > 16 * 1024 * 1024) {
      this.buffer = '';
      return;
    }
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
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
      let decision: WorkbenchApprovalDecision = 'decline';
      try {
        decision = await this.opts.callbacks.onApprovalRequest({
          id: msg.id,
          kind,
          title,
          detail,
          ...(commandText ? { command: commandText } : {}),
          ...(filePath ? { filePath } : {}),
          ...(p.cwd ? { cwd: String(p.cwd) } : {}),
        });
      } catch {
        decision = 'decline';
      }
      this.send({ id: msg.id, result: { decision } });
      return;
    }

    if (msg.method === 'item/permissions/requestApproval') {
      this.send({ id: msg.id, result: { permissions: {}, scope: 'turn' } });
      return;
    }
    if (msg.method === 'mcpServer/elicitation/request') {
      this.send({ id: msg.id, result: { action: 'decline', content: null } });
      return;
    }
    this.send({ id: msg.id, error: { code: -32601, message: 'Unsupported server request' } });
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.proc || this.proc.stdin.destroyed) return;
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    if (!this.proc || this.proc.stdin.destroyed) {
      return Promise.reject(new Error('codex app-server is not running'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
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
    permissionMode: WorkbenchPermissionMode;
    model?: string;
    effort?: string;
  }): Promise<string | undefined> {
    const perm = mapCodexPermissionConfig(params.permissionMode, params.cwd);
    const effort = normalizeEffort(params.effort);
    const res = (await this.request('turn/start', {
      threadId: params.threadId,
      input: [{ type: 'text', text: params.prompt }],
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
    const p = this.proc;
    this.proc = null;
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('codex app-server closed'));
      this.pending.delete(id);
    }
    if (p && !p.killed) {
      try {
        p.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }
}
