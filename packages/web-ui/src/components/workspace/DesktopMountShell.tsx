import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, EyeOff, MessageSquare, Phone, Search } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import {
  getDesktopBridge,
  type DesktopCallBarState,
  type DesktopMountResizeResult,
  type DesktopMountState,
  type SpotlightHoldPickKey,
} from '@/transport/desktop-bridge';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';

const DRAG_THRESHOLD_PX = 4;
const COMPACT_ORB_WINDOW_SIZE = 84;
const CALL_PILL_WINDOW_SIZE = { width: 244, height: 92 };
const MENU_WINDOW_SIZE = { width: 244, height: 488 };
const BOT_USAGE_STORAGE_KEY = 'rokbot.desktopMount.usage.v1';

function parseHoldPickKeyClient(raw: unknown): SpotlightHoldPickKey {
  if (raw === 'Alt' || raw === 'Control' || raw === 'Meta' || raw === 'Shift' || raw === 'off') {
    return raw;
  }
  return 'Alt';
}

function isHoldPickModifierPressed(
  e: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
  key: SpotlightHoldPickKey,
): boolean {
  if (key === 'Alt') return Boolean(e.altKey);
  if (key === 'Control') return Boolean(e.ctrlKey);
  if (key === 'Meta') return Boolean(e.metaKey);
  if (key === 'Shift') return Boolean(e.shiftKey);
  return false;
}

function formatHoldPickKeyLabel(key: SpotlightHoldPickKey): string {
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
  switch (key) {
    case 'Alt':
      return isMac ? '⌥' : 'Alt';
    case 'Control':
      return isMac ? '⌃' : 'Ctrl';
    case 'Meta':
      return isMac ? '⌘' : 'Win';
    case 'Shift':
      return isMac ? '⇧' : 'Shift';
    case 'off':
    default:
      return '';
  }
}

