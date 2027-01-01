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
const SPILL_STREAM_HIGH_WATER_MARK = 64 * 1024;
const MAX_GREP_QUERY_CHARS = 256;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readRegexQuantifier(
  pattern: string,
  index: number,
): { len: number; isAnyQuantifier: boolean; isRepeating: boolean; isUnbounded: boolean } | null {
  const ch = pattern[index];
  if (ch === '*' || ch === '+' || ch === '?') {
    const lazy = pattern[index + 1] === '?' ? 1 : 0;
    const unbounded = ch === '*' || ch === '+';
    return { len: 1 + lazy, isAnyQuantifier: true, isRepeating: unbounded, isUnbounded: unbounded };
  }
  if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index));
    if (match) {
      const min = Number(match[1]);
      const maxStr = match[2];
      const max = maxStr === undefined ? min : maxStr === '' ? Infinity : Number(maxStr);
      const lazy = pattern[index + match[0].length] === '?' ? 1 : 0;
      return {
        len: match[0].length + lazy,
        isAnyQuantifier: max > 1 || min !== max,
        isRepeating: max > 1,
        isUnbounded: max === Infinity,
      };
    }
  }
  return null;
}

const DISJOINT_ATOM_PAIRS = new Set([
  '\\w|\\s',
  '\\s|\\w',
  '\\d|\\s',
  '\\s|\\d',
  '\\w|\\W',
  '\\W|\\w',
  '\\d|\\D',
  '\\D|\\d',
  '\\s|\\S',
  '\\S|\\s',
]);

function recordUnboundedQuantifier(atoms: string[], atom: string): boolean {
  if (atoms.length >= 2) return true;
  if (atoms.length === 1 && !DISJOINT_ATOM_PAIRS.has(`${atoms[0]!}|${atom}`)) {
    return true;
  }
  atoms.push(atom);
  return false;
}

interface RegexFrame {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  hasUnbounded: boolean;
  unboundedAtoms: string[];
  lastAtom: string | null;
}

function hasRegexDosHazard(pattern: string): boolean {
  const stack: RegexFrame[] = [
    { hasQuantifier: false, hasAlternation: false, hasUnbounded: false, unboundedAtoms: [], lastAtom: null },
  ];
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    const top = stack[stack.length - 1]!;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) return false;
      if (!inCharClass) {
        if ((next >= '1' && next <= '9') || next === 'k') return true;
        top.lastAtom = `\\${next}`;
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        top.lastAtom = 'CLASS';
      }
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({
        hasQuantifier: false,
        hasAlternation: false,
        hasUnbounded: false,
        unboundedAtoms: [],
        lastAtom: null,
      });
      if (pattern[i + 1] === '?') {
        const rest = pattern.slice(i + 2);
        if (rest.startsWith('<=') || rest.startsWith('<!')) i += 3;
        else if (rest.startsWith(':') || rest.startsWith('=') || rest.startsWith('!')) i += 2;
        else if (rest.startsWith('<')) {
          const close = pattern.indexOf('>', i + 3);
          if (close !== -1) i = close;
        }
      }
      continue;
    }
    if (ch === '|') {
      top.hasAlternation = true;
      top.unboundedAtoms = [];
      top.lastAtom = null;
      continue;
    }
    if (ch === ')') {
      if (stack.length <= 1) return false;
      const group = stack.pop()!;
      const parent = stack[stack.length - 1]!;
      const quant = readRegexQuantifier(pattern, i + 1);
      if (quant) {
        if (quant.isRepeating && (group.hasQuantifier || group.hasAlternation)) return true;
        i += quant.len;
      }
      if (group.hasQuantifier || quant?.isAnyQuantifier) {
        parent.hasQuantifier = true;
      }
      if (group.hasUnbounded || quant?.isUnbounded) {
        parent.hasUnbounded = true;
        if (recordUnboundedQuantifier(parent.unboundedAtoms, 'GROUP')) return true;
      }
      parent.lastAtom = 'GROUP';
      continue;
    }
    const quant = readRegexQuantifier(pattern, i);
    if (quant) {
      if (quant.isAnyQuantifier) {
        top.hasQuantifier = true;
      }
      if (quant.isRepeating && quant.isUnbounded) {
        top.hasUnbounded = true;
        if (recordUnboundedQuantifier(top.unboundedAtoms, top.lastAtom ?? 'UNKNOWN')) return true;
      }
      top.lastAtom = null;
      i += quant.len - 1;
      continue;
    }
    top.lastAtom = ch;
  }
  return false;
}

