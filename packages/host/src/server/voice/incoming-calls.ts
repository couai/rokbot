import type { EventBus } from '../../events/bus.js';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { PushDispatcher } from '../../notifications/push.js';
import type { AgentRecord, HostDatabase } from '../../storage/db.js';
import { uuid } from '../../util/ids.js';
import { getVoiceOptions } from '../external-services.js';
import type { ActiveAgentCall, PendingVoiceSession, PregeneratedOpeningAudio } from '../voice-call-types.js';
import {
  hasAnyVoiceTtsConfigured,
  normalizeVoicePreference,
  stripMarkdownForSpeech,
  synthesizeSpeechAudio,
} from '../voice-synthesis.js';
import type { RecordVoiceCallParams } from './receipts.js';

export interface IncomingVoiceCall {
  callId: string;
  agentId: string;
  userId: string;
  agentName?: string;
  agentTitle?: string;
  avatarColor?: string;
  avatarShape?: string;
  avatarStyle?: string;
  avatarUrl?: string | null;
  reason?: string;
  openingLine?: string;
  urgent?: boolean;
  status: 'ringing' | 'accepted' | 'declined' | 'missed' | 'cancelled';
  createdAtMs: number;
  expiresAtMs: number;
  acceptedByDeviceId?: string | null;
}

const INCOMING_CALL_RING_TIMEOUT_MS = 45_000;

/** Generate a short natural opening line when the caller didn't supply one explicitly. */
export function buildDefaultIncomingOpeningLine(agentName: string, reason?: string): string {
  const cleanReason = reason ? stripMarkdownForSpeech(reason).trim().slice(0, 200) : '';
  const safeName = agentName.trim() || 'RokBot';
  if (cleanReason) {
    if (/[\u4e00-\u9fff]/.test(cleanReason)) {
      if (/^(?:喂|你好|哈喽|嗨|在吗|嘿)/.test(cleanReason)) return cleanReason;
      return `喂，我是${safeName}，${cleanReason}`;
    }
    if (/^(?:hi|hello|hey)\b/i.test(cleanReason)) return cleanReason;
    return `Hi, this is ${safeName} — ${cleanReason}`;
  }
  if (/[\u4e00-\u9fff]/.test(safeName)) {
    return `喂，我是${safeName}，找你聊一下。`;
  }
  return `Hi, this is ${safeName} calling — do you have a moment?`;
}

export type InitiateIncomingCallParams = {
  agentId: string;
  userId: string;
  reason?: string;
  openingLine?: string;
  urgent?: boolean;
  ringTimeoutMs?: number;
};

export type RespondToIncomingCallParams = {
  callId: string;
  userId: string;
  action: 'accept' | 'decline';
  deviceId?: string | null;
};

export class IncomingVoiceCalls {
  private readonly incomingCallsById = new Map<string, IncomingVoiceCall>();
  private readonly incomingCallTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly openingPregens = new Map<string, PregeneratedOpeningAudio>();

  constructor(
    private readonly db: HostDatabase,
    private readonly activeCallsByAgent: ReadonlyMap<string, ActiveAgentCall>,
    private readonly recordVoiceCall: (params: RecordVoiceCallParams) => void,
    private readonly bus?: EventBus,
    private readonly push?: PushDispatcher,
    private readonly fetchImpl?: FetchLike,
    private readonly isDemoVoiceMode?: (agentId: string) => boolean,
  ) {}

  private abortOpeningPregen(callId: string): void {
    const pregen = this.openingPregens.get(callId);
    if (!pregen) return;
    this.openingPregens.delete(callId);
    pregen.abortController.abort();
  }

  takeOpeningPregen(callId: string): PregeneratedOpeningAudio | undefined {
    const pregen = this.openingPregens.get(callId);
    if (!pregen) return undefined;
    this.openingPregens.delete(callId);
    return pregen;
  }

