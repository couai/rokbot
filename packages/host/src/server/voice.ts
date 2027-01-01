import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';
import type { EventBus } from '../events/bus.js';
import type { PushDispatcher } from '../notifications/push.js';
import type { AgentKernel } from '../kernel/kernel.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { notFound } from '../util/http.js';
import { readSpeechConfig, readVoiceConfig } from './external-services.js';
import type { ActiveAgentCall, PendingVoiceSession, VoiceCallTurnRecord } from './voice-call-types.js';
import { startVoiceSession } from './voice-session.js';
import { VoiceSentenceChunker } from './voice-stream-audio.js';
import { resolveTtsEndpointUrl, stripMarkdownForSpeech, type NormalizedVoicePreference } from './voice-synthesis.js';
import { createVoiceTurnProcessor, type VoiceTurnProcessor } from './voice-turn.js';
import {
  IncomingVoiceCalls,
  type IncomingVoiceCall,
  type InitiateIncomingCallParams,
  type RespondToIncomingCallParams,
} from './voice/incoming-calls.js';
import { receiptTurn } from './voice/playback-turns.js';
import { VoiceCallReceipts, type RecordVoiceCallParams, type VoiceCallRecord } from './voice/receipts.js';
import { VoiceReplay, type ReplayTurnParams, type ReplayedTurn } from './voice/replay.js';
import { createVoiceSession, type CreateVoiceSessionParams } from './voice/sessions.js';
import { AudioStreamTicketStore, type AudioStreamTicketEntry } from './voice/stream-tickets.js';
import { requestVoiceHangup, VoiceSockets, type MainThreadNotice } from './voice/websocket.js';

export type { AudioStreamTicketEntry, IncomingVoiceCall, VoiceCallRecord };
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
  synthesizeSpeechRawStreamAudio,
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

const voiceGatewayByDb = new WeakMap<HostDatabase, VoiceGateway>();
const voiceGatewayByBus = new WeakMap<EventBus, VoiceGateway>();

export function getVoiceGatewayForDb(db: HostDatabase): VoiceGateway | undefined {
  return voiceGatewayByDb.get(db);
}

export function getVoiceGatewayForBus(bus: EventBus): VoiceGateway | undefined {
  return voiceGatewayByBus.get(bus);
}

export class VoiceGateway {
  private readonly pending = new Map<string, PendingVoiceSession>();
  private readonly activeCallsByAgent = new Map<string, ActiveAgentCall>();
  private readonly sockets: VoiceSockets;
  private readonly incomingCalls: IncomingVoiceCalls;
  private readonly receipts: VoiceCallReceipts;
  private readonly replay: VoiceReplay;
  private readonly streamTickets = new AudioStreamTicketStore();

  private readonly processVoiceTurn: VoiceTurnProcessor['processVoiceTurn'];
  private readonly speakSystemNotice: VoiceTurnProcessor['speakSystemNotice'];

  constructor(
    private readonly db: HostDatabase,
    private readonly bus?: EventBus,
    private readonly kernel?: AgentKernel,
    private readonly fetchImpl?: FetchLike,
    push?: PushDispatcher,
  ) {
    voiceGatewayByDb.set(db, this);
    if (bus) {
      voiceGatewayByBus.set(bus, this);
    }
    this.sockets = new VoiceSockets(this.pending, this.activeCallsByAgent, db);
    this.replay = new VoiceReplay(db, fetchImpl);
    this.receipts = new VoiceCallReceipts(
      db, this.activeCallsByAgent, (...args) => this.cacheTurnWav(...args), bus,
    );
    this.incomingCalls = new IncomingVoiceCalls(
      db,
      this.activeCallsByAgent,
      (params) => this.recordVoiceCall(params),
      bus,
      push,
      fetchImpl,
      (agentId) => {
        const maybe = kernel as { isDemoVoiceRoute?: (id: string) => boolean } | undefined;
        return typeof maybe?.isDemoVoiceRoute === 'function'
          ? maybe.isDemoVoiceRoute(agentId)
          : Boolean(kernel?.isDemoLlmMode());
      },
    );
    const processor = createVoiceTurnProcessor({
      db, kernel, bus, fetchImpl,
      cacheTurnAudio: (...args) => this.cacheTurnAudio(...args),
      cacheTurnWav: (...args) => this.cacheTurnWav(...args),
    });
    this.processVoiceTurn = processor.processVoiceTurn;
    this.speakSystemNotice = processor.speakSystemNotice;
  }

  hasActiveCallForUser(userId: string): boolean {
    return this.incomingCalls.hasActiveCallForUser(userId);
  }

  getActiveIncomingCallForUser(userId: string): IncomingVoiceCall | null {
    return this.incomingCalls.getActiveIncomingCallForUser(userId);
  }

  initiateIncomingCall(params: InitiateIncomingCallParams) {
    return this.incomingCalls.initiateIncomingCall(params);
  }

  respondToIncomingCall(params: RespondToIncomingCallParams) {
    return this.incomingCalls.respondToIncomingCall(params);
  }

  cancelIncomingCall(callId: string, userId?: string): boolean {
    return this.incomingCalls.cancelIncomingCall(callId, userId);
  }