/** Compile a grep query into a RegExp, falling back to literal matching on ReDoS hazards or syntax errors. */
export function compileSafeGrepRegex(grepQuery: string, caseInsensitive?: boolean): RegExp {
  const flags = caseInsensitive === false ? 'g' : 'gi';
  const query = String(grepQuery ?? '');
  if (query.length > MAX_GREP_QUERY_CHARS || hasRegexDosHazard(query)) {
    return new RegExp(escapeRegExp(query.slice(0, MAX_GREP_QUERY_CHARS)), flags);
  }
  try {
    return new RegExp(query, flags);
  } catch {
    return new RegExp(escapeRegExp(query), flags);
  }
}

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

const GREP_CONTEXT = 250;

function grepContext(match: string): number {
  // A code unit costs at most six bytes escaped. For large regex matches,
  // give up surrounding context before cutting into the actual match.
  if ((match.length + 2 * GREP_CONTEXT) * 6 + 32 <= SPILL_PAGE_BYTES) return GREP_CONTEXT;
  if (match.length >= SPILL_PAGE_BYTES) return 0;
  const available = SPILL_PAGE_BYTES - 32 - Buffer.byteLength(JSON.stringify(match));
  return Math.max(0, Math.min(GREP_CONTEXT, Math.floor(available / 12)));
}

export interface SpillReadOptions {
  offset?: number;
  limit?: number;
  grep?: string;
  caseInsensitive?: boolean;
}

function normalizeLimit(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 200;
  return Math.max(1, Math.min(500, Math.floor(raw)));
}

function normalizeOffset(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 1;
  return Math.max(1, Math.floor(raw));
}

function alignUtf16Index(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const code = text.charCodeAt(index);
  if (code >= 0xdc00 && code <= 0xdfff) {
    const prev = text.charCodeAt(index - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) return index - 1;
  }
  return index;
}

