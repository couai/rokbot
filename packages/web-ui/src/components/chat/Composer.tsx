import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertTriangle,
  ArrowUp,
  Check,
  Command,
  Disc,
  Image as ImageIcon,
  Loader2,
  Lock,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Paperclip,
  Pause,
  Phone,
  Play,
  Plus,
  RefreshCw,
  Reply,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  Users,
  X,
  Zap,
} from 'lucide-react';
import { isSimplifiedChinese, type AgentSummary, type SuggestionsResponse } from '@rokbot/protocol';
import { resolveAvatarColorHex } from '@/lib/avatar-shapes';
import { bi, stripMarkdownForPreview } from '@/lib/i18n';
import {
  acquireMicStream,
  createBoostedDictationRecorderStream,
  readMicPreferences,
} from '@/lib/mic-capture';
import { isMicPermissionDeniedError } from '@/lib/voice-audio';
import { prewarmAudioContext } from '@/lib/voice-diagnostics';
import {
  COMPOSER_FOCUS_EVENT,
  focusInputElement,
  hasBlockingModalOpen,
  isDesktopFocusEnvironment,
} from '@/lib/desktop-focus';
import { EMOJI_CATALOG } from '@/lib/reactions';
import {
  clearClientSuggestionsCache,
  getClientSuggestionsCache,
  setClientSuggestionsCache,
} from '@/lib/suggestions-cache';
import { extractDroppedFiles, hasDraggedFiles, markFileDropHandled } from '@/lib/file-drop';
import { generateNonce, useChatStore } from '@/stores/chat-store';
import { TeachRecorderPanel } from './TeachRecorderPanel';
import { promptKey, useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import type { AgentDraft } from '@/storage/local-cache';
import { api } from '@/transport';
import { getDesktopBridge, getDroppedFilePath } from '@/transport/desktop-bridge';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { Modal } from '@/components/common/Modal';
import { PluginSlotRenderer, usePluginRuntime } from '@/components/plugins/PluginSlotRenderer';
import {
  DocumentPreviewModal,
  FileKindIcon,
  VideoDurationPill,
  detectDocumentPreviewKind,
} from './AttachmentPreview';

const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB chunks for concurrent binary upload
const UPLOAD_CONCURRENCY = 4;
const MAX_MEDIA_ATTACHMENTS = 6;
const MAX_TOTAL_ATTACHMENTS = 20;
const VIDEO_EXT = /\.(mp4|mov|webm|mkv|avi|m4v|mpeg|mpg|ogv)$/i;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|svg|heic|ico)$/i;

export interface ComposerEmojiShortcode {
  code: string;
  emoji: string;
  keywords: string;
}

export const COMPOSER_EMOJI_SHORTCODES: ComposerEmojiShortcode[] = [
  { code: 'thumbsup', emoji: '👍', keywords: 'thumbsup +1 like yes approve' },
  { code: 'thumbsdown', emoji: '👎', keywords: 'thumbsdown -1 dislike no' },
  { code: 'heart', emoji: '❤️', keywords: 'heart love red like' },
  { code: 'fire', emoji: '🔥', keywords: 'fire hot lit flame' },
  { code: 'joy', emoji: '😂', keywords: 'joy laugh tears haha lol' },
  { code: 'smile', emoji: '😄', keywords: 'smile happy grin' },
  { code: 'rocket', emoji: '🚀', keywords: 'rocket launch ship deploy' },
  { code: 'tada', emoji: '🎉', keywords: 'tada party celebrate congrats' },
  { code: 'clap', emoji: '👏', keywords: 'clap applause bravo' },
  { code: 'pray', emoji: '🙏', keywords: 'pray please thanks' },
  { code: '100', emoji: '💯', keywords: '100 hundred perfect' },
  { code: 'thinking', emoji: '🤔', keywords: 'thinking hmm question' },
  { code: 'eyes', emoji: '👀', keywords: 'eyes look watching' },
  { code: 'check', emoji: '✅', keywords: 'check white_check_mark done ok' },
  { code: 'x', emoji: '❌', keywords: 'x cross cancel wrong' },
  { code: 'star', emoji: '⭐', keywords: 'star favorite' },
  { code: 'sparkles', emoji: '✨', keywords: 'sparkles magic shine' },
  { code: 'bulb', emoji: '💡', keywords: 'bulb idea light' },
  { code: 'wave', emoji: '👋', keywords: 'wave hello hi bye' },
  { code: 'coffee', emoji: '☕', keywords: 'coffee tea break' },
  ...EMOJI_CATALOG.map((item) => ({
    code: item.keywords.split(/\s+/)[0] || item.emoji,
    emoji: item.emoji,
    keywords: item.keywords,
  })),
].filter((item, idx, arr) => arr.findIndex((x) => x.emoji === item.emoji) === idx);

export type ComposerTrigger =
  | { kind: 'mention'; query: string; startIndex: number; endIndex: number }
  | { kind: 'slash'; query: string; startIndex: number; endIndex: number }
  | { kind: 'emoji'; query: string; startIndex: number; endIndex: number };

/** Caret-aware trigger scanner operating on `text.slice(0, caret)`. */
export function scanComposerTrigger(text: string, caret: number): ComposerTrigger | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);

  const mentionMatch = /(^|\s)(@[^\s@]*)$/.exec(before);
  if (mentionMatch) {
    const token = mentionMatch[2]!;
    return {
      kind: 'mention',
      query: token.slice(1).toLowerCase(),
      startIndex: safeCaret - token.length,
      endIndex: safeCaret,
    };
  }

  const slashMatch = /(^|\s)(\/[^\s/]*)$/.exec(before);
  if (slashMatch) {
    const token = slashMatch[2]!;
    return {
      kind: 'slash',
      query: token.toLowerCase(),
      startIndex: safeCaret - token.length,
      endIndex: safeCaret,
    };
  }

  const emojiMatch = /(^|\s)(:[a-zA-Z0-9_+-]+)$/.exec(before);
  if (emojiMatch) {
    const token = emojiMatch[2]!;
    return {
      kind: 'emoji',
      query: token.slice(1).toLowerCase(),
      startIndex: safeCaret - token.length,
      endIndex: safeCaret,
    };
  }

  return null;
}