  private startOpeningPregen(call: IncomingVoiceCall, agent: AgentRecord): void {
    const speakable = call.openingLine ? stripMarkdownForSpeech(call.openingLine).trim() : '';
    if (!speakable) return;
    const demoMode = Boolean(this.isDemoVoiceMode?.(agent.id));
    if (!hasAnyVoiceTtsConfigured(this.db.dataDir) && !demoMode) {
      // TTS is unconfigured and we are not in demo mode; ring immediately and deliver opening text on pickup.
      return;
    }
    const voiceDefaults = getVoiceOptions(this.db.dataDir).defaults;
    const voice = normalizeVoicePreference(agent.voice, {
      voiceId: voiceDefaults.voiceId,
      speed: voiceDefaults.speed,
    });
    const abortController = new AbortController();
    const audioPromise = synthesizeSpeechAudio({
      text: speakable,
      voice: voice.voiceId,
      speed: voice.speed,
      signal: abortController.signal,
      dataDir: this.db.dataDir,
      fetchImpl: this.fetchImpl,
    })
      .then((synth) => {
        if (abortController.signal.aborted) return null;
        if (!synth.buffer || synth.buffer.length === 0) return null;
        if (synth.isFallback && !demoMode) return null;
        return synth;
      })
      .catch(() => null);
    this.openingPregens.set(call.callId, {
      text: speakable,
      voiceId: voice.voiceId,
      speed: voice.speed,
      abortController,
      audioPromise,
    });
  }

  private clearIncomingCallTimer(callId: string): void {
    const t = this.incomingCallTimers.get(callId);
    if (t) {
      clearTimeout(t);
      this.incomingCallTimers.delete(callId);
    }
  }

  private pruneExpiredIncomingCalls(now = Date.now()): void {
    for (const [id, call] of this.incomingCallsById) {
      if (call.status !== 'ringing' && now - call.expiresAtMs > 5 * 60_000) {
        this.incomingCallsById.delete(id);
        this.clearIncomingCallTimer(id);
        this.abortOpeningPregen(id);
      }
    }
  }

  hasActiveCallForUser(userId: string): boolean {
    for (const active of this.activeCallsByAgent.values()) {
      if (active.userId === userId) return true;
    }
    const now = Date.now();
    for (const inc of this.incomingCallsById.values()) {
      if (inc.userId === userId && inc.status === 'ringing' && inc.expiresAtMs > now) return true;
    }
    return false;
  }

  getActiveIncomingCallForUser(userId: string): IncomingVoiceCall | null {
    const now = Date.now();
    this.pruneExpiredIncomingCalls(now);
    let latest: IncomingVoiceCall | null = null;
    for (const inc of this.incomingCallsById.values()) {
      if (inc.userId === userId && inc.status === 'ringing' && inc.expiresAtMs > now) {
        if (!latest || inc.createdAtMs > latest.createdAtMs) latest = inc;
      }
    }
    return latest ? { ...latest } : null;
  }

  private publishIncomingCallEvent(call: IncomingVoiceCall): void {
    this.bus?.publish(
      'incoming-call',
      {
        action: call.status,
        callId: call.callId,
        agentId: call.agentId,
        agentName: call.agentName,
        agentTitle: call.agentTitle,
        avatarColor: call.avatarColor,
        avatarShape: call.avatarShape,
        avatarStyle: call.avatarStyle,
        avatarUrl: call.avatarUrl ?? null,
        reason: call.reason,
        openingLine: call.openingLine,
        urgent: Boolean(call.urgent),
        createdAtMs: call.createdAtMs,
        expiresAtMs: call.expiresAtMs,
        acceptedByDeviceId: call.acceptedByDeviceId ?? null,
      },
      { ownerUserId: call.userId, agentId: call.agentId },
    );

    const deepLink = `rokbot-local://agent/${encodeURIComponent(call.agentId)}?incomingCallId=${encodeURIComponent(call.callId)}`;
    this.bus?.publishNotification(call.userId, {
      id: `inc-notif-${call.callId}-${call.status}`,
      type: 'incoming-call',
      action: call.status,
      callId: call.callId,
      agentId: call.agentId,
      agentName: call.agentName ?? call.agentId,
      agentTitle: call.agentTitle,
      avatarColor: call.avatarColor,
      avatarShape: call.avatarShape,
      avatarStyle: call.avatarStyle,
      avatarUrl: call.avatarUrl ?? null,
      title: call.agentName ?? call.agentId,
      body: call.reason || 'Incoming voice call',
      reason: call.reason,
      openingLine: call.openingLine,
      urgent: Boolean(call.urgent),
      createdAt: new Date(call.createdAtMs).toISOString(),
      createdAtMs: call.createdAtMs,
      expiresAtMs: call.expiresAtMs,
      deepLink,
    });
  }

