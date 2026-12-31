import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMacosTccProtectedPathsForHome, isSubPathOrSame } from './local/paths.js';

/** OS file confinement for host boxes. A scoped launch must never fall back to a plain shell. */
export type HostSandboxMode = 'off' | 'read-only' | 'workspace-write';
export type OsSandboxBackend = 'seatbelt' | 'bwrap' | 'none';

let cachedBackend: OsSandboxBackend | null = null;

export function resolveHostSandboxMode(requested?: HostSandboxMode, scoped = false): HostSandboxMode {
  const env = String(process.env.ROKBOT_HOST_SANDBOX ?? '').trim().toLowerCase();
  if (requested === 'read-only' || env === 'read-only' || env === 'readonly') return 'read-only';
  if (requested === 'workspace-write' || env === 'workspace-write' || env === 'workspace') return 'workspace-write';
  // A box command cannot opt itself out of a boundary set by the Host.
  if (scoped && env !== '0' && env !== 'off') return 'workspace-write';
  return 'off';
}

// A persistent shell session or a request can change PATH. Resolve the enforcement
// executable from trusted installation paths, independently of the child environment.
const seatbelt = '/usr/bin/sandbox-exec';
const bubblewrap = '/usr/bin/bwrap';

export function detectOsSandboxBackend(): OsSandboxBackend {
  if (cachedBackend !== null) return cachedBackend;
  const backend = process.platform === 'darwin' ? 'seatbelt' : process.platform === 'linux' ? 'bwrap' : 'none';
  if (backend !== 'none') {
    try {
      fs.accessSync(backend === 'seatbelt' ? seatbelt : bubblewrap, fs.constants.X_OK);
      cachedBackend = backend;
      return backend;
    } catch {
      // A missing or inaccessible backend cannot provide confinement.
    }
  }
  cachedBackend = 'none';
  return cachedBackend;
}

export function resetOsSandboxBackendCache(): void {
  cachedBackend = null;
}

// Avoid /usr/local/etc, /Library/Preferences, /System/Volumes/Data and all host
// temp directories. A user-local Node installation only grants the exact binary.
const runtimeDirs = [
  '/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/libexec', '/usr/share',
  '/usr/local/bin', '/usr/local/sbin', '/usr/local/lib', '/usr/local/share',
];
const nodeExecutable = /^(node|nodejs)$/.test(path.basename(process.execPath))
  ? fs.realpathSync.native(process.execPath) : undefined;
const appleTools = [
  '/Applications/Xcode.app/Contents/Developer/usr/bin',
  '/Library/Developer/CommandLineTools/usr/bin',
];

/** Apple's /usr/bin dispatchers require xcrun's shared caches. Run the tools
 * directly instead, preserving any user-selected tools earlier on PATH. */
export function sandboxRuntimePath(input: string | undefined): string {
  const search = input || '/usr/bin:/bin';
  if (process.platform !== 'darwin') return search;
  const entries = search.split(path.delimiter);
  const at = entries.indexOf('/usr/bin');
  if (at >= 0) entries.splice(at, 0, ...appleTools.filter((dir) => !entries.includes(dir)));
  return entries.join(path.delimiter);
}

function filter(kind: 'literal' | 'subpath', raw: string): string {
  const abs = path.resolve(raw);
  if (/[\x00-\x1f]/.test(abs)) throw new Error('Workspace access denied: invalid sandbox path');
  return '(' + kind + ' "' + abs.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '")';
}

