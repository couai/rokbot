import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface WorktreeInfo {
  worktreePath: string;
  branch: string;
  baseCommit: string;
  repoRoot: string;
}

export interface WorktreeDiffSummary {
  changedFiles: string[];
  diffStat: string;
}

export interface RebaseWorktreeOptions {
  /** Optional main workspace/repo root; absolute paths inside it (outside worktreeRoot) are rebased into worktreeRoot. */
  mainWorkspaceRoot?: string;
}

export class WorktreePathEscapeError extends Error {
  readonly code = 'worktree_path_escape';

  constructor(rawPath: string, worktreeRoot: string) {
    super(`Path escapes isolated worktree (${worktreeRoot}): ${rawPath}`);
    this.name = 'WorktreePathEscapeError';
  }
}

const WORKTREE_PATH_TOOLS = new Set([
  'box_read_file',
  'box_write_file',
  'box_edit_file',
  'box_mkdir',
  'send_file',
  'box_send_file',
]);

const WORKTREE_DEFAULT_PATH_TOOLS = new Set([
  'box_list_files',
  'box_glob',
  'box_grep',
]);

const WORKTREE_CWD_TOOLS = new Set([
  'box_exec',
  'await_shell',
]);

function isWithinRoot(candidate: string, root: string): boolean {
  const normCand = path.resolve(candidate);
  const normRoot = path.resolve(root);
  const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  if (process.platform === 'win32') {
    const c = normCand.toLowerCase();
    const r = normRoot.toLowerCase();
    return c === r || c.startsWith(rootPrefix.toLowerCase());
  }
  return normCand === normRoot || normCand.startsWith(rootPrefix);
}

function startsWithRawRootPrefix(normPosixPath: string, resolvedRoot: string): boolean {
  const rootPosix = resolvedRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') {
    const p = normPosixPath.toLowerCase();
    const r = rootPosix.toLowerCase();
    return p === r || p.startsWith(r + '/');
  }
  return normPosixPath === rootPosix || normPosixPath.startsWith(rootPosix + '/');
}

export function rebaseWorktreePath(
  rawPath: string,
  worktreeRoot: string,
  opts?: RebaseWorktreeOptions,
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return rawPath;

  const resolvedRoot = path.resolve(worktreeRoot);
  const normPosix = trimmed.replace(/\\/g, '/');

  if (normPosix === '/workspace' || normPosix.startsWith('/workspace/')) {
    const rel = normPosix === '/workspace' ? '' : normPosix.slice('/workspace/'.length).replace(/^\/+/, '');
    const candidate = rel ? path.resolve(resolvedRoot, rel) : resolvedRoot;
    if (!isWithinRoot(candidate, resolvedRoot)) {
      throw new WorktreePathEscapeError(rawPath, resolvedRoot);
    }
    return candidate;
  }

  if (path.isAbsolute(trimmed)) {
    const candidate = path.resolve(trimmed);
    if (isWithinRoot(candidate, resolvedRoot)) {
      return candidate;
    }
    if (startsWithRawRootPrefix(normPosix, resolvedRoot)) {
      throw new WorktreePathEscapeError(rawPath, resolvedRoot);
    }
    if (opts?.mainWorkspaceRoot) {
      const resolvedMain = path.resolve(opts.mainWorkspaceRoot);
      if (resolvedMain !== resolvedRoot && isWithinRoot(candidate, resolvedMain)) {
        const relFromMain = path.relative(resolvedMain, candidate);
        const firstSeg = relFromMain.split(/[\\/]/)[0];
        if (firstSeg !== '.rokbot-worktrees') {
          const rebased = relFromMain ? path.resolve(resolvedRoot, relFromMain) : resolvedRoot;
          if (!isWithinRoot(rebased, resolvedRoot)) {
            throw new WorktreePathEscapeError(rawPath, resolvedRoot);
          }
          return rebased;
        }
      }
    }
    return trimmed;
  }

  const candidate = path.resolve(resolvedRoot, trimmed);
  if (!isWithinRoot(candidate, resolvedRoot)) {
    throw new WorktreePathEscapeError(rawPath, resolvedRoot);
  }
  return candidate;
}

export function rebaseWorktreeToolArgs(
  toolName: string,
  args: Record<string, unknown>,
  worktreeRoot: string,
  opts?: RebaseWorktreeOptions,
): Record<string, unknown> {
  const resolvedRoot = path.resolve(worktreeRoot);

  if (WORKTREE_PATH_TOOLS.has(toolName)) {
    if (typeof args.path === 'string' && args.path.trim().length > 0) {
      return { ...args, path: rebaseWorktreePath(args.path, resolvedRoot, opts) };
    }
    return args;
  }

  if (WORKTREE_DEFAULT_PATH_TOOLS.has(toolName)) {
    if (typeof args.path === 'string' && args.path.trim().length > 0) {
      return { ...args, path: rebaseWorktreePath(args.path, resolvedRoot, opts) };
    }
    return { ...args, path: resolvedRoot };
  }

  if (toolName === 'box_read_files') {
    if (Array.isArray(args.paths)) {
      return {
        ...args,
        paths: args.paths.map((entry) =>
          typeof entry === 'string' && entry.trim().length > 0
            ? rebaseWorktreePath(entry, resolvedRoot, opts)
            : entry,
        ),
      };
    }
    return args;
  }

  if (toolName === 'box_apply_edits' || toolName === 'box_apply_patch') {
    if (Array.isArray(args.edits)) {
      return {
        ...args,
        edits: args.edits.map((entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
          const rec = entry as Record<string, unknown>;
          if (typeof rec.path === 'string' && rec.path.trim().length > 0) {
            return { ...rec, path: rebaseWorktreePath(rec.path, resolvedRoot, opts) };
          }
          return entry;
        }),
      };
    }
    return args;
  }

  if (WORKTREE_CWD_TOOLS.has(toolName)) {
    if (typeof args.cwd === 'string' && args.cwd.trim().length > 0) {
      return { ...args, cwd: rebaseWorktreePath(args.cwd, resolvedRoot, opts) };
    }
    return { ...args, cwd: resolvedRoot };
  }

  return args;
}

