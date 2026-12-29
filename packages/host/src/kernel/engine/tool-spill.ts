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
const SPILL_PAGE_BYTES = SPILL_READ_MAX_BYTES - 256;
const SPILL_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

function sanitizeSegment(raw: string): string {
  const cleaned = String(raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned.slice(0, 80) || 'default';
}

function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) count += 1;
  return count;
}

// Keep command streams searchable by physical line without losing exit/session metadata.
export function formatSpillText(raw: unknown, serialized: string): string {
  if (!raw || typeof raw !== 'object' || !('stdout' in raw || 'stderr' in raw)) return serialized;
  const metadata: Record<string, unknown> = { ...raw };
  const streams: string[] = [];
  for (const key of ['stdout', 'stderr']) {
    if (typeof metadata[key] !== 'string') continue;
    streams.push(`${key}:\n${metadata[key]}`);
    delete metadata[key];
  }
  return streams.length ? [JSON.stringify(metadata), ...streams].join('\n') : serialized;
}

// Reserve room for the result metadata. Count JSON escapes too, or the kernel will
// spill the response to ReadSpilledOutput again. Two quotes cover each escaped LF.
class SpillPage {
  readonly rows: string[] = [];
  truncated = false;
  private remaining = SPILL_PAGE_BYTES;

  append(row: string): boolean {
    const bytes = row.length > this.remaining ? Infinity : Buffer.byteLength(JSON.stringify(row));
    if (bytes <= this.remaining) {
      this.rows.push(row);
      this.remaining -= bytes;
      return true;
    }
    this.truncated = true;
    // Leave subsequent lines intact for the next page. A huge first line must
    // still yield a nonempty, valid UTF-8 prefix, even for escape-heavy content.
    if (!this.rows.length) {
      let low = 0;
      let high = Math.min(this.remaining, row.length);
      while (low < high) {
        const mid = Math.ceil((high + low) / 2);
        if (Buffer.byteLength(JSON.stringify(truncateUtf16Safe(row, mid))) <= this.remaining) low = mid;
        else high = mid - 1;
      }
      this.rows.push(truncateUtf16Safe(row, low));
    }
    return false;
  }
}

const GREP_CONTEXT = 1000;

function grepContext(match: string): number {
  // A code unit costs at most six bytes escaped. For large regex matches,
  // give up surrounding context before cutting into the actual match.
  if ((match.length + 2 * GREP_CONTEXT) * 6 + 32 <= SPILL_PAGE_BYTES) return GREP_CONTEXT;
  if (match.length >= SPILL_PAGE_BYTES) return 0;
  const available = SPILL_PAGE_BYTES - 32 - Buffer.byteLength(JSON.stringify(match));
  return Math.max(0, Math.min(GREP_CONTEXT, Math.floor(available / 12)));
}

// Coalesce overlapping windows, but retain distant matches on the same JSON line.
function* grepWindows(line: string, re: RegExp, first: RegExpExecArray) {
  let hit: RegExpExecArray | null = first;
  while (hit) {
    const context = grepContext(hit[0]);
    const start = Math.max(0, hit.index - context);
    let end = hit.index + hit[0].length + context;
    while (end < line.length && end - start < SPILL_READ_MAX_BYTES) {
      if (!hit[0].length) re.lastIndex++; // zero-width regex
      hit = re.exec(line);
      if (!hit || hit.index - GREP_CONTEXT > end) break;
      end = hit.index + hit[0].length + GREP_CONTEXT;
    }
    const left = sliceEndUtf16Safe(line, line.length - start);
    const text = truncateUtf16Safe(left, end - (line.length - left.length));
    yield `${start ? '…' : ''}${text}${end < line.length ? '…' : ''}`;
    if (end >= line.length || end - start >= SPILL_READ_MAX_BYTES) break;
  }
}

interface SpillDirectory {
  scannedAt: number;
  entries: Map<string, { mtimeMs: number; size: number }>;
  totalBytes: number;
}

export class ToolSpillStore {
  private readonly baseDir: string;
  private readonly maxBytesPerAgent: number;
  private readonly maxFilesPerAgent: number;
  private readonly maxAgeMs: number;
  private readonly directories = new Map<string, SpillDirectory>();

  constructor(baseDir: string, opts: SpillStoreOptions = {}) {
    this.baseDir = path.resolve(baseDir);
    this.maxBytesPerAgent = opts.maxBytesPerAgent ?? DEFAULT_MAX_BYTES_PER_AGENT;
    this.maxFilesPerAgent = opts.maxFilesPerAgent ?? DEFAULT_MAX_FILES_PER_AGENT;
    this.maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  }

  private agentDir(agentId: string): string {
    return path.join(this.baseDir, sanitizeSegment(agentId));
  }

