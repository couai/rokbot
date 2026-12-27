import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Eraser,
  Layers,
  Mic,
  MicOff,
  PenTool,
  Phone,
  PhoneIncoming,
  PhoneOff,
  RotateCcw,
  Shrink,
  Sparkles,
  Undo2,
  X,
  Zap,
} from 'lucide-react';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport';
import type { DemoTransport } from './DemoTransport';
import {
  DEMO_DUAL_BRAIN_030,
  DEMO_INCOMING_CALL_030,
  DEMO_MULTI_THREAD_CONTEXT_030,
  DEMO_TEACH_030,
  DEMO_USAGE_030,
  type DemoThreadContext,
} from './demo-fixtures';

export type Demo030Scenario =
  | 'none'
  | 'incoming-call'
  | 'dual-brain'
  | 'teach-demo'
  | 'multi-context';

export interface Demo030Controller {
  openScenario: (scenario: Demo030Scenario, opts?: { broadcast?: boolean }) => void;
  closeAll: (opts?: { broadcast?: boolean }) => void;
  subscribe: (cb: (scenario: Demo030Scenario) => void) => () => void;
}

const SYNC_CHANNEL = 'rokbot-website-demo-030-sync';

type Sync030Message =
  | { type: 'call-state'; senderId: string; phase: 'closed' | 'ringing' | 'active' }
  | { type: 'dual-brain'; senderId: string; open: boolean };

interface CoralStroke {
  points: Array<{ x: number; y: number }>;
}

