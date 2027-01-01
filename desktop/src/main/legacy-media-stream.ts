/**
 * Legacy Host fallback for `/local/attachments/stream`:
 * Older Hosts return 404/405/501 on `/local/attachments/stream` and only expose
 * `POST /api/readAttachmentChunk`. This helper translates HTTP Range/HEAD/GET
 * requests into bounded `readAttachmentChunk` RPC streams so `<video>` / `<audio>`
 * seek and play natively inside Electron without buffering entire files in RAM.
 */

export interface ReadAttachmentChunkResult {
  bytesBase64?: string;
  totalSize?: number;
  mime?: string;
}

export interface LegacyMediaStreamParams {
  rpc: <T = unknown>(method: string, args?: unknown) => Promise<T>;
  cacheKey: string;
  agentId: string;
  rawPath: string;
  method: string;
  rangeHeader: string | null;
  chunkSize?: number;
}

interface CachedAttachmentMeta {
  resolvedPath: string;
  totalSize: number;
  mime: string;
  cachedAtMs: number;
}

const MAX_CACHE_ENTRIES = 128;
export const LEGACY_MEDIA_META_TTL_MS = 60_000;
const DEFAULT_CHUNK_SIZE = 512 * 1024;
const PROBE_CHUNK_SIZE = 64 * 1024;

const metaCache = new Map<string, CachedAttachmentMeta>();

