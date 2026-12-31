import { spawn, type ChildProcess } from 'node:child_process';
import { BoxdError, type BoxdExecRequest, type BoxdExecResult } from '../boxd-types.js';
import type { prepareExec } from './launch.js';

export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const MAX_OUTPUT_BYTES_LIMIT = 16 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 45_000;
export const MAX_TIMEOUT_MS_LIMIT = 3_600_000;
export const DEFAULT_KILL_GRACE_MS = 2000;
export const DEFAULT_STREAM_HIGH_WATER_BYTES = 64 * 1024;
export const DEFAULT_STREAM_HIGH_WATER_ITEMS = 256;

export function clampExecTimeoutMs(rawTimeoutMs: unknown): number {
  return typeof rawTimeoutMs === 'number' && Number.isFinite(rawTimeoutMs)
    ? Math.max(100, Math.min(MAX_TIMEOUT_MS_LIMIT, Math.floor(rawTimeoutMs)))
    : DEFAULT_TIMEOUT_MS;
}

export function clampExecMaxOutputBytes(rawMaxOutputBytes: unknown, minBytes = 1024): number {
  return typeof rawMaxOutputBytes === 'number' && Number.isFinite(rawMaxOutputBytes) && rawMaxOutputBytes > 0
    ? Math.max(minBytes, Math.min(MAX_OUTPUT_BYTES_LIMIT, Math.floor(rawMaxOutputBytes)))
    : DEFAULT_MAX_OUTPUT_BYTES;
}

interface ExecJob {
  id: string;
  started: number;
  timeoutMs: number;
  command: ReturnType<typeof prepareExec>;
  runningExecs: Map<string, ChildProcess>;
  notifyIdle(): void;
  killGraceMs?: number;
}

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

const activeKillTimers = new WeakMap<ChildProcess, ReturnType<typeof setTimeout>>();

export function clearKillTimer(child: ChildProcess): void {
  const timer = activeKillTimers.get(child);
  if (timer) {
    clearTimeout(timer);
    activeKillTimers.delete(child);
  }
}

/**
 * Send SIGTERM to a child process group and escalate to SIGKILL after graceMs if
 * it has not exited; the escalation timer is unref()'d and cleared on child exit.
 */
export function terminateProcessGroupWithGrace(
  child: ChildProcess,
  graceMs = DEFAULT_KILL_GRACE_MS,
): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    clearKillTimer(child);
    return;
  }
  killProcessGroup(child, 'SIGTERM');
  if (activeKillTimers.has(child)) {
    return;
  }
  const delayMs = Number.isFinite(graceMs) ? Math.max(0, graceMs) : DEFAULT_KILL_GRACE_MS;
  const killTimer = setTimeout(() => {
    if (activeKillTimers.get(child) === killTimer) {
      activeKillTimers.delete(child);
    }
    if (child.exitCode === null && child.signalCode === null) {
      killProcessGroup(child, 'SIGKILL');
    }
  }, delayMs);
  killTimer.unref?.();
  activeKillTimers.set(child, killTimer);

  const onChildDone = () => {
    if (activeKillTimers.get(child) === killTimer) {
      clearTimeout(killTimer);
      activeKillTimers.delete(child);
    }
    child.removeListener('exit', onChildDone);
    child.removeListener('close', onChildDone);
  };
  child.once('exit', onChildDone);
  child.once('close', onChildDone);
}

export function preflightExec(
  req: BoxdExecRequest,
  signal: AbortSignal | undefined,
  id: string,
  started: number,
): BoxdExecResult | undefined {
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
}

