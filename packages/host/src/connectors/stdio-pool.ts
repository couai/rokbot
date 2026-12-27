import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/**
 * Persistent JSON-RPC 2.0 `stdio` MCP connection pool.
 * Keeps long-lived child MCP processes warm across tool/resource/prompt calls,
 * performs `initialize` + `notifications/initialized`, handles
 * `notifications/tools/list_changed`, supports `AbortSignal`/timeout per call,
 * and auto-restarts crashed processes with bounded backoff.
 */

export interface StdioMcpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

interface StdioSession {
  connectorId: string;
  configKey: string;
  config: StdioMcpServerConfig;
  child: ChildProcessWithoutNullStreams;
  nextId: number;
  buffer: string;
  pending: Map<number, PendingRpc>;
  initialized: boolean;
  initPromise: Promise<void> | null;
  closed: boolean;
  restarts: number;
  lastRestartAtMs: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESTART_BACKOFF_MS = 10_000;
const MAX_STDIO_RESTARTS = 5;

function configFingerprint(cfg: StdioMcpServerConfig): string {
  return JSON.stringify({
    command: cfg.command,
    args: cfg.args ?? [],
    cwd: cfg.cwd ?? '',
    env: cfg.env ? Object.entries(cfg.env).sort(([a], [b]) => a.localeCompare(b)) : [],
  });
}

export class StdioMcpPool {
  private readonly sessions = new Map<string, StdioSession>();
  private readonly onToolsListChanged?: (connectorId: string) => void;

  constructor(opts?: { onToolsListChanged?: (connectorId: string) => void }) {
    this.onToolsListChanged = opts?.onToolsListChanged;
  }

  private getOrSpawnSession(connectorId: string, config: StdioMcpServerConfig): StdioSession {
    const key = configFingerprint(config);
    const existing = this.sessions.get(connectorId);
    if (existing && !existing.closed && existing.configKey === key && !existing.child.killed) {
      return existing;
    }
    if (existing) {
      this.destroySession(existing, new Error('MCP stdio session replaced'));
    }

    const child = spawn(config.command, config.args ?? [], {
      cwd: config.cwd || undefined,
      env: { ...process.env, ...(config.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const session: StdioSession = {
      connectorId,
      configKey: key,
      config,
      child,
      nextId: 1,
      buffer: '',
      pending: new Map(),
      initialized: false,
      initPromise: null,
      closed: false,
      restarts: existing ? existing.restarts + 1 : 0,
      lastRestartAtMs: Date.now(),
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      session.buffer += chunk;
      let nl: number;
      while ((nl = session.buffer.indexOf('\n')) >= 0) {
        const line = session.buffer.slice(0, nl).trim();
        session.buffer = session.buffer.slice(nl + 1);
        if (!line) continue;
        this.handleLine(session, line);
      }
    });

    child.stderr.on('data', () => {
      // Drain stderr so child never blocks on a full pipe buffer.
    });

    const onTerminate = (reason: string) => {
      if (session.closed) return;
      session.closed = true;
      session.initialized = false;
      for (const [, p] of session.pending.entries()) {
        clearTimeout(p.timer);
        p.cleanupAbort?.();
        p.reject(new Error(`MCP stdio server "${connectorId}" terminated: ${reason}`));
      }
      session.pending.clear();
      if (this.sessions.get(connectorId) === session) {
        this.sessions.delete(connectorId);
      }
    };

    child.on('error', (err) => onTerminate(err.message));
    child.on('exit', (code, signal) => onTerminate(`code=${code ?? 'null'} signal=${signal ?? 'null'}`));

    this.sessions.set(connectorId, session);
    return session;
  }

  private handleLine(session: StdioSession, line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Server-initiated notification
    if (msg.id === undefined && typeof msg.method === 'string') {
      if (msg.method === 'notifications/tools/list_changed') {
        try {
          this.onToolsListChanged?.(session.connectorId);
        } catch {
          // best effort
        }
      }
      return;
    }

    const id = typeof msg.id === 'number' ? msg.id : Number(msg.id);
    if (!Number.isFinite(id)) return;
    const pending = session.pending.get(id);
    if (!pending) return;
    session.pending.delete(id);
    clearTimeout(pending.timer);
    pending.cleanupAbort?.();

    if (msg.error && typeof msg.error === 'object') {
      const errObj = msg.error as { message?: string; code?: number };
      const err = new Error(errObj.message || `MCP RPC error ${errObj.code ?? ''}`.trim());
      pending.reject(err);
    } else {
      pending.resolve(msg.result);
    }
  }

  private sendRaw(session: StdioSession, payload: Record<string, unknown>): void {
    if (session.closed || !session.child.stdin.writable) {
      throw new Error(`MCP stdio server "${session.connectorId}" is not writable`);
    }
    session.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRpc(
    session: StdioSession,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error(`MCP call "${method}" aborted`), { name: 'AbortError' }));
    }
    const id = session.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!session.pending.has(id)) return;
        session.pending.delete(id);
        cleanupAbort?.();
        reject(Object.assign(new Error(`MCP stdio "${method}" timed out after ${timeoutMs}ms`), { name: 'TimeoutError' }));
      }, Math.max(100, timeoutMs));
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          if (!session.pending.has(id)) return;
          session.pending.delete(id);
          clearTimeout(timer);
          reject(Object.assign(new Error(`MCP stdio "${method}" aborted`), { name: 'AbortError' }));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      session.pending.set(id, { resolve, reject, timer, cleanupAbort });
      try {
        this.sendRaw(session, { jsonrpc: '2.0', id, method, params });
      } catch (err) {
        session.pending.delete(id);
        clearTimeout(timer);
        cleanupAbort?.();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async ensureInitialized(
    session: StdioSession,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<void> {
    if (session.initialized) return;
    if (session.initPromise) return session.initPromise;
    session.initPromise = (async () => {
      await this.sendRpc(
        session,
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {}, resources: {}, prompts: {} },
          clientInfo: { name: 'rokbot-host', version: '0.2.0' },
        },
        signal,
        timeoutMs,
      );
      this.sendRaw(session, { jsonrpc: '2.0', method: 'notifications/initialized' });
      session.initialized = true;
    })().finally(() => {
      session.initPromise = null;
    });
    return session.initPromise;
  }

