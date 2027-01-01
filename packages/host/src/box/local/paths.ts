import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BoxdError } from '../boxd-types.js';
import type { HostIsolatedParentGuard, HostLocalBoxConfig } from './types.js';

const ALWAYS_DENIED_PREFIXES = [
  '/proc',
  '/sys',
  '/dev',
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
  '/run/boxd',
];

export const MACOS_TCC_LIBRARY_SUBPATHS = [
  'Containers',
  'Group Containers',
  'Daemon Containers',
  'Mail',
  'Messages',
  'Safari',
  'Calendars',
  'Contacts',
  'Reminders',
  'HomeKit',
  'Cookies',
  'Accounts',
  'PersonalizationPortrait',
  'Suggestions',
  'Metadata/CoreSpotlight',
  'Application Support/com.apple.TCC',
  'Application Support/AddressBook',
  'Application Support/CallHistoryDB',
  'Application Support/MobileSync',
  'Application Support/CloudDocs',
] as const;

const MACOS_SYSTEM_TCC_PREFIX = '/library/application support/com.apple.tcc';

function normalizePosixLower(targetPath: string): string {
  const posix = path.resolve(targetPath).replace(/\\/g, '/').replace(/\/+/g, '/');
  let lower = posix.toLowerCase();
  if (lower === '/system/volumes/data') {
    lower = '/';
  } else if (lower.startsWith('/system/volumes/data/')) {
    lower = lower.slice('/system/volumes/data'.length);
  }
  if (lower.startsWith('/private/')) {
    lower = lower.slice('/private'.length);
  }
  return lower.length > 1 && lower.endsWith('/') ? lower.slice(0, -1) : lower;
}

/**
 * Returns the matched macOS TCC-protected subpath label (e.g. `Library/Containers`)
 * when accessing `targetPath` on Darwin could trigger a kernel-blocking TCC prompt
 * (`kTCCServiceSystemPolicyAppData`, Mail, Messages, TCC.db, etc.).
 */
export function isMacosTccProtectedPath(
  targetPath: string,
  opts?: { platform?: NodeJS.Platform; allowMacosAppData?: boolean },
): string | null {
  if ((opts?.platform ?? process.platform) !== 'darwin') return null;
  if (opts?.allowMacosAppData ?? process.env.ROKBOT_ALLOW_MACOS_APP_DATA === '1') return null;
  if (!targetPath || typeof targetPath !== 'string') return null;

  const lower = normalizePosixLower(targetPath);
  if (lower === MACOS_SYSTEM_TCC_PREFIX || lower.startsWith(`${MACOS_SYSTEM_TCC_PREFIX}/`)) {
    return '/Library/Application Support/com.apple.TCC';
  }
  const userMatch = /^\/users\/[^/]+\/library(?:\/(.*))?$/.exec(lower);
  if (!userMatch) return null;
  const rel = userMatch[1] ?? '';
  if (!rel) return null;
  for (const sub of MACOS_TCC_LIBRARY_SUBPATHS) {
    const subLower = sub.toLowerCase();
    if (rel === subLower || rel.startsWith(`${subLower}/`)) {
      return `Library/${sub}`;
    }
  }
  return null;
}

export function getMacosTccProtectedPathsForHome(homeDir = os.homedir()): string[] {
  const libDir = path.join(path.resolve(homeDir), 'Library');
  return [
    ...MACOS_TCC_LIBRARY_SUBPATHS.map((sub) => path.join(libDir, sub)),
    '/Library/Application Support/com.apple.TCC',
  ];
}

export function isSubPathOrSame(candidate: string, root: string): boolean {
  const normCand = path.resolve(candidate);
  const normRoot = path.resolve(root);
  if (process.platform === 'win32') {
    const c = normCand.toLowerCase();
    const r = normRoot.toLowerCase();
    return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  }
  return normCand === normRoot || normCand.startsWith(normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep);
}

