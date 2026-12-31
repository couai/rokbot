import fs from 'node:fs';
import path from 'node:path';
import { HostLocalBoxClient, type BoxClientLike } from '../../box/host-local-box.js';
import { withPathMutationLocks } from '../../box/local/files.js';
import { detectHostSecretScanCommand, resolveHostSandboxMode } from '../../box/os-sandbox.js';
import { isBoxVisionImageExtension, isRichDocumentExtension } from '../../util/doc-extract.js';
import { getDecryptedEnvForAgent } from '../../storage/vault.js';
import { uuid } from '../../util/ids.js';
import { scrubSecrets } from '../../util/vault-crypto.js';
import { capturePreWriteSnapshot, sha256Buffer } from '../engine/fs-guard.js';
import { containsSensitiveCredential } from '../engine/memory-guard.js';
import type { ToolExecutionResult, ToolExecOpts, ToolRunnerAccess } from './types.js';

const MAX_FILES = 10;
const READ_BYTES = 1024 * 1024;
const EDIT_BYTES = 2 * READ_BYTES;
// Keep each spill ID in the live tool result, without a second spill of the JSON envelope.
const OUTPUT_BYTES = 32 * 1024;
const MAX_PATH_JSON_BYTES = 2048;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class BatchError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

function failure(err: unknown) {
  // Boxd/OS errors can contain local paths or remote response details.
  return err instanceof BatchError ? err.message : 'Workspace file operation failed or access denied';
}

function assertSafeText(text: string, secrets: readonly string[]) {
  if (containsSensitiveCredential(text) || scrubSecrets(text, secrets) !== text) {
    throw new BatchError('Credential material is forbidden in batch file operations');
  }
}

function checkedName(input: unknown, secrets: readonly string[]): string {
  if (typeof input !== 'string' || !input.trim() || input.trim() !== input ||
      Buffer.byteLength(JSON.stringify(input)) > MAX_PATH_JSON_BYTES || /[\x00-\x1f]/.test(input)) {
    throw new BatchError('Invalid file path');
  }
  assertSafeText(input, secrets);
  return input;
}

function workspacePath(client: HostLocalBoxClient, name: string): string {
  const normalized = name.replace(/\\/g, '/');
  if (normalized.split('/').includes('..') || detectHostSecretScanCommand(`cat ${normalized}`).blocked ||
      /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.ssh|\.aws|\.npmrc|\.vault-key|\.netrc)(?:\/|$)/i.test(normalized)) {
    throw new BatchError('Workspace path forbidden');
  }
  return client.resolveWorkspaceFile(name);
}

interface FileState { existed: boolean; data?: Buffer; sha256?: string; eof: true }

const BATCH_AUDIO_EXTS = new Set([
  '.mp3', '.wav', '.m4a', '.ogg', '.opus', '.flac', '.aac', '.weba', '.webm', '.3gp', '.amr', '.mp4', '.mov', '.mkv', '.avi', '.m4v',
]);

async function readState(client: HostLocalBoxClient, target: string, limit: number): Promise<FileState> {
  try {
    const chunk = await client.readFileChunk(target, 0, limit, true);
    if (!chunk.eof || chunk.size > limit) {
      const ext = path.extname(target).toLowerCase();
      const headBuf = typeof chunk.data === 'string' && chunk.data ? Buffer.from(chunk.data, 'base64').subarray(0, 32) : Buffer.alloc(0);
      const classErr = classifyBinaryFormatError(ext, headBuf);
      if (classErr) {
        if ((headBuf.length >= 5 && headBuf.subarray(0, 5).toString('latin1') === '%PDF-') || (ext && isRichDocumentExtension(ext))) {
          throw new BatchError(`Document exceeds ${limit / READ_BYTES} MiB batch limit; use doc_extract_text with the attachment host path from ListAttachments.path.`);
        }
        if (ext && isBoxVisionImageExtension(ext)) {
          throw new BatchError(`Image file exceeds ${limit / READ_BYTES} MiB batch limit; use box_read_file to inspect it.`);
        }
        if (BATCH_AUDIO_EXTS.has(ext)) {
          throw new BatchError(`Audio/media file exceeds ${limit / READ_BYTES} MiB batch limit; use TranscribeAudio with the attachment host path from ListAttachments.path.`);
        }
        throw new BatchError(`Binary file exceeds ${limit / READ_BYTES} MiB batch limit.`);
      }
      const hint = limit === READ_BYTES ? ' Search with box_grep or use box_read_file with byte offsets.' : '';
      throw new BatchError(`File exceeds ${limit / READ_BYTES} MiB batch limit.${hint}`);
    }
    const data = Buffer.from(chunk.data, 'base64');
    if (chunk.path !== target || data.length !== chunk.size || chunk.sha256 !== sha256Buffer(data)) {
      throw new BatchError('File changed or incomplete read');
    }
    return { existed: true, data, sha256: chunk.sha256, eof: true };
  } catch (err) {
    // Do not classify errors by matching attacker-controlled path text.
    const code = (err as { code?: string })?.code;
    if (code === 'not_found' || code === 'file_not_found' || code === 'ENOENT') return { existed: false, eof: true };
    throw err;
  }
}

