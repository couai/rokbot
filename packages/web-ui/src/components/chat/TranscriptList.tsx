import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { AlertTriangle, ArrowDown, ArrowUp, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import type {
  ApprovalTranscriptEntry,
  TolerantTranscriptEntry,
  ToolCallTranscriptEntry,
  ToolResultTranscriptEntry,
} from '@rokbot/protocol';
import { bi, formatChatDividerTime, type Lang } from '@/lib/i18n';
import {
  canMergeConsecutiveImageEntries,
  extractMediaEntryAttachmentsWithCaptions,
} from '@/lib/image-gallery-grouping';
import { isEntryRenderable, useChatStore, type OptimisticMessage } from '@/stores/chat-store';
import { promptKey, useOutboxStore } from '@/stores/outbox-store';
import type { OutboxItem } from '@/storage/local-cache';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore, type LightboxImageItem, type RightPanelTab } from '@/stores/ui-store';
import { api } from '@/transport';
import { BotActivityRow, hasVisibleStreamingMessage, inferActiveTranscriptRun } from './BotActivityRow';
import { audioPlaybackCoordinator } from './AudioWaveformBubble';
import {
  ApprovalStackCard,
  TranscriptEntryCard,
  extractToolScreenshotUrl,
  extractVoiceMemoPlaylistItems,
  type RenderRowItem,
} from './TranscriptEntryCard';

const FIVE_MIN_MS = 5 * 60 * 1000;
const FIFTEEN_MIN_MS = 15 * 60 * 1000;
const BASE_FIRST_INDEX = 100_000;
const VIRTUOSO_OVERSCAN_DESKTOP = { top: 1200, bottom: 1000 };
const VIRTUOSO_OVERSCAN_MOBILE = { top: 500, bottom: 600 };
const VIRTUOSO_OVERSCAN_COMPACT = { top: 600, bottom: 800 };
const VIRTUOSO_OVERSCAN_INACTIVE = { top: 0, bottom: 0 };

function isSameLocalDay(tsA: number, tsB: number): boolean {
  if (Math.abs(tsA - tsB) < 60_000) return true;
  const a = new Date(tsA);
  const b = new Date(tsB);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
const EMPTY_ENTRIES: TolerantTranscriptEntry[] = [];
const EMPTY_OPTIMISTIC: OptimisticMessage[] = [];

export type VirtuosoRowItem =
  | RenderRowItem
  | { kind: 'approval-stack'; id: string; timestampMs: number; approvals: ApprovalTranscriptEntry[] }
  | { kind: 'queued-divider'; id: string; timestampMs: number }
  | { kind: 'optimistic'; id: string; timestampMs: number; message: OptimisticMessage }
  | { kind: 'outbox'; id: string; timestampMs: number; item: OutboxItem }
  | { kind: 'activity'; id: string; timestampMs: number };

interface TranscriptVirtuosoContext {
  loadingOlder: boolean;
  olderError: string | null;
  hasMoreBefore: boolean;
  lang: Lang;
  onRetryLoadOlder?: () => void;
  suggestionsVisible: boolean;
  compact?: boolean;
}

type ActivityRowBridgeProps = Omit<React.ComponentProps<typeof BotActivityRow>, ''>;
export const ActivityRowContext = React.createContext<ActivityRowBridgeProps | null>(null);
const ActivityRowBridge: React.FC = () => {
  const props = React.useContext(ActivityRowContext);
  if (!props) return null;
  return <BotActivityRow {...props} />;
};

const TranscriptVirtuosoHeader: React.FC<{ context?: TranscriptVirtuosoContext }> = ({
  context,
}) => (
  <div className={context?.compact ? 'pt-2' : 'pt-[64px]'}>
    {context?.loadingOlder && (
      <div className="py-3 flex justify-center">
        <Loader2 className="w-4 h-4 animate-spin text-[var(--rok-text-muted)]" />
      </div>
    )}
    {!context?.loadingOlder && context?.olderError && context?.hasMoreBefore && (
      <div className="py-2 flex justify-center">
        <button
          type="button"
          data-testid="chat-load-older-retry"
          onClick={() => context.onRetryLoadOlder?.()}
          className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] font-medium bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          <span>{bi('加载更早记录失败 · 点击重试', 'Failed to load older · Tap to retry', context.lang)}</span>
        </button>
      </div>
    )}
  </div>
);

const TranscriptVirtuosoFooter: React.FC<{ context?: TranscriptVirtuosoContext }> = ({
  context,
}) => (
  <div data-testid="transcript-bottom-clearance" className={context?.compact ? 'h-3' : 'h-[52px]'} />
);

const VIRTUOSO_COMPONENTS = {
  Header: TranscriptVirtuosoHeader,
  Footer: TranscriptVirtuosoFooter,
};

export function computeVirtuosoItemKey(index: number, item: VirtuosoRowItem): string {
  if (item.kind === 'optimistic') {
    return `nonce:${item.message.clientNonce}`;
  }
  if (item.kind === 'entry') {
    const entry = item.entry as {
      id?: string;
      kind?: string;
      role?: string;
      seq?: number;
      clientNonce?: string;
    };
    const nonce = entry.clientNonce;
    if (entry.kind === 'message' && entry.role === 'user' && nonce) {
      return `nonce:${nonce}`;
    }
    if (typeof entry.id === 'string' && entry.id.length > 0) {
      return `${entry.kind ?? 'entry'}:${entry.id}`;
    }
    return `${entry.kind ?? 'entry'}:${nonce ?? entry.seq ?? index}:${index}`;
  }
  return item.id;
}

export function findJumpTargetInTranscript(
  renderItems: ReadonlyArray<VirtuosoRowItem>,
  entries: ReadonlyArray<TolerantTranscriptEntry>,
  targetId: string,
): { index: number; highlightId: string } | null {
  if (!targetId) return null;

  for (let i = 0; i < renderItems.length; i += 1) {
    const r = renderItems[i]!;
    if (r.kind === 'entry' && (r.entry.id === targetId || Boolean(r.mergedEntries?.some((m) => m.id === targetId)))) {
      return { index: i, highlightId: r.entry.id ?? targetId };
    }
    if (r.kind === 'tool-media' && r.id === targetId) {
      return { index: i, highlightId: targetId };
    }
    if (r.kind === 'agent-comm-group' && (r.id === targetId || r.entries.some((e) => e.id === targetId))) {
      return { index: i, highlightId: targetId };
    }
    if (r.kind === 'approval-stack' && r.approvals.some((a) => a.id === targetId)) {
      return { index: i, highlightId: targetId };
    }
  }

  const rawIdx = entries.findIndex((e) => e.id === targetId);
  if (rawIdx < 0) return null;

  const rawEntry = entries[rawIdx] as {
    kind?: string;
    toolCallId?: string;
    callId?: string;
  };
  if (rawEntry.kind === 'tool-result') {
    const tcKey = rawEntry.toolCallId ?? rawEntry.callId;
    if (tcKey) {
      const mediaIdx = renderItems.findIndex(
        (r) =>
          (r.kind === 'tool-media' && r.id === tcKey) ||
          (r.kind === 'entry' && r.entry.id === tcKey),
      );
      if (mediaIdx >= 0) {
        const matched = renderItems[mediaIdx]!;
        const hid = matched.kind === 'entry' ? (matched.entry.id ?? tcKey) : matched.id;
        return { index: mediaIdx, highlightId: hid };
      }
    }
  }

  const entryIdToRender = new Map<string, { index: number; highlightId: string }>();
  for (let i = 0; i < renderItems.length; i += 1) {
    const r = renderItems[i]!;
    if (r.kind === 'entry' && r.entry.id) {
      entryIdToRender.set(r.entry.id, { index: i, highlightId: r.entry.id });
    } else if (r.kind === 'tool-media') {
      entryIdToRender.set(r.id, { index: i, highlightId: r.id });
    } else if (r.kind === 'agent-comm-group') {
      entryIdToRender.set(r.id, { index: i, highlightId: r.id });
      for (const sub of r.entries) {
        if (sub.id) entryIdToRender.set(sub.id, { index: i, highlightId: sub.id });
      }
    } else if (r.kind === 'approval-stack') {
      for (const app of r.approvals) {
        if (app.id) entryIdToRender.set(app.id, { index: i, highlightId: app.id });
      }
    }
  }

  for (let offset = 1; offset < entries.length; offset += 1) {
    const forward = entries[rawIdx + offset];
    if (forward?.id && entryIdToRender.has(forward.id)) {
      return entryIdToRender.get(forward.id)!;
    }
    const backward = entries[rawIdx - offset];
    if (backward?.id && entryIdToRender.has(backward.id)) {
      return entryIdToRender.get(backward.id)!;
    }
  }

  return null;
}

function recordRowIdsToDivider(
  row: VirtuosoRowItem,
  dividerId: string,
  map: Map<string, string>,
): void {
  if (row.kind === 'entry') {
    if (row.entry.id) map.set(row.entry.id, dividerId);
    if (row.mergedEntries) {
      for (const m of row.mergedEntries) {
        if (m.id) map.set(m.id, dividerId);
      }
    }
    return;
  }
  if (row.kind === 'tool-media') {
    map.set(row.id, dividerId);
    return;
  }
  if (row.kind === 'agent-comm-group') {
    map.set(row.id, dividerId);
    for (const sub of row.entries) {
      if (sub.id) map.set(sub.id, dividerId);
    }
    return;
  }
  if (row.kind === 'approval-stack') {
    map.set(row.id, dividerId);
    for (const app of row.approvals) {
      if (app.id) map.set(app.id, dividerId);
    }
  }
}

function resolveTopicDividerIdForTarget(
  targetId: string,
  entries: ReadonlyArray<TolerantTranscriptEntry>,
  entryDividerMap: ReadonlyMap<string, string>,
): string | null {
  if (!targetId || entryDividerMap.size === 0) return null;
  const direct = entryDividerMap.get(targetId);
  if (direct) return direct;

  const rawIdx = entries.findIndex((e) => e.id === targetId);
  if (rawIdx < 0) return null;

  const rawEntry = entries[rawIdx]!;
  if (rawEntry.kind === 'topic-divider') return null;

  if (rawEntry.kind === 'tool-result') {
    const tr = rawEntry as { toolCallId?: string; callId?: string };
    const tcKey = tr.toolCallId ?? tr.callId;
    if (tcKey) {
      const byTc = entryDividerMap.get(tcKey);
      if (byTc) return byTc;
    }
  }

  if (
    rawEntry.kind === 'tool-result' ||
    rawEntry.kind === 'tool-call' ||
    rawEntry.kind === 'reasoning' ||
    !isEntryRenderable(rawEntry)
  ) {
    for (let i = rawIdx + 1; i < entries.length; i += 1) {
      const candidate = entries[i]!;
      if (candidate.kind === 'topic-divider') break;
      if (candidate.id && entryDividerMap.has(candidate.id)) {
        return entryDividerMap.get(candidate.id)!;
      }
    }
    for (let i = rawIdx - 1; i >= 0; i -= 1) {
      const candidate = entries[i]!;
      if (candidate.kind === 'topic-divider') break;
      if (candidate.id && entryDividerMap.has(candidate.id)) {
        return entryDividerMap.get(candidate.id)!;
      }
    }
  }

  return null;
}

/**
 * Inserts a `"queued"` divider row immediately before the first queued optimistic message.
 */
export function withQueuedDivider(rows: VirtuosoRowItem[]): VirtuosoRowItem[] {
  const firstQueuedIdx = rows.findIndex(
    (r) => r.kind === 'optimistic' && Boolean(r.message.queued),
  );
  if (firstQueuedIdx < 0) return rows;
  const firstQueued = rows[firstQueuedIdx]!;
  return [
    ...rows.slice(0, firstQueuedIdx),
    {
      kind: 'queued-divider',
      id: '__queued_divider__',
      timestampMs: getRowTimestampMs(firstQueued),
    },
    ...rows.slice(firstQueuedIdx),
  ];
}

export function computeNextPrependedCount(
  prev: { firstId: string | null; count: number; prependedCount: number; rowIds?: ReadonlySet<string> },
  currentRows: ReadonlyArray<{ id: string }>,
): { firstId: string | null; count: number; prependedCount: number; rowIds: ReadonlySet<string> } {
  if (currentRows.length === 0) {
    return { firstId: null, count: 0, prependedCount: 0, rowIds: new Set() };
  }
  const curRowIds = new Set(currentRows.map((r) => r.id));
  const curFirstId = currentRows[0]!.id;
  if (!prev.firstId || prev.count === 0) {
    return { firstId: curFirstId, count: currentRows.length, prependedCount: 0, rowIds: curRowIds };
  }
  if (curFirstId === prev.firstId) {
    return {
      firstId: curFirstId,
      count: currentRows.length,
      prependedCount: prev.prependedCount,
      rowIds: curRowIds,
    };
  }
  const shiftedIdx = currentRows.findIndex((r) => r.id === prev.firstId);
  if (shiftedIdx > 0) {
    return {
      firstId: curFirstId,
      count: currentRows.length,
      prependedCount: prev.prependedCount + shiftedIdx,
      rowIds: curRowIds,
    };
  }
  // Keep prependedCount monotonic when surviving rows still overlap (e.g. topic collapse or
  // leading filter/reconcile shrink) so firstItemIndex never increases and remounts Virtuoso.
  if (prev.rowIds && currentRows.some((r) => prev.rowIds!.has(r.id))) {
    return {
      firstId: curFirstId,
      count: currentRows.length,
      prependedCount: prev.prependedCount,
      rowIds: curRowIds,
    };
  }
  return { firstId: curFirstId, count: currentRows.length, prependedCount: 0, rowIds: curRowIds };
}

function getRowTimestampMs(item: VirtuosoRowItem): number {
  if (item.kind === 'entry') return item.entry.timestampMs ?? 0;
  return item.timestampMs;
}

function getRowId(item: VirtuosoRowItem): string {
  if (item.kind === 'entry') return item.entry.id ?? '';
  return item.id;
}

const NON_GROUPABLE_KINDS = new Set([
  'approval',
  'form',
  'handoff',
  'subagent',
  'reasoning',
  'context-compaction',
  'topic-divider',
  'turn-ended',
  'voice-call',
  'voice-call-receipt',
  'render-card',
]);