function stripFileScheme(p: string): string {
  if (!/^file:\/\//i.test(p)) return p;
  let stripped = p.replace(/^file:\/\//i, '');
  if (/^\/[A-Za-z]:\//.test(stripped)) {
    stripped = stripped.slice(1);
  }
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

export function buildCandidateAttachmentPaths(rawPath: string): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed) return [];
  const stripped = stripFileScheme(trimmed);
  const candidates = [trimmed, stripped, `file://${stripped}`];
  return Array.from(new Set(candidates.filter(Boolean)));
}

export function inferMediaMimeFromPath(filePath: string, rpcMime?: string): string {
  const cleanRpc = (rpcMime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (cleanRpc && cleanRpc !== 'application/octet-stream') {
    return cleanRpc;
  }
  const cleanPath = filePath.split('?')[0] ?? filePath;
  const dot = cleanPath.lastIndexOf('.');
  const ext = dot >= 0 ? cleanPath.slice(dot + 1).toLowerCase() : '';
  switch (ext) {
    case 'mp4':
      return 'video/mp4';
    case 'm4v':
      return 'video/x-m4v';
    case 'mov':
      return 'video/quicktime';
    case 'webm':
      return 'video/webm';
    case 'mkv':
      return 'video/x-matroska';
    case 'avi':
      return 'video/x-msvideo';
    case 'ogv':
      return 'video/ogg';
    case 'mp3':
      return 'audio/mpeg';
    case 'm4a':
      return 'audio/mp4';
    case 'wav':
      return 'audio/wav';
    case 'ogg':
      return 'audio/ogg';
    case 'flac':
      return 'audio/flac';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    default:
      return cleanRpc || 'application/octet-stream';
  }
}

export function parseHttpRange(
  rangeHeader: string | null,
  totalSize: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  if (!rangeHeader || totalSize <= 0) return null;
  const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(rangeHeader);
  if (!match) return 'unsatisfiable';
  const startRaw = match[1] ?? '';
  const endRaw = match[2] ?? '';
  if (!startRaw && !endRaw) return 'unsatisfiable';

  if (!startRaw) {
    // Suffix range: bytes=-N
    const suffix = Number.parseInt(endRaw, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'unsatisfiable';
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }

  const start = Number.parseInt(startRaw, 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) return 'unsatisfiable';
  if (!endRaw) {
    return { start, end: totalSize - 1 };
  }
  const end = Number.parseInt(endRaw, 10);
  if (!Number.isFinite(end) || end < start) return 'unsatisfiable';
  return { start, end: Math.min(totalSize - 1, end) };
}

function rememberMeta(cacheKey: string, meta: CachedAttachmentMeta): void {
  metaCache.delete(cacheKey);
  if (metaCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = metaCache.keys().next().value;
    if (oldest !== undefined) metaCache.delete(oldest);
  }
  metaCache.set(cacheKey, meta);
}

export function clearLegacyMediaMetaCache(): void {
  metaCache.clear();
}

export async function serveAttachmentViaRpcChunks(
  params: LegacyMediaStreamParams,
): Promise<Response> {
  const { rpc, cacheKey, agentId, rawPath, method, rangeHeader } = params;
  const chunkSize = Math.max(16 * 1024, params.chunkSize ?? DEFAULT_CHUNK_SIZE);
  const fullKey = `${cacheKey}|${agentId}|${rawPath}`;

  const nowMs = Date.now();
  let meta = metaCache.get(fullKey);
  if (meta && nowMs - meta.cachedAtMs >= LEGACY_MEDIA_META_TTL_MS) {
    metaCache.delete(fullKey);
    meta = undefined;
  }
  let prefetchedBytes: Uint8Array | null = null;
  let prefetchedOffset = -1;

  if (!meta) {
    const candidates = buildCandidateAttachmentPaths(rawPath);
    if (candidates.length === 0) {
      return new Response('Missing attachment path', { status: 400 });
    }
    let lastError: unknown = null;
    for (const candidate of candidates) {
      try {
        const probe = await rpc<ReadAttachmentChunkResult>('readAttachmentChunk', {
          agentId,
          path: candidate,
          offset: 0,
          length: PROBE_CHUNK_SIZE,
        });
        const decoded = probe?.bytesBase64 ? Buffer.from(probe.bytesBase64, 'base64') : Buffer.alloc(0);
        const totalSize =
          typeof probe?.totalSize === 'number' && Number.isFinite(probe.totalSize) && probe.totalSize >= 0
            ? Math.floor(probe.totalSize)
            : decoded.byteLength;
        const mime = inferMediaMimeFromPath(candidate, probe?.mime);
        meta = { resolvedPath: candidate, totalSize, mime, cachedAtMs: Date.now() };
        rememberMeta(fullKey, meta);
        prefetchedBytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
        prefetchedOffset = 0;
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!meta) {
      return new Response(
        lastError instanceof Error ? lastError.message : 'Attachment not found',
        { status: 404 },
      );
    }
  }

  const totalSize = meta.totalSize;
  const parsedRange = parseHttpRange(rangeHeader, totalSize);
  if (parsedRange === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: {
        'Content-Range': `bytes */${totalSize}`,
        'Accept-Ranges': 'bytes',
      },
    });
  }

  const start = parsedRange ? parsedRange.start : 0;
  const end = parsedRange ? parsedRange.end : Math.max(0, totalSize - 1);
  const contentLength = totalSize === 0 ? 0 : end - start + 1;
  const status = parsedRange ? 206 : 200;

  const headers = new Headers({
    'Content-Type': meta.mime,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(contentLength),
    'Cache-Control': 'private, max-age=300',
  });
  if (parsedRange) {
    headers.set('Content-Range', `bytes ${start}-${end}/${totalSize}`);
  }

  if (method.toUpperCase() === 'HEAD' || contentLength === 0) {
    return new Response(null, { status, headers });
  }

  const resolvedPath = meta.resolvedPath;
  let cursor = start;
  let cancelled = false;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled || cursor > end) {
        controller.close();
        return;
      }
      try {
        const remaining = end - cursor + 1;
        // Reuse initial probe slice if the request starts inside it
        if (
          prefetchedBytes &&
          prefetchedOffset >= 0 &&
          cursor >= prefetchedOffset &&
          cursor < prefetchedOffset + prefetchedBytes.byteLength
        ) {
          const relStart = cursor - prefetchedOffset;
          const relEnd = Math.min(prefetchedBytes.byteLength, relStart + remaining);
          const slice = prefetchedBytes.slice(relStart, relEnd);
          cursor += slice.byteLength;
          controller.enqueue(slice);
          if (cursor > end) controller.close();
          return;
        }

        const want = Math.min(chunkSize, remaining);
        const chunk = await rpc<ReadAttachmentChunkResult>('readAttachmentChunk', {
          agentId,
          path: resolvedPath,
          offset: cursor,
          length: want,
        });
        if (cancelled) return;
        const observedTotalSize =
          typeof chunk?.totalSize === 'number' && Number.isFinite(chunk.totalSize) && chunk.totalSize >= 0
            ? Math.floor(chunk.totalSize)
            : null;
        if (observedTotalSize !== null && observedTotalSize !== totalSize) {
          if (metaCache.get(fullKey) === meta) {
            metaCache.delete(fullKey);
          }
        }
        const decoded = chunk?.bytesBase64
          ? Buffer.from(chunk.bytesBase64, 'base64')
          : Buffer.alloc(0);
        if (decoded.byteLength === 0) {
          controller.close();
          return;
        }
        const take = Math.min(decoded.byteLength, remaining);
        const slice = new Uint8Array(decoded.buffer, decoded.byteOffset, take).slice();
        cursor += slice.byteLength;
        controller.enqueue(slice);
        if (cursor > end) controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  return new Response(stream, { status, headers });
}
