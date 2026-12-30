/**
 * Pure zero-dependency image header parsing, vision-tile token estimation,
 * and KV-cache-preserving historical image batch eviction.
 *
 * Ported and trimmed from `host/runtime/image-context.mjs`.
 */

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { MAX_PNG_REFILTER_BYTES, refilterSmallPng } from '../../util/png.js';
import type { ChatMessage } from '../providers/types.js';
import { getToolHints } from './tool-hints.js';

export const OMITTED_IMAGE_NOTE =
  '[Earlier image omitted from context to reduce request size; ask or re-read the file if needed.]';

export const TOOL_SCREENSHOT_OBSERVATION_PREFIX = '[Visual observation from tool screenshot]';

export const MAX_CONTEXT_IMAGES = 8;
const CONTEXT_IMAGE_BATCH = 4;

type ImagePart = { mimeType: string; base64: string };
export interface ContextImageReference {
  path: string;
  mimeType: string;
  sizeBytes: number;
  mtimeMs?: number;
  ctimeMs?: number;
}

// Keep loaders and attachment metadata off provider payloads and out of saved
// sent-state snapshots. The raw history owns them only until planning finishes.
const deferredImages = new WeakMap<ChatMessage, {
  refs: readonly ContextImageReference[];
  read: (ref: ContextImageReference) => ImagePart | null;
}>();

export function deferContextImages(
  content: string,
  refs: readonly ContextImageReference[],
  read: (ref: ContextImageReference) => ImagePart | null,
): ChatMessage {
  const source: ChatMessage = { role: 'user', content };
  deferredImages.set(source, { refs, read });
  return source;
}

export function getDeferredContextImages(message: ChatMessage): readonly ContextImageReference[] | undefined {
  return deferredImages.get(message)?.refs;
}

/** A source key can be computed without rereading an unchanged attachment. */
export function imageSourceIdentity(message: ChatMessage): string | undefined {
  const pending = deferredImages.get(message);
  if (!pending) return undefined;
  return createHash('sha256').update(JSON.stringify([message.role, message.content, pending.refs])).digest('hex');
}

function withImageOmissions(
  content: string,
  images: ImagePart[],
  omitted: number,
  turnContinuation?: boolean,
): ChatMessage {
  if (omitted) {
    const notes = new Array<string>(omitted).fill(OMITTED_IMAGE_NOTE).join('\n');
    content = content ? `${content}\n${notes}` : notes;
  }
  return {
    role: 'user',
    content,
    ...(images.length ? { images } : {}),
    ...(turnContinuation ? { turnContinuation: true } : {}),
  };
}

/**
 * Apply the shared upload/screenshot budget to the reused wire prefix and new
 * suffix. Simulate each incoming group so a cold rebuild picks the same batches
 * as incremental planning, even when a single user message contains eight images.
 * Read pixels only after selection and never rehydrate a previous omission.
 */
export function planContextImages(
  messages: ChatMessage[],
  options: { maxImages?: number; onEvict?: () => void } = {},
): ChatMessage[] {
  const cap = Math.min(MAX_CONTEXT_IMAGES, Math.max(1, Math.floor(options.maxImages ?? MAX_CONTEXT_IMAGES)));
  const batchSize = Math.min(CONTEXT_IMAGE_BATCH, Math.ceil(cap / 2));
  let kept = 0;
  let toOmit = 0;
  let needsRead = false;
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const pending = deferredImages.get(message);
    const incoming = pending?.refs.length ?? message.images?.length ?? 0;
    if (!incoming) continue;
    if (pending) needsRead = true;
    kept += incoming;
    if (kept > cap) {
      const batch = Math.ceil((kept - cap) / batchSize) * batchSize;
      // Prefer every image in the newest group up to the absolute cap.
      const drop = Math.min(batch, kept - Math.min(incoming, cap));
      kept -= drop;
      toOmit += drop;
    }
  }
  if (!toOmit && !needsRead) return messages;
  if (toOmit) options.onEvict?.();

  return messages.map((message) => {
    if (message.role !== 'user') return message;
    const pending = deferredImages.get(message);
    const count = pending?.refs.length ?? message.images?.length ?? 0;
    if (!count || (!pending && !toOmit)) return message;
    const skip = Math.min(count, toOmit);
    toOmit -= skip;
    const images = pending
      ? pending.refs.slice(skip).map(pending.read).filter((img): img is ImagePart => img !== null)
      : message.images!.slice(skip);
    return withImageOmissions(message.content, images, count - images.length, message.turnContinuation);
  });
}

