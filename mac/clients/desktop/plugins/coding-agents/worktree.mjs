import { spawn } from 'node:child_process';
import { access, mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const DEFAULT_MAX_DIFF_BYTES = 256 * 1024;
const UNTRACKED_PREVIEW_BYTES = 8 * 1024;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,80}$/;

function resolveContainedPath(cwd, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Relative path is required');
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`Path must be relative to workspace: ${relPath}`);
  }
  const root = path.resolve(cwd);
  const full = path.resolve(root, relPath);
  const rel = path.relative(root, full);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes workspace: ${relPath}`);
  }
  return { root, full, rel: rel.split(path.sep).join('/') };
}

function normalizePathList(cwd, paths) {
  if (!Array.isArray(paths)) return [];
  const out = [];
  for (const p of paths) {
    const { rel } = resolveContainedPath(cwd, String(p ?? ''));
    out.push(rel);
  }
  return out;
}

function runGit(args, { cwd, maxBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let settled = false;

    child.stdout.on('data', chunk => {
      if (stdoutBytes < maxBytes) {
        const remaining = maxBytes - stdoutBytes;
        if (chunk.length > remaining) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += remaining;
          truncated = true;
        } else {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.length;
        }
      } else {
        truncated = true;
      }
    });

    child.stderr.on('data', chunk => {
      if (stderrBytes < 64 * 1024) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.once('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.once('close', code => {
      if (settled) return;
      settled = true;
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        truncated,
      });
    });
  });
}

function sanitizeSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('Session ID is required for worktree');
  }
  const clean = sessionId.trim();
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(clean) || clean === '.' || clean === '..') {
    throw new Error('Invalid session ID for worktree');
  }
  return clean;
}

/**
 * Validate and normalize a git branch name.
 */
export function sanitizeBranchName(branch, sessionId = 'session') {
  const raw = typeof branch === 'string' && branch.trim()
    ? branch.trim()
    : `rokbot/${String(sessionId).slice(0, 8)}`;
  if (
    !BRANCH_RE.test(raw)
    || raw.startsWith('-')
    || raw.startsWith('/')
    || raw.endsWith('/')
    || raw.includes('..')
    || raw.includes('//')
    || raw.endsWith('.lock')
    || raw.split('/').some(seg => !seg || seg.startsWith('.'))
  ) {
    throw new Error(`Invalid git branch name: ${raw}`);
  }
  return raw;
}

/**
 * Check whether `cwd` is inside a Git working tree.
 */
export async function isGitRepo(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return false;
  try {
    const res = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd });
    return res.code === 0 && res.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * Get the top-level Git repository root for `cwd`, or `null` if unavailable.
 */
export async function getRepoRoot(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  try {
    const res = await runGit(['rev-parse', '--show-toplevel'], { cwd });
    return res.code === 0 && res.stdout.trim() ? path.resolve(res.stdout.trim()) : null;
  } catch {
    return null;
  }
}

/**
 * List registered Git worktrees for `repoDir`.
 */
export async function listWorktrees(repoDir) {
  if (!await isGitRepo(repoDir)) return [];
  const res = await runGit(['worktree', 'list', '--porcelain'], { cwd: repoDir });
  if (res.code !== 0 || !res.stdout) return [];
  const blocks = res.stdout.trim().split(/\n\n+/);
  const worktrees = [];
  for (const block of blocks) {
    let wtPath = null;
    let head = null;
    let branch = null;
    let bare = false;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length).trim();
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      else if (line === 'bare') bare = true;
    }
    if (wtPath) worktrees.push({ path: wtPath, head, branch, bare });
  }
  return worktrees;
}

/**
 * Get ahead/behind commit counts relative to upstream, or `{ ahead: 0, behind: 0 }`.
 */
async function getAheadBehind(cwd) {
  try {
    const res = await runGit(['rev-list', '--left-right', '--count', '@{u}...HEAD'], { cwd });
    if (res.code !== 0) return { ahead: 0, behind: 0 };
    const parts = res.stdout.trim().split(/\s+/);
    const behind = Number.parseInt(parts[0] || '0', 10) || 0;
    const ahead = Number.parseInt(parts[1] || '0', 10) || 0;
    return { ahead, behind };
  } catch {
    return { ahead: 0, behind: 0 };
  }
}

function parsePorcelainStatus(raw) {
  const statusMap = new Map();
  const untrackedPaths = [];
  if (!raw) return { statusMap, untrackedPaths };
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    let relPath = entry.slice(3);
    if ((x === 'R' || x === 'C') && i + 1 < tokens.length) {
      i += 1;
    }
    if (!relPath) continue;
    if (x === '?' && y === '?') {
      if (!relPath.endsWith('/')) untrackedPaths.push(relPath);
      statusMap.set(relPath, { indexStatus: '?', worktreeStatus: '?', staged: false, unstaged: true });
      continue;
    }
    statusMap.set(relPath, {
      indexStatus: x,
      worktreeStatus: y,
      staged: x !== ' ' && x !== '?',
      unstaged: y !== ' ' && y !== '?',
    });
  }
  return { statusMap, untrackedPaths };
}

/**
 * Get the current branch name in `cwd`, or `null` if unavailable.
 */
export async function getCurrentBranch(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  try {
    const sym = await runGit(['symbolic-ref', '--short', 'HEAD'], { cwd });
    if (sym.code === 0 && sym.stdout.trim()) return sym.stdout.trim();
    const rev = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
    if (rev.code === 0 && rev.stdout.trim()) {
      const name = rev.stdout.trim();
      if (name !== 'HEAD') return name;
      const short = await runGit(['rev-parse', '--short', 'HEAD'], { cwd });
      return short.code === 0 && short.stdout.trim() ? short.stdout.trim() : 'HEAD';
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Create an isolated Git worktree for a coding session.
 */
export async function createWorktree({ repoDir, baseDir, sessionId, branch }) {
  if (!await isGitRepo(repoDir)) {
    throw new Error('Selected directory is not a Git repository');
  }
  if (typeof baseDir !== 'string' || !baseDir.trim()) {
    throw new Error('Worktree base directory is required');
  }
  const safeSessionId = sanitizeSessionId(sessionId);
  const safeBranch = sanitizeBranchName(branch, safeSessionId);
  const worktreePath = path.join(baseDir, safeSessionId);
  await mkdir(baseDir, { recursive: true, mode: 0o700 });

  const baseBranch = await getCurrentBranch(repoDir);
  const res = await runGit(['worktree', 'add', '-b', safeBranch, worktreePath], { cwd: repoDir });
  if (res.code !== 0) {
    throw new Error(`Failed to create git worktree: ${res.stderr.trim() || `exit ${res.code}`}`);
  }
  return {
    enabled: true,
    path: worktreePath,
    branch: safeBranch,
    baseBranch,
    repoDir,
  };
}

/**
 * Force-remove a previously created Git worktree.
 */
export async function removeWorktree({ repoDir, worktreePath }) {
  if (typeof repoDir !== 'string' || !repoDir.trim() || typeof worktreePath !== 'string' || !worktreePath.trim()) {
    throw new Error('repoDir and worktreePath are required to remove a worktree');
  }
  const res = await runGit(['worktree', 'remove', '--force', worktreePath], { cwd: repoDir });
  if (res.code !== 0) {
    throw new Error(`Failed to remove git worktree: ${res.stderr.trim() || `exit ${res.code}`}`);
  }
  return { removed: true, path: worktreePath };
}

function unquoteGitPath(raw) {
  if (!raw) return raw;
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function parseUnifiedDiff(rawDiff) {
  if (!rawDiff) return [];
  const sections = rawDiff.split(/(?=^diff --git )/m).filter(chunk => chunk.startsWith('diff --git '));
  const files = [];
  for (const chunk of sections) {
    const lines = chunk.split('\n');
    const header = lines[0] ?? '';
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(header);
    let filePath = unquoteGitPath(match?.[2] ?? match?.[1] ?? 'unknown');
    let status = 'modified';
    let additions = 0;
    let deletions = 0;
    let inHunk = false;

    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (!inHunk) {
        if (line.startsWith('new file mode')) status = 'added';
        else if (line.startsWith('deleted file mode')) status = 'deleted';
        else if (line.startsWith('rename to ')) {
          status = 'renamed';
          filePath = unquoteGitPath(line.slice('rename to '.length));
        } else if (line.startsWith('+++ b/')) {
          filePath = unquoteGitPath(line.slice('+++ b/'.length));
        } else if (line.startsWith('@@ ')) {
          inHunk = true;
        }
      } else if (line.startsWith('@@ ')) {
        inHunk = true;
      } else if (line.startsWith('+') && !line.startsWith('+++ ')) {
        additions += 1;
      } else if (line.startsWith('-') && !line.startsWith('--- ')) {
        deletions += 1;
      }
    }

    files.push({
      path: filePath,
      status,
      additions,
      deletions,
      diff: chunk,
    });
  }
  return files;
}

async function readUntrackedPreview(cwd, relPath) {
  const fullPath = path.join(cwd, relPath);
  try {
    const info = await stat(fullPath);
    if (!info.isFile()) return null;
    const fh = await open(fullPath, 'r');
    try {
      const toRead = Math.min(info.size, UNTRACKED_PREVIEW_BYTES);
      const buf = Buffer.alloc(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, 0);
      const slice = buf.subarray(0, bytesRead);
      if (slice.includes(0)) {
        return {
          path: relPath,
          status: 'untracked',
          additions: 0,
          deletions: 0,
          diff: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`,
        };
      }
      const text = slice.toString('utf8');
      const lines = text.length === 0 ? [] : text.split('\n');
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      const plusLines = lines.map(line => `+${line}`).join('\n');
      const truncatedNote = info.size > UNTRACKED_PREVIEW_BYTES ? '\n... (preview truncated at 8 KB)' : '';
      const diff = `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${plusLines}${plusLines ? '\n' : ''}${truncatedNote ? `${truncatedNote}\n` : ''}`;
      return {
        path: relPath,
        status: 'untracked',
        additions: lines.length,
        deletions: 0,
        diff,
      };
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/**
 * Collect tracked and untracked changes in `cwd` bounded by `maxBytes`.
 */
