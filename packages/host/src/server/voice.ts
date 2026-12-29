import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { EventBus } from '../events/bus.js';
import type { PushDispatcher } from '../notifications/push.js';
import type { AgentKernel } from '../kernel/kernel.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { HttpError, notFound, resolveAllowedCorsOrigin } from '../util/http.js';
import { newToken, sha256Hex, uuid } from '../util/ids.js';
import { getVoiceOptions, readSpeechConfig, readVoiceConfig } from './external-services.js';
import type { ActiveAgentCall, PendingVoiceSession, VoiceCallTurnRecord } from './voice-call-types.js';
import { startVoiceSession } from './voice-session.js';
import { createVoiceTurnProcessor, type VoiceTurnProcessor } from './voice-turn.js';
import { VoiceSentenceChunker } from './voice-stream-audio.js';
import {
  resolveTtsEndpointUrl,
  stripMarkdownForSpeech,
  type NormalizedVoicePreference,
  isValidMp3Buffer,
  estimateMp3DurationMs,
  synthesizeSpeechAudio,
  normalizeVoicePreference,
  isValidWavBuffer,
  estimateWavDurationMs,
  synthesizeDemoWav,
} from './voice-synthesis.js';

export type { VoiceCallTurnRecord } from './voice-call-types.js';
export { stripAssistantEchoFromTranscript } from './voice-echo.js';
export {
  DEFAULT_VAD_SPEECH_THRESHOLD,
  DEFAULT_VAD_SILENCE_THRESHOLD,
  DEFAULT_VAD_ONSET_MS,
  DEFAULT_VAD_SILENCE_MS,
  VAD_FRAME_MS,
  VAD_FRAME_BYTES,
  type VoiceVadConfig,
  computePcm16Rms,
  normalizePcm16ForStt,
  resolveVadConfigUpdate,
} from './voice-vad.js';
export {
  stripMarkdownForSpeech,
  type NormalizedVoicePreference,
  stripId3v2Header,
  isValidMp3Buffer,
  parseMp3DurationMs,
  estimateMp3DurationMs,
  estimateSpokenVoiceDurationMs,
  synthesizeSpeechAudio,
  synthesizeSpeechStreamAudio,
  fetchTtsVoices,
  normalizeVoicePreference,
  encodePcm16ToWav,
  isValidWavBuffer,
  estimateWavDurationMs,
  synthesizeDemoWav,
} from './voice-synthesis.js';

export {
  PcmResampler,
  PcmStreamCoalescer,
  VOICE_CHUNK_DEFAULTS,
  VoiceSentenceChunker,
  WavStreamDecoder,
  createVoiceSynthesisPipeline,
  parseSampleRateHeader,
} from './voice-stream-audio.js';

const VOICE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const VOICE_CACHE_MAX_BYTES = 100 * 1024 * 1024;
const VOICE_CALL_DEDUPE_WINDOW_MS = 10_000;

/**
 * Split streaming LLM text into speakable chunks using the legacy `VoiceSentenceChunker`
 * thresholds (shorter first segment for fast TTFA, larger follow-up segments for smooth prosody).
 */
export function extractSpeakableSegments(
  buffer: string,
  isFirstChunk: boolean,
): { ready: string[]; rest: string } {
  const chunker = new VoiceSentenceChunker();
  chunker.emittedFirst = !isFirstChunk;
  const ready = chunker.push(buffer);
  return { ready, rest: chunker.getRemainder() };
}

// Persist only the display transcript and any assistant playback correction.
// Caller envelopes can contain private runtime instructions and live screen data.
function receiptTurn(turn: VoiceCallTurnRecord): VoiceCallTurnRecord {
  const { speaker, text, timestampMs, hasCachedAudio } = turn;
  return {
    speaker, text, timestampMs, hasCachedAudio,
    ...(speaker === 'assistant' && turn.modelFacingText !== undefined
      ? { modelFacingText: turn.modelFacingText } : {}),
  };
}

export interface VoiceCallRecord {
  id: string;
  agentId: string;
  userId: string;
  startedAtMs: number;
  endedAtMs: number | null;
  durationMs: number;
  status: 'active' | 'completed' | 'failed';
  turns: VoiceCallTurnRecord[];
  summary: string;
  receiptEntryId: string | null;
  createdAtMs: number;
}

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

function normalizeCacheText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function isAutoVoiceSummary(summary: string): boolean {
  return /^Voice call \(\d+(?: turns?|s)\)$/.test(summary.trim());
}

function mergeVoiceCallTurns(
  existing: VoiceCallTurnRecord[],
  incoming: VoiceCallTurnRecord[],
): VoiceCallTurnRecord[] {
  if (incoming.length === 0) return existing.map((t) => ({ ...t }));
  if (existing.length === 0) return incoming.map((t) => ({ ...t }));
  const merged = existing.map((t) => ({ ...t }));
  // Mobile receipts may arrive on either side of WS close without the Host's marker.
  const matchText = (turn: VoiceCallTurnRecord) => normalizeCacheText(
    turn.speaker === 'assistant' ? turn.text.replace(/\s+\[interrupted\]$/, '') : turn.text,
  );
  const matchedIdx = new Set<number>();
  for (const inc of incoming) {
    const incNorm = matchText(inc);
    if (!incNorm) continue;
    let match = -1;
    for (let i = 0; i < merged.length; i++) {
      if (matchedIdx.has(i)) continue;
      const ex = merged[i]!;
      if (ex.speaker === inc.speaker && matchText(ex) === incNorm) {
        match = i;
        break;
      }
    }
    if (match >= 0) {
      matchedIdx.add(match);
      const ex = merged[match]!;
      ex.hasCachedAudio = Boolean(ex.hasCachedAudio || inc.hasCachedAudio);
      if (inc.modelFacingText !== undefined) ex.modelFacingText = inc.modelFacingText;
    } else {
      merged.push({ ...inc });
    }
  }
  return merged;
}