const DEFAULT_KEEP_MIN = 2;
const DEFAULT_PRUNE_BATCH = 2;
const DEFAULT_STALE_TURNS = 3;
const DEFAULT_TOOL_KEEP_MIN = 1;
const DEFAULT_TOOL_PRUNE_BATCH = 2;
const DEFAULT_TOOL_STALE_TURNS = 2;

const IMAGE_MAX_EDGE = 2048;
const IMAGE_TILE_PIXELS = 512;
const IMAGE_TOKENS_PER_TILE = 170;
const IMAGE_BASE_TOKENS = 85;
const IMAGE_PIXELS_PER_TOKEN = 750;
const MIN_IMAGE_TOKENS = 1024;

export interface ImageDimensions {
  width: number;
  height: number;
}

export function isCuaToolName(toolName: string): boolean {
  return (
    typeof toolName === 'string' &&
    (/(?:^|[-_])cua_/i.test(toolName) || /^computer_(?:observe|zoom|act|screenshot)\b/i.test(toolName))
  );
}

export function isHighResUiToolName(toolName: string): boolean {
  if (typeof toolName !== 'string' || !toolName) return false;
  const policy = getToolHints(toolName)?.imagePolicy;
  if (policy === 'high-res-ui') return true;
  if (policy === 'default') return false;
  return isCuaToolName(toolName);
}

function validDims(width: number, height: number): ImageDimensions | null {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0
    ? { width, height }
    : null;
}

function toBuffer(input: Buffer | Uint8Array | ArrayBuffer | null | undefined): Buffer | null {
  if (!input) return null;
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

/** Parse pixel dimensions from PNG, GIF, WebP (VP8X/VP8/VP8L), or JPEG headers without decoding pixels. */
export function readImageDimensions(
  input: Buffer | Uint8Array | ArrayBuffer | null | undefined,
): ImageDimensions | null {
  const bytes = toBuffer(input);
  if (!bytes || bytes.length < 10) return null;

  // PNG: 8-byte signature + IHDR chunk.
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes.toString('ascii', 12, 16) === 'IHDR'
  ) {
    return validDims(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  }

  // GIF: GIF87a / GIF89a.
  const gifSig = bytes.toString('ascii', 0, 6);
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return validDims(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
  }

  // WebP: RIFF....WEBP (VP8X, VP8, VP8L).
  if (
    bytes.length >= 25 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = bytes.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && bytes.length >= 30) {
      return validDims(1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3));
    }
    if (
      chunk === 'VP8 ' &&
      bytes.length >= 30 &&
      bytes[23] === 0x9d &&
      bytes[24] === 0x01 &&
      bytes[25] === 0x2a
    ) {
      return validDims(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      return validDims((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    return null;
  }

  // JPEG: scan markers for SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15.
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 1 < bytes.length) {
      while (offset < bytes.length && bytes[offset] !== 0xff) offset++;
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset++;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > bytes.length) break;
      const segmentLen = bytes.readUInt16BE(offset);
      if (segmentLen < 2 || offset + segmentLen > bytes.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segmentLen >= 7 && offset + 7 <= bytes.length) {
        return validDims(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
      }
      offset += segmentLen;
    }
  }

  return null;
}

/** Conservative vision-tile token estimate for an image buffer or explicit dimensions. */
export function estimateImageTokens(
  bytesOrDims: Buffer | Uint8Array | ArrayBuffer | ImageDimensions | null | undefined,
): number {
  const dims =
    bytesOrDims && typeof bytesOrDims === 'object' && 'width' in bytesOrDims && 'height' in bytesOrDims
      ? validDims(bytesOrDims.width, bytesOrDims.height)
      : readImageDimensions(bytesOrDims);
  if (!dims) return MIN_IMAGE_TOKENS;
  const { width, height } = dims;
  if (!Number.isSafeInteger(width * height)) return MIN_IMAGE_TOKENS;
  const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(width, height));
  const scaledWidth = Math.ceil(width * scale);
  const scaledHeight = Math.ceil(height * scale);
  const tiles =
    Math.ceil(scaledWidth / IMAGE_TILE_PIXELS) * Math.ceil(scaledHeight / IMAGE_TILE_PIXELS);
  return Math.max(
    MIN_IMAGE_TOKENS,
    IMAGE_BASE_TOKENS + tiles * IMAGE_TOKENS_PER_TILE,
    Math.ceil((scaledWidth * scaledHeight) / IMAGE_PIXELS_PER_TOKEN),
  );
}

