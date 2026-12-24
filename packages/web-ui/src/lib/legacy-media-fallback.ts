import { api } from '@/transport';

const CHUNK_SIZE = 512 * 1024;
const MAX_VIDEO_BYTES = 120 * 1024 * 1024;
const blobUrlCache = new Map<string, string>();
const inFlight = new Map<string, Promise<string | null>>();

function stripFileScheme(p: string): string {
  if (!/^file:\/\//i.test(p)) return p;
  let stripped = p.replace(/^file:\/\//i, '');
  if (/^\/[A-Za-z]:\//.test(stripped)) stripped = stripped.slice(1);
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

function inferMime(filePath: string, rpcMime?: string): string {
  const clean = (rpcMime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (clean && clean !== 'application/octet-stream') return clean;
  const ext = (filePath.split('?')[0] ?? filePath).split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'mp4') return 'video/mp4';
  if (ext === 'mov') return 'video/quicktime';
  if (ext === 'webm') return 'video/webm';
  if (ext === 'm4v') return 'video/x-m4v';
  if (ext === 'mkv') return 'video/x-matroska';
  if (ext === 'ogv') return 'video/ogg';
  return clean || 'video/mp4';
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/**
 * Browser-mode fallback when a Legacy Host returns 404 on `/local/attachments/stream`:
 * downloads the attachment in 512 KB chunks via `readAttachmentChunk` and caches an Object URL.
 */
export function loadAttachmentBlobUrlViaChunks(
  agentId: string,
  rawPath: string,
  mimeHint?: string,
): Promise<string | null> {
  if (!agentId || !rawPath || typeof api.readAttachmentChunk !== 'function') {
    return Promise.resolve(null);
  }
  const cacheKey = `${agentId}|${rawPath}`;
  const cached = blobUrlCache.get(cacheKey);
  if (cached) return Promise.resolve(cached);
  const existing = inFlight.get(cacheKey);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    const stripped = stripFileScheme(rawPath);
    const candidates = Array.from(new Set([rawPath, stripped, `file://${stripped}`].filter(Boolean)));
    for (const candidate of candidates) {
      try {
        const parts: Uint8Array[] = [];
        let offset = 0;
        let total = Number.POSITIVE_INFINITY;
        let mime = mimeHint;
        while (offset < total && offset < MAX_VIDEO_BYTES) {
          const chunk = await api.readAttachmentChunk(agentId, candidate, offset, CHUNK_SIZE);
          if (!chunk?.bytesBase64) break;
          const bytes = decodeBase64ToBytes(chunk.bytesBase64);
          if (bytes.byteLength === 0) break;
          parts.push(bytes);
          offset += bytes.byteLength;
          if (chunk.mime) mime = chunk.mime;
          if (typeof chunk.totalSize === 'number' && Number.isFinite(chunk.totalSize)) {
            total = chunk.totalSize;
          } else {
            break;
          }
        }
        if (parts.length > 0 && offset <= MAX_VIDEO_BYTES) {
          const url = URL.createObjectURL(
            new Blob(parts as unknown as BlobPart[], { type: inferMime(candidate, mime) }),
          );
          blobUrlCache.set(cacheKey, url);
          return url;
        }
      } catch {
        // try next candidate path
      }
    }
    return null;
  })().finally(() => {
    inFlight.delete(cacheKey);
  });

  inFlight.set(cacheKey, task);
  return task;
}