  createSession(params: CreateVoiceSessionParams) {
    return createVoiceSession(params, this.db, this.pending, this.incomingCalls, this.kernel);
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

    this.sockets.transfer({
      callId: params.callId,
      fromAgentId: params.fromAgentId,
      toAgentId: params.toAgentId,
      targetName,
      handoffGreeting,
    });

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
      activeSessions: this.sockets.activeSessionCount,
    };
  }

  updateActiveSessionVoice(agentId: string, voice: NormalizedVoicePreference): boolean {
    return this.sockets.updateActiveSessionVoice(agentId, voice);
  }

  getLatestCallRecord(agentId: string): VoiceCallRecord | null {
    return this.receipts.getLatestCallRecord(agentId);
  }

  getCallForAgent(agentId: string) {
    const call = this.activeCallsByAgent.get(agentId);
    const lastCall = this.getLatestCallRecord(agentId);
    return call
      ? { active: true, callId: call.callId, startedAt: call.startedAt, lastCall }
      : { active: false, lastCall };
  }

  cacheTurnAudio(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
    buf: Buffer,
    mimeType = 'audio/mpeg',
  ): boolean {
    return this.replay.cacheTurnAudio(agentId, speaker, text, buf, mimeType);
  }

  cacheTurnWav(agentId: string, speaker: 'user' | 'assistant', text: string, wav: Buffer): boolean {
    return this.replay.cacheTurnWav(agentId, speaker, text, wav);
  }

  readCachedTurnAudio(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
  ): { buffer: Buffer; mimeType: 'audio/mpeg' | 'audio/wav' } | null {
    return this.replay.readCachedTurnAudio(agentId, speaker, text);
  }

  readCachedTurnWav(agentId: string, speaker: 'user' | 'assistant', text: string): Buffer | null {
    return this.replay.readCachedTurnWav(agentId, speaker, text);
  }

  replayTurn(params: ReplayTurnParams): ReplayedTurn {
    return this.replay.replayTurn(params);
  }

  replayTurnAsync(params: ReplayTurnParams): Promise<ReplayedTurn> {
    return this.replay.replayTurnAsync(params);
  }

  createSpeechStream(opts: { text: string; voice?: string; speed?: number; userId?: string }) {
    return this.streamTickets.createSpeechStream({
      ...opts,
      dataDir: this.db.dataDir,
      fetchImpl: this.fetchImpl,
    });
  }

  createReplayStream(opts: { agentId: string; speaker: 'user' | 'assistant'; text: string; voice?: unknown; userId?: string }) {
    return this.streamTickets.createReplayStream({
      ...opts,
      replay: this.replay,
      db: this.db,
      fetchImpl: this.fetchImpl,
    });
  }

  createReplayStreamAsync(opts: { agentId: string; speaker: 'user' | 'assistant'; text: string; voice?: unknown; userId?: string }) {
    return this.streamTickets.createReplayStreamAsync({
      ...opts,
      replay: this.replay,
      db: this.db,
      fetchImpl: this.fetchImpl,
    });
  }

  getStreamTicket(ticket: string): AudioStreamTicketEntry | null {
    return this.streamTickets.get(ticket);
  }

  recordVoiceCall(params: RecordVoiceCallParams) {
    return this.receipts.recordVoiceCall(params);
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.sockets.handleUpgrade(req, socket, head, (...args) => this.onConnected(...args));
  }

  notifyMainThreadEvent(notice: MainThreadNotice): void {
    this.sockets.notifyMainThreadEvent(notice);
  }

  private onConnected(ws: WebSocket, session: PendingVoiceSession, deviceKey: string, _proto: string): void {
    const activeCall = this.sockets.register(ws, session, deviceKey);
    const { callId, startedAt } = activeCall;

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
        const ownsCallReceipt = this.sockets.unregister(deviceKey, session.agentId, callId, ws);
        if (!ownsCallReceipt) return;

        const endedAtMs = Date.now();
        const durationMs = Math.max(0, endedAtMs - startedAt);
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
              authoritativeCallId: true,
              ...(callEnding ? { ending: callEnding } : {}),
            });
          }
        } catch {
          // ignore if DB already closed during shutdown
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
      requestVoiceHangup(active, params.agentId, reason, farewell);
      return {
        ok: true,
        callId: active.callId,
        agentId: params.agentId,
        ending: 'agent-ended',
        ...(reason ? { reason } : {}),
      };
    }

    const incomingCallId = this.incomingCalls.cancelForAgent(params.agentId, params.userId, isAdmin);
    if (incomingCallId) {
      return {
        ok: true,
        callId: incomingCallId,
        agentId: params.agentId,
        ending: 'cancelled',
        ...(reason ? { reason } : {}),
      };
    }

    return { ok: false, error: 'No active voice call for this bot' };
  }

  disconnectDevice(deviceId: string): void {
    this.sockets.disconnectDevice(deviceId);
  }

  disconnectUser(userId: string): void {
    this.sockets.disconnectUser(userId);
  }

  closeAll(): void {
    this.streamTickets.closeAll();
    this.incomingCalls.closeAll();
    this.sockets.closeAll();
  }
}