interface ImageLocation {
  msgIndex: number;
  imgIndex: number;
}

function selectEvictionsForGroup(
  groupLocations: ImageLocation[],
  messagesLen: number,
  lastAssistantIndex: number,
  assistantPrefix: number[],
  opts: { minKeep: number; batchSize: number; staleTurns: number },
): ImageLocation[] {
  if (groupLocations.length === 0) return [];

  let staleEvictCount = 0;
  if (opts.staleTurns > 0) {
    const historical = groupLocations.filter((loc) => loc.msgIndex < lastAssistantIndex);
    for (let i = historical.length - 1; i >= 0; i--) {
      const startMsg = historical[i]!.msgIndex;
      const endMsg = i + 1 < historical.length ? historical[i + 1]!.msgIndex : messagesLen;
      const assistantGap =
        endMsg > startMsg + 1
          ? (assistantPrefix[endMsg] ?? 0) - (assistantPrefix[startMsg + 1] ?? 0)
          : 0;
      if (assistantGap >= opts.staleTurns) {
        staleEvictCount = i + 1;
        break;
      }
    }
  }

  const remaining = groupLocations.slice(staleEvictCount);
  let batchEvictCount = 0;
  if (remaining.length > opts.minKeep + opts.batchSize) {
    const rawEvict = Math.floor((remaining.length - opts.minKeep) / opts.batchSize) * opts.batchSize;
    if (rawEvict > 0) {
      let protectedCount = 0;
      for (const loc of remaining) {
        if (loc.msgIndex > lastAssistantIndex) protectedCount++;
      }
      batchEvictCount = Math.min(rawEvict, remaining.length - protectedCount);
    }
  }

  const evictCount = staleEvictCount + batchEvictCount;
  return evictCount > 0 ? groupLocations.slice(0, evictCount) : [];
}

export interface PruneImagesOptions {
  minKeep?: number;
  batchSize?: number;
  staleTurns?: number;
  toolKeepMin?: number;
  toolBatchSize?: number;
  toolStaleTurns?: number;
}

/**
 * Evict older inline images from `ChatMessage[]` in fixed batches (or atomically after
 * enough image-free assistant turns) so prompt prefixes stay warm across turns.
 * User-uploaded images and tool screenshot observation messages use independent budgets.
 */
export function pruneHistoricalImages(
  messages: ChatMessage[],
  opts: PruneImagesOptions = {},
): ChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const minKeep = Math.max(1, opts.minKeep ?? DEFAULT_KEEP_MIN);
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_PRUNE_BATCH);
  const staleTurns = Math.max(0, opts.staleTurns ?? DEFAULT_STALE_TURNS);
  const toolKeepMin = Math.max(1, opts.toolKeepMin ?? DEFAULT_TOOL_KEEP_MIN);
  const toolBatchSize = Math.max(1, opts.toolBatchSize ?? DEFAULT_TOOL_PRUNE_BATCH);
  const toolStaleTurns = Math.max(0, opts.toolStaleTurns ?? DEFAULT_TOOL_STALE_TURNS);

  const userLocations: ImageLocation[] = [];
  const toolLocations: ImageLocation[] = [];
  let lastAssistantIndex = -1;
  const assistantPrefix: number[] = new Array<number>(messages.length + 1).fill(0);

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    assistantPrefix[i + 1] = (assistantPrefix[i] ?? 0) + (m.role === 'assistant' ? 1 : 0);
    if (m.role === 'assistant') lastAssistantIndex = i;
    if (m.role === 'user' && Array.isArray(m.images) && m.images.length > 0) {
      const isToolScreenshot = m.content.startsWith(TOOL_SCREENSHOT_OBSERVATION_PREFIX);
      const target = isToolScreenshot ? toolLocations : userLocations;
      for (let j = 0; j < m.images.length; j++) {
        target.push({ msgIndex: i, imgIndex: j });
      }
    }
  }

  if (userLocations.length === 0 && toolLocations.length === 0) return messages;

  const evicted = [
    ...selectEvictionsForGroup(userLocations, messages.length, lastAssistantIndex, assistantPrefix, {
      minKeep,
      batchSize,
      staleTurns,
    }),
    ...selectEvictionsForGroup(toolLocations, messages.length, lastAssistantIndex, assistantPrefix, {
      minKeep: toolKeepMin,
      batchSize: toolBatchSize,
      staleTurns: toolStaleTurns,
    }),
  ];
  if (evicted.length === 0) return messages;

  const byMsg = new Map<number, Set<number>>();
  for (const loc of evicted) {
    let set = byMsg.get(loc.msgIndex);
    if (!set) {
      set = new Set<number>();
      byMsg.set(loc.msgIndex, set);
    }
    set.add(loc.imgIndex);
  }

  return messages.map((m, idx) => {
    const removeSet = byMsg.get(idx);
    if (!removeSet || m.role !== 'user' || !m.images) return m;
    const keptImages = m.images.filter((_, imgIdx) => !removeSet.has(imgIdx));
    return withImageOmissions(m.content, keptImages, removeSet.size, m.turnContinuation);
  });
}