export function createDemo030Controller(): Demo030Controller {
  const listeners = new Set<(s: Demo030Scenario) => void>();
  const emit = (s: Demo030Scenario) => {
    for (const cb of listeners) cb(s);
  };
  return {
    openScenario: (scenario) => emit(scenario),
    closeAll: () => emit('none'),
    subscribe: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

export interface Demo030OverlaysProps {
  controller: Demo030Controller;
  transport: DemoTransport;
  viewMode: 'desktop' | 'mobile';
}

const CoralOrb: React.FC<{ color: string; size?: number; pulse?: boolean }> = ({
  color,
  size = 44,
  pulse = false,
}) => (
  <span
    className="relative inline-flex items-center justify-center rounded-full shrink-0"
    style={{
      width: size,
      height: size,
      background: `radial-gradient(circle at 30% 28%, #ffe4e6 0%, ${color} 56%, #be123c 100%)`,
      boxShadow: `0 10px 30px ${color}66`,
    }}
  >
    {pulse && (
      <span
        className="absolute inset-0 rounded-full animate-ping opacity-40"
        style={{ background: color }}
      />
    )}
    <span className="flex items-center gap-[5px]">
      <span
        className="rounded-full bg-white"
        style={{ width: Math.max(3, size * 0.11), height: Math.max(6, size * 0.24) }}
      />
      <span
        className="rounded-full bg-white"
        style={{ width: Math.max(3, size * 0.11), height: Math.max(6, size * 0.24) }}
      />
    </span>
  </span>
);

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export const Demo030Overlays: React.FC<Demo030OverlaysProps> = ({
  controller,
  transport,
  viewMode,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const isEn = lang === 'en';
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const openChat = useChatStore((s) => s.openChat);
  const senderIdRef = useRef(`d030-${viewMode}-${Math.random().toString(36).slice(2, 7)}`);
  const bcRef = useRef<BroadcastChannel | null>(null);

  const [scenario, setScenario] = useState<Demo030Scenario>('none');

  // 1. Incoming Call state
  const [callPhase, setCallPhase] = useState<'closed' | 'ringing' | 'active'>('closed');
  const [callSec, setCallSec] = useState(0);
  const [callMuted, setCallMuted] = useState(false);

  // 2. Dual-Brain state
  const [dualStepIdx, setDualStepIdx] = useState(0);
  const [dualElapsed, setDualElapsed] = useState(12);
  const [dualPopoverOpen, setDualPopoverOpen] = useState(true);
  const [dualLastRoutingMs, setDualLastRoutingMs] = useState<number | null>(null);

  // 3. Teach-by-Demo state
  const [teachPhase, setTeachPhase] = useState<'recording' | 'saved'>('recording');
  const [teachMicOn, setTeachMicOn] = useState(true);
  const [teachFrames, setTeachFrames] = useState(4);
  const [teachAnnotations, setTeachAnnotations] = useState(2);
  const [teachNotes, setTeachNotes] = useState(1);
  const [teachElapsed, setTeachElapsed] = useState(6);
  const [teachStrokes, setTeachStrokes] = useState<CoralStroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<CoralStroke | null>(null);
  const [teachFilterActive, setTeachFilterActive] = useState(true);
  const teachPadRef = useRef<HTMLDivElement>(null);

  // 4. Multi-Context & Usage state
  const [contextTab, setContextTab] = useState<'main' | 'worker'>('main');
  const [threads, setThreads] = useState<Record<'main' | 'worker', DemoThreadContext>>(() => ({
    main: { ...DEMO_MULTI_THREAD_CONTEXT_030.main, breakdown: { ...DEMO_MULTI_THREAD_CONTEXT_030.main.breakdown } },
    worker: { ...DEMO_MULTI_THREAD_CONTEXT_030.worker, breakdown: { ...DEMO_MULTI_THREAD_CONTEXT_030.worker.breakdown } },
  }));
  const [compactedNotice, setCompactedNotice] = useState<'main' | 'worker' | null>(null);

  const postSync = useCallback((msg: Sync030Message) => {
    try {
      bcRef.current?.postMessage(msg);
    } catch {
      // ignore broadcast errors
    }
  }, []);

  // BroadcastChannel sync between Desktop & Mobile iframes
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return undefined;
    try {
      const ch = new BroadcastChannel(SYNC_CHANNEL);
      bcRef.current = ch;
      ch.onmessage = (ev: MessageEvent<Sync030Message>) => {
        const data = ev.data;
        if (!data || typeof data !== 'object' || data.senderId === senderIdRef.current) return;
        if (data.type === 'call-state') {
          setCallPhase(data.phase);
          if (data.phase === 'closed') {
            setScenario((prev) => (prev === 'incoming-call' ? 'none' : prev));
          } else {
            setScenario('incoming-call');
            if (data.phase === 'active') setCallSec(0);
          }
        } else if (data.type === 'dual-brain') {
          transport.setDualBrainActive(data.open);
          if (data.open) {
            setScenario('dual-brain');
          } else {
            setScenario((prev) => (prev === 'dual-brain' ? 'none' : prev));
          }
        }
      };
      return () => {
        ch.close();
        bcRef.current = null;
      };
    } catch {
      return undefined;
    }
  }, [transport]);

  // Listen to controller commands from demo-main.tsx
  useEffect(() => {
    return controller.subscribe((next) => {
      if (next === 'none') {
        transport.setDualBrainActive(false);
        setCallPhase('closed');
        setScenario('none');
        return;
      }

      if (next === 'incoming-call') {
        transport.setDualBrainActive(false);
        setCallPhase('ringing');
        setCallSec(0);
        setCallMuted(false);
        setScenario('incoming-call');
        postSync({ type: 'call-state', senderId: senderIdRef.current, phase: 'ringing' });
        return;
      }

      if (next === 'dual-brain') {
        setCallPhase('closed');
        setDualStepIdx(0);
        setDualElapsed(12);
        setDualPopoverOpen(true);
        setDualLastRoutingMs(null);
        transport.setDualBrainActive(true);
        transport.setDualBrainStep(0);
        selectAgent('nova');
        void openChat('nova');
        setScenario('dual-brain');
        postSync({ type: 'dual-brain', senderId: senderIdRef.current, open: true });
        return;
      }

      if (next === 'teach-demo') {
        transport.setDualBrainActive(false);
        setCallPhase('closed');
        setTeachPhase('recording');
        setTeachMicOn(true);
        setTeachFrames(4);
        setTeachAnnotations(2);
        setTeachNotes(1);
        setTeachElapsed(6);
        setTeachStrokes([]);
        setActiveStroke(null);
        setTeachFilterActive(true);
        setScenario('teach-demo');
        return;
      }

      if (next === 'multi-context') {
        transport.setDualBrainActive(false);
        setCallPhase('closed');
        setThreads(transport.getThreadContexts());
        setCompactedNotice(null);
        setContextTab('main');
        setScenario('multi-context');
      }
    });
  }, [controller, openChat, postSync, selectAgent, transport]);

  // Incoming call active timer
  useEffect(() => {
    if (scenario !== 'incoming-call' || callPhase !== 'active') return undefined;
    const t = window.setInterval(() => setCallSec((s) => s + 1), 1000);
    return () => window.clearInterval(t);
  }, [callPhase, scenario]);

  // Dual-brain background progress ticker
  useEffect(() => {
    if (scenario !== 'dual-brain') return undefined;
    const secTimer = window.setInterval(() => setDualElapsed((s) => s + 1), 1000);
    const stepTimer = window.setInterval(() => {
      setDualStepIdx((prev) => {
        const next = (prev + 1) % DEMO_DUAL_BRAIN_030.steps.length;
        transport.setDualBrainStep(next);
        return next;
      });
    }, 2800);
    return () => {
      window.clearInterval(secTimer);
      window.clearInterval(stepTimer);
    };
  }, [scenario, transport]);

  // Teach recorder live counters ticker
  useEffect(() => {
    if (scenario !== 'teach-demo' || teachPhase !== 'recording') return undefined;
    const t = window.setInterval(() => {
      setTeachElapsed((s) => s + 1);
      setTeachFrames((f) => f + 1);
      if (teachMicOn) {
        setTeachNotes((n) => (Math.random() > 0.55 ? n + 1 : n));
      }
    }, 1600);
    return () => window.clearInterval(t);
  }, [scenario, teachMicOn, teachPhase]);

  const handleAnswerCall = () => {
    setCallPhase('active');
    setCallSec(0);
    void api.transport.rpc('respondIncomingCall', {
      callId: DEMO_INCOMING_CALL_030.callId,
      decision: 'accept',
    }).catch(() => undefined);
    postSync({ type: 'call-state', senderId: senderIdRef.current, phase: 'active' });
  };

  const handleDeclineCall = () => {
    setCallPhase('closed');
    setScenario('none');
    void api.transport.rpc('respondIncomingCall', {
      callId: DEMO_INCOMING_CALL_030.callId,
      decision: 'decline',
    }).catch(() => undefined);
    postSync({ type: 'call-state', senderId: senderIdRef.current, phase: 'closed' });
  };

  const handleDualChip = (promptText: string) => {
    selectAgent('nova');
    void openChat('nova');
    setDualLastRoutingMs(DEMO_DUAL_BRAIN_030.routingMs);
    void api.transport.rpc('sendPrompt', { id: 'nova', prompt: promptText }).catch(() => undefined);
  };

  const handleCompactThread = (threadId: 'main' | 'worker') => {
    const updated = transport.compactThreadContext(threadId);
    setThreads((prev) => ({ ...prev, [threadId]: updated }));
    setCompactedNotice(threadId);
    window.setTimeout(() => {
      setCompactedNotice((cur) => (cur === threadId ? null : cur));
    }, 2400);
  };

  const getRelPoint = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = teachPadRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height))),
    };
  };

  const dualStep = DEMO_DUAL_BRAIN_030.steps[dualStepIdx] ?? DEMO_DUAL_BRAIN_030.steps[0]!;
  const activeThread = threads[contextTab];
  const usageTotalPct = useMemo(
    () => DEMO_USAGE_030.roles.reduce((sum, r) => sum + r.pct, 0),
    [],
  );

  if (scenario === 'none') return null;

  return (
    <>
      {/* 1. Bot 主动来电 / Incoming Call Overlay (Desktop + Synced Mobile) */}
      {scenario === 'incoming-call' && callPhase !== 'closed' && (
        <div
          data-testid="demo-incoming-call-overlay"
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-[95] flex items-center justify-center p-3 sm:p-6 bg-black/58 backdrop-blur-xl animate-in fade-in duration-200"
        >
          <div className="relative w-full max-w-[376px] min-h-[500px] sm:min-h-[560px] rounded-[34px] overflow-hidden flex flex-col justify-between px-6 py-8 sm:px-7 sm:py-9 bg-gradient-to-b from-[#1A1519]/96 via-[#101016]/97 to-[#090A0F]/99 text-white border border-white/14 shadow-[0_32px_90px_rgba(0,0,0,0.65)]">
            {/* Coral ambient aura */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-24 left-1/2 -translate-x-1/2 w-[360px] h-[360px] rounded-full blur-3xl opacity-38"
              style={{ background: 'radial-gradient(circle, #FB7185 0%, #F97316 55%, transparent 75%)' }}
            />

            {/* Top status pill */}
            <div className="relative z-10 flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#FB7185]/18 border border-[#FB7185]/40 text-[11.5px] font-semibold text-rose-200">
                <PhoneIncoming className="w-3.5 h-3.5 text-[#FB7185]" />
                <span>
                  {callPhase === 'ringing'
                    ? isEn
                      ? 'Urgent Voice Call'
                      : '紧急语音来电'
                    : isEn
                      ? `Live · ${formatClock(callSec)}`
                      : `通话中 · ${formatClock(callSec)}`}
                </span>
              </span>
              <span className="text-[10.5px] font-mono px-2 py-0.5 rounded-full bg-white/10 text-white/70">
                {viewMode === 'mobile' ? (isEn ? 'Synced Mobile' : '移动端同步') : 'RokBot 0.3'}
              </span>
            </div>

            {callPhase === 'ringing' ? (
              <>
                <div className="relative z-10 flex flex-col items-center text-center my-6">
                  <div className="relative flex items-center justify-center w-[184px] h-[184px] mb-5">
                    <span
                      className="absolute inset-0 rounded-full border-2 border-[#FB7185]/45 animate-ping"
                      style={{ animationDuration: '2.2s' }}
                    />
                    <span
                      className="absolute inset-5 rounded-full border-2 border-[#F97316]/50 animate-ping"
                      style={{ animationDuration: '2.2s', animationDelay: '0.65s' }}
                    />
                    <div className="relative rounded-full p-2.5 bg-white/8 border border-rose-200/30 shadow-2xl">
                      <CoralOrb color={DEMO_INCOMING_CALL_030.avatarColor} size={96} pulse />
                    </div>
                  </div>
                  <h2 className="text-[26px] font-bold tracking-tight text-white">
                    {isEn ? DEMO_INCOMING_CALL_030.agentNameEn : DEMO_INCOMING_CALL_030.agentNameZh}
                  </h2>
                  <p className="text-[13px] text-white/60 mt-1">
                    {isEn ? DEMO_INCOMING_CALL_030.agentTitleEn : DEMO_INCOMING_CALL_030.agentTitleZh}
                  </p>
                  <div className="mt-5 w-full max-w-[300px] px-4 py-3 rounded-[18px] bg-white/9 border border-rose-200/20 backdrop-blur-md text-[13.5px] leading-relaxed text-white/95 font-medium">
                    {isEn ? DEMO_INCOMING_CALL_030.reasonEn : DEMO_INCOMING_CALL_030.reasonZh}
                  </div>
                  <p className="mt-4 text-[12px] text-rose-200/75 animate-pulse">
                    {isEn ? 'Ringing…' : '正在响铃…'}
                  </p>
                </div>

                <div className="relative z-10 flex items-center justify-around px-3">
                  <button
                    type="button"
                    data-testid="demo-incoming-decline-btn"
                    onClick={handleDeclineCall}
                    className="flex flex-col items-center gap-2 cursor-pointer group"
                  >
                    <span className="w-[68px] h-[68px] rounded-full bg-[#EF4444] hover:bg-[#DC2626] active:scale-95 text-white flex items-center justify-center shadow-[0_12px_30px_rgba(239,68,68,0.45)] transition">
                      <PhoneOff className="w-6 h-6" />
                    </span>
                    <span className="text-[12.5px] font-medium text-white/85">
                      {isEn ? 'Decline' : '挂断'}
                    </span>
                  </button>

                  <button
                    type="button"
                    data-testid="demo-incoming-answer-btn"
                    onClick={handleAnswerCall}
                    className="flex flex-col items-center gap-2 cursor-pointer group"
                  >
                    <span className="w-[68px] h-[68px] rounded-full bg-[#22C55E] hover:bg-[#16A34A] active:scale-95 text-white flex items-center justify-center shadow-[0_12px_30px_rgba(34,197,94,0.45)] transition animate-pulse">
                      <Phone className="w-6 h-6" />
                    </span>
                    <span className="text-[12.5px] font-medium text-white/85">
                      {isEn ? 'Answer' : '接听'}
                    </span>
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="relative z-10 flex-1 flex flex-col justify-center gap-3.5 my-5">
                  <div className="flex items-center gap-3">
                    <CoralOrb color={DEMO_INCOMING_CALL_030.avatarColor} size={46} pulse={!callMuted} />
                    <div className="min-w-0">
                      <div className="text-[17px] font-bold leading-tight">
                        {isEn ? DEMO_INCOMING_CALL_030.agentNameEn : DEMO_INCOMING_CALL_030.agentNameZh}
                      </div>
                      <div className="flex items-center gap-1.5 mt-1">
                        {[0, 1, 2, 3, 4, 5].map((bar) => (
                          <span
                            key={bar}
                            className={`w-[3px] rounded-full bg-emerald-400 ${callMuted ? 'h-1 opacity-40' : 'animate-pulse'}`}
                            style={{ height: callMuted ? 4 : 6 + ((bar * 5 + callSec * 3) % 12) }}
                          />
                        ))}
                        <span className="text-[11px] text-emerald-300 font-medium ml-1">
                          {isEn ? 'Barge-in active' : '随时打断对话'}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Live barge-in transcript */}
                  <div className="space-y-2 rounded-[20px] bg-white/7 border border-white/12 p-3.5">
                    <div className="rounded-[14px] bg-white/8 px-3 py-2 text-[12.5px] leading-relaxed text-white/80">
                      <span className="text-[10.5px] uppercase tracking-wide text-rose-300 font-semibold block mb-0.5">
                        {isEn ? DEMO_INCOMING_CALL_030.agentNameEn : DEMO_INCOMING_CALL_030.agentNameZh}
                      </span>
                      {isEn ? DEMO_INCOMING_CALL_030.botOpeningEn : DEMO_INCOMING_CALL_030.botOpeningZh}
                    </div>
                    <div
                      data-testid="demo-bargein-turn"
                      className="rounded-[14px] bg-emerald-500/18 border border-emerald-400/35 px-3 py-2.5 text-[13px] leading-relaxed text-white ml-4"
                    >
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <span className="text-[10.5px] font-semibold text-emerald-300">
                          {isEn ? 'You interrupted' : '你已开口打断'}
                        </span>
                        <span
                          data-testid="demo-zero-dropped-pill"
                          className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-400/20 text-emerald-200 border border-emerald-300/35 whitespace-nowrap"
                        >
                          {isEn
                            ? DEMO_INCOMING_CALL_030.zeroDroppedPillEn
                            : DEMO_INCOMING_CALL_030.zeroDroppedPillZh}
                        </span>
                      </div>
                      <span className="font-medium">
                        {isEn
                          ? DEMO_INCOMING_CALL_030.userBargeInEn
                          : DEMO_INCOMING_CALL_030.userBargeInZh}
                      </span>
                    </div>
                  </div>

                  {/* Isolated background voice worker handoff */}
                  <div
                    data-testid="demo-voice-worker-card"
                    className="rounded-[16px] bg-sky-500/12 border border-sky-400/30 px-3.5 py-2.5 flex items-start gap-2.5"
                  >
                    <Cpu className="w-4 h-4 text-sky-300 mt-0.5 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-[12px] font-semibold text-sky-100">
                        {isEn
                          ? DEMO_INCOMING_CALL_030.workerTitleEn
                          : DEMO_INCOMING_CALL_030.workerTitleZh}
                      </div>
                      <div className="text-[11.5px] text-sky-200/80 leading-snug mt-0.5">
                        {isEn
                          ? DEMO_INCOMING_CALL_030.workerSummaryEn
                          : DEMO_INCOMING_CALL_030.workerSummaryZh}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="relative z-10 flex items-center justify-center gap-6">
                  <button
                    type="button"
                    onClick={() => setCallMuted((m) => !m)}
                    className={`w-12 h-12 rounded-full flex items-center justify-center cursor-pointer transition ${
                      callMuted
                        ? 'bg-amber-500/25 text-amber-200 border border-amber-400/40'
                        : 'bg-white/12 text-white hover:bg-white/20 border border-white/15'
                    }`}
                    aria-label={isEn ? 'Toggle mute' : '静音'}
                  >
                    {callMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
                  </button>
                  <button
                    type="button"
                    data-testid="demo-incoming-hangup-btn"
                    onClick={handleDeclineCall}
                    className="w-14 h-14 rounded-full bg-[#EF4444] hover:bg-[#DC2626] text-white flex items-center justify-center shadow-[0_10px_28px_rgba(239,68,68,0.45)] cursor-pointer transition"
                    aria-label={isEn ? 'Hang up' : '挂断'}
                  >
                    <PhoneOff className="w-6 h-6" />
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* 2. 双脑不堵塞 / Dual-Brain Chat (Clean TaskCapsule + Quick Suggestion Chips) */}
      {scenario === 'dual-brain' && (
        <>
          {/* Compact clean BotActivityRow / TaskCapsule — NO stop button, NO noisy subagent badges */}
          <div
            data-testid="demo-dual-brain-capsule"
            className="fixed top-14 left-1/2 -translate-x-1/2 z-[66] w-[min(92%,460px)] pointer-events-none"
          >
            <div className="pointer-events-auto rounded-[16px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)]/96 backdrop-blur-xl shadow-xl overflow-hidden text-[var(--rok-text-primary)]">
              <div className="px-3 py-2 flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setDualPopoverOpen((v) => !v)}
                  className="flex-1 min-w-0 flex items-center gap-2.5 text-left cursor-pointer"
                >
                  <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[12.5px] font-semibold truncate">
                        {isEn ? DEMO_DUAL_BRAIN_030.projectEn : DEMO_DUAL_BRAIN_030.projectZh}
                      </span>
                      <span className="text-[10.5px] font-mono text-[var(--rok-text-muted)] shrink-0">
                        {dualStep.progress}% · {formatClock(dualElapsed)}
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--rok-text-secondary)] truncate">
                      {isEn ? dualStep.labelEn : dualStep.labelZh}
                    </div>
                  </div>
                  {dualPopoverOpen ? (
                    <ChevronUp className="w-4 h-4 text-[var(--rok-text-muted)] shrink-0" />
                  ) : (
                    <ChevronDown className="w-4 h-4 text-[var(--rok-text-muted)] shrink-0" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    transport.setDualBrainActive(false);
                    setScenario('none');
                    postSync({ type: 'dual-brain', senderId: senderIdRef.current, open: false });
                  }}
                  className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer shrink-0"
                  aria-label={isEn ? 'Close' : '关闭'}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {dualPopoverOpen && (
                <div className="px-3 pb-2.5 pt-1 border-t border-[var(--rok-border-subtle)] space-y-1.5">
                  <div className="h-1.5 w-full rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-[#2563EB] to-[#10B981] transition-all duration-700"
                      style={{ width: `${dualStep.progress}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[10.5px] text-[var(--rok-text-muted)]">
                    <span>
                      {isEn
                        ? 'Background build running smoothly · Chat stays open'
                        : '后台构建持续推进中 · 前台随时可继续聊天'}
                    </span>
                    {dualLastRoutingMs !== null && (
                      <span
                        data-testid="demo-routing-ms-badge"
                        className="px-1.5 py-0.5 rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 font-semibold font-mono"
                      >
                        {isEn ? DEMO_DUAL_BRAIN_030.routingBadgeEn : DEMO_DUAL_BRAIN_030.routingBadgeZh}
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Quick suggestion chips above composer */}
          <div
            data-testid="demo-dual-brain-chips"
            className="fixed bottom-[76px] left-1/2 -translate-x-1/2 z-[65] flex flex-wrap items-center justify-center gap-2 px-3 max-w-[94%]"
          >
            <button
              type="button"
              data-testid="demo-dual-chip-progress"
              onClick={() =>
                handleDualChip(
                  isEn ? DEMO_DUAL_BRAIN_030.progressChipEn : DEMO_DUAL_BRAIN_030.progressChipZh,
                )
              }
              className="h-8 px-3.5 rounded-full bg-[var(--rok-bg-card)]/96 border border-[#2563EB]/40 shadow-lg hover:border-[#2563EB] hover:bg-[#2563EB]/8 text-[12px] font-semibold text-[var(--rok-text-primary)] inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <Zap className="w-3.5 h-3.5 text-[#2563EB]" />
              <span>
                {isEn ? DEMO_DUAL_BRAIN_030.progressChipEn : DEMO_DUAL_BRAIN_030.progressChipZh}
              </span>
              <span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400 ml-0.5">
                {isEn ? '191ms' : '191ms'}
              </span>
            </button>
            <button
              type="button"
              data-testid="demo-dual-chip-casual"
              onClick={() =>
                handleDualChip(
                  isEn ? DEMO_DUAL_BRAIN_030.casualChipEn : DEMO_DUAL_BRAIN_030.casualChipZh,
                )
              }
              className="h-8 px-3.5 rounded-full bg-[var(--rok-bg-card)]/96 border border-[var(--rok-border)] shadow-lg hover:border-[#F97316]/60 text-[12px] font-medium text-[var(--rok-text-primary)] inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <Sparkles className="w-3.5 h-3.5 text-[#F97316]" />
              <span>
                {isEn ? DEMO_DUAL_BRAIN_030.casualChipEn : DEMO_DUAL_BRAIN_030.casualChipZh}
              </span>
            </button>
          </div>
        </>
      )}

      {/* 3. 边讲边画教学 / Teach by Demonstration Overlay */}
      {scenario === 'teach-demo' && (
        <div
          data-testid="demo-teach-overlay"
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-[92] bg-slate-950/60 backdrop-blur-md flex items-center justify-center p-3 sm:p-6"
        >
          <div className="w-full max-w-[760px] rounded-[24px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-2xl overflow-hidden text-[var(--rok-text-primary)] flex flex-col">
            {/* Header matching TeachRecorderPanel */}
            <div className="px-4 py-3 border-b border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/70 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-rose-500/12 border border-rose-500/30 text-[11.5px] font-semibold text-rose-500">
                  <span
                    className={`w-2 h-2 rounded-full bg-rose-500 ${teachPhase === 'recording' ? 'animate-pulse' : ''}`}
                  />
                  <span>
                    {teachPhase === 'recording'
                      ? isEn
                        ? 'Teach Recording'
                        : '边讲边画录制中'
                      : isEn
                        ? 'Skill Saved'
                        : '技能已保存'}
                  </span>
                </span>
                <span
                  data-testid="demo-teach-counters"
                  className="text-[11.5px] font-mono text-[var(--rok-text-secondary)] tabular-nums"
                >
                  {isEn
                    ? `${teachFrames} frames · ${teachAnnotations} annotations · ${teachNotes} notes`
                    : `${teachFrames} 帧 · ${teachAnnotations} 标注 · ${teachNotes} 口述`}
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                {teachPhase === 'recording' && (
                  <>
                    <button
                      type="button"
                      data-testid="teach-mic-toggle-btn"
                      onClick={() => setTeachMicOn((v) => !v)}
                      className={`h-8 px-2.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition border ${
                        teachMicOn
                          ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-600 dark:text-emerald-400'
                          : 'bg-[var(--rok-bg-card)] border-[var(--rok-border)] text-[var(--rok-text-muted)]'
                      }`}
                    >
                      {teachMicOn ? <Mic className="w-3.5 h-3.5" /> : <MicOff className="w-3.5 h-3.5" />}
                      <span>{teachMicOn ? (isEn ? 'Mic On' : '口述中') : isEn ? 'Muted' : '已静音'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setTeachStrokes((prev) => prev.slice(0, -1))}
                      disabled={teachStrokes.length === 0}
                      className="w-8 h-8 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] flex items-center justify-center text-[var(--rok-text-secondary)] disabled:opacity-40 cursor-pointer"
                      title={isEn ? 'Undo stroke' : '撤销笔迹'}
                    >
                      <Undo2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setTeachStrokes([])}
                      disabled={teachStrokes.length === 0}
                      className="w-8 h-8 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] flex items-center justify-center text-[var(--rok-text-secondary)] disabled:opacity-40 cursor-pointer"
                      title={isEn ? 'Clear extra strokes' : '清空手绘笔迹'}
                    >
                      <Eraser className="w-3.5 h-3.5" />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setScenario('none')}
                  className="w-8 h-8 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-muted)] cursor-pointer"
                  aria-label={isEn ? 'Close' : '关闭'}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {teachPhase === 'recording' ? (
              <div className="p-4 space-y-3">
                {/* Interactive coral annotation stage over synthetic Nova Store v3.0 dashboard */}
                <div
                  ref={teachPadRef}
                  data-testid="demo-teach-canvas"
                  className="relative rounded-[18px] border border-[var(--rok-border)] bg-gradient-to-br from-slate-50 to-slate-100 dark:from-[#161a23] dark:to-[#11151d] p-4 sm:p-5 select-none touch-none overflow-hidden cursor-crosshair"
                  onPointerDown={(e) => {
                    if ((e.target as HTMLElement).closest('button')) return;
                    const pt = getRelPoint(e);
                    setActiveStroke({ points: [pt] });
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                  }}
                  onPointerMove={(e) => {
                    if (!activeStroke) return;
                    const pt = getRelPoint(e);
                    setActiveStroke((prev) =>
                      prev ? { points: [...prev.points, pt] } : null,
                    );
                  }}
                  onPointerUp={() => {
                    if (activeStroke && activeStroke.points.length >= 2) {
                      setTeachStrokes((prev) => [...prev, activeStroke]);
                      setTeachAnnotations((c) => c + 1);
                    }
                    setActiveStroke(null);
                  }}
                >
                  {/* Synthetic dashboard card */}
                  <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                    <div>
                      <div className="text-[15px] font-bold">
                        {isEn ? DEMO_TEACH_030.dashboardTitleEn : DEMO_TEACH_030.dashboardTitleZh}
                      </div>
                      <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                        {isEn ? 'Store Analytics · Drag anywhere to draw coral strokes' : '运营数据总览 · 可在卡片上拖动补充珊瑚红笔迹'}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 relative z-20">
                      <button
                        type="button"
                        onClick={() => setTeachFilterActive((v) => !v)}
                        className={`h-8 px-3 rounded-full text-[12px] font-semibold border cursor-pointer transition ${
                          teachFilterActive
                            ? 'bg-slate-900 text-white border-slate-900 dark:bg-white dark:text-slate-900'
                            : 'bg-white dark:bg-slate-800 border-[var(--rok-border)] text-[var(--rok-text-secondary)]'
                        }`}
                      >
                        {isEn ? DEMO_TEACH_030.filterLabelEn : DEMO_TEACH_030.filterLabelZh}
                      </button>
                      <button
                        type="button"
                        onClick={() => setTeachPhase('saved')}
                        className="h-8 px-3.5 rounded-full bg-[#2563EB] text-white text-[12px] font-semibold shadow-sm cursor-pointer hover:brightness-105"
                      >
                        {isEn ? DEMO_TEACH_030.exportLabelEn : DEMO_TEACH_030.exportLabelZh}
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2.5 mb-4">
                    <div className="rounded-[12px] bg-white/85 dark:bg-white/6 border border-[var(--rok-border-subtle)] p-2.5">
                      <div className="text-[10.5px] text-[var(--rok-text-muted)]">
                        {isEn ? 'GMV (7d)' : '近 7 天 GMV'}
                      </div>
                      <div className="text-[16px] font-bold font-mono mt-0.5">$428K</div>
                    </div>
                    <div className="rounded-[12px] bg-white/85 dark:bg-white/6 border border-[var(--rok-border-subtle)] p-2.5">
                      <div className="text-[10.5px] text-[var(--rok-text-muted)]">
                        {isEn ? 'Conversion' : '付款转化率'}
                      </div>
                      <div className="text-[16px] font-bold font-mono text-emerald-600 dark:text-emerald-400 mt-0.5">
                        6.8%
                      </div>
                    </div>
                    <div className="rounded-[12px] bg-white/85 dark:bg-white/6 border border-[var(--rok-border-subtle)] p-2.5">
                      <div className="text-[10.5px] text-[var(--rok-text-muted)]">
                        {isEn ? 'Orders' : '成交订单'}
                      </div>
                      <div className="text-[16px] font-bold font-mono mt-0.5">12,940</div>
                    </div>
                  </div>

                  <div className="h-[88px] rounded-[12px] bg-white/80 dark:bg-white/5 border border-[var(--rok-border-subtle)] px-4 pb-2 pt-4 flex items-end gap-2">
                    {[42, 58, 49, 71, 64, 88, 76].map((h, idx) => (
                      <div
                        key={idx}
                        className="flex-1 rounded-t-[6px] transition-all"
                        style={{
                          height: `${h}%`,
                          background: idx === 5 ? '#F97316' : '#3B82F6',
                          opacity: idx === 5 ? 0.95 : 0.72,
                        }}
                      />
                    ))}
                  </div>

                  {/* Animated Coral Circle + Arrow + User-Drawn Strokes Overlay */}
                  <svg
                    viewBox="0 0 1000 420"
                    preserveAspectRatio="none"
                    className="pointer-events-none absolute inset-0 w-full h-full z-10"
                  >
                    {/* Coral highlight circle around "Last 7 days" */}
                    <ellipse
                      cx="710"
                      cy="48"
                      rx="70"
                      ry="28"
                      fill="none"
                      stroke="#FB7185"
                      strokeWidth="5"
                      strokeLinecap="round"
                      strokeDasharray="10 6"
                    />
                    {/* Coral curved arrow pointing to "Export report" */}
                    <path
                      d="M 780 62 Q 825 112 872 78"
                      fill="none"
                      stroke="#F97316"
                      strokeWidth="5"
                      strokeLinecap="round"
                    />
                    <path
                      d="M 858 76 L 876 76 L 870 93"
                      fill="none"
                      stroke="#F97316"
                      strokeWidth="5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    {/* Extra user strokes */}
                    {[...teachStrokes, ...(activeStroke ? [activeStroke] : [])].map((st, idx) => (
                      <polyline
                        key={idx}
                        fill="none"
                        stroke="#FB7185"
                        strokeWidth="6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        points={st.points.map((p) => `${p.x * 1000},${p.y * 420}`).join(' ')}
                      />
                    ))}
                  </svg>
                </div>

                {/* Live Narration Waveform Bubble */}
                <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-[16px] bg-emerald-500/8 border border-emerald-500/25">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="flex items-center gap-[3px] h-5 shrink-0" aria-hidden="true">
                      {[0, 1, 2, 3, 4].map((i) => (
                        <span
                          key={i}
                          className={`w-[3px] rounded-full bg-emerald-500 ${teachMicOn ? 'animate-pulse' : 'opacity-35'}`}
                          style={{ height: teachMicOn ? 6 + ((i * 5 + teachElapsed * 2) % 13) : 5 }}
                        />
                      ))}
                    </div>
                    <span className="text-[12.5px] font-medium text-[var(--rok-text-primary)] truncate">
                      {isEn ? DEMO_TEACH_030.narrationEn : DEMO_TEACH_030.narrationZh}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] font-mono text-[var(--rok-text-muted)]">
                      {formatClock(teachElapsed)}
                    </span>
                    <span className="inline-flex items-center gap-1 text-[11px] text-rose-500 font-medium">
                      <PenTool className="w-3 h-3" />
                      <span>{isEn ? 'Draw coral' : '可手绘标注'}</span>
                    </span>
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setScenario('none')}
                    className="h-9 px-4 rounded-full border border-[var(--rok-border)] text-[12.5px] font-medium text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
                  >
                    {isEn ? 'Cancel' : '取消'}
                  </button>
                  <button
                    type="button"
                    data-testid="demo-teach-finish-btn"
                    onClick={() => setTeachPhase('saved')}
                    className="h-9 px-4 rounded-full bg-[#2563EB] hover:brightness-105 text-white text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer shadow-sm"
                  >
                    <Check className="w-4 h-4" />
                    <span>{isEn ? 'Finish & Summarize' : '完成并总结'}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div data-testid="demo-teach-saved-skill" className="p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="w-9 h-9 rounded-[12px] bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
                      <CheckCircle2 className="w-5 h-5" />
                    </span>
                    <div>
                      <div className="text-[15px] font-bold">
                        {isEn ? DEMO_TEACH_030.skillTitleEn : DEMO_TEACH_030.skillTitleZh}
                      </div>
                      <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                        {isEn
                          ? `Saved 3-step Skill from ${teachFrames} frames & ${teachAnnotations} annotations`
                          : `已基于 ${teachFrames} 帧与 ${teachAnnotations} 处标注提炼 3 步可复用技能`}
                      </div>
                    </div>
                  </div>
                  {/* Watch-Along Screen Memory recall chip */}
                  <span
                    data-testid="demo-screen-memory-chip"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-500/12 border border-amber-500/35 text-[11.5px] font-semibold text-amber-700 dark:text-amber-300"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>
                      {isEn ? DEMO_TEACH_030.memoryRecallEn : DEMO_TEACH_030.memoryRecallZh}
                    </span>
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {DEMO_TEACH_030.steps.map((st) => (
                    <div
                      key={st.step}
                      className="rounded-[16px] border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)]/60 p-3.5 space-y-1"
                    >
                      <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-[#2563EB]/12 text-[#2563EB] text-[11.5px] font-bold font-mono">
                        {st.step}
                      </span>
                      <div className="text-[13px] font-semibold pt-1">
                        {isEn ? st.titleEn : st.titleZh}
                      </div>
                      <div className="text-[11.5px] text-[var(--rok-text-secondary)] leading-relaxed">
                        {isEn ? st.detailEn : st.detailZh}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="flex items-center justify-between pt-1">
                  <button
                    type="button"
                    onClick={() => setTeachPhase('recording')}
                    className="h-9 px-3.5 rounded-full border border-[var(--rok-border)] text-[12px] font-medium text-[var(--rok-text-secondary)] inline-flex items-center gap-1.5 cursor-pointer hover:bg-[var(--rok-bg-surface-2)]"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>{isEn ? 'Record Again' : '重新演示'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setScenario('none')}
                    className="h-9 px-4 rounded-full bg-[#2563EB] text-white text-[12.5px] font-semibold cursor-pointer hover:brightness-105"
                  >
                    {isEn ? 'Done' : '完成'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 4. 多线程上下文与缓存分析 / Multi-Thread Context & Cache Analytics */}
      {scenario === 'multi-context' && (
        <div
          data-testid="demo-multi-context-panel"
          className="fixed top-3 right-3 bottom-3 z-[85] w-[min(calc(100vw-24px),396px)] rounded-[22px] bg-[var(--rok-bg-card)]/98 backdrop-blur-xl border border-[var(--rok-border)] shadow-2xl flex flex-col overflow-hidden text-[var(--rok-text-primary)]"
        >
          <div className="px-4 py-3 border-b border-[var(--rok-border-subtle)] flex items-center justify-between bg-[var(--rok-bg-surface-2)]/60">
            <div className="flex items-center gap-2 min-w-0">
              <Layers className="w-4 h-4 text-[#2563EB] shrink-0" />
              <span className="text-[13.5px] font-bold truncate">
                {isEn ? 'Context & Cache Analytics' : '多线程上下文与缓存分析'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setScenario('none')}
              className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer"
              aria-label={isEn ? 'Close' : '关闭'}
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {/* Multi-thread Context Window Tabs */}
            <div className="space-y-3">
              <div className="inline-flex w-full p-1 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)]">
                {(['main', 'worker'] as const).map((tid) => {
                  const tab = threads[tid];
                  const active = contextTab === tid;
                  return (
                    <button
                      key={tid}
                      type="button"
                      data-testid={`demo-context-tab-${tid}`}
                      onClick={() => setContextTab(tid)}
                      className={`flex-1 py-1.5 px-2.5 rounded-[9px] text-[12px] font-semibold cursor-pointer transition ${
                        active
                          ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-sm'
                          : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                      }`}
                    >
                      {isEn ? tab.labelEn : tab.labelZh}
                    </button>
                  );
                })}
              </div>

              <div className="rounded-[16px] border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)]/45 p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[12.5px] font-semibold">
                      {isEn ? activeThread.labelEn : activeThread.labelZh}
                    </div>
                    <div
                      data-testid="demo-context-used-tokens"
                      className="text-[18px] font-bold font-mono tabular-nums leading-tight mt-0.5"
                    >
                      {activeThread.usedTokens.toLocaleString()}
                      <span className="text-[11.5px] font-normal text-[var(--rok-text-muted)] ml-1">
                        / {activeThread.windowTokens.toLocaleString()} tokens
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="demo-context-compact-btn"
                    onClick={() => handleCompactThread(contextTab)}
                    className="h-8 px-2.5 rounded-full bg-[#2563EB]/12 hover:bg-[#2563EB]/20 text-[#2563EB] text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0 transition"
                  >
                    <Shrink className="w-3.5 h-3.5" />
                    <span>{isEn ? 'Compact' : '压缩线程'}</span>
                  </button>
                </div>

                {/* Progress bar */}
                <div className="h-2.5 w-full rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden flex">
                  <div
                    className="h-full bg-[#2563EB]"
                    style={{ width: `${(activeThread.breakdown.system / activeThread.windowTokens) * 100}%` }}
                  />
                  <div
                    className="h-full bg-[#8B5CF6]"
                    style={{ width: `${(activeThread.breakdown.memory / activeThread.windowTokens) * 100}%` }}
                  />
                  <div
                    className="h-full bg-[#F97316]"
                    style={{ width: `${(activeThread.breakdown.tools / activeThread.windowTokens) * 100}%` }}
                  />
                  <div
                    className="h-full bg-[#10B981] transition-all duration-300"
                    style={{ width: `${(activeThread.breakdown.history / activeThread.windowTokens) * 100}%` }}
                  />
                </div>

                <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                  {[
                    { key: 'system', color: '#2563EB', label: isEn ? 'System' : '系统指令', val: activeThread.breakdown.system },
                    { key: 'memory', color: '#8B5CF6', label: isEn ? 'Memory' : '长期记忆', val: activeThread.breakdown.memory },
                    { key: 'tools', color: '#F97316', label: isEn ? 'Tools' : '工具定义', val: activeThread.breakdown.tools },
                    { key: 'history', color: '#10B981', label: isEn ? 'History' : '对话历史', val: activeThread.breakdown.history },
                  ].map((row) => (
                    <div key={row.key} className="flex items-center justify-between px-2 py-1 rounded-[8px] bg-[var(--rok-bg-card)]/80">
                      <span className="inline-flex items-center gap-1.5 text-[var(--rok-text-secondary)]">
                        <span className="w-2 h-2 rounded-full" style={{ background: row.color }} />
                        <span>{row.label}</span>
                      </span>
                      <span className="font-mono font-semibold">{Math.round(row.val / 1000)}K</span>
                    </div>
                  ))}
                </div>

                <p className="text-[11.5px] text-[var(--rok-text-secondary)] leading-snug">
                  {compactedNotice === contextTab
                    ? isEn
                      ? `Compacted ${activeThread.labelEn} history only — the other thread is untouched.`
                      : `已仅压缩「${activeThread.labelZh}」历史，另一线程上下文保持完整。`
                    : isEn
                      ? activeThread.noteEn
                      : activeThread.noteZh}
                </p>
              </div>
            </div>

            {/* Usage Analytics Card: 99.1% cache hit + 0.3s TTFT + Role Breakdown = 100% */}
            <div className="rounded-[16px] border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)]/45 p-3.5 space-y-3">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--rok-text-secondary)]">
                <BarChart3 className="w-3.5 h-3.5 text-emerald-500" />
                <span>{isEn ? 'Usage Analytics · RokBot 0.3' : '用量与缓存分析 · RokBot 0.3'}</span>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div className="rounded-[12px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] p-3">
                  <div className="text-[10.5px] text-[var(--rok-text-muted)]">
                    {isEn ? 'Cross-Turn Cache Hit' : '跨轮缓存命中率'}
                  </div>
                  <div
                    data-testid="demo-cache-hit-rate"
                    className="text-[22px] font-bold font-mono text-emerald-600 dark:text-emerald-400 mt-0.5 tabular-nums"
                  >
                    {DEMO_USAGE_030.cacheHitRatePct}%
                  </div>
                </div>
                <div className="rounded-[12px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] p-3">
                  <div className="text-[10.5px] text-[var(--rok-text-muted)]">
                    {isEn ? 'Local TTFT' : '本机首字延迟'}
                  </div>
                  <div
                    data-testid="demo-local-ttft"
                    className="text-[22px] font-bold font-mono text-[#2563EB] mt-0.5 tabular-nums"
                  >
                    {DEMO_USAGE_030.ttftSeconds}s
                  </div>
                </div>
              </div>

              {/* Role-separated breakdown summing strictly to 100% */}
              <div className="space-y-2 pt-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="inline-flex items-center gap-1 text-[var(--rok-text-secondary)] font-medium">
                    <Activity className="w-3 h-3" />
                    <span>{isEn ? 'Role-Separated Share' : '按角色拆分占比'}</span>
                  </span>
                  <span
                    data-testid="demo-role-breakdown-total"
                    className="font-mono font-semibold text-[var(--rok-text-primary)]"
                  >
                    {usageTotalPct}%
                  </span>
                </div>
                <div className="h-3 w-full rounded-full overflow-hidden flex bg-[var(--rok-bg-surface-2)]">
                  {DEMO_USAGE_030.roles.map((r) => (
                    <div
                      key={r.key}
                      className="h-full"
                      style={{ width: `${r.pct}%`, background: r.color }}
                      title={`${isEn ? r.labelEn : r.labelZh}: ${r.pct}%`}
                    />
                  ))}
                </div>
                <div className="grid grid-cols-3 gap-1.5 text-[11px]">
                  {DEMO_USAGE_030.roles.map((r) => (
                    <div
                      key={r.key}
                      className="rounded-[9px] bg-[var(--rok-bg-card)] px-2 py-1.5 border border-[var(--rok-border-subtle)] flex flex-col"
                    >
                      <span className="inline-flex items-center gap-1 text-[var(--rok-text-muted)] text-[10.5px]">
                        <span className="w-2 h-2 rounded-full shrink-0" style={{ background: r.color }} />
                        <span className="truncate">{isEn ? r.labelEn : r.labelZh}</span>
                      </span>
                      <span className="font-mono font-bold text-[13px] mt-0.5">{r.pct}%</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
