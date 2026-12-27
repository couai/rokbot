import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Crosshair,
  Eye,
  EyeOff,
  GripVertical,
  MessageSquare,
  Mic,
  MicOff,
  PhoneOff,
  Send,
} from 'lucide-react';
import { bi } from '@/lib/i18n';
import { generateNonce } from '@/stores/chat-store';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport';
import {
  getDesktopBridge,
  type DesktopCallBarResizeResult,
  type DesktopCallBarState,
  type DesktopCallBarTranscriptLine,
} from '@/transport/desktop-bridge';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';

const DRAG_THRESHOLD_PX = 4;
const CALL_BAR_WIDTH = 416;
const CALL_BAR_COMPACT_HEIGHT = 72;
const CALL_BAR_CAPTION_HEIGHT = 108;
const CALL_BAR_EXPANDED_HEIGHT = 428;

function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Draggable floating voice call capsule with an in-place expandable live chat popover.
 * Clicking the chat button expands the conversation popover directly attached to the
 * capsule instead of opening or focusing the main window.
 */
export const CallBarShell: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const [state, setState] = useState<DesktopCallBarState>({ visible: false });
  const [chatOpen, setChatOpen] = useState(false);
  const [verticalAlign, setVerticalAlign] = useState<'top' | 'bottom'>('top');
  const [isDragging, setIsDragging] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [sending, setSending] = useState(false);
  const [localLines, setLocalLines] = useState<DesktopCallBarTranscriptLine[]>([]);

  const isDraggingRef = useRef(false);
  const didDragRef = useRef(false);
  const dragOriginRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const rafRef = useRef<number | null>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const chatInputRef = useRef<HTMLInputElement>(null);
  const transcriptListRef = useRef<HTMLDivElement>(null);
  const lastShowSeqRef = useRef<number | undefined>(undefined);

  const resetExpandedUi = useCallback(() => {
    setChatOpen(false);
    setVerticalAlign('top');
    setDraftText('');
    setLocalLines([]);
    setIsDragging(false);
    isDraggingRef.current = false;
    didDragRef.current = false;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (shellRef.current) {
      shellRef.current.scrollTop = 0;
    }
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.add('rok-transparent-shell');
    }
    const bridge = getDesktopBridge();
    if (!bridge?.callBar) return;
    let cancelled = false;
    const applyState = (next: DesktopCallBarState) => {
      if (cancelled) return;
      const showSeqChanged =
        typeof next.showSeq === 'number' &&
        lastShowSeqRef.current !== undefined &&
        next.showSeq !== lastShowSeqRef.current;
      if (!next.visible || showSeqChanged) {
        resetExpandedUi();
      }
      if (typeof next.showSeq === 'number') {
        lastShowSeqRef.current = next.showSeq;
      }
      setState(next);
    };
    void Promise.resolve(bridge.callBar.setInteractive(false)).catch(() => undefined);
    void bridge.callBar.getState().then(applyState).catch(() => undefined);
    const unsubState = bridge.callBar.onStateChanged(applyState);
    const unsubAction = bridge.callBar.onAction((action) => {
      if (action === 'focus-chat') {
        setChatOpen(true);
      }
    });
    return () => {
      cancelled = true;
      unsubState();
      unsubAction();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [resetExpandedUi]);

  const isVisible = Boolean(state.visible);
  const hasCaption = Boolean(state.caption && !chatOpen);

  useEffect(() => {
    if (!isVisible) {
      resetExpandedUi();
    }
  }, [isVisible, resetExpandedUi]);

  useEffect(() => {
    if (!isVisible) return;
    if (shellRef.current) {
      shellRef.current.scrollTop = 0;
    }
    const bridge = getDesktopBridge();
    if (!bridge?.callBar?.resize) return;
    let cancelled = false;
    const targetHeight = chatOpen
      ? CALL_BAR_EXPANDED_HEIGHT
      : hasCaption
        ? CALL_BAR_CAPTION_HEIGHT
        : CALL_BAR_COMPACT_HEIGHT;

    if (chatOpen || isDragging) {
      void Promise.resolve(bridge.callBar.setInteractive(true)).catch(() => undefined);
    } else {
      void Promise.resolve(bridge.callBar.setInteractive(false)).catch(() => undefined);
    }

    void Promise.resolve(
      bridge.callBar.resize(CALL_BAR_WIDTH, targetHeight, { focusable: chatOpen }),
    )
      .then((res) => {
        if (cancelled) return;
        const r = res as DesktopCallBarResizeResult | void;
        if (r && (r.verticalAlign === 'top' || r.verticalAlign === 'bottom')) {
          setVerticalAlign(r.verticalAlign);
        }
        if (chatOpen) {
          requestAnimationFrame(() => {
            if (!cancelled) chatInputRef.current?.focus();
          });
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [isVisible, chatOpen, hasCaption, isDragging, state.showSeq]);

  useEffect(() => {
    if (!chatOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setChatOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [chatOpen]);

  const mergedLines = useMemo<DesktopCallBarTranscriptLine[]>(() => {
    if (state.transcript && state.transcript.length > 0) {
      return state.transcript;
    }
    if (localLines.length > 0) {
      return localLines;
    }
    if (state.caption && !state.streamingText) {
      return [
        {
          id: 'caption-fallback',
          role: 'assistant',
          text: state.caption,
        },
      ];
    }
    return [];
  }, [state.transcript, state.caption, state.streamingText, localLines]);

  useEffect(() => {
    if (!chatOpen) return;
    const listEl = transcriptListRef.current;
    if (listEl) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  }, [chatOpen, mergedLines, state.streamingText]);

  if (!isVisible) {
    return null;
  }

  const sendAction = (action: 'hangup' | 'toggle-mute' | 'toggle-vision') => {
    void getDesktopBridge()?.callBar?.sendAction(action);
  };

  const handlePillPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, a, [data-no-drag="true"]')) {
      return;
    }
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore in synthetic environments
    }
    isDraggingRef.current = true;
    didDragRef.current = false;
    dragOriginRef.current = { x: e.screenX, y: e.screenY };
    void getDesktopBridge()?.callBar?.dragStart?.();
  };

  const handlePillPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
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
        void getDesktopBridge()?.callBar?.dragMove?.();
      });
    }
  };

  const finishPillDrag = (e: React.PointerEvent<HTMLDivElement>) => {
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
    void getDesktopBridge()?.callBar?.dragEnd?.();
  };

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draftText.trim();
    if (!text || sending) return;
    setSending(true);
    setDraftText('');
    try {
      const bridge = getDesktopBridge();
      let delivered = false;
      if (bridge?.callBar?.sendText) {
        delivered = Boolean(await bridge.callBar.sendText(text));
      }
      if (!delivered && state.agentId) {
        await api.sendPrompt({
          agentId: state.agentId,
          prompt: text,
          clientNonce: generateNonce(),
        });
        setLocalLines((prev) => [
          ...prev.slice(-29),
          { id: `local-${Date.now()}`, role: 'user', text, timestampMs: Date.now() },
        ]);
      } else if (!state.transcript || state.transcript.length === 0) {
        setLocalLines((prev) => [
          ...prev.slice(-29),
          { id: `local-${Date.now()}`, role: 'user', text, timestampMs: Date.now() },
        ]);
      }
    } catch {
      setDraftText(text);
    } finally {
      setSending(false);
    }
  };

  const statusText =
    state.phase === 'connecting'
      ? bi('正在连接…', 'Connecting…', lang)
      : state.activity === 'caller-speaking'
        ? bi('正在聆听…', 'Listening…', lang)
        : state.activity === 'agent-thinking'
          ? bi('思考中…', 'Thinking…', lang)
          : state.activity === 'agent-speaking'
            ? bi('正在回复…', 'Speaking…', lang)
            : bi('通话中', 'Live', lang);

  const stackDirectionClass = verticalAlign === 'bottom' ? 'flex-col-reverse justify-start' : 'flex-col justify-start';

  return (
    <div
      ref={shellRef}
      data-testid="call-bar-shell"
      className={`h-screen w-screen bg-transparent pointer-events-none flex ${stackDirectionClass} items-center gap-2 py-2 px-3 select-none overflow-clip ${
        isDragging ? 'cursor-grabbing' : ''
      }`}
    >
      <div
        data-testid="call-bar-pill"
        onPointerEnter={() => {
          void Promise.resolve(getDesktopBridge()?.callBar?.setInteractive(true)).catch(() => undefined);
        }}
        onPointerLeave={() => {
          if (!chatOpen && !isDraggingRef.current) {
            void Promise.resolve(getDesktopBridge()?.callBar?.setInteractive(false)).catch(() => undefined);
          }
        }}
        onPointerDown={handlePillPointerDown}
        onPointerMove={handlePillPointerMove}
        onPointerUp={finishPillDrag}
        onPointerCancel={finishPillDrag}
        className={`pointer-events-auto flex items-center gap-2 pl-2 pr-2.5 py-1.5 rounded-full bg-[#FFFFFF] dark:bg-[#1E1E22] border border-black/[0.12] dark:border-white/[0.15] shadow-[0_2px_6px_rgba(0,0,0,0.08)] shrink-0 ${
          isDragging ? 'cursor-grabbing' : 'cursor-grab'
        }`}
      >
        <GripVertical className="w-3.5 h-3.5 text-[var(--rok-text-muted)]/60 shrink-0 pointer-events-none" />
        <RokBotLivingAvatar
          id={state.agentId ?? 'rokbot-call'}
          name={state.agentName ?? 'RokBot'}
          avatarColor={state.avatarColor}
          avatarShape={state.avatarShape}
          avatarStyle={state.avatarStyle}
          avatarUrl={state.avatarUrl}
          size={28}
          livingState={state.activity === 'agent-speaking' ? 'working' : 'idle'}
          idleAnimated={true}
        />
        <div className="min-w-0 max-w-[126px]">
          <div className="text-[12px] font-semibold text-[var(--rok-text-primary)] truncate">
            {state.agentName || 'RokBot'}
          </div>
          <div className="text-[10px] text-emerald-500 truncate flex items-center gap-1">
            <span>{statusText}</span>
            {typeof state.elapsedSec === 'number' && state.elapsedSec > 0 && (
              <span className="font-mono tabular-nums text-[var(--rok-text-muted)]">
                · {formatElapsed(state.elapsedSec)}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 ml-1" data-no-drag="true">
          <button
            type="button"
            data-testid="call-bar-mute-btn"
            data-no-drag="true"
            title={state.muted ? bi('取消静音', 'Unmute', lang) : bi('静音', 'Mute', lang)}
            onClick={() => sendAction('toggle-mute')}
            className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
              state.muted
                ? 'bg-amber-500/20 text-amber-500'
                : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-3)]'
            }`}
          >
            {state.muted ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            data-testid="call-bar-vision-btn"
            data-no-drag="true"
            title={
              state.screenVisionEnabled
                ? bi('关闭实时看屏幕', 'Disable screen vision', lang)
                : bi('开启实时看屏幕', 'Enable screen vision', lang)
            }
            onClick={() => sendAction('toggle-vision')}
            className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
              state.screenVisionEnabled
                ? 'bg-[var(--rok-accent)]/20 text-[var(--rok-accent)]'
                : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-3)]'
            }`}
          >
            {state.screenVisionEnabled ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          </button>
          {getDesktopBridge()?.screenPick && (
            <button
              type="button"
              data-testid="call-bar-pick-btn"
              data-no-drag="true"
              title={bi('指点屏幕给 Bot 看', 'Point at screen for Bot', lang)}
              onClick={() => {
                void getDesktopBridge()?.screenPick?.start({
                  voiceActive: true,
                  bot: state.agentId
                    ? {
                        agentId: state.agentId,
                        name: state.agentName || 'RokBot',
                        color: state.avatarColor,
                        avatarUrl: state.avatarUrl,
                      }
                    : null,
                });
              }}
              className="w-7 h-7 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-3)] hover:text-[var(--rok-text-primary)] flex items-center justify-center transition-colors cursor-pointer"
            >
              <Crosshair className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            data-testid="call-bar-chat-btn"
            data-no-drag="true"
            aria-pressed={chatOpen}
            title={
              chatOpen
                ? bi('收起对话弹窗', 'Collapse chat', lang)
                : bi('展开实时对话', 'Expand live chat', lang)
            }
            onClick={() => setChatOpen((v) => !v)}
            className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
              chatOpen
                ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-3)]'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            data-testid="call-bar-hangup-btn"
            data-no-drag="true"
            title={bi('挂断', 'Hang up', lang)}
            onClick={() => sendAction('hangup')}
            className="w-7 h-7 rounded-full bg-rose-500 text-white hover:bg-rose-600 flex items-center justify-center cursor-pointer"
          >
            <PhoneOff className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {chatOpen && (
        <div
          data-testid="call-bar-chat-popover"
          onPointerEnter={() => {
            void Promise.resolve(getDesktopBridge()?.callBar?.setInteractive(true)).catch(() => undefined);
          }}
          className="pointer-events-auto w-[392px] h-[340px] rounded-[20px] bg-[#FFFFFF] dark:bg-[#1E1E22] border border-black/[0.12] dark:border-white/[0.15] shadow-[0_2px_8px_rgba(0,0,0,0.08)] flex flex-col overflow-hidden shrink-0"
        >
          <div className="px-3.5 py-2 border-b border-[var(--rok-border-subtle)] flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[12.5px] font-semibold text-[var(--rok-text-primary)] truncate">
                {state.agentName || 'RokBot'}
              </span>
              <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-emerald-500/12 text-emerald-500 font-medium shrink-0">
                {statusText}
              </span>
              {typeof state.elapsedSec === 'number' && state.elapsedSec > 0 && (
                <span className="text-[11px] font-mono tabular-nums text-[var(--rok-text-muted)] shrink-0">
                  {formatElapsed(state.elapsedSec)}
                </span>
              )}
            </div>
            <button
              type="button"
              data-testid="call-bar-chat-close-btn"
              title={bi('收起', 'Collapse', lang)}
              onClick={() => setChatOpen(false)}
              className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] flex items-center justify-center cursor-pointer shrink-0"
            >
              {verticalAlign === 'bottom' ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronUp className="w-3.5 h-3.5" />
              )}
            </button>
          </div>

          <div ref={transcriptListRef} className="flex-1 min-h-0 overflow-y-auto px-3 py-2.5 space-y-2">
            {mergedLines.length === 0 && !state.streamingText ? (
              <div className="h-full flex items-center justify-center text-center text-[12px] text-[var(--rok-text-muted)] px-4">
                {bi(
                  '开始说话或输入文字，实时与 Bot 对话',
                  'Speak or type below to chat live with your Bot',
                  lang,
                )}
              </div>
            ) : (
              <>
                {mergedLines.map((line) => (
                  <div
                    key={line.id}
                    className={`flex ${line.role === 'user' ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`px-3 py-1.5 rounded-[14px] max-w-[85%] text-[12.5px] leading-relaxed whitespace-pre-wrap break-words ${
                        line.role === 'user'
                          ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                          : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)]'
                      }`}
                    >
                      {line.text}
                    </div>
                  </div>
                ))}
                {state.streamingText && (
                  <div className="flex justify-start">
                    <div className="px-3 py-1.5 rounded-[14px] max-w-[85%] text-[12.5px] leading-relaxed whitespace-pre-wrap break-words bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)]">
                      {state.streamingText}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          <form
            onSubmit={handleSendText}
            className="p-2.5 border-t border-[var(--rok-border-subtle)] flex items-center gap-1.5 shrink-0"
          >
            <input
              ref={chatInputRef}
              type="text"
              data-testid="call-bar-chat-input"
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              placeholder={bi('输入消息并发送到通话…', 'Type a message in live call…', lang)}
              className="flex-1 min-w-0 h-8.5 px-3 rounded-full bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] text-[12.5px] text-[var(--rok-text-primary)] outline-none cursor-text select-text"
            />
            <button
              type="submit"
              data-testid="call-bar-chat-send-btn"
              disabled={!draftText.trim() || sending}
              aria-label={bi('发送', 'Send', lang)}
              className="w-8.5 h-8.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
            </button>
          </form>
        </div>
      )}

      {hasCaption && (
        <div
          data-testid="call-bar-caption"
          className="px-3 py-1 rounded-full bg-black/75 text-white text-[11px] max-w-[380px] truncate shadow-md pointer-events-none"
        >
          {state.caption}
        </div>
      )}
    </div>
  );
};
