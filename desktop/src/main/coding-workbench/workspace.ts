import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildCliProbeEnv } from '../codex-bridge.js';
import type { WorkbenchDiffFile, WorkbenchDiffSummary } from './types.js';

const execFileAsync = promisify(execFile);

function enrichedGitEnv(): NodeJS.ProcessEnv {
  return buildCliProbeEnv('/opt/homebrew/bin/git', process.env);
}

async function hasGitHead(cwd: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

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

export async function listGitBranches(repoPath: string): Promise<{ current?: string; branches: string[] }> {
  const { isGitRepo, branch: current } = await detectGitRepo(repoPath);
  if (!isGitRepo) return { branches: [] };
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', 'refs/heads'],
      { cwd: repoPath, timeout: 6000 },
    );
    const branches = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return { current, branches };
  } catch {
    return { current, branches: current ? [current] : [] };
  }
}

export function validateGitBranchName(raw: string): string {
  if (typeof raw !== 'string') {
    throw new Error('Invalid git branch name');
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error('Invalid git branch name: control characters are not allowed');
  }
  const name = raw.trim();
  if (!name) {
    throw new Error('Invalid git branch name: empty');
  }
  if (name.startsWith('-')) {
    throw new Error('Invalid git branch name: cannot start with "-"');
  }
  if (/\s/.test(name)) {
    throw new Error('Invalid git branch name: whitespace is not allowed');
  }
  if (
    name === '@' ||
    name.includes('..') ||
    name.includes('@{') ||
    name.includes('//') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.startsWith('.') ||
    name.endsWith('.') ||
    /[~^:?*[\\]/.test(name)
  ) {
    throw new Error('Invalid git branch name');
  }
  for (const seg of name.split('/')) {
    if (!seg || seg.startsWith('.') || seg.endsWith('.lock')) {
      throw new Error('Invalid git branch name');
    }
  }
  return name;
}

export async function createGitWorktree(
  repoPath: string,
  shortId: string,
  customBranch?: string,
  options?: { baseBranch?: string; worktreesBaseDir?: string },
): Promise<{ worktreePath: string; branch: string }> {
  const safeId = shortId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'task';
  const branch =
    customBranch !== undefined && customBranch !== ''
      ? validateGitBranchName(customBranch)
      : `rokbot/${safeId}`;
  const baseBranch =
    options?.baseBranch !== undefined && options.baseBranch !== ''
      ? validateGitBranchName(options.baseBranch)
      : undefined;
  const repoSlug = path.basename(repoPath).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24) || 'repo';
  const worktreeRoot = options?.worktreesBaseDir
    ? path.resolve(options.worktreesBaseDir)
    : path.join(repoPath, '.rokbot-worktrees');
  const worktreePath = options?.worktreesBaseDir
    ? path.join(worktreeRoot, `${repoSlug}-${safeId}`)
    : path.join(worktreeRoot, safeId);
  await fs.mkdir(worktreeRoot, { recursive: true });
  const args = ['worktree', 'add', '-b', branch, worktreePath];
  if (baseBranch) {
    args.push(baseBranch);
  }
  await execFileAsync('git', args, {
    cwd: repoPath,
    timeout: 15_000,
  });
  return { worktreePath, branch };
}

