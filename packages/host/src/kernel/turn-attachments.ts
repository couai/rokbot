import fs from 'node:fs';
import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { BoxManager } from '../box/client.js';
import { mimeForFilename } from '../server/attachments.js';
import type { HostDatabase } from '../storage/db.js';
import { computeBoxAttachmentPath } from './attachment-paths.js';
import { isRichDocumentExtension } from '../util/doc-extract.js';
import { deferContextImages, getDeferredContextImages, MAX_CONTEXT_IMAGES, type ContextImageReference } from './engine/image-context.js';
import { TOOL_SCREENSHOT_OBSERVATION_PREFIX } from './engine/index.js';
import type { ChatMessage } from './providers/types.js';
import type { ToolExecutionResult } from './tools.js';

export interface AttachmentReader {
  readImageDataUrl(rawPath: string, enforceImageMime?: boolean): { dataUrl: string };
  prewarmHeicFiles?(rawPaths: readonly string[], expectedAgentId?: string): Promise<void>;
  readText(agentId: string, rawPath: string, maxBytes?: number): { text: string; truncated: boolean };
  resolveAttachmentFile(agentId: string, rawPath: string): {
    absPath: string;
    size: number;
    mtimeMs?: number;
    ctimeMs?: number;
    contentType: string;
    name: string;
  };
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
  private readonly boxHostDataAccessible = new Map<string, boolean>();
  private readonly boxAttachmentSyncMeta = new Map<
    string,
    Map<string, { boxPath: string; size: number; mtimeMs: number }>
  >();

  constructor(private readonly deps: TurnAttachmentsDeps) {}

