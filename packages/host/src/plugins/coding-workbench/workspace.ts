import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorkbenchBrowseEntry, WorkbenchBrowseResult, WorkbenchDiffFile } from './types.js';

const execFileAsync = promisify(execFile);

export async function detectGitRepo(dirPath: string): Promise<{ isGitRepo: boolean; branch?: string }> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: dirPath,
      timeout: 5000,
    });
    if (stdout.trim() !== 'true') return { isGitRepo: false };
    let branch: string | undefined;
    try {
      const br = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: dirPath,
        timeout: 5000,
      });
      branch = br.stdout.trim() || undefined;
    } catch {
      branch = undefined;
    }
    return { isGitRepo: true, branch };
  } catch {
    return { isGitRepo: false };
  }
}

export async function browseDirectory(dirPath?: string): Promise<WorkbenchBrowseResult> {
  const raw = dirPath?.trim() ? dirPath.trim() : os.homedir();
  const resolved = path.resolve(raw);
  const st = await fs.stat(resolved);
  if (!st.isDirectory()) {
    throw new Error('Path is not a directory');
  }
  const parent = path.dirname(resolved);
  const dirents = await fs.readdir(resolved, { withFileTypes: true });
  const subdirs = dirents
    .filter((d) => d.name !== '.git' && d.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  const entries: WorkbenchBrowseEntry[] = [];
  for (const d of subdirs.slice(0, 200)) {
    const full = path.join(resolved, d.name);
    let isGitRepo = false;
    try {
      await fs.access(path.join(full, '.git'));
      isGitRepo = true;
    } catch {
      isGitRepo = false;
    }
    entries.push({
      name: d.name,
      path: full,
      isGitRepo,
    });
  }
  return {
    path: resolved,
    parent,
    entries,
  };
}

export async function removeGitWorktree(
  repoPath: string,
  worktreePath: string,
  branch?: string,
): Promise<void> {
  const resolvedRepo = path.resolve(repoPath);
  const resolvedWt = path.resolve(worktreePath);
  if (resolvedWt === resolvedRepo) return;
  try {
    await execFileAsync('git', ['worktree', 'remove', '--force', resolvedWt], {
      cwd: resolvedRepo,
      timeout: 15_000,
    });
  } catch {
    await fs.rm(resolvedWt, { recursive: true, force: true }).catch(() => {});
    await execFileAsync('git', ['worktree', 'prune'], {
      cwd: resolvedRepo,
      timeout: 8_000,
    }).catch(() => {});
  }
  if (branch && branch.startsWith('rokbot/')) {
    await execFileAsync('git', ['branch', '-D', branch], {
      cwd: resolvedRepo,
      timeout: 8_000,
    }).catch(() => {});
  }
}

export async function createGitWorktree(
  repoPath: string,
  shortId: string,
  customBranch?: string,
): Promise<{ worktreePath: string; branch: string }> {
  const safeId = shortId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'task';
  const branch = customBranch?.trim() || `rokbot/${safeId}`;
  const worktreeRoot = path.join(repoPath, '.rokbot-worktrees');
  const worktreePath = path.join(worktreeRoot, safeId);
  await fs.mkdir(worktreeRoot, { recursive: true });
  await execFileAsync('git', ['worktree', 'add', '-b', branch, worktreePath], {
    cwd: repoPath,
    timeout: 15_000,
  });
  return { worktreePath, branch };
}

function countDiffLines(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
  }
  return { additions, deletions };
}

export async function getGitDiff(cwd: string): Promise<WorkbenchDiffFile[]> {
  try {
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd,
      timeout: 8000,
    });
    const files: WorkbenchDiffFile[] = [];
    for (const rawLine of statusOut.split(/\r?\n/)) {
      if (!rawLine || rawLine.length < 4) continue;
      const statusCode = rawLine.slice(0, 2).trim() || 'M';
      const relPath = rawLine.slice(3).trim();
      if (!relPath) continue;
      let patch = '';
      if (statusCode === '?') {
        try {
          const full = await fs.readFile(path.join(cwd, relPath), 'utf8');
          const lines = full.slice(0, 16_000).split(/\r?\n/);
          patch = lines.map((l) => `+${l}`).join('\n');
        } catch {
          patch = '(binary or unreadable new file)';
        }
      } else {
        try {
          const { stdout: dOut } = await execFileAsync('git', ['diff', '--', relPath], {
            cwd,
            timeout: 8000,
          });
          patch = dOut.slice(0, 40_000);
        } catch {
          patch = '';
        }
      }
      const { additions, deletions } = countDiffLines(patch);
      files.push({
        path: relPath,
        status: statusCode.startsWith('?') ? '?' : statusCode[0] || 'M',
        additions,
        deletions,
        patch,
      });
    }
    return files;
  } catch {
    return [];
  }
}

export async function discardGitFile(cwd: string, relPath: string): Promise<void> {
  const safeRel = relPath.trim();
  if (!safeRel || path.isAbsolute(safeRel) || safeRel.includes('..')) {
    throw new Error('Invalid file path');
  }
  const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--', safeRel], {
    cwd,
    timeout: 5000,
  });
  if (stdout.trim().startsWith('??')) {
    await fs.rm(path.join(cwd, safeRel), { force: true, recursive: true });
    return;
  }
  await execFileAsync('git', ['checkout', '--', safeRel], { cwd, timeout: 8000 });
}

export async function commitGitChanges(cwd: string, message: string): Promise<{ commit: string }> {
  const msg = message.trim();
  if (!msg) throw new Error('Commit message is required');
  await execFileAsync('git', ['add', '-A'], { cwd, timeout: 10_000 });
  await execFileAsync('git', ['commit', '-m', msg], { cwd, timeout: 15_000 });
  const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd, timeout: 5000 });
  return { commit: stdout.trim() };
}

export async function runOneShotCommand(
  cwd: string,
  command: string,
  timeoutMs = 30_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const trimmed = command.trim();
  if (!trimmed) throw new Error('Command is required');
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', trimmed] : ['-lc', trimmed];
    const useDetached = process.platform !== 'win32';
    const child = spawn(shell, args, { cwd, windowsHide: true, detached: useDetached });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const killGroup = (sig: 'SIGTERM' | 'SIGKILL') => {
      if (useDetached && child.pid) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fallback to direct child signal if process group already exited.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };

    const clearTimers = () => {
      clearTimeout(timer);
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => {
        killGroup('SIGKILL');
      }, 500);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      if (stdout.length < 32_000) stdout += c;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c: string) => {
      if (stderr.length < 16_000) stderr += c;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve({ stdout, stderr: `${stderr}\n${err.message}`.trim(), exitCode: 1 });
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimers();
      const exitCode = code ?? (timedOut || signal ? 124 : 0);
      resolve({ stdout: stdout.slice(0, 32_000), stderr: stderr.slice(0, 16_000), exitCode });
    });
  });
}
