import fs from 'node:fs';
import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { BoxManager } from '../box/client.js';
import { mimeForFilename } from '../server/attachments.js';
import type { HostDatabase } from '../storage/db.js';
import { isInternalPeerEntry } from '../storage/db-helpers.js';
import { computeBoxAttachmentPath } from './attachment-paths.js';
import { isRichDocumentExtension } from '../util/doc-extract.js';
import { isContextReminder, stablePrefixMessageDigest, type SentPrefixState } from './context-planner.js';
import { deferContextImages, getDeferredContextImages, imageSourceIdentity, MAX_CONTEXT_IMAGES, type ContextImageReference } from './engine/image-context.js';
import { TOOL_SCREENSHOT_OBSERVATION_PREFIX } from './engine/index.js';
import type { ChatMessage } from './providers/types.js';
import type { ToolExecutionResult } from './tools.js';

export interface AttachmentReader {
  readImageDataUrl(rawPath: string, enforceImageMime?: boolean): { dataUrl: string };
  readImageDataUrlAsync?(rawPath: string, enforceImageMime?: boolean, expectedAgentId?: string): Promise<{ dataUrl: string }>;
  prewarmHeicFiles?(rawPaths: readonly string[], expectedAgentId?: string): Promise<void>;
  readText(agentId: string, rawPath: string, maxBytes?: number): { text: string; truncated: boolean };
  readTextAsync?(agentId: string, rawPath: string, maxBytes?: number): Promise<{ text: string; truncated: boolean }>;
  resolveAttachmentFile(agentId: string, rawPath: string): {
    absPath: string;
    size: number;
    mtimeMs?: number;
    ctimeMs?: number;
    contentType: string;
    name: string;
  };
  resolveAttachmentFileAsync?(agentId: string, rawPath: string): Promise<{
    absPath: string;
    size: number;
    mtimeMs?: number;
    ctimeMs?: number;
    contentType: string;
    name: string;
  }>;
  uploadSingle?(agentId: string, userId: string, filenameRaw: string, bytesBase64: string): { path: string };
}

export interface RawAttachmentRef {
  path: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface VisionFrame {
  mimeType: string;
  base64: string;
  observationNote?: string;
  screenUnchanged?: boolean;
}

const MAX_PROMPT_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_PROMPT_IMAGES_PER_TURN = MAX_CONTEXT_IMAGES;
const MAX_PROMPT_TEXT_EXCERPT_BYTES = 32 * 1024;
const MAX_PROMPT_TOTAL_EXCERPT_BYTES = 48 * 1024;
const MAX_PROMPT_RICH_DOC_READS = 16;
const BOX_ATTACHMENT_SYNC_CONCURRENCY = 4;
const MAX_PDF_MAGIC_CACHE_ENTRIES = 512;
const MAX_RESOLVED_ATTACHMENT_CACHE_ENTRIES = 512;
const MAX_TEXT_EXCERPT_CACHE_ENTRIES = 256;
const MAX_PREWARM_TEXT_READS = 64;
const MAX_IMAGE_DATA_CACHE_ENTRIES = 64;
const MAX_IMAGE_DATA_CACHE_BYTES = 96 * 1024 * 1024;
const O_NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

interface ResolvedAttachmentMeta {
  absPath: string;
  size: number;
  mtimeMs?: number;
  ctimeMs?: number;
  contentType: string;
  name: string;
}

interface CachedTextExcerptEntry {
  size: number;
  mtimeMs?: number;
  ctimeMs?: number;
  capBytes: number;
  text: string;
  truncated: boolean;
}

interface CachedImageDataEntry {
  agentId?: string;
  sizeBytes?: number;
  mtimeMs?: number;
  ctimeMs?: number;
  approxBytes: number;
  mimeType: string;
  base64: string;
  dataUrl: string;
}

interface PrewarmResolvedItem {
  rawPath: string;
  ref: RawAttachmentRef;
  absPath: string;
  totalSize: number;
  mtimeMs: number;
  ctimeMs?: number;
  displayName: string;
  resolvedMime: string;
  attachmentResolved: boolean;
}

function sliceUtf8ByByteBudget(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}

const MULTIMODAL_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const isConvertibleHeicMime = (mime: string): boolean =>
  process.platform === 'darwin' && (mime === 'image/heic' || mime === 'image/heif');
const TEXT_ATTACHMENT_EXTS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.json',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.css',
  '.js',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.go',
  '.rs',
  '.kt',
  '.swift',
  '.java',
  '.sh',
  '.sql',
  '.log',
]);

export { computeBoxAttachmentPath };

interface TurnAttachmentsDeps {
  db: HostDatabase;
  boxManager: BoxManager;
  attachments: AttachmentReader | undefined;
}

/** Resolve user files, sync box paths, and feed deduplicated screenshots back to the model. */
export class TurnAttachments {
  private readonly boxAttachmentMap = new Map<string, Map<string, string>>();
  private readonly plannedBoxAttachmentMap = new Map<string, Map<string, string>>();
  private readonly pendingBoxSyncs = new Map<string, Promise<void>>();
  private readonly boxHostDataAccessible = new Map<string, boolean>();
  private readonly boxAttachmentSyncMeta = new Map<
    string,
    Map<string, { boxPath: string; size: number; mtimeMs: number }>
  >();
  private readonly pdfMagicCache = new Map<string, boolean>();
  private readonly resolvedAttachmentCache = new Map<string, ResolvedAttachmentMeta>();
  private readonly textExcerptCache = new Map<string, CachedTextExcerptEntry>();
  private readonly imageDataCache = new Map<string, CachedImageDataEntry>();
  private imageDataCacheBytes = 0;
  private readonly inFlightMetaResolve = new Map<string, Promise<ResolvedAttachmentMeta | null>>();
  private readonly inFlightTextPrewarm = new Map<string, Promise<void>>();
  private readonly inFlightImagePrewarm = new Map<string, Promise<void>>();

  constructor(private readonly deps: TurnAttachmentsDeps) {}

  clear(agentId: string): void {
    const prefix = `${agentId}:`;
    const nullPrefix = `${agentId}\0`;
    for (const k of this.boxAttachmentMap.keys()) {
      if (k === agentId || k.startsWith(prefix)) this.boxAttachmentMap.delete(k);
    }
    for (const k of this.plannedBoxAttachmentMap.keys()) {
      if (k === agentId || k.startsWith(prefix)) this.plannedBoxAttachmentMap.delete(k);
    }
    this.pendingBoxSyncs.delete(agentId);
    for (const k of this.boxHostDataAccessible.keys()) {
      if (k === agentId || k.startsWith(prefix)) this.boxHostDataAccessible.delete(k);
    }
    for (const k of this.boxAttachmentSyncMeta.keys()) {
      if (k === agentId || k.startsWith(prefix)) this.boxAttachmentSyncMeta.delete(k);
    }
    for (const k of this.resolvedAttachmentCache.keys()) {
      if (k.startsWith(nullPrefix)) this.resolvedAttachmentCache.delete(k);
    }
    for (const k of this.textExcerptCache.keys()) {
      if (k.startsWith(nullPrefix)) this.textExcerptCache.delete(k);
    }
    const agentSeg = `${path.sep}${agentId}${path.sep}`;
    for (const [k, entry] of this.imageDataCache) {
      if (entry.agentId === agentId || k.includes(agentSeg)) {
        this.imageDataCache.delete(k);
        this.imageDataCacheBytes -= entry.approxBytes;
      }
    }
    const agentsDir = this.deps.db?.agentsDir;
    if (typeof agentsDir === 'string' && agentsDir) {
      const agentAttPrefix = `${path.join(agentsDir, agentId)}${path.sep}`;
      for (const k of this.pdfMagicCache.keys()) {
        if (k.startsWith(agentAttPrefix)) this.pdfMagicCache.delete(k);
      }
    }
  }

  private resolveBoxScopeKey(conversationAgentId: string, client?: unknown): string {
    const resolved = this.deps.boxManager.resolveBoxForAgent(conversationAgentId);
    if (resolved.kind === 'host') {
      const wsDir = this.deps.boxManager.resolveHostWorkspaceForAgent(conversationAgentId).workspaceRoot ?? '';
      return `host:${wsDir}`;
    }
    const activeClient = client === undefined ? this.deps.boxManager.getClientForAgent(conversationAgentId) : client;
    const clientUrl =
      activeClient && typeof (activeClient as { endpointUrl?: unknown }).endpointUrl === 'string'
        ? (activeClient as { endpointUrl: string }).endpointUrl
        : undefined;
    const forkId =
      activeClient && typeof (activeClient as { forkId?: unknown }).forkId === 'string'
        ? (activeClient as { forkId: string }).forkId
        : '';
    const ep = this.deps.boxManager.getDefaultEndpoint();
    return `${resolved.mode}:${resolved.boxId ?? ''}:${clientUrl ?? resolved.endpoint?.execBaseUrl ?? ep?.execBaseUrl ?? 'local'}:${forkId}`;
  }

