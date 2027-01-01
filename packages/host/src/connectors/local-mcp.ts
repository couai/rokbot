import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import {
  assertSafeFetchAddresses,
  assertSafeFetchUrl,
  createPinnedFetch,
  readBoundedResponseText,
} from '../util/ssrf.js';

export { assertSafeFetchUrl };
import type { ConnectorToolDef } from '@rokbot/protocol';
import { findCatalogItem } from './catalog.js';
import type { FetchLike } from '../kernel/providers/types.js';

const execFileAsync = promisify(execFile);

export const LOCAL_MCP_IDS = new Set(['mcp-filesystem', 'mcp-git', 'mcp-sqlite', 'mcp-fetch']);
const SKIP_SEARCH_DIRS = new Set(['.git', 'node_modules']);
const MAX_SEARCH_FILES = 2000;
const MAX_SEARCH_TOTAL_BYTES = 16 * 1024 * 1024;
const BLOCKED_FETCH_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-connection',
]);

export function isLocalMcpId(id: string | null | undefined): boolean {
  return Boolean(id && LOCAL_MCP_IDS.has(id));
}

export function getLocalMcpTools(presetId: string): ConnectorToolDef[] {
  return findCatalogItem(presetId)?.defaultTools ?? [];
}

/* ------------------------ Path Jail (mcp-filesystem) ------------------------ */

function validateJailedRelativePath(userPath: string): string {
  if (typeof userPath !== 'string' || userPath.includes('\0')) {
    throw new Error('Invalid path');
  }
  const trimmed = userPath.trim() || '.';
  if (path.isAbsolute(trimmed)) {
    throw new Error(`Path traversal rejected: absolute path not allowed (${trimmed})`);
  }
  const segments = trimmed.split(/[/\\]+/);
  if (segments.some((s) => s === '..')) {
    throw new Error(`Path traversal rejected: '..' not allowed (${trimmed})`);
  }
  return trimmed;
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function assertInsideRealRoot(realRoot: string, target: string, trimmed: string, label = 'Path escapes jailed rootDir'): void {
  if (target !== realRoot && !target.startsWith(realRoot + path.sep)) {
    throw new Error(`${label}: ${trimmed}`);
  }
}

export function resolveJailedPath(rootDir: string, userPath: string, forWrite = false): string {
  const trimmed = validateJailedRelativePath(userPath);

  fs.mkdirSync(rootDir, { recursive: true });
  const realRoot = fs.realpathSync(rootDir);
  const candidate = path.resolve(realRoot, trimmed);
  assertInsideRealRoot(realRoot, candidate, trimmed);

  const rel = path.relative(realRoot, candidate);
  if (!rel) {
    return realRoot;
  }

  const parts = rel.split(path.sep).filter(Boolean);
  let cur = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (!forWrite) {
          throw new Error(`Path not found: ${trimmed}`);
        }
        cur = path.join(cur, ...parts.slice(i + 1));
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      const parentLabel = i < parts.length - 1 ? 'Symlink parent escape' : 'Symlink escape rejected';
      let realCur: string;
      try {
        realCur = fs.realpathSync(cur);
      } catch {
        throw new Error(`Symlink escape rejected: ${trimmed}`);
      }
      assertInsideRealRoot(realRoot, realCur, trimmed, parentLabel);
      cur = realCur;
    }
  }

  assertInsideRealRoot(realRoot, cur, trimmed);
  return cur;
}

/** Resolve and validate a user path inside `rootDir` using non-blocking fs.promises APIs. */
export async function resolveJailedPathAsync(rootDir: string, userPath: string, forWrite = false): Promise<string> {
  const trimmed = validateJailedRelativePath(userPath);

  await fs.promises.mkdir(rootDir, { recursive: true });
  const realRoot = await fs.promises.realpath(rootDir);
  const candidate = path.resolve(realRoot, trimmed);
  assertInsideRealRoot(realRoot, candidate, trimmed);

  const rel = path.relative(realRoot, candidate);
  if (!rel) {
    return realRoot;
  }

  const parts = rel.split(path.sep).filter(Boolean);
  let cur = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]!);
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (!forWrite) {
          throw new Error(`Path not found: ${trimmed}`);
        }
        cur = path.join(cur, ...parts.slice(i + 1));
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      const parentLabel = i < parts.length - 1 ? 'Symlink parent escape' : 'Symlink escape rejected';
      let realCur: string;
      try {
        realCur = await fs.promises.realpath(cur);
      } catch {
        throw new Error(`Symlink escape rejected: ${trimmed}`);
      }
      assertInsideRealRoot(realRoot, realCur, trimmed, parentLabel);
      cur = realCur;
    }
  }

  assertInsideRealRoot(realRoot, cur, trimmed);
  return cur;
}

