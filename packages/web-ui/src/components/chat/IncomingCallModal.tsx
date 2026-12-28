import React, { useEffect, useRef, useState } from 'react';
import { Phone, PhoneIncoming, PhoneOff } from 'lucide-react';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { bi } from '@/lib/i18n';
import { playNotificationSound, triggerHaptic } from '@/lib/sounds';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

export const IncomingCallModal: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const incomingCall = useSessionStore((s) => s.incomingCall);
  const clearIncomingCall = useSessionStore((s) => s.clearIncomingCall);
  const agents = useRosterStore((s) => s.agents);
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const setMobileView = useUiStore((s) => s.setMobileView);
  const setVoiceCallAgentId = useUiStore((s) => s.setVoiceCallAgentId);
  const setVoiceCallMeta = useUiStore((s) => s.setVoiceCallMeta);
  const setPendingIncomingCallId = useUiStore((s) => s.setPendingIncomingCallId);
  const pushToast = useUiStore((s) => s.pushToast);

  const [responding, setResponding] = useState<'accept' | 'decline' | null>(null);
  const ringTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!incomingCall) {
      setResponding(null);
      if (ringTimerRef.current) {
        clearInterval(ringTimerRef.current);
        ringTimerRef.current = null;
      }
      return;
    }
    void playNotificationSound('ping-4-chime-a');
    triggerHaptic([120, 80, 120]);
    ringTimerRef.current = setInterval(() => {
      void playNotificationSound('ping-4-chime-a');
      triggerHaptic([120, 80, 120]);
    }, 3200);
    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    if (typeof incomingCall.expiresAtMs === 'number' && Number.isFinite(incomingCall.expiresAtMs)) {
      const remaining = incomingCall.expiresAtMs - Date.now();
      if (remaining <= 0) {
        clearIncomingCall(incomingCall.callId);
      } else {
        expiryTimer = setTimeout(() => clearIncomingCall(incomingCall.callId), remaining);
      }
    }
    return () => {
      if (expiryTimer) clearTimeout(expiryTimer);
      if (ringTimerRef.current) {
        clearInterval(ringTimerRef.current);
        ringTimerRef.current = null;
      }
    };
  }, [incomingCall?.callId, incomingCall?.expiresAtMs, clearIncomingCall]);

  if (!incomingCall) return null;

  const rosterAgent = agents.find((a) => a.id === incomingCall.agentId);
  const displayName = incomingCall.agentName || rosterAgent?.name || incomingCall.agentId;
  const displayTitle = incomingCall.agentTitle || rosterAgent?.title || '';
  const avatarColor = incomingCall.avatarColor || rosterAgent?.avatarColor || '#3B82F6';
  const avatarShape = incomingCall.avatarShape || rosterAgent?.avatarShape;
  const avatarStyle = incomingCall.avatarStyle || rosterAgent?.avatarStyle;
  const avatarUrl = incomingCall.avatarUrl ?? rosterAgent?.avatarUrl ?? undefined;

  const handleDecline = async () => {
    if (responding) return;
    setResponding('decline');
    const callId = incomingCall.callId;
    clearIncomingCall(callId);
    try {
      await api.respondIncomingCall(callId, 'decline');
    } catch {
      // call may already be resolved on another device
    } finally {
      setResponding(null);
    }
  };

  const handleAccept = async () => {
    if (responding) return;
    setResponding('accept');
    const callId = incomingCall.callId;
    const targetAgentId = incomingCall.agentId;
    try {
      await api.respondIncomingCall(callId, 'accept');
      setPendingIncomingCallId(callId);
      setVoiceCallAgentId(targetAgentId);
      setVoiceCallMeta({ voiceCallMinimized: false, voiceCallPhase: 'connecting' });
      selectAgent(targetAgentId);
      setMobileView('chat');
      clearIncomingCall(callId);
      window.dispatchEvent(
        new CustomEvent('rokbot:voice-call-expand', { detail: { agentId: targetAgentId } }),
      );
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('接听失败，请重试', 'Failed to answer call', lang),
        'danger',
      );
    } finally {
      setResponding(null);
    }
  };

  return (
    <div
      data-testid="incoming-call-modal"
      role="dialog"
      aria-modal="true"
      aria-label={bi(`${displayName} 正在呼叫你`, `${displayName} is calling you`, lang)}
      className="fixed inset-0 z-[80] flex items-center justify-center sm:p-6 bg-black/55 backdrop-blur-xl animate-in fade-in duration-200"
    >
      <div className="relative w-full h-full sm:w-[376px] sm:h-auto sm:min-h-[580px] sm:rounded-[34px] overflow-hidden flex flex-col justify-between px-7 py-12 sm:py-10 bg-gradient-to-b from-[#171B24]/95 via-[#0F1218]/97 to-[#090B10]/99 text-white sm:border sm:border-white/12 sm:shadow-[0_32px_90px_rgba(0,0,0,0.62)]">
        {/* Ambient Bot tint aura */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 left-1/2 -translate-x-1/2 w-[380px] h-[380px] rounded-full blur-3xl opacity-30"
          style={{ background: avatarColor }}
        />

        {/* Top badge */}
        <div className="relative z-10 flex justify-center">
          <div className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-white/10 border border-white/15 backdrop-blur-md text-[12px] font-semibold tracking-wide text-white/90">
            <PhoneIncoming className="w-3.5 h-3.5 text-emerald-400" />
            <span>
              {incomingCall.urgent
                ? bi('紧急语音来电', 'Urgent Voice Call', lang)
                : bi('语音来电', 'Incoming Voice Call', lang)}
            </span>
          </div>
        </div>

        {/* Center avatar + sonar rings + caller info */}
        <div className="relative z-10 flex flex-col items-center text-center my-8">
          <div className="relative flex items-center justify-center w-[196px] h-[196px] mb-6">
            <span
              className="absolute inset-0 rounded-full border border-white/20 animate-ping"
              style={{ animationDuration: '2.4s' }}
            />
            <span
              className="absolute inset-5 rounded-full border border-white/25 animate-ping"
              style={{ animationDuration: '2.4s', animationDelay: '0.7s' }}
            />
            <div className="relative rounded-full p-2 bg-white/8 border border-white/18 shadow-2xl">
              <RokBotLivingAvatar
                id={incomingCall.agentId}
                name={displayName}
                avatarColor={avatarColor}
                avatarShape={avatarShape}
                avatarStyle={avatarStyle}
                avatarUrl={avatarUrl}
                livingState="spawning"
                size={104}
              />
            </div>
          </div>

          <h2 className="text-[28px] font-bold tracking-tight text-white leading-tight max-w-full truncate">
            {displayName}
          </h2>
          {displayTitle && (
            <p className="text-[13.5px] text-white/60 mt-1 max-w-full truncate">{displayTitle}</p>
          )}

          {incomingCall.reason && (
            <div className="mt-5 w-full max-w-[300px] px-4 py-3 rounded-[18px] bg-white/8 border border-white/12 backdrop-blur-md text-[13.5px] leading-relaxed text-white/90">
              {incomingCall.reason}
            </div>
          )}

          <p className="mt-5 text-[12.5px] font-medium text-white/55 tracking-wide animate-pulse">
            {bi('正在响铃…', 'Ringing…', lang)}
          </p>
        </div>

        {/* Bottom Decline / Answer buttons */}
        <div className="relative z-10 flex items-center justify-around px-4">
          <button
            type="button"
            data-testid="incoming-call-decline"
            disabled={responding !== null}
            onClick={() => void handleDecline()}
            className="flex flex-col items-center gap-2.5 group cursor-pointer disabled:opacity-60"
          >
            <span className="w-[72px] h-[72px] rounded-full bg-[#EF4444] hover:bg-[#DC2626] active:scale-95 text-white flex items-center justify-center shadow-[0_12px_32px_rgba(239,68,68,0.45)] transition">
              <PhoneOff className="w-7 h-7" />
            </span>
            <span className="text-[13px] font-medium text-white/85">
              {bi('挂断', 'Decline', lang)}
            </span>
          </button>

          <button
            type="button"
            data-testid="incoming-call-accept"
            disabled={responding !== null}
            onClick={() => void handleAccept()}
            className="flex flex-col items-center gap-2.5 group cursor-pointer disabled:opacity-60"
          >
            <span className="w-[72px] h-[72px] rounded-full bg-[#22C55E] hover:bg-[#16A34A] active:scale-95 text-white flex items-center justify-center shadow-[0_12px_32px_rgba(34,197,94,0.45)] transition animate-pulse">
              <Phone className="w-7 h-7" />
            </span>
            <span className="text-[13px] font-medium text-white/85">
              {bi('接听', 'Answer', lang)}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