  initiateIncomingCall(params: InitiateIncomingCallParams): { ok: true; call: IncomingVoiceCall } | { ok: false; status: number; error: string } {
    const agent = this.db.getAgentRecord(params.agentId);
    if (!agent) {
      return { ok: false, status: 404, error: `Agent not found: ${params.agentId}` };
    }
    if (agent.isGroup) {
      return { ok: false, status: 400, error: 'Proactive voice calls are only supported for individual bots' };
    }
    const now = Date.now();
    this.pruneExpiredIncomingCalls(now);
    if (this.hasActiveCallForUser(params.userId)) {
      return { ok: false, status: 409, error: 'Another voice call is already active or ringing' };
    }
    const callId = `inc-${uuid().slice(0, 12)}`;
    const ringTimeoutMs = Math.max(2_000, Math.min(120_000, params.ringTimeoutMs ?? INCOMING_CALL_RING_TIMEOUT_MS));
    const reason = (params.reason ?? '').trim().slice(0, 240);
    const cleanedOpening = (params.openingLine ?? '').trim()
      ? stripMarkdownForSpeech(params.openingLine ?? '').trim().slice(0, 600)
      : '';
    const openingLine = cleanedOpening || buildDefaultIncomingOpeningLine(agent.name, reason);
    const summary = this.db.toAgentSummary(agent, false) as unknown as Record<string, unknown>;
    const call: IncomingVoiceCall = {
      callId,
      agentId: agent.id,
      userId: params.userId,
      agentName: agent.name,
      agentTitle: typeof agent.title === 'string' && agent.title.trim() ? agent.title.trim() : undefined,
      avatarColor: typeof summary.avatarColor === 'string' ? summary.avatarColor : undefined,
      avatarShape: typeof summary.avatarShape === 'string' ? summary.avatarShape : undefined,
      avatarStyle: typeof summary.avatarStyle === 'string' ? summary.avatarStyle : undefined,
      avatarUrl: typeof summary.avatarUrl === 'string' ? summary.avatarUrl : null,
      ...(reason ? { reason } : {}),
      ...(openingLine ? { openingLine } : {}),
      urgent: Boolean(params.urgent),
      status: 'ringing',
      createdAtMs: now,
      expiresAtMs: now + ringTimeoutMs,
      acceptedByDeviceId: null,
    };
    this.incomingCallsById.set(callId, call);
    this.publishIncomingCallEvent(call);
    // Start non-blocking opening-line TTS synthesis while the user's device is ringing.
    this.startOpeningPregen(call, agent);

    if (this.push) {
      const deepLink = `rokbot-local://agent/${encodeURIComponent(agent.id)}?incomingCallId=${encodeURIComponent(callId)}`;
      void this.push
        .dispatchToUserDevices(params.userId, {
          title: agent.name,
          body: reason || 'Incoming voice call',
          deepLink,
          agentId: agent.id,
          type: 'incoming-call',
          priority: 'high',
          sound: 'ping-4-chime-a',
          playSound: true,
        })
        .catch(() => undefined);
    }

    const timer = setTimeout(() => {
      const cur = this.incomingCallsById.get(callId);
      this.incomingCallTimers.delete(callId);
      if (!cur || cur.status !== 'ringing') return;
      this.abortOpeningPregen(callId);
      cur.status = 'missed';
      this.publishIncomingCallEvent(cur);
      try {
        if (this.db.getAgentRecord(cur.agentId)) {
          this.recordVoiceCall({
            agentId: cur.agentId,
            userId: cur.userId,
            callId: cur.callId,
            startedAtMs: cur.createdAtMs,
            endedAtMs: Date.now(),
            durationMs: 0,
            turns: [],
            summary: cur.reason ? `Missed call — ${cur.reason}` : 'Missed voice call',
            ending: 'missed',
            authoritativeCallId: true,
          });
        }
      } catch {
        // ignore if DB closed
      }
    }, ringTimeoutMs);
    timer.unref?.();
    this.incomingCallTimers.set(callId, timer);

    return { ok: true, call: { ...call } };
  }

