import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowLeftRight, FileText, Loader2 } from 'lucide-react';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { bi, formatChatDividerTime, formatExactClock } from '@/lib/i18n';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore, type AgentExchangeTarget, type LightboxImageItem } from '@/stores/ui-store';
import { api } from '@/transport';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { MarkdownContent } from './MarkdownContent';

export type { AgentExchangeTarget };

interface ExchangeAttachment {
  id?: string;
  kind?: string;
  name?: string;
  fileName?: string;
  url?: string;
  path?: string;
  mimeType?: string;
}

interface RawExchangeEntry {
  id?: string;
  content?: string;
  text?: string;
  role?: string;
  timestampMs?: number;
  fromAgent?: { id?: string; name?: string } | string;
  toAgent?: { id?: string; name?: string } | string;
  message?: { content?: string; text?: string };
  attachments?: ExchangeAttachment[];
}

const FIVE_MIN_MS = 5 * 60 * 1000;
const LIMIT_STEPS = [50, 150, 300] as const;
const JUMP_TO_BOTTOM_THRESHOLD_PX = 340;

interface CachedExchangePayload {
  entries: TolerantTranscriptEntry[];
  peer: AgentSummary | null;
}

const EXCHANGE_MEMORY_CACHE_MAX = 64;
const exchangeMemoryCache = new Map<string, CachedExchangePayload>();
let exchangeCacheEpoch = 0;
let exchangeCleanupWired = false;

export function clearAgentExchangeCache(): void {
  exchangeCacheEpoch += 1;
  exchangeMemoryCache.clear();
}

export function getAgentExchangeCacheStatsForTesting(): {
  size: number;
  maxSize: number;
  keys: string[];
} {
  return {
    size: exchangeMemoryCache.size,
    maxSize: EXCHANGE_MEMORY_CACHE_MAX,
    keys: Array.from(exchangeMemoryCache.keys()),
  };
}

function getExchangeSessionScope(state: {
  hostId?: string | null;
  activeAccount?: { id?: string | null; gatewayUrl?: string | null } | null;
}): string {
  return [state.hostId ?? '', state.activeAccount?.id ?? '', state.activeAccount?.gatewayUrl ?? '']
    .filter(Boolean)
    .join('|');
}

function ensureExchangeCacheCleanupWired(): void {
  if (exchangeCleanupWired) return;
  exchangeCleanupWired = true;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', clearAgentExchangeCache);
  }
  try {
    let prevAuth = useSessionStore.getState().authenticated;
    let prevScope = getExchangeSessionScope(useSessionStore.getState());
    useSessionStore.subscribe((state) => {
      const nextAuth = state.authenticated;
      const nextScope = getExchangeSessionScope(state);
      if ((prevAuth && !nextAuth) || (prevScope && nextScope !== prevScope)) {
        clearAgentExchangeCache();
      }
      prevAuth = nextAuth;
      prevScope = nextScope;
    });
  } catch {
    // ignore if store not available in isolated environments
  }
}

function getExchangeMemoryCached(key: string): CachedExchangePayload | undefined {
  ensureExchangeCacheCleanupWired();
  const hit = exchangeMemoryCache.get(key);
  if (hit !== undefined) {
    exchangeMemoryCache.delete(key);
    exchangeMemoryCache.set(key, hit);
  }
  return hit;
}

function setExchangeMemoryCached(key: string, payload: CachedExchangePayload): void {
  ensureExchangeCacheCleanupWired();
  if (exchangeMemoryCache.has(key)) {
    exchangeMemoryCache.delete(key);
  } else if (exchangeMemoryCache.size >= EXCHANGE_MEMORY_CACHE_MAX) {
    const oldest = exchangeMemoryCache.keys().next().value;
    if (oldest !== undefined) exchangeMemoryCache.delete(oldest);
  }
  exchangeMemoryCache.set(key, payload);
}

function makeExchangeCacheKey(gatewayUrl: string | undefined, agentId: string, peerAgentId: string): string {
  return `${(gatewayUrl ?? '').trim()}::${agentId}::${peerAgentId}`;
}