const DEFAULT_MAX_DIM = 1024;
const DEFAULT_JPEG_QUALITY = 72;
const MIN_COMPRESS_BYTES = 48 * 1024;
const DEFAULT_MAX_IMAGE_BYTES = 160 * 1024;
const DEFAULT_CURRENT_MAX_DIM = 2048;
const DEFAULT_CURRENT_JPEG_QUALITY = 88;
const DEFAULT_CURRENT_MAX_IMAGE_BYTES = Math.round(3.5 * 1024 * 1024);
const DEFAULT_CUA_MAX_DIM = 1920;
const DEFAULT_CUA_JPEG_QUALITY = 90;
const DEFAULT_CUA_MIN_COMPRESS_BYTES = 512 * 1024;
const DEFAULT_CUA_MAX_IMAGE_BYTES = 512 * 1024;
const MAX_CACHE_ENTRIES = 256;
// A current-turn result may be several MiB, even after compression. Bound
// resident base64 payloads separately from the count of metadata/negative hits.
const MAX_CACHE_BASE64_BYTES = 32 * 1024 * 1024;

export interface CompressedImageResult {
  bytes: Buffer | Uint8Array;
  mimeType: string;
  origWidth?: number;
  origHeight?: number;
  width?: number;
  height?: number;
}

export type ImageCompressCodec = (
  bytes: Buffer,
  opts: {
    mimeType: string;
    maxDimension: number;
    jpegQuality: number;
    maxImageBytes: number;
    preferLosslessPng?: boolean;
  },
) => Promise<CompressedImageResult | null>;

export interface OptimizeImagesOptions extends PruneImagesOptions {
  enabled?: boolean;
  prune?: boolean;
  compressCurrentTurn?: boolean;
  maxDimension?: number;
  jpegQuality?: number;
  minCompressBytes?: number;
  maxImageBytes?: number;
  currentMaxDimension?: number;
  currentJpegQuality?: number;
  currentMaxImageBytes?: number;
  cuaMaxDimension?: number;
  cuaJpegQuality?: number;
  cuaMinCompressBytes?: number;
  cuaMaxImageBytes?: number;
  compressImage?: ImageCompressCodec;
  signal?: AbortSignal;
  startIndex?: number;
}

interface CachedImageEntry {
  base64: string;
  mimeType: string;
  bytes: number;
}

interface OptionalCanvasModule {
  loadImage: (bytes: Buffer) => Promise<{ width?: number; height?: number }>;
  createCanvas: (
    width: number,
    height: number,
  ) => {
    getContext: (kind: '2d') => {
      fillStyle: string;
      fillRect: (x: number, y: number, w: number, h: number) => void;
      drawImage: (img: unknown, x: number, y: number, w: number, h: number) => void;
    };
    encode?: (format: 'jpeg' | 'png', quality?: number) => Promise<Buffer | Uint8Array>;
    toBuffer: (mime: string, quality?: number) => Buffer | Uint8Array;
  };
}