function createGrepProcessor(
  page: SpillPage,
  grepQuery: string,
  limit: number,
  caseInsensitive?: boolean,
) {
  const re = compileSafeGrepRegex(grepQuery, caseInsensitive);
  let matchCount = 0;
  let full = false;
  const processLineSegment = (
    segment: string,
    lineNum: number,
    opts: {
      hasPrefix: boolean;
      hasSuffix: boolean;
      searchStartOffset: number;
      scanLimit: number;
      alreadyMatched: boolean;
    },
  ): { matched: boolean; lastEmittedEnd: number } => {
    re.lastIndex = opts.searchStartOffset;
    const first = re.exec(segment);
    if (!first || (opts.hasSuffix && first.index >= opts.scanLimit)) {
      return { matched: false, lastEmittedEnd: opts.scanLimit };
    }
    if (!opts.alreadyMatched) {
      matchCount++; // Preserve grep's count of matching physical lines.
    }
    if (full || page.rows.length >= limit) {
      page.truncated = true;
      return { matched: true, lastEmittedEnd: opts.scanLimit };
    }
    let hit: RegExpExecArray | null = first;
    let lastEmittedEnd = opts.scanLimit;
    while (hit && (!opts.hasSuffix || hit.index < opts.scanLimit)) {
      const context = grepContext(hit[0]);
      const start = Math.max(0, hit.index - context);
      let end = hit.index + hit[0].length + context;
      while (end < segment.length && end - start < SPILL_READ_MAX_BYTES) {
        if (!hit[0].length) re.lastIndex++; // zero-width regex
        hit = re.exec(segment);
        if (!hit || hit.index - GREP_CONTEXT > end) break;
        end = hit.index + hit[0].length + GREP_CONTEXT;
      }
      const left = sliceEndUtf16Safe(segment, segment.length - start);
      const text = truncateUtf16Safe(left, end - (segment.length - left.length));
      const needPrefix = opts.hasPrefix || start > 0;
      const needSuffix = opts.hasSuffix || end < segment.length;
      const window = `${needPrefix ? '…' : ''}${text}${needSuffix ? '…' : ''}`;
      lastEmittedEnd = Math.max(lastEmittedEnd, Math.min(segment.length, end));
      if (page.rows.length >= limit || !page.append(`${lineNum}: ${window}`)) {
        full = page.truncated = true;
        break;
      }
      if (window !== segment) page.truncated = true;
      if (end >= segment.length || end - start >= SPILL_READ_MAX_BYTES) break;
    }
    return { matched: true, lastEmittedEnd };
  };
  return {
    processLine(line: string, lineNum: number) {
      processLineSegment(line, lineNum, {
        hasPrefix: false,
        hasSuffix: false,
        searchStartOffset: 0,
        scanLimit: line.length,
        alreadyMatched: false,
      });
    },
    processLineSegment,
    isFull: () => full || page.rows.length >= limit,
    getMatchCount: () => matchCount,
  };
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

  private compressedPreviewPathFromSpillFile(file: string): string {
    return file.endsWith('.txt') ? `${file.slice(0, -4)}.compressed.json` : `${file}.compressed.json`;
  }

  saveCompressedPreview(agentId: string, spillId: string, preview: string, isError: boolean): void {
    const id = String(spillId ?? '').trim();
    if (!SPILL_ID_RE.test(id) || !preview) return;
    const dir = this.agentDir(agentId);
    const candidate = path.resolve(dir, `${id}.compressed.json`);
    if (!candidate.startsWith(dir + path.sep)) return;
    const spillTxt = path.resolve(dir, `${id}.txt`);
    const spillStat = fs.lstatSync(spillTxt, { throwIfNoEntry: false });
    if (!spillStat || spillStat.isSymbolicLink() || !spillStat.isFile()) return;
    fs.mkdirSync(dir, { recursive: true });
    const existing = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink() || (existing && !existing.isFile())) return;
    fs.writeFileSync(candidate, JSON.stringify({ isError: Boolean(isError), preview }), 'utf8');
  }

  /** Read-only: replaying a compressed summary must never write or recreate files. */
  findCompressedPreview(agentId: string, spillId: string, isError: boolean): string | undefined {
    const id = String(spillId ?? '').trim();
    if (!SPILL_ID_RE.test(id)) return undefined;
    const dir = this.agentDir(agentId);
    if (!fs.existsSync(dir)) return undefined;
    const candidate = path.resolve(dir, `${id}.compressed.json`);
    if (!candidate.startsWith(dir + path.sep)) return undefined;
    const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return undefined;
    try {
      const realDir = fs.realpathSync(dir);
      const realCandidate = fs.realpathSync(candidate);
      if (!realCandidate.startsWith(realDir + path.sep)) return undefined;
      const parsed = JSON.parse(fs.readFileSync(realCandidate, 'utf8')) as {
        isError?: unknown;
        preview?: unknown;
      };
      if (parsed.isError !== Boolean(isError)) return undefined;
      if (typeof parsed.preview !== 'string' || !parsed.preview) return undefined;
      return parsed.preview;
    } catch {
      return undefined;
    }
  }

  formatPreview(
    rawText: string,
    record: SpillRecord,
    opts: { headChars?: number; tailChars?: number } = {},
  ): string {
    const headChars = Math.max(200, opts.headChars ?? 3_000);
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
    opts: SpillReadOptions = {},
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
    const limit = normalizeLimit(opts.limit);

    const grepQuery = typeof opts.grep === 'string' && opts.grep.length > 0 ? opts.grep : '';
    if (grepQuery) {
      const grep = createGrepProcessor(page, grepQuery, limit, opts.caseInsensitive);
      for (let i = 0; i < lines.length; i++) {
        grep.processLine(lines[i]!, i + 1);
      }
      return {
        ok: true,
        spillId: id,
        content: page.rows.join('\n'),
        totalLines,
        totalBytes,
        matchCount: grep.getMatchCount(),
        truncated: page.truncated,
      };
    }

    const offset = normalizeOffset(opts.offset);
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

  async readAsync(
    agentId: string,
    spillId: string,
    opts: SpillReadOptions = {},
  ): Promise<SpillReadResult> {
    const id = String(spillId ?? '').trim();
    if (!SPILL_ID_RE.test(id)) {
      return { ok: false, spillId: id, error: 'Invalid spillId format' };
    }
    const dir = this.agentDir(agentId);
    let realDir: string;
    try {
      realDir = await fs.promises.realpath(dir);
    } catch {
      return { ok: false, spillId: id, error: `Spilled output not found: ${id}` };
    }
    const candidate = path.resolve(dir, `${id}.txt`);
    if (!candidate.startsWith(dir + path.sep)) {
      return { ok: false, spillId: id, error: `Spilled output not found: ${id}` };
    }
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(candidate);
    } catch {
      return { ok: false, spillId: id, error: `Spilled output not found: ${id}` };
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, spillId: id, error: 'Invalid spilled output entry' };
    }
    let realCandidate: string;
    try {
      realCandidate = await fs.promises.realpath(candidate);
    } catch {
      return { ok: false, spillId: id, error: `Spilled output not found: ${id}` };
    }
    if (!realCandidate.startsWith(realDir + path.sep)) {
      return { ok: false, spillId: id, error: 'Access denied to spilled output path' };
    }

    const totalBytes = st.size;
    const page = new SpillPage();
    const limit = normalizeLimit(opts.limit);
    const grepQuery = typeof opts.grep === 'string' && opts.grep.length > 0 ? opts.grep : '';
    const stream = fs.createReadStream(realCandidate, {
      encoding: 'utf8',
      highWaterMark: SPILL_STREAM_HIGH_WATER_MARK,
    });

    if (grepQuery) {
      const grep = createGrepProcessor(page, grepQuery, limit, opts.caseInsensitive);
      const grepOverlap = Math.floor(SPILL_READ_MAX_BYTES / 2);
      let lineIdx = 0;
      let carry = '';
      let lineTrimmed = false;
      let lineMatched = false;
      let searchStartOffset = 0;
      try {
        for await (const chunk of stream as AsyncIterable<string>) {
          let pos = 0;
          while (true) {
            const nl = chunk.indexOf('\n', pos);
            if (nl === -1) {
              if (lineMatched && grep.isFull()) {
                carry = '';
                lineTrimmed = true;
                searchStartOffset = 0;
                break;
              }
              carry = carry ? carry + chunk.slice(pos) : chunk.slice(pos);
              if (carry.length > SPILL_READ_MAX_BYTES) {
                const scanLimit = alignUtf16Index(carry, carry.length - grepOverlap);
                if (scanLimit > searchStartOffset) {
                  const res = grep.processLineSegment(carry, lineIdx + 1, {
                    hasPrefix: lineTrimmed,
                    hasSuffix: true,
                    searchStartOffset,
                    scanLimit,
                    alreadyMatched: lineMatched,
                  });
                  if (res.matched) lineMatched = true;
                  if (lineMatched && grep.isFull()) {
                    carry = '';
                    lineTrimmed = true;
                    searchStartOffset = 0;
                    break;
                  }
                  const nextScanStart = alignUtf16Index(carry, Math.max(scanLimit, res.lastEmittedEnd));
                  const keepFrom = alignUtf16Index(carry, Math.max(0, nextScanStart - GREP_CONTEXT));
                  carry = carry.slice(keepFrom);
                  lineTrimmed = lineTrimmed || keepFrom > 0;
                  searchStartOffset = Math.max(0, nextScanStart - keepFrom);
                } else {
                  const keepFrom = alignUtf16Index(carry, carry.length - SPILL_READ_MAX_BYTES);
                  carry = carry.slice(keepFrom);
                  lineTrimmed = lineTrimmed || keepFrom > 0;
                  searchStartOffset = Math.max(0, searchStartOffset - keepFrom);
                }
              }
              break;
            }
            const slice = chunk.slice(pos, nl);
            if (!(lineMatched && grep.isFull())) {
              const line = carry ? carry + slice : slice;
              grep.processLineSegment(line, lineIdx + 1, {
                hasPrefix: lineTrimmed,
                hasSuffix: false,
                searchStartOffset,
                scanLimit: line.length,
                alreadyMatched: lineMatched,
              });
            }
            carry = '';
            lineTrimmed = false;
            lineMatched = false;
            searchStartOffset = 0;
            pos = nl + 1;
            lineIdx++;
          }
        }
      } finally {
        stream.destroy();
      }
      if (!(lineMatched && grep.isFull())) {
        grep.processLineSegment(carry, lineIdx + 1, {
          hasPrefix: lineTrimmed,
          hasSuffix: false,
          searchStartOffset,
          scanLimit: carry.length,
          alreadyMatched: lineMatched,
        });
      }
      const totalLines = lineIdx + 1;
      return {
        ok: true,
        spillId: id,
        content: page.rows.join('\n'),
        totalLines,
        totalBytes,
        matchCount: grep.getMatchCount(),
        truncated: page.truncated,
      };
    }

    const offset = normalizeOffset(opts.offset);
    const startIdx = offset - 1;
    const endIdxTarget = startIdx + limit;
    let pageDone = false;
    let lineIdx = 0;
    let carry = '';
    let carryCapped = false;
    try {
      for await (const chunk of stream as AsyncIterable<string>) {
        let pos = 0;
        if (!pageDone) {
          while (true) {
            const nl = chunk.indexOf('\n', pos);
            if (nl === -1) {
              if (lineIdx >= startIdx && !carryCapped) {
                carry = carry ? carry + chunk.slice(pos) : chunk.slice(pos);
                if (carry.length > SPILL_READ_MAX_BYTES) {
                  carry = truncateUtf16Safe(carry, SPILL_READ_MAX_BYTES);
                  carryCapped = true;
                }
              }
              pos = chunk.length;
              break;
            }
            if (lineIdx >= startIdx) {
              const line = carryCapped ? carry : carry ? carry + chunk.slice(pos, nl) : chunk.slice(pos, nl);
              carry = '';
              carryCapped = false;
              if (!page.append(`${lineIdx + 1}: ${line}`)) {
                pageDone = true;
                lineIdx++;
                pos = nl + 1;
                break;
              }
            }
            lineIdx++;
            pos = nl + 1;
            if (lineIdx >= endIdxTarget) {
              pageDone = true;
              break;
            }
          }
        }
        if (pageDone && pos < chunk.length) {
          let idx = chunk.indexOf('\n', pos);
          while (idx !== -1) {
            lineIdx++;
            idx = chunk.indexOf('\n', idx + 1);
          }
        }
      }
    } finally {
      stream.destroy();
    }
    if (!pageDone && lineIdx >= startIdx && lineIdx < endIdxTarget) {
      page.append(`${lineIdx + 1}: ${carry}`);
    }
    const totalLines = lineIdx + 1;
    const endIdx = Math.min(totalLines, endIdxTarget);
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
        fs.rmSync(this.compressedPreviewPathFromSpillFile(file), { force: true });
        state.entries.delete(file);
        state.totalBytes -= oldest.size;
      }
    } catch {
      this.directories.delete(dir); // Retry with a fresh disk inventory on the next write.
    }
  }
}
