import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { scrubSecrets } from '../../util/vault-crypto.js';
import type { ToolSpillStore } from './tool-spill.js';

export interface PersistentShellState {
  cwd?: string;
  env: Record<string, string>;
  updatedAtMs: number;
}

const CWD_START = '__ROKBOT_CWD_START__';
const CWD_END = '__ROKBOT_CWD_END__';
const ENV_START = '__ROKBOT_ENV_START__';
const ENV_END = '__ROKBOT_ENV_END__';

const IGNORED_ENV_KEYS = new Set([
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
  'LS_COLORS',
  'TERM',
  'TERM_PROGRAM',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
]);

export class PersistentShellTracker {
  private readonly sessions = new Map<string, PersistentShellState>();

  private key(agentId: string, sessionId: string): string {
    return `${agentId}\0${sessionId}`;
  }

  get(agentId: string, sessionId: string): PersistentShellState | undefined {
    return this.sessions.get(this.key(agentId, sessionId));
  }

  reset(agentId: string, sessionId: string): void {
    this.sessions.delete(this.key(agentId, sessionId));
  }

  clearForAgent(agentId: string): void {
    const prefix = `${agentId}\0`;
    for (const k of this.sessions.keys()) {
      if (k.startsWith(prefix)) this.sessions.delete(k);
    }
  }

  wrapCommand(agentId: string, sessionId: string, command: string): { wrappedCommand: string; cwd?: string; env: Record<string, string> } {
    const state = this.sessions.get(this.key(agentId, sessionId));
    const env = state?.env ? { ...state.env } : {};
    const wrappedCommand = [
      command,
      '__rokbot_ec=$?',
      `printf '\\n${CWD_START}%s${CWD_END}\\n' "$PWD"`,
      `printf '${ENV_START}\\n'`,
      `env`,
      `printf '${ENV_END}\\n'`,
      'exit $__rokbot_ec',
    ].join('\n');
    return {
      wrappedCommand,
      ...(state?.cwd ? { cwd: state.cwd } : {}),
      env,
    };
  }

  consumeResult(
    agentId: string,
    sessionId: string,
    stdout: string,
    opts?: { resetOnError?: boolean; exitCode?: number; baseEnv?: Record<string, string> },
  ): { cleanStdout: string; cwd?: string; envCount: number } {
    let clean = stdout;
    let nextCwd: string | undefined;
    const cwdRe = new RegExp(`\\n?${CWD_START}([\\s\\S]*?)${CWD_END}\\n?`);
    const cwdMatch = cwdRe.exec(clean);
    if (cwdMatch) {
      nextCwd = cwdMatch[1]?.trim() || undefined;
      clean = clean.replace(cwdMatch[0], '');
    }

    const nextEnv: Record<string, string> = {};
    const envRe = new RegExp(`${ENV_START}\\n([\\s\\S]*?)${ENV_END}\\n?`);
    const envMatch = envRe.exec(clean);
    if (envMatch) {
      const body = envMatch[1] ?? '';
      clean = clean.replace(envMatch[0], '');
      const baseEnv = opts?.baseEnv ?? {};
      for (const line of body.split('\n')) {
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const k = line.slice(0, eq);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || IGNORED_ENV_KEYS.has(k)) continue;
        if (k.startsWith('__ROKBOT_')) continue;
        const v = line.slice(eq + 1);
        if (Object.prototype.hasOwnProperty.call(baseEnv, k) && baseEnv[k] === v) continue;
        if (v.length <= 2048) nextEnv[k] = v;
      }
    }

    if (opts?.resetOnError && opts.exitCode !== undefined && opts.exitCode !== 0) {
      this.reset(agentId, sessionId);
      return { cleanStdout: clean, envCount: 0 };
    }