function classifyBinaryFormatError(ext: string, data: Buffer): BatchError | null {
  const isPdfMagic = data.length >= 5 && data.subarray(0, 5).toString('latin1') === '%PDF-';
  const isZipMagic =
    data.length >= 4 &&
    data[0] === 0x50 &&
    data[1] === 0x4b &&
    ((data[2] === 0x03 && data[3] === 0x04) || (data[2] === 0x05 && data[3] === 0x06) || (data[2] === 0x07 && data[3] === 0x08));
  const isSqliteMagic = data.length >= 16 && data.subarray(0, 16).toString('latin1') === 'SQLite format 3\0';
  if (isPdfMagic || (ext && isRichDocumentExtension(ext))) {
    return new BatchError('Expected a UTF-8 text file; for uploaded documents use doc_extract_text with the attachment host path from ListAttachments.path');
  }
  if (ext && isBoxVisionImageExtension(ext)) {
    return new BatchError('Expected a UTF-8 text file; use box_read_file to inspect PNG, JPEG, WebP, or GIF image files');
  }
  if (['.heic', '.avif', '.bmp', '.tiff', '.tif', '.ico'].includes(ext)) {
    return new BatchError('Expected a UTF-8 text file; convert unsupported image formats (.heic/.avif/.bmp) to PNG or JPEG before inspecting with box_read_file');
  }
  if (BATCH_AUDIO_EXTS.has(ext)) {
    return new BatchError('Expected a UTF-8 text file; for uploaded audio use TranscribeAudio with the attachment host path from ListAttachments.path');
  }
  if (isSqliteMagic || ['.sqlite', '.db', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.bin', '.exe', '.dmg'].includes(ext) || isZipMagic) {
    return new BatchError('Expected a UTF-8 text file, but received a binary/archive file');
  }
  return null;
}

function safeContent(data: Buffer, secrets: readonly string[], fileName?: string) {
  const ext = fileName ? path.extname(fileName).toLowerCase() : '';
  // Reject binary/media/document formats and magic headers BEFORE UTF-8 decoding (even when bytes happen to be ASCII-valid, e.g. AMR/WAV).
  if (ext && (isBoxVisionImageExtension(ext) || isRichDocumentExtension(ext) || BATCH_AUDIO_EXTS.has(ext) ||
      ['.heic', '.avif', '.bmp', '.tiff', '.tif', '.ico', '.sqlite', '.db', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.bin', '.exe', '.dmg'].includes(ext))) {
    const extErr = classifyBinaryFormatError(ext, data);
    if (extErr) throw extErr;
  }
  const hasEarlyBinaryMagic =
    (data.length >= 5 && data.subarray(0, 5).toString('latin1') === '%PDF-') ||
    (data.length >= 16 && data.subarray(0, 16).toString('latin1') === 'SQLite format 3\0') ||
    (data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && ((data[2] === 0x05 && data[3] === 0x06) || (data[2] === 0x03 && data[3] === 0x04)));
  if (hasEarlyBinaryMagic) {
    const earlyBinaryErr = classifyBinaryFormatError(ext, data);
    if (earlyBinaryErr) throw earlyBinaryErr;
  }
  if (data.includes(0)) {
    throw classifyBinaryFormatError(ext, data) ?? new BatchError('Expected a UTF-8 text file, but received binary data with NUL bytes');
  }
  let value: string;
  try { value = decoder.decode(data); }
  catch {
    throw classifyBinaryFormatError(ext, data) ?? new BatchError('Expected a UTF-8 text file');
  }
  assertSafeText(value, secrets);
  return value;
}

interface Context {
  runner: ToolRunnerAccess;
  client: HostLocalBoxClient;
  agent: string;
  secrets: readonly string[];
  opts?: ToolExecOpts;
}

const READ_FILES_GLOB_RE = /[*?]/;
const GLOB_SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.next']);
const MAX_GLOB_DIRS = 64;
const MAX_GLOB_ENTRIES = 2000;
const GLOB_YIELD_INTERVAL = 16;
const MAX_GLOB_WILDCARDS = 12;

function normalizeGlobPattern(glob: string): string {
  return glob
    .replace(/\*{3,}/g, '**')
    .replace(/(^|\/)\*\*(?:\/\*\*)+(?=\/|$)/g, '$1**');
}

export function globPatternToRegExp(glob: string): RegExp {
  const collapsed = normalizeGlobPattern(glob);
  const segs = collapsed.split('/');
  let wildcardCount = 0;
  for (const seg of segs) {
    if (seg === '**') {
      wildcardCount += 1;
    } else {
      const normSeg = seg.replace(/\*{2,}/g, '*');
      for (let i = 0; i < normSeg.length; i++) {
        if (normSeg[i] === '*' || normSeg[i] === '?') wildcardCount += 1;
      }
    }
    if (wildcardCount > MAX_GLOB_WILDCARDS) {
      throw new BatchError('Glob pattern exceeds maximum wildcard limit');
    }
  }

  let nextGroup = 1;
  const chunkToRe = (chunk: string) => {
    let out = '';
    for (const ch of chunk) {
      if (ch === '?') out += '[^/]';
      else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return out;
  };
  const compileSegment = (seg: string) => {
    const norm = seg.replace(/\*{2,}/g, '*');
    const parts = norm.split('*');
    if (parts.length === 1) return chunkToRe(parts[0]!);
    let out = chunkToRe(parts[0]!);
    for (let i = 1; i < parts.length - 1; i++) {
      const g = nextGroup++;
      out += `(?=([^/]*?${chunkToRe(parts[i]!)}))\\${g}`;
    }
    out += `[^/]*${chunkToRe(parts[parts.length - 1]!)}`;
    return out;
  };

  let out = '^';
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const isLast = i === segs.length - 1;
    if (seg === '**') {
      if (isLast) {
        out += '(?:[^/]+/)*[^/]*';
      } else {
        const nextDS = segs.indexOf('**', i + 1);
        if (nextDS !== -1) {
          const g = nextGroup++;
          let mid = '';
          for (let j = i + 1; j < nextDS; j++) {
            mid += compileSegment(segs[j]!) + '/';
          }
          out += `(?=((?:[^/]+/)*?${mid}))\\${g}`;
          i = nextDS - 1;
        } else {
          out += '(?:[^/]+/)*';
        }
      }
    } else {
      out += compileSegment(seg) + (isLast ? '' : '/');
    }
  }
  out += '$';
  return new RegExp(out, 'u');
}

function normalizeDriveAndSlashes(p: string): string {
  const slashed = p.replace(/\\/g, '/');
  return /^[A-Za-z]:\//.test(slashed) ? `${slashed[0]!.toLowerCase()}${slashed.slice(1)}` : slashed;
}

const FORBIDDEN_HIDDEN_SEG_RE = /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.vault-key|\.netrc)$/i;

async function expandWorkspaceGlob(
  client: HostLocalBoxClient,
  rawPattern: string,
  secrets: readonly string[],
  limit: number,
  opts?: ToolExecOpts,
): Promise<{ matches: string[]; truncated: boolean; depthTruncated: boolean; listErrors: number }> {
  const normalized = rawPattern.replace(/\\/g, '/');
  if (/^[A-Za-z]:(?![/])/.test(normalized) ||
      normalized.split('/').includes('..') || detectHostSecretScanCommand(`cat ${normalized}`).blocked ||
      /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.ssh|\.aws|\.npmrc|\.vault-key|\.netrc)(?:\/|$)/i.test(normalized)) {
    throw new BatchError('Workspace path forbidden');
  }
  let outputPrefix = '';
  let relPattern = normalized;
  if (normalized === '/workspace') {
    return { matches: [], truncated: false, depthTruncated: false, listErrors: 0 };
  } else if (normalized.startsWith('/workspace/')) {
    outputPrefix = '/workspace/';
    relPattern = normalized.slice('/workspace/'.length);
  } else if (path.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized)) {
    const rootSlashed = client.workspaceRealRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const rootWithSlash = `${rootSlashed}/`;
    const rootCmp = normalizeDriveAndSlashes(rootWithSlash);
    const normCmp = normalizeDriveAndSlashes(normalized);
    if (normCmp === rootCmp.slice(0, -1)) {
      return { matches: [], truncated: false, depthTruncated: false, listErrors: 0 };
    }
    if (!normCmp.startsWith(rootCmp)) {
      throw new BatchError('Workspace path forbidden');
    }
    outputPrefix = rootWithSlash;
    relPattern = normalized.slice(rootCmp.length);
  }
  relPattern = relPattern.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!relPattern) return { matches: [], truncated: false, depthTruncated: false, listErrors: 0 };

  const parts = relPattern.split('/');
  const includeHidden = parts.some((seg) => seg.startsWith('.'));
  const firstGlobIdx = parts.findIndex((seg) => READ_FILES_GLOB_RE.test(seg));
  const prefixParts = firstGlobIdx > 0 ? parts.slice(0, firstGlobIdx) : [];
  const subSegments = firstGlobIdx >= 0 ? parts.slice(firstGlobIdx) : parts;
  const subPattern = normalizeGlobPattern(subSegments.join('/'));
  const re = globPatternToRegExp(subPattern);
  const normalizedSegments = subPattern.split('/');
  const recursive = normalizedSegments.includes('**');
  const segmentRes = !recursive ? normalizedSegments.map(globPatternToRegExp) : null;
  const maxDepth = recursive ? 8 : Math.max(1, normalizedSegments.length);
  const startRel = prefixParts.join('/');
  const matches: string[] = [];
  const queue: Array<{ rel: string; depth: number }> = [{ rel: startRel, depth: 0 }];
  let visitedDirs = 0;
  let visitedEntries = 0;
  let truncated = false;
  let depthTruncated = false;
  let listErrors = 0;

  while (queue.length > 0 && matches.length < limit) {
    opts?.signal?.throwIfAborted();
    if (visitedDirs >= MAX_GLOB_DIRS || visitedEntries >= MAX_GLOB_ENTRIES) {
      truncated = true;
      break;
    }
    const { rel, depth } = queue.shift()!;
    visitedDirs += 1;
    if (visitedDirs % GLOB_YIELD_INTERVAL === 0) {
      await new Promise<void>((r) => setImmediate(r));
      opts?.signal?.throwIfAborted();
    }
    let listed: Record<string, unknown>;
    try {
      listed = await client.listFiles(rel ? rel : '.', includeHidden);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code !== 'not_found' && code !== 'file_not_found' && code !== 'ENOENT') {
        listErrors += 1;
      }
      continue;
    }
    const entries = Array.isArray(listed.entries) ? listed.entries : [];
    for (const rawEntry of entries) {
      if (matches.length >= limit) break;
      if (visitedEntries >= MAX_GLOB_ENTRIES) {
        truncated = true;
        break;
      }
      visitedEntries += 1;
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const entry = rawEntry as { name?: unknown; type?: unknown };
      const entryName = typeof entry.name === 'string' ? entry.name : '';
      if (!entryName || entryName === '.' || entryName === '..') continue;
      const childRel = rel ? `${rel}/${entryName}` : entryName;
      const subRel = startRel ? childRel.slice(startRel.length + 1) : childRel;
      if (entry.type === 'file') {
        if (!re.test(subRel)) continue;
        const formatted = `${outputPrefix}${childRel}`;
        try {
          const safeFormatted = checkedName(formatted, secrets);
          workspacePath(client, safeFormatted);
          matches.push(safeFormatted);
        } catch {
          // skip blocked/unsafe files
        }
      } else if (entry.type === 'dir') {
        if (GLOB_SKIP_DIRS.has(entryName) || FORBIDDEN_HIDDEN_SEG_RE.test(entryName)) continue;
        if (depth + 1 >= maxDepth) {
          if (recursive) {
            truncated = true;
            depthTruncated = true;
          }
          continue;
        }
        if (segmentRes && depth < segmentRes.length - 1 && !segmentRes[depth]!.test(entryName)) {
          continue;
        }
        queue.push({ rel: childRel, depth: depth + 1 });
      }
    }
  }
  matches.sort((a, b) => a.localeCompare(b));
  return {
    matches: matches.slice(0, limit),
    truncated: truncated || matches.length > limit,
    depthTruncated,
    listErrors,
  };
}

