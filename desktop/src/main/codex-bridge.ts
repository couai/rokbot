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

export interface ResolvedCommandSpawn {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

export function isWindowsBatchCommand(executable: string): boolean {
  return /\.(cmd|bat)$/i.test(executable.trim());
}

function getEnvPathValue(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? '';
}

function findNodeExecutableForWinShim(shimDir: string, env: NodeJS.ProcessEnv): string | null {
  const localNode = path.win32.join(shimDir, 'node.exe');
  if (fsConstants.existsSync(localNode)) return localNode;
  for (const rawDir of getEnvPathValue(env).split(';')) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const candidate = path.win32.join(dir, 'node.exe');
    if (fsConstants.existsSync(candidate)) return candidate;
  }
  if (path.basename(process.execPath).toLowerCase() === 'node.exe' && fsConstants.existsSync(process.execPath)) {
    return process.execPath;
  }
  return null;
}

function tryResolveNodeCmdShim(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ResolvedCommandSpawn | null {
  try {
    const stat = fsConstants.statSync(executable);
    if (!stat.isFile() || stat.size === 0 || stat.size > 16 * 1024) return null;
    const content = fsConstants.readFileSync(executable, 'utf8');
    // Match standard npm/pnpm Node.js .cmd shims that directly invoke a .js/.cjs/.mjs entrypoint with %*
    const match = /(?:"%_prog%"|\bnode(?:\.exe)?)\s+"%(?:~?dp0%?)\\([^"\r\n]+\.(?:js|cjs|mjs))"\s+%\*/i.exec(content);
    if (!match?.[1]) return null;
    const shimDir = path.dirname(executable);
    const scriptPath = path.resolve(shimDir, match[1]);
    if (!fsConstants.existsSync(scriptPath)) return null;
    const nodeExe = findNodeExecutableForWinShim(shimDir, env);
    if (!nodeExe) return null;
    return {
      command: nodeExe,
      args: [scriptPath, ...args],
    };
  } catch {
    return null;
  }
}