    const prev = this.sessions.get(this.key(agentId, sessionId));
    const mergedCwd = nextCwd ?? prev?.cwd;
    const mergedEnv = envMatch ? nextEnv : prev?.env ?? {};
    this.sessions.set(this.key(agentId, sessionId), {
      ...(mergedCwd ? { cwd: mergedCwd } : {}),
      env: mergedEnv,
      updatedAtMs: Date.now(),
    });
    return {
      cleanStdout: clean,
      ...(mergedCwd ? { cwd: mergedCwd } : {}),
      envCount: Object.keys(mergedEnv).length,
    };
  }
}

export type BackgroundJobStatus = 'running' | 'completed' | 'failed' | 'killed' | 'timed_out';

export interface BackgroundJobSnapshot {
  jobId: string;
  agentId: string;
  command: string;
  cwd?: string;
  status: BackgroundJobStatus;
  pid?: number;
  exitCode: number | null;
  startedAtMs: number;
  endedAtMs?: number;
  outputBytes: number;
  spillId?: string;
}

interface InternalJob {
  snapshot: BackgroundJobSnapshot;
  proc: ChildProcess;
  outputChunks: string[];
  bufferedChars: number;
  allOutputForSpill: string;
  spilled: boolean;
  secretsToScrub: string[];
  timer?: ReturnType<typeof setTimeout>;
}

const MAX_BUFFERED_CHARS = 128_000;
const MAX_RETAINED_FINISHED_JOBS = 60;
const DEFAULT_JOB_TIMEOUT_MS = 30 * 60_000;

export class BackgroundJobManager {
  private readonly jobs = new Map<string, InternalJob>();
  private readonly onJobExited?: (job: BackgroundJobSnapshot) => void;
  private readonly spillStore?: ToolSpillStore;

  constructor(opts: { onJobExited?: (job: BackgroundJobSnapshot) => void; spillStore?: ToolSpillStore } = {}) {
    this.onJobExited = opts.onJobExited;
    this.spillStore = opts.spillStore;
  }

