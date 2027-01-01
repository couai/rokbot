import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Crosshair,
  ExternalLink,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { startRealtimeSync, stopRealtimeSync } from '@/stores/sse-coordinator';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import {
  getDesktopBridge,
  type ScreenPickBotMeta,
  type ScreenPickItem,
  type SpotlightHoldPickKey,
} from '@/transport/desktop-bridge';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { audioPlaybackCoordinator } from '@/components/chat/AudioWaveformBubble';
import { Composer } from '@/components/chat/Composer';
import { LightboxModal } from '@/components/chat/LightboxModal';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { VoiceCallHostContext, VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';

const DRAG_THRESHOLD_PX = 4;
const SPOTLIGHT_WIDTH = 500;
const SPOTLIGHT_COMPACT_HEIGHT = 136;
const SPOTLIGHT_WITH_PICKS_HEIGHT = 216;
const SPOTLIGHT_ATTACH_MENU_HEIGHT = 332;
const SPOTLIGHT_ATTACH_WITH_PICKS_HEIGHT = 396;
const SPOTLIGHT_PICKER_HEIGHT = 416;
const SPOTLIGHT_CHAT_HEIGHT = 560;
const SPOTLIGHT_VOICE_CALL_HEIGHT = 600;
const SPOTLIGHT_LIGHTBOX_WIDTH = 880;
const SPOTLIGHT_LIGHTBOX_HEIGHT = 640;
const HOLD_PICK_DELAY_MS = 300;
const BOT_USAGE_STORAGE_KEY = 'rokbot.desktopMount.usage.v1';
const EMPTY_ATTACHMENTS: never[] = [];

function parseHoldPickKeyClient(raw: unknown): SpotlightHoldPickKey {
  if (raw === 'Alt' || raw === 'Control' || raw === 'Meta' || raw === 'Shift' || raw === 'off') {
    return raw;
  }
  return 'Alt';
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

function buildPickFilename(item: ScreenPickItem): string {
  const parts: string[] = [];
  if (item.target?.appName) parts.push(item.target.appName);
  if (item.target?.windowTitle && item.target.windowTitle !== item.target.appName) {
    parts.push(item.target.windowTitle);
  }
  const size = `${Math.round(item.rect.width)}x${Math.round(item.rect.height)}`;
  const rawBase = parts.length > 0 ? `${parts.join(' — ')} (${size})` : `screen-pick-${size}`;
  const safeBase = rawBase.replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${safeBase || 'screen-pick'}.png`;
}

function estimateBase64Bytes(b64: string): number {
  const clean = b64.replace(/\s+/g, '');
  if (!clean) return 0;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/**
 * Grok Bot 1.15.1-aligned Point & Chat floating window (Spotlight).
 * - Reuses formal `TranscriptList` (including bottom-left living `BotActivityRow`)
 *   and formal `Composer` (including voice dictation, image/file upload, stop, mentions).
 * - Screen picks are uploaded as real PNG draft attachments so sent turns render
 *   actual clickable screenshots instead of raw `[Screen Context #1: ...]` text.
 * - Bot picker renders INSIDE the card with auto-focused quick search and keyboard nav.
 * - Transparent outer region passes mouse clicks straight through to apps beneath.
 */
export const SpotlightShell: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const hostSettings = useSessionStore((s) => s.hostSettings);
  const refreshHostContext = useSessionStore((s) => s.refreshHostContext);
  const loadModelSummary = useSessionStore((s) => s.loadModelSummary);
  const agents = useRosterStore((s) => s.agents);
  const loadAgents = useRosterStore((s) => s.loadAgents);
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const openChat = useChatStore((s) => s.openChat);
  const lightboxOpen = useUiStore((s) => Boolean(s.lightbox));
  const closeLightbox = useUiStore((s) => s.closeLightbox);
  const voiceCallAgentId = useUiStore((s) => s.voiceCallAgentId);
  const voiceCallOpen = Boolean(voiceCallAgentId);

  const [targetAgentId, setTargetAgentId] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [botQuery, setBotQuery] = useState('');
  const [activeBotIdx, setActiveBotIdx] = useState(0);
  const [pickModeActive, setPickModeActive] = useState(false);
  const [holdPickKey, setHoldPickKey] = useState<SpotlightHoldPickKey>('Alt');
  const [holdPickArmed, setHoldPickArmed] = useState(false);
  const [chatExpanded, setChatExpanded] = useState(false);
  const [isWindowVisible, setIsWindowVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
  );
  const [isDragging, setIsDragging] = useState(false);
  const [switchedFlash, setSwitchedFlash] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const holdPickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDraggingRef = useRef(false);
  const didDragRef = useRef(false);
  const dragOriginRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const rafRef = useRef<number | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const targetAgentIdRef = useRef('');
  targetAgentIdRef.current = targetAgentId;

  // Tracks active un-sent screen pick items attached into Composer draft so we can
  // unselect them on removal or migrate them when switching Bots with Tab/picker.
  const pickMapRef = useRef<Map<string, { item: ScreenPickItem; draftAttId: string; agentId: string }>>(
    new Map(),
  );
  const draftToPickRef = useRef<Map<string, string>>(new Map());

  const draftAttachments = useChatStore((s) =>
    targetAgentId ? s.draftByAgent[targetAgentId]?.attachments ?? EMPTY_ATTACHMENTS : EMPTY_ATTACHMENTS,
  );

  const setIgnoreMouse = useCallback(
    (ignore: boolean) => {
      if (ignore && (isDraggingRef.current || lightboxOpen || attachMenuOpen || voiceCallOpen)) return;
      void getDesktopBridge()?.spotlight?.setIgnoreMouse?.(ignore)?.catch?.(() => undefined);
    },
    [lightboxOpen, attachMenuOpen, voiceCallOpen],
  );

  // Force the floating window interactive whenever the Lightbox viewer, `+` popover,
  // or active Voice Call overlay is open so controls always receive pointer events cleanly.
  useEffect(() => {
    if (lightboxOpen || attachMenuOpen || voiceCallOpen) {
      void getDesktopBridge()?.spotlight?.setIgnoreMouse?.(false)?.catch?.(() => undefined);
    }
  }, [lightboxOpen, attachMenuOpen, voiceCallOpen]);

  const focusComposerInput = useCallback(() => {
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]');
      el?.focus();
    });
  }, []);

  // Mount realtime SSE sync just like PopoutChatShell so streaming, living Bot activity,
  // and real image attachments arrive instantaneously.
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.add('rok-transparent-shell');
    }
    void Promise.all([refreshHostContext(), loadAgents(), loadModelSummary()]);
    const unsubRealtime = startRealtimeSync();

    return () => {
      unsubRealtime();
      stopRealtimeSync();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
    };
  }, [refreshHostContext, loadAgents, loadModelSummary]);

  // Track document visibility so hiding Spotlight stops active audio in TranscriptList.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const syncVisibility = () => {
      setIsWindowVisible(document.visibilityState === 'visible');
    };
    const onPageHide = () => {
      setIsWindowVisible(false);
    };
    document.addEventListener('visibilitychange', syncVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', syncVisibility);
    window.addEventListener('focus', syncVisibility);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', syncVisibility);
      window.removeEventListener('focus', syncVisibility);
    };
  }, []);

  // Focus the composer input on window focus when the Bot picker is closed.
  useEffect(() => {
    if (pickerOpen) return;
    const onWindowFocus = () => {
      focusComposerInput();
    };
    window.addEventListener('focus', onWindowFocus);
    return () => {
      window.removeEventListener('focus', onWindowFocus);
    };
  }, [pickerOpen, focusComposerInput]);

  const sortedAgents = useMemo(() => {
    const usage = readUsageCounts();
    const pinnedIds = hostSettings.pinnedAgentIds ?? [];
    const pinOrder = new Map<string, number>();
    pinnedIds.forEach((id, idx) => pinOrder.set(id, idx));

    return agents
      .filter((a) => !a.isHiddenFromSidebar)
      .sort((a, b) => {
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
  }, [agents, hostSettings.pinnedAgentIds, hostSettings.mainAgentId]);

  const filteredAgents = useMemo(() => {
    const q = botQuery.trim().toLowerCase();
    if (!q) return sortedAgents;
    return sortedAgents.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.id.toLowerCase().includes(q) ||
        (a.description ?? '').toLowerCase().includes(q),
    );
  }, [sortedAgents, botQuery]);

  useEffect(() => {
    setActiveBotIdx(0);
  }, [botQuery, pickerOpen]);

  useEffect(() => {
    if (pickerOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    } else {
      setBotQuery('');
    }
  }, [pickerOpen]);

  const selectedAgent =
    agents.find((a) => a.id === targetAgentId) ??
    sortedAgents.find((a) => a.id === hostSettings.mainAgentId) ??
    sortedAgents[0] ??
    null;
  const selectedAgentRef = useRef(selectedAgent);
  selectedAgentRef.current = selectedAgent;

  // Initialize default Bot selection
  useEffect(() => {
    if (targetAgentId) return;
    const main =
      hostSettings.mainAgentId ||
      sortedAgents.find((a) => !a.isGroup)?.id ||
      sortedAgents[0]?.id ||
      '';
    if (main) {
      setTargetAgentId(main);
      selectAgent(main);
    }
  }, [sortedAgents, hostSettings.mainAgentId, targetAgentId, selectAgent]);

  // Hydrate transcript whenever expanded on a Bot
  useEffect(() => {
    if (!chatExpanded || !targetAgentId) return;
    void openChat(targetAgentId);
  }, [chatExpanded, targetAgentId, openChat]);

  const buildBotMeta = useCallback((agent: typeof selectedAgent): ScreenPickBotMeta | null => {
    if (!agent) return null;
    const raw = agent as { avatarShape?: string; avatarStyle?: string; avatarDataUrl?: string | null };
    return {
      agentId: agent.id,
      name: agent.name,
      color: agent.avatarColor || undefined,
      avatarUrl: agent.avatarUrl || undefined,
      avatarShape: raw.avatarShape || undefined,
      avatarStyle: raw.avatarStyle || undefined,
      avatarDataUrl: raw.avatarDataUrl || undefined,
    };
  }, []);

  // Sync active Bot color/avatar to screen pick overlay
  useEffect(() => {
    const sp = getDesktopBridge()?.screenPick;
    if (!sp || !selectedAgent) return;
    void sp.setBot(buildBotMeta(selectedAgent)).catch(() => undefined);
  }, [selectedAgent, buildBotMeta]);

  // Refresh hold-to-pick modifier preference on mount and whenever Spotlight regains focus
  useEffect(() => {
    const refreshPrefs = () => {
      const sp = getDesktopBridge()?.spotlight;
      if (!sp?.getPrefs) return;
      void sp
        .getPrefs()
        .then((prefs) => {
          if (prefs) setHoldPickKey(parseHoldPickKeyClient(prefs.holdPickKey));
        })
        .catch(() => undefined);
    };
    refreshPrefs();
    window.addEventListener('focus', refreshPrefs);
    return () => window.removeEventListener('focus', refreshPrefs);
  }, []);

  // Hold configured modifier key (default Option/Alt) for 300ms while Spotlight is focused
  // to jump directly into Screen Pick mode without conflicting with key combos like Option+Space.
  useEffect(() => {
    const clearHoldTimer = () => {
      if (holdPickTimerRef.current !== null) {
        clearTimeout(holdPickTimerRef.current);
        holdPickTimerRef.current = null;
      }
      setHoldPickArmed(false);
    };

    if (holdPickKey === 'off' || lightboxOpen || pickerOpen || pickModeActive || voiceCallOpen) {
      clearHoldTimer();
      return;
    }

    const otherModifierPressed = (e: KeyboardEvent, key: SpotlightHoldPickKey): boolean => {
      if (key === 'Alt') return e.ctrlKey || e.metaKey || e.shiftKey;
      if (key === 'Control') return e.altKey || e.metaKey || e.shiftKey;
      if (key === 'Meta') return e.altKey || e.ctrlKey || e.shiftKey;
      if (key === 'Shift') return e.altKey || e.ctrlKey || e.metaKey;
      return true;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === holdPickKey && !otherModifierPressed(e, holdPickKey)) {
        if (e.repeat || holdPickTimerRef.current !== null) return;
        setHoldPickArmed(true);
        holdPickTimerRef.current = setTimeout(() => {
          holdPickTimerRef.current = null;
          setHoldPickArmed(false);
          const sp = getDesktopBridge()?.screenPick;
          if (sp) {
            void sp.start({ bot: buildBotMeta(selectedAgentRef.current) }).catch(() => undefined);
          }
        }, HOLD_PICK_DELAY_MS);
        return;
      }
      if (holdPickTimerRef.current !== null) {
        clearHoldTimer();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === holdPickKey) {
        clearHoldTimer();
      }
    };

    const onBlur = () => {
      clearHoldTimer();
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      clearHoldTimer();
    };
  }, [holdPickKey, lightboxOpen, pickerOpen, pickModeActive, voiceCallOpen, buildBotMeta]);

  // Attach a picked screen PNG directly into the target Bot's Composer draft attachments
  // and upload it in the background so sending emits a real image attachment bubble.
  const attachPickToAgent = useCallback((agentId: string, item: ScreenPickItem) => {
    if (!agentId || !item.screenshot?.base64) return;
    const existing = pickMapRef.current.get(item.pickId);
    if (existing && existing.agentId === agentId) return;
    if (existing) {
      useChatStore.getState().removeDraftAttachment(existing.agentId, existing.draftAttId);
      draftToPickRef.current.delete(existing.draftAttId);
    }

    const draftAttId = `pick-att-${item.pickId}-${Date.now()}`;
    const filename = buildPickFilename(item);
    const dataUrl = `data:${item.screenshot.mimeType || 'image/png'};base64,${item.screenshot.base64}`;
    const sizeBytes = estimateBase64Bytes(item.screenshot.base64);

    pickMapRef.current.set(item.pickId, { item, draftAttId, agentId });
    draftToPickRef.current.set(draftAttId, item.pickId);

    const store = useChatStore.getState();
    store.addDraftAttachment(agentId, {
      id: draftAttId,
      name: filename,
      mimeType: item.screenshot.mimeType || 'image/png',
      size: sizeBytes,
      status: 'uploading',
      previewDataUrl: dataUrl,
    });

    void api
      .uploadAttachment({
        agentId,
        filename,
        bytesBase64: item.screenshot.base64,
      })
      .then((res) => {
        const current = pickMapRef.current.get(item.pickId);
        if (!current || current.draftAttId !== draftAttId) return;
        useChatStore.getState().updateDraftAttachment(agentId, draftAttId, {
          status: 'ready',
          committedPath: res.path,
        });
      })
      .catch((err) => {
        const current = pickMapRef.current.get(item.pickId);
        if (!current || current.draftAttId !== draftAttId) return;
        useChatStore.getState().updateDraftAttachment(agentId, draftAttId, {
          status: 'error',
          error: err instanceof Error ? err.message : 'Upload failed',
        });
      });
  }, []);

  const detachPickById = useCallback((pickId: string) => {
    const entry = pickMapRef.current.get(pickId);
    if (!entry) return;
    pickMapRef.current.delete(pickId);
    draftToPickRef.current.delete(entry.draftAttId);
    useChatStore.getState().removeDraftAttachment(entry.agentId, entry.draftAttId);
  }, []);

  const clearTrackedPicks = useCallback(() => {
    pickMapRef.current.clear();
    draftToPickRef.current.clear();
  }, []);

  const switchToBot = useCallback(
    (nextAgentId: string, opts?: { flash?: boolean; closePicker?: boolean }) => {
      const next = agents.find((a) => a.id === nextAgentId);
      if (!next) return;
      const prevId = targetAgentIdRef.current;
      if (prevId && prevId !== next.id) {
        // Carry over any un-sent screen-pick attachments cleanly to the new Bot
        const picksToMove = [...pickMapRef.current.values()].filter((p) => p.agentId === prevId);
        for (const p of picksToMove) {
          attachPickToAgent(next.id, p.item);
        }
      }
      setTargetAgentId(next.id);
      selectAgent(next.id);
      if (opts?.closePicker) setPickerOpen(false);
      if (opts?.flash) {
        setSwitchedFlash(next.name);
        if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
        flashTimerRef.current = setTimeout(() => setSwitchedFlash(null), 900);
      }
      void getDesktopBridge()?.screenPick?.setBot?.(buildBotMeta(next)).catch(() => undefined);
      focusComposerInput();
    },
    [agents, attachPickToAgent, buildBotMeta, focusComposerInput, selectAgent],
  );

  const cycleBot = useCallback(
    (delta: 1 | -1) => {
      if (sortedAgents.length <= 1) return;
      const idx = sortedAgents.findIndex((a) => a.id === targetAgentIdRef.current);
      const nextIdx =
        idx < 0
          ? delta === 1
            ? 0
            : sortedAgents.length - 1
          : (idx + delta + sortedAgents.length) % sortedAgents.length;
      const next = sortedAgents[nextIdx];
      if (!next) return;
      switchToBot(next.id, { flash: true });
    },
    [sortedAgents, switchToBot],
  );

  const bridge = getDesktopBridge();
  const cycleBotRef = useRef(cycleBot);
  cycleBotRef.current = cycleBot;
  const selectAgentRef = useRef(selectAgent);
  selectAgentRef.current = selectAgent;
  const attachPickToAgentRef = useRef(attachPickToAgent);
  attachPickToAgentRef.current = attachPickToAgent;
  const detachPickByIdRef = useRef(detachPickById);
  detachPickByIdRef.current = detachPickById;
  const clearTrackedPicksRef = useRef(clearTrackedPicks);
  clearTrackedPicksRef.current = clearTrackedPicks;
  const focusComposerInputRef = useRef(focusComposerInput);
  focusComposerInputRef.current = focusComposerInput;

  // Subscribe to screen-pick overlay & focus-agent events once per bridge
  useEffect(() => {
    if (!bridge) return;
    const unsubState = bridge.screenPick?.onStateChanged?.((st) => {
      setPickModeActive(Boolean(st.active));
    });
    const unsubPicked = bridge.screenPick?.onPicked?.(({ item, mode, replaces }) => {
      const aid = targetAgentIdRef.current;
      if (!aid) return;
      if (mode !== 'add') {
        for (const oldPickId of replaces) {
          if (oldPickId !== item.pickId) detachPickByIdRef.current(oldPickId);
        }
      }
      attachPickToAgentRef.current(aid, item);
      focusComposerInputRef.current();
    });
    const unsubUnpicked = bridge.screenPick?.onUnpicked?.((pickId) => {
      detachPickByIdRef.current(pickId);
    });
    const unsubTab = bridge.screenPick?.onTabSwitch?.((delta) => {
      cycleBotRef.current(delta);
    });
    const unsubFocusAgent = bridge.spotlight?.onFocusAgent?.((agentId) => {
      if (agentId) {
        setTargetAgentId(agentId);
        selectAgentRef.current(agentId);
        setChatExpanded(false);
        setPickerOpen(false);
        clearTrackedPicksRef.current();
        focusComposerInputRef.current();
      }
    });
    void bridge.screenPick
      ?.getState?.()
      .then((st) => setPickModeActive(Boolean(st?.active)))
      .catch(() => undefined);
    return () => {
      unsubState?.();
      unsubPicked?.();
      unsubUnpicked?.();
      unsubTab?.();
      unsubFocusAgent?.();
    };
  }, [bridge]);

  // Dynamic window sizing (never clips Bot picker, `+` menu, Voice Call, or Lightbox viewer)
  useEffect(() => {
    if (lightboxOpen) {
      void getDesktopBridge()?.spotlight?.resize?.(SPOTLIGHT_LIGHTBOX_WIDTH, SPOTLIGHT_LIGHTBOX_HEIGHT);
      return;
    }
    if (voiceCallOpen) {
      void getDesktopBridge()?.spotlight?.resize?.(SPOTLIGHT_WIDTH, SPOTLIGHT_VOICE_CALL_HEIGHT);
      return;
    }
    const nextH = chatExpanded
      ? SPOTLIGHT_CHAT_HEIGHT
      : pickerOpen
        ? SPOTLIGHT_PICKER_HEIGHT
        : attachMenuOpen
          ? draftAttachments.length > 0
            ? SPOTLIGHT_ATTACH_WITH_PICKS_HEIGHT
            : SPOTLIGHT_ATTACH_MENU_HEIGHT
          : draftAttachments.length > 0
            ? SPOTLIGHT_WITH_PICKS_HEIGHT
            : SPOTLIGHT_COMPACT_HEIGHT;
    void getDesktopBridge()?.spotlight?.resize?.(SPOTLIGHT_WIDTH, nextH);
  }, [lightboxOpen, voiceCallOpen, pickerOpen, attachMenuOpen, draftAttachments.length, chatExpanded]);

  const dismissSpotlight = () => {
    if (targetAgentIdRef.current) {
      audioPlaybackCoordinator.stopAgent(targetAgentIdRef.current);
    }
    setPickerOpen(false);
    setChatExpanded(false);
    clearTrackedPicks();
    const bridge = getDesktopBridge();
    void bridge?.screenPick?.stop?.().catch(() => undefined);
    if (bridge?.window?.hideSpotlight) {
      void bridge.window.hideSpotlight();
    } else if (bridge?.hideSpotlight) {
      void bridge.hideSpotlight();
    } else if (typeof window !== 'undefined' && window.opener && typeof window.close === 'function') {
      window.close();
    }
  };

  const toggleScreenPick = () => {
    const sp = getDesktopBridge()?.screenPick;
    if (!sp) return;
    if (pickModeActive) {
      void sp.stop().catch(() => undefined);
    } else {
      void sp.start({ bot: buildBotMeta(selectedAgent) }).catch(() => undefined);
    }
  };

  const openInMainWindow = () => {
    const bridge = getDesktopBridge();
    if (targetAgentId && bridge?.window?.openPopout) {
      void bridge.window.openPopout(targetAgentId);
    } else {
      bridge?.window?.show?.();
      bridge?.window?.focus?.();
    }
    dismissSpotlight();
  };

  const handleRemoveDraftAttachment = useCallback((attId: string) => {
    const pickId = draftToPickRef.current.get(attId);
    if (!pickId) return;
    draftToPickRef.current.delete(attId);
    pickMapRef.current.delete(pickId);
    void getDesktopBridge()?.screenPick?.unselect?.(pickId).catch(() => undefined);
  }, []);

  const handleBeforeSend = useCallback(() => {
    void getDesktopBridge()?.screenPick?.stop?.().catch(() => undefined);
    clearTrackedPicks();
  }, [clearTrackedPicks]);

  const handleSent = useCallback(() => {
    if (targetAgentIdRef.current) {
      recordBotUsage(targetAgentIdRef.current);
      setChatExpanded(true);
      void openChat(targetAgentIdRef.current);
    }
  }, [openChat]);

  const handleCardPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, a, [role="listbox"], [data-no-drag="true"]')) {
      return;
    }
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore
    }
    isDraggingRef.current = true;
    didDragRef.current = false;
    dragOriginRef.current = { x: e.screenX, y: e.screenY };
    void getDesktopBridge()?.spotlight?.dragStart?.();
  };

  const handleCardPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    if (!isDraggingRef.current) return;
    const dist = Math.hypot(
      e.screenX - dragOriginRef.current.x,
      e.screenY - dragOriginRef.current.y,
    );
    if (!didDragRef.current && dist >= DRAG_THRESHOLD_PX) {
      didDragRef.current = true;
      setIsDragging(true);
    }
    if (didDragRef.current && rafRef.current === null) {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        void getDesktopBridge()?.spotlight?.dragMove?.();
      });
    }
  };

  const finishCardDrag = (e: React.PointerEvent<HTMLElement>) => {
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
    isDraggingRef.current = false;
    didDragRef.current = false;
    setIsDragging(false);
    void getDesktopBridge()?.spotlight?.dragEnd?.();
  };

  const hasScreenPickDraft = draftAttachments.some((a) => draftToPickRef.current.has(a.id));

  return (
    <VoiceCallHostContext.Provider value={true}>
      <div
        data-testid="spotlight-shell"
        className={`relative h-screen w-screen flex flex-col items-center justify-start p-2 bg-transparent pointer-events-none select-none overflow-hidden ${
          isDragging ? 'cursor-grabbing' : ''
        }`}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          if (lightboxOpen) {
            closeLightbox();
          } else if (pickerOpen) {
            setPickerOpen(false);
            focusComposerInput();
          } else {
            dismissSpotlight();
          }
          return;
        }
        if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
          const target = e.target as HTMLElement | null;
          if (target?.tagName === 'TEXTAREA' || target?.getAttribute('data-testid') === 'spotlight-agent-search') {
            return;
          }
          e.preventDefault();
          cycleBot(e.shiftKey ? -1 : 1);
        }
      }}
    >
      {/* Crisp floating card — transparent margins outside pass mouse events through */}
      <div
        data-testid="spotlight-card"
        onMouseEnter={() => setIgnoreMouse(false)}
        onMouseLeave={() => setIgnoreMouse(true)}
        onPointerDown={handleCardPointerDown}
        onPointerMove={handleCardPointerMove}
        onPointerUp={finishCardDrag}
        onPointerCancel={finishCardDrag}
        className={`pointer-events-auto relative w-full max-w-[484px] ${
          chatExpanded ? 'flex-1 min-h-0' : ''
        } rounded-[20px] bg-[#FFFFFF] dark:bg-[#1C1C1F] text-[var(--rok-text-primary)] border border-black/[0.12] dark:border-white/[0.15] shadow-[0_2px_8px_rgba(0,0,0,0.08)] flex flex-col ${
          !chatExpanded && attachMenuOpen ? 'overflow-visible' : 'overflow-hidden'
        } ${isDragging ? 'cursor-grabbing' : 'cursor-grab'}`}
      >
        {/* Top Draggable Header & Quick Controls */}
        <div
          data-testid="spotlight-drag-handle"
          className="h-11 px-3 rounded-t-[20px] border-b border-[var(--rok-border-subtle)] flex items-center justify-between gap-2 shrink-0 bg-[var(--rok-bg-card)]"
        >
          <div className="flex items-center gap-1.5 min-w-0" data-no-drag="true">
            <button
              type="button"
              data-testid="spotlight-agent-select"
              aria-expanded={pickerOpen}
              onClick={() => setPickerOpen((v) => !v)}
              className="h-7 pl-1 pr-2 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-surface-3)] text-[12px] font-semibold text-[var(--rok-text-primary)] flex items-center gap-1.5 cursor-pointer max-w-[200px]"
            >
              <span className="shrink-0 flex items-center justify-center">
                <RokBotLivingAvatar
                  id={selectedAgent?.id ?? 'spotlight-bot'}
                  name={selectedAgent?.name ?? 'RokBot'}
                  avatarColor={selectedAgent?.avatarColor}
                  avatarShape={selectedAgent?.avatarShape}
                  avatarStyle={selectedAgent?.avatarStyle}
                  avatarUrl={selectedAgent?.avatarUrl}
                  size={20}
                  livingState={selectedAgent?.isRunning ? 'thinking' : 'idle'}
                  idleAnimated={true}
                />
              </span>
              <span className="truncate">{selectedAgent?.name || bi('选择 Bot', 'Select Bot', lang)}</span>
              <ChevronDown
                className={`w-3.5 h-3.5 shrink-0 text-[var(--rok-text-muted)] transition-transform ${
                  pickerOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {getDesktopBridge()?.screenPick && (
              <button
                type="button"
                data-testid="spotlight-pick-toggle-btn"
                onClick={toggleScreenPick}
                title={bi('指点/框选屏幕区域', 'Pick screen element or region', lang)}
                className={`h-7 px-2.5 rounded-full text-[11.5px] font-medium flex items-center gap-1 cursor-pointer transition-colors shrink-0 ${
                  pickModeActive
                    ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                    : holdPickArmed
                      ? 'bg-[var(--rok-accent)]/15 text-[var(--rok-accent)] ring-2 ring-[var(--rok-accent)]/60'
                      : 'bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-surface-3)] text-[var(--rok-text-secondary)]'
                }`}
              >
                <Crosshair className="w-3.5 h-3.5 shrink-0" />
                <span>{pickModeActive ? bi('选屏中', 'Picking', lang) : bi('指点屏幕', 'Point', lang)}</span>
              </button>
            )}

            {switchedFlash && (
              <span
                data-testid="spotlight-bot-switch-flash"
                className="text-[11px] font-medium text-[var(--rok-accent)] px-1 truncate"
              >
                → {switchedFlash}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0" data-no-drag="true">
            {!chatExpanded && (
              <span
                data-testid="spotlight-header-hint"
                className="text-[10.5px] text-[var(--rok-text-muted)] pointer-events-none whitespace-nowrap"
              >
                {holdPickKey !== 'off'
                  ? bi(
                      `长按 ${formatHoldPickKeyLabel(holdPickKey)} 指点 · Tab 切 Bot · Esc 关闭`,
                      `Hold ${formatHoldPickKeyLabel(holdPickKey)} Point · Tab Bot · Esc Close`,
                      lang,
                    )
                  : bi('Tab 切 Bot · ↵ 发送 · Esc 关闭', 'Tab Bot · ↵ Send · Esc Close', lang)}
              </span>
            )}
            {chatExpanded && (
              <>
                <button
                  type="button"
                  data-testid="spotlight-reset-chat-btn"
                  title={bi('收起并回到精简输入条', 'Collapse chat', lang)}
                  onClick={() => {
                    setChatExpanded(false);
                    focusComposerInput();
                  }}
                  className="h-6 px-2 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[11px] text-[var(--rok-text-secondary)] flex items-center gap-1 cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>{bi('收起', 'Collapse', lang)}</span>
                </button>
                <button
                  type="button"
                  data-testid="spotlight-open-main-btn"
                  onClick={openInMainWindow}
                  className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-surface-3)] text-[11px] font-medium text-[var(--rok-text-primary)] flex items-center gap-1 cursor-pointer"
                >
                  <ExternalLink className="w-3 h-3" />
                  <span>{bi('在主窗口打开', 'Open in Main', lang)}</span>
                </button>
              </>
            )}
            <button
              type="button"
              data-testid="spotlight-close-btn"
              title={bi('关闭 (Esc)', 'Close (Esc)', lang)}
              onClick={dismissSpotlight}
              className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] flex items-center justify-center cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Inline Unclipped Bot Picker with Quick Search */}
        {pickerOpen && (
          <div
            data-testid="spotlight-agent-picker"
            data-no-drag="true"
            className="border-b border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] p-2.5 flex flex-col gap-2 shrink-0 cursor-default"
          >
            <div className="h-8 px-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] flex items-center gap-2 border border-transparent focus-within:border-[var(--rok-accent)]/45">
              <Search className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
              <input
                ref={searchInputRef}
                type="text"
                data-testid="spotlight-agent-search"
                value={botQuery}
                onChange={(e) => setBotQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActiveBotIdx((i) => Math.min(Math.max(0, filteredAgents.length - 1), i + 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActiveBotIdx((i) => Math.max(0, i - 1));
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    const hit = filteredAgents[activeBotIdx];
                    if (hit) switchToBot(hit.id, { closePicker: true });
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setPickerOpen(false);
                    focusComposerInput();
                  } else if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
                    e.preventDefault();
                    cycleBot(e.shiftKey ? -1 : 1);
                  }
                }}
                placeholder={bi('搜索 Bot 名称或描述…', 'Search Bots…', lang)}
                className="flex-1 min-w-0 bg-transparent text-[12.5px] text-[var(--rok-text-primary)] placeholder:text-[var(--rok-text-muted)] outline-none"
              />
              {botQuery && (
                <button
                  type="button"
                  aria-label={bi('清除搜索', 'Clear search', lang)}
                  onClick={() => setBotQuery('')}
                  className="w-4 h-4 rounded-full hover:bg-[var(--rok-bg-surface-3)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            {filteredAgents.length === 0 ? (
              <div className="py-6 text-center text-[12px] text-[var(--rok-text-muted)]">
                {bi('没有匹配的 Bot', 'No matching Bots', lang)}
              </div>
            ) : (
              <div
                role="listbox"
                className="max-h-[212px] overflow-y-auto grid grid-cols-2 gap-1 pr-0.5"
              >
                {filteredAgents.map((a, idx) => {
                  const selected = a.id === targetAgentId;
                  const highlighted = idx === activeBotIdx;
                  return (
                    <button
                      key={a.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onMouseEnter={() => setActiveBotIdx(idx)}
                      onClick={() => switchToBot(a.id, { closePicker: true })}
                      className={`flex items-center gap-2 px-2.5 py-2 rounded-[12px] text-left text-[12.5px] cursor-pointer transition-colors min-w-0 ${
                        selected
                          ? 'bg-[var(--rok-bg-surface-2)] font-semibold text-[var(--rok-text-primary)]'
                          : highlighted
                            ? 'bg-[var(--rok-bg-surface-2)]/80 text-[var(--rok-text-primary)]'
                            : 'text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]/70'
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
                          size={24}
                          livingState={a.isRunning ? 'thinking' : 'idle'}
                          idleAnimated={true}
                        />
                      </span>
                      <span className="flex-1 min-w-0 truncate">{a.name}</span>
                      {selected && <Check className="w-3.5 h-3.5 text-[var(--rok-accent)] shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Formal Reusable TranscriptList (including bottom-left living BotActivityRow) */}
        {chatExpanded && selectedAgent && (
          <div
            data-testid="spotlight-transcript"
            data-no-drag="true"
            className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[var(--rok-bg-paper)] cursor-auto"
          >
            <TranscriptList
              key={selectedAgent.id}
              agentId={selectedAgent.id}
              agentName={selectedAgent.name}
              agentPreviewText={selectedAgent.lastMessagePreview ?? undefined}
              avatarStyle={(selectedAgent as { avatarStyle?: string }).avatarStyle}
              avatarShape={(selectedAgent as { avatarShape?: string }).avatarShape}
              avatarColor={(selectedAgent as { avatarColor?: string }).avatarColor}
              avatarUrl={selectedAgent.avatarUrl}
              avatarDataUrl={selectedAgent.avatarDataUrl}
              avatarVersion={(selectedAgent as { avatarVersion?: string | number | null }).avatarVersion}
              isRunning={Boolean(selectedAgent.isRunning)}
              isComposingMessage={Boolean(selectedAgent.isComposingMessage)}
              needsUser={Boolean(selectedAgent.pendingAction || selectedAgent.awaitingUserResponse)}
              activeProgress={selectedAgent.activeProgress}
              isGroup={Boolean(selectedAgent.isGroup)}
              isActive={isWindowVisible}
              compact={true}
              onOpenToolDrawer={() => undefined}
            />
          </div>
        )}

        {/* Formal Reusable Composer (voice dictation, image/file upload, stop, mentions) */}
        {selectedAgent && (
          <div
            data-no-drag="true"
            className="shrink-0 rounded-b-[20px] bg-[var(--rok-bg-paper)] border-t border-[var(--rok-border-subtle)] cursor-auto"
          >
            <Composer
              agent={selectedAgent}
              compact={true}
              attachPopoverPlacement={chatExpanded ? 'up' : 'down'}
              onAttachOpenChange={setAttachMenuOpen}
              onBeforeSend={handleBeforeSend}
              onSent={handleSent}
              onTabCycleBot={cycleBot}
              onRemoveAttachment={handleRemoveDraftAttachment}
              placeholderOverride={
                hasScreenPickDraft
                  ? bi(`针对已选屏幕向 ${selectedAgent.name} 提问…`, `Ask ${selectedAgent.name} about this…`, lang)
                  : bi(`悬停/框选屏幕，或直接问 ${selectedAgent.name}…`, `Point on screen or ask ${selectedAgent.name}…`, lang)
              }
            />
          </div>
        )}
      </div>

      {voiceCallOpen && <VoiceCallOverlay />}
      {lightboxOpen && <LightboxModal />}
      </div>
    </VoiceCallHostContext.Provider>
  );
};
