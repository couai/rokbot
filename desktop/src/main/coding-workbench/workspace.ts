import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildCliProbeEnv } from '../codex-bridge.js';
import { isSensitiveCanonical, realpathNearestSync, sanitizeChildEnv, SensitivePathError } from '../local-exec.js';
import type { WorkbenchDiffFile, WorkbenchDiffSummary } from './types.js';

const execFileAsync = promisify(execFile);

function enrichedGitEnv(): NodeJS.ProcessEnv {
  return buildCliProbeEnv('/opt/homebrew/bin/git', sanitizeChildEnv());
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

export function unescapeGitCQuotedPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) {
    return raw;
  }
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== '\\') {
      const encoded = Buffer.from(ch, 'utf8');
      for (const b of encoded) bytes.push(b);
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      break;
    }
    if (/[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    i += 1;
    switch (next) {
      case 'a':
        bytes.push(0x07);
        break;
      case 'b':
        bytes.push(0x08);
        break;
      case 't':
        bytes.push(0x09);
        break;
      case 'n':
        bytes.push(0x0a);
        break;
      case 'v':
        bytes.push(0x0b);
        break;
      case 'f':
        bytes.push(0x0c);
        break;
      case 'r':
        bytes.push(0x0d);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case '\\':
        bytes.push(0x5c);
        break;
      default: {
        const encoded = Buffer.from(next, 'utf8');
        for (const b of encoded) bytes.push(b);
        break;
      }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function splitPorcelainRenameTarget(rest: string): string {
  // In non-NUL porcelain output, renames/copies are `ORIG -> NEW`, where either side may be C-quoted.
  if (rest.startsWith('"')) {
    let i = 1;
    while (i < rest.length) {
      const ch = rest[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        const afterQuote = rest.slice(i + 1);
        if (afterQuote.startsWith(' -> ')) {
          return afterQuote.slice(4);
        }
        break;
      }
      i += 1;
    }
  }
  const arrowIdx = rest.indexOf(' -> ');
  return arrowIdx >= 0 ? rest.slice(arrowIdx + 4) : rest;
}

export function parsePorcelainLine(rawLine: string): { code: string; relPath: string } | null {
  if (!rawLine || rawLine.length < 4) return null;
  const x = rawLine[0] ?? ' ';
  const y = rawLine[1] ?? ' ';
  let rest = rawLine.slice(3);
  if (!rest) return null;
  if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
    rest = splitPorcelainRenameTarget(rest);
  }
  const relPath = unescapeGitCQuotedPath(rest);
  if (!relPath) return null;
  const code = x === '?' && y === '?' ? '?' : (x !== ' ' ? x : y).trim() || 'M';
  return { code, relPath };
}

export function parsePorcelainZOutput(statusOut: string): Array<{ code: string; relPath: string }> {
  const results: Array<{ code: string; relPath: string }> = [];
  const records = statusOut.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec || rec.length < 4) continue;
    const x = rec[0] ?? ' ';
    const y = rec[1] ?? ' ';
    const relPath = rec.slice(3);
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      // In -z mode, rename/copy emits `XY PATH\0ORIG_PATH\0`; skip ORIG_PATH.
      i += 1;
    }
    if (!relPath) continue;
    const code = x === '?' && y === '?' ? '?' : (x !== ' ' ? x : y).trim() || 'M';
    results.push({ code, relPath });
  }
  return results;
}

const MAX_UNTRACKED_DIFF_BYTES = 24 * 1024;