export async function collectGitDiff(cwd, { maxBytes = DEFAULT_MAX_DIFF_BYTES } = {}) {
  if (!await isGitRepo(cwd)) {
    return {
      isGit: false,
      cwd,
      repoDir: null,
      repoName: path.basename(cwd || '') || null,
      branch: null,
      ahead: 0,
      behind: 0,
      files: [],
      stats: { files: 0, additions: 0, deletions: 0 },
      rawDiff: '',
      truncated: false,
    };
  }

  const [repoDir, branch, aheadBehind, headCheck] = await Promise.all([
    getRepoRoot(cwd),
    getCurrentBranch(cwd),
    getAheadBehind(cwd),
    runGit(['rev-parse', '--verify', 'HEAD'], { cwd }),
  ]);
  const hasHead = headCheck.code === 0;

  let trackedRaw = '';
  let truncated = false;

  if (hasHead) {
    const diffRes = await runGit(['diff', 'HEAD', '--no-color', '--no-ext-diff'], { cwd, maxBytes });
    trackedRaw = diffRes.stdout;
    truncated = diffRes.truncated;
  } else {
    const stagedRes = await runGit(['diff', '--cached', '--no-color', '--no-ext-diff'], { cwd, maxBytes });
    const unstagedRes = await runGit(['diff', '--no-color', '--no-ext-diff'], { cwd, maxBytes });
    trackedRaw = [stagedRes.stdout, unstagedRes.stdout].filter(Boolean).join('');
    truncated = stagedRes.truncated || unstagedRes.truncated;
  }

  const files = parseUnifiedDiff(trackedRaw);

  const statusRes = await runGit(['status', '--porcelain=v1', '-uall', '-z'], { cwd });
  const { statusMap, untrackedPaths } = statusRes.code === 0
    ? parsePorcelainStatus(statusRes.stdout)
    : { statusMap: new Map(), untrackedPaths: [] };

  let totalBytes = Buffer.byteLength(trackedRaw, 'utf8');
  const rawParts = trackedRaw ? [trackedRaw] : [];

  for (const relPath of untrackedPaths) {
    if (totalBytes >= maxBytes) {
      truncated = true;
      break;
    }
    const preview = await readUntrackedPreview(cwd, relPath);
    if (!preview) continue;
    const chunkBytes = Buffer.byteLength(preview.diff, 'utf8');
    if (totalBytes + chunkBytes > maxBytes) {
      const remaining = maxBytes - totalBytes;
      const clipped = Buffer.from(preview.diff, 'utf8').subarray(0, Math.max(0, remaining)).toString('utf8');
      files.push({ ...preview, diff: clipped });
      rawParts.push(clipped);
      totalBytes = maxBytes;
      truncated = true;
      break;
    }
    files.push(preview);
    rawParts.push(preview.diff);
    totalBytes += chunkBytes;
  }

  let totalAdditions = 0;
  let totalDeletions = 0;
  const enrichedFiles = files.map(file => {
    const st = statusMap.get(file.path);
    const additions = Number(file.additions) || 0;
    const deletions = Number(file.deletions) || 0;
    totalAdditions += additions;
    totalDeletions += deletions;
    return {
      ...file,
      indexStatus: st?.indexStatus ?? (file.status === 'untracked' ? '?' : ' '),
      worktreeStatus: st?.worktreeStatus ?? (file.status === 'untracked' ? '?' : 'M'),
      staged: Boolean(st?.staged),
      unstaged: st ? Boolean(st.unstaged) : true,
    };
  });

  let rawDiff = rawParts.join(rawParts.length > 1 && !rawParts[0].endsWith('\n') ? '\n' : '');
  if (Buffer.byteLength(rawDiff, 'utf8') > maxBytes) {
    rawDiff = Buffer.from(rawDiff, 'utf8').subarray(0, maxBytes).toString('utf8');
    truncated = true;
  }

  return {
    isGit: true,
    cwd,
    repoDir: repoDir || cwd,
    repoName: path.basename(repoDir || cwd),
    branch,
    ahead: aheadBehind.ahead,
    behind: aheadBehind.behind,
    files: enrichedFiles,
    stats: {
      files: enrichedFiles.length,
      additions: totalAdditions,
      deletions: totalDeletions,
    },
    rawDiff,
    truncated,
  };
}

