import { truncateHeadTailUtf16Safe } from '../util/text-safe.js';

const ENTRY_FIELDS = ['name', 'type', 'size', 'mode', 'mtimeMs'];
export const WORKSPACE_PREVIEW_BYTES = 4096;

export interface WorkspaceRows {
  header: Record<string, unknown>;
  field: 'matches' | 'entries';
  rows: unknown[];
}

/** Compact successful file receipts only on the model wire, including replay.
 * Single calls already identify the file. Keep read digests for explicit
 * preconditions, and leave the original evidence in the guard and transcript. */
export function workspaceFileView(tool: string | undefined, raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const result = raw as Record<string, unknown>;
  if (result.error || result.ok === false) return raw;

  if (tool === 'box_read_file' && typeof result.content === 'string' && typeof result.path === 'string') {
    const { path, ...read } = result;
    // A range ending at EOF is still a partial read. Retain the byte range
    // and scope so a chunk digest cannot be mistaken for a whole-file hash.
    if (read.offset !== 0 || read.eof !== true || read.sha256Scope || read.length !== read.size) return read;
    const { offset, length, size, eof, ...whole } = read;
    return whole;
  }
  if (tool === 'box_edit_file' && result.ok === true && typeof result.replacements === 'number') {
    const { path, sha256, ...receipt } = result;
    return receipt;
  }
  // Both Host and boxd return chunk metadata for a single whole-file write.
  // Leave partial writes and contradictory whole-file evidence intact.
  if (tool === 'box_write_file' && typeof result.path === 'string' && result.offset === 0 &&
      typeof result.written === 'number' && result.written >= 0 && result.written === result.size &&
      typeof result.sha256 === 'string' && (result.fileSha256 === undefined || result.fileSha256 === result.sha256)) {
    const { path, offset, size, sha256, fileSha256, ...receipt } = result;
    return { ok: true, ...receipt };
  }

  const field = tool === 'box_apply_patch' ? 'filesChanged' : 'files';
  const files = result[field];
  if (!Array.isArray(files) || !files.length) return raw;
  // Preserve ordered, byte-verifiable batch receipts. Mixed and spilled
  // reads keep every flag and handle, including those of successful siblings.
  if (tool === 'box_read_files' && files.every(f => f?.ok === true && f.truncated === false)) {
    return { ...result, files: files.map(({ truncated, ...file }) => file) };
  }
  if ((tool === 'box_apply_edits' || tool === 'box_apply_patch') && result.ok === true &&
      files.every(f => typeof f?.sha256 === 'string')) {
    return { ...result, [field]: files.map(({ sha256, ...file }) => file) };
  }
  return raw;
}

/** Spill the file text itself so line offsets and anchored searches work.
 * The preview preserves the byte range even when a suffix ends at EOF. */
export function workspaceReadSpill(tool: string | undefined, raw: unknown) {
  if (tool !== 'box_read_file' || !raw || typeof raw !== 'object') return;
  const result = raw as Record<string, unknown>;
  const { content, offset, length, size, eof, sha256 } = result;
  if (result.error || result.ok === false || typeof result.path !== 'string' || typeof content !== 'string' ||
      typeof offset !== 'number' || typeof length !== 'number' || typeof size !== 'number' || typeof eof !== 'boolean') return;
  const partial = offset !== 0 || !eof || length !== size || result.sha256Scope === 'chunk';
  const preview = (spillId: string) => {
    const meta = {
      truncated: true, spillId, read: 'ReadSpilledOutput', size, sha256,
      ...(partial ? {
        offset, length, eof, sha256Scope: 'chunk',
        hint: 'Spill covers this byte range only. Search the whole file with box_grep.',
      } : {}),
    };
    // Count escaped JSON bytes, including control characters and multibyte text.
    for (let chars = 1024; chars > 0; chars >>= 1) {
      const sample = truncateHeadTailUtf16Safe(content, chars, chars, '…[clipped]…');
      const wire = JSON.stringify({ ...meta, preview: sample });
      if (Buffer.byteLength(wire) <= WORKSPACE_PREVIEW_BYTES) return wire;
    }
    return JSON.stringify(meta);
  };
  return { text: content, preview };
}