export function buildSeatbeltProfile(
  mode: 'read-only' | 'workspace-write',
  roots: readonly string[] = [],
  blockedPaths: readonly string[] = [],
  extraReadPaths: readonly string[] = [],
): string {
  const dirs = [
    ...runtimeDirs, '/System/Library', '/System/Cryptexes', '/Library/Developer/CommandLineTools', '/Library/Frameworks',
    '/Applications/Xcode.app/Contents', '/private/var/select', '/opt/homebrew/bin', '/opt/homebrew/sbin',
    '/opt/homebrew/Cellar', '/opt/homebrew/lib', '/opt/homebrew/share', '/opt/homebrew/opt',
  ];
  const files = [
    '/', '/Library/Preferences/com.apple.dt.Xcode.plist', '/private/etc/localtime', '/private/etc/hosts',
    '/private/etc/resolv.conf', '/private/etc/ssl/cert.pem', '/dev/null', '/dev/zero', '/dev/random',
    '/dev/urandom', '/dev/tty', '/dev/stdin', '/dev/stdout', '/dev/stderr',
    ...(nodeExecutable ? [nodeExecutable] : []),
  ];
  const ancestors = new Set<string>(['/var', '/var/select', '/var/select/developer_dir', '/tmp', '/etc']);
  for (const entry of [...dirs, ...files, ...roots, ...extraReadPaths]) {
    // Node's realpath walks each ancestor. Allow stat on just those directories,
    // without granting list or data access to any parent or sibling.
    for (let p = path.dirname(entry); p !== path.dirname(p); p = path.dirname(p)) ancestors.add(p);
  }
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-read*)',
    '(deny file-write*)',
    '(deny process-exec)',
    // Node searches ancestors for a package scope. An inaccessible package.json
    // outside the workspace must appear absent rather than fail module startup.
    '(deny file-read* (with errno ENOENT) (regex #"/package[.]json$"))',
    '(allow file-read-metadata ' + [...ancestors].map((p) => filter('literal', p)).join(' ') + ')',
    '(allow file-read* process-exec ' + dirs.map((p) => filter('subpath', p)).join(' ') + ')',
    '(allow file-read* process-exec ' + files.map((p) => filter('literal', p)).join(' ') + ')',
    '(allow file-read* file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (regex #"^/dev/fd/"))',
  ];
  for (const root of roots) {
    const scope = filter('subpath', root);
    lines.push('(allow file-read* process-exec ' + scope + ')');
    if (mode === 'workspace-write') lines.push('(allow file-write* ' + scope + ')');
  }
  for (const extraRead of extraReadPaths) {
    lines.push('(allow file-read* ' + filter('subpath', extraRead) + ')');
  }
  for (const blocked of blockedPaths) {
    lines.push('(deny file-read* file-write* process-exec ' + filter('subpath', blocked) + ')');
  }
  if (process.platform === 'darwin' && process.env.ROKBOT_ALLOW_MACOS_APP_DATA !== '1') {
    const libraryDir = path.join(os.homedir(), 'Library');
    const overlapsLibrary = [...roots, ...extraReadPaths].some(
      (r) => isSubPathOrSame(libraryDir, r) || isSubPathOrSame(r, libraryDir),
    );
    if (overlapsLibrary) {
      for (const tccPath of getMacosTccProtectedPathsForHome()) {
        lines.push('(deny file-read* file-write* ' + filter('subpath', tccPath) + ')');
      }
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
    extraReadPaths?: readonly string[];
    blockedPaths?: readonly string[];
    fullFs?: boolean;
    backendOverride?: OsSandboxBackend;
  } = {},
): { cmd: string; args: string[]; backend: OsSandboxBackend; applied: boolean; mode: HostSandboxMode } {
  const roots = [...new Set([opts.workspaceRoot, ...(opts.allowedRoots ?? [])]
    .filter((r): r is string => !!r?.trim()).map((r) => path.resolve(r)))];
  const extraReadPaths = [...new Set((opts.extraReadPaths ?? [])
    .filter((r): r is string => !!r?.trim()).map((r) => path.resolve(r)))];
  const mode = resolveHostSandboxMode(opts.mode, opts.fullFs !== true && roots.length > 0);
  if (mode === 'off') return { cmd, args, backend: 'none', applied: false, mode };
  const backend = opts.backendOverride ?? detectOsSandboxBackend();
  if (backend === 'none') throw new Error('Workspace access denied: no OS sandbox available');

  // The Host pins canonical roots at client creation. Do not re-authorize a
  // replacement symlink to an unrelated tree when starting a later command.
  for (const root of roots) {
    if (root === path.parse(root).root || (fs.existsSync(root) && fs.realpathSync.native(root) !== root)) {
      throw new Error('Workspace access denied: invalid or redirected sandbox root');
    }
  }
  const blocked = opts.blockedPaths ?? [];
  if (backend === 'seatbelt') {
    const profile = buildSeatbeltProfile(mode, roots, blocked, extraReadPaths);
    return { cmd: seatbelt, args: ['-p', profile, '--', cmd, ...args], backend, applied: true, mode };
  }

  // Start with an empty mount namespace. Neither the Host root nor its shared
  // temporary tree is visible. A private procfs only sees sandbox processes.
  const bwrapArgs = [
    '--unshare-pid', '--unshare-ipc', '--new-session', '--die-with-parent', '--cap-drop', 'ALL',
    '--dev', '/dev', '--proc', '/proc',
  ];
  const runtime = [
    ...runtimeDirs, '/lib', '/lib64', '/usr/lib64', '/etc/ld.so.cache', '/etc/localtime',
    '/etc/hosts', '/etc/resolv.conf', '/etc/nsswitch.conf', '/etc/ssl/certs',
  ];
  if (nodeExecutable && !runtime.some((dir) => nodeExecutable.startsWith(dir + '/'))) runtime.push(nodeExecutable);
  // Masking only existing files would expose any newly created WAL or SHM
  // companion. Reject ambiguous mounts rather than exposing protected Host data.
  for (const root of [...runtime, ...roots, ...extraReadPaths]) {
    if (blocked.some((p) => p === root || p.startsWith(root + '/') || root.startsWith(p + '/'))) {
      throw new Error('Workspace access denied: sandbox root overlaps protected Host data');
    }
  }
  for (const dir of runtime) bwrapArgs.push('--ro-bind-try', dir, dir);
  for (const root of roots) {
    if (fs.existsSync(root)) bwrapArgs.push(mode === 'workspace-write' ? '--bind' : '--ro-bind', root, root);
  }
  for (const extraRead of extraReadPaths) {
    if (fs.existsSync(extraRead)) bwrapArgs.push('--ro-bind-try', extraRead, extraRead);
  }
  // Keep synthetic parents created for the bind mounts read-only. A non-recursive
  // remount leaves the explicitly granted workspace mounts usable.
  bwrapArgs.push('--remount-ro', '/', '--', cmd, ...args);
  return { cmd: bubblewrap, args: bwrapArgs, backend, applied: true, mode };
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
    if (bin === 'find' && /\s-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)\b/.test(seg)) {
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

const MACOS_TCC_USER_PATH_RE =
  /(?:^|[\s"'=:;(|&])(?:~|\$HOME|\$\{HOME\}|(?:\.\/)?(?:\/System\/Volumes\/Data)?\/Users\/[^/\s"'`]+)\/Library\/(?:Containers|Group\\?\s+Containers|Daemon\\?\s+Containers|Mail|Messages|Safari|Calendars|Contacts|Reminders|HomeKit|Cookies|Accounts|PersonalizationPortrait|Suggestions|Metadata\/CoreSpotlight|Application\\?\s+Support\/(?:com\.apple\.TCC|AddressBook|CallHistoryDB|MobileSync|CloudDocs))(?=$|[/\s"'`;|&)])/i;

const MACOS_TCC_SYSTEM_PATH_RE =
  /(?:^|[\s"'=:;(|&])(?:\/System\/Volumes\/Data)?\/Library\/Application\\?\s+Support\/com\.apple\.TCC(?=$|[/\s"'`;|&)])/i;