/**
 * Stage specific relative paths or all changes in `cwd`.
 */
export async function gitStage({ cwd, paths } = {}) {
  if (!await isGitRepo(cwd)) throw new Error('Workspace is not a Git repository');
  const normalized = normalizePathList(cwd, paths);
  const args = normalized.length > 0 ? ['add', '--', ...normalized] : ['add', '-A'];
  const res = await runGit(args, { cwd });
  if (res.code !== 0) {
    throw new Error(`git add failed: ${res.stderr.trim() || `exit ${res.code}`}`);
  }
  return { staged: normalized.length > 0 ? normalized : 'all' };
}

/**
 * Unstage specific relative paths or all staged changes in `cwd`.
 */
export async function gitUnstage({ cwd, paths } = {}) {
  if (!await isGitRepo(cwd)) throw new Error('Workspace is not a Git repository');
  const normalized = normalizePathList(cwd, paths);
  const headCheck = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd });
  const hasHead = headCheck.code === 0;
  let args;
  if (hasHead) {
    args = normalized.length > 0 ? ['reset', 'HEAD', '--', ...normalized] : ['reset', 'HEAD'];
  } else {
    args = normalized.length > 0 ? ['rm', '--cached', '-r', '--', ...normalized] : ['rm', '--cached', '-r', '.'];
  }
  const res = await runGit(args, { cwd });
  if (res.code !== 0) {
    throw new Error(`git reset failed: ${res.stderr.trim() || `exit ${res.code}`}`);
  }
  return { unstaged: normalized.length > 0 ? normalized : 'all' };
}