function readUsageCounts(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(BOT_USAGE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function recordBotUsage(agentId: string): void {
  try {
    const counts = readUsageCounts();
    counts[agentId] = (counts[agentId] ?? 0) + 1;
    window.localStorage.setItem(BOT_USAGE_STORAGE_KEY, JSON.stringify(counts));
  } catch {
    // ignore storage errors
  }
}

/**
 * Truly transparent, frameless, draggable desktop companion orb ("Desktop Mount").
 * - Left-click: immediately opens standalone popout chat window for the active Bot.
 * - Right-click: opens the clean, non-blurred Bot-switcher menu sorted by pinned/frequency/recency.
 * - Clicking outside the menu or pressing Escape dismisses it immediately.
 */
export const DesktopMountShell: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const hostSettings = useSessionStore((s) => s.hostSettings);
  const refreshHostContext = useSessionStore((s) => s.refreshHostContext);
  const agents = useRosterStore((s) => s.agents);
  const loadAgents = useRosterStore((s) => s.loadAgents);

  const [mountState, setMountState] = useState<DesktopMountState>({ visible: true });
  const [callState, setCallState] = useState<DesktopCallBarState>({ visible: false });
  const [holdPickKey, setHoldPickKey] = useState<SpotlightHoldPickKey>('Alt');
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [usageVersion, setUsageVersion] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [gazeOffset, setGazeOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [align, setAlign] = useState<{
    horizontalAlign: 'left' | 'right';
    verticalAlign: 'top' | 'bottom';
  }>({
    horizontalAlign: 'right',
    verticalAlign: 'bottom',
  });

  const isDraggingRef = useRef(false);
  const didDragRef = useRef(false);
  const dragOriginRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.add('rok-transparent-shell');
    }
    void Promise.all([refreshHostContext(), loadAgents()]);
    const bridge = getDesktopBridge();
    if (!bridge) return;
    void bridge.desktopMount?.getState().then(setMountState).catch(() => undefined);
    void bridge.callBar?.getState().then(setCallState).catch(() => undefined);
    const refreshSpotlightPrefs = () => {
      void bridge.spotlight
        ?.getPrefs?.()
        .then((prefs) => {
          if (prefs) setHoldPickKey(parseHoldPickKeyClient(prefs.holdPickKey));
        })
        .catch(() => undefined);
    };
    refreshSpotlightPrefs();
    window.addEventListener('focus', refreshSpotlightPrefs);
    const unsubMount = bridge.desktopMount?.onStateChanged(setMountState);
    const unsubCall = bridge.callBar?.onStateChanged(setCallState);
    const unsubDismiss = bridge.desktopMount?.onDismissMenu?.(() => {
      setMenuOpen(false);
      setSearchQuery('');
    });
    return () => {
      window.removeEventListener('focus', refreshSpotlightPrefs);
      unsubMount?.();
      unsubCall?.();
      unsubDismiss?.();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [refreshHostContext, loadAgents]);

  useEffect(() => {
    if (!menuOpen) {
      setSearchQuery('');
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menuOpen]);

  const isCallActive =
    callState.visible &&
    (callState.phase === 'connecting' || callState.phase === 'live');

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.desktopMount) return;
    let cancelled = false;
    const target = menuOpen
      ? MENU_WINDOW_SIZE
      : isCallActive
        ? CALL_PILL_WINDOW_SIZE
        : { width: COMPACT_ORB_WINDOW_SIZE, height: COMPACT_ORB_WINDOW_SIZE };

    void bridge.desktopMount.setIgnoreMouse(true);
    void Promise.resolve(
      bridge.desktopMount.resize(target.width, target.height, { focusable: menuOpen }),
    )
      .then((res) => {
        if (cancelled || !res) return;
        const r = res as DesktopMountResizeResult;
        if (r.horizontalAlign && r.verticalAlign) {
          setAlign({
            horizontalAlign: r.horizontalAlign,
            verticalAlign: r.verticalAlign,
          });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [menuOpen, isCallActive]);

  const sortedBots = useMemo(() => {
    const usage = readUsageCounts();
    void usageVersion;
    const pinnedIds = hostSettings.pinnedAgentIds ?? [];
    const pinOrder = new Map<string, number>();
    pinnedIds.forEach((id, idx) => pinOrder.set(id, idx));

    const list = agents.filter((a) => !a.isGroup && !a.isHiddenFromSidebar);
    return list.sort((a, b) => {
      const aPin = pinOrder.get(a.id);
      const bPin = pinOrder.get(b.id);
      if (aPin !== undefined && bPin !== undefined) return aPin - bPin;
      if (aPin !== undefined) return -1;
      if (bPin !== undefined) return 1;

      const aUse = usage[a.id] ?? 0;
      const bUse = usage[b.id] ?? 0;
      if (bUse !== aUse) return bUse - aUse;

      const aTs = a.lastMessageAt ?? a.lastActivityAt ?? a.updatedAtMs ?? a.updatedAt ?? 0;
      const bTs = b.lastMessageAt ?? b.lastActivityAt ?? b.updatedAtMs ?? b.updatedAt ?? 0;
      if (bTs !== aTs) return bTs - aTs;

      if (hostSettings.mainAgentId) {
        if (a.id === hostSettings.mainAgentId) return -1;
        if (b.id === hostSettings.mainAgentId) return 1;
      }

      return a.name.localeCompare(b.name);
    });
  }, [agents, hostSettings.pinnedAgentIds, hostSettings.mainAgentId, usageVersion]);

  const filteredBots = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sortedBots;
    return sortedBots.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        (a.title ?? '').toLowerCase().includes(q),
    );
  }, [sortedBots, searchQuery]);

  const activeAgent =
    agents.find((a) => a.id === mountState.agentId) ??
    sortedBots.find((a) => a.id === hostSettings.mainAgentId) ??
    sortedBots[0] ??
    agents.find((a) => !a.isGroup) ??
    null;

  const openQuickAsk = (opts?: { forcePick?: boolean }) => {
    const bridge = getDesktopBridge();
    if (activeAgent) {
      recordBotUsage(activeAgent.id);
      setUsageVersion((v) => v + 1);
    }
    if (bridge?.spotlight?.openWithBot) {
      void bridge.spotlight.openWithBot(
        activeAgent?.id,
        opts?.forcePick ? { trigger: 'floating-button', startPick: true } : { trigger: 'floating-button' },
      );
    } else if (bridge?.window?.toggleSpotlight) {
      void bridge.window.toggleSpotlight();
    } else {
      openMainChat();
    }
    setMenuOpen(false);
  };

  const openMainChat = () => {
    const bridge = getDesktopBridge();
    if (activeAgent) {
      recordBotUsage(activeAgent.id);
      setUsageVersion((v) => v + 1);
    }
    if (activeAgent && bridge?.window?.openPopout) {
      void bridge.window.openPopout(activeAgent.id);
    } else if (activeAgent && bridge?.openPopout) {
      void bridge.openPopout(activeAgent.id);
    } else {
      bridge?.window?.show?.();
      bridge?.window?.focus?.();
    }
    setMenuOpen(false);
  };

  const hideFromDesktop = () => {
    setMenuOpen(false);
    void getDesktopBridge()?.desktopMount?.hide();
  };

  const selectAgent = (agentId: string) => {
    recordBotUsage(agentId);
    setUsageVersion((v) => v + 1);
    setMenuOpen(false);
    void getDesktopBridge()?.desktopMount?.setAgent(agentId);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore pointer capture failures in synthetic test environments
    }
    isDraggingRef.current = true;
    didDragRef.current = false;
    dragOriginRef.current = { x: e.screenX, y: e.screenY };
    void getDesktopBridge()?.desktopMount?.dragStart?.();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!isDraggingRef.current) return;
    const dist = Math.hypot(
      e.screenX - dragOriginRef.current.x,
      e.screenY - dragOriginRef.current.y,
    );
    if (!didDragRef.current && dist >= DRAG_THRESHOLD_PX) {
      didDragRef.current = true;
      setIsDragging(true);
      setMenuOpen(false);
    }
    if (didDragRef.current && rafRef.current === null) {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        void getDesktopBridge()?.desktopMount?.dragMove?.();
      });
    }
  };

  const finishDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!isDraggingRef.current) return;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // ignore
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const wasDrag = didDragRef.current;
    isDraggingRef.current = false;
    setIsDragging(false);
    void getDesktopBridge()?.desktopMount?.dragEnd?.(wasDrag);
  };

  const handleOrbClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (didDragRef.current) {
      didDragRef.current = false;
      return;
    }
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    if (isCallActive) {
      void getDesktopBridge()?.callBar?.sendAction('focus-chat');
      return;
    }
    openQuickAsk({ forcePick: isHoldPickModifierPressed(e, holdPickKey) });
  };

  const avatarState = isCallActive
    ? callState.activity === 'agent-speaking'
      ? 'working'
      : 'idle'
    : 'idle';

  const outerAlignClass = `${
    align.verticalAlign === 'bottom' ? 'items-end' : 'items-start'
  } ${align.horizontalAlign === 'right' ? 'justify-end' : 'justify-start'}`;

  const stackClass = `${
    align.verticalAlign === 'bottom' ? 'flex-col-reverse' : 'flex-col'
  } ${align.horizontalAlign === 'right' ? 'items-end' : 'items-start'}`;

  const rowClass = `${
    align.horizontalAlign === 'right' ? 'flex-row-reverse' : 'flex-row'
  }`;

  return (
    <div
      data-testid="desktop-mount-shell"
      onClick={(e) => {
        if (menuOpen && e.target === e.currentTarget) {
          setMenuOpen(false);
        }
      }}
      onPointerMove={(e) => {
        if (isDragging) return;
        const nx = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 6;
        const ny = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 6;
        setGazeOffset({ x: Math.max(-4, Math.min(4, nx)), y: Math.max(-4, Math.min(4, ny)) });
      }}
      onPointerLeave={() => setGazeOffset({ x: 0, y: 0 })}
      className={`h-screen w-screen bg-transparent pointer-events-none select-none overflow-hidden flex ${outerAlignClass} ${
        isDragging ? 'cursor-grabbing' : ''
      }`}
    >
      <div
        data-testid="desktop-mount-stack"
        className={`relative h-full max-h-full min-h-0 flex ${stackClass} gap-2`}
      >
        <div className={`flex items-center gap-2 ${rowClass}`}>
          <button
            type="button"
            data-testid="desktop-mount-avatar-btn"
            onMouseEnter={() => void getDesktopBridge()?.desktopMount?.setIgnoreMouse(false)}
            onMouseLeave={() => {
              if (!isDraggingRef.current && !menuOpen) {
                void getDesktopBridge()?.desktopMount?.setIgnoreMouse(true);
              }
            }}
            title={
              holdPickKey !== 'off'
                ? bi(
                    `${activeAgent?.name ?? 'RokBot'} · 左键快问（按住 ${formatHoldPickKeyLabel(holdPickKey)} 点击指点屏幕），右键切换 Bot`,
                    `${activeAgent?.name ?? 'RokBot'} · Click for Quick Ask (${formatHoldPickKeyLabel(holdPickKey)}+click to point), right-click to switch`,
                    lang,
                  )
                : bi(
                    `${activeAgent?.name ?? 'RokBot'} · 左键指点快问，右键切换 Bot`,
                    `${activeAgent?.name ?? 'RokBot'} · Click for Quick Ask, right-click to switch`,
                    lang,
                  )
            }
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
            onClick={handleOrbClick}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setMenuOpen((v) => !v);
            }}
            className={`pointer-events-auto relative flex items-center justify-center w-[84px] h-[84px] p-0 m-0 bg-transparent border-0 shadow-none outline-none focus:outline-none select-none shrink-0 ${
              isDragging ? 'cursor-grabbing' : 'cursor-pointer'
            }`}
          >
            <span
              style={{
                transform: isDragging
                  ? 'scale(1.05)'
                  : `translate(${gazeOffset.x.toFixed(1)}px, ${gazeOffset.y.toFixed(1)}px)`,
              }}
              className={`inline-flex items-center justify-center transition-transform duration-150 ${
                isDragging ? '' : 'hover:scale-105'
              }`}
            >
              <RokBotLivingAvatar
                id={activeAgent?.id ?? 'rokbot-mount'}
                name={activeAgent?.name ?? 'RokBot'}
                avatarColor={activeAgent?.avatarColor}
                avatarShape={activeAgent?.avatarShape}
                avatarStyle={activeAgent?.avatarStyle}
                avatarUrl={activeAgent?.avatarUrl}
                size={60}
                livingState={avatarState}
                idleAnimated={true}
              />
            </span>
            {isCallActive && (
              <span className="absolute bottom-2.5 right-2.5 w-4 h-4 rounded-full bg-emerald-500 shadow-md flex items-center justify-center">
                <Phone className="w-2.5 h-2.5 text-white" />
              </span>
            )}
          </button>

          {isCallActive && !menuOpen && (
            <div
              onMouseEnter={() => void getDesktopBridge()?.desktopMount?.setIgnoreMouse(false)}
              onMouseLeave={() => {
                if (!isDraggingRef.current && !menuOpen) {
                  void getDesktopBridge()?.desktopMount?.setIgnoreMouse(true);
                }
              }}
              className="pointer-events-auto px-2.5 py-1.5 rounded-full bg-[#FFFFFF] dark:bg-[#1E1E22] border border-black/[0.12] dark:border-white/[0.14] shadow-[0_2px_6px_rgba(0,0,0,0.08)] max-w-[140px]"
            >
              <div className="text-[11px] font-medium text-[var(--rok-text-primary)] truncate">
                {callState.agentName || activeAgent?.name || 'RokBot'}
              </div>
              <div className="text-[10px] text-emerald-500 truncate">
                {callState.activity === 'caller-speaking'
                  ? bi('正在聆听…', 'Listening…', lang)
                  : callState.activity === 'agent-thinking'
                    ? bi('思考中…', 'Thinking…', lang)
                    : callState.activity === 'agent-speaking'
                      ? bi('正在回复…', 'Speaking…', lang)
                      : bi('通话中', 'In call', lang)}
              </div>
            </div>
          )}
        </div>

        {menuOpen && (
          <div
            data-testid="desktop-mount-menu"
            onMouseEnter={() => void getDesktopBridge()?.desktopMount?.setIgnoreMouse(false)}
            onMouseLeave={() => {
              if (!isDraggingRef.current && !menuOpen) {
                void getDesktopBridge()?.desktopMount?.setIgnoreMouse(true);
              }
            }}
            className={`pointer-events-auto flex-1 min-h-0 max-h-[392px] w-[232px] mx-1 ${
              align.verticalAlign === 'bottom' ? 'mt-0.5' : 'mb-0.5'
            } rounded-[16px] bg-[#FFFFFF] dark:bg-[#1E1E22] border border-black/[0.12] dark:border-white/[0.15] shadow-[0_2px_8px_rgba(0,0,0,0.08)] p-1.5 flex flex-col gap-1 overflow-hidden text-[12px]`}
          >
            <div className="px-2 pt-1 pb-0.5 shrink-0 flex items-center justify-between text-[11px] font-medium text-[var(--rok-text-muted)]">
              <span>{bi('切换 Bot', 'Switch Bot', lang)}</span>
              <span className="tabular-nums">{sortedBots.length}</span>
            </div>

            {sortedBots.length > 8 && (
              <div className="px-1 pb-0.5 shrink-0">
                <div className="h-7 px-2 rounded-lg bg-[var(--rok-bg-surface-2)] flex items-center gap-1.5">
                  <Search className="w-3 h-3 text-[var(--rok-text-muted)] shrink-0" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={bi('筛选 Bot…', 'Filter Bots…', lang)}
                    className="w-full bg-transparent text-[11.5px] text-[var(--rok-text-primary)] placeholder:text-[var(--rok-text-muted)] outline-none cursor-text"
                  />
                </div>
              </div>
            )}

            <div
              data-testid="desktop-mount-bot-list"
              className="flex-1 min-h-0 overflow-y-auto space-y-0.5 pr-0.5"
            >
              {filteredBots.map((a) => {
                const isSelected = a.id === activeAgent?.id;
                return (
                  <button
                    key={a.id}
                    type="button"
                    data-testid={`desktop-mount-bot-item-${a.id}`}
                    onClick={() => selectAgent(a.id)}
                    className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-[10px] text-left cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-[var(--rok-bg-surface-2)] font-semibold text-[var(--rok-text-primary)]'
                        : 'text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]/80 hover:text-[var(--rok-text-primary)]'
                    }`}
                  >
                    <span className="shrink-0 flex items-center justify-center">
                      <RokBotLivingAvatar
                        id={a.id}
                        name={a.name}
                        avatarColor={a.avatarColor}
                        avatarShape={a.avatarShape}
                        avatarStyle={a.avatarStyle}
                        avatarUrl={a.avatarUrl}
                        size={20}
                        livingState="idle"
                        idleAnimated={false}
                      />
                    </span>
                    <span className="flex-1 min-w-0 truncate">{a.name}</span>
                    {isSelected && <Check className="w-3.5 h-3.5 shrink-0 text-[var(--rok-accent)]" />}
                  </button>
                );
              })}
              {filteredBots.length === 0 && (
                <div className="px-2 py-3 text-center text-[11px] text-[var(--rok-text-muted)]">
                  {bi('无匹配 Bot', 'No matching Bots', lang)}
                </div>
              )}
            </div>

            <div className="border-t border-[var(--rok-border-subtle)] pt-1 shrink-0 space-y-0.5">
              <button
                type="button"
                data-testid="desktop-mount-quick-ask-btn"
                onClick={(e) => openQuickAsk({ forcePick: isHoldPickModifierPressed(e, holdPickKey) })}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] text-left cursor-pointer"
              >
                <MessageSquare className="w-3.5 h-3.5 shrink-0" />
                <span>{bi('指点快问', 'Point & Ask', lang)}</span>
              </button>
              <button
                type="button"
                onClick={openMainChat}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] text-left cursor-pointer"
              >
                <MessageSquare className="w-3.5 h-3.5 shrink-0 opacity-75" />
                <span>{bi('打开独立对话', 'Open chat window', lang)}</span>
              </button>
              <button
                type="button"
                onClick={hideFromDesktop}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] text-left cursor-pointer"
              >
                <EyeOff className="w-3.5 h-3.5 shrink-0" />
                <span>{bi('从桌面隐藏', 'Hide from desktop', lang)}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
