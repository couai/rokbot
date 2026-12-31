import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { raceWithAbort } from '../kernel/engine/tool-timeout-policy.js';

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
}

interface RestartTracker {
  configKey: string;
  restarts: number;
  lastFailureAtMs: number;
  healthySinceMs: number | null;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_BACKOFF_BASE_MS = 200;
const MAX_RESTART_BACKOFF_MS = 10_000;
const MAX_STDIO_RESTARTS = 5;
const HEALTHY_UPTIME_RESET_MS = 30_000;
const MAX_STDIO_BUFFER_BYTES = 4 * 1024 * 1024;

const SAFE_ENV_BASE_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'SHELL'] as const;
const SAFE_WIN32_ENV_KEYS = ['SystemRoot', 'TEMP', 'TMP', 'PATHEXT'] as const;

export function buildSanitizedStdioEnv(explicitEnv?: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const key of SAFE_ENV_BASE_KEYS) {
    const val = process.env[key];
    if (typeof val === 'string') base[key] = val;
  }
  if (process.platform === 'win32') {
    for (const key of SAFE_WIN32_ENV_KEYS) {
      const val = process.env[key];
      if (typeof val === 'string') base[key] = val;
    }
  }
  if (explicitEnv) {
    for (const [k, v] of Object.entries(explicitEnv)) {
      base[k] = v;
    }
  }
  return base;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('MCP call aborted during restart backoff'), { name: 'AbortError' }));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup?.();
      resolve();
    }, ms);
    timer.unref?.();
    let cleanup: (() => void) | undefined;
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('MCP call aborted during restart backoff'), { name: 'AbortError' }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      cleanup = () => signal.removeEventListener('abort', onAbort);
    }
  });
}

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
  private readonly restartTrackers = new Map<string, RestartTracker>();
  private readonly closeEpochs = new Map<string, number>();
  private readonly backoffControllers = new Map<string, Set<AbortController>>();
  private disposed = false;
  private readonly onToolsListChanged?: (connectorId: string) => void;
  private readonly maxRestarts: number;
  private readonly maxRestartBackoffMs: number;
  private readonly backoffBaseMs: number;
  private readonly healthyResetMs: number;

  constructor(opts?: {
    onToolsListChanged?: (connectorId: string) => void;
    maxRestarts?: number;
    maxRestartBackoffMs?: number;
    backoffBaseMs?: number;
    healthyResetMs?: number;
  }) {
    this.onToolsListChanged = opts?.onToolsListChanged;
    this.maxRestarts = opts?.maxRestarts ?? MAX_STDIO_RESTARTS;
    this.maxRestartBackoffMs = opts?.maxRestartBackoffMs ?? MAX_RESTART_BACKOFF_MS;
    this.backoffBaseMs = opts?.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.healthyResetMs = opts?.healthyResetMs ?? HEALTHY_UPTIME_RESET_MS;
  }

  private recordFailure(connectorId: string, configKey: string): void {
    const prev = this.restartTrackers.get(connectorId);
    const now = Date.now();
    const wasHealthyLongEnough =
      prev?.configKey === configKey &&
      prev.healthySinceMs !== null &&
      now - prev.healthySinceMs >= this.healthyResetMs;
    const restarts = prev && prev.configKey === configKey && !wasHealthyLongEnough ? prev.restarts + 1 : 1;
    this.restartTrackers.set(connectorId, {
      configKey,
      restarts,
      lastFailureAtMs: now,
      healthySinceMs: null,
    });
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

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(config.command, config.args ?? [], {
        cwd: config.cwd || undefined,
        env: buildSanitizedStdioEnv(config.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      this.recordFailure(connectorId, key);
      throw err;
    }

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
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (session.closed) return;
      const totalBytes = Buffer.byteLength(session.buffer, 'utf8') + Buffer.byteLength(chunk, 'utf8');
      if (totalBytes > MAX_STDIO_BUFFER_BYTES) {
        this.destroySession(
          session,
          new Error(`MCP stdio server "${connectorId}" stdout buffer exceeded ${MAX_STDIO_BUFFER_BYTES} bytes`),
        );
        this.recordFailure(connectorId, session.configKey);
        return;
      }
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

    child.stdin.on('error', () => {
      // Ignore EPIPE or stream errors when child exits mid-write.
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
      this.recordFailure(connectorId, session.configKey);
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
          if (
            session.initialized &&
            !session.closed &&
            !session.child.killed &&
            session.child.stdin?.writable
          ) {
            try {
              const cancelPayload = `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/cancelled',
                params: { requestId: id, reason: 'Client cancelled request' },
              })}\n`;
              session.child.stdin.write(cancelPayload, () => {
                // Ignore async write / EPIPE errors on cancellation notification.
              });
            } catch {
              // Ignore sync EPIPE / stream write errors on cancellation notification.
            }
          }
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
    if (signal?.aborted) {
      throw Object.assign(new Error('MCP stdio "initialize" aborted'), { name: 'AbortError' });
    }
    if (!session.initPromise) {
      const initTimeoutMs = Math.max(100, timeoutMs);
      const p = (async () => {
        try {
          await this.sendRpc(
            session,
            'initialize',
            {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {}, resources: {}, prompts: {} },
              clientInfo: { name: 'rokbot-host', version: '0.2.0' },
            },
            undefined,
            initTimeoutMs,
          );
          this.sendRaw(session, { jsonrpc: '2.0', method: 'notifications/initialized' });
          session.initialized = true;
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          if (!session.closed) {
            this.destroySession(session, error);
            this.recordFailure(session.connectorId, session.configKey);
          }
          throw error;
        }
      })().finally(() => {
        if (session.initPromise === p) {
          session.initPromise = null;
        }
      });
      // Prevent unhandled rejection if every caller aborts before the shared initialize fails.
      p.catch(() => undefined);
      session.initPromise = p;
    }
    try {
      await raceWithAbort(session.initPromise, signal, 'MCP stdio "initialize"');
    } catch (err) {
      if (signal?.aborted && (!(err instanceof Error) || (err.name !== 'AbortError' && err.name !== 'TimeoutError'))) {
        throw Object.assign(new Error(err instanceof Error ? err.message : 'MCP stdio "initialize" aborted'), {
          name: 'AbortError',
        });
      }
      throw err;
    }
  }

  async request(
    connectorId: string,
    config: StdioMcpServerConfig,
    method: string,
    params: Record<string, unknown> = {},
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<unknown> {
    if (this.disposed) {
      throw new Error('MCP stdio pool shutting down');
    }
    if (opts?.signal?.aborted) {
      throw Object.assign(new Error(`MCP call "${method}" aborted`), { name: 'AbortError' });
    }
    const startEpoch = this.closeEpochs.get(connectorId) ?? 0;
    const key = configFingerprint(config);
    const existing = this.sessions.get(connectorId);
    const hasActiveSession = Boolean(existing && !existing.closed && existing.configKey === key && !existing.child.killed);
    const tracker = this.restartTrackers.get(connectorId);
    if (tracker && tracker.configKey !== key) {
      this.restartTrackers.delete(connectorId);
    } else if (!hasActiveSession && tracker && tracker.restarts > 0) {
      const elapsed = Date.now() - tracker.lastFailureAtMs;
      if (tracker.restarts >= this.maxRestarts) {
        if (elapsed < this.maxRestartBackoffMs) {
          throw new Error(`MCP stdio server "${connectorId}" exceeded restart limit; backing off`);
        }
      } else {
        const backoffMs = Math.min(this.maxRestartBackoffMs, this.backoffBaseMs * 2 ** (tracker.restarts - 1));
        const remainingMs = backoffMs - elapsed;
        if (remainingMs > 0) {
          const backoffController = new AbortController();
          let controllers = this.backoffControllers.get(connectorId);
          if (!controllers) {
            controllers = new Set();
            this.backoffControllers.set(connectorId, controllers);
          }
          controllers.add(backoffController);
          const combinedSignal = opts?.signal
            ? AbortSignal.any([opts.signal, backoffController.signal])
            : backoffController.signal;
          try {
            await sleepWithAbort(remainingMs, combinedSignal);
          } catch (err) {
            if (this.disposed) {
              throw new Error('MCP stdio pool shutting down');
            }
            if ((this.closeEpochs.get(connectorId) ?? 0) !== startEpoch) {
              throw new Error(`MCP stdio server "${connectorId}" closed`);
            }
            throw err;
          } finally {
            const set = this.backoffControllers.get(connectorId);
            if (set) {
              set.delete(backoffController);
              if (set.size === 0) {
                this.backoffControllers.delete(connectorId);
              }
            }
          }
        }
      }
    }

    if (this.disposed) {
      throw new Error('MCP stdio pool shutting down');
    }
    if ((this.closeEpochs.get(connectorId) ?? 0) !== startEpoch) {
      throw new Error(`MCP stdio server "${connectorId}" closed`);
    }

    const session = this.getOrSpawnSession(connectorId, config);
    if (this.disposed || (this.closeEpochs.get(connectorId) ?? 0) !== startEpoch) {
      this.destroySession(
        session,
        new Error(this.disposed ? 'MCP stdio pool shutting down' : `MCP stdio server "${connectorId}" closed`),
      );
      throw new Error(this.disposed ? 'MCP stdio pool shutting down' : `MCP stdio server "${connectorId}" closed`);
    }
    await this.ensureInitialized(session, opts?.signal, opts?.timeoutMs);
    if (this.disposed || (this.closeEpochs.get(connectorId) ?? 0) !== startEpoch) {
      this.destroySession(
        session,
        new Error(this.disposed ? 'MCP stdio pool shutting down' : `MCP stdio server "${connectorId}" closed`),
      );
      throw new Error(this.disposed ? 'MCP stdio pool shutting down' : `MCP stdio server "${connectorId}" closed`);
    }
    const result = await this.sendRpc(session, method, params, opts?.signal, opts?.timeoutMs);
    const currentTracker = this.restartTrackers.get(connectorId);
    const now = Date.now();
    if (!currentTracker || currentTracker.configKey !== key) {
      this.restartTrackers.set(connectorId, {
        configKey: key,
        restarts: 0,
        lastFailureAtMs: 0,
        healthySinceMs: now,
      });
    } else {
      if (currentTracker.healthySinceMs === null) {
        currentTracker.healthySinceMs = now;
      }
      if (
        currentTracker.restarts >= this.maxRestarts ||
        now - currentTracker.healthySinceMs >= this.healthyResetMs
      ) {
        currentTracker.restarts = 0;
        currentTracker.lastFailureAtMs = 0;
        currentTracker.healthySinceMs = now;
      }
    }
    return result;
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
    const alreadyExited = session.child.exitCode !== null || session.child.signalCode !== null;
    if (!alreadyExited) {
      const pid = session.child.pid;
      const sendSignal = (sig: NodeJS.Signals) => {
        if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
          try {
            process.kill(-pid, sig);
            return;
          } catch {
            // Fallback to direct child kill when process group is unavailable.
          }
        }
        try {
          session.child.kill(sig);
        } catch {
          // ignore
        }
      };

      sendSignal('SIGTERM');
      const killTimer = setTimeout(() => {
        if (session.child.exitCode !== null || session.child.signalCode !== null) return;
        sendSignal('SIGKILL');
      }, 2_000);
      killTimer.unref?.();
      session.child.once('exit', () => {
        clearTimeout(killTimer);
      });
    }
    if (this.sessions.get(session.connectorId) === session) {
      this.sessions.delete(session.connectorId);
    }
  }

  close(connectorId: string): void {
    this.closeEpochs.set(connectorId, (this.closeEpochs.get(connectorId) ?? 0) + 1);
    const controllers = this.backoffControllers.get(connectorId);
    if (controllers) {
      this.backoffControllers.delete(connectorId);
      const err = new Error(`MCP stdio server "${connectorId}" closed`);
      for (const ac of [...controllers]) {
        ac.abort(err);
      }
    }
    this.restartTrackers.delete(connectorId);
    const session = this.sessions.get(connectorId);
    if (!session) return;
    this.destroySession(session, new Error(`MCP stdio server "${connectorId}" closed`));
  }

  shutdownAll(): void {
    this.disposed = true;
    for (const [connectorId, controllers] of [...this.backoffControllers.entries()]) {
      this.closeEpochs.set(connectorId, (this.closeEpochs.get(connectorId) ?? 0) + 1);
      const err = new Error('MCP stdio pool shutting down');
      for (const ac of [...controllers]) {
        ac.abort(err);
      }
    }
    this.backoffControllers.clear();
    this.restartTrackers.clear();
    for (const session of [...this.sessions.values()]) {
      this.closeEpochs.set(session.connectorId, (this.closeEpochs.get(session.connectorId) ?? 0) + 1);
      this.destroySession(session, new Error('MCP stdio pool shutting down'));
    }
  }

  dispose(): void {
    this.shutdownAll();
  }

  isRunning(connectorId: string): boolean {
    const s = this.sessions.get(connectorId);
    return Boolean(s && !s.closed && !s.child.killed);
  }
}
