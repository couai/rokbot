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

export async function removeIsolatedWorktree(
  workspaceRoot: string,
  worktreePath: string,
  branch?: string,
  force = false,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const repoRoot = await runGit(path.resolve(workspaceRoot), ['rev-parse', '--show-toplevel']);
    const args = ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath];
    await runGit(repoRoot, args, 20_000);
    if (branch) {
      await runGit(repoRoot, ['branch', force ? '-D' : '-d', branch], 10_000).catch(() => {});
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