function estimateFallbackEntryReserve(item: { name: string; error?: string }): number {
  const pathBytes = Buffer.byteLength(JSON.stringify(item.name));
  const errBytes = item.error ? Buffer.byteLength(JSON.stringify(item.error)) + 60 : 0;
  return pathBytes + Math.max(192, errBytes) + 1;
}

async function readFiles({ runner, client, agent, secrets, opts }: Context, paths: unknown[]) {
  const { fsGuard, toolSpills } = runner.getHooks();
  const names: Array<{ name: string; error?: string }> = [];
  let truncatedByCap = false;
  let depthTruncated = false;
  let globListErrors = 0;
  for (const raw of paths) {
    if (names.length >= MAX_FILES) {
      truncatedByCap = true;
      break;
    }
    let checked = '';
    try {
      checked = checkedName(raw, secrets);
    } catch {
      names.push({ name: '' });
      continue;
    }
    if (READ_FILES_GLOB_RE.test(checked)) {
      let literalMatch = false;
      try {
        const target = workspacePath(client, checked);
        const st = await client.statFile(target, false);
        if (st.exists === true && st.type === 'file') {
          names.push({ name: checked });
          literalMatch = true;
        }
      } catch (err) {
        if (err instanceof BatchError) {
          names.push({ name: checked, error: failure(err) });
          continue;
        }
      }
      if (literalMatch) continue;
      const capLeft = MAX_FILES - names.length;
      try {
        const expanded = await expandWorkspaceGlob(client, checked, secrets, capLeft + 1, opts);
        if (expanded.truncated || expanded.depthTruncated || expanded.listErrors > 0) truncatedByCap = true;
        if (expanded.depthTruncated) depthTruncated = true;
        if (expanded.listErrors > 0) globListErrors += expanded.listErrors;
        if (expanded.matches.length === 0) {
          const errMsg = expanded.listErrors > 0
            ? 'Glob search failed to list directory'
            : expanded.depthTruncated
              ? 'Glob search reached maximum depth before matching files'
              : expanded.truncated
                ? 'Glob search truncated before matching files'
                : 'No matching files';
          names.push({ name: checked, error: errMsg });
        } else {
          if (expanded.matches.length > capLeft) truncatedByCap = true;
          for (const hit of expanded.matches.slice(0, capLeft)) {
            names.push({ name: hit });
          }
        }
      } catch (err) {
        names.push({ name: checked, error: failure(err) });
      }
    } else {
      names.push({ name: checked });
    }
  }
  const suffixReserve = new Array<number>(names.length).fill(0);
  for (let i = names.length - 2; i >= 0; i--) {
    suffixReserve[i] = suffixReserve[i + 1]! + estimateFallbackEntryReserve(names[i + 1]!);
  }
  const baseEnvelope = {
    files: [] as unknown[],
    ...(truncatedByCap ? { truncated: true } : {}),
    ...(depthTruncated ? { depthTruncated: true } : {}),
    ...(globListErrors > 0 ? { listErrors: globListErrors } : {}),
  };
  const prefetchedTargets = new Map<number, { target: string; readPromise: Promise<FileState> }>();
  for (let i = 0; i < names.length; i++) {
    const item = names[i]!;
    if (!item.error && item.name) {
      try {
        const target = workspacePath(client, item.name);
        prefetchedTargets.set(i, { target, readPromise: readState(client, target, READ_BYTES) });
      } catch {
        // Error will be handled deterministically in the assembly loop below.
      }
    }
  }
  const settledReads = await Promise.allSettled(
    [...prefetchedTargets.entries()].map(async ([i, entry]) => ({ i, state: await entry.readPromise })),
  );
  const readResults = new Map<number, PromiseSettledResult<FileState>>();
  let idx = 0;
  for (const [i] of prefetchedTargets) {
    const settled = settledReads[idx++]!;
    readResults.set(
      i,
      settled.status === 'fulfilled'
        ? { status: 'fulfilled', value: settled.value.state }
        : { status: 'rejected', reason: settled.reason },
    );
  }
  let usedBytes = Buffer.byteLength(JSON.stringify(baseEnvelope));
  const files: Array<Record<string, unknown>> = [];
  for (let i = 0; i < names.length; i++) {
    const item = names[i]!;
    const name = item.name;
    const comma = files.length > 0 ? 1 : 0;
    const remaining = OUTPUT_BYTES - usedBytes - suffixReserve[i]!;
    opts?.signal?.throwIfAborted();
    try {
      if (item.error) throw new BatchError(item.error);
      if (!name) throw new BatchError('Invalid or sensitive file path');
      const prefetched = prefetchedTargets.get(i);
      const target = prefetched?.target ?? workspacePath(client, name);
      const settled = readResults.get(i);
      let state: FileState;
      if (settled) {
        if (settled.status === 'rejected') throw settled.reason;
        state = settled.value;
      } else {
        state = await readState(client, target, READ_BYTES);
      }
      if (!state.data) throw new BatchError('File not found');
      const content = safeContent(state.data, secrets, name);
      const okEntry = { path: name, ok: true, content, bytes: state.data.length, truncated: false };
      const okEntryBytes = Buffer.byteLength(JSON.stringify(okEntry)) + comma;
      if (remaining <= 0 || okEntryBytes > remaining) {
        if (!toolSpills) throw new BatchError('Output too large. Use box_read_file with offsets.');
        const { spillId } = toolSpills.save(opts?.conversationAgentId ?? agent, 'box_read_files', content);
        const spillEntry = { path: name, ok: true, content: '', bytes: 0, truncated: true, size: state.data.length, spillId };
        const spillEntryBytes = Buffer.byteLength(JSON.stringify(spillEntry)) + comma;
        if (usedBytes + spillEntryBytes + suffixReserve[i]! > OUTPUT_BYTES) {
          throw new BatchError('Output too large. Use box_read_file with offsets.');
        }
        usedBytes += spillEntryBytes;
        files.push(spillEntry);
        continue;
      }
      usedBytes += okEntryBytes;
      files.push(okEntry);
      for (const key of new Set([name, target])) {
        fsGuard?.observe(agent, key, { sha256: state.sha256, size: state.data.length });
      }
    } catch (err) {
      const errEntry = { path: name, ok: false, error: failure(err), bytes: 0, truncated: false };
      let errEntryBytes = Buffer.byteLength(JSON.stringify(errEntry)) + comma;
      if (usedBytes + errEntryBytes + suffixReserve[i]! > OUTPUT_BYTES) {
        errEntry.error = 'Read failed';
        errEntryBytes = Buffer.byteLength(JSON.stringify(errEntry)) + comma;
      }
      usedBytes += errEntryBytes;
      files.push(errEntry);
    }
  }
  return {
    output: {
      files,
      ...(truncatedByCap ? { truncated: true } : {}),
      ...(depthTruncated ? { depthTruncated: true } : {}),
      ...(globListErrors > 0 ? { listErrors: globListErrors } : {}),
    },
    isError: files.every((f) => !f.ok),
  };
}

