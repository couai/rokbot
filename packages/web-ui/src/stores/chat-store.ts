import { create } from 'zustand';
import {
  isEntryDeletable,
  normaliseTranscript,
  normaliseTranscriptEntry,
  type AgentSummary,
  type ApprovalType,
  type TolerantTranscriptEntry,
} from '@rokbot/protocol';
import type { AgentDraft, DraftAttachment } from '@/storage/local-cache';
import { api, normaliseWidgetResponseValue } from '@/transport';
import { applyReactionToggle, getReactionPills } from '@/lib/reactions';
import { extractEntryAttachments } from '@/lib/entry-attachments';
import { promptKey, useOutboxStore, type PendingPrompt } from './outbox-store';
import { useRosterStore, registerBeforeSelectAgentHook } from './roster-store';
import { useSessionStore } from './session-store';
import { useUiStore } from './ui-store';

export interface OptimisticMessage {
  clientNonce: string;
  agentId: string;
  prompt: string;
  attachmentNames: string[];
  replyTo?: string;
  timestampMs: number;
  status: 'sending' | 'admitted' | 'failed';
  queued?: boolean;
  error?: string;
}

const IGNORED_DISPLAY_KINDS = new Set([
  'request-id',
  'status',
  'memory-extraction',
  'introduction-pending',
  'runner-event',
  'turn-started',
  'tool-progress',
  'reasoning',
]);

const OFFCHAT_CHANNEL_PREFIXES = ['voice:', 'meeting:', 'meeting-request:'];

export function shouldReconcileOptimisticMessage(
  opt: OptimisticMessage,
  entry: TolerantTranscriptEntry,
): boolean {
  const nonce = opt.clientNonce?.trim();
  if (!nonce) return false;
  const rec = entry as { clientNonce?: string; kind?: string; role?: string };
  if (rec?.clientNonce !== nonce) return false;
  const hasText = opt.prompt.trim().length > 0;
  if (hasText) return rec.kind === 'message' && rec.role === 'user';
  return rec.kind === 'user-attachment' || (rec.kind === 'message' && rec.role === 'user');
}

function reconcileOptimisticForEntries(
  prevOpt: readonly OptimisticMessage[] | undefined,
  entries: readonly TolerantTranscriptEntry[],
): OptimisticMessage[] | null {
  if (!prevOpt || prevOpt.length === 0) return null;
  const serverEntries = entries.filter((e) => !e.id?.startsWith('local-'));
  if (serverEntries.length === 0) return null;
  const nextOpt = prevOpt.filter(
    (o) => !serverEntries.some((e) => shouldReconcileOptimisticMessage(o, e)),
  );
  return nextOpt.length !== prevOpt.length ? nextOpt : null;
}

function discardFailedDraftOutboxItem(agentId: string, prevNonce: string | undefined): void {
  if (!prevNonce) return;
  const outbox = useOutboxStore.getState();
  if (outbox.pendingKeys.has(promptKey(agentId, prevNonce))) return;
  const stale = outbox.items.find(
    (i) => i.agentId === agentId && i.clientNonce === prevNonce,
  );
  if (stale) {
    outbox.discardItem(stale.id);
  }
}

export function isEntryRenderable(entry: TolerantTranscriptEntry): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if ((entry as { branched?: boolean }).branched === true) return false;
  if (IGNORED_DISPLAY_KINDS.has(entry.kind)) return false;

  if (entry.kind === 'message') {
    const rec = entry as { role?: string; channel?: string; voiceCallId?: string; fromAgent?: unknown; toAgent?: unknown };
    if (rec.role === 'system') return false;
    if (rec.channel === 'voice' || Boolean(rec.voiceCallId)) return false;
    if (rec.channel && OFFCHAT_CHANNEL_PREFIXES.some((p) => rec.channel!.startsWith(p))) {
      return false;
    }
  }

  if (entry.kind === 'send-message') {
    const rec = entry as { voiceCallId?: string; message?: { channel?: string; type?: string } };
    if (rec.message?.type === 'voice-call-receipt') {
      return true;
    }
    const ch = rec.message?.channel;
    if (ch === 'voice' || Boolean(rec.voiceCallId)) return false;
    if (ch && OFFCHAT_CHANNEL_PREFIXES.some((p) => ch.startsWith(p))) {
      return false;
    }
  }

  if (entry.kind === 'turn-ended') {
    const status = (entry as { status?: string }).status;
    return status === 'error';
  }

  // Known renderable kinds incl. voice-call / voice-call-receipt
  const k = entry.kind as string;
  return (
    k === 'message' ||
    k === 'send-message' ||
    k === 'agent-message' ||
    k === 'user-attachment' ||
    k === 'tool-call' ||
    k === 'tool-result' ||
    k === 'approval' ||
    k === 'form' ||
    k === 'handoff' ||
    k === 'subagent' ||
    k === 'context-compaction' ||
    k === 'topic-divider' ||
    k === 'turn-ended' ||
    k === 'voice-call' ||
    k === 'voice-call-receipt' ||
    k === 'render-card'
  );
}

function normalizeAttachmentDedupPath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^file:\/\//i, '').replace(/^file:/i, '').replace(/\\/g, '/').toLowerCase();
}

function getUserAttachmentDedupKey(e: TolerantTranscriptEntry): string | null {
  if (e.kind !== 'user-attachment') return null;
  const rec = e as {
    clientNonce?: unknown;
    path?: unknown;
    filePath?: unknown;
    url?: unknown;
    attachment?: { path?: unknown; filePath?: unknown; url?: unknown };
  };
  const nonce = typeof rec.clientNonce === 'string' ? rec.clientNonce.trim() : '';
  if (!nonce) return null;
  const p =
    normalizeAttachmentDedupPath(rec.path) ||
    normalizeAttachmentDedupPath(rec.filePath) ||
    normalizeAttachmentDedupPath(rec.attachment?.path) ||
    normalizeAttachmentDedupPath(rec.attachment?.filePath) ||
    normalizeAttachmentDedupPath(rec.url) ||
    normalizeAttachmentDedupPath(rec.attachment?.url);
  if (!p) return null;
  return `${nonce}::${p}`;
}

function hasRealEntryId(e: TolerantTranscriptEntry): boolean {
  return typeof e.id === 'string' && e.id.trim().length > 0;
}

export function deriveTranscriptEntryKey(e: TolerantTranscriptEntry): string {
  if (typeof e.id === 'string' && e.id.trim().length > 0) {
    return e.id.trim();
  }
  const rec = e as {
    role?: unknown;
    clientNonce?: unknown;
    path?: unknown;
    filePath?: unknown;
    url?: unknown;
    name?: unknown;
    content?: unknown;
    text?: unknown;
    attachment?: { path?: unknown; filePath?: unknown; url?: unknown; name?: unknown };
  };
  const parts = [
    String(e.kind ?? 'entry'),
    e.seq !== undefined ? `s${e.seq}` : 'sn',
    e.timestampMs !== undefined ? `t${e.timestampMs}` : 'tn',
    typeof rec.role === 'string' ? rec.role : '',
    typeof rec.clientNonce === 'string' ? rec.clientNonce.trim() : '',
    normalizeAttachmentDedupPath(rec.path ?? rec.filePath ?? rec.attachment?.path ?? rec.attachment?.filePath ?? rec.url ?? rec.attachment?.url),
    typeof rec.name === 'string' ? rec.name : typeof rec.attachment?.name === 'string' ? rec.attachment.name : '',
  ];
  const textRaw =
    typeof rec.content === 'string'
      ? rec.content
      : typeof rec.text === 'string'
        ? rec.text
        : '';
  let h = 2166136261;
  for (let i = 0; i < textRaw.length; i += 1) {
    h ^= textRaw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  parts.push(`h${(h >>> 0).toString(36)}`);
  return `derived:${parts.join('|')}`;
}

function extractVoiceCallId(e: TolerantTranscriptEntry): string | undefined {
  const r = e as {
    callId?: string;
    call?: { callId?: string } | null;
    message?: { callId?: string; call?: { callId?: string } | null } | null;
  };
  return r.callId || r.call?.callId || r.message?.callId || r.message?.call?.callId || undefined;
}

const HIDDEN_TRANSCRIPT_KINDS = new Set(['reasoning', 'thinking', 'tool-progress']);

export function mergeTranscriptEntries(
  existing: TolerantTranscriptEntry[],
  incoming: TolerantTranscriptEntry[],
  mode: 'prepend' | 'replace' | 'upsert',
): TolerantTranscriptEntry[] {
  const normalised = normaliseTranscript(incoming).filter(
    (e) => !HIDDEN_TRANSCRIPT_KINDS.has(e.kind as string),
  );
  if (mode === 'replace') {
    return normalised;
  }

  const byId = new Map<string, TolerantTranscriptEntry>();
  const attDedupToKey = new Map<string, string>();
  const order: string[] = [];
  const incomingVoiceCallIds = new Set<string>();
  for (const e of normalised) {
    const k = e.kind as string;
    if ((k === 'voice-call' || k === 'voice-call-receipt') && !e.id?.startsWith('opt-vcall-')) {
      const cid = extractVoiceCallId(e);
      if (cid) incomingVoiceCallIds.add(cid);
    }
  }

  const pushOne = (e: TolerantTranscriptEntry, front = false) => {
    const key = deriveTranscriptEntryKey(e);
    if (
      key.startsWith('opt-vcall-') &&
      incomingVoiceCallIds.has(extractVoiceCallId(e) ?? '')
    ) {
      return;
    }
    const attDedupKey = getUserAttachmentDedupKey(e);
    if (attDedupKey) {
      const existingKey = attDedupToKey.get(attDedupKey);
      if (existingKey && existingKey !== key) {
        const prev = byId.get(existingKey);
        if (prev && hasRealEntryId(prev) && !hasRealEntryId(e)) {
          return;
        }
        // Replace old entry in-place at its order slot (or update map with the newer/real-id entry)
        const idx = order.indexOf(existingKey);
        byId.delete(existingKey);
        if (idx >= 0) {
          order[idx] = key;
        } else if (front) {
          order.unshift(key);
        } else {
          order.push(key);
        }
        byId.set(key, prev ? carryReactions(prev, e) : e);
        attDedupToKey.set(attDedupKey, key);
        return;
      }
      attDedupToKey.set(attDedupKey, key);
    }
    if (!byId.has(key)) {
      if (front) order.unshift(key);
      else order.push(key);
    }
    const prev = byId.get(key);
    byId.set(key, prev ? carryReactions(prev, e) : e);
  };

  if (mode === 'prepend') {
    for (let i = normalised.length - 1; i >= 0; i -= 1) {
      pushOne(normalised[i]!, true);
    }
    for (const e of existing) pushOne(e);
  } else {
    for (const e of existing) pushOne(e);
    for (const e of normalised) pushOne(e);
  }

  const merged = order.map((k) => byId.get(k)!);
  if (merged.length <= 1) return merged;

  const isFiniteNum = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v);

  const seqEntries: Array<{ seq: number; ts: number; origIdx: number }> = [];
  for (let i = 0; i < merged.length; i += 1) {
    const e = merged[i]!;
    if (isFiniteNum(e.seq)) {
      seqEntries.push({
        seq: e.seq,
        ts: isFiniteNum(e.timestampMs) ? e.timestampMs : 0,
        origIdx: i,
      });
    }
  }

  if (seqEntries.length === 0) {
    return merged
      .map((entry, origIdx) => ({
        entry,
        ts: isFiniteNum(entry.timestampMs) ? entry.timestampMs : 0,
        origIdx,
      }))
      .sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.origIdx - b.origIdx))
      .map((item) => item.entry);
  }

  seqEntries.sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq;
    if (a.ts !== b.ts) return a.ts - b.ts;
    return a.origIdx - b.origIdx;
  });

  if (seqEntries.length === merged.length) {
    return seqEntries.map((item) => merged[item.origIdx]!);
  }

  // Compute monotonic prefix-max timestamps across seq-ordered entries so seq-less
  // entries map to a deterministic (anchorSeq, subOrder, ts, origIdx) total-order key.
  const prefixMaxTs: number[] = new Array(seqEntries.length);
  let maxTs = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < seqEntries.length; i += 1) {
    if (seqEntries[i]!.ts > maxTs) maxTs = seqEntries[i]!.ts;
    prefixMaxTs[i] = maxTs;
  }

  const firstSeq = seqEntries[0]!.seq;
  let lastSeenSeq: number | undefined;
  const keyed = merged.map((entry, origIdx) => {
    const rawTs = entry.timestampMs;
    const hasTs = isFiniteNum(rawTs);
    const ts = isFiniteNum(rawTs) ? rawTs : 0;
    if (isFiniteNum(entry.seq)) {
      lastSeenSeq = entry.seq;
      return { entry, anchorSeq: entry.seq, subOrder: 0, ts, origIdx };
    }
    if (!hasTs) {
      return lastSeenSeq !== undefined
        ? { entry, anchorSeq: lastSeenSeq, subOrder: 1, ts: 0, origIdx }
        : { entry, anchorSeq: firstSeq, subOrder: -1, ts: 0, origIdx };
    }
    let lo = 0;
    let hi = seqEntries.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (prefixMaxTs[mid]! <= ts) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best >= 0
      ? { entry, anchorSeq: seqEntries[best]!.seq, subOrder: 1, ts, origIdx }
      : { entry, anchorSeq: firstSeq, subOrder: -1, ts, origIdx };
  });

  keyed.sort((a, b) => {
    if (a.anchorSeq !== b.anchorSeq) return a.anchorSeq - b.anchorSeq;
    if (a.subOrder !== b.subOrder) return a.subOrder - b.subOrder;
    if (a.ts !== b.ts) return a.ts - b.ts;
    return a.origIdx - b.origIdx;
  });
  return keyed.map((item) => item.entry);
}