  private recordSyncedAttachment(
    conversationAgentId: string,
    activeMapKey: string,
    map: Map<string, string>,
    syncMeta: Map<string, { boxPath: string; size: number; mtimeMs: number }>,
    boxScopeKey: string,
    absPath: string,
    boxPath: string,
    size: number,
    mtimeMs: number,
  ): void {
    const scopePrefix = `${boxScopeKey}:`;
    const convPrefix = `${conversationAgentId}:`;
    for (const [scopeKey, scopedMap] of this.boxAttachmentMap) {
      if (scopeKey === conversationAgentId || scopeKey.startsWith(convPrefix)) {
        for (const [prevHost, prevBox] of scopedMap) {
          if (prevBox === boxPath && (scopeKey !== activeMapKey || prevHost !== absPath)) {
            scopedMap.delete(prevHost);
          }
        }
      }
    }
    for (const [mk, mv] of syncMeta) {
      if (mv.boxPath === boxPath && mk !== `${scopePrefix}${absPath}`) {
        syncMeta.delete(mk);
      }
    }
    syncMeta.set(`${scopePrefix}${absPath}`, { boxPath, size, mtimeMs });
    map.set(absPath, boxPath);
  }

  /** Await any background Box attachment uploads queued for `agentId` before running Box tools. */
  async awaitPendingBoxSync(agentId?: string, signal?: AbortSignal): Promise<void> {
    if (this.pendingBoxSyncs.size === 0) return;
    const direct = agentId ? this.pendingBoxSyncs.get(agentId) : undefined;
    const pending = direct ?? (this.pendingBoxSyncs.size === 1 ? this.pendingBoxSyncs.values().next().value : Promise.all(this.pendingBoxSyncs.values()).then(() => undefined));
    if (!pending) return;
    if (!signal) {
      await pending;
      return;
    }
    if (signal.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  /** Return the exact synced Box workspace path for a host attachment if still current. */
  getSyncedBoxPath(conversationAgentId: string, hostAbsPath: string): string | undefined {
    if (this.deps.boxManager.isBoxDisabledForAgent(conversationAgentId)) {
      return undefined;
    }
    const client = this.deps.boxManager.getClientForAgent(conversationAgentId);
    if (!client) return undefined;
    const boxScopeKey = this.resolveBoxScopeKey(conversationAgentId, client);
    const map = this.boxAttachmentMap.get(`${conversationAgentId}:${boxScopeKey}`);
    if (!map) return undefined;
    const resolved = path.resolve(hostAbsPath);
    const boxPath = map.get(hostAbsPath) ?? map.get(resolved);
    if (!boxPath) return undefined;
    const syncMeta = this.boxAttachmentSyncMeta.get(conversationAgentId);
    const meta = syncMeta?.get(`${boxScopeKey}:${hostAbsPath}`) ?? syncMeta?.get(`${boxScopeKey}:${resolved}`);
    if (!meta || meta.boxPath !== boxPath) return undefined;
    try {
      const st = fs.statSync(fs.existsSync(hostAbsPath) ? hostAbsPath : resolved);
      if (st.size !== meta.size || st.mtimeMs !== meta.mtimeMs) return undefined;
    } catch {
      return undefined;
    }
    return boxPath;
  }

  extractInlineMessageAttachments(entry: Record<string, unknown>): RawAttachmentRef[] {
    const refs: RawAttachmentRef[] = [];
    if (Array.isArray(entry.attachments)) {
      for (const item of entry.attachments) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const p =
          typeof rec.path === 'string'
            ? rec.path
            : typeof rec.file_path === 'string'
              ? rec.file_path
              : typeof rec.filePath === 'string'
                ? rec.filePath
                : '';
        if (!p) continue;
        const name =
          typeof rec.fileName === 'string'
            ? rec.fileName
            : typeof rec.file_name === 'string'
              ? rec.file_name
              : typeof rec.name === 'string'
                ? rec.name
                : undefined;
        const mimeType =
          typeof rec.mimeType === 'string'
            ? rec.mimeType
            : typeof rec.mime_type === 'string'
              ? rec.mime_type
              : typeof rec.contentType === 'string'
                ? rec.contentType
                : undefined;
        const sizeBytes =
          typeof rec.sizeBytes === 'number'
            ? rec.sizeBytes
            : typeof rec.size === 'number'
              ? rec.size
              : undefined;
        refs.push({ path: p, name, mimeType, sizeBytes });
      }
    }
    if (Array.isArray(entry.attachmentPaths)) {
      const names = Array.isArray(entry.attachmentNames) ? entry.attachmentNames : [];
      for (let idx = 0; idx < entry.attachmentPaths.length; idx++) {
        const p = entry.attachmentPaths[idx];
        if (typeof p !== 'string' || !p) continue;
        const name = typeof names[idx] === 'string' ? (names[idx] as string) : undefined;
        refs.push({ path: p, name });
      }
    }
    return refs;
  }

  private resolveUserAttachments(
    conversationAgentId: string,
    refs: RawAttachmentRef[],
    opts?: { skipImageLoad?: boolean; skipExcerpts?: boolean; imageRefs?: ContextImageReference[]; excerptBudget?: { bytes: number; docReads: number } },
  ): {
    notes: string[];
    images: { mimeType: string; base64: string }[];
  } {
    const notes: string[] = [];
    const images: { mimeType: string; base64: string }[] = [];
    const seenPaths = new Set<string>();
    const excerptBudget = opts?.excerptBudget ?? { bytes: MAX_PROMPT_TOTAL_EXCERPT_BYTES, docReads: MAX_PROMPT_RICH_DOC_READS };

    for (const ref of refs) {
      const rawPath = ref.path.trim();
      if (!rawPath || seenPaths.has(rawPath)) continue;
      seenPaths.add(rawPath);

      let resolvedAbsPath = rawPath;
      let resolvedMtimeMs: number | undefined;
      let resolvedCtimeMs: number | undefined;
      let attachmentResolved = false;
      let resolvedSize = typeof ref.sizeBytes === 'number' ? ref.sizeBytes : 0;
      let resolvedName = (ref.name && ref.name.trim()) || path.basename(rawPath) || 'attachment';
      let resolvedMime = (ref.mimeType && ref.mimeType.trim().toLowerCase()) || mimeForFilename(resolvedName);
      if (resolvedMime === 'image/jpg') resolvedMime = 'image/jpeg';

      if (this.deps.attachments) {
        try {
          const meta = this.resolveAttachmentFileCachedSync(conversationAgentId, rawPath, ref.sizeBytes);
          resolvedAbsPath = meta.absPath;
          resolvedMtimeMs = meta.mtimeMs;
          resolvedCtimeMs = meta.ctimeMs;
          attachmentResolved = true;
          resolvedSize = meta.size;
          if (!ref.name) resolvedName = meta.name;
          if (!ref.mimeType || resolvedMime === 'application/octet-stream') {
            resolvedMime = meta.contentType.toLowerCase();
            if (resolvedMime === 'image/jpg') resolvedMime = 'image/jpeg';
          }
        } catch {
          // Fall back to transcript metadata if attachment file is missing or external.
        }
      }

      const activeClient =
        !this.deps.boxManager.isBoxDisabledForAgent(conversationAgentId)
          ? this.deps.boxManager.getClientForAgent(conversationAgentId)
          : null;
      const boxMapKey = activeClient
        ? `${conversationAgentId}:${this.resolveBoxScopeKey(conversationAgentId, activeClient)}`
        : '';
      const promptPath =
        (boxMapKey
          ? (this.boxAttachmentMap.get(boxMapKey)?.get(resolvedAbsPath) ??
             this.plannedBoxAttachmentMap.get(boxMapKey)?.get(resolvedAbsPath))
          : undefined) ?? resolvedAbsPath;

      const ext = path.extname(resolvedName || resolvedAbsPath).toLowerCase();
      let isRichDoc = isRichDocumentExtension(ext) || isRichDocumentExtension(resolvedAbsPath);
      const needsPdfMagicProbe =
        !isRichDoc &&
        attachmentResolved &&
        (MULTIMODAL_IMAGE_MIMES.has(resolvedMime) ||
          isConvertibleHeicMime(resolvedMime) ||
          (!opts?.skipExcerpts && excerptBudget.bytes > 0 && excerptBudget.docReads > 0));
      if (needsPdfMagicProbe) {
        const magicKey = `${resolvedAbsPath}|${resolvedSize}|${resolvedMtimeMs ?? ''}|${resolvedCtimeMs ?? ''}`;
        const cachedMagic = this.pdfMagicCache.get(magicKey);
        if (cachedMagic !== undefined) {
          isRichDoc = cachedMagic;
        } else {
          try {
            const head = Buffer.alloc(5);
            const fd = fs.openSync(resolvedAbsPath, 'r');
            try {
              if (fs.readSync(fd, head, 0, 5, 0) === 5 && head.toString('latin1') === '%PDF-') {
                isRichDoc = true;
              }
            } finally {
              fs.closeSync(fd);
            }
            this.rememberPdfMagic(magicKey, isRichDoc);
          } catch {
            // ignore unreadable probe
          }
        }
      }
      const isSupportedImage =
        !isRichDoc &&
        (MULTIMODAL_IMAGE_MIMES.has(resolvedMime) || isConvertibleHeicMime(resolvedMime)) &&
        resolvedSize <= MAX_PROMPT_IMAGE_BYTES &&
        (opts?.imageRefs?.length ?? images.length) < MAX_PROMPT_IMAGES_PER_TURN;

      if (isSupportedImage && this.deps.attachments && (!opts?.imageRefs || attachmentResolved)) {
        if (opts?.imageRefs) {
          opts.imageRefs.push({
            path: resolvedAbsPath, mimeType: resolvedMime, sizeBytes: resolvedSize,
            mtimeMs: resolvedMtimeMs, ctimeMs: resolvedCtimeMs,
          });
          notes.push(`[Attached image: "${resolvedName}" (${resolvedMime}, path: "${promptPath}")]`);
          continue;
        }
        if (opts?.skipImageLoad) {
          notes.push(
            `[Earlier image omitted from context to reduce request size: "${resolvedName}" (path: "${promptPath}"); ask or re-read the file if needed.]`,
          );
          continue;
        }
        try {
          const decoded = this.readImageDataUrlCachedSync(resolvedAbsPath, {
            sizeBytes: resolvedSize,
            mtimeMs: resolvedMtimeMs,
            ctimeMs: resolvedCtimeMs,
          });
          if (decoded) {
            images.push(decoded);
            notes.push(`[Attached image: "${resolvedName}" (${decoded.mimeType}, path: "${promptPath}")]`);
            continue;
          }
        } catch {
          // Fall back to metadata manifest below.
        }
      }

      const isTextLike =
        TEXT_ATTACHMENT_EXTS.has(ext) ||
        resolvedMime.startsWith('text/') ||
        resolvedMime === 'application/json' ||
        isRichDoc;

      if (!opts?.skipExcerpts && isTextLike && this.deps.attachments && excerptBudget.bytes > 0 && (!isRichDoc || excerptBudget.docReads > 0)) {
        const excerptLimit = Math.min(MAX_PROMPT_TEXT_EXCERPT_BYTES, excerptBudget.bytes);
        if (isRichDoc) excerptBudget.docReads = Math.max(0, excerptBudget.docReads - 1);
        try {
          const { text, truncated } = this.readTextCachedSync(
            conversationAgentId,
            resolvedAbsPath,
            excerptLimit,
            { size: resolvedSize, mtimeMs: resolvedMtimeMs, ctimeMs: resolvedCtimeMs },
          );
          if (text.trim().length > 0 || !isRichDoc) {
            excerptBudget.bytes = Math.max(0, excerptBudget.bytes - Buffer.byteLength(text, 'utf8'));
            const displayMime = resolvedMime === 'application/octet-stream' ? 'text/plain' : resolvedMime;
            const header = `[Attached file: "${resolvedName}" (${displayMime}, ${resolvedSize} bytes, path: "${promptPath}")]`;
            const body = `\`\`\`\n${text}\n\`\`\``;
            const truncNote = truncated
              ? isRichDoc
                ? excerptLimit < MAX_PROMPT_TEXT_EXCERPT_BYTES
                  ? `[truncated at prompt excerpt budget; call ${promptPath !== resolvedAbsPath ? 'ListAttachments for the host path then ' : ''}doc_extract_text]`
                  : `[truncated at 32 KiB; call ${promptPath !== resolvedAbsPath ? 'ListAttachments for the host path then ' : ''}doc_extract_text]`
                : excerptLimit < MAX_PROMPT_TEXT_EXCERPT_BYTES
                  ? '[truncated at prompt excerpt budget]'
                  : '[truncated at 32 KiB]'
              : '';
            notes.push(truncNote ? `${header}\n${body}\n${truncNote}` : `${header}\n${body}`);
            continue;
          }
        } catch {
          // Fall back to metadata manifest below.
        }
      }

      const streamUrl = `/local/attachments/stream?agentId=${encodeURIComponent(conversationAgentId)}&path=${encodeURIComponent(resolvedAbsPath)}`;
      notes.push(
        `[Attached media/file: name="${resolvedName}", mime="${resolvedMime}", sizeBytes=${resolvedSize}, workspacePath="${promptPath}", streamUrl="${streamUrl}"]`,
      );
    }

    return { notes, images };
  }

  buildUserChatMessage(
    conversationAgentId: string,
    text: string,
    refs: RawAttachmentRef[],
    opts?: { skipImageLoad?: boolean; deferImageReads?: boolean; excerptBudget?: { bytes: number; docReads: number } },
  ): ChatMessage {
    if (refs.length === 0) {
      return { role: 'user', content: text };
    }
    const imageRefs = opts?.deferImageReads ? [] as ContextImageReference[] : undefined;
    const { notes, images } = this.resolveUserAttachments(conversationAgentId, refs, { ...opts, imageRefs });
    const noteText = notes.join('\n\n');
    const content = text && noteText ? `${text}\n\n${noteText}` : text || noteText;
    if (imageRefs?.length) {
      return deferContextImages(content, imageRefs, (ref) => this.readImageForVisionFeedback(ref));
    }
    return images.length > 0 ? { role: 'user', content, images } : { role: 'user', content };
  }

  private setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  private touchLru<K, V>(map: Map<K, V>, key: K, value: V): void {
    map.delete(key);
    map.set(key, value);
  }

  private parseDataUrlImage(dataUrl: string): { mimeType: string; base64: string } | null {
    const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
    if (!match || !match[1] || !match[2]) return null;
    let mimeType = match[1].toLowerCase();
    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
    if (!MULTIMODAL_IMAGE_MIMES.has(mimeType)) return null;
    if (Buffer.byteLength(match[2], 'base64') > MAX_PROMPT_IMAGE_BYTES) return null;
    return { mimeType, base64: match[2] };
  }

  private setCachedImageData(absPath: string, entry: CachedImageDataEntry): void {
    if (entry.approxBytes > MAX_IMAGE_DATA_CACHE_BYTES) return;
    const prev = this.imageDataCache.get(absPath);
    if (prev) {
      this.imageDataCacheBytes -= prev.approxBytes;
      this.imageDataCache.delete(absPath);
    }
    while (
      this.imageDataCache.size >= MAX_IMAGE_DATA_CACHE_ENTRIES ||
      this.imageDataCacheBytes + entry.approxBytes > MAX_IMAGE_DATA_CACHE_BYTES
    ) {
      const oldest = this.imageDataCache.entries().next().value as [string, CachedImageDataEntry] | undefined;
      if (!oldest) break;
      this.imageDataCache.delete(oldest[0]);
      this.imageDataCacheBytes -= oldest[1].approxBytes;
    }
    this.imageDataCache.set(absPath, entry);
    this.imageDataCacheBytes += entry.approxBytes;
  }

  private getCachedImageData(
    absPath: string,
    stats?: { sizeBytes?: number; mtimeMs?: number; ctimeMs?: number },
  ): CachedImageDataEntry | null {
    const cached = this.imageDataCache.get(absPath);
    if (!cached) return null;
    if (
      stats?.sizeBytes !== undefined &&
      cached.sizeBytes !== undefined &&
      cached.sizeBytes !== stats.sizeBytes
    ) {
      return null;
    }
    if (
      stats?.mtimeMs !== undefined &&
      cached.mtimeMs !== undefined &&
      cached.mtimeMs !== stats.mtimeMs
    ) {
      return null;
    }
    if (
      stats?.ctimeMs !== undefined &&
      cached.ctimeMs !== undefined &&
      cached.ctimeMs !== stats.ctimeMs
    ) {
      return null;
    }
    this.touchLru(this.imageDataCache, absPath, cached);
    return cached;
  }

  private hasFreshCachedImageData(
    absPath: string,
    stats?: { sizeBytes?: number; mtimeMs?: number; ctimeMs?: number },
  ): boolean {
    const cached = this.getCachedImageData(absPath, stats);
    if (!cached) return false;
    if (stats?.mtimeMs !== undefined && cached.mtimeMs !== stats.mtimeMs) return false;
    if (stats?.ctimeMs !== undefined && cached.ctimeMs !== stats.ctimeMs) return false;
    if (stats?.sizeBytes !== undefined && cached.sizeBytes !== stats.sizeBytes) return false;
    return typeof cached.mtimeMs === 'number' || typeof stats?.mtimeMs !== 'number';
  }

  private async resolveAttachmentFileCachedAsync(
    conversationAgentId: string,
    rawPath: string,
    expectedSizeBytes?: number,
  ): Promise<ResolvedAttachmentMeta | null> {
    const cacheKey = `${conversationAgentId}\0${rawPath}`;
    const cached = this.resolvedAttachmentCache.get(cacheKey);
    if (cached && (expectedSizeBytes === undefined || cached.size === expectedSizeBytes)) {
      try {
        const st = await fs.promises.stat(cached.absPath);
        if (
          st.isFile() &&
          st.size === cached.size &&
          st.mtimeMs === cached.mtimeMs &&
          (cached.ctimeMs === undefined || st.ctimeMs === cached.ctimeMs)
        ) {
          this.touchLru(this.resolvedAttachmentCache, cacheKey, cached);
          return cached;
        }
      } catch {
        // Fall through to full resolution if stat fails (deleted/moved)
      }
      this.resolvedAttachmentCache.delete(cacheKey);
    }
    return this.resolveAttachmentMetaCachedAsync(conversationAgentId, rawPath);
  }

  private async readTextCachedAsync(
    conversationAgentId: string,
    absPath: string,
    maxBytes: number,
    stats: { size: number; mtimeMs?: number; ctimeMs?: number },
  ): Promise<{ text: string; truncated: boolean }> {
    const cacheKey = `${conversationAgentId}\0${absPath}`;
    const cached = this.textExcerptCache.get(cacheKey);
    if (
      cached &&
      cached.size === stats.size &&
      cached.mtimeMs === stats.mtimeMs &&
      cached.ctimeMs === stats.ctimeMs &&
      (!cached.truncated || maxBytes <= cached.capBytes)
    ) {
      this.touchLru(this.textExcerptCache, cacheKey, cached);
      const sliced = sliceUtf8ByByteBudget(cached.text, maxBytes);
      return {
        text: sliced.text,
        truncated: cached.truncated || sliced.truncated,
      };
    }
    const attachments = this.deps.attachments!;
    const res = attachments.readTextAsync
      ? await attachments.readTextAsync(conversationAgentId, absPath, maxBytes)
      : attachments.readText(conversationAgentId, absPath, maxBytes);
    this.setBoundedLru(
      this.textExcerptCache,
      cacheKey,
      {
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        ctimeMs: stats.ctimeMs,
        capBytes: maxBytes,
        text: res.text,
        truncated: res.truncated,
      },
      MAX_TEXT_EXCERPT_CACHE_ENTRIES,
    );
    return res;
  }

  private async readImageDataUrlCachedAsync(
    absPath: string,
    stats?: { sizeBytes?: number; mtimeMs?: number; ctimeMs?: number; expectedAgentId?: string },
  ): Promise<{ mimeType: string; base64: string } | null> {
    const cached = this.getCachedImageData(absPath, stats);
    if (cached) {
      return { mimeType: cached.mimeType, base64: cached.base64 };
    }
    const attachments = this.deps.attachments!;
    const { dataUrl } = attachments.readImageDataUrlAsync
      ? await attachments.readImageDataUrlAsync(absPath, false, stats?.expectedAgentId)
      : attachments.readImageDataUrl(absPath, false);
    const parsed = this.parseDataUrlImage(dataUrl);
    if (parsed) {
      this.setCachedImageData(absPath, {
        agentId: stats?.expectedAgentId,
        sizeBytes: stats?.sizeBytes,
        mtimeMs: stats?.mtimeMs,
        ctimeMs: stats?.ctimeMs,
        approxBytes: Buffer.byteLength(dataUrl, 'utf8'),
        mimeType: parsed.mimeType,
        base64: parsed.base64,
        dataUrl,
      });
    }
    return parsed;
  }

  private resolveAttachmentFileCachedSync(
    conversationAgentId: string,
    rawPath: string,
    expectedSizeBytes?: number,
  ): ResolvedAttachmentMeta {
    const cacheKey = `${conversationAgentId}\0${rawPath}`;
    const cached = this.resolvedAttachmentCache.get(cacheKey);
    if (cached && (expectedSizeBytes === undefined || cached.size === expectedSizeBytes)) {
      try {
        const st = fs.statSync(cached.absPath);
        if (
          st.isFile() &&
          st.size === cached.size &&
          st.mtimeMs === cached.mtimeMs &&
          (cached.ctimeMs === undefined || st.ctimeMs === cached.ctimeMs)
        ) {
          this.touchLru(this.resolvedAttachmentCache, cacheKey, cached);
          return cached;
        }
      } catch {
        // Fall through to full resolution if stat fails (deleted/moved)
      }
      this.resolvedAttachmentCache.delete(cacheKey);
    }
    return this.deps.attachments!.resolveAttachmentFile(conversationAgentId, rawPath);
  }

  private readTextCachedSync(
    conversationAgentId: string,
    absPath: string,
    maxBytes: number,
    stats: { size: number; mtimeMs?: number; ctimeMs?: number },
  ): { text: string; truncated: boolean } {
    const cacheKey = `${conversationAgentId}\0${absPath}`;
    const cached = this.textExcerptCache.get(cacheKey);
    if (
      cached &&
      cached.size === stats.size &&
      cached.mtimeMs === stats.mtimeMs &&
      cached.ctimeMs === stats.ctimeMs &&
      (!cached.truncated || maxBytes <= cached.capBytes)
    ) {
      this.touchLru(this.textExcerptCache, cacheKey, cached);
      const sliced = sliceUtf8ByByteBudget(cached.text, maxBytes);
      return {
        text: sliced.text,
        truncated: cached.truncated || sliced.truncated,
      };
    }
    return this.deps.attachments!.readText(conversationAgentId, absPath, maxBytes);
  }

  private readImageDataUrlCachedSync(
    absPath: string,
    stats?: { sizeBytes?: number; mtimeMs?: number; ctimeMs?: number },
  ): { mimeType: string; base64: string } | null {
    const cached = this.getCachedImageData(absPath, stats);
    if (cached) {
      return { mimeType: cached.mimeType, base64: cached.base64 };
    }
    const { dataUrl } = this.deps.attachments!.readImageDataUrl(absPath, false);
    return this.parseDataUrlImage(dataUrl);
  }

  private async warmImageDataAsync(
    absPath: string,
    opts?: {
      agentId?: string;
      expectedAgentId?: string;
      sizeBytes?: number;
      mtimeMs?: number;
      ctimeMs?: number;
      forceRefresh?: boolean;
    },
  ): Promise<void> {
    const attachments = this.deps.attachments;
    if (!attachments?.readImageDataUrlAsync) return;
    if (!opts?.forceRefresh && this.hasFreshCachedImageData(absPath, opts)) {
      return;
    }
    const inFlight = !opts?.forceRefresh ? this.inFlightImagePrewarm.get(absPath) : undefined;
    if (inFlight) {
      await inFlight;
      return;
    }
    const task = (async () => {
      try {
        const { dataUrl } = await attachments.readImageDataUrlAsync!(absPath, false, opts?.expectedAgentId);
        const parsed = this.parseDataUrlImage(dataUrl);
        if (!parsed) return;
        this.setCachedImageData(absPath, {
          agentId: opts?.agentId,
          sizeBytes: opts?.sizeBytes,
          mtimeMs: opts?.mtimeMs,
          ctimeMs: opts?.ctimeMs,
          approxBytes: Buffer.byteLength(dataUrl, 'utf8'),
          mimeType: parsed.mimeType,
          base64: parsed.base64,
          dataUrl,
        });
      } catch {
        // ignore non-fatal prewarm errors
      }
    })().finally(() => {
      if (this.inFlightImagePrewarm.get(absPath) === task) {
        this.inFlightImagePrewarm.delete(absPath);
      }
    });
    this.inFlightImagePrewarm.set(absPath, task);
    await task;
  }

  private async warmTextExcerptAsync(
    conversationAgentId: string,
    absPath: string,
    stats: { size: number; mtimeMs?: number; ctimeMs?: number },
  ): Promise<void> {
    const attachments = this.deps.attachments;
    if (!attachments?.readTextAsync) return;
    const cacheKey = `${conversationAgentId}\0${absPath}`;
    const cached = this.textExcerptCache.get(cacheKey);
    if (
      cached &&
      cached.size === stats.size &&
      cached.mtimeMs === stats.mtimeMs &&
      cached.ctimeMs === stats.ctimeMs &&
      cached.capBytes >= MAX_PROMPT_TEXT_EXCERPT_BYTES
    ) {
      this.touchLru(this.textExcerptCache, cacheKey, cached);
      return;
    }
    const inFlight = this.inFlightTextPrewarm.get(cacheKey);
    if (inFlight) {
      await inFlight;
      return;
    }
    const task = (async () => {
      try {
        const { text, truncated } = await attachments.readTextAsync!(
          conversationAgentId,
          absPath,
          MAX_PROMPT_TEXT_EXCERPT_BYTES,
        );
        this.setBoundedLru(
          this.textExcerptCache,
          cacheKey,
          {
            size: stats.size,
            mtimeMs: stats.mtimeMs,
            ctimeMs: stats.ctimeMs,
            capBytes: MAX_PROMPT_TEXT_EXCERPT_BYTES,
            text,
            truncated,
          },
          MAX_TEXT_EXCERPT_CACHE_ENTRIES,
        );
      } catch {
        // ignore non-fatal prewarm errors
      }
    })().finally(() => {
      if (this.inFlightTextPrewarm.get(cacheKey) === task) {
        this.inFlightTextPrewarm.delete(cacheKey);
      }
    });
    this.inFlightTextPrewarm.set(cacheKey, task);
    await task;
  }

  private rememberPdfMagic(key: string, isPdf: boolean): void {
    this.setBoundedLru(this.pdfMagicCache, key, isPdf, MAX_PDF_MAGIC_CACHE_ENTRIES);
  }

  private async probePdfMagicAsync(
    absPath: string,
    size: number,
    mtimeMs?: number,
    ctimeMs?: number,
  ): Promise<boolean> {
    const magicKey = `${absPath}|${size}|${mtimeMs ?? ''}|${ctimeMs ?? ''}`;
    const cached = this.pdfMagicCache.get(magicKey);
    if (cached !== undefined) return cached;
    if (size < 5) {
      this.rememberPdfMagic(magicKey, false);
      return false;
    }
    try {
      if (O_NOFOLLOW_FLAG === 0) {
        const lst = await fs.promises.lstat(absPath);
        if (lst.isSymbolicLink() || !lst.isFile()) return false;
      }
      const handle = await fs.promises.open(absPath, fs.constants.O_RDONLY | O_NOFOLLOW_FLAG);
      try {
        const head = Buffer.alloc(5);
        const { bytesRead } = await handle.read(head, 0, 5, 0);
        const isPdf = bytesRead === 5 && head.toString('latin1') === '%PDF-';
        this.rememberPdfMagic(magicKey, isPdf);
        return isPdf;
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      return false;
    }
  }

  private collectAttachmentRefsFromEntries(
    entries: readonly TolerantTranscriptEntry[],
    order: 'chronological' | 'reverse',
  ): RawAttachmentRef[] {
    const refs: RawAttachmentRef[] = [];
    const start = order === 'reverse' ? entries.length - 1 : 0;
    const end = order === 'reverse' ? -1 : entries.length;
    const step = order === 'reverse' ? -1 : 1;
    for (let i = start; i !== end; i += step) {
      const e = entries[i]!;
      if ((e as { branched?: boolean }).branched) continue;
      if (e.kind === 'user-attachment') {
        const att = e as {
          file_path?: string;
          path?: string;
          file_name?: string;
          fileName?: string;
          name?: string;
          mimeType?: string;
          mime_type?: string;
          sizeBytes?: number;
          size?: number;
        };
        const p = att.file_path ?? att.path ?? '';
        if (p) {
          refs.push({
            path: p,
            name: att.file_name ?? att.fileName ?? att.name,
            mimeType: att.mimeType ?? att.mime_type,
            sizeBytes: typeof att.sizeBytes === 'number' ? att.sizeBytes : typeof att.size === 'number' ? att.size : undefined,
          });
        }
      } else if (e.kind === 'message' && !isInternalPeerEntry(e)) {
        const m = e as { role?: string; fromAgent?: unknown } & Record<string, unknown>;
        if (m.role === 'user' || m.fromAgent) {
          refs.push(...this.extractInlineMessageAttachments(m));
        }
      }
    }
    return refs;
  }

  private collectTailAttachmentRefs(tail: TolerantTranscriptEntry[]): RawAttachmentRef[] {
    return this.collectAttachmentRefsFromEntries(tail, 'reverse');
  }

  private async resolveAttachmentMetaCachedAsync(
    conversationAgentId: string,
    rawPath: string,
  ): Promise<ResolvedAttachmentMeta | null> {
    if (!this.deps.attachments) return null;
    const cacheKey = `${conversationAgentId}\0${rawPath}`;
    const inFlight = this.inFlightMetaResolve.get(cacheKey);
    if (inFlight) return inFlight;

    const task = (async (): Promise<ResolvedAttachmentMeta | null> => {
      const cached = this.resolvedAttachmentCache.get(cacheKey);
      if (cached) {
        try {
          const st = await fs.promises.stat(cached.absPath);
          if (
            st.isFile() &&
            st.size === cached.size &&
            st.mtimeMs === cached.mtimeMs &&
            (cached.ctimeMs === undefined || st.ctimeMs === cached.ctimeMs)
          ) {
            this.touchLru(this.resolvedAttachmentCache, cacheKey, cached);
            return cached;
          }
        } catch {
          // Fall through to full resolution if stat fails (deleted/moved)
        }
        this.resolvedAttachmentCache.delete(cacheKey);
      }
      try {
        const rawMeta = this.deps.attachments!.resolveAttachmentFileAsync
          ? await this.deps.attachments!.resolveAttachmentFileAsync(conversationAgentId, rawPath)
          : this.deps.attachments!.resolveAttachmentFile(conversationAgentId, rawPath);
        let mtimeMs = rawMeta.mtimeMs;
        let ctimeMs = rawMeta.ctimeMs;
        if (typeof mtimeMs !== 'number') {
          try {
            const st = await fs.promises.stat(rawMeta.absPath);
            mtimeMs = st.mtimeMs;
            ctimeMs = st.ctimeMs;
          } catch {
            mtimeMs = 0;
          }
        }
        const meta: ResolvedAttachmentMeta = {
          absPath: rawMeta.absPath,
          size: rawMeta.size,
          mtimeMs,
          ctimeMs,
          contentType: rawMeta.contentType,
          name: rawMeta.name,
        };
        this.setBoundedLru(
          this.resolvedAttachmentCache,
          cacheKey,
          meta,
          MAX_RESOLVED_ATTACHMENT_CACHE_ENTRIES,
        );
        return meta;
      } catch {
        this.resolvedAttachmentCache.delete(cacheKey);
        return null;
      }
    })().finally(() => {
      if (this.inFlightMetaResolve.get(cacheKey) === task) {
        this.inFlightMetaResolve.delete(cacheKey);
      }
    });
    this.inFlightMetaResolve.set(cacheKey, task);
    return task;
  }

  private async resolveAttachmentMetaForPrewarm(
    conversationAgentId: string,
    ref: RawAttachmentRef,
  ): Promise<PrewarmResolvedItem | null> {
    const rawPath = ref.path.trim();
    if (!rawPath) return null;
    try {
      let absPath = rawPath;
      let totalSize = typeof ref.sizeBytes === 'number' ? ref.sizeBytes : 0;
      let resolvedName = (ref.name && ref.name.trim()) || path.basename(rawPath) || 'attachment';
      let resolvedMime = (ref.mimeType && ref.mimeType.trim().toLowerCase()) || mimeForFilename(resolvedName);
      if (resolvedMime === 'image/jpg') resolvedMime = 'image/jpeg';
      let mtimeMs: number | undefined;
      let ctimeMs: number | undefined;
      let attachmentResolved = false;

      if (this.deps.attachments) {
        const meta = await this.resolveAttachmentMetaCachedAsync(conversationAgentId, rawPath);
        if (!meta) return null;
        absPath = meta.absPath;
        totalSize = meta.size;
        mtimeMs = meta.mtimeMs;
        ctimeMs = meta.ctimeMs;
        attachmentResolved = true;
        if (!ref.name) resolvedName = meta.name;
        if (!ref.mimeType || resolvedMime === 'application/octet-stream') {
          resolvedMime = meta.contentType.toLowerCase();
          if (resolvedMime === 'image/jpg') resolvedMime = 'image/jpeg';
        }
      } else {
        const st = await fs.promises.stat(rawPath);
        absPath = rawPath;
        totalSize = st.size;
        mtimeMs = st.mtimeMs;
        ctimeMs = st.ctimeMs;
      }
      if (typeof mtimeMs !== 'number') {
        mtimeMs = 0;
      }
      return {
        rawPath,
        ref,
        absPath,
        totalSize,
        mtimeMs,
        ctimeMs,
        displayName: ref.name || resolvedName || path.basename(absPath),
        resolvedMime,
        attachmentResolved,
      };
    } catch {
      return null;
    }
  }

  private async runWithConcurrency(
    tasks: ReadonlyArray<() => Promise<void>>,
    limit = BOX_ATTACHMENT_SYNC_CONCURRENCY,
    signal?: AbortSignal,
  ): Promise<void> {
    if (tasks.length === 0 || signal?.aborted) return;
    let cursor = 0;
    const workerCount = Math.min(limit, tasks.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < tasks.length && !signal?.aborted) {
          const run = tasks[cursor++]!;
          await run();
        }
      }),
    );
  }

  private async prewarmResolvedAttachmentRefs(
    conversationAgentId: string,
    resolvedItems: ReadonlyArray<PrewarmResolvedItem>,
    opts?: { chronological?: boolean },
  ): Promise<void> {
    if (!this.deps.attachments || resolvedItems.length === 0) return;
    const attachments = this.deps.attachments;
    const resolvedFlags = await Promise.all(
      resolvedItems.map(async (item) => {
        if (!item.attachmentResolved) return { item, isRichDoc: false, isSupportedImage: false, isTextLike: false };
        const ext = path.extname(item.displayName || item.absPath).toLowerCase();
        let isRichDoc = isRichDocumentExtension(ext) || isRichDocumentExtension(item.absPath);
        if (!isRichDoc) {
          isRichDoc = await this.probePdfMagicAsync(item.absPath, item.totalSize, item.mtimeMs, item.ctimeMs);
        }
        const isSupportedImage =
          !isRichDoc &&
          (MULTIMODAL_IMAGE_MIMES.has(item.resolvedMime) || isConvertibleHeicMime(item.resolvedMime)) &&
          item.totalSize <= MAX_PROMPT_IMAGE_BYTES;
        const isTextLike =
          !isSupportedImage &&
          (TEXT_ATTACHMENT_EXTS.has(ext) ||
            item.resolvedMime.startsWith('text/') ||
            item.resolvedMime === 'application/json' ||
            isRichDoc);
        return { item, isRichDoc, isSupportedImage, isTextLike };
      }),
    );

    const imageEntries = resolvedFlags.filter((e) => e.isSupportedImage);
    const imagesToWarm = opts?.chronological
      ? imageEntries.slice(-MAX_PROMPT_IMAGES_PER_TURN)
      : imageEntries.slice(0, MAX_PROMPT_IMAGES_PER_TURN);
    const imageWarmSet = new Set(imagesToWarm.map((e) => e.item.absPath));

    const imageTasks: Array<() => Promise<void>> = [];
    const textCandidates: Array<{ item: PrewarmResolvedItem; isRichDoc: boolean }> = [];
    let richDocReads = 0;
    let plainTextReads = 0;

    for (const { item, isRichDoc, isSupportedImage, isTextLike } of resolvedFlags) {
      if (!item.attachmentResolved) continue;
      if (isSupportedImage) {
        if (!imageWarmSet.has(item.absPath)) continue;
        imageWarmSet.delete(item.absPath);
        if (attachments.readImageDataUrlAsync) {
          imageTasks.push(() =>
            this.warmImageDataAsync(item.absPath, {
              agentId: conversationAgentId,
              expectedAgentId: conversationAgentId,
              sizeBytes: item.totalSize,
              mtimeMs: item.mtimeMs,
              ctimeMs: item.ctimeMs,
            }),
          );
        } else if (isConvertibleHeicMime(item.resolvedMime) && attachments.prewarmHeicFiles) {
          imageTasks.push(async () => {
            await attachments.prewarmHeicFiles!([item.absPath], conversationAgentId);
          });
        }
        continue;
      }

      if (
        isTextLike &&
        attachments.readTextAsync &&
        (isRichDoc ? richDocReads < MAX_PROMPT_RICH_DOC_READS : plainTextReads < MAX_PREWARM_TEXT_READS)
      ) {
        if (isRichDoc) richDocReads += 1;
        else plainTextReads += 1;
        textCandidates.push({ item, isRichDoc });
      }
    }

    const warmTextTasks = async () => {
      if (textCandidates.length === 0) return;
      if (!opts?.chronological) {
        await this.runWithConcurrency(
          textCandidates.map(({ item }) => () =>
            this.warmTextExcerptAsync(conversationAgentId, item.absPath, {
              size: item.totalSize,
              mtimeMs: item.mtimeMs,
              ctimeMs: item.ctimeMs,
            }),
          ),
        );
        return;
      }
      // Chronological prewarm mirrors buildChatHistory's cumulative 48 KiB excerpt budget
      // and stops warming further text/rich-doc attachments once the budget is exhausted.
      let remainingExcerptBytes = MAX_PROMPT_TOTAL_EXCERPT_BYTES;
      for (const { item } of textCandidates) {
        if (remainingExcerptBytes <= 0) break;
        const cacheKey = `${conversationAgentId}\0${item.absPath}`;
        let cached = this.textExcerptCache.get(cacheKey);
        if (
          !(
            cached &&
            cached.size === item.totalSize &&
            cached.mtimeMs === item.mtimeMs &&
            cached.ctimeMs === item.ctimeMs &&
            cached.capBytes >= MAX_PROMPT_TEXT_EXCERPT_BYTES
          )
        ) {
          await this.warmTextExcerptAsync(conversationAgentId, item.absPath, {
            size: item.totalSize,
            mtimeMs: item.mtimeMs,
            ctimeMs: item.ctimeMs,
          });
          cached = this.textExcerptCache.get(cacheKey);
        }
        if (cached && (cached.text.trim().length > 0 || !isRichDocumentExtension(item.absPath))) {
          const cap = Math.min(MAX_PROMPT_TEXT_EXCERPT_BYTES, remainingExcerptBytes);
          const sliced = sliceUtf8ByByteBudget(cached.text, cap);
          remainingExcerptBytes = Math.max(0, remainingExcerptBytes - Buffer.byteLength(sliced.text, 'utf8'));
        }
      }
    };

    await Promise.all([this.runWithConcurrency(imageTasks), warmTextTasks()]);
  }

  /** Asynchronously resolve, probe PDF magic, and prewarm text/recent images for all unique refs in transcript entries. */
  async prewarmTranscriptAttachments(
    conversationAgentId: string,
    entries: readonly TolerantTranscriptEntry[],
  ): Promise<void> {
    if (entries.length === 0) return;
    const refs = this.collectAttachmentRefsFromEntries(entries, 'chronological');
    if (refs.length === 0) return;

    const uniqueRefs: RawAttachmentRef[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const rawPath = ref.path.trim();
      if (!rawPath || seen.has(rawPath)) continue;
      seen.add(rawPath);
      uniqueRefs.push(ref);
    }
    if (uniqueRefs.length === 0) return;

    const validItems: PrewarmResolvedItem[] = [];
    await this.runWithConcurrency(
      uniqueRefs.map((ref) => async () => {
        const item = await this.resolveAttachmentMetaForPrewarm(conversationAgentId, ref);
        if (item) validItems.push(item);
      }),
      BOX_ATTACHMENT_SYNC_CONCURRENCY,
    );
    if (validItems.length === 0) return;

    // Preserve chronological order of validItems after bounded concurrent resolution.
    const byRawPath = new Map(validItems.map((item) => [item.rawPath, item]));
    const orderedItems = uniqueRefs
      .map((ref) => byRawPath.get(ref.path.trim()))
      .filter((item): item is PrewarmResolvedItem => item !== undefined);

    await this.prewarmResolvedAttachmentRefs(conversationAgentId, orderedItems, { chronological: true });
  }

  async syncTurnAttachmentsToBox(
    conversationAgentId: string,
    tail: TolerantTranscriptEntry[],
    opts?: { deferUploads?: boolean },
  ): Promise<Array<{ name: string; hostPath: string; boxPath: string }>> {
    const refs = this.collectTailAttachmentRefs(tail);
    if (refs.length === 0) return [];

    const uniqueRefs: RawAttachmentRef[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const rawPath = ref.path.trim();
      if (!rawPath || seen.has(rawPath)) continue;
      seen.add(rawPath);
      uniqueRefs.push(ref);
    }
    if (uniqueRefs.length === 0) return [];

    const resolvedItems = await Promise.all(
      uniqueRefs.map((ref) => this.resolveAttachmentMetaForPrewarm(conversationAgentId, ref)),
    );
    const validItems = resolvedItems.filter(
      (item): item is NonNullable<typeof item> => item !== null,
    );
    const prewarmPromise = opts?.deferUploads
      ? Promise.resolve()
      : this.prewarmResolvedAttachmentRefs(conversationAgentId, validItems);

    if (this.deps.boxManager.isBoxDisabledForAgent(conversationAgentId)) {
      await prewarmPromise;
      return [];
    }
    const client = this.deps.boxManager.getClientForAgent(conversationAgentId);
    if (!client) {
      await prewarmPromise;
      return [];
    }
    const boxScopeKey = this.resolveBoxScopeKey(conversationAgentId, client);
    const hostMountKey = `${conversationAgentId}:${boxScopeKey}`;
    const mapKey = `${conversationAgentId}:${boxScopeKey}`;

    if (process.env.ROKBOT_HOST_MEMORY_MOUNTS === '1') {
      let hostDataMounted = this.boxHostDataAccessible.get(hostMountKey);
      if (hostDataMounted === undefined) {
        try {
          const st = await client.statFile(path.join(this.deps.db.agentsDir, conversationAgentId, 'attachments'));
          hostDataMounted = st.exists !== false;
        } catch {
          hostDataMounted = false;
        }
        this.boxHostDataAccessible.set(hostMountKey, hostDataMounted);
      }
      if (hostDataMounted) {
        await prewarmPromise;
        return [];
      }
    }

    let map = this.boxAttachmentMap.get(mapKey);
    if (!map) {
      map = new Map<string, string>();
      this.boxAttachmentMap.set(mapKey, map);
    }
    let plannedMap = this.plannedBoxAttachmentMap.get(mapKey);
    if (!plannedMap) {
      plannedMap = new Map<string, string>();
      this.plannedBoxAttachmentMap.set(mapKey, plannedMap);
    }
    let syncMeta = this.boxAttachmentSyncMeta.get(conversationAgentId);
    if (!syncMeta) {
      syncMeta = new Map<string, { boxPath: string; size: number; mtimeMs: number }>();
      this.boxAttachmentSyncMeta.set(conversationAgentId, syncMeta);
    }

    interface PendingAttachmentUpload {
      slot: number;
      displayName: string;
      absPath: string;
      boxPath: string;
      totalSize: number;
      mtimeMs: number;
    }

    const syncedSlots: Array<{ name: string; hostPath: string; boxPath: string } | undefined> = [];
    const uploads: PendingAttachmentUpload[] = [];
    const usedBoxPaths = new Set<string>();
    const ownerUserId = this.deps.db.getAgentRecord(conversationAgentId)?.ownerUserId;

    for (const item of validItems) {
      const slot = syncedSlots.length;
      syncedSlots.push(undefined);
      try {
        const boxPath = computeBoxAttachmentPath({
          ownerUserId,
          conversationAgentId,
          fileName: item.displayName,
          hostAbsPath: item.absPath,
          usedBoxPaths,
        });
        const metaKey = `${boxScopeKey}:${item.absPath}`;
        const cachedSync = syncMeta.get(metaKey);
        if (
          cachedSync &&
          cachedSync.boxPath === boxPath &&
          cachedSync.size === item.totalSize &&
          cachedSync.mtimeMs === item.mtimeMs
        ) {
          this.recordSyncedAttachment(
            conversationAgentId,
            mapKey,
            map,
            syncMeta,
            boxScopeKey,
            item.absPath,
            cachedSync.boxPath,
            item.totalSize,
            item.mtimeMs,
          );
          syncedSlots[slot] = { name: item.displayName, hostPath: item.absPath, boxPath: cachedSync.boxPath };
          continue;
        }
        plannedMap.set(item.absPath, boxPath);
        if (opts?.deferUploads) {
          syncedSlots[slot] = { name: item.displayName, hostPath: item.absPath, boxPath };
        }
        uploads.push({
          slot,
          displayName: item.displayName,
          absPath: item.absPath,
          boxPath,
          totalSize: item.totalSize,
          mtimeMs: item.mtimeMs,
        });
      } catch {
        // non-fatal if attachment missing
      }
    }

    if (uploads.length > 0) {
      const runUploads = async () => {
        let cursor = 0;
        const workerCount = Math.min(BOX_ATTACHMENT_SYNC_CONCURRENCY, uploads.length);
        const chunkSize = 1024 * 1024;
        const runWorker = async () => {
          while (cursor < uploads.length) {
            const item = uploads[cursor++]!;
            try {
              if (item.totalSize <= 0) {
                await client.writeFileChunk({
                  path: item.boxPath,
                  offset: 0,
                  data: '',
                  truncate: true,
                  mkdirs: true,
                  final: true,
                });
              } else {
                const chunkBuf = Buffer.allocUnsafe(Math.min(chunkSize, item.totalSize));
                const fh = await fs.promises.open(item.absPath, 'r');
                try {
                  let offset = 0;
                  while (offset < item.totalSize) {
                    const toRead = Math.min(chunkSize, item.totalSize - offset);
                    const { bytesRead } = await fh.read(chunkBuf, 0, toRead, offset);
                    if (bytesRead <= 0) break;
                    const isFinal = offset + bytesRead >= item.totalSize;
                    await client.writeFileChunk({
                      path: item.boxPath,
                      offset,
                      data: chunkBuf.subarray(0, bytesRead).toString('base64'),
                      truncate: offset === 0,
                      mkdirs: offset === 0,
                      final: isFinal,
                    });
                    offset += bytesRead;
                  }
                } finally {
                  await fh.close();
                }
              }
              this.recordSyncedAttachment(
                conversationAgentId,
                mapKey,
                map,
                syncMeta,
                boxScopeKey,
                item.absPath,
                item.boxPath,
                item.totalSize,
                item.mtimeMs,
              );
              syncedSlots[item.slot] = { name: item.displayName, hostPath: item.absPath, boxPath: item.boxPath };
            } catch {
              // non-fatal if boxd is offline or attachment missing
            }
          }
        };
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      };

      if (opts?.deferUploads) {
        const prior = this.pendingBoxSyncs.get(conversationAgentId) ?? Promise.resolve();
        const chained = prior.then(runUploads, runUploads).finally(() => {
          if (this.pendingBoxSyncs.get(conversationAgentId) === chained) {
            this.pendingBoxSyncs.delete(conversationAgentId);
          }
        });
        this.pendingBoxSyncs.set(conversationAgentId, chained);
        return syncedSlots.filter((entry): entry is { name: string; hostPath: string; boxPath: string } => entry !== undefined);
      }
      await runUploads();
    }

    await prewarmPromise;
    return syncedSlots.filter((entry): entry is { name: string; hostPath: string; boxPath: string } => entry !== undefined);
  }

  collectRecentTurnImages(
    conversationAgentId: string,
  ): Array<{ mimeType: string; base64: string }> {
    const tail = this.deps.db.getTranscriptTail(conversationAgentId, undefined, 12).entries;
    const refs: RawAttachmentRef[] = [];
    for (let i = tail.length - 1; i >= 0; i--) {
      const e = tail[i] as Record<string, unknown>;
      if (e.kind === 'send-message') break;
      if (e.kind === 'user-attachment') {
        const p = typeof e.file_path === 'string' ? e.file_path : '';
        if (p) {
          refs.unshift({
            path: p,
            name: typeof e.file_name === 'string' ? e.file_name : undefined,
          });
        }
      } else if (e.kind === 'message' && e.role === 'user') {
        const inline = this.extractInlineMessageAttachments(e);
        if (inline.length > 0) refs.unshift(...inline);
      }
    }
    if (refs.length === 0) return [];
    const { images } = this.resolveUserAttachments(conversationAgentId, refs, { skipExcerpts: true });
    return images.slice(-2);
  }

  private countVerifiedPrefixMessages(
    messages: readonly ChatMessage[],
    previous: SentPrefixState | null | undefined,
    compactionSeq = 0,
  ): number {
    if (!previous || compactionSeq !== (previous.compactionSeq ?? 0)) return 0;
    const limit = Math.min(previous.messages.length, previous.sourceHashes.length);
    let wire = 0;
    let source = 0;
    let verifiedSource = 0;
    while (wire < limit) {
      const key = previous.sourceHashes[wire]!;
      if (source < messages.length) {
        const msg = messages[source]!;
        const digest = imageSourceIdentity(msg) ?? stablePrefixMessageDigest(msg);
        const msgKey = isContextReminder(msg) ? `reminder:${digest}` : digest;
        if (key === msgKey) {
          source++;
          wire++;
          verifiedSource = source;
          continue;
        }
      }
      if (key.startsWith('reminder:') && wire > 0) {
        wire++;
      } else {
        break;
      }
    }
    return wire < limit || source >= messages.length ? verifiedSource : source;
  }

  async prewarmHeicForMessages(
    messages: readonly ChatMessage[],
    opts?: { previous?: SentPrefixState | null; compactionSeq?: number; signal?: AbortSignal },
  ): Promise<void> {
    if (opts?.signal?.aborted) return;
    const attachments = this.deps.attachments;
    if (!attachments) return;
    const deferredEntries: Array<{ msgIndex: number; ref: ContextImageReference }> = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role !== 'user') continue;
      const refs = getDeferredContextImages(m);
      if (!refs) continue;
      for (const ref of refs) {
        deferredEntries.push({ msgIndex: i, ref });
      }
    }
    if (deferredEntries.length === 0) return;

    const surviving = deferredEntries.slice(-MAX_PROMPT_IMAGES_PER_TURN);
    const verifiedPrefixCount = this.countVerifiedPrefixMessages(
      messages,
      opts?.previous,
      opts?.compactionSeq ?? 0,
    );
    const unmaterialized = surviving.filter((entry) => entry.msgIndex >= verifiedPrefixCount);
    if (unmaterialized.length === 0) return;

    const uniqueRefs = new Map<string, ContextImageReference>();
    for (const { ref } of unmaterialized) {
      uniqueRefs.set(ref.path, ref);
    }

    if (attachments.readImageDataUrlAsync) {
      const refsToWarm: ContextImageReference[] = [];
      for (const ref of uniqueRefs.values()) {
        if (!this.hasFreshCachedImageData(ref.path, ref)) {
          refsToWarm.push(ref);
        }
      }
      if (refsToWarm.length === 0) return;
      await this.runWithConcurrency(
        refsToWarm.map((ref) => () =>
          this.warmImageDataAsync(ref.path, {
            sizeBytes: ref.sizeBytes,
            mtimeMs: ref.mtimeMs,
            ctimeMs: ref.ctimeMs,
          }),
        ),
        BOX_ATTACHMENT_SYNC_CONCURRENCY,
        opts?.signal,
      );
      return;
    }

    if (!attachments.prewarmHeicFiles || process.platform !== 'darwin') return;
    const heicPaths = [...uniqueRefs.values()]
      .filter((ref) => isConvertibleHeicMime(ref.mimeType))
      .map((ref) => ref.path);
    if (heicPaths.length > 0) {
      await attachments.prewarmHeicFiles(heicPaths);
    }
  }

  async prewarmHeicForToolResult(execRes: ToolExecutionResult): Promise<void> {
    const attachments = this.deps.attachments;
    if (!attachments) return;
    const candidates: Array<{ path: string; mimeType: string; sizeBytes?: number }> = [];
    if (Array.isArray(execRes.visionAttachments)) {
      for (const ref of execRes.visionAttachments) {
        if (ref?.path) candidates.push(ref);
      }
    }
    if (execRes.imageAttachment && execRes.skipImageVisionFeedback !== true) {
      candidates.push(execRes.imageAttachment);
    }
    if (candidates.length === 0) return;

    const uniquePaths = new Set<string>();
    const validCandidates: Array<{ path: string; mimeType: string; sizeBytes?: number }> = [];
    for (const ref of candidates) {
      if (!ref.path || uniquePaths.has(ref.path)) continue;
      uniquePaths.add(ref.path);
      let mime = (ref.mimeType || '').toLowerCase();
      if (mime === 'image/jpg') mime = 'image/jpeg';
      if (!MULTIMODAL_IMAGE_MIMES.has(mime) && !isConvertibleHeicMime(mime)) continue;
      if (typeof ref.sizeBytes === 'number' && ref.sizeBytes > MAX_PROMPT_IMAGE_BYTES) continue;
      validCandidates.push(ref);
    }
    if (validCandidates.length === 0) return;

    if (attachments.readImageDataUrlAsync) {
      await this.runWithConcurrency(
        validCandidates.map((ref) => () =>
          this.warmImageDataAsync(ref.path, {
            sizeBytes: ref.sizeBytes,
            forceRefresh: true,
          }),
        ),
      );
      return;
    }

    if (!attachments.prewarmHeicFiles || process.platform !== 'darwin') return;
    const heicPaths = validCandidates
      .filter((ref) => isConvertibleHeicMime(ref.mimeType))
      .map((ref) => ref.path);
    if (heicPaths.length > 0) {
      await attachments.prewarmHeicFiles(heicPaths);
    }
  }

  async collectVisionFramesAsync(execRes: ToolExecutionResult): Promise<VisionFrame[]> {
    const out: VisionFrame[] = [];
    const screenUnchanged = (execRes.output as { screenUnchanged?: boolean } | null)?.screenUnchanged === true;
    const seenPaths = new Set<string>();
    const candidates: Array<{
      path: string;
      mimeType: string;
      sizeBytes?: number;
      observationNote?: string;
    }> = [];
    if (Array.isArray(execRes.visionAttachments)) {
      for (const ref of execRes.visionAttachments) {
        candidates.push(ref);
      }
    }
    if (execRes.imageAttachment && execRes.skipImageVisionFeedback !== true) {
      candidates.push(execRes.imageAttachment);
    }
    for (const ref of candidates) {
      if (!ref?.path || seenPaths.has(ref.path)) continue;
      seenPaths.add(ref.path);
      const frame = await this.readImageForVisionFeedbackAsync(ref);
      if (frame) {
        out.push({
          ...frame,
          ...(screenUnchanged ? { screenUnchanged } : {}),
          ...(ref.observationNote ? { observationNote: ref.observationNote } : {}),
        });
      }
    }
    return out;
  }

  collectVisionFrames(execRes: ToolExecutionResult): VisionFrame[] {
    const out: VisionFrame[] = [];
    const screenUnchanged = (execRes.output as { screenUnchanged?: boolean } | null)?.screenUnchanged === true;
    const seenPaths = new Set<string>();
    const candidates: Array<{
      path: string;
      mimeType: string;
      sizeBytes?: number;
      observationNote?: string;
    }> = [];
    if (Array.isArray(execRes.visionAttachments)) {
      for (const ref of execRes.visionAttachments) {
        candidates.push(ref);
      }
    }
    if (execRes.imageAttachment && execRes.skipImageVisionFeedback !== true) {
      candidates.push(execRes.imageAttachment);
    }
    for (const ref of candidates) {
      if (!ref?.path || seenPaths.has(ref.path)) continue;
      seenPaths.add(ref.path);
      const frame = this.readImageForVisionFeedback(ref);
      if (frame) {
        out.push({
          ...frame,
          ...(screenUnchanged ? { screenUnchanged } : {}),
          ...(ref.observationNote ? { observationNote: ref.observationNote } : {}),
        });
      }
    }
    return out;
  }

  buildVisionObservationMessage(
    frames: VisionFrame[],
    sent: ChatMessage[],
  ): ChatMessage | undefined {
    // A cached file can outlive the model's context. Only omit a repeat if
    // identical image bytes are still in the sent prompt or this tool batch.
    if (frames.some((f) => f.screenUnchanged)) {
      const last = sent.findLast((m) => m.role === 'user' && m.content.startsWith(TOOL_SCREENSHOT_OBSERVATION_PREFIX));
      const previous = last?.role === 'user' ? last.images : undefined;
      frames = frames.filter((f, i) => {
        if (!f.screenUnchanged) return true;
        const same = (img: VisionFrame) => img.mimeType === f.mimeType && img.base64 === f.base64;
        return !previous?.some(same) && !frames.some((img, j) => j < i && same(img));
      });
      if (!frames.length) return undefined;
    }
    const notes = [...new Set(frames.map((f) => f.observationNote?.trim()).filter((n): n is string => Boolean(n)))];
    const content =
      notes.length > 0
        ? `${TOOL_SCREENSHOT_OBSERVATION_PREFIX}\n${notes.join('\n')}`
        : TOOL_SCREENSHOT_OBSERVATION_PREFIX;
    return {
      role: 'user',
      content,
      images: frames.map(({ mimeType, base64 }) => ({ mimeType, base64 })),
    };
  }

  private async readImageForVisionFeedbackAsync(imageAttachment: {
    path: string;
    mimeType: string;
    sizeBytes?: number;
    mtimeMs?: number;
    ctimeMs?: number;
  }): Promise<{ mimeType: string; base64: string } | null> {
    if (!this.deps.attachments) return null;
    let mime = (imageAttachment.mimeType || '').toLowerCase();
    if (mime === 'image/jpg') mime = 'image/jpeg';
    if (!MULTIMODAL_IMAGE_MIMES.has(mime) && !isConvertibleHeicMime(mime)) return null;
    if (typeof imageAttachment.sizeBytes === 'number' && imageAttachment.sizeBytes > MAX_PROMPT_IMAGE_BYTES) {
      return null;
    }
    try {
      return await this.readImageDataUrlCachedAsync(imageAttachment.path, {
        sizeBytes: imageAttachment.sizeBytes,
        mtimeMs: imageAttachment.mtimeMs,
        ctimeMs: imageAttachment.ctimeMs,
      });
    } catch {
      return null;
    }
  }

  private readImageForVisionFeedback(imageAttachment: {
    path: string;
    mimeType: string;
    sizeBytes?: number;
    mtimeMs?: number;
    ctimeMs?: number;
  }): { mimeType: string; base64: string } | null {
    if (!this.deps.attachments) return null;
    let mime = (imageAttachment.mimeType || '').toLowerCase();
    if (mime === 'image/jpg') mime = 'image/jpeg';
    if (!MULTIMODAL_IMAGE_MIMES.has(mime) && !isConvertibleHeicMime(mime)) return null;
    if (typeof imageAttachment.sizeBytes === 'number' && imageAttachment.sizeBytes > MAX_PROMPT_IMAGE_BYTES) {
      return null;
    }
    try {
      return this.readImageDataUrlCachedSync(imageAttachment.path, {
        sizeBytes: imageAttachment.sizeBytes,
        mtimeMs: imageAttachment.mtimeMs,
        ctimeMs: imageAttachment.ctimeMs,
      });
    } catch {
      return null;
    }
  }
}