  clear(agentId: string): void {
    const prefix = `${agentId}:`;
    for (const k of this.boxAttachmentMap.keys()) {
      if (k === agentId || k.startsWith(prefix)) this.boxAttachmentMap.delete(k);
    }
    for (const k of this.boxHostDataAccessible.keys()) {
      if (k === agentId || k.startsWith(prefix)) this.boxHostDataAccessible.delete(k);
    }
    for (const k of this.boxAttachmentSyncMeta.keys()) {
      if (k === agentId || k.startsWith(prefix)) this.boxAttachmentSyncMeta.delete(k);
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
          const meta = this.deps.attachments.resolveAttachmentFile(conversationAgentId, rawPath);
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
      const promptPath =
        (activeClient
          ? this.boxAttachmentMap.get(`${conversationAgentId}:${this.resolveBoxScopeKey(conversationAgentId, activeClient)}`)?.get(resolvedAbsPath)
          : undefined) ?? resolvedAbsPath;

      const ext = path.extname(resolvedName || resolvedAbsPath).toLowerCase();
      let isRichDoc = isRichDocumentExtension(ext) || isRichDocumentExtension(resolvedAbsPath);
      if (!isRichDoc && attachmentResolved && (!opts?.skipExcerpts || MULTIMODAL_IMAGE_MIMES.has(resolvedMime))) {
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
        } catch {
          // ignore unreadable probe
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
          const { dataUrl } = this.deps.attachments.readImageDataUrl(resolvedAbsPath, false);
          const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
          if (match && match[1] && match[2]) {
            let mimeType = match[1].toLowerCase();
            if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
            if (
              MULTIMODAL_IMAGE_MIMES.has(mimeType) &&
              Buffer.byteLength(match[2], 'base64') <= MAX_PROMPT_IMAGE_BYTES
            ) {
              images.push({ mimeType, base64: match[2] });
              notes.push(`[Attached image: "${resolvedName}" (${mimeType}, path: "${promptPath}")]`);
              continue;
            }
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
          const { text, truncated } = this.deps.attachments.readText(
            conversationAgentId,
            resolvedAbsPath,
            excerptLimit,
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

  async syncTurnAttachmentsToBox(
    conversationAgentId: string,
    tail: TolerantTranscriptEntry[],
  ): Promise<Array<{ name: string; hostPath: string; boxPath: string }>> {
    if (this.deps.boxManager.isBoxDisabledForAgent(conversationAgentId)) return [];
    const client = this.deps.boxManager.getClientForAgent(conversationAgentId);
    if (!client) return [];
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
      if (hostDataMounted) return [];
    }

    const refs: RawAttachmentRef[] = [];
    for (let i = tail.length - 1; i >= 0; i--) {
      const e = tail[i]!;
      if (e.kind === 'user-attachment') {
        const att = e as { file_path?: string; path?: string; file_name?: string; fileName?: string; name?: string };
        const p = att.file_path ?? att.path ?? '';
        if (p) refs.push({ path: p, name: att.file_name ?? att.fileName ?? att.name });
      } else if (e.kind === 'message') {
        const m = e as { role?: string } & Record<string, unknown>;
        if (m.role === 'user') {
          refs.push(...this.extractInlineMessageAttachments(m));
        }
      }
    }
    if (refs.length === 0) return [];

    let map = this.boxAttachmentMap.get(mapKey);
    if (!map) {
      map = new Map<string, string>();
      this.boxAttachmentMap.set(mapKey, map);
    }
    let syncMeta = this.boxAttachmentSyncMeta.get(conversationAgentId);
    if (!syncMeta) {
      syncMeta = new Map<string, { boxPath: string; size: number; mtimeMs: number }>();
      this.boxAttachmentSyncMeta.set(conversationAgentId, syncMeta);
    }

    const synced: Array<{ name: string; hostPath: string; boxPath: string }> = [];
    const seen = new Set<string>();
    const usedBoxPaths = new Set<string>();
    for (const ref of refs) {
      const rawPath = ref.path.trim();
      if (!rawPath || seen.has(rawPath)) continue;
      seen.add(rawPath);
      try {
        const meta = this.deps.attachments
          ? this.deps.attachments.resolveAttachmentFile(conversationAgentId, rawPath)
          : { absPath: rawPath, size: fs.statSync(rawPath).size, name: ref.name || path.basename(rawPath) };
        const displayName = ref.name || meta.name || path.basename(meta.absPath);
        const boxPath = computeBoxAttachmentPath({
          ownerUserId: this.deps.db.getAgentRecord(conversationAgentId)?.ownerUserId,
          conversationAgentId,
          fileName: displayName,
          hostAbsPath: meta.absPath,
          usedBoxPaths,
        });
        const totalSize = meta.size;
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(meta.absPath).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        const metaKey = `${boxScopeKey}:${meta.absPath}`;
        const cachedSync = syncMeta.get(metaKey);
        if (cachedSync && cachedSync.boxPath === boxPath && cachedSync.size === totalSize && cachedSync.mtimeMs === mtimeMs) {
          this.recordSyncedAttachment(conversationAgentId, mapKey, map, syncMeta, boxScopeKey, meta.absPath, cachedSync.boxPath, totalSize, mtimeMs);
          synced.push({ name: displayName, hostPath: meta.absPath, boxPath: cachedSync.boxPath });
          continue;
        }
        if (totalSize <= 0) {
          await client.writeFileChunk({
            path: boxPath,
            offset: 0,
            data: '',
            truncate: true,
            mkdirs: true,
            final: true,
          });
        } else {
          const chunkSize = 1024 * 1024;
          const chunkBuf = Buffer.allocUnsafe(chunkSize);
          const fd = fs.openSync(meta.absPath, 'r');
          try {
            let offset = 0;
            while (offset < totalSize) {
              const toRead = Math.min(chunkSize, totalSize - offset);
              const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, offset);
              if (bytesRead <= 0) break;
              const isFinal = offset + bytesRead >= totalSize;
              await client.writeFileChunk({
                path: boxPath,
                offset,
                data: chunkBuf.subarray(0, bytesRead).toString('base64'),
                truncate: offset === 0,
                mkdirs: offset === 0,
                final: isFinal,
              });
              offset += bytesRead;
            }
          } finally {
            fs.closeSync(fd);
          }
        }
        this.recordSyncedAttachment(conversationAgentId, mapKey, map, syncMeta, boxScopeKey, meta.absPath, boxPath, totalSize, mtimeMs);
        synced.push({ name: displayName, hostPath: meta.absPath, boxPath });
      } catch {
        // non-fatal if boxd is offline or attachment missing
      }
    }
    return synced;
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

  async prewarmHeicForMessages(messages: readonly ChatMessage[]): Promise<void> {
    if (!this.deps.attachments?.prewarmHeicFiles || process.platform !== 'darwin') return;
    const paths: string[] = [];
    for (const m of messages) {
      if (m.role !== 'user') continue;
      const refs = getDeferredContextImages(m);
      if (!refs) continue;
      for (const ref of refs) {
        if (isConvertibleHeicMime(ref.mimeType)) paths.push(ref.path);
      }
    }
    if (paths.length > 0) {
      await this.deps.attachments.prewarmHeicFiles(paths);
    }
  }

  async prewarmHeicForToolResult(execRes: ToolExecutionResult): Promise<void> {
    if (!this.deps.attachments?.prewarmHeicFiles || process.platform !== 'darwin') return;
    const paths: string[] = [];
    if (Array.isArray(execRes.visionAttachments)) {
      for (const ref of execRes.visionAttachments) {
        if (ref?.path && isConvertibleHeicMime(ref.mimeType)) paths.push(ref.path);
      }
    }
    if (execRes.imageAttachment && execRes.skipImageVisionFeedback !== true && isConvertibleHeicMime(execRes.imageAttachment.mimeType)) {
      paths.push(execRes.imageAttachment.path);
    }
    if (paths.length > 0) {
      await this.deps.attachments.prewarmHeicFiles(paths);
    }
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

  private readImageForVisionFeedback(imageAttachment: {
    path: string;
    mimeType: string;
    sizeBytes?: number;
  }): { mimeType: string; base64: string } | null {
    if (!this.deps.attachments) return null;
    let mime = (imageAttachment.mimeType || '').toLowerCase();
    if (mime === 'image/jpg') mime = 'image/jpeg';
    if (!MULTIMODAL_IMAGE_MIMES.has(mime) && !isConvertibleHeicMime(mime)) return null;
    if (typeof imageAttachment.sizeBytes === 'number' && imageAttachment.sizeBytes > MAX_PROMPT_IMAGE_BYTES) {
      return null;
    }
    try {
      const { dataUrl } = this.deps.attachments.readImageDataUrl(imageAttachment.path, false);
      const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
      if (!match || !match[1] || !match[2]) return null;
      let resolvedMime = match[1].toLowerCase();
      if (resolvedMime === 'image/jpg') resolvedMime = 'image/jpeg';
      if (!MULTIMODAL_IMAGE_MIMES.has(resolvedMime)) return null;
      if (Buffer.byteLength(match[2], 'base64') > MAX_PROMPT_IMAGE_BYTES) return null;
      return { mimeType: resolvedMime, base64: match[2] };
    } catch {
      return null;
    }
  }
}
