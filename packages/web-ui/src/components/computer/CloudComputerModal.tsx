import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Clipboard,
  Copy,
  Crosshair,
  Eye,
  HelpCircle,
  Keyboard,
  Loader2,
  Minimize2,
  Monitor,
  MoreHorizontal,
  MousePointer,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Touchpad,
  Undo2,
  X,
} from 'lucide-react';
import type { ForeverBoxStatusResponse } from '@rokbot/protocol';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { getDesktopBridge, isMacDesktopFrameless, isWindowsDesktopOverlay } from '@/transport/desktop-bridge';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, type ComputerNodeInfo } from '@/transport';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import {
  clampVncZoom,
  formatVncZoomPercent,
  pickWindowVncUrl,
  readLocalPointerMode,
  resolveBoxVncBaseUrl,
  saveLocalPointerMode,
  VNC_FIVE_POINT_PROBE_RATIOS,
  withVncQueryParams,
  type VncPointerMode,
  type VncStickyModifiers,
} from './vnc-helpers';
import { SharedBrowserStage } from './SharedBrowserStage';

export interface QuickKeyDef {
  id: string;
  label: string;
  keys: string[];
  keysyms: number[];
}

export const QUICK_KEYS: ReadonlyArray<QuickKeyDef> = [
  { id: 'esc', label: 'Esc', keys: ['Escape'], keysyms: [0xff1b] },
  { id: 'tab', label: 'Tab', keys: ['Tab'], keysyms: [0xff09] },
  { id: 'enter', label: 'Enter', keys: ['Return'], keysyms: [0xff0d] },
  { id: 'left', label: '←', keys: ['Left'], keysyms: [0xff51] },
  { id: 'up', label: '↑', keys: ['Up'], keysyms: [0xff52] },
  { id: 'down', label: '↓', keys: ['Down'], keysyms: [0xff53] },
  { id: 'right', label: '→', keys: ['Right'], keysyms: [0xff54] },
  { id: 'del', label: 'Del', keys: ['Delete'], keysyms: [0xffff] },
  { id: 'ctrl-c', label: 'Ctrl+C', keys: ['Control_L', 'c'], keysyms: [0xffe3, 0x0063] },
  { id: 'ctrl-v', label: 'Ctrl+V', keys: ['Control_L', 'v'], keysyms: [0xffe3, 0x0076] },
  {
    id: 'ctrl-alt-del',
    label: 'Ctrl+Alt+Del',
    keys: ['Control_L', 'Alt_L', 'Delete'],
    keysyms: [0xffe3, 0xffe9, 0xffff],
  },
];

const STICKY_MODIFIER_DEFS: ReadonlyArray<{
  id: keyof Pick<VncStickyModifiers, 'ctrl' | 'alt' | 'meta'>;
  label: string;
  keyName: string;
  keysym: number;
}> = [
  { id: 'ctrl', label: 'Ctrl', keyName: 'Control_L', keysym: 0xffe3 },
  { id: 'alt', label: 'Alt', keyName: 'Alt_L', keysym: 0xffe9 },
  { id: 'meta', label: 'Cmd', keyName: 'Super_L', keysym: 0xffeb },
];

function focusComposerInput(): void {
  if (typeof document === 'undefined') return;
  const el = document.querySelector<HTMLElement>(
    '[data-testid="composer-input"], textarea[data-testid*="composer"], textarea',
  );
  if (el && typeof el.focus === 'function') {
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
  }
}

/**
 * Ambient screensaver rendered when the cloud computer is stopped/hibernating/sleeping.
 */
export const BoxScreensaver: React.FC<{
  agentId: string;
  agentName?: string;
  avatarUrl?: string | null;
  avatarDataUrl?: string | null;
  avatarStyle?: string;
  avatarShape?: string;
  avatarColor?: string;
  subtitle?: string;
}> = ({
  agentId,
  agentName,
  avatarUrl,
  avatarDataUrl,
  avatarStyle,
  avatarShape,
  avatarColor,
  subtitle,
}) => (
  <div
    data-testid="box-screensaver"
    className="relative flex flex-col items-center justify-center gap-3 p-6 select-none"
  >
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 opacity-25"
      style={{
        backgroundImage:
          'radial-gradient(circle at 50% 42%, rgba(59, 130, 246, 0.24), transparent 60%)',
      }}
    />
    <div className="relative flex items-center justify-center w-20 h-20 rounded-full bg-white/[0.06] border border-white/10 shadow-inner">
      {agentName ? (
        <RokBotLivingAvatar
          id={agentId || 'box'}
          name={agentName}
          avatarStyle={avatarStyle}
          avatarShape={avatarShape}
          avatarColor={avatarColor}
          avatarUrl={avatarUrl ?? undefined}
          avatarDataUrl={avatarDataUrl ?? undefined}
          size={52}
        />
      ) : (
        <Monitor className="w-8 h-8 text-white/65" />
      )}
    </div>
    {subtitle && <div className="text-[12.5px] text-white/60 font-medium">{subtitle}</div>}
  </div>
);

/**
 * 1:1 #141414 Fullscreen Cloud Computer Stage matching RokBot's original BoxDesktopModal:
 * - Minimal 44px top bar (draggable spacer + right Exit Fullscreen icon only)
 * - 16:10 (1280/800) stage frame reserving 52px below for the floating control pill
 * - Watch mode ([👁 仅观看 · 取得控制权]) <-> Control mode ([↖ 你正在控制 | 停止 / 我完成了])
 * - Control toolbar: Copy (Ctrl+C), Paste (Ctrl+V), Quick Keys strip + sticky modifiers,
 *   Trackpad toggle, Recenter, `?` Shortcuts/Gestures Help modal, and `holdFrame` reconnect recovery.
 */
const UNBRIDGED_VNC_FALLBACK_MS = 1_500;
const INITIAL_CONNECT_TIMEOUT_MS = 12_000;

/**
 * Validates `holdFrame` image URLs received via postMessage so only safe image
 * URLs (relative `/...`, `http:`, `https:`, `blob:`, or `data:image/...`) are rendered.
 */
export function sanitizeSafeHoldFrameUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001F\u007F\\]/.test(trimmed)) return null;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return null;
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto === 'http:' || proto === 'https:' || proto === 'blob:') {
      return trimmed;
    }
    if (proto === 'data:') {
      return /^data:image\/(?!svg\+xml)[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)
        ? trimmed
        : null;
    }
    return null;
  } catch {
    return null;
  }
}

function isVncBackedNode(node: ComputerNodeInfo): boolean {
  return (
    Boolean(node.capabilities?.includes('vnc')) ||
    node.id === 'boxd-primary' ||
    node.id === 'boxd-demo' ||
    node.id === 'host-local' ||
    node.id === 'local-virtual'
  );
}

export function resolveActiveVncNode(
  nodes: ComputerNodeInfo[],
  box: ForeverBoxStatusResponse | null,
): ComputerNodeInfo | null {
  if (nodes.length === 0) return null;
  const boxMeta = box as (ForeverBoxStatusResponse & { boxId?: string | null }) | null;
  if (boxMeta?.boxId) {
    const byBoxId = nodes.find((n) => n.id === boxMeta.boxId);
    if (byBoxId) return byBoxId;
  }
  if (box?.mode === 'host') {
    const hostNode =
      nodes.find((n) => n.id === 'host-local' || n.id === 'local-virtual') ??
      (box.hostname ? nodes.find((n) => n.hostname === box.hostname) : undefined);
    if (hostNode) return hostNode;
  }
  return nodes.find((n) => isVncBackedNode(n)) ?? null;
}

