import type { HostSandboxMode } from './os-sandbox.js';

export interface BoxdExecRequest {
  cmd: string | string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  id?: string;
  interactive?: boolean;
  /** Optional OS-level confinement mode for host-local execution. */
  sandbox?: HostSandboxMode;
}

export interface BoxdExecResult {
  id: string;
  stdout: string;
  stderr: string;
  stdoutBase64: boolean;
  stderrBase64: boolean;
  exitCode: number;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  durationMs: number;
}

export interface BoxdFork {
  id: number;
  name?: string;
  port: number;
  display: string | null;
  vncToken: string | null;
  cwd: string;
  gui: boolean;
  createdAtMs: number;
}

export class BoxdError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BoxdError';
  }
}