interface StagedFile {
  path: string;
  target: string;
  before: FileState;
  beforeStat?: fs.BigIntStats;
  text: string;
  after: Buffer;
  sha256: string;
  snapshotId?: string;
  removeParents?: () => void;
}

const OPTIONAL_EDIT_FIELDS = new Set(['content', 'oldString', 'newString', 'replaceAll']);

async function statExact(target: string): Promise<fs.BigIntStats | undefined> {
  try {
    return await fs.promises.lstat(target, { bigint: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw err;
  }
}

function statsEqual(a: fs.BigIntStats | undefined, b: fs.BigIntStats | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

async function verifyBeforeWrite(client: HostLocalBoxClient, file: StagedFile): Promise<void> {
  const currentStat = await statExact(file.target);
  if (!file.before.existed) {
    if (currentStat) {
      throw new BatchError('Target file was created externally before write', 'CONFLICT');
    }
    try {
      if (client.resolveWorkspaceFile(file.target) !== file.target) {
        throw new BatchError('Workspace path changed before write', 'CONFLICT');
      }
    } catch (err) {
      if (err instanceof BatchError) throw err;
      throw new BatchError('Workspace path changed before write', 'CONFLICT');
    }
    return;
  }

  if (!currentStat) {
    throw new BatchError('Target file was deleted externally before write', 'CONFLICT');
  }
  if (!currentStat.isFile() || currentStat.nlink > 1n) {
    throw new BatchError('Target file type changed externally before write', 'CONFLICT');
  }
  if (statsEqual(currentStat, file.beforeStat)) {
    return;
  }
  const expectedSize = BigInt(file.before.data?.length ?? -1);
  if (currentStat.size !== expectedSize) {
    throw new BatchError('Target file was modified externally before write', 'CONFLICT');
  }
  // Same-size metadata change (e.g. touch or same-length overwrite): verify content digest.
  const current = await readState(client, file.target, EDIT_BYTES);
  if (!current.existed || current.sha256 !== file.before.sha256) {
    throw new BatchError('Target file was modified externally before write', 'CONFLICT');
  }
  file.beforeStat = currentStat;
}

async function readInitialSnapshot(
  client: HostLocalBoxClient,
  target: string,
): Promise<{ before: FileState; beforeStat: fs.BigIntStats | undefined }> {
  const statBefore = await statExact(target);
  const before = await readState(client, target, EDIT_BYTES);
  const statAfter = await statExact(target);
  if (!statsEqual(statBefore, statAfter)) {
    throw new BatchError('File changed concurrently while staging edits', 'CONFLICT');
  }
  return { before, beforeStat: statAfter };
}

async function stageEdits({ runner, client, agent, secrets, opts }: Context, edits: unknown[]) {
  const { fsGuard } = runner.getHooks();
  if (!fsGuard) throw new BatchError('File observation guard is unavailable');

  type ParsedEdit =
    | { ok: true; index: number; expectedSha256: unknown; edit: Record<string, unknown>; name: string; target: string }
    | { ok: false; error: unknown };

  const parsedEdits: ParsedEdit[] = [];
  const uniqueTargets: string[] = [];
  const seenTargets = new Set<string>();
  for (const [i, raw] of edits.entries()) {
    opts?.signal?.throwIfAborted();
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BatchError('Invalid edit');
      const { expectedSha256, ...rawEdit } = raw as Record<string, unknown>;
      const edit: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rawEdit)) {
        if (OPTIONAL_EDIT_FIELDS.has(key) && (value === undefined || value === null)) continue;
        edit[key] = value;
      }
      const name = checkedName(edit.path, secrets);
      const target = workspacePath(client, name);
      parsedEdits.push({ ok: true, index: i, expectedSha256, edit, name, target });
      if (!seenTargets.has(target)) {
        seenTargets.add(target);
        uniqueTargets.push(target);
      }
    } catch (error) {
      parsedEdits.push({ ok: false, error });
      break;
    }
  }

  const settledSnapshots = await Promise.allSettled(
    uniqueTargets.map((target) => readInitialSnapshot(client, target)),
  );
  const initialSnapshots = new Map<string, PromiseSettledResult<{ before: FileState; beforeStat: fs.BigIntStats | undefined }>>();
  for (let idx = 0; idx < uniqueTargets.length; idx++) {
    initialSnapshots.set(uniqueTargets[idx]!, settledSnapshots[idx]!);
  }

  const staged = new Map<string, StagedFile>();
  for (const item of parsedEdits) {
    opts?.signal?.throwIfAborted();
    if (!item.ok) throw item.error;
    const { index: i, expectedSha256, edit, name, target } = item;
    const previous = staged.get(target);
    let before = previous?.before;
    let beforeStat = previous?.beforeStat;
    if (!before) {
      const settled = initialSnapshots.get(target)!;
      if (settled.status === 'rejected') throw settled.reason;
      before = settled.value.before;
      beforeStat = settled.value.beforeStat;
    }
    // Single and batch reads both observe the canonical Host path. An older
    // alias must never override that observation (even within the same ms).
    const check = fsGuard.checkWriteAllowed(agent, target, before, { expectedSha256 });
    if (!check.ok) {
      const advice = check.code === 'CONFLICT' ? 'expectedSha256 must match the original whole file' : 'Re-read the whole file';
      throw new BatchError(`edits[${i}]: ${advice}`, check.code);
    }
    const original = previous?.text ?? (before.data && safeContent(before.data, secrets, name));
    let text: string;
    const hasReplaceAll = typeof edit.replaceAll === 'boolean';
    const keyCount = Object.keys(edit).length;
    if (typeof edit.content === 'string' &&
        ((edit.replaceAll === undefined && keyCount === 2) || (edit.replaceAll === false && keyCount === 3))) {
      text = edit.content;
    } else if (typeof edit.oldString === 'string' && edit.oldString && typeof edit.newString === 'string' &&
               keyCount === (hasReplaceAll ? 4 : 3)) {
      if (original === undefined) throw new BatchError(`edits[${i}]: Cannot replace text in a missing file`);
      const index = original.indexOf(edit.oldString);
      if (index < 0) throw new BatchError(`edits[${i}]: oldString not found. Match exact text after prior edits.`);
      if (edit.replaceAll === true) {
        let count = 0;
        let searchFrom = index;
        while ((searchFrom = original.indexOf(edit.oldString, searchFrom)) >= 0) {
          count += 1;
          searchFrom += edit.oldString.length;
        }
        const projectedBytes =
          Buffer.byteLength(original) + count * (Buffer.byteLength(edit.newString) - Buffer.byteLength(edit.oldString));
        if (projectedBytes > EDIT_BYTES) throw new BatchError('Edit exceeds 2 MiB limit');
        text = original.split(edit.oldString).join(edit.newString);
      } else {
        if (index !== original.lastIndexOf(edit.oldString)) {
          throw new BatchError(`edits[${i}]: oldString matched multiple times. Include surrounding text.`);
        }
        text = original.slice(0, index) + edit.newString + original.slice(index + edit.oldString.length);
      }
    } else {
      throw new BatchError(`edits[${i}]: Use path and either content or nonempty oldString + newString`);
    }
    if (Buffer.byteLength(text) > EDIT_BYTES) throw new BatchError('Edit exceeds 2 MiB limit');
    assertSafeText(text, secrets);
    const after = Buffer.from(text);
    if (after.toString('utf8') !== text) throw new BatchError('Invalid UTF-8 edit');
    staged.set(target, { path: name, target, before, beforeStat, text, after, sha256: sha256Buffer(after) });
  }
  return [...staged.values()];
}

