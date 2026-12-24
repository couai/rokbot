import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LocalPermissionStore } from './local-permissions.js';

export interface LocalExecRequest {
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: Record<string, string>;
  approvalId?: string;
}

export interface LocalExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export class SensitivePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SensitivePathError';
  }
}

const SENSITIVE_HOME_SEGMENTS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.config/gcloud',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  'Library/Keychains',
  'Library/Application Support/RokBot',
  'AppData/Roaming/RokBot',
];

const SENSITIVE_SYSTEM_ROOTS = [
  '/etc/shadow',
  '/etc/sudoers',
  '/etc/ssh',
  '/private/etc/shadow',
  '/private/etc/sudoers',
  '/System',
  'C:\\Windows\\System32\\config',
];

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'credentials.json',
  'accounts.json',
  'secrets.json',
]);

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isSensitivePath(candidate: string, options?: { homeDir?: string; userDataDir?: string }): boolean {
  if (!candidate || typeof candidate !== 'string') return false;
  if (candidate.includes('\0')) return true;

  const homeDir = normalizeForCompare(options?.homeDir ?? os.homedir());
  const norm = normalizeForCompare(candidate);

  if (options?.userDataDir) {
    const ud = normalizeForCompare(options.userDataDir);
    if (norm === ud || norm.startsWith(`${ud}/`)) {
      return true;
    }
  }

  for (const seg of SENSITIVE_HOME_SEGMENTS) {
    const full = `${homeDir}/${seg.replace(/\\/g, '/')}`;
    const cmpFull = process.platform === 'win32' ? full.toLowerCase() : full;
    if (norm === cmpFull || norm.startsWith(`${cmpFull}/`)) {
      return true;
    }
  }

  for (const sysRoot of SENSITIVE_SYSTEM_ROOTS) {
    const cmpSys = process.platform === 'win32' ? sysRoot.replace(/\\/g, '/').toLowerCase() : sysRoot;
    if (norm === cmpSys || norm.startsWith(`${cmpSys}/`)) {
      return true;
    }
  }

  const base = path.posix.basename(norm);
  if (SENSITIVE_BASENAMES.has(base)) {
    return true;
  }

  return false;
}

function splitShellAware(input: string): string[] {
  return input
    .split(/[\s|&;<>()]+/)
    .map((s) => s.replace(/^['"]|['"]$/g, '').replace(/[;,)]+$/, ''))
    .filter(Boolean);
}

function resolveTokenEnv(cleaned: string, homeDir: string): string {
  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.join(homeDir, cleaned.slice(2));
  }
  if (cleaned.startsWith('$HOME/')) {
    return path.join(homeDir, cleaned.slice('$HOME/'.length));
  }
  if (cleaned.startsWith('${HOME}/')) {
    return path.join(homeDir, cleaned.slice('${HOME}/'.length));
  }
  return cleaned;
}

function extractPathLikeTokens(command: string, args: readonly string[], cwd: string, homeDir: string): string[] {
  const tokens: string[] = [];
  const rawPieces = [command, ...args].flatMap((item) => splitShellAware(item));

  for (const cleaned of rawPieces) {
    const expanded = resolveTokenEnv(cleaned, homeDir);
    if (
      expanded.startsWith('/') ||
      /^[A-Za-z]:[\\/]/.test(expanded) ||
      expanded.includes('/.ssh') ||
      expanded.includes('/.aws') ||
      expanded.includes('/.gnupg') ||
      expanded.includes('.ssh/') ||
      expanded.includes('.aws/') ||
      expanded.includes('.gnupg/') ||
      SENSITIVE_BASENAMES.has(path.basename(expanded))
    ) {
      tokens.push(path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded) ? expanded : path.resolve(cwd, expanded));
    }
  }
  return tokens;
}

/**
 * Guards `cwd` and path-like arguments against credential / OS-secret locations before spawning.
 * Note: uses `shell: false` by default when `args` are supplied to avoid shell injection.
 */
export async function executeLocalCommand(
  req: LocalExecRequest,
  options?: { homeDir?: string; userDataDir?: string; permissionStore?: LocalPermissionStore },
): Promise<LocalExecResult> {
  const cmd = req.command?.trim();
  if (!cmd) {
    throw new Error('Command must be non-empty');
  }

  const homeDir = options?.homeDir ?? os.homedir();
  const args = Array.isArray(req.args) ? req.args : [];
  const cwd = req.cwd ? path.resolve(req.cwd) : homeDir;

  if (isSensitivePath(cwd, options)) {
    throw new SensitivePathError(`Working directory is protected: ${cwd}`);
  }

  try {
    const realCwd = await fs.realpath(cwd);
    if (isSensitivePath(realCwd, options)) {
      throw new SensitivePathError(`Working directory resolves to a protected location: ${realCwd}`);
    }
  } catch (err) {
    if (err instanceof SensitivePathError) throw err;
  }

  for (const tok of extractPathLikeTokens(cmd, args, cwd, homeDir)) {
    if (isSensitivePath(tok, options)) {
      throw new SensitivePathError(`Access to sensitive path is blocked: ${tok}`);
    }
  }

  if (options?.permissionStore) {
    await options.permissionStore.checkAndConsume({
      tool: 'exec.run',
      target: cmd,
      approvalId: req.approvalId,
      isMutating: true,
    });
  }

  const timeoutMs = Math.min(Math.max(req.timeoutMs ?? 30_000, 100), 300_000);
  const maxBytes = Math.min(Math.max(req.maxOutputBytes ?? 512 * 1024, 1024), 4 * 1024 * 1024);

  const useDetachedGroup = process.platform !== 'win32';
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: args.length === 0 && /[\s|&;<>()$`]/.test(cmd),
      detached: useDetachedGroup,
      env: { ...process.env, ...(req.env ?? {}) },
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;

    const append = (list: Buffer[], chunk: Buffer) => {
      if (totalBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - totalBytes;
      if (chunk.length > remaining) {
        list.push(chunk.subarray(0, remaining));
        totalBytes = maxBytes;
        truncated = true;
      } else {
        list.push(chunk);
        totalBytes += chunk.length;
      }
    };

    child.stdout?.on('data', (d: Buffer) => append(stdoutChunks, d));
    child.stderr?.on('data', (d: Buffer) => append(stderrChunks, d));

    const timer = setTimeout(() => {
      timedOut = true;
      const killTree = (sig: NodeJS.Signals) => {
        if (useDetachedGroup && typeof child.pid === 'number' && child.pid > 0) {
          try {
            process.kill(-child.pid, sig);
            return;
          } catch {
            // fall through to direct child.kill
          }
        }
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      };
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), 1500).unref();
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        truncated,
      });
    });
  });
}