export const CloudComputerModal: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const agents = useRosterStore((s) => s.agents);
  const computerModal = useUiStore((s) => s.computerModal);
  const closeComputerModal = useUiStore((s) => s.closeComputerModal);
  const pushToast = useUiStore((s) => s.pushToast);
  const bumpForeverBoxRevision = useUiStore((s) => s.bumpForeverBoxRevision);
  const vncExitShortcut = useUiStore((s) => s.vncExitShortcut);
  const setVncExitShortcut = useUiStore((s) => s.setVncExitShortcut);
  const setVncThumbnail = useUiStore((s) => s.setVncThumbnail);

  const agentId = computerModal?.agentId ?? '';
  const boxRevision = useUiStore((s) => (agentId ? (s.foreverBoxRevisionByAgent[agentId] ?? 0) : 0));

  const agent = useMemo(
    () => (agentId ? (agents.find((a) => a.id === agentId) ?? null) : null),
    [agents, agentId],
  );

  const [box, setBox] = useState<ForeverBoxStatusResponse | null>(null);
  const [resolvedBaseUrl, setResolvedBaseUrl] = useState('');
  const [starting, setStarting] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const [activeWindowIndex, setActiveWindowIndex] = useState<number | undefined>(undefined);
  const [vncPhase, setVncPhase] = useState<
    'connecting' | 'credentials' | 'connected' | 'reconnecting' | 'reconnected' | 'disconnected' | 'error'
  >('connecting');
  const [vncError, setVncError] = useState<{
    code?: string;
    message?: string;
    messageZh?: string;
    messageEn?: string;
    hintZh?: string;
    hintEn?: string;
    reason?: string;
  } | null>(null);
  const [holdFrameUrl, setHoldFrameUrl] = useState<string | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [watchHintActive, setWatchHintActive] = useState(false);
  const [unbridgedLoaded, setUnbridgedLoaded] = useState(false);

  const [moreOpen, setMoreOpen] = useState(false);
  const [clipboardOpen, setClipboardOpen] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [stageMode, setStageMode] = useState<'vnc' | 'shared-browser'>('vnc');
  const [syncUrl, setSyncUrl] = useState('https://');
  const [syncDomains, setSyncDomains] = useState('');
  const [syncJson, setSyncJson] = useState('');
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncStatus, setSyncStatus] = useState<string | null>(null);
  const [clipboardText, setClipboardText] = useState('');
  const [remoteClipboard, setRemoteClipboard] = useState('');
  const [computerNodes, setComputerNodes] = useState<ComputerNodeInfo[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState('');
  const [awayPaused, setAwayPaused] = useState(false);

  const activeVncNode = useMemo(
    () => resolveActiveVncNode(computerNodes, box),
    [computerNodes, box],
  );

  useEffect(() => {
    setSelectedNodeId(activeVncNode?.id ?? '');
  }, [activeVncNode?.id]);

  useEffect(() => {
    if (!computerModal) return;
    let cancelled = false;
    void api
      .getComputers()
      .then((r) => {
        if (cancelled) return;
        const list = Array.isArray(r?.computers) ? r.computers : [];
        setComputerNodes(list);
      })
      .catch(() => {
        if (!cancelled) setComputerNodes([]);
      });
    return () => {
      cancelled = true;
    };
  }, [computerModal]);
  const [zoom, setZoom] = useState(1.0);
  const [pointerMode, setPointerMode] = useState<VncPointerMode>(() => readLocalPointerMode());
  const [stickyModifiers, setStickyModifiers] = useState<{
    ctrl: boolean;
    alt: boolean;
    meta: boolean;
  }>({ ctrl: false, alt: false, meta: false });

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const controlToolbarRef = useRef<HTMLDivElement | null>(null);
  const initialViewOnlyRef = useRef(true);
  const initialPointerModeRef = useRef<VncPointerMode>(pointerMode);
  const interactiveRef = useRef(false);
  const pendingCopyToLocalRef = useRef(false);
  const lastSyncedClipboardRef = useRef('');
  const pendingRemoteToLocalRef = useRef<string | null>(null);
  const ignoreRevisionCountRef = useRef(0);
  const watchHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusProbeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bridgeReadyRef = useRef(false);
  const hasConnectedOnceRef = useRef(false);
  const initialConnectTimedOutRef = useRef(false);
  const unbridgedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initialConnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const verifiedVncOriginRef = useRef<string | null>(null);
  const stageVncOriginRef = useRef<string | null>(null);
  const pointerModeRef = useRef<VncPointerMode>(pointerMode);
  pointerModeRef.current = pointerMode;
  const stageModeRef = useRef<'vnc' | 'shared-browser'>(stageMode);
  stageModeRef.current = stageMode;
  const viewOnlyResyncCountRef = useRef(0);

  useEffect(() => {
    if (stageMode === 'shared-browser') {
      try {
        iframeRef.current?.blur();
      } catch {
        // ignore
      }
    }
  }, [stageMode]);

  const [isMacDesktop, setIsMacDesktop] = useState(() => isMacDesktopFrameless());
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.window?.onWindowStateChanged) return;
    return bridge.window.onWindowStateChanged((s) => {
      setIsMacDesktop(isMacDesktopFrameless(s));
    });
  }, []);
  const isWinDesktopOverlay = isWindowsDesktopOverlay();

  const postVncCmd = useCallback((payload: Record<string, unknown>): boolean => {
    const targetOrigin = stageVncOriginRef.current ?? verifiedVncOriginRef.current;
    if (!targetOrigin || targetOrigin === 'null') return false;
    const targetWin = iframeRef.current?.contentWindow;
    if (!targetWin) return false;
    try {
      targetWin.postMessage(payload, targetOrigin);
      return true;
    } catch {
      // ignore cross-origin postMessage errors in restricted contexts
      return false;
    }
  }, []);

  const clearFocusProbeTimer = useCallback(() => {
    if (focusProbeTimerRef.current) {
      clearTimeout(focusProbeTimerRef.current);
      focusProbeTimerRef.current = null;
    }
  }, []);

  const clearConnectTimers = useCallback(() => {
    if (unbridgedTimerRef.current) {
      clearTimeout(unbridgedTimerRef.current);
      unbridgedTimerRef.current = null;
    }
    if (initialConnectTimerRef.current) {
      clearTimeout(initialConnectTimerRef.current);
      initialConnectTimerRef.current = null;
    }
  }, []);

  const focusRemoteCanvas = useCallback(() => {
    try {
      iframeRef.current?.focus();
    } catch {
      // ignore focus restrictions
    }
    postVncCmd({ rokbotVncCmd: 'focus' });
    clearFocusProbeTimer();
    focusProbeTimerRef.current = setTimeout(() => {
      focusProbeTimerRef.current = null;
      if (!interactiveRef.current) return;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
      try {
        iframeRef.current?.focus();
      } catch {
        // ignore
      }
      postVncCmd({ rokbotVncCmd: 'focus' });
    }, 32);
  }, [postVncCmd, clearFocusProbeTimer]);

  const syncLocalClipboardToRemote = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!text || text === lastSyncedClipboardRef.current) return;
      if (postVncCmd({ rokbotVncCmd: 'sendClipboard', text })) {
        lastSyncedClipboardRef.current = text;
      }
    } catch {
      // Silently ignore when browser denies clipboard read permission
    }
  }, [postVncCmd]);

  const flushPendingRemoteToLocal = useCallback(() => {
    const pending = pendingRemoteToLocalRef.current;
    if (!pending || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(pending)
      .then(() => {
        if (pendingRemoteToLocalRef.current === pending) {
          pendingRemoteToLocalRef.current = null;
        }
      })
      .catch(() => {
        // Retry on next focus/pointer interaction
      });
  }, []);

  const clearWatchHintTimer = useCallback(() => {
    if (watchHintTimerRef.current) {
      clearTimeout(watchHintTimerRef.current);
      watchHintTimerRef.current = null;
    }
  }, []);

  const triggerWatchHalo = useCallback(() => {
    if (interactiveRef.current) return;
    setWatchHintActive(true);
    clearWatchHintTimer();
    watchHintTimerRef.current = setTimeout(() => {
      setWatchHintActive(false);
      watchHintTimerRef.current = null;
    }, 2500);
  }, [clearWatchHintTimer]);

  const handleMinimize = useCallback(() => {
    postVncCmd({ rokbotVncCmd: 'captureThumbnail' });
    clearWatchHintTimer();
    if (focusProbeTimerRef.current) {
      clearTimeout(focusProbeTimerRef.current);
      focusProbeTimerRef.current = null;
    }
    closeComputerModal();
    focusComposerInput();
  }, [clearWatchHintTimer, closeComputerModal, postVncCmd]);

  const loadStatus = useCallback(
    async (ensureIfStopped = false) => {
      if (!agentId) return;
      try {
        let status = await api.getForeverBoxStatus(agentId);
        if (ensureIfStopped && status?.state !== 'running' && status?.state !== 'starting') {
          setStarting(true);
          try {
            status = await api.ensureForeverBox(agentId);
            ignoreRevisionCountRef.current += 1;
            bumpForeverBoxRevision(agentId);
          } finally {
            setStarting(false);
          }
        }
        setBox(status);
      } catch {
        setBox(null);
      }
    },
    [agentId, bumpForeverBoxRevision],
  );

  // Reset stage state when opened for an agent
  useEffect(() => {
    if (!computerModal) return;
    const initInteractive = Boolean(computerModal.initialInteractive);
    initialViewOnlyRef.current = !initInteractive;
    interactiveRef.current = initInteractive;
    setInteractive(initInteractive);
    setActiveWindowIndex(computerModal.windowIndex);
    setVncPhase('connecting');
    setVncError(null);
    hasConnectedOnceRef.current = false;
    initialConnectTimedOutRef.current = false;
    setUnbridgedLoaded(false);
    clearConnectTimers();
    setHoldFrameUrl(null);
    setLatencyMs(null);
    setWatchHintActive(false);
    setMoreOpen(false);
    setClipboardOpen(false);
    setKeysOpen(false);
    setHelpOpen(false);
    setSyncOpen(false);
    setStageMode('vnc');
    setSyncStatus(null);
    setClipboardText('');
    setRemoteClipboard('');
    lastSyncedClipboardRef.current = '';
    pendingRemoteToLocalRef.current = null;
    setZoom(1.0);
    const nextPtr = readLocalPointerMode();
    initialPointerModeRef.current = nextPtr;
    setPointerMode(nextPtr);
    setStickyModifiers({ ctrl: false, alt: false, meta: false });
    bridgeReadyRef.current = false;
    viewOnlyResyncCountRef.current = 0;
    setBox(null);
    setResolvedBaseUrl('');
    void loadStatus(true);
    return () => {
      clearWatchHintTimer();
      clearConnectTimers();
      if (focusProbeTimerRef.current) {
        clearTimeout(focusProbeTimerRef.current);
        focusProbeTimerRef.current = null;
      }
    };
  }, [computerModal, loadStatus, clearWatchHintTimer, clearConnectTimers]);

  // Reload status when SSE forever-box signal arrives
  useEffect(() => {
    if (!computerModal || boxRevision === 0) return;
    if (ignoreRevisionCountRef.current > 0) {
      ignoreRevisionCountRef.current -= 1;
      return;
    }
    void loadStatus(false);
  }, [computerModal, boxRevision, loadStatus]);

  // Poll gently while box is starting
  useEffect(() => {
    if (!computerModal || box?.state !== 'starting') return;
    const timer = setInterval(() => {
      void loadStatus(false);
    }, 2000);
    return () => clearInterval(timer);
  }, [computerModal, box?.state, loadStatus]);

  const rawVncUrl = pickWindowVncUrl(box, activeWindowIndex);

  useEffect(() => {
    let cancelled = false;
    if (!computerModal || !rawVncUrl) {
      setResolvedBaseUrl('');
      return () => {
        cancelled = true;
      };
    }

    void resolveBoxVncBaseUrl(rawVncUrl).then((resolved) => {
      if (!cancelled) setResolvedBaseUrl(resolved);
    });

    return () => {
      cancelled = true;
    };
  }, [computerModal, rawVncUrl]);

  const stageVncSrc = useMemo(() => {
    if (!resolvedBaseUrl) return '';
    let isTls = resolvedBaseUrl.startsWith('https:');
    try {
      const baseHref = typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1';
      isTls = new URL(resolvedBaseUrl, baseHref).protocol === 'https:';
    } catch {
      // keep startsWith fallback
    }
    return withVncQueryParams(resolvedBaseUrl, {
      resize: 'scale',
      autoconnect: 'true',
      reconnect: 'true',
      encrypt: isTls ? '1' : '0',
      view_only: initialViewOnlyRef.current ? 'true' : 'false',
      pointer_mode: initialPointerModeRef.current,
      ...(initialViewOnlyRef.current ? {} : { sandInteractive: '1' }),
      ...(reloadNonce > 0 ? { _r: reloadNonce } : {}),
    });
  }, [resolvedBaseUrl, reloadNonce]);

  const stageVncOrigin = useMemo(() => {
    if (!stageVncSrc) return null;
    try {
      const base =
        typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
          ? window.location.origin
          : undefined;
      const origin = base ? new URL(stageVncSrc, base).origin : new URL(stageVncSrc).origin;
      return origin && origin !== 'null' ? origin : null;
    } catch {
      return null;
    }
  }, [stageVncSrc]);
  stageVncOriginRef.current = stageVncOrigin;

  useEffect(() => {
    bridgeReadyRef.current = false;
    hasConnectedOnceRef.current = false;
    initialConnectTimedOutRef.current = false;
    verifiedVncOriginRef.current = null;
    setUnbridgedLoaded(false);
    setVncError(null);
    clearConnectTimers();
    viewOnlyResyncCountRef.current = 0;
    return () => {
      verifiedVncOriginRef.current = null;
      clearConnectTimers();
    };
  }, [stageVncSrc, clearConnectTimers]);

  const isLiveForConnectTimer = Boolean(computerModal) && box?.state === 'running' && Boolean(stageVncSrc);
  useEffect(() => {
    if (initialConnectTimerRef.current) {
      clearTimeout(initialConnectTimerRef.current);
      initialConnectTimerRef.current = null;
    }
    if (!isLiveForConnectTimer || vncPhase !== 'connecting' || unbridgedLoaded) {
      return;
    }
    initialConnectTimerRef.current = setTimeout(() => {
      initialConnectTimerRef.current = null;
      if (!hasConnectedOnceRef.current) {
        initialConnectTimedOutRef.current = true;
        setVncPhase('disconnected');
      }
    }, INITIAL_CONNECT_TIMEOUT_MS);
    return () => {
      if (initialConnectTimerRef.current) {
        clearTimeout(initialConnectTimerRef.current);
        initialConnectTimerRef.current = null;
      }
    };
  }, [isLiveForConnectTimer, vncPhase, unbridgedLoaded, stageVncSrc]);

  // Listen to rokbotVnc postMessage updates from embedded noVNC iframe
  useEffect(() => {
    if (!computerModal) return;
    const onMessage = (event: MessageEvent) => {
      const targetWin = iframeRef.current?.contentWindow;
      if (!targetWin || event.source !== targetWin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object' || data.rokbotVnc !== 1) return;
      if (stageVncOrigin && event.origin && event.origin !== 'null' && event.origin !== stageVncOrigin) {
        return;
      }
      if (event.origin && event.origin !== 'null') {
        verifiedVncOriginRef.current = event.origin;
      }

      const wasBridgeReady = bridgeReadyRef.current;
      if (!wasBridgeReady) {
        bridgeReadyRef.current = true;
        if (unbridgedTimerRef.current) {
          clearTimeout(unbridgedTimerRef.current);
          unbridgedTimerRef.current = null;
        }
        setUnbridgedLoaded(false);
        const wantInteractive = interactiveRef.current;
        postVncCmd({ rokbotVncCmd: 'setViewOnly', value: !wantInteractive });
        postVncCmd({ rokbotVncCmd: 'setResizeMode', mode: 'scale' });
        postVncCmd({ rokbotVncCmd: 'setPointerMode', mode: pointerModeRef.current });
        postVncCmd({ rokbotVncCmd: 'setExitShortcut', shortcut: vncExitShortcut });
        if (wantInteractive) {
          focusRemoteCanvas();
        }
      }

      if (data.event === 'watchClick') {
        triggerWatchHalo();
        return;
      }

      if (data.event === 'exitShortcut') {
        viewOnlyResyncCountRef.current = 0;
        interactiveRef.current = false;
        setInteractive(false);
        initialViewOnlyRef.current = true;
        postVncCmd({ rokbotVncCmd: 'setViewOnly', value: true });
        pushToast(bi(`已通过 ${vncExitShortcut} 退出控制模式`, `Exited control mode (${vncExitShortcut})`, lang), 'info');
        return;
      }

      if (data.event === 'thumbnail' && typeof data.dataUrl === 'string' && data.dataUrl.startsWith('data:image/')) {
        if (agentId) setVncThumbnail(agentId, data.dataUrl);
        return;
      }

      if (data.event === 'hostKeyEvent' && typeof data.key === 'string') {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: data.key,
            code: typeof data.code === 'string' ? data.code : '',
            ctrlKey: Boolean(data.ctrlKey),
            metaKey: Boolean(data.metaKey),
            shiftKey: Boolean(data.shiftKey),
            altKey: Boolean(data.altKey),
            bubbles: true,
            cancelable: true,
          }),
        );
        return;
      }

      if (typeof data.holdFrame === 'string' && data.holdFrame.length > 0) {
        const safeHoldFrame = sanitizeSafeHoldFrameUrl(data.holdFrame);
        if (safeHoldFrame) {
          setHoldFrameUrl(safeHoldFrame);
        }
      }

      const rawPhase = data.phase ?? data.status ?? data.state ?? data.event;
      if (rawPhase === 'credentials' || data.credentialsRequired === true) {
        if (initialConnectTimerRef.current) {
          clearTimeout(initialConnectTimerRef.current);
          initialConnectTimerRef.current = null;
        }
        setVncPhase('credentials');
      } else if (data.connected === true && rawPhase !== 'reconnecting') {
        if (initialConnectTimerRef.current) {
          clearTimeout(initialConnectTimerRef.current);
          initialConnectTimerRef.current = null;
        }
        hasConnectedOnceRef.current = true;
        initialConnectTimedOutRef.current = false;
        setVncPhase('connected');
        setVncError(null);
        setHoldFrameUrl(null);
      } else if (
        rawPhase === 'connecting' ||
        rawPhase === 'connected' ||
        rawPhase === 'reconnecting' ||
        rawPhase === 'reconnected' ||
        rawPhase === 'disconnected' ||
        rawPhase === 'error'
      ) {
        if (rawPhase === 'connected' || rawPhase === 'reconnected') {
          if (initialConnectTimerRef.current) {
            clearTimeout(initialConnectTimerRef.current);
            initialConnectTimerRef.current = null;
          }
          hasConnectedOnceRef.current = true;
          initialConnectTimedOutRef.current = false;
          setVncPhase('connected');
          setVncError(null);
          setHoldFrameUrl(null);
        } else if (rawPhase === 'error') {
          if (initialConnectTimerRef.current) {
            clearTimeout(initialConnectTimerRef.current);
            initialConnectTimerRef.current = null;
          }
          setVncPhase('error');
          setVncError({
            code: typeof data.errorCode === 'string' ? data.errorCode : undefined,
            message: typeof data.error === 'string' ? data.error : undefined,
            messageZh: typeof data.messageZh === 'string' ? data.messageZh : undefined,
            messageEn: typeof data.messageEn === 'string' ? data.messageEn : undefined,
            hintZh: typeof data.hintZh === 'string' ? data.hintZh : undefined,
            hintEn: typeof data.hintEn === 'string' ? data.hintEn : undefined,
            reason: typeof data.errorReason === 'string' ? data.errorReason : undefined,
          });
        } else if (rawPhase === 'disconnected' && !hasConnectedOnceRef.current && !initialConnectTimedOutRef.current) {
          // Before the first successful connection noVNC already reports
          // `disconnected`; keep the connecting overlay up instead of
          // flashing the "connection lost" overlay.
          setVncPhase('connecting');
        } else {
          setVncPhase(rawPhase);
        }
      } else if (data.connected === false) {
        setVncPhase(hasConnectedOnceRef.current || initialConnectTimedOutRef.current ? 'disconnected' : 'connecting');
      }

      if (typeof data.viewOnly === 'boolean' && data.connected === true) {
        const expectedViewOnly = !interactiveRef.current;
        if (data.viewOnly === expectedViewOnly) {
          viewOnlyResyncCountRef.current = 0;
        } else if (viewOnlyResyncCountRef.current < 3) {
          viewOnlyResyncCountRef.current += 1;
          postVncCmd({ rokbotVncCmd: 'setViewOnly', value: expectedViewOnly });
          if (interactiveRef.current) {
            focusRemoteCanvas();
          }
        }
      }

      if (typeof data.zoom === 'number' && Number.isFinite(data.zoom)) {
        setZoom(clampVncZoom(data.zoom));
      }

      if (data.pointerMode === 'trackpad' || data.pointerMode === 'direct') {
        setPointerMode(data.pointerMode);
      }

      const rawLatency =
        typeof data.latencyMs === 'number'
          ? data.latencyMs
          : typeof data.rttMs === 'number'
            ? data.rttMs
            : null;
      if (rawLatency !== null && Number.isFinite(rawLatency) && rawLatency >= 0) {
        setLatencyMs(Math.round(rawLatency));
      }

      const copiedText =
        typeof data.text === 'string' && data.event === 'copySelection'
          ? data.text
          : typeof data.remoteClipboard === 'string'
            ? data.remoteClipboard
            : null;
      if (copiedText !== null) {
        setRemoteClipboard(copiedText);
        if (copiedText && (pendingCopyToLocalRef.current || copiedText !== lastSyncedClipboardRef.current)) {
          pendingCopyToLocalRef.current = false;
          lastSyncedClipboardRef.current = copiedText;
          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            void navigator.clipboard
              .writeText(copiedText)
              .then(() => {
                if (pendingRemoteToLocalRef.current === copiedText) {
                  pendingRemoteToLocalRef.current = null;
                }
              })
              .catch(() => {
                pendingRemoteToLocalRef.current = copiedText;
              });
          } else {
            pendingRemoteToLocalRef.current = copiedText;
          }
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [computerModal, stageVncOrigin, triggerWatchHalo, pushToast, lang, focusRemoteCanvas, postVncCmd, vncExitShortcut, agentId, setVncThumbnail]);

  // Keep VNC exit shortcut synced & capture periodic live thumbnails for BotScreenPreviewCard
  useEffect(() => {
    if (!computerModal || vncPhase !== 'connected') return;
    postVncCmd({ rokbotVncCmd: 'setExitShortcut', shortcut: vncExitShortcut });
    postVncCmd({ rokbotVncCmd: 'captureThumbnail' });
    const timer = window.setInterval(() => {
      postVncCmd({ rokbotVncCmd: 'captureThumbnail' });
    }, 8_000);
    return () => window.clearInterval(timer);
  }, [computerModal, vncPhase, vncExitShortcut, postVncCmd]);

  // Always-on automatic bidirectional clipboard sync on connect, focus, visibility, pointer, and paste
  useEffect(() => {
    if (!computerModal) return;
    if (vncPhase === 'connected') {
      void syncLocalClipboardToRemote();
    }
    const onFocusOrPointer = () => {
      flushPendingRemoteToLocal();
      if (vncPhase === 'connected') {
        void syncLocalClipboardToRemote();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        onFocusOrPointer();
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      if (stageModeRef.current !== 'vnc') return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      const text = e.clipboardData?.getData('text/plain');
      if (!text) return;
      lastSyncedClipboardRef.current = text;
      postVncCmd({ rokbotVncCmd: 'pasteText', text, autoPaste: interactiveRef.current });
    };
    window.addEventListener('focus', onFocusOrPointer);
    window.addEventListener('pointerdown', onFocusOrPointer, true);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('focus', onFocusOrPointer);
      window.removeEventListener('pointerdown', onFocusOrPointer, true);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('paste', onPaste);
    };
  }, [computerModal, vncPhase, syncLocalClipboardToRemote, flushPendingRemoteToLocal, postVncCmd]);

  // Forward Escape from same-origin VNC iframe back to parent when not in interactive control mode
  useEffect(() => {
    if (!computerModal) return;
    let attachedWin: Window | null = null;
    const onIframeKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (!interactiveRef.current) {
        e.preventDefault();
        e.stopPropagation();
        handleMinimize();
      }
    };
    const attach = () => {
      try {
        const cw = iframeRef.current?.contentWindow;
        if (!cw || cw === attachedWin) return;
        attachedWin?.removeEventListener('keydown', onIframeKeyDown, true);
        attachedWin = cw;
        cw.addEventListener('keydown', onIframeKeyDown, true);
      } catch {
        // cross-origin iframe
      }
    };
    attach();
    const t = window.setInterval(attach, 400);
    return () => {
      window.clearInterval(t);
      try {
        attachedWin?.removeEventListener('keydown', onIframeKeyDown, true);
      } catch {
        // ignore detached frame
      }
    };
  }, [computerModal, handleMinimize]);

  // Escape closes popovers/help first, or minimizes stage when NOT in interactive control mode
  useEffect(() => {
    if (!computerModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (syncOpen || helpOpen || clipboardOpen || keysOpen || moreOpen) {
        e.stopPropagation();
        setSyncOpen(false);
        setHelpOpen(false);
        setClipboardOpen(false);
        setKeysOpen(false);
        setMoreOpen(false);
        return;
      }
      if (!interactive) {
        e.stopPropagation();
        handleMinimize();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [computerModal, interactive, syncOpen, helpOpen, clipboardOpen, keysOpen, moreOpen, handleMinimize]);

  useEffect(() => {
    if (!moreOpen && !clipboardOpen && !keysOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (controlToolbarRef.current && !controlToolbarRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
        setClipboardOpen(false);
        setKeysOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [moreOpen, clipboardOpen, keysOpen]);

  if (!computerModal) return null;

  const handleTakeControl = () => {
    clearWatchHintTimer();
    setWatchHintActive(false);
    viewOnlyResyncCountRef.current = 0;
    interactiveRef.current = true;
    setInteractive(true);
    initialViewOnlyRef.current = false;
    postVncCmd({ rokbotVncCmd: 'setViewOnly', value: false });
    void syncLocalClipboardToRemote();
    focusRemoteCanvas();
    if (!bridgeReadyRef.current) {
      setReloadNonce((n) => n + 1);
    }
  };

  const handleStopControl = () => {
    viewOnlyResyncCountRef.current = 0;
    interactiveRef.current = false;
    setInteractive(false);
    initialViewOnlyRef.current = true;
    setMoreOpen(false);
    setClipboardOpen(false);
    setKeysOpen(false);
    setStickyModifiers({ ctrl: false, alt: false, meta: false });
    postVncCmd({ rokbotVncCmd: 'setViewOnly', value: true });
    if (!bridgeReadyRef.current) {
      setReloadNonce((n) => n + 1);
    }
  };

  const handleHandBack = async () => {
    interactiveRef.current = false;
    setInteractive(false);
    initialViewOnlyRef.current = true;
    setMoreOpen(false);
    setClipboardOpen(false);
    setKeysOpen(false);
    setStickyModifiers({ ctrl: false, alt: false, meta: false });
    postVncCmd({ rokbotVncCmd: 'setViewOnly', value: true });
    try {
      await api.handBackForeverBox(agentId);
      bumpForeverBoxRevision(agentId);
      pushToast(bi('已交还给 Bot', 'Handed back to Bot', lang), 'success');
      handleMinimize();
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('交还控制权失败', 'Failed to hand back control', lang),
        'danger',
      );
    }
  };

  const handleStartComputer = async () => {
    setStarting(true);
    try {
      const res = await api.ensureForeverBox(agentId);
      setBox(res);
      bumpForeverBoxRevision(agentId);
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('启动桌面失败', 'Failed to start desktop', lang),
        'danger',
      );
    } finally {
      setStarting(false);
    }
  };

  const handleResetZoom = () => {
    setZoom(1.0);
    postVncCmd({ rokbotVncCmd: 'resetZoom' });
    setMoreOpen(false);
  };

  const handleRecenter = () => {
    if (zoom > 1.01) {
      setZoom(1.0);
      postVncCmd({ rokbotVncCmd: 'resetZoom' });
    }
    postVncCmd({ rokbotVncCmd: 'recenter' });
    focusRemoteCanvas();
    setMoreOpen(false);
  };

  const handleTogglePointerMode = () => {
    const next: VncPointerMode = pointerMode === 'trackpad' ? 'direct' : 'trackpad';
    setPointerMode(next);
    saveLocalPointerMode(next);
    postVncCmd({ rokbotVncCmd: 'setPointerMode', mode: next });
    focusRemoteCanvas();
    setMoreOpen(false);
  };

  const handleCopySelection = () => {
    pendingCopyToLocalRef.current = true;
    postVncCmd({ rokbotVncCmd: 'copySelection' });
    focusRemoteCanvas();
  };

  const handlePasteToRemote = async (explicitText?: string) => {
    let text = explicitText;
    if (text === undefined) {
      try {
        text = (await navigator.clipboard?.readText()) ?? '';
      } catch {
        setClipboardOpen(true);
        pushToast(bi('无法读取系统剪贴板，请手动输入粘贴', 'Clipboard read blocked — paste manually', lang), 'info');
        return;
      }
    }
    if (!text) {
      postVncCmd({ rokbotVncCmd: 'pasteText', autoPaste: true });
      focusRemoteCanvas();
      return;
    }
    postVncCmd({ rokbotVncCmd: 'pasteText', text, autoPaste: true });
    pushToast(bi('已粘贴至云电脑 (Ctrl+V)', 'Pasted to cloud computer (Ctrl+V)', lang), 'success');
    focusRemoteCanvas();
  };

  const handleRecoverConnection = () => {
    clearConnectTimers();
    hasConnectedOnceRef.current = false;
    initialConnectTimedOutRef.current = false;
    setUnbridgedLoaded(false);
    setVncPhase('connecting');
    setVncError(null);
    postVncCmd({ rokbotVncCmd: 'reconnect' });
    setReloadNonce((n) => n + 1);
    void loadStatus(false);
  };

  const handleSendClipboard = (e: React.FormEvent) => {
    e.preventDefault();
    if (!clipboardText) return;
    postVncCmd({ rokbotVncCmd: 'sendClipboard', text: clipboardText });
    pushToast(bi('已同步至云电脑剪贴板', 'Sent to cloud clipboard', lang), 'success');
    setClipboardText('');
    setClipboardOpen(false);
  };

  const handlePasteFromLocalClipboard = async () => {
    try {
      const text = await navigator.clipboard?.readText();
      if (text) {
        setClipboardText(text);
        postVncCmd({ rokbotVncCmd: 'sendClipboard', text });
        pushToast(bi('已从本机粘贴并同步', 'Pasted & synced to cloud', lang), 'success');
      }
    } catch {
      pushToast(bi('无法读取系统剪贴板，请手动输入', 'Clipboard read blocked — paste manually', lang), 'info');
    }
  };

  const handleCopyRemoteClipboard = async () => {
    if (!remoteClipboard) return;
    try {
      await copyTextToClipboard(remoteClipboard);
      pushToast(bi('已复制远程剪贴板到本机', 'Copied remote clipboard locally', lang), 'success');
    } catch {
      setClipboardText(remoteClipboard);
      pushToast(bi('已填入输入框，请手动复制', 'Filled input — copy manually', lang), 'info');
    }
  };

  const handleToggleStickyModifier = (mod: keyof Pick<VncStickyModifiers, 'ctrl' | 'alt' | 'meta'>) => {
    const def = STICKY_MODIFIER_DEFS.find((d) => d.id === mod);
    if (!def) return;
    setStickyModifiers((prev) => {
      const nextVal = !prev[mod];
      const nextState = { ...prev, [mod]: nextVal };
      postVncCmd({
        rokbotVncCmd: 'sendKeySym',
        key: def.keyName,
        keysym: def.keysym,
        down: nextVal,
      });
      return nextState;
    });
    focusRemoteCanvas();
  };

  const handleSendQuickKey = (k: QuickKeyDef) => {
    const activeModDefs = STICKY_MODIFIER_DEFS.filter((m) => stickyModifiers[m.id]);
    const combinedKeys = [
      ...activeModDefs.map((m) => m.keyName).filter((name) => !k.keys.includes(name)),
      ...k.keys,
    ];
    const combinedKeysyms = [
      ...activeModDefs.map((m) => m.keysym).filter((sym) => !k.keysyms.includes(sym)),
      ...k.keysyms,
    ];
    const label =
      activeModDefs.length > 0 && !k.id.includes('-')
        ? `${activeModDefs.map((m) => m.label).join('+')}+${k.label}`
        : k.label;

    postVncCmd({
      rokbotVncCmd: 'sendKey',
      key: label,
      keys: combinedKeys,
      keysyms: combinedKeysyms,
      ...(stickyModifiers.ctrl ? { ctrl: true } : {}),
      ...(stickyModifiers.alt ? { alt: true } : {}),
      ...(stickyModifiers.meta ? { meta: true } : {}),
    });

    if (activeModDefs.length > 0) {
      for (const m of activeModDefs) {
        postVncCmd({
          rokbotVncCmd: 'sendKeySym',
          key: m.keyName,
          keysym: m.keysym,
          down: false,
        });
      }
      setStickyModifiers({ ctrl: false, alt: false, meta: false });
    }
    focusRemoteCanvas();
  };

  const isRunning = box?.state === 'running';
  const isLive = isRunning && Boolean(stageVncSrc);
  const isStarting = starting || box?.state === 'starting';
  const isError = box?.state === 'error' || vncPhase === 'error';
  const showHoldFrameOverlay =
    isLive && (vncPhase === 'reconnecting' || vncPhase === 'disconnected' || vncPhase === 'error');
  const showConnectingOverlay = isLive && vncPhase === 'connecting' && !unbridgedLoaded;
  const hasActiveHandoff = Boolean(box?.handoff);
  const subjectLabel = agent?.name ? `${agent.name}` : bi('桌面', 'desktop', lang);
  const windows = box?.windows ?? [];
  const showControlBar = isLive && stageMode === 'vnc';

  const renderQuickKeyIcon = (id: string) => {
    if (id === 'left') return <ArrowLeft className="w-3 h-3" />;
    if (id === 'up') return <ArrowUp className="w-3 h-3" />;
    if (id === 'down') return <ArrowDown className="w-3 h-3" />;
    if (id === 'right') return <ArrowRight className="w-3 h-3" />;
    return null;
  };

  return (
    <div
      ref={(node) => {
        if (node) {
          node.dataset.state = interactive ? 'control' : 'watch';
          if (!interactive && document.activeElement === document.body) {
            node.focus({ preventScroll: true });
          }
        }
      }}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={bi(`${agent?.name ?? 'Bot'} 的云电脑`, `${agent?.name ?? 'Bot'}'s Cloud Computer`, lang)}
      data-testid="cloud-computer-modal"
      className="rok-titlebar-no-drag fixed inset-0 z-40 flex flex-col bg-[#141414] text-[#fcfcfc] select-none"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          handleMinimize();
        }
      }}
    >
      {/* Minimal 44px Top Bar: empty draggable spacer + right Exit Fullscreen icon only */}
      <div
        data-testid="computer-top-bar"
        className={`h-11 shrink-0 flex items-center ${isWinDesktopOverlay ? 'pr-[148px]' : 'pr-2'} ${isMacDesktop ? 'pl-[88px]' : 'pl-2'}`}
      >
        <div
          className="flex-1 h-full"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && e.detail === 1) {
              // Keep window drag clean without hijacking double-click
            }
          }}
        />
        <div
          className="flex items-center gap-2 shrink-0"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          {Boolean(getDesktopBridge()?.sharedBrowser) && (
            <div
              data-testid="computer-stage-mode-switch"
              className="flex items-center gap-0.5 p-0.5 rounded-full bg-white/10 border border-white/10"
            >
              <button
                type="button"
                data-testid="computer-mode-vnc-btn"
                onClick={() => setStageMode('vnc')}
                className={`h-6 px-2.5 rounded-full text-[11.5px] font-medium cursor-pointer transition ${
                  stageMode === 'vnc'
                    ? 'bg-white text-[#141414]'
                    : 'text-white/75 hover:text-white'
                }`}
              >
                {bi('云桌面', 'Desktop', lang)}
              </button>
              <button
                type="button"
                data-testid="computer-mode-shared-browser-btn"
                onClick={() => setStageMode('shared-browser')}
                className={`h-6 px-2.5 rounded-full text-[11.5px] font-medium cursor-pointer transition ${
                  stageMode === 'shared-browser'
                    ? 'bg-white text-[#141414]'
                    : 'text-white/75 hover:text-white'
                }`}
              >
                {bi('共享浏览器登录', 'Shared Browser', lang)}
              </button>
            </div>
          )}
          {hasActiveHandoff && !showControlBar && (
            <button
              type="button"
              data-testid="computer-top-done-btn"
              onClick={() => void handleHandBack()}
              className="h-7 px-3 rounded-full bg-[#fdfdfd] hover:bg-white text-[#141414] text-[12px] font-semibold cursor-pointer transition"
            >
              {bi('我完成了', "I'm done", lang)}
            </button>
          )}
          <button
            type="button"
            data-testid="computer-exit-fullscreen-btn"
            onClick={handleMinimize}
            title={bi('退出全屏', 'Exit fullscreen', lang)}
            aria-label={bi('退出全屏', 'Exit fullscreen', lang)}
            className="w-8 h-8 rounded-full bg-white/10 text-white/90 hover:text-white hover:bg-white/20 flex items-center justify-center cursor-pointer transition"
          >
            <Minimize2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      {awayPaused && (
        <div
          data-testid="cloud-away-pause-banner"
          className="mx-4 mt-1 px-3.5 py-2 rounded-[12px] bg-amber-500/20 border border-amber-400/40 text-amber-100 text-[12px] flex items-center justify-between gap-2 shrink-0"
        >
          <span>{bi('已启用离开暂停：Bot 后台自动操控已暂停', 'Away-Pause enabled: autonomous computer actions paused', lang)}</span>
          <button
            type="button"
            onClick={() => setAwayPaused(false)}
            className="h-6 px-2.5 rounded-full bg-amber-400 text-black text-[11px] font-semibold cursor-pointer"
          >
            {bi('恢复', 'Resume', lang)}
          </button>
        </div>
      )}

      {/* Stage Body */}
      <div
        className="flex-1 min-h-0 p-2 flex flex-col items-center justify-center"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            handleMinimize();
          }
        }}
      >
        <div
          data-testid="computer-stage"
          style={{ containerType: 'size' }}
          className="flex-1 min-h-0 w-full flex flex-col items-center justify-center"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              handleMinimize();
            }
          }}
          onWheel={(e) => {
            if (stageMode === 'vnc' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              const factor = Math.exp(-e.deltaY * 0.004);
              const nextZoom = clampVncZoom(zoom * factor);
              setZoom(nextZoom);
              if (nextZoom <= 1.0) {
                postVncCmd({ rokbotVncCmd: 'resetZoom' });
              } else {
                postVncCmd({ rokbotVncCmd: 'setZoom', scale: nextZoom });
              }
            }
          }}
        >
          {/* 16:10 Stage Frame (1280/800) reserving 52px vertically below for control bar */}
          <div
            data-testid="computer-stage-frame"
            onPointerEnter={() => {
              if (interactiveRef.current && vncPhase === 'connected') {
                void syncLocalClipboardToRemote();
              }
            }}
            className="relative rounded-[10px] overflow-hidden bg-[#f5f5f5]/[0.04] ring-1 ring-white/[0.10] max-w-full max-h-full"
            style={{
              aspectRatio: '1280 / 800',
              width: showControlBar
                ? 'min(100cqw, calc((100cqh - 52px) * 1280 / 800))'
                : 'min(100cqw, calc(100cqh * 1280 / 800))',
            }}
          >
            {stageMode === 'shared-browser' && Boolean(getDesktopBridge()?.sharedBrowser) && agentId && (
              <div className="absolute inset-0 z-40">
                <SharedBrowserStage
                  agentId={agentId}
                  lang={lang}
                  initialUrl={syncUrl && syncUrl !== 'https://' ? syncUrl : 'https://www.google.com'}
                  onToast={(msg, tone) => pushToast(msg, tone)}
                />
              </div>
            )}
            <div className={stageMode === 'shared-browser' && Boolean(getDesktopBridge()?.sharedBrowser) && agentId ? 'hidden' : 'w-full h-full'}>
            {isLive ? (
              <>
                <iframe
                  ref={iframeRef}
                  data-testid="novnc-iframe"
                  title={bi(`${agent?.name ?? 'Bot'} 的云电脑`, `${agent?.name ?? 'Bot'}'s Cloud Computer`, lang)}
                  src={stageVncSrc}
                  onLoad={() => {
                    const wantInteractive = interactiveRef.current;
                    postVncCmd({ rokbotVncCmd: 'setViewOnly', value: !wantInteractive });
                    postVncCmd({ rokbotVncCmd: 'setResizeMode', mode: 'scale' });
                    postVncCmd({ rokbotVncCmd: 'setPointerMode', mode: pointerMode });
                    if (zoom > 1.0) {
                      postVncCmd({ rokbotVncCmd: 'setZoom', scale: zoom });
                    }
                    postVncCmd({ rokbotVncCmd: 'getFullState' });
                    postVncCmd({
                      rokbotVncCmd: 'probeFirstPaint',
                      points: VNC_FIVE_POINT_PROBE_RATIOS,
                    });
                    if (!bridgeReadyRef.current) {
                      if (unbridgedTimerRef.current) {
                        clearTimeout(unbridgedTimerRef.current);
                      }
                      unbridgedTimerRef.current = setTimeout(() => {
                        unbridgedTimerRef.current = null;
                        if (!bridgeReadyRef.current) {
                          setUnbridgedLoaded(true);
                        }
                      }, UNBRIDGED_VNC_FALLBACK_MS);
                    }
                    if (wantInteractive) {
                      focusRemoteCanvas();
                    } else {
                      try {
                        iframeRef.current?.blur();
                      } catch {
                        // ignore
                      }
                      const dlg = document.querySelector<HTMLElement>('[data-testid="cloud-computer-modal"]');
                      dlg?.focus({ preventScroll: true });
                    }
                  }}
                  scrolling="no"
                  className="w-full h-full border-0 overflow-hidden"
                  allow="clipboard-read; clipboard-write"
                />
                {!interactive && !showHoldFrameOverlay && vncPhase !== 'credentials' && (
                  <div
                    data-testid="computer-watch-overlay"
                    onPointerDown={triggerWatchHalo}
                    onClick={triggerWatchHalo}
                    className="absolute inset-0 z-10 cursor-pointer"
                  />
                )}
                {showConnectingOverlay && (
                  <div
                    data-testid="computer-connecting-overlay"
                    className="absolute inset-0 z-30 bg-black/60 backdrop-blur-[2px] flex flex-col items-center justify-center gap-3 p-4 overflow-hidden"
                  >
                    <div className="relative z-10 flex flex-col items-center gap-3 px-5 py-4 rounded-[18px] bg-[#1c1c1f]/90 border border-white/15 shadow-2xl text-center">
                      <Loader2 className="w-5 h-5 text-white/80 animate-spin" />
                      <div className="text-[13.5px] font-semibold text-white">
                        {bi('正在连接远程桌面…', 'Connecting to desktop…', lang)}
                      </div>
                    </div>
                  </div>
                )}
                {showHoldFrameOverlay && (
                  <div
                    data-testid="computer-hold-frame-overlay"
                    className="absolute inset-0 z-20 bg-black/60 backdrop-blur-[2px] flex flex-col items-center justify-center gap-3 p-4 overflow-hidden"
                  >
                    {holdFrameUrl && (
                      <img
                        src={holdFrameUrl}
                        data-testid="computer-hold-frame-img"
                        alt={bi('断线前画面快照', 'Last frame snapshot', lang)}
                        className="absolute inset-0 w-full h-full object-contain opacity-45 pointer-events-none"
                      />
                    )}
                    {vncPhase === 'reconnecting' && (
                      <div
                        data-testid="computer-hold-frame-shimmer"
                        aria-hidden="true"
                        className="rok-vnc-hold-shimmer absolute inset-0 pointer-events-none"
                      />
                    )}
                    <div className="relative z-10 flex flex-col items-center gap-3 px-5 py-4 rounded-[18px] bg-[#1c1c1f]/90 border border-white/15 shadow-2xl text-center max-w-[380px]">
                      {vncPhase === 'reconnecting' ? (
                        <Loader2 className="w-5 h-5 text-amber-400 animate-spin" />
                      ) : (
                        <RefreshCw className="w-5 h-5 text-white/80" />
                      )}
                      <div className="text-[13.5px] font-semibold text-white">
                        {vncPhase === 'reconnecting'
                          ? bi('正在恢复云电脑连接…', 'Reconnecting to cloud computer…', lang)
                          : vncPhase === 'error' && vncError
                            ? vncError.code === 'vnc_not_configured'
                              ? bi('未配置电脑桌面画面', 'Desktop streaming is not configured', lang)
                              : vncError.code === 'vnc_upstream_timeout'
                                ? bi('连接电脑桌面服务超时', 'Timed out connecting to desktop service', lang)
                                : bi('电脑桌面服务暂未连上', 'Desktop service unavailable', lang)
                            : bi('云电脑连接已断开', 'Cloud computer connection lost', lang)}
                      </div>
                      {vncPhase === 'error' && vncError && (
                        <div
                          data-testid="computer-vnc-error-detail"
                          className="text-[12px] text-white/70 leading-relaxed"
                        >
                          {bi(
                            vncError.hintZh || vncError.messageZh || '电脑可能还在启动中，或桌面服务暂未就绪，请稍等片刻后重试。',
                            vncError.hintEn || vncError.messageEn || 'Computer may still be starting or desktop service is not ready yet. Please retry in a moment.',
                            lang,
                          )}
                        </div>
                      )}
                      <button
                        type="button"
                        data-testid="computer-recover-btn"
                        onClick={handleRecoverConnection}
                        className="h-8 px-4 rounded-full bg-white hover:bg-white/90 text-[#141414] text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>{bi('重试恢复', 'Retry / Recover', lang)}</span>
                      </button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div
                data-testid="computer-modal-placeholder"
                className="w-full h-full flex flex-col items-center justify-center gap-3 text-center p-6 relative"
              >
                {box?.mode === 'none' || box?.state === 'disabled' ? (
                  <>
                    <div className="text-[15px] font-semibold text-white/90">
                      {bi('无 Box 模式', 'No-Box Mode', lang)}
                    </div>
                    <div className="text-[12.5px] text-white/60 max-w-[360px]">
                      {bi('当前 Host 未启用云电脑（mode=none）。如需使用终端、文件或桌面控制，请在管理后台切换至宿主模式或远程 Box 模式。', 'Cloud computer is disabled on this Host (mode=none). Switch to host or remote mode in Admin Console to enable terminal, file, or desktop tools.', lang)}
                    </div>
                  </>
                ) : box?.mode === 'host' && !resolvedBaseUrl ? (
                  <>
                    <div className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/20 text-emerald-300 text-[12px] font-medium">
                      <span className="w-2 h-2 rounded-full bg-emerald-400" />
                      <span>{bi('宿主模式运行中（部署机即 Box）', 'Host Mode Active (Deployment Machine)', lang)}</span>
                    </div>
                    <div className="text-[14px] font-medium text-white/90">
                      {box.hostname || bi('部署机', 'Deployment Host', lang)}
                    </div>
                    {box.workspaceRoot && (
                      <div className="text-[12px] font-mono text-white/60 bg-white/8 px-3 py-1 rounded-lg max-w-[420px] truncate">
                        {box.workspaceRoot}
                      </div>
                    )}
                    <div className="text-[12px] text-white/55 max-w-[380px]">
                      {bi('Shell 与文件工具已直接在部署机上运行。如需实时远程桌面画面，请在管理后台配置 ROKBOT_HOST_BOX_VNC_URL。', 'Shell and file tools run directly on the deployment host. Configure ROKBOT_HOST_BOX_VNC_URL in Admin Console for live VNC desktop streaming.', lang)}
                    </div>
                  </>
                ) : isStarting ? (
                  <>
                    <Loader2 className="w-6 h-6 text-white/80 animate-spin" />
                    <div className="text-[14px] font-medium text-white/85">
                      {bi('正在启动桌面', 'Starting desktop', lang)}
                    </div>
                  </>
                ) : isError ? (
                  <>
                    <div className="text-[14px] font-medium text-white/85">
                      {bi(`无法连接 ${subjectLabel}`, `Can't reach ${subjectLabel}`, lang)}
                    </div>
                    <button
                      type="button"
                      data-testid="computer-retry-btn"
                      onClick={handleRecoverConnection}
                      className="h-8 px-4 rounded-full bg-white/15 hover:bg-white/25 text-white text-[13px] font-medium cursor-pointer transition"
                    >
                      {bi('重试', 'Retry', lang)}
                    </button>
                  </>
                ) : (
                  <>
                    <BoxScreensaver
                      agentId={agentId}
                      agentName={agent?.name}
                      avatarUrl={agent?.avatarUrl}
                      avatarDataUrl={agent?.avatarDataUrl}
                      avatarStyle={(agent as { avatarStyle?: string } | null)?.avatarStyle}
                      avatarShape={(agent as { avatarShape?: string } | null)?.avatarShape}
                      avatarColor={(agent as { avatarColor?: string } | null)?.avatarColor}
                    />
                    <div className="text-[14px] font-medium text-white/80">
                      {bi('正在启动桌面', 'Starting desktop', lang)}
                    </div>
                    <button
                      type="button"
                      data-testid="computer-modal-start-btn"
                      disabled={isStarting}
                      onClick={() => void handleStartComputer()}
                      className="h-9 px-4 rounded-full bg-[#fdfdfd] hover:bg-white text-[#141414] text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" />
                      <span>{bi('启动云电脑', 'Start Cloud Computer', lang)}</span>
                    </button>
                  </>
                )}
              </div>
            )}
            </div>
          </div>

          {/* 52px Footer Row seated below stage frame (never overlaps X11 taskbar) */}
          {showControlBar && (
            <div className="h-[52px] shrink-0 flex items-center justify-center gap-2 relative z-20">
              <div
                data-testid="computer-control-bar"
                className="h-[36px] rounded-full pl-3.5 pr-1 flex items-center gap-2.5 bg-[#222226]/92 backdrop-blur-md text-white border border-white/[0.13] shadow-[0_8px_24px_rgba(0,0,0,0.45)]"
              >
                {interactive ? (
                  <>
                    <div className="flex items-center gap-1.5 text-[13px] font-medium text-white whitespace-nowrap">
                      <MousePointer className="w-3.5 h-3.5 shrink-0 text-white/90" />
                      <span data-testid="computer-control-status">
                        {bi('你正在控制', "You're in control", lang)}
                      </span>
                      {latencyMs !== null && vncPhase === 'connected' && (
                        <span
                          data-testid="computer-latency-pill"
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-white/10 text-[10.5px] font-mono tabular-nums text-white/80"
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                          <span>{latencyMs}ms</span>
                        </span>
                      )}
                    </div>
                    {hasActiveHandoff ? (
                      <button
                        type="button"
                        data-testid="computer-handback-btn"
                        onClick={() => void handleHandBack()}
                        className="h-[28px] px-3 rounded-full bg-[#fdfdfd] hover:bg-white/90 text-[#141414] text-[12.5px] font-semibold cursor-pointer transition whitespace-nowrap"
                      >
                        {bi('我完成了', "I'm done", lang)}
                      </button>
                    ) : (
                      <button
                        type="button"
                        data-testid="computer-stop-control-btn"
                        onClick={handleStopControl}
                        className="h-[28px] px-3 rounded-full bg-white/[0.13] hover:bg-white/[0.22] text-white text-[12.5px] font-semibold cursor-pointer transition whitespace-nowrap"
                      >
                        {bi('停止', 'Stop', lang)}
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <div className="flex items-center gap-1.5 text-[13px] font-medium text-white/75 whitespace-nowrap">
                      <Eye className="w-4 h-4 shrink-0 text-white/70" />
                      <span data-testid="computer-control-status">
                        {bi('仅观看', 'Watching', lang)}
                      </span>
                      {latencyMs !== null && vncPhase === 'connected' && (
                        <span
                          data-testid="computer-latency-pill"
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-white/10 text-[10.5px] font-mono tabular-nums text-white/80"
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                          <span>{latencyMs}ms</span>
                        </span>
                      )}
                      {watchHintActive && (
                        <span
                          data-testid="computer-watch-click-hint"
                          className="text-[12px] text-white/60 pl-0.5"
                        >
                          · {bi('取得控制权后即可点击和输入', 'Take control to click and type', lang)}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      data-testid="computer-take-control-btn"
                      data-halo={watchHintActive ? 'true' : 'false'}
                      onClick={handleTakeControl}
                      className={`h-[28px] px-3 rounded-full bg-[#fdfdfd] hover:bg-white/90 text-[#141414] text-[12.5px] font-semibold cursor-pointer transition whitespace-nowrap ${
                        watchHintActive
                          ? 'ring-2 ring-sky-400/90 ring-offset-2 ring-offset-[#222226] animate-pulse'
                          : ''
                      }`}
                    >
                      {bi('取得控制权', 'Take control', lang)}
                    </button>
                  </>
                )}
              </div>

              {/* Control-mode quick toolbar: Quick Keys, Trackpad, Recenter, [⋯] (Clipboard sync is always-on automatically) */}
              {interactive && (
                <div ref={controlToolbarRef} className="relative flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="computer-quick-keys-toggle-btn"
                    aria-pressed={keysOpen}
                    onClick={() => {
                      clearFocusProbeTimer();
                      setKeysOpen((k) => !k);
                      setMoreOpen(false);
                      setClipboardOpen(false);
                    }}
                    title={bi('快捷按键栏', 'Quick keys strip', lang)}
                    aria-label={bi('快捷按键栏', 'Quick keys strip', lang)}
                    className={`h-[36px] w-[36px] rounded-full border backdrop-blur-md shadow-[0_8px_24px_rgba(0,0,0,0.45)] flex items-center justify-center cursor-pointer transition ${
                      keysOpen
                        ? 'bg-[#fdfdfd] text-[#141414] border-white'
                        : 'bg-[#222226]/92 hover:bg-white/[0.18] text-white border-white/[0.13]'
                    }`}
                  >
                    <Keyboard className="w-4 h-4" />
                  </button>

                  <button
                    type="button"
                    data-testid="computer-pointer-mode-btn"
                    aria-pressed={pointerMode === 'trackpad'}
                    onClick={handleTogglePointerMode}
                    title={
                      pointerMode === 'trackpad'
                        ? bi('触控板模式（点击切为直触）', 'Trackpad mode (click for Direct)', lang)
                        : bi('直触模式（点击切为触控板）', 'Direct mode (click for Trackpad)', lang)
                    }
                    aria-label={bi('切换触控板模式', 'Toggle trackpad mode', lang)}
                    className={`h-[36px] px-2.5 rounded-full border backdrop-blur-md shadow-[0_8px_24px_rgba(0,0,0,0.45)] inline-flex items-center gap-1.5 text-[12px] font-medium cursor-pointer transition ${
                      pointerMode === 'trackpad'
                        ? 'bg-[#fdfdfd] text-[#141414] border-white'
                        : 'bg-[#222226]/92 hover:bg-white/[0.18] text-white border-white/[0.13]'
                    }`}
                  >
                    <Touchpad className="w-3.5 h-3.5" />
                    <span className="hidden lg:inline">
                      {pointerMode === 'trackpad' ? bi('触控板', 'Trackpad', lang) : bi('直触', 'Direct', lang)}
                    </span>
                  </button>

                  <button
                    type="button"
                    data-testid="computer-recenter-btn"
                    onClick={handleRecenter}
                    title={bi('居中光标并重置视图', 'Recenter cursor & view', lang)}
                    aria-label={bi('居中', 'Recenter', lang)}
                    className="h-[36px] w-[36px] rounded-full bg-[#222226]/92 hover:bg-white/[0.18] text-white border border-white/[0.13] backdrop-blur-md shadow-[0_8px_24px_rgba(0,0,0,0.45)] flex items-center justify-center cursor-pointer transition"
                  >
                    <Crosshair className="w-4 h-4" />
                  </button>

                  <button
                    type="button"
                    data-testid="computer-more-btn"
                    onClick={() => {
                      clearFocusProbeTimer();
                      setMoreOpen((o) => !o);
                      setClipboardOpen(false);
                      setKeysOpen(false);
                    }}
                    title={bi('更多操作', 'More actions', lang)}
                    aria-label={bi('更多操作', 'More actions', lang)}
                    className="h-[36px] w-[36px] rounded-full bg-[#222226]/92 hover:bg-white/[0.18] text-white border border-white/[0.13] backdrop-blur-md shadow-[0_8px_24px_rgba(0,0,0,0.45)] flex items-center justify-center cursor-pointer transition"
                  >
                    <MoreHorizontal className="w-4 h-4" />
                  </button>

                  {moreOpen && (
                    <div
                      data-testid="computer-more-menu"
                      className="rok-pop-spring absolute bottom-11 right-0 w-56 p-1.5 rounded-[14px] bg-[#1f1f23] border border-white/12 text-[#fcfcfc] shadow-2xl space-y-0.5"
                    >
                      <div
                        data-testid="computer-auto-clipboard-status"
                        className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11.5px] text-white/75 border-b border-white/10 mb-0.5"
                      >
                        <span className="flex items-center gap-1.5">
                          <Clipboard className="w-3.5 h-3.5 text-emerald-400" />
                          <span>{bi('剪贴板自动同步', 'Auto clipboard sync', lang)}</span>
                        </span>
                        <span className="text-[10.5px] font-semibold text-emerald-400">
                          {bi('已开启', 'On', lang)}
                        </span>
                      </div>

                      <button
                        type="button"
                        data-testid="cloud-away-pause-btn"
                        onClick={() => {
                          setAwayPaused((v) => !v);
                          setMoreOpen(false);
                        }}
                        className="w-full px-2.5 py-2 rounded-lg text-left text-[12.5px] hover:bg-white/10 flex items-center justify-between gap-2 cursor-pointer transition"
                      >
                        <span>{bi('离开暂停', 'Away-Pause', lang)}</span>
                        <span className="text-[11px] text-white/60">
                          {awayPaused ? bi('已开启', 'On', lang) : bi('关闭', 'Off', lang)}
                        </span>
                      </button>

                      {computerNodes.length > 0 && (
                        <div className="px-2.5 py-1.5 border-t border-white/10">
                          <RokBotSelect
                            size="pill"
                            testId="cloud-node-switcher"
                            value={selectedNodeId}
                            placeholder={
                              box?.hostname || bi('当前云电脑', 'Active Cloud Computer', lang)
                            }
                            disabled={computerNodes.length <= 1 || !activeVncNode}
                            title={
                              computerNodes.length <= 1 || !activeVncNode
                                ? bi(
                                    '当前 Host 不支持多节点 VNC 切换',
                                    'Multi-node VNC switching is not supported by this Host',
                                    lang,
                                  )
                                : undefined
                            }
                            options={computerNodes.map((node) => {
                              const isActiveVnc = activeVncNode?.id === node.id;
                              return {
                                value: node.id,
                                label: node.label || node.hostname || node.id,
                                disabled: !isActiveVnc,
                                ...(!isActiveVnc
                                  ? {
                                      subtitle: isVncBackedNode(node)
                                        ? bi(
                                            '当前 Host 不支持切换 VNC 节点',
                                            'VNC node switching unsupported',
                                            lang,
                                          )
                                        : bi(
                                            '仅 CUA 工具 · 不支持 VNC 画面',
                                            'CUA only · VNC unsupported',
                                            lang,
                                          ),
                                    }
                                  : {}),
                              };
                            })}
                            onChange={(val) => {
                              if (activeVncNode && val === activeVncNode.id) {
                                setSelectedNodeId(val);
                              }
                            }}
                            className="w-full rounded-md bg-white/10 border-white/15 text-white hover:bg-white/15"
                          />
                        </div>
                      )}

                      <button
                        type="button"
                        data-testid="computer-sync-browser-btn"
                        onClick={() => {
                          setMoreOpen(false);
                          setClipboardOpen(false);
                          setKeysOpen(false);
                          setHelpOpen(false);
                          setSyncStatus(null);
                          setSyncOpen(true);
                        }}
                        className="w-full px-2.5 py-2 rounded-lg text-left text-[12.5px] hover:bg-white/10 flex items-center gap-2 cursor-pointer transition"
                      >
                        <RefreshCw className="w-3.5 h-3.5 text-white/75" />
                        <span>{bi('同步浏览器登录态', 'Sync Browser Login', lang)}</span>
                      </button>

                      <button
                        type="button"
                        data-testid="computer-clipboard-btn"
                        onClick={() => {
                          setMoreOpen(false);
                          setKeysOpen(false);
                          setClipboardOpen(true);
                        }}
                        className="w-full px-2.5 py-2 rounded-lg text-left text-[12.5px] hover:bg-white/10 flex items-center gap-2 cursor-pointer transition"
                      >
                        <Clipboard className="w-3.5 h-3.5 text-white/75" />
                        <span>{bi('剪贴板', 'Clipboard', lang)}</span>
                      </button>

                      <button
                        type="button"
                        data-testid="computer-keys-btn"
                        onClick={() => {
                          setMoreOpen(false);
                          setClipboardOpen(false);
                          setKeysOpen(true);
                        }}
                        className="w-full px-2.5 py-2 rounded-lg text-left text-[12.5px] hover:bg-white/10 flex items-center gap-2 cursor-pointer transition"
                      >
                        <Keyboard className="w-3.5 h-3.5 text-white/75" />
                        <span>{bi('快捷按键', 'Quick keys', lang)}</span>
                      </button>

                      <button
                        type="button"
                        data-testid="computer-menu-pointer-btn"
                        onClick={handleTogglePointerMode}
                        className="w-full px-2.5 py-2 rounded-lg text-left text-[12.5px] hover:bg-white/10 flex items-center justify-between gap-2 cursor-pointer transition"
                      >
                        <span className="flex items-center gap-2">
                          <Touchpad className="w-3.5 h-3.5 text-white/75" />
                          <span>{bi('触控板模式', 'Trackpad mode', lang)}</span>
                        </span>
                        <span className="text-[11px] font-mono text-white/60">
                          {pointerMode === 'trackpad' ? 'ON' : 'OFF'}
                        </span>
                      </button>

                      <button
                        type="button"
                        data-testid="computer-menu-recenter-btn"
                        onClick={handleRecenter}
                        className="w-full px-2.5 py-2 rounded-lg text-left text-[12.5px] hover:bg-white/10 flex items-center gap-2 cursor-pointer transition"
                      >
                        <Crosshair className="w-3.5 h-3.5 text-white/75" />
                        <span>{bi('居中视图与光标', 'Recenter cursor & view', lang)}</span>
                      </button>

                      {zoom > 1.01 && (
                        <button
                          type="button"
                          data-testid="computer-zoom-reset-btn"
                          onClick={handleResetZoom}
                          className="w-full px-2.5 py-2 rounded-lg text-left text-[12.5px] hover:bg-white/10 flex items-center justify-between gap-2 cursor-pointer transition"
                        >
                          <span className="flex items-center gap-2">
                            <RotateCcw className="w-3.5 h-3.5 text-white/75" />
                            <span>{bi('重置缩放', 'Reset zoom', lang)}</span>
                          </span>
                          <span className="text-[11px] font-mono text-white/60">
                            {formatVncZoomPercent(zoom)}
                          </span>
                        </button>
                      )}

                      {!hasActiveHandoff && (
                        <button
                          type="button"
                          data-testid="computer-handback-menu-btn"
                          onClick={() => void handleHandBack()}
                          className="w-full px-2.5 py-2 rounded-lg text-left text-[12.5px] hover:bg-white/10 flex items-center gap-2 cursor-pointer transition"
                        >
                          <Undo2 className="w-3.5 h-3.5 text-white/75" />
                          <span>{bi('交还给 Bot', 'Hand back to Bot', lang)}</span>
                        </button>
                      )}

                      {windows.length > 1 && (
                        <div className="pt-1 mt-1 border-t border-white/10 space-y-0.5" data-testid="computer-window-switcher">
                          {windows.map((w, idx) => {
                            const selected =
                              activeWindowIndex !== undefined
                                ? activeWindowIndex === w.windowIndex
                                : idx === 0;
                            return (
                              <button
                                key={w.windowIndex}
                                type="button"
                                data-testid={`computer-window-tab-${w.windowIndex}`}
                                onClick={() => {
                                  setActiveWindowIndex(w.windowIndex);
                                  setMoreOpen(false);
                                }}
                                className={`w-full px-2.5 py-1.5 rounded-lg text-left text-[12px] cursor-pointer transition ${
                                  selected ? 'bg-white/15 font-semibold' : 'hover:bg-white/10 text-white/75'
                                }`}
                              >
                                {bi(`桌面 ${w.windowIndex}`, `Screen ${w.windowIndex}`, lang)}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {clipboardOpen && (
                    <div
                      data-testid="computer-clipboard-popover"
                      className="rok-pop-spring absolute bottom-11 right-0 w-80 p-3 rounded-[14px] bg-[#1f1f23] border border-white/15 text-[#fcfcfc] shadow-2xl space-y-2.5"
                    >
                      <form onSubmit={handleSendClipboard} className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11.5px] font-semibold text-white/80">
                            {bi('发送到云电脑剪贴板', 'Send to Cloud Clipboard', lang)}
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              data-testid="computer-clipboard-paste-btn"
                              onClick={() => void handlePasteFromLocalClipboard()}
                              className="text-[11px] font-medium text-sky-400 hover:text-sky-300 cursor-pointer"
                            >
                              {bi('从本机粘贴', 'Paste local', lang)}
                            </button>
                            <button
                              type="button"
                              data-testid="computer-clipboard-paste-remote-btn"
                              onClick={() => void handlePasteToRemote(clipboardText || undefined)}
                              className="text-[11px] font-medium text-emerald-400 hover:text-emerald-300 cursor-pointer"
                            >
                              {bi('直接 Ctrl+V', 'Paste Ctrl+V', lang)}
                            </button>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            data-testid="computer-clipboard-input"
                            value={clipboardText}
                            onChange={(e) => setClipboardText(e.target.value)}
                            placeholder={bi('输入或粘贴文本…', 'Paste or type text…', lang)}
                            className="flex-1 h-8 px-2.5 rounded-lg bg-[#141414] border border-white/15 text-[12px] text-white outline-none focus:border-white/40"
                            autoFocus
                          />
                          <button
                            type="submit"
                            data-testid="computer-clipboard-send-btn"
                            disabled={!clipboardText}
                            className="h-8 px-2.5 rounded-lg bg-white hover:bg-white/90 text-[#141414] text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                          >
                            <Send className="w-3 h-3" />
                            <span>{bi('发送', 'Send', lang)}</span>
                          </button>
                        </div>
                      </form>

                      <div className="pt-2 border-t border-white/10 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-white/60">
                            {bi('云电脑剪贴板', 'Remote Clipboard', lang)}
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              data-testid="computer-clipboard-copy-selection-btn"
                              onClick={handleCopySelection}
                              className="text-[11px] font-medium text-sky-400 hover:text-sky-300 cursor-pointer"
                            >
                              {bi('抓取 Ctrl+C', 'Copy selection', lang)}
                            </button>
                            <button
                              type="button"
                              data-testid="computer-clipboard-copy-remote-btn"
                              disabled={!remoteClipboard}
                              onClick={() => void handleCopyRemoteClipboard()}
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400 hover:text-emerald-300 disabled:opacity-35 cursor-pointer"
                            >
                              <Copy className="w-3 h-3" />
                              <span>{bi('复制到本机', 'Copy', lang)}</span>
                            </button>
                          </div>
                        </div>
                        <div className="px-2.5 py-1.5 rounded-lg bg-[#141414] border border-white/10 text-[11.5px] text-white/80 font-mono truncate min-h-[28px]">
                          {remoteClipboard || bi('（暂无远程剪贴板内容）', '(Empty)', lang)}
                        </div>
                      </div>
                    </div>
                  )}

                  {keysOpen && (
                    <div
                      data-testid="computer-keys-popover"
                      className="rok-pop-spring absolute bottom-11 right-0 w-[340px] max-w-[92vw] p-2.5 rounded-[14px] bg-[#1f1f23] border border-white/15 text-[#fcfcfc] shadow-2xl space-y-2"
                    >
                      <div data-testid="computer-quick-keys-strip" className="space-y-2">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-[11px] font-semibold text-white/65">
                            {bi('粘滞修饰键', 'Sticky Modifiers', lang)}
                          </span>
                          <div className="flex items-center gap-1">
                            {STICKY_MODIFIER_DEFS.map((m) => {
                              const active = stickyModifiers[m.id];
                              return (
                                <button
                                  key={m.id}
                                  type="button"
                                  data-testid={`computer-sticky-${m.label.toLowerCase()}`}
                                  aria-pressed={active}
                                  onClick={() => handleToggleStickyModifier(m.id)}
                                  className={`h-7 px-2.5 rounded-lg text-[11.5px] font-mono font-semibold border transition cursor-pointer ${
                                    active
                                      ? 'bg-sky-500 text-white border-sky-400'
                                      : 'bg-[#141414] text-white/85 border-white/15 hover:bg-white/10'
                                  }`}
                                >
                                  {m.label}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                          {QUICK_KEYS.map((k) => {
                            const icon = renderQuickKeyIcon(k.id);
                            return (
                              <button
                                key={k.id}
                                type="button"
                                data-testid={`computer-key-${k.id}`}
                                onClick={() => handleSendQuickKey(k)}
                                aria-label={k.label}
                                className="h-7 px-2.5 rounded-lg bg-[#141414] hover:bg-white/15 border border-white/15 text-[11.5px] font-mono text-white/90 inline-flex items-center justify-center gap-1 cursor-pointer transition"
                              >
                                {icon ?? k.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* ? Shortcuts / Gestures Help trigger */}
              <button
                type="button"
                data-testid="computer-help-btn"
                aria-pressed={helpOpen}
                onClick={() => {
                  setHelpOpen((h) => !h);
                  setMoreOpen(false);
                  setClipboardOpen(false);
                  setKeysOpen(false);
                }}
                title={bi('快捷键与手势说明', 'Shortcuts & Gestures Help', lang)}
                aria-label={bi('快捷键与手势说明', 'Shortcuts & Gestures Help', lang)}
                className={`h-[36px] w-[36px] rounded-full border backdrop-blur-md shadow-[0_8px_24px_rgba(0,0,0,0.45)] flex items-center justify-center cursor-pointer transition ${
                  helpOpen
                    ? 'bg-[#fdfdfd] text-[#141414] border-white'
                    : 'bg-[#222226]/92 hover:bg-white/[0.18] text-white border-white/[0.13]'
                }`}
              >
                <HelpCircle className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Shared Browser Session Sync Modal */}
      {syncOpen && (() => {
        const desktopShared = getDesktopBridge()?.sharedBrowser;
        const parseDomains = (): string[] =>
          syncDomains
            .split(/[\s,]+/)
            .map((d) => d.trim().toLowerCase())
            .filter(Boolean);
        const handleUrlChange = (val: string) => {
          setSyncUrl(val);
          try {
            const u = new URL(val);
            if (u.hostname && u.hostname.includes('.') && !syncDomains.trim()) {
              setSyncDomains(u.hostname.replace(/^www\./, ''));
            }
          } catch {
            // ignore partial URL while typing
          }
        };
        const handleOpenLogin = async () => {
          if (!desktopShared) return;
          setSyncBusy(true);
          setSyncStatus(null);
          try {
            const res = await desktopShared.openLogin(syncUrl.trim());
            setSyncStatus(
              res.ok
                ? bi('已打开独立登录窗口，登录完成后点击「提取并同步」', 'Login window opened. Click Extract & Sync after signing in.', lang)
                : bi('无法打开登录窗口', 'Failed to open login window', lang),
            );
          } catch (err) {
            setSyncStatus(err instanceof Error ? err.message : String(err));
          } finally {
            setSyncBusy(false);
          }
        };
        const handleExtractAndSync = async () => {
          if (!desktopShared) return;
          const domains = parseDomains();
          if (domains.length === 0) {
            setSyncStatus(bi('请先填写至少一个域名（如 github.com）', 'Enter at least one allowed domain (e.g. github.com)', lang));
            return;
          }
          setSyncBusy(true);
          setSyncStatus(null);
          try {
            const extracted = await desktopShared.extractCookies(domains);
            if (!extracted.ok) throw new Error(bi('提取本地 Cookie 失败', 'Failed to extract local cookies', lang));
            const res = await api.importSharedBrowserState(agentId, {
              allowedHosts: domains,
              cookies: extracted.cookies as unknown as Array<Record<string, unknown>>,
            });
            const count = res.importedCookies ?? extracted.cookies.length;
            const msg = bi(`已同步 ${count} 条 Cookie 到云电脑`, `Synced ${count} cookies to cloud computer`, lang);
            setSyncStatus(msg);
            pushToast(msg, 'success');
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            setSyncStatus(msg);
            pushToast(msg, 'danger');
          } finally {
            setSyncBusy(false);
          }
        };
        const handleExportCloud = async () => {
          const domains = parseDomains();
          if (domains.length === 0) {
            setSyncStatus(bi('请先填写要导出的域名', 'Enter domains to export', lang));
            return;
          }
          setSyncBusy(true);
          setSyncStatus(null);
          try {
            const res = await api.exportSharedBrowserState(agentId, domains);
            setSyncJson(JSON.stringify({ allowedHosts: res.allowedHosts, cookies: res.cookies, storage: res.storage ?? [] }, null, 2));
            setSyncStatus(bi(`已导出 ${res.cookies?.length ?? 0} 条 Cookie`, `Exported ${res.cookies?.length ?? 0} cookies`, lang));
          } catch (err) {
            setSyncStatus(err instanceof Error ? err.message : String(err));
          } finally {
            setSyncBusy(false);
          }
        };
        const handleImportJson = async () => {
          setSyncBusy(true);
          setSyncStatus(null);
          try {
            const parsed = JSON.parse(syncJson || '{}') as {
              allowedHosts?: string[];
              cookies?: Array<Record<string, unknown>>;
              storage?: Array<Record<string, unknown>>;
            };
            const hosts = Array.isArray(parsed.allowedHosts) && parsed.allowedHosts.length > 0 ? parsed.allowedHosts : parseDomains();
            const res = await api.importSharedBrowserState(agentId, {
              allowedHosts: hosts,
              cookies: Array.isArray(parsed.cookies) ? parsed.cookies : [],
              storage: Array.isArray(parsed.storage) ? parsed.storage : [],
            });
            const msg = bi(
              `已导入 ${res.importedCookies ?? 0} 条 Cookie`,
              `Imported ${res.importedCookies ?? 0} cookies`,
              lang,
            );
            setSyncStatus(msg);
            pushToast(msg, 'success');
          } catch (err) {
            setSyncStatus(err instanceof Error ? err.message : String(err));
          } finally {
            setSyncBusy(false);
          }
        };
        return (
          <div
            data-testid="shared-browser-sync-modal"
            role="dialog"
            aria-label={bi('同步浏览器登录态', 'Sync Browser Login', lang)}
            onClick={() => setSyncOpen(false)}
            className="rok-modal-backdrop rok-titlebar-no-drag fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-4"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="rok-modal-pop w-full max-w-md rounded-[20px] bg-[#1f1f23] border border-white/15 text-[#fcfcfc] shadow-2xl p-5 space-y-3.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="text-[15px] font-semibold">
                  {bi('同步浏览器登录态', 'Sync Browser Login', lang)}
                </div>
                <button
                  type="button"
                  data-testid="shared-browser-sync-close"
                  onClick={() => setSyncOpen(false)}
                  aria-label={bi('关闭', 'Close', lang)}
                  className="w-7 h-7 rounded-full hover:bg-white/10 flex items-center justify-center text-white/75 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="space-y-2.5 text-[12.5px]">
                <div>
                  <label className="block text-[11px] font-medium text-white/60 mb-1">
                    {bi('登录网址', 'Login URL', lang)}
                  </label>
                  <input
                    type="url"
                    data-testid="shared-browser-url-input"
                    value={syncUrl}
                    onChange={(e) => handleUrlChange(e.target.value)}
                    placeholder="https://github.com/login"
                    className="w-full h-9 px-3 rounded-lg bg-[#141414] border border-white/15 text-white text-[12px] outline-none focus:border-white/40"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-white/60 mb-1">
                    {bi('允许同步的域名（逗号分隔）', 'Allowed domains (comma-separated)', lang)}
                  </label>
                  <input
                    type="text"
                    data-testid="shared-browser-domains-input"
                    value={syncDomains}
                    onChange={(e) => setSyncDomains(e.target.value)}
                    placeholder="github.com"
                    className="w-full h-9 px-3 rounded-lg bg-[#141414] border border-white/15 text-white text-[12px] font-mono outline-none focus:border-white/40"
                  />
                </div>
                {desktopShared && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      type="button"
                      data-testid="shared-browser-open-login-btn"
                      disabled={syncBusy}
                      onClick={() => void handleOpenLogin()}
                      className="h-8 px-3 rounded-full bg-white/12 hover:bg-white/20 text-white text-[12px] font-medium cursor-pointer disabled:opacity-50"
                    >
                      {bi('在独立窗口登录', 'Open Login Window', lang)}
                    </button>
                    <button
                      type="button"
                      data-testid="shared-browser-extract-sync-btn"
                      disabled={syncBusy}
                      onClick={() => void handleExtractAndSync()}
                      className="h-8 px-3 rounded-full bg-white text-[#141414] text-[12px] font-semibold cursor-pointer disabled:opacity-50"
                    >
                      {bi('提取并同步到云电脑', 'Extract & Sync to Cloud', lang)}
                    </button>
                    <button
                      type="button"
                      disabled={syncBusy}
                      onClick={() => {
                        void desktopShared.clearSession().then(() => {
                          setSyncStatus(bi('已清除本地登录缓存', 'Local session cleared', lang));
                        });
                      }}
                      className="h-8 px-3 rounded-full bg-red-500/20 hover:bg-red-500/30 text-red-200 text-[12px] font-medium cursor-pointer disabled:opacity-50"
                    >
                      {bi('清除本地缓存', 'Clear Local Session', lang)}
                    </button>
                  </div>
                )}
                <div className="pt-2 border-t border-white/10 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-white/60">
                      {bi('导出 / 粘贴 JSON 导入', 'Export / Paste JSON Import', lang)}
                    </span>
                    <button
                      type="button"
                      data-testid="shared-browser-export-btn"
                      disabled={syncBusy}
                      onClick={() => void handleExportCloud()}
                      className="text-[11px] text-sky-400 hover:text-sky-300 cursor-pointer disabled:opacity-50"
                    >
                      {bi('从云电脑导出', 'Export from Cloud', lang)}
                    </button>
                  </div>
                  <textarea
                    rows={4}
                    data-testid="shared-browser-json-input"
                    value={syncJson}
                    onChange={(e) => setSyncJson(e.target.value)}
                    placeholder='{"allowedHosts":["github.com"],"cookies":[...]}'
                    className="w-full p-2.5 rounded-lg bg-[#141414] border border-white/15 text-white text-[11px] font-mono outline-none focus:border-white/40"
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      data-testid="shared-browser-import-json-btn"
                      disabled={syncBusy || !syncJson.trim()}
                      onClick={() => void handleImportJson()}
                      className="h-8 px-3.5 rounded-full bg-white text-[#141414] text-[12px] font-semibold cursor-pointer disabled:opacity-40"
                    >
                      {bi('导入 JSON 到云电脑', 'Import JSON to Cloud', lang)}
                    </button>
                  </div>
                </div>
                {syncStatus && (
                  <div
                    data-testid="shared-browser-sync-status"
                    className="p-2.5 rounded-lg bg-white/[0.06] border border-white/10 text-[11.5px] text-white/85"
                  >
                    {syncStatus}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Shortcuts & Gestures Help Modal */}
      {helpOpen && (
        <div
          data-testid="computer-help-modal"
          role="dialog"
          aria-label={bi('云电脑快捷键与手势说明', 'Cloud Computer Shortcuts & Gestures', lang)}
          onClick={() => setHelpOpen(false)}
          className="rok-modal-backdrop rok-titlebar-no-drag fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="rok-modal-pop w-full max-w-md rounded-[20px] bg-[#1f1f23] border border-white/15 text-[#fcfcfc] shadow-2xl p-5 space-y-3.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-[15px] font-semibold">
                {bi('快捷键与手势说明', 'Shortcuts & Gestures', lang)}
              </div>
              <button
                type="button"
                data-testid="computer-help-close-btn"
                onClick={() => setHelpOpen(false)}
                aria-label={bi('关闭', 'Close', lang)}
                className="w-7 h-7 rounded-full hover:bg-white/10 flex items-center justify-center text-white/75 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5 text-[12.5px] text-white/80">
              <div className="p-2.5 rounded-xl bg-white/[0.04] border border-white/10">
                <div className="font-semibold text-white mb-0.5">
                  {bi('指针与触控板模式', 'Pointer & Trackpad Mode', lang)}
                </div>
                <p className="m-0 text-white/70">
                  {bi(
                    '可在工具栏切换「直触」与「触控板」模式：触控板支持相对光标移动、轻触点击与双指滚动。',
                    'Toggle Direct vs Trackpad mode in the control bar: Trackpad supports relative cursor motion, tap-to-click, and 2-finger momentum scroll.',
                    lang,
                  )}
                </p>
              </div>

              <div className="p-2.5 rounded-xl bg-white/[0.04] border border-white/10">
                <div className="font-semibold text-white mb-0.5">
                  {bi('缩放与居中', 'Zoom & Recenter', lang)}
                </div>
                <p className="m-0 text-white/70">
                  {bi(
                    '按住 Ctrl/⌘ + 滚轮缩放画面（100%–400%），点击居中按钮可还原视图并居中光标。',
                    'Hold Ctrl/Cmd + Wheel to zoom (100%–400%). Click Recenter to reset view and center the cursor.',
                    lang,
                  )}
                </p>
              </div>

              <div className="p-2.5 rounded-xl bg-white/[0.04] border border-white/10">
                <div className="font-semibold text-white mb-0.5">
                  {bi('粘滞键与剪贴板', 'Sticky Keys & Clipboard', lang)}
                </div>
                <p className="m-0 text-white/70">
                  {bi(
                    '在快捷按键栏点击 Ctrl/Alt/Cmd 可粘滞锁定，配合 Esc/Tab/方向键/Del 发送组合键；工具栏复制/粘贴直接同步 Ctrl+C / Ctrl+V。',
                    'Toggle sticky Ctrl/Alt/Cmd in Quick Keys to combine with Esc/Tab/Arrows/Del; Copy/Paste toolbar buttons sync Ctrl+C / Ctrl+V directly.',
                    lang,
                  )}
                </p>
              </div>

              <div className="p-2.5 rounded-xl bg-white/[0.04] border border-white/10 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-white">
                    {bi('退出控制模式快捷键', 'Exit-Control Shortcut', lang)}
                  </span>
                  <span data-testid="computer-exit-shortcut-hint" className="text-[11px] font-mono text-sky-300">
                    {vncExitShortcut}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {['Ctrl+Shift+Escape', 'Alt+Shift+Escape', 'Ctrl+Alt+Q'].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      data-testid={`computer-exit-preset-${preset.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
                      onClick={() => {
                        setVncExitShortcut(preset);
                        postVncCmd({ rokbotVncCmd: 'setExitShortcut', shortcut: preset });
                      }}
                      className={`h-6 px-2.5 rounded-full text-[11px] font-mono border cursor-pointer transition ${
                        vncExitShortcut === preset
                          ? 'bg-sky-500 text-white border-sky-400'
                          : 'bg-[#141414] text-white/80 border-white/15 hover:bg-white/10'
                      }`}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