export function runExec(
  req: BoxdExecRequest,
  signal: AbortSignal | undefined,
  job: ExecJob & { maxOutputBytes: number },
): Promise<BoxdExecResult> {
  const { id, started, runningExecs, notifyIdle, killGraceMs } = job;
  const timeoutMs = clampExecTimeoutMs(job.timeoutMs);
  const maxOutputBytes = clampExecMaxOutputBytes(job.maxOutputBytes);
  const { cmd, args, cwd, env } = job.command;

  return new Promise<BoxdExecResult>((resolve) => {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;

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

    child.stdin?.on('error', () => {});
    runningExecs.set(id, child);
    (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = false;

    const onExternalAbort = () => {
      if (settled) return;
      (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = true;
      terminateProcessGroupWithGrace(child, killGraceMs);
    };
    if (signal) {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const finish = (exitCode: number | null, signalName: NodeJS.Signals | null, errText?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearKillTimer(child);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
      runningExecs.delete(id);
      notifyIdle();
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
      terminateProcessGroupWithGrace(child, killGraceMs);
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

export function startExecStream(
  req: BoxdExecRequest,
  signal: AbortSignal | undefined,
  job: ExecJob & {
    maxOutputBytes?: number;
    highWaterBytes?: number;
    highWaterItems?: number;
  },
) {
  const { id, started, runningExecs, notifyIdle, killGraceMs } = job;
  const timeoutMs = clampExecTimeoutMs(job.timeoutMs);
  const { cmd, args, cwd, env } = job.command;

  const maxOutputBytes = clampExecMaxOutputBytes(job.maxOutputBytes ?? req.maxOutputBytes, 1);
  const highWaterBytes =
    typeof job.highWaterBytes === 'number' && Number.isFinite(job.highWaterBytes) && job.highWaterBytes > 0
      ? Math.floor(job.highWaterBytes)
      : DEFAULT_STREAM_HIGH_WATER_BYTES;
  const lowWaterBytes = Math.floor(highWaterBytes / 2);
  const highWaterItems =
    typeof job.highWaterItems === 'number' && Number.isFinite(job.highWaterItems) && job.highWaterItems > 0
      ? Math.floor(job.highWaterItems)
      : DEFAULT_STREAM_HIGH_WATER_ITEMS;
  const lowWaterItems = Math.floor(highWaterItems / 2);

  const queue: Record<string, unknown>[] = [];
  const rawShift = Array.prototype.shift;
  const eventBytes = new WeakMap<Record<string, unknown>, number>();
  let queuedBytes = 0;
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let truncated = false;
  let paused = false;
  let closed = false;
  let settled = false;
  let notify: (() => void) | null = null;
  let done = false;
  let child: ChildProcess | null = null;

  const pauseStreams = () => {
    if (!paused && !done && !closed && child) {
      paused = true;
      child.stdout?.pause();
      child.stderr?.pause();
    }
  };

  const resumeStreams = () => {
    if (paused && child) {
      paused = false;
      child.stdout?.resume();
      child.stderr?.resume();
    }
  };

  const wakeWaiter = () => {
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  const push = (ev: Record<string, unknown>, bytes = 0) => {
    if (bytes > 0) {
      eventBytes.set(ev, bytes);
      queuedBytes += bytes;
    }
    queue.push(ev);
    if (!done && !closed && (queuedBytes >= highWaterBytes || queue.length >= highWaterItems)) {
      pauseStreams();
    }
    wakeWaiter();
  };

  const pull = (): Record<string, unknown> | undefined => {
    const ev = rawShift.call(queue) as Record<string, unknown> | undefined;
    if (!ev) return undefined;
    const bytes = eventBytes.get(ev) ?? 0;
    if (bytes > 0) {
      eventBytes.delete(ev);
      queuedBytes = Math.max(0, queuedBytes - bytes);
    }
    if (paused && !done && !closed && queuedBytes <= lowWaterBytes && queue.length <= lowWaterItems) {
      resumeStreams();
    }
    return ev;
  };

  Object.defineProperty(queue, 'shift', {
    value: pull,
    writable: true,
    configurable: true,
  });

  try {
    child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
  } catch (err) {
    done = true;
    push({ type: 'error', error: { code: 'internal', message: err instanceof Error ? err.message : String(err) } });
    return {
      queue,
      pull,
      get queuedBytes() { return queuedBytes; },
      get paused() { return paused; },
      get truncated() { return truncated; },
      get done() { return done; },
      waitForEvent() {
        return Promise.resolve();
      },
      close() {
        closed = true;
      },
    };
  }

  child.stdin?.on('error', () => {});
  runningExecs.set(id, child);
  (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = false;
  push({ type: 'start', id, pid: child.pid ?? 0 });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child) terminateProcessGroupWithGrace(child, killGraceMs);
  }, timeoutMs);
  timer.unref?.();

  const onAbort = () => {
    if (!child || settled) return;
    (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = true;
    terminateProcessGroupWithGrace(child, killGraceMs);
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const handleOutputChunk = (kind: 'stdout' | 'stderr', chunk: Buffer) => {
    if (closed || done) return;
    const currentBytes = kind === 'stdout' ? stdoutBytes : stderrBytes;
    if (currentBytes >= maxOutputBytes) {
      truncated = true;
      return;
    }
    const remaining = maxOutputBytes - currentBytes;
    let slice = chunk;
    if (chunk.length > remaining) {
      slice = chunk.subarray(0, remaining);
      truncated = true;
    }
    if (kind === 'stdout') {
      stdoutBytes += slice.length;
    } else {
      stderrBytes += slice.length;
    }
    if (slice.length > 0) {
      push({ type: kind, data: slice.toString('base64') }, slice.length);
    }
  };

  child.stdout?.on('data', (chunk: Buffer) => handleOutputChunk('stdout', chunk));
  child.stderr?.on('data', (chunk: Buffer) => handleOutputChunk('stderr', chunk));
  if (req.stdin) {
    try {
      child.stdin?.write(Buffer.from(req.stdin, 'base64'));
    } catch {
      // ignore
    }
  }
  child.stdin?.end();
  child.on('error', (err) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (child) clearKillTimer(child);
    signal?.removeEventListener('abort', onAbort);
    runningExecs.delete(id);
    notifyIdle();
    done = true;
    push({ type: 'error', error: { code: 'internal', message: err.message } });
  });
  child.on('close', (code, sig) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (child) clearKillTimer(child);
    signal?.removeEventListener('abort', onAbort);
    runningExecs.delete(id);
    notifyIdle();
    const cancelled = Boolean((child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled);
    done = true;
    push({
      type: 'exit',
      exitCode: code ?? -1,
      signal: sig ? String(sig) : null,
      timedOut,
      cancelled,
      truncated,
      durationMs: Date.now() - started,
    });
  });

  return {
    queue,
    pull,
    get queuedBytes() { return queuedBytes; },
    get paused() { return paused; },
    get truncated() { return truncated; },
    get done() { return done; },
    waitForEvent() {
      if (queue.length > 0 || done) {
        return Promise.resolve();
      }
      return new Promise<void>((r) => {
        notify = r;
      });
    },
    close() {
      closed = true;
      if (!done && child) {
        if (!timedOut) {
          (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = true;
        }
        terminateProcessGroupWithGrace(child, killGraceMs);
        resumeStreams();
      }
      wakeWaiter();
    },
  };
}

export function cancelExec(
  runningExecs: Map<string, ChildProcess>,
  id: string,
  signal: 'TERM' | 'KILL',
): { ok: boolean } {
  const child = runningExecs.get(id);
  if (!child) {
    throw new BoxdError(404, 'not_found', `Exec job not found: ${id}`);
  }
  (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = true;
  if (signal === 'KILL') {
    clearKillTimer(child);
    killProcessGroup(child, 'SIGKILL');
  } else {
    terminateProcessGroupWithGrace(child);
  }
  return { ok: true };
}