function escapeWindowsCmdExePath(executable: string): string {
  const clean = executable.replace(/[\r\n"]/g, '');
  return `"${clean}"`;
}

function escapeWindowsCmdArg(arg: string): string {
  let s = String(arg).replace(/\r?\n/g, ' ');
  s = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  s = `"${s}"`;
  s = s.replace(/([()%!^"<>&|])/g, '^$1');
  return s;
}

/**
 * Resolves how to spawn/execFile a CLI executable safely across platforms.
 * On Windows under Node 22/24 (CVE-2024-27980), direct spawn/execFile of `.cmd`/`.bat` throws EINVAL.
 * Standard npm/pnpm Node shims are resolved directly to `node.exe <script>` (preserving multiline prompts
 * without a shell), and all other `.cmd`/`.bat` scripts are wrapped via `cmd.exe /d /s /c` with safe
 * metacharacter escaping and `windowsVerbatimArguments: true`.
 */
export function resolveWindowsCommandSpawn(
  executable: string,
  args: readonly string[] = [],
  options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv },
): ResolvedCommandSpawn {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'win32' || !isWindowsBatchCommand(executable)) {
    return { command: executable, args: [...args] };
  }
  const env = options?.env ?? process.env;
  const resolvedShim = tryResolveNodeCmdShim(executable, args, env);
  if (resolvedShim) return resolvedShim;

  const comSpec =
    env.ComSpec ||
    env.COMSPEC ||
    process.env.ComSpec ||
    path.win32.join(env.SystemRoot || process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const cmdLine = [escapeWindowsCmdExePath(executable), ...args.map(escapeWindowsCmdArg)].join(' ');
  return {
    command: comSpec,
    args: ['/d', '/s', '/c', `"${cmdLine}"`],
    windowsVerbatimArguments: true,
  };
}

function expandWin32ExeVariants(exeName: string): string[] {
  const lower = exeName.toLowerCase();
  const base = path.basename(exeName, path.extname(exeName));
  if (lower.endsWith('.cmd')) return [exeName, `${base}.exe`];
  if (lower.endsWith('.exe')) return [exeName, `${base}.cmd`];
  if (lower.endsWith('.bat')) return [exeName, `${base}.cmd`, `${base}.exe`];
  return [`${exeName}.exe`, `${exeName}.cmd`, exeName];
}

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
    const { stdout } = await execFileAsync(shell, ['-lc', 'printf "%s" "$PATH"'], {
      timeout: 1500,
    });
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
  // nvm: ~/.nvm/versions/node/<ver>/bin/<exe>
  try {
    const nvmRoot = path.join(homeDir, '.nvm', 'versions', 'node');
    const versions = (await fs.readdir(nvmRoot)).sort(compareSemverDirDesc);
    for (const ver of versions) {
      out.push(path.join(nvmRoot, ver, 'bin', exeName));
    }
  } catch {
    // ignore missing nvm
  }
  // fnm: ~/.fnm/node-versions/<ver>/installation/bin/<exe>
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
  if (options?.envOverrideKey) {
    push(env[options.envOverrideKey]);
  }

  const exeVariants = process.platform === 'win32' ? expandWin32ExeVariants(exeName) : [exeName];

  for (const dir of getEnvPathValue(env).split(path.delimiter).filter(Boolean)) {
    for (const variant of exeVariants) {
      push(path.join(dir, variant));
    }
  }

  // Only inspect login-shell PATH & host version managers when caller did not pass an isolated env
  if (!hasExplicitEnv) {
    const loginPath = await resolveLoginShellPath();
    for (const dir of loginPath.split(path.delimiter).filter(Boolean)) {
      push(path.join(dir, exeName));
    }
    const vmBins = await listVersionManagerBins(homeDir, exeName);
    for (const b of vmBins) push(b);

    const commonDirs = [
      path.join(homeDir, '.local', 'bin'),
      path.join(homeDir, '.volta', 'bin'),
      path.join(homeDir, '.asdf', 'shims'),
      path.join(homeDir, '.local', 'share', 'mise', 'shims'),
      path.join(homeDir, '.npm-global', 'bin'),
      path.join(homeDir, 'Library', 'pnpm'),
      path.join(homeDir, '.local', 'share', 'pnpm'),
      path.join(homeDir, '.bun', 'bin'),
      path.join(homeDir, '.cargo', 'bin'),
      ...(process.platform === 'win32'
        ? [
            env.APPDATA ? path.join(env.APPDATA, 'npm') : '',
            env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'pnpm') : '',
            path.join(homeDir, 'scoop', 'shims'),
          ].filter(Boolean)
        : ['/opt/homebrew/bin', '/usr/local/bin']),
    ];
    for (const dir of commonDirs) {
      for (const variant of exeVariants) {
        push(path.join(dir, variant));
      }
    }
  }

  for (const p of options?.appBundlePaths ?? []) push(p);
  for (const p of options?.extraPaths ?? []) push(p);

  return candidates;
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
      const probeEnv = buildCliProbeEnv(candidate, env);
      const resolved = resolveWindowsCommandSpawn(candidate, ['--version'], { env: probeEnv });
      const { stdout } = await execFileAsync(resolved.command, resolved.args, {
        timeout: 3000,
        env: probeEnv,
        windowsHide: true,
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      const version = stdout.trim().split(/\r?\n/)[0]?.trim() || undefined;
      return { available: true, path: candidate, version };
    } catch {
      // Probe next candidate.
    }
  }

  return { available: false };
}

/**
 * Probes for the Codex CLI binary across custom path, env override, PATH, login shell PATH,
 * Node version managers (nvm/fnm/volta/asdf/mise/pnpm/bun), and macOS app bundles
 * (Codex.app / ChatGPT.app) without failing when absent.
 */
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