const requireOptional = createRequire(import.meta.url);
const imageCache = new Map<string, CachedImageEntry | null>();
let cachedBase64Bytes = 0;
let cachedCanvasModule: OptionalCanvasModule | null | undefined;

function envValue(suffix: string): string | undefined {
  return process.env[`ROKBOT_${suffix}`] ?? process.env[`GROKBOT_${suffix}`];
}

function positiveInt(value: unknown, fallback: number, maximum = 1_000_000): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= maximum ? parsed : fallback;
}

function nonNegativeInt(value: unknown, fallback: number, maximum = 1_000_000): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= maximum ? parsed : fallback;
}

function clampQuality(value: unknown, fallback = DEFAULT_JPEG_QUALITY): number {
  const parsed = positiveInt(value, fallback, 100);
  return Math.min(100, Math.max(1, parsed));
}

function loadOptionalCanvas(): OptionalCanvasModule | null {
  if (cachedCanvasModule !== undefined) return cachedCanvasModule;
  try {
    // Computed specifier keeps esbuild standalone bundling zero-dependency and warning-free.
    const moduleName = ['@napi-rs', 'canvas'].join('/');
    cachedCanvasModule = requireOptional(moduleName) as OptionalCanvasModule;
  } catch {
    cachedCanvasModule = null;
  }
  return cachedCanvasModule;
}

function cacheGet(key: string): CachedImageEntry | null | undefined {
  if (!imageCache.has(key)) return undefined;
  const value = imageCache.get(key)!;
  imageCache.delete(key);
  imageCache.set(key, value);
  return value;
}

function cacheSet(key: string, value: CachedImageEntry | null): void {
  const bytes = value?.base64.length ?? 0;
  if (bytes > MAX_CACHE_BASE64_BYTES) return;
  // A concurrent encode of the same source may have populated this key.
  cachedBase64Bytes -= imageCache.get(key)?.base64.length ?? 0;
  imageCache.delete(key);
  while (imageCache.size >= MAX_CACHE_ENTRIES || cachedBase64Bytes + bytes > MAX_CACHE_BASE64_BYTES) {
    const oldest = imageCache.keys().next().value;
    if (oldest === undefined) break;
    cachedBase64Bytes -= imageCache.get(oldest)?.base64.length ?? 0;
    imageCache.delete(oldest);
  }
  imageCache.set(key, value);
  cachedBase64Bytes += bytes;
}

/** Clear the SHA-256 LRU image compression cache (useful in tests and memory pressure handling). */
export function resetImageCache(): void {
  imageCache.clear();
  cachedBase64Bytes = 0;
}

async function encodeJpegWithOptionalCanvas(
  bytes: Buffer,
  opts: {
    mimeType: string;
    maxDimension: number;
    jpegQuality: number;
    maxImageBytes: number;
    preferLosslessPng?: boolean;
  },
): Promise<CompressedImageResult | null> {
  const canvas = loadOptionalCanvas();
  if (!canvas) return null;
  const img = await canvas.loadImage(bytes);
  if (!img?.width || !img?.height) return null;
  const origWidth = img.width;
  const origHeight = img.height;

  const renderSurface = (dim: number) => {
    const scale = Math.min(1, dim / Math.max(origWidth, origHeight));
    const width = Math.max(1, Math.round(origWidth * scale));
    const height = Math.max(1, Math.round(origHeight * scale));
    const surface = canvas.createCanvas(width, height);
    const ctx = surface.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    return { surface, width, height };
  };

  const renderJpeg = async (dim: number, quality: number) => {
    const { surface, width, height } = renderSurface(dim);
    const raw =
      typeof surface.encode === 'function'
        ? await surface.encode('jpeg', quality)
        : surface.toBuffer('image/jpeg', quality);
    return { buffer: Buffer.isBuffer(raw) ? raw : Buffer.from(raw), width, height };
  };

  const steps: Array<[number, number]> = [
    [opts.maxDimension, opts.jpegQuality],
    [Math.max(1, Math.round(opts.maxDimension * 0.875)), Math.max(1, opts.jpegQuality - 7)],
    [Math.max(1, Math.round(opts.maxDimension * 0.75)), Math.max(1, opts.jpegQuality - 14)],
    [Math.max(1, Math.round(opts.maxDimension * 0.625)), Math.max(1, opts.jpegQuality - 22)],
  ];

  let smallest: { buffer: Buffer; width: number; height: number } | null = null;
  let prevDim: number | undefined;
  let prevQuality: number | undefined;
  for (const [dim, quality] of steps) {
    if (dim === prevDim && quality === prevQuality) continue;
    prevDim = dim;
    prevQuality = quality;
    const candidate = await renderJpeg(dim, quality);
    if (!smallest || candidate.buffer.length < smallest.buffer.length) {
      smallest = candidate;
    }
    if (candidate.buffer.length <= opts.maxImageBytes) break;
  }

  if (!smallest) return null;
  let outBytes = smallest.buffer;
  let outMime = 'image/jpeg';
  const wasDownscaled = smallest.width < origWidth || smallest.height < origHeight;
  if (opts.mimeType === 'image/png' && wasDownscaled && smallest.buffer.length <= opts.maxImageBytes) {
    const { surface } = renderSurface(Math.max(smallest.width, smallest.height));
    const pngRaw =
      typeof surface.encode === 'function'
        ? await surface.encode('png')
        : surface.toBuffer('image/png');
    const pngBuffer = Buffer.isBuffer(pngRaw) ? pngRaw : Buffer.from(pngRaw);
    const keepPng = opts.preferLosslessPng
      ? pngBuffer.length > 0 && pngBuffer.length <= opts.maxImageBytes
      : pngBuffer.length > 0 && pngBuffer.length < smallest.buffer.length;
    if (keepPng) {
      outBytes = pngBuffer;
      outMime = 'image/png';
    }
  }

  return {
    bytes: outBytes,
    mimeType: outMime,
    origWidth,
    origHeight,
    width: smallest.width,
    height: smallest.height,
  };
}