async function readUntrackedDiffPreview(filePath: string, maxBytes = MAX_UNTRACKED_DIFF_BYTES): Promise<string | null> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    let totalRead = 0;
    while (totalRead < maxBytes) {
      const { bytesRead } = await handle.read(buf, totalRead, maxBytes - totalRead, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    const slice = buf.subarray(0, totalRead);
    if (slice.includes(0)) {
      return null;
    }
    return slice.toString('utf8');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function getGitDiff(cwd: string): Promise<WorkbenchDiffFile[]> {
  try {
    const headExists = await hasGitHead(cwd);
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain', '-z', '-uall'], {
      cwd,
      timeout: 8000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const files: WorkbenchDiffFile[] = [];
    for (const parsed of parsePorcelainZOutput(statusOut)) {
      const { code, relPath } = parsed;
      let patch = '';
      if (code === '?') {
        try {
          const preview = await readUntrackedDiffPreview(path.join(cwd, relPath));
          if (preview === null) {
            patch = '(binary or unreadable new file)';
          } else {
            const lines = preview.slice(0, 24_000).split(/\r?\n/);
            patch = `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`;
          }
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

async function resolveWithRealpath(targetPath: string): Promise<string> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    const parent = path.dirname(targetPath);
    if (parent === targetPath) return targetPath;
    const realParent = await resolveWithRealpath(parent);
    return path.join(realParent, path.basename(targetPath));
  }
}

export async function discardGitFile(cwd: string, relPath: string): Promise<void> {
  const safeRel = relPath.trim();
  if (!safeRel || safeRel.includes('\0') || path.isAbsolute(safeRel) || path.win32.isAbsolute(safeRel)) {
    throw new Error('Invalid file path');
  }
  const rawSegments = safeRel.split(/[\\/]+/).filter(Boolean);
  if (rawSegments.length === 0 || rawSegments.some((seg) => seg === '..') || rawSegments[0]!.toLowerCase() === '.git') {
    throw new Error('Invalid file path');
  }
  const realCwd = await fs.realpath(cwd);
  const candidateAbs = path.resolve(realCwd, safeRel);
  const relFromRealCwd = path.relative(realCwd, candidateAbs);
  if (!relFromRealCwd || relFromRealCwd === '.' || relFromRealCwd.startsWith('..') || path.isAbsolute(relFromRealCwd)) {
    throw new Error('Invalid file path');
  }
  const realTarget = await resolveWithRealpath(candidateAbs);
  const relRealTarget = path.relative(realCwd, realTarget);
  if (!relRealTarget || relRealTarget === '.' || relRealTarget.startsWith('..') || path.isAbsolute(relRealTarget)) {
    throw new Error('Invalid file path');
  }
  const realSegments = relRealTarget.split(path.sep).filter(Boolean);
  if (realSegments.length === 0 || realSegments[0]!.toLowerCase() === '.git') {
    throw new Error('Invalid file path');
  }
  const gitRel = relFromRealCwd.split(path.sep).join('/');
  const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--', gitRel], {
    cwd: realCwd,
    timeout: 5000,
  });
  if (stdout.trim().startsWith('??')) {
    await fs.rm(candidateAbs, { force: true, recursive: true });
    return;
  }
  if (await hasGitHead(realCwd)) {
    await execFileAsync('git', ['checkout', 'HEAD', '--', gitRel], { cwd: realCwd, timeout: 8000 });
  } else {
    await execFileAsync('git', ['checkout', '--', gitRel], { cwd: realCwd, timeout: 8000 });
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

export async function browseLocalDirectory(
  dirPath?: string,
  options?: { homeDir?: string; userDataDir?: string; exemptRoots?: readonly string[] },
): Promise<{
  path: string;
  current: string;
  parent: string | null;
  entries: Array<{ name: string; path: string; isGitRepo: boolean }>;
}> {
  const homeDir = options?.homeDir ?? os.homedir();
  const rawOptions = {
    homeDir,
    userDataDir: options?.userDataDir,
    exemptRoots: options?.exemptRoots,
  };
  const realOptions = {
    homeDir: realpathNearestSync(homeDir),
    ...(options?.userDataDir ? { userDataDir: realpathNearestSync(options.userDataDir) } : {}),
    ...(options?.exemptRoots ? { exemptRoots: options.exemptRoots.map((r) => realpathNearestSync(r)) } : {}),
  };
  const rawInput = dirPath?.trim();
  const expanded = rawInput
    ? rawInput === '~'
      ? homeDir
      : rawInput.startsWith('~/') || rawInput.startsWith('~\\')
        ? path.join(homeDir, rawInput.slice(2))
        : rawInput
    : homeDir;
  const current = path.resolve(expanded);
  if (isSensitiveCanonical(current, rawOptions, realOptions)) {
    throw new SensitivePathError(`Access to sensitive directory is blocked: ${current}`);
  }
  const st = await fs.stat(current);
  if (!st.isDirectory()) throw new Error('Path is not a directory');
  const rawEntries = await fs.readdir(current, { withFileTypes: true });
  const dirs = rawEntries
    .filter((e) => {
      if (!e.isDirectory() && !e.isSymbolicLink()) return false;
      if (e.name === '.git' || e.name.startsWith('.')) return false;
      const full = path.join(current, e.name);
      if (isSensitiveCanonical(full, rawOptions, realOptions)) return false;
      return e.isDirectory();
    })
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
  const safeParent =
    parentDir && parentDir !== current && !isSensitiveCanonical(parentDir, rawOptions, realOptions) ? parentDir : null;
  return {
    path: current,
    current,
    parent: safeParent,
    entries,
  };
}

export async function runOneShotCommand(
  cwd: string,
  command: string,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const trimmed = command.trim();
  if (!trimmed) throw new Error('Command is required');
  if (signal?.aborted) {
    return { stdout: '', stderr: 'Command aborted', exitCode: 1 };
  }
  const useDetachedGroup = process.platform !== 'win32';
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', trimmed] : ['-c', trimmed];
    const child = spawn(shell, args, {
      cwd,
      env: enrichedGitEnv(),
      detached: useDetachedGroup,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let escalationTimer: ReturnType<typeof setTimeout> | null = null;

    const terminateProcessTree = (sig: NodeJS.Signals) => {
      if (typeof child.pid === 'number' && child.pid > 0) {
        if (process.platform === 'win32') {
          try {
            const killer = spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
              windowsHide: true,
              stdio: 'ignore',
            });
            killer.unref?.();
          } catch {
            // fall through
          }
          try {
            child.kill(sig);
          } catch {
            // ignore
          }
          return;
        }
        if (useDetachedGroup) {
          try {
            process.kill(-child.pid, sig);
            return;
          } catch {
            // fall through to direct child.kill
          }
        }
      }
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };

    const terminateWithEscalation = () => {
      terminateProcessTree('SIGTERM');
      if (!escalationTimer && process.platform !== 'win32') {
        escalationTimer = setTimeout(() => {
          escalationTimer = null;
          terminateProcessTree('SIGKILL');
        }, 1000);
        escalationTimer.unref?.();
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (escalationTimer) {
        clearTimeout(escalationTimer);
        escalationTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      clearTimeout(timer);
      terminateWithEscalation();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateWithEscalation();
    }, timeoutMs);
    timer.unref?.();

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => {
      if (stdout.length < 32_000) stdout += c;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (c: string) => {
      if (stderr.length < 16_000) stderr += c;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ stdout, stderr: `${stderr}\n${err.message}`.trim(), exitCode: 1 });
    });
    child.on('close', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout: stdout.slice(0, 32_000),
        stderr: stderr.slice(0, 16_000),
        exitCode: code ?? (timedOut || aborted || sig ? 1 : 0),
      });
    });
  });
}