export function resolveLongestExistingRealPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const parts: string[] = [];
  let cur = abs;
  while (true) {
    // existsSync follows links and mistakes a dangling link for an absent file.
    // Never let mkdir/open follow such a link to create a target outside the root.
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st) {
      try {
        const real = fs.realpathSync.native(cur);
        return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
      } catch {
        throw new BoxdError(403, 'path_forbidden', 'Access denied to unresolved filesystem entry');
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    parts.push(path.basename(cur));
    cur = parent;
  }
}

function isMissingFsEntry(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export async function resolveLongestExistingRealPathAsync(targetPath: string): Promise<string> {
  const abs = path.resolve(targetPath);
  const parts: string[] = [];
  let cur = abs;
  while (true) {
    let st: fs.Stats | null = null;
    try {
      st = await fs.promises.lstat(cur);
    } catch (err) {
      if (!isMissingFsEntry(err)) {
        throw new BoxdError(403, 'path_forbidden', 'Access denied to unresolved filesystem entry');
      }
    }
    if (st) {
      try {
        // fs.promises.realpath has no .native variant in Node.
        const real = await fs.promises.realpath(cur);
        return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
      } catch {
        throw new BoxdError(403, 'path_forbidden', 'Access denied to unresolved filesystem entry');
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    parts.push(path.basename(cur));
    cur = parent;
  }
}

export function assertNotProtectedHostPath(
  resolvedPath: string,
  blockedPaths: readonly string[] = [],
  opts?: { platform?: NodeJS.Platform; allowMacosAppData?: boolean },
): void {
  const abs = path.resolve(resolvedPath);
  if (process.platform !== 'win32') {
    for (const prefix of ALWAYS_DENIED_PREFIXES) {
      if (abs === prefix || abs.startsWith(prefix + '/')) {
        throw new BoxdError(403, 'path_forbidden', `Access denied to protected system path: ${abs}`);
      }
    }
    // Also handle macOS /private/etc/...
    if (abs.startsWith('/private/')) {
      const stripped = abs.slice('/private'.length);
      for (const prefix of ALWAYS_DENIED_PREFIXES) {
        if (stripped === prefix || stripped.startsWith(prefix + '/')) {
          throw new BoxdError(403, 'path_forbidden', `Access denied to protected system path: ${abs}`);
        }
      }
    }
  }
  const tccMatch = isMacosTccProtectedPath(abs, opts);
  if (tccMatch) {
    throw new BoxdError(
      403,
      'path_forbidden',
      `Access denied to macOS TCC-protected path (${tccMatch}): accessing this path can trigger a blocking macOS permission dialog and freeze the Host. Set ROKBOT_ALLOW_MACOS_APP_DATA=1 only if Full Disk Access is granted.`,
    );
  }
  for (const blocked of blockedPaths) {
    if (isSubPathOrSame(abs, blocked)) {
      throw new BoxdError(403, 'path_forbidden', `Access denied to protected Host file: ${path.basename(blocked)}`);
    }
  }
  const base = path.basename(abs).toLowerCase();
  if (
    base === '.vault-key' ||
    base === 'vault.key' ||
    base === 'host.db' ||
    base === 'host.db-wal' ||
    base === 'host.db-shm' ||
    base === 'host.sqlite' ||
    base === 'host.sqlite-wal' ||
    base === 'host.sqlite-shm'
  ) {
    throw new BoxdError(403, 'path_forbidden', `Access denied to protected Host credential/database file: ${base}`);
  }
  const credSeg = abs
    .split(/[\\/]+/)
    .find((seg) => /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc)$/i.test(seg));
  if (credSeg) {
    throw new BoxdError(403, 'path_forbidden', `Access denied to protected credential path segment: ${credSeg}`);
  }
}

export function initializeHostPaths(cfg: HostLocalBoxConfig) {
  fs.mkdirSync(cfg.workspaceRoot, { recursive: true });
  fs.mkdirSync(cfg.agentHomeDir, { recursive: true });
  const workspaceRealRoot = resolveLongestExistingRealPath(cfg.workspaceRoot);
  const rawRoots = [
    cfg.agentHomeDir,
    ...cfg.allowedRoots,
  ];
  const dedup = new Set([workspaceRealRoot]);
  for (const r of rawRoots) {
    if (!r || !r.trim()) continue;
    dedup.add(resolveLongestExistingRealPath(path.resolve(r)));
  }
  const allowedRoots = [...dedup];

  const defaultBlocked = [
    path.join(cfg.hostDataDir, 'host.db'),
    path.join(cfg.hostDataDir, 'host.db-wal'),
    path.join(cfg.hostDataDir, 'host.db-shm'),
    path.join(cfg.hostDataDir, 'host.sqlite'),
    path.join(cfg.hostDataDir, 'host.sqlite-wal'),
    path.join(cfg.hostDataDir, 'host.sqlite-shm'),
    path.join(cfg.hostDataDir, '.vault-key'),
    path.join(cfg.hostDataDir, 'vault.key'),
  ];
  const blockedPaths = [
    ...new Set(
      [...defaultBlocked, ...cfg.blockedPaths].map((p) => resolveLongestExistingRealPath(path.resolve(p))),
    ),
  ];
  const isolatedParentGuards = (cfg.isolatedParentGuards ?? []).map((g) => ({
    parentRoot: resolveLongestExistingRealPath(path.resolve(g.parentRoot)),
    exceptSubtree: resolveLongestExistingRealPath(path.resolve(g.exceptSubtree)),
    ...(g.alsoAllowSubtree
      ? { alsoAllowSubtree: resolveLongestExistingRealPath(path.resolve(g.alsoAllowSubtree)) }
      : {}),
    ...(g.alsoAllowSubtrees?.length
      ? { alsoAllowSubtrees: g.alsoAllowSubtrees.map(resolveLongestExistingRealPath) }
      : {}),
  }));
  return { workspaceRealRoot, allowedRoots, blockedPaths, isolatedParentGuards };
}

type CheckPath = (candidate: string, original: string) => string;

export function resolveWorkspaceFile(
  cfg: HostLocalBoxConfig,
  root: string,
  checkPath: CheckPath,
  input: string,
  openedFd?: number,
): string {
  const name = input.replace(/\\/g, '/');
  let target: string;
  if (path.isAbsolute(name) && isSubPathOrSame(name, cfg.workspaceRoot)) {
    target = path.resolve(root, path.relative(cfg.workspaceRoot, name));
  } else if (name.startsWith('/workspace/')) {
    target = path.resolve(root, name.slice('/workspace/'.length));
  } else {
    target = path.resolve(root, name);
  }
  if (!isSubPathOrSame(target, root) || target === root || checkPath(target, input) !== target) {
    throw new BoxdError(403, 'path_forbidden', 'Expected a workspace file without symlinks');
  }
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink > 1)) {
    throw new BoxdError(403, 'path_forbidden', 'Expected a regular workspace file without links');
  }
  if (openedFd !== undefined) {
    // Revalidate the opened inode before reading or truncating, including
    // platforms where O_NOFOLLOW is unavailable.
    const opened = fs.fstatSync(openedFd);
    if (!st || opened.nlink !== 1 || opened.dev !== st.dev || opened.ino !== st.ino) {
      throw new BoxdError(403, 'path_forbidden', 'Workspace file changed while opening');
    }
  }
  return target;
}