async function writeFile(
  client: HostLocalBoxClient,
  target: string,
  data: Buffer,
  expectedSha = sha256Buffer(data),
) {
  const res = await client.writeFileChunk({
    path: target, data: data.toString('base64'), offset: 0, truncate: true, mkdirs: false, final: true, workspaceOnly: true,
  });
  if ((typeof res.written === 'number' && res.written !== data.length) ||
      (typeof res.sha256 === 'string' && res.sha256.toLowerCase() !== expectedSha)) {
    throw new BatchError('Write verification failed');
  }
}

async function restore(client: HostLocalBoxClient, file: StagedFile, partial: boolean) {
  const current = await readState(client, file.target, EDIT_BYTES);
  if (current.sha256 === file.before.sha256) return false;
  // Never clobber an unrelated external edit during cleanup. The last write may
  // have thrown after truncation or a short write, before returning a receipt.
  if (current.sha256 !== file.sha256 &&
      !(partial && current.data && file.after.subarray(0, current.data.length).equals(current.data))) {
    throw new BatchError('Concurrent change during rollback');
  }
  if (file.before.data) {
    await writeFile(client, file.target, file.before.data, file.before.sha256);
  } else {
    await client.removeFile(file.target, false, true);
  }
  return true;
}

async function applyEdits(ctx: Context, edits: unknown[]): Promise<ToolExecutionResult> {
  const { client, runner, agent, opts } = ctx;
  if (resolveHostSandboxMode() === 'read-only') {
    throw new BatchError('Host sandbox is read-only');
  }
  if (runner.getHooks().planMode?.isToolBlockedByPlanMode(agent, 'box_apply_edits')) {
    throw new BatchError('Plan mode is read-only');
  }
  const staged = await stageEdits(ctx, edits);
  const requestId = opts?.requestId || `batch-${uuid()}`;
  return withPathMutationLocks(staged.map((file) => `canon:${file.target}`), async (): Promise<ToolExecutionResult> => {
  const attempted: StagedFile[] = [];
  let writing: StagedFile | undefined;
  try {
    for (const file of staged) {
      opts?.signal?.throwIfAborted();
      await verifyBeforeWrite(client, file);
      const snapshot = await capturePreWriteSnapshot(runner.db, client, {
        agentId: agent, requestId, filePath: file.target, workspaceOnly: true, afterSha256: file.sha256, preReadState: file.before,
      });
      if (!snapshot) throw new BatchError('Failed to persist pre-write snapshot');
      file.snapshotId = snapshot.id;
    }
    for (const file of staged) {
      opts?.signal?.throwIfAborted();
      await verifyBeforeWrite(client, file);
      attempted.push(file);
      writing = file;
      if (!file.before.existed) {
        file.removeParents = client.createWorkspaceParents(file.target);
      }
      await writeFile(client, file.target, file.after, file.sha256);
      writing = undefined;
      opts?.signal?.throwIfAborted();
    }
  } catch (err) {
    const rolledBack: string[] = [];
    const rollbackFailed: string[] = [];
    for (const file of attempted.reverse()) {
      try {
        const changed = await restore(client, file, file === writing);
        file.removeParents?.();
        if (changed) rolledBack.push(file.path);
      } catch {
        rollbackFailed.push(file.path);
      }
    }
    // Only leave undo records for effects we could not confidently reverse.
    const redundant = staged.flatMap((f) => f.snapshotId && !rollbackFailed.includes(f.path) ? [f.snapshotId] : []);
    let cleanupFailed = false;
    try { if (redundant.length) runner.db.deleteTurnFileSnapshots(agent, redundant); }
    catch { cleanupFailed = true; }
    return {
      output: {
        ok: false,
        error: failure(err),
        ...(err instanceof BatchError && err.code ? { code: err.code } : {}),
        rolledBack,
        rollbackFailed,
        ...(cleanupFailed ? { cleanupFailed } : {}),
      },
      isError: true,
    };
  }
  const files = staged.map(({ path, target, sha256, after }) => {
    for (const key of new Set([target, path])) {
      runner.getHooks().fsGuard?.observe(agent, key, { sha256, size: after.length });
    }
    return { path, bytes: after.length, sha256 };
  });
  return { output: { ok: true, files } };
  });
}