export function mergeWindowWithLoadedHistory(
  prevEntries: readonly TolerantTranscriptEntry[] | undefined,
  incomingTail: TolerantTranscriptEntry[],
  prevNextBeforeSeq: number | null | undefined,
  incomingNextBeforeSeq: number | null,
  opts?: {
    fetchStartRev?: number;
    entryRevs?: ReadonlyMap<string, number>;
    removedRevs?: ReadonlyMap<string, number>;
  },
): { entries: TolerantTranscriptEntry[]; nextBeforeSeq: number | null } {
  const fetchStartRev = opts?.fetchStartRev ?? Number.MAX_SAFE_INTEGER;
  const entryRevs = opts?.entryRevs;
  const removedRevs = opts?.removedRevs;

  const filteredIncoming = removedRevs && fetchStartRev < Number.MAX_SAFE_INTEGER
    ? incomingTail.filter((e) => !e.id || (removedRevs.get(e.id) ?? 0) <= fetchStartRev)
    : incomingTail;

  if (!prevEntries || prevEntries.length === 0) {
    return { entries: filteredIncoming, nextBeforeSeq: incomingNextBeforeSeq };
  }

  const prevById = new Map<string, TolerantTranscriptEntry>();
  for (const e of prevEntries) {
    if (e.id) prevById.set(e.id, e);
  }
  const reconciledIncoming = filteredIncoming.map((inc) => {
    if (!inc.id || !entryRevs || fetchStartRev === Number.MAX_SAFE_INTEGER) return inc;
    const prev = prevById.get(inc.id);
    if (!prev || (entryRevs.get(inc.id) ?? 0) <= fetchStartRev) return inc;
    const prevRec = prev as { isStreaming?: boolean; streaming?: boolean };
    const incRec = inc as { isStreaming?: boolean; streaming?: boolean };
    const prevStreaming = prevRec.isStreaming === true || prevRec.streaming === true;
    const incFinalized = incRec.isStreaming !== true && incRec.streaming !== true;
    return prevStreaming && incFinalized ? inc : carryReactions(inc, prev);
  });

  const incomingIds = new Set<string>();
  for (const e of filteredIncoming) {
    if (e.id) incomingIds.add(e.id);
  }
  const newerFromSse = entryRevs && fetchStartRev < Number.MAX_SAFE_INTEGER
    ? prevEntries.filter((e) => Boolean(e.id) && !incomingIds.has(e.id!) && (entryRevs.get(e.id!) ?? 0) > fetchStartRev)
    : [];

  if (filteredIncoming.length === 0) {
    if (newerFromSse.length === 0) {
      return { entries: filteredIncoming, nextBeforeSeq: incomingNextBeforeSeq };
    }
    return {
      entries: mergeTranscriptEntries([], newerFromSse, 'upsert'),
      nextBeforeSeq: incomingNextBeforeSeq,
    };
  }

  const incomingFirst = filteredIncoming[0]!;
  const hasStrictlyOlder = prevEntries.some((e) => {
    if (e.seq !== undefined && incomingFirst.seq !== undefined) {
      return e.seq < incomingFirst.seq;
    }
    if (e.timestampMs !== undefined && incomingFirst.timestampMs !== undefined) {
      return e.timestampMs < incomingFirst.timestampMs;
    }
    return false;
  });
  const prevKeys = new Set<string>();
  const prevSeqs = new Set<number>();
  for (const e of prevEntries) {
    if (e.id) prevKeys.add(e.id);
    if (e.seq !== undefined) prevSeqs.add(e.seq);
  }
  const hasOverlap = filteredIncoming.some(
    (e) => (Boolean(e.id) && prevKeys.has(e.id!)) || (e.seq !== undefined && prevSeqs.has(e.seq)),
  );
  if (!hasStrictlyOlder || !hasOverlap) {
    const entries = newerFromSse.length > 0
      ? mergeTranscriptEntries(reconciledIncoming, newerFromSse, 'upsert')
      : reconciledIncoming;
    return { entries, nextBeforeSeq: incomingNextBeforeSeq };
  }
  const olderPrefix = prevEntries.filter((e) => {
    if (e.id && incomingIds.has(e.id)) return false;
    if (e.seq !== undefined && incomingFirst.seq !== undefined) return e.seq < incomingFirst.seq;
    if (e.timestampMs !== undefined && incomingFirst.timestampMs !== undefined) return e.timestampMs < incomingFirst.timestampMs;
    return false;
  });
  return {
    entries: mergeTranscriptEntries([...olderPrefix, ...newerFromSse], reconciledIncoming, 'upsert'),
    nextBeforeSeq: prevNextBeforeSeq === undefined ? incomingNextBeforeSeq : prevNextBeforeSeq,
  };
}

function hasPotentialAttachments(rec: Record<string, unknown>): boolean {
  if (rec.kind === 'user-attachment') return true;
  if (
    rec.attachments !== undefined ||
    rec.selectedImages !== undefined ||
    rec.images !== undefined ||
    rec.media !== undefined ||
    rec.files !== undefined
  ) {
    return true;
  }
  const msg = rec.message;
  if (msg && typeof msg === 'object') {
    const m = msg as Record<string, unknown>;
    if (
      m.attachments !== undefined ||
      m.selectedImages !== undefined ||
      m.images !== undefined ||
      m.media !== undefined ||
      m.files !== undefined ||
      m.attachment !== undefined ||
      m.image !== undefined ||
      m.file !== undefined ||
      m.audio !== undefined ||
      m.video !== undefined ||
      (rec.kind === 'send-message' && typeof m.type === 'string' && m.type !== 'text')
    ) {
      return true;
    }
  }
  return false;
}

function areEntryAttachmentsEquivalent(
  x: Record<string, unknown>,
  y: Record<string, unknown>,
): boolean {
  if (!hasPotentialAttachments(x) && !hasPotentialAttachments(y)) return true;
  const ax = extractEntryAttachments(x);
  const ay = extractEntryAttachments(y);
  if (ax.length !== ay.length) return false;
  for (let i = 0; i < ax.length; i += 1) {
    const l = ax[i]!;
    const r = ay[i]!;
    if (
      l.kind !== r.kind ||
      l.name !== r.name ||
      l.url !== r.url ||
      l.path !== r.path ||
      l.audioStatus !== r.audioStatus ||
      l.audioError !== r.audioError ||
      l.durationMs !== r.durationMs ||
      l.transcript !== r.transcript
    ) {
      return false;
    }
  }
  return true;
}

function areUnknownValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!areUnknownValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const ka = Object.keys(oa);
  const kb = Object.keys(ob);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i += 1) {
    const k = ka[i]!;
    if (!Object.prototype.hasOwnProperty.call(ob, k)) return false;
    if (!areUnknownValuesEqual(oa[k], ob[k])) return false;
  }
  return true;
}

function extractVoiceCallMeta(rec: Record<string, unknown>): {
  summary: unknown;
  turnsLen: number;
} {
  const msg =
    rec.message && typeof rec.message === 'object'
      ? (rec.message as Record<string, unknown>)
      : undefined;
  const call =
    (rec.call && typeof rec.call === 'object'
      ? (rec.call as Record<string, unknown>)
      : undefined) ??
    (msg?.call && typeof msg.call === 'object'
      ? (msg.call as Record<string, unknown>)
      : undefined);
  const conv =
    rec.conversation && typeof rec.conversation === 'object'
      ? (rec.conversation as Record<string, unknown>)
      : undefined;
  const summary = call?.summary ?? call?.description ?? msg?.summary ?? rec.summary;
  const turns =
    (Array.isArray(call?.turns) ? call.turns : undefined) ??
    (Array.isArray(msg?.turns) ? msg.turns : undefined) ??
    (Array.isArray(rec.turns) ? rec.turns : undefined) ??
    (Array.isArray(conv?.turns) ? conv.turns : undefined);
  return { summary, turnsLen: turns ? turns.length : 0 };
}

function areEntryReactionsEquivalent(
  x: Record<string, unknown>,
  y: Record<string, unknown>,
): boolean {
  if (x.reactions === y.reactions && x.myReactions === y.myReactions) return true;

  const xMy = Array.isArray(x.myReactions) ? x.myReactions : [];
  const yMy = Array.isArray(y.myReactions) ? y.myReactions : [];
  if (xMy.length !== yMy.length) return false;
  for (let i = 0; i < xMy.length; i += 1) {
    if (xMy[i] !== yMy[i]) return false;
  }

  const xr = x.reactions;
  const yr = y.reactions;
  if (xr === yr) return true;
  if (xr == null || yr == null) {
    const nonNull = xr ?? yr;
    if (Array.isArray(nonNull)) return nonNull.length === 0;
    if (typeof nonNull === 'object') return Object.keys(nonNull as object).length === 0;
    return true;
  }

  if (Array.isArray(xr) && Array.isArray(yr)) {
    if (xr.length !== yr.length) return false;
    for (let i = 0; i < xr.length; i += 1) {
      const lx = xr[i] as Record<string, unknown> | undefined;
      const ly = yr[i] as Record<string, unknown> | undefined;
      if (lx === ly) continue;
      if (!lx || !ly) return false;
      if (
        (lx.emoji ?? lx.reaction) !== (ly.emoji ?? ly.reaction) ||
        lx.count !== ly.count ||
        Boolean(lx.mine ?? lx.reacted ?? lx.byMe) !== Boolean(ly.mine ?? ly.reacted ?? ly.byMe)
      ) {
        return false;
      }
    }
    return true;
  }

  if (
    typeof xr === 'object' &&
    typeof yr === 'object' &&
    !Array.isArray(xr) &&
    !Array.isArray(yr)
  ) {
    const ox = xr as Record<string, unknown>;
    const oy = yr as Record<string, unknown>;
    const kx = Object.keys(ox);
    const ky = Object.keys(oy);
    if (kx.length !== ky.length) return false;
    for (let i = 0; i < kx.length; i += 1) {
      const k = kx[i]!;
      if (!Object.prototype.hasOwnProperty.call(oy, k)) return false;
      const vx = ox[k];
      const vy = oy[k];
      if (vx === vy) continue;
      if (Array.isArray(vx) && Array.isArray(vy)) {
        if (vx.length !== vy.length) return false;
        let sameOrder = true;
        for (let j = 0; j < vx.length; j += 1) {
          if (vx[j] !== vy[j]) {
            sameOrder = false;
            break;
          }
        }
        if (!sameOrder) {
          for (let j = 0; j < vx.length; j += 1) {
            if (!vy.includes(vx[j])) return false;
          }
          for (let j = 0; j < vy.length; j += 1) {
            if (!vx.includes(vy[j])) return false;
          }
        }
      } else if (!Object.is(vx, vy)) {
        return false;
      }
    }
    return true;
  }

  const px = getReactionPills(x);
  const py = getReactionPills(y);
  if (px.length !== py.length) return false;
  for (let i = 0; i < px.length; i += 1) {
    if (px[i]!.emoji !== py[i]!.emoji || px[i]!.count !== py[i]!.count || px[i]!.mine !== py[i]!.mine) {
      return false;
    }
  }
  return true;
}

export function areTranscriptEntriesEquivalent(
  a: readonly TolerantTranscriptEntry[] | undefined,
  b: readonly TolerantTranscriptEntry[],
): boolean {
  if (!a) return false;
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] as Record<string, unknown>;
    const y = b[i] as Record<string, unknown>;
    if (x === y) continue;
    if (x.id !== y.id || x.kind !== y.kind || x.seq !== y.seq || x.timestampMs !== y.timestampMs) {
      return false;
    }
    if (x.status !== y.status || x.isStreaming !== y.isStreaming || x.streaming !== y.streaming) {
      return false;
    }
    if (x.replyTo !== y.replyTo || x.editedAtMs !== y.editedAtMs || x.resolved !== y.resolved) {
      return false;
    }
    if (
      !areUnknownValuesEqual(x.resolution, y.resolution) ||
      !areUnknownValuesEqual(x.value, y.value)
    ) {
      return false;
    }
    const xContent = typeof x.content === 'string' ? x.content : typeof x.text === 'string' ? x.text : '';
    const yContent = typeof y.content === 'string' ? y.content : typeof y.text === 'string' ? y.text : '';
    if (xContent.length !== yContent.length || xContent !== yContent) {
      return false;
    }
    const xMsg = x.message as
      | { content?: unknown; text?: unknown; audioStatus?: unknown; audioError?: unknown }
      | undefined;
    const yMsg = y.message as
      | { content?: unknown; text?: unknown; audioStatus?: unknown; audioError?: unknown }
      | undefined;
    if (
      x.audioStatus !== y.audioStatus ||
      x.audioError !== y.audioError ||
      xMsg?.audioStatus !== yMsg?.audioStatus ||
      xMsg?.audioError !== yMsg?.audioError
    ) {
      return false;
    }
    const xMsgStr =
      typeof xMsg?.content === 'string' ? xMsg.content : typeof xMsg?.text === 'string' ? xMsg.text : '';
    const yMsgStr =
      typeof yMsg?.content === 'string' ? yMsg.content : typeof yMsg?.text === 'string' ? yMsg.text : '';
    if (xMsgStr.length !== yMsgStr.length || xMsgStr !== yMsgStr) {
      return false;
    }
    const xCall = extractVoiceCallMeta(x);
    const yCall = extractVoiceCallMeta(y);
    if (xCall.summary !== yCall.summary || xCall.turnsLen !== yCall.turnsLen) {
      return false;
    }
    if (!areEntryAttachmentsEquivalent(x, y)) return false;
    if (!areEntryReactionsEquivalent(x, y)) return false;
  }
  return true;
}

/**
 * Streaming `updated` frames may not repeat reaction fields; keep the locally known
 * ones so persisted reaction pills never flicker away mid-stream.
 */
export function carryReactions(
  prev: TolerantTranscriptEntry,
  next: TolerantTranscriptEntry,
): TolerantTranscriptEntry {
  const p = prev as { reactions?: unknown; myReactions?: unknown };
  const n = next as { reactions?: unknown; myReactions?: unknown };
  if (n.reactions !== undefined || p.reactions === undefined) {
    if (n.myReactions === undefined && p.myReactions !== undefined) {
      return { ...next, myReactions: p.myReactions } as TolerantTranscriptEntry;
    }
    return next;
  }
  return {
    ...next,
    reactions: p.reactions,
    ...(n.myReactions === undefined && p.myReactions !== undefined
      ? { myReactions: p.myReactions }
      : {}),
  } as TolerantTranscriptEntry;
}