type CheckPathAsync = (candidate: string, original: string) => Promise<string>;

export async function resolveWorkspaceFileAsync(
  cfg: HostLocalBoxConfig,
  root: string,
  checkPathAsync: CheckPathAsync,
  input: string,
  openedStat?: fs.Stats,
): Promise<string> {
  const name = input.replace(/\\/g, '/');
  let target: string;
  if (path.isAbsolute(name) && isSubPathOrSame(name, cfg.workspaceRoot)) {
    target = path.resolve(root, path.relative(cfg.workspaceRoot, name));
  } else if (name.startsWith('/workspace/')) {
    target = path.resolve(root, name.slice('/workspace/'.length));
  } else {
    target = path.resolve(root, name);
  }
  if (!isSubPathOrSame(target, root) || target === root || (await checkPathAsync(target, input)) !== target) {
    throw new BoxdError(403, 'path_forbidden', 'Expected a workspace file without symlinks');
  }
  let st: fs.Stats | null = null;
  try {
    st = await fs.promises.lstat(target);
  } catch (err) {
    if (!isMissingFsEntry(err)) throw err;
  }
  if (st && (!st.isFile() || st.nlink > 1)) {
    throw new BoxdError(403, 'path_forbidden', 'Expected a regular workspace file without links');
  }
  if (openedStat !== undefined) {
    if (!st || openedStat.nlink !== 1 || openedStat.dev !== st.dev || openedStat.ino !== st.ino) {
      throw new BoxdError(403, 'path_forbidden', 'Workspace file changed while opening');
    }
  }
  return target;
}