function getBubbleGroupKey(item: VirtuosoRowItem | undefined): { side: 'user' | 'assistant'; key: string } | null {
  if (!item) return null;
  if (item.kind === 'optimistic' || item.kind === 'outbox') {
    return { side: 'user', key: 'user' };
  }
  if (item.kind !== 'entry') return null;
  const e = item.entry;
  if (NON_GROUPABLE_KINDS.has(e.kind)) return null;

  const raw = e as {
    role?: string;
    fromAgent?: unknown;
    toAgent?: unknown;
    author?: { id?: string; name?: string };
    authorId?: string;
    senderId?: string;
    senderName?: string;
    authorName?: string;
  };

  if (raw.fromAgent || raw.toAgent) return null;

  if (e.kind === 'user-attachment' || (e.kind === 'message' && raw.role === 'user')) {
    return { side: 'user', key: 'user' };
  }

  if (e.kind === 'message' || e.kind === 'send-message' || e.kind === 'agent-message') {
    const speaker =
      raw.author?.id ||
      raw.authorId ||
      raw.senderId ||
      raw.author?.name ||
      raw.senderName ||
      raw.authorName ||
      'assistant';
    return { side: 'assistant', key: speaker };
  }
  return null;
}

function isActiveStreamingTailEntry(entry: TolerantTranscriptEntry | null | undefined): boolean {
  if (!entry) return false;
  if (entry.kind !== 'message' && entry.kind !== 'send-message' && entry.kind !== 'agent-message') {
    return false;
  }
  const rec = entry as {
    role?: string;
    isStreaming?: boolean;
    streaming?: boolean;
    fromAgent?: unknown;
    toAgent?: unknown;
  };
  if (rec.role === 'user') return false;
  if (rec.isStreaming !== true && rec.streaming !== true) return false;
  if (rec.fromAgent || rec.toAgent) return false;
  return true;
}

function stackPendingApprovals(rows: ReadonlyArray<RenderRowItem>): VirtuosoRowItem[] {
  const list: VirtuosoRowItem[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind === 'entry' && row.entry.kind === 'approval') {
      const apr = row.entry as ApprovalTranscriptEntry;
      const isPending =
        apr.status === 'pending' &&
        (!apr.expiresAtMs || Date.now() < apr.expiresAtMs);
      if (isPending) {
        const stack: ApprovalTranscriptEntry[] = [apr];
        let j = i + 1;
        while (j < rows.length) {
          const nextRow = rows[j]!;
          if (nextRow.kind !== 'entry' || nextRow.entry.kind !== 'approval') break;
          const nextApr = nextRow.entry as ApprovalTranscriptEntry;
          const nextPending =
            nextApr.status === 'pending' &&
            (!nextApr.expiresAtMs || Date.now() < nextApr.expiresAtMs);
          if (!nextPending) break;
          if (apr.approvalGroupId && nextApr.approvalGroupId && apr.approvalGroupId !== nextApr.approvalGroupId) {
            break;
          }
          stack.push(nextApr);
          j += 1;
        }
        if (stack.length >= 2) {
          list.push({
            kind: 'approval-stack',
            id: `approval-stack-${apr.id}`,
            timestampMs: apr.timestampMs ?? Date.now(),
            approvals: stack,
          });
          i = j - 1;
          continue;
        }
      }
    }
    list.push(row);
  }
  return list;
}

