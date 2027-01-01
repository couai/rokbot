import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

type DaemonChild = ChildProcessByStdio<Writable, Readable, null>;

const DEFAULT_KILL_GRACE_MS = 1_500;
const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024;

function terminateDaemonChild(child: DaemonChild, graceMs = DEFAULT_KILL_GRACE_MS): void {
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

interface PendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent stdio JSON-line client for the native macOS `rokbot-cua-helper daemon`.
 * Eliminates per-action process cold start (~200-450ms -> <10ms).
 */
export class MacOsCuaDaemonClient {
  private child: DaemonChild | null = null;
  private stdoutBuf = '';
  private stdoutBufBytes = 0;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly helperPath: string,
    private readonly idleMs = 120_000,
  ) {}

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.dispose();
      }
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private ensureStarted(): DaemonChild {
    if (
      this.child &&
      !this.child.killed &&
      this.child.exitCode === null &&
      this.child.stdin &&
      this.child.stdin.writable &&
      !this.child.stdin.destroyed
    ) {
      return this.child;
    }
    const child = spawn(this.helperPath, ['daemon'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const teardown = (reason: string) => {
      if (this.child !== child) {
        return;
      }
      this.child = null;
      this.stdoutBuf = '';
      this.stdoutBufBytes = 0;
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(reason));
      }
    };
    child.stdin?.on('error', (err) => {
      if (this.child !== child) return;
      teardown(`macOS CUA daemon stdin error: ${err.message}`);
    });
    child.unref?.();
    this.stdoutBuf = '';
    this.stdoutBufBytes = 0;
    this.child = child;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return;
      this.stdoutBufBytes += Buffer.byteLength(chunk, 'utf8');
      if (this.stdoutBufBytes > MAX_STDOUT_BUFFER_BYTES) {
        teardown('macOS CUA daemon stdout buffer exceeded 16MB limit');
        terminateDaemonChild(child);
        return;
      }
      this.stdoutBuf += chunk;
      let nl = this.stdoutBuf.indexOf('\n');
      const hadNewline = nl !== -1;
      while (nl !== -1) {
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        nl = this.stdoutBuf.indexOf('\n');
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const id = typeof parsed.id === 'number' ? parsed.id : Number(parsed.id);
          const entry = Number.isFinite(id) ? this.pending.get(id) : undefined;
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.resolve(parsed);
          }
        } catch {
          // ignore non-JSON noise
        }
      }
      if (hadNewline) {
        this.stdoutBufBytes = this.stdoutBuf.length === 0 ? 0 : Buffer.byteLength(this.stdoutBuf, 'utf8');
      }
      if (this.pending.size === 0) this.resetIdleTimer();
    });

    child.once('error', (err) => teardown(`macOS CUA daemon error: ${err.message}`));
    child.once('close', (code) => teardown(`macOS CUA daemon exited (${code ?? 'null'})`));

    this.resetIdleTimer();
    return child;
  }

  async call(
    cmd: string,
    flags: Record<string, string | number | boolean | undefined> = {},
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> {
    const child = this.ensureStarted();
    const id = this.nextId++;
    const cleanFlags: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(flags)) {
      if (v !== undefined) cleanFlags[k] = v;
    }
    const payload = JSON.stringify({ id, cmd, flags: cleanFlags }) + '\n';
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (this.pending.size === 0) this.resetIdleTimer();
        reject(new Error(`macOS CUA daemon command "${cmd}" timed out after ${timeoutMs}ms`));
      }, Math.max(500, timeoutMs));
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      if (!child.stdin || !child.stdin.writable || child.stdin.destroyed) {
        clearTimeout(timer);
        this.pending.delete(id);
        if (this.pending.size === 0) this.resetIdleTimer();
        reject(new Error('macOS CUA daemon stdin is not writable'));
        return;
      }
      try {
        child.stdin.write(payload, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        if (this.pending.size === 0) this.resetIdleTimer();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.stdoutBuf = '';
    this.stdoutBufBytes = 0;
    if (child) {
      terminateDaemonChild(child);
    }
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error('macOS CUA daemon disposed'));
    }
  }
}