export function createWorkspaceParents(target: string, checkPath: CheckPath): (() => void) | undefined {
  const parent = path.dirname(target);
  const first = fs.mkdirSync(parent, { recursive: true });
  if (!first) return;
  return () => {
    for (let dir = parent; isSubPathOrSame(dir, first); dir = path.dirname(dir)) {
      if (checkPath(dir, dir) !== dir) throw new Error('Workspace directory changed');
      fs.rmdirSync(dir);
      if (dir === first) break;
    }
  };
}

export function resolveCandidatePath(
  cfg: HostLocalBoxConfig,
  allowedRoots: readonly string[],
  inputPath: string,
): string {
  if (!inputPath || typeof inputPath !== 'string' || inputPath.includes('\0')) {
    throw new BoxdError(400, 'bad_request', 'Invalid path');
  }
  const trimmed = inputPath.trim();
  if (!trimmed) {
    throw new BoxdError(400, 'bad_request', 'Empty path');
  }

  let candidate: string;
  const normPosix = trimmed.replace(/\\/g, '/');

  if (normPosix === '/workspace' || normPosix.startsWith('/workspace/')) {
    if (
      path.resolve(cfg.workspaceRoot) === '/workspace' ||
      (allowedRoots.some((r) => isSubPathOrSame(trimmed, r)) && fs.existsSync(trimmed))
    ) {
      candidate = path.resolve(trimmed);
    } else {
      const rel = normPosix === '/workspace' ? '' : normPosix.slice('/workspace/'.length);
      candidate = path.resolve(cfg.workspaceRoot, rel);
    }
  } else if (normPosix === '/home/box' || normPosix.startsWith('/home/box/')) {
    if (
      path.resolve(cfg.agentHomeDir) === '/home/box' ||
      (allowedRoots.some((r) => isSubPathOrSame(trimmed, r)) && fs.existsSync(trimmed))
    ) {
      candidate = path.resolve(trimmed);
    } else {
      const rel = normPosix === '/home/box' ? '' : normPosix.slice('/home/box/'.length);
      candidate = path.resolve(cfg.agentHomeDir, rel);
    }
  } else if (path.isAbsolute(trimmed)) {
    candidate = path.resolve(trimmed);
  } else {
    candidate = path.resolve(cfg.workspaceRoot, trimmed);
  }

  return candidate;
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function resolveCandidatePathAsync(
  cfg: HostLocalBoxConfig,
  allowedRoots: readonly string[],
  inputPath: string,
): Promise<string> {
  if (!inputPath || typeof inputPath !== 'string' || inputPath.includes('\0')) {
    throw new BoxdError(400, 'bad_request', 'Invalid path');
  }
  const trimmed = inputPath.trim();
  if (!trimmed) {
    throw new BoxdError(400, 'bad_request', 'Empty path');
  }

  let candidate: string;
  const normPosix = trimmed.replace(/\\/g, '/');

  if (normPosix === '/workspace' || normPosix.startsWith('/workspace/')) {
    if (
      path.resolve(cfg.workspaceRoot) === '/workspace' ||
      (allowedRoots.some((r) => isSubPathOrSame(trimmed, r)) && (await pathExistsAsync(trimmed)))
    ) {
      candidate = path.resolve(trimmed);
    } else {
      const rel = normPosix === '/workspace' ? '' : normPosix.slice('/workspace/'.length);
      candidate = path.resolve(cfg.workspaceRoot, rel);
    }
  } else if (normPosix === '/home/box' || normPosix.startsWith('/home/box/')) {
    if (
      path.resolve(cfg.agentHomeDir) === '/home/box' ||
      (allowedRoots.some((r) => isSubPathOrSame(trimmed, r)) && (await pathExistsAsync(trimmed)))
    ) {
      candidate = path.resolve(trimmed);
    } else {
      const rel = normPosix === '/home/box' ? '' : normPosix.slice('/home/box/'.length);
      candidate = path.resolve(cfg.agentHomeDir, rel);
    }
  } else if (path.isAbsolute(trimmed)) {
    candidate = path.resolve(trimmed);
  } else {
    candidate = path.resolve(cfg.workspaceRoot, trimmed);
  }

  return candidate;
}

function rootDenialReason(
  real: string,
  isolatedParentGuards: readonly HostIsolatedParentGuard[],
  allowedRoots: readonly string[],
): string | null {
  for (const guard of isolatedParentGuards) {
    if (
      isSubPathOrSame(real, guard.parentRoot) &&
      !isSubPathOrSame(real, guard.exceptSubtree) &&
      (!guard.alsoAllowSubtree || !isSubPathOrSame(real, guard.alsoAllowSubtree)) &&
      !guard.alsoAllowSubtrees?.some((p) => isSubPathOrSame(real, p))
    ) {
      return 'Path outside isolated bot workspace';
    }
  }
  return allowedRoots.some((root) => isSubPathOrSame(real, root)) ? null : 'Path outside allowed host roots';
}

export function assertWithinAllowedRoots(
  real: string,
  trimmed: string,
  isolatedParentGuards: readonly HostIsolatedParentGuard[],
  allowedRoots: readonly string[],
): void {
  const reason = rootDenialReason(real, isolatedParentGuards, allowedRoots);
  if (reason) throw new BoxdError(403, 'path_forbidden', `${reason}: ${trimmed}`);
}

/** Only a root restriction may be relaxed by a folder approval. */
export function probePathAccess(
  cfg: HostLocalBoxConfig,
  allowedRoots: readonly string[],
  blockedPaths: readonly string[],
  isolatedParentGuards: readonly HostIsolatedParentGuard[],
  inputPath: string,
): { allowed: boolean; promptable: boolean; folder: string; resolved: string } {
  let resolved = '';
  try {
    const candidate = resolveCandidatePath(cfg, allowedRoots, inputPath);
    // Deny protected paths before touching the filesystem so macOS TCC paths never block in lstat/realpath.
    assertNotProtectedHostPath(candidate, blockedPaths);
    resolved = resolveLongestExistingRealPath(candidate);
    assertNotProtectedHostPath(resolved, blockedPaths);
    if (cfg.fullFs || !rootDenialReason(resolved, isolatedParentGuards, allowedRoots)) {
      return { allowed: true, promptable: false, folder: '', resolved };
    }

    const isDirectory = fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory();
    const folder = isDirectory ? candidate : path.dirname(candidate);
    const realFolder = resolveLongestExistingRealPath(folder);
    const workspaceRealRoot = resolveLongestExistingRealPath(cfg.workspaceRoot);
    // Granting a strict ancestor of the bot's own workspace widens out of isolation to siblings.
    const isWorkspaceAncestor = isSubPathOrSame(workspaceRealRoot, realFolder) && realFolder !== workspaceRealRoot;
    // A file symlink pointing outside this folder would still be denied after a grant.
    // Return the canonical real folder so symlink retargeting cannot transfer consent.
    const promptable = path.dirname(realFolder) !== realFolder &&
      !isWorkspaceAncestor &&
      isSubPathOrSame(resolved, realFolder) &&
      (cfg.grantableRoots ?? []).some((root) => isSubPathOrSame(realFolder, resolveLongestExistingRealPath(root)));
    return { allowed: false, promptable, folder: realFolder, resolved };
  } catch {
    // Invalid input, protected paths and unresolved links must never trigger a prompt.
    return { allowed: false, promptable: false, folder: '', resolved };
  }
}
