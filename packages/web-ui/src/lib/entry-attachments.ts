/**
 * Unified transcript entry attachment extraction ported from Android's
 * `TranscriptEntry.allAttachments()` so legacy Host v1.11.x direct image/file
 * `send-message` entries (such as QR codes) and new Host attachment arrays both render.
 */

export interface ExtractedAttachment {
  kind: string; // 'image' | 'audio' | 'video' | 'canvas' | 'file'
  path?: string;
  url?: string; // Explicit remote/data/blob/http/local url ONLY (not synthesized stream url)
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  transcript?: string;
  caption?: string;
  sourceEntryId?: string;
  durationMs?: number;
  peaks?: number[];
  posterUrl?: string;
  html?: string;
  audioStatus?: 'synthesizing' | 'ready' | 'failed';
  audioError?: string;
  liveStreamUrl?: string;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|jfif|webp|gif|svg|heic|heif|avif|bmp)(\?.*)?$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|weba)(\?.*)?$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|webm|mkv|avi|m4v|ogv)(\?.*)?$/i;

const KNOWN_MEDIA_OR_DOC_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'jfif', 'webp', 'gif', 'heic', 'heif', 'avif', 'bmp', 'svg',
  'mp3', 'wav', 'm4a', 'ogg', 'oga', 'opus', 'aac', 'flac', 'weba',
  'mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'ogv',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'txt', 'md', 'json', 'zip', 'tar', 'gz',
]);

const DIRECT_ATTACHMENT_TYPES = new Set([
  'attachment', 'image', 'photo', 'file', 'audio', 'video',
  'voice', 'voice-memo', 'voice_memo', 'media',
]);