/* ------------------------ SQLite Read-Only Guard ------------------------ */

const READ_ONLY_SQL_RE = /^(select|with|explain|pragma\s+table_info|pragma\s+database_list)\b/i;
const MUTATING_SQL_RE = /\b(insert|update|delete|drop|alter|create|replace|attach|detach|vacuum|reindex|pragma\s+(?!table_info|database_list))\b/i;

export function assertReadOnlySql(sql: string): string {
  const cleaned = sql.trim().replace(/;+\s*$/, '');
  if (!cleaned) throw new Error('SQL query is empty');
  if (cleaned.includes(';')) {
    throw new Error('Multiple SQL statements are not allowed');
  }
  if (!READ_ONLY_SQL_RE.test(cleaned) || MUTATING_SQL_RE.test(cleaned)) {
    throw new Error('Only read-only SELECT queries are permitted by mcp-sqlite');
  }
  return cleaned;
}

async function resolveSqliteDbPathAsync(
  rootDir: string,
  defaultWorkspaceDir: string,
  rawDbPath: string,
  hasExplicitRootDir: boolean,
): Promise<string> {
  if (!rawDbPath || rawDbPath.includes('\0')) {
    throw new Error('Invalid SQLite dbPath');
  }
  if (hasExplicitRootDir) {
    await fs.promises.mkdir(rootDir, { recursive: true });
    const realRoot = await fs.promises.realpath(rootDir);
    if (!path.isAbsolute(rawDbPath)) {
      return resolveJailedPathAsync(realRoot, rawDbPath);
    }
    if (!(await pathExistsAsync(rawDbPath))) {
      throw new Error(`SQLite file not found: ${rawDbPath}`);
    }
    const realTarget = await fs.promises.realpath(rawDbPath);
    if (!realTarget.startsWith(realRoot + path.sep)) {
      throw new Error(`SQLite dbPath escapes jailed rootDir: ${rawDbPath}`);
    }
    return realTarget;
  }

  if (!path.isAbsolute(rawDbPath)) {
    return resolveJailedPathAsync(defaultWorkspaceDir, rawDbPath);
  }

  if (!(await pathExistsAsync(rawDbPath))) {
    throw new Error(`SQLite file not found: ${rawDbPath}`);
  }
  await fs.promises.mkdir(defaultWorkspaceDir, { recursive: true });
  const realWorkspace = await fs.promises.realpath(defaultWorkspaceDir);
  const realDataDir = path.dirname(realWorkspace);
  const realTarget = await fs.promises.realpath(rawDbPath);
  const baseName = path.basename(realTarget).toLowerCase();
  if (baseName.startsWith('host.db') || baseName.startsWith('host.sqlite')) {
    throw new Error('Access to host internal SQLite database is forbidden');
  }
  const insideWorkspace = realTarget.startsWith(realWorkspace + path.sep);
  const directChildOfDataDir = path.dirname(realTarget) === realDataDir;
  if (!insideWorkspace && !directChildOfDataDir) {
    throw new Error(`SQLite dbPath escapes allowed root: ${rawDbPath}`);
  }
  return realTarget;
}

/* ---------------------------- Tool Execution ---------------------------- */

export interface LocalMcpExecutionResult {
  output: unknown;
  isError?: boolean;
}

const SEARCH_YIELD_INTERVAL = 32;

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((r) => setImmediate(r));
}