interface TierCompressOptions {
  maxDimension: number;
  jpegQuality: number;
  maxImageBytes: number;
  minCompressBytes: number;
  compressImage: ImageCompressCodec;
  preferLosslessPng?: boolean;
}

async function compressCached(
  bytes: Buffer,
  mimeType: string,
  tier: TierCompressOptions,
  isToolScreenshot: boolean,
): Promise<CachedImageEntry | null> {
  const dims = readImageDimensions(bytes);
  const needsResize = dims !== null && Math.max(dims.width, dims.height) > tier.maxDimension;
  // Never resize or transcode an in-budget upload. PNG row filtering can
  // still shrink its wire payload on every future turn. Keep tool screenshot
  // bytes intact for exact comparison with subsequent screenUnchanged frames.
  const filterOnly = bytes.length <= tier.minCompressBytes && !needsResize;
  if (filterOnly && (isToolScreenshot || mimeType !== 'image/png' || !dims ||
      bytes.length < 2048 || bytes.length > MAX_PNG_REFILTER_BYTES ||
      tier.compressImage !== encodeJpegWithOptionalCanvas)) return null;
  const digest = createHash('sha256').update(bytes).digest('hex');
  const key = filterOnly ? `${digest}:png-filter`
    : `${digest}:${mimeType}:${tier.maxDimension}:${tier.jpegQuality}:${tier.maxImageBytes}:${tier.preferLosslessPng ? 'png' : 'auto'}`;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached;

  try {
    const result: CompressedImageResult | null = filterOnly
      ? { bytes: refilterSmallPng(bytes) ?? bytes, mimeType }
      : await tier.compressImage(bytes, {
          mimeType,
          maxDimension: tier.maxDimension,
          jpegQuality: tier.jpegQuality,
          maxImageBytes: tier.maxImageBytes,
          ...(tier.preferLosslessPng !== undefined ? { preferLosslessPng: tier.preferLosslessPng } : {}),
        });
    const outBytes = result?.bytes
      ? Buffer.isBuffer(result.bytes)
        ? result.bytes
        : Buffer.from(result.bytes)
      : null;
    const wasDownscaled = Boolean(
      result?.origWidth &&
        result?.origHeight &&
        result?.width &&
        result?.height &&
        (result.width < result.origWidth || result.height < result.origHeight),
    );
    const acceptable = Boolean(
      outBytes &&
        outBytes.length > 0 &&
        (outBytes.length < bytes.length || (wasDownscaled && outBytes.length <= tier.maxImageBytes)),
    );
    if (!acceptable || !outBytes) {
      cacheSet(key, null);
      return null;
    }
    const entry: CachedImageEntry = {
      base64: outBytes.toString('base64'),
      mimeType: result?.mimeType || 'image/jpeg',
      bytes: outBytes.length,
    };
    cacheSet(key, entry);
    return entry;
  } catch {
    cacheSet(key, null);
    return null;
  }
}