  startJob(params: {
    agentId: string;
    command: string;
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    baseEnv?: NodeJS.ProcessEnv;
    secretsToScrub?: string[];
    spawnCommand?: string;
    spawnArgs?: string[];
  }): BackgroundJobSnapshot {
    const jobId = `job-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const timeoutMs = Math.max(1_000, Math.min(2 * 60 * 60_000, params.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS));
    const startedAtMs = Date.now();
    const spawnCmd = params.spawnCommand || '/bin/sh';
    const spawnArgs = params.spawnArgs ?? ['-c', params.command];
    const childEnv: NodeJS.ProcessEnv = params.baseEnv
      ? { ...params.baseEnv, ...(params.env ?? {}) }
      : { ...process.env, ...(params.env ?? {}) };
    delete childEnv.ROKBOT_VAULT_KEY;
    delete childEnv.ROKBOT_VAULT_MASTER_KEY;
    delete childEnv.ROKBOT_ADMIN_PASSWORD;
    delete childEnv.ROKBOT_BOOTSTRAP_TOKEN;
    const proc = spawn(spawnCmd, spawnArgs, {
      cwd: params.cwd || process.cwd(),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const snapshot: BackgroundJobSnapshot = {
      jobId,
      agentId: params.agentId,
      command: params.command.slice(0, 500),
      ...(params.cwd ? { cwd: params.cwd } : {}),
      status: 'running',
      ...(proc.pid ? { pid: proc.pid } : {}),
      exitCode: null,
      startedAtMs,
      outputBytes: 0,
    };

    const internal: InternalJob = {
      snapshot,
      proc,
      outputChunks: [],
      bufferedChars: 0,
      allOutputForSpill: '',
      spilled: false,
      secretsToScrub: params.secretsToScrub ? [...params.secretsToScrub] : [],
    };

    const appendOutput = (chunk: Buffer, prefix?: string) => {
      const rawText = chunk.toString('utf8');
      const text = internal.secretsToScrub.length > 0 ? scrubSecrets(rawText, internal.secretsToScrub) : rawText;
      const piece = prefix ? `${prefix}${text}` : text;
      internal.snapshot.outputBytes += Buffer.byteLength(piece, 'utf8');
      internal.outputChunks.push(piece);
      internal.bufferedChars += piece.length;
      if (this.spillStore && internal.allOutputForSpill.length < 4 * 1024 * 1024) {
        internal.allOutputForSpill += piece;
      }
      while (internal.bufferedChars > MAX_BUFFERED_CHARS && internal.outputChunks.length > 1) {
        const dropped = internal.outputChunks.shift()!;
        internal.bufferedChars -= dropped.length;
        internal.spilled = true;
      }
    };

    proc.stdout?.on('data', (d: Buffer) => appendOutput(d));
    proc.stderr?.on('data', (d: Buffer) => appendOutput(d, ''));

    const finalize = (status: BackgroundJobStatus, code: number | null) => {
      if (internal.snapshot.status !== 'running') return;
      if (internal.timer) {
        clearTimeout(internal.timer);
        internal.timer = undefined;
      }
      internal.snapshot.status = status;
      internal.snapshot.exitCode = code;
      internal.snapshot.endedAtMs = Date.now();
      if (this.spillStore && (internal.spilled || internal.allOutputForSpill.length > 32_768)) {
        try {
          const rec = this.spillStore.save(
            internal.snapshot.agentId,
            `bg:${internal.snapshot.jobId}`,
            internal.allOutputForSpill || internal.outputChunks.join(''),
          );
          internal.snapshot.spillId = rec.spillId;
        } catch {
          // best effort
        }
      }
      this.pruneFinished();
      try {
        this.onJobExited?.({ ...internal.snapshot });
      } catch {
        // non-fatal
      }
    };

    proc.once('error', (err) => {
      appendOutput(Buffer.from(`\n[spawn error] ${err.message}\n`, 'utf8'));
      finalize('failed', -1);
    });
    proc.once('close', (code) => {
      if (internal.snapshot.status !== 'running') return;
      finalize(code === 0 ? 'completed' : 'failed', code ?? -1);
    });

    internal.timer = setTimeout(() => {
      if (internal.snapshot.status !== 'running') return;
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      const killTimer = setTimeout(() => {
        try {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 2_000);
      killTimer.unref?.();
      finalize('timed_out', -1);
    }, timeoutMs);
    internal.timer.unref?.();

    this.jobs.set(jobId, internal);
    return { ...snapshot };
  }

  /**
   * Run a command synchronously up to `promoteAfterMs` (or until `promoteSignal` fires).
   * If it completes in time, returns `{ promoted: false, exitCode, stdout, stderr, durationMs }`
   * without cluttering the background job registry.
   * If still running at the threshold, smoothly promotes the live child process into `this.jobs`
   * and returns `{ promoted: true, job, partialOutput }`.
   */
  async runWithAutoPromote(params: {
    agentId: string;
    command: string;
    cwd?: string;
    env?: Record<string, string>;
    baseEnv?: NodeJS.ProcessEnv;
    secretsToScrub?: string[];
    spawnCommand?: string;
    spawnArgs?: string[];
    timeoutMs?: number;
    promoteAfterMs?: number;
    promoteSignal?: AbortSignal;
    signal?: AbortSignal;
  }): Promise<
    | { promoted: false; exitCode: number; stdout: string; stderr: string; durationMs: number; killed?: boolean }
    | { promoted: true; job: BackgroundJobSnapshot; partialOutput: string }
  > {
    if (params.signal?.aborted) {
      return { promoted: false, killed: true, exitCode: -1, stdout: '', stderr: '', durationMs: 0 };
    }
    const jobId = `job-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const timeoutMs = Math.max(1_000, Math.min(2 * 60 * 60_000, params.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS));
    const promoteAfterMs = Math.max(50, params.promoteAfterMs ?? 15_000);
    const startedAtMs = Date.now();
    const spawnCmd = params.spawnCommand || '/bin/sh';
    const spawnArgs = params.spawnArgs ?? ['-c', params.command];
    const childEnv: NodeJS.ProcessEnv = params.baseEnv
      ? { ...params.baseEnv, ...(params.env ?? {}) }
      : { ...process.env, ...(params.env ?? {}) };
    delete childEnv.ROKBOT_VAULT_KEY;
    delete childEnv.ROKBOT_VAULT_MASTER_KEY;
    delete childEnv.ROKBOT_ADMIN_PASSWORD;
    delete childEnv.ROKBOT_BOOTSTRAP_TOKEN;

    const proc = spawn(spawnCmd, spawnArgs, {
      cwd: params.cwd || process.cwd(),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Own a process group while the job is inline. A shell may exit before
      // a grandchild closes its pipes or finishes an external write.
      detached: process.platform !== 'win32',
    });

    const secretsToScrub = params.secretsToScrub ? [...params.secretsToScrub] : [];
    const scrub = (s: string) => (secretsToScrub.length > 0 ? scrubSecrets(s, secretsToScrub) : s);

    let stdoutBuf = '';
    let stderrBuf = '';
    let promoted = false;
    let settled = false;

    const snapshot: BackgroundJobSnapshot = {
      jobId,
      agentId: params.agentId,
      command: params.command.slice(0, 500),
      ...(params.cwd ? { cwd: params.cwd } : {}),
      status: 'running',
      ...(proc.pid ? { pid: proc.pid } : {}),
      exitCode: null,
      startedAtMs,
      outputBytes: 0,
    };

    const internal: InternalJob = {
      snapshot,
      proc,
      outputChunks: [],
      bufferedChars: 0,
      allOutputForSpill: '',
      spilled: false,
      secretsToScrub,
    };

    const appendToJob = (text: string) => {
      internal.snapshot.outputBytes += Buffer.byteLength(text, 'utf8');
      internal.outputChunks.push(text);
      internal.bufferedChars += text.length;
      if (this.spillStore && internal.allOutputForSpill.length < 4 * 1024 * 1024) {
        internal.allOutputForSpill += text;
      }
      while (internal.bufferedChars > MAX_BUFFERED_CHARS && internal.outputChunks.length > 1) {
        const dropped = internal.outputChunks.shift()!;
        internal.bufferedChars -= dropped.length;
        internal.spilled = true;
      }
    };

    proc.stdout?.on('data', (d: Buffer) => {
      const piece = scrub(d.toString('utf8'));
      if (promoted) appendToJob(piece);
      else if (stdoutBuf.length < MAX_BUFFERED_CHARS) stdoutBuf += piece;
    });
    proc.stderr?.on('data', (d: Buffer) => {
      const piece = scrub(d.toString('utf8'));
      if (promoted) appendToJob(piece);
      else if (stderrBuf.length < MAX_BUFFERED_CHARS) stderrBuf += piece;
    });

    const finalizePromoted = (status: BackgroundJobStatus, code: number | null) => {
      if (internal.snapshot.status !== 'running') return;
      if (internal.timer) {
        clearTimeout(internal.timer);
        internal.timer = undefined;
      }
      internal.snapshot.status = status;
      internal.snapshot.exitCode = code;
      internal.snapshot.endedAtMs = Date.now();
      if (this.spillStore && (internal.spilled || internal.allOutputForSpill.length > 32_768)) {
        try {
          const rec = this.spillStore.save(
            internal.snapshot.agentId,
            `bg:${internal.snapshot.jobId}`,
            internal.allOutputForSpill || internal.outputChunks.join(''),
          );
          internal.snapshot.spillId = rec.spillId;
        } catch {
          // best effort
        }
      }
      this.pruneFinished();
      try {
        this.onJobExited?.({ ...internal.snapshot });
      } catch {
        // non-fatal
      }
    };

    return await new Promise((resolve) => {
      let promoteTimer: ReturnType<typeof setTimeout> | undefined;
      let prePromoteTimeoutTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanupListeners = () => {
        if (promoteTimer) {
          clearTimeout(promoteTimer);
          promoteTimer = undefined;
        }
        if (prePromoteTimeoutTimer) {
          clearTimeout(prePromoteTimeoutTimer);
          prePromoteTimeoutTimer = undefined;
        }
        params.signal?.removeEventListener('abort', onOuterAbort);
        params.promoteSignal?.removeEventListener('abort', doPromote);
      };

      const doPromote = () => {
        if (settled || promoted || params.signal?.aborted) return;
        promoted = true;
        cleanupListeners();
        const partial = `${stdoutBuf}${stderrBuf ? (stdoutBuf ? '\n' : '') + stderrBuf : ''}`;
        if (partial) appendToJob(partial);
        internal.timer = setTimeout(() => {
          if (internal.snapshot.status !== 'running') return;
          try {
            proc.kill('SIGTERM');
          } catch {
            // ignore
          }
          const killTimer = setTimeout(() => {
            try {
              if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 2_000);
          killTimer.unref?.();
          finalizePromoted('timed_out', -1);
        }, Math.max(1_000, timeoutMs - (Date.now() - startedAtMs)));
        internal.timer.unref?.();
        this.jobs.set(jobId, internal);
        resolve({
          promoted: true,
          job: { ...snapshot },
          partialOutput: partial.slice(0, 2_048),
        });
      };

      const cancelInline = (timedOut: boolean) => {
        if (promoted || settled) return;
        // Seal promotion before signaling the child. Its close event can lag
        // behind a timer or an explicit promote request from another listener.
        settled = true;
        cleanupListeners();
        const stop = (signal: 'SIGTERM' | 'SIGKILL') => {
          if (!proc.pid) return;
          try {
            if (process.platform !== 'win32') process.kill(-proc.pid, signal);
            else proc.kill(signal);
          } catch {
            // Spawn failed or the process group has already exited.
          }
        };
        const finish = () => {
          clearTimeout(grace);
          proc.removeListener('close', finish);
          // A descendant can ignore TERM and close its inherited pipes, so
          // the shell's close event alone does not prove the group is gone.
          stop('SIGKILL');
          resolve({
            promoted: false,
            killed: true,
            exitCode: -1,
            stdout: timedOut ? stdoutBuf : '',
            stderr: timedOut ? stderrBuf : '',
            durationMs: Math.max(1, Date.now() - startedAtMs),
          });
        };
        // Bound cancellation even when a descendant ignores TERM or holds
        // stdout open after the shell exits. Never publish an aborted buffer.
        const grace = setTimeout(finish, 150);
        proc.once('close', finish);
        stop('SIGTERM');
      };
      const onOuterAbort = () => cancelInline(false);

      proc.once('error', (err) => {
        if (promoted) {
          appendToJob(`\n[spawn error] ${err.message}\n`);
          finalizePromoted('failed', -1);
          return;
        }
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve({
          promoted: false,
          exitCode: -1,
          stdout: stdoutBuf,
          stderr: `${stderrBuf}\n[spawn error] ${err.message}`.trim(),
          durationMs: Math.max(1, Date.now() - startedAtMs),
        });
      });

      proc.once('close', (code) => {
        if (promoted) {
          finalizePromoted(code === 0 ? 'completed' : 'failed', code ?? -1);
          return;
        }
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve({
          promoted: false,
          exitCode: code ?? -1,
          stdout: stdoutBuf,
          stderr: stderrBuf,
          durationMs: Math.max(1, Date.now() - startedAtMs),
        });
      });

      if (params.signal?.aborted) return onOuterAbort();
      if (params.promoteSignal?.aborted) return doPromote();
      params.signal?.addEventListener('abort', onOuterAbort, { once: true });
      params.promoteSignal?.addEventListener('abort', doPromote, { once: true });
      if (timeoutMs < promoteAfterMs) {
        prePromoteTimeoutTimer = setTimeout(() => cancelInline(true), timeoutMs);
        prePromoteTimeoutTimer.unref?.();
      } else {
        promoteTimer = setTimeout(doPromote, promoteAfterMs);
        promoteTimer.unref?.();
      }
    });
  }

  listJobs(agentId?: string): BackgroundJobSnapshot[] {
    const out: BackgroundJobSnapshot[] = [];
    for (const job of this.jobs.values()) {
      if (agentId && job.snapshot.agentId !== agentId) continue;
      out.push({ ...job.snapshot });
    }
    return out.sort((a, b) => b.startedAtMs - a.startedAtMs);
  }

  readJob(
    agentId: string,
    jobId: string,
    opts: { tailLines?: number; offset?: number; limit?: number; grep?: string } = {},
  ): { ok: boolean; job?: BackgroundJobSnapshot; output?: string; totalLines?: number; truncated?: boolean; error?: string } {
    const job = this.jobs.get(jobId);
    if (!job || job.snapshot.agentId !== agentId) {
      return { ok: false, error: `Background job not found: ${jobId}` };
    }
    const raw = job.outputChunks.join('');
    const lines = raw.split('\n');
    const totalLines = lines.length;

    if (opts.grep && opts.grep.trim()) {
      const needle = opts.grep.trim().toLowerCase();
      const matched = lines
        .map((line, i) => (line.toLowerCase().includes(needle) ? `${i + 1}: ${line}` : null))
        .filter((v): v is string => v !== null);
      const max = Math.max(1, Math.min(300, opts.limit ?? 100));
      return {
        ok: true,
        job: { ...job.snapshot },
        output: matched.slice(0, max).join('\n'),
        totalLines,
        truncated: matched.length > max,
      };
    }

    if (opts.offset !== undefined) {
      const start = Math.max(0, Math.floor(opts.offset) - 1);
      const count = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 200)));
      const slice = lines.slice(start, start + count);
      return {
        ok: true,
        job: { ...job.snapshot },
        output: slice.join('\n'),
        totalLines,
        truncated: start + count < totalLines,
      };
    }