/** Model view only. The tool runner, filesystem guards and transcript retain
 * the exact result. */
export function workspaceRows(tool: string | undefined, raw: unknown): WorkspaceRows | undefined {
  if (!raw || typeof raw !== 'object') return;
  const result = raw as Record<string, unknown>;
  if (typeof result.path !== 'string' || !result.path || result.error || result.ok === false) return;

  if (tool === 'box_grep' || tool === 'box_glob') {
    const { matches, ...header } = result;
    if (result.ok !== true || !Array.isArray(matches) || !matches.every(m => typeof m === 'string')) return;
    // Strip only complete path components. BSD grep -r includes an absolute
    // filename even for one file. Normalize that case to bare numbered lines.
    const root = result.path;
    const separator = /^(?:[A-Za-z]:\\|\\\\)/.test(root) ? '\\' : '/';
    const prefix = root.endsWith(separator) ? root : root + separator;
    const filePrefix = tool === 'box_grep' && (root.startsWith('/') || separator === '\\') ? root + ':' : undefined;
    const rows = matches.map(line => {
      if (filePrefix && line.startsWith(filePrefix)) {
        const numbered = line.slice(filePrefix.length);
        if (/^\d+:/.test(numbered)) return numbered;
      }
      if (!line.startsWith(prefix)) return line;
      header.matchesRelativeToPath = true;
      return line.slice(prefix.length);
    });
    return { header, field: 'matches', rows };
  }

  if (tool === 'box_list_files') {
    const { entries, ...header } = result;
    // Both boxd and Host return the same stat fields. Name the columns once,
    // keeping permissions, timestamps and file types available to the model.
    if (!Array.isArray(entries) || entries.length < 2 || !entries.every(e =>
      e && typeof e === 'object' && Object.keys(e).length === ENTRY_FIELDS.length &&
      ENTRY_FIELDS.every(k => Object.hasOwn(e, k)))) return;
    return { header: { ...header, entryFields: ENTRY_FIELDS }, field: 'entries',
      rows: entries.map(e => ENTRY_FIELDS.map(k => e[k])) };
  }
}

/** One JSON value per physical line lets ReadSpilledOutput page or grep the
 * complete result. Give the model complete rows from both ends when possible. */
export function workspaceSpill({ header, field, rows }: WorkspaceRows) {
  const lines = rows.map(row => JSON.stringify(row));
  const text = [JSON.stringify(header), ...lines].join('\n');
  const preview = (spillId: string) => {
    const info = {
      truncated: true, ...(header.truncated === true ? { sourceTruncated: true } : {}),
      spillId, spillRows: rows.length, read: 'ReadSpilledOutput',
    };
    const meta = { ...header, ...info, [field]: [] };
    const available = WORKSPACE_PREVIEW_BYTES - Buffer.byteLength(JSON.stringify(meta));
    // A pattern or base directory can itself exceed the preview budget.
    if (available <= 0) return JSON.stringify({ ...info, [field]: [] });
    const head: unknown[] = [];
    const tail: unknown[] = [];
    let remaining = available;
    for (let i = 0; i < rows.length; i++) {
      const fromEnd = i % 2 === 1;
      const index = fromEnd ? rows.length - 1 - Math.floor(i / 2) : i / 2;
      let row = rows[index];
      let cost = Buffer.byteLength(lines[index]!) + 1;
      if (cost > available / 2 && typeof row === 'string') {
        row = truncateHeadTailUtf16Safe(row, 256, 128, '…[clipped]…');
        cost = Buffer.byteLength(JSON.stringify(row)) + 1;
      }
      if (cost > remaining) break;
      remaining -= cost;
      (fromEnd ? tail : head).push(row);
    }
    return JSON.stringify({ ...meta, [field]: [...head, ...tail.reverse()] });
  };
  return { text, preview };
}
