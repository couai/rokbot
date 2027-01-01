import { raceWithAbort } from '../kernel/engine/index.js';
import { HIDDEN_REPLY_DEDUPE_WINDOW_MS, normalizeReplyTextForRecentDedupe } from '../kernel/turn-delivery.js';
import { uuid } from '../util/ids.js';
import type {
  ActiveAgentCall,
  PendingVoiceSession,
  PregeneratedOpeningAudio,
  VoiceCallTurnRecord,
  VoiceHangupOptions,
} from './voice-call-types.js';
import { VoiceResponse } from './voice-playback.js';
import { createVoiceSessionVision } from './voice-session-vision.js';
import { SAMPLE_RATE, estimateSpokenVoiceDurationMs, normalizeVoicePreference, stripMarkdownForSpeech } from './voice-synthesis.js';
import {
  MAX_IN_MEMORY_CALL_TURNS,
  appendCallTurns,
  type VoiceTurnProcessor,
  type VoiceTurnServices,
} from './voice-turn.js';
import {
  DEFAULT_VAD_ONSET_MS,
  DEFAULT_VAD_SILENCE_MS,
  DEFAULT_VAD_SILENCE_THRESHOLD,
  DEFAULT_VAD_SPEECH_THRESHOLD,
  VAD_FRAME_BYTES,
  computePcm16Rms,
  resolveVadConfigUpdate,
  trimTrailingSilenceFrames,
  type VoiceVadConfig,
} from './voice-vad.js';

const ECHO_FILTER_WINDOW_MS = 18_000;
export const MAX_QUEUED_VOICE_TURNS = 8;
export const VOICE_WS_AUDIO_DROP_BUFFERED_BYTES = 2 * 1024 * 1024;
export const VOICE_WS_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const NON_CRITICAL_AUDIO_EVENT_TYPES = new Set(['response.audio.delta', 'response.audio.mp3']);

interface VoiceSessionServices extends VoiceTurnProcessor, Pick<VoiceTurnServices, 'db' | 'kernel'> {
  transfer(toAgentId: string, reason: string | undefined, turns: VoiceCallTurnRecord[]): void;
  onClose(turns: VoiceCallTurnRecord[], ending?: string): void;
}

function extractVoiceText(msg: Record<string, unknown>): string {
  const item = msg.item && typeof msg.item === 'object' ? (msg.item as Record<string, unknown>) : null;
  if (item) {
    if (Array.isArray(item.content)) {
      const parts: string[] = [];
      for (const part of item.content) {
        if (typeof part === 'string' && part.trim()) {
          parts.push(part.trim());
        } else if (part && typeof part === 'object') {
          const p = part as Record<string, unknown>;
          const txt =
            typeof p.text === 'string'
              ? p.text.trim()
              : typeof p.transcript === 'string'
                ? p.transcript.trim()
                : '';
          if (txt) parts.push(txt);
        }
      }
      if (parts.length > 0) return parts.join(' ').trim();
    }
    if (typeof item.content === 'string' && item.content.trim()) return item.content.trim();
    if (typeof item.text === 'string' && item.text.trim()) return item.text.trim();
    if (typeof item.transcript === 'string' && item.transcript.trim()) return item.transcript.trim();
  }
  if (typeof msg.text === 'string' && msg.text.trim()) return msg.text.trim();
  if (typeof msg.transcript === 'string' && msg.transcript.trim()) return msg.transcript.trim();
  return '';
}

