import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import type { ConnectorToolDef } from '@rokbot/protocol';
import { findCatalogItem } from './catalog.js';
import type { FetchLike } from '../kernel/providers/types.js';

const execFileAsync = promisify(execFile);

export const LOCAL_MCP_IDS = new Set(['mcp-filesystem', 'mcp-git', 'mcp-sqlite', 'mcp-fetch']);

export function isLocalMcpId(id: string | null | undefined): boolean {
  return Boolean(id && LOCAL_MCP_IDS.has(id));
}

export function getLocalMcpTools(presetId: string): ConnectorToolDef[] {
  return findCatalogItem(presetId)?.defaultTools ?? [];
}

/* ------------------------ Path Jail (mcp-filesystem) ------------------------ */

export function resolveJailedPath(rootDir: string, userPath: string, forWrite = false): string {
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

  fs.mkdirSync(rootDir, { recursive: true });
  const realRoot = fs.realpathSync(rootDir);
  const candidate = path.resolve(realRoot, trimmed);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    throw new Error(`Path escapes jailed rootDir: ${trimmed}`);
  }

  if (fs.existsSync(candidate)) {
    const realTarget = fs.realpathSync(candidate);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      throw new Error(`Symlink escape rejected: ${trimmed}`);
    }
    return realTarget;
  }

  // Walk upward to verify nearest existing ancestor is inside realRoot (catches symlinked parent dirs)
  let cur = path.dirname(candidate);
  while (cur && cur.length >= realRoot.length) {
    if (fs.existsSync(cur)) {
      const realAnc = fs.realpathSync(cur);
      if (realAnc !== realRoot && !realAnc.startsWith(realRoot + path.sep)) {
        throw new Error(`Symlink parent escape rejected: ${trimmed}`);
      }
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (!forWrite && !fs.existsSync(candidate)) {
    throw new Error(`Path not found: ${trimmed}`);
  }
  return candidate;
}

/* ----------------------------- SSRF Guard (mcp-fetch) ----------------------------- */

function isPrivateOrBlockedIpv4(ip: string, allowLocalhost: boolean): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 169 && b === 254) return true; // link-local & cloud metadata (always blocked)
  if (a === 127) return !allowLocalhost; // loopback
  if (a === 0) return true; // "this" network
  if (a === 10) return true; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateOrBlockedIp(ip: string, allowLocalhost: boolean): boolean {
  const cleaned = ip.trim().toLowerCase();
  if (net.isIPv4(cleaned)) {
    return isPrivateOrBlockedIpv4(cleaned, allowLocalhost);
  }
  if (net.isIPv6(cleaned)) {
    if (cleaned.startsWith('::ffff:')) {
      const v4 = cleaned.slice('::ffff:'.length);
      if (net.isIPv4(v4)) return isPrivateOrBlockedIpv4(v4, allowLocalhost);
    }
    if (cleaned === '::1' || cleaned === '0:0:0:0:0:0:0:1') {
      return !allowLocalhost;
    }
    if (cleaned === '::' || cleaned.startsWith('fe80:') || cleaned.startsWith('fc') || cleaned.startsWith('fd')) {
      return true;
    }
    return false;
  }
  return true;
}

export async function assertSafeFetchUrl(rawUrl: string, allowLocalhost = false): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) throw new Error('Missing URL hostname');

  if (hostname === 'metadata.google.internal' || hostname.endsWith('.internal')) {
    throw new Error(`SSRF blocked host: ${hostname}`);
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    if (!allowLocalhost) throw new Error(`SSRF blocked localhost: ${hostname}`);
    return parsed;
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrBlockedIp(hostname, allowLocalhost)) {
      throw new Error(`SSRF blocked IP address: ${hostname}`);
    }
    return parsed;
  }

  const resolved = await dns.lookup(hostname, { all: true });
  if (resolved.length === 0) {
    throw new Error(`Unable to resolve host: ${hostname}`);
  }
  for (const entry of resolved) {
    if (isPrivateOrBlockedIp(entry.address, allowLocalhost)) {
      throw new Error(`SSRF blocked resolved IP ${entry.address} for host ${hostname}`);
    }
  }
  return parsed;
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

/* ---------------------------- Tool Execution ---------------------------- */

export interface LocalMcpExecutionResult {
  output: unknown;
  isError?: boolean;
}