  async request(
    connectorId: string,
    config: StdioMcpServerConfig,
    method: string,
    params: Record<string, unknown> = {},
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<unknown> {
    const existing = this.sessions.get(connectorId);
    if (existing && existing.restarts >= MAX_STDIO_RESTARTS && Date.now() - existing.lastRestartAtMs < MAX_RESTART_BACKOFF_MS) {
      throw new Error(`MCP stdio server "${connectorId}" exceeded restart limit; backing off`);
    }
    const session = this.getOrSpawnSession(connectorId, config);
    await this.ensureInitialized(session, opts?.signal, opts?.timeoutMs);
    return this.sendRpc(session, method, params, opts?.signal, opts?.timeoutMs);
  }

  private destroySession(session: StdioSession, reason: Error): void {
    session.closed = true;
    session.initialized = false;
    for (const [, p] of session.pending.entries()) {
      clearTimeout(p.timer);
      p.cleanupAbort?.();
      p.reject(reason);
    }
    session.pending.clear();
    try {
      session.child.kill('SIGTERM');
      const k = setTimeout(() => {
        try {
          if (!session.child.killed) session.child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500);
      k.unref?.();
    } catch {
      // ignore
    }
    if (this.sessions.get(session.connectorId) === session) {
      this.sessions.delete(session.connectorId);
    }
  }

  close(connectorId: string): void {
    const session = this.sessions.get(connectorId);
    if (!session) return;
    this.destroySession(session, new Error(`MCP stdio server "${connectorId}" closed`));
  }

  shutdownAll(): void {
    for (const session of [...this.sessions.values()]) {
      this.destroySession(session, new Error('MCP stdio pool shutting down'));
    }
  }

  isRunning(connectorId: string): boolean {
    const s = this.sessions.get(connectorId);
    return Boolean(s && !s.closed && !s.child.killed);
  }
}
