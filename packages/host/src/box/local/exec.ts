import { spawn, type ChildProcess } from 'node:child_process';
import { BoxdError, type BoxdExecRequest, type BoxdExecResult } from '../boxd-types.js';
import type { prepareExec } from './launch.js';

export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const MAX_OUTPUT_BYTES_LIMIT = 16 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 45_000;
export const MAX_TIMEOUT_MS_LIMIT = 3_600_000;

interface ExecJob {
  id: string;
  started: number;
  timeoutMs: number;
  command: ReturnType<typeof prepareExec>;
  runningExecs: Map<string, ChildProcess>;
  notifyIdle(): void;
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
  const { id, started, timeoutMs, maxOutputBytes, runningExecs, notifyIdle } = job;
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
    let killTimer: ReturnType<typeof setTimeout> | null = null;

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

    runningExecs.set(id, child);
    (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = false;

    const onExternalAbort = () => {
      if (settled) return;
      (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = true;
      killProcessGroup(child, 'SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => killProcessGroup(child, 'SIGKILL'), 2000);
        killTimer.unref?.();
      }
    };
    if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const finish = (exitCode: number | null, signalName: NodeJS.Signals | null, errText?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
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
      killProcessGroup(child, 'SIGTERM');
      killTimer = setTimeout(() => killProcessGroup(child, 'SIGKILL'), 2000);
      killTimer.unref?.();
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

export function startExecStream(req: BoxdExecRequest, signal: AbortSignal | undefined, job: ExecJob) {
  const { id, started, timeoutMs, runningExecs, notifyIdle } = job;
  const { cmd, args, cwd, env } = job.command;

  const queue: Record<string, unknown>[] = [];
  let notify: (() => void) | null = null;
  let done = false;
  const push = (ev: Record<string, unknown>) => {
    queue.push(ev);
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  const child = spawn(cmd, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  runningExecs.set(id, child);
  push({ type: 'start', id, pid: child.pid ?? 0 });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessGroup(child, 'SIGTERM');
    const k = setTimeout(() => killProcessGroup(child, 'SIGKILL'), 2000);
    k.unref?.();
  }, timeoutMs);
  timer.unref?.();

  const onAbort = () => {
    (child as ChildProcess & { __rokbotCancelled?: boolean }).__rokbotCancelled = true;
    killProcessGroup(child, 'SIGTERM');
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  child.stdout?.on('data', (chunk: Buffer) => push({ type: 'stdout', data: chunk.toString('base64') }));
  child.stderr?.on('data', (chunk: Buffer) => push({ type: 'stderr', data: chunk.toString('base64') }));
  if (req.stdin) {
    try {
      child.stdin?.write(Buffer.from(req.stdin, 'base64'));
    } catch {
      // ignore
    }
  }
  child.stdin?.end();
  child.on('error', (err) => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    runningExecs.delete(id);
    notifyIdle();
    done = true;
    push({ type: 'error', error: { code: 'internal', message: err.message } });
  });
  child.on('close', (code, sig) => {
    clearTimeout(timer);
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
      truncated: false,
      durationMs: Date.now() - started,
    });
  });

  return {
    queue,
    get done() { return done; },
    waitForEvent() {
      return new Promise<void>((r) => {
        notify = r;
      });
    },
    close() {
      if (!done) {
        killProcessGroup(child, 'SIGTERM');
      }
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
  killProcessGroup(child, signal === 'KILL' ? 'SIGKILL' : 'SIGTERM');
  if (signal === 'TERM') {
    const k = setTimeout(() => killProcessGroup(child, 'SIGKILL'), 2000);
    k.unref?.();
  }
  return { ok: true };
}
