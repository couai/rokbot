import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { extractEntryAttachments, type ExtractedAttachment } from './entry-attachments';

const BOT_IMAGE_MERGE_WINDOW_MS = 120_000;
const USER_IMAGE_MERGE_WINDOW_MS = 60_000;

export function getSendMessageType(entry: TolerantTranscriptEntry): string {
  if (entry.kind !== 'send-message') return '';
  const msg = (entry as { message?: { type?: unknown } }).message;
  return typeof msg?.type === 'string' ? msg.type.trim().toLowerCase() : '';
}

function isVoiceMemoEntry(entry: TolerantTranscriptEntry): boolean {
  const raw = entry as {
    voice_memo?: boolean;
    voiceMemo?: boolean;
    message?: { voice_memo?: boolean; voiceMemo?: boolean };
  };
  return Boolean(
    raw.voice_memo ??
      raw.voiceMemo ??
      raw.message?.voice_memo ??
      raw.message?.voiceMemo,
  );
}

function hasAgentPeer(entry: TolerantTranscriptEntry): boolean {
  const raw = entry as { fromAgent?: unknown; toAgent?: unknown };
  return Boolean(raw.fromAgent || raw.toAgent);
}

function getEntryMessageCaptionText(entry: TolerantTranscriptEntry): string {
  const sm = entry as {
    message?: { content?: unknown; text?: unknown; caption?: unknown };
  };
  const candidates = [sm.message?.content, sm.message?.text, sm.message?.caption];
  for (const c of candidates) {
    if (typeof c === 'string') {
      const trimmed = c.trim();
      if (trimmed) return trimmed;
    }
  }
  return '';
}

export function isCaptionedMediaSendMessage(
  entry: TolerantTranscriptEntry,
  atts?: ExtractedAttachment[],
): boolean {
  if (entry.kind !== 'send-message') return false;
  const sm = entry as { streaming?: boolean };
  if (sm.streaming) return false;
  if (hasAgentPeer(entry)) return false;
  if (isVoiceMemoEntry(entry)) return false;
  const resolved = atts ?? extractEntryAttachments(entry);
  if (resolved.length === 0) return false;
  const msgType = getSendMessageType(entry);
  if ((msgType === 'image' || msgType === 'photo') && resolved.every((a) => a.kind === 'image')) {
    return true;
  }
  if (msgType === 'video' && resolved.every((a) => a.kind === 'video')) {
    return true;
  }
  return false;
}

export function extractMediaEntryAttachmentsWithCaptions(
  entry: TolerantTranscriptEntry,
): ExtractedAttachment[] {
  const atts = extractEntryAttachments(entry);
  if (atts.length === 0) return atts;
  const sourceEntryId = entry.id || undefined;
  if (!isCaptionedMediaSendMessage(entry, atts)) {
    return sourceEntryId ? atts.map((a) => ({ ...a, sourceEntryId: a.sourceEntryId ?? sourceEntryId })) : atts;
  }
  const fallbackCaption = getEntryMessageCaptionText(entry);
  return atts.map((att, idx) => {
    const caption = att.caption?.trim() || (idx === 0 && fallbackCaption ? fallbackCaption : undefined);
    return {
      ...att,
      ...(caption ? { caption } : {}),
      ...(sourceEntryId ? { sourceEntryId: att.sourceEntryId ?? sourceEntryId } : {}),
    };
  });
}

export function isMergeableImageEntry(entry: TolerantTranscriptEntry): boolean {
  const raw = entry as { editedAtMs?: number; replyTo?: string };
  if (raw.editedAtMs) return false;
  const atts = extractEntryAttachments(entry);
  if (atts.length === 0 || !atts.every((a) => a.kind === 'image')) return false;
  if (entry.kind === 'user-attachment') {
    return true;
  }
  if (entry.kind === 'send-message') {
    return isCaptionedMediaSendMessage(entry, atts);
  }
  return false;
}

function getAuthorKey(entry: TolerantTranscriptEntry): string {
  const raw = entry as {
    author?: { id?: string; name?: string };
    authorId?: string;
    senderId?: string;
    senderName?: string;
    authorName?: string;
  };
  return (
    raw.author?.id ||
    raw.authorId ||
    raw.senderId ||
    raw.senderName ||
    raw.authorName ||
    ''
  );
}

export function canMergeConsecutiveImageEntries(
  groupAnchor: TolerantTranscriptEntry,
  groupLast: TolerantTranscriptEntry,
  nextEntry: TolerantTranscriptEntry,
): boolean {
  if (!isMergeableImageEntry(groupAnchor) || !isMergeableImageEntry(nextEntry)) {
    return false;
  }
  if (groupAnchor.kind !== nextEntry.kind) return false;

  const nextReplyTo = (nextEntry as { replyTo?: string }).replyTo;
  if (typeof nextReplyTo === 'string' && nextReplyTo.trim().length > 0) {
    return false;
  }

  const lastTs = groupLast.timestampMs ?? groupAnchor.timestampMs ?? 0;
  const nextTs = nextEntry.timestampMs ?? 0;

  if (groupAnchor.kind === 'user-attachment') {
    const prevBatch = (groupAnchor as { batchId?: string }).batchId?.trim() || '';
    const nextBatch = (nextEntry as { batchId?: string }).batchId?.trim() || '';
    if (prevBatch && nextBatch) {
      return prevBatch === nextBatch;
    }
    if (!prevBatch && !nextBatch) {
      return Math.abs(nextTs - lastTs) <= USER_IMAGE_MERGE_WINDOW_MS;
    }
    return false;
  }

  if (getAuthorKey(groupAnchor) !== getAuthorKey(nextEntry)) {
    return false;
  }

  const anchorReq = (groupAnchor as { requestId?: string }).requestId?.trim() || '';
  const nextReq = (nextEntry as { requestId?: string }).requestId?.trim() || '';
  if (anchorReq && nextReq && anchorReq === nextReq) {
    return true;
  }

  return Math.abs(nextTs - lastTs) <= BOT_IMAGE_MERGE_WINDOW_MS;
}

export function mergeReactionsAcrossEntries(
  entries: ReadonlyArray<TolerantTranscriptEntry>,
): Record<string, string[]> {
  const merged: Record<string, Set<string>> = {};
  for (const e of entries) {
    const reactions = (e as { reactions?: Record<string, string[]> }).reactions;
    if (!reactions || typeof reactions !== 'object') continue;
    for (const [emoji, users] of Object.entries(reactions)) {
      if (!Array.isArray(users) || users.length === 0) continue;
      if (!merged[emoji]) merged[emoji] = new Set<string>();
      for (const u of users) {
        if (typeof u === 'string' && u) merged[emoji]!.add(u);
      }
    }
  }
  const out: Record<string, string[]> = {};
  for (const [emoji, set] of Object.entries(merged)) {
    if (set.size > 0) out[emoji] = Array.from(set);
  }
  return out;
}
