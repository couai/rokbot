import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  Eye,
  EyeOff,
  Loader2,
  Mic,
  Monitor,
  PhoneCall,
  PhoneOff,
  Search,
  Send,
  Sparkles,
  Square,
  X,
  ZoomIn,
} from 'lucide-react';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import type { DemoDesktopBridgeController } from './demo-desktop-bridge';

interface DemoBotMeta {
  id: string;
  name: string;
  color: string;
  roleZh: string;
  roleEn: string;
}

const DEMO_BOTS: DemoBotMeta[] = [
  { id: 'nova', name: 'Nova', color: '#2563eb', roleZh: '画布与分析', roleEn: 'Canvas & Data' },
  { id: 'atlas', name: 'Atlas', color: '#10b981', roleZh: '云电脑运维', roleEn: 'Cloud PC & Ops' },
  { id: 'echo', name: 'Echo', color: '#8b5cf6', roleZh: '语音与路由', roleEn: 'Voice & Routing' },
  { id: 'forge', name: 'Forge', color: '#f59e0b', roleZh: '插件工作台', roleEn: 'Workbench' },
];

interface PickRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface CallLine {
  id: string;
  role: 'user' | 'assistant';
  text: string;
}

function buildPickThumbnailSvg(rect: PickRect, bot: DemoBotMeta, isEn: boolean): string {
  const label = isEn
    ? `Region ${Math.round(rect.w)}×${Math.round(rect.h)} @ (${Math.round(rect.x)}, ${Math.round(rect.y)})`
    : `框选区域 ${Math.round(rect.w)}×${Math.round(rect.h)} · (${Math.round(rect.x)}, ${Math.round(rect.y)})`;
  const title = isEn ? 'Captured Workspace Snapshot' : '已捕获屏幕区域快照';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="440" height="220" viewBox="0 0 440 220">
  <rect width="440" height="220" rx="14" fill="#0f172a"/>
  <rect x="16" y="16" width="408" height="188" rx="10" fill="#1e293b" stroke="${bot.color}" stroke-width="2" stroke-dasharray="6 4"/>
  <rect x="34" y="36" width="160" height="14" rx="7" fill="#334155"/>
  <rect x="34" y="64" width="372" height="10" rx="5" fill="#293548"/>
  <rect x="34" y="88" width="90" height="72" rx="10" fill="#2563eb" opacity="0.72"/>
  <rect x="138" y="106" width="90" height="54" rx="10" fill="#10b981" opacity="0.88"/>
  <rect x="242" y="122" width="90" height="38" rx="10" fill="#8b5cf6" opacity="0.78"/>
  <rect x="346" y="136" width="60" height="24" rx="10" fill="#f59e0b" opacity="0.78"/>
  <text x="34" y="186" font-family="system-ui,sans-serif" font-size="12" fill="#e2e8f0" font-weight="600">${title} · ${label}</text>
</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const MiniOrb: React.FC<{ color: string; size?: number; pulse?: boolean }> = ({
  color,
  size = 24,
  pulse = false,
}) => (
  <span
    className="relative inline-flex items-center justify-center rounded-full shrink-0"
    style={{
      width: size,
      height: size,
      background: `radial-gradient(circle at 32% 30%, #ffffff44, ${color} 68%)`,
      boxShadow: `0 2px 10px ${color}55`,
    }}
  >
    {pulse && (
      <span
        className="absolute inset-0 rounded-full animate-ping opacity-35"
        style={{ background: color }}
      />
    )}
    <span className="flex items-center gap-[3px]">
      <span
        className="rounded-full bg-white"
        style={{ width: Math.max(2.5, size * 0.14), height: Math.max(4.5, size * 0.28) }}
      />
      <span
        className="rounded-full bg-white"
        style={{ width: Math.max(2.5, size * 0.14), height: Math.max(4.5, size * 0.28) }}
      />
    </span>
  </span>
);

export interface Demo20OverlaysProps {
  bridgeController: DemoDesktopBridgeController;
}

export const Demo20Overlays: React.FC<Demo20OverlaysProps> = ({ bridgeController }) => {
  const lang = useSessionStore((s) => s.lang);
  const isEn = lang === 'en';
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const openChat = useChatStore((s) => s.openChat);
  const openSettings = useUiStore((s) => s.openSettings);
  const pushToast = useUiStore((s) => s.pushToast);

  // DesktopMount (Floating Corner Bot)
  const [mountVisible, setMountVisible] = useState<boolean>(() => bridgeController.getMountState().visible);
  const [mountMenuOpen, setMountMenuOpen] = useState(false);

  // Spotlight v2 (Point & Ask)
  const [spotlightPhase, setSpotlightPhase] = useState<'closed' | 'picking' | 'card'>('closed');
  const [activeBotIdx, setActiveBotIdx] = useState(0);
  const [pointer, setPointer] = useState<{ x: number; y: number }>({ x: 320, y: 240 });
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragRect, setDragRect] = useState<PickRect | null>(null);
  const [capturedRect, setCapturedRect] = useState<PickRect | null>(null);
  const [spotlightQuery, setSpotlightQuery] = useState('');
  const [spotlightReply, setSpotlightReply] = useState('');
  const [spotlightStreaming, setSpotlightStreaming] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const spotlightInputRef = useRef<HTMLInputElement>(null);

  // Screen-Aware CallBar
  const [callOpen, setCallOpen] = useState(false);
  const [callVision, setCallVision] = useState(true);
  const [callMuted, setCallMuted] = useState(false);
  const [callElapsed, setCallElapsed] = useState(14);
  const [callTranscriptOpen, setCallTranscriptOpen] = useState(true);
  const [callLines, setCallLines] = useState<CallLine[]>([]);
  const [callTaskRunning, setCallTaskRunning] = useState(false);
  const callTaskTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeBot = DEMO_BOTS[activeBotIdx] ?? DEMO_BOTS[0]!;
  const capturedThumb = useMemo(() => {
    const rect = capturedRect ?? { x: 240, y: 150, w: 380, h: 190 };
    return buildPickThumbnailSvg(rect, activeBot, isEn);
  }, [capturedRect, activeBot, isEn]);

  const seedCallLines = useCallback(
    (en: boolean): CallLine[] =>
      en
        ? [
            { id: 'cl-1', role: 'user', text: 'Echo, can you see the Token Analytics Canvas on my screen?' },
            {
              id: 'cl-2',
              role: 'assistant',
              text: 'Yes — Live Vision sees the v2 Canvas with Gemini 3.1 Pro highlighted at 1.2M tokens.',
            },
          ]
        : [
            { id: 'cl-1', role: 'user', text: 'Echo，能看到我屏幕上的用量分析画布吗？' },
            {
              id: 'cl-2',
              role: 'assistant',
              text: '看到了，实时看屏显示 v2 画布已高亮 Gemini 3.1 Pro（1.2M Token，缓存命中 79%）。',
            },
          ],
    [],
  );

  useEffect(() => {
    setCallLines((prev) => (prev.length === 0 ? seedCallLines(isEn) : prev));
  }, [isEn, seedCallLines]);

  // Sync mount visibility with mock bridge so Settings -> Desktop Quick Access toggle works live
  useEffect(() => {
    const unsub = window.rokbotDesktop?.desktopMount?.onStateChanged((st) => {
      setMountVisible(st.visible);
      if (!st.visible) setMountMenuOpen(false);
    });
    return () => {
      unsub?.();
    };
  }, []);

  // Subscribe to controller commands from demo-main.tsx / website toolbar
  useEffect(() => {
    return bridgeController.subscribeOverlayCommand((cmd) => {
      if (cmd === 'point-and-ask') {
        setMountMenuOpen(false);
        setCallOpen(false);
        setSpotlightReply('');
        setSpotlightQuery('');
        setDragStart(null);
        setDragRect(null);
        setSpotlightPhase('picking');
      } else if (cmd === 'call-bar') {
        setMountMenuOpen(false);
        setSpotlightPhase('closed');
        setLightboxOpen(false);
        setCallLines((prev) => (prev.length > 0 ? prev : seedCallLines(useSessionStore.getState().lang === 'en')));
        setCallVision(true);
        setCallTranscriptOpen(true);
        setCallOpen(true);
      } else if (cmd === 'close-overlays') {
        setMountMenuOpen(false);
        setSpotlightPhase('closed');
        setLightboxOpen(false);
        setCallOpen(false);
        if (callTaskTimerRef.current) {
          clearTimeout(callTaskTimerRef.current);
          callTaskTimerRef.current = null;
        }
        setCallTaskRunning(false);
      } else if (cmd === 'settings-search') {
        setMountMenuOpen(false);
        openSettings('appearance');
      }
    });
  }, [bridgeController, openSettings, seedCallLines]);

  // Live call elapsed timer
  useEffect(() => {
    if (!callOpen) return;
    const t = setInterval(() => setCallElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [callOpen]);

  // Keyboard shortcuts: Alt+Space opens Spotlight, Tab switches Bot inside Spotlight card, Esc closes
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && e.code === 'Space') {
        e.preventDefault();
        setMountMenuOpen(false);
        setSpotlightReply('');
        setSpotlightPhase((prev) => (prev === 'closed' ? 'picking' : 'closed'));
        return;
      }
      if (e.key === 'Escape') {
        if (lightboxOpen) {
          e.preventDefault();
          setLightboxOpen(false);
        } else if (spotlightPhase !== 'closed') {
          e.preventDefault();
          setSpotlightPhase('closed');
        } else if (mountMenuOpen) {
          e.preventDefault();
          setMountMenuOpen(false);
        }
        return;
      }
      if (e.key === 'Tab' && spotlightPhase === 'card' && !lightboxOpen) {
        e.preventDefault();
        setActiveBotIdx((i) => (i + 1) % DEMO_BOTS.length);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxOpen, mountMenuOpen, spotlightPhase]);

  useEffect(() => {
    if (spotlightPhase === 'card') {
      const t = setTimeout(() => spotlightInputRef.current?.focus(), 80);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [spotlightPhase]);

  const finishPick = useCallback((rect: PickRect) => {
    setCapturedRect(rect);
    setDragStart(null);
    setDragRect(null);
    setSpotlightPhase('card');
  }, []);

  const submitSpotlightPrompt = useCallback(
    (raw: string) => {
      const text = raw.trim();
      if (!text || spotlightStreaming) return;
      setSpotlightQuery(text);
      setSpotlightStreaming(true);
      setSpotlightReply('');
      const targetBot = DEMO_BOTS[activeBotIdx] ?? DEMO_BOTS[0]!;
      const rect = capturedRect ?? { x: 240, y: 150, w: 380, h: 190 };
      const fullPrompt = isEn
        ? `[Point & Ask] Region ${Math.round(rect.w)}×${Math.round(rect.h)} @ (${Math.round(rect.x)}, ${Math.round(rect.y)}): ${text}`
        : `[指点屏幕快问] 区域 ${Math.round(rect.w)}×${Math.round(rect.h)} · (${Math.round(rect.x)}, ${Math.round(rect.y)})：${text}`;

      const answer = isEn
        ? `Analyzed the selected ${Math.round(rect.w)}×${Math.round(rect.h)} region with ${targetBot.name}. Also synced this turn directly into ${targetBot.name}'s thread across Desktop & Mobile!`
        : `${targetBot.name} 已结合框选的 ${Math.round(rect.w)}×${Math.round(rect.h)} 区域完成分析，并同步写入 ${targetBot.name} 会话（桌面与手机双端实时同步）！`;

      // Sync turn into real Web UI transcript + Mobile BroadcastChannel
      selectAgent(targetBot.id);
      void openChat(targetBot.id);
      void api.transport.rpc('sendPrompt', { id: targetBot.id, prompt: fullPrompt }).catch(() => undefined);

      let step = 0;
      const timer = setInterval(() => {
        step += 1;
        const pct = Math.min(1, step / 6);
        setSpotlightReply(answer.slice(0, Math.ceil(answer.length * pct)));
        if (pct >= 1) {
          clearInterval(timer);
          setSpotlightStreaming(false);
        }
      }, 90);
    },
    [activeBotIdx, capturedRect, isEn, openChat, selectAgent, spotlightStreaming],
  );

  const handleCallQuickSpeak = useCallback(
    (kind: 'vision' | 'route') => {
      if (callTaskRunning) return;
      const userText =
        kind === 'vision'
          ? isEn
            ? 'Review the chart contrast on my screen'
            : '帮我看下屏幕上的图表配色对比度'
          : isEn
            ? 'Hot-switch the default route to Gemini 3.1 Pro'
            : '把默认模型热切到 Gemini 3.1 Pro';
      const assistantText =
        kind === 'vision'
          ? isEn
            ? 'Contrast passes WCAG AA on both light & dark themes. Recommend keeping the emerald highlight on Gemini 3.1.'
            : '浅色与深色模式对比度均通过 WCAG AA，建议保留 Gemini 3.1 的翡翠绿高亮条。'
          : isEn
            ? 'Switched default coding route to Gemini 3.1 Pro with GPT-5.4 fallback — zero restart needed.'
            : '已热切换至 Gemini 3.1 Pro（GPT-5.4 自动兜底），无需重启服务。';

      setCallLines((prev) => [...prev, { id: `u-${Date.now()}`, role: 'user', text: userText }]);
      setCallTaskRunning(true);
      callTaskTimerRef.current = setTimeout(() => {
        callTaskTimerRef.current = null;
        setCallTaskRunning(false);
        setCallLines((prev) => [
          ...prev,
          { id: `a-${Date.now()}`, role: 'assistant', text: assistantText },
        ]);
      }, 2200);
    },
    [callTaskRunning, isEn],
  );

  const cancelCallTask = useCallback(() => {
    if (callTaskTimerRef.current) {
      clearTimeout(callTaskTimerRef.current);
      callTaskTimerRef.current = null;
    }
    setCallTaskRunning(false);
    setCallLines((prev) => [
      ...prev,
      {
        id: `sys-${Date.now()}`,
        role: 'assistant',
        text: isEn ? 'Task cancelled mid-flight. Previous transcript preserved.' : '已中途取消当前任务，历史转写记录完整保留。',
      },
    ]);
  }, [isEn]);

  const formatTimer = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  return (
    <>
      {/* 1. Floating Corner Bot (DesktopMount) */}
      {mountVisible && (
        <div
          data-testid="demo-floating-corner-bot"
          className="fixed bottom-4 right-4 z-[60] flex flex-col items-end gap-2 pointer-events-none"
        >
          {mountMenuOpen && (
            <div className="pointer-events-auto w-[256px] rounded-[18px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)]/95 backdrop-blur-xl shadow-2xl p-2.5 space-y-2 text-[var(--rok-text-primary)]">
              <div className="flex items-center justify-between px-1.5 py-1 border-b border-[var(--rok-border-subtle)]">
                <div className="flex items-center gap-2">
                  <MiniOrb color={activeBot.color} size={20} />
                  <span className="text-[12.5px] font-semibold">
                    {isEn ? 'Desktop Quick Menu' : '桌面悬浮球快捷菜单'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setMountMenuOpen(false)}
                  className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-muted)] cursor-pointer"
                  aria-label={isEn ? 'Close' : '关闭'}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="space-y-1">
                <button
                  type="button"
                  onClick={() => bridgeController.triggerOverlayCommand('point-and-ask')}
                  className="w-full px-2.5 py-2 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] text-[12.5px] font-medium flex items-center justify-between gap-2 cursor-pointer transition"
                >
                  <span className="flex items-center gap-2">
                    <Crosshair className="w-3.5 h-3.5 text-[#0A84FF]" />
                    <span>{isEn ? 'Point & Ask' : '指点屏幕快问'}</span>
                  </span>
                  <kbd className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] font-mono">
                    Alt+Space
                  </kbd>
                </button>
                <button
                  type="button"
                  onClick={() => bridgeController.triggerOverlayCommand('call-bar')}
                  className="w-full px-2.5 py-2 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] text-[12.5px] font-medium flex items-center gap-2 cursor-pointer transition"
                >
                  <PhoneCall className="w-3.5 h-3.5 text-emerald-500" />
                  <span>{isEn ? 'Screen-Aware CallBar' : '看屏语音浮窗'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMountMenuOpen(false);
                    selectAgent('atlas');
                    void openChat('atlas');
                    bridgeController.startDemoCuaTask(isEn ? 'en' : 'zh-CN');
                  }}
                  className="w-full px-2.5 py-2 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] text-[12.5px] font-medium flex items-center gap-2 cursor-pointer transition"
                >
                  <Monitor className="w-3.5 h-3.5 text-rose-500" />
                  <span>{isEn ? 'Simulate CUA & Stop' : '模拟 CUA 实操 & 急停'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMountMenuOpen(false);
                    openSettings('appearance');
                  }}
                  className="w-full px-2.5 py-2 rounded-[10px] hover:bg-[var(--rok-bg-surface-2)] text-[12.5px] font-medium flex items-center justify-between gap-2 cursor-pointer transition"
                >
                  <span className="flex items-center gap-2">
                    <Search className="w-3.5 h-3.5 text-[var(--rok-text-secondary)]" />
                    <span>{isEn ? 'Settings 2.0' : '设置与全局快搜'}</span>
                  </span>
                  <kbd className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] font-mono">
                    ⌘K
                  </kbd>
                </button>
              </div>
              <div className="pt-1.5 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-1">
                <div className="flex items-center gap-1">
                  {DEMO_BOTS.map((b, idx) => (
                    <button
                      key={b.id}
                      type="button"
                      title={b.name}
                      onClick={() => {
                        setActiveBotIdx(idx);
                        selectAgent(b.id);
                        void openChat(b.id);
                      }}
                      className={`p-1 rounded-full border cursor-pointer transition ${
                        idx === activeBotIdx
                          ? 'border-[#0A84FF] bg-[#0A84FF]/10'
                          : 'border-transparent hover:bg-[var(--rok-bg-surface-2)]'
                      }`}
                    >
                      <MiniOrb color={b.color} size={18} />
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    bridgeController.setMountState({ visible: false });
                    pushToast(
                      isEn
                        ? 'Corner Bot hidden (re-enable via Settings → Desktop Quick Access)'
                        : '已隐藏桌面悬浮球（可在 设置 → 桌面快捷与悬浮窗 重新开启）',
                      'info',
                    );
                  }}
                  className="text-[11px] text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] px-2 py-1 rounded cursor-pointer"
                >
                  {isEn ? 'Hide' : '隐藏'}
                </button>
              </div>
            </div>
          )}

          <button
            type="button"
            data-testid="demo-corner-bot-btn"
            onClick={() => setMountMenuOpen((v) => !v)}
            title={isEn ? 'RokBot Floating Corner Bot' : 'RokBot 桌面悬浮球'}
            className="pointer-events-auto w-12 h-12 rounded-full bg-[var(--rok-bg-card)]/92 backdrop-blur-xl border border-[var(--rok-border)] shadow-xl hover:scale-105 active:scale-95 flex items-center justify-center cursor-pointer transition"
          >
            <MiniOrb color={activeBot.color} size={30} pulse />
          </button>
        </div>
      )}

      {/* 2. Screen-Aware Floating CallBar */}
      {callOpen && (
        <div
          data-testid="demo-call-bar"
          className="fixed top-3 left-1/2 -translate-x-1/2 z-[70] w-[min(94%,540px)] flex flex-col items-center gap-2 pointer-events-none"
        >
          <div className="pointer-events-auto w-full px-3 py-2 rounded-full bg-[var(--rok-bg-card)]/95 backdrop-blur-xl border border-[var(--rok-border)] shadow-2xl flex items-center gap-2.5 text-[var(--rok-text-primary)]">
            <MiniOrb color="#8b5cf6" size={28} pulse />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold leading-tight">
                <span>Echo</span>
                <span className="font-mono text-[11px] text-[var(--rok-text-muted)]">{formatTimer(callElapsed)}</span>
              </div>
              <div className="flex items-center gap-[2px] h-3 mt-0.5" aria-hidden="true">
                {[0, 1, 2, 3, 4].map((bar) => (
                  <span
                    key={bar}
                    className={`w-[2.5px] rounded-full bg-emerald-500 ${callMuted ? 'h-1 opacity-40' : 'animate-pulse'}`}
                    style={{ height: callMuted ? 4 : 5 + ((bar * 3 + callElapsed) % 7) }}
                  />
                ))}
              </div>
            </div>

            <button
              type="button"
              data-testid="demo-callbar-vision-btn"
              onClick={() => setCallVision((v) => !v)}
              className={`h-7 px-2.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer transition shrink-0 ${
                callVision
                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/35'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] border border-transparent'
              }`}
            >
              {callVision ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
              <span className="hidden sm:inline">
                {callVision
                  ? isEn
                    ? 'Live Vision'
                    : '正在看屏'
                  : isEn
                    ? 'Vision Off'
                    : '看屏已关'}
              </span>
            </button>

            <div className="flex-1" />

            {callTaskRunning && (
              <button
                type="button"
                data-testid="demo-callbar-cancel-task"
                onClick={cancelCallTask}
                className="h-7 px-2.5 rounded-full bg-amber-500 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0 hover:brightness-105"
              >
                <Square className="w-2.5 h-2.5 fill-current" />
                <span>{isEn ? 'Cancel Task' : '取消任务'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setCallMuted((m) => !m)}
              className={`w-8 h-8 rounded-full flex items-center justify-center cursor-pointer transition shrink-0 ${
                callMuted
                  ? 'bg-amber-500/15 text-amber-600'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
              }`}
              title={isEn ? 'Toggle Mute' : '静音切换'}
            >
              <Mic className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setCallTranscriptOpen((v) => !v)}
              className="h-7 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer shrink-0"
            >
              {callTranscriptOpen ? (isEn ? 'Hide' : '收起') : isEn ? 'Log' : '转写'}
            </button>

            <button
              type="button"
              data-testid="demo-callbar-hangup"
              onClick={() => {
                if (callTaskTimerRef.current) clearTimeout(callTaskTimerRef.current);
                setCallTaskRunning(false);
                setCallOpen(false);
              }}
              className="w-8 h-8 rounded-full bg-rose-500 hover:bg-rose-600 text-white flex items-center justify-center cursor-pointer shrink-0"
              title={isEn ? 'Hang Up' : '挂断'}
            >
              <PhoneOff className="w-3.5 h-3.5" />
            </button>
          </div>

          {callTranscriptOpen && (
            <div className="pointer-events-auto w-full rounded-[18px] bg-[var(--rok-bg-card)]/96 backdrop-blur-xl border border-[var(--rok-border)] shadow-2xl p-3 space-y-2.5 text-[var(--rok-text-primary)]">
              <div className="flex items-center justify-between text-[11px] text-[var(--rok-text-muted)]">
                <span className="font-semibold text-[var(--rok-text-secondary)]">
                  {isEn ? 'Preserved Multi-Turn Transcript' : '多轮实时转写（持续保留不清空）'}
                </span>
                <span>{callVision ? (isEn ? 'Screen context attached' : '已附带当前画面') : (isEn ? 'Audio only' : '仅语音')}</span>
              </div>
              <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
                {callLines.map((line) => (
                  <div
                    key={line.id}
                    className={`text-[12px] leading-snug px-2.5 py-1.5 rounded-[10px] ${
                      line.role === 'user'
                        ? 'bg-[#0A84FF]/10 text-[var(--rok-text-primary)] ml-6'
                        : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] mr-6'
                    }`}
                  >
                    <span className="font-semibold mr-1.5">{line.role === 'user' ? 'Alex:' : 'Echo:'}</span>
                    {line.text}
                  </div>
                ))}
                {callTaskRunning && (
                  <div className="text-[11.5px] px-2.5 py-1.5 rounded-[10px] bg-amber-500/12 text-amber-700 dark:text-amber-300 flex items-center gap-2 mr-6">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    <span>
                      {isEn
                        ? 'Analyzing screen frame… click "Cancel Task" above to abort'
                        : '正在执行看屏分析任务…可随时点上方「取消任务」'}
                    </span>
                  </div>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5 pt-1 border-t border-[var(--rok-border-subtle)]">
                <button
                  type="button"
                  disabled={callTaskRunning}
                  onClick={() => handleCallQuickSpeak('vision')}
                  className="h-7 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] hover:border-[#0A84FF]/50 text-[11px] font-medium cursor-pointer disabled:opacity-50"
                >
                  {isEn ? '“Review chart contrast”' : '“看下图表配色对比度”'}
                </button>
                <button
                  type="button"
                  disabled={callTaskRunning}
                  onClick={() => handleCallQuickSpeak('route')}
                  className="h-7 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] hover:border-[#0A84FF]/50 text-[11px] font-medium cursor-pointer disabled:opacity-50"
                >
                  {isEn ? '“Switch route to Gemini 3.1”' : '“热切到 Gemini 3.1 Pro”'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 3a. Point & Ask — Phase 1: Interactive Screen Pick Marquee */}
      {spotlightPhase === 'picking' && (
        <div
          data-testid="demo-screen-pick-overlay"
          className="fixed inset-0 z-[75] bg-slate-950/32 backdrop-blur-[1px] cursor-crosshair select-none"
          onPointerMove={(e) => {
            setPointer({ x: e.clientX, y: e.clientY });
            if (dragStart) {
              setDragRect({
                x: Math.min(dragStart.x, e.clientX),
                y: Math.min(dragStart.y, e.clientY),
                w: Math.abs(e.clientX - dragStart.x),
                h: Math.abs(e.clientY - dragStart.y),
              });
            }
          }}
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest('button')) return;
            setDragStart({ x: e.clientX, y: e.clientY });
            setDragRect({ x: e.clientX, y: e.clientY, w: 0, h: 0 });
          }}
          onPointerUp={() => {
            if (dragRect && dragRect.w >= 24 && dragRect.h >= 24) {
              finishPick(dragRect);
            } else {
              setDragStart(null);
              setDragRect(null);
            }
          }}
        >
          <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[76] px-3.5 py-2 rounded-full bg-slate-900/92 text-white border border-white/15 shadow-2xl flex items-center gap-2.5 text-[12.5px]">
            <Crosshair className="w-3.5 h-3.5 text-[#38bdf8]" />
            <span>
              {isEn
                ? 'Drag to select any screen area · Esc to cancel'
                : '拖动框选画面任意区域 · 按 Esc 退出'}
            </span>
            <button
              type="button"
              data-testid="demo-autopick-btn"
              onClick={() => finishPick({ x: 240, y: 150, w: 380, h: 190 })}
              className="h-6 px-2.5 rounded-full bg-[#0A84FF] hover:brightness-110 text-white text-[11.5px] font-semibold cursor-pointer"
            >
              {isEn ? 'Auto-Pick Canvas' : '快速框选画布'}
            </button>
            <button
              type="button"
              onClick={() => setSpotlightPhase('closed')}
              className="w-6 h-6 rounded-full hover:bg-white/15 flex items-center justify-center cursor-pointer"
              aria-label={isEn ? 'Cancel' : '取消'}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {dragRect && dragRect.w > 2 && dragRect.h > 2 && (
            <div
              className="fixed border-2 border-[#0A84FF] bg-[#0A84FF]/15 rounded-[6px] pointer-events-none"
              style={{
                left: dragRect.x,
                top: dragRect.y,
                width: dragRect.w,
                height: dragRect.h,
              }}
            >
              <span className="absolute -top-6 left-0 px-1.5 py-0.5 rounded bg-[#0A84FF] text-white text-[10.5px] font-mono">
                {Math.round(dragRect.w)} × {Math.round(dragRect.h)}
              </span>
            </div>
          )}

          {/* Cursor-following mini Bot avatar */}
          <div
            className="fixed pointer-events-none flex items-center gap-1.5 px-2 py-1 rounded-full bg-slate-900/90 border border-white/20 shadow-lg text-white text-[11px] font-medium"
            style={{ left: pointer.x + 14, top: pointer.y + 14 }}
          >
            <MiniOrb color={activeBot.color} size={16} />
            <span>{activeBot.name}</span>
          </div>
        </div>
      )}

      {/* 3b. Point & Ask — Phase 2: 500px Floating Spotlight v2 Card */}
      {spotlightPhase === 'card' && (
        <div
          data-testid="demo-spotlight-card"
          className="fixed inset-0 z-[80] flex items-start justify-center pt-16 px-4 bg-black/22 backdrop-blur-[2px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setSpotlightPhase('closed');
          }}
        >
          <div className="w-[min(100%,500px)] rounded-[20px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-2xl overflow-hidden text-[var(--rok-text-primary)]">
            <div className="px-3.5 py-2.5 border-b border-[var(--rok-border-subtle)] flex items-center justify-between gap-2 bg-[var(--rok-bg-surface-2)]/55">
              <div className="flex items-center gap-2 min-w-0">
                <MiniOrb color={activeBot.color} size={24} />
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold flex items-center gap-1.5">
                    <span>{activeBot.name}</span>
                    <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-muted)] font-mono">
                      {isEn ? 'Tab switch' : 'Tab 切换 Bot'}
                    </span>
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setActiveBotIdx((i) => (i + 1) % DEMO_BOTS.length)}
                  className="h-7 px-2 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[11px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer"
                >
                  {isEn ? 'Next Bot' : '切换'}
                </button>
                <button
                  type="button"
                  onClick={() => setSpotlightPhase('picking')}
                  className="h-7 px-2 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[11px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] inline-flex items-center gap-1 cursor-pointer"
                >
                  <Crosshair className="w-3 h-3" />
                  <span>{isEn ? 'Re-pick' : '重选'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSpotlightPhase('closed')}
                  className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer"
                  aria-label={isEn ? 'Close' : '关闭'}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="p-3.5 space-y-3">
              {/* Attached thumbnail (clickable to open zoomable Lightbox) */}
              <button
                type="button"
                data-testid="demo-spotlight-thumb"
                onClick={() => setLightboxOpen(true)}
                className="w-full p-2 rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/60 hover:border-[#0A84FF]/50 flex items-center gap-3 text-left cursor-pointer transition"
              >
                <img
                  src={capturedThumb}
                  alt={isEn ? 'Captured screen region' : '已捕获屏幕区域'}
                  className="w-24 h-12 rounded-[7px] object-cover border border-black/15 shrink-0"
                />
                <div className="flex-1 min-w-0">
                  <div className="text-[12px] font-semibold truncate">
                    {isEn ? 'Selected Screen Snapshot' : '已附带屏幕框选截图'}
                  </div>
                  <div className="text-[11px] font-mono text-[var(--rok-text-muted)] mt-0.5">
                    {Math.round(capturedRect?.w ?? 380)} × {Math.round(capturedRect?.h ?? 190)} px · ({Math.round(capturedRect?.x ?? 240)}, {Math.round(capturedRect?.y ?? 150)})
                  </div>
                </div>
                <ZoomIn className="w-4 h-4 text-[var(--rok-text-muted)] shrink-0 mr-1" />
              </button>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  submitSpotlightPrompt(spotlightQuery);
                }}
                className="flex items-center gap-2 px-3 py-2 rounded-[14px] border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)]/40 focus-within:border-[#0A84FF]"
              >
                <Sparkles className="w-4 h-4 text-[#0A84FF] shrink-0" />
                <input
                  ref={spotlightInputRef}
                  value={spotlightQuery}
                  onChange={(e) => setSpotlightQuery(e.target.value)}
                  placeholder={
                    isEn ? `Ask ${activeBot.name} about this screen region…` : `向 ${activeBot.name} 提问选中区域…`
                  }
                  className="flex-1 bg-transparent border-0 outline-none text-[13.5px] text-[var(--rok-text-primary)] placeholder:text-[var(--rok-text-muted)]"
                />
                <button
                  type="submit"
                  disabled={!spotlightQuery.trim() || spotlightStreaming}
                  className="w-8 h-8 rounded-full bg-[#0A84FF] disabled:opacity-40 text-white flex items-center justify-center cursor-pointer shrink-0"
                >
                  {spotlightStreaming ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                </button>
              </form>

              <div className="flex flex-wrap gap-1.5">
                {(isEn
                  ? [
                      'Explain the trend in this selected region',
                      'Refactor this region into a compact card',
                    ]
                  : ['解释选中区域的数据波动', '把这个区域改成更紧凑的卡片']
                ).map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    onClick={() => submitSpotlightPrompt(chip)}
                    className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[#0A84FF]/12 text-[11.5px] font-medium text-[var(--rok-text-secondary)] hover:text-[#0A84FF] cursor-pointer transition"
                  >
                    {chip}
                  </button>
                ))}
              </div>

              {(spotlightReply || spotlightStreaming) && (
                <div
                  data-testid="demo-spotlight-reply"
                  className="p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[12.5px] leading-relaxed text-[var(--rok-text-primary)]"
                >
                  {spotlightReply || (isEn ? 'Thinking…' : '正在分析截图…')}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Zoomable Lightbox Preview for Spotlight Thumbnail */}
      {lightboxOpen && (
        <div
          data-testid="demo-spotlight-lightbox"
          className="fixed inset-0 z-[90] bg-black/78 backdrop-blur-sm flex items-center justify-center p-6"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setLightboxOpen(false);
          }}
        >
          <div className="relative max-w-[680px] w-full rounded-[18px] overflow-hidden border border-white/15 bg-slate-950 shadow-2xl">
            <button
              type="button"
              onClick={() => setLightboxOpen(false)}
              className="absolute top-3 right-3 w-8 h-8 rounded-full bg-black/60 hover:bg-black/80 text-white flex items-center justify-center cursor-pointer"
              aria-label={isEn ? 'Close' : '关闭'}
            >
              <X className="w-4 h-4" />
            </button>
            <img src={capturedThumb} alt="Expanded pick preview" className="w-full h-auto block" />
          </div>
        </div>
      )}
    </>
  );
};