/**
 * Discard uncommitted changes (or remove an untracked file) strictly within `cwd`.
 */
export async function gitDiscard({ cwd, filePath } = {}) {
  if (!await isGitRepo(cwd)) throw new Error('Workspace is not a Git repository');
  const { full, rel } = resolveContainedPath(cwd, filePath);
  const statusRes = await runGit(['status', '--porcelain=v1', '-z', '--', rel], { cwd });
  const { statusMap } = statusRes.code === 0 ? parsePorcelainStatus(statusRes.stdout) : { statusMap: new Map() };
  const entry = statusMap.get(rel);
  if (entry && entry.indexStatus === '?' && entry.worktreeStatus === '?') {
    await rm(full, { recursive: true, force: true });
    return { discarded: rel, removedUntracked: true };
  }
  if (entry?.staged) {
    await gitUnstage({ cwd, paths: [rel] }).catch(() => {});
  }
  const res = await runGit(['checkout', '--', rel], { cwd });
  if (res.code !== 0) {
    throw new Error(`git checkout failed: ${res.stderr.trim() || `exit ${res.code}`}`);
  }
  return { discarded: rel, removedUntracked: false };
}

/**
 * Commit staged (or all when `stageAll` is true) changes in `cwd`.
 */
export async function gitCommit({ cwd, message, stageAll = false } = {}) {
  if (!await isGitRepo(cwd)) throw new Error('Workspace is not a Git repository');
  const trimmed = typeof message === 'string' ? message.trim() : '';
  if (!trimmed) throw new Error('Commit message is required');
  if (stageAll) {
    await gitStage({ cwd });
  }
  const res = await runGit(['commit', '-m', trimmed], { cwd });
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `git commit failed (exit ${res.code})`);
  }
  const shaRes = await runGit(['rev-parse', 'HEAD'], { cwd });
  const shortRes = await runGit(['rev-parse', '--short', 'HEAD'], { cwd });
  return {
    sha: shaRes.code === 0 ? shaRes.stdout.trim() : null,
    shortSha: shortRes.code === 0 ? shortRes.stdout.trim() : null,
    message: trimmed,
    stdout: res.stdout.trim(),
  };
}