function resolveRef(ref: RawExchangeEntry['fromAgent']): { id?: string; name?: string } | null {
  if (!ref) return null;
  if (typeof ref === 'string') return { id: ref, name: ref };
  if (ref.id || ref.name) return { id: ref.id, name: ref.name };
  return null;
}

function isImageAttachment(att: ExchangeAttachment): boolean {
  if (att.kind === 'image') return true;
  if (att.mimeType?.startsWith('image/')) return true;
  const label = (att.name ?? att.fileName ?? att.url ?? att.path ?? '').toLowerCase();
  return /\.(png|jpe?g|gif|webp|avif|svg|bmp)(\?|$)/.test(label);
}

/**
 * 1:1 replica of upstream Electron 1.11.1 `sand-exchange-sheet` (`V2`).
 * Covers the chat stage with a solid chat-canvas sheet, real outbound/inbound
 * chat bubbles (max-w 768px), bottom fade gradient, and floating "Close chat" pill.
 */
export const AgentExchangeDrawer: React.FC<{
  target: AgentExchangeTarget | null;
  onClose: () => void;
  /** When true (mounted inside ChatPane), uses `absolute inset-0` and lets ChatPane's header morph into `[Self ⇄ Peer]`. */
  embedded?: boolean;
}> = ({ target, onClose, embedded = false }) => {
  const lang = useSessionStore((s) => s.lang);
  const hostSettings = useSessionStore((s) => s.hostSettings);
  const gatewayUrl = useSessionStore((s) => s.activeAccount?.gatewayUrl);
  const agents = useRosterStore((s) => s.agents);
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const openLightbox = useUiStore((s) => s.openLightbox);
  const timeZone = hostSettings.userTimeZoneOverride ? hostSettings.userTimeZone : undefined;

  const cacheKey = target ? makeExchangeCacheKey(gatewayUrl, target.agentId, target.peerAgentId) : null;

  const [limitStep, setLimitStep] = useState(0);
  const limit = LIMIT_STEPS[limitStep] ?? 300;
  const [loading, setLoading] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [showSpinner, setShowSpinner] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [entries, setEntries] = useState<TolerantTranscriptEntry[]>(
    () => (cacheKey ? getExchangeMemoryCached(cacheKey)?.entries : undefined) ?? [],
  );
  const [peerFromServer, setPeerFromServer] = useState<AgentSummary | null>(
    () => (cacheKey ? getExchangeMemoryCached(cacheKey)?.peer : undefined) ?? null,
  );
  const [exiting, setExiting] = useState(false);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const didInitialScrollRef = useRef(false);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closedRef = useRef(false);
  const prevTargetKeyRef = useRef<string | null>(null);
  const prevScrollHeightRef = useRef<number | null>(null);
  const jumpingToBottomUntilRef = useRef(0);
  const lastScrollTopRef = useRef(0);

  const targetKey = target ? `${target.agentId}::${target.peerAgentId}` : null;

  const syncJumpToBottomVisibility = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      setShowJumpToBottom(false);
      return;
    }
    const distFromBottom = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
    const scrolledUp = el.scrollTop < lastScrollTopRef.current - 2;
    lastScrollTopRef.current = el.scrollTop;
    if (scrolledUp || distFromBottom <= 16) {
      jumpingToBottomUntilRef.current = 0;
    }
    if (Date.now() < jumpingToBottomUntilRef.current) {
      setShowJumpToBottom((prev) => (prev ? false : prev));
      return;
    }
    const next = distFromBottom >= JUMP_TO_BOTTOM_THRESHOLD_PX;
    setShowJumpToBottom((prev) => (prev === next ? prev : next));
  }, []);

  const handleJumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      Boolean(window.matchMedia('(prefers-reduced-motion: reduce)')?.matches);
    const useSmooth =
      !prefersReducedMotion && distFromBottom <= 2400 && typeof el.scrollTo === 'function';
    setShowJumpToBottom(false);
    if (useSmooth) {
      jumpingToBottomUntilRef.current = Date.now() + 900;
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      jumpingToBottomUntilRef.current = 0;
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    }
  }, []);

  // Reset state cleanly when target changes (seeding synchronously from cache to avoid flicker)
  useEffect(() => {
    if (prevTargetKeyRef.current !== targetKey) {
      prevTargetKeyRef.current = targetKey;
      didInitialScrollRef.current = false;
      prevScrollHeightRef.current = null;
      jumpingToBottomUntilRef.current = 0;
      lastScrollTopRef.current = 0;
      const cached = cacheKey ? getExchangeMemoryCached(cacheKey) : undefined;
      setLimitStep(0);
      setEntries(cached?.entries ?? []);
      setPeerFromServer(cached?.peer ?? null);
      setError(null);
      setExiting(false);
      setShowJumpToBottom(false);
      closedRef.current = false;
      if (exitTimerRef.current) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    }
  }, [targetKey, cacheKey]);

  const finishClose = useCallback(() => {
    if (closedRef.current) return;
    closedRef.current = true;
    if (exitTimerRef.current) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    onClose();
  }, [onClose]);

  const requestClose = useCallback(() => {
    if (exiting || closedRef.current) return;
    setExiting(true);
    exitTimerRef.current = setTimeout(() => {
      finishClose();
    }, 160);
  }, [exiting, finishClose]);

  useEffect(() => {
    return () => {
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
    };
  }, []);

  // Listen to Escape & upstream `sand-exchange-sheet-back` event (e.g. clicking self pill in ChatPane header)
  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        requestClose();
      }
    };
    const onBackEvent = () => {
      requestClose();
    };
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('rokbot:exchange-sheet-close', onBackEvent);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('rokbot:exchange-sheet-close', onBackEvent);
    };
  }, [target, requestClose]);

  useEffect(() => {
    if (!loading || loadingEarlier) {
      setShowSpinner(false);
      return;
    }
    const t = setTimeout(() => setShowSpinner(true), 220);
    return () => clearTimeout(t);
  }, [loading, loadingEarlier]);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    const isEarlierFetch = limitStep > 0;
    const startEpoch = exchangeCacheEpoch;
    const cached = cacheKey ? getExchangeMemoryCached(cacheKey) : undefined;
    if (isEarlierFetch) {
      setLoadingEarlier(true);
      if (scrollRef.current) {
        prevScrollHeightRef.current = scrollRef.current.scrollHeight;
      }
    } else if (!cached || cached.entries.length === 0) {
      setLoading(true);
      setError(null);
    }

    void api
      .getAgentExchange(target.agentId, target.peerAgentId, limit)
      .then((res) => {
        if (cancelled || startEpoch !== exchangeCacheEpoch) return;
        const list = Array.isArray(res)
          ? (res as unknown as TolerantTranscriptEntry[])
          : Array.isArray(res?.entries)
            ? res.entries
            : Array.isArray(res?.items)
              ? res.items
              : [];
        const peerObj = res && !Array.isArray(res) && res.peer ? res.peer : null;
        if (list.length > 0 || !cached || cached.entries.length === 0) {
          setEntries(list);
        }
        if (peerObj) {
          setPeerFromServer(peerObj);
        }
        if (cacheKey && list.length > 0) {
          setExchangeMemoryCached(cacheKey, {
            entries: list,
            peer: peerObj ?? cached?.peer ?? null,
          });
        }
      })
      .catch((err) => {
        if (cancelled) return;
        if (!cached || cached.entries.length === 0) {
          setError(
            err instanceof Error
              ? err.message
              : bi('加载 Bot 对话失败', 'Failed to load exchange', lang),
          );
        }
      })
      .finally(() => {
        if (cancelled) return;
        setLoading(false);
        setLoadingEarlier(false);
      });

    return () => {
      cancelled = true;
    };
  }, [target, limit, limitStep, lang, cacheKey]);

  // Auto-scroll to bottom on initial load; preserve scroll position on "Show earlier"
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || loading) return;
    if (prevScrollHeightRef.current !== null) {
      const delta = el.scrollHeight - prevScrollHeightRef.current;
      el.scrollTop = Math.max(0, el.scrollTop + delta);
      prevScrollHeightRef.current = null;
    } else if (!didInitialScrollRef.current && entries.length > 0) {
      el.scrollTop = el.scrollHeight;
      didInitialScrollRef.current = true;
    }
    lastScrollTopRef.current = el.scrollTop;
    syncJumpToBottomVisibility();
  }, [entries, loading, syncJumpToBottomVisibility]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      syncJumpToBottomVisibility();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [targetKey, syncJumpToBottomVisibility]);

  if (!target) return null;

  const peerAgent =
    agents.find((a) => a.id === target.peerAgentId || a.name === target.peerName) ?? peerFromServer;
  const selfAgent = agents.find((a) => a.id === target.agentId);
  const displaySelfName = selfAgent?.name || target.agentId;
  const displayPeerName = peerAgent?.name || target.peerName || target.peerAgentId;
  const canShowEarlier = entries.length >= limit && limitStep < LIMIT_STEPS.length - 1;

  // Collect all image attachments for lightbox navigation
  const allLightboxImages: LightboxImageItem[] = [];
  for (const entry of entries) {
    const rec = entry as RawExchangeEntry;
    if (!Array.isArray(rec.attachments)) continue;
    rec.attachments.forEach((att, attIdx) => {
      const rawSrc = att.url ?? att.path;
      if (!rawSrc || !isImageAttachment(att)) return;
      allLightboxImages.push({
        id: att.id ?? `${rec.id ?? 'ex'}-${attIdx}`,
        src: api.transport.assetUrl(rawSrc),
        name: att.name ?? att.fileName ?? 'image',
        path: att.path,
        agentId: target.agentId,
      });
    });
  }

  return (
    <div
      data-testid="agent-exchange-drawer"
      data-exchange-sheet=""
      data-exiting={exiting ? 'true' : undefined}
      role="dialog"
      aria-label={bi('Bot 间对话', 'Bot exchange', lang)}
      className={`${
        embedded ? 'absolute inset-0 z-[25]' : 'fixed inset-0 z-50'
      } pointer-events-none select-none`}
    >
      {/* Animated sheet surface (matches upstream sand-exchange-sheet__sheet) */}
      <div
        onAnimationEnd={(e) => {
          if (exiting && e.target === e.currentTarget) {
            finishClose();
          }
        }}
        className={`absolute inset-0 pointer-events-auto ${
          exiting ? 'rok-exchange-sheet-out' : 'rok-exchange-sheet-in'
        }`}
      >
        {/* Solid scrim matching chat canvas background */}
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-[var(--rok-bg-paper)]"
        />

        {/* Standalone header pill when not embedded in ChatPane */}
        {!embedded && (
          <div className="pointer-events-none absolute top-0 inset-x-0 h-[56px] px-4 flex items-center justify-center z-[5]">
            <div
              data-testid="chat-header-exchange-pill"
              className="pointer-events-auto h-9 px-2 rounded-full rok-menu-opaque flex items-center gap-1 shadow-[0_4px_20px_rgba(28,28,28,0.06)]"
            >
              <button
                type="button"
                onClick={requestClose}
                className="h-7 pl-1 pr-2 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--rok-text-primary)] cursor-pointer transition-colors"
                title={bi('返回当前对话', 'Return to chat', lang)}
              >
                <RokBotLivingAvatar
                  id={selfAgent?.id ?? target.agentId}
                  name={displaySelfName}
                  avatarStyle={(selfAgent as { avatarStyle?: string } | undefined)?.avatarStyle}
                  avatarShape={(selfAgent as { avatarShape?: string } | undefined)?.avatarShape}
                  avatarColor={(selfAgent as { avatarColor?: string } | undefined)?.avatarColor}
                  avatarUrl={selfAgent?.avatarUrl}
                  avatarDataUrl={selfAgent?.avatarDataUrl}
                  size={22}
                />
                <span className="truncate max-w-[140px]">{displaySelfName}</span>
              </button>
              <ArrowLeftRight className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" aria-hidden="true" />
              <button
                type="button"
                data-testid="agent-exchange-open-chat"
                onClick={() => {
                  selectAgent(peerAgent?.id ?? target.peerAgentId);
                  finishClose();
                }}
                className="h-7 pl-1 pr-2 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--rok-text-primary)] cursor-pointer transition-colors"
                title={bi(`打开与 ${displayPeerName} 的对话`, `Open chat with ${displayPeerName}`, lang)}
              >
                <RokBotLivingAvatar
                  id={peerAgent?.id ?? target.peerAgentId}
                  name={displayPeerName}
                  avatarStyle={(peerAgent as { avatarStyle?: string } | undefined)?.avatarStyle}
                  avatarShape={(peerAgent as { avatarShape?: string } | undefined)?.avatarShape}
                  avatarColor={(peerAgent as { avatarColor?: string } | undefined)?.avatarColor}
                  avatarUrl={peerAgent?.avatarUrl ?? target.peerAvatar}
                  avatarDataUrl={peerAgent?.avatarDataUrl}
                  size={22}
                />
                <span className="truncate max-w-[140px]">{displayPeerName}</span>
              </button>
            </div>
          </div>
        )}

        {/* Scrollable transcript area (matches upstream sand-exchange-sheet__messages) */}
        <div
          ref={scrollRef}
          role="log"
          aria-live="off"
          aria-busy={loading}
          aria-label={bi('Bot 间对话记录', 'Bot exchange transcript', lang)}
          tabIndex={0}
          onScroll={syncJumpToBottomVisibility}
          onWheel={(e) => {
            if (e.deltaY < 0) jumpingToBottomUntilRef.current = 0;
          }}
          onTouchStart={() => {
            jumpingToBottomUntilRef.current = 0;
          }}
          className="absolute inset-x-0 top-0 bottom-[64px] z-[1] overflow-y-auto overflow-x-hidden select-text cursor-text focus:outline-none [scrollbar-gutter:stable]"
        >
          <div className="min-h-full px-[max(16px,calc(50%-384px))] pt-[76px] pb-[44px] flex flex-col">
            {canShowEarlier && !loading && (
              <div className="flex justify-center mb-4">
                <button
                  type="button"
                  data-testid="agent-exchange-show-earlier"
                  disabled={loadingEarlier}
                  onClick={() => setLimitStep((s) => Math.min(LIMIT_STEPS.length - 1, s + 1))}
                  className="h-8 px-3.5 rounded-full bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border)] text-[12.5px] font-medium text-[var(--rok-text-secondary)] inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-60"
                >
                  {loadingEarlier && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{bi('显示更早消息', 'Show earlier', lang)}</span>
                </button>
              </div>
            )}

            {loading ? (
              showSpinner ? (
                <div
                  data-testid="agent-exchange-spinner"
                  className="flex-1 flex items-center justify-center py-12 text-[var(--rok-text-muted)]"
                >
                  <Loader2 className="w-5 h-5 animate-spin" />
                </div>
              ) : null
            ) : error ? (
              <div className="my-auto mx-auto max-w-sm px-4 py-3 rounded-[14px] bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-[13px] text-center">
                {error}
              </div>
            ) : entries.length === 0 ? (
              <div
                data-testid="agent-exchange-empty"
                className="flex-1 flex flex-col items-center justify-center py-12 text-center gap-1.5"
              >
                <div className="text-[14px] text-[var(--rok-text-muted)]">
                  {bi('此智能体暂无消息', 'No messages from this agent yet', lang)}
                </div>
              </div>
            ) : (
              <div className="flex flex-col mt-auto">
                {entries.map((entry, idx) => {
                  const rec = entry as RawExchangeEntry;
                  const body =
                    rec.content ?? rec.text ?? rec.message?.content ?? rec.message?.text ?? '';
                  const fromRef = resolveRef(rec.fromAgent);
                  const toRef = resolveRef(rec.toAgent);

                  // Determine side: Peer -> Self (left/inbound), Self -> Peer (right/outbound)
                  let isFromPeer = false;
                  if (fromRef?.id) {
                    isFromPeer =
                      fromRef.id === target.peerAgentId ||
                      (fromRef.id !== target.agentId && toRef?.id === target.agentId);
                  } else if (fromRef?.name) {
                    isFromPeer =
                      fromRef.name === displayPeerName && fromRef.name !== displaySelfName;
                  } else if (toRef?.id) {
                    isFromPeer = toRef.id === target.agentId;
                  } else {
                    isFromPeer = rec.role === 'user';
                  }

                  const prevRec = idx > 0 ? (entries[idx - 1] as RawExchangeEntry) : null;
                  const prevFromRef = prevRec ? resolveRef(prevRec.fromAgent) : null;
                  const prevToRef = prevRec ? resolveRef(prevRec.toAgent) : null;
                  let prevIsFromPeer: boolean | null = null;
                  if (prevRec) {
                    if (prevFromRef?.id) {
                      prevIsFromPeer =
                        prevFromRef.id === target.peerAgentId ||
                        (prevFromRef.id !== target.agentId && prevToRef?.id === target.agentId);
                    } else if (prevFromRef?.name) {
                      prevIsFromPeer =
                        prevFromRef.name === displayPeerName &&
                        prevFromRef.name !== displaySelfName;
                    } else if (prevToRef?.id) {
                      prevIsFromPeer = prevToRef.id === target.agentId;
                    } else {
                      prevIsFromPeer = prevRec.role === 'user';
                    }
                  }

                  const ts = typeof rec.timestampMs === 'number' ? rec.timestampMs : undefined;
                  const prevTs =
                    prevRec && typeof prevRec.timestampMs === 'number'
                      ? prevRec.timestampMs
                      : undefined;
                  const showDivider =
                    ts !== undefined && (prevTs === undefined || ts - prevTs > FIVE_MIN_MS);
                  const showSpeakerHeader =
                    prevIsFromPeer === null || prevIsFromPeer !== isFromPeer || showDivider;

                  const speakerAgent = isFromPeer ? peerAgent : selfAgent;
                  const speakerId = isFromPeer ? target.peerAgentId : target.agentId;
                  const speakerName = isFromPeer ? displayPeerName : displaySelfName;
                  const attachments = Array.isArray(rec.attachments) ? rec.attachments : [];

                  return (
                    <React.Fragment key={rec.id ?? idx}>
                      {showDivider && ts !== undefined && (
                        <div className="my-4 flex items-center justify-center">
                          <span className="text-[11.5px] font-medium text-[var(--rok-text-muted)] tabular-nums">
                            {formatChatDividerTime(ts, lang, timeZone)}
                          </span>
                        </div>
                      )}
                      <div
                        data-testid={`agent-exchange-item-${rec.id ?? idx}`}
                        data-exchange-side={isFromPeer ? 'peer' : 'self'}
                        className={`flex flex-col items-start w-full min-w-0 ${
                          showSpeakerHeader ? (showDivider ? 'mt-0.5' : 'mt-3.5') : 'mt-1.5'
                        }`}
                      >
                        {showSpeakerHeader && (
                          <div className="flex items-center gap-1.5 mb-1 pl-7">
                            <span className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
                              {speakerName}
                            </span>
                            {ts !== undefined && (
                              <span className="text-[11px] text-[var(--rok-text-muted)] tabular-nums">
                                {formatExactClock(ts, timeZone)}
                              </span>
                            )}
                          </div>
                        )}

                        <div className="flex items-end gap-2 w-full min-w-0">
                          <RokBotLivingAvatar
                            id={speakerAgent?.id ?? speakerId}
                            name={speakerName}
                            avatarStyle={
                              (speakerAgent as { avatarStyle?: string } | undefined)?.avatarStyle
                            }
                            avatarShape={
                              (speakerAgent as { avatarShape?: string } | undefined)?.avatarShape
                            }
                            avatarColor={
                              (speakerAgent as { avatarColor?: string } | undefined)?.avatarColor
                            }
                            avatarUrl={
                              speakerAgent?.avatarUrl ??
                              (isFromPeer ? target.peerAvatar : undefined)
                            }
                            avatarDataUrl={speakerAgent?.avatarDataUrl}
                            size={20}
                          />
                          <div
                            className="min-w-0 max-w-[min(82%,560px)] px-4 py-2.5 text-[14.5px] leading-[1.48] select-text cursor-text break-words bg-[var(--sand-transcript-bubble-agent-fill)] text-[var(--rok-text-primary)] rounded-[18px]"
                          >
                            {body && (
                              <div className="min-w-0 max-w-full [&_.rok-prose]:text-[14.5px] [&_.rok-prose]:leading-[1.48] [&_.rok-prose]:text-inherit">
                                <MarkdownContent content={body} />
                              </div>
                            )}

                            {attachments.length > 0 && (
                              <div className={`flex flex-wrap gap-2 ${body ? 'mt-2' : ''}`}>
                                {attachments.map((att, attIdx) => {
                                  const rawSrc = att.url ?? att.path;
                                  const src = rawSrc ? api.transport.assetUrl(rawSrc) : '';
                                  const label = att.name ?? att.fileName ?? bi('附件', 'Attachment', lang);
                                  if (src && isImageAttachment(att)) {
                                    const lbIdx = allLightboxImages.findIndex(
                                      (img) => img.src === src,
                                    );
                                    return (
                                      <button
                                        key={att.id ?? attIdx}
                                        type="button"
                                        onClick={() =>
                                          openLightbox(
                                            allLightboxImages.length > 0
                                              ? allLightboxImages
                                              : [{ id: `${rec.id ?? idx}-${attIdx}`, src, name: label, agentId: target.agentId }],
                                            lbIdx >= 0 ? lbIdx : 0,
                                          )
                                        }
                                        className="block rounded-[12px] overflow-hidden border border-black/10 dark:border-white/10 cursor-zoom-in"
                                      >
                                        <img
                                          src={src}
                                          alt={label}
                                          className="max-w-[240px] max-h-[200px] object-cover"
                                        />
                                      </button>
                                    );
                                  }
                                  return (
                                    <div
                                      key={att.id ?? attIdx}
                                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] text-[12px] bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] border border-[var(--rok-border-subtle)]"
                                    >
                                      <FileText className="w-3.5 h-3.5 shrink-0" />
                                      <span className="truncate max-w-[180px]">{label}</span>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </React.Fragment>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Bottom fade gradient (matches upstream sand-exchange-sheet__fade-bottom) */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-[64px] h-[40px] z-[3]"
          style={{
            backgroundImage: 'linear-gradient(to top, var(--rok-bg-paper), transparent)',
          }}
        />

        {!exiting && !loading && !error && entries.length > 0 && showJumpToBottom && (
          <button
            type="button"
            data-testid="agent-exchange-jump-to-bottom"
            aria-label={bi('回到底部', 'Jump to latest', lang)}
            onClick={handleJumpToBottom}
            className="rok-jump-btn-in rok-pop-glass absolute bottom-[72px] left-1/2 -translate-x-1/2 z-[4] h-8 px-3 gap-1.5 rounded-full shadow-[0_6px_20px_rgba(0,0,0,0.08)] flex items-center justify-center text-[12px] font-semibold cursor-pointer hover:bg-[var(--rok-bg-surface-2)] transition-[bottom,opacity,transform,background-color] duration-200"
          >
            <ArrowDown className="w-3.5 h-3.5 text-[var(--rok-text-primary)] shrink-0" />
            <span className="text-[var(--rok-text-primary)] whitespace-nowrap">
              {bi('回到底部', 'Jump to latest', lang)}
            </span>
          </button>
        )}
      </div>

      {/* Floating bottom close pill (matches upstream sand-exchange-sheet__footer + eln) */}
      <div
        data-testid="agent-exchange-readonly-footer"
        className={`absolute inset-x-0 bottom-[12px] z-[4] min-h-[40px] flex items-center justify-center pointer-events-none ${
          exiting ? 'rok-exchange-footer-out' : 'rok-exchange-footer-in'
        }`}
      >
        <button
          type="button"
          data-testid="agent-exchange-close"
          onClick={requestClose}
          className="pointer-events-auto h-10 px-5 rounded-full bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border)] shadow-[0_2px_10px_rgba(0,0,0,0.08)] dark:shadow-[0_4px_16px_rgba(0,0,0,0.4)] text-[14px] font-medium text-[var(--rok-text-primary)] cursor-pointer transition active:scale-[0.98]"
        >
          {bi('关闭聊天', 'Close chat', lang)}
        </button>
      </div>
    </div>
  );
};