  private describe(agentId: string, toolName: string, rawText: string) {
    const dir = this.agentDir(agentId);
    const safeTool = String(toolName || 'tool');
    const contentHash = createHash('sha256')
      .update(safeTool)
      .update('\0')
      .update(rawText, 'utf8')
      .digest('hex')
      .slice(0, 16);
    const spillId = `sp-${contentHash}`;
    const filePath = path.join(dir, `${spillId}.txt`);
    const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
    const byteLength = Buffer.byteLength(rawText);
    if (existing && (!existing.isFile() || existing.size !== byteLength)) throw new Error('Invalid spill file');
    const record: SpillRecord = {
      spillId,
      path: filePath,
      byteLength,
      lineCount: countLines(rawText),
      charLength: rawText.length,
      toolName: safeTool,
      createdAtMs: existing?.mtimeMs ?? Date.now(),
    };
    return { record, existing, dir };
  }

  /** Replaying a transcript must not re-create expired files or evict newer spills. */
  findExisting(agentId: string, toolName: string, rawText: string): SpillRecord | undefined {
    const { existing, record } = this.describe(agentId, toolName, rawText);
    return existing ? record : undefined;
  }

  save(agentId: string, toolName: string, rawText: string): SpillRecord {
    const { existing, record, dir } = this.describe(agentId, toolName, rawText);
    if (!existing) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(record.path, rawText, 'utf8');
      this.pruneAgentDir(dir, record.path, record.byteLength, record.createdAtMs);
    }
    return record;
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
    const totalBytes = st.size;
    const page = new SpillPage();
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 200)));

    const grepQuery = typeof opts.grep === 'string' && opts.grep.length > 0 ? opts.grep : '';
    if (grepQuery) {
      const flags = opts.caseInsensitive === false ? 'g' : 'gi';
      let re: RegExp;
      try {
        re = new RegExp(grepQuery, flags);
      } catch {
        re = new RegExp(grepQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
      }
      let matchCount = 0;
      let full = false;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        re.lastIndex = 0;
        const first = re.exec(line);
        if (!first) continue;
        matchCount++; // Preserve grep's count of matching physical lines.
        if (full || page.rows.length >= limit) {
          page.truncated = true;
          continue;
        }
        for (const window of grepWindows(line, re, first)) {
          if (page.rows.length >= limit || !page.append(`${i + 1}: ${window}`)) {
            full = page.truncated = true;
            break;
          }
          if (window !== line) page.truncated = true;
        }
      }
      return {
        ok: true,
        spillId: id,
        content: page.rows.join('\n'),
        totalLines,
        totalBytes,
        matchCount,
        truncated: page.truncated,
      };
    }

    const offset = Math.max(1, Math.floor(opts.offset ?? 1));
    const startIdx = offset - 1;
    const endIdx = Math.min(totalLines, startIdx + limit);
    for (let i = startIdx; i < endIdx; i++) {
      if (!page.append(`${i + 1}: ${lines[i]}`)) break;
    }
    return {
      ok: true,
      spillId: id,
      content: page.rows.join('\n'),
      totalLines,
      totalBytes,
      offset,
      limit,
      truncated: page.truncated || endIdx < totalLines,
    };
  }

  private pruneAgentDir(dir: string, full: string, size: number, now: number): void {
    // Bound the cache and periodically reconcile external changes. Between scans
    // each write appends once and only touches disk again for actual evictions.
    try {
      let state = this.directories.get(dir);
      if (!state || now - state.scannedAt >= 60_000) {
        const files = fs.readdirSync(dir)
          .filter((name) => name.endsWith('.txt'))
          .map((name) => {
            const file = path.join(dir, name);
            const { mtimeMs, size } = fs.lstatSync(file);
            return { file, mtimeMs, size };
          })
          .sort((a, b) => a.mtimeMs - b.mtimeMs);
        state = {
          entries: new Map(files.map((entry) => [entry.file, entry])),
          totalBytes: files.reduce((sum, e) => sum + e.size, 0),
          scannedAt: now,
        };
        if (this.directories.size >= 64) this.directories.delete(this.directories.keys().next().value!);
        this.directories.set(dir, state);
      } else {
        // A removed file may have just been recreated with the same content ID.
        const previous = state.entries.get(full);
        if (previous) state.entries.delete(full);
        state.entries.set(full, { mtimeMs: now, size });
        state.totalBytes += size - (previous?.size ?? 0);
      }
      for (const [file, oldest] of state.entries) {
        const expired = this.maxAgeMs > 0 && now - oldest.mtimeMs > this.maxAgeMs;
        if (!expired && state.entries.size <= this.maxFilesPerAgent && state.totalBytes <= this.maxBytesPerAgent) break;
        fs.rmSync(file, { force: true });
        state.entries.delete(file);
        state.totalBytes -= oldest.size;
      }
    } catch {
      this.directories.delete(dir); // Retry with a fresh disk inventory on the next write.
    }
  }
}