/**
 * Push current branch commits to origin.
 */
export async function gitPush({ cwd, setUpstream = true } = {}) {
  if (!await isGitRepo(cwd)) throw new Error('Workspace is not a Git repository');
  const res = await runGit(['push'], { cwd });
  if (res.code === 0) {
    return { pushed: true, output: (res.stdout || res.stderr).trim() };
  }
  const errText = res.stderr.trim() || res.stdout.trim();
  if (setUpstream && /no upstream branch|has no upstream/i.test(errText)) {
    const branch = await getCurrentBranch(cwd);
    if (branch && branch !== 'HEAD') {
      const upRes = await runGit(['push', '-u', 'origin', branch], { cwd });
      if (upRes.code === 0) {
        return { pushed: true, upstreamSet: true, branch, output: (upRes.stdout || upRes.stderr).trim() };
      }
      throw new Error(upRes.stderr.trim() || upRes.stdout.trim() || `git push failed (exit ${upRes.code})`);
    }
  }
  throw new Error(errText || `git push failed (exit ${res.code})`);
}

/**
 * Read recent commits in `cwd`.
 */
export async function gitLog({ cwd, limit = 15 } = {}) {
  if (!await isGitRepo(cwd)) return [];
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 15));
  const res = await runGit(
    ['log', `-${safeLimit}`, '--format=%H%x1f%h%x1f%s%x1f%an%x1f%cr%x1e'],
    { cwd },
  );
  if (res.code !== 0 || !res.stdout) return [];
  const commits = [];
  for (const record of res.stdout.split('\x1e')) {
    const clean = record.trim();
    if (!clean) continue;
    const [sha, shortSha, subject, author, relativeTime] = clean.split('\x1f');
    if (sha) commits.push({ sha, shortSha, subject, author, relativeTime });
  }
  return commits;
}

/**
 * Resolve linked worktree paths back to their main repository root (`.git` common dir parent).
 */
async function resolveMainRepoRoot(cwd) {
  const repoRoot = await getRepoRoot(cwd);
  if (!repoRoot) return null;
  try {
    const gitDot = path.join(repoRoot, '.git');
    const info = await stat(gitDot);
    if (info.isDirectory()) return repoRoot;
    // Linked worktree has a `.git` file; resolve `--git-common-dir` back to the primary repo.
    const common = await runGit(['rev-parse', '--git-common-dir'], { cwd: repoRoot });
    if (common.code === 0 && common.stdout.trim()) {
      const commonDir = path.resolve(repoRoot, common.stdout.trim());
      if (path.basename(commonDir) === '.git') {
        return path.dirname(commonDir);
      }
    }
    return null;
  } catch {
    return repoRoot;
  }
}

/**
 * Discover local Git repositories from `seedDirs` and standard workspace folders.
 * Linked worktree folders are resolved to their primary repository so `rokbot-wt-*` directories don't clutter the list.
 */
export async function discoverRepos({ seedDirs = [], home = homedir(), maxRepos = 30 } = {}) {
  const candidates = new Set();
  for (const dir of seedDirs) {
    if (typeof dir === 'string' && dir.trim()) candidates.add(path.resolve(dir.trim()));
  }
  for (const relRoot of ['workspace', 'Projects', 'projects', 'code', 'dev']) {
    const base = path.join(home, relRoot);
    try {
      const entries = await readdir(base, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        candidates.add(path.join(base, entry.name));
      }
    } catch {}
  }

  const repos = [];
  const seenRoots = new Set();
  for (const dir of candidates) {
    if (repos.length >= maxRepos) break;
    try {
      await access(dir);
      const repoRoot = await resolveMainRepoRoot(dir);
      if (!repoRoot || seenRoots.has(repoRoot)) continue;
      seenRoots.add(repoRoot);
      const branch = await getCurrentBranch(repoRoot);
      repos.push({
        path: repoRoot,
        name: path.basename(repoRoot),
        branch,
      });
    } catch {}
  }
  return repos;
}