export async function executeBatchFiles(
  runner: ToolRunnerAccess, client: BoxClientLike, agent: string, userId: string,
  toolName: 'box_read_files' | 'box_apply_edits', args: Record<string, unknown>, opts?: ToolExecOpts,
): Promise<ToolExecutionResult> {
  try {
    if (!(client instanceof HostLocalBoxClient)) throw new BatchError('Batch tools require a Host workspace');
    const items = toolName === 'box_read_files' ? args.paths : args.edits;
    if (!Array.isArray(items) || !items.length || items.length > MAX_FILES) {
      throw new BatchError('Expected 1–10 files');
    }
    const hasVaultSecrets = Boolean(
      runner.db.db
        .prepare("SELECT 1 FROM vault_secrets WHERE user_id = ? AND (scope = 'global' OR agent_id = ?) LIMIT 1")
        .get(userId, agent),
    );
    const plaintexts = hasVaultSecrets ? getDecryptedEnvForAgent(runner.db, userId, agent).plaintexts : [];
    const ctx = { runner, client, agent, opts, secrets: plaintexts };
    return toolName === 'box_read_files' ? await readFiles(ctx, items) : await applyEdits(ctx, items);
  } catch (err) {
    // Keep mutation failures inside withBoxClientRetry: do not replay a partial batch.
    return { output: { ok: false, error: failure(err), code: err instanceof BatchError ? err.code : undefined }, isError: true };
  }
}