export async function executeLocalMcpTool(params: {
  presetId: string;
  toolName: string;
  args: Record<string, unknown>;
  config: Record<string, unknown>;
  defaultWorkspaceDir: string;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}): Promise<LocalMcpExecutionResult> {
  const { presetId, toolName, args, config, defaultWorkspaceDir, signal } = params;
  signal?.throwIfAborted();
  const rootDir =
    typeof config.rootDir === 'string' && config.rootDir.trim()
      ? path.resolve(config.rootDir.trim())
      : defaultWorkspaceDir;

  if (presetId === 'mcp-filesystem') {
    await fs.promises.mkdir(rootDir, { recursive: true });
    signal?.throwIfAborted();
    if (toolName === 'fs_list_dir') {
      const target = await resolveJailedPathAsync(rootDir, String(args.path ?? '.'));
      signal?.throwIfAborted();
      const dirents = await fs.promises.readdir(target, { withFileTypes: true });
      const entries: { name: string; type: string; size: number }[] = [];
      for (let i = 0; i < dirents.length; i++) {
        if (i > 0 && i % SEARCH_YIELD_INTERVAL === 0) {
          await yieldToEventLoop();
        }
        signal?.throwIfAborted();
        const d = dirents[i]!;
        const full = path.join(target, d.name);
        let size = 0;
        if (d.isFile()) {
          try {
            size = (await fs.promises.stat(full)).size;
          } catch {
            size = 0;
          }
        }
        entries.push({
          name: d.name,
          type: d.isDirectory() ? 'dir' : d.isSymbolicLink() ? 'symlink' : 'file',
          size,
        });
      }
      return { output: { rootDir, path: String(args.path ?? '.'), entries } };
    }

    if (toolName === 'fs_read_file') {
      const target = await resolveJailedPathAsync(rootDir, String(args.path ?? ''));
      signal?.throwIfAborted();
      const maxBytes =
        typeof args.maxBytes === 'number' && Number.isFinite(args.maxBytes)
          ? Math.max(1, Math.min(2 * 1024 * 1024, Math.floor(args.maxBytes)))
          : 512 * 1024;
      const fh = await fs.promises.open(
        target,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
      );
      try {
        const stat = await fh.stat();
        if (stat.isDirectory()) throw new Error('Target is a directory');
        const toRead = Math.min(stat.size, maxBytes);
        const buf = Buffer.allocUnsafe(toRead);
        let bytesRead = 0;
        while (bytesRead < toRead) {
          signal?.throwIfAborted();
          const { bytesRead: n } = await fh.read(buf, bytesRead, toRead - bytesRead, bytesRead);
          if (n <= 0) break;
          bytesRead += n;
        }
        const slice = bytesRead < toRead ? buf.subarray(0, bytesRead) : buf;
        return {
          output: {
            path: String(args.path),
            content: slice.toString('utf8'),
            sizeBytes: stat.size,
            truncated: stat.size > maxBytes,
          },
        };
      } finally {
        await fh.close();
      }
    }

    if (toolName === 'fs_write_file') {
      const target = await resolveJailedPathAsync(rootDir, String(args.path ?? ''), true);
      signal?.throwIfAborted();
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      signal?.throwIfAborted();
      const content = String(args.content ?? '');
      const append = args.append === true;
      const flags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        (append ? fs.constants.O_APPEND : fs.constants.O_TRUNC) |
        fs.constants.O_NOFOLLOW;
      const fh = await fs.promises.open(target, flags, 0o666);
      let bytesWritten = 0;
      try {
        const buf = Buffer.from(content, 'utf8');
        while (bytesWritten < buf.length) {
          signal?.throwIfAborted();
          const { bytesWritten: n } = await fh.write(buf, bytesWritten, buf.length - bytesWritten);
          if (n <= 0) break;
          bytesWritten += n;
        }
      } finally {
        await fh.close();
      }
      return {
        output: {
          ok: true,
          path: String(args.path),
          bytesWritten,
        },
      };
    }

    if (toolName === 'fs_search') {
      const query = String(args.query ?? '').trim().toLowerCase();
      if (!query) throw new Error('fs_search requires non-empty query');
      const baseDir = await resolveJailedPathAsync(rootDir, String(args.path ?? '.'));
      signal?.throwIfAborted();
      const maxResults = typeof args.maxResults === 'number' ? Math.max(1, Math.min(200, args.maxResults)) : 50;
      const realRoot = await fs.promises.realpath(rootDir);
      const matches: { path: string; line?: number; preview: string }[] = [];
      let visitedFiles = 0;
      let totalBytesRead = 0;
      let capped = false;
      let steps = 0;

      const walk = async (dir: string): Promise<void> => {
        if (matches.length >= maxResults || capped) return;
        signal?.throwIfAborted();
        const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const dirent of dirents) {
          if (matches.length >= maxResults || capped) break;
          steps += 1;
          if (steps % SEARCH_YIELD_INTERVAL === 0) {
            await yieldToEventLoop();
          }
          signal?.throwIfAborted();
          if (dirent.isDirectory() && SKIP_SEARCH_DIRS.has(dirent.name)) {
            continue;
          }
          const abs = path.join(dir, dirent.name);
          let realAbs: string;
          try {
            realAbs = await fs.promises.realpath(abs);
          } catch {
            continue;
          }
          if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) continue;
          const rel = path.relative(realRoot, realAbs);
          if (dirent.isDirectory()) {
            await walk(realAbs);
          } else if (dirent.isFile()) {
            visitedFiles += 1;
            if (visitedFiles > MAX_SEARCH_FILES) {
              capped = true;
              break;
            }
            if (dirent.name.toLowerCase().includes(query)) {
              matches.push({ path: rel, preview: `Filename match: ${dirent.name}` });
              if (matches.length >= maxResults) break;
            }
            try {
              const stat = await fs.promises.stat(realAbs);
              if (stat.size <= 512 * 1024) {
                if (totalBytesRead + stat.size > MAX_SEARCH_TOTAL_BYTES) {
                  capped = true;
                  break;
                }
                totalBytesRead += stat.size;
                signal?.throwIfAborted();
                const content = await fs.promises.readFile(realAbs, 'utf8');
                signal?.throwIfAborted();
                const lines = content.split('\n');
                for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
                  if (lines[i]!.toLowerCase().includes(query)) {
                    matches.push({ path: rel, line: i + 1, preview: lines[i]!.trim().slice(0, 160) });
                  }
                }
              }
            } catch (err) {
              if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
                throw err;
              }
              // ignore binary/unreadable files
            }
          }
        }
      };

      await walk(baseDir);
      return { output: { query: args.query, matches, ...(capped ? { truncated: true } : {}) } };
    }

    return { output: { error: `Unknown filesystem tool: ${toolName}` }, isError: true };
  }

  if (presetId === 'mcp-git') {
    const repoDir =
      typeof config.repoDir === 'string' && config.repoDir.trim()
        ? path.resolve(config.repoDir.trim())
        : rootDir;
    const runGit = async (gitArgs: string[]) => {
      signal?.throwIfAborted();
      const { stdout, stderr } = await execFileAsync('git', gitArgs, {
        cwd: repoDir,
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
        signal,
      });
      return { stdout, stderr };
    };

    if (toolName === 'git_status') {
      const res = await runGit(['status', '--short', '--branch']);
      return { output: { repoDir, status: res.stdout, stderr: res.stderr } };
    }
    if (toolName === 'git_log') {
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(100, Math.floor(args.limit))) : 10;
      const res = await runGit(['log', `-n`, String(limit), '--oneline']);
      return { output: { repoDir, commits: res.stdout.trim().split('\n').filter(Boolean), raw: res.stdout } };
    }
    if (toolName === 'git_diff') {
      const gitArgs = ['diff'];
      if (args.staged === true) gitArgs.push('--staged');
      if (typeof args.path === 'string' && args.path.trim()) {
        const clean = args.path.trim();
        if (clean.includes('..') || path.isAbsolute(clean)) throw new Error('Invalid diff path');
        gitArgs.push('--', clean);
      }
      const res = await runGit(gitArgs);
      return { output: { repoDir, diff: res.stdout } };
    }
    return { output: { error: `Unknown git tool: ${toolName}` }, isError: true };
  }

  if (presetId === 'mcp-sqlite') {
    const rawDbPath = typeof config.dbPath === 'string' ? config.dbPath.trim() : '';
    if (!rawDbPath) throw new Error('mcp-sqlite requires config.dbPath');
    const hasExplicitRootDir = typeof config.rootDir === 'string' && config.rootDir.trim().length > 0;
    const dbFile = await resolveSqliteDbPathAsync(rootDir, defaultWorkspaceDir, rawDbPath, hasExplicitRootDir);
    signal?.throwIfAborted();
    if (!(await pathExistsAsync(dbFile))) throw new Error(`SQLite file not found: ${dbFile}`);

    const readOnly = config.readOnly !== false;
    const sqlite = new Database(dbFile, { readonly: readOnly });
    try {
      if (toolName === 'sqlite_list_tables') {
        const rows = sqlite
          .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as { name: string; type: string }[];
        return { output: { tables: rows } };
      }
      if (toolName === 'sqlite_query') {
        const rawSql = String(args.sql ?? '');
        const sql = readOnly ? assertReadOnlySql(rawSql) : rawSql.trim();
        const rows = sqlite.prepare(sql).all() as Record<string, unknown>[];
        const columns = rows.length > 0 ? Object.keys(rows[0]!) : [];
        return { output: { columns, rows: rows.slice(0, 500), rowCount: rows.length } };
      }
      return { output: { error: `Unknown sqlite tool: ${toolName}` }, isError: true };
    } finally {
      sqlite.close();
    }
  }

  if (presetId === 'mcp-fetch') {
    if (toolName !== 'http_fetch') {
      return { output: { error: `Unknown fetch tool: ${toolName}` }, isError: true };
    }
    const rawUrl = String(args.url ?? '').trim();
    const allowLocalhost = config.allowLocalhost === true;
    const { url: safeUrl, addresses } = await assertSafeFetchAddresses(rawUrl, allowLocalhost);
    signal?.throwIfAborted();
    const method = typeof args.method === 'string' ? args.method.toUpperCase() : 'GET';
    if (!['GET', 'POST', 'HEAD'].includes(method)) {
      throw new Error(`Unsupported HTTP method: ${method}`);
    }
    const hasCustomFetch = Boolean(params.fetchImpl && params.fetchImpl !== (globalThis.fetch as FetchLike));
    const fetchFn = hasCustomFetch ? params.fetchImpl! : createPinnedFetch(addresses);
    const headers: Record<string, string> = {};
    if (args.headers && typeof args.headers === 'object' && !Array.isArray(args.headers)) {
      for (const [k, v] of Object.entries(args.headers as Record<string, unknown>)) {
        const cleanKey = k.trim();
        if (!cleanKey || /[\r\n\0:]/.test(cleanKey) || BLOCKED_FETCH_HEADERS.has(cleanKey.toLowerCase())) continue;
        if (typeof v === 'string') headers[cleanKey] = v.replace(/[\r\n\0]+/g, '');
      }
    }
    const timeoutSig = AbortSignal.timeout(30_000);
    const resp = await fetchFn(safeUrl.toString(), {
      method,
      headers,
      ...(method === 'POST' && typeof args.body === 'string' ? { body: args.body } : {}),
      redirect: 'error',
      signal: signal ? AbortSignal.any([timeoutSig, signal]) : timeoutSig,
    });
    const maxLen = 256 * 1024;
    let body = '';
    let truncated = false;
    if (method === 'HEAD') {
      void resp.body?.cancel().catch(() => {});
    } else {
      const bounded = await readBoundedResponseText(resp, maxLen, {
        throwOnExceed: false,
        label: 'mcp-fetch response',
      });
      body = bounded.text;
      truncated = bounded.truncated;
    }
    return {
      output: {
        ok: resp.ok,
        status: resp.status,
        statusText: resp.statusText,
        url: safeUrl.toString(),
        body,
        truncated,
      },
      isError: !resp.ok,
    };
  }

  return { output: { error: `Unsupported local MCP preset: ${presetId}` }, isError: true };
}