  respondToIncomingCall(params: RespondToIncomingCallParams): { ok: true; call: IncomingVoiceCall; alreadyResolved: boolean } | { ok: false; status: number; error: string } {
    const call = this.incomingCallsById.get(params.callId);
    if (!call || call.userId !== params.userId) {
      return { ok: false, status: 404, error: `Incoming call not found: ${params.callId}` };
    }
    if (call.status !== 'ringing') {
      return { ok: true, call: { ...call }, alreadyResolved: true };
    }
    this.clearIncomingCallTimer(call.callId);
    if (params.action === 'accept') {
      call.status = 'accepted';
      call.acceptedByDeviceId = params.deviceId ?? null;
      this.publishIncomingCallEvent(call);
      return { ok: true, call: { ...call }, alreadyResolved: false };
    }
    this.abortOpeningPregen(call.callId);
    call.status = 'declined';
    this.publishIncomingCallEvent(call);
    try {
      if (this.db.getAgentRecord(call.agentId)) {
        this.recordVoiceCall({
          agentId: call.agentId,
          userId: call.userId,
          callId: call.callId,
          startedAtMs: call.createdAtMs,
          endedAtMs: Date.now(),
          durationMs: 0,
          turns: [],
          summary: call.reason ? `Declined call — ${call.reason}` : 'Declined voice call',
          ending: 'declined',
          authoritativeCallId: true,
        });
      }
    } catch {
      // ignore if DB closed
    }
    return { ok: true, call: { ...call }, alreadyResolved: false };
  }

  cancelIncomingCall(callId: string, userId?: string): boolean {
    const call = this.incomingCallsById.get(callId);
    if (!call) return false;
    if (userId && call.userId !== userId) return false;
    if (call.status !== 'ringing') return false;
    this.clearIncomingCallTimer(callId);
    this.abortOpeningPregen(callId);
    call.status = 'cancelled';
    this.publishIncomingCallEvent(call);
    return true;
  }

  acceptForSession(
    callId: string,
    params: Pick<PendingVoiceSession, 'agentId' | 'userId' | 'deviceId'>,
  ): IncomingVoiceCall | null {
    const inc = this.incomingCallsById.get(callId);
    if (!inc || inc.userId !== params.userId || inc.agentId !== params.agentId) return null;
    if (inc.status === 'ringing') {
      this.clearIncomingCallTimer(inc.callId);
      inc.status = 'accepted';
      inc.acceptedByDeviceId = params.deviceId ?? null;
      this.publishIncomingCallEvent(inc);
      return inc;
    }
    if (inc.status === 'accepted' && inc.acceptedByDeviceId === (params.deviceId ?? null)) {
      return inc;
    }
    return null;
  }

  cancelForAgent(agentId: string, userId: string, isAdmin: boolean): string | null {
    const now = Date.now();
    this.pruneExpiredIncomingCalls(now);
    for (const inc of this.incomingCallsById.values()) {
      if (
        inc.agentId === agentId &&
        inc.status === 'ringing' &&
        inc.expiresAtMs > now &&
        (isAdmin || inc.userId === userId)
      ) {
        this.cancelIncomingCall(inc.callId, inc.userId);
        return inc.callId;
      }
    }
    return null;
  }

  closeAll(): void {
    for (const t of this.incomingCallTimers.values()) {
      clearTimeout(t);
    }
    this.incomingCallTimers.clear();
    for (const pregen of this.openingPregens.values()) {
      pregen.abortController.abort();
    }
    this.openingPregens.clear();
    this.incomingCallsById.clear();
  }
}
