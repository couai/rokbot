import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

type DaemonChild = ChildProcessByStdio<Writable, Readable, null>;

interface PendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_STDOUT_BUF_CHARS = 16 * 1024 * 1024;

/**
 * Persistent stdio JSON-line client for the native macOS `rokbot-cua-helper daemon`.
 * Eliminates per-action process cold start (~200-450ms -> <10ms).
 */
export class MacOsCuaDaemonClient {
  private child: DaemonChild | null = null;
  private stdoutBuf = '';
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
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    const child = spawn(this.helperPath, ['daemon'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    child.stdin?.on('error', () => {});
    child.unref?.();
    this.stdoutBuf = '';

    let tornDown = false;
    const teardown = (reason: string) => {
      if (tornDown) return;
      tornDown = true;
      if (this.child !== child) return;
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      this.child = null;
      this.stdoutBuf = '';
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(reason));
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return;
      if (this.stdoutBuf.length + chunk.length > MAX_STDOUT_BUF_CHARS) {
        teardown(`macOS CUA daemon stdout buffer exceeded ${MAX_STDOUT_BUF_CHARS} bytes`);
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        try {
          child.stdout.destroy();
        } catch {
          // ignore
        }
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        return;
      }
      this.stdoutBuf += chunk;
      let nl = this.stdoutBuf.indexOf('\n');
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
      if (this.pending.size === 0) this.resetIdleTimer();
    });

    child.once('error', (err) => teardown(`macOS CUA daemon error: ${err.message}`));
    child.once('close', (code) => teardown(`macOS CUA daemon exited (${code ?? 'null'})`));

    this.child = child;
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
      try {
        child.stdin.write(payload, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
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
    if (child) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error('macOS CUA daemon disposed'));
    }
  }
}
