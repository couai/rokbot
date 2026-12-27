import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * OS-level process confinement for `--box-mode host`.
 * - macOS: `/usr/bin/sandbox-exec` (Seatbelt SBPL profile)
 * - Linux: `bwrap` (bubblewrap) when installed
 * - Fallback: `'none'` (no-op when unavailable or mode is `'off'`)
 *
 * Defaults to `'off'` unless `ROKBOT_HOST_SANDBOX` is configured or a caller
 * passes an explicit per-request `sandbox` mode (e.g. `'read-only'` or `'workspace-write'`).
 */

export type HostSandboxMode = 'off' | 'read-only' | 'workspace-write';
export type OsSandboxBackend = 'seatbelt' | 'bwrap' | 'none';

let cachedBackend: OsSandboxBackend | null = null;

export function resolveHostSandboxMode(requested?: HostSandboxMode): HostSandboxMode {
  if (requested === 'off' || requested === 'read-only' || requested === 'workspace-write') {
    return requested;
  }
  const envVal = String(process.env.ROKBOT_HOST_SANDBOX ?? 'off').trim().toLowerCase();
  if (envVal === 'read-only' || envVal === 'readonly') return 'read-only';
  if (envVal === 'workspace-write' || envVal === 'workspace') return 'workspace-write';
  return 'off';
}

export function detectOsSandboxBackend(): OsSandboxBackend {
  if (cachedBackend !== null) return cachedBackend;
  if (process.platform === 'darwin') {
    cachedBackend = fs.existsSync('/usr/bin/sandbox-exec') ? 'seatbelt' : 'none';
    return cachedBackend;
  }
  if (process.platform === 'linux') {
    try {
      execFileSync('which', ['bwrap'], { stdio: 'ignore' });
      cachedBackend = 'bwrap';
      return cachedBackend;
    } catch {
      cachedBackend = 'none';
      return cachedBackend;
    }
  }
  cachedBackend = 'none';
  return cachedBackend;
}

export function resetOsSandboxBackendCache(): void {
  cachedBackend = null;
}

function escapeSbplPath(raw: string): string {
  return path.resolve(raw).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function buildSeatbeltProfile(
  mode: 'read-only' | 'workspace-write',
  writableRoots: readonly string[] = [],
): string {
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (regex #"^/dev/fd/"))',
  ];
  if (mode === 'workspace-write') {
    const tmpDir = os.tmpdir();
    const roots = new Set<string>([tmpDir, '/private/tmp', ...writableRoots]);
    for (const r of roots) {
      if (!r || !r.trim()) continue;
      const abs = escapeSbplPath(r);
      lines.push(`(allow file-write* (subpath "${abs}"))`);
    }
  }
  return lines.join('\n');
}

export function wrapCommandWithOsSandbox(
  cmd: string,
  args: string[],
  opts: {
    mode?: HostSandboxMode;
    workspaceRoot?: string;
    allowedRoots?: readonly string[];
    backendOverride?: OsSandboxBackend;
  } = {},
): { cmd: string; args: string[]; backend: OsSandboxBackend; applied: boolean; mode: HostSandboxMode } {
  const mode = resolveHostSandboxMode(opts.mode);
  if (mode === 'off') {
    return { cmd, args, backend: 'none', applied: false, mode };
  }
  const backend = opts.backendOverride ?? detectOsSandboxBackend();
  if (backend === 'none') {
    return { cmd, args, backend, applied: false, mode };
  }

  const writableRoots: string[] = [];
  if (mode === 'workspace-write') {
    if (opts.workspaceRoot) writableRoots.push(path.resolve(opts.workspaceRoot));
    for (const r of opts.allowedRoots ?? []) {
      if (r) writableRoots.push(path.resolve(r));
    }
  }

  if (backend === 'seatbelt') {
    const profile = buildSeatbeltProfile(mode, writableRoots);
    return {
      cmd: '/usr/bin/sandbox-exec',
      args: ['-p', profile, '--', cmd, ...args],
      backend,
      applied: true,
      mode,
    };
  }

  // Linux bubblewrap
  const bwrapArgs: string[] = [
    '--unshare-pid',
    '--die-with-parent',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
  ];
  if (mode === 'workspace-write') {
    const tmp = os.tmpdir();
    bwrapArgs.push('--bind', tmp, tmp);
    for (const r of writableRoots) {
      if (fs.existsSync(r)) {
        bwrapArgs.push('--bind', r, r);
      }
    }
  }
  bwrapArgs.push('--', cmd, ...args);
  return {
    cmd: 'bwrap',
    args: bwrapArgs,
    backend,
    applied: true,
    mode,
  };
}

const MUTATING_SHELL_PATTERNS = [
  /(?:^|[^0-9])>{1,2}(?!&)/, // stdout/stderr redirects
  /\btee\b/,
  /\b(?:rm|rmdir|mv|cp|touch|mkdir|ln|chmod|chown|chgrp|truncate|install|dd|unlink)\b/,
  /\bsed\s+-i\b/,
  /\bperl\s+-[a-z]*i\b/,
  /\bgit\s+(?:add|commit|push|pull|fetch|checkout|switch|restore|reset|clean|merge|rebase|cherry-pick|revert|stash|rm|mv|tag|branch\s+-[dDmM])\b/,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|remove|uninstall|update|up|publish|link|exec|run\s+(?:build|dev|start|fix|lint:fix))\b/,
  /\b(?:pip|pip3|brew|apt|apt-get|yum|dnf|apk)\s+(?:install|uninstall|remove|upgrade|update)\b/,
  /\b(?:kill|pkill|killall|launchctl|systemctl|service|docker\s+(?:run|rm|stop|kill|build|push)|curl\s+.*-X\s*(?:POST|PUT|PATCH|DELETE))\b/,
];