const STRUCTURED_CARD_TYPES = new Set([
  'render-card', 'widget', 'user-form', 'voice-call', 'voice-call-receipt',
  'routine-suggestion', 'auto-review-approval', 'approval', 'secret-request',
  'credential-request', 'handoff', 'box-handoff', 'permission-request',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readPeaks(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  return out.length > 0 ? out : undefined;
}

function isRemoteOrDataUrl(raw: string): boolean {
  return /^(?:https?:|data:|blob:|rokbot-)/i.test(raw) || /^\/(?:local|api)\//i.test(raw);
}

function basenameFromPathOrUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  if (/^data:/i.test(raw)) return undefined;
  const noQuery = raw.split('?')[0]?.split('#')[0] ?? '';
  const seg = noQuery.split(/[\\/]/).filter(Boolean).pop();
  if (!seg) return undefined;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function mapMsgTypeToKind(msgType: string): string | undefined {
  const lower = msgType.trim().toLowerCase();
  if (lower === 'image' || lower === 'photo') return 'image';
  if (lower === 'audio' || lower === 'voice' || lower === 'voice-memo' || lower === 'voice_memo') {
    return 'audio';
  }
  if (lower === 'video') return 'video';
  if (lower === 'canvas') return 'canvas';
  return undefined;
}

export function inferAttachmentKind(name: string, mime?: string, explicitKind?: string): string {
  if (explicitKind) {
    const mapped = mapMsgTypeToKind(explicitKind);
    if (mapped) return mapped;
    const lower = explicitKind.trim().toLowerCase();
    if (lower && lower !== 'file' && lower !== 'attachment' && lower !== 'media') {
      return lower;
    }
  }
  const m = (mime ?? '').trim().toLowerCase();
  if (m.startsWith('image/') || IMAGE_EXT_RE.test(name)) return 'image';
  if (m.startsWith('audio/') || AUDIO_EXT_RE.test(name)) return 'audio';
  if (m.startsWith('video/') || VIDEO_EXT_RE.test(name)) return 'video';
  return 'file';
}

function isLikelyPlainWebPageUrl(url: string, mime?: string): boolean {
  if (mime && mime.includes('/')) return false;
  const lower = url.trim().toLowerCase();
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) return false;
  const pathPart = lower.split('?')[0]?.split('#')[0] ?? '';
  const lastSeg = pathPart.split('/').pop() ?? '';
  const dotIdx = lastSeg.lastIndexOf('.');
  if (dotIdx < 0) return true;
  const ext = lastSeg.slice(dotIdx + 1);
  return !KNOWN_MEDIA_OR_DOC_EXTS.has(ext);
}

function parseAttachmentObject(
  obj: Record<string, unknown>,
  fallbackKind?: string,
): ExtractedAttachment | null {
  const explicitPath =
    asNonEmptyString(obj.path) ??
    asNonEmptyString(obj.filePath) ??
    asNonEmptyString(obj.file_path);

  const explicitUrlCandidate =
    asNonEmptyString(obj.dataUrl) ??
    asNonEmptyString(obj.imageUrl) ??
    asNonEmptyString(obj.image_url) ??
    asNonEmptyString(obj.url) ??
    asNonEmptyString(obj.audioUrl) ??
    asNonEmptyString(obj.videoUrl);

  let resolvedPath = explicitPath;
  let resolvedUrl: string | undefined;

  if (explicitUrlCandidate) {
    if (isRemoteOrDataUrl(explicitUrlCandidate)) {
      resolvedUrl = explicitUrlCandidate;
    } else if (!resolvedPath) {
      resolvedPath = explicitUrlCandidate;
    }
  }

  const rawMime =
    asNonEmptyString(obj.mimeType) ??
    asNonEmptyString(obj.mime_type) ??
    asNonEmptyString(obj.contentType) ??
    (() => {
      const t = asNonEmptyString(obj.type);
      return t && t.includes('/') ? t : undefined;
    })() ??
    '';

  const alt = asNonEmptyString(obj.alt);
  const rawExplicitKind = asNonEmptyString(obj.kind) ?? fallbackKind;
  const derivedName =
    asNonEmptyString(obj.fileName) ??
    asNonEmptyString(obj.file_name) ??
    asNonEmptyString(obj.name) ??
    (alt && (resolvedPath || resolvedUrl) && alt.includes('.') ? alt : undefined) ??
    basenameFromPathOrUrl(resolvedPath) ??
    basenameFromPathOrUrl(resolvedUrl);

  if (!resolvedPath && !resolvedUrl && !derivedName) return null;

  const tentativeName = derivedName ?? '';
  const kind = inferAttachmentKind(tentativeName || resolvedPath || resolvedUrl || '', rawMime, rawExplicitKind);
  const name = derivedName ?? (kind === 'image' ? 'image.png' : 'attachment');

  const rawAudioStatus = (asNonEmptyString(obj.audioStatus) ?? asNonEmptyString(obj.audio_status))?.toLowerCase();
  const audioStatus: ExtractedAttachment['audioStatus'] =
    rawAudioStatus === 'synthesizing' || rawAudioStatus === 'ready' || rawAudioStatus === 'failed'
      ? rawAudioStatus
      : undefined;
  const audioError = asNonEmptyString(obj.audioError) ?? asNonEmptyString(obj.audio_error);
  const liveStreamUrl = asNonEmptyString(obj.liveStreamUrl) ?? asNonEmptyString(obj.live_stream_url);

  return {
    kind,
    ...(resolvedPath ? { path: resolvedPath } : {}),
    ...(resolvedUrl ? { url: resolvedUrl } : {}),
    name,
    mimeType: rawMime,
    sizeBytes: asFiniteNumber(obj.sizeBytes) ?? asFiniteNumber(obj.size_bytes),
    width: asFiniteNumber(obj.width),
    height: asFiniteNumber(obj.height),
    transcript: asNonEmptyString(obj.transcript),
    caption: asNonEmptyString(obj.caption),
    durationMs: asFiniteNumber(obj.durationMs) ?? asFiniteNumber(obj.duration_ms),
    peaks: readPeaks(obj.peaks),
    posterUrl: asNonEmptyString(obj.posterUrl) ?? asNonEmptyString(obj.thumbnailUrl),
    html: asNonEmptyString(obj.html),
    ...(audioStatus ? { audioStatus } : {}),
    ...(audioError ? { audioError } : {}),
    ...(liveStreamUrl ? { liveStreamUrl } : {}),
  };
}

function collectFromArray(
  out: ExtractedAttachment[],
  arr: unknown,
  fallbackKind?: string,
): void {
  if (!Array.isArray(arr)) return;
  for (const elem of arr) {
    if (typeof elem === 'string') {
      const s = elem.trim();
      if (!s) continue;
      if (isRemoteOrDataUrl(s)) {
        const name = basenameFromPathOrUrl(s) ?? (fallbackKind === 'image' ? 'image.png' : 'attachment');
        out.push({
          kind: inferAttachmentKind(name || s, undefined, fallbackKind),
          url: s,
          name,
        });
      } else {
        const name = basenameFromPathOrUrl(s) ?? (fallbackKind === 'image' ? 'image.png' : 'attachment');
        out.push({
          kind: inferAttachmentKind(name || s, undefined, fallbackKind),
          path: s,
          name,
        });
      }
      continue;
    }
    const rec = asRecord(elem);
    if (!rec) continue;
    const parsed = parseAttachmentObject(rec, fallbackKind);
    if (parsed) out.push(parsed);
  }
}

export function extractEntryAttachments(entry: unknown): ExtractedAttachment[] {
  const rec = asRecord(entry);
  if (!rec) return [];

  const kind = asNonEmptyString(rec.kind) ?? '';
  if (kind === 'user-attachment') {
    const attArr = Array.isArray(rec.attachments) ? rec.attachments : [];
    const firstAtt = asRecord(attArr[0]);
    const path =
      asNonEmptyString(rec.file_path) ??
      asNonEmptyString(rec.filePath) ??
      asNonEmptyString(rec.path) ??
      asNonEmptyString(firstAtt?.path) ??
      asNonEmptyString(firstAtt?.filePath) ??
      asNonEmptyString(firstAtt?.file_path);
    const rawUrl =
      asNonEmptyString(rec.dataUrl) ??
      asNonEmptyString(rec.url) ??
      asNonEmptyString(firstAtt?.dataUrl) ??
      asNonEmptyString(firstAtt?.url);
    const url = rawUrl && isRemoteOrDataUrl(rawUrl) ? rawUrl : undefined;
    const effectivePath = path ?? (rawUrl && !isRemoteOrDataUrl(rawUrl) ? rawUrl : undefined);
    const mime =
      asNonEmptyString(rec.mimeType) ??
      asNonEmptyString(rec.mime_type) ??
      asNonEmptyString(rec.type) ??
      asNonEmptyString(firstAtt?.mimeType) ??
      asNonEmptyString(firstAtt?.mime_type) ??
      '';
    const name =
      asNonEmptyString(rec.file_name) ??
      asNonEmptyString(rec.fileName) ??
      asNonEmptyString(rec.name) ??
      asNonEmptyString(firstAtt?.fileName) ??
      asNonEmptyString(firstAtt?.file_name) ??
      asNonEmptyString(firstAtt?.name) ??
      basenameFromPathOrUrl(effectivePath) ??
      'attachment';
    const rawUserAudioStatus = (
      asNonEmptyString(rec.audioStatus) ??
      asNonEmptyString(rec.audio_status) ??
      asNonEmptyString(firstAtt?.audioStatus) ??
      asNonEmptyString(firstAtt?.audio_status)
    )?.toLowerCase();
    const userAudioStatus: ExtractedAttachment['audioStatus'] =
      rawUserAudioStatus === 'synthesizing' ||
      rawUserAudioStatus === 'ready' ||
      rawUserAudioStatus === 'failed'
        ? rawUserAudioStatus
        : undefined;
    const userAudioError =
      asNonEmptyString(rec.audioError) ??
      asNonEmptyString(rec.audio_error) ??
      asNonEmptyString(firstAtt?.audioError) ??
      asNonEmptyString(firstAtt?.audio_error);
    return [
      {
        kind: inferAttachmentKind(name, mime),
        ...(effectivePath ? { path: effectivePath } : {}),
        ...(url ? { url } : {}),
        name,
        mimeType: mime,
        sizeBytes:
          asFiniteNumber(rec.sizeBytes) ??
          asFiniteNumber(rec.size_bytes) ??
          asFiniteNumber(firstAtt?.sizeBytes) ??
          asFiniteNumber(firstAtt?.size_bytes),
        width: asFiniteNumber(rec.width) ?? asFiniteNumber(firstAtt?.width),
        height: asFiniteNumber(rec.height) ?? asFiniteNumber(firstAtt?.height),
        transcript: asNonEmptyString(rec.transcript) ?? asNonEmptyString(firstAtt?.transcript),
        durationMs:
          asFiniteNumber(rec.durationMs) ??
          asFiniteNumber(rec.duration_ms) ??
          asFiniteNumber(firstAtt?.durationMs) ??
          asFiniteNumber(firstAtt?.duration_ms),
        peaks: readPeaks(rec.peaks) ?? readPeaks(firstAtt?.peaks),
        posterUrl:
          asNonEmptyString(rec.posterUrl) ??
          asNonEmptyString(rec.thumbnailUrl) ??
          asNonEmptyString(firstAtt?.posterUrl) ??
          asNonEmptyString(firstAtt?.thumbnailUrl),
        ...(userAudioStatus ? { audioStatus: userAudioStatus } : {}),
        ...(userAudioError ? { audioError: userAudioError } : {}),
      },
    ];
  }

  const combined: ExtractedAttachment[] = [];
  const arrayKeys: ReadonlyArray<{ key: string; fallbackKind?: string }> = [
    { key: 'attachments' },
    { key: 'selectedImages', fallbackKind: 'image' },
    { key: 'images', fallbackKind: 'image' },
    { key: 'media' },
    { key: 'files' },
  ];

  for (const { key, fallbackKind } of arrayKeys) {
    collectFromArray(combined, rec[key], fallbackKind);
  }

  const msgObj = asRecord(rec.message);
  if (msgObj) {
    for (const { key, fallbackKind } of arrayKeys) {
      collectFromArray(combined, msgObj[key], fallbackKind);
    }
    const singularKeys = ['attachment', 'image', 'file', 'audio', 'video', 'media'] as const;
    for (const key of singularKeys) {
      const singular = asRecord(msgObj[key]);
      if (!singular) continue;
      const parsed = parseAttachmentObject(singular, mapMsgTypeToKind(key));
      if (parsed) combined.push(parsed);
    }

    if (kind === 'send-message') {
      const msgType = (asNonEmptyString(msgObj.type) ?? '').toLowerCase();
      const shouldParseDirect =
        DIRECT_ATTACHMENT_TYPES.has(msgType) ||
        (msgType.length > 0 && msgType !== 'text' && !STRUCTURED_CARD_TYPES.has(msgType));
      if (shouldParseDirect) {
        const directRef = parseAttachmentObject(msgObj, mapMsgTypeToKind(msgType));
        const directLocator = directRef?.path ?? directRef?.url ?? '';
        if (directRef && directLocator) {
          const isPlainWebLink =
            msgType === 'attachment' && isLikelyPlainWebPageUrl(directLocator, directRef.mimeType);
          if (!isPlainWebLink) {
            combined.push(directRef);
          }
        }
      }
    }
  }

  if (combined.length <= 1) return combined;
  const seen = new Set<string>();
  return combined.filter((ref) => {
    const key = ref.path || ref.url || `${ref.name}:${ref.sizeBytes ?? -1}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function resolveLegacyAttachmentFallbackText(
  entry: unknown,
  extracted: readonly ExtractedAttachment[],
): string {
  if (extracted.length > 0) return '';
  const rec = asRecord(entry);
  if (!rec || rec.kind !== 'send-message') return '';
  const msgObj = asRecord(rec.message);
  if (!msgObj) return '';
  const msgType = (asNonEmptyString(msgObj.type) ?? '').toLowerCase();
  if (msgType !== 'attachment') return '';
  const rawUrl = asNonEmptyString(msgObj.url);
  if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
    return rawUrl;
  }
  return '';
}