// All microphone, playback and queue state is scoped to this WebSocket.
export function startVoiceSession(
  session: PendingVoiceSession,
  activeCall: ActiveAgentCall,
  services: VoiceSessionServices,
): void {
  const { callId, ws } = activeCall;
  const { db, kernel } = services;
  let closedHandled = false;
  let displaced = false;
  let sessionHalted = false;
  let onBackpressureHalt: (() => void) | null = null;
  const sendEvent = (type: string, payload: Record<string, unknown> = {}) => {
    if (displaced || closedHandled || sessionHalted || ws.readyState !== ws.OPEN) return;
    const buffered = typeof ws.bufferedAmount === 'number' && Number.isFinite(ws.bufferedAmount) ? ws.bufferedAmount : 0;
    if (buffered >= VOICE_WS_MAX_BUFFERED_BYTES) {
      sessionHalted = true;
      onBackpressureHalt?.();
      try {
        ws.close(1013, 'Slow consumer backpressure');
      } catch {
        try {
          ws.terminate?.();
        } catch {
          // ignore
        }
      }
      return;
    }
    if (buffered >= VOICE_WS_AUDIO_DROP_BUFFERED_BYTES && NON_CRITICAL_AUDIO_EVENT_TYPES.has(type)) {
      return;
    }
    try {
      ws.send(JSON.stringify({ event_id: uuid(), type, ...payload }));
    } catch {
      // Ignore send errors on closing/broken sockets
    }
  };

  let vadConfig: VoiceVadConfig = {
    vadEnabled: true,
    speechThreshold: DEFAULT_VAD_SPEECH_THRESHOLD,
    silenceThreshold: DEFAULT_VAD_SILENCE_THRESHOLD,
    onsetMs: DEFAULT_VAD_ONSET_MS,
    silenceMs: DEFAULT_VAD_SILENCE_MS,
  };

  const formatTurnDetection = () =>
    vadConfig.vadEnabled
      ? {
          type: 'server_vad',
          threshold: vadConfig.speechThreshold,
          silence_threshold: vadConfig.silenceThreshold,
          onset_ms: vadConfig.onsetMs,
          silence_duration_ms: vadConfig.silenceMs,
        }
      : null;

  sendEvent('session.created', {
    session: {
      id: callId,
      callId,
      voice: activeCall.voice.voiceId,
      speed: activeCall.voice.speed,
      ...(activeCall.voice.language ? { language: activeCall.voice.language } : {}),
      audio: {
        input: { format: { type: 'audio/pcm', rate: SAMPLE_RATE } },
        output: { format: { type: 'audio/pcm', rate: SAMPLE_RATE } },
      },
      turn_detection: formatTurnDetection(),
      capabilities: {
        offerTransfer: true,
        offerCancelTask: true,
        offerEndCall: true,
        liveScreenVision: true,
      },
    },
  });
  sendEvent('conversation.created', { conversation: { id: `conv-${session.agentId}` } });

  const vision = createVoiceSessionVision(session, activeCall, kernel, sendEvent);

  let speechChunks = 0;
  let userPcmBuffers: Buffer[] = [];
  let userPcmBytes = 0;
  let preRollFrames: Buffer[] = [];
  const PRE_ROLL_FRAMES = 18; // 360ms pre-onset ring buffer at 20ms/frame
  const POST_PLAYBACK_ECHO_COOLDOWN_MS = 350;
  const MAX_USER_PCM_BYTES = 6000 * VAD_FRAME_BYTES;
  let postPlaybackCooldownUntilMs = 0;
  let bargeInCaptureActive = false;
  let bargeInCaptureStartedAtMs = 0;
  let bargeInCaptureBuffers: Buffer[] = [];
  let bargeInCaptureBytes = 0;
  const BARGE_IN_CAPTURE_MAX_MS = 4_000;
  const BARGE_IN_CAPTURE_MAX_BYTES = (BARGE_IN_CAPTURE_MAX_MS * SAMPLE_RATE * 2) / 1000;
  const cancelledOutputItemIds = new Set<string>();
  let suppressPlaybackDoneUntilNextResponse = false;
  let inSpeech = false;
  let speechAccumMs = 0;
  let silenceAccumMs = 0;
  let candidateStartMs = 0;
  let totalBufferMs = 0;
  let turnCounter = 1;
  let currentTurnItemId = `item-${callId}-${turnCounter}`;
  let pendingAutoCommitDedup = false;
  let lastAutoCommittedItemId: string | null = null;
  let activeResponse: VoiceResponse | null = null;
  let latestOutput: VoiceResponse | null = null;
  const pendingQueuedResponses: VoiceResponse[] = [];
  const outputs = new Map<string, VoiceResponse>();

  const recordCancelledOutputItemId = (id: string | undefined) => {
    const clean = id?.trim();
    if (!clean) return;
    cancelledOutputItemIds.add(clean);
    if (cancelledOutputItemIds.size > 32) {
      const oldest = cancelledOutputItemIds.values().next().value;
      if (oldest) cancelledOutputItemIds.delete(oldest);
    }
  };

  const beginBargeInAudioCapture = (itemId?: string) => {
    postPlaybackCooldownUntilMs = 0;
    pendingAutoCommitDedup = false;
    suppressPlaybackDoneUntilNextResponse = true;
    recordCancelledOutputItemId(itemId);
    if (activeResponse?.outItemId) {
      recordCancelledOutputItemId(activeResponse.outItemId);
    }
    if (!inSpeech && !bargeInCaptureActive) {
      bargeInCaptureActive = true;
      bargeInCaptureStartedAtMs = Date.now();
      bargeInCaptureBuffers = preRollFrames.slice();
      bargeInCaptureBytes = bargeInCaptureBuffers.reduce((acc, b) => acc + b.length, 0);
    }
  };

  const setActiveResponseState = (next: VoiceResponse | null) => {
    if (next) {
      if (closedHandled || displaced || sessionHalted) {
        next.interrupt();
        return;
      }
      latestOutput = next;
      outputs.set(next.outItemId, next);
      if (outputs.size > 32) outputs.delete(outputs.keys().next().value!);
      suppressPlaybackDoneUntilNextResponse = false;
    }
    activeResponse = next;
  };

  const callTurns: VoiceCallTurnRecord[] = activeCall.liveTurns
    ? activeCall.liveTurns.slice(-MAX_IN_MEMORY_CALL_TURNS)
    : [];
  activeCall.liveTurns = callTurns;
  let callEnding: string | undefined;
  let pendingHangup: {
    reason?: string;
    afterItemId?: string;
    timer: ReturnType<typeof setTimeout> | null;
    closing: boolean;
  } | null = null;
  const clearPendingHangupTimer = () => {
    if (pendingHangup?.timer) {
      clearTimeout(pendingHangup.timer);
      pendingHangup.timer = null;
    }
  };
  const closeCallCleanly = (closeReason = 'Ended by assistant') => {
    clearPendingHangupTimer();
    if (closedHandled) return;
    if (ws.readyState === ws.OPEN) {
      try {
        ws.close(1000, closeReason.slice(0, 120));
      } catch {
        // ignore close errors
      }
    }
  };
  const scheduleGracefulHangup = (opts: VoiceHangupOptions) => {
    if (closedHandled || displaced) return;
    const reason = opts.reason?.trim() ? opts.reason.trim().slice(0, 240) : undefined;
    callEnding = 'agent-ended';
    if (pendingHangup) {
      if (reason) pendingHangup.reason = reason;
      return;
    }
    const spokenFloorMs = opts.spokenText
      ? estimateSpokenVoiceDurationMs(opts.spokenText, activeCall.voice.speed)
      : 0;
    const effectiveAudioMs = opts.waitForPlayback
      ? Math.max(opts.estimatedAudioMs ?? 0, spokenFloorMs)
      : 0;
    const fallbackMs = opts.waitForPlayback
      ? Math.min(60_000, Math.max(1_800, Math.round(effectiveAudioMs * 1.5 + 2_500)))
      : 150;
    const timer = setTimeout(() => {
      closeCallCleanly(reason ? `Ended by assistant: ${reason}` : 'Ended by assistant');
    }, fallbackMs);
    timer.unref?.();
    pendingHangup = {
      ...(reason ? { reason } : {}),
      ...(opts.afterItemId ? { afterItemId: opts.afterItemId } : {}),
      timer,
      closing: false,
    };
    sendEvent('voice.ended', {
      callId,
      agentId: session.agentId,
      endedBy: 'agent',
      ...(reason ? { reason } : {}),
      waitForPlayback: opts.waitForPlayback,
      ...(effectiveAudioMs > 0 ? { estimatedAudioMs: effectiveAudioMs } : {}),
      ...(opts.afterItemId ? { item_id: opts.afterItemId } : {}),
    });
  };

  let lastAssistantEchoContext: { text: string; atMs: number } | null = null;

  function onAssistantSpoken(spokenText: string): void {
    if (spokenText.trim()) {
      lastAssistantEchoContext = { text: spokenText.trim(), atMs: Date.now() };
    }
  }

  function getRecentAssistantEcho(): string | null {
    return lastAssistantEchoContext && Date.now() - lastAssistantEchoContext.atMs <= ECHO_FILTER_WINDOW_MS
      ? lastAssistantEchoContext.text
      : null;
  }

  const speakSystemNotice = (text: string, pregen?: PregeneratedOpeningAudio) =>
    services.speakSystemNotice(session, activeCall, sendEvent, text, callTurns, setActiveResponseState, onAssistantSpoken, pregen);

  let turnQueue: Promise<void> = Promise.resolve();
  let openingLineTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelOpeningLineTimer = () => {
    if (openingLineTimer) {
      clearTimeout(openingLineTimer);
      openingLineTimer = null;
      session.pregenOpening?.abortController.abort();
    }
  };
  activeCall.onEndRequested = ({ reason, farewell }) => {
    if (closedHandled || displaced || pendingHangup) return;
    cancelOpeningLineTimer();
    const spokenFarewell = farewell?.trim() ? stripMarkdownForSpeech(farewell).trim().slice(0, 600) : '';
    if (spokenFarewell) {
      turnQueue = turnQueue
        .then(async () => {
          if (closedHandled || displaced || pendingHangup) return;
          const prevOutput = latestOutput;
          const priorRemainingMs =
            prevOutput && !prevOutput.cancelled && !prevOutput.drained
              ? prevOutput.remainingPlaybackMs
              : 0;
          let farewellTimedOut = false;
          let farewellResp: VoiceResponse | null = null;
          let farewellTimer: ReturnType<typeof setTimeout> | null = null;
          const captureFarewellResp = (next: VoiceResponse | null) => {
            if (next) {
              farewellResp = next;
              setActiveResponseState(next);
            } else if (activeResponse === farewellResp) {
              setActiveResponseState(null);
            }
          };
          const spoken = await Promise.race([
            services.speakSystemNotice(
              session,
              activeCall,
              sendEvent,
              spokenFarewell,
              callTurns,
              captureFarewellResp,
              onAssistantSpoken,
            ),
            new Promise<null>((resolve) => {
              farewellTimer = setTimeout(() => {
                farewellTimedOut = true;
                const respToStop = farewellResp;
                if (respToStop && !respToStop.completed) respToStop.interrupt();
                resolve(null);
              }, 60_000);
              farewellTimer.unref?.();
            }),
          ]).finally(() => {
            if (farewellTimer) {
              clearTimeout(farewellTimer);
              farewellTimer = null;
            }
          });
          if (farewellTimedOut) {
            if (prevOutput && !prevOutput.cancelled && !prevOutput.drained && prevOutput.remainingPlaybackMs > 0) {
              scheduleGracefulHangup({
                reason,
                afterItemId: prevOutput.outItemId,
                waitForPlayback: true,
                estimatedAudioMs: prevOutput.remainingPlaybackMs,
              });
            } else {
              scheduleGracefulHangup({ reason, waitForPlayback: false });
            }
            return;
          }
          scheduleGracefulHangup({
            reason,
            afterItemId: spoken?.outItemId,
            waitForPlayback: Boolean(spoken?.emittedAudio || spokenFarewell),
            estimatedAudioMs: priorRemainingMs + (spoken?.estimatedAudioMs ?? 0),
            spokenText: spokenFarewell,
          });
        })
        .catch(() => {
          scheduleGracefulHangup({ reason, waitForPlayback: false });
        });
      return;
    }
    turnQueue = turnQueue
      .then(() => {
        if (closedHandled || displaced || pendingHangup) return;
        const stillPlaying =
          latestOutput && !latestOutput.cancelled && !latestOutput.drained
            ? latestOutput.remainingPlaybackMs
            : 0;
        if (stillPlaying > 0 && latestOutput) {
          scheduleGracefulHangup({
            reason,
            afterItemId: latestOutput.outItemId,
            waitForPlayback: true,
            estimatedAudioMs: stillPlaying,
          });
        } else {
          scheduleGracefulHangup({ reason, waitForPlayback: false });
        }
      })
      .catch(() => {
        scheduleGracefulHangup({ reason, waitForPlayback: false });
      });
  };
  if (session.openingLine && session.openingLine.trim()) {
    const openingText = session.openingLine.trim();
    const openingDelayMs = session.pregenOpening ? 80 : 150;
    openingLineTimer = setTimeout(() => {
      openingLineTimer = null;
      if (
        displaced ||
        closedHandled ||
        sessionHalted ||
        pendingHangup ||
        ws.readyState !== ws.OPEN ||
        inSpeech ||
        callTurns.length > 0
      ) {
        session.pregenOpening?.abortController.abort();
        return;
      }
      turnQueue = turnQueue
        .then(async () => {
          if (displaced || closedHandled || sessionHalted || pendingHangup) return;
          await speakSystemNotice(openingText, session.pregenOpening);
        })
        .catch(() => undefined);
    }, openingDelayMs);
    openingLineTimer.unref?.();
  }

  const resetTurnAudioState = () => {
    speechChunks = 0;
    userPcmBuffers = [];
    userPcmBytes = 0;
    preRollFrames = [];
    bargeInCaptureActive = false;
    bargeInCaptureBuffers = [];
    bargeInCaptureBytes = 0;
    inSpeech = false;
    speechAccumMs = 0;
    silenceAccumMs = 0;
    candidateStartMs = 0;
    totalBufferMs = 0;
  };

  const cancelActiveResponse = (includePlayback = false, audioEndMs?: number, targetResponseId?: string, cancelQueued = false) => {
    const hasLiveActive = Boolean(activeResponse && !activeResponse.cancelled && !(activeResponse.completed && activeResponse.drained));
    const hasLivePlayback = Boolean(includePlayback && latestOutput && !latestOutput.cancelled && !latestOutput.drained);
    const candidates = targetResponseId
      ? [activeResponse, ...pendingQueuedResponses, includePlayback ? latestOutput : null]
      : cancelQueued
        ? [activeResponse, includePlayback ? latestOutput : null, ...pendingQueuedResponses]
        : hasLiveActive
          ? [activeResponse, includePlayback && latestOutput === activeResponse ? latestOutput : null]
          : hasLivePlayback
            ? [latestOutput]
            : pendingQueuedResponses;
    const seen = new Set<VoiceResponse>();
    let cancelledAny = false;
    let firstRespId: string | undefined;
    let firstOutItemId: string | undefined;
    for (const target of candidates) {
      if (!target || seen.has(target)) continue;
      seen.add(target);
      if (targetResponseId && target.respId !== targetResponseId) continue;
      if (target.cancelled || (target.completed && target.drained)) continue;
      target.interrupt(audioEndMs);
      recordCancelledOutputItemId(target.outItemId);
      firstRespId ??= target.respId;
      firstOutItemId ??= target.outItemId;
      cancelledAny = true;
    }
    if (!cancelledAny) return false;
    const anotherResponseRemains = Boolean(
      (activeResponse && !activeResponse.cancelled && !(activeResponse.completed && activeResponse.drained)) ||
      pendingQueuedResponses.some((r) => !r.cancelled && !(r.completed && r.drained)),
    );
    if (!anotherResponseRemains) {
      suppressPlaybackDoneUntilNextResponse = true;
    }
    sendEvent('response.cancelled', {
      response_id: firstRespId,
      ...(firstOutItemId ? { item_id: firstOutItemId } : {}),
    });
    return true;
  };

  let recentNoticeNorm = '';
  let recentNoticeAtMs = 0;
  const haltActiveSession = (isDisplacement = false) => {
    if (isDisplacement) displaced = true;
    clearPendingHangupTimer();
    if (sessionHalted) return;
    sessionHalted = true;
    activeCall.onDisplaced = undefined;
    activeCall.onEndRequested = undefined;
    activeCall.onMainThreadNotice = undefined;
    cancelOpeningLineTimer();
    vision.dispose();
    for (const q of pendingQueuedResponses) q.interrupt();
    pendingQueuedResponses.length = 0;
    if (activeResponse && !activeResponse.completed) activeResponse.interrupt();
    if (latestOutput && !latestOutput.cancelled && !latestOutput.drained && (!latestOutput.completed || latestOutput.playbackPending)) {
      latestOutput.interrupt();
    }
    for (const out of outputs.values()) {
      if (out !== latestOutput && !out.cancelled && (!out.drained || out.playbackPending) && (!out.completed || out.playbackPending)) {
        out.interrupt();
      }
    }
    outputs.clear();
    cancelledOutputItemIds.clear();
    userPcmBuffers = [];
    userPcmBytes = 0;
    preRollFrames = [];
    bargeInCaptureActive = false;
    bargeInCaptureBuffers = [];
    bargeInCaptureBytes = 0;
  };
  onBackpressureHalt = () => haltActiveSession(false);
  activeCall.onDisplaced = () => haltActiveSession(true);

  const rejectIfTurnQueueFull = (): boolean => {
    if (pendingQueuedResponses.length < MAX_QUEUED_VOICE_TURNS) return false;
    sendEvent('error', {
      error: {
        type: 'invalid_request_error',
        code: 'queue_full',
        message: `Voice turn queue is full (max ${MAX_QUEUED_VOICE_TURNS})`,
      },
    });
    return true;
  };

  const enqueueTurn = (itemId: string, userText: string, userPcm: Buffer | null) => {
    recentNoticeNorm = '';
    recentNoticeAtMs = 0;
    if (displaced || closedHandled || sessionHalted || pendingHangup) return;
    if (rejectIfTurnQueueFull()) return;
    const generation = new VoiceResponse();
    pendingQueuedResponses.push(generation);
    turnQueue = turnQueue
      .then(async () => {
        const qIdx = pendingQueuedResponses.indexOf(generation);
        if (qIdx >= 0) pendingQueuedResponses.splice(qIdx, 1);
        if (generation.cancelled || generation.abortController.signal.aborted || displaced || closedHandled || pendingHangup) return;
        const work = services.processVoiceTurn(
          session,
          activeCall,
          sendEvent,
          itemId,
          userText,
          userPcm,
          callTurns,
          (next) => {
            if (next === generation || activeResponse === generation) setActiveResponseState(next);
          },
          { getRecentAssistantEcho, onAssistantSpoken, vision, onEndCallRequested: scheduleGracefulHangup },
          generation,
        );
        // A provider may ignore cancellation until its next read. The receipt
        // is already sealed synchronously, so release the queue immediately.
        await raceWithAbort(work, generation.abortController.signal, 'Voice turn');
      })
      .finally(() => {
        generation.onInterrupt = undefined;
        if (activeResponse === generation) activeResponse = null;
      })
      .catch((err) => {
        if (generation.cancelled || closedHandled) return;
        sendEvent('error', {
          error: {
            type: 'server_error',
            code: 'voice_turn_failed',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      });
  };

  activeCall.onMainThreadNotice = (notice) => {
    if (displaced || closedHandled || sessionHalted || pendingHangup) return;
    const cleanSummary = notice.summary.replace(/\s+/g, ' ').trim().slice(0, 140);
    const isZh = (activeCall.voice.language ?? '').toLowerCase().startsWith('zh') || /[\u4e00-\u9fff]/.test(cleanSummary);
    const spoken =
      notice.kind === 'approval-needed'
        ? isZh
          ? `需要你点一下确认：${cleanSummary || '看一下屏幕上的确认弹窗。'}`
          : `Quick confirmation needed: ${cleanSummary || 'please check the confirmation prompt.'}`
        : notice.kind === 'task-failed'
          ? isZh
            ? `刚那个没弄成，${cleanSummary || '出了点问题。'}`
            : `That didn't go through — ${cleanSummary || 'something went wrong.'}`
          : isZh
            ? (cleanSummary || '已经弄好了。')
            : (cleanSummary || 'All set.');

    const spokenNorm = normalizeReplyTextForRecentDedupe(spoken);
    const nowNoticeMs = Date.now();
    if (
      notice.kind !== 'approval-needed' &&
      spokenNorm &&
      recentNoticeNorm === spokenNorm &&
      nowNoticeMs - recentNoticeAtMs < HIDDEN_REPLY_DEDUPE_WINDOW_MS
    ) {
      return;
    }
    if (notice.kind !== 'approval-needed' && spokenNorm) {
      recentNoticeNorm = spokenNorm;
      recentNoticeAtMs = nowNoticeMs;
    }

    const eventPayload = {
      agentId: session.agentId,
      callId,
      kind: notice.kind,
      summary: cleanSummary,
      ...(notice.subagentId ? { subagentId: notice.subagentId } : {}),
      ...(notice.origin ? { origin: notice.origin } : {}),
      atMs: nowNoticeMs,
    };
    if (notice.origin === 'voice') {
      sendEvent('voice.worker_update', eventPayload);
    }
    sendEvent('voice.main_thread_update', eventPayload);

    if (inSpeech || (activeResponse && !activeResponse.completed && !activeResponse.cancelled)) {
      // Keep the UI notice, but never present unplayed speech as something the caller heard.
      appendCallTurns(callTurns, { speaker: 'assistant', text: spoken, modelFacingText: '', timestampMs: Date.now(), hasCachedAudio: false });
      return;
    }
    turnQueue = turnQueue
      .then(async () => {
        if (displaced || closedHandled || sessionHalted || pendingHangup) return;
        await speakSystemNotice(spoken);
      })
      .catch(() => {
        // ignore notice TTS failure
      });
  };

  ws.on('message', (data, isBinary) => {
    if (displaced || closedHandled || sessionHalted) return;
    if (isBinary) {
      sendEvent('error', { error: { type: 'invalid_request_error', code: 'binary_not_allowed', message: 'Frames must be JSON text only' } });
      ws.close(1003, 'binary frame rejected');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString('utf8'));
    } catch {
      sendEvent('error', { error: { type: 'invalid_request_error', code: 'invalid_json', message: 'Invalid JSON frame' } });
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendEvent('error', { error: { type: 'invalid_request_error', code: 'invalid_frame', message: 'Frame must be a JSON object' } });
      return;
    }
    const msg = parsed as Record<string, unknown>;

    const type = String(msg.type ?? '');
    if (type === 'session.update') {
      const sObj = msg.session && typeof msg.session === 'object' ? (msg.session as Record<string, unknown>) : {};
      if (sObj.voice !== undefined || sObj.speed !== undefined || sObj.language !== undefined) {
        activeCall.voice = normalizeVoicePreference(
          {
            voiceId: typeof sObj.voice === 'string' ? sObj.voice : undefined,
            speed: sObj.speed,
            language: typeof sObj.language === 'string' ? sObj.language : undefined,
          },
          activeCall.voice,
        );
      }
      vision.updateSession(sObj);
      const previousVadConfig = vadConfig;
      vadConfig = resolveVadConfigUpdate(sObj, vadConfig);
      if (!vadConfig.vadEnabled) {
        inSpeech = false;
        speechAccumMs = 0;
        silenceAccumMs = 0;
      } else if (previousVadConfig.vadEnabled && previousVadConfig.silenceMs !== vadConfig.silenceMs) {
        silenceAccumMs = 0;
      }
      sendEvent('session.updated', {
        session: {
          ...sObj,
          id: callId,
          callId,
          voice: activeCall.voice.voiceId,
          speed: activeCall.voice.speed,
          ...(activeCall.voice.language ? { language: activeCall.voice.language } : {}),
          turn_detection: formatTurnDetection(),
        },
      });
    } else if (type === 'input_audio_buffer.append') {
      if (pendingHangup) return;
      let chunk: Buffer | null = null;
      if (typeof msg.audio === 'string' && msg.audio.length > 0) {
        try {
          chunk = Buffer.from(msg.audio, 'base64');
        } catch {
          chunk = null;
        }
      }
      if (!chunk || chunk.length < 2) {
        speechChunks += 1;
        return;
      }
      for (let offset = 0; offset + 2 <= chunk.length; offset += VAD_FRAME_BYTES) {
        const end = Math.min(chunk.length, offset + VAD_FRAME_BYTES);
        const alignedEnd = end - ((end - offset) % 2);
        const frame = chunk.subarray(offset, alignedEnd);
        const sampleCount = Math.floor(frame.length / 2);
        if (sampleCount <= 0) continue;

        const frameMs = (sampleCount / SAMPLE_RATE) * 1000;
        totalBufferMs += frameMs;
        speechChunks += 1;

        if (!vadConfig.vadEnabled) {
          if (userPcmBytes + frame.length <= MAX_USER_PCM_BYTES) {
            userPcmBuffers.push(frame);
            userPcmBytes += frame.length;
          }
          continue;
        }
        if (Date.now() < postPlaybackCooldownUntilMs) {
          // Brief room-echo tail cooldown right after client confirms speaker playback drained.
          // Under native-aec-v1, retain bounded pre-roll so user onset frames aren't discarded.
          if (session.audioProcessing !== 'legacy') {
            preRollFrames.push(frame);
            if (preRollFrames.length > PRE_ROLL_FRAMES) {
              preRollFrames.shift();
            }
          }
          continue;
        }
        if (session.audioProcessing === 'legacy' && activeResponse && !activeResponse.completed && !activeResponse.cancelled) {
          // Half-duplex speaker echo guard matching legacy Host: keep bounded pre-roll so barge-in cancel preserves onset audio.
          preRollFrames.push(frame);
          if (preRollFrames.length > PRE_ROLL_FRAMES) {
            preRollFrames.shift();
          }
          continue;
        }

        if (inSpeech) {
          if (userPcmBytes + frame.length <= MAX_USER_PCM_BYTES) {
            userPcmBuffers.push(frame);
            userPcmBytes += frame.length;
          }
        } else {
          preRollFrames.push(frame);
          if (preRollFrames.length > PRE_ROLL_FRAMES) {
            preRollFrames.shift();
          }
          if (bargeInCaptureActive) {
            if (Date.now() - bargeInCaptureStartedAtMs > BARGE_IN_CAPTURE_MAX_MS) {
              bargeInCaptureActive = false;
              bargeInCaptureBuffers = [];
              bargeInCaptureBytes = 0;
            } else if (bargeInCaptureBytes + frame.length <= BARGE_IN_CAPTURE_MAX_BYTES) {
              bargeInCaptureBuffers.push(frame);
              bargeInCaptureBytes += frame.length;
            }
          }
        }

        const rms = computePcm16Rms(frame);
        const effectiveSilenceThreshold = Math.min(vadConfig.silenceThreshold, vadConfig.speechThreshold);
        if (rms >= vadConfig.speechThreshold) {
          pendingAutoCommitDedup = false;
          silenceAccumMs = 0;
          if (!inSpeech) {
            if (speechAccumMs === 0) {
              candidateStartMs = totalBufferMs - frameMs;
            }
            speechAccumMs += frameMs;
            if (speechAccumMs >= vadConfig.onsetMs) {
              cancelOpeningLineTimer();
              inSpeech = true;
              const seedFrames =
                bargeInCaptureActive && bargeInCaptureBuffers.length > 0 ? bargeInCaptureBuffers : preRollFrames;
              userPcmBuffers = seedFrames.slice();
              userPcmBytes = userPcmBuffers.reduce((acc, b) => acc + b.length, 0);
              preRollFrames = [];
              bargeInCaptureActive = false;
              bargeInCaptureBuffers = [];
              bargeInCaptureBytes = 0;
              cancelActiveResponse(Boolean(latestOutput?.playbackPending), undefined, undefined, true);
              sendEvent('input_audio_buffer.speech_started', {
                item_id: currentTurnItemId,
                audio_start_ms: Math.round(candidateStartMs),
              });
            }
          }
        } else if (inSpeech && rms >= effectiveSilenceThreshold) {
          // Hysteresis band: gentle tail syllables / breaths keep the current turn alive
          silenceAccumMs = 0;
        } else {
          if (!inSpeech) {
            speechAccumMs = 0;
          } else {
            silenceAccumMs += frameMs;
            if (silenceAccumMs >= vadConfig.silenceMs) {
              const committedItemId = currentTurnItemId;
              const audioEndMs = Math.round(totalBufferMs);
              const userPcm = userPcmBuffers.length > 0 ? Buffer.concat(userPcmBuffers) : null;
              resetTurnAudioState();
              turnCounter += 1;
              currentTurnItemId = `item-${callId}-${turnCounter}`;
              pendingAutoCommitDedup = true;
              lastAutoCommittedItemId = committedItemId;
              sendEvent('input_audio_buffer.speech_stopped', {
                item_id: committedItemId,
                audio_end_ms: audioEndMs,
              });
              const userText = extractVoiceText(msg);
              enqueueTurn(committedItemId, userText, userPcm);
            }
          }
        }
      }
    } else if (type === 'input_audio_buffer.commit') {
      if (pendingHangup) return;
      const reqItemId = typeof msg.item_id === 'string' && msg.item_id.trim() ? msg.item_id.trim() : '';
      // When VAD just auto-committed a turn, require speech-level audio (not quiet room noise) before overriding dedup.
      const preRollThreshold =
        pendingAutoCommitDedup && vadConfig.vadEnabled ? vadConfig.speechThreshold : 50 / 32768;
      const hasNonSilentPreRoll = preRollFrames.some((f) => computePcm16Rms(f) >= preRollThreshold);
      const hasCapturedAudio =
        inSpeech ||
        speechAccumMs > 0 ||
        userPcmBuffers.length > 0 ||
        hasNonSilentPreRoll ||
        (bargeInCaptureActive && bargeInCaptureBuffers.length > 0);
      if (
        (reqItemId && reqItemId === lastAutoCommittedItemId) ||
        (pendingAutoCommitDedup && !hasCapturedAudio)
      ) {
        pendingAutoCommitDedup = false;
        return;
      }
      postPlaybackCooldownUntilMs = 0;
      if (pendingQueuedResponses.length >= MAX_QUEUED_VOICE_TURNS) {
        resetTurnAudioState();
        pendingAutoCommitDedup = false;
        rejectIfTurnQueueFull();
        return;
      }
      cancelActiveResponse(Boolean(latestOutput?.playbackPending), undefined, undefined, true);
      const itemId = reqItemId || `item-${uuid().slice(0, 8)}`;
      const audioEndMs = totalBufferMs > 0 ? Math.round(totalBufferMs) : speechChunks * 20;
      sendEvent('input_audio_buffer.speech_stopped', { item_id: itemId, audio_end_ms: audioEndMs });
      const effectiveSilenceThreshold = Math.min(vadConfig.silenceThreshold, vadConfig.speechThreshold);
      const committedFrames =
        userPcmBuffers.length > 0
          ? userPcmBuffers
          : bargeInCaptureBuffers.length > 0
            ? trimTrailingSilenceFrames(bargeInCaptureBuffers, effectiveSilenceThreshold)
            : preRollFrames;
      const userPcm = committedFrames.length > 0 ? Buffer.concat(committedFrames) : null;
      resetTurnAudioState();
      pendingAutoCommitDedup = false;
      turnCounter += 1;
      currentTurnItemId = `item-${callId}-${turnCounter}`;
      const userText = extractVoiceText(msg);
      enqueueTurn(itemId, userText, userPcm);
    } else if (type === 'input_audio_buffer.clear') {
      resetTurnAudioState();
      pendingAutoCommitDedup = false;
      sendEvent('input_audio_buffer.cleared', {});
    } else if (type === 'conversation.item.create') {
      if (pendingHangup) return;
      const item = msg.item && typeof msg.item === 'object' ? (msg.item as Record<string, unknown>) : null;
      const role = typeof item?.role === 'string' ? item.role : 'user';
      if (role !== 'user') return;
      const itemId = typeof item?.id === 'string' && item.id.trim() ? item.id.trim() : `item-${uuid().slice(0, 8)}`;
      const userText = extractVoiceText(msg) || '语音对话输入';
      bargeInCaptureActive = false;
      bargeInCaptureBuffers = [];
      bargeInCaptureBytes = 0;
      pendingAutoCommitDedup = false;
      enqueueTurn(itemId, userText, null);
    } else if (type === 'conversation.item.truncate') {
      const itemId = typeof msg.item_id === 'string' ? msg.item_id.trim() : '';
      const contentIndex =
        typeof msg.content_index === 'number' && Number.isFinite(msg.content_index)
          ? Math.max(0, Math.trunc(msg.content_index))
          : 0;
      const audioEndMs =
        typeof msg.audio_end_ms === 'number' && Number.isFinite(msg.audio_end_ms)
          ? Math.max(0, Math.round(msg.audio_end_ms))
          : 0;
      const target = itemId ? outputs.get(itemId) : latestOutput;
      if (target && contentIndex === 0) {
        // A late client playhead can correct an older receipt, but must never
        // cancel a newer response or clear its microphone buffer.
        if (!target.drained && !target.cancelled && target === latestOutput && pendingQueuedResponses.length === 0) {
          beginBargeInAudioCapture(target.outItemId);
        }
        target.interrupt(audioEndMs);
        recordCancelledOutputItemId(target.outItemId);
      }
      sendEvent('conversation.item.truncated', {
        item_id: itemId || target?.outItemId || '',
        content_index: contentIndex,
        audio_end_ms: audioEndMs,
      });
    } else if (type === 'response.playback.done') {
      const doneItemId = typeof msg.item_id === 'string' ? msg.item_id.trim() : '';
      const ackTarget = doneItemId ? outputs.get(doneItemId) : latestOutput;
      const ackCancelled = Boolean(
        ackTarget?.cancelled || (doneItemId && cancelledOutputItemIds.has(doneItemId)),
      );
      const hadUndrainedLatest = Boolean(
        latestOutput &&
          !latestOutput.drained &&
          (!doneItemId || doneItemId === latestOutput.outItemId || !ackTarget),
      );
      if (ackTarget?.completed && !ackCancelled) {
        ackTarget.drained = true;
      }
      if (
        !doneItemId &&
        latestOutput?.completed &&
        !latestOutput.cancelled &&
        !cancelledOutputItemIds.has(latestOutput.outItemId)
      ) {
        latestOutput.drained = true;
      }
      if (
        pendingHangup &&
        !pendingHangup.closing &&
        (pendingHangup.afterItemId
          ? doneItemId === pendingHangup.afterItemId || (!doneItemId && !activeResponse && pendingQueuedResponses.length === 0)
          : !activeResponse && pendingQueuedResponses.length === 0)
      ) {
        clearPendingHangupTimer();
        if (latestOutput?.completed && !latestOutput.cancelled && (!doneItemId || doneItemId === latestOutput.outItemId || !ackTarget)) {
          latestOutput.drained = true;
        }
        pendingHangup.closing = true;
        const closeReason = pendingHangup.reason
          ? `Ended by assistant: ${pendingHangup.reason}`
          : 'Ended by assistant';
        pendingHangup.timer = setTimeout(() => {
          closeCallCleanly(closeReason);
        }, 350);
        pendingHangup.timer.unref?.();
        return;
      }
      const bargeInStillActive =
        bargeInCaptureActive && Date.now() - bargeInCaptureStartedAtMs <= BARGE_IN_CAPTURE_MAX_MS;
      if (
        suppressPlaybackDoneUntilNextResponse ||
        bargeInStillActive ||
        (doneItemId && cancelledOutputItemIds.has(doneItemId))
      ) {
        return;
      }
      if (activeResponse || pendingQueuedResponses.length > 0) return;
      if (doneItemId && doneItemId !== latestOutput?.outItemId && doneItemId.startsWith('out-resp-')) return;
      if (!hadUndrainedLatest) return;
      if (latestOutput?.completed && !latestOutput.cancelled) latestOutput.drained = true;
      // Preserve buffered/pre-roll PCM under native-aec-v1 or when manual/active speech is pending; only legacy half-duplex wipes pre-roll echo on playback.done.
      if (session.audioProcessing === 'legacy' && !inSpeech && speechAccumMs === 0 && userPcmBytes === 0) {
        resetTurnAudioState();
      }
      if (!inSpeech && speechAccumMs === 0 && userPcmBytes === 0) {
        postPlaybackCooldownUntilMs = Date.now() + POST_PLAYBACK_ECHO_COOLDOWN_MS;
      }
    } else if (type === 'response.cancel') {
      const responseId = typeof msg.response_id === 'string' && msg.response_id.trim() ? msg.response_id.trim() : undefined;
      const undrainedLatest =
        latestOutput && !latestOutput.cancelled && !latestOutput.drained ? latestOutput : null;
      const target =
        (responseId
          ? [activeResponse, ...pendingQueuedResponses, latestOutput].find((r) => r?.respId === responseId)
          : activeResponse ?? undrainedLatest ?? pendingQueuedResponses.at(-1)) ?? null;
      if (responseId && !target) return;
      const isQueuedOnlyTarget = Boolean(target && pendingQueuedResponses.includes(target));
      const anotherResponseRemains = Boolean(
        (activeResponse && activeResponse !== target && !activeResponse.cancelled && !(activeResponse.completed && activeResponse.drained)) ||
        pendingQueuedResponses.some((r) => r !== target && !r.cancelled && !(r.completed && r.drained)),
      );
      if (vadConfig.vadEnabled && !isQueuedOnlyTarget && !anotherResponseRemains) {
        beginBargeInAudioCapture(target?.outItemId);
      } else {
        recordCancelledOutputItemId(target?.outItemId);
      }
      const cutoff = typeof msg.audio_end_ms === 'number' && Number.isFinite(msg.audio_end_ms)
        ? Math.max(0, Math.round(msg.audio_end_ms)) : undefined;
      if (!cancelActiveResponse(true, cutoff, responseId)) {
        sendEvent('response.cancelled', { response_id: target?.respId });
      }
    } else if (type === 'input_image.clear') {
      vision.clear();
      sendEvent('input_image.cleared', { atMs: Date.now() });
    } else if (type === 'input_image.update') {
      const text = vision.acceptFrame(msg);
      if (text) enqueueTurn(`img-${callId}-${turnCounter++}`, text, null);
    } else if (type === 'voice.cancel_task' || type === 'cancel_task') {
      const agentRecord = db.getAgentRecord(session.agentId);
      const caller = db.getUserById(session.userId);
      if (!agentRecord || (caller?.role !== 'admin' && agentRecord.ownerUserId !== session.userId)) {
        sendEvent('error', { error: { type: 'invalid_request_error', code: 'forbidden_agent', message: 'access denied to agent' } });
        return;
      }
      let cancelled = false;
      const cancelReason = typeof msg.reason === 'string' && msg.reason.trim() ? msg.reason.trim() : undefined;
      if (kernel) {
        const maybeVoiceCancel = kernel as {
          cancelVoiceTasks?: (id: string, reason?: string) => { cancelled: boolean; cancelledWorkers: number };
        };
        if (typeof maybeVoiceCancel.cancelVoiceTasks === 'function') {
          const voiceRes = maybeVoiceCancel.cancelVoiceTasks(session.agentId, cancelReason);
          cancelled = Boolean(voiceRes?.cancelled);
          if (msg.includeMainThread === true) {
            const mainRes = kernel.interruptAgentRun(session.agentId);
            cancelled = cancelled || Boolean(mainRes?.accepted);
          }
        } else {
          const res = kernel.interruptAgentRun(session.agentId);
          cancelled = Boolean(res?.accepted);
        }
      }
      if (msg.cancelVoiceResponse === true) {
        cancelActiveResponse();
      }
      sendEvent('voice.task_cancelled', {
        agentId: session.agentId,
        cancelled,
        ...(cancelReason ? { reason: cancelReason } : {}),
        atMs: Date.now(),
      });
    } else if (type === 'voice.transfer' || type === 'transfer_the_call') {
      const toAgentId = typeof msg.toAgentId === 'string' ? msg.toAgentId.trim() : '';
      if (!toAgentId) {
        sendEvent('error', { error: { type: 'invalid_request_error', code: 'missing_target', message: 'toAgentId required' } });
        return;
      }
      const targetAgent = db.getAgentRecord(toAgentId);
      const caller = db.getUserById(session.userId);
      if (!targetAgent || targetAgent.isGroup || (caller?.role !== 'admin' && targetAgent.ownerUserId !== session.userId)) {
        sendEvent('error', { error: { type: 'invalid_request_error', code: 'forbidden_target', message: 'access denied to target agent' } });
        return;
      }
      services.transfer(toAgentId, typeof msg.reason === 'string' ? msg.reason : undefined, callTurns);
      session.agentId = toAgentId;
    } else if (type === 'session.close') {
      ws.close(1000, 'session closed');
    }
  });

  ws.on('close', () => {
    if (closedHandled) return;
    closedHandled = true;
    haltActiveSession(false);
    services.onClose(callTurns, callEnding);
  });
}