function sanitizeId(raw: string): string {
  return String(raw || 'sub')
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 48) || 'sub';
}

async function runGit(cwd: string, args: string[], timeoutMs = 15_000): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function createIsolatedWorktree(
  workspaceRoot: string,
  subagentId: string,
): Promise<WorktreeInfo> {
  const root = path.resolve(workspaceRoot);
  if (!fs.existsSync(root)) {
    throw new Error(`Workspace root does not exist: ${root}`);
  }
  const repoRoot = await runGit(root, ['rev-parse', '--show-toplevel']);
  const baseCommit = await runGit(repoRoot, ['rev-parse', 'HEAD']);
  const safeId = sanitizeId(subagentId);
  const worktreesDir = path.join(repoRoot, '.rokbot-worktrees');
  fs.mkdirSync(worktreesDir, { recursive: true });

  const worktreePath = path.join(worktreesDir, safeId);
  const branch = `rokbot/sub-${safeId}`;
  if (fs.existsSync(worktreePath)) {
    return { worktreePath, branch, baseCommit, repoRoot };
  }

  await runGit(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, baseCommit], 30_000);
  return { worktreePath, branch, baseCommit, repoRoot };
}

export async function summarizeWorktreeDiff(
  worktreePath: string,
  baseCommit: string,
): Promise<WorktreeDiffSummary> {
  try {
    const statusOut = await runGit(worktreePath, ['status', '--short']);
    const trackedDiffFiles = baseCommit
      ? await runGit(worktreePath, ['diff', '--name-only', baseCommit])
      : '';
    const changedSet = new Set<string>();
    for (const line of statusOut.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      changedSet.add(trimmed.slice(3).trim() || trimmed);
    }
    for (const line of trackedDiffFiles.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) changedSet.add(trimmed);
    }
    const diffStat = baseCommit
      ? await runGit(worktreePath, ['diff', '--stat', baseCommit])
      : await runGit(worktreePath, ['diff', '--stat']);
    return {
      changedFiles: [...changedSet].sort(),
      diffStat,
    };
  } catch {
    return { changedFiles: [], diffStat: '' };
  }
}

async function resolveMainRepoRoot(workspaceRoot: string | undefined, worktreePath: string): Promise<string> {
  const resolvedWt = path.resolve(worktreePath);
  if (fs.existsSync(resolvedWt)) {
    try {
      const commonDir = await runGit(resolvedWt, ['rev-parse', '--git-common-dir']);
      if (commonDir) {
        const absCommon = path.isAbsolute(commonDir) ? commonDir : path.resolve(resolvedWt, commonDir);
        return path.dirname(absCommon);
      }
    } catch {
      // Fall through to path-based / workspaceRoot resolution.
    }
  }
  if (path.basename(path.dirname(resolvedWt)) === '.rokbot-worktrees') {
    const candidate = path.dirname(path.dirname(resolvedWt));
    if (fs.existsSync(candidate)) {
      try {
        return await runGit(candidate, ['rev-parse', '--show-toplevel']);
      } catch {
        return candidate;
      }
    }
  }
  if (workspaceRoot) {
    const resolvedWs = path.resolve(workspaceRoot);
    if (resolvedWs !== resolvedWt && fs.existsSync(resolvedWs)) {
      return await runGit(resolvedWs, ['rev-parse', '--show-toplevel']);
    }
  }
  throw new Error(`Unable to resolve git repository root for worktree: ${worktreePath}`);
}

export async function removeIsolatedWorktree(
  workspaceRoot: string,
  worktreePath: string,
  branch?: string,
  force = false,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const resolvedWt = path.resolve(worktreePath);
    const repoRoot = await resolveMainRepoRoot(workspaceRoot, resolvedWt);
    if (path.resolve(repoRoot) === resolvedWt) {
      return { ok: false, error: 'Refusing to remove main repository root as worktree' };
    }
    if (fs.existsSync(resolvedWt)) {
      const args = ['worktree', 'remove', ...(force ? ['--force'] : []), resolvedWt];
      try {
        await runGit(repoRoot, args, 20_000);
      } catch (err) {
        if (!force) throw err;
        await fs.promises.rm(resolvedWt, { recursive: true, force: true });
        await runGit(repoRoot, ['worktree', 'prune'], 15_000).catch(() => {});
      }
    } else {
      await runGit(repoRoot, ['worktree', 'prune'], 15_000).catch(() => {});
    }
    if (branch) {
      await runGit(repoRoot, ['branch', force ? '-D' : '-d', branch], 10_000).catch(() => {});
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