export async function removeGitWorktree(
  repoPath: string,
  worktreePath: string,
  options?: { branch?: string; deleteBranch?: boolean },
): Promise<void> {
  if (!worktreePath?.trim()) return;
  const branchToDelete =
    options?.deleteBranch && options.branch !== undefined && options.branch !== ''
      ? validateGitBranchName(options.branch)
      : undefined;
  try {
    await execFileAsync('git', ['worktree', 'remove', '--force', '--', worktreePath], {
      cwd: repoPath,
      timeout: 15_000,
    });
  } catch {
    // Fallback removal if directory was already deleted or detached
    await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
  }
  await execFileAsync('git', ['worktree', 'prune'], { cwd: repoPath, timeout: 8000 }).catch(() => {});
  if (branchToDelete) {
    await execFileAsync('git', ['branch', '-D', '--', branchToDelete], { cwd: repoPath, timeout: 8000 }).catch(() => {});
  }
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

function parsePorcelainLine(rawLine: string): { code: string; relPath: string } | null {
  if (!rawLine || rawLine.length < 4) return null;
  const x = rawLine[0] ?? ' ';
  const y = rawLine[1] ?? ' ';
  let rest = rawLine.slice(3).trim();
  if (!rest) return null;
  // Unquote git C-quoted paths if needed
  if (rest.startsWith('"') && rest.endsWith('"')) {
    rest = rest.slice(1, -1);
  }
  const arrowIdx = rest.indexOf(' -> ');
  if (arrowIdx >= 0 && (x === 'R' || y === 'R' || x === 'C' || y === 'C')) {
    rest = rest.slice(arrowIdx + 4).trim();
  }
  const code = x === '?' && y === '?' ? '?' : (x !== ' ' ? x : y).trim() || 'M';
  return { code, relPath: rest };
}

export async function getGitDiff(cwd: string): Promise<WorkbenchDiffFile[]> {
  try {
    const headExists = await hasGitHead(cwd);
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain', '-uall'], {
      cwd,
      timeout: 8000,
    });
    const files: WorkbenchDiffFile[] = [];
    for (const rawLine of statusOut.split(/\r?\n/)) {
      const parsed = parsePorcelainLine(rawLine);
      if (!parsed) continue;
      const { code, relPath } = parsed;
      let patch = '';
      if (code === '?') {
        try {
          const full = await fs.readFile(path.join(cwd, relPath), 'utf8');
          const lines = full.slice(0, 24_000).split(/\r?\n/);
          patch = `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`;
        } catch {
          patch = '(binary or unreadable new file)';
        }
      } else if (headExists) {
        try {
          const { stdout: dOut } = await execFileAsync('git', ['diff', 'HEAD', '--', relPath], {
            cwd,
            timeout: 8000,
            maxBuffer: 8 * 1024 * 1024,
          });
          patch = dOut.slice(0, 64_000);
        } catch {
          patch = '';
        }
      } else {
        // Unborn branch: combine staged + unstaged diffs
        const parts: string[] = [];
        try {
          const staged = await execFileAsync('git', ['diff', '--cached', '--', relPath], { cwd, timeout: 8000 });
          if (staged.stdout.trim()) parts.push(staged.stdout);
        } catch {
          // ignore
        }
        try {
          const unstaged = await execFileAsync('git', ['diff', '--', relPath], { cwd, timeout: 8000 });
          if (unstaged.stdout.trim()) parts.push(unstaged.stdout);
        } catch {
          // ignore
        }
        patch = parts.join('\n').slice(0, 64_000);
      }
      const { additions, deletions } = countDiffLines(patch);
      files.push({
        path: relPath,
        status: code,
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

export async function getGitDiffSummary(cwd: string): Promise<WorkbenchDiffSummary> {
  const { isGitRepo, branch } = await detectGitRepo(cwd);
  if (!isGitRepo) return { ahead: 0, behind: 0, files: [] };
  let ahead = 0;
  let behind = 0;
  try {
    const { stdout } = await execFileAsync('git', ['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], {
      cwd,
      timeout: 5000,
    });
    const parts = stdout.trim().split(/\s+/);
    behind = Number.parseInt(parts[0] ?? '0', 10) || 0;
    ahead = Number.parseInt(parts[1] ?? '0', 10) || 0;
  } catch {
    // No upstream configured
  }
  const files = await getGitDiff(cwd);
  return { branch, ahead, behind, files };
}

export async function createGitCheckpoint(
  cwd: string,
  threadId: string,
  checkpointId: string,
): Promise<{ treeHash: string; headCommit?: string } | null> {
  const { isGitRepo } = await detectGitRepo(cwd);
  if (!isGitRepo) return null;

  let headCommit: string | undefined;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd, timeout: 5000 });
    headCommit = stdout.trim() || undefined;
  } catch {
    headCommit = undefined;
  }

  const tmpIndex = path.join(os.tmpdir(), `rokbot-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    // Seed temp index from real index if it exists so we never alter the user's staging area
    try {
      const { stdout: idxPathOut } = await execFileAsync('git', ['rev-parse', '--git-path', 'index'], { cwd, timeout: 4000 });
      const rawIdx = idxPathOut.trim();
      const absIdx = path.isAbsolute(rawIdx) ? rawIdx : path.resolve(cwd, rawIdx);
      await fs.copyFile(absIdx, tmpIndex);
    } catch {
      // No index yet (fresh repo)
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    await execFileAsync('git', ['add', '-A'], { cwd, env, timeout: 15_000 });
    const { stdout: treeOut } = await execFileAsync('git', ['write-tree'], { cwd, env, timeout: 10_000 });
    const treeHash = treeOut.trim();
    if (!treeHash) return null;

    // Pin the tree via a ref so git gc preserves the checkpoint
    const safeThread = threadId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 't';
    const safeCp = checkpointId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'cp';
    const commitArgs = ['commit-tree', treeHash, '-m', `rokbot checkpoint ${safeThread}/${safeCp}`];
    if (headCommit) commitArgs.push('-p', headCommit);
    const { stdout: commitOut } = await execFileAsync('git', commitArgs, { cwd, timeout: 8000 }).catch(() => ({ stdout: '' }));
    if (commitOut.trim()) {
      await execFileAsync('git', ['update-ref', `refs/rokbot-checkpoints/${safeThread}/${safeCp}`, commitOut.trim()], {
        cwd,
        timeout: 5000,
      }).catch(() => {});
    }
    return { treeHash, headCommit };
  } catch {
    return null;
  } finally {
    await fs.rm(tmpIndex, { force: true }).catch(() => {});
  }
}

export async function revertToGitCheckpoint(cwd: string, treeHash: string): Promise<void> {
  const cleanHash = treeHash.trim();
  if (!/^[0-9a-f]{7,64}$/i.test(cleanHash)) {
    throw new Error('Invalid checkpoint tree hash');
  }
  await execFileAsync('git', ['cat-file', '-e', `${cleanHash}^{tree}`], { cwd, timeout: 5000 });

  // Identify files present in the checkpoint tree
  const { stdout: treeFilesOut } = await execFileAsync('git', ['ls-tree', '-r', '--name-only', '-z', cleanHash], {
    cwd,
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const keepSet = new Set(treeFilesOut.split('\0').filter(Boolean));

  // Capture current non-ignored untracked files BEFORE resetting
  const { stdout: untrackedOut } = await execFileAsync(
    'git',
    ['ls-files', '--others', '--exclude-standard', '-z'],
    { cwd, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const currentUntracked = untrackedOut.split('\0').filter(Boolean);

  // Also capture currently tracked files so files added after checkpoint are deleted properly
  const { stdout: trackedOut } = await execFileAsync('git', ['ls-files', '-z'], {
    cwd,
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const currentTracked = trackedOut.split('\0').filter(Boolean);

  // Restore files from checkpoint tree into working tree
  await execFileAsync('git', ['read-tree', '--reset', '-u', cleanHash], { cwd, timeout: 15_000 });

  // Remove non-ignored untracked files that were NOT in the checkpoint (preserves .gitignore'd files!)
  for (const rel of currentUntracked) {
    if (!keepSet.has(rel)) {
      const abs = path.resolve(cwd, rel);
      if (abs.startsWith(path.resolve(cwd) + path.sep)) {
        await fs.rm(abs, { force: true }).catch(() => {});
      }
    }
  }
  // Remove any previously tracked files not in checkpoint (already handled by read-tree -u, safeguard)
  for (const rel of currentTracked) {
    if (!keepSet.has(rel)) {
      const abs = path.resolve(cwd, rel);
      if (abs.startsWith(path.resolve(cwd) + path.sep)) {
        await fs.rm(abs, { force: true }).catch(() => {});
      }
    }
  }

  // Re-align staging index with HEAD so diffs appear cleanly as unstaged modifications relative to HEAD
  if (await hasGitHead(cwd)) {
    await execFileAsync('git', ['reset', '--mixed', 'HEAD'], { cwd, timeout: 10_000 }).catch(() => {});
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
  if (await hasGitHead(cwd)) {
    await execFileAsync('git', ['checkout', 'HEAD', '--', safeRel], { cwd, timeout: 8000 });
  } else {
    await execFileAsync('git', ['checkout', '--', safeRel], { cwd, timeout: 8000 });
  }
}

export async function commitGitChanges(cwd: string, message: string): Promise<{ commit: string }> {
  const msg = message.trim();
  if (!msg) throw new Error('Commit message is required');
  await execFileAsync('git', ['add', '-A'], { cwd, timeout: 10_000 });
  await execFileAsync('git', ['commit', '-m', msg], { cwd, timeout: 15_000 });
  const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd, timeout: 5000 });
  return { commit: stdout.trim() };
}

export async function pushGitBranch(cwd: string, setUpstream = true): Promise<{ branch: string; output: string }> {
  const { branch } = await detectGitRepo(cwd);
  if (!branch || branch === 'HEAD') {
    throw new Error('Cannot push from a detached HEAD');
  }
  const args = setUpstream ? ['push', '-u', 'origin', '--', branch] : ['push'];
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    env: enrichedGitEnv(),
    timeout: 60_000,
  });
  return { branch, output: [stdout, stderr].filter(Boolean).join('\n').trim() };
}

export async function createGitPullRequest(
  cwd: string,
  input: { title: string; body?: string; base?: string; draft?: boolean },
): Promise<{ url?: string; output: string }> {
  const title = input.title.trim();
  if (!title) throw new Error('PR title is required');
  const base =
    input.base !== undefined && input.base !== ''
      ? validateGitBranchName(input.base)
      : undefined;
  // Ensure branch is pushed first
  try {
    await execFileAsync('git', ['rev-parse', '--abbrev-ref', '@{upstream}'], { cwd, timeout: 4000 });
  } catch {
    await pushGitBranch(cwd, true);
  }
  const args = ['pr', 'create', '--title', title, '--body', input.body?.trim() ?? ''];
  if (base) args.push('--base', base);
  if (input.draft) args.push('--draft');
  const { stdout, stderr } = await execFileAsync('gh', args, {
    cwd,
    env: enrichedGitEnv(),
    timeout: 60_000,
  });
  const output = [stdout, stderr].filter(Boolean).join('\n').trim();
  const urlMatch = /https:\/\/\S+\/pull\/\d+/.exec(output);
  return { url: urlMatch?.[0], output };
}

export async function openPathInApp(
  targetPath: string,
  target: 'cursor' | 'vscode' | 'finder' | 'terminal',
  options?: {
    platform?: NodeJS.Platform;
    spawnFn?: typeof spawn;
    execFileFn?: (file: string, args: string[], opts: { timeout?: number }) => Promise<unknown>;
  },
): Promise<void> {
  if (typeof targetPath !== 'string' || !targetPath.trim() || /[\x00-\x1f\x7f]/.test(targetPath)) {
    throw new Error('Invalid target path');
  }
  const platform = options?.platform ?? process.platform;
  if (platform === 'win32' && targetPath.includes('"')) {
    throw new Error('Invalid target path');
  }
  const spawnFn = options?.spawnFn ?? spawn;
  const execFileFn = options?.execFileFn ?? ((file, args, opts) => execFileAsync(file, args, opts));
  const resolved = platform === 'win32' ? path.win32.resolve(targetPath) : path.resolve(targetPath);
  if (platform === 'darwin') {
    if (target === 'cursor') {
      await execFileFn('open', ['-a', 'Cursor', resolved], { timeout: 5000 });
      return;
    }
    if (target === 'vscode') {
      await execFileFn('open', ['-a', 'Visual Studio Code', resolved], { timeout: 5000 });
      return;
    }
    if (target === 'terminal') {
      await execFileFn('open', ['-a', 'Terminal', resolved], { timeout: 5000 });
      return;
    }
    await execFileFn('open', [resolved], { timeout: 5000 });
    return;
  }
  if (platform === 'win32') {
    if (target === 'cursor') {
      spawnFn('cursor', [resolved], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (target === 'vscode') {
      spawnFn('code', [resolved], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (target === 'terminal') {
      spawnFn('cmd.exe', ['/K'], { cwd: resolved, detached: true, stdio: 'ignore' }).unref();
    } else {
      spawnFn('explorer.exe', [resolved], { detached: true, stdio: 'ignore' }).unref();
    }
    return;
  }
  // Linux
  const cmd = target === 'cursor' ? 'cursor' : target === 'vscode' ? 'code' : target === 'terminal' ? 'x-terminal-emulator' : 'xdg-open';
  spawnFn(cmd, [resolved], { detached: true, stdio: 'ignore' }).unref();
}

export async function browseLocalDirectory(dirPath?: string): Promise<{
  path: string;
  current: string;
  parent: string | null;
  entries: Array<{ name: string; path: string; isGitRepo: boolean }>;
}> {
  const current = path.resolve(dirPath?.trim() || os.homedir());
  const st = await fs.stat(current);
  if (!st.isDirectory()) throw new Error('Path is not a directory');
  const rawEntries = await fs.readdir(current, { withFileTypes: true });
  const dirs = rawEntries
    .filter((e) => e.isDirectory() && e.name !== '.git' && !e.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 120);

  const entries = await Promise.all(
    dirs.map(async (e) => {
      const full = path.join(current, e.name);
      let isGitRepo = false;
      try {
        await fs.access(path.join(full, '.git'));
        isGitRepo = true;
      } catch {
        isGitRepo = false;
      }
      return { name: e.name, path: full, isGitRepo };
    }),
  );
  const parentDir = path.dirname(current);
  return {
    path: current,
    current,
    parent: parentDir && parentDir !== current ? parentDir : null,
    entries,
  };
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
    const child = spawn(shell, args, { cwd, env: enrichedGitEnv(), windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      if (stdout.length < 32_000) stdout += c;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c: string) => {
      if (stderr.length < 16_000) stderr += c;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: `${stderr}\n${err.message}`.trim(), exitCode: 1 });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ stdout: stdout.slice(0, 32_000), stderr: stderr.slice(0, 16_000), exitCode: code ?? 0 });
    });
  });
}