function findCurrentTurnImageBoundary(messages: ChatMessage[]): {
  lastAssistantIndex: number;
  currentUserTurnStart: number;
} {
  let lastAssistantIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') {
      lastAssistantIndex = i;
      break;
    }
  }
  let currentUserTurnStart = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === 'user' && !msg.turnContinuation && !msg.content.startsWith(TOOL_SCREENSHOT_OBSERVATION_PREFIX)) {
      currentUserTurnStart = i;
      break;
    }
  }
  if (currentUserTurnStart !== -1) {
    while (currentUserTurnStart > 0) {
      const prev = messages[currentUserTurnStart - 1];
      if (prev?.role === 'user' && !prev.turnContinuation && !prev.content.startsWith(TOOL_SCREENSHOT_OBSERVATION_PREFIX)) {
        currentUserTurnStart -= 1;
      } else {
        break;
      }
    }
  }
  return { lastAssistantIndex, currentUserTurnStart };
}

/**
 * Bound historical images in context and optionally downscale/re-encode inline images
 * across 3 tiers (matching `host/runtime/image-context.mjs`):
 * - Current-turn images: 2048px / 3.5MB / q88 (lossless PNG guardrail when within cap)
 * - Historical tool/CUA screenshots: 1920px / 512KB / q90
 * - Historical regular user images: 1024px / 160KB / q72
 *
 * Uses zero required npm dependencies: `@napi-rs/canvas` is lazily loaded via `createRequire`
 * only if already installed in the host environment; otherwise images pass through unchanged.
 */