function buildTranscriptRowsFromEntries(
  entries: ReadonlyArray<TolerantTranscriptEntry>,
  agentId: string,
  streamingRepliesEnabled: boolean,
  entryRowWrapperCache: WeakMap<TolerantTranscriptEntry, RenderRowItem>,
): {
  transcriptRows: RenderRowItem[];
  allImages: LightboxImageItem[];
  toolSteps: Array<{ call: ToolCallTranscriptEntry; result?: ToolResultTranscriptEntry }>;
} {
  const rawVisible = entries.filter((e) => {
    if (!isEntryRenderable(e)) return false;
    if (!streamingRepliesEnabled) {
      const rec = e as { role?: string; isStreaming?: boolean; streaming?: boolean };
      if (
        rec.role !== 'user' &&
        (e.kind === 'message' || e.kind === 'send-message' || e.kind === 'agent-message') &&
        (rec.isStreaming === true || rec.streaming === true)
      ) {
        return false;
      }
    }
    return true;
  });

  // Suppress already-persisted phantom "[Voice note]: ..." text echo rows that directly follow
  // an assistant voice-memo bubble with the matching transcript (without mutating DB rows).
  const voiceEchoPrefixRe =
    /^\[(?:voice\s*note|voice\s*memo|语音|语音条|语音消息)\]\s*[:：]\s*/i;
  const stripProsody = (s: string): string =>
    s
      .replace(/\[[\u4e00-\u9fff]{1,8}\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const unwrapVoiceEcho = (s: string): string => {
    let out = s.replace(/\s+/g, ' ').trim();
    let prev = '';
    while (out && out !== prev) {
      prev = out;
      out = out.replace(voiceEchoPrefixRe, '').trim();
    }
    if (out.length >= 2) {
      const pairs: ReadonlyArray<[string, string]> = [
        ['"', '"'],
        ["'", "'"],
        ['\u201c', '\u201d'],
        ['\u300c', '\u300d'],
      ];
      for (const [open, close] of pairs) {
        if (out.startsWith(open) && out.endsWith(close)) {
          out = out.slice(open.length, out.length - close.length).trim();
          break;
        }
      }
    }
    return out.replace(/\s+/g, ' ').trim();
  };
  const visible: TolerantTranscriptEntry[] = [];
  let lastVoiceTranscript: string | null = null;
  for (const e of rawVisible) {
    if (e.kind === 'message') {
      const role = (e as { role?: string }).role;
      if (role === 'user') {
        lastVoiceTranscript = null;
      }
      visible.push(e);
      continue;
    }
    if (e.kind === 'send-message') {
      const sm = e as {
        streaming?: boolean;
        voice_memo?: boolean;
        voiceMemo?: boolean;
        message?: {
          type?: string;
          voice_memo?: boolean;
          voiceMemo?: boolean;
          content?: unknown;
          text?: unknown;
          attachments?: Array<{ kind?: string; transcript?: string }>;
        };
      };
      const atts = Array.isArray(sm.message?.attachments) ? sm.message!.attachments : [];
      const isVoice =
        Boolean(sm.voice_memo || sm.voiceMemo || sm.message?.voice_memo || sm.message?.voiceMemo) ||
        sm.message?.type === 'voice';
      if (isVoice) {
        const transcript = atts
          .map((a) => (typeof a?.transcript === 'string' ? a.transcript.replace(/\s+/g, ' ').trim() : ''))
          .find((t) => t.length > 0);
        lastVoiceTranscript = transcript || null;
        visible.push(e);
        continue;
      }
      if (!sm.streaming && atts.length === 0 && lastVoiceTranscript) {
        const rawText =
          typeof sm.message?.content === 'string'
            ? sm.message.content
            : typeof sm.message?.text === 'string'
              ? sm.message.text
              : '';
        const trimmed = rawText.trim();
        if (voiceEchoPrefixRe.test(trimmed)) {
          const unwrapped = unwrapVoiceEcho(trimmed);
          const prevUnwrapped = unwrapVoiceEcho(lastVoiceTranscript);
          const matches =
            !unwrapped ||
            unwrapped === lastVoiceTranscript ||
            unwrapped === prevUnwrapped ||
            (stripProsody(unwrapped).length > 0 &&
              stripProsody(unwrapped) === stripProsody(prevUnwrapped));
          if (matches) {
            continue;
          }
        }
        if (trimmed) {
          lastVoiceTranscript = null;
        }
      }
    }
    visible.push(e);
  }
  const resultMap = new Map<string, ToolResultTranscriptEntry>();
  for (const e of visible) {
    if (e.kind === 'tool-result') {
      const tr = e as ToolResultTranscriptEntry;
      const key = tr.toolCallId ?? tr.callId;
      if (key) resultMap.set(key, tr);
    }
  }

  const items: RenderRowItem[] = [];
  const images: LightboxImageItem[] = [];
  const steps: Array<{ call: ToolCallTranscriptEntry; result?: ToolResultTranscriptEntry }> = [];
  let pendingCommRun: TolerantTranscriptEntry[] = [];

  const flushCommRun = () => {
    if (pendingCommRun.length === 0) return;
    const first = pendingCommRun[0]!;
    items.push({
      kind: 'agent-comm-group',
      id: `comm-${first.id ?? first.seq ?? items.length}`,
      timestampMs: first.timestampMs ?? Date.now(),
      entries: pendingCommRun,
    });
    pendingCommRun = [];
  };

  for (const e of visible) {
    if (e.kind === 'tool-result') continue;
    // Keep inline chat clean like mobile: active reasoning drives living BotActivityRow instead of a standalone "已思考" card.
    if (e.kind === 'reasoning') continue;

    if (e.kind === 'tool-call') {
      flushCommRun();
      const tc = e as ToolCallTranscriptEntry;
      const callKey = tc.toolCallId ?? tc.callId ?? tc.id;
      const paired = callKey ? resultMap.get(callKey) : undefined;
      steps.push({ call: tc, result: paired });
      const shotUrl = extractToolScreenshotUrl(paired);
      if (shotUrl) {
        const shotName = `${tc.name ?? tc.toolName ?? 'screenshot'}.png`;
        items.push({
          kind: 'tool-media',
          id: tc.id,
          timestampMs: tc.timestampMs ?? Date.now(),
          imageUrl: shotUrl,
          name: shotName,
        });
        images.push({
          id: `tool-${tc.id}`,
          name: shotName,
          src: shotUrl,
          agentId,
        });
      }
      continue;
    }

    const rawComm = e as { fromAgent?: unknown; toAgent?: unknown };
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
    if (rawComm.toAgent && !rawComm.fromAgent && toKind && toKind !== 'agent' && toKind !== 'cloud-agent') {
      continue;
    }
    if ((rawComm.fromAgent && (fromKind === 'agent' || fromKind === 'cloud-agent')) || (rawComm.toAgent && (toKind === 'agent' || toKind === 'cloud-agent'))) {
      pendingCommRun.push(e);
      continue;
    }

    flushCommRun();

    for (const [attIdx, att] of extractMediaEntryAttachmentsWithCaptions(e).entries()) {
      if (att.kind === 'image') {
        images.push({
          id: `${e.id ?? 'img'}-${attIdx}-${att.name}`,
          name: att.name,
          path: att.path,
          src: att.url ? api.transport.assetUrl(att.url) : '',
          agentId,
          ...(att.caption ? { caption: att.caption } : {}),
        });
      }
    }

    const prevRow = items.length > 0 ? items[items.length - 1] : undefined;
    if (prevRow && prevRow.kind === 'entry') {
      const prevGroup = prevRow.mergedEntries ?? [prevRow.entry];
      const prevLast = prevGroup[prevGroup.length - 1]!;
      if (canMergeConsecutiveImageEntries(prevRow.entry, prevLast, e)) {
        items[items.length - 1] = {
          kind: 'entry',
          entry: prevRow.entry,
          mergedEntries: [...prevGroup, e],
        };
        continue;
      }
    }

    let wrapped = entryRowWrapperCache.get(e);
    if (!wrapped || wrapped.kind !== 'entry' || wrapped.entry !== e || wrapped.mergedEntries) {
      wrapped = { kind: 'entry', entry: e };
      entryRowWrapperCache.set(e, wrapped);
    }
    items.push(wrapped);
  }

  flushCommRun();
  return { transcriptRows: items, allImages: images, toolSteps: steps };
}

interface TranscriptListProps {
  agentId: string;
  agentName?: string;
  agentPreviewText?: string;
  avatarStyle?: string;
  avatarShape?: string;
  avatarColor?: string;
  avatarUrl?: string | null;
  avatarDataUrl?: string | null;
  avatarVersion?: string | number | null;
  isRunning?: boolean;
  isComposingMessage?: boolean;
  needsUser?: boolean;
  activeProgress?: unknown;
  isGroup: boolean;
  isActive?: boolean;
  compact?: boolean;
  isMobileViewport?: boolean;
  highlightQuery?: string;
  onOpenToolDrawer: (call: ToolCallTranscriptEntry, result?: ToolResultTranscriptEntry) => void;
  onOpenDetailTab?: (tab: RightPanelTab) => void;
  onToolStepsChange?: (steps: Array<{ call: ToolCallTranscriptEntry; result?: ToolResultTranscriptEntry }>) => void;
  onQuickAction?: (text: string) => void;
}

const TranscriptListInner: React.FC<TranscriptListProps> = ({
  agentId,
  agentName = 'RokBot',
  agentPreviewText,
  avatarStyle,
  avatarShape,
  avatarColor,
  avatarUrl,
  avatarDataUrl,
  avatarVersion,
  isRunning = false,
  isComposingMessage = false,
  needsUser = false,
  activeProgress,
  isGroup,
  isActive = true,
  compact = false,
  isMobileViewport = false,
  highlightQuery = '',
  onOpenToolDrawer,
  onOpenDetailTab,
  onToolStepsChange,
  onQuickAction,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const hostSettings = useSessionStore((s) => s.hostSettings);
  const hasEntriesBucket = useChatStore((s) =>
    Object.prototype.hasOwnProperty.call(s.entriesByAgent, agentId),
  );
  const hasNextBeforeKey = useChatStore((s) =>
    Object.prototype.hasOwnProperty.call(s.nextBeforeSeqByAgent, agentId),
  );
  const entries = useChatStore((s) => s.entriesByAgent[agentId] ?? EMPTY_ENTRIES);
  const nextBeforeSeq = useChatStore((s) => s.nextBeforeSeqByAgent[agentId] ?? null);
  const loadingInitial = useChatStore((s) => s.loadingInitialByAgent[agentId] ?? false);
  const openingWindow = useChatStore((s) => s.openingWindowByAgent[agentId] ?? false);
  const loadingOlder = useChatStore((s) => s.loadingOlderByAgent[agentId] ?? false);
  const olderError = useChatStore((s) => s.olderErrorByAgent[agentId] ?? null);
  const unreadDividerEntryId = useChatStore((s) => s.unreadDividerEntryIdByAgent[agentId] ?? null);
  const optimistic = useChatStore((s) => s.optimisticByAgent[agentId] ?? EMPTY_OPTIMISTIC);
  const userSentSeq = useChatStore((s) => s.userSentSeqByAgent[agentId] ?? 0);
  const loadOlder = useChatStore((s) => s.loadOlder);
  const cancelQueuedSend = useChatStore((s) => s.cancelQueuedSend);

  const outboxItems = useOutboxStore((s) => s.items);
  const pendingRetries = useOutboxStore((s) => s.items.length ? s.pendingKeys : undefined);
  const retryOutbox = useOutboxStore((s) => s.retryItem);
  const discardOutbox = useOutboxStore((s) => s.discardItem);
  const pendingJumpEntryId = useUiStore((s) => s.pendingJumpEntryId);
  const pendingJumpSeq = useUiStore((s) => s.pendingJumpSeq);
  const setPendingJumpEntryId = useUiStore((s) => s.setPendingJumpEntryId);
  const composerSuggestionsVisible = useUiStore((s) => s.composerSuggestionsVisible);

  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const listRootRef = useRef<HTMLDivElement>(null);
  const [scrollerEl, setScrollerEl] = useState<HTMLElement | null>(null);
  const scrollerElRef = useRef<HTMLElement | null>(null);
  const lastScrollTopRef = useRef(0);
  const lastKnownDistFromBottomRef = useRef(0);
  const lastScrollerClientHeightRef = useRef(0);
  const lastUserUpIntentAtRef = useRef(0);
  const lastUserWheelAtRef = useRef(0);
  const suppressResizePinUntilRef = useRef(0);
  const forcePinUntilRef = useRef(0);
  const jumpProtectUntilRef = useRef(0);
  const jumpSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerDownOnScrollbarRef = useRef(false);
  const pointerDownInScrollerRef = useRef(false);
  const lastTouchEndAtRef = useRef(0);
  const lastTouchActivityAtRef = useRef(0);
  const entryRowWrapperCacheRef = useRef<WeakMap<TolerantTranscriptEntry, RenderRowItem>>(new WeakMap());
  const prevToolStepsSigRef = useRef<string | null>(null);
  const prevPrependedCountRef = useRef<{ agentId: string; count: number }>({ agentId, count: 0 });
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const pinSettleRafRef = useRef(0);
  const observedListElRef = useRef<HTMLElement | null>(null);
  const initialSettledAgentRef = useRef<string | null>(null);
  const renderItemsLengthRef = useRef(0);
  const prevRenderLengthRef = useRef(0);
  const prevTailRowIdRef = useRef<string | null>(null);
  const prevTailContentSigRef = useRef<string | null>(null);
  const lastHandledSentNonceRef = useRef<string | null>(null);
  const latestOptimisticNonceRef = useRef<string | null>(null);
  latestOptimisticNonceRef.current = optimistic[optimistic.length - 1]?.clientNonce ?? null;

  const handlePeekSwipeChange = useCallback((peekPx: number) => {
    const root = listRootRef.current;
    if (!root) return;
    if (peekPx > 0) {
      root.style.setProperty('--rok-peek-x', `-${peekPx}px`);
      root.style.setProperty('--rok-peek-opacity', String(Math.min(1, peekPx / 36)));
    } else {
      root.style.setProperty('--rok-peek-x', '0px');
      root.style.setProperty('--rok-peek-opacity', '0');
    }
  }, []);

  const [scrollMode, setScrollMode] = useState<'pinned-bottom' | 'free'>('pinned-bottom');
  const [scrolledFarFromBottom, setScrolledFarFromBottom] = useState(false);
  const visibleRangeRef = useRef<{ startIndex: number; endIndex: number } | null>(null);
  const [showJumpToUnread, setShowJumpToUnread] = useState(false);
  const renderItemsRef = useRef<VirtuosoRowItem[]>([]);
  const allImagesRef = useRef<LightboxImageItem[]>([]);
  const scrollModeRef = useRef<'pinned-bottom' | 'free'>('pinned-bottom');
  const updateScrollMode = useCallback((next: 'pinned-bottom' | 'free') => {
    scrollModeRef.current = next;
    setScrollMode(next);
    if (next === 'pinned-bottom') {
      setScrolledFarFromBottom(false);
    }
  }, []);

  const [unviewedArrivalIds, setUnviewedArrivalIds] = useState<string[]>([]);
  const [highlightedEntryId, setHighlightedEntryId] = useState<string | null>(null);
  const [expandedTopicDividerIds, setExpandedTopicDividerIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    setExpandedTopicDividerIds(new Set());
  }, [agentId]);
  const toggleTopicExpand = useCallback((dividerId: string) => {
    setExpandedTopicDividerIds((prev) => {
      const next = new Set(prev);
      if (next.has(dividerId)) next.delete(dividerId);
      else next.add(dividerId);
      return next;
    });
  }, []);
  const expandTopicDivider = useCallback((dividerId: string) => {
    setExpandedTopicDividerIds((prev) => {
      if (prev.has(dividerId)) return prev;
      const next = new Set(prev);
      next.add(dividerId);
      return next;
    });
  }, []);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jumpLoadAttemptsRef = useRef<{ targetId: string | null; count: number }>({
    targetId: null,
    count: 0,
  });

  const timeZone = hostSettings.userTimeZoneOverride ? hostSettings.userTimeZone : undefined;
  const uiStreamingReplies = useUiStore((s) => s.streamingReplies);
  const streamingRepliesEnabled =
    hostSettings.streamingReplies !== undefined
      ? Boolean(hostSettings.streamingReplies)
      : uiStreamingReplies;
  const agentOutbox = useMemo(
    () => outboxItems.filter((i) => i.agentId === agentId),
    [outboxItems, agentId],
  );

  // Split historical completed entries from the active streaming tail entry so token deltas
  // only recompute the tail row rather than re-processing the full conversation history.
  const prevHistoricalEntriesRef = useRef<{
    agentId: string;
    entries: TolerantTranscriptEntry[];
  }>({ agentId, entries: EMPTY_ENTRIES });

  const lastRawEntry = entries.length > 0 ? entries[entries.length - 1]! : null;
  const isStreamingTail = isActiveStreamingTailEntry(lastRawEntry);
  const historicalPrefixLen = isStreamingTail ? entries.length - 1 : entries.length;
  const historicalEntries = useMemo(() => {
    const prev = prevHistoricalEntriesRef.current;
    if (prev.agentId === agentId && prev.entries.length === historicalPrefixLen) {
      let same = true;
      for (let i = historicalPrefixLen - 1; i >= 0; i -= 1) {
        if (prev.entries[i] !== entries[i]) {
          same = false;
          break;
        }
      }
      if (same) return prev.entries;
    }
    const next =
      historicalPrefixLen === entries.length ? entries : entries.slice(0, historicalPrefixLen);
    prevHistoricalEntriesRef.current = { agentId, entries: next };
    return next;
  }, [agentId, entries, historicalPrefixLen]);

  const streamingTailEntry = isStreamingTail ? lastRawEntry : null;
  const streamingTailRef = useRef(streamingTailEntry);
  streamingTailRef.current = streamingTailEntry;

  const {
    transcriptRows: historicalRows,
    allImages: historicalImages,
    toolSteps,
  } = useMemo(
    () =>
      buildTranscriptRowsFromEntries(
        historicalEntries,
        agentId,
        streamingRepliesEnabled,
        entryRowWrapperCacheRef.current,
      ),
    [agentId, historicalEntries, streamingRepliesEnabled],
  );

  const tailRenderable = Boolean(
    streamingTailEntry && streamingRepliesEnabled && isEntryRenderable(streamingTailEntry),
  );

  const streamingTailRow = useMemo<RenderRowItem | null>(() => {
    if (!tailRenderable || !streamingTailEntry) return null;
    let wrapped = entryRowWrapperCacheRef.current.get(streamingTailEntry);
    if (!wrapped || wrapped.kind !== 'entry' || wrapped.entry !== streamingTailEntry || wrapped.mergedEntries) {
      wrapped = { kind: 'entry', entry: streamingTailEntry };
      entryRowWrapperCacheRef.current.set(streamingTailEntry, wrapped);
    }
    return wrapped;
  }, [tailRenderable, streamingTailEntry]);

  const transcriptRows = useMemo(() => {
    if (!streamingTailRow || !streamingTailEntry) return historicalRows;
    const prevRow = historicalRows.length > 0 ? historicalRows[historicalRows.length - 1] : undefined;
    if (prevRow && prevRow.kind === 'entry') {
      const prevGroup = prevRow.mergedEntries ?? [prevRow.entry];
      const prevLast = prevGroup[prevGroup.length - 1]!;
      if (canMergeConsecutiveImageEntries(prevRow.entry, prevLast, streamingTailEntry)) {
        const copy = historicalRows.slice();
        copy[copy.length - 1] = {
          kind: 'entry',
          entry: prevRow.entry,
          mergedEntries: [...prevGroup, streamingTailEntry],
        };
        return copy;
      }
    }
    return [...historicalRows, streamingTailRow];
  }, [historicalRows, streamingTailRow, streamingTailEntry]);

  const allImages = useMemo(() => {
    if (!tailRenderable || !streamingTailEntry) return historicalImages;
    const tailAtts = extractMediaEntryAttachmentsWithCaptions(streamingTailEntry);
    if (tailAtts.length === 0) return historicalImages;
    const extra: LightboxImageItem[] = [];
    for (const [attIdx, att] of tailAtts.entries()) {
      if (att.kind === 'image') {
        extra.push({
          id: `${streamingTailEntry.id ?? 'img'}-${attIdx}-${att.name}`,
          name: att.name,
          path: att.path,
          src: att.url ? api.transport.assetUrl(att.url) : '',
          agentId,
          ...(att.caption ? { caption: att.caption } : {}),
        });
      }
    }
    return extra.length === 0 ? historicalImages : [...historicalImages, ...extra];
  }, [agentId, historicalImages, tailRenderable, streamingTailEntry]);

  const historicalVoiceMemoPlaylist = useMemo(
    () => extractVoiceMemoPlaylistItems(agentId, historicalRows),
    [agentId, historicalRows],
  );

  const voiceMemoPlaylist = useMemo(() => {
    if (!streamingTailRow) return historicalVoiceMemoPlaylist;
    const tailItems = extractVoiceMemoPlaylistItems(agentId, [streamingTailRow]);
    if (tailItems.length === 0) return historicalVoiceMemoPlaylist;
    return [...historicalVoiceMemoPlaylist, ...tailItems];
  }, [agentId, historicalVoiceMemoPlaylist, streamingTailRow]);

  const consumerTokenRef = useRef<symbol | null>(null);
  if (!consumerTokenRef.current) {
    consumerTokenRef.current = Symbol('TranscriptList');
  }
  const registeredConsumerRef = useRef<{ agentId: string; isActive: boolean } | null>(null);
  if (
    !registeredConsumerRef.current ||
    registeredConsumerRef.current.agentId !== agentId ||
    registeredConsumerRef.current.isActive !== isActive
  ) {
    if (registeredConsumerRef.current && registeredConsumerRef.current.agentId !== agentId) {
      audioPlaybackCoordinator.unregisterAgentConsumer(
        registeredConsumerRef.current.agentId,
        consumerTokenRef.current,
      );
    }
    audioPlaybackCoordinator.setAgentActive(agentId, isActive, consumerTokenRef.current);
    registeredConsumerRef.current = { agentId, isActive };
  }

  useEffect(() => {
    if (!isActive) return;
    audioPlaybackCoordinator.updatePlaylist(agentId, voiceMemoPlaylist);
  }, [agentId, isActive, voiceMemoPlaylist]);

  useLayoutEffect(() => {
    audioPlaybackCoordinator.setAgentActive(agentId, isActive, consumerTokenRef.current!);
    registeredConsumerRef.current = { agentId, isActive };
    if (!isActive) {
      audioPlaybackCoordinator.stopAgent(agentId);
    }
  }, [agentId, isActive]);

  useLayoutEffect(() => {
    const token = consumerTokenRef.current!;
    return () => {
      registeredConsumerRef.current = null;
      audioPlaybackCoordinator.unregisterAgentConsumer(agentId, token);
      audioPlaybackCoordinator.stopAgent(agentId);
      audioPlaybackCoordinator.clearPlaylist(agentId);
    };
  }, [agentId]);

  useEffect(() => {
    if (!isActive || !onToolStepsChange) return;
    const sig = toolSteps
      .map((s) => `${s.call.id ?? ''}:${s.result?.id ?? ''}:${s.result?.isError ? 1 : 0}`)
      .join('|');
    if (prevToolStepsSigRef.current === sig) return;
    prevToolStepsSigRef.current = sig;
    onToolStepsChange(toolSteps);
  }, [isActive, onToolStepsChange, toolSteps]);

  const {
    visibleHistoricalRows,
    topicSegmentCounts,
    collapsedEntryDividerMap,
    topicEntryDividerMap,
  } = useMemo(() => {
    const counts = new Map<string, number>();
    const collapsedMap = new Map<string, string>();
    const topicMap = new Map<string, string>();
    const out: RenderRowItem[] = [];
    let pendingSegment: RenderRowItem[] = [];
    const jumpTarget = pendingJumpEntryId || highlightedEntryId;
    const jumpMatchIds = new Set<string>();
    if (jumpTarget) {
      jumpMatchIds.add(jumpTarget);
      const rawJump = historicalEntries.find((e) => e.id === jumpTarget) as
        | { kind?: string; toolCallId?: string; callId?: string }
        | undefined;
      if (rawJump?.kind === 'tool-result') {
        const tcKey = rawJump.toolCallId ?? rawJump.callId;
        if (tcKey) jumpMatchIds.add(tcKey);
      }
    }
    const rowMatchesJump = (r: VirtuosoRowItem): boolean => {
      if (jumpMatchIds.size === 0) return false;
      if (r.kind === 'entry') {
        if (r.entry.id && jumpMatchIds.has(r.entry.id)) return true;
        return Boolean(r.mergedEntries?.some((m) => Boolean(m.id && jumpMatchIds.has(m.id))));
      }
      if (r.kind === 'agent-comm-group') {
        return (
          jumpMatchIds.has(r.id) ||
          r.entries.some((m) => Boolean(m.id && jumpMatchIds.has(m.id)))
        );
      }
      if (r.kind === 'approval-stack') {
        return (
          jumpMatchIds.has(r.id) ||
          r.approvals.some((a) => Boolean(a.id && jumpMatchIds.has(a.id)))
        );
      }
      return jumpMatchIds.has(r.id);
    };

    for (const row of historicalRows) {
      if (row.kind === 'entry' && row.entry.kind === 'topic-divider') {
        const dividerId = row.entry.id ?? `topic-seq-${row.entry.seq ?? out.length}`;
        counts.set(dividerId, pendingSegment.length);
        const isPersistedExpanded = expandedTopicDividerIds.has(dividerId);
        const autoExpand = !isPersistedExpanded && pendingSegment.some(rowMatchesJump);
        if (isPersistedExpanded || autoExpand) {
          out.push(...pendingSegment);
        }
        if (!isPersistedExpanded) {
          for (const segRow of pendingSegment) {
            recordRowIdsToDivider(segRow, dividerId, topicMap);
            if (!autoExpand) {
              recordRowIdsToDivider(segRow, dividerId, collapsedMap);
            }
          }
        }
        out.push(row);
        pendingSegment = [];
      } else {
        pendingSegment.push(row);
      }
    }
    out.push(...pendingSegment);
    return {
      visibleHistoricalRows: out,
      topicSegmentCounts: counts,
      collapsedEntryDividerMap: collapsedMap,
      topicEntryDividerMap: topicMap,
    };
  }, [
    historicalRows,
    historicalEntries,
    expandedTopicDividerIds,
    pendingJumpEntryId,
    highlightedEntryId,
  ]);
  const collapsedEntryDividerMapRef = useRef(collapsedEntryDividerMap);
  collapsedEntryDividerMapRef.current = collapsedEntryDividerMap;
  const topicEntryDividerMapRef = useRef(topicEntryDividerMap);
  topicEntryDividerMapRef.current = topicEntryDividerMap;

  // Track prependedCount separately so firstItemIndex ONLY decrements on prepend (loadOlder)
  const prependTrackerRef = useRef<{
    agentId: string;
    rowsRef: RenderRowItem[] | null;
    firstId: string | null;
    count: number;
    prependedCount: number;
    rowIds?: ReadonlySet<string>;
  }>({
    agentId,
    rowsRef: null,
    firstId: null,
    count: 0,
    prependedCount: 0,
  });

  const prependedCount = useMemo(() => {
    const tracker = prependTrackerRef.current;
    if (tracker.agentId !== agentId) {
      tracker.agentId = agentId;
      tracker.rowsRef = null;
      tracker.firstId = null;
      tracker.count = 0;
      tracker.prependedCount = 0;
      tracker.rowIds = undefined;
    }
    if (tracker.rowsRef === visibleHistoricalRows) {
      return tracker.prependedCount;
    }
    const keyed = visibleHistoricalRows.map((r) => ({
      id: r.kind === 'entry' ? (r.entry.id ?? `${r.entry.kind}-${r.entry.seq ?? 0}`) : r.id,
    }));
    const next = computeNextPrependedCount(
      {
        firstId: tracker.firstId,
        count: tracker.count,
        prependedCount: tracker.prependedCount,
        rowIds: tracker.rowIds,
      },
      keyed,
    );
    tracker.rowsRef = visibleHistoricalRows;
    tracker.firstId = next.firstId;
    tracker.count = next.count;
    tracker.prependedCount = next.prependedCount;
    tracker.rowIds = next.rowIds;
    return next.prependedCount;
  }, [agentId, visibleHistoricalRows]);

  const firstItemIndex = Math.max(0, BASE_FIRST_INDEX - prependedCount);
  const virtuosoEpochRef = useRef<{ agentId: string; prevFirstIdx: number; epoch: number }>({
    agentId,
    prevFirstIdx: firstItemIndex,
    epoch: 0,
  });
  let firstItemIndexIncreased = false;
  if (virtuosoEpochRef.current.agentId !== agentId) {
    virtuosoEpochRef.current = { agentId, prevFirstIdx: firstItemIndex, epoch: 0 };
  } else if (firstItemIndex > virtuosoEpochRef.current.prevFirstIdx) {
    virtuosoEpochRef.current.epoch += 1;
    virtuosoEpochRef.current.prevFirstIdx = firstItemIndex;
    firstItemIndexIncreased = true;
  } else {
    virtuosoEpochRef.current.prevFirstIdx = firstItemIndex;
  }
  const virtuosoEpoch = virtuosoEpochRef.current.epoch;

  const hasFailedSend =
    agentOutbox.some((item) => !pendingRetries?.has(promptKey(agentId, item.clientNonce))) ||
    optimistic.some((o) => o.status === 'failed');
  const hasAdmittedSend = optimistic.some((o) => o.status === 'admitted' && !o.queued);
  const historicalHasStreaming = useMemo(
    () => streamingRepliesEnabled && hasVisibleStreamingMessage(historicalEntries),
    [historicalEntries, streamingRepliesEnabled],
  );
  const hasStreamingEntry = useMemo(() => {
    if (!streamingRepliesEnabled) return false;
    if (streamingTailEntry && hasVisibleStreamingMessage([streamingTailEntry])) return true;
    return historicalHasStreaming;
  }, [historicalHasStreaming, streamingRepliesEnabled, streamingTailEntry]);
  const inferredRunning = useMemo(
    () => inferActiveTranscriptRun(historicalEntries),
    [historicalEntries],
  );
  const lastEntry = entries[entries.length - 1];
  const hasTurnError =
    !isRunning && !inferredRunning && lastEntry?.kind === 'turn-ended' && (lastEntry as { status?: string }).status === 'error';

  const apBgObj =
    activeProgress && typeof activeProgress === 'object'
      ? (activeProgress as { runningWorkers?: unknown; runningJobs?: unknown; workersPreview?: unknown })
      : null;
  const hasActiveBackgroundWork =
    (typeof apBgObj?.runningWorkers === 'number' && Number.isFinite(apBgObj.runningWorkers) && apBgObj.runningWorkers > 0) ||
    (typeof apBgObj?.runningJobs === 'number' && Number.isFinite(apBgObj.runningJobs) && apBgObj.runningJobs > 0) ||
    (Array.isArray(apBgObj?.workersPreview) && apBgObj.workersPreview.length > 0);
  const effectiveIsRunning = isRunning || hasAdmittedSend || inferredRunning;
  const includeActivityRow =
    !hasFailedSend &&
    !hasStreamingEntry &&
    (effectiveIsRunning || isComposingMessage || needsUser || hasTurnError || hasActiveBackgroundWork);

  const wasActivityVisibleRef = useRef(includeActivityRow);
  const showActivityRow = includeActivityRow;

  const historicalStackedRows = useMemo(
    () => stackPendingApprovals(visibleHistoricalRows),
    [visibleHistoricalRows],
  );

  const tailMergedIntoHistorical =
    Boolean(streamingTailRow) && transcriptRows.length === historicalRows.length;

  // Combine stacked visible historical rows + active streaming tail row + optimistic (with queued divider) + outbox + activity row
  const renderItems: VirtuosoRowItem[] = useMemo(() => {
    const list: VirtuosoRowItem[] =
      tailMergedIntoHistorical && historicalStackedRows.length > 0 && transcriptRows.length > 0
        ? [...historicalStackedRows.slice(0, -1), transcriptRows[transcriptRows.length - 1]!]
        : [...historicalStackedRows];
    if (streamingTailRow && !tailMergedIntoHistorical) {
      list.push(streamingTailRow);
    }

    for (const opt of optimistic) {
      list.push({
        kind: 'optimistic',
        id: `opt-${opt.clientNonce}`,
        timestampMs: opt.timestampMs,
        message: opt,
      });
    }
    const withQueued = withQueuedDivider(list);
    for (const item of agentOutbox) {
      withQueued.push({
        kind: 'outbox',
        id: `outbox-${item.id}`,
        timestampMs: item.createdAt ?? Date.now(),
        item,
      });
    }
    if (showActivityRow) {
      withQueued.push({
        kind: 'activity',
        id: '__bot_activity__',
        timestampMs: Date.now(),
      });
    }
    return withQueued;
  }, [
    tailMergedIntoHistorical,
    historicalStackedRows,
    streamingTailRow,
    transcriptRows,
    optimistic,
    agentOutbox,
    showActivityRow,
  ]);

  renderItemsLengthRef.current = renderItems.length;
  renderItemsRef.current = renderItems;
  allImagesRef.current = allImages;

  const historicalRowKeyCache = useMemo(() => {
    const seen = new Map<string, number>();
    const keys = historicalStackedRows.map((item, i) => {
      const base = computeVirtuosoItemKey(i, item);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      return count === 0 ? base : `${base}::dup-${i}`;
    });
    return { keys, seen };
  }, [historicalStackedRows]);

  const rowKeys = useMemo(() => {
    if (
      !tailMergedIntoHistorical &&
      renderItems.length >= historicalStackedRows.length &&
      historicalStackedRows.length > 0
    ) {
      const extraSeen = new Map<string, number>();
      const out = historicalRowKeyCache.keys.slice();
      for (let i = historicalStackedRows.length; i < renderItems.length; i += 1) {
        const base = computeVirtuosoItemKey(i, renderItems[i]!);
        const count =
          (historicalRowKeyCache.seen.get(base) ?? 0) + (extraSeen.get(base) ?? 0);
        extraSeen.set(base, (extraSeen.get(base) ?? 0) + 1);
        out.push(count === 0 ? base : `${base}::dup-${i}`);
      }
      return out;
    }
    const seen = new Map<string, number>();
    return renderItems.map((item, i) => {
      const base = computeVirtuosoItemKey(i, item);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      return count === 0 ? base : `${base}::dup-${i}`;
    });
  }, [historicalRowKeyCache, historicalStackedRows.length, renderItems, tailMergedIntoHistorical]);

  const rowKeysRef = useRef<string[]>(rowKeys);
  rowKeysRef.current = rowKeys;
  const firstItemIndexRef = useRef(firstItemIndex);
  firstItemIndexRef.current = firstItemIndex;
  const nextBeforeSeqRef = useRef(nextBeforeSeq);
  nextBeforeSeqRef.current = nextBeforeSeq;
  const loadingOlderRef = useRef(loadingOlder);
  loadingOlderRef.current = loadingOlder;
  const olderErrorRef = useRef(olderError);
  olderErrorRef.current = olderError;

  const handleComputeItemKey = useCallback(
    (virtIdx: number, item: VirtuosoRowItem) =>
      rowKeysRef.current[virtIdx - firstItemIndexRef.current] ??
      computeVirtuosoItemKey(virtIdx, item),
    [],
  );

  const handleRangeChanged = useCallback(
    (range: { startIndex: number; endIndex: number }) => {
      const startIndex = range.startIndex - firstItemIndexRef.current;
      const endIndex = range.endIndex - firstItemIndexRef.current;
      visibleRangeRef.current = { startIndex, endIndex };
      const divIdx = unreadDividerIdxRef.current;
      const divId = unreadDividerEntryIdRef.current;
      const nextShow = Boolean(divId && divIdx >= 0 && divIdx < startIndex);
      setShowJumpToUnread((prev) => (prev === nextShow ? prev : nextShow));
    },
    [],
  );

  const handleAtBottomStateChange = useCallback(
    (bottom: boolean) => {
      if (bottom) {
        if (
          Date.now() > jumpProtectUntilRef.current &&
          Date.now() - lastUserUpIntentAtRef.current > 200
        ) {
          updateScrollMode('pinned-bottom');
          setUnviewedArrivalIds([]);
        }
      } else if (scrollModeRef.current === 'pinned-bottom') {
        const recentUserUp =
          Date.now() - lastUserUpIntentAtRef.current < 450 ||
          pointerDownOnScrollbarRef.current;
        const el = scrollerElRef.current;
        const dist = el ? Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight) : 0;
        if (recentUserUp && dist > 64) {
          updateScrollMode('free');
        }
      }
    },
    [updateScrollMode],
  );

  const handleStartReached = useCallback(() => {
    if (nextBeforeSeqRef.current !== null && !loadingOlderRef.current && !olderErrorRef.current) {
      void loadOlder(agentId);
    }
  }, [agentId, loadOlder]);

  const initialTopMostRef = useRef<{
    agentId: string;
    value: { index: number; align: 'end' | 'center' };
  } | null>(null);
  if (
    renderItems.length > 0 &&
    (firstItemIndexIncreased || !initialTopMostRef.current || initialTopMostRef.current.agentId !== agentId)
  ) {
    const initialJumpTarget =
      isActive && pendingJumpEntryId
        ? findJumpTargetInTranscript(renderItems, entries, pendingJumpEntryId)
        : null;
    initialTopMostRef.current = {
      agentId,
      value: initialJumpTarget
        ? { index: initialJumpTarget.index, align: 'center' }
        : { index: Math.max(0, renderItems.length - 1), align: 'end' },
    };
  }

  const historicalEntryById = useMemo(() => {
    const map = new Map<string, TolerantTranscriptEntry>();
    for (const e of historicalEntries) {
      if (e.id) map.set(e.id, e);
    }
    return map;
  }, [historicalEntries]);
  const entryByIdRef = useRef(historicalEntryById);
  entryByIdRef.current = historicalEntryById;

  const historicalUnreadDividerIdx = useMemo(() => {
    if (!unreadDividerEntryId) return -1;
    return historicalStackedRows.findIndex(
      (item) => item.kind === 'entry' && item.entry.id === unreadDividerEntryId,
    );
  }, [historicalStackedRows, unreadDividerEntryId]);

  const unreadDividerIdx = useMemo(() => {
    if (!unreadDividerEntryId) return -1;
    if (historicalUnreadDividerIdx >= 0) return historicalUnreadDividerIdx;
    for (let i = Math.max(0, historicalStackedRows.length); i < renderItems.length; i += 1) {
      const item = renderItems[i]!;
      if (item.kind === 'entry' && item.entry.id === unreadDividerEntryId) {
        return i;
      }
    }
    return -1;
  }, [historicalStackedRows.length, historicalUnreadDividerIdx, renderItems, unreadDividerEntryId]);

  const unreadDividerIdxRef = useRef(unreadDividerIdx);
  unreadDividerIdxRef.current = unreadDividerIdx;
  const unreadDividerEntryIdRef = useRef(unreadDividerEntryId);
  unreadDividerEntryIdRef.current = unreadDividerEntryId;

  useEffect(() => {
    const range = visibleRangeRef.current;
    const next = Boolean(
      unreadDividerEntryId &&
        unreadDividerIdx >= 0 &&
        range !== null &&
        unreadDividerIdx < range.startIndex,
    );
    setShowJumpToUnread((prev) => (prev === next ? prev : next));
  }, [unreadDividerEntryId, unreadDividerIdx]);

  // Synchronous first-frame entrance animation tracking so arriving messages animate immediately without a 1-frame static pop
  const initializedAnimAgentRef = useRef<string | null>(null);
  const seenRowIdsRef = useRef<Set<string>>(new Set());
  const animatedNoncesRef = useRef<Set<string>>(new Set());
  const enteringAnimMapRef = useRef<Map<string, 'new' | 'user' | 'after-collapse'>>(new Map());
  const prevComposerSuggestionsRef = useRef(composerSuggestionsVisible);

  if (initializedAnimAgentRef.current !== agentId) {
    if (hasEntriesBucket && !loadingInitial) {
      seenRowIdsRef.current.clear();
      enteringAnimMapRef.current.clear();
      animatedNoncesRef.current.clear();
      for (const r of transcriptRows) {
        const rid = r.kind === 'entry' ? (r.entry.id ?? '') : r.id;
        if (rid) seenRowIdsRef.current.add(rid);
      }
      prevPrependedCountRef.current = { agentId, count: prependedCount };
      initializedAnimAgentRef.current = agentId;
    }
  } else {
    const prevPrep =
      prevPrependedCountRef.current.agentId === agentId ? prevPrependedCountRef.current.count : 0;
    const newlyPrepended = Math.max(0, prependedCount - prevPrep);
    prevPrependedCountRef.current = { agentId, count: prependedCount };
    for (let i = 0; i < transcriptRows.length; i += 1) {
      const r = transcriptRows[i]!;
      const rid = r.kind === 'entry' ? (r.entry.id ?? '') : r.id;
      if (!rid || seenRowIdsRef.current.has(rid)) continue;
      seenRowIdsRef.current.add(rid);
      if (i < newlyPrepended) {
        continue;
      }
      const rawNonce =
        r.kind === 'entry' ? (r.entry as { clientNonce?: string }).clientNonce : undefined;
      if (rawNonce && animatedNoncesRef.current.has(rawNonce)) {
        continue;
      }
      const isUserMsg =
        r.kind === 'entry' &&
        (r.entry.kind === 'user-attachment' ||
          (r.entry.kind === 'message' && (r.entry as { role?: string }).role === 'user'));
      const animKind: 'new' | 'user' | 'after-collapse' = isUserMsg
        ? 'user'
        : wasActivityVisibleRef.current && !includeActivityRow
          ? 'after-collapse'
          : 'new';
      enteringAnimMapRef.current.set(rid, animKind);
    }
  }

  // Clear finished entrance tags after animation settles so scrolling virtualized rows never replays animations
  useEffect(() => {
    if (enteringAnimMapRef.current.size === 0) return;
    const keys = Array.from(enteringAnimMapRef.current.keys());
    const timer = setTimeout(() => {
      for (const k of keys) {
        enteringAnimMapRef.current.delete(k);
      }
    }, 450);
    return () => clearTimeout(timer);
  }, [transcriptRows, renderItems.length]);

  // Reset scroll state, entrance tracking & peek CSS vars when switching chats or blurring window
  useEffect(() => {
    initializedAnimAgentRef.current = null;
    seenRowIdsRef.current.clear();
    enteringAnimMapRef.current.clear();
    animatedNoncesRef.current.clear();
    lastUserUpIntentAtRef.current = 0;
    lastKnownDistFromBottomRef.current = 0;
    initialSettledAgentRef.current = null;
    const hasPendingJump = Boolean(useUiStore.getState().pendingJumpEntryId);
    if (pinSettleRafRef.current) {
      cancelAnimationFrame(pinSettleRafRef.current);
      pinSettleRafRef.current = 0;
    }
    if (jumpSettleTimerRef.current) {
      clearTimeout(jumpSettleTimerRef.current);
      jumpSettleTimerRef.current = null;
    }
    handlePeekSwipeChange(0);
    if (hasPendingJump) {
      forcePinUntilRef.current = 0;
      jumpProtectUntilRef.current = Date.now() + 2000;
      updateScrollMode('free');
    } else {
      forcePinUntilRef.current = Date.now() + 700;
      updateScrollMode('pinned-bottom');
    }
    visibleRangeRef.current = null;
    setShowJumpToUnread(false);
    setUnviewedArrivalIds([]);
  }, [agentId, updateScrollMode, handlePeekSwipeChange]);

  useEffect(() => {
    const onWindowBlur = () => handlePeekSwipeChange(0);
    window.addEventListener('blur', onWindowBlur);
    return () => window.removeEventListener('blur', onWindowBlur);
  }, [handlePeekSwipeChange]);

  // Track unviewed tail arrivals when scrolled up (`free`)
  const prevTailRef = useRef<{ agentId: string; lastId: string | null; count: number; settled: boolean }>({
    agentId,
    lastId: null,
    count: 0,
    settled: false,
  });

  const historicalTranscriptIds = useMemo(
    () =>
      historicalRows
        .map((r) => (r.kind === 'entry' ? r.entry.id ?? '' : r.id))
        .filter(Boolean),
    [historicalRows],
  );
  const tailTranscriptId = streamingTailRow
    ? (streamingTailRow.kind === 'entry' ? streamingTailRow.entry.id ?? '' : streamingTailRow.id)
    : '';
  const transcriptIds = useMemo(() => {
    if (!tailTranscriptId || tailMergedIntoHistorical) return historicalTranscriptIds;
    return [...historicalTranscriptIds, tailTranscriptId];
  }, [historicalTranscriptIds, tailMergedIntoHistorical, tailTranscriptId]);

  useEffect(() => {
    const prev = prevTailRef.current;
    const ids = transcriptIds;

    if (prev.agentId !== agentId) {
      prevTailRef.current = {
        agentId,
        lastId: ids[ids.length - 1] ?? null,
        count: ids.length,
        settled: !loadingInitial,
      };
      wasActivityVisibleRef.current = showActivityRow;
      return;
    }

    if (!prev.settled) {
      prevTailRef.current = {
        agentId,
        lastId: ids[ids.length - 1] ?? null,
        count: ids.length,
        settled: !loadingInitial,
      };
      wasActivityVisibleRef.current = showActivityRow;
      return;
    }

    let newlyArrived: string[] = [];
    if (ids.length > prev.count) {
      if (prev.lastId) {
        const prevTailIdx = ids.lastIndexOf(prev.lastId);
        if (prevTailIdx >= 0 && prevTailIdx < ids.length - 1) {
          newlyArrived = ids.slice(prevTailIdx + 1);
        }
      } else if (prev.count === 0) {
        newlyArrived = ids;
      }
    }

    if (scrollModeRef.current === 'pinned-bottom') {
      setUnviewedArrivalIds([]);
    } else if (newlyArrived.length > 0) {
      setUnviewedArrivalIds((cur) => {
        const seen = new Set(cur);
        const merged = [...cur];
        for (const id of newlyArrived) {
          if (!seen.has(id)) {
            seen.add(id);
            merged.push(id);
          }
        }
        return merged;
      });
    }
    prevTailRef.current = {
      agentId,
      lastId: ids[ids.length - 1] ?? null,
      count: ids.length,
      settled: true,
    };
    wasActivityVisibleRef.current = showActivityRow;
  }, [agentId, transcriptIds, loadingInitial, showActivityRow]);

  const scrollToBottom = useCallback((behavior: 'auto' | 'smooth' = 'auto') => {
    const count = renderItemsLengthRef.current;
    if (count > 0) {
      virtuosoRef.current?.scrollToIndex({
        index: count - 1,
        align: 'end',
        behavior,
      });
    }
  }, []);

  const hasActiveTextSelection = useCallback((container: HTMLElement | null): boolean => {
    if (!container || typeof window === 'undefined' || typeof window.getSelection !== 'function') {
      return false;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) return false;
    const anchor = sel.anchorNode;
    const focus = sel.focusNode;
    return Boolean((anchor && container.contains(anchor)) || (focus && container.contains(focus)));
  }, []);

  const cancelBottomSettle = useCallback(() => {
    if (pinSettleRafRef.current) {
      cancelAnimationFrame(pinSettleRafRef.current);
      pinSettleRafRef.current = 0;
    }
  }, []);

  const cancelJumpSettle = useCallback(() => {
    if (jumpSettleTimerRef.current) {
      clearTimeout(jumpSettleTimerRef.current);
      jumpSettleTimerRef.current = null;
    }
  }, []);

  const applyMonotonicBottomPin = useCallback(
    (el: HTMLElement, force = false): boolean => {
      const now = Date.now();
      if (!force) {
        if (
          now < suppressResizePinUntilRef.current ||
          now < jumpProtectUntilRef.current ||
          (now - lastUserWheelAtRef.current < 180 && now > forcePinUntilRef.current) ||
          now - lastUserUpIntentAtRef.current < 450 ||
          pointerDownOnScrollbarRef.current ||
          pointerDownInScrollerRef.current ||
          hasActiveTextSelection(el)
        ) {
          return false;
        }
      } else if (now - lastUserUpIntentAtRef.current < 250 || pointerDownOnScrollbarRef.current) {
        return false;
      }
      const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (targetTop - el.scrollTop > 1) {
        el.scrollTop = targetTop;
        lastScrollTopRef.current = el.scrollTop;
        lastKnownDistFromBottomRef.current = 0;
        return true;
      }
      lastKnownDistFromBottomRef.current = Math.max(0, targetTop - el.scrollTop);
      return false;
    },
    [hasActiveTextSelection],
  );

  const pinToBottom = useCallback(
    (opts?: { settleMs?: number; force?: boolean }) => {
      cancelBottomSettle();
      const el = scrollerElRef.current;
      if (!el) return;
      const force = Boolean(opts?.force);
      const settleMs = opts?.settleMs ?? 600;
      applyMonotonicBottomPin(el, force);
      if (typeof requestAnimationFrame !== 'function') return;
      const deadline = Date.now() + settleMs;
      let stableFrames = 0;
      const step = () => {
        pinSettleRafRef.current = 0;
        const curEl = scrollerElRef.current;
        if (!curEl || scrollModeRef.current !== 'pinned-bottom') return;
        const now = Date.now();
        if (
          now - lastUserUpIntentAtRef.current < 450 ||
          pointerDownOnScrollbarRef.current ||
          (!force && (pointerDownInScrollerRef.current || hasActiveTextSelection(curEl)))
        ) {
          return;
        }
        const moved = applyMonotonicBottomPin(curEl, force);
        const dist = Math.max(0, curEl.scrollHeight - curEl.clientHeight - curEl.scrollTop);
        if (moved || dist > 2) {
          stableFrames = 0;
        } else {
          stableFrames += 1;
        }
        if (stableFrames < 4 && now < deadline) {
          pinSettleRafRef.current = requestAnimationFrame(step);
        }
      };
      pinSettleRafRef.current = requestAnimationFrame(step);
    },
    [applyMonotonicBottomPin, cancelBottomSettle, hasActiveTextSelection],
  );

  useEffect(() => {
    return () => {
      cancelBottomSettle();
      cancelJumpSettle();
    };
  }, [cancelBottomSettle, cancelJumpSettle]);

  // Initial bottom settle once the chat finishes loading (zero tug-of-war with Footer height)
  useLayoutEffect(() => {
    if (loadingInitial || renderItems.length === 0) return;
    if (initialSettledAgentRef.current === agentId) return;
    initialSettledAgentRef.current = agentId;
    if (pendingJumpEntryId || Date.now() < jumpProtectUntilRef.current) return;
    if (scrollModeRef.current === 'pinned-bottom') {
      forcePinUntilRef.current = Date.now() + 500;
      pinToBottom({ settleMs: 450 });
    }
  }, [agentId, loadingInitial, pendingJumpEntryId, renderItems.length, pinToBottom]);

  const prevIsActiveRef = useRef(isActive);
  useLayoutEffect(() => {
    const becameActive = isActive && !prevIsActiveRef.current;
    prevIsActiveRef.current = isActive;
    if (!becameActive || renderItems.length === 0) return;
    if (pendingJumpEntryId || Date.now() < jumpProtectUntilRef.current) return;
    const el = scrollerElRef.current;
    if (!el) return;
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (scrollModeRef.current === 'pinned-bottom') {
      if (el.scrollTop > maxScrollTop + 8 || maxScrollTop - el.scrollTop > 48) {
        scrollToBottom('auto');
      }
      pinToBottom({ settleMs: 250 });
    } else if (el.scrollTop > maxScrollTop + 8) {
      el.scrollTop = maxScrollTop;
      lastScrollTopRef.current = el.scrollTop;
    }
  }, [isActive, pendingJumpEntryId, renderItems.length, pinToBottom, scrollToBottom]);

  const autoBackfillRef = useRef<{ agentId: string; count: number }>({ agentId, count: 0 });
  if (autoBackfillRef.current.agentId !== agentId) {
    autoBackfillRef.current = { agentId, count: 0 };
  } else if (transcriptRows.length > 0 && autoBackfillRef.current.count !== 0) {
    autoBackfillRef.current.count = 0;
  }
  useEffect(() => {
    if (
      isActive &&
      entries.length > 0 &&
      transcriptRows.length === 0 &&
      nextBeforeSeq !== null &&
      !loadingOlder &&
      !olderError &&
      autoBackfillRef.current.count < 6
    ) {
      autoBackfillRef.current.count += 1;
      void loadOlder(agentId);
    }
  }, [isActive, agentId, entries.length, transcriptRows.length, nextBeforeSeq, loadingOlder, olderError, loadOlder]);

  // Force-scroll immediately on user send even if scrolled up, clean monotonic settle (zero double-bounce)
  useLayoutEffect(() => {
    if (userSentSeq === 0) return;
    const latestNonce = latestOptimisticNonceRef.current;
    if (latestNonce) {
      lastHandledSentNonceRef.current = latestNonce;
    }
    lastUserUpIntentAtRef.current = 0;
    jumpProtectUntilRef.current = 0;
    cancelJumpSettle();
    forcePinUntilRef.current = Date.now() + 800;
    updateScrollMode('pinned-bottom');
    setUnviewedArrivalIds([]);
    const el = scrollerElRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight > 2400) {
      scrollToBottom('auto');
    }
    pinToBottom({ settleMs: 700, force: true });
  }, [userSentSeq, updateScrollMode, scrollToBottom, pinToBottom, cancelJumpSettle]);

  // Full new-message reveal when near bottom or pinned, including growing streaming/multiline/media tail rows
  const tailItem = renderItems.length > 0 ? renderItems[renderItems.length - 1]! : null;
  const tailRowId = tailItem ? getRowId(tailItem) : null;
  const tailContentLen = (() => {
    if (!tailItem) return 0;
    if (tailItem.kind === 'optimistic') return tailItem.message.prompt.length;
    if (tailItem.kind !== 'entry') return 0;
    const rec = tailItem.entry as {
      content?: unknown;
      text?: unknown;
      message?: { content?: unknown; text?: unknown };
    };
    const raw =
      (typeof rec.content === 'string' && rec.content) ||
      (typeof rec.text === 'string' && rec.text) ||
      (typeof rec.message?.content === 'string' && rec.message.content) ||
      (typeof rec.message?.text === 'string' && rec.message.text) ||
      '';
    return raw.length;
  })();
  const tailMergedCount =
    tailItem?.kind === 'entry' ? (tailItem.mergedEntries?.length ?? 1) : 0;
  const tailContentSig = `${renderItems.length}:${tailRowId ?? ''}:${tailMergedCount}:${tailContentLen}:${showActivityRow ? 1 : 0}`;
  const prevTailSigAgentRef = useRef<string>(agentId);
  if (prevTailSigAgentRef.current !== agentId) {
    prevTailSigAgentRef.current = agentId;
    prevRenderLengthRef.current = 0;
    prevTailRowIdRef.current = null;
    prevTailContentSigRef.current = null;
  }

  useLayoutEffect(() => {
    const grew = renderItems.length > prevRenderLengthRef.current;
    const tailSwapped = tailRowId !== prevTailRowIdRef.current && tailRowId !== null;
    const tailContentGrew =
      prevTailContentSigRef.current !== null && tailContentSig !== prevTailContentSigRef.current;
    prevRenderLengthRef.current = renderItems.length;
    prevTailRowIdRef.current = tailRowId;
    prevTailContentSigRef.current = tailContentSig;
    const suggestionsOpened = !prevComposerSuggestionsRef.current && composerSuggestionsVisible;
    prevComposerSuggestionsRef.current = composerSuggestionsVisible;

    const hasUpIntent = Date.now() - lastUserUpIntentAtRef.current < 600;
    const nearBottomBefore = scrollModeRef.current === 'pinned-bottom';

    if (
      (grew || tailSwapped || tailContentGrew || suggestionsOpened) &&
      nearBottomBefore &&
      !pendingJumpEntryId &&
      Date.now() >= jumpProtectUntilRef.current &&
      !hasUpIntent &&
      !pointerDownInScrollerRef.current &&
      !pointerDownOnScrollbarRef.current &&
      !hasActiveTextSelection(scrollerElRef.current)
    ) {
      if (tailContentGrew && !grew && !tailSwapped && !suggestionsOpened) {
        // Streaming tail content growth: rely on ResizeObserver + a single rAF monotonic bottom-pin
        // instead of starting a continuous 900ms rAF polling loop on every token delta.
        const el = scrollerElRef.current;
        if (el) {
          applyMonotonicBottomPin(el, false);
          if (!pinSettleRafRef.current && typeof requestAnimationFrame === 'function') {
            pinSettleRafRef.current = requestAnimationFrame(() => {
              pinSettleRafRef.current = 0;
              const curEl = scrollerElRef.current;
              if (!curEl || scrollModeRef.current !== 'pinned-bottom') return;
              applyMonotonicBottomPin(curEl, false);
            });
          }
        }
      } else {
        forcePinUntilRef.current = Date.now() + 900;
        pinToBottom({ settleMs: 900 });
      }
    }
  }, [
    renderItems.length,
    tailRowId,
    tailContentSig,
    composerSuggestionsVisible,
    pendingJumpEntryId,
    updateScrollMode,
    pinToBottom,
    applyMonotonicBottomPin,
    hasActiveTextSelection,
  ]);

  useEffect(() => {
    const onUserSent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ agentId?: string; clientNonce?: string }>).detail;
      if (detail?.agentId && detail.agentId !== agentId) return;
      if (detail?.clientNonce) {
        if (detail.clientNonce === lastHandledSentNonceRef.current) return;
        lastHandledSentNonceRef.current = detail.clientNonce;
      }
      lastUserUpIntentAtRef.current = 0;
      jumpProtectUntilRef.current = 0;
      cancelJumpSettle();
      forcePinUntilRef.current = Date.now() + 800;
      updateScrollMode('pinned-bottom');
      setUnviewedArrivalIds([]);
      const el = scrollerElRef.current;
      if (el && el.scrollHeight - el.scrollTop - el.clientHeight > 2400) {
        scrollToBottom('auto');
      }
      pinToBottom({ settleMs: 700, force: true });
    };
    window.addEventListener('rokbot:user-sent', onUserSent);
    return () => {
      window.removeEventListener('rokbot:user-sent', onUserSent);
    };
  }, [agentId, updateScrollMode, scrollToBottom, pinToBottom, cancelJumpSettle]);

  // Attach user-scroll detection & ResizeObserver re-pinning to Virtuoso scroller
  const attachScroller = useCallback(
    (el: HTMLElement | Window | null) => {
      const htmlEl = el instanceof HTMLElement ? el : null;
      if (scrollerElRef.current === htmlEl) return;
      scrollerElRef.current = htmlEl;
      setScrollerEl(htmlEl);
    },
    [],
  );

  useEffect(() => {
    const el = scrollerEl;
    if (!el) return;

    lastScrollTopRef.current = el.scrollTop;
    lastScrollerClientHeightRef.current = el.clientHeight;

    const touchStartYRef = { current: 0 };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        lastUserWheelAtRef.current = Date.now();
        cancelBottomSettle();
        cancelJumpSettle();
        lastUserUpIntentAtRef.current = Date.now();
        forcePinUntilRef.current = 0;
        if (scrollModeRef.current !== 'free') {
          updateScrollMode('free');
        }
      } else if (e.deltaY > 0) {
        cancelJumpSettle();
        const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distFromBottom <= 32) {
          lastUserUpIntentAtRef.current = 0;
          lastUserWheelAtRef.current = 0;
        }
      }
    };
    const onTouchStart = (e: TouchEvent) => {
      touchStartYRef.current = e.touches[0]?.clientY ?? 0;
      lastTouchActivityAtRef.current = Date.now();
    };
    const onTouchEnd = () => {
      const now = Date.now();
      lastTouchEndAtRef.current = now;
      lastTouchActivityAtRef.current = now;
    };
    const onTouchMove = (e: TouchEvent) => {
      lastTouchActivityAtRef.current = Date.now();
      const y = e.touches[0]?.clientY;
      // Dragging finger downward scrolls up toward older messages
      if (typeof y === 'number' && y - touchStartYRef.current > 4) {
        cancelBottomSettle();
        cancelJumpSettle();
        lastUserUpIntentAtRef.current = Date.now();
        forcePinUntilRef.current = 0;
        if (scrollModeRef.current !== 'free') {
          updateScrollMode('free');
        }
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'PageUp' || e.key === 'Home' || e.key === 'ArrowUp') {
        cancelBottomSettle();
        cancelJumpSettle();
        lastUserUpIntentAtRef.current = Date.now();
        forcePinUntilRef.current = 0;
        if (scrollModeRef.current !== 'free') {
          updateScrollMode('free');
        }
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      pointerDownInScrollerRef.current = true;
      if (e.pointerType === 'touch') return;
      const rect = el.getBoundingClientRect();
      if (el.clientWidth - (e.clientX - rect.left) < 20) {
        pointerDownOnScrollbarRef.current = true;
        cancelJumpSettle();
      }
    };
    const onPointerUp = () => {
      pointerDownOnScrollbarRef.current = false;
      pointerDownInScrollerRef.current = false;
    };
    let scrollRafId = 0;
    let scrollDirty = false;
    const processScroll = () => {
      const distFromBottom = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
      const now = Date.now();
      const scrolledUp = el.scrollTop < lastScrollTopRef.current - 2;
      lastScrollTopRef.current = el.scrollTop;
      lastKnownDistFromBottomRef.current = distFromBottom;

      if (pointerDownOnScrollbarRef.current && scrolledUp) {
        cancelBottomSettle();
        lastUserUpIntentAtRef.current = now;
        forcePinUntilRef.current = 0;
        if (scrollModeRef.current !== 'free') {
          updateScrollMode('free');
        }
      }

      const recentUpIntent = now - lastUserUpIntentAtRef.current < 450 || pointerDownOnScrollbarRef.current;
      const isFarFromBottom = distFromBottom >= 340;
      setScrolledFarFromBottom((prev) => (prev === isFarFromBottom ? prev : isFarFromBottom));

      if (
        distFromBottom <= 16 &&
        !scrolledUp &&
        now > jumpProtectUntilRef.current &&
        now - lastUserUpIntentAtRef.current > 400
      ) {
        if (scrollModeRef.current !== 'pinned-bottom') {
          updateScrollMode('pinned-bottom');
        }
        setUnviewedArrivalIds((prev) => (prev.length === 0 ? prev : []));
      } else if (scrollModeRef.current === 'pinned-bottom' && recentUpIntent && distFromBottom > 64) {
        updateScrollMode('free');
      }
    };
    const onScroll = () => {
      if (scrollRafId) return;
      scrollRafId = requestAnimationFrame(() => {
        scrollRafId = 0;
        processScroll();
      });
    };

    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    el.addEventListener('keydown', onKeyDown);
    el.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('pointercancel', onPointerUp, { passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });

    let ro: ResizeObserver | null = null;
    let viewportRo: ResizeObserver | null = null;
    let roRafId = 0;
    let bindRafId = 0;
    observedListElRef.current = null;
    const bindListObserver = () => {
      if (!ro) return;
      const listContainer = el.querySelector('[data-testid="virtuoso-item-list"]');
      if (listContainer instanceof HTMLElement && observedListElRef.current !== listContainer) {
        if (observedListElRef.current) ro.unobserve(observedListElRef.current);
        observedListElRef.current = listContainer;
        ro.observe(listContainer);
      }
    };
    if (typeof ResizeObserver !== 'undefined') {
      // Compensate viewport resizes (e.g., reply quote strip opening/closing) synchronously without bounce
      viewportRo = new ResizeObserver(() => {
        const nextH = el.clientHeight;
        const prevH = lastScrollerClientHeightRef.current;
        if (prevH === nextH) return;
        const delta = prevH - nextH;
        lastScrollerClientHeightRef.current = nextH;
        if (pointerDownInScrollerRef.current || hasActiveTextSelection(el)) return;
        if (scrollModeRef.current === 'pinned-bottom') {
          const targetTop = Math.max(0, el.scrollHeight - nextH);
          if (Math.abs(targetTop - el.scrollTop) > 1) {
            el.scrollTop = targetTop;
            lastScrollTopRef.current = el.scrollTop;
            lastKnownDistFromBottomRef.current = 0;
          }
        } else if (delta !== 0) {
          if (Date.now() - lastTouchEndAtRef.current < 1500) return;
          el.scrollTop = Math.max(0, el.scrollTop + delta);
          lastScrollTopRef.current = el.scrollTop;
        }
      });
      viewportRo.observe(el);

      ro = new ResizeObserver(() => {
        const now = Date.now();
        if (
          roRafId ||
          scrollModeRef.current !== 'pinned-bottom' ||
          now - lastUserWheelAtRef.current < 500 ||
          now - lastTouchActivityAtRef.current < 1500 ||
          pointerDownInScrollerRef.current ||
          pointerDownOnScrollbarRef.current
        ) {
          return;
        }
        roRafId = requestAnimationFrame(() => {
          roRafId = 0;
          const rafNow = Date.now();
          if (
            scrollModeRef.current !== 'pinned-bottom' ||
            rafNow - lastUserWheelAtRef.current < 500 ||
            rafNow - lastTouchActivityAtRef.current < 1500 ||
            pointerDownInScrollerRef.current ||
            pointerDownOnScrollbarRef.current
          ) {
            return;
          }
          applyMonotonicBottomPin(el, false);
        });
      });
      bindListObserver();
      if (!observedListElRef.current && typeof requestAnimationFrame === 'function') {
        bindRafId = requestAnimationFrame(() => {
          bindRafId = 0;
          bindListObserver();
        });
      }
    }

    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      el.removeEventListener('keydown', onKeyDown);
      el.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      el.removeEventListener('scroll', onScroll);
      if (roRafId) cancelAnimationFrame(roRafId);
      if (bindRafId) cancelAnimationFrame(bindRafId);
      if (scrollRafId) cancelAnimationFrame(scrollRafId);
      observedListElRef.current = null;
      ro?.disconnect();
      viewportRo?.disconnect();
    };
  }, [scrollerEl, updateScrollMode, hasActiveTextSelection, applyMonotonicBottomPin, cancelBottomSettle, cancelJumpSettle]);

  // Trigger a 1.5s highlight pulse on a jumped entry
  const triggerHighlight = useCallback((entryId: string) => {
    setHighlightedEntryId(entryId);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedEntryId((cur) => (cur === entryId ? null : cur));
    }, 1500);
  }, []);

  const executeJumpToRow = useCallback(
    (targetIdx: number, highlightId: string) => {
      cancelJumpSettle();
      cancelBottomSettle();
      forcePinUntilRef.current = 0;
      lastUserUpIntentAtRef.current = Date.now();
      jumpProtectUntilRef.current = Date.now() + 2000;
      updateScrollMode('free');
      virtuosoRef.current?.scrollToIndex({
        index: targetIdx,
        align: 'center',
        behavior: 'smooth',
      });
      triggerHighlight(highlightId);

      jumpSettleTimerRef.current = setTimeout(() => {
        jumpSettleTimerRef.current = null;
        const scroller = scrollerElRef.current;
        if (!scroller) return;
        const scrollerRect = scroller.getBoundingClientRect();
        if (scrollerRect.height <= 0) return;
        const esc =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(highlightId)
            : highlightId.replace(/["\\]/g, '\\$&');
        const targetEl =
          scroller.querySelector(`[data-testid="transcript-entry-${esc}"]`) ??
          scroller.querySelector(`[data-entry-id="${esc}"]`);
        let isVisible = false;
        if (targetEl) {
          const elRect = targetEl.getBoundingClientRect();
          isVisible =
            elRect.bottom > scrollerRect.top + 24 && elRect.top < scrollerRect.bottom - 24;
        }
        if (!isVisible) {
          const latestIdx = renderItemsRef.current.findIndex((r) =>
            r.kind === 'entry'
              ? r.entry.id === highlightId
              : r.kind === 'tool-media'
                ? r.id === highlightId
                : r.kind === 'agent-comm-group'
                  ? r.id === highlightId || r.entries.some((e) => e.id === highlightId)
                  : r.kind === 'approval-stack'
                    ? r.approvals.some((a) => a.id === highlightId)
                    : false,
          );
          if (latestIdx >= 0) {
            virtuosoRef.current?.scrollToIndex({
              index: latestIdx,
              align: 'center',
              behavior: 'auto',
            });
          }
        }
      }, 260);
    },
    [cancelBottomSettle, cancelJumpSettle, triggerHighlight, updateScrollMode],
  );

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  // Consume `pendingJumpEntryId` from ui-store: load older pages if needed, scroll & highlight 1.5s
  useEffect(() => {
    if (!isActive || !pendingJumpEntryId || loadingInitial) return;

    const collapsedDividerId = resolveTopicDividerIdForTarget(
      pendingJumpEntryId,
      entries,
      collapsedEntryDividerMap,
    );
    if (collapsedDividerId) {
      cancelBottomSettle();
      forcePinUntilRef.current = 0;
      jumpProtectUntilRef.current = Date.now() + 2500;
      updateScrollMode('free');
      expandTopicDivider(collapsedDividerId);
      return;
    }

    const autoExpandedDividerId = resolveTopicDividerIdForTarget(
      pendingJumpEntryId,
      entries,
      topicEntryDividerMap,
    );
    if (autoExpandedDividerId) {
      expandTopicDivider(autoExpandedDividerId);
    }

    const matched = findJumpTargetInTranscript(renderItems, entries, pendingJumpEntryId);
    if (matched) {
      executeJumpToRow(matched.index, matched.highlightId);
      jumpLoadAttemptsRef.current = { targetId: null, count: 0 };
      setPendingJumpEntryId(null);
      return;
    }

    // Disarm bottom pinning immediately while paginating toward the jump target
    cancelBottomSettle();
    forcePinUntilRef.current = 0;
    jumpProtectUntilRef.current = Date.now() + 2500;
    updateScrollMode('free');

    // When switching agents from SearchDialog, primeFromCache may populate entriesByAgent before
    // openChat returns nextBeforeSeq. Avoid clearing pendingJumpEntryId until window metadata lands.
    if (!hasEntriesBucket || (!hasNextBeforeKey && nextBeforeSeq === null) || openingWindow) {
      if (openingWindow) return;
      const fallbackTimer = setTimeout(() => {
        const state = useChatStore.getState();
        const isLoading = state.loadingInitialByAgent[agentId] ?? false;
        const isOpening = state.openingWindowByAgent[agentId] ?? false;
        const hasKey = Object.prototype.hasOwnProperty.call(state.nextBeforeSeqByAgent, agentId);
        const curNext = state.nextBeforeSeqByAgent[agentId] ?? null;
        if (!isLoading && !isOpening && (!hasKey || curNext === null)) {
          const curEntries = state.entriesByAgent[agentId] ?? [];
          if (!findJumpTargetInTranscript(renderItemsRef.current, curEntries, pendingJumpEntryId)) {
            jumpLoadAttemptsRef.current = { targetId: null, count: 0 };
            useUiStore.getState().setPendingJumpEntryId(null);
          }
        }
      }, 600);
      return () => clearTimeout(fallbackTimer);
    }

    if (nextBeforeSeq !== null && !loadingOlder && !olderError) {
      if (jumpLoadAttemptsRef.current.targetId !== pendingJumpEntryId) {
        jumpLoadAttemptsRef.current = { targetId: pendingJumpEntryId, count: 0 };
      }
      if (jumpLoadAttemptsRef.current.count < 30) {
        jumpLoadAttemptsRef.current.count += 1;
        void loadOlder(agentId);
      } else {
        jumpLoadAttemptsRef.current = { targetId: null, count: 0 };
        setPendingJumpEntryId(null);
      }
    } else if ((nextBeforeSeq === null || olderError) && !loadingOlder) {
      jumpLoadAttemptsRef.current = { targetId: null, count: 0 };
      setPendingJumpEntryId(null);
    }
  }, [
    isActive,
    pendingJumpEntryId,
    pendingJumpSeq,
    renderItems,
    entries,
    collapsedEntryDividerMap,
    topicEntryDividerMap,
    hasEntriesBucket,
    hasNextBeforeKey,
    loadingInitial,
    openingWindow,
    loadingOlder,
    olderError,
    nextBeforeSeq,
    loadOlder,
    agentId,
    setPendingJumpEntryId,
    executeJumpToRow,
    expandTopicDivider,
    cancelBottomSettle,
    updateScrollMode,
  ]);

  const handleJumpToEntry = useCallback(
    (targetId: string) => {
      const collapsedDividerId = resolveTopicDividerIdForTarget(
        targetId,
        entriesRef.current,
        collapsedEntryDividerMapRef.current,
      );
      if (collapsedDividerId) {
        expandTopicDivider(collapsedDividerId);
        setPendingJumpEntryId(targetId);
        return;
      }

      const autoExpandedDividerId = resolveTopicDividerIdForTarget(
        targetId,
        entriesRef.current,
        topicEntryDividerMapRef.current,
      );
      if (autoExpandedDividerId) {
        expandTopicDivider(autoExpandedDividerId);
      }

      const matched = findJumpTargetInTranscript(renderItemsRef.current, entriesRef.current, targetId);
      if (matched) {
        executeJumpToRow(matched.index, matched.highlightId);
      } else {
        setPendingJumpEntryId(targetId);
      }
    },
    [executeJumpToRow, expandTopicDivider, setPendingJumpEntryId],
  );

  const handleRetryLoadOlder = useCallback(() => {
    void loadOlder(agentId);
  }, [agentId, loadOlder]);

  const virtuosoContext = useMemo<TranscriptVirtuosoContext>(
    () => ({
      loadingOlder,
      olderError,
      hasMoreBefore: nextBeforeSeq !== null,
      lang,
      onRetryLoadOlder: handleRetryLoadOlder,
      suggestionsVisible: composerSuggestionsVisible,
      compact,
    }),
    [loadingOlder, olderError, nextBeforeSeq, lang, handleRetryLoadOlder, composerSuggestionsVisible, compact],
  );

  const listTestId = isActive ? 'transcript-list' : `transcript-list-cached-${agentId}`;

  const activityEntries = showActivityRow ? entries : EMPTY_ENTRIES;
  const activityRowProps = useMemo<ActivityRowBridgeProps>(
    () => ({
      agentId,
      agentName,
      avatarStyle,
      avatarShape,
      avatarColor,
      avatarUrl,
      avatarDataUrl,
      avatarVersion,
      entries: activityEntries,
      isRunning: effectiveIsRunning,
      isComposingMessage,
      needsUser,
      activeProgress,
      onOpenDetailTab,
      hasFailedSend,
      streamingRepliesEnabled,
      lang,
      onQuickAction,
    }),
    [
      agentId,
      agentName,
      avatarStyle,
      avatarShape,
      avatarColor,
      avatarUrl,
      avatarDataUrl,
      avatarVersion,
      activityEntries,
      effectiveIsRunning,
      isComposingMessage,
      needsUser,
      activeProgress,
      onOpenDetailTab,
      hasFailedSend,
      streamingRepliesEnabled,
      lang,
      onQuickAction,
    ],
  );

  const renderRow = useCallback(
    (virtIdx: number, item: VirtuosoRowItem) => {
            const idx = virtIdx - firstItemIndexRef.current;

            if (item.kind === 'queued-divider') {
              return (
                <div className="mx-auto w-full max-w-[800px] px-4 sm:px-6">
                  <div
                    data-testid="chat-queued-divider"
                    className="my-2.5 flex items-center gap-3 text-[11.5px] font-semibold uppercase tracking-wide text-[var(--rok-text-muted)]"
                  >
                    <div className="flex-1 h-px bg-[var(--rok-border)]" />
                    <span>{bi('排队中', 'queued', lang)}</span>
                    <div className="flex-1 h-px bg-[var(--rok-border)]" />
                  </div>
                </div>
              );
            }

            if (item.kind === 'approval-stack') {
              return (
                <div className="mx-auto w-full max-w-[800px] px-4 sm:px-6">
                  <ApprovalStackCard agentId={agentId} approvals={item.approvals} />
                </div>
              );
            }

            if (item.kind === 'optimistic') {
              const opt = item.message;
              animatedNoncesRef.current.add(opt.clientNonce);
              return (
                <div className="mx-auto w-full max-w-[800px] px-4 sm:px-6">
                  <div
                    data-testid={`optimistic-msg-${opt.clientNonce}`}
                    className="flex flex-col items-end mt-3 mb-0"
                  >
                    <div
                      className={`max-w-[78%] rounded-[18px] px-3.5 py-2 bg-[var(--rok-user-bubble)] text-[var(--rok-user-bubble-text)] ${
                        opt.queued ? 'opacity-75' : ''
                      }`}
                    >
                      <div className="text-[17px] leading-[24px] md:text-[15px] md:leading-[22px] tracking-[0.01em] whitespace-pre-wrap break-words">
                        {opt.prompt}
                      </div>
                    </div>
                    {opt.status === 'sending' && !opt.queued && (
                      <span role="status" className="mt-1 text-[11.5px] text-[var(--rok-text-muted)]">
                        {bi('发送中…', 'Sending…', lang)}
                      </span>
                    )}
                    {opt.queued && (
                      <div className="mt-1 flex items-center gap-2 text-[11.5px] text-[var(--rok-text-muted)]">
                        <span>{bi('已排队等待当前回复', 'Queued', lang)}</span>
                        <button
                          type="button"
                          data-testid={`cancel-queued-${opt.clientNonce}`}
                          onClick={() => cancelQueuedSend(agentId, opt.clientNonce)}
                          className="underline font-medium hover:text-[var(--rok-danger)] cursor-pointer"
                        >
                          {bi('取消发送', 'Cancel', lang)}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            }

            if (item.kind === 'outbox') {
              const outboxItem = item.item;
              return (
                <div className="mx-auto w-full max-w-[800px] px-4 sm:px-6">
                  <div
                    data-testid={`outbox-msg-${outboxItem.clientNonce}`}
                    className="flex flex-col items-end my-1.5"
                  >
                    <div className="max-w-[78%] rounded-[20px] px-3.5 py-2.5 bg-[var(--rok-user-bubble)] text-[var(--rok-user-bubble-text)] opacity-85">
                      <div className="text-[17px] leading-[24px] tracking-[0.01em] whitespace-pre-wrap">
                        {outboxItem.prompt}
                      </div>
                    </div>
                    {pendingRetries?.has(promptKey(agentId, outboxItem.clientNonce)) ? (
                      <span role="status" className="mt-1 text-[12px] text-[var(--rok-text-muted)]">
                        {bi('正在重试…', 'Retrying…', lang)}
                      </span>
                    ) : (
                      <div className="mt-1 flex items-center gap-2 text-[12px] text-[var(--rok-danger)]">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        <span>{outboxItem.lastError || bi('发送失败', 'Failed to send', lang)}</span>
                        <button
                          type="button"
                          data-testid={`outbox-retry-${outboxItem.clientNonce}`}
                          onClick={() => void retryOutbox(outboxItem.id, true)}
                          className="underline font-semibold flex items-center gap-1 cursor-pointer"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>{bi('点按重试', 'Tap to retry', lang)}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => discardOutbox(outboxItem.id)}
                          className="text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] cursor-pointer"
                          aria-label={bi('丢弃', 'Discard', lang)}
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            }

            if (item.kind === 'activity') {
              return <ActivityRowBridge />;
            }

            const curItems = renderItemsRef.current;
            const prev = idx > 0 ? curItems[idx - 1] : undefined;
            const next = idx < curItems.length - 1 ? curItems[idx + 1] : undefined;
            const curTs = getRowTimestampMs(item);
            const prevTs = prev ? getRowTimestampMs(prev) : 0;
            const nextTs = next ? getRowTimestampMs(next) : 0;

            const showTimeDivider =
              curTs > 0 &&
              (prev === undefined ||
                curTs - prevTs > FIFTEEN_MIN_MS ||
                !isSameLocalDay(curTs, prevTs));

            const entryId = item.kind === 'entry' ? item.entry.id : undefined;
            const showUnreadDivider = Boolean(
              unreadDividerEntryId && entryId === unreadDividerEntryId,
            );

            // 5-min bubble grouping
            const curGroup = getBubbleGroupKey(item);
            const prevGroup = getBubbleGroupKey(prev);
            const nextGroup = getBubbleGroupKey(next);
            const nextId = next ? getRowId(next) : undefined;
            const nextHasUnreadDivider = Boolean(unreadDividerEntryId && nextId === unreadDividerEntryId);
            const nextHasTimeDivider =
              next !== undefined &&
              nextTs > 0 &&
              (nextTs - curTs > FIFTEEN_MIN_MS ||
                !isSameLocalDay(nextTs, curTs));

            const groupedWithPrev = Boolean(
              !showTimeDivider &&
                !showUnreadDivider &&
                curGroup &&
                prevGroup &&
                curGroup.side === prevGroup.side &&
                curGroup.key === prevGroup.key &&
                (curTs === 0 || prevTs === 0 || Math.abs(curTs - prevTs) <= FIVE_MIN_MS),
            );
            const groupedWithNext = Boolean(
              !nextHasTimeDivider &&
                !nextHasUnreadDivider &&
                curGroup &&
                nextGroup &&
                curGroup.side === nextGroup.side &&
                curGroup.key === nextGroup.key &&
                (curTs === 0 || nextTs === 0 || Math.abs(nextTs - curTs) <= FIVE_MIN_MS),
            );

            // Group author header: show speaker attribution on first bubble of each group run
            let showAuthorHeader = false;
            if (isGroup && item.kind === 'entry' && !groupedWithPrev) {
              const raw = item.entry as {
                role?: string;
                author?: { id?: string; name?: string };
                authorId?: string;
                senderId?: string;
                senderName?: string;
                authorName?: string;
              };
              const isUserEntry =
                item.entry.kind === 'user-attachment' ||
                (item.entry.kind === 'message' && raw.role === 'user');
              if (!isUserEntry) {
                const speakerKey =
                  raw.author?.id ||
                  raw.authorId ||
                  raw.senderId ||
                  raw.author?.name ||
                  raw.senderName ||
                  raw.authorName;
                showAuthorHeader = Boolean(speakerKey);
              }
            }

            const replyToId =
              item.kind === 'entry' ? (item.entry as { replyTo?: string }).replyTo : undefined;
            const replyToEntry = replyToId
              ? (entryByIdRef.current.get(replyToId) ??
                 (streamingTailRef.current?.id === replyToId ? streamingTailRef.current : undefined))
              : undefined;

            return (
              <div className="mx-auto w-full max-w-[800px] px-4 sm:px-6 rok-transcript-item">
                {showTimeDivider && (
                  <div
                    data-testid="chat-date-divider"
                    className="my-3.5 flex justify-center pointer-events-none select-none"
                  >
                    <span className="text-[12px] font-medium text-[var(--rok-text-muted)]">
                      {formatChatDividerTime(curTs, lang, timeZone)}
                    </span>
                  </div>
                )}

                {showUnreadDivider && (
                  <div
                    id="chat-unread-divider"
                    data-testid="chat-unread-divider"
                    className="my-3 flex items-center gap-3 text-[11px] font-bold tracking-wide text-[var(--rok-text-primary)]"
                  >
                    <div className="flex-1 h-px bg-[var(--rok-border)]" />
                    <span className="px-2.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border)]">
                      {bi('新消息', 'NEW', lang)}
                    </span>
                    <div className="flex-1 h-px bg-[var(--rok-border)]" />
                  </div>
                )}

                <TranscriptEntryCard
                  agentId={agentId}
                  item={item}
                  allImagesRef={allImagesRef}
                  replyToEntry={replyToEntry}
                  isGroup={isGroup}
                  showAuthorHeader={showAuthorHeader}
                  groupedWithPrev={groupedWithPrev}
                  groupedWithNext={groupedWithNext}
                  isHighlighted={
                    Boolean(highlightedEntryId) &&
                    (entryId === highlightedEntryId ||
                      (item.kind === 'tool-media' && item.id === highlightedEntryId) ||
                      (item.kind === 'agent-comm-group' &&
                        (item.id === highlightedEntryId ||
                          item.entries.some((e) => e.id === highlightedEntryId))))
                  }
                  highlightQuery={highlightQuery}
                  enterAnimation={
                    item.kind === 'entry'
                      ? (entryId ? enteringAnimMapRef.current.get(entryId) : undefined)
                      : enteringAnimMapRef.current.get(item.id)
                  }
                  onOpenToolDrawer={onOpenToolDrawer}
                  onOpenDetailTab={onOpenDetailTab}
                  onPeekSwipeChange={handlePeekSwipeChange}
                  onJumpToEntry={handleJumpToEntry}
                  topicCollapsedCount={
                    item.kind === 'entry' && item.entry.kind === 'topic-divider' && item.entry.id
                      ? (topicSegmentCounts.get(item.entry.id) ?? 0)
                      : 0
                  }
                  topicExpanded={
                    item.kind === 'entry' && item.entry.kind === 'topic-divider' && item.entry.id
                      ? expandedTopicDividerIds.has(item.entry.id)
                      : false
                  }
                  onToggleTopicExpand={
                    item.kind === 'entry' && item.entry.kind === 'topic-divider' && item.entry.id
                      ? toggleTopicExpand
                      : undefined
                  }
                />
              </div>
            );
    },
    [
      agentId,
      lang,
      cancelQueuedSend,
      retryOutbox,
      pendingRetries,
      discardOutbox,
      onOpenDetailTab,
      unreadDividerEntryId,
      isGroup,
      timeZone,
      highlightedEntryId,
      highlightQuery,
      onOpenToolDrawer,
      handlePeekSwipeChange,
      handleJumpToEntry,
      topicSegmentCounts,
      expandedTopicDividerIds,
      toggleTopicExpand,
    ],
  );


  const showInitialSkeleton =
    renderItems.length === 0 &&
    (loadingInitial ||
      (!hasEntriesBucket && Boolean(agentPreviewText?.trim())) ||
      (entries.length > 0 && nextBeforeSeq !== null && autoBackfillRef.current.count < 4));

  if (showInitialSkeleton) {
    const trimmedPreview = agentPreviewText?.trim() ?? '';
    return (
      <div
        ref={listRootRef}
        data-testid={listTestId}
        aria-busy="true"
        className="relative flex-1 min-h-0 flex flex-col overflow-hidden"
      >
        <div aria-hidden="true" className="rok-transcript-fade-overlay" />
        <div className="flex-1 flex flex-col justify-end gap-3 px-4 sm:px-6 pb-[56px] pt-[72px] max-w-[820px] w-full mx-auto">
          <div className="flex justify-start">
            <div className="h-9 w-[54%] max-w-[320px] rounded-[18px] bg-[var(--rok-bg-surface-2)]/75 animate-pulse" />
          </div>
          <div className="flex justify-end">
            <div className="h-9 w-[38%] max-w-[220px] rounded-[18px] bg-[var(--rok-bg-surface-2)]/60 animate-pulse" />
          </div>
          {trimmedPreview ? (
            <div className="flex justify-start">
              <div className="max-w-[78%] rounded-[18px] bg-[var(--rok-bg-surface-2)]/90 px-3.5 py-2.5 text-[14px] leading-relaxed text-[var(--rok-text-secondary)] flex items-center gap-2">
                <span className="line-clamp-2">{trimmedPreview}</span>
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--rok-text-muted)] shrink-0" />
              </div>
            </div>
          ) : (
            <div className="flex justify-start">
              <div className="h-12 w-[68%] max-w-[400px] rounded-[18px] bg-[var(--rok-bg-surface-2)]/85 animate-pulse" />
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div ref={listRootRef} data-testid={listTestId} className="relative flex-1 min-h-0 flex flex-col overflow-x-hidden">
      <div aria-hidden="true" className="rok-transcript-fade-overlay" />
      {renderItems.length === 0 ? (
        <div className="flex-1 pt-[56px] flex items-center justify-center text-center px-6 text-[var(--rok-text-muted)] text-[14.5px]">
          {bi('发送一条消息开始对话', 'Send a message to start the conversation', lang)}
        </div>
      ) : (
        <ActivityRowContext.Provider value={activityRowProps}>
          <Virtuoso
            key={`${agentId}:${virtuosoEpoch}`}
            ref={virtuosoRef}
            scrollerRef={attachScroller}
            className="flex-1 rok-transcript-scroller overflow-x-hidden"
            data={renderItems}
            context={virtuosoContext}
            computeItemKey={handleComputeItemKey}
            firstItemIndex={firstItemIndex}
            defaultItemHeight={84}
            initialTopMostItemIndex={
              initialTopMostRef.current?.agentId === agentId
                ? initialTopMostRef.current.value
                : { index: Math.max(0, renderItems.length - 1), align: 'end' }
            }
            increaseViewportBy={
              !isActive
                ? VIRTUOSO_OVERSCAN_INACTIVE
                : compact
                  ? VIRTUOSO_OVERSCAN_COMPACT
                  : isMobileViewport
                    ? VIRTUOSO_OVERSCAN_MOBILE
                    : VIRTUOSO_OVERSCAN_DESKTOP
            }
            alignToBottom
            followOutput={false}
            atBottomThreshold={64}
            rangeChanged={handleRangeChanged}
            atBottomStateChange={handleAtBottomStateChange}
            startReached={handleStartReached}
            components={VIRTUOSO_COMPONENTS}
            itemContent={renderRow}
          />
        </ActivityRowContext.Provider>
      )}

      {/* Top-floating "Jump to unread ↑" pill when unread divider is scrolled above visible range */}
      {showJumpToUnread && (
        <button
          type="button"
          data-testid="chat-jump-unread-btn"
          aria-label={bi('跳到未读消息', 'Jump to unread', lang)}
          onClick={() => {
            if (unreadDividerIdx < 0) return;
            lastUserUpIntentAtRef.current = Date.now();
            forcePinUntilRef.current = 0;
            setScrolledFarFromBottom(true);
            updateScrollMode('free');
            virtuosoRef.current?.scrollToIndex({
              index: unreadDividerIdx,
              align: 'center',
              behavior: 'smooth',
            });
            if (unreadDividerEntryId) {
              triggerHighlight(unreadDividerEntryId);
            }
          }}
          className="rok-jump-btn-in rok-pop-glass absolute top-[62px] left-1/2 -translate-x-1/2 z-30 h-8 px-3.5 gap-1.5 rounded-full shadow-[0_6px_20px_rgba(0,0,0,0.08)] flex items-center justify-center text-[12.5px] font-semibold cursor-pointer hover:bg-[var(--rok-bg-surface-2)] transition-[top,opacity,transform,background-color] duration-200"
        >
          <ArrowUp className="w-3.5 h-3.5 text-[var(--rok-text-primary)] shrink-0" />
          <span className="text-[var(--rok-text-primary)] whitespace-nowrap">
            {bi('跳到未读消息', 'Jump to unread', lang)}
          </span>
        </button>
      )}

      {/* Jump-to-latest / "N new messages" pill — only appears after scrolling a meaningful distance (>= 340px) or when new messages arrive offscreen */}
      {scrollMode === 'free' && renderItems.length > 0 && (scrolledFarFromBottom || unviewedArrivalIds.length > 0) && (
        <button
          type="button"
          data-testid="chat-jump-to-bottom"
          aria-label={
            unviewedArrivalIds.length > 0
              ? bi(`${unviewedArrivalIds.length} 条新消息`, `${unviewedArrivalIds.length} new messages`, lang)
              : bi('回到底部', 'Jump to latest', lang)
          }
          onClick={() => {
            lastUserUpIntentAtRef.current = 0;
            lastUserWheelAtRef.current = 0;
            suppressResizePinUntilRef.current = 0;
            if (unviewedArrivalIds.length > 0) {
              const firstArrivalId = unviewedArrivalIds[0]!;
              const targetIdx = renderItems.findIndex((r) => getRowId(r) === firstArrivalId);
              setUnviewedArrivalIds([]);
              if (targetIdx >= 0 && targetIdx < renderItems.length - 4) {
                virtuosoRef.current?.scrollToIndex({
                  index: targetIdx,
                  align: 'start',
                  behavior: 'auto',
                });
                triggerHighlight(firstArrivalId);
                return;
              }
            }
            setUnviewedArrivalIds((prev) => (prev.length === 0 ? prev : []));
            updateScrollMode('pinned-bottom');
            forcePinUntilRef.current = Date.now() + 800;
            const el = scrollerElRef.current;
            const distFromBottom = el ? el.scrollHeight - el.scrollTop - el.clientHeight : Infinity;
            if (el && distFromBottom > 2400) {
              virtuosoRef.current?.scrollToIndex({
                index: renderItems.length - 1,
                align: 'end',
                behavior: 'auto',
              });
              requestAnimationFrame(() => pinToBottom({ settleMs: 650, force: true }));
            } else {
              pinToBottom({ settleMs: 500, force: true });
            }
          }}
          className={`rok-jump-btn-in rok-pop-glass absolute ${
            composerSuggestionsVisible ? 'bottom-[52px]' : 'bottom-2'
          } left-1/2 -translate-x-1/2 z-30 h-8 px-3 gap-1.5 rounded-full shadow-[0_6px_20px_rgba(0,0,0,0.08)] flex items-center justify-center text-[12px] font-semibold cursor-pointer hover:bg-[var(--rok-bg-surface-2)] transition-[bottom,opacity,transform,background-color] duration-200`}
        >
          <ArrowDown className="w-3.5 h-3.5 text-[var(--rok-text-primary)] shrink-0" />
          {unviewedArrivalIds.length > 0 ? (
            <span data-testid="chat-new-arrivals-label" className="text-[var(--rok-text-primary)] whitespace-nowrap">
              {bi(
                `${unviewedArrivalIds.length} 条新消息`,
                `${unviewedArrivalIds.length} new ${unviewedArrivalIds.length === 1 ? 'message' : 'messages'}`,
                lang,
              )}
            </span>
          ) : (
            <span data-testid="chat-jump-latest-label" className="text-[var(--rok-text-primary)] whitespace-nowrap">
              {bi('回到底部', 'Jump to latest', lang)}
            </span>
          )}
        </button>
      )}
    </div>
  );
};

export const TranscriptList = React.memo(TranscriptListInner);
TranscriptList.displayName = 'TranscriptList';