const READ_ONLY_LEADING_CMDS = new Set([
  'ls',
  'll',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'find',
  'fd',
  'stat',
  'file',
  'which',
  'whereis',
  'type',
  'whoami',
  'id',
  'uname',
  'hostname',
  'date',
  'env',
  'printenv',
  'echo',
  'printf',
  'df',
  'du',
  'ps',
  'uptime',
  'sw_vers',
  'git',
  'node',
  'python3',
  'jq',
  'sort',
  'uniq',
  'cut',
  'tr',
  'diff',
  'tree',
  'dirname',
  'basename',
  'realpath',
]);

/**
 * Conservatively classify whether a shell command is strictly read-only inspection.
 * Used when `ROKBOT_HOST_SANDBOX_AUTO_READONLY=1` to run safe inspections inside an
 * OS `read-only` sandbox without interrupting the user with approval prompts.
 */
export function classifyShellCommandSafety(command: string): { readOnly: boolean; reason: string } {
  const s = String(command ?? '').trim();
  if (!s) return { readOnly: false, reason: 'Empty command' };
  if (/[`]|(?:\$\()/.test(s)) {
    return { readOnly: false, reason: 'Contains command substitution' };
  }
  for (const re of MUTATING_SHELL_PATTERNS) {
    if (re.test(s)) {
      return { readOnly: false, reason: `Matches mutating pattern: ${re.source}` };
    }
  }
  const segments = s.split(/(?:\|\||&&|[|;\n])/).map((p) => p.trim()).filter(Boolean);
  if (segments.length === 0) return { readOnly: false, reason: 'No executable segment' };
  for (const seg of segments) {
    const tokens = seg.split(/\s+/);
    const bin = path.basename(tokens[0] ?? '');
    if (!READ_ONLY_LEADING_CMDS.has(bin)) {
      return { readOnly: false, reason: `Command not in read-only allowlist: ${bin}` };
    }
    if (bin === 'git') {
      const sub = tokens[1] ?? '';
      if (!new Set(['status', 'log', 'diff', 'show', 'branch', 'tag', 'rev-parse', 'remote', 'config', 'ls-files', 'blame', 'grep']).has(sub)) {
        return { readOnly: false, reason: `git subcommand not read-only: ${sub}` };
      }
      if (sub === 'config' && !tokens.some((t) => t === '--get' || t === '--list' || t === '-l')) {
        return { readOnly: false, reason: 'git config without read-only flag' };
      }
    }
    if (bin === 'node' || bin === 'python3') {
      const flag = tokens[1] ?? '';
      if (flag !== '-v' && flag !== '--version' && flag !== '-V') {
        return { readOnly: false, reason: `${bin} invocation may execute arbitrary code` };
      }
    }
    if (bin === 'find' && /\s-(?:delete|exec|execdir|ok|okdir|fprint|fprintf)\b/.test(seg)) {
      return { readOnly: false, reason: 'find uses mutating/exec action' };
    }
  }
  return { readOnly: true, reason: 'All segments matched read-only allowlist' };
}

const SECRET_SEARCH_CMD_RE = /\b(?:grep|egrep|fgrep|rg|ag|ack|strings|find)\b/i;
const LIVE_SECRET_PREFIX_RE = /(?:sk-or-v1-|sk-ant-|sk-proj-|sk-live-|ghp_[A-Za-z0-9]{0,}|gho_[A-Za-z0-9]{0,}|xoxb-|xoxp-|AIzaSy)/i;
const HOST_VAULT_ACCESS_RE =
  /(?:vault\.key|ROKBOT_VAULT_MASTER_KEY|ROKBOT_VAULT_KEY|\b(?:auth_json|credentials_json|api_key_enc)\b)/i;
const SHELL_INSPECT_CMD_RE = /\b(?:cat|less|more|head|tail|grep|egrep|fgrep|rg|strings|sqlite3|sed|awk|python3?|node)\b/i;

/**
 * Blocks shell commands that actively hunt for plaintext live API keys or RokBot host vault
 * credentials, while allowing normal source-code searches (e.g. `grep -rn "apiKey" src/`).
 */
export function detectHostSecretScanCommand(command: string): { blocked: boolean; reason?: string } {
  const s = String(command ?? '').trim();
  if (!s) return { blocked: false };
  if (SECRET_SEARCH_CMD_RE.test(s) && LIVE_SECRET_PREFIX_RE.test(s)) {
    return {
      blocked: true,
      reason:
        'Blocked credential-scanning command: searching the filesystem for live API key prefixes (e.g. sk-or-v1-, sk-ant-, ghp_) is forbidden. Use built-in tools or configured endpoints directly.',
    };
  }
  if (SHELL_INSPECT_CMD_RE.test(s) && HOST_VAULT_ACCESS_RE.test(s)) {
    return {
      blocked: true,
      reason:
        'Blocked host vault access: reading RokBot vault keys or sealed credential columns via shell is forbidden. Use built-in tools directly.',
    };
  }
  return { blocked: false };
}
