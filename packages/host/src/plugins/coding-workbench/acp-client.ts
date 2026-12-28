import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { probeCliBinary } from './codex-bridge.js';
import { stripParentAgentEnv } from './codex-app-server.js';
import type {
  WorkbenchApprovalDecision,
  WorkbenchEngineInfo,
  WorkbenchPermissionMode,
} from './types.js';

export interface AcpMcpInjectionConfig {
  url: string;
  token: string;
  name?: string;
  stdioBridgeCommand?: {
    command: string;
    args: string[];
    env?: Record<string, string>;
  };
}

export interface AcpToolCallUpdate {
  toolCallId: string;
  title?: string;
  kind?: 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | string;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | string;
  command?: string;
  text?: string;
  changes?: Array<{ path: string; kind?: string; diff?: string }>;
}

export interface AcpAgentClientCallbacks {
  onTextDelta: (text: string) => void;
  onThoughtDelta: (text: string) => void;
  onToolCall: (update: AcpToolCallUpdate) => void;
  onApprovalRequest: (req: {
    id: string;
    kind: 'command' | 'file_change';
    title: string;
    detail: string;
    command?: string;
    filePath?: string;
    cwd?: string;
  }) => Promise<WorkbenchApprovalDecision>;
  onExit: (err?: Error) => void;
}

