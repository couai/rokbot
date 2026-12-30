import { execFile } from 'node:child_process';
import fsConstants from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface CodexStatus {
  available: boolean;
  path?: string;
  version?: string;
}

export type CliProbeResult = CodexStatus;

let cachedLoginShellPath: string | null | undefined = undefined;

export function clearLoginShellPathCache(): void {
  cachedLoginShellPath = undefined;
}

function compareSemverDirDesc(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

async function resolveLoginShellPath(): Promise<string> {
  if (cachedLoginShellPath !== undefined) return cachedLoginShellPath ?? '';
  if (process.platform === 'win32') {
    cachedLoginShellPath = null;
    return '';
  }
  const shell = process.env.SHELL?.trim() || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
  try {
    const { stdout } = await execFileAsync(shell, ['-lc', 'printf "%s" "$PATH"'], { timeout: 1500 });
    const resolved = stdout.trim();
    cachedLoginShellPath = resolved || null;
    return resolved;
  } catch {
    cachedLoginShellPath = null;
    return '';
  }
}

async function listVersionManagerBins(homeDir: string, exeName: string): Promise<string[]> {
  const out: string[] = [];
  try {
    const nvmRoot = path.join(homeDir, '.nvm', 'versions', 'node');
    const versions = (await fs.readdir(nvmRoot)).sort(compareSemverDirDesc);
    for (const ver of versions) {
      out.push(path.join(nvmRoot, ver, 'bin', exeName));
    }
  } catch {
    // ignore missing nvm
  }
  for (const fnmRoot of [
    path.join(homeDir, '.fnm', 'node-versions'),
    path.join(homeDir, '.local', 'share', 'fnm', 'node-versions'),
  ]) {
    try {
      const versions = (await fs.readdir(fnmRoot)).sort(compareSemverDirDesc);
      for (const ver of versions) {
        out.push(path.join(fnmRoot, ver, 'installation', 'bin', exeName));
      }
    } catch {
      // ignore missing fnm
    }
  }
  return out;
}

export function buildCliProbeEnv(
  candidatePath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv };
  if (process.platform !== 'win32') {
    const exeDir = path.dirname(candidatePath);
    const existing = (out.PATH ?? '').split(':').filter(Boolean);
    const merged = [exeDir, '/opt/homebrew/bin', '/usr/local/bin', ...existing];
    const seen = new Set<string>();
    out.PATH = merged.filter((p) => {
      if (!p || seen.has(p)) return false;
      seen.add(p);
      return true;
    }).join(':');
  }
  return out;
}

export async function collectCliCandidates(
  exeName: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    envOverrideKey?: string;
    customPath?: string;
    extraPaths?: string[];
    appBundlePaths?: string[];
    homeDir?: string;
  },
): Promise<string[]> {
  const hasExplicitEnv = options?.env !== undefined;
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const seen = new Set<string>();
  const candidates: string[] = [];

  const push = (p: string | undefined) => {
    const trimmed = p?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };

  push(options?.customPath);
  if (options?.envOverrideKey) push(env[options.envOverrideKey]);

  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    push(path.join(dir, exeName));
    if (process.platform === 'win32' && !exeName.toLowerCase().endsWith('.exe')) {
      push(path.join(dir, `${path.basename(exeName, path.extname(exeName))}.exe`));
    }
  }

  if (!hasExplicitEnv) {
    const loginPath = await resolveLoginShellPath();
    for (const dir of loginPath.split(path.delimiter).filter(Boolean)) {
      push(path.join(dir, exeName));
    }
    for (const b of await listVersionManagerBins(homeDir, exeName)) push(b);
    for (const dir of [
      path.join(homeDir, '.local', 'bin'),
      path.join(homeDir, '.volta', 'bin'),
      path.join(homeDir, '.asdf', 'shims'),
      path.join(homeDir, '.local', 'share', 'mise', 'shims'),
      path.join(homeDir, '.npm-global', 'bin'),
      path.join(homeDir, 'Library', 'pnpm'),
      path.join(homeDir, '.local', 'share', 'pnpm'),
      path.join(homeDir, '.bun', 'bin'),
      path.join(homeDir, '.cargo', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ]) {
      push(path.join(dir, exeName));
    }
  }

  for (const p of options?.appBundlePaths ?? []) push(p);
  for (const p of options?.extraPaths ?? []) push(p);
  return candidates;
}

/** Fast executable existence check without invoking `--version` (safe for stdio JSON-RPC ACP adapters). */
export async function probeCliExecutable(
  exeName: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    envOverrideKey?: string;
    customPath?: string;
    extraPaths?: string[];
    appBundlePaths?: string[];
    homeDir?: string;
  },
): Promise<{ available: boolean; path?: string }> {
  const trimmed = exeName.trim();
  if (!trimmed) return { available: false };
  const accessMode = process.platform === 'win32' ? fsConstants.constants.F_OK : fsConstants.constants.X_OK;
  if (path.isAbsolute(trimmed)) {
    try {
      await fs.access(trimmed, accessMode);
      return { available: true, path: trimmed };
    } catch {
      return { available: false };
    }
  }
  const candidates = await collectCliCandidates(trimmed, options);
  for (const candidate of candidates) {
    try {
      await fs.access(candidate, accessMode);
      return { available: true, path: candidate };
    } catch {
      // Probe next candidate.
    }
  }
  return { available: false };
}

export async function probeCliBinary(
  exeName: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    envOverrideKey?: string;
    customPath?: string;
    extraPaths?: string[];
    appBundlePaths?: string[];
    homeDir?: string;
  },
): Promise<CliProbeResult> {
  const env = options?.env ?? process.env;
  const candidates = await collectCliCandidates(exeName, options);
  const accessMode = process.platform === 'win32' ? fsConstants.constants.F_OK : fsConstants.constants.X_OK;
  for (const candidate of candidates) {
    try {
      await fs.access(candidate, accessMode);
      const { stdout } = await execFileAsync(candidate, ['--version'], {
        timeout: 3000,
        env: buildCliProbeEnv(candidate, env),
      });
      const version = stdout.trim().split(/\r?\n/)[0]?.trim() || undefined;
      return { available: true, path: candidate, version };
    } catch {
      // Probe next candidate.
    }
  }
  return { available: false };
}

export async function probeCodexCli(options?: {
  env?: NodeJS.ProcessEnv;
  extraPaths?: string[];
  customPath?: string;
  homeDir?: string;
}): Promise<CodexStatus> {
  const homeDir = options?.homeDir ?? os.homedir();
  const exeName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
  const appBundlePaths =
    process.platform === 'darwin' && options?.env === undefined
      ? [
          '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex',
          '/Applications/Codex.app/Contents/Resources/codex',
          '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
          path.join(homeDir, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'),
          path.join(homeDir, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'),
        ]
      : [];

  return probeCliBinary(exeName, {
    env: options?.env,
    envOverrideKey: 'ROKBOT_CODEX_PATH',
    customPath: options?.customPath,
    extraPaths: options?.extraPaths,
    appBundlePaths,
    homeDir,
  });
}