export async function executeLocalMcpTool(params: {
  presetId: string;
  toolName: string;
  args: Record<string, unknown>;
  config: Record<string, unknown>;
  defaultWorkspaceDir: string;
  fetchImpl?: FetchLike;
}): Promise<LocalMcpExecutionResult> {
  const { presetId, toolName, args, config, defaultWorkspaceDir } = params;
  const rootDir =
    typeof config.rootDir === 'string' && config.rootDir.trim()
      ? path.resolve(config.rootDir.trim())
      : defaultWorkspaceDir;

  if (presetId === 'mcp-filesystem') {
    fs.mkdirSync(rootDir, { recursive: true });
    if (toolName === 'fs_list_dir') {
      const target = resolveJailedPath(rootDir, String(args.path ?? '.'));
      const entries = fs.readdirSync(target, { withFileTypes: true }).map((d) => {
        const full = path.join(target, d.name);
        let size = 0;
        if (d.isFile()) {
          try {
            size = fs.statSync(full).size;
          } catch {
            size = 0;
          }
        }
        return {
          name: d.name,
          type: d.isDirectory() ? 'dir' : d.isSymbolicLink() ? 'symlink' : 'file',
          size,
        };
      });
      return { output: { rootDir, path: String(args.path ?? '.'), entries } };
    }

    if (toolName === 'fs_read_file') {
      const target = resolveJailedPath(rootDir, String(args.path ?? ''));
      const stat = fs.statSync(target);
      if (stat.isDirectory()) throw new Error('Target is a directory');
      const maxBytes = typeof args.maxBytes === 'number' ? Math.max(1, Math.min(2 * 1024 * 1024, args.maxBytes)) : 512 * 1024;
      const buf = fs.readFileSync(target);
      const truncated = buf.length > maxBytes;
      const slice = truncated ? buf.subarray(0, maxBytes) : buf;
      return {
        output: {
          path: String(args.path),
          content: slice.toString('utf8'),
          sizeBytes: buf.length,
          truncated,
        },
      };
    }

    if (toolName === 'fs_write_file') {
      const target = resolveJailedPath(rootDir, String(args.path ?? ''), true);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const content = String(args.content ?? '');
      if (args.append === true) {
        fs.appendFileSync(target, content, 'utf8');
      } else {
        fs.writeFileSync(target, content, 'utf8');
      }
      return {
        output: {
          ok: true,
          path: String(args.path),
          bytesWritten: Buffer.byteLength(content, 'utf8'),
        },
      };
    }

    if (toolName === 'fs_search') {
      const query = String(args.query ?? '').trim().toLowerCase();
      if (!query) throw new Error('fs_search requires non-empty query');
      const baseDir = resolveJailedPath(rootDir, String(args.path ?? '.'));
      const maxResults = typeof args.maxResults === 'number' ? Math.max(1, Math.min(200, args.maxResults)) : 50;
      const realRoot = fs.realpathSync(rootDir);
      const matches: { path: string; line?: number; preview: string }[] = [];

      const walk = (dir: string) => {
        if (matches.length >= maxResults) return;
        for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (matches.length >= maxResults) break;
          const abs = path.join(dir, dirent.name);
          let realAbs: string;
          try {
            realAbs = fs.realpathSync(abs);
          } catch {
            continue;
          }
          if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) continue;
          const rel = path.relative(realRoot, realAbs);
          if (dirent.isDirectory()) {
            walk(realAbs);
          } else if (dirent.isFile()) {
            if (dirent.name.toLowerCase().includes(query)) {
              matches.push({ path: rel, preview: `Filename match: ${dirent.name}` });
              if (matches.length >= maxResults) break;
            }
            try {
              const stat = fs.statSync(realAbs);
              if (stat.size <= 512 * 1024) {
                const lines = fs.readFileSync(realAbs, 'utf8').split('\n');
                for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
                  if (lines[i]!.toLowerCase().includes(query)) {
                    matches.push({ path: rel, line: i + 1, preview: lines[i]!.trim().slice(0, 160) });
                  }
                }
              }
            } catch {
              // ignore binary/unreadable files
            }
          }
        }
      };

      walk(baseDir);
      return { output: { query: args.query, matches } };
    }

    return { output: { error: `Unknown filesystem tool: ${toolName}` }, isError: true };
  }

  if (presetId === 'mcp-git') {
    const repoDir =
      typeof config.repoDir === 'string' && config.repoDir.trim()
        ? path.resolve(config.repoDir.trim())
        : rootDir;
    const runGit = async (gitArgs: string[]) => {
      const { stdout, stderr } = await execFileAsync('git', gitArgs, {
        cwd: repoDir,
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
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
    const dbFile = path.isAbsolute(rawDbPath) ? rawDbPath : resolveJailedPath(rootDir, rawDbPath);
    if (!fs.existsSync(dbFile)) throw new Error(`SQLite file not found: ${dbFile}`);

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
    const safeUrl = await assertSafeFetchUrl(rawUrl, allowLocalhost);
    const method = typeof args.method === 'string' ? args.method.toUpperCase() : 'GET';
    if (!['GET', 'POST', 'HEAD'].includes(method)) {
      throw new Error(`Unsupported HTTP method: ${method}`);
    }
    const fetchFn = params.fetchImpl ?? (globalThis.fetch as FetchLike);
    const headers: Record<string, string> = {};
    if (args.headers && typeof args.headers === 'object' && !Array.isArray(args.headers)) {
      for (const [k, v] of Object.entries(args.headers as Record<string, unknown>)) {
        if (typeof v === 'string') headers[k] = v;
      }
    }
    const resp = await fetchFn(safeUrl.toString(), {
      method,
      headers,
      ...(method === 'POST' && typeof args.body === 'string' ? { body: args.body } : {}),
      redirect: 'manual',
    });
    const text = method === 'HEAD' ? '' : await resp.text();
    const maxLen = 256 * 1024;
    const body = text.length > maxLen ? text.slice(0, maxLen) : text;
    return {
      output: {
        ok: resp.ok,
        status: resp.status,
        statusText: resp.statusText,
        url: safeUrl.toString(),
        body,
        truncated: text.length > maxLen,
      },
      isError: !resp.ok,
    };
  }

  return { output: { error: `Unsupported local MCP preset: ${presetId}` }, isError: true };
}