export interface AcpAgentClientOptions {
  executable: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  permissionMode?: WorkbenchPermissionMode;
  mcpConfig?: AcpMcpInjectionConfig | null;
  callbacks: AcpAgentClientCallbacks;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function parseCommandString(raw: string): { command: string; args: string[] } | null {
  const s = raw.trim();
  if (!s) return null;
  const parts: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        parts.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  if (parts.length === 0) return null;
  return { command: parts[0]!, args: parts.slice(1) };
}

function resolveNearestRealPath(target: string): string {
  let cur = path.resolve(target);
  const suffix: string[] = [];
  while (true) {
    try {
      const real = fsSync.realpathSync(cur);
      return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(target);
      suffix.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  const absRoot = path.resolve(root);
  const absCand = path.resolve(absRoot, candidate);
  if (absCand !== absRoot && !absCand.startsWith(absRoot + path.sep)) return false;
  const realRoot = resolveNearestRealPath(absRoot);
  const realCand = resolveNearestRealPath(absCand);
  return realCand === realRoot || realCand.startsWith(realRoot + path.sep);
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
    if (obj.type === 'diff' && typeof obj.path === 'string') {
      return `diff ${obj.path}`;
    }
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

export interface ProbedAcpEngines {
  agy: WorkbenchEngineInfo & { defaultArgs: string[] };
  acp: WorkbenchEngineInfo & { defaultArgs: string[]; agentLabel?: string };
}

export async function probeAcpEngines(options?: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  customAgyPath?: string;
  customAcpCommand?: string;
}): Promise<ProbedAcpEngines> {
  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;
  const agyExeName = process.platform === 'win32' ? 'agy.exe' : 'agy';

  const agyProbe = await probeCliBinary(agyExeName, {
    env,
    envOverrideKey: 'ROKBOT_AGY_PATH',
    customPath: options?.customAgyPath,
    appBundlePaths:
      process.platform === 'darwin'
        ? [path.join(homeDir, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy']
        : [path.join(homeDir, '.local', 'bin', agyExeName)],
    homeDir,
  });

  const agyInfo: ProbedAcpEngines['agy'] = {
    id: 'agy',
    name: 'Antigravity (ACP)',
    available: agyProbe.available,
    executable: agyProbe.path,
    defaultArgs: ['acp'],
    models: [],
  };

  let acpInfo: ProbedAcpEngines['acp'] = {
    id: 'acp',
    name: 'ACP Agent',
    available: false,
    defaultArgs: [],
    models: [],
  };

  const customParsed = parseCommandString(options?.customAcpCommand || env.ROKBOT_ACP_COMMAND || '');
  if (customParsed) {
    acpInfo = {
      id: 'acp',
      name: `ACP (${path.basename(customParsed.command)})`,
      available: true,
      executable: customParsed.command,
      defaultArgs: customParsed.args,
      agentLabel: path.basename(customParsed.command),
      models: [],
    };
  } else {
    const candidates: Array<{ bin: string; args: string[]; label: string }> = [
      { bin: 'gemini', args: ['--experimental-acp'], label: 'Gemini CLI' },
      { bin: 'claude-agent-acp', args: [], label: 'Claude ACP' },
      { bin: 'codex-acp', args: [], label: 'Codex ACP' },
      { bin: 'opencode', args: ['acp'], label: 'OpenCode' },
    ];
    for (const c of candidates) {
      const exe = process.platform === 'win32' ? `${c.bin}.exe` : c.bin;
      const p = await probeCliBinary(exe, { env, homeDir });
      if (p.available && p.path) {
        acpInfo = {
          id: 'acp',
          name: `ACP (${c.label})`,
          available: true,
          executable: p.path,
          defaultArgs: c.args,
          agentLabel: c.label,
          models: [],
        };
        break;
      }
    }
  }

  return { agy: agyInfo, acp: acpInfo };
}

/**
 * Zero-dependency line-delimited JSON-RPC 2.0 client for the Agent Client Protocol (ACP v1).
 * Automatically injects the RokBot MCP server into `session/new` when configured.
 */
export class AcpAgentClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private closed = false;
  private pending = new Map<number, PendingRpc>();
  private agentCapabilities: Record<string, unknown> = {};
  private sessionId: string | null = null;
  private approvalCounter = 0;

  constructor(private readonly opts: AcpAgentClientOptions) {}

  get activeSessionId(): string | null {
    return this.sessionId;
  }

  async start(): Promise<void> {
    if (this.proc) return;
    if (this.closed) throw new Error('ACP client is closed');
    const cleanEnv = stripParentAgentEnv(this.opts.env ?? process.env);
    const exeDir = path.dirname(this.opts.executable);
    if (process.platform !== 'win32') {
      const existingPath = cleanEnv.PATH ?? '';
      cleanEnv.PATH = [exeDir, path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', existingPath]
        .filter(Boolean)
        .join(':');
    }
    const child = spawn(this.opts.executable, this.opts.args ?? [], {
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
      // Drain stderr to avoid blocking child process stdout.
    });
    child.on('error', (err) => this.handleClose(err));
    child.on('exit', (code, signal) => {
      if (this.closed) return;
      this.handleClose(new Error(`ACP agent exited (code=${code}, signal=${signal ?? 'none'})`));
    });

    const initRes = (await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: false,
      },
      clientInfo: { name: 'rokbot-workbench', version: '0.2.1' },
    })) as { agentCapabilities?: Record<string, unknown> } | undefined;
    this.agentCapabilities = initRes?.agentCapabilities ?? {};
  }

  private buildMcpServersParam(): Array<Record<string, unknown>> {
    const cfg = this.opts.mcpConfig;
    if (!cfg) return [];
    const mcpCaps = (this.agentCapabilities.mcpCapabilities ?? {}) as { http?: boolean; sse?: boolean };
    const serverName = cfg.name || 'rokbot';
    if (mcpCaps.http !== false && cfg.url && cfg.token) {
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

  async ensureSession(cwd: string, externalSessionId?: string): Promise<string> {
    if (this.sessionId) return this.sessionId;
    const mcpServers = this.buildMcpServersParam();
    if (externalSessionId) {
      try {
        await this.request('session/load', { sessionId: externalSessionId, cwd, mcpServers }, 15_000);
        this.sessionId = externalSessionId;
        return externalSessionId;
      } catch {
        // fall through to creating a fresh session if load is unsupported
      }
    }
    const res = (await this.request('session/new', { cwd, mcpServers }, 30_000)) as { sessionId?: string };
    const sid = String(res?.sessionId ?? '').trim();
    if (!sid) throw new Error('ACP session/new returned no sessionId');
    this.sessionId = sid;
    return sid;
  }

  async promptTurn(prompt: string): Promise<{ stopReason?: string }> {
    const sid = await this.ensureSession(this.opts.cwd);
    const res = (await this.request(
      'session/prompt',
      {
        sessionId: sid,
        prompt: [{ type: 'text', text: prompt }],
      },
      10 * 60_000,
    )) as { stopReason?: string } | undefined;
    return { stopReason: res?.stopReason };
  }

  cancel(): void {
    if (!this.proc || !this.sessionId || this.closed) return;
    this.sendRaw({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: this.sessionId },
    });
  }

  close(): void {
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('ACP client closed'));
    }
    this.pending.clear();
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }

  private handleClose(err?: Error): void {
    this.proc = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err ?? new Error('ACP agent closed'));
    }
    this.pending.clear();
    if (!this.closed) {
      this.closed = true;
      this.opts.callbacks.onExit(err);
    }
  }

  private sendRaw(obj: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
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

  private handleChunk(chunk: string): void {
    this.buffer += chunk;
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
      if (typeof msg.id === 'number' && !msg.method) {
        const waiter = this.pending.get(msg.id);
        if (!waiter) continue;
        this.pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error && typeof msg.error === 'object') {
          const errObj = msg.error as { message?: string };
          waiter.reject(new Error(errObj.message || 'ACP JSON-RPC error'));
        } else {
          waiter.resolve(msg.result);
        }
        continue;
      }
      if (typeof msg.method === 'string' && msg.id !== undefined) {
        void this.handleIncomingRequest(msg.id as string | number, msg.method, (msg.params ?? {}) as Record<string, unknown>);
        continue;
      }
      if (typeof msg.method === 'string') {
        this.handleNotification(msg.method, (msg.params ?? {}) as Record<string, unknown>);
      }
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== 'session/update') return;
    const update = (params.update ?? params) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? update.type ?? '');
    if (kind === 'agent_message_chunk') {
      const text = extractTextFromContent(update.content);
      if (text) this.opts.callbacks.onTextDelta(text);
      return;
    }
    if (kind === 'agent_thought_chunk') {
      const text = extractTextFromContent(update.content);
      if (text) this.opts.callbacks.onThoughtDelta(text);
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId ?? update.id ?? `acp-tc-${Date.now()}`);
      const rawInput = (update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {}) as Record<string, unknown>;
      const command = typeof rawInput.command === 'string' ? rawInput.command : undefined;
      const changes = extractChangesFromContent(update.content);
      const text = extractTextFromContent(update.content) || extractTextFromContent(update.rawOutput);
      this.opts.callbacks.onToolCall({
        toolCallId,
        title: typeof update.title === 'string' ? update.title : command || undefined,
        kind: typeof update.kind === 'string' ? update.kind : undefined,
        status: typeof update.status === 'string' ? update.status : undefined,
        command,
        text: text || undefined,
        changes: changes.length > 0 ? changes : undefined,
      });
    }
  }

  private async handleIncomingRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (method === 'session/request_permission') {
      const options = Array.isArray(params.options)
        ? (params.options as Array<{ optionId?: string; name?: string; kind?: string }>)
        : [];
      const pickOption = (preferredKinds: string[]) =>
        options.find((o) => o.kind && preferredKinds.includes(o.kind)) ?? options[0];

      if (this.opts.permissionMode === 'fullAccess') {
        const allow = pickOption(['allow_always', 'allow_once']);
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          result: {
            outcome: allow?.optionId
              ? { outcome: 'selected', optionId: allow.optionId }
              : { outcome: 'cancelled' },
          },
        });
        return;
      }

      const tc = (params.toolCall ?? {}) as Record<string, unknown>;
      const approvalId = `acp-perm-${++this.approvalCounter}-${Date.now()}`;
      const tcKind = String(tc.kind ?? '');
      const title = String(tc.title ?? 'ACP 权限请求');
      const rawInput = (tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {}) as Record<string, unknown>;
      const command = typeof rawInput.command === 'string' ? rawInput.command : undefined;
      const decision = await this.opts.callbacks.onApprovalRequest({
        id: approvalId,
        kind: tcKind === 'edit' || tcKind === 'delete' || tcKind === 'move' ? 'file_change' : 'command',
        title,
        detail: command || extractTextFromContent(tc.content) || title,
        command,
        cwd: this.opts.cwd,
      });

      if (decision === 'decline') {
        const rej = pickOption(['reject_once', 'reject_always']);
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          result: {
            outcome: rej?.optionId
              ? { outcome: 'selected', optionId: rej.optionId }
              : { outcome: 'cancelled' },
          },
        });
        return;
      }

      const chosen =
        decision === 'acceptForSession'
          ? pickOption(['allow_always', 'allow_once'])
          : pickOption(['allow_once', 'allow_always']);
      this.sendRaw({
        jsonrpc: '2.0',
        id,
        result: {
          outcome: chosen?.optionId
            ? { outcome: 'selected', optionId: chosen.optionId }
            : { outcome: 'cancelled' },
        },
      });
      return;
    }

    if (method === 'fs/read_text_file') {
      const rel = String(params.path ?? '');
      if (!rel || !isPathInsideRoot(rel, this.opts.cwd)) {
        this.sendRaw({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Path outside workspace root' } });
        return;
      }
      try {
        const abs = path.resolve(this.opts.cwd, rel);
        const stat = await fs.stat(abs);
        if (stat.size > 5 * 1024 * 1024) {
          this.sendRaw({ jsonrpc: '2.0', id, error: { code: -32602, message: 'File exceeds 5 MiB read limit' } });
          return;
        }
        const content = await fs.readFile(abs, 'utf8');
        this.sendRaw({ jsonrpc: '2.0', id, result: { content } });
      } catch (err) {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    if (method === 'fs/write_text_file') {
      const rel = String(params.path ?? '');
      if (!rel || !isPathInsideRoot(rel, this.opts.cwd)) {
        this.sendRaw({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Path outside workspace root' } });
        return;
      }
      if (this.opts.permissionMode !== 'fullAccess') {
        const approvalId = `acp-write-${++this.approvalCounter}-${Date.now()}`;
        const decision = await this.opts.callbacks.onApprovalRequest({
          id: approvalId,
          kind: 'file_change',
          title: `Write file: ${rel}`,
          detail: `ACP agent requested fs/write_text_file on ${rel}`,
          filePath: path.resolve(this.opts.cwd, rel),
          cwd: this.opts.cwd,
        });
        if (decision === 'decline') {
          this.sendRaw({ jsonrpc: '2.0', id, error: { code: -32001, message: 'File write declined by user' } });
          return;
        }
      }
      try {
        const abs = path.resolve(this.opts.cwd, rel);
        if (!isPathInsideRoot(abs, this.opts.cwd)) {
          this.sendRaw({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Path outside workspace root' } });
          return;
        }
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, String(params.content ?? ''), 'utf8');
        this.sendRaw({ jsonrpc: '2.0', id, result: null });
      } catch (err) {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    this.sendRaw({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not supported: ${method}` } });
  }
}