export function generateNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `rb-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Adaptive streaming delta pacer (50ms..500ms, maxDutyCycle = 0.5, relaxWeight = 0.25)
export interface StreamFlushPacerOptions {
  minIntervalMs?: number;
  maxIntervalMs?: number;
  maxDutyCycle?: number;
  relaxWeight?: number;
  now?: () => number;
}

export class StreamFlushPacer {
  readonly minIntervalMs: number;
  readonly maxIntervalMs: number;
  readonly maxDutyCycle: number;
  readonly relaxWeight: number;
  private readonly now: () => number;
  private intervalMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: StreamFlushPacerOptions = {}) {
    this.minIntervalMs = opts.minIntervalMs ?? 50;
    this.maxIntervalMs = opts.maxIntervalMs ?? 500;
    this.maxDutyCycle = opts.maxDutyCycle ?? 0.5;
    this.relaxWeight = opts.relaxWeight ?? 0.25;
    this.now =
      opts.now ??
      (() =>
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now());
    this.intervalMs = this.minIntervalMs;
  }

  get currentIntervalMs(): number {
    return this.intervalMs;
  }

  schedule(flushFn: () => void): void {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const start = this.now();
      try {
        flushFn();
      } finally {
        const elapsed = Math.max(0, this.now() - start);
        this.recordFlushDuration(elapsed);
      }
    }, Math.round(this.intervalMs));
  }

  recordFlushDuration(flushDurationMs: number): number {
    const duty = Math.max(0.01, this.maxDutyCycle);
    const target = Math.min(
      this.maxIntervalMs,
      Math.max(this.minIntervalMs, flushDurationMs / duty),
    );
    if (target > this.intervalMs) {
      this.intervalMs = target;
    } else {
      this.intervalMs = Math.min(
        this.maxIntervalMs,
        Math.max(
          this.minIntervalMs,
          this.intervalMs + (target - this.intervalMs) * this.relaxWeight,
        ),
      );
    }
    return this.intervalMs;
  }

  reset(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.intervalMs = this.minIntervalMs;
  }
}

type BufferedDelta =
  | { kind: 'transcript'; agentId: string; type: 'appended' | 'updated'; entry: TolerantTranscriptEntry }
  | { kind: 'reasoning'; agentId: string; entryId: string; delta: string };

let deltaBuffer: BufferedDelta[] = [];
const streamFlushPacer = new StreamFlushPacer({
  minIntervalMs: 50,
  maxIntervalMs: 500,
  maxDutyCycle: 0.5,
  relaxWeight: 0.25,
});
let draftTimers: Record<string, ReturnType<typeof setTimeout>> = {};
let remoteDraftTimers: Record<string, ReturnType<typeof setTimeout>> = {};

function extractTextFromRawContent(val: unknown): string {
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    const parts: string[] = [];
    for (const part of val) {
      if (typeof part === 'string') {
        parts.push(part);
      } else if (part && typeof part === 'object') {
        const rec = part as { type?: unknown; text?: unknown; content?: unknown };
        if (typeof rec.text === 'string') parts.push(rec.text);
        else if (typeof rec.content === 'string') parts.push(rec.content);
      }
    }
    return parts.join(' ');
  }
  return '';
}

function isInterBotEntry(entry: TolerantTranscriptEntry): boolean {
  const rawComm = entry as { fromAgent?: unknown; toAgent?: unknown };
  const refKind = (v: unknown): string => {
    if (!v) return '';
    if (typeof v === 'string') return v.toLowerCase() === 'user' ? 'user' : 'agent';
    if (typeof v === 'object' && v !== null) {
      const rec = v as { kind?: unknown; id?: unknown; agentId?: unknown };
      if (typeof rec.kind === 'string') return rec.kind.toLowerCase();
      const id = typeof rec.id === 'string' ? rec.id : typeof rec.agentId === 'string' ? rec.agentId : '';
      return id.toLowerCase() === 'user' ? 'user' : 'agent';
    }
    return '';
  };
  const fromKind = refKind(rawComm.fromAgent);
  const toKind = refKind(rawComm.toAgent);
  return Boolean(
    (rawComm.fromAgent && (fromKind === 'agent' || fromKind === 'cloud-agent')) ||
      (rawComm.toAgent && (toKind === 'agent' || toKind === 'cloud-agent')),
  );
}

const PREVIEW_SKIP_KINDS = new Set([
  'reasoning',
  'tool-progress',
  'tool-call',
  'tool-result',
  'turn-started',
  'turn-ended',
  'request-id',
  'status',
  'memory-extraction',
  'introduction-pending',
  'runner-event',
  'context-compaction',
  'topic-divider',
]);

export function extractTranscriptEntryPreview(
  entry: TolerantTranscriptEntry,
): { text: string; lastEntry: AgentSummary['lastEntry']; isUser: boolean; authorId: string | null } | null {
  if (!entry || typeof entry !== 'object') return null;
  if ((entry as { branched?: boolean }).branched === true) return null;
  if (PREVIEW_SKIP_KINDS.has(entry.kind)) return null;
  if (isInterBotEntry(entry)) return null;

  const rec = entry as {
    role?: string;
    channel?: string;
    voiceCallId?: string;
    content?: unknown;
    text?: unknown;
    prompt?: unknown;
    summary?: unknown;
    title?: unknown;
    author?: { id?: string; kind?: string };
    authorId?: string;
    senderId?: string;
    message?: {
      channel?: string;
      type?: string;
      content?: unknown;
      text?: unknown;
      caption?: unknown;
    };
  };

  if (entry.kind === 'message') {
    if (rec.role === 'system') return null;
    if (rec.channel === 'voice' || Boolean(rec.voiceCallId)) return null;
    if (rec.channel && OFFCHAT_CHANNEL_PREFIXES.some((p) => rec.channel!.startsWith(p))) return null;
  } else if (entry.kind === 'send-message') {
    if (rec.message?.type !== 'voice-call-receipt') {
      const ch = rec.message?.channel;
      if (ch === 'voice' || Boolean(rec.voiceCallId)) return null;
      if (ch && OFFCHAT_CHANNEL_PREFIXES.some((p) => ch.startsWith(p))) return null;
    }
  }

  const k = entry.kind as string;
  if (
    k !== 'message' &&
    k !== 'send-message' &&
    k !== 'agent-message' &&
    k !== 'user-attachment' &&
    k !== 'voice-call-receipt' &&
    k !== 'approval' &&
    k !== 'form' &&
    k !== 'render-card'
  ) {
    return null;
  }

  const isUser = entry.kind === 'user-attachment' || (entry.kind === 'message' && rec.role === 'user');
  const authorId = isUser
    ? 'user'
    : (rec.author?.id ?? rec.authorId ?? rec.senderId ?? null);

  const rawText =
    extractTextFromRawContent(rec.content) ||
    extractTextFromRawContent(rec.text) ||
    extractTextFromRawContent(rec.message?.content) ||
    extractTextFromRawContent(rec.message?.text) ||
    extractTextFromRawContent(rec.message?.caption) ||
    extractTextFromRawContent(rec.prompt) ||
    extractTextFromRawContent(rec.summary) ||
    extractTextFromRawContent(rec.title);

  const normalized = rawText.replace(/\s+/g, ' ').trim();
  const truncatePreview = (s: string): string => (s.length > 160 ? `${s.slice(0, 159)}…` : s);

  const attachments = extractEntryAttachments(entry);
  if (attachments.length > 0) {
    const countMap = new Map<string, number>();
    for (const att of attachments) {
      const kind = att.kind || 'file';
      countMap.set(kind, (countMap.get(kind) ?? 0) + 1);
    }
    const kinds = Array.from(countMap.entries()).map(([kind, count]) => ({ kind, count }));
    const firstTranscript =
      attachments
        .map((att) => (typeof att.transcript === 'string' ? att.transcript.replace(/\s+/g, ' ').trim() : ''))
        .find((t) => t.length > 0) ?? '';
    const fallbackName =
      entry.kind === 'user-attachment' && attachments[0]?.name
        ? attachments[0].name.replace(/\s+/g, ' ').trim()
        : '';
    const previewCandidate = normalized || firstTranscript || fallbackName;
    return {
      text: previewCandidate ? truncatePreview(previewCandidate) : '',
      lastEntry: { kind: 'attachment', count: attachments.length, kinds },
      isUser,
      authorId,
    };
  }

  if (normalized) {
    const text = truncatePreview(normalized);
    return { text, lastEntry: { kind: 'text', text }, isUser, authorId };
  }

  return null;
}

export function syncRosterFromTranscriptEntry(
  agentId: string,
  entry: TolerantTranscriptEntry,
  opts?: { isViewed?: boolean; eventType?: 'appended' | 'updated' | 'snapshot' },
): void {
  const roster = useRosterStore.getState();
  const cur = roster.agents.find((a) => a.id === agentId);
  if (!cur) return;

  const eventType = opts?.eventType ?? 'appended';
  const patch: Partial<AgentSummary> = {};

  if (entry.kind === 'turn-started' || entry.kind === 'reasoning') {
    if (eventType !== 'snapshot') {
      patch.isRunning = true;
    }
  } else if (entry.kind === 'tool-call') {
    const status = String((entry as { status?: unknown }).status ?? '').toLowerCase();
    const isFinished =
      status === 'done' ||
      status === 'completed' ||
      status === 'error' ||
      status === 'failed' ||
      status === 'cancelled';
    if (!isFinished && eventType !== 'snapshot') {
      patch.isRunning = true;
    }
  } else if (entry.kind === 'turn-ended') {
    if (eventType !== 'snapshot') {
      patch.isRunning = false;
      patch.isComposingMessage = false;
    }
  }

  const preview = extractTranscriptEntryPreview(entry);
  if (preview) {
    const entryTs =
      typeof entry.timestampMs === 'number' && Number.isFinite(entry.timestampMs) && entry.timestampMs > 0
        ? entry.timestampMs
        : Date.now();
    const curLastAt = cur.lastMessageAt ?? 0;
    const isNewerOrUpdated =
      eventType === 'appended' || eventType === 'updated'
        ? !(curLastAt > entryTs + 1000 && entry.id !== cur.lastMessageId)
        : entryTs >= curLastAt || (Boolean(entry.id) && entry.id !== cur.lastMessageId && entryTs >= curLastAt - 5000);

    if (isNewerOrUpdated) {
      patch.lastEntry = preview.lastEntry;
      patch.lastMessagePreview = preview.text || null;
      patch.lastMessageId = entry.id ?? cur.lastMessageId ?? null;
      patch.lastMessageAt = Math.max(curLastAt, entryTs);
      patch.lastActivityAt = Math.max(cur.lastActivityAt ?? 0, entryTs);
      patch.lastMessageAuthorId = preview.isUser ? 'user' : (preview.authorId ?? agentId);
      patch.lastMessagePreviewSource = preview.isUser ? 'user' : 'assistant';

      if (opts?.isViewed) {
        patch.hasUnread = false;
        patch.unreadCount = 0;
        const alreadyViewed =
          cur.hasUnread === false && (cur.unreadCount ?? 0) === 0 && (cur.lastViewedAt ?? 0) >= patch.lastMessageAt;
        if (!(eventType === 'updated' && alreadyViewed)) {
          patch.lastViewedAt = Math.max(Date.now(), cur.lastViewedAt ?? 0, patch.lastMessageAt);
        }
      } else if (eventType === 'appended' && !preview.isUser && entry.id !== cur.lastMessageId) {
        patch.hasUnread = true;
        patch.unreadCount = Math.max(1, (cur.unreadCount ?? 0) + 1);
      }
    }
  }

  const hasDiff = (Object.entries(patch) as [keyof AgentSummary, unknown][]).some(([k, v]) => {
    const prevVal = cur[k];
    if (Object.is(prevVal, v)) return false;
    if (k === 'lastEntry' && prevVal && v && typeof prevVal === 'object' && typeof v === 'object') {
      return JSON.stringify(prevVal) !== JSON.stringify(v);
    }
    return true;
  });
  if (hasDiff) {
    roster.upsertAgent({ ...cur, ...patch });
  }
}

export function syncRosterFromEntriesTail(
  agentId: string,
  entries: readonly TolerantTranscriptEntry[],
  isViewed: boolean,
): void {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if (extractTranscriptEntryPreview(e)) {
      syncRosterFromTranscriptEntry(agentId, e, { isViewed, eventType: 'snapshot' });
      return;
    }
  }
}

const TAIL_PERSIST_FALLBACK_MS = 600;
const tailPersistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const tailPersistIdleIds = new Map<string, number>();
const pendingTailPersistAgents = new Set<string>();
let tailPersistLifecycleBound = false;

function cancelTailPersistSchedule(agentId?: string): void {
  const cancelIdle =
    typeof window !== 'undefined' && 'cancelIdleCallback' in window
      ? (window as Window & { cancelIdleCallback: (id: number) => void }).cancelIdleCallback
      : null;
  if (agentId) {
    const t = tailPersistTimers.get(agentId);
    if (t) {
      clearTimeout(t);
      tailPersistTimers.delete(agentId);
    }
    const idleId = tailPersistIdleIds.get(agentId);
    if (idleId !== undefined) {
      cancelIdle?.(idleId);
      tailPersistIdleIds.delete(agentId);
    }
    return;
  }
  for (const t of tailPersistTimers.values()) {
    clearTimeout(t);
  }
  tailPersistTimers.clear();
  for (const idleId of tailPersistIdleIds.values()) {
    cancelIdle?.(idleId);
  }
  tailPersistIdleIds.clear();
}

function writeTranscriptTailNow(agentId: string): void {
  const cache = useSessionStore.getState().cache;
  const entries = useChatStore.getState().entriesByAgent[agentId];
  if (cache && entries) {
    cache.writeTranscriptTail(agentId, entries);
  }
}

function restoreMissingEntries(
  current: TolerantTranscriptEntry[],
  prev: readonly TolerantTranscriptEntry[],
  restoreIdSet: ReadonlySet<string>,
): TolerantTranscriptEntry[] {
  if (restoreIdSet.size === 0) return current;
  const currentIds = new Set(current.map((e) => e.id).filter((id): id is string => Boolean(id)));
  const missing = prev.filter(
    (e) => Boolean(e.id) && restoreIdSet.has(e.id!) && !currentIds.has(e.id!),
  );
  return missing.length > 0 ? mergeTranscriptEntries(current, missing, 'upsert') : current;
}

let transcriptMutationSeq = 0;
const entryRevByAgent = new Map<string, Map<string, number>>();
const removedRevByAgent = new Map<string, Map<string, number>>();

function bumpEntryRev(agentId: string, entryId: string): void {
  if (!agentId || !entryId) return;
  const rev = ++transcriptMutationSeq;
  let map = entryRevByAgent.get(agentId);
  if (!map) {
    map = new Map();
    entryRevByAgent.set(agentId, map);
  }
  map.delete(entryId);
  map.set(entryId, rev);
  if (map.size > 512) {
    map.delete(map.keys().next().value!);
  }
  removedRevByAgent.get(agentId)?.delete(entryId);
}

function bumpRemovedRev(agentId: string, entryIds: readonly string[]): void {
  if (!agentId || entryIds.length === 0) return;
  const rev = ++transcriptMutationSeq;
  let map = removedRevByAgent.get(agentId);
  if (!map) {
    map = new Map();
    removedRevByAgent.set(agentId, map);
  }
  for (const id of entryIds) {
    if (!id) continue;
    map.delete(id);
    map.set(id, rev);
    if (map.size > 256) {
      map.delete(map.keys().next().value!);
    }
    entryRevByAgent.get(agentId)?.delete(id);
  }
}

export const MAX_IN_MEMORY_ENTRY_AGENTS = 30;
const entriesLruSet = new Set<string>();

function touchEntriesLru(agentId: string): void {
  if (!agentId) return;
  entriesLruSet.delete(agentId);
  entriesLruSet.add(agentId);
}

function hasStreamingEntry(entries: readonly TolerantTranscriptEntry[] | undefined): boolean {
  if (!entries || entries.length === 0) return false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const rec = entries[i] as { isStreaming?: boolean; streaming?: boolean };
    if (rec.isStreaming === true || rec.streaming === true) return true;
  }
  return false;
}

function isDirtyDraft(draft: AgentDraft | undefined): boolean {
  if (!draft) return false;
  return draft.text.trim().length > 0 || draft.attachments.length > 0 || Boolean(draft.quote);
}

function commitEntriesState(
  cur: ChatState,
  patch: Partial<ChatState>,
  touchedAgentIds: readonly string[],
  maxAgents = MAX_IN_MEMORY_ENTRY_AGENTS,
): Partial<ChatState> {
  for (const id of touchedAgentIds) {
    touchEntriesLru(id);
  }
  const nextEntriesInput = patch.entriesByAgent ?? cur.entriesByAgent;
  const keys = Object.keys(nextEntriesInput);
  if (keys.length <= maxAgents) {
    return patch;
  }

  const protectedSet = new Set<string>(touchedAgentIds);
  const selectedId = useRosterStore.getState().selectedAgentId;
  if (selectedId) protectedSet.add(selectedId);
  const voiceCallId = useUiStore.getState().voiceCallAgentId;
  if (voiceCallId) protectedSet.add(voiceCallId);

  for (const a of useRosterStore.getState().agents) {
    const activeBg =
      a.activeProgress && typeof a.activeProgress === 'object'
        ? Number((a.activeProgress as { runningWorkers?: number }).runningWorkers ?? 0) +
          Number((a.activeProgress as { runningJobs?: number }).runningJobs ?? 0)
        : 0;
    if (a.isRunning || a.isComposingMessage || a.status === 'running' || activeBg > 0) {
      protectedSet.add(a.id);
    }
  }

  const optimisticByAgent = patch.optimisticByAgent ?? cur.optimisticByAgent;
  const openingWindowByAgent = patch.openingWindowByAgent ?? cur.openingWindowByAgent;
  const loadingOlderByAgent = patch.loadingOlderByAgent ?? cur.loadingOlderByAgent;
  const draftByAgent = patch.draftByAgent ?? cur.draftByAgent;

  for (const id of keys) {
    if ((optimisticByAgent[id]?.length ?? 0) > 0) protectedSet.add(id);
    if (openingWindowByAgent[id] || loadingOlderByAgent[id] || openWindowInFlightByAgent.has(id)) {
      protectedSet.add(id);
    }
    if (isDirtyDraft(draftByAgent[id])) protectedSet.add(id);
    if (hasStreamingEntry(nextEntriesInput[id])) protectedSet.add(id);
  }

  const candidates: string[] = [];
  for (const id of keys) {
    if (!entriesLruSet.has(id)) candidates.push(id);
  }
  for (const id of entriesLruSet) {
    if (Object.prototype.hasOwnProperty.call(nextEntriesInput, id)) {
      candidates.push(id);
    }
  }

  const evictedIds: string[] = [];
  let remaining = keys.length;
  for (const id of candidates) {
    if (remaining <= maxAgents) break;
    if (protectedSet.has(id)) continue;
    evictedIds.push(id);
    remaining -= 1;
  }

  if (evictedIds.length === 0) {
    return patch;
  }

  const cache = useSessionStore.getState().cache;
  const nextEntries = { ...nextEntriesInput };
  const nextBeforeSeq = { ...(patch.nextBeforeSeqByAgent ?? cur.nextBeforeSeqByAgent) };
  const nextLoadingInitial = { ...(patch.loadingInitialByAgent ?? cur.loadingInitialByAgent) };
  const nextUnread = { ...(patch.unreadDividerEntryIdByAgent ?? cur.unreadDividerEntryIdByAgent) };
  const nextOlderError = { ...(patch.olderErrorByAgent ?? cur.olderErrorByAgent) };

  for (const id of evictedIds) {
    if (pendingTailPersistAgents.delete(id)) {
      cancelTailPersistSchedule(id);
      const list = nextEntries[id];
      if (cache && list) cache.writeTranscriptTail(id, list);
    }
    delete nextEntries[id];
    delete nextBeforeSeq[id];
    delete nextLoadingInitial[id];
    delete nextUnread[id];
    delete nextOlderError[id];
    entriesLruSet.delete(id);
    lastPrefetchedAtByAgent.delete(id);
    entryRevByAgent.delete(id);
    removedRevByAgent.delete(id);
  }

  return {
    ...patch,
    entriesByAgent: nextEntries,
    nextBeforeSeqByAgent: nextBeforeSeq,
    loadingInitialByAgent: nextLoadingInitial,
    unreadDividerEntryIdByAgent: nextUnread,
    olderErrorByAgent: nextOlderError,
  };
}

export function resetChatRuntime(): void {
  deltaBuffer = [];
  streamFlushPacer.reset();
  cancelTailPersistSchedule();
  pendingTailPersistAgents.clear();
  for (const k of Object.keys(draftTimers)) {
    clearTimeout(draftTimers[k]);
    delete draftTimers[k];
  }
  for (const k of Object.keys(remoteDraftTimers)) {
    clearTimeout(remoteDraftTimers[k]);
    delete remoteDraftTimers[k];
  }
  openChatSeqByAgent.clear();
  openWindowInFlightByAgent.clear();
  openWindowStartRevByAgent.clear();
  lastPrefetchedAtByAgent.clear();
  transcriptEpochByAgent.clear();
  chatRuntimeGeneration += 1;
  entriesLruSet.clear();
  transcriptMutationSeq = 0;
  entryRevByAgent.clear();
  removedRevByAgent.clear();
}

export function flushPendingTranscriptTailPersist(agentId?: string): void {
  if (agentId) {
    cancelTailPersistSchedule(agentId);
    if (pendingTailPersistAgents.delete(agentId)) {
      writeTranscriptTailNow(agentId);
    }
    return;
  }
  cancelTailPersistSchedule();
  for (const aid of pendingTailPersistAgents) {
    writeTranscriptTailNow(aid);
  }
  pendingTailPersistAgents.clear();
}

function scheduleTranscriptTailPersist(agentId: string): void {
  pendingTailPersistAgents.add(agentId);
  if (!tailPersistLifecycleBound && typeof window !== 'undefined' && typeof document !== 'undefined') {
    tailPersistLifecycleBound = true;
    const flushAll = () => flushPendingTranscriptTailPersist();
    window.addEventListener('beforeunload', flushAll);
    window.addEventListener('pagehide', flushAll);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushAll();
      }
    });
  }
  cancelTailPersistSchedule(agentId);
  const runPersist = () => {
    tailPersistTimers.delete(agentId);
    tailPersistIdleIds.delete(agentId);
    if (pendingTailPersistAgents.delete(agentId)) {
      writeTranscriptTailNow(agentId);
    }
  };
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    const idleId = (
      window as Window & {
        requestIdleCallback: (cb: () => void, opts?: { timeout?: number }) => number;
      }
    ).requestIdleCallback(runPersist, { timeout: 2000 });
    tailPersistIdleIds.set(agentId, idleId);
  } else {
    tailPersistTimers.set(agentId, setTimeout(runPersist, TAIL_PERSIST_FALLBACK_MS));
  }
}

function flushDeltaBuffer(): void {
  if (deltaBuffer.length === 0) return;
  const rawBatch = deltaBuffer;
  deltaBuffer = [];

  // Pre-coalesce consecutive updated/reasoning deltas per (agentId, entryId) to avoid O(K*N) copies.
  const batch: BufferedDelta[] = [];
  const lastIndexByKey = new Map<string, number>();
  const flushImmediatelyAgents = new Set<string>();

  for (const item of rawBatch) {
    if (item.kind === 'transcript') {
      if (item.entry.kind === 'turn-ended') {
        flushImmediatelyAgents.add(item.agentId);
      }
      const entryId = item.entry.id;
      if (entryId) {
        const key = `t:${item.agentId}:${entryId}`;
        const prevIdx = lastIndexByKey.get(key);
        if (prevIdx !== undefined && batch[prevIdx]?.kind === 'transcript') {
          if (item.type === 'updated' || item.type === 'appended') {
            batch[prevIdx] = item;
            continue;
          }
        }
        lastIndexByKey.set(key, batch.length);
      }
      batch.push(item);
    } else {
      const key = `r:${item.agentId}:${item.entryId}`;
      const prevIdx = lastIndexByKey.get(key);
      if (prevIdx !== undefined) {
        const prev = batch[prevIdx];
        if (prev && prev.kind === 'reasoning') {
          batch[prevIdx] = { ...prev, delta: prev.delta + item.delta };
          continue;
        }
      }
      lastIndexByKey.set(key, batch.length);
      batch.push(item);
    }
  }

  const touched = new Set<string>();

  useChatStore.setState((state) => {
    const nextByAgent = { ...state.entriesByAgent };
    let nextOptimistic: typeof state.optimisticByAgent | null = null;

    for (const item of batch) {
      touched.add(item.agentId);
      const current = nextByAgent[item.agentId] ?? [];

      if (item.kind === 'transcript') {
        const norm = normaliseTranscriptEntry(item.entry);
        if (HIDDEN_TRANSCRIPT_KINDS.has(norm.kind as string)) {
          continue;
        }
        const optList = (nextOptimistic ?? state.optimisticByAgent)[item.agentId];
        if (optList && optList.some((o) => shouldReconcileOptimisticMessage(o, norm))) {
          if (!nextOptimistic) nextOptimistic = { ...state.optimisticByAgent };
          nextOptimistic[item.agentId] = optList.filter((o) => !shouldReconcileOptimisticMessage(o, norm));
        }

        let idx = -1;
        if (norm.id) {
          for (let i = current.length - 1; i >= 0; i -= 1) {
            if (current[i]!.id === norm.id) {
              idx = i;
              break;
            }
          }
        }
        let nextList: TolerantTranscriptEntry[];
        if (idx >= 0) {
          const copy = [...current];
          copy[idx] = carryReactions(current[idx]!, norm);
          nextList = copy;
        } else {
          nextList = mergeTranscriptEntries(current, [norm], 'upsert');
        }
        nextByAgent[item.agentId] = nextList;
      } else if (item.kind === 'reasoning') {
        // Internal reasoning deltas are hidden from chat UI.
        continue;
      }
    }

    return commitEntriesState(
      state,
      nextOptimistic
        ? { entriesByAgent: nextByAgent, optimisticByAgent: nextOptimistic }
        : { entriesByAgent: nextByAgent },
      Array.from(touched),
    );
  });

  // Persist outside setState: debounce active streaming writes, flush immediately on turn-ended.
  for (const agentId of touched) {
    if (flushImmediatelyAgents.has(agentId)) {
      pendingTailPersistAgents.add(agentId);
      flushPendingTranscriptTailPersist(agentId);
    } else {
      scheduleTranscriptTailPersist(agentId);
    }
  }
}

const openChatSeqByAgent = new Map<string, number>();
const transcriptEpochByAgent = new Map<string, number>();
let chatRuntimeGeneration = 0;
const openWindowInFlightByAgent = new Map<
  string,
  Promise<Awaited<ReturnType<typeof api.openAgentWindowed>>>
>();
const openWindowStartRevByAgent = new Map<string, number>();
const lastPrefetchedAtByAgent = new Map<string, number>();
const PREFETCH_FRESHNESS_MS = 15_000;
const OPEN_SKIP_DUPLICATE_MS = 1_500;

interface ChatState {
  entriesByAgent: Record<string, TolerantTranscriptEntry[]>;
  nextBeforeSeqByAgent: Record<string, number | null>;
  loadingInitialByAgent: Record<string, boolean>;
  openingWindowByAgent: Record<string, boolean>;
  loadingOlderByAgent: Record<string, boolean>;
  olderErrorByAgent: Record<string, string | null>;
  unreadDividerEntryIdByAgent: Record<string, string | null>;
  optimisticByAgent: Record<string, OptimisticMessage[]>;
  userSentSeqByAgent: Record<string, number>;
  draftByAgent: Record<string, AgentDraft>;

  multiSelectMode: boolean;
  selectedEntryIds: string[];

  hydrateFromCache: (preferredAgentId?: string | null) => void;
  primeFromCache: (agentId: string, agentHint?: AgentSummary) => boolean;
  prefetchChat: (agentId: string) => Promise<void>;
  openChat: (agentId: string) => Promise<void>;
  refreshTail: (agentId: string) => Promise<void>;
  loadOlder: (agentId: string) => Promise<void>;
  applyTranscriptSnapshot: (
    agentId: string,
    entries: TolerantTranscriptEntry[],
    nextBeforeSeq?: number | null,
  ) => void;
  applySendPromptEntries: (agentId: string, rawEntries: readonly unknown[] | null | undefined) => void;
  applyTranscriptRemoved: (agentId: string, entryIds: string[]) => void;
  queueStreamingEntry: (agentId: string, type: 'appended' | 'updated', entry: TolerantTranscriptEntry) => void;
  queueReasoningDelta: (agentId: string, entryId: string, delta: string) => void;

  // Drafts & quote
  getDraft: (agentId: string) => AgentDraft;
  setDraftText: (agentId: string, text: string) => void;
  setQuote: (agentId: string, quote: AgentDraft['quote'] | undefined) => void;
  addDraftAttachment: (agentId: string, att: DraftAttachment) => void;
  updateDraftAttachment: (agentId: string, attId: string, patch: Partial<DraftAttachment>) => void;
  removeDraftAttachment: (agentId: string, attId: string) => void;
  reorderDraftAttachments: (agentId: string, fromIndex: number, toIndex: number) => void;
  flushDraftSave: (agentId: string) => void;

  // Send & control
  sendMessage: (agentId: string) => Promise<boolean>;
  cancelQueuedSend: (agentId: string, clientNonce: string) => void;
  interruptRun: (agentId: string) => Promise<void>;
  startFresh: (agentId: string, opts?: { carrySummary?: boolean; hardDelete?: boolean }) => Promise<void>;
  markAsUnreadFromEntry: (agentId: string, entryId: string) => void;

  // Interactive cards
  resolveApproval: (
    agentId: string,
    entryId: string,
    approvalType: ApprovalType,
    decision: 'allow' | 'allow-once' | 'deny' | 'always',
    requestId?: string,
  ) => Promise<void>;
  respondToWidget: (agentId: string, entryId: string, value: unknown) => Promise<void>;
  dismissWidget: (agentId: string, entryId: string) => Promise<void>;
  submitUserForm: (agentId: string, entryId: string, values: Record<string, unknown>) => Promise<void>;
  dismissUserForm: (agentId: string, entryId: string) => Promise<void>;
  submitSecret: (agentId: string, entryId: string, value: string) => Promise<void>;

  // Multi-select & delete
  enterMultiSelect: (initialId?: string) => void;
  exitMultiSelect: () => void;
  toggleSelectEntry: (id: string) => void;
  selectAllDeletable: (agentId: string) => void;
  deleteSelected: (agentId: string) => Promise<void>;
  deleteSingleEntry: (agentId: string, entryId: string) => Promise<void>;

  // Resend a prompt as a fresh message without touching the composer draft
  retryMessage: (agentId: string, prompt: string) => Promise<void>;

  // Message mutations: edit, regenerate, branch
  editMessage: (agentId: string, entryId: string, content: string, rerun?: boolean) => Promise<void>;
  regenerateMessage: (agentId: string, entryId?: string) => Promise<void>;
  branchConversation: (agentId: string, toEntryId: string, name?: string) => Promise<AgentSummary | null>;

  // Reactions (optimistic, reconciled by SSE transcript `updated` frames)
  toggleReaction: (agentId: string, entryId: string, emoji: string) => Promise<void>;

  // Optimistic local voice call receipt before server receipt arrives
  upsertOptimisticVoiceReceipt: (
    agentId: string,
    receipt: {
      callId: string;
      startedAtMs: number;
      endedAtMs: number;
      durationMs: number;
      turns: Array<{ id?: string; speaker: 'user' | 'assistant'; text: string; timestampMs?: number }>;
      summary?: string;
      ending?: string;
    },
  ) => void;
}

const EMPTY_DRAFT: AgentDraft = { text: '', attachments: [], updatedAt: 0 };

async function runFormEntryAction(
  get: () => ChatState,
  set: (partial: (s: ChatState) => Partial<ChatState>) => void,
  agentId: string,
  entryId: string,
  patch: Record<string, unknown>,
  request: () => Promise<{ accepted?: boolean } | null | void>,
  notAcceptedMessage: string,
): Promise<void> {
  const prevEntry = (get().entriesByAgent[agentId] ?? []).find(
    (e) => e.id === entryId && e.kind === 'form',
  );
  set((s) => ({
    entriesByAgent: {
      ...s.entriesByAgent,
      [agentId]: (s.entriesByAgent[agentId] ?? []).map((e) =>
        e.id === entryId && e.kind === 'form' ? { ...e, ...patch } : e,
      ),
    },
  }));
  const rollback = () => {
    if (!prevEntry) return;
    set((s) => ({
      entriesByAgent: {
        ...s.entriesByAgent,
        [agentId]: (s.entriesByAgent[agentId] ?? []).map((e) =>
          e.id === entryId && e.kind === 'form' ? prevEntry : e,
        ),
      },
    }));
  };
  try {
    const res = await request();
    if (res && typeof res === 'object' && 'accepted' in res && res.accepted === false) {
      rollback();
      void get().refreshTail(agentId);
      throw new Error(notAcceptedMessage);
    }
  } catch (err) {
    rollback();
    throw err;
  }
}

async function sendOptimistically(input: PendingPrompt): Promise<boolean> {
  const { agentId, clientNonce, prompt, attachmentNames, replyTo } = input;
  const agent = useRosterStore.getState().agents.find((a) => a.id === agentId);
  const optimistic: OptimisticMessage = {
    agentId, clientNonce, prompt, attachmentNames, replyTo,
    timestampMs: Date.now(),
    status: 'sending',
  };
  useChatStore.setState((s) => ({
    optimisticByAgent: {
      ...s.optimisticByAgent,
      [agentId]: [...(s.optimisticByAgent[agentId] ?? []), optimistic],
    },
  }));
  const admitted = await useOutboxStore.getState().submit(input);
  useChatStore.setState((s) => {
    const list = s.optimisticByAgent[agentId];
    // The SSE echo may have reconciled this bubble while POST was pending.
    if (!list?.includes(optimistic)) return s;
    const confirmed: OptimisticMessage = {
      ...optimistic, status: 'admitted', queued: !!(agent?.isRunning || agent?.isComposingMessage),
    };
    return {
      optimisticByAgent: {
        ...s.optimisticByAgent,
        [agentId]: admitted
          ? list.map((o) => o === optimistic ? confirmed : o)
          : list.filter((o) => o !== optimistic),
      },
    };
  });
  return admitted;
}

// Admission can arrive via the original POST, a status probe or an outbox
// retry (including before this chat has been rehydrated). Only clear the
// submitted revision. Edits made while the request was pending are a new draft.
export function acknowledgePrompt(
  { agentId, clientNonce, prompt, attachmentNames }: PendingPrompt,
  now: number,
): void {
  const cache = useSessionStore.getState().cache;
  const chat = useChatStore.getState();
  const draft = chat.draftByAgent[agentId] ?? cache?.readDraft(agentId);
  const clearDraft = draft?.clientNonce === clientNonce;
  useChatStore.setState((s) => ({
    ...(clearDraft ? {
      draftByAgent: { ...s.draftByAgent, [agentId]: { text: '', attachments: [], updatedAt: Date.now() } },
    } : {}),
    userSentSeqByAgent: { ...s.userSentSeqByAgent, [agentId]: (s.userSentSeqByAgent[agentId] ?? 0) + 1 },
  }));
  if (clearDraft) {
    clearTimeout(remoteDraftTimers[agentId]);
    delete remoteDraftTimers[agentId];
    clearTimeout(draftTimers[agentId]);
    delete draftTimers[agentId];
    cache?.writeDraft(agentId, null);
    useRosterStore.getState().setDraftPreview(agentId, null);
    void api.clearAgentDraft?.(agentId).catch(() => undefined);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('rokbot:user-sent', { detail: { agentId, clientNonce } }));
  }
  const activeAgent = useRosterStore.getState().agents.find((a) => a.id === agentId);
  if (activeAgent && (activeAgent.lastMessageAt ?? 0) <= now) {
    const singleLinePrompt = prompt.replace(/\s+/g, ' ').trim();
    const truncatedPrompt =
      singleLinePrompt.length > 160 ? `${singleLinePrompt.slice(0, 159)}…` : singleLinePrompt;
    const lastEntry: AgentSummary['lastEntry'] = truncatedPrompt
      ? { kind: 'text', text: truncatedPrompt }
      : attachmentNames.length > 0
        ? {
            kind: 'attachment',
            count: attachmentNames.length,
            kinds: [{ kind: 'file', count: attachmentNames.length }],
          }
        : activeAgent.lastEntry ?? null;
    useRosterStore.getState().upsertAgent({
      ...activeAgent,
      lastEntry,
      lastMessagePreview: truncatedPrompt || null,
      lastMessageAt: now,
      lastActivityAt: now,
      lastMessageAuthorId: 'user',
      lastMessagePreviewSource: 'user',
      isRunning: true,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAt: Math.max(now, activeAgent.lastViewedAt ?? 0),
    });
  }
}

export const useChatStore = create<ChatState>((set, get) => ({
  entriesByAgent: {},
  nextBeforeSeqByAgent: {},
  loadingInitialByAgent: {},
  openingWindowByAgent: {},
  loadingOlderByAgent: {},
  olderErrorByAgent: {},
  unreadDividerEntryIdByAgent: {},
  optimisticByAgent: {},
  userSentSeqByAgent: {},
  draftByAgent: {},
  multiSelectMode: false,
  selectedEntryIds: [],

  hydrateFromCache: (preferredAgentId) => {
    const cache = useSessionStore.getState().cache;
    if (!cache) return;
    const recentTails = cache.readRecentTranscriptTails(25);
    if (preferredAgentId && !(preferredAgentId in recentTails)) {
      const preferred = cache.readTranscriptTail(preferredAgentId);
      if (preferred) {
        recentTails[preferredAgentId] = preferred;
      }
    }
    const tailIds = Object.keys(recentTails);
    const preferredDraft = preferredAgentId ? cache.readDraft(preferredAgentId) : null;
    if (tailIds.length === 0 && !preferredDraft) return;
    set((s) => {
      let entriesChanged = false;
      const nextEntries = { ...s.entriesByAgent };
      const nextLoading = { ...s.loadingInitialByAgent };
      for (const id of tailIds) {
        if (!s.entriesByAgent[id] || s.entriesByAgent[id]!.length === 0) {
          nextEntries[id] = normaliseTranscript(recentTails[id]!);
          nextLoading[id] = false;
          entriesChanged = true;
        }
      }
      const nextDrafts =
        preferredAgentId && preferredDraft && !s.draftByAgent[preferredAgentId]
          ? { ...s.draftByAgent, [preferredAgentId]: preferredDraft }
          : s.draftByAgent;
      if (!entriesChanged && nextDrafts === s.draftByAgent) return s;
      const touchedOrder = [...tailIds].reverse();
      if (preferredAgentId && (preferredAgentId in nextEntries || preferredAgentId in s.entriesByAgent)) {
        touchedOrder.push(preferredAgentId);
      }
      return commitEntriesState(
        s,
        {
          ...(entriesChanged
            ? { entriesByAgent: nextEntries, loadingInitialByAgent: nextLoading }
            : {}),
          ...(nextDrafts !== s.draftByAgent ? { draftByAgent: nextDrafts } : {}),
        },
        touchedOrder,
      );
    });
  },

  primeFromCache: (agentId, agentHint) => {
    if (!agentId) return false;
    const s = get();
    const existing = s.entriesByAgent[agentId];
    if (existing && existing.length > 0) {
      touchEntriesLru(agentId);
      if (s.loadingInitialByAgent[agentId] !== false) {
        set((cur) => ({
          loadingInitialByAgent: { ...cur.loadingInitialByAgent, [agentId]: false },
        }));
      }
      return true;
    }

    const cache = useSessionStore.getState().cache;
    const cachedTail = cache?.readTranscriptTail(agentId);
    const cachedDraft = agentId in s.draftByAgent ? undefined : cache?.readDraft(agentId);

    if (cachedTail && cachedTail.length > 0) {
      const normalized = normaliseTranscript(cachedTail);
      set((cur) =>
        commitEntriesState(
          cur,
          {
            entriesByAgent:
              cur.entriesByAgent[agentId] && cur.entriesByAgent[agentId]!.length > 0
                ? cur.entriesByAgent
                : { ...cur.entriesByAgent, [agentId]: normalized },
            loadingInitialByAgent:
              cur.loadingInitialByAgent[agentId] === false
                ? cur.loadingInitialByAgent
                : { ...cur.loadingInitialByAgent, [agentId]: false },
            draftByAgent:
              cachedDraft && !cur.draftByAgent[agentId]
                ? { ...cur.draftByAgent, [agentId]: cachedDraft }
                : cur.draftByAgent,
          },
          [agentId],
        ),
      );
      return true;
    }

    const hasBucket = Object.prototype.hasOwnProperty.call(s.entriesByAgent, agentId);
    if (!hasBucket && cachedDraft && !s.draftByAgent[agentId]) {
      set((cur) => ({
        draftByAgent: { ...cur.draftByAgent, [agentId]: cachedDraft },
      }));
    }
    void agentHint;
    return false;
  },

  prefetchChat: async (agentId) => {
    if (!agentId) return;
    if (openWindowInFlightByAgent.has(agentId)) {
      await openWindowInFlightByAgent.get(agentId)?.catch(() => undefined);
      return;
    }
    const s = get();
    const hasBucket = Object.prototype.hasOwnProperty.call(s.entriesByAgent, agentId);
    const lastFetched = lastPrefetchedAtByAgent.get(agentId) ?? 0;
    if (hasBucket && Date.now() - lastFetched < PREFETCH_FRESHNESS_MS) {
      return;
    }

    s.primeFromCache(agentId);

    const capturedGeneration = chatRuntimeGeneration;
    const capturedEpoch = transcriptEpochByAgent.get(agentId) ?? 0;
    const capturedAccountId = useSessionStore.getState().activeAccount?.id ?? null;

    const fetchStartRev = transcriptMutationSeq;
    const req = api.getAgentTranscriptWindow({ id: agentId, limit: 80 });
    openWindowInFlightByAgent.set(agentId, req);
    openWindowStartRevByAgent.set(agentId, fetchStartRev);
    set((cur) => ({
      openingWindowByAgent: { ...cur.openingWindowByAgent, [agentId]: true },
    }));
    try {
      const res = await req;
      if (
        chatRuntimeGeneration !== capturedGeneration ||
        (transcriptEpochByAgent.get(agentId) ?? 0) !== capturedEpoch ||
        (useSessionStore.getState().activeAccount?.id ?? null) !== capturedAccountId
      ) {
        return;
      }
      flushDeltaBuffer();
      const entries = normaliseTranscript(res.entries);
      lastPrefetchedAtByAgent.set(agentId, Date.now());
      let mergedForCache: TolerantTranscriptEntry[] = entries;
      set((cur) => {
        const mergedWin = mergeWindowWithLoadedHistory(
          cur.entriesByAgent[agentId],
          entries,
          cur.nextBeforeSeqByAgent[agentId],
          res.nextBeforeSeq ?? null,
          {
            fetchStartRev,
            entryRevs: entryRevByAgent.get(agentId),
            removedRevs: removedRevByAgent.get(agentId),
          },
        );
        mergedForCache = mergedWin.entries;
        const unchanged = areTranscriptEntriesEquivalent(cur.entriesByAgent[agentId], mergedWin.entries);
        const nextBefore = mergedWin.nextBeforeSeq;
        const nextOpt = reconcileOptimisticForEntries(cur.optimisticByAgent[agentId], mergedWin.entries);
        const optChanged = nextOpt !== null;
        if (
          unchanged &&
          cur.nextBeforeSeqByAgent[agentId] === nextBefore &&
          cur.loadingInitialByAgent[agentId] === false &&
          !optChanged
        ) {
          return cur;
        }
        return commitEntriesState(
          cur,
          {
            entriesByAgent: unchanged ? cur.entriesByAgent : { ...cur.entriesByAgent, [agentId]: mergedWin.entries },
            nextBeforeSeqByAgent:
              cur.nextBeforeSeqByAgent[agentId] === nextBefore
                ? cur.nextBeforeSeqByAgent
                : { ...cur.nextBeforeSeqByAgent, [agentId]: nextBefore },
            loadingInitialByAgent:
              cur.loadingInitialByAgent[agentId] === false
                ? cur.loadingInitialByAgent
                : { ...cur.loadingInitialByAgent, [agentId]: false },
            ...(optChanged
              ? { optimisticByAgent: { ...cur.optimisticByAgent, [agentId]: nextOpt } }
              : {}),
          },
          [agentId],
        );
      });
      useSessionStore.getState().cache?.writeTranscriptTail(agentId, mergedForCache);
    } catch {
      // Best-effort prefetch — ignore transient network errors.
    } finally {
      if (openWindowInFlightByAgent.get(agentId) === req) {
        openWindowInFlightByAgent.delete(agentId);
        openWindowStartRevByAgent.delete(agentId);
        set((cur) => ({
          openingWindowByAgent: { ...cur.openingWindowByAgent, [agentId]: false },
        }));
      }
    }
  },

  openChat: async (agentId) => {
    const reqSeq = (openChatSeqByAgent.get(agentId) ?? 0) + 1;
    openChatSeqByAgent.set(agentId, reqSeq);
    const capturedGeneration = chatRuntimeGeneration;
    const capturedEpoch = transcriptEpochByAgent.get(agentId) ?? 0;
    const capturedAccountId = useSessionStore.getState().activeAccount?.id ?? null;
    flushPendingTranscriptTailPersist();

    const cache = useSessionStore.getState().cache;
    const existingEntries = get().entriesByAgent[agentId];
    const hasWarmDraft = agentId in get().draftByAgent;
    const cachedTail =
      existingEntries && existingEntries.length > 0 ? undefined : cache?.readTranscriptTail(agentId);
    const cachedDraft = hasWarmDraft
      ? get().draftByAgent[agentId]
      : cache?.readDraft(agentId);
    const agent = useRosterStore.getState().agents.find((a) => a.id === agentId);
    const prevViewedAt = agent?.lastViewedAt ?? 0;
    const hasWarmEntries = Boolean(
      (existingEntries && existingEntries.length > 0) ||
        (cachedTail && cachedTail.length > 0),
    );
    const agentIsUnread = Boolean(agent?.hasUnread || (agent?.unreadCount ?? 0) > 0);

    set((s) =>
      commitEntriesState(
        s,
        {
          multiSelectMode: false,
          selectedEntryIds: [],
          loadingInitialByAgent: hasWarmEntries
            ? { ...s.loadingInitialByAgent, [agentId]: false }
            : { ...s.loadingInitialByAgent, [agentId]: true },
          entriesByAgent:
            cachedTail && !s.entriesByAgent[agentId]
              ? { ...s.entriesByAgent, [agentId]: normaliseTranscript(cachedTail) }
              : s.entriesByAgent,
          draftByAgent:
            cachedDraft && !s.draftByAgent[agentId]
              ? { ...s.draftByAgent, [agentId]: cachedDraft }
              : s.draftByAgent,
        },
        [agentId],
      ),
    );

    try {
      const hasBucketNow = Object.prototype.hasOwnProperty.call(get().entriesByAgent, agentId);
      const justPrefetched =
        !openWindowInFlightByAgent.has(agentId) &&
        !agentIsUnread &&
        hasBucketNow &&
        Date.now() - (lastPrefetchedAtByAgent.get(agentId) ?? 0) < OPEN_SKIP_DUPLICATE_MS;

      let entries: TolerantTranscriptEntry[];
      let nextBeforeSeq: number | null = get().nextBeforeSeqByAgent[agentId] ?? null;
      let fetchStartRev = transcriptMutationSeq;

      if (justPrefetched) {
        entries = get().entriesByAgent[agentId] ?? [];
      } else {
        const existingInFlight = openWindowInFlightByAgent.get(agentId);
        fetchStartRev = existingInFlight
          ? (openWindowStartRevByAgent.get(agentId) ?? transcriptMutationSeq)
          : transcriptMutationSeq;
        const req =
          existingInFlight ??
          api.openAgentWindowed({ id: agentId, limit: 80 });
        if (!existingInFlight) {
          openWindowInFlightByAgent.set(agentId, req);
          openWindowStartRevByAgent.set(agentId, fetchStartRev);
        }
        set((cur) => ({
          openingWindowByAgent: cur.openingWindowByAgent[agentId]
            ? cur.openingWindowByAgent
            : { ...cur.openingWindowByAgent, [agentId]: true },
        }));
        try {
          const res = await req;
          if (
            openChatSeqByAgent.get(agentId) !== reqSeq ||
            chatRuntimeGeneration !== capturedGeneration ||
            (transcriptEpochByAgent.get(agentId) ?? 0) !== capturedEpoch ||
            (useSessionStore.getState().activeAccount?.id ?? null) !== capturedAccountId
          ) {
            return;
          }
          flushDeltaBuffer();
          entries = normaliseTranscript(res.entries);
          nextBeforeSeq = res.nextBeforeSeq ?? null;
          lastPrefetchedAtByAgent.set(agentId, Date.now());
        } finally {
          if (openWindowInFlightByAgent.get(agentId) === req) {
            openWindowInFlightByAgent.delete(agentId);
            openWindowStartRevByAgent.delete(agentId);
          }
          if (openChatSeqByAgent.get(agentId) === reqSeq || openWindowInFlightByAgent.get(agentId) === req) {
            set((cur) => ({
              openingWindowByAgent: { ...cur.openingWindowByAgent, [agentId]: false },
            }));
          }
        }
      }

      if (
        openChatSeqByAgent.get(agentId) !== reqSeq ||
        chatRuntimeGeneration !== capturedGeneration ||
        (transcriptEpochByAgent.get(agentId) ?? 0) !== capturedEpoch ||
        (useSessionStore.getState().activeAccount?.id ?? null) !== capturedAccountId
      ) {
        return;
      }

      // Compute NEW divider placement (UX_SPEC §4.2): only when Bot is genuinely unread
      let dividerId: string | null = null;
      if (agentIsUnread && prevViewedAt > 0) {
        const firstNewBot = entries.find((e) => {
          const ts = e.timestampMs ?? 0;
          if (ts <= prevViewedAt) return false;
          if (e.kind === 'send-message' || e.kind === 'agent-message') return true;
          if (e.kind === 'message') return (e as { role?: string }).role === 'assistant';
          return false;
        });
        dividerId = firstNewBot?.id ?? null;
      }

      let mergedForCache = entries;
      set((s) => {
        const mergedWin = mergeWindowWithLoadedHistory(
          s.entriesByAgent[agentId],
          entries,
          s.nextBeforeSeqByAgent[agentId],
          nextBeforeSeq,
          justPrefetched
            ? undefined
            : {
                fetchStartRev,
                entryRevs: entryRevByAgent.get(agentId),
                removedRevs: removedRevByAgent.get(agentId),
              },
        );
        mergedForCache = mergedWin.entries;
        const unchanged = areTranscriptEntriesEquivalent(s.entriesByAgent[agentId], mergedWin.entries);
        const nextOpt = reconcileOptimisticForEntries(s.optimisticByAgent[agentId], mergedWin.entries);
        return commitEntriesState(
          s,
          {
            entriesByAgent: unchanged ? s.entriesByAgent : { ...s.entriesByAgent, [agentId]: mergedWin.entries },
            nextBeforeSeqByAgent:
              s.nextBeforeSeqByAgent[agentId] === mergedWin.nextBeforeSeq
                ? s.nextBeforeSeqByAgent
                : { ...s.nextBeforeSeqByAgent, [agentId]: mergedWin.nextBeforeSeq },
            loadingInitialByAgent:
              s.loadingInitialByAgent[agentId] === false
                ? s.loadingInitialByAgent
                : { ...s.loadingInitialByAgent, [agentId]: false },
            unreadDividerEntryIdByAgent:
              s.unreadDividerEntryIdByAgent[agentId] === dividerId
                ? s.unreadDividerEntryIdByAgent
                : { ...s.unreadDividerEntryIdByAgent, [agentId]: dividerId },
            ...(nextOpt !== null
              ? { optimisticByAgent: { ...s.optimisticByAgent, [agentId]: nextOpt } }
              : {}),
          },
          [agentId],
        );
      });
      if (!justPrefetched) {
        cache?.writeTranscriptTail(agentId, mergedForCache);
      }

      // Defer best-effort cross-device draft fetch so transcript paint finishes first
      const localNow = get().draftByAgent[agentId]?.text?.trim() ?? '';
      if (!cachedDraft?.text?.trim() && !localNow && typeof api.getAgentDraft === 'function') {
        setTimeout(() => {
          if (
            useRosterStore.getState().selectedAgentId !== agentId ||
            chatRuntimeGeneration !== capturedGeneration ||
            (useSessionStore.getState().activeAccount?.id ?? null) !== capturedAccountId
          ) {
            return;
          }
          void api
            .getAgentDraft(agentId)
            .then((remote) => {
              if (
                useRosterStore.getState().selectedAgentId !== agentId ||
                chatRuntimeGeneration !== capturedGeneration ||
                (useSessionStore.getState().activeAccount?.id ?? null) !== capturedAccountId
              ) {
                return;
              }
              const remoteText = typeof remote?.text === 'string' ? remote.text : '';
              const remoteReplyTo = typeof remote?.replyTo === 'string' && remote.replyTo.trim()
                ? remote.replyTo.trim()
                : undefined;
              const currentDraft = get().draftByAgent[agentId];
              const currentLocal = currentDraft?.text?.trim() ?? '';
              if ((remoteText.trim() || remoteReplyTo) && !currentLocal && !currentDraft?.quote) {
                const targetEntry = remoteReplyTo
                  ? (get().entriesByAgent[agentId] ?? []).find((e) => e.id === remoteReplyTo)
                  : undefined;
                const resolvedExcerpt = targetEntry
                  ? String(
                      (targetEntry as { content?: string }).content ??
                        (targetEntry as { message?: { content?: string } }).message?.content ??
                        '',
                    ).slice(0, 140)
                  : '';
                const hydrated: AgentDraft = {
                  text: remoteText,
                  attachments: currentDraft?.attachments ?? [],
                  ...(remoteReplyTo
                    ? { quote: { entryId: remoteReplyTo, excerpt: resolvedExcerpt } }
                    : {}),
                  updatedAt: remote.updatedAtMs ?? Date.now(),
                };
                set((s) => ({
                  draftByAgent: { ...s.draftByAgent, [agentId]: hydrated },
                }));
                useSessionStore.getState().cache?.writeDraft(agentId, hydrated);
                useRosterStore.getState().refreshDraftPreviews();
              }
            })
            .catch(() => undefined);
        }, 120);
      }

      // Navigation signals per API_CONTRACT §2.3 — only fire read/viewed POSTs when genuinely unread
      useRosterStore.getState().setAgentManualUnread?.(agentId, false);
      if (agentIsUnread) {
        void api.markAgentRead(agentId).catch(() => undefined);
        void api.markAgentViewed(agentId).catch(() => undefined);
      }
      if (agent && agentIsUnread) {
        useRosterStore.getState().upsertAgent({
          ...agent,
          hasUnread: false,
          unreadCount: 0,
          lastViewedAt: Math.max(Date.now(), agent.lastViewedAt ?? 0, agent.lastMessageAt ?? 0),
        });
      }
      syncRosterFromEntriesTail(agentId, entries, true);
    } catch {
      if (openChatSeqByAgent.get(agentId) === reqSeq) {
        set((s) => ({
          loadingInitialByAgent: { ...s.loadingInitialByAgent, [agentId]: false },
        }));
      }
    }
  },

  refreshTail: async (agentId) => {
    const capturedGeneration = chatRuntimeGeneration;
    const capturedEpoch = transcriptEpochByAgent.get(agentId) ?? 0;
    const capturedAccountId = useSessionStore.getState().activeAccount?.id ?? null;
    try {
      const fetchStartRev = transcriptMutationSeq;
      const res = await api.getAgentTranscriptWindow({
        id: agentId,
        limit: 80,
      });
      if (
        chatRuntimeGeneration !== capturedGeneration ||
        (transcriptEpochByAgent.get(agentId) ?? 0) !== capturedEpoch ||
        (useSessionStore.getState().activeAccount?.id ?? null) !== capturedAccountId
      ) {
        return;
      }
      flushDeltaBuffer();
      const entries = normaliseTranscript(res.entries);
      let mergedForCache = entries;
      set((s) => {
        const mergedWin = mergeWindowWithLoadedHistory(
          s.entriesByAgent[agentId],
          entries,
          s.nextBeforeSeqByAgent[agentId],
          res.nextBeforeSeq ?? null,
          {
            fetchStartRev,
            entryRevs: entryRevByAgent.get(agentId),
            removedRevs: removedRevByAgent.get(agentId),
          },
        );
        mergedForCache = mergedWin.entries;
        const unchanged = areTranscriptEntriesEquivalent(s.entriesByAgent[agentId], mergedWin.entries);
        const nextOpt = reconcileOptimisticForEntries(s.optimisticByAgent[agentId], mergedWin.entries);
        const optChanged = nextOpt !== null;
        const nextBefore = mergedWin.nextBeforeSeq;
        if (unchanged && s.nextBeforeSeqByAgent[agentId] === nextBefore && !optChanged) return s;
        return commitEntriesState(
          s,
          {
            entriesByAgent: unchanged ? s.entriesByAgent : { ...s.entriesByAgent, [agentId]: mergedWin.entries },
            nextBeforeSeqByAgent:
              s.nextBeforeSeqByAgent[agentId] === nextBefore
                ? s.nextBeforeSeqByAgent
                : { ...s.nextBeforeSeqByAgent, [agentId]: nextBefore },
            ...(optChanged
              ? { optimisticByAgent: { ...s.optimisticByAgent, [agentId]: nextOpt } }
              : {}),
          },
          [agentId],
        );
      });
      useSessionStore.getState().cache?.writeTranscriptTail(agentId, mergedForCache);
      const isSelected = useRosterStore.getState().selectedAgentId === agentId;
      syncRosterFromEntriesTail(agentId, mergedForCache, isSelected);
    } catch {
      // ignore offline
    }
  },

  loadOlder: async (agentId) => {
    const initialBeforeSeq = get().nextBeforeSeqByAgent[agentId];
    if (initialBeforeSeq == null || get().loadingOlderByAgent[agentId]) return;

    const capturedGeneration = chatRuntimeGeneration;
    const capturedEpoch = transcriptEpochByAgent.get(agentId) ?? 0;
    const capturedAccountId = useSessionStore.getState().activeAccount?.id ?? null;

    set((s) => ({
      loadingOlderByAgent: { ...s.loadingOlderByAgent, [agentId]: true },
      olderErrorByAgent: { ...s.olderErrorByAgent, [agentId]: null },
    }));

    try {
      const existingSnapshot = get().entriesByAgent[agentId] ?? [];
      const knownKeys = new Set<string>(existingSnapshot.map((e) => deriveTranscriptEntryKey(e)));
      const collectedOlder: TolerantTranscriptEntry[] = [];
      let cursor: number | null = initialBeforeSeq;
      let hops = 0;
      const MAX_EMPTY_PAGE_HOPS = 5;

      while (cursor !== null && hops < MAX_EMPTY_PAGE_HOPS) {
        hops += 1;
        const res = await api.getAgentTranscriptWindow({
          id: agentId,
          beforeSeq: cursor,
          limit: 120,
        });
        if (
          chatRuntimeGeneration !== capturedGeneration ||
          (transcriptEpochByAgent.get(agentId) ?? 0) !== capturedEpoch ||
          (useSessionStore.getState().activeAccount?.id ?? null) !== capturedAccountId
        ) {
          return;
        }
        const candidateNext: number | null =
          typeof res.nextBeforeSeq === 'number' &&
          Number.isFinite(res.nextBeforeSeq) &&
          res.nextBeforeSeq < cursor
            ? res.nextBeforeSeq
            : null;
        if (res.entries.length > 0) {
          collectedOlder.push(...res.entries);
        }
        const normPage = normaliseTranscript(res.entries).filter(
          (e) => !HIDDEN_TRANSCRIPT_KINDS.has(e.kind as string),
        );
        let addedVisible = false;
        for (const item of normPage) {
          const k = deriveTranscriptEntryKey(item);
          if (!knownKeys.has(k)) {
            knownKeys.add(k);
            if (isEntryRenderable(item)) {
              addedVisible = true;
            }
          }
        }
        cursor = candidateNext;
        if (addedVisible || cursor === null || res.entries.length === 0) {
          break;
        }
      }

      if (
        chatRuntimeGeneration !== capturedGeneration ||
        (transcriptEpochByAgent.get(agentId) ?? 0) !== capturedEpoch ||
        (useSessionStore.getState().activeAccount?.id ?? null) !== capturedAccountId
      ) {
        return;
      }

      set((s) => {
        if (
          chatRuntimeGeneration !== capturedGeneration ||
          (transcriptEpochByAgent.get(agentId) ?? 0) !== capturedEpoch ||
          (useSessionStore.getState().activeAccount?.id ?? null) !== capturedAccountId
        ) {
          return s;
        }
        const existing = s.entriesByAgent[agentId] ?? [];
        const merged = mergeTranscriptEntries(existing, collectedOlder, 'prepend');
        return {
          entriesByAgent: { ...s.entriesByAgent, [agentId]: merged },
          nextBeforeSeqByAgent: { ...s.nextBeforeSeqByAgent, [agentId]: cursor },
          loadingOlderByAgent: { ...s.loadingOlderByAgent, [agentId]: false },
          olderErrorByAgent: { ...s.olderErrorByAgent, [agentId]: null },
        };
      });
    } catch (err) {
      if (
        chatRuntimeGeneration !== capturedGeneration ||
        (transcriptEpochByAgent.get(agentId) ?? 0) !== capturedEpoch ||
        (useSessionStore.getState().activeAccount?.id ?? null) !== capturedAccountId
      ) {
        return;
      }
      const message = err instanceof Error && err.message.trim()
        ? err.message
        : 'Failed to load older messages';
      set((s) => ({
        loadingOlderByAgent: { ...s.loadingOlderByAgent, [agentId]: false },
        olderErrorByAgent: { ...s.olderErrorByAgent, [agentId]: message },
      }));
    }
  },

  applyTranscriptSnapshot: (agentId, rawEntries, snapshotNextBeforeSeq) => {
    flushDeltaBuffer();
    const entries = normaliseTranscript(rawEntries).filter(
      (e) => !HIDDEN_TRANSCRIPT_KINDS.has(e.kind as string),
    );
    transcriptMutationSeq += 1;
    const nextIds = new Set<string>();
    for (const e of entries) {
      if (e.id) {
        nextIds.add(e.id);
        bumpEntryRev(agentId, e.id);
      }
    }
    useSessionStore.getState().cache?.writeTranscriptTail(agentId, entries);
    set((s) => {
      const prevEntries = s.entriesByAgent[agentId] ?? [];
      const removedIds = prevEntries
        .map((e) => e.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0 && !nextIds.has(id));
      if (removedIds.length > 0) {
        bumpRemovedRev(agentId, removedIds);
      }
      const prevOpt = s.optimisticByAgent[agentId] ?? [];
      const serverEntries = entries.filter((e) => !e.id?.startsWith('local-'));
      const nextOpt = prevOpt.filter(
        (o) => !serverEntries.some((e) => shouldReconcileOptimisticMessage(o, e)),
      );
      const nextBeforeUpdate =
        entries.length === 0
          ? null
          : snapshotNextBeforeSeq !== undefined
            ? snapshotNextBeforeSeq
            : s.nextBeforeSeqByAgent[agentId];
      return commitEntriesState(
        s,
        {
          entriesByAgent: { ...s.entriesByAgent, [agentId]: entries },
          ...(nextBeforeUpdate !== undefined
            ? {
                nextBeforeSeqByAgent: {
                  ...s.nextBeforeSeqByAgent,
                  [agentId]: nextBeforeUpdate,
                },
              }
            : {}),
          ...(entries.length === 0
            ? {
                olderErrorByAgent: { ...s.olderErrorByAgent, [agentId]: null },
              }
            : {}),
          optimisticByAgent: {
            ...s.optimisticByAgent,
            [agentId]: nextOpt,
          },
        },
        [agentId],
      );
    });
    const isSelected = useRosterStore.getState().selectedAgentId === agentId;
    syncRosterFromEntriesTail(agentId, entries, isSelected);
  },

  applySendPromptEntries: (agentId, rawEntries) => {
    const entries: TolerantTranscriptEntry[] = [];
    for (const raw of rawEntries ?? []) {
      try {
        if (!raw || typeof raw !== 'object') continue;
        const kind = (raw as { kind?: unknown }).kind;
        if (typeof kind !== 'string' || kind.length === 0) continue;
        const norm = normaliseTranscriptEntry(raw as TolerantTranscriptEntry);
        if (!norm || typeof norm !== 'object') continue;
        if (HIDDEN_TRANSCRIPT_KINDS.has(norm.kind as string)) continue;
        if (typeof norm.id !== 'string' || norm.id.length === 0) continue;
        entries.push(norm);
      } catch {
        // Skip malformed admitted entries; never fail an accepted send on them.
      }
    }
    if (entries.length === 0) {
      if (useRosterStore.getState().selectedAgentId === agentId) {
        void get().refreshTail(agentId);
      }
      return;
    }
    for (const entry of entries) {
      bumpEntryRev(agentId, entry.id!);
    }
    let mergedForCache: TolerantTranscriptEntry[] = [];
    set((s) => {
      const previous = s.entriesByAgent[agentId] ?? [];
      let next = previous;
      let entriesChanged = false;
      for (const norm of entries) {
        const idx = next.findIndex((e) => e.id === norm.id);
        if (idx >= 0) {
          const copy = [...next];
          copy[idx] = carryReactions(next[idx]!, norm);
          next = copy;
        } else {
          next = mergeTranscriptEntries(next, [norm], 'upsert');
        }
        entriesChanged = true;
      }
      mergedForCache = next;
      const prevOpt = s.optimisticByAgent[agentId] ?? [];
      const nextOpt = prevOpt.filter(
        (o) => !entries.some((e) => shouldReconcileOptimisticMessage(o, e)),
      );
      const optChanged = nextOpt.length !== prevOpt.length;
      if (!entriesChanged && !optChanged) return s;
      return commitEntriesState(
        s,
        {
          entriesByAgent: entriesChanged ? { ...s.entriesByAgent, [agentId]: next } : s.entriesByAgent,
          optimisticByAgent: optChanged ? { ...s.optimisticByAgent, [agentId]: nextOpt } : s.optimisticByAgent,
        },
        [agentId],
      );
    });
    useSessionStore.getState().cache?.writeTranscriptTail(agentId, mergedForCache);
    const isSelected = useRosterStore.getState().selectedAgentId === agentId;
    syncRosterFromEntriesTail(agentId, mergedForCache, isSelected);
  },

  applyTranscriptRemoved: (agentId, entryIds) => {
    flushDeltaBuffer();
    bumpRemovedRev(agentId, entryIds);
    const removeSet = new Set(entryIds);
    set((s) => {
      const current = s.entriesByAgent[agentId] ?? [];
      const next = current.filter((e) => !e.id || !removeSet.has(e.id));
      useSessionStore.getState().cache?.writeTranscriptTail(agentId, next);
      return commitEntriesState(
        s,
        {
          entriesByAgent: { ...s.entriesByAgent, [agentId]: next },
        },
        [agentId],
      );
    });
  },

  queueStreamingEntry: (agentId, type, entry) => {
    if (entry.id) bumpEntryRev(agentId, entry.id);
    deltaBuffer.push({ kind: 'transcript', agentId, type, entry });
    streamFlushPacer.schedule(flushDeltaBuffer);
  },

  queueReasoningDelta: (_agentId, _entryId, _delta) => {
    // Internal reasoning deltas are intentionally suppressed from visible chat bubbles.
  },

  getDraft: (agentId) => get().draftByAgent[agentId] ?? EMPTY_DRAFT,

  setDraftText: (agentId, text) => {
    let clearedNonce: string | undefined;
    set((s) => {
      const prev = s.draftByAgent[agentId] ?? EMPTY_DRAFT;
      if (prev.text === text) return s;
      clearedNonce = prev.clientNonce;
      const next: AgentDraft = { ...prev, text, clientNonce: undefined, updatedAt: Date.now() };
      if (prev.clientNonce) useSessionStore.getState().cache?.writeDraft(agentId, next);
      return { draftByAgent: { ...s.draftByAgent, [agentId]: next } };
    });
    discardFailedDraftOutboxItem(agentId, clearedNonce);
    if (draftTimers[agentId]) clearTimeout(draftTimers[agentId]);
    draftTimers[agentId] = setTimeout(() => {
      get().flushDraftSave(agentId);
    }, 300);

    if (remoteDraftTimers[agentId]) {
      clearTimeout(remoteDraftTimers[agentId]);
      delete remoteDraftTimers[agentId];
    }
    if (text === '') {
      if (typeof api.clearAgentDraft === 'function') {
        void api.clearAgentDraft(agentId).catch(() => undefined);
      }
    } else if (typeof api.saveAgentDraft === 'function') {
      remoteDraftTimers[agentId] = setTimeout(() => {
        delete remoteDraftTimers[agentId];
        const latest = get().draftByAgent[agentId];
        if (!latest || !latest.text) return;
        void api
          .saveAgentDraft(agentId, latest.text, latest.quote?.entryId ?? null)
          .catch(() => undefined);
      }, 1200);
    }
  },

  setQuote: (agentId, quote) => {
    let clearedNonce: string | undefined;
    set((s) => {
      const prev = s.draftByAgent[agentId] ?? EMPTY_DRAFT;
      const unchanged = prev.quote?.entryId === quote?.entryId && prev.quote?.excerpt === quote?.excerpt;
      if (!unchanged) clearedNonce = prev.clientNonce;
      const next: AgentDraft = { ...prev, quote, clientNonce: unchanged ? prev.clientNonce : undefined, updatedAt: Date.now() };
      useSessionStore.getState().cache?.writeDraft(agentId, next);
      return { draftByAgent: { ...s.draftByAgent, [agentId]: next } };
    });
    discardFailedDraftOutboxItem(agentId, clearedNonce);
    useRosterStore.getState().refreshDraftPreviews();
  },

  addDraftAttachment: (agentId, att) => {
    let clearedNonce: string | undefined;
    set((s) => {
      const prev = s.draftByAgent[agentId] ?? EMPTY_DRAFT;
      clearedNonce = prev.clientNonce;
      const next: AgentDraft = {
        ...prev,
        clientNonce: undefined,
        attachments: [...prev.attachments, att],
        updatedAt: Date.now(),
      };
      useSessionStore.getState().cache?.writeDraft(agentId, next);
      return { draftByAgent: { ...s.draftByAgent, [agentId]: next } };
    });
    discardFailedDraftOutboxItem(agentId, clearedNonce);
    useRosterStore.getState().refreshDraftPreviews();
  },

  updateDraftAttachment: (agentId, attId, patch) => {
    let clearedNonce: string | undefined;
    set((s) => {
      const prev = s.draftByAgent[agentId] ?? EMPTY_DRAFT;
      const attachment = prev.attachments.find((a) => a.id === attId);
      if (!attachment) return s;
      const patched = { ...attachment, ...patch };
      const unchanged = attachment.status === patched.status && attachment.name === patched.name &&
        attachment.committedPath === patched.committedPath;
      if (!unchanged) clearedNonce = prev.clientNonce;
      const next: AgentDraft = {
        ...prev,
        clientNonce: unchanged ? prev.clientNonce : undefined,
        attachments: prev.attachments.map((a) => (a.id === attId ? patched : a)),
        updatedAt: Date.now(),
      };
      useSessionStore.getState().cache?.writeDraft(agentId, next);
      return { draftByAgent: { ...s.draftByAgent, [agentId]: next } };
    });
    discardFailedDraftOutboxItem(agentId, clearedNonce);
  },

  removeDraftAttachment: (agentId, attId) => {
    let clearedNonce: string | undefined;
    set((s) => {
      const prev = s.draftByAgent[agentId] ?? EMPTY_DRAFT;
      clearedNonce = prev.clientNonce;
      const next: AgentDraft = {
        ...prev,
        clientNonce: undefined,
        attachments: prev.attachments.filter((a) => a.id !== attId),
        updatedAt: Date.now(),
      };
      useSessionStore.getState().cache?.writeDraft(agentId, next);
      return { draftByAgent: { ...s.draftByAgent, [agentId]: next } };
    });
    discardFailedDraftOutboxItem(agentId, clearedNonce);
    useRosterStore.getState().refreshDraftPreviews();
  },

  reorderDraftAttachments: (agentId, fromIndex, toIndex) => {
    let clearedNonce: string | undefined;
    set((s) => {
      const prev = s.draftByAgent[agentId] ?? EMPTY_DRAFT;
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= prev.attachments.length ||
        toIndex >= prev.attachments.length ||
        fromIndex === toIndex
      ) {
        return s;
      }
      clearedNonce = prev.clientNonce;
      const nextArr = [...prev.attachments];
      const [moved] = nextArr.splice(fromIndex, 1);
      if (moved) nextArr.splice(toIndex, 0, moved);
      const next: AgentDraft = { ...prev, clientNonce: undefined, attachments: nextArr, updatedAt: Date.now() };
      useSessionStore.getState().cache?.writeDraft(agentId, next);
      return { draftByAgent: { ...s.draftByAgent, [agentId]: next } };
    });
    discardFailedDraftOutboxItem(agentId, clearedNonce);
    useRosterStore.getState().refreshDraftPreviews();
  },

  flushDraftSave: (agentId) => {
    const draft = get().draftByAgent[agentId];
    if (draft) {
      useSessionStore.getState().cache?.writeDraft(agentId, draft);
      const trimmed = draft.text.trim();
      const preview = trimmed || (draft.attachments.length > 0 ? `[${draft.attachments.length}]` : null);
      const roster = useRosterStore.getState();
      if (typeof roster.setDraftPreview === 'function') {
        roster.setDraftPreview(agentId, preview);
      } else {
        roster.refreshDraftPreviews();
      }
    }
  },

  sendMessage: async (agentId) => {
    const draft = get().draftByAgent[agentId] ?? EMPTY_DRAFT;
    const trimmed = draft.text.trim();
    const readyAttachments = draft.attachments.filter((a) => a.status === 'ready' && a.committedPath);
    if (!trimmed && readyAttachments.length === 0) return false;
    if (draft.attachments.some((a) => a.status === 'uploading')) return false;

    const quoteExcerpt = draft.quote?.excerpt?.trim() ?? '';
    const quotePrefix = quoteExcerpt
      ? `> ${quoteExcerpt.replace(/\n/g, '\n> ')}\n\n`
      : '';
    const prompt = `${quotePrefix}${draft.text}`;
    const clientNonce = draft.clientNonce ?? generateNonce();
    const attachmentPaths = readyAttachments.map((a) => a.committedPath!);
    const attachmentNames = readyAttachments.map((a) => a.name);

    const outbox = useOutboxStore.getState();
    if (outbox.pendingKeys.has(promptKey(agentId, clientNonce))) return false;
    const retry = outbox.items.find((i) => i.agentId === agentId && i.clientNonce === clientNonce);
    if (retry) return outbox.retryItem(retry.id, true);

    const pendingDraft = { ...draft, clientNonce };
    set((s) => ({ draftByAgent: { ...s.draftByAgent, [agentId]: pendingDraft } }));
    get().flushDraftSave(agentId);
    return sendOptimistically({
      agentId, clientNonce, prompt, attachmentNames, attachmentPaths, replyTo: draft.quote?.entryId,
    });
  },

  cancelQueuedSend: (agentId, clientNonce) => {
    const curOpt = (get().optimisticByAgent[agentId] ?? []).find(
      (o) => o.clientNonce === clientNonce,
    );
    set((s) => {
      const nextOpt = (s.optimisticByAgent[agentId] ?? []).filter(
        (o) => o.clientNonce !== clientNonce,
      );
      const curDraft = s.draftByAgent[agentId] ?? EMPTY_DRAFT;
      const shouldRestore = Boolean(curOpt?.prompt && !curDraft.text.trim());
      return {
        optimisticByAgent: { ...s.optimisticByAgent, [agentId]: nextOpt },
        ...(shouldRestore && curOpt
          ? {
              draftByAgent: {
                ...s.draftByAgent,
                [agentId]: { ...curDraft, clientNonce: undefined, text: curOpt.prompt, updatedAt: Date.now() },
              },
            }
          : {}),
      };
    });
    const outbox = useOutboxStore.getState();
    const item = outbox.items.find((i) => i.agentId === agentId && i.clientNonce === clientNonce);
    if (item) outbox.discardItem(item.id);
  },

  interruptRun: async (agentId) => {
    await api.interruptAgentRun(agentId);
  },

  startFresh: async (agentId, opts) => {
    await api.startFreshConversation(agentId, opts);
    if (opts?.hardDelete) {
      deltaBuffer = deltaBuffer.filter((d) => d.agentId !== agentId);
      flushDeltaBuffer();
      cancelTailPersistSchedule(agentId);
      pendingTailPersistAgents.delete(agentId);
      transcriptEpochByAgent.set(agentId, (transcriptEpochByAgent.get(agentId) ?? 0) + 1);
      openChatSeqByAgent.set(agentId, (openChatSeqByAgent.get(agentId) ?? 0) + 1);
      openWindowInFlightByAgent.delete(agentId);
      openWindowStartRevByAgent.delete(agentId);
      lastPrefetchedAtByAgent.delete(agentId);
      entryRevByAgent.delete(agentId);
      removedRevByAgent.delete(agentId);
      set((s) => ({
        entriesByAgent: { ...s.entriesByAgent, [agentId]: [] },
        nextBeforeSeqByAgent: { ...s.nextBeforeSeqByAgent, [agentId]: null },
        loadingOlderByAgent: { ...s.loadingOlderByAgent, [agentId]: false },
        olderErrorByAgent: { ...s.olderErrorByAgent, [agentId]: null },
        optimisticByAgent: { ...s.optimisticByAgent, [agentId]: [] },
        unreadDividerEntryIdByAgent: { ...s.unreadDividerEntryIdByAgent, [agentId]: null },
      }));
      useSessionStore.getState().cache?.writeTranscriptTail(agentId, []);
    } else {
      await get().refreshTail(agentId);
    }
  },

  markAsUnreadFromEntry: (agentId, entryId) => {
    set((s) => ({
      unreadDividerEntryIdByAgent: {
        ...s.unreadDividerEntryIdByAgent,
        [agentId]: entryId,
      },
    }));
    useRosterStore.getState().setAgentManualUnread?.(agentId, true);
    const agent = useRosterStore.getState().agents.find((a) => a.id === agentId);
    if (agent) {
      useRosterStore.getState().upsertAgent({
        ...agent,
        hasUnread: true,
        unreadCount: Math.max(1, agent.unreadCount),
      });
    }
    void api.setAgentUnread(agentId, true).catch(() => undefined);
  },

  resolveApproval: async (agentId, entryId, approvalType, decision, requestId) => {
    const existingList = get().entriesByAgent[agentId] ?? [];
    const existingEntry = existingList.find((e) => e.id === entryId && e.kind === 'approval');
    const prevStatus = existingEntry && existingEntry.kind === 'approval' ? existingEntry.status : undefined;
    const resolvedRequestId =
      requestId?.trim() ||
      (existingEntry && existingEntry.kind === 'approval' && typeof existingEntry.requestId === 'string'
        ? existingEntry.requestId
        : undefined) ||
      entryId;
    // Optimistically update status
    const mappedStatus =
      decision === 'deny' ? 'denied' : decision === 'always' ? 'always-allowed' : 'approved';
    set((s) => ({
      entriesByAgent: {
        ...s.entriesByAgent,
        [agentId]: (s.entriesByAgent[agentId] ?? []).map((e) =>
          e.id === entryId && e.kind === 'approval' ? { ...e, status: mappedStatus } : e,
        ),
      },
    }));
    try {
      await api.resolveApproval({
        agentId,
        entryId,
        approvalType,
        decision,
        requestId: resolvedRequestId,
      });
    } catch (err) {
      if (prevStatus !== undefined) {
        set((s) => ({
          entriesByAgent: {
            ...s.entriesByAgent,
            [agentId]: (s.entriesByAgent[agentId] ?? []).map((e) =>
              e.id === entryId && e.kind === 'approval' ? { ...e, status: prevStatus } : e,
            ),
          },
        }));
      }
      throw err;
    }
  },

  respondToWidget: async (agentId, entryId, value) => {
    const resolvedValue = normaliseWidgetResponseValue(value);
    await runFormEntryAction(
      get,
      set,
      agentId,
      entryId,
      { resolved: true, status: 'submitted', value: resolvedValue },
      () => api.respondToWidget(agentId, entryId, resolvedValue),
      'Response was not accepted',
    );
  },

  dismissWidget: async (agentId, entryId) => {
    await runFormEntryAction(
      get,
      set,
      agentId,
      entryId,
      { resolved: true, status: 'dismissed' },
      () => api.dismissWidget(agentId, entryId),
      'Dismiss was not accepted',
    );
  },

  submitUserForm: async (agentId, entryId, values) => {
    await runFormEntryAction(
      get,
      set,
      agentId,
      entryId,
      { resolved: true, status: 'submitted', resolution: values },
      () => api.submitUserForm(agentId, entryId, values),
      'Form submission was not accepted',
    );
  },

  dismissUserForm: async (agentId, entryId) => {
    await runFormEntryAction(
      get,
      set,
      agentId,
      entryId,
      { resolved: true, status: 'dismissed' },
      () => api.dismissUserForm(agentId, entryId),
      'Dismiss was not accepted',
    );
  },

  submitSecret: async (agentId, entryId, value) => {
    set((s) => ({
      entriesByAgent: {
        ...s.entriesByAgent,
        [agentId]: (s.entriesByAgent[agentId] ?? []).map((e) =>
          e.id === entryId && e.kind === 'approval' ? { ...e, status: 'approved' } : e,
        ),
      },
    }));
    await api.submitSecret(agentId, entryId, value);
  },

  enterMultiSelect: (initialId) => {
    set({
      multiSelectMode: true,
      selectedEntryIds: initialId ? [initialId] : [],
    });
  },

  exitMultiSelect: () => set({ multiSelectMode: false, selectedEntryIds: [] }),

  toggleSelectEntry: (id) => {
    set((s) => {
      const exists = s.selectedEntryIds.includes(id);
      if (exists) {
        return { selectedEntryIds: s.selectedEntryIds.filter((x) => x !== id) };
      }
      if (s.selectedEntryIds.length >= 500) {
        useUiStore.getState().pushToast('最多选择 500 条 / Max 500 messages', 'warning');
        return s;
      }
      return { selectedEntryIds: [...s.selectedEntryIds, id] };
    });
  },

  selectAllDeletable: (agentId) => {
    const entries = get().entriesByAgent[agentId] ?? [];
    const deletableIds = entries
      .filter((e) => isEntryRenderable(e) && isEntryDeletable(e))
      .map((e) => e.id!)
      .slice(-500);
    set({ selectedEntryIds: deletableIds });
  },

  deleteSelected: async (agentId) => {
    const ids = get().selectedEntryIds;
    if (ids.length === 0) return;
    flushDeltaBuffer();
    bumpRemovedRev(agentId, ids);
    const prev = get().entriesByAgent[agentId] ?? [];
    const idSet = new Set(ids);

    // Optimistic removal
    set((s) => ({
      entriesByAgent: {
        ...s.entriesByAgent,
        [agentId]: (s.entriesByAgent[agentId] ?? []).filter((e) => !e.id || !idSet.has(e.id)),
      },
      multiSelectMode: false,
      selectedEntryIds: [],
    }));

    try {
      const res = await api.deleteMessages(agentId, ids);
      const deletedSet = new Set(Array.isArray(res?.deletedIds) ? res.deletedIds : []);
      const omittedIds = ids.filter((id) => !deletedSet.has(id));
      for (const id of omittedIds) bumpEntryRev(agentId, id);
      const omittedSet = new Set(omittedIds);
      let finalEntries: TolerantTranscriptEntry[] = [];
      set((s) => {
        const current = (s.entriesByAgent[agentId] ?? []).filter(
          (e) => !e.id || !deletedSet.has(e.id),
        );
        finalEntries = restoreMissingEntries(current, prev, omittedSet);
        return {
          entriesByAgent: { ...s.entriesByAgent, [agentId]: finalEntries },
        };
      });
      useSessionStore.getState().cache?.writeTranscriptTail(agentId, finalEntries);
    } catch (err) {
      // Rollback on error (UX_SPEC §4.7): restore only the deleted entries still missing
      // from the latest transcript, preserving messages that arrived while the request was in flight.
      for (const id of ids) bumpEntryRev(agentId, id);
      let rolledBack: TolerantTranscriptEntry[] = [];
      set((s) => {
        rolledBack = restoreMissingEntries(s.entriesByAgent[agentId] ?? [], prev, idSet);
        return {
          entriesByAgent: { ...s.entriesByAgent, [agentId]: rolledBack },
        };
      });
      useSessionStore.getState().cache?.writeTranscriptTail(agentId, rolledBack);
      useUiStore
        .getState()
        .pushToast(err instanceof Error ? err.message : 'Delete failed', 'danger');
    }
  },

  deleteSingleEntry: async (agentId, entryId) => {
    flushDeltaBuffer();
    bumpRemovedRev(agentId, [entryId]);
    const prev = get().entriesByAgent[agentId] ?? [];
    set((s) => ({
      entriesByAgent: {
        ...s.entriesByAgent,
        [agentId]: (s.entriesByAgent[agentId] ?? []).filter((e) => e.id !== entryId),
      },
    }));
    try {
      await api.deleteMessages(agentId, [entryId]);
      useSessionStore
        .getState()
        .cache?.writeTranscriptTail(agentId, get().entriesByAgent[agentId] ?? []);
    } catch (err) {
      bumpEntryRev(agentId, entryId);
      let rolledBack: TolerantTranscriptEntry[] = [];
      set((s) => {
        rolledBack = restoreMissingEntries(
          s.entriesByAgent[agentId] ?? [],
          prev,
          new Set([entryId]),
        );
        return {
          entriesByAgent: { ...s.entriesByAgent, [agentId]: rolledBack },
        };
      });
      useSessionStore.getState().cache?.writeTranscriptTail(agentId, rolledBack);
      useUiStore
        .getState()
        .pushToast(err instanceof Error ? err.message : 'Delete failed', 'danger');
    }
  },

  toggleReaction: async (agentId, entryId, emoji) => {
    const prev = get().entriesByAgent[agentId] ?? [];
    const target = prev.find((e) => e.id === entryId);
    if (!target) return;
    const uid = useSessionStore.getState().activeAccount?.user?.id ?? null;
    const apply = (list: TolerantTranscriptEntry[]) =>
      list.map((e) => (e.id === entryId ? applyReactionToggle(e, emoji, uid) : e));
    set((s) => ({
      entriesByAgent: { ...s.entriesByAgent, [agentId]: apply(s.entriesByAgent[agentId] ?? []) },
    }));
    bumpEntryRev(agentId, entryId);
    useSessionStore.getState().cache?.writeTranscriptTail(agentId, get().entriesByAgent[agentId] ?? []);
    try {
      const res = await api.reactToMessage(agentId, entryId, emoji);
      // Reconcile with the authoritative host state when it is returned.
      if (res && res.reactions && typeof res.reactions === 'object') {
        const authoritative = res.reactions;
        set((s) => ({
          entriesByAgent: {
            ...s.entriesByAgent,
            [agentId]: (s.entriesByAgent[agentId] ?? []).map((e) =>
              e.id === entryId
                ? ({ ...e, reactions: authoritative, myReactions: undefined } as TolerantTranscriptEntry)
                : e,
            ),
          },
        }));
        bumpEntryRev(agentId, entryId);
      }
    } catch (err) {
      // revert by toggling again (idempotent inverse), leaving other concurrent edits intact
      set((s) => ({
        entriesByAgent: { ...s.entriesByAgent, [agentId]: apply(s.entriesByAgent[agentId] ?? []) },
      }));
      bumpEntryRev(agentId, entryId);
      useUiStore
        .getState()
        .pushToast(err instanceof Error ? err.message : 'Reaction failed', 'danger');
    }
  },

  retryMessage: async (agentId, prompt) => {
    const text = prompt.trim();
    if (!text) return;
    await sendOptimistically({
      agentId, clientNonce: generateNonce(), prompt: text, attachmentNames: [], attachmentPaths: [],
    });
  },

  editMessage: async (agentId, entryId, content, rerun = true) => {
    const trimmed = content.trim();
    if (!trimmed) return;
    try {
      const res = await api.editMessage(agentId, entryId, trimmed, rerun);
      flushDeltaBuffer();
      const branchedIds = Array.isArray(res.branchedIds) ? res.branchedIds : [];
      if (branchedIds.length > 0) {
        bumpRemovedRev(agentId, branchedIds);
      }
      bumpEntryRev(agentId, entryId);
      const branchedSet = new Set(branchedIds);
      set((s) => {
        const cur = s.entriesByAgent[agentId] ?? [];
        const updated = cur
          .filter((e) => !e.id || !branchedSet.has(e.id))
          .map((e) =>
            e.id === entryId
              ? normaliseTranscriptEntry({
                  ...e,
                  ...res.entry,
                  content: trimmed,
                } as TolerantTranscriptEntry)
              : e,
          );
        useSessionStore.getState().cache?.writeTranscriptTail(agentId, updated);
        return {
          entriesByAgent: { ...s.entriesByAgent, [agentId]: updated },
        };
      });
    } catch (err) {
      useUiStore
        .getState()
        .pushToast(err instanceof Error ? err.message : 'Edit failed', 'danger');
      throw err;
    }
  },

  regenerateMessage: async (agentId, entryId) => {
    try {
      const res = await api.regenerateMessage(agentId, entryId);
      flushDeltaBuffer();
      const branchedIds = Array.isArray(res.branchedIds) ? res.branchedIds : [];
      if (branchedIds.length > 0) {
        bumpRemovedRev(agentId, branchedIds);
        const branchedSet = new Set(branchedIds);
        set((s) => {
          const cur = s.entriesByAgent[agentId] ?? [];
          const next = cur.filter((e) => !e.id || !branchedSet.has(e.id));
          useSessionStore.getState().cache?.writeTranscriptTail(agentId, next);
          return {
            entriesByAgent: { ...s.entriesByAgent, [agentId]: next },
          };
        });
      }
    } catch (err) {
      useUiStore
        .getState()
        .pushToast(err instanceof Error ? err.message : 'Regenerate failed', 'danger');
      throw err;
    }
  },

  branchConversation: async (agentId, toEntryId, name) => {
    try {
      const res = await api.branchConversation(agentId, toEntryId, name);
      if (res?.agent) {
        useRosterStore.getState().upsertAgent(res.agent);
        if (Array.isArray(res.transcript)) {
          const norm = normaliseTranscript(res.transcript as TolerantTranscriptEntry[]);
          set((s) =>
            commitEntriesState(
              s,
              {
                entriesByAgent: { ...s.entriesByAgent, [res.agent.id]: norm },
              },
              [res.agent.id],
            ),
          );
        }
        useRosterStore.getState().selectAgent(res.agent.id);
        useUiStore
          .getState()
          .pushToast(`已创建分支：${res.agent.name} / Branched: ${res.agent.name}`, 'success');
        return res.agent;
      }
      return null;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast(err instanceof Error ? err.message : 'Branch failed', 'danger');
      return null;
    }
  },

  upsertOptimisticVoiceReceipt: (agentId, receipt) => {
    set((s) => {
      const cur = s.entriesByAgent[agentId] ?? [];
      const hasServerReceipt = cur.some((e) => {
        const k = e.kind as string;
        if (k !== 'voice-call' && k !== 'voice-call-receipt') return false;
        const cid = extractVoiceCallId(e);
        return cid === receipt.callId && !e.id?.startsWith('opt-vcall-');
      });
      if (hasServerReceipt) return s;

      const entry = normaliseTranscriptEntry({
        id: `opt-vcall-${receipt.callId}`,
        kind: 'voice-call',
        callId: receipt.callId,
        startedAtMs: receipt.startedAtMs,
        endedAtMs: receipt.endedAtMs,
        durationMs: receipt.durationMs,
        turns: receipt.turns,
        summary: receipt.summary,
        ...(receipt.ending ? { ending: receipt.ending } : {}),
        status: 'completed',
        timestampMs: receipt.endedAtMs,
      } as unknown as TolerantTranscriptEntry);

      const next = mergeTranscriptEntries(cur, [entry], 'upsert');
      useSessionStore.getState().cache?.writeTranscriptTail(agentId, next);
      return commitEntriesState(
        s,
        {
          entriesByAgent: { ...s.entriesByAgent, [agentId]: next },
        },
        [agentId],
      );
    });
  },
}));

registerBeforeSelectAgentHook((agentId, agentHint) => {
  useChatStore.getState().primeFromCache(agentId, agentHint);
});