    const tail = Math.max(1, Math.min(500, Math.floor(opts.tailLines ?? 120)));
    const slice = lines.slice(-tail);
    return {
      ok: true,
      job: { ...job.snapshot },
      output: slice.join('\n'),
      totalLines,
      truncated: totalLines > tail || job.spilled,
    };
  }

  stopJob(agentId: string, jobId: string): { ok: boolean; job?: BackgroundJobSnapshot; error?: string } {
    const job = this.jobs.get(jobId);
    if (!job || job.snapshot.agentId !== agentId) {
      return { ok: false, error: `Background job not found: ${jobId}` };
    }
    if (job.snapshot.status !== 'running') {
      return { ok: true, job: { ...job.snapshot } };
    }
    try {
      job.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    const forceTimer = setTimeout(() => {
      try {
        job.proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 1_500);
    forceTimer.unref?.();
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    job.snapshot.status = 'killed';
    job.snapshot.endedAtMs = Date.now();
    try {
      this.onJobExited?.({ ...job.snapshot });
    } catch {
      // non-fatal
    }
    return { ok: true, job: { ...job.snapshot } };
  }

  shutdownAll(): void {
    for (const job of this.jobs.values()) {
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = undefined;
      }
      if (job.snapshot.status === 'running') {
        try {
          job.proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        job.snapshot.status = 'killed';
        job.snapshot.endedAtMs = Date.now();
      }
    }
  }

  private pruneFinished(): void {
    const finished = [...this.jobs.values()]
      .filter((j) => j.snapshot.status !== 'running')
      .sort((a, b) => (a.snapshot.endedAtMs ?? 0) - (b.snapshot.endedAtMs ?? 0));
    const excess = finished.length - MAX_RETAINED_FINISHED_JOBS;
    for (let i = 0; i < excess; i++) {
      this.jobs.delete(finished[i]!.snapshot.jobId);
    }
  }
}