export class VoiceGateway {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  private readonly pending = new Map<string, PendingVoiceSession>();
  private readonly activeCallsByDevice = new Map<string, { callId: string; agentId: string; startedAt: number; ws: WebSocket }>();
  private readonly activeCallsByAgent = new Map<string, ActiveAgentCall>();
  private readonly incomingCallsById = new Map<string, IncomingVoiceCall>();
  private readonly incomingCallTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private readonly processVoiceTurn: VoiceTurnProcessor['processVoiceTurn'];
  private readonly speakSystemNotice: VoiceTurnProcessor['speakSystemNotice'];

  constructor(
    private readonly db: HostDatabase,
    private readonly bus?: EventBus,
    private readonly kernel?: AgentKernel,
    private readonly fetchImpl?: FetchLike,
    private readonly push?: PushDispatcher,
  ) {
    const processor = createVoiceTurnProcessor({
      db, kernel, bus, fetchImpl,
      cacheTurnAudio: (...args) => this.cacheTurnAudio(...args),
      cacheTurnWav: (...args) => this.cacheTurnWav(...args),
    });
    this.processVoiceTurn = processor.processVoiceTurn;
    this.speakSystemNotice = processor.speakSystemNotice;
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

  initiateIncomingCall(params: {
    agentId: string;
    userId: string;
    reason?: string;
    openingLine?: string;
    urgent?: boolean;
    ringTimeoutMs?: number;
  }): { ok: true; call: IncomingVoiceCall } | { ok: false; status: number; error: string } {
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
    const openingLine = (params.openingLine ?? '').trim().slice(0, 600);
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

  respondToIncomingCall(params: {
    callId: string;
    userId: string;
    action: 'accept' | 'decline';
    deviceId?: string | null;
  }): { ok: true; call: IncomingVoiceCall; alreadyResolved: boolean } | { ok: false; status: number; error: string } {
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
    call.status = 'cancelled';
    this.publishIncomingCallEvent(call);
    return true;
  }

  createSession(params: {
    agentId: string;
    userId: string;
    deviceId: string | null;
    audioProcessing?: string;
    voice?: unknown;
    origin: string;
    incomingCallId?: string;
  }) {
    const now = Date.now();
    for (const [k, v] of this.pending) {
      if (v.expiresAtMs <= now) this.pending.delete(k);
    }
    if (this.pending.size >= 128) {
      throw new HttpError(429, 'too many pending voice sessions');
    }
    let userPendingCount = 0;
    for (const v of this.pending.values()) {
      if (v.userId === params.userId) userPendingCount += 1;
    }
    if (userPendingCount >= 8) {
      throw new HttpError(429, 'too many pending voice sessions for this user');
    }
    const agent = this.db.getAgentRecord(params.agentId);
    const voiceDefaults = getVoiceOptions(this.db.dataDir).defaults;
    const persistedVoice = normalizeVoicePreference(agent?.voice, {
      voiceId: voiceDefaults.voiceId,
      speed: voiceDefaults.speed,
    });
    const voice = params.voice ? normalizeVoicePreference(params.voice, persistedVoice) : persistedVoice;
    if (params.voice && agent) {
      this.db.updateAgentFields(params.agentId, { voice: { ...voice } });
    }

    const matchedIncoming =
      params.incomingCallId
        ? (() => {
            const inc = this.incomingCallsById.get(params.incomingCallId);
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
          })()
        : null;

    const callId = matchedIncoming?.callId ?? `vcall-${uuid().slice(0, 12)}`;
    const clientSecret = newToken(); // 43-char base64url
    const expiresAtMs = now + 60_000;
    this.pending.set(clientSecret, {
      secret: clientSecret,
      callId,
      agentId: params.agentId,
      userId: params.userId,
      deviceId: params.deviceId,
      audioProcessing: params.audioProcessing ?? 'native-aec-v1',
      voice,
      expiresAtMs,
      ...(matchedIncoming?.openingLine ? { openingLine: matchedIncoming.openingLine } : {}),
      ...(matchedIncoming?.reason ? { callReason: matchedIncoming.reason } : {}),
    });
    const wsOrigin = params.origin.replace(/^http/i, 'ws');
    const transferTargets = this.db
      .listAgentRecordsForUser(params.userId, 'member')
      .filter((a) => !a.isGroup && a.id !== params.agentId)
      .map((a) => ({ agentId: a.id, name: a.name, role: a.role || 'assistant' }));
    const voiceFileCfg = readVoiceConfig(this.db.dataDir);
    const modelName =
      voiceFileCfg?.tts?.model?.trim() ||
      (this.kernel?.isDemoLlmMode() ? 'rokbot-voice-demo-1' : 'gpt-4o-realtime-preview');
    return {
      callId,
      clientSecret,
      websocketUrl: `${wsOrigin}/local/voice/realtime`,
      model: modelName,
      voice,
      transferTargets,
      handoffGreeting: `Hello, this is ${agent?.name ?? 'your assistant'} ready to continue our call.`,
      expiresAtUnixSeconds: Math.floor(expiresAtMs / 1000),
    };
  }

  transferActiveCall(params: {
    callId: string;
    userId: string;
    fromAgentId: string;
    toAgentId: string;
    toAgentName?: string;
    reason?: string;
    turns?: (VoiceCallTurnRecord | Record<string, unknown>)[];
  }) {
    const now = Date.now();
    const targetAgent = this.db.getAgentRecord(params.toAgentId);
    const targetName = params.toAgentName || targetAgent?.name || params.toAgentId;
    const handoffGreeting = `Hi, ${targetName} here — taking over the call${params.reason ? ` (${params.reason})` : ''}.`;

    const existing = this.db.db
      .prepare('SELECT id, agent_id, user_id FROM voice_calls WHERE id = ?')
      .get(params.callId) as { id: string; agent_id: string; user_id: string } | undefined;
    if (existing) {
      if (existing.user_id !== params.userId || existing.agent_id !== params.fromAgentId) {
        throw notFound(`voice call not found: ${params.callId}`);
      }
      const res = this.db.db
        .prepare(
          'UPDATE voice_calls SET agent_id = ?, transferred_from_agent_id = ?, transferred_to_agent_id = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ? AND user_id = ?',
        )
        .run(params.toAgentId, params.fromAgentId, params.toAgentId, now, params.callId, params.fromAgentId, params.userId);
      if (res.changes === 0) {
        throw notFound(`voice call not found: ${params.callId}`);
      }
    } else {
      const turns = Array.isArray(params.turns) ? params.turns : [];
      this.db.db
        .prepare(
          `INSERT INTO voice_calls (id, agent_id, user_id, started_at_ms, ended_at_ms, duration_ms, status, turns_json, summary, receipt_entry_id, transferred_from_agent_id, transferred_to_agent_id, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, NULL, 0, 'active', ?, '', NULL, ?, ?, ?, ?)`,
        )
        .run(params.callId, params.toAgentId, params.userId, now, JSON.stringify(turns), params.fromAgentId, params.toAgentId, now, now);
    }

    const active = this.activeCallsByAgent.get(params.fromAgentId);
    if (active && active.callId === params.callId) {
      this.activeCallsByAgent.delete(params.fromAgentId);
      active.agentId = params.toAgentId;
      active.onTransferred?.(params.toAgentId);
      this.activeCallsByAgent.set(params.toAgentId, active);
      for (const dev of this.activeCallsByDevice.values()) {
        if (dev.callId === params.callId) dev.agentId = params.toAgentId;
      }
      if (active.ws.readyState === active.ws.OPEN) {
        try {
          active.ws.send(
            JSON.stringify({
              event_id: uuid(),
              type: 'voice.transferred',
              callId: params.callId,
              fromAgentId: params.fromAgentId,
              toAgentId: params.toAgentId,
              toAgentName: targetName,
              handoffGreeting,
            }),
          );
        } catch {
          // ignore closed socket
        }
      }
    }

    this.bus?.publish(
      'voice-transfer',
      {
        callId: params.callId,
        fromAgentId: params.fromAgentId,
        toAgentId: params.toAgentId,
        toAgentName: targetName,
        handoffGreeting,
      },
      { ownerUserId: params.userId, agentId: params.toAgentId },
    );

    this.bus?.publish(
      'voice-call-nudge',
      {
        agentId: params.toAgentId,
        callId: params.callId,
        reason: 'transfer',
        label: `Voice transfer to ${targetName}`,
      },
      { ownerUserId: params.userId, agentId: params.toAgentId },
    );

    return {
      ok: true,
      callId: params.callId,
      fromAgentId: params.fromAgentId,
      toAgentId: params.toAgentId,
      toAgentName: targetName,
      handoffGreeting,
    };
  }

  getStatus() {
    const voiceCfg = readVoiceConfig(this.db.dataDir);
    const speechCfg = readSpeechConfig(this.db.dataDir);
    const hasRealEndpoint = Boolean(
      (voiceCfg?.enabled && voiceCfg?.tts?.endpoint?.trim()) ||
        resolveTtsEndpointUrl() ||
        (speechCfg?.enabled !== false && speechCfg?.endpoint?.trim()),
    );
    const enabled = voiceCfg ? voiceCfg.enabled !== false : true;
    const configured = hasRealEndpoint || Boolean(this.kernel?.isDemoLlmMode());
    return {
      enabled,
      configured,
      activeSessions: this.activeCallsByDevice.size,
    };
  }

  updateActiveSessionVoice(agentId: string, voice: NormalizedVoicePreference): boolean {
    const active = this.activeCallsByAgent.get(agentId);
    if (!active || active.ws.readyState !== active.ws.OPEN) {
      return false;
    }
    active.voice = voice;
    try {
      active.ws.send(
        JSON.stringify({
          event_id: uuid(),
          type: 'session.updated',
          session: {
            id: active.callId,
            callId: active.callId,
            voice: voice.voiceId,
            speed: voice.speed,
            ...(voice.language ? { language: voice.language } : {}),
          },
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  getLatestCallRecord(agentId: string): VoiceCallRecord | null {
    const r = this.db.db
      .prepare('SELECT * FROM voice_calls WHERE agent_id = ? ORDER BY started_at_ms DESC LIMIT 1')
      .get(agentId) as Record<string, unknown> | undefined;
    if (!r) return null;
    let turns: VoiceCallTurnRecord[] = [];
    try {
      const parsed = JSON.parse(String(r.turns_json ?? '[]'));
      if (Array.isArray(parsed)) turns = parsed as VoiceCallTurnRecord[];
    } catch {
      turns = [];
    }
    return {
      id: String(r.id),
      agentId: String(r.agent_id),
      userId: String(r.user_id),
      startedAtMs: Number(r.started_at_ms),
      endedAtMs: r.ended_at_ms !== null && r.ended_at_ms !== undefined ? Number(r.ended_at_ms) : null,
      durationMs: Number(r.duration_ms ?? 0),
      status: (r.status as VoiceCallRecord['status']) ?? 'completed',
      turns,
      summary: String(r.summary ?? ''),
      receiptEntryId: typeof r.receipt_entry_id === 'string' ? r.receipt_entry_id : null,
      createdAtMs: Number(r.created_at_ms),
    };
  }

  getCallForAgent(agentId: string) {
    const call = this.activeCallsByAgent.get(agentId);
    const lastCall = this.getLatestCallRecord(agentId);
    return call
      ? { active: true, callId: call.callId, startedAt: call.startedAt, lastCall }
      : { active: false, lastCall };
  }

  /* -------------------------- Disk Audio Cache -------------------------- */

  private turnCachePath(agentId: string, speaker: 'user' | 'assistant', text: string, ext: 'mp3' | 'wav' = 'wav'): string {
    const safeAgent = agentId.replace(/[^A-Za-z0-9_.-]/g, '_');
    const hash = sha256Hex(`${speaker}\0${normalizeCacheText(text)}`);
    return path.join(this.db.voiceCacheDir, safeAgent, `${hash}.${ext}`);
  }

  cacheTurnAudio(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
    buf: Buffer,
    mimeType = 'audio/mpeg',
  ): boolean {
    if (!text.trim() || buf.length === 0) return false;
    const isMp3 = mimeType.toLowerCase().includes('mpeg') || mimeType.toLowerCase().includes('mp3');
    if (isMp3 && isValidMp3Buffer(buf)) {
      const filePath = this.turnCachePath(agentId, speaker, text, 'mp3');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, buf);
      this.pruneCacheIfNeeded();
      return true;
    }
    return this.cacheTurnWav(agentId, speaker, text, buf);
  }

  cacheTurnWav(agentId: string, speaker: 'user' | 'assistant', text: string, wav: Buffer): boolean {
    if (!text.trim() || !isValidWavBuffer(wav)) return false;
    const filePath = this.turnCachePath(agentId, speaker, text, 'wav');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, wav);
    this.pruneCacheIfNeeded();
    return true;
  }

  readCachedTurnAudio(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
  ): { buffer: Buffer; mimeType: 'audio/mpeg' | 'audio/wav' } | null {
    for (const ext of ['mp3', 'wav'] as const) {
      const filePath = this.turnCachePath(agentId, speaker, text, ext);
      if (!fs.existsSync(filePath)) continue;
      try {
        const stat = fs.statSync(filePath);
        if (Date.now() - stat.mtimeMs > VOICE_CACHE_TTL_MS) {
          fs.unlinkSync(filePath);
          continue;
        }
        const buf = fs.readFileSync(filePath);
        if (ext === 'mp3' && isValidMp3Buffer(buf)) {
          return { buffer: buf, mimeType: 'audio/mpeg' };
        }
        if (ext === 'wav' && isValidWavBuffer(buf)) {
          return { buffer: buf, mimeType: 'audio/wav' };
        }
      } catch {
        // try next format
      }
    }
    return null;
  }

  readCachedTurnWav(agentId: string, speaker: 'user' | 'assistant', text: string): Buffer | null {
    const filePath = this.turnCachePath(agentId, speaker, text, 'wav');
    if (!fs.existsSync(filePath)) return null;
    try {
      const stat = fs.statSync(filePath);
      if (Date.now() - stat.mtimeMs > VOICE_CACHE_TTL_MS) {
        fs.unlinkSync(filePath);
        return null;
      }
      const buf = fs.readFileSync(filePath);
      return isValidWavBuffer(buf) ? buf : null;
    } catch {
      return null;
    }
  }

  private pruneCacheIfNeeded(): void {
    try {
      if (!fs.existsSync(this.db.voiceCacheDir)) return;
      const files: { path: string; size: number; mtimeMs: number }[] = [];
      let totalSize = 0;
      const now = Date.now();
      for (const dir of fs.readdirSync(this.db.voiceCacheDir)) {
        const subDir = path.join(this.db.voiceCacheDir, dir);
        if (!fs.statSync(subDir).isDirectory()) continue;
        for (const fn of fs.readdirSync(subDir)) {
          const full = path.join(subDir, fn);
          const st = fs.statSync(full);
          if (now - st.mtimeMs > VOICE_CACHE_TTL_MS) {
            fs.unlinkSync(full);
            continue;
          }
          totalSize += st.size;
          files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
      if (totalSize > VOICE_CACHE_MAX_BYTES) {
        files.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const f of files) {
          if (totalSize <= VOICE_CACHE_MAX_BYTES * 0.8) break;
          fs.unlinkSync(f.path);
          totalSize -= f.size;
        }
      }
    } catch {
      // ignore pruning errors
    }
  }

  replayTurn(params: {
    agentId: string;
    speaker: 'user' | 'assistant';
    text: string;
    voice?: unknown;
    callId?: string;
  }): {
    ok: true;
    audioBase64: string;
    audio: string;
    mimeType: 'audio/mpeg' | 'audio/wav';
    source: 'cache' | 'tts';
    durationMs: number;
  } {
    const trimmed = params.text.trim();
    if (!trimmed) {
      throw new HttpError(400, 'text is required');
    }
    const cached = this.readCachedTurnAudio(params.agentId, params.speaker, trimmed);
    if (cached) {
      const b64 = cached.buffer.toString('base64');
      const durationMs =
        cached.mimeType === 'audio/mpeg'
          ? estimateMp3DurationMs(cached.buffer, trimmed)
          : estimateWavDurationMs(cached.buffer);
      return {
        ok: true,
        audioBase64: b64,
        audio: b64,
        mimeType: cached.mimeType,
        source: 'cache',
        durationMs,
      };
    }

    if (params.speaker === 'user') {
      throw new HttpError(404, 'Audio cache expired', undefined, {
        ok: false,
        error: 'Audio cache expired',
        code: 'cache_expired',
      });
    }

    const agent = this.db.getAgentRecord(params.agentId);
    const resolvedVoice = normalizeVoicePreference(params.voice, normalizeVoicePreference(agent?.voice));
    const { wav, durationMs } = synthesizeDemoWav(trimmed, resolvedVoice);
    this.cacheTurnWav(params.agentId, 'assistant', trimmed, wav);
    const b64 = wav.toString('base64');
    return {
      ok: true,
      audioBase64: b64,
      audio: b64,
      mimeType: 'audio/wav',
      source: 'tts',
      durationMs,
    };
  }

  async replayTurnAsync(params: {
    agentId: string;
    speaker: 'user' | 'assistant';
    text: string;
    voice?: unknown;
    callId?: string;
  }): Promise<{
    ok: true;
    audioBase64: string;
    audio: string;
    mimeType: 'audio/mpeg' | 'audio/wav';
    source: 'cache' | 'tts';
    durationMs: number;
  }> {
    const trimmed = params.text.trim();
    if (!trimmed) {
      throw new HttpError(400, 'text is required');
    }
    const cached = this.readCachedTurnAudio(params.agentId, params.speaker, trimmed);
    if (cached) {
      const b64 = cached.buffer.toString('base64');
      const durationMs =
        cached.mimeType === 'audio/mpeg'
          ? estimateMp3DurationMs(cached.buffer, trimmed)
          : estimateWavDurationMs(cached.buffer);
      return {
        ok: true,
        audioBase64: b64,
        audio: b64,
        mimeType: cached.mimeType,
        source: 'cache',
        durationMs,
      };
    }

    if (params.speaker === 'user') {
      throw new HttpError(404, 'Audio cache expired', undefined, {
        ok: false,
        error: 'Audio cache expired',
        code: 'cache_expired',
      });
    }

    const agent = this.db.getAgentRecord(params.agentId);
    const resolvedVoice = normalizeVoicePreference(params.voice, normalizeVoicePreference(agent?.voice));
    const synth = await synthesizeSpeechAudio({
      text: trimmed,
      voice: resolvedVoice.voiceId,
      speed: resolvedVoice.speed,
      dataDir: this.db.dataDir,
      fetchImpl: this.fetchImpl,
    });
    const mimeType: 'audio/mpeg' | 'audio/wav' =
      synth.contentType.includes('mpeg') || synth.contentType.includes('mp3') ? 'audio/mpeg' : 'audio/wav';
    this.cacheTurnAudio(params.agentId, 'assistant', trimmed, synth.buffer, mimeType);
    const durationMs =
      mimeType === 'audio/mpeg'
        ? estimateMp3DurationMs(synth.buffer, trimmed, resolvedVoice.speed)
        : estimateWavDurationMs(synth.buffer);
    const b64 = synth.buffer.toString('base64');
    return {
      ok: true,
      audioBase64: b64,
      audio: b64,
      mimeType,
      source: 'tts',
      durationMs,
    };
  }

  /* ----------------------- Call Receipt Persistence ----------------------- */

  recordVoiceCall(params: {
    agentId: string;
    userId: string;
    callId?: string;
    startedAtMs?: number;
    endedAtMs?: number;
    durationMs?: number;
    turns?: VoiceCallTurnRecord[];
    summary?: string;
    ending?: string;
    audioBase64?: string;
    dedupeWindowMs?: number;
  }): { ok: true; callId: string; entryId: string; deduplicated: boolean } {
    const now = Date.now();
    const dedupeWindowMs =
      params.dedupeWindowMs !== undefined && Number.isFinite(params.dedupeWindowMs)
        ? Math.max(0, params.dedupeWindowMs)
        : VOICE_CALL_DEDUPE_WINDOW_MS;
    const requestedCallId = params.callId?.trim() || undefined;
    const incomingStartedAtMs =
      params.startedAtMs !== undefined && Number.isFinite(params.startedAtMs) ? params.startedAtMs : undefined;
    const incomingEndedAtMs =
      params.endedAtMs !== undefined && Number.isFinite(params.endedAtMs) ? params.endedAtMs : now;
    const incomingDurationMs =
      params.durationMs !== undefined && Number.isFinite(params.durationMs)
        ? Math.max(0, Math.round(params.durationMs))
        : undefined;
    const incomingTurns: VoiceCallTurnRecord[] = Array.isArray(params.turns)
      ? params.turns.map(receiptTurn)
      : [];
    const incomingSummary = params.summary?.trim() || undefined;
    const incomingEnding = params.ending?.trim() || undefined;

    const tx = this.db.db.transaction(() => {
      type ExistingVoiceCallRow = {
        id: string;
        agent_id: string;
        user_id: string;
        started_at_ms: number;
        ended_at_ms: number | null;
        duration_ms: number;
        status: string;
        turns_json: string;
        summary: string;
        receipt_entry_id: string | null;
        created_at_ms: number;
      };

      let existing: ExistingVoiceCallRow | undefined;

      // 1. Exact callId match for this agent
      if (requestedCallId) {
        const byId = this.db.db
          .prepare('SELECT * FROM voice_calls WHERE id = ? AND agent_id = ?')
          .get(requestedCallId, params.agentId) as ExistingVoiceCallRow | undefined;
        if (byId) existing = byId;
      }

      // 2. Active WS call match for same (agentId, userId) when recordVoiceCall races ahead of WS close
      let activeBoundCallId: string | undefined;
      let activeBoundStartedAt: number | undefined;
      if (!existing) {
        const activeCall = this.activeCallsByAgent.get(params.agentId);
        if (
          activeCall &&
          activeCall.userId === params.userId &&
          Math.abs(incomingEndedAtMs - now) <= dedupeWindowMs
        ) {
          activeBoundCallId = activeCall.callId;
          activeBoundStartedAt = activeCall.startedAt;
          const byActiveId = this.db.db
            .prepare('SELECT * FROM voice_calls WHERE id = ? AND agent_id = ?')
            .get(activeCall.callId, params.agentId) as ExistingVoiceCallRow | undefined;
          if (byActiveId) existing = byActiveId;
        }
      }

      // 3. Same (agentId, userId) ended within dedupeWindowMs (default 10s)
      if (!existing && dedupeWindowMs > 0) {
        const recent = this.db.db
          .prepare(
            `SELECT * FROM voice_calls
             WHERE agent_id = ?
               AND user_id = ?
               AND ended_at_ms IS NOT NULL
               AND ABS(ended_at_ms - ?) <= ?
             ORDER BY ended_at_ms DESC, created_at_ms DESC
             LIMIT 1`,
          )
          .get(params.agentId, params.userId, incomingEndedAtMs, dedupeWindowMs) as ExistingVoiceCallRow | undefined;
        if (recent) existing = recent;
      }

      // Resolve canonical callId (guard against cross-agent primary key collisions)
      let callId = existing?.id ?? activeBoundCallId ?? requestedCallId ?? `vcall-${uuid().slice(0, 12)}`;
      if (!existing) {
        const collision = this.db.db
          .prepare('SELECT agent_id FROM voice_calls WHERE id = ?')
          .get(callId) as { agent_id: string } | undefined;
        if (collision && collision.agent_id !== params.agentId) {
          callId = `vcall-${uuid().slice(0, 12)}`;
        }
      }

      let existingTurns: VoiceCallTurnRecord[] = [];
      if (existing) {
        try {
          const parsed = JSON.parse(String(existing.turns_json ?? '[]'));
          if (Array.isArray(parsed)) existingTurns = parsed as VoiceCallTurnRecord[];
        } catch {
          existingTurns = [];
        }
      }

      const turns = existing ? mergeVoiceCallTurns(existingTurns, incomingTurns) : incomingTurns;

      // Optionally cache audioBase64 if provided for the last turn
      if (typeof params.audioBase64 === 'string' && params.audioBase64.trim() && turns.length > 0) {
        try {
          const buf = Buffer.from(params.audioBase64.trim(), 'base64');
          const lastTurn = turns[turns.length - 1]!;
          if (isValidWavBuffer(buf) && lastTurn.text) {
            this.cacheTurnWav(params.agentId, lastTurn.speaker, lastTurn.text, buf);
            lastTurn.hasCachedAudio = true;
          }
        } catch {
          // ignore invalid base64
        }
      }

      const startedAtMs = existing
        ? incomingStartedAtMs !== undefined
          ? Math.min(existing.started_at_ms, incomingStartedAtMs)
          : existing.started_at_ms
        : (incomingStartedAtMs ?? activeBoundStartedAt ?? now);

      const endedAtMs = existing
        ? existing.ended_at_ms !== null
          ? params.endedAtMs !== undefined && Number.isFinite(params.endedAtMs)
            ? Math.max(existing.ended_at_ms, params.endedAtMs)
            : existing.ended_at_ms
          : incomingEndedAtMs
        : incomingEndedAtMs;

      const computedDuration =
        incomingDurationMs !== undefined
          ? incomingDurationMs
          : Math.max(0, endedAtMs - startedAtMs);
      const durationMs = existing
        ? Math.max(existing.duration_ms ?? 0, computedDuration)
        : computedDuration;

      const autoSummary =
        turns.length > 0
          ? `Voice call (${turns.length} turn${turns.length === 1 ? '' : 's'})`
          : `Voice call (${Math.max(1, Math.round(durationMs / 1000))}s)`;
      const existingSummary = existing?.summary?.trim() || undefined;
      const summary =
        incomingSummary ??
        (existingSummary && !isAutoVoiceSummary(existingSummary) ? existingSummary : autoSummary);

      const existingTranscript = existing?.receipt_entry_id
        ? this.db.getTranscriptEntry(params.agentId, existing.receipt_entry_id)
        : null;
      const existingEndingRaw =
        existingTranscript && typeof (existingTranscript as Record<string, unknown>).ending === 'string'
          ? ((existingTranscript as Record<string, unknown>).ending as string)
          : undefined;
      const ending = incomingEnding ?? existingEndingRaw;

      const entryId = existingTranscript?.id ?? existing?.receipt_entry_id ?? `vcall-rcpt-${uuid().slice(0, 12)}`;
      const callPayload: Record<string, unknown> = {
        callId,
        startedAtMs,
        endedAtMs,
        durationMs,
        turns,
        summary,
        ...(ending ? { ending } : {}),
      };
      const baseReceipt = {
        kind: 'voice-call' as const,
        id: entryId,
        callId,
        startedAtMs,
        endedAtMs,
        durationMs,
        turns,
        summary,
        ...(ending ? { ending } : {}),
        call: callPayload,
        message: {
          type: 'voice-call-receipt' as const,
          ...callPayload,
        },
        timestampMs: existingTranscript?.timestampMs ?? endedAtMs,
      };

      const receiptEntry = existingTranscript
        ? this.db.updateTranscriptEntry(params.agentId, {
            ...existingTranscript,
            ...baseReceipt,
            seq: existingTranscript.seq,
          })
        : this.db.appendTranscriptEntry(params.agentId, baseReceipt);
      const eventType: 'appended' | 'updated' = existingTranscript ? 'updated' : 'appended';

      this.db.db
        .prepare(
          `INSERT INTO voice_calls (id, agent_id, user_id, started_at_ms, ended_at_ms, duration_ms, status, turns_json, summary, receipt_entry_id, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             started_at_ms = excluded.started_at_ms,
             ended_at_ms = excluded.ended_at_ms,
             duration_ms = excluded.duration_ms,
             status = 'completed',
             turns_json = excluded.turns_json,
             summary = excluded.summary,
             receipt_entry_id = excluded.receipt_entry_id`,
        )
        .run(
          callId,
          params.agentId,
          existing?.user_id ?? params.userId,
          startedAtMs,
          endedAtMs,
          durationMs,
          JSON.stringify(turns),
          summary,
          entryId,
          existing?.created_at_ms ?? now,
        );

      const updated = this.db.updateAgentFields(params.agentId, { lastActivityAtMs: endedAtMs });
      return {
        callId,
        entryId,
        deduplicated: Boolean(existing),
        receiptEntry,
        eventType,
        updated,
      };
    });

    const result = tx();
    const agent = this.db.getAgentRecord(params.agentId);
    const ownerUserId = agent?.ownerUserId ?? params.userId;

    this.bus?.publish(
      'transcript',
      { type: result.eventType, agentId: params.agentId, entry: result.receiptEntry },
      { ownerUserId, agentId: params.agentId },
    );
    if (result.updated) {
      this.bus?.publish(
        'agent-upserted',
        { activeAgentId: params.agentId, agent: this.db.toAgentSummary(result.updated, false) },
        { ownerUserId: result.updated.ownerUserId, agentId: params.agentId },
      );
    }

    return { ok: true, callId: result.callId, entryId: result.entryId, deduplicated: result.deduplicated };
  }

  /* --------------------------- Realtime WebSocket --------------------------- */

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (originHeader && !resolveAllowedCorsOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const protoHeader = req.headers['sec-websocket-protocol'] ?? '';
    const protocols = protoHeader
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const secretProto = protocols.find((p) => p.startsWith('xai-client-secret.'));
    if (!secretProto) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const secret = secretProto.slice('xai-client-secret.'.length);
    const session = this.pending.get(secret);
    if (!session || session.expiresAtMs <= Date.now()) {
      this.pending.delete(secret);
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    this.pending.delete(secret);

    const deviceKey = session.deviceId ?? session.userId;
    const existingCall = this.activeCallsByDevice.get(deviceKey);
    if (existingCall) {
      this.activeCallsByDevice.delete(deviceKey);
      try {
        existingCall.ws.close(1012, 'replaced by reconnect');
      } catch {
        // ignore
      }
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.onConnected(ws, session, deviceKey, secretProto);
    });
  }

  notifyMainThreadEvent(notice: {
    agentId: string;
    userId: string;
    kind: 'approval-needed' | 'task-completed' | 'task-failed';
    summary: string;
    subagentId?: string;
    origin?: 'voice' | 'main';
  }): void {
    const active = this.activeCallsByAgent.get(notice.agentId);
    if (!active || active.userId !== notice.userId || active.ws.readyState !== active.ws.OPEN) {
      return;
    }
    active.onMainThreadNotice?.({
      kind: notice.kind,
      summary: notice.summary,
      ...(notice.subagentId ? { subagentId: notice.subagentId } : {}),
      ...(notice.origin ? { origin: notice.origin } : {}),
    });
  }

  private onConnected(ws: WebSocket, session: PendingVoiceSession, deviceKey: string, _proto: string): void {
    const callId = session.callId || `vcall-${uuid().slice(0, 12)}`;
    const startedAt = Date.now();
    const activeCall: ActiveAgentCall = {
      callId,
      agentId: session.agentId,
      userId: session.userId,
      startedAt,
      ws,
      voice: session.voice,
      onTransferred: (nextId) => {
        activeCall.sidecar = undefined;
        session.agentId = nextId;
      },
    };
    this.activeCallsByDevice.set(deviceKey, { callId, agentId: session.agentId, startedAt, ws });
    this.activeCallsByAgent.set(session.agentId, activeCall);

    startVoiceSession(session, activeCall, {
      db: this.db,
      kernel: this.kernel,
      processVoiceTurn: this.processVoiceTurn,
      speakSystemNotice: this.speakSystemNotice,
      transfer: (toAgentId, reason, turns) => {
        this.transferActiveCall({
          callId,
          userId: session.userId,
          fromAgentId: session.agentId,
          toAgentId,
          reason,
          turns: turns.map(receiptTurn),
        });
      },
      onClose: (callTurns, callEnding) => {
        const cur = this.activeCallsByDevice.get(deviceKey);
        if (cur?.callId === callId) this.activeCallsByDevice.delete(deviceKey);
        const ag = this.activeCallsByAgent.get(session.agentId);
        if (ag?.callId === callId) this.activeCallsByAgent.delete(session.agentId);

        const endedAtMs = Date.now();
        const durationMs = Math.max(0, endedAtMs - startedAt);
        if (callTurns.length > 0) {
          try {
            if (this.db.getAgentRecord(session.agentId)) {
              this.recordVoiceCall({
                agentId: session.agentId,
                userId: session.userId,
                callId,
                startedAtMs: startedAt,
                endedAtMs,
                durationMs,
                turns: callTurns,
                ...(callEnding ? { ending: callEnding } : {}),
              });
            }
          } catch {
            // ignore if DB already closed during shutdown
          }
        }
      },
    });
  }

  transferCallForAgent(params: {
    fromAgentId: string;
    userId: string;
    toAgentId?: string;
    toAgentName?: string;
    reason?: string;
  }): {
    ok: boolean;
    error?: string;
    callId?: string;
    fromAgentId?: string;
    toAgentId?: string;
    toAgentName?: string;
    handoffGreeting?: string;
  } {
    const active = this.activeCallsByAgent.get(params.fromAgentId);
    if (!active) {
      return { ok: false, error: 'No active voice call for this bot' };
    }
    const candidates = this.db
      .listAgentRecordsForUser(params.userId, 'member')
      .filter((a) => !a.isGroup);
    const idNeedle = typeof params.toAgentId === 'string' ? params.toAgentId.trim() : '';
    const nameNeedle = typeof params.toAgentName === 'string' ? params.toAgentName.trim().toLowerCase() : '';
    const target = idNeedle
      ? candidates.find((a) => a.id === idNeedle)
      : nameNeedle
        ? candidates.find((a) => a.name.toLowerCase() === nameNeedle)
        : undefined;
    if (!target) {
      return { ok: false, error: `Target bot not found: ${idNeedle || params.toAgentName || '(empty)'}` };
    }
    if (target.id === params.fromAgentId) {
      return { ok: false, error: 'Cannot transfer a voice call to the same bot' };
    }
    const out = this.transferActiveCall({
      callId: active.callId,
      userId: params.userId,
      fromAgentId: params.fromAgentId,
      toAgentId: target.id,
      toAgentName: target.name,
      reason: params.reason,
    });
    return {
      ok: true,
      callId: active.callId,
      fromAgentId: params.fromAgentId,
      toAgentId: target.id,
      toAgentName: target.name,
      handoffGreeting: out.handoffGreeting,
    };
  }

  endCallForAgent(params: {
    agentId: string;
    userId: string;
    reason?: string;
    farewell?: string;
  }): {
    ok: boolean;
    error?: string;
    callId?: string;
    agentId?: string;
    ending?: string;
    reason?: string;
  } {
    const reason =
      typeof params.reason === 'string' && params.reason.trim()
        ? params.reason.trim().slice(0, 240)
        : undefined;
    const farewell =
      typeof params.farewell === 'string' && params.farewell.trim()
        ? stripMarkdownForSpeech(params.farewell).trim().slice(0, 600)
        : undefined;
    const caller = this.db.getUserById(params.userId);
    const isAdmin = caller?.role === 'admin';

    const active = this.activeCallsByAgent.get(params.agentId);
    if (active) {
      if (!isAdmin && active.userId !== params.userId) {
        return { ok: false, error: 'Access denied to active voice call' };
      }
      if (active.onEndRequested) {
        active.onEndRequested({ reason, farewell });
      } else {
        if (active.ws.readyState === active.ws.OPEN) {
          try {
            active.ws.send(
              JSON.stringify({
                event_id: uuid(),
                type: 'voice.ended',
                callId: active.callId,
                agentId: params.agentId,
                endedBy: 'agent',
                ...(reason ? { reason } : {}),
                waitForPlayback: false,
              }),
            );
          } catch {
            // ignore closed socket
          }
          try {
            active.ws.close?.(1000, reason ? `Ended by assistant: ${reason}`.slice(0, 120) : 'Ended by assistant');
          } catch {
            // ignore close error
          }
        }
      }
      return {
        ok: true,
        callId: active.callId,
        agentId: params.agentId,
        ending: 'agent-ended',
        ...(reason ? { reason } : {}),
      };
    }

    const now = Date.now();
    this.pruneExpiredIncomingCalls(now);
    for (const inc of this.incomingCallsById.values()) {
      if (
        inc.agentId === params.agentId &&
        inc.status === 'ringing' &&
        inc.expiresAtMs > now &&
        (isAdmin || inc.userId === params.userId)
      ) {
        this.cancelIncomingCall(inc.callId, inc.userId);
        return {
          ok: true,
          callId: inc.callId,
          agentId: params.agentId,
          ending: 'cancelled',
          ...(reason ? { reason } : {}),
        };
      }
    }

    return { ok: false, error: 'No active voice call for this bot' };
  }

  closeAll(): void {
    for (const t of this.incomingCallTimers.values()) {
      clearTimeout(t);
    }
    this.incomingCallTimers.clear();
    this.incomingCallsById.clear();
    this.pending.clear();
    for (const c of this.activeCallsByDevice.values()) {
      c.ws.close(1001, 'server shutting down');
    }
    this.activeCallsByDevice.clear();
    this.activeCallsByAgent.clear();
    this.wss.close();
  }
}
