import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sliceEndUtf16Safe, truncateUtf16Safe } from '../../util/text-safe.js';

export interface SpillRecord {
  spillId: string;
  path: string;
  byteLength: number;
  lineCount: number;
  charLength: number;
  toolName: string;
  createdAtMs: number;
}

export interface SpillStoreOptions {
  maxBytesPerAgent?: number;
  maxFilesPerAgent?: number;
  maxAgeMs?: number;
}

export interface SpillReadResult {
  ok: boolean;
  spillId: string;
  error?: string;
  content?: string;
  totalLines?: number;
  totalBytes?: number;
  offset?: number;
  limit?: number;
  matchCount?: number;
  truncated?: boolean;
}

const DEFAULT_MAX_BYTES_PER_AGENT = 64 * 1024 * 1024;
const DEFAULT_MAX_FILES_PER_AGENT = 200;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const SPILL_READ_MAX_BYTES = 32 * 1024;
const SPILL_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

function sanitizeSegment(raw: string): string {
  const cleaned = String(raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned.slice(0, 80) || 'default';
}

function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

export class ToolSpillStore {
  private readonly baseDir: string;
  private readonly maxBytesPerAgent: number;
  private readonly maxFilesPerAgent: number;
  private readonly maxAgeMs: number;

  constructor(baseDir: string, opts: SpillStoreOptions = {}) {
    this.baseDir = path.resolve(baseDir);
    this.maxBytesPerAgent = opts.maxBytesPerAgent ?? DEFAULT_MAX_BYTES_PER_AGENT;
    this.maxFilesPerAgent = opts.maxFilesPerAgent ?? DEFAULT_MAX_FILES_PER_AGENT;
    this.maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  }

  private agentDir(agentId: string): string {
    return path.join(this.baseDir, sanitizeSegment(agentId));
  }

  save(agentId: string, toolName: string, rawText: string): SpillRecord {
    const dir = this.agentDir(agentId);
    fs.mkdirSync(dir, { recursive: true });
    const safeTool = String(toolName || 'tool');
    const contentHash = createHash('sha256')
      .update(safeTool)
      .update('\0')
      .update(rawText)
      .digest('hex')
      .slice(0, 16);
    const spillId = `sp-${contentHash}`;
    const filePath = path.join(dir, `${spillId}.txt`);
    const byteLength = Buffer.byteLength(rawText, 'utf8');
    if (fs.existsSync(filePath)) {
      let createdAtMs = Date.now();
      try {
        createdAtMs = fs.statSync(filePath).mtimeMs;
      } catch {
        // fallback to now
      }
      return {
        spillId,
        path: filePath,
        byteLength,
        lineCount: countLines(rawText),
        charLength: rawText.length,
        toolName: safeTool,
        createdAtMs,
      };
    }
    const buf = Buffer.from(rawText, 'utf8');
    fs.writeFileSync(filePath, buf);
    const createdAtMs = Date.now();
    this.pruneAgentDir(dir, createdAtMs);
    return {
      spillId,
      path: filePath,
      byteLength: buf.byteLength,
      lineCount: countLines(rawText),
      charLength: rawText.length,
      toolName: safeTool,
      createdAtMs,
    };
  }

  formatPreview(
    rawText: string,
    record: SpillRecord,
    opts: { headChars?: number; tailChars?: number } = {},
  ): string {
    const headChars = Math.max(200, opts.headChars ?? 20_000);
    const tailChars = Math.max(100, opts.tailChars ?? 4_000);
    const kb = (record.byteLength / 1024).toFixed(1);
    const head = truncateUtf16Safe(rawText, headChars);
    const tail = rawText.length > headChars + tailChars ? sliceEndUtf16Safe(rawText, tailChars) : '';
    const notice =
      `\n...[Output spilled to disk: spillId="${record.spillId}", ${kb} KB, ${record.lineCount} lines. ` +
      `Call ReadSpilledOutput({ spillId: "${record.spillId}", offset, limit, grep }) to inspect specific sections.]...\n`;
    return tail ? `${head}${notice}${tail}` : `${head}${notice}`;
  }

  read(
    agentId: string,
    spillId: string,
    opts: { offset?: number; limit?: number; grep?: string; caseInsensitive?: boolean } = {},
  ): SpillReadResult {
    const id = String(spillId ?? '').trim();
    if (!SPILL_ID_RE.test(id)) {
      return { ok: false, spillId: id, error: 'Invalid spillId format' };
    }
    const dir = this.agentDir(agentId);
    if (!fs.existsSync(dir)) {
      return { ok: false, spillId: id, error: `Spilled output not found: ${id}` };
    }
    const candidate = path.resolve(dir, `${id}.txt`);
    const realDir = fs.realpathSync(dir);
    if (!candidate.startsWith(dir + path.sep) || !fs.existsSync(candidate)) {
      return { ok: false, spillId: id, error: `Spilled output not found: ${id}` };
    }
    const st = fs.lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, spillId: id, error: 'Invalid spilled output entry' };
    }
    const realCandidate = fs.realpathSync(candidate);
    if (!realCandidate.startsWith(realDir + path.sep)) {
      return { ok: false, spillId: id, error: 'Access denied to spilled output path' };
    }

    const raw = fs.readFileSync(realCandidate, 'utf8');
    const lines = raw.split('\n');
    const totalLines = lines.length;
    const totalBytes = Buffer.byteLength(raw, 'utf8');

    const grepQuery = typeof opts.grep === 'string' && opts.grep.length > 0 ? opts.grep : '';
    if (grepQuery) {
      let matcher: (line: string) => boolean;
      try {
        const re = new RegExp(grepQuery, opts.caseInsensitive === false ? '' : 'i');
        matcher = (line) => re.test(line);
      } catch {
        const needle = opts.caseInsensitive === false ? grepQuery : grepQuery.toLowerCase();
        matcher = (line) =>
          (opts.caseInsensitive === false ? line : line.toLowerCase()).includes(needle);
      }
      const matched: string[] = [];
      let matchCount = 0;
      let bytesUsed = 0;
      let truncated = false;
      const maxResults = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 200)));
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!matcher(line)) continue;
        matchCount += 1;
        if (matched.length >= maxResults) {
          truncated = true;
          continue;
        }
        const entry = `${i + 1}: ${line.length > 2000 ? `${truncateUtf16Safe(line, 2000)}…` : line}`;
        const entryBytes = Buffer.byteLength(entry, 'utf8') + 1;
        if (bytesUsed + entryBytes > SPILL_READ_MAX_BYTES) {
          truncated = true;
          continue;
        }
        matched.push(entry);
        bytesUsed += entryBytes;
      }
      return {
        ok: true,
        spillId: id,
        content: matched.join('\n'),
        totalLines,
        totalBytes,
        matchCount,
        truncated,
      };
    }

    const offset = Math.max(1, Math.floor(opts.offset ?? 1));
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 200)));
    const startIdx = offset - 1;
    const endIdx = Math.min(totalLines, startIdx + limit);
    const sliceLines: string[] = [];
    let bytesUsed = 0;
    let truncated = endIdx < totalLines;
    for (let i = startIdx; i < endIdx; i++) {
      const entry = `${i + 1}: ${lines[i] ?? ''}`;
      const entryBytes = Buffer.byteLength(entry, 'utf8') + 1;
      if (sliceLines.length > 0 && bytesUsed + entryBytes > SPILL_READ_MAX_BYTES) {
        truncated = true;
        break;
      }
      sliceLines.push(entry);
      bytesUsed += entryBytes;
    }
    return {
      ok: true,
      spillId: id,
      content: sliceLines.join('\n'),
      totalLines,
      totalBytes,
      offset,
      limit,
      truncated,
    };
  }

  private pruneAgentDir(dir: string, now: number): void {
    try {
      const entries = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.txt'))
        .map((name) => {
          const full = path.join(dir, name);
          const stat = fs.statSync(full);
          return { full, mtimeMs: stat.mtimeMs, size: stat.size };
        })
        .sort((a, b) => a.mtimeMs - b.mtimeMs);

      let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
      let remaining = entries.length;
      for (const e of entries) {
        const expired = this.maxAgeMs > 0 && now - e.mtimeMs > this.maxAgeMs;
        const tooMany = remaining > this.maxFilesPerAgent;
        const tooBig = totalBytes > this.maxBytesPerAgent;
        if (!expired && !tooMany && !tooBig) continue;
        try {
          fs.unlinkSync(e.full);
          totalBytes -= e.size;
          remaining -= 1;
        } catch {
          // best effort
        }
      }
    } catch {
      // best effort
    }
  }
}