function leadingExecutableName(segment: string): string {
  const tokens = segment.trim().split(/\s+/);
  for (const tok of tokens) {
    if (!tok) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    return path.basename(tok.replace(/^["']|["']$/g, '')).toLowerCase();
  }
  return '';
}

/**
 * Blocks local shell commands referencing macOS TCC-protected app/privacy containers
 * so Host-spawned shells cannot trigger blocking `kTCCServiceSystemPolicyAppData` dialogs
 * attributed to the Host's Node binary. Remote `ssh` segments are skipped.
 */
export function detectMacosTccShellAccess(
  command: string,
  opts?: { platform?: NodeJS.Platform; allowMacosAppData?: boolean },
): { blocked: boolean; reason?: string } {
  if ((opts?.platform ?? process.platform) !== 'darwin') return { blocked: false };
  if (opts?.allowMacosAppData ?? process.env.ROKBOT_ALLOW_MACOS_APP_DATA === '1') return { blocked: false };
  const s = String(command ?? '').trim();
  if (!s) return { blocked: false };

  const segments = s.split(/(?:\|\||&&|[|;\n])/).map((p) => p.trim()).filter(Boolean);
  for (const seg of segments) {
    if (leadingExecutableName(seg) === 'ssh') continue;
    if (MACOS_TCC_USER_PATH_RE.test(seg) || MACOS_TCC_SYSTEM_PATH_RE.test(seg)) {
      return {
        blocked: true,
        reason:
          'Blocked command targeting macOS TCC-protected app/privacy data directory: accessing this path from a Host-spawned shell can trigger a blocking macOS permission dialog for Node and freeze the Host. Set ROKBOT_ALLOW_MACOS_APP_DATA=1 only if Full Disk Access is granted.',
      };
    }
  }
  return { blocked: false };
}