/** Finds an atomic `@BotName`, `@everyone`, `@所有人`, or `/command` token ending right at `caret` for Backspace deletion. */
export function findAtomicChipRangeBeforeCaret(
  text: string,
  caret: number,
  validMentionNames: readonly string[],
  validCommands: readonly string[],
): { start: number; end: number } | null {
  if (caret <= 0 || caret > text.length) return null;
  const before = text.slice(0, caret);
  const trailingSpace = before.endsWith(' ') ? 1 : 0;
  const trimmedEnd = before.slice(0, before.length - trailingSpace);
  if (!trimmedEnd) return null;

  for (const name of ['everyone', '所有人', ...validMentionNames]) {
    const tok = `@${name}`;
    if (trimmedEnd.toLowerCase().endsWith(tok.toLowerCase())) {
      const start = trimmedEnd.length - tok.length;
      if (start === 0 || /[\s(\[【"'「（]/.test(trimmedEnd[start - 1]!)) {
        return { start, end: caret };
      }
    }
  }

  for (const cmd of validCommands) {
    const tok = cmd.startsWith('/') ? cmd : `/${cmd}`;
    if (trimmedEnd.toLowerCase().endsWith(tok.toLowerCase())) {
      const start = trimmedEnd.length - tok.length;
      if (start === 0 || /\s/.test(trimmedEnd[start - 1]!)) {
        return { start, end: caret };
      }
    }
  }

  return null;
}

export const COMPLETION_MIN_CHARS = 2;
export const COMPLETION_DEBOUNCE_MS = 350;
export const COMPLETION_LRU_MAX = 60;
const POST_TURN_SETTLE_MS = 1200;
const MIN_PREFETCH_INTERVAL_MS = 4000;
const RECENT_SENT_TTL_MS = 10 * 60 * 1000;

/** Bounded 60-entry LRU cache for inline ghost completions. */
export class CompletionLruCache {
  private map = new Map<string, string>();
  constructor(private readonly maxEntries = COMPLETION_LRU_MAX) {}

  get(key: string): string | undefined {
    const val = this.map.get(key);
    if (val === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: string, value: string): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}

export const inlineCompletionCache = new CompletionLruCache(COMPLETION_LRU_MAX);

export interface SuggestionChipItem {
  kind: 'phrase' | 'ai' | 'frequent';
  text: string;
}

function suggestionsDismissKey(hostId: string | null, agentId: string): string {
  return `rb:${hostId ?? 'default'}:suggestionsDismissedAt:${agentId}`;
}

export function readSuggestionsDismissedAt(hostId: string | null, agentId: string): number {
  try {
    const raw = localStorage.getItem(suggestionsDismissKey(hostId, agentId));
    const n = raw ? Number(raw) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

export function writeSuggestionsDismissedAt(
  hostId: string | null,
  agentId: string,
  timestampMs: number,
): void {
  try {
    if (timestampMs > 0) {
      localStorage.setItem(suggestionsDismissKey(hostId, agentId), String(timestampMs));
    } else {
      localStorage.removeItem(suggestionsDismissKey(hostId, agentId));
    }
  } catch {
    // ignore
  }
}

export function buildRunningSuggestionChips(
  lang: import('@/lib/i18n').Lang,
  _opts?: { activeToolName?: string; elapsedSec?: number },
): SuggestionChipItem[] {
  if (isSimplifiedChinese(lang)) {
    return [
      { kind: 'phrase', text: '进展如何' },
      { kind: 'phrase', text: '换个快办法' },
      { kind: 'phrase', text: '先给目前结论' },
      { kind: 'phrase', text: '停一下' },
    ];
  }
  return [
    { kind: 'phrase', text: 'Progress update' },
    { kind: 'phrase', text: 'Try a faster way' },
    { kind: 'phrase', text: 'Share current findings' },
    { kind: 'phrase', text: 'Stop' },
  ];
}

function buildSuggestionChips(
  res: SuggestionsResponse,
  recentSentTexts: Set<string>,
): SuggestionChipItem[] {
  if (!res.enabled) return [];
  const chips: SuggestionChipItem[] = [];
  const seen = new Set<string>();
  const pushChip = (kind: SuggestionChipItem['kind'], raw: string) => {
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text) return;
    const norm = text.toLowerCase();
    if (seen.has(norm)) return;
    if (kind !== 'phrase' && recentSentTexts.has(norm)) return;
    seen.add(norm);
    chips.push({ kind, text });
  };

  for (const p of res.quickPhrases ?? []) pushChip('phrase', p.text);
  for (const s of (res.aiSuggestions ?? []).slice(0, 3)) pushChip('ai', s);
  for (const f of res.frequentSuggestions ?? []) pushChip('frequent', f);

  if (chips.length === 0 && Array.isArray(res.items) && res.items.length > 0) {
    for (const item of res.items) {
      pushChip(item.type === 'phrase' ? 'phrase' : item.type === 'frequent' ? 'frequent' : 'ai', item.text);
    }
  }
  if (chips.length === 0 && Array.isArray(res.suggestions)) {
    for (const s of res.suggestions) pushChip('ai', s);
  }
  return chips.slice(0, 8);
}

// Track recently sent phrases per agent to avoid suggesting what the user just sent
const recentSentByAgent = new Map<string, Array<{ text: string; at: number }>>();

function recordRecentSent(agentId: string, text: string): void {
  const norm = text.trim().toLowerCase();
  if (!norm) return;
  const now = Date.now();
  const prev = (recentSentByAgent.get(agentId) ?? []).filter(
    (item) => now - item.at < RECENT_SENT_TTL_MS,
  );
  prev.push({ text: norm, at: now });
  recentSentByAgent.set(agentId, prev.slice(-20));
}

function getRecentSentSet(agentId: string): Set<string> {
  const now = Date.now();
  const active = (recentSentByAgent.get(agentId) ?? []).filter(
    (item) => now - item.at < RECENT_SENT_TTL_MS,
  );
  recentSentByAgent.set(agentId, active);
  return new Set(active.map((i) => i.text));
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

function readBlobAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsArrayBuffer(blob);
  });
}

interface ComposerProps {
  agent: AgentSummary;
  compact?: boolean;
  attachPopoverPlacement?: 'up' | 'down';
  onAttachOpenChange?: (open: boolean) => void;
  placeholderOverride?: string;
  onBeforeSend?: () => void;
  onSent?: () => void;
  onTabCycleBot?: (delta: 1 | -1) => void;
  onRemoveAttachment?: (attId: string) => void;
  onRequestFresh?: () => void;
}

const EMPTY_DRAFT: AgentDraft = { text: '', attachments: [], updatedAt: 0 };
const EMPTY_OPTIMISTIC: never[] = [];
const EMPTY_ROSTER_AGENTS: AgentSummary[] = [];

export function mergeDictationDraft(base: string, spoken: string): string {
  const cleanSpoken = spoken.trim();
  if (!cleanSpoken) return base;
  return base.trim() ? `${base.trimEnd()} ${cleanSpoken}` : cleanSpoken;
}

const ComposerInner: React.FC<ComposerProps> = ({
  agent,
  compact = false,
  attachPopoverPlacement = 'up',
  onAttachOpenChange,
  placeholderOverride,
  onBeforeSend,
  onSent,
  onTabCycleBot,
  onRemoveAttachment,
  onRequestFresh,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const hostId = useSessionStore((s) => s.hostId);
  const hostBotColorFlag = useSessionStore(
    (s) =>
      (s.hostSettings as { botColorInChatEnabled?: boolean } | null | undefined)
        ?.botColorInChatEnabled,
  );
  const botColorInChatEnabled = useUiStore((s) => s.botColorInChatEnabled);
  const effectiveBotColorInChat =
    hostBotColorFlag !== undefined ? hostBotColorFlag : botColorInChatEnabled;
  const composerQuoteAccent =
    !agent.isGroup && effectiveBotColorInChat
      ? resolveAvatarColorHex((agent as { avatarColor?: string }).avatarColor, agent.id)
      : undefined;
  const draft = useChatStore((s) => s.draftByAgent[agent.id] ?? EMPTY_DRAFT);
  const sending = useOutboxStore((s) => !!draft.clientNonce && s.pendingKeys.has(promptKey(agent.id, draft.clientNonce)));
  const failed = useOutboxStore((s) => draft.clientNonce
    ? s.items.find((item) => item.agentId === agent.id && item.clientNonce === draft.clientNonce)
    : undefined);
  const setDraftText = useChatStore((s) => s.setDraftText);
  const setQuote = useChatStore((s) => s.setQuote);
  const addDraftAttachment = useChatStore((s) => s.addDraftAttachment);
  const updateDraftAttachment = useChatStore((s) => s.updateDraftAttachment);
  const removeDraftAttachment = useChatStore((s) => s.removeDraftAttachment);
  const reorderDraftAttachments = useChatStore((s) => s.reorderDraftAttachments);
  const flushDraftSave = useChatStore((s) => s.flushDraftSave);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const interruptRun = useChatStore((s) => s.interruptRun);
  const [caretPos, setCaretPos] = useState(draft.text.length);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
  const activeTrigger = useMemo(() => {
    const effectiveCaret = Math.min(caretPos, draft.text.length);
    const trig = scanComposerTrigger(draft.text, effectiveCaret);
    if (!trig) return null;
    const key = `${trig.kind}:${trig.startIndex}:${trig.query}`;
    if (dismissedTriggerKey === key) return null;
    return trig;
  }, [caretPos, draft.text, dismissedTriggerKey]);
  const mentionQuery = activeTrigger?.kind === 'mention' ? activeTrigger.query : null;
  const slashQuery = activeTrigger?.kind === 'slash' ? activeTrigger.query : null;
  const emojiQuery = activeTrigger?.kind === 'emoji' ? activeTrigger.query : null;
  const mentionPopoverOpen = mentionQuery !== null;
  const hasStandaloneAt = /(?:^|[\s(\[【"'「（])@/.test(draft.text);
  const mentionAgentsKey = useRosterStore((s) => {
    if (!mentionPopoverOpen) return '';
    return s.agents
      .map((a) => {
        const raw = a as { avatarStyle?: string; avatarShape?: string; avatarColor?: string };
        return `${a.id}\0${a.name}\0${a.isGroup ? 1 : 0}\0${raw.avatarStyle ?? ''}\0${raw.avatarShape ?? ''}\0${raw.avatarColor ?? ''}\0${a.avatarUrl ?? ''}\0${a.avatarDataUrl ?? ''}`;
      })
      .join('\x01');
  });
  const mentionHighlightNamesKey = useRosterStore((s) => {
    if (!hasStandaloneAt) return '';
    if (agent.isGroup) {
      const memberSet = agent.memberIds?.length ? new Set(agent.memberIds) : null;
      if (!memberSet) return '';
      return s.agents
        .filter((a) => memberSet.has(a.id) && a.name)
        .map((a) => a.name)
        .join('\0');
    }
    return s.agents
      .filter((a) => !a.isGroup && a.id !== agent.id && a.name)
      .map((a) => a.name)
      .join('\0');
  });
  const agents = useMemo(
    () => (mentionPopoverOpen ? useRosterStore.getState().agents : EMPTY_ROSTER_AGENTS),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mentionPopoverOpen, mentionAgentsKey],
  );
  const {
    hasEntries,
    lastEntryId,
    lastEntryTs,
    lastEntryStreaming,
    settledEntrySignature,
  } = useChatStore(
    useShallow((s) => {
      const list = s.entriesByAgent[agent.id];
      if (!list || list.length === 0) {
        return {
          hasEntries: false,
          lastEntryId: undefined,
          lastEntryTs: 0,
          lastEntryStreaming: false,
          settledEntrySignature: '',
        };
      }
      const last = list[list.length - 1]!;
      const rec = last as {
        content?: unknown;
        editedAtMs?: unknown;
        isStreaming?: unknown;
        streaming?: unknown;
        message?: { content?: unknown };
      };
      const streaming = Boolean(rec.isStreaming || rec.streaming);
      let sig = '';
      if (last.id) {
        if (streaming) {
          sig = `${last.id}|streaming`;
        } else {
          const content =
            typeof rec.content === 'string'
              ? rec.content
              : typeof rec.message?.content === 'string'
                ? rec.message.content
                : '';
          const editedAt = Number(rec.editedAtMs ?? 0);
          sig = `${last.id}|idle|${editedAt}|${content.length}:${content.slice(-64)}`;
        }
      }
      return {
        hasEntries: true,
        lastEntryId: last.id,
        lastEntryTs: last.timestampMs ?? 0,
        lastEntryStreaming: streaming,
        settledEntrySignature: sig,
      };
    }),
  );
  const hasSendingOptimistic = useChatStore((s) =>
    (s.optimisticByAgent[agent.id] ?? EMPTY_OPTIMISTIC).some((o) => o.status === 'sending'),
  );

  const setPendingJumpEntryId = useUiStore((s) => s.setPendingJumpEntryId);
  const setComposerSuggestionsVisible = useUiStore((s) => s.setComposerSuggestionsVisible);
  const suggestionsDisplayStyle = useUiStore((s) => s.suggestionsDisplayStyle);
  const setSuggestionsDisplayStyle = useUiStore((s) => s.setSuggestionsDisplayStyle);
  const openLightbox = useUiStore((s) => s.openLightbox);
  const voiceCallAgentId = useUiStore((s) => s.voiceCallAgentId);
  const setVoiceCallAgentId = useUiStore((s) => s.setVoiceCallAgentId);
  const setVoiceCallMeta = useUiStore((s) => s.setVoiceCallMeta);
  const pendingComposerQuote = useUiStore((s) => s.pendingComposerQuote);
  const setPendingComposerQuote = useUiStore((s) => s.setPendingComposerQuote);
  const pushToast = useUiStore((s) => s.pushToast);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fullscreenTextareaRef = useRef<HTMLTextAreaElement>(null);
  const prevFullscreenOpenRef = useRef<boolean>(false);
  useEffect(() => {
    if (!pendingComposerQuote) return;
    const merged = draft.text ? `${draft.text}\n${pendingComposerQuote}` : pendingComposerQuote;
    setDraftText(agent.id, merged);
    setPendingComposerQuote(null);
    textareaRef.current?.focus({ preventScroll: true });
  }, [pendingComposerQuote, agent.id, draft.text, setDraftText, setPendingComposerQuote]);

  const quoteFocusKey = draft.quote ? `${draft.quote.entryId}\0${draft.quote.excerpt}` : undefined;
  const prevQuoteFocusKeyRef = useRef<string | undefined>(quoteFocusKey);
  useEffect(() => {
    if (quoteFocusKey && quoteFocusKey !== prevQuoteFocusKeyRef.current) {
      requestAnimationFrame(() => {
        textareaRef.current?.focus({ preventScroll: true });
      });
    }
    prevQuoteFocusKeyRef.current = quoteFocusKey;
  }, [quoteFocusKey]);
  const mirrorOverlayRef = useRef<HTMLDivElement>(null);
  const ghostOverlayRef = useRef<HTMLDivElement>(null);
  const lastTextareaHeightRef = useRef<number | null>(null);
  const attachContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const completionAbortRef = useRef<AbortController | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const dictationRawStreamRef = useRef<MediaStream | null>(null);
  const dictationRafRef = useRef<number | null>(null);
  const dictationBoostCleanupRef = useRef<(() => void) | null>(null);
  const dictationBoostPausedRef = useRef<{ current: boolean } | null>(null);
  const dictationCancelledRef = useRef(false);
  const dictationStoppedRef = useRef(false);
  const dictationAutoSendRef = useRef(false);
  const dictationSessionIdRef = useRef(0);
  const dictationBaseDraftRef = useRef('');
  const dictationPartialInFlightRef = useRef(false);
  const dictationLastPartialAtRef = useRef(0);
  const dictationLastPartialBytesRef = useRef(0);
  const dictationLastPartialTextRef = useRef('');
  const dictationPausedRef = useRef(false);
  const lastDictationBlobRef = useRef<Blob | null>(null);
  const attachmentFilesRef = useRef<Map<string, File>>(new Map());
  const createdObjectUrlsRef = useRef<Map<string, string>>(new Map());
  const uploadAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const unmountedRef = useRef(false);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerHoldRef = useRef<{ startX: number; startY: number; active: boolean } | null>(null);
  const suppressNextMicClickRef = useRef(false);
  const dragIdxRef = useRef<number | null>(null);
  const lastPrefetchAtRef = useRef<number>(0);
  const wasRunningRef = useRef<boolean>(false);
  const suggestionsBarSwipeRef = useRef<{ startX: number; startY: number; active: boolean } | null>(null);
  const rowSwipeRef = useRef<{ idx: number; startX: number; startY: number; swiped: boolean } | null>(null);
  const suggestionsScrollRef = useRef<HTMLDivElement | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressTriggeredRef = useRef(false);
  const hoverPreviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewOpenedByHoverRef = useRef(false);
  const stripDragRef = useRef<{ active: boolean; startX: number; scrollLeft: number; dragged: boolean } | null>(null);
  const suggestionsReqSeqRef = useRef(0);
  const suggestionsSourceRef = useRef<string>('');
  const inFlightSuggestionKeyRef = useRef<string | null>(null);

  const [attachOpen, setAttachOpen] = useState(false);
  const [teachPanelOpen, setTeachPanelOpen] = useState(false);

  useEffect(() => {
    onAttachOpenChange?.(attachOpen);
  }, [attachOpen, onAttachOpenChange]);
  const [activeMenuIndex, setActiveMenuIndex] = useState(0);
  const [showExpandToggle, setShowExpandToggle] = useState(false);
  const [fullscreenEditorOpen, setFullscreenEditorOpen] = useState(false);
  const [stagedDocPreview, setStagedDocPreview] = useState<{
    name: string;
    mimeType?: string;
    path?: string;
    file?: File;
  } | null>(null);
  const [videoMetaMap, setVideoMetaMap] = useState<
    Record<string, { blobUrl: string; posterUrl?: string; durationSec?: number }>
  >({});

  // Dismiss `+` attach popover on outside click or Escape
  useEffect(() => {
    if (!attachOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (attachContainerRef.current && !attachContainerRef.current.contains(e.target as Node)) {
        setAttachOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAttachOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [attachOpen]);
  const [dictating, setDictating] = useState(false);
  const [dictationPaused, setDictationPaused] = useState(false);
  const [dictationLocked, setDictationLocked] = useState(false);
  const [holdSlideCancel, setHoldSlideCancel] = useState(false);
  const [dictationElapsedSec, setDictationElapsedSec] = useState(0);
  const [dictationTranscribing, setDictationTranscribing] = useState(false);
  const [dictationError, setDictationError] = useState<string | null>(null);
  const [dictationLevels, setDictationLevels] = useState<number[]>(() =>
    Array.from({ length: 16 }, () => 0.25),
  );
  const [composerFocused, setComposerFocused] = useState(false);
  const [ghostCompletion, setGhostCompletion] = useState('');
  const ghostBaseTextRef = useRef('');
  const draftTextRef = useRef(draft.text);
  draftTextRef.current = draft.text;
  const [dismissedGhostForText, setDismissedGhostForText] = useState<string | null>(null);
  const [isComposing, setIsComposing] = useState(false);
  const [caretAtEnd, setCaretAtEnd] = useState(true);
  const [suggestions, setSuggestions] = useState<SuggestionChipItem[]>([]);
  // Kept in the UI store (sync from Settings panel + fetchSuggestions) so the flags survive
  // Composer unmounts/remounts — e.g. opening Settings while a bot is streaming.
  const runningChipsEnabled = useUiStore((s) => s.runningChipsEnabled);
  const setRunningChipsEnabled = useUiStore((s) => s.setRunningChipsEnabled);
  // Master switch from host settings (`enabled`): when false, no suggestion surface renders at all.
  const suggestionsEnabled = useUiStore((s) => s.suggestionsEnabled);
  const setSuggestionsEnabled = useUiStore((s) => s.setSuggestionsEnabled);
  const [completionCandidates, setCompletionCandidates] = useState<string[]>([]);
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);
  const [suggestionsRefreshing, setSuggestionsRefreshing] = useState(false);
  const [suggestionsShimmerVisible, setSuggestionsShimmerVisible] = useState(false);
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false);
  const [suggestionsSuppressed, setSuggestionsSuppressed] = useState(false);
  const [removedSuggestionTexts, setRemovedSuggestionTexts] = useState<string[]>([]);
  const [filledUndoState, setFilledUndoState] = useState<{ previousText: string; filledText: string } | null>(null);
  const [activeSuggestionIndex, setActiveSuggestionIndex] = useState(-1);
  const [previewChip, setPreviewChip] = useState<SuggestionChipItem | null>(null);
  const [suggestionsOverflow, setSuggestionsOverflow] = useState<{
    left: boolean;
    right: boolean;
    any: boolean;
  }>({ left: false, right: false, any: false });
  const [runningChipsDismissed, setRunningChipsDismissed] = useState(false);
  const [steerAckText, setSteerAckText] = useState<string | null>(null);
  const steerAckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressNextFocusRestoreRef = useRef(false);
  const [dragOverComposer, setDragOverComposer] = useState(false);
  const { runtime: pluginRuntime } = usePluginRuntime(agent.id, { trackLoading: false });
  const [legacyPluginCommands, setLegacyPluginCommands] = useState<
    Array<{ cmd: string; desc: string; pluginId?: string; actionId?: string; insertText?: string }>
  >([]);

  const isRunning = agent.isRunning || agent.isComposingMessage;
  const hasUploading = draft.attachments.some((a) => a.status === 'uploading');
  const canSend =
    !hasUploading &&
    (draft.text.trim().length > 0 || draft.attachments.some((a) => a.status === 'ready'));

  const revokeAttachmentObjectUrl = useCallback((attId: string) => {
    const url = createdObjectUrlsRef.current.get(attId);
    if (url && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
    createdObjectUrlsRef.current.delete(attId);
  }, []);

  const revokeAllAttachmentObjectUrls = useCallback((clearMeta = false) => {
    if (typeof URL.revokeObjectURL === 'function') {
      for (const url of createdObjectUrlsRef.current.values()) {
        URL.revokeObjectURL(url);
      }
    }
    createdObjectUrlsRef.current.clear();
    if (clearMeta) {
      setVideoMetaMap({});
    }
  }, []);

  const getLiveDraftAttachmentIds = useCallback((): Set<string> => {
    const liveIds = new Set<string>();
    const allDrafts = useChatStore.getState().draftByAgent;
    for (const d of Object.values(allDrafts)) {
      for (const a of d.attachments) {
        liveIds.add(a.id);
      }
    }
    return liveIds;
  }, []);

  const pruneStaleAttachmentRefs = useCallback(() => {
    const liveIds = getLiveDraftAttachmentIds();
    for (const attId of Array.from(createdObjectUrlsRef.current.keys())) {
      if (!liveIds.has(attId)) {
        revokeAttachmentObjectUrl(attId);
      }
    }
    for (const attId of Array.from(attachmentFilesRef.current.keys())) {
      if (!liveIds.has(attId)) {
        attachmentFilesRef.current.delete(attId);
      }
    }
    setVideoMetaMap((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((id) => liveIds.has(id))) return prev;
      const next: typeof prev = {};
      for (const id of keys) {
        if (liveIds.has(id)) next[id] = prev[id]!;
      }
      return next;
    });
  }, [getLiveDraftAttachmentIds, revokeAttachmentObjectUrl]);

  const stopActiveDictationResources = useCallback(() => {
    dictationCancelledRef.current = true;
    dictationStoppedRef.current = true;
    dictationAutoSendRef.current = false;
    dictationSessionIdRef.current += 1;
    dictationPausedRef.current = false;
    dictationPartialInFlightRef.current = false;
    if (dictationRafRef.current !== null) {
      cancelAnimationFrame(dictationRafRef.current);
      dictationRafRef.current = null;
    }
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        // ignore recorder stop errors
      }
    }
    dictationBoostCleanupRef.current?.();
    dictationBoostCleanupRef.current = null;
    dictationBoostPausedRef.current = null;
    if (dictationRawStreamRef.current) {
      dictationRawStreamRef.current.getTracks().forEach((t) => t.stop());
      dictationRawStreamRef.current = null;
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      currentAgentRef.current = null;
      stopActiveDictationResources();
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      for (const ctrl of uploadAbortControllersRef.current.values()) {
        ctrl.abort();
      }
      uploadAbortControllersRef.current.clear();
      revokeAllAttachmentObjectUrls(false);
      attachmentFilesRef.current.clear();
    };
  }, [revokeAllAttachmentObjectUrls, stopActiveDictationResources]);

  const currentAgentRef = useRef<string | null>(agent.id);
  const agentSwitchSeqRef = useRef(0);
  if (currentAgentRef.current !== agent.id) {
    currentAgentRef.current = agent.id;
    agentSwitchSeqRef.current += 1;
  }
  useEffect(() => {
    setSteerAckText(null);
    suppressNextMicClickRef.current = false;
    return () => {
      if (steerAckTimerRef.current) clearTimeout(steerAckTimerRef.current);
      stopActiveDictationResources();
      if (!unmountedRef.current) {
        setDictating(false);
        setDictationPaused(false);
        setDictationLocked(false);
        setHoldSlideCancel(false);
        setDictationElapsedSec(0);
      }
    };
  }, [agent.id, stopActiveDictationResources]);

  useEffect(() => {
    pruneStaleAttachmentRefs();
  }, [draft.attachments, pruneStaleAttachmentRefs]);

  const submitDraft = useCallback(async (text: string) => {
    const trimmedCmd = text.trim().toLowerCase();
    if (trimmedCmd === '/fresh' && onRequestFresh) {
      setDraftText(agent.id, '');
      setGhostCompletion('');
      setActiveSuggestionIndex(-1);
      onRequestFresh();
      return;
    }
    setSteerAckText(null);
    setGhostCompletion('');
    setDismissedGhostForText(null);
    setFilledUndoState(null);
    setActiveSuggestionIndex(-1);
    onBeforeSend?.();
    if (!(await sendMessage(agent.id))) return;
    pruneStaleAttachmentRefs();
    recordRecentSent(agent.id, text);
    if (currentAgentRef.current !== agent.id) return;
    if (isRunning && text.trim().length > 0) {
      setSteerAckText(bi('已收到，将在下一步处理', 'Received — applying next step', lang));
      if (steerAckTimerRef.current) clearTimeout(steerAckTimerRef.current);
      steerAckTimerRef.current = setTimeout(() => setSteerAckText(null), 3500);
    }
    onSent?.();
  }, [agent.id, isRunning, lang, pruneStaleAttachmentRefs, sendMessage, setDraftText, onBeforeSend, onRequestFresh, onSent]);

  const handleSend = useCallback(() => {
    if (canSend && !sending) void submitDraft(draft.text);
  }, [canSend, sending, submitDraft, draft.text]);

  const acceptGhostCompletion = useCallback(() => {
    if (!ghostCompletion) return;
    const merged = draft.text + ghostCompletion;
    setDraftText(agent.id, merged);
    setGhostCompletion('');
    setDismissedGhostForText(null);
    setCaretAtEnd(true);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(merged.length, merged.length);
      }
    });
  }, [ghostCompletion, draft.text, agent.id, setDraftText]);

  const syncCaretAtEnd = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const pos = el.selectionStart ?? el.value.length;
    setCaretPos((prev) => (prev === pos ? prev : pos));
    const atEnd = pos === el.value.length && el.selectionEnd === el.value.length;
    setCaretAtEnd((prev) => (prev === atEnd ? prev : atEnd));
    if (!atEnd) setGhostCompletion((prev) => (prev === '' ? prev : ''));
  }, []);

  const syncMirrorScrollTop = useCallback(() => {
    const el = textareaRef.current;
    const overlay = mirrorOverlayRef.current;
    const ghostEl = ghostOverlayRef.current;
    if (el && overlay) {
      overlay.scrollTop = el.scrollTop;
    }
    if (el && ghostEl) {
      ghostEl.scrollTop = el.scrollTop;
    }
  }, []);

  useEffect(() => {
    lastTextareaHeightRef.current = null;
  }, [agent.id]);

  // Desktop-only: auto-focus composer when switching Bots or clicking a Bot name,
  // unless a blocking modal/overlay is currently open.
  useEffect(() => {
    if (!isDesktopFocusEnvironment() || hasBlockingModalOpen()) return;
    const raf = requestAnimationFrame(() => {
      if (!hasBlockingModalOpen()) {
        suppressNextFocusRestoreRef.current = true;
        focusInputElement(textareaRef.current, { moveCaretToEnd: true });
        queueMicrotask(() => {
          suppressNextFocusRestoreRef.current = false;
        });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [agent.id]);

  useEffect(() => {
    const onFocusComposer = (ev: Event) => {
      const detail = (ev as CustomEvent<{ quoteText?: string }>).detail;
      const quoteText = typeof detail?.quoteText === 'string' ? detail.quoteText.trim() : '';
      if (quoteText) {
        const quoted = quoteText
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n');
        const current = useChatStore.getState().draftByAgent[agent.id]?.text ?? '';
        const nextText = current.trim() ? `${current}\n\n${quoted}\n\n` : `${quoted}\n\n`;
        useChatStore.getState().setDraftText(agent.id, nextText);
      } else if (!isDesktopFocusEnvironment() || hasBlockingModalOpen()) {
        return;
      }
      if (hasBlockingModalOpen()) return;
      requestAnimationFrame(() => {
        if (!hasBlockingModalOpen()) {
          suppressNextFocusRestoreRef.current = true;
          focusInputElement(textareaRef.current, { moveCaretToEnd: true });
          queueMicrotask(() => {
            suppressNextFocusRestoreRef.current = false;
          });
        }
      });
    };
    window.addEventListener(COMPOSER_FOCUS_EVENT, onFocusComposer);
    return () => window.removeEventListener(COMPOSER_FOCUS_EVENT, onFocusComposer);
  }, [agent.id]);

  useEffect(() => {
    const wasOpen = prevFullscreenOpenRef.current;
    prevFullscreenOpenRef.current = fullscreenEditorOpen;
    if (fullscreenEditorOpen) {
      const raf = requestAnimationFrame(() => {
        focusInputElement(fullscreenTextareaRef.current, { moveCaretToEnd: true });
      });
      return () => cancelAnimationFrame(raf);
    }
    if (wasOpen && isDesktopFocusEnvironment() && !hasBlockingModalOpen()) {
      const raf = requestAnimationFrame(() => {
        if (!hasBlockingModalOpen()) {
          focusInputElement(textareaRef.current, { moveCaretToEnd: true });
        }
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [fullscreenEditorOpen]);

  const prevTextMetricsRef = useRef<{ len: number; newlines: number }>({ len: 0, newlines: 0 });
  // Auto-grow textarea up to 240px without forcing synchronous reflow on every single-line keystroke
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const text = draft.text;
    const len = text.length;
    let newlines = 0;
    for (let i = 0; i < len; i += 1) {
      if (text.charCodeAt(i) === 10) newlines += 1;
    }
    const prevMetrics = prevTextMetricsRef.current;
    prevTextMetricsRef.current = { len, newlines };
    const shrank = len < prevMetrics.len || newlines < prevMetrics.newlines;
    const prevHeight = lastTextareaHeightRef.current;

    if (len === 0) {
      if (prevHeight !== 24) {
        el.style.height = 'auto';
        const nextHeight = Math.min(el.scrollHeight, 240);
        el.style.height = `${nextHeight}px`;
        lastTextareaHeightRef.current = nextHeight;
      }
      setShowExpandToggle((prev) => (prev ? false : prev));
      syncMirrorScrollTop();
      return;
    }

    if (shrank || prevHeight === null || el.scrollHeight > el.clientHeight) {
      const prevInline = el.style.height;
      el.style.height = 'auto';
      const nextHeight = Math.min(el.scrollHeight, 240);
      if (prevHeight === nextHeight && prevInline === `${nextHeight}px`) {
        el.style.height = prevInline;
      } else {
        el.style.height = `${nextHeight}px`;
        lastTextareaHeightRef.current = nextHeight;
      }
      const nextExpand = newlines + 1 >= 4 || el.scrollHeight >= 96;
      setShowExpandToggle((prev) => (prev === nextExpand ? prev : nextExpand));
    } else if (newlines + 1 >= 4) {
      setShowExpandToggle((prev) => (prev ? prev : true));
    }
    syncMirrorScrollTop();
  }, [agent.id, draft.text, fullscreenEditorOpen, syncMirrorScrollTop]);

  // 140ms shimmer grace period so fast suggestion responses never flash skeletons
  useEffect(() => {
    if (!suggestionsLoading) {
      setSuggestionsShimmerVisible(false);
      return;
    }
    const timer = setTimeout(() => {
      setSuggestionsShimmerVisible(true);
    }, 140);
    return () => clearTimeout(timer);
  }, [suggestionsLoading]);

  // Flush draft on unmount / switch
  useEffect(() => {
    return () => {
      flushDraftSave(agent.id);
    };
  }, [agent.id, flushDraftSave]);

  // Load suggestions on chat open / settled message / quote change, honoring persisted dismiss timestamp per (hostId, agentId)
  const quoteSignature = draft.quote ? `${draft.quote.entryId}|${draft.quote.excerpt}` : '';
  const suggestionFetchKey = `${agent.id}|${settledEntrySignature}|${quoteSignature}|${lang}`;
  const clientCacheKey = `${hostId ?? 'default'}|${suggestionFetchKey}`;
  const quotePayload = useMemo(
    () => (draft.quote ? [{ id: draft.quote.entryId, text: draft.quote.excerpt }] : undefined),
    [draft.quote?.entryId, draft.quote?.excerpt],
  );

  const fetchSuggestions = useCallback(
    (
      opts: { background?: boolean; refresh?: boolean; allowStale?: boolean; excludeSuggestions?: string[] },
      cancelledRef: { current: boolean },
    ) => {
      if (!opts.refresh && inFlightSuggestionKeyRef.current === suggestionFetchKey) {
        return;
      }
      const reqSeq = ++suggestionsReqSeqRef.current;
      const targetAgentId = agent.id;
      const activeKey = suggestionFetchKey;
      const activeCacheKey = clientCacheKey;
      const canAllowStale = Boolean(opts.allowStale && !opts.refresh && !quotePayload?.length);
      inFlightSuggestionKeyRef.current = activeKey;
      if (opts.refresh) {
        setSuggestionsRefreshing(true);
      } else if (!opts.background) {
        setSuggestionsLoading(true);
      }
      void api
        .getSuggestions({
          agentId: targetAgentId,
          ...(lastEntryId ? { lastEntryId } : {}),
          locale: lang,
          ...(quotePayload ? { quotes: quotePayload } : {}),
          ...(canAllowStale ? { allowStale: true } : {}),
          ...(opts.refresh ? { refresh: true } : {}),
          ...(opts.excludeSuggestions && opts.excludeSuggestions.length > 0
            ? { excludeSuggestions: opts.excludeSuggestions }
            : {}),
        })
        .then((res) => {
          if (cancelledRef.current || suggestionsReqSeqRef.current !== reqSeq || currentAgentRef.current !== targetAgentId) {
            return;
          }
          if (res.agentId && res.agentId !== targetAgentId) return;
          if (res.displayStyle === 'popover' || res.displayStyle === 'strip') {
            setSuggestionsDisplayStyle(res.displayStyle);
          }
          if (typeof res.runningChipsEnabled === 'boolean') {
            setRunningChipsEnabled(res.runningChipsEnabled);
          }
          if (res.enabled === false) {
            setSuggestionsEnabled(false);
            setSuggestions([]);
            setCompletionCandidates([]);
            setGhostCompletion('');
            return;
          }
          setSuggestionsEnabled(true);
          suggestionsSourceRef.current = res.source ?? '';
          setCompletionCandidates(Array.isArray(res.completionCandidates) ? res.completionCandidates : []);
          if (res.source === 'busy') {
            // Preserve quick phrases while busy; clear stale AI chips from prior turns
            const chips = buildSuggestionChips(res, getRecentSentSet(targetAgentId)).filter((c) => c.kind === 'phrase');
            setSuggestions(chips);
            return;
          }
          const chips = buildSuggestionChips(res, getRecentSentSet(targetAgentId));
          setSuggestions(chips);
          if (!res.stale && res.source === 'model') {
            setClientSuggestionsCache(activeCacheKey, res);
          }
          if (opts.refresh) setRemovedSuggestionTexts([]);
          if (chips.length > 0) setSuggestionsSuppressed(false);
          if (res.stale && res.refreshing) {
            setSuggestionsRefreshing(true);
            void api
              .getSuggestions({
                agentId: targetAgentId,
                ...(lastEntryId ? { lastEntryId } : {}),
                locale: lang,
              })
              .then((fresh) => {
                if (
                  cancelledRef.current ||
                  suggestionsReqSeqRef.current !== reqSeq ||
                  currentAgentRef.current !== targetAgentId
                ) {
                  return;
                }
                if (fresh.agentId && fresh.agentId !== targetAgentId) return;
                if (fresh.displayStyle === 'popover' || fresh.displayStyle === 'strip') {
                  setSuggestionsDisplayStyle(fresh.displayStyle);
                }
                if (typeof fresh.runningChipsEnabled === 'boolean') {
                  setRunningChipsEnabled(fresh.runningChipsEnabled);
                }
                if (fresh.enabled === false) {
                  setSuggestionsEnabled(false);
                  setSuggestions([]);
                  setCompletionCandidates([]);
                  setGhostCompletion('');
                  return;
                }
                setSuggestionsEnabled(true);
                suggestionsSourceRef.current = fresh.source ?? '';
                setCompletionCandidates(Array.isArray(fresh.completionCandidates) ? fresh.completionCandidates : []);
                if (fresh.source === 'model') {
                  setClientSuggestionsCache(activeCacheKey, fresh);
                }
                setSuggestions(buildSuggestionChips(fresh, getRecentSentSet(targetAgentId)));
              })
              .catch(() => undefined)
              .finally(() => {
                if (!cancelledRef.current && suggestionsReqSeqRef.current === reqSeq) {
                  setSuggestionsRefreshing(false);
                }
              });
          }
        })
        .catch(() => {
          if (!cancelledRef.current && suggestionsReqSeqRef.current === reqSeq && !opts.background && !opts.refresh) {
            setSuggestions([]);
          }
        })
        .finally(() => {
          if (inFlightSuggestionKeyRef.current === activeKey) {
            inFlightSuggestionKeyRef.current = null;
          }
          if (!cancelledRef.current && suggestionsReqSeqRef.current === reqSeq) {
            setSuggestionsLoading(false);
            setSuggestionsRefreshing(false);
          }
        });
    },
    [agent.id, clientCacheKey, lastEntryId, lang, quotePayload, setSuggestionsDisplayStyle, suggestionFetchKey],
  );

  // Clear stale suggestions immediately when switching Bot (and restore client cache if exact key matches)
  useEffect(() => {
    const cached = getClientSuggestionsCache(clientCacheKey);
    if (cached && cached.agentId === agent.id) {
      setSuggestions(buildSuggestionChips(cached, getRecentSentSet(agent.id)));
      setCompletionCandidates(Array.isArray(cached.completionCandidates) ? cached.completionCandidates : []);
      suggestionsSourceRef.current = cached.source ?? 'model';
    } else {
      setSuggestions([]);
      setCompletionCandidates([]);
      suggestionsSourceRef.current = '';
    }
    setRemovedSuggestionTexts([]);
    setFilledUndoState(null);
    setActiveSuggestionIndex(-1);
    setPreviewChip(null);
  }, [agent.id, clientCacheKey]);

  // Clear inline completion & client suggestion caches immediately when suggestion prompts/settings change
  useEffect(() => {
    const onSettingsChanged = (e: Event) => {
      inlineCompletionCache.clear();
      clearClientSuggestionsCache();
      // Apply the new settings immediately when the panel includes them in the event detail.
      const detail = (e as CustomEvent).detail as
        | { enabled?: boolean; runningChipsEnabled?: boolean; displayStyle?: string }
        | undefined;
      if (!detail) return;
      if (typeof detail.enabled === 'boolean') {
        setSuggestionsEnabled(detail.enabled);
        if (!detail.enabled) {
          setSuggestions([]);
          setCompletionCandidates([]);
          setGhostCompletion('');
        }
      }
      if (typeof detail.runningChipsEnabled === 'boolean') setRunningChipsEnabled(detail.runningChipsEnabled);
      if (detail.displayStyle === 'popover' || detail.displayStyle === 'strip') {
        setSuggestionsDisplayStyle(detail.displayStyle);
      }
    };
    window.addEventListener('rokbot:suggestions-settings-changed', onSettingsChanged);
    return () => window.removeEventListener('rokbot:suggestions-settings-changed', onSettingsChanged);
  }, [setSuggestionsDisplayStyle]);

  useEffect(() => {
    setSuggestionsSuppressed(false);
    setRemovedSuggestionTexts([]);
    setActiveSuggestionIndex(-1);
    setPreviewChip(null);
    const dismissedAt = readSuggestionsDismissedAt(hostId, agent.id);
    // Stay dismissed unless a newer message or quote arrived after dismissal
    const stillDismissed =
      !quoteSignature && dismissedAt > 0 && (lastEntryTs === 0 || lastEntryTs <= dismissedAt);
    setSuggestionsDismissed(stillDismissed);

    if (lastEntryStreaming) return;

    const cached = getClientSuggestionsCache(clientCacheKey);
    if (cached && cached.agentId === agent.id && !quoteSignature) {
      setSuggestions(buildSuggestionChips(cached, getRecentSentSet(agent.id)));
      setCompletionCandidates(Array.isArray(cached.completionCandidates) ? cached.completionCandidates : []);
      suggestionsSourceRef.current = cached.source ?? 'model';
      return;
    }

    const cancelledRef = { current: false };
    fetchSuggestions({ background: stillDismissed, allowStale: !quoteSignature }, cancelledRef);
    return () => {
      cancelledRef.current = true;
    };
  }, [agent.id, clientCacheKey, hostId, settledEntrySignature, quoteSignature, lastEntryTs, lastEntryStreaming, fetchSuggestions]);

  // Refresh suggestions after a Bot turn finishes (with full payload, never wiping with 202)
  useEffect(() => {
    const wasRunning = wasRunningRef.current;
    wasRunningRef.current = isRunning;
    if (!wasRunning && isRunning) {
      setRunningChipsDismissed(false);
      return;
    }
    if (!wasRunning || isRunning) return;
    setSteerAckText(null);

    const cancelledRef = { current: false };
    const timer = setTimeout(() => {
      const now = Date.now();
      if (now - lastPrefetchAtRef.current < MIN_PREFETCH_INTERVAL_MS) return;
      lastPrefetchAtRef.current = now;
      fetchSuggestions({ background: true }, cancelledRef);
    }, 450);

    return () => {
      cancelledRef.current = true;
      clearTimeout(timer);
    };
  }, [isRunning, fetchSuggestions]);

  // Load plugin commands for `/` menu
  useEffect(() => {
    void api
      .listPlugins()
      .then((res) => {
        const cmds: Array<{ cmd: string; desc: string }> = [
          { cmd: '/fresh', desc: bi('归档当前上下文并开启新话题', 'Archive context & start new topic', lang) },
          { cmd: '/compact', desc: bi('压缩上下文', 'Compact context', lang) },
        ];
        for (const m of res.machines ?? []) {
          for (const p of m.plugins ?? []) {
            if (p.enabled) {
              cmds.push({ cmd: `/${p.id}`, desc: p.name || p.description });
            }
          }
        }
        setLegacyPluginCommands(cmds);
      })
      .catch(() => {
        setLegacyPluginCommands([
          { cmd: '/fresh', desc: bi('归档当前上下文并开启新话题', 'Archive context & start new topic', lang) },
          { cmd: '/compact', desc: bi('压缩上下文', 'Compact context', lang) },
        ]);
      });
  }, [lang]);

  const pluginCommands = useMemo(() => {
    const map = new Map<
      string,
      { cmd: string; desc: string; pluginId?: string; actionId?: string; insertText?: string }
    >();
    for (const c of legacyPluginCommands) {
      map.set(c.cmd.toLowerCase(), c);
    }
    for (const sc of pluginRuntime?.slashCommands ?? []) {
      const cmd = sc.command.startsWith('/') ? sc.command : `/${sc.command}`;
      const desc =
        (bi(sc.description?.zh || sc.title?.zh || '', sc.description?.en || sc.title?.en || '', lang)) ||
        cmd;
      map.set(cmd.toLowerCase(), {
        cmd,
        desc,
        pluginId: sc.pluginId,
        actionId: sc.actionId,
        insertText: sc.insertText,
      });
    }
    return Array.from(map.values());
  }, [lang, legacyPluginCommands, pluginRuntime]);

  // Inline ghost completion: >= 2 chars, caret-at-end & !isComposing guards, 60-entry LRU cache
  useEffect(() => {
    completionAbortRef.current?.abort();
    const text = draft.text;
    if (
      !suggestionsEnabled ||
      isComposing ||
      !caretAtEnd ||
      text.trim().length < COMPLETION_MIN_CHARS ||
      text.endsWith('\n') ||
      dismissedGhostForText === text
    ) {
      setGhostCompletion('');
      return;
    }

    const cacheKey = `${agent.id}\0${lang}\0${text}`;
    const cached = inlineCompletionCache.get(cacheKey);
    if (cached !== undefined) {
      ghostBaseTextRef.current = text;
      setGhostCompletion(cached);
      return;
    }

    const timer = setTimeout(() => {
      const ctrl = new AbortController();
      completionAbortRef.current = ctrl;
      void api
        .getInlineCompletion({ agentId: agent.id, text, locale: lang }, ctrl.signal)
        .then((res) => {
          if (ctrl.signal.aborted || draftTextRef.current !== text) return;
          if (res.enabled && res.completion) {
            inlineCompletionCache.set(cacheKey, res.completion);
            ghostBaseTextRef.current = text;
            setGhostCompletion(res.completion);
          } else {
            inlineCompletionCache.set(cacheKey, '');
            setGhostCompletion('');
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setGhostCompletion('');
        });
    }, COMPLETION_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      completionAbortRef.current?.abort();
    };
  }, [agent.id, draft.text, lang, isComposing, caretAtEnd, dismissedGhostForText, suggestionsEnabled]);

  const groupMembers = useMemo(() => {
    if (!agent.isGroup || !agent.memberIds?.length) return [];
    const byId = new Map(agents.map((a) => [a.id, a]));
    return agent.memberIds
      .map((id) => byId.get(id))
      .filter((a): a is AgentSummary => Boolean(a));
  }, [agent.isGroup, agent.memberIds, agents]);

  type MentionCandidate =
    | { kind: 'everyone'; id: string; name: string; label: string }
    | { kind: 'agent'; id: string; name: string; agent: AgentSummary };

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (mentionQuery === null) return [];
    const matches = (a: AgentSummary) => a.name.toLowerCase().includes(mentionQuery);
    if (agent.isGroup) {
      const list: MentionCandidate[] = [];
      // Prepend @everyone ONLY when group has >= 2 members
      if (
        groupMembers.length >= 2 &&
        (!mentionQuery || 'everyone'.includes(mentionQuery) || '所有人'.includes(mentionQuery))
      ) {
        list.push({
          kind: 'everyone',
          id: 'everyone',
          name: 'everyone',
          label: bi('所有人', 'everyone', lang),
        });
      }
      // Scope group @ candidates strictly to group members
      for (const m of groupMembers.filter(matches)) {
        list.push({ kind: 'agent', id: m.id, name: m.name, agent: m });
      }
      return list.slice(0, 8);
    }
    // DM: exclude current DM agent itself
    return agents
      .filter((a) => !a.isGroup && a.id !== agent.id && matches(a))
      .slice(0, 6)
      .map((a) => ({ kind: 'agent' as const, id: a.id, name: a.name, agent: a }));
  }, [mentionQuery, agent.isGroup, agent.id, groupMembers, agents, lang]);

  const slashCandidates = useMemo(() => {
    if (slashQuery === null) return [];
    return pluginCommands.filter((c) => c.cmd.toLowerCase().startsWith(slashQuery)).slice(0, 8);
  }, [slashQuery, pluginCommands]);

  const emojiCandidates = useMemo(() => {
    if (emojiQuery === null) return [];
    return COMPOSER_EMOJI_SHORTCODES.filter(
      (item) =>
        item.code.toLowerCase().includes(emojiQuery) ||
        item.keywords.toLowerCase().includes(emojiQuery),
    ).slice(0, 8);
  }, [emojiQuery]);

  const activeMenuCount =
    mentionCandidates.length > 0
      ? mentionCandidates.length
      : slashCandidates.length > 0
        ? slashCandidates.length
        : emojiCandidates.length;

  useEffect(() => {
    setActiveMenuIndex(0);
  }, [activeTrigger?.kind, activeTrigger?.startIndex, activeTrigger?.query]);

  const replaceTriggerRange = useCallback(
    (replacement: string) => {
      if (!activeTrigger) return;
      const before = draft.text.slice(0, activeTrigger.startIndex);
      const after = draft.text.slice(activeTrigger.endIndex);
      const nextText = `${before}${replacement}${after}`;
      const nextCaret = before.length + replacement.length;
      setDraftText(agent.id, nextText);
      setCaretPos(nextCaret);
      setDismissedTriggerKey(null);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    },
    [activeTrigger, agent.id, draft.text, setDraftText],
  );

  const selectMentionCandidate = useCallback(
    (cand: MentionCandidate) => {
      replaceTriggerRange(`@${cand.name} `);
    },
    [replaceTriggerRange],
  );

  const selectSlashCandidate = useCallback(
    (c: (typeof pluginCommands)[number]) => {
      if (c.cmd.toLowerCase() === '/fresh' && onRequestFresh) {
        if (activeTrigger) {
          const before = draft.text.slice(0, activeTrigger.startIndex);
          const after = draft.text.slice(activeTrigger.endIndex);
          setDraftText(agent.id, `${before}${after}`.trim());
        } else {
          setDraftText(agent.id, '');
        }
        onRequestFresh();
        return;
      }
      if (c.pluginId && c.actionId) {
        if (activeTrigger) {
          const before = draft.text.slice(0, activeTrigger.startIndex);
          const after = draft.text.slice(activeTrigger.endIndex);
          setDraftText(agent.id, `${before}${after}`.trim());
        } else {
          setDraftText(agent.id, '');
        }
        void api
          .executePluginAction(c.pluginId, {
            actionId: c.actionId,
            agentId: agent.id,
          })
          .then((res) => {
            if (res.openWorkbenchTab) {
              useUiStore.getState().openWorkbenchTab(res.openWorkbenchTab.tabId, {
                ...(res.openWorkbenchTab.machineId ? { machineId: res.openWorkbenchTab.machineId } : {}),
                ...(res.openWorkbenchTab.conversationId
                  ? { conversationId: res.openWorkbenchTab.conversationId }
                  : {}),
                ...(res.openWorkbenchTab.prompt ? { prompt: res.openWorkbenchTab.prompt } : {}),
              });
            }
            if (res.insertText) {
              setDraftText(agent.id, res.insertText);
              setCaretPos(res.insertText.length);
            }
            if (res.toast) {
              pushToast(
                bi(res.toast.zh || res.toast.en || '', res.toast.en || res.toast.zh || '', lang),
                'success',
              );
            }
          })
          .catch((err) =>
            pushToast(err instanceof Error ? err.message : 'Action failed', 'danger'),
          );
        textareaRef.current?.focus({ preventScroll: true });
      } else if (c.insertText) {
        replaceTriggerRange(c.insertText);
      } else {
        replaceTriggerRange(`${c.cmd} `);
      }
    },
    [activeTrigger, agent.id, draft.text, lang, onRequestFresh, pushToast, replaceTriggerRange, setDraftText],
  );

  const selectEmojiCandidate = useCallback(
    (item: ComposerEmojiShortcode) => {
      replaceTriggerRange(`${item.emoji} `);
    },
    [replaceTriggerRange],
  );

  const uploadSingleAttachment = useCallback(
    async (attId: string, file: File, targetAgentId = agent.id) => {
      const uploadId = generateNonce();
      uploadAbortControllersRef.current.get(attId)?.abort();
      const abortController = new AbortController();
      let abortedByChunkError = false;
      uploadAbortControllersRef.current.set(attId, abortController);
      updateDraftAttachment(targetAgentId, attId, {
        status: 'uploading',
        uploadProgress: 0,
        error: undefined,
      });

      try {
        let committedPath: string | undefined;
        const totalSize = file.size;

        if (totalSize === 0) {
          const res = await api.uploadAttachment({
            agentId: targetAgentId,
            filename: file.name,
            bytesBase64: '',
          });
          if (abortController.signal.aborted) return;
          committedPath = res.path;
        } else {
          const desktopAttachments = getDesktopBridge()?.attachments;
          const USE_STAGE_THRESHOLD = 4 * 1024 * 1024;
          let stagedId: string | null = null;
          if (desktopAttachments && totalSize >= USE_STAGE_THRESHOLD) {
            try {
              const staged = await desktopAttachments.stageBlob(file, file.name, file.type || undefined);
              stagedId = staged.stageId;
            } catch {
              stagedId = null;
            }
          }
          try {
            if (abortController.signal.aborted) return;
            const offsets: number[] = [];
            for (let off = 0; off < totalSize; off += CHUNK_SIZE) {
              offsets.push(off);
            }
            let uploadedBytes = 0;
            const useRawBinary = totalSize > 512 * 1024 && !stagedId && api.canParallelBinaryUpload();
            let firstError: unknown = null;
            const sendChunkAt = async (chunkOffset: number) => {
              if (abortController.signal.aborted) return;
              const len = Math.min(totalSize - chunkOffset, CHUNK_SIZE);
              let buf: ArrayBuffer;
              if (stagedId && desktopAttachments) {
                const sliceBytes = await desktopAttachments.readChunk(stagedId, chunkOffset, len);
                buf = sliceBytes.slice().buffer;
              } else {
                const slice = file.slice(chunkOffset, chunkOffset + len);
                buf = await readBlobAsArrayBuffer(slice);
              }
              if (abortController.signal.aborted) return;
              const res = await api.uploadAttachmentChunk(
                {
                  agentId: targetAgentId,
                  uploadId,
                  filename: file.name,
                  offset: chunkOffset,
                  totalSize,
                  bytesBase64: useRawBinary ? '' : arrayBufferToBase64(buf),
                  ...(useRawBinary ? { rawBytes: new Uint8Array(buf) } : {}),
                },
                { signal: abortController.signal },
              );
              if (abortController.signal.aborted) return;
              uploadedBytes += buf.byteLength;
              updateDraftAttachment(targetAgentId, attId, {
                uploadProgress: Math.round((uploadedBytes / totalSize) * 100),
              });
              if (res.committedPath) committedPath = res.committedPath;
            };

            // Probe chunk 0 first so legacy Hosts (falling back to sequential JSON RPC) stay strictly ordered.
            await sendChunkAt(offsets[0]!);
            if (abortController.signal.aborted) return;
            if (offsets.length > 1) {
              const parallelBinary = useRawBinary && api.canParallelBinaryUpload();
              if (parallelBinary) {
                let cursor = 1;
                const workerCount = Math.min(UPLOAD_CONCURRENCY, offsets.length - 1);
                await Promise.allSettled(
                  Array.from({ length: workerCount }, async () => {
                    while (!abortController.signal.aborted && cursor < offsets.length) {
                      const idx = cursor;
                      cursor += 1;
                      try {
                        await sendChunkAt(offsets[idx]!);
                      } catch (err) {
                        if (firstError === null) firstError = err;
                        if (!abortController.signal.aborted) {
                          abortedByChunkError = true;
                          abortController.abort();
                        }
                        return;
                      }
                    }
                  }),
                );
                if (firstError !== null && (!abortController.signal.aborted || abortedByChunkError)) {
                  throw firstError;
                }
                if (abortController.signal.aborted) return;
              } else {
                for (let idx = 1; idx < offsets.length; idx += 1) {
                  if (abortController.signal.aborted) return;
                  await sendChunkAt(offsets[idx]!);
                }
              }
            }
          } finally {
            if (stagedId && desktopAttachments) {
              void desktopAttachments.release(stagedId).catch(() => undefined);
            }
          }
        }

        if (abortController.signal.aborted) return;
        attachmentFilesRef.current.delete(attId);
        updateDraftAttachment(targetAgentId, attId, {
          status: 'ready',
          uploadProgress: 100,
          committedPath,
          error: undefined,
        });
      } catch (err) {
        if (abortController.signal.aborted && !abortedByChunkError) return;
        updateDraftAttachment(targetAgentId, attId, {
          status: 'error',
          error: err instanceof Error ? err.message : 'Upload failed',
        });
        pushToast(bi(`上传失败: ${file.name}`, `Upload failed: ${file.name}`, lang), 'danger');
      } finally {
        if (uploadAbortControllersRef.current.get(attId) === abortController) {
          uploadAbortControllersRef.current.delete(attId);
        }
      }
    },
    [agent.id, lang, pushToast, updateDraftAttachment],
  );

  const handleUploadFilesRef = useRef<(files: FileList | File[] | null) => Promise<void>>(
    async () => undefined,
  );
  const dedupeFiles = (files: File[]): File[] => {
    const seen = new Set<string>();
    const out: File[] = [];
    for (const f of files) {
      const key = `${f.name}:${f.size}:${f.type}:${f.lastModified}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(f);
    }
    return out;
  };

  const handleUploadFiles = async (files: FileList | File[] | null) => {
    const fileArr = files ? dedupeFiles(Array.from(files)) : [];
    if (fileArr.length === 0) return;
    const targetAgentId = agent.id;
    const startSwitchSeq = agentSwitchSeqRef.current;
    setAttachOpen(false);
    const curAtts = useChatStore.getState().draftByAgent[targetAgentId]?.attachments ?? draft.attachments;
    let totalCount = curAtts.length;
    let mediaCount = curAtts.filter(
      (a) => a.mimeType.startsWith('image/') || a.mimeType.startsWith('video/') || IMAGE_EXT.test(a.name) || VIDEO_EXT.test(a.name),
    ).length;

    for (const file of fileArr) {
      if (
        unmountedRef.current ||
        currentAgentRef.current !== targetAgentId ||
        agentSwitchSeqRef.current !== startSwitchSeq
      ) {
        break;
      }
      if (totalCount >= MAX_TOTAL_ATTACHMENTS) {
        pushToast(
          bi(`最多添加 ${MAX_TOTAL_ATTACHMENTS} 个附件`, `Maximum ${MAX_TOTAL_ATTACHMENTS} attachments allowed`, lang),
          'warning',
        );
        break;
      }
      const isVideo = file.type.startsWith('video/') || VIDEO_EXT.test(file.name);
      const isImage = file.type.startsWith('image/') || IMAGE_EXT.test(file.name);
      if (isVideo || isImage) {
        if (mediaCount >= MAX_MEDIA_ATTACHMENTS) {
          pushToast(
            bi(`最多添加 ${MAX_MEDIA_ATTACHMENTS} 个照片或视频`, `Maximum ${MAX_MEDIA_ATTACHMENTS} photos or videos allowed`, lang),
            'warning',
          );
          continue;
        }
        mediaCount += 1;
      }

      totalCount += 1;
      const attId = generateNonce();
      let previewDataUrl: string | undefined;
      if (isImage && typeof URL.createObjectURL === 'function') {
        previewDataUrl = URL.createObjectURL(file);
        createdObjectUrlsRef.current.set(attId, previewDataUrl);
      } else if (isVideo && typeof URL.createObjectURL === 'function') {
        const blobUrl = URL.createObjectURL(file);
        createdObjectUrlsRef.current.set(attId, blobUrl);
        setVideoMetaMap((prev) => ({ ...prev, [attId]: { blobUrl } }));
        if (typeof document !== 'undefined') {
          const vid = document.createElement('video');
          vid.preload = 'metadata';
          vid.muted = true;
          vid.playsInline = true;
          vid.src = blobUrl;
          vid.onloadedmetadata = () => {
            if (unmountedRef.current || createdObjectUrlsRef.current.get(attId) !== blobUrl) return;
            const dur = Number.isFinite(vid.duration) ? vid.duration : undefined;
            setVideoMetaMap((prev) => ({
              ...prev,
              [attId]: { ...(prev[attId] ?? { blobUrl }), durationSec: dur },
            }));
            try {
              vid.currentTime = Math.min(0.2, (dur ?? 1) * 0.1);
            } catch {
              // ignore seek errors
            }
          };
          vid.onseeked = () => {
            if (!unmountedRef.current && createdObjectUrlsRef.current.get(attId) === blobUrl) {
              try {
                const canvas = document.createElement('canvas');
                canvas.width = 176;
                canvas.height = 176;
                const ctx = canvas.getContext('2d');
                if (ctx && vid.videoWidth > 0 && vid.videoHeight > 0) {
                  ctx.drawImage(vid, 0, 0, 176, 176);
                  const posterUrl = canvas.toDataURL('image/jpeg', 0.75);
                  setVideoMetaMap((prev) => ({
                    ...prev,
                    [attId]: { ...(prev[attId] ?? { blobUrl }), posterUrl },
                  }));
                }
              } catch {
                // ignore canvas errors
              }
            }
            vid.onloadedmetadata = null;
            vid.onseeked = null;
            vid.src = '';
          };
        }
      }

      const resolvedLocalPath = getDroppedFilePath(file);
      attachmentFilesRef.current.set(attId, file);
      addDraftAttachment(targetAgentId, {
        id: attId,
        name: file.name,
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
        ...(resolvedLocalPath ? { committedPath: resolvedLocalPath } : {}),
        previewDataUrl,
        uploadProgress: 0,
        status: 'uploading',
      });

      await uploadSingleAttachment(attId, file, targetAgentId);
    }
  };
  handleUploadFilesRef.current = handleUploadFiles;

  useEffect(() => {
    const onDroppedFiles = (ev: Event) => {
      const detail = (ev as CustomEvent<{ agentId?: string; files?: FileList | File[] | null }>).detail;
      if (detail?.agentId === agent.id && detail.files && detail.files.length > 0) {
        void handleUploadFilesRef.current(detail.files);
      }
    };
    window.addEventListener('rokbot:composer-drop-files', onDroppedFiles);
    return () => window.removeEventListener('rokbot:composer-drop-files', onDroppedFiles);
  }, [agent.id]);

  useEffect(() => {
    if (!dragOverComposer) return;
    const clear = () => setDragOverComposer(false);
    window.addEventListener('drop', clear, true);
    window.addEventListener('dragend', clear, true);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('drop', clear, true);
      window.removeEventListener('dragend', clear, true);
      window.removeEventListener('blur', clear);
    };
  }, [dragOverComposer]);

  // Dictation timer & live waveform visualizer
  useEffect(() => {
    if (!dictating || dictationPaused) return;
    const secTimer = setInterval(() => {
      setDictationElapsedSec((s) => s + 1);
    }, 1000);
    return () => clearInterval(secTimer);
  }, [dictating, dictationPaused]);

  const transcribeDictationBlob = async (blob: Blob, autoSend = false, sessionId?: number) => {
    if (unmountedRef.current) return;
    setDictationTranscribing(true);
    setDictationError(null);
    try {
      const b64 = arrayBufferToBase64(await readBlobAsArrayBuffer(blob));
      if (
        unmountedRef.current ||
        dictationCancelledRef.current ||
        (sessionId !== undefined && sessionId !== dictationSessionIdRef.current)
      ) {
        return;
      }
      const res = await api.transcribeAudio(b64, blob.type || 'audio/webm');
      if (
        unmountedRef.current ||
        dictationCancelledRef.current ||
        (sessionId !== undefined && sessionId !== dictationSessionIdRef.current)
      ) {
        return;
      }
      if (res.text) {
        const merged = mergeDictationDraft(dictationBaseDraftRef.current, res.text);
        setDraftText(agent.id, merged);
        if (autoSend && merged.trim()) {
          void submitDraft(merged);
        }
      }
      lastDictationBlobRef.current = null;
    } catch (err) {
      if (unmountedRef.current) return;
      const msg = err instanceof Error && err.message ? err.message : bi('语音识别失败', 'Transcription failed', lang);
      setDictationError(msg);
      pushToast(bi('语音识别失败', 'Transcription failed', lang), 'danger');
    } finally {
      if (!unmountedRef.current) {
        setDictationTranscribing(false);
      }
    }
  };

  const cancelDictation = () => {
    dictationCancelledRef.current = true;
    dictationStoppedRef.current = true;
    dictationAutoSendRef.current = false;
    dictationSessionIdRef.current += 1;
    dictationPausedRef.current = false;
    dictationPartialInFlightRef.current = false;
    if (dictationRafRef.current !== null) {
      cancelAnimationFrame(dictationRafRef.current);
      dictationRafRef.current = null;
    }
    setDictating(false);
    setDictationPaused(false);
    setDictationLocked(false);
    setHoldSlideCancel(false);
    setDictationElapsedSec(0);
    setDictationError(null);
    setDraftText(agent.id, dictationBaseDraftRef.current);
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
        return;
      } catch {
        // fall through to immediate cleanup
      }
    }
    if (dictationRafRef.current !== null) {
      cancelAnimationFrame(dictationRafRef.current);
      dictationRafRef.current = null;
    }
    dictationBoostCleanupRef.current?.();
    dictationBoostCleanupRef.current = null;
    dictationBoostPausedRef.current = null;
    if (dictationRawStreamRef.current) {
      dictationRawStreamRef.current.getTracks().forEach((t) => t.stop());
      dictationRawStreamRef.current = null;
    }
  };

  const toggleDictationPause = () => {
    const rec = recorderRef.current as (MediaRecorder & { pause?: () => void; resume?: () => void }) | null;
    if (!rec) return;
    if (dictationPaused) {
      rec.resume?.();
      dictationPausedRef.current = false;
      if (dictationBoostPausedRef.current) dictationBoostPausedRef.current.current = false;
      setDictationPaused(false);
    } else {
      rec.pause?.();
      dictationPausedRef.current = true;
      if (dictationBoostPausedRef.current) dictationBoostPausedRef.current.current = true;
      setDictationPaused(true);
    }
  };

  const startDictationRecording = async () => {
    if (dictating) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      const msg = bi('浏览器不支持录音', 'Microphone recording unavailable', lang);
      setDictationError(msg);
      pushToast(msg, 'warning');
      return;
    }
    setDictationError(null);
    setDictationElapsedSec(0);
    setDictationPaused(false);
    dictationCancelledRef.current = false;
    dictationStoppedRef.current = false;
    dictationPausedRef.current = false;
    dictationBaseDraftRef.current = draftTextRef.current;
    const sessionId = ++dictationSessionIdRef.current;
    dictationPartialInFlightRef.current = false;
    dictationLastPartialAtRef.current = 0;
    dictationLastPartialBytesRef.current = 0;
    dictationLastPartialTextRef.current = '';
    try {
      const micPref = readMicPreferences();
      const rawStream = await acquireMicStream('dictation', micPref);
      if (unmountedRef.current || dictationCancelledRef.current || sessionId !== dictationSessionIdRef.current) {
        rawStream.getTracks().forEach((t) => t.stop());
        return;
      }
      dictationRawStreamRef.current = rawStream;
      const boosted = createBoostedDictationRecorderStream(rawStream, micPref);
      dictationBoostCleanupRef.current = boosted.cleanup;
      dictationBoostPausedRef.current = boosted.isPausedRef;

      let recorder: MediaRecorder;
      const canProbeMime = typeof MediaRecorder.isTypeSupported === 'function';
      if (canProbeMime && MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) {
        try {
          recorder = new MediaRecorder(boosted.stream, {
            mimeType: 'audio/webm;codecs=opus',
            audioBitsPerSecond: 64_000,
          });
        } catch {
          recorder = new MediaRecorder(boosted.stream);
        }
      } else {
        recorder = new MediaRecorder(boosted.stream);
      }
      const chunks: Blob[] = [];

      const analyser = boosted.analyser;
      if (analyser) {
        try {
          const bins = new Uint8Array(analyser.frequencyBinCount || 32);
          const tick = () => {
            if (
              unmountedRef.current ||
              sessionId !== dictationSessionIdRef.current ||
              dictationCancelledRef.current
            ) {
              dictationRafRef.current = null;
              return;
            }
            if (typeof analyser.getByteFrequencyData === 'function') {
              analyser.getByteFrequencyData(bins);
            } else if (typeof analyser.getByteTimeDomainData === 'function') {
              analyser.getByteTimeDomainData(bins);
            }
            const bars = Array.from({ length: 16 }, (_, i) => {
              const v = bins[i % bins.length] ?? 0;
              return Math.max(0.18, Math.min(1, v / 180));
            });
            setDictationLevels(bars);
            dictationRafRef.current = requestAnimationFrame(tick);
          };
          dictationRafRef.current = requestAnimationFrame(tick);
        } catch {
          // fallback levels
        }
      }

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
        if (
          unmountedRef.current ||
          sessionId !== dictationSessionIdRef.current ||
          dictationCancelledRef.current ||
          dictationStoppedRef.current ||
          dictationPausedRef.current ||
          dictationPartialInFlightRef.current
        ) {
          return;
        }
        const totalBytes = chunks.reduce((sum, c) => sum + c.size, 0);
        if (
          totalBytes - dictationLastPartialBytesRef.current < 2048 ||
          Date.now() - dictationLastPartialAtRef.current < 1200
        ) {
          return;
        }
        dictationPartialInFlightRef.current = true;
        dictationLastPartialAtRef.current = Date.now();
        const snap = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        void (async () => {
          try {
            const b64 = arrayBufferToBase64(await readBlobAsArrayBuffer(snap));
            if (
              unmountedRef.current ||
              sessionId !== dictationSessionIdRef.current ||
              dictationCancelledRef.current ||
              dictationStoppedRef.current
            ) {
              return;
            }
            const res = await api.transcribeAudio(b64, snap.type || 'audio/webm');
            if (
              !unmountedRef.current &&
              sessionId === dictationSessionIdRef.current &&
              !dictationCancelledRef.current &&
              !dictationStoppedRef.current &&
              res.text?.trim()
            ) {
              const clean = res.text.trim();
              dictationLastPartialBytesRef.current = snap.size;
              dictationLastPartialTextRef.current = clean;
              setDraftText(agent.id, mergeDictationDraft(dictationBaseDraftRef.current, clean));
            }
          } catch {
            // Silently ignore mid-stream partial transcription errors
          } finally {
            dictationPartialInFlightRef.current = false;
          }
        })();
      };
      recorder.onstop = async () => {
        if (dictationRafRef.current !== null) {
          cancelAnimationFrame(dictationRafRef.current);
          dictationRafRef.current = null;
        }
        boosted.cleanup();
        if (dictationBoostCleanupRef.current === boosted.cleanup) {
          dictationBoostCleanupRef.current = null;
          dictationBoostPausedRef.current = null;
        }
        rawStream.getTracks().forEach((t) => t.stop());
        if (dictationRawStreamRef.current === rawStream) {
          dictationRawStreamRef.current = null;
        }
        if (unmountedRef.current || dictationCancelledRef.current || sessionId !== dictationSessionIdRef.current) {
          dictationCancelledRef.current = false;
          return;
        }
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        lastDictationBlobRef.current = blob;
        const autoSend = dictationAutoSendRef.current;
        dictationAutoSendRef.current = false;
        if (
          blob.size === dictationLastPartialBytesRef.current &&
          dictationLastPartialTextRef.current
        ) {
          const merged = mergeDictationDraft(
            dictationBaseDraftRef.current,
            dictationLastPartialTextRef.current,
          );
          setDraftText(agent.id, merged);
          if (autoSend && merged.trim()) {
            void submitDraft(merged);
          }
          lastDictationBlobRef.current = null;
          return;
        }
        await transcribeDictationBlob(blob, autoSend, sessionId);
      };
      recorderRef.current = recorder;
      try {
        recorder.start(1000);
      } catch {
        recorder.start();
      }
      setDictating(true);
    } catch (err) {
      dictationBoostCleanupRef.current?.();
      dictationBoostCleanupRef.current = null;
      dictationBoostPausedRef.current = null;
      const msg = isMicPermissionDeniedError(err)
        ? bi('无法访问麦克风', 'Microphone permission denied', lang)
        : bi('麦克风不可用，请检查输入设备', 'Microphone unavailable, check input device', lang);
      setDictationError(msg);
      pushToast(msg, 'danger');
    }
  };

  const stopDictation = (autoSend = false) => {
    dictationStoppedRef.current = true;
    dictationCancelledRef.current = false;
    dictationAutoSendRef.current = autoSend;
    setDictating(false);
    setDictationPaused(false);
    setDictationLocked(false);
    setHoldSlideCancel(false);
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
        return;
      } catch {
        // fall through to immediate cleanup
      }
    }
    if (dictationRafRef.current !== null) {
      cancelAnimationFrame(dictationRafRef.current);
      dictationRafRef.current = null;
    }
    dictationBoostCleanupRef.current?.();
    dictationBoostCleanupRef.current = null;
    dictationBoostPausedRef.current = null;
    if (dictationRawStreamRef.current) {
      dictationRawStreamRef.current.getTracks().forEach((t) => t.stop());
      dictationRawStreamRef.current = null;
    }
  };

  const toggleDictation = async () => {
    if (dictating || recorderRef.current) {
      stopDictation(false);
      return;
    }
    await startDictationRecording();
  };

  const activeSuggestions = useMemo(() => {
    if (removedSuggestionTexts.length === 0) return suggestions;
    const removed = new Set(removedSuggestionTexts.map((t) => t.toLowerCase()));
    return suggestions.filter((c) => !removed.has(c.text.toLowerCase()));
  }, [suggestions, removedSuggestionTexts]);

  const localMatchedSuggestions = useMemo(() => {
    const q = draft.text.trim().toLowerCase();
    if (!q) return activeSuggestions;
    if (mentionQuery !== null || slashQuery !== null || emojiQuery !== null) return [];
    if (filledUndoState && filledUndoState.filledText.trim().toLowerCase() === q) {
      return activeSuggestions;
    }
    const pool: SuggestionChipItem[] = [...activeSuggestions];
    const seen = new Set(pool.map((c) => c.text.toLowerCase()));
    const removed = new Set(removedSuggestionTexts.map((t) => t.toLowerCase()));
    for (const cand of completionCandidates) {
      const clean = cand.replace(/\s+/g, ' ').trim();
      const norm = clean.toLowerCase();
      if (!clean || seen.has(norm) || removed.has(norm)) continue;
      seen.add(norm);
      pool.push({ kind: 'frequent', text: clean });
    }
    return pool.filter((c) => {
      const lower = c.text.toLowerCase();
      return lower.includes(q) && lower !== q;
    });
  }, [
    draft.text,
    mentionQuery,
    slashQuery,
    emojiQuery,
    activeSuggestions,
    filledUndoState,
    removedSuggestionTexts,
    completionCandidates,
  ]);

  const runningControlChips = useMemo(
    () => (isRunning && runningChipsEnabled && suggestionsEnabled ? buildRunningSuggestionChips(lang) : []),
    [isRunning, lang, runningChipsEnabled, suggestionsEnabled],
  );

  const showRunningChipsBar =
    !compact &&
    composerFocused &&
    isRunning &&
    !runningChipsDismissed &&
    draft.text.trim().length === 0 &&
    localMatchedSuggestions.length === 0 &&
    mentionCandidates.length === 0 &&
    slashCandidates.length === 0 &&
    emojiCandidates.length === 0 &&
    runningControlChips.length > 0;

  const displayedSuggestions = showRunningChipsBar ? runningControlChips : localMatchedSuggestions;

  const showSuggestionsBar =
    suggestionsEnabled &&
    (showRunningChipsBar ||
      (!compact &&
        composerFocused &&
        !suggestionsDismissed &&
        !suggestionsSuppressed &&
        mentionCandidates.length === 0 &&
        slashCandidates.length === 0 &&
        emojiCandidates.length === 0 &&
        ((draft.text.trim().length === 0 && suggestionsRefreshing && activeSuggestions.length === 0) ||
          localMatchedSuggestions.length > 0)));

  const clearHoverPreviewTimers = useCallback(() => {
    if (hoverPreviewTimerRef.current) {
      clearTimeout(hoverPreviewTimerRef.current);
      hoverPreviewTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current) {
      clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const fillSuggestionIntoDraft = useCallback(
    (chip: SuggestionChipItem) => {
      clearHoverPreviewTimers();
      previewOpenedByHoverRef.current = false;
      const previousText = draftTextRef.current;
      const undoBase =
        filledUndoState && filledUndoState.filledText === previousText
          ? filledUndoState.previousText
          : previousText;
      setFilledUndoState({ previousText: undoBase, filledText: chip.text });
      setActiveSuggestionIndex(-1);
      setPreviewChip(null);
      setGhostCompletion('');
      setDraftText(agent.id, chip.text);
      setCaretPos(chip.text.length);
      setCaretAtEnd(true);
      if (!showRunningChipsBar) {
        const shownTexts = activeSuggestions.map((s) => s.text);
        void api
          .sendSuggestionFeedback({
            agentId: agent.id,
            action: 'tap',
            text: chip.text,
            shown: shownTexts,
          })
          .catch(() => undefined);
      }
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus({ preventScroll: true });
          el.setSelectionRange(chip.text.length, chip.text.length);
        }
      });
    },
    [agent.id, activeSuggestions, clearHoverPreviewTimers, filledUndoState, setDraftText, showRunningChipsBar],
  );

  const sendSuggestionDirectly = useCallback(
    (chip: SuggestionChipItem) => {
      clearHoverPreviewTimers();
      previewOpenedByHoverRef.current = false;
      setActiveSuggestionIndex(-1);
      setPreviewChip(null);
      setFilledUndoState(null);
      if (hasUploading) {
        fillSuggestionIntoDraft(chip);
        return;
      }
      if (!showRunningChipsBar) {
        const shownTexts = activeSuggestions.map((s) => s.text);
        void api
          .sendSuggestionFeedback({
            agentId: agent.id,
            action: 'tap',
            text: chip.text,
            shown: shownTexts,
          })
          .catch(() => undefined);
        setSuggestions((prev) => prev.filter((s) => s.kind === 'phrase' || s.text !== chip.text));
        setSuggestionsSuppressed(true);
      }
      suppressNextFocusRestoreRef.current = true;
      setDraftText(agent.id, chip.text);
      void submitDraft(chip.text);
      textareaRef.current?.focus({ preventScroll: true });
      queueMicrotask(() => {
        suppressNextFocusRestoreRef.current = false;
      });
    },
    [agent.id, activeSuggestions, clearHoverPreviewTimers, fillSuggestionIntoDraft, hasUploading, setDraftText, showRunningChipsBar, submitDraft],
  );

  const undoFilledSuggestion = useCallback(() => {
    if (!filledUndoState) return;
    const prev = filledUndoState.previousText;
    setFilledUndoState(null);
    setDraftText(agent.id, prev);
    setCaretPos(prev.length);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus({ preventScroll: true });
        el.setSelectionRange(prev.length, prev.length);
      }
    });
  }, [agent.id, filledUndoState, setDraftText]);

  const handleSuggestionTap = useCallback(
    (chip: SuggestionChipItem) => {
      if (chip.kind === 'phrase') {
        sendSuggestionDirectly(chip);
      } else if (
        filledUndoState &&
        filledUndoState.filledText === chip.text &&
        draftTextRef.current === chip.text
      ) {
        undoFilledSuggestion();
      } else {
        fillSuggestionIntoDraft(chip);
      }
    },
    [fillSuggestionIntoDraft, filledUndoState, sendSuggestionDirectly, undoFilledSuggestion],
  );

  const removeSingleSuggestion = useCallback(
    (chip: SuggestionChipItem) => {
      clearHoverPreviewTimers();
      previewOpenedByHoverRef.current = false;
      setActiveSuggestionIndex(-1);
      setPreviewChip((prev) => (prev?.text === chip.text ? null : prev));
      setRemovedSuggestionTexts((prev) => (prev.includes(chip.text) ? prev : [...prev, chip.text]));
      if (filledUndoState?.filledText === chip.text) {
        setFilledUndoState(null);
      }
      if (!showRunningChipsBar) {
        void api
          .sendSuggestionFeedback({
            agentId: agent.id,
            action: 'dismiss',
            text: chip.text,
            shown: activeSuggestions.map((s) => s.text),
          })
          .catch(() => undefined);
      }
    },
    [agent.id, activeSuggestions, clearHoverPreviewTimers, filledUndoState, showRunningChipsBar],
  );

  const refreshSuggestionsBatch = useCallback(() => {
    if (suggestionsRefreshing || showRunningChipsBar) return;
    clearHoverPreviewTimers();
    previewOpenedByHoverRef.current = false;
    setActiveSuggestionIndex(-1);
    setPreviewChip(null);
    const exclude = suggestions.filter((s) => s.kind !== 'phrase').map((s) => s.text);
    fetchSuggestions({ background: false, refresh: true, excludeSuggestions: exclude }, { current: false });
  }, [clearHoverPreviewTimers, fetchSuggestions, showRunningChipsBar, suggestions, suggestionsRefreshing]);

  const dismissSuggestionsBar = useCallback(() => {
    clearHoverPreviewTimers();
    previewOpenedByHoverRef.current = false;
    setActiveSuggestionIndex(-1);
    setPreviewChip(null);
    if (showRunningChipsBar) {
      setRunningChipsDismissed(true);
      return;
    }
    setSuggestionsDismissed(true);
    writeSuggestionsDismissedAt(hostId, agent.id, Date.now());
    void api
      .sendSuggestionFeedback({
        agentId: agent.id,
        action: 'dismiss',
        text: '',
        shown: activeSuggestions.map((s) => s.text),
      })
      .catch(() => undefined);
  }, [activeSuggestions, agent.id, clearHoverPreviewTimers, hostId, showRunningChipsBar]);

  useEffect(() => {
    setComposerSuggestionsVisible(showSuggestionsBar);
  }, [showSuggestionsBar, setComposerSuggestionsVisible]);

  useEffect(() => {
    if (!showSuggestionsBar) {
      clearHoverPreviewTimers();
      previewOpenedByHoverRef.current = false;
      setActiveSuggestionIndex(-1);
      setPreviewChip(null);
    }
  }, [showSuggestionsBar, displayedSuggestions.length, clearHoverPreviewTimers]);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearLongPressTimer();
      clearHoverPreviewTimers();
    };
  }, [clearLongPressTimer, clearHoverPreviewTimers]);

  const updateSuggestionsOverflow = useCallback(() => {
    const el = suggestionsScrollRef.current;
    if (!el || suggestionsDisplayStyle !== 'strip') {
      setSuggestionsOverflow((prev) =>
        prev.left || prev.right || prev.any ? { left: false, right: false, any: false } : prev,
      );
      return;
    }
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const any = maxScroll > 4;
    const left = el.scrollLeft > 4;
    const right = any && el.scrollLeft < maxScroll - 4;
    setSuggestionsOverflow((prev) =>
      prev.left === left && prev.right === right && prev.any === any ? prev : { left, right, any },
    );
  }, [suggestionsDisplayStyle]);

  useLayoutEffect(() => {
    updateSuggestionsOverflow();
  }, [updateSuggestionsOverflow, showSuggestionsBar, displayedSuggestions]);

  useEffect(() => {
    window.addEventListener('resize', updateSuggestionsOverflow);
    return () => window.removeEventListener('resize', updateSuggestionsOverflow);
  }, [updateSuggestionsOverflow]);

  useEffect(() => {
    return () => setComposerSuggestionsVisible(false);
  }, [setComposerSuggestionsVisible]);

  const validMentionNames = useMemo(() => {
    if (!hasStandaloneAt || !mentionHighlightNamesKey) return [];
    return mentionHighlightNamesKey
      .split('\0')
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
  }, [hasStandaloneAt, mentionHighlightNamesKey]);

  const validCommandNames = useMemo(
    () => pluginCommands.map((c) => c.cmd).sort((a, b) => b.length - a.length),
    [pluginCommands],
  );

  const mirrorHighlightRegexSource = useMemo(() => {
    const escapedMentions = ['everyone', '所有人', ...validMentionNames].map((n) =>
      n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    );
    const escapedCmds = validCommandNames.map((c) =>
      (c.startsWith('/') ? c : `/${c}`).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    );
    const parts: string[] = [];
    if (escapedMentions.length > 0) parts.push(`@(?:${escapedMentions.join('|')})`);
    if (escapedCmds.length > 0) parts.push(`(?:${escapedCmds.join('|')})`);
    parts.push('\\/[a-zA-Z0-9_-]+');
    return `(^|[\\s(\\[【"'「（])(${parts.join('|')})(?=$|[\\s,.;:!?，。；：！？)）\\]】'"\`])`;
  }, [validMentionNames, validCommandNames]);

  // Highlighted mirror tokens for `@BotName` / `@everyone` (`blueAccent`) and `/skill` (`#FF9800`)
  const highlightedMirrorNodes = useMemo(() => {
    const txt = draft.text;
    if (!txt) return null;
    if (!txt.includes('@') && !txt.includes('/')) return txt;
    const re = new RegExp(mirrorHighlightRegexSource, 'gi');
    const nodes: React.ReactNode[] = [];
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    let key = 0;
    while ((m = re.exec(txt)) !== null) {
      const prefix = m[1] ?? '';
      const tok = m[2]!;
      const tokStart = m.index + prefix.length;
      if (tokStart > lastIdx) {
        nodes.push(<React.Fragment key={`n-${key++}`}>{txt.slice(lastIdx, tokStart)}</React.Fragment>);
      }
      if (tok.startsWith('@')) {
        nodes.push(
          <span key={`m-${key++}`} className="text-[var(--rok-blue-accent)] font-medium">
            {tok}
          </span>,
        );
      } else {
        nodes.push(
          <span key={`s-${key++}`} className="text-[#FF9800] font-medium">
            {tok}
          </span>,
        );
      }
      lastIdx = re.lastIndex;
    }
    if (lastIdx < txt.length) {
      nodes.push(<React.Fragment key={`n-${key++}`}>{txt.slice(lastIdx)}</React.Fragment>);
    }
    return nodes;
  }, [draft.text, mirrorHighlightRegexSource]);

  const dictationClock = `${Math.floor(dictationElapsedSec / 60)}:${String(dictationElapsedSec % 60).padStart(2, '0')}`;

  return (
    <div
      data-testid="composer-container"
      onFocusCapture={() => setComposerFocused(true)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          clearHoverPreviewTimers();
          previewOpenedByHoverRef.current = false;
          setComposerFocused(false);
          setSuggestionsSuppressed(false);
          setActiveSuggestionIndex(-1);
          setPreviewChip(null);
        }
      }}
      onDragOver={(e) => {
        if (hasDraggedFiles(e.dataTransfer)) {
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
          setDragOverComposer(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragOverComposer(false);
        }
      }}
      onDrop={(e) => {
        setDragOverComposer(false);
        const files = extractDroppedFiles(e.dataTransfer);
        if (files.length > 0) {
          e.preventDefault();
          markFileDropHandled(e.nativeEvent);
          void handleUploadFiles(files);
        }
      }}
      className={`mx-auto w-full ${
        compact ? 'px-2.5 pb-2.5 pt-1.5' : 'max-w-[800px] px-4 sm:px-6 pb-3.5 pt-2'
      } relative transition-colors ${
        dragOverComposer ? 'bg-[var(--rok-blue-accent)]/8 rounded-t-[20px]' : ''
      }`}
    >
      {/* Zero-jitter floating overlays anchored above composer (position: absolute; bottom: 100%) */}
      {(steerAckText || showSuggestionsBar || mentionCandidates.length > 0 || slashCandidates.length > 0 || emojiCandidates.length > 0) && (
        <div
          style={{ position: 'absolute', bottom: '100%' }}
          className="left-4 right-4 sm:left-6 sm:right-6 pb-2 z-30 flex flex-col gap-2 pointer-events-none"
        >
          {steerAckText && (
            <div
              data-testid="composer-steer-ack"
              className="pointer-events-none self-start rounded-full border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]/95 px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--rok-text-secondary)] shadow-xs"
            >
              {steerAckText}
            </div>
          )}
          {/* Smart input suggestions: horizontal scrollable pill strip (default) or upward <select> popover */}
          {showSuggestionsBar && (() => {
            const isMatchMode =
              !showRunningChipsBar &&
              draft.text.trim().length > 0 &&
              !(filledUndoState && filledUndoState.filledText === draft.text);
            const showRefresh = !showRunningChipsBar && !isMatchMode;
            const headerLabel = showRunningChipsBar
              ? bi('运行快捷操作', 'Quick actions', lang)
              : isMatchMode
                ? bi('匹配建议', 'Matches', lang)
                : bi('智能建议', 'Suggestions', lang);
            if (suggestionsDisplayStyle !== 'popover') {
              const edgeFadeMask =
                suggestionsOverflow.left && suggestionsOverflow.right
                  ? 'linear-gradient(to right, transparent 0px, black 20px, black calc(100% - 20px), transparent 100%)'
                  : suggestionsOverflow.right
                    ? 'linear-gradient(to right, black 0px, black calc(100% - 24px), transparent 100%)'
                    : suggestionsOverflow.left
                      ? 'linear-gradient(to right, transparent 0px, black 20px, black 100%)'
                      : undefined;
              const previewIsPhrase = previewChip?.kind === 'phrase';
              const previewKindLabel =
                showRunningChipsBar
                  ? bi('运行快捷操作 · 点击填入', 'Quick action · fills input', lang)
                  : previewChip?.kind === 'phrase'
                    ? bi('快捷短语 · 点击即发送', 'Quick phrase · sends on tap', lang)
                    : previewChip?.kind === 'frequent'
                      ? bi('常用回复 · 点击填入编辑', 'Frequent · fills input', lang)
                      : bi('智能建议 · 点击填入编辑', 'AI suggestion · fills input', lang);
              return (
                <div
                  data-testid="suggestions-bar"
                  data-suggestions-style="strip"
                  onMouseDown={(e) => {
                    if ((e.target as HTMLElement).closest('button')) {
                      e.preventDefault();
                    }
                  }}
                  onPointerDown={(e) => {
                    if (e.pointerType !== 'touch') return;
                    suggestionsBarSwipeRef.current = { startX: e.clientX, startY: e.clientY, active: true };
                  }}
                  onPointerMove={(e) => {
                    const s = suggestionsBarSwipeRef.current;
                    if (!s || !s.active) return;
                    const dx = e.clientX - s.startX;
                    const dy = e.clientY - s.startY;
                    if (dy > 32 && dy > Math.abs(dx) * 1.4) {
                      s.active = false;
                      dismissSuggestionsBar();
                    }
                  }}
                  onPointerUp={() => {
                    suggestionsBarSwipeRef.current = null;
                  }}
                  onPointerCancel={() => {
                    suggestionsBarSwipeRef.current = null;
                  }}
                  className="rok-composer-overlay pointer-events-auto relative flex flex-col gap-1.5 min-h-[28px] bg-gradient-to-t from-[var(--rok-bg-paper)] from-65% via-[var(--rok-bg-paper)]/95 to-transparent pt-2 pb-1.5 -mb-1.5 -mx-2 px-2"
                >
                  {previewChip && (
                    <div
                      data-testid="suggestion-preview-popover"
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => {
                        if (hoverCloseTimerRef.current) {
                          clearTimeout(hoverCloseTimerRef.current);
                          hoverCloseTimerRef.current = null;
                        }
                      }}
                      onMouseLeave={() => {
                        if (!previewOpenedByHoverRef.current) return;
                        hoverCloseTimerRef.current = setTimeout(() => {
                          previewOpenedByHoverRef.current = false;
                          setPreviewChip(null);
                        }, 150);
                      }}
                      className="rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]/98 backdrop-blur-md shadow-[0_6px_20px_rgba(0,0,0,0.10)] dark:shadow-[0_8px_24px_rgba(0,0,0,0.38)] px-3 py-2 flex flex-col gap-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-[var(--rok-text-muted)]">
                          {previewKindLabel}
                        </span>
                        <button
                          type="button"
                          data-testid="suggestion-preview-close"
                          aria-label={bi('关闭预览', 'Close preview', lang)}
                          onClick={() => {
                            clearHoverPreviewTimers();
                            previewOpenedByHoverRef.current = false;
                            longPressTriggeredRef.current = false;
                            setPreviewChip(null);
                          }}
                          className="w-5 h-5 rounded-[6px] flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[#1c1c1c0d] dark:hover:bg-white/10 cursor-pointer transition-colors"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                      <p className="text-[13px] leading-[1.45] text-[var(--rok-text-primary)] whitespace-pre-wrap break-words select-text">
                        {previewChip.text}
                      </p>
                      <div className="flex items-center justify-end gap-1.5 pt-0.5">
                        {!showRunningChipsBar && (
                          <button
                            type="button"
                            data-testid="suggestion-preview-remove"
                            onClick={() => removeSingleSuggestion(previewChip)}
                            className="h-6 px-2 rounded-full border border-[var(--rok-border-subtle)] text-[11px] font-medium text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] hover:bg-[#1c1c1c08] dark:hover:bg-white/10 inline-flex items-center gap-1 cursor-pointer transition-colors"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>{bi('移除', 'Remove', lang)}</span>
                          </button>
                        )}
                        {!previewIsPhrase && (
                          <button
                            type="button"
                            data-testid="suggestion-preview-fill"
                            onClick={() => fillSuggestionIntoDraft(previewChip)}
                            className="h-6 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] text-[11px] font-medium text-[var(--rok-text-primary)] hover:bg-[#1c1c1c10] dark:hover:bg-white/15 inline-flex items-center gap-1 cursor-pointer transition-colors"
                          >
                            <Check className="w-3 h-3" />
                            <span>{bi('填入编辑', 'Fill input', lang)}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid="suggestion-preview-send"
                          onClick={() => sendSuggestionDirectly(previewChip)}
                          className="h-6 px-2.5 rounded-full bg-[var(--rok-blue-accent)] text-white text-[11px] font-medium hover:opacity-90 inline-flex items-center gap-1 cursor-pointer transition-opacity"
                        >
                          <ArrowUp className="w-3 h-3" />
                          <span>{bi('立即发送', 'Send now', lang)}</span>
                        </button>
                      </div>
                    </div>
                  )}
                  <div className="flex items-center gap-1 min-w-0">
                    <div
                      ref={suggestionsScrollRef}
                      data-testid="suggestions-strip-scroll"
                      style={
                        edgeFadeMask
                          ? { maskImage: edgeFadeMask, WebkitMaskImage: edgeFadeMask }
                          : undefined
                      }
                      onScroll={updateSuggestionsOverflow}
                      onWheel={(e) => {
                        const el = suggestionsScrollRef.current;
                        if (!el || el.scrollWidth <= el.clientWidth + 4) return;
                        if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
                          el.scrollLeft += e.deltaY;
                          e.preventDefault();
                          updateSuggestionsOverflow();
                        }
                      }}
                      onMouseDown={(e) => {
                        if (e.button !== 0) return;
                        const el = suggestionsScrollRef.current;
                        if (!el || el.scrollWidth <= el.clientWidth + 4) return;
                        stripDragRef.current = {
                          active: true,
                          startX: e.clientX,
                          scrollLeft: el.scrollLeft,
                          dragged: false,
                        };
                      }}
                      onMouseMove={(e) => {
                        const drag = stripDragRef.current;
                        const el = suggestionsScrollRef.current;
                        if (!drag || !drag.active || !el) return;
                        const dx = e.clientX - drag.startX;
                        if (!drag.dragged && Math.abs(dx) > 6) {
                          drag.dragged = true;
                        }
                        if (drag.dragged) {
                          el.scrollLeft = drag.scrollLeft - dx;
                          updateSuggestionsOverflow();
                        }
                      }}
                      onMouseUp={() => {
                        const drag = stripDragRef.current;
                        if (drag) {
                          drag.active = false;
                          setTimeout(() => {
                            if (stripDragRef.current === drag) {
                              stripDragRef.current = null;
                            }
                          }, 0);
                        }
                      }}
                      onMouseLeave={() => {
                        if (stripDragRef.current) stripDragRef.current.active = false;
                      }}
                      className="flex-1 min-w-0 flex items-center gap-1.5 py-0.5 select-none flex-nowrap overflow-x-auto rok-no-scrollbar"
                    >
                      {!showRunningChipsBar && suggestionsShimmerVisible && activeSuggestions.length === 0 ? (
                        [1, 2, 3].map((k) => (
                          <div key={k} className="h-[26px] w-24 rounded-full rok-shimmer shrink-0" />
                        ))
                      ) : (
                        displayedSuggestions.map((chip, idx) => {
                          const isPhrase = chip.kind === 'phrase';
                          const isFilled =
                            filledUndoState !== null &&
                            filledUndoState.filledText === chip.text &&
                            draft.text === chip.text;
                          const isPreviewing = previewChip?.text === chip.text;
                          return (
                            <button
                              key={`${chip.kind}-${chip.text}-${idx}`}
                              type="button"
                              data-testid={`suggestion-chip-${idx}`}
                              data-suggestion-type={isPhrase ? 'phrase' : 'ai'}
                              data-suggestion-filled={isFilled ? 'true' : undefined}
                              title={
                                isFilled
                                  ? bi('再次点击可撤销填入', 'Click again to undo', lang)
                                  : chip.text
                              }
                              onMouseEnter={(e) => {
                                if (hoverCloseTimerRef.current) {
                                  clearTimeout(hoverCloseTimerRef.current);
                                  hoverCloseTimerRef.current = null;
                                }
                                if (hoverPreviewTimerRef.current) {
                                  clearTimeout(hoverPreviewTimerRef.current);
                                  hoverPreviewTimerRef.current = null;
                                }
                                const labelEl = e.currentTarget.querySelector(
                                  '[data-suggestion-label]',
                                ) as HTMLElement | null;
                                if (labelEl && labelEl.scrollWidth > labelEl.clientWidth + 2) {
                                  hoverPreviewTimerRef.current = setTimeout(() => {
                                    previewOpenedByHoverRef.current = true;
                                    setPreviewChip(chip);
                                  }, 380);
                                }
                              }}
                              onMouseLeave={() => {
                                if (hoverPreviewTimerRef.current) {
                                  clearTimeout(hoverPreviewTimerRef.current);
                                  hoverPreviewTimerRef.current = null;
                                }
                                if (previewOpenedByHoverRef.current) {
                                  hoverCloseTimerRef.current = setTimeout(() => {
                                    previewOpenedByHoverRef.current = false;
                                    setPreviewChip((prev) => (prev?.text === chip.text ? null : prev));
                                  }, 180);
                                }
                              }}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                clearLongPressTimer();
                                clearHoverPreviewTimers();
                                previewOpenedByHoverRef.current = false;
                                setPreviewChip(chip);
                              }}
                              onPointerDown={(e) => {
                                longPressTriggeredRef.current = false;
                                clearLongPressTimer();
                                clearHoverPreviewTimers();
                                if (e.button !== 0 && e.pointerType === 'mouse') return;
                                rowSwipeRef.current = { idx, startX: e.clientX, startY: e.clientY, swiped: false };
                                longPressTimerRef.current = setTimeout(() => {
                                  longPressTriggeredRef.current = true;
                                  previewOpenedByHoverRef.current = false;
                                  setPreviewChip(chip);
                                }, 420);
                              }}
                              onPointerMove={(e) => {
                                const r = rowSwipeRef.current;
                                if (!r || r.idx !== idx) return;
                                const dx = e.clientX - r.startX;
                                const dy = e.clientY - r.startY;
                                if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
                                  clearLongPressTimer();
                                }
                                if (!r.swiped && e.pointerType === 'touch' && dy < -28 && Math.abs(dy) > Math.abs(dx) * 1.3) {
                                  r.swiped = true;
                                  removeSingleSuggestion(chip);
                                }
                              }}
                              onPointerUp={() => {
                                clearLongPressTimer();
                                if (longPressTriggeredRef.current) {
                                  setTimeout(() => {
                                    longPressTriggeredRef.current = false;
                                  }, 50);
                                }
                                if (rowSwipeRef.current?.idx === idx && !rowSwipeRef.current.swiped) {
                                  rowSwipeRef.current = null;
                                }
                              }}
                              onPointerCancel={() => {
                                clearLongPressTimer();
                                longPressTriggeredRef.current = false;
                                rowSwipeRef.current = null;
                              }}
                              onDoubleClick={(e) => {
                                e.preventDefault();
                                clearLongPressTimer();
                                sendSuggestionDirectly(chip);
                              }}
                              onClick={(e) => {
                                clearLongPressTimer();
                                const r = rowSwipeRef.current;
                                rowSwipeRef.current = null;
                                const draggedStrip = stripDragRef.current?.dragged;
                                if (r && r.idx === idx && r.swiped) {
                                  e.preventDefault();
                                  return;
                                }
                                if (longPressTriggeredRef.current || draggedStrip) {
                                  longPressTriggeredRef.current = false;
                                  e.preventDefault();
                                  return;
                                }
                                if (e.detail >= 2) {
                                  return;
                                }
                                handleSuggestionTap(chip);
                              }}
                              className={`rok-chip-in h-[26px] max-w-[260px] sm:max-w-[300px] px-2.5 rounded-full whitespace-nowrap shrink-0 border text-[12px] font-medium inline-flex items-center gap-1.5 transition cursor-pointer ${
                                isFilled || isPreviewing
                                  ? 'bg-[#EBF4FF] border-[#1D6CE0] text-[#1D6CE0] ring-1 ring-[#1D6CE0]/25 dark:bg-[#1D6CE0]/22 dark:border-[#7AB8FF] dark:text-[#7AB8FF]'
                                  : isPhrase
                                    ? 'bg-[#EBF4FF] border-[#D6E8FF] text-[#1D6CE0] hover:bg-[#DCEBFF] dark:bg-[#1D6CE0]/18 dark:border-[#1D6CE0]/30 dark:text-[#7AB8FF] dark:hover:bg-[#1D6CE0]/26'
                                    : 'bg-[var(--rok-bg-card)] border-[var(--rok-border-subtle)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)]'
                              }`}
                            >
                              {isFilled ? (
                                <Check className="w-3 h-3 shrink-0 text-[var(--rok-blue-accent)]" />
                              ) : isPhrase ? (
                                <Zap
                                  data-testid="suggestion-icon-bolt"
                                  className="w-3 h-3 shrink-0 text-current"
                                />
                              ) : (
                                <Sparkles
                                  data-testid="suggestion-icon-sparkle"
                                  className="w-3 h-3 shrink-0 text-[var(--rok-text-muted)]"
                                />
                              )}
                              <span data-suggestion-label="true" className="truncate">
                                {chip.text}
                              </span>
                            </button>
                          );
                        })
                      )}
                      {showRefresh && displayedSuggestions.length > 0 && (
                        <button
                          type="button"
                          data-testid="suggestions-refresh-btn"
                          disabled={suggestionsRefreshing}
                          aria-label={bi('换一批建议', 'Refresh suggestions', lang)}
                          onClick={refreshSuggestionsBatch}
                          className="h-[26px] px-2 rounded-full text-[11.5px] font-medium text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[#1c1c1c0a] dark:hover:bg-white/10 inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors disabled:opacity-50"
                        >
                          <RotateCcw className={`w-3 h-3 ${suggestionsRefreshing ? 'animate-spin' : ''}`} />
                          <span>{bi('换一批', 'Refresh', lang)}</span>
                        </button>
                      )}
                    </div>
                    {filledUndoState && (
                      <button
                        type="button"
                        data-testid="suggestions-undo-btn"
                        aria-label={bi('撤销填入', 'Undo fill', lang)}
                        onClick={undoFilledSuggestion}
                        className="h-6 px-2 rounded-full bg-[var(--rok-bg-card)]/90 border border-[var(--rok-border-subtle)] text-[11px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
                      >
                        <Undo2 className="w-3 h-3" />
                        <span>{bi('撤销', 'Undo', lang)}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="suggestions-dismiss-btn"
                      aria-label={bi('收起建议', 'Dismiss suggestions', lang)}
                      onClick={dismissSuggestionsBar}
                      className="w-6 h-6 rounded-full flex items-center justify-center text-[var(--rok-text-muted)]/75 hover:text-[var(--rok-text-primary)] hover:bg-[#1c1c1c0a] dark:hover:bg-white/10 shrink-0 cursor-pointer transition-colors"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            }
            return (
              <div
                data-testid="suggestions-bar"
                data-suggestions-style="popover"
                role="listbox"
                aria-label={bi('智能输入建议', 'Smart input suggestions', lang)}
                onMouseDown={(e) => {
                  // Keep composer focused while interacting with suggestion controls
                  e.preventDefault();
                }}
                className="rok-composer-overlay pointer-events-auto w-full max-w-[440px] rounded-[14px] bg-[var(--rok-bg-card)]/96 backdrop-blur-md border border-[var(--rok-border-subtle)] shadow-[0_6px_20px_rgba(0,0,0,0.08)] dark:shadow-[0_8px_24px_rgba(0,0,0,0.34)] p-1 overflow-hidden"
              >
                <div
                  data-testid="suggestions-header"
                  onPointerDown={(e) => {
                    if (e.pointerType !== 'touch') return;
                    suggestionsBarSwipeRef.current = { startX: e.clientX, startY: e.clientY, active: true };
                  }}
                  onPointerMove={(e) => {
                    const s = suggestionsBarSwipeRef.current;
                    if (!s || !s.active) return;
                    const dx = e.clientX - s.startX;
                    const dy = e.clientY - s.startY;
                    if (dy > 32 && dy > Math.abs(dx) * 1.4) {
                      s.active = false;
                      dismissSuggestionsBar();
                    }
                  }}
                  onPointerUp={() => {
                    suggestionsBarSwipeRef.current = null;
                  }}
                  onPointerCancel={() => {
                    suggestionsBarSwipeRef.current = null;
                  }}
                  className="flex items-center justify-between gap-2 px-1.5 py-0.5 border-b border-[var(--rok-border-subtle)]/70"
                >
                  <span className="text-[11px] font-medium text-[var(--rok-text-muted)] truncate select-none">
                    {headerLabel}
                  </span>
                  <div className="flex items-center gap-0.5 shrink-0">
                    {filledUndoState && (
                      <button
                        type="button"
                        data-testid="suggestions-undo-btn"
                        aria-label={bi('撤销填入', 'Undo fill', lang)}
                        title={bi('撤销刚刚填入的建议', 'Undo inserted suggestion', lang)}
                        onClick={undoFilledSuggestion}
                        className="h-5 px-1.5 rounded-[6px] text-[11px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] hover:bg-[#1c1c1c0d] dark:hover:bg-white/10 inline-flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        <Undo2 className="w-3 h-3" />
                        <span>{bi('撤销', 'Undo', lang)}</span>
                      </button>
                    )}
                    {showRefresh && (
                      <button
                        type="button"
                        data-testid="suggestions-refresh-btn"
                        disabled={suggestionsRefreshing}
                        aria-label={bi('换一批建议', 'Refresh suggestions', lang)}
                        title={bi('换一批建议', 'Refresh suggestions', lang)}
                        onClick={refreshSuggestionsBatch}
                        className="w-5 h-5 rounded-[6px] flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[#1c1c1c0d] dark:hover:bg-white/10 cursor-pointer transition-colors disabled:opacity-50"
                      >
                        <RotateCcw className={`w-3 h-3 ${suggestionsRefreshing ? 'animate-spin' : ''}`} />
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="suggestions-dismiss-btn"
                      aria-label={bi('收起建议', 'Dismiss suggestions', lang)}
                      title={bi('收起建议', 'Dismiss suggestions', lang)}
                      onClick={dismissSuggestionsBar}
                      className="w-5 h-5 rounded-[6px] flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[#1c1c1c0d] dark:hover:bg-white/10 cursor-pointer transition-colors"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                </div>

                <div
                  data-testid="suggestions-select-list"
                  className="flex flex-col gap-0.5 max-h-[216px] overflow-y-auto pt-0.5"
                >
                  {!showRunningChipsBar && suggestionsShimmerVisible && activeSuggestions.length === 0 ? (
                    <div className="flex flex-col gap-1 px-1 py-1">
                      <div className="h-7 w-[78%] rounded-[9px] rok-shimmer" />
                      <div className="h-7 w-[60%] rounded-[9px] rok-shimmer" />
                      <div className="h-7 w-[86%] rounded-[9px] rok-shimmer" />
                    </div>
                  ) : (
                    displayedSuggestions.map((chip, idx) => {
                      const isPhrase = chip.kind === 'phrase';
                      const isFilled =
                        filledUndoState !== null &&
                        filledUndoState.filledText === chip.text &&
                        draft.text === chip.text;
                      const isHighlighted = idx === activeSuggestionIndex;
                      return (
                        <div
                          key={`${chip.kind}-${chip.text}-${idx}`}
                          role="option"
                          tabIndex={-1}
                          aria-selected={isFilled || isHighlighted}
                          data-testid={`suggestion-chip-${idx}`}
                          data-suggestion-type={isPhrase ? 'phrase' : 'ai'}
                          data-suggestion-filled={isFilled ? 'true' : undefined}
                          data-suggestion-highlighted={isHighlighted ? 'true' : undefined}
                          onMouseEnter={() => {
                            if (activeSuggestionIndex !== -1) setActiveSuggestionIndex(-1);
                          }}
                          onPointerDown={(e) => {
                            if (e.pointerType !== 'touch') return;
                            rowSwipeRef.current = { idx, startX: e.clientX, startY: e.clientY, swiped: false };
                          }}
                          onPointerMove={(e) => {
                            const r = rowSwipeRef.current;
                            if (!r || r.idx !== idx || r.swiped) return;
                            const dx = e.clientX - r.startX;
                            const dy = e.clientY - r.startY;
                            if (dx < -36 && Math.abs(dx) > Math.abs(dy) * 1.4) {
                              r.swiped = true;
                              removeSingleSuggestion(chip);
                            }
                          }}
                          onPointerUp={() => {
                            if (rowSwipeRef.current?.idx === idx && !rowSwipeRef.current.swiped) {
                              rowSwipeRef.current = null;
                            }
                          }}
                          onPointerCancel={() => {
                            rowSwipeRef.current = null;
                          }}
                          onDoubleClick={(e) => {
                            e.preventDefault();
                            sendSuggestionDirectly(chip);
                          }}
                          onClick={(e) => {
                            const r = rowSwipeRef.current;
                            rowSwipeRef.current = null;
                            if (r && r.idx === idx && r.swiped) {
                              e.preventDefault();
                              return;
                            }
                            setActiveSuggestionIndex(-1);
                            handleSuggestionTap(chip);
                          }}
                          className={`group/opt w-full px-2 py-1.5 rounded-[9px] flex items-start gap-2 text-left cursor-pointer transition-colors ${
                            isFilled
                              ? 'bg-[#EBF4FF] text-[#1D6CE0] dark:bg-[#1D6CE0]/22 dark:text-[#7AB8FF]'
                              : isHighlighted
                                ? 'bg-[#1c1c1c0f] dark:bg-white/12'
                                : 'hover:bg-[#1c1c1c0a] dark:hover:bg-white/8'
                          }`}
                        >
                          {isFilled ? (
                            <Check className="w-3.5 h-3.5 mt-[2.5px] shrink-0 text-[var(--rok-blue-accent)]" />
                          ) : isPhrase ? (
                            <Zap
                              data-testid="suggestion-icon-bolt"
                              className="w-3.5 h-3.5 mt-[2.5px] shrink-0 text-[#1D6CE0] dark:text-[#7AB8FF]"
                            />
                          ) : (
                            <Sparkles
                              data-testid="suggestion-icon-sparkle"
                              className="w-3.5 h-3.5 mt-[2.5px] shrink-0 text-[var(--rok-text-muted)]"
                            />
                          )}
                          <span className="flex-1 min-w-0 text-[13px] leading-[1.4] text-[var(--rok-text-primary)] whitespace-normal break-words">
                            {chip.text}
                          </span>
                          <div
                            className={`shrink-0 flex items-center gap-0.5 ml-1 transition-opacity ${
                              isHighlighted || isFilled
                                ? 'opacity-100'
                                : 'opacity-55 sm:opacity-0 sm:group-hover/opt:opacity-100 sm:group-focus-within/opt:opacity-100'
                            }`}
                          >
                            {!isPhrase && (
                              <button
                                type="button"
                                data-testid={`suggestion-send-${idx}`}
                                aria-label={bi('直接发送', 'Send directly', lang)}
                                title={bi('直接发送', 'Send directly', lang)}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  sendSuggestionDirectly(chip);
                                }}
                                onDoubleClick={(e) => e.stopPropagation()}
                                className="w-5 h-5 rounded-[6px] flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[#1c1c1c12] dark:hover:bg-white/15 cursor-pointer transition-colors"
                              >
                                <ArrowUp className="w-3 h-3" />
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid={`suggestion-remove-${idx}`}
                              aria-label={bi('移除此建议', 'Remove suggestion', lang)}
                              title={bi('移除此建议', 'Remove suggestion', lang)}
                              onClick={(e) => {
                                e.stopPropagation();
                                removeSingleSuggestion(chip);
                              }}
                              onDoubleClick={(e) => e.stopPropagation()}
                              className="w-5 h-5 rounded-[6px] flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] hover:bg-[#1c1c1c12] dark:hover:bg-white/15 cursor-pointer transition-colors"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })()}

          {/* `@` mention popup */}
          {mentionCandidates.length > 0 && (
            <div
              data-testid="composer-mention-menu"
              role="listbox"
              className="rok-composer-overlay pointer-events-auto w-80 max-w-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] rounded-[16px] shadow-[0_12px_36px_rgba(0,0,0,0.14)] p-1.5 overflow-hidden"
            >
              {mentionCandidates.map((m, idx) => {
                const isActive = idx === activeMenuIndex;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    data-testid={`composer-mention-option-${m.id}`}
                    onMouseEnter={() => setActiveMenuIndex(idx)}
                    onClick={() => selectMentionCandidate(m)}
                    className={`w-full px-2.5 py-1.5 rounded-[10px] text-left text-[13.5px] flex items-center justify-between gap-2 cursor-pointer transition ${
                      isActive
                        ? 'bg-[#1c1c1c12] dark:bg-white/14'
                        : 'hover:bg-[#1c1c1c0d] dark:hover:bg-white/10'
                    }`}
                  >
                    <span className="flex items-center gap-2 font-medium min-w-0">
                      {m.kind === 'everyone' ? (
                        <span className="w-[22px] h-[22px] rounded-full bg-[var(--rok-blue-accent)]/15 text-[var(--rok-blue-accent)] flex items-center justify-center shrink-0">
                          <Users className="w-3.5 h-3.5" />
                        </span>
                      ) : (
                        <RokBotLivingAvatar
                          id={m.agent.id}
                          name={m.agent.name}
                          avatarStyle={(m.agent as { avatarStyle?: string }).avatarStyle}
                          avatarShape={(m.agent as { avatarShape?: string }).avatarShape}
                          avatarColor={(m.agent as { avatarColor?: string }).avatarColor}
                          avatarUrl={m.agent.avatarUrl}
                          avatarDataUrl={m.agent.avatarDataUrl}
                          size={22}
                        />
                      )}
                      <span className="truncate text-[var(--rok-text-primary)]">
                        {m.kind === 'everyone' ? `@everyone · ${m.label}` : m.name}
                      </span>
                    </span>
                    <span className="text-[12px] text-[#8e8e93] shrink-0">
                      {m.kind === 'everyone' ? bi('全员', 'All', lang) : 'Bot'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* `/` plugin command popup */}
          {slashCandidates.length > 0 && (
            <div
              data-testid="composer-slash-menu"
              role="listbox"
              className="rok-composer-overlay pointer-events-auto w-80 max-w-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] rounded-[16px] shadow-[0_12px_36px_rgba(0,0,0,0.14)] p-1.5 overflow-hidden"
            >
              {slashCandidates.map((c, idx) => {
                const isActive = idx === activeMenuIndex;
                return (
                  <button
                    key={c.cmd}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    data-testid={`composer-slash-option-${c.cmd.replace(/^\//, '')}`}
                    onMouseEnter={() => setActiveMenuIndex(idx)}
                    onClick={() => selectSlashCandidate(c)}
                    className={`w-full px-3 py-2 rounded-[10px] text-left text-[13.5px] flex items-center justify-between gap-3 cursor-pointer transition ${
                      isActive
                        ? 'bg-[#1c1c1c12] dark:bg-white/14'
                        : 'hover:bg-[#1c1c1c0d] dark:hover:bg-white/10'
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <Command className="w-3.5 h-3.5 text-[#FF9800] shrink-0" />
                      <span className="font-medium truncate text-[var(--rok-text-primary)]">
                        {c.desc || c.cmd}
                      </span>
                    </span>
                    <span className="text-[12px] font-mono text-[#FF9800] shrink-0">
                      {c.cmd}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* `:` emoji shortcode autocomplete popup */}
          {emojiCandidates.length > 0 && (
            <div
              data-testid="composer-emoji-menu"
              role="listbox"
              className="rok-composer-overlay pointer-events-auto w-72 max-w-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] rounded-[16px] shadow-[0_12px_36px_rgba(0,0,0,0.14)] p-1.5 overflow-hidden"
            >
              {emojiCandidates.map((em, idx) => {
                const isActive = idx === activeMenuIndex;
                return (
                  <button
                    key={em.code}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    data-testid={`composer-emoji-option-${em.code}`}
                    onMouseEnter={() => setActiveMenuIndex(idx)}
                    onClick={() => selectEmojiCandidate(em)}
                    className={`w-full px-2.5 py-1.5 rounded-[10px] text-left text-[13.5px] flex items-center justify-between gap-2 cursor-pointer transition ${
                      isActive
                        ? 'bg-[#1c1c1c12] dark:bg-white/14'
                        : 'hover:bg-[#1c1c1c0d] dark:hover:bg-white/10'
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="text-[16px] leading-none">{em.emoji}</span>
                      <span className="font-mono text-[12.5px] text-[var(--rok-text-primary)] truncate">
                        :{em.code}:
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Upgraded Dictation bar with waveform visualizer, timer, cancel, and error notice */}
      {(dictating || dictationTranscribing || dictationError) && (
        <div
          data-testid="composer-dictation-bar"
          className={`mb-2 px-3.5 py-2 rounded-[24px] rok-glass flex items-center justify-between gap-2.5 text-[12.5px] shadow-[var(--rok-shadow-composer)] ${
            dictationError
              ? 'bg-[var(--rok-danger)]/10 border border-[var(--rok-danger)]/35 text-[var(--rok-danger)]'
              : 'border border-[var(--rok-glass-stroke)] text-[var(--rok-text-primary)]'
          }`}
        >
          {dictationError ? (
            <>
              <div data-testid="composer-dictation-error" className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span className="truncate font-medium">{dictationError}</span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {lastDictationBlobRef.current && (
                  <button
                    type="button"
                    data-testid="composer-dictation-retry"
                    onClick={() =>
                      lastDictationBlobRef.current &&
                      void transcribeDictationBlob(lastDictationBlobRef.current)
                    }
                    className="h-7 px-2.5 rounded-full bg-[var(--rok-danger)] text-white text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>{bi('重试', 'Retry', lang)}</span>
                  </button>
                )}
                <button
                  type="button"
                  data-testid="composer-dictation-dismiss-error"
                  onClick={() => setDictationError(null)}
                  aria-label={bi('关闭', 'Dismiss', lang)}
                  className="w-6 h-6 rounded-full hover:bg-black/10 dark:hover:bg-white/10 flex items-center justify-center cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </>
          ) : dictationTranscribing ? (
            <div className="flex items-center gap-2 text-[var(--rok-text-secondary)]">
              <Loader2 className="w-4 h-4 animate-spin text-[var(--rok-blue-accent)]" />
              <span>{bi('正在转写语音…', 'Transcribing voice…', lang)}</span>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <span className="w-2 h-2 rounded-full bg-[var(--rok-danger)] animate-pulse shrink-0" />
                <div
                  data-testid="composer-dictation-waveform"
                  className="flex items-center gap-[3px] h-5 flex-1 max-w-[160px]"
                >
                  {dictationLevels.map((lvl, idx) => (
                    <span
                      key={idx}
                      style={{ height: `${Math.round(4 + lvl * 14)}px` }}
                      className="w-[2.5px] rounded-full bg-[var(--rok-blue-accent)] transition-[height] duration-75"
                    />
                  ))}
                </div>
                <span
                  data-testid="composer-dictation-timer"
                  className="font-mono tabular-nums text-[12px] text-[var(--rok-text-secondary)] shrink-0"
                >
                  {dictationClock}
                </span>
                {holdSlideCancel && (
                  <span className="text-[11.5px] text-[var(--rok-danger)] font-medium">
                    {bi('松开取消', 'Release to cancel', lang)}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {!dictationLocked && (
                  <button
                    type="button"
                    data-testid="composer-dictation-lock"
                    onClick={() => setDictationLocked(true)}
                    aria-label={bi('锁定录音', 'Lock recording', lang)}
                    className="w-7 h-7 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] flex items-center justify-center cursor-pointer"
                  >
                    <Lock className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  data-testid="composer-dictation-pause"
                  onClick={toggleDictationPause}
                  aria-label={dictationPaused ? bi('继续', 'Resume', lang) : bi('暂停', 'Pause', lang)}
                  className="w-7 h-7 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] flex items-center justify-center cursor-pointer"
                >
                  {dictationPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                </button>
                <button
                  type="button"
                  data-testid="composer-dictation-cancel"
                  onClick={cancelDictation}
                  className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] text-[12px] font-medium cursor-pointer"
                >
                  {bi('取消', 'Cancel', lang)}
                </button>
                {dictationLocked ? (
                  <button
                    type="button"
                    data-testid="composer-dictation-send"
                    onClick={() => stopDictation(true)}
                    className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Send className="w-3 h-3" />
                    <span>{bi('发送', 'Send', lang)}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="composer-dictation-stop"
                    onClick={() => void toggleDictation()}
                    className="h-7 px-2.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold cursor-pointer"
                  >
                    {bi('完成', 'Done', lang)}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* Plugin chat.composer.actions slot */}
      <PluginSlotRenderer
        slot="chat.composer.actions"
        agentId={agent.id}
        compact
        onInsertText={(text) => {
          setDraftText(agent.id, draft.text ? `${draft.text}\n${text}` : text);
          textareaRef.current?.focus({ preventScroll: true });
        }}
        className="mb-1.5"
      />

      {/* Teach-by-Demonstration recorder panel */}
      {teachPanelOpen && (
        <TeachRecorderPanel
          agent={agent}
          onClose={() => setTeachPanelOpen(false)}
          onRunSkill={(skillTitle) => {
            void useChatStore.getState().retryMessage(agent.id, bi(
              `请按刚学会的技能「${skillTitle}」执行一遍。`,
              `Please run the newly learned skill "${skillTitle}".`,
              lang,
            ));
          }}
          onSendDraftToChat={(skillTitle, skillContent) => {
            const msg = bi(
              `帮我微调刚录屏学会的技能「${skillTitle}」：\n\n${skillContent}`,
              `Help me refine the recorded skill "${skillTitle}":\n\n${skillContent}`,
              lang,
            );
            setDraftText(agent.id, msg);
            textareaRef.current?.focus({ preventScroll: true });
          }}
        />
      )}

      {/* Unified Sand frosted composer glass box (inline quote + staged attachments + input row) */}
      <div className="relative flex flex-col rounded-[24px] rok-glass bg-[var(--rok-bg-card)]/95 border border-[var(--rok-glass-stroke)] shadow-[var(--rok-shadow-composer)] rok-squircle">
        {/* Borderless inline Quote strip — Plan A Whisper Hairline */}
        {draft.quote && (
          <div
            data-testid="composer-quote-strip"
            className="px-3.5 pt-2.5 pb-0.5 flex items-center justify-between gap-1.5"
          >
            <button
              type="button"
              data-testid="composer-quote-jump-btn"
              onClick={() => setPendingJumpEntryId(draft.quote!.entryId)}
              className="min-w-0 flex-1 flex items-center gap-1.5 text-left text-[12px] leading-[16px] text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer transition-colors"
            >
              <Reply
                className="w-3 h-3 shrink-0"
                style={composerQuoteAccent ? { color: composerQuoteAccent } : undefined}
              />
              {draft.quote.authorName && (
                <span className="font-medium text-[var(--rok-text-secondary)] shrink-0">
                  {draft.quote.authorName}:
                </span>
              )}
              <span className="truncate">
                {stripMarkdownForPreview(draft.quote.excerpt) ||
                  draft.quote.excerpt ||
                  bi('引用了更早的消息', 'Quoted earlier message', lang)}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setQuote(agent.id, undefined)}
              aria-label="Clear quote"
              className="w-5 h-5 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-quaternary-fill)] cursor-pointer shrink-0 transition-colors"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        )}

        {/* Compact 72×72 staged attachment tray inside composer glass box */}
        {draft.attachments.length > 0 && (
          <div
            data-testid="composer-staged-tray"
            className="px-2.5 pt-2.5 pb-1 flex items-center gap-2 overflow-x-auto rok-no-scrollbar"
          >
            {draft.attachments.map((att, idx) => {
              const isVideo = att.mimeType.startsWith('video/') || VIDEO_EXT.test(att.name);
              const isImage = att.mimeType.startsWith('image/') || IMAGE_EXT.test(att.name);
              const vMeta = videoMetaMap[att.id];
              const previewKind = detectDocumentPreviewKind(att.name, att.mimeType);
              const canPreview = isImage || isVideo || Boolean(previewKind);

              const handlePreviewTile = () => {
                if (isImage && att.previewDataUrl) {
                  const imgItems = draft.attachments
                    .filter((a) => (a.mimeType.startsWith('image/') || IMAGE_EXT.test(a.name)) && a.previewDataUrl)
                    .map((a) => ({ id: a.id, name: a.name, src: a.previewDataUrl! }));
                  const imgIdx = Math.max(0, imgItems.findIndex((x) => x.id === att.id));
                  if (imgItems.length > 0) openLightbox(imgItems, imgIdx);
                } else if (isVideo && vMeta?.blobUrl) {
                  openLightbox(
                    [
                      {
                        id: att.id,
                        name: att.name,
                        src: vMeta.blobUrl,
                        kind: 'video',
                        posterUrl: vMeta.posterUrl,
                      },
                    ],
                    0,
                  );
                } else if (previewKind) {
                  setStagedDocPreview({
                    name: att.name,
                    mimeType: att.mimeType,
                    path: att.committedPath,
                    file: attachmentFilesRef.current.get(att.id),
                  });
                }
              };

              return (
                <div
                  key={att.id}
                  draggable
                  onDragStart={() => {
                    dragIdxRef.current = idx;
                  }}
                  onDragOver={(e) => {
                    if (dragIdxRef.current !== null) {
                      e.preventDefault();
                    }
                  }}
                  onDrop={(e) => {
                    if (dragIdxRef.current === null) return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (dragIdxRef.current !== idx) {
                      reorderDraftAttachments(agent.id, dragIdxRef.current, idx);
                    }
                    dragIdxRef.current = null;
                  }}
                  data-testid={`composer-attachment-${att.id}`}
                  className={`relative w-[72px] h-[72px] rounded-[12px] border bg-[var(--rok-bg-card)] overflow-hidden shrink-0 flex items-center justify-center group/tile ${
                    att.status === 'error' ? 'border-[var(--rok-danger)]' : 'border-[var(--rok-border-subtle)]'
                  }`}
                >
                <button
                  type="button"
                  onClick={canPreview ? handlePreviewTile : undefined}
                  className={`w-full h-full flex flex-col items-center justify-center p-1.5 ${
                    canPreview ? 'cursor-pointer' : 'cursor-default'
                  }`}
                >
                  {att.previewDataUrl ? (
                    <img src={att.previewDataUrl} alt={att.name} className="w-full h-full object-cover rounded-[10px]" />
                  ) : isVideo ? (
                    <div className="relative w-full h-full rounded-[10px] bg-black/90 overflow-hidden flex items-center justify-center">
                      {vMeta?.posterUrl ? (
                        <img src={vMeta.posterUrl} alt={att.name} className="w-full h-full object-cover" />
                      ) : (
                        <FileKindIcon filename={att.name} mimeType={att.mimeType} size="sm" />
                      )}
                      <VideoDurationPill
                        durationSec={vMeta?.durationSec}
                        className="absolute bottom-1 left-1"
                      />
                    </div>
                  ) : (
                    <>
                      <FileKindIcon filename={att.name} mimeType={att.mimeType} size="sm" />
                      <div className="text-[10px] truncate w-[74px] mt-1 text-center text-[var(--rok-text-secondary)]">
                        {att.name}
                      </div>
                    </>
                  )}
                </button>

                {att.status === 'uploading' && (
                  <div className="absolute inset-0 bg-black/50 text-white flex flex-col items-center justify-center text-[10px] font-mono">
                    <Loader2 className="w-4 h-4 animate-spin mb-0.5" />
                    <span>{att.uploadProgress ?? 0}%</span>
                  </div>
                )}

                {att.status === 'error' && (
                  <button
                    type="button"
                    data-testid={`composer-attachment-retry-${att.id}`}
                    title={att.error || bi('点击重试上传', 'Retry upload', lang)}
                    onClick={() => {
                      const file = attachmentFilesRef.current.get(att.id);
                      if (file) {
                        void uploadSingleAttachment(att.id, file);
                      } else {
                        pushToast(att.error || bi('请重新选择文件上传', 'Please re-attach file to retry', lang), 'warning');
                      }
                    }}
                    className="absolute inset-0 bg-[var(--rok-danger)]/80 text-white flex flex-col items-center justify-center text-[10px] font-semibold cursor-pointer hover:bg-[var(--rok-danger)]/90 transition"
                  >
                    <RefreshCw className="w-3.5 h-3.5 mb-0.5" />
                    <span>{bi('重试', 'Retry', lang)}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    uploadAbortControllersRef.current.get(att.id)?.abort();
                    uploadAbortControllersRef.current.delete(att.id);
                    attachmentFilesRef.current.delete(att.id);
                    revokeAttachmentObjectUrl(att.id);
                    setVideoMetaMap((prev) => {
                      if (!(att.id in prev)) return prev;
                      const next = { ...prev };
                      delete next[att.id];
                      return next;
                    });
                    removeDraftAttachment(agent.id, att.id);
                    onRemoveAttachment?.(att.id);
                  }}
                  aria-label="Remove attachment"
                  className="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/70 text-white flex items-center justify-center cursor-pointer z-10 hover:bg-black"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
              );
            })}
          </div>
        )}

        {/* Main composer input row */}
        <div className="min-h-[44px] px-2 py-1 flex items-end gap-1.5">
          {/* Leading + button */}
          <div ref={attachContainerRef} className="relative self-end mb-0.5">
          <button
            type="button"
            data-testid="composer-attach-btn"
            aria-expanded={attachOpen}
            onClick={() => setAttachOpen((o) => !o)}
            aria-label={bi('添加附件或语音通话', 'Attach or voice call', lang)}
            className="w-8 h-8 rounded-full bg-[#1c1c1c0d] hover:bg-[#1c1c1c17] dark:bg-[var(--rok-bg-surface-2)] flex items-center justify-center transition cursor-pointer shrink-0"
          >
            <Plus className={`w-4 h-4 transition-transform duration-150 ${attachOpen ? 'rotate-45' : ''}`} />
          </button>

          {attachOpen && (
            <div
              data-testid="composer-attach-popover"
              className={`absolute ${
                attachPopoverPlacement === 'down' ? 'top-11 left-0' : 'bottom-11 left-0'
              } w-52 rounded-[16px] p-1.5 z-40 text-[13.5px] overflow-hidden ${
                compact
                  ? 'bg-[#FFFFFF] dark:bg-[#1E1E22] border border-black/[0.12] dark:border-white/[0.15] shadow-[0_2px_8px_rgba(0,0,0,0.08)]'
                  : 'rok-pop-glass rok-pop-spring'
              }`}
            >
              <button
                type="button"
                data-testid="composer-attach-media-btn"
                onClick={() => {
                  setAttachOpen(false);
                  imageInputRef.current?.click();
                }}
                className="w-full px-2.5 py-2 rounded-[10px] flex items-center gap-2.5 hover:bg-[#1c1c1c0d] dark:hover:bg-white/10 text-left cursor-pointer transition"
              >
                <ImageIcon className="w-4 h-4 text-[var(--rok-blue-accent)] shrink-0" />
                <span className="text-[var(--rok-text-primary)]">{bi('照片或视频', 'Photo or video', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="composer-attach-file-btn"
                onClick={() => {
                  setAttachOpen(false);
                  fileInputRef.current?.click();
                }}
                className="w-full px-2.5 py-2 rounded-[10px] flex items-center gap-2.5 hover:bg-[#1c1c1c0d] dark:hover:bg-white/10 text-left cursor-pointer transition"
              >
                <Paperclip className="w-4 h-4 text-[#8e8e93] shrink-0" />
                <span className="text-[var(--rok-text-primary)]">{bi('选择文件', 'Choose file', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="composer-teach-task-btn"
                onClick={() => {
                  setAttachOpen(false);
                  setTeachPanelOpen(true);
                }}
                className="w-full px-2.5 py-2 rounded-[10px] flex items-center gap-2.5 hover:bg-[#1c1c1c0d] dark:hover:bg-white/10 text-left cursor-pointer transition"
              >
                <Disc className="w-4 h-4 text-[#DC2626] shrink-0" />
                <span className="text-[var(--rok-text-primary)]">{bi('教它做一项任务', 'Teach it a task', lang)}</span>
              </button>
              {!agent.isGroup && (
                <>
                  <div className="my-1 border-t border-[var(--rok-border-subtle)]" />
                  <button
                    type="button"
                    data-testid="composer-voice-call-btn"
                    onClick={() => {
                      setAttachOpen(false);
                      setVoiceCallAgentId(agent.id);
                      setVoiceCallMeta({ voiceCallMinimized: false });
                      window.dispatchEvent(
                        new CustomEvent('rokbot:voice-call-expand', { detail: { agentId: agent.id } }),
                      );
                    }}
                    className="w-full px-2.5 py-2 rounded-[10px] flex items-center gap-2.5 hover:bg-[#1c1c1c0d] dark:hover:bg-white/10 text-left cursor-pointer transition"
                  >
                    <Phone className="w-4 h-4 text-[var(--rok-success)] shrink-0" />
                    <span className="text-[var(--rok-text-primary)]">
                      {voiceCallAgentId === agent.id
                        ? bi('回到语音通话', 'Return to voice call', lang)
                        : bi('语音通话', 'Voice call', lang)}
                    </span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* Hidden file inputs */}
        <input
          ref={imageInputRef}
          type="file"
          accept="image/*,video/*,audio/*"
          multiple
          className="hidden"
          onChange={(e) => {
            void handleUploadFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            void handleUploadFiles(e.target.files);
            e.target.value = '';
          }}
        />

        {/* Textarea + inline highlight mirror (@BotName / /skill / ghost completion) + 4-line expand toggle */}
        <div className="flex-1 min-w-0 relative py-1.5">
          {showExpandToggle && (
            <button
              type="button"
              data-testid="composer-expand-btn"
              onClick={() => setFullscreenEditorOpen(true)}
              aria-label={bi('全屏编辑', 'Expand editor', lang)}
              title={bi('全屏编辑', 'Expand editor', lang)}
              className="absolute top-1 right-0 z-30 w-6 h-6 rounded-full bg-[var(--rok-bg-surface-2)]/90 text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] flex items-center justify-center cursor-pointer transition"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          )}
          <textarea
            ref={textareaRef}
            data-testid="composer-input"
            rows={1}
            value={draft.text}
            onCompositionStart={() => {
              setIsComposing(true);
              setGhostCompletion('');
            }}
            onCompositionEnd={(e) => {
              setIsComposing(false);
              const el = e.currentTarget;
              const pos = el.selectionStart ?? el.value.length;
              setCaretPos(pos);
              setCaretAtEnd(pos === el.value.length && (el.selectionEnd ?? el.value.length) === el.value.length);
            }}
            onScroll={syncMirrorScrollTop}
            onPaste={(e) => {
              const pastedFiles: File[] = [];
              if (e.clipboardData?.files && e.clipboardData.files.length > 0) {
                for (const f of Array.from(e.clipboardData.files)) {
                  pastedFiles.push(f);
                }
              } else if (e.clipboardData?.items) {
                for (const item of Array.from(e.clipboardData.items)) {
                  if (item.kind === 'file') {
                    const f = item.getAsFile();
                    if (f) pastedFiles.push(f);
                  }
                }
              }
              if (pastedFiles.length > 0) {
                if (!e.clipboardData?.getData('text/plain')) {
                  e.preventDefault();
                }
                void handleUploadFiles(dedupeFiles(pastedFiles));
                return;
              }
              const htmlFlavor = e.clipboardData?.getData('text/html');
              const markdownFlavor = !htmlFlavor ? e.clipboardData?.getData('text/markdown') : '';
              if (markdownFlavor && markdownFlavor.trim()) {
                e.preventDefault();
                const el = e.currentTarget;
                const start = el.selectionStart ?? draft.text.length;
                const end = el.selectionEnd ?? start;
                const next = `${draft.text.slice(0, start)}${markdownFlavor}${draft.text.slice(end)}`;
                setDraftText(agent.id, next);
                const nextPos = start + markdownFlavor.length;
                requestAnimationFrame(() => {
                  textareaRef.current?.setSelectionRange(nextPos, nextPos);
                });
              }
            }}
            onSelect={syncCaretAtEnd}
            onClick={syncCaretAtEnd}
            onKeyUp={syncCaretAtEnd}
            onFocus={() => {
              if (suppressNextFocusRestoreRef.current) {
                suppressNextFocusRestoreRef.current = false;
                return;
              }
              setSuggestionsSuppressed(false);
              const wasDismissed = suggestionsDismissed;
              if (wasDismissed) {
                setSuggestionsDismissed(false);
                writeSuggestionsDismissedAt(hostId, agent.id, 0);
              }
              if (
                !isRunning &&
                !lastEntryStreaming &&
                inFlightSuggestionKeyRef.current !== suggestionFetchKey &&
                draft.text.trim().length === 0 &&
                (suggestions.length === 0 ||
                  wasDismissed ||
                  ['busy', 'fallback', 'model-error', 'model-unavailable'].includes(suggestionsSourceRef.current) ||
                  (hasEntries && !suggestions.some((s) => s.kind === 'ai' || s.kind === 'frequent')))
              ) {
                fetchSuggestions({ background: false }, { current: false });
              }
            }}
            onChange={(e) => {
              const next = e.target.value;
              const nextCaret = e.target.selectionStart ?? next.length;
              setDraftText(agent.id, next);
              setCaretPos(nextCaret);
              setDismissedGhostForText(null);
              setDismissedTriggerKey(null);
              const atEnd = nextCaret === next.length && (e.target.selectionEnd ?? next.length) === next.length;
              setCaretAtEnd(atEnd);
              if (!atEnd) {
                setGhostCompletion('');
              } else if (ghostCompletion) {
                const base = ghostBaseTextRef.current;
                if (next.startsWith(base) && next.length >= base.length) {
                  const typedSuffix = next.slice(base.length);
                  if (typedSuffix.length > 0) {
                    if (ghostCompletion.startsWith(typedSuffix)) {
                      ghostBaseTextRef.current = next;
                      setGhostCompletion(ghostCompletion.slice(typedSuffix.length));
                    } else {
                      setGhostCompletion('');
                    }
                  }
                } else {
                  setGhostCompletion('');
                }
              }
              syncMirrorScrollTop();
            }}
            onKeyDown={(e) => {
              const composing =
                isComposing ||
                e.nativeEvent.isComposing ||
                e.nativeEvent.keyCode === 229 ||
                e.key === 'Process';

              // Keyboard navigation in @ / : autocomplete popups
              if (!composing && activeMenuCount > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActiveMenuIndex((i) => (i + 1) % activeMenuCount);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActiveMenuIndex((i) => (i - 1 + activeMenuCount) % activeMenuCount);
                  return;
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault();
                  if (mentionCandidates.length > 0) {
                    const picked = mentionCandidates[Math.min(activeMenuIndex, mentionCandidates.length - 1)];
                    if (picked) selectMentionCandidate(picked);
                  } else if (slashCandidates.length > 0) {
                    const picked = slashCandidates[Math.min(activeMenuIndex, slashCandidates.length - 1)];
                    if (picked) selectSlashCandidate(picked);
                  } else if (emojiCandidates.length > 0) {
                    const picked = emojiCandidates[Math.min(activeMenuIndex, emojiCandidates.length - 1)];
                    if (picked) selectEmojiCandidate(picked);
                  }
                  return;
                }
                if (e.key === 'Escape' && activeTrigger) {
                  e.preventDefault();
                  setDismissedTriggerKey(
                    `${activeTrigger.kind}:${activeTrigger.startIndex}:${activeTrigger.query}`,
                  );
                  return;
                }
              }

              // Atomic Backspace chip delete
              if (!composing && e.key === 'Backspace') {
                const el = e.currentTarget;
                const selStart = el.selectionStart ?? 0;
                const selEnd = el.selectionEnd ?? 0;
                if (selStart === selEnd && selStart > 0) {
                  const chipRange = findAtomicChipRangeBeforeCaret(
                    draft.text,
                    selStart,
                    validMentionNames,
                    validCommandNames,
                  );
                  if (chipRange) {
                    e.preventDefault();
                    const updated =
                      draft.text.slice(0, chipRange.start) + draft.text.slice(chipRange.end);
                    setDraftText(agent.id, updated);
                    setCaretPos(chipRange.start);
                    requestAnimationFrame(() => {
                      el.setSelectionRange(chipRange.start, chipRange.start);
                    });
                    return;
                  }
                }
              }

              if (e.key === 'Escape' && ghostCompletion) {
                e.preventDefault();
                setDismissedGhostForText(draft.text);
                setGhostCompletion('');
                return;
              }
              if (
                !composing &&
                ghostCompletion &&
                (e.key === 'Tab' || (e.key === 'ArrowRight' && caretAtEnd))
              ) {
                e.preventDefault();
                acceptGhostCompletion();
                return;
              }
              if (
                !composing &&
                activeMenuCount === 0 &&
                showSuggestionsBar &&
                displayedSuggestions.length > 0
              ) {
                if (suggestionsDisplayStyle === 'popover' && !draft.text.includes('\n')) {
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActiveSuggestionIndex((i) =>
                      i <= 0 ? displayedSuggestions.length - 1 : i - 1,
                    );
                    return;
                  }
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActiveSuggestionIndex((i) =>
                      i < 0 || i >= displayedSuggestions.length - 1 ? 0 : i + 1,
                    );
                    return;
                  }
                }
                if (
                  suggestionsDisplayStyle === 'popover' &&
                  activeSuggestionIndex >= 0 &&
                  (e.key === 'Enter' || e.key === 'Tab')
                ) {
                  e.preventDefault();
                  const picked = displayedSuggestions[activeSuggestionIndex];
                  setActiveSuggestionIndex(-1);
                  if (picked) handleSuggestionTap(picked);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  if (previewChip) {
                    setPreviewChip(null);
                    return;
                  }
                  setActiveSuggestionIndex(-1);
                  dismissSuggestionsBar();
                  return;
                }
              }
              if (
                !composing &&
                onTabCycleBot &&
                e.key === 'Tab' &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey
              ) {
                e.preventDefault();
                onTabCycleBot(e.shiftKey ? -1 : 1);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey && !composing) {
                e.preventDefault();
                if (canSend) handleSend();
              }
            }}
            placeholder={
              placeholderOverride ??
              (agent.isGroup
                ? bi(`给 ${agent.name} 发消息 · @ 提及成员`, `Message ${agent.name} · @ to mention`, lang)
                : bi(`给 ${agent.name} 发消息`, `Message ${agent.name}`, lang))
            }
            className={`relative z-10 w-full bg-transparent text-[15px] leading-[1.45] outline-none resize-none max-h-[240px] placeholder:text-[#8e8e93] block ${
              showExpandToggle ? 'pr-7' : ''
            } ${draft.text ? 'text-transparent caret-[var(--rok-text-primary)] selection:bg-[var(--rok-blue-accent)]/25' : ''}`}
          />

          {/* Synchronized highlight mirror (behind textarea) */}
          {draft.text && (
            <div
              ref={mirrorOverlayRef}
              data-testid="composer-highlight-mirror"
              aria-hidden="true"
              className={`pointer-events-none absolute inset-0 py-1.5 z-0 overflow-hidden text-[15px] leading-[1.45] whitespace-pre-wrap break-words text-[var(--rok-text-primary)] ${
                showExpandToggle ? 'pr-7' : ''
              }`}
            >
              {highlightedMirrorNodes}
            </div>
          )}

          {/* Synchronized interactive ghost completion overlay (above textarea, click gray text or Tab to accept) */}
          {ghostCompletion && !isComposing && caretAtEnd && (
            <div
              ref={ghostOverlayRef}
              data-testid="composer-ghost-overlay"
              className={`pointer-events-none absolute inset-0 py-1.5 z-20 overflow-hidden text-[15px] leading-[1.45] whitespace-pre-wrap break-words ${
                showExpandToggle ? 'pr-7' : ''
              }`}
            >
              <span className="text-transparent">{draft.text}</span>
              <span
                data-testid="composer-ghost-text"
                onMouseDown={(e) => {
                  e.preventDefault();
                  acceptGhostCompletion();
                }}
                onClick={acceptGhostCompletion}
                className="pointer-events-auto cursor-pointer text-[var(--rok-text-muted)]/60"
              >
                {ghostCompletion}
              </span>
              <button
                type="button"
                tabIndex={-1}
                data-testid="composer-ghost-tab-hint"
                onMouseDown={(e) => {
                  e.preventDefault();
                  acceptGhostCompletion();
                }}
                onClick={acceptGhostCompletion}
                aria-label={bi('接受补全', 'Accept completion', lang)}
                className="pointer-events-auto cursor-pointer ml-1.5 inline-flex items-center px-1.5 py-0 rounded border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)]/85 text-[10.5px] leading-[1.4] font-mono text-[var(--rok-text-muted)] align-baseline hover:text-[var(--rok-text-primary)]"
              >
                Tab
              </button>
            </div>
          )}
        </div>

        {/* Trailing smart action: keep Stop accessible while typing during isRunning */}
        <div className="self-end mb-0.5 shrink-0 flex items-center gap-1.5">
          {isRunning && (
            <button
              key="stop"
              type="button"
              data-testid="composer-stop-btn"
              onClick={() => void interruptRun(agent.id)}
              aria-label={bi('停止生成', 'Stop', lang)}
              className="w-8 h-8 rounded-full bg-[var(--rok-danger)] text-white flex items-center justify-center hover:opacity-90 active:scale-95 transition cursor-pointer shrink-0"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
            </button>
          )}
          {canSend ? (
            <button
              key="send"
              type="button"
              data-testid="composer-send-btn"
              onClick={handleSend}
              disabled={sending}
              aria-busy={sending}
              aria-label={sending ? bi('发送中', 'Sending', lang) : failed ? bi('重试发送', 'Retry send', lang) : bi('发送', 'Send', lang)}
              title={sending ? undefined : failed?.lastError}
              className="w-8 h-8 rounded-full bg-[#141414] dark:bg-[var(--rok-accent)] text-white dark:text-[var(--rok-accent-text)] flex items-center justify-center hover:opacity-90 active:scale-95 transition cursor-pointer shrink-0"
            >
              {sending ? <Loader2 className="w-4 h-4 animate-spin" />
                : failed ? <RefreshCw className="w-4 h-4" /> : <ArrowUp className="w-4 h-4" />}
            </button>
          ) : !isRunning && !hasSendingOptimistic ? (
            <button
              key="mic"
              type="button"
              data-testid="composer-mic-btn"
              onPointerDown={(e) => {
                prewarmAudioContext();
                suppressNextMicClickRef.current = false;
                if (dictating || (typeof e.button === 'number' && e.button !== 0)) return;
                pointerHoldRef.current = { startX: e.clientX, startY: e.clientY, active: false };
                if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
                holdTimerRef.current = setTimeout(() => {
                  if (!pointerHoldRef.current) return;
                  pointerHoldRef.current.active = true;
                  void startDictationRecording();
                }, 220);
              }}
              onPointerMove={(e) => {
                const h = pointerHoldRef.current;
                if (!h || !h.active) return;
                const dx = e.clientX - h.startX;
                const dy = e.clientY - h.startY;
                setHoldSlideCancel(dx < -60);
                if (dy < -48) {
                  setDictationLocked(true);
                  suppressNextMicClickRef.current = true;
                  pointerHoldRef.current = null;
                }
              }}
              onPointerUp={() => {
                if (holdTimerRef.current) {
                  clearTimeout(holdTimerRef.current);
                  holdTimerRef.current = null;
                }
                const h = pointerHoldRef.current;
                pointerHoldRef.current = null;
                if (h?.active) {
                  suppressNextMicClickRef.current = true;
                  if (holdSlideCancel) {
                    cancelDictation();
                  } else {
                    stopDictation(false);
                  }
                }
              }}
              onPointerCancel={() => {
                if (holdTimerRef.current) {
                  clearTimeout(holdTimerRef.current);
                  holdTimerRef.current = null;
                }
                pointerHoldRef.current = null;
                suppressNextMicClickRef.current = false;
                setHoldSlideCancel(false);
              }}
              onClick={() => {
                if (suppressNextMicClickRef.current) {
                  suppressNextMicClickRef.current = false;
                  return;
                }
                if (pointerHoldRef.current?.active) return;
                void toggleDictation();
              }}
              aria-label={bi('语音输入', 'Dictate', lang)}
              title={bi('点按或长按语音输入', 'Tap or hold to dictate', lang)}
              className={`w-8 h-8 rounded-full flex items-center justify-center transition cursor-pointer shrink-0 ${
                dictating
                  ? 'bg-[var(--rok-danger)] text-white animate-pulse'
                  : 'text-[#8e8e93] hover:text-[var(--rok-text-primary)] hover:bg-[#1c1c1c0a] dark:hover:bg-white/10'
              }`}
            >
              {dictating ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
          ) : null}
        </div>
        </div>
      </div>

      {/* Fullscreen Editor Modal (>= 4 lines) */}
      <Modal
        open={fullscreenEditorOpen}
        onClose={() => setFullscreenEditorOpen(false)}
        title={bi(`编辑发给 ${agent.name} 的消息`, `Compose message to ${agent.name}`, lang)}
        maxWidthClass="max-w-2xl"
        testId="composer-fullscreen-modal"
      >
        <div className="p-4 space-y-3">
          <textarea
            ref={fullscreenTextareaRef}
            data-testid="composer-fullscreen-input"
            autoFocus
            rows={12}
            value={draft.text}
            onChange={(e) => setDraftText(agent.id, e.target.value)}
            placeholder={
              agent.isGroup
                ? bi(`给 ${agent.name} 发消息 · @ 提及成员`, `Message ${agent.name} · @ to mention`, lang)
                : bi(`给 ${agent.name} 发消息`, `Message ${agent.name}`, lang)
            }
            className="w-full p-3 rounded-[14px] bg-[var(--rok-bg-surface-2)] text-[15px] leading-[1.5] outline-none resize-y border border-[var(--rok-border-subtle)]"
          />
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setFullscreenEditorOpen(false)}
              className="h-9 px-3.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[13px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Minimize2 className="w-3.5 h-3.5" />
              <span>{bi('收起', 'Collapse', lang)}</span>
            </button>
            <button
              type="button"
              data-testid="composer-fullscreen-send-btn"
              disabled={!canSend || sending}
              onClick={() => {
                setFullscreenEditorOpen(false);
                handleSend();
              }}
              className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
            >
              <ArrowUp className="w-4 h-4" />
              <span>{bi('发送', 'Send', lang)}</span>
            </button>
          </div>
        </div>
      </Modal>

      {/* Staged File Preview Modal */}
      {stagedDocPreview && (
        <DocumentPreviewModal
          open
          onClose={() => setStagedDocPreview(null)}
          agentId={agent.id}
          name={stagedDocPreview.name}
          mimeType={stagedDocPreview.mimeType}
          path={stagedDocPreview.path}
          loadBase64={
            stagedDocPreview.file
              ? async () => arrayBufferToBase64(await readBlobAsArrayBuffer(stagedDocPreview.file!))
              : undefined
          }
          lang={lang}
        />
      )}
    </div>
  );
};

export const Composer = React.memo(ComposerInner);
Composer.displayName = 'Composer';