export async function optimizeMessageImages(
  messages: ChatMessage[],
  options: OptimizeImagesOptions = {},
): Promise<ChatMessage[]> {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const disabled = options.enabled === false || (options.enabled !== true && envValue('IMAGE_OPTIMIZE') === '0');
  if (disabled) return messages;

  const compressCurrentTurn =
    options.compressCurrentTurn === true ||
    (options.compressCurrentTurn !== false && envValue('IMAGE_COMPRESS_CURRENT') === '1');
  const compressImage = options.compressImage ?? encodeJpegWithOptionalCanvas;
  const signal = options.signal;
  const startIndex = nonNegativeInt(options.startIndex, 0, messages.length);

  const pruned =
    options.prune === false
      ? messages
      : pruneHistoricalImages(messages, {
          minKeep: positiveInt(options.minKeep ?? envValue('IMAGE_KEEP_MIN'), DEFAULT_KEEP_MIN),
          batchSize: positiveInt(options.batchSize ?? envValue('IMAGE_PRUNE_BATCH'), DEFAULT_PRUNE_BATCH),
          staleTurns: nonNegativeInt(options.staleTurns ?? envValue('IMAGE_STALE_TURNS'), DEFAULT_STALE_TURNS),
          toolKeepMin: positiveInt(options.toolKeepMin ?? envValue('IMAGE_TOOL_KEEP_MIN'), DEFAULT_TOOL_KEEP_MIN),
          toolBatchSize: positiveInt(
            options.toolBatchSize ?? envValue('IMAGE_TOOL_PRUNE_BATCH'),
            DEFAULT_TOOL_PRUNE_BATCH,
          ),
          toolStaleTurns: nonNegativeInt(
            options.toolStaleTurns ?? envValue('IMAGE_TOOL_STALE_TURNS'),
            DEFAULT_TOOL_STALE_TURNS,
          ),
        });

  const { lastAssistantIndex, currentUserTurnStart } = compressCurrentTurn
    ? { lastAssistantIndex: pruned.length, currentUserTurnStart: pruned.length }
    : findCurrentTurnImageBoundary(pruned);

  const userTier: TierCompressOptions = {
    maxDimension: positiveInt(options.maxDimension ?? envValue('IMAGE_MAX_DIM'), DEFAULT_MAX_DIM, 16_384),
    jpegQuality: clampQuality(options.jpegQuality ?? envValue('IMAGE_JPEG_QUALITY'), DEFAULT_JPEG_QUALITY),
    minCompressBytes: positiveInt(options.minCompressBytes, MIN_COMPRESS_BYTES, 100_000_000),
    maxImageBytes: positiveInt(options.maxImageBytes ?? envValue('IMAGE_MAX_BYTES'), DEFAULT_MAX_IMAGE_BYTES, 100_000_000),
    compressImage,
  };

  const currentMaxImageBytes = positiveInt(
    options.currentMaxImageBytes ?? envValue('IMAGE_CURRENT_MAX_BYTES'),
    DEFAULT_CURRENT_MAX_IMAGE_BYTES,
    100_000_000,
  );
  const currentTier: TierCompressOptions = {
    maxDimension: positiveInt(
      options.currentMaxDimension ?? envValue('IMAGE_CURRENT_MAX_DIM'),
      DEFAULT_CURRENT_MAX_DIM,
      16_384,
    ),
    jpegQuality: clampQuality(
      options.currentJpegQuality ?? envValue('IMAGE_CURRENT_JPEG_QUALITY'),
      DEFAULT_CURRENT_JPEG_QUALITY,
    ),
    minCompressBytes: currentMaxImageBytes,
    maxImageBytes: currentMaxImageBytes,
    compressImage,
    preferLosslessPng: true,
  };

  const cuaDisabled = envValue('CUA_IMAGE_OPTIMIZE') === '0';
  const cuaTier: TierCompressOptions = {
    maxDimension: positiveInt(options.cuaMaxDimension ?? envValue('CUA_IMAGE_MAX_DIM'), DEFAULT_CUA_MAX_DIM, 16_384),
    jpegQuality: clampQuality(options.cuaJpegQuality ?? envValue('CUA_IMAGE_JPEG_QUALITY'), DEFAULT_CUA_JPEG_QUALITY),
    minCompressBytes: positiveInt(
      options.cuaMinCompressBytes ?? envValue('CUA_IMAGE_MIN_COMPRESS_BYTES'),
      DEFAULT_CUA_MIN_COMPRESS_BYTES,
      100_000_000,
    ),
    maxImageBytes: positiveInt(
      options.cuaMaxImageBytes ?? envValue('CUA_IMAGE_MAX_BYTES'),
      DEFAULT_CUA_MAX_IMAGE_BYTES,
      100_000_000,
    ),
    compressImage,
  };

  let anyMessageChanged = false;
  const output = new Array<ChatMessage>(pruned.length);
  for (let i = 0; i < pruned.length; i++) {
    const msg = pruned[i]!;
    if (i < startIndex || msg.role !== 'user' || !Array.isArray(msg.images) || msg.images.length === 0) {
      output[i] = msg;
      continue;
    }

    const isToolScreenshot = msg.content.startsWith(TOOL_SCREENSHOT_OBSERVATION_PREFIX);
    if (isToolScreenshot && cuaDisabled) {
      output[i] = msg;
      continue;
    }

    const isCurrentTurn = isToolScreenshot
      ? !compressCurrentTurn && i > lastAssistantIndex
      : !compressCurrentTurn && currentUserTurnStart !== -1 && i >= currentUserTurnStart;

    const activeTier = isCurrentTurn ? currentTier : isToolScreenshot ? cuaTier : userTier;
    let imagesChanged = false;
    const nextImages = msg.images.map((img) => img);

    for (let j = 0; j < msg.images.length; j++) {
      const img = msg.images[j]!;
      if (!img?.base64) continue;
      signal?.throwIfAborted();
      const rawBytes = Buffer.from(img.base64, 'base64');
      if (rawBytes.length === 0) continue;
      const mimeType = (img.mimeType || 'image/png').toLowerCase() === 'image/jpg'
        ? 'image/jpeg'
        : (img.mimeType || 'image/png').toLowerCase();
      const compressed = await compressCached(rawBytes, mimeType, activeTier, isToolScreenshot);
      if (compressed) {
        nextImages[j] = { mimeType: compressed.mimeType, base64: compressed.base64 };
        imagesChanged = true;
      }
    }

    if (imagesChanged) {
      output[i] = { ...msg, images: nextImages };
      anyMessageChanged = true;
    } else {
      output[i] = msg;
    }
  }

  return anyMessageChanged ? output : pruned;
}
