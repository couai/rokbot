import { raceWithAbort } from '../kernel/engine/index.js';
import type { EventBus } from '../events/bus.js';
import type { AgentKernel } from '../kernel/kernel.js';
import type { FetchLike } from '../kernel/providers/types.js';
import { VoiceSidecarState } from '../kernel/voice-tools.js';
import type { HostDatabase } from '../storage/db.js';
import { transcribeAudio, type VoiceTtsStreamChunk } from './external-services.js';
import type {
  ActiveAgentCall,
  PendingVoiceSession,
  PregeneratedOpeningAudio,
  SendVoiceEvent,
  VoiceCallTurnRecord,
  VoiceHangupOptions,
} from './voice-call-types.js';
import { stripAssistantEchoFromTranscript } from './voice-echo.js';
import { VoiceResponse } from './voice-playback.js';
import type { createVoiceSessionVision } from './voice-session-vision.js';
import { PcmStreamCoalescer, VoiceSentenceChunker, createVoiceSynthesisPipeline } from './voice-stream-audio.js';
import {
  SAMPLE_RATE,
  hasAnyVoiceTtsConfigured,
  stripMarkdownForSpeech,
  stripId3v2Header,
  parseMp3DurationMs,
  estimateMp3DurationMs,
  estimateSpokenVoiceDurationMs,
  synthesizeSpeechAudio,
  synthesizeSpeechStreamAudio,
  encodePcm16ToWav,
  isValidWavBuffer,
  synthesizeDemoWav,
} from './voice-synthesis.js';
import { normalizePcm16ForStt } from './voice-vad.js';

export interface VoiceTurnServices {
  db: HostDatabase;
  bus?: EventBus;
  kernel?: AgentKernel;
  fetchImpl?: FetchLike;
  cacheTurnAudio(agentId: string, speaker: 'user' | 'assistant', text: string, buf: Buffer, mimeType: string): boolean;
  cacheTurnWav(agentId: string, speaker: 'user' | 'assistant', text: string, wav: Buffer): boolean;
}

interface VoiceTurnHooks {
  getRecentAssistantEcho(): string | null;
  onAssistantSpoken(text: string): void;
  vision?: Pick<ReturnType<typeof createVoiceSessionVision>, 'prefetchFrame' | 'getTurnContext'>;
  onEndCallRequested?(opts: VoiceHangupOptions): void;
}

export type VoiceTurnProcessor = ReturnType<typeof createVoiceTurnProcessor>;

export const MAX_IN_MEMORY_CALL_TURNS = 200;
export const MAX_TURN_REPLAY_AUDIO_BYTES = 16 * 1024 * 1024;

class BoundedReplayAudioBuffer {
  private chunks: Buffer[] | null = [];
  private totalBytes = 0;
  private overflowed = false;

  constructor(private readonly maxBytes = MAX_TURN_REPLAY_AUDIO_BYTES) {}

  push(chunk: Buffer): void {
    if (this.overflowed || !this.chunks || chunk.length === 0) return;
    if (this.totalBytes + chunk.length > this.maxBytes) {
      this.overflowed = true;
      this.chunks = null;
      this.totalBytes = 0;
      return;
    }
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
  }

  get hasChunks(): boolean {
    return Boolean(!this.overflowed && this.chunks && this.chunks.length > 0);
  }

  take(): Buffer[] {
    if (this.overflowed || !this.chunks) return [];
    const out = this.chunks;
    this.chunks = null;
    this.totalBytes = 0;
    return out;
  }

  clear(): void {
    this.chunks = null;
    this.totalBytes = 0;
  }
}

/** Append call turns in place while bounding in-memory turn history for long sessions. */
export function appendCallTurns(
  callTurns: VoiceCallTurnRecord[],
  ...entries: VoiceCallTurnRecord[]
): void {
  if (entries.length === 0) return;
  callTurns.push(...entries);
  if (callTurns.length > MAX_IN_MEMORY_CALL_TURNS) {
    callTurns.splice(0, callTurns.length - MAX_IN_MEMORY_CALL_TURNS);
  }
}

function buildVoiceReply(botName: string, userText: string): string {
  const trimmed = userText.trim();
  const isChinese = /[\u4e00-\u9fff]/.test(trimmed);
  const lower = trimmed.toLowerCase();
  if (isChinese) {
    if (/你好|嗨|在吗|哈喽/.test(trimmed)) {
      return `你好！我是 ${botName}，语音通话已接通，有什么我可以帮你的？`;
    }
    if (/总结|汇总|进度|状态/.test(trimmed)) {
      return `收到，${botName} 正在为你整理「${trimmed.slice(0, 60)}」的最新进度与要点，稍后也可以在聊天记录里查看完整内容。`;
    }
    if (/帮我|请问|怎么|为什么|\?|？/.test(trimmed)) {
      return `好的，${botName} 已经听到你的问题：「${trimmed.slice(0, 80)}」。我已记录到对话中，马上按这个方向为你处理。`;
    }
    return `${botName} 已收到你的语音消息：「${trimmed.slice(0, 80)}」，已同步保存到对话记录中，需要我继续展开吗？`;
  }
  if (/\b(hi|hello|hey)\b/.test(lower)) {
    return `Hi! This is ${botName} on live voice — I heard you clearly. How can I help?`;
  }
  if (/\b(status|summary|summarize|progress)\b/.test(lower)) {
    return `${botName} here — I've noted your request about "${trimmed.slice(0, 80)}" and synced it to our chat transcript.`;
  }
  return `${botName} heard you: "${trimmed.slice(0, 80)}". I've logged this turn in our conversation — let me know what you'd like to do next.`;
}

// Only gateway services are shared. The socket supplies its own call state and hooks for each turn.
export function createVoiceTurnProcessor(context: VoiceTurnServices) {
  const { db, kernel, bus, fetchImpl } = context;

  function isDemoVoiceMode(agentId: string): boolean {
    if (!kernel) return true;
    const maybe = kernel as { isDemoVoiceRoute?: (id: string) => boolean };
    if (typeof maybe.isDemoVoiceRoute === 'function') {
      return maybe.isDemoVoiceRoute(agentId);
    }
    return kernel.isDemoLlmMode();
  }

  async function speakSystemNotice(
    session: PendingVoiceSession,
    activeCall: ActiveAgentCall,
    sendEvent: SendVoiceEvent,
    spokenText: string,
    callTurns: VoiceCallTurnRecord[],
    setActiveResponse?: (resp: VoiceResponse | null) => void,
    onAssistantSpoken?: (text: string) => void,
    pregen?: PregeneratedOpeningAudio,
  ): Promise<{ outItemId: string; emittedAudio: boolean; estimatedAudioMs: number } | null> {
    const turnAgentId = session.agentId;
    const text = spokenText.trim();
    if (!text) return null;
    const respState = new VoiceResponse(true);
    const { respId, outItemId } = respState;
    let noticeRecorded = false;
    const recordInterruptedNotice = () => {
      if (noticeRecorded) return;
      noticeRecorded = true;
      setActiveResponse?.(null);
      const interruptedNotice: VoiceCallTurnRecord = {
        speaker: 'assistant',
        text: `${text} [interrupted]`,
        timestampMs: Date.now(),
        hasCachedAudio: false,
      };
      respState.attachReceipt(interruptedNotice);
      onAssistantSpoken?.(interruptedNotice.modelFacingText ?? '');
      appendCallTurns(callTurns, interruptedNotice);
    };
    respState.onInterrupt = recordInterruptedNotice;
    setActiveResponse?.(respState);
    if (respState.cancelled || respState.abortController.signal.aborted) {
      recordInterruptedNotice();
      return null;
    }

    sendEvent('response.created', { response: { id: respId, status: 'in_progress' } });
    sendEvent('response.output_item.added', { response_id: respId, item: { id: outItemId, role: 'assistant' } });
    sendEvent('response.audio_transcript.delta', { response_id: respId, item_id: outItemId, delta: text });

    const speakable = stripMarkdownForSpeech(text);
    let emittedAudio = false;
    let estimatedAudioMs = 0;
    let hasCachedAudio = false;
    if (speakable && !respState.cancelled && !respState.abortController.signal.aborted) {
      const demoMode = isDemoVoiceMode(turnAgentId);
      const usePregen = Boolean(
        pregen &&
          pregen.text === speakable &&
          pregen.voiceId === activeCall.voice.voiceId &&
          Math.abs(pregen.speed - activeCall.voice.speed) <= 0.01,
      );
      if (usePregen && pregen) {
        let synth: { buffer: Buffer; contentType: string; isFallback: boolean } | null = null;
        const onAbort = () => pregen.abortController.abort();
        if (respState.abortController.signal.aborted) {
          onAbort();
        } else {
          respState.abortController.signal.addEventListener('abort', onAbort, { once: true });
        }
        try {
          synth = await raceWithAbort(pregen.audioPromise, respState.abortController.signal, 'Opening audio').catch(() => null);
        } finally {
          respState.abortController.signal.removeEventListener('abort', onAbort);
        }
        if (synth && !respState.cancelled && !respState.abortController.signal.aborted && synth.buffer.length > 0) {
          if (!synth.isFallback && !isValidWavBuffer(synth.buffer)) {
            emittedAudio = true;
            estimatedAudioMs = estimateMp3DurationMs(synth.buffer, speakable, activeCall.voice.speed);
            if (synth.contentType.includes('mpeg') || synth.contentType.includes('mp3')) {
              hasCachedAudio = context.cacheTurnAudio(turnAgentId, 'assistant', text, synth.buffer, 'audio/mpeg');
            }
            sendEvent('response.audio.mp3', {
              response_id: respId,
              item_id: outItemId,
              chunk_index: 0,
              is_chunk: true,
              audio: synth.buffer.toString('base64'),
              mimeType: synth.contentType,
            });
          } else if (!synth.isFallback || demoMode) {
            const extractWavData = (buf: Buffer): Buffer => {
              if (!isValidWavBuffer(buf)) return buf;
              let offset = 12;
              while (offset + 8 <= buf.length) {
                const chunkId = buf.toString('ascii', offset, offset + 4);
                const chunkSize = buf.readUInt32LE(offset + 4);
                const dataStart = offset + 8;
                if (chunkId === 'data') {
                  return buf.subarray(dataStart, Math.min(buf.length, dataStart + chunkSize));
                }
                offset = dataStart + chunkSize + (chunkSize % 2);
              }
              return buf.subarray(44);
            };
            const botPcm = isValidWavBuffer(synth.buffer)
              ? extractWavData(synth.buffer)
              : synthesizeDemoWav(speakable, activeCall.voice).pcm;
            if (botPcm.length > 0) {
              emittedAudio = true;
              estimatedAudioMs = Math.max(250, Math.round((botPcm.length / (SAMPLE_RATE * 2)) * 1000));
              const wavToCache = isValidWavBuffer(synth.buffer)
                ? synth.buffer
                : encodePcm16ToWav(botPcm, SAMPLE_RATE, 1);
              hasCachedAudio = context.cacheTurnWav(turnAgentId, 'assistant', text, wavToCache);
            }
            const chunkBytes = 4800;
            for (let off = 0; off < botPcm.length; off += chunkBytes) {
              if (respState.cancelled || respState.abortController.signal.aborted) break;
              sendEvent('response.audio.delta', {
                response_id: respId,
                item_id: outItemId,
                delta: botPcm.subarray(off, Math.min(botPcm.length, off + chunkBytes)).toString('base64'),
              });
            }
          }
        }
      } else if (hasAnyVoiceTtsConfigured(db.dataDir) || demoMode) {
        const noticeCoalescer = new PcmStreamCoalescer();
        const noticeMp3Cache = new BoundedReplayAudioBuffer();
        const noticePcmCache = new BoundedReplayAudioBuffer();
        let noticePcmBytes = 0;
        let noticeChunkIdx = 0;
        const emitNoticePcm = (buffers: Buffer[]) => {
          for (const pcm of buffers) {
            if (respState.cancelled || respState.abortController.signal.aborted || pcm.length === 0) return;
            noticePcmBytes += pcm.length;
            noticePcmCache.push(pcm);
            sendEvent('response.audio.delta', {
              response_id: respId,
              item_id: outItemId,
              delta: pcm.toString('base64'),
            });
          }
        };
        try {
          for await (const chunk of synthesizeSpeechStreamAudio({
            text: speakable,
            voice: activeCall.voice.voiceId,
            speed: activeCall.voice.speed,
            signal: respState.abortController.signal,
            dataDir: db.dataDir,
            fetchImpl,
            allowDemoFallback: demoMode,
          })) {
            if (respState.cancelled || respState.abortController.signal.aborted) break;
            if (chunk.kind === 'pcm') {
              if (chunk.data.length === 0) continue;
              emittedAudio = true;
              emitNoticePcm(noticeCoalescer.push(chunk.data));
            } else if (chunk.data.length > 0) {
              emittedAudio = true;
              if (chunk.contentType.includes('mpeg') || chunk.contentType.includes('mp3')) {
                noticeMp3Cache.push(chunk.data);
              }
              sendEvent('response.audio.mp3', {
                response_id: respId,
                item_id: outItemId,
                chunk_index: noticeChunkIdx++,
                is_chunk: true,
                audio: chunk.data.toString('base64'),
                mimeType: chunk.contentType,
              });
            }
          }
          if (!respState.cancelled && !respState.abortController.signal.aborted) {
            emitNoticePcm(noticeCoalescer.flush());
          }
        } catch {
          // Ignore notice TTS failure; transcript notice is still emitted below.
        }
        if (!respState.cancelled && !respState.abortController.signal.aborted) {
          if (noticeMp3Cache.hasChunks && noticePcmBytes === 0) {
            const combinedMp3 = Buffer.concat(
              noticeMp3Cache.take().map((chunk, idx) => (idx === 0 ? chunk : stripId3v2Header(chunk))),
            );
            estimatedAudioMs = estimateMp3DurationMs(combinedMp3, speakable, activeCall.voice.speed);
            hasCachedAudio = context.cacheTurnAudio(turnAgentId, 'assistant', text, combinedMp3, 'audio/mpeg');
          } else if (noticePcmCache.hasChunks) {
            const combinedPcm = Buffer.concat(noticePcmCache.take());
            estimatedAudioMs = Math.max(250, Math.round((combinedPcm.length / (SAMPLE_RATE * 2)) * 1000));
            hasCachedAudio = context.cacheTurnWav(turnAgentId, 'assistant', text, encodePcm16ToWav(combinedPcm, SAMPLE_RATE, 1));
          } else if (noticePcmBytes > 0) {
            estimatedAudioMs = Math.max(250, Math.round((noticePcmBytes / (SAMPLE_RATE * 2)) * 1000));
          }
        }
        noticeMp3Cache.clear();
        noticePcmCache.clear();
      }
    }

    if (respState.cancelled || respState.abortController.signal.aborted) {
      recordInterruptedNotice();
      return null;
    }

    if (estimatedAudioMs === 0) {
      estimatedAudioMs = estimateSpokenVoiceDurationMs(text, activeCall.voice.speed);
    }

    respState.onInterrupt = undefined;
    respState.completed = true;
    if (emittedAudio) {
      respState.beginSegment(speakable, estimatedAudioMs);
      respState.addSegmentAudio(estimatedAudioMs);
      respState.endSegment();
      respState.sent(estimatedAudioMs);
    }
    noticeRecorded = true;
    const noticeTurn: VoiceCallTurnRecord = { speaker: 'assistant', text, timestampMs: Date.now(), hasCachedAudio };
    respState.attachReceipt(noticeTurn);
    appendCallTurns(callTurns, noticeTurn);
    onAssistantSpoken?.(text);
    sendEvent('response.audio_transcript.done', { response_id: respId, item_id: outItemId, transcript: text });
    sendEvent('response.audio.done', { response_id: respId });
    sendEvent('response.playback.done', { response_id: respId, item_id: outItemId });
    sendEvent('response.done', { response: { id: respId, status: 'completed' } });
    setActiveResponse?.(null);
    return { outItemId, emittedAudio, estimatedAudioMs };
  }

  async function processVoiceTurn(
    session: PendingVoiceSession,
    activeCall: ActiveAgentCall,
    sendEvent: SendVoiceEvent,
    itemId: string,
    userText: string,
    userPcm: Buffer | null,
    callTurns: VoiceCallTurnRecord[],
    setActiveResponse?: (resp: VoiceResponse | null) => void,
    hooks?: VoiceTurnHooks,
    respState = new VoiceResponse(),
  ): Promise<void> {
    const turnAgentId = session.agentId;
    const { respId, outItemId } = respState;
    setActiveResponse?.(respState);
    if (respState.cancelled || respState.abortController.signal.aborted) {
      setActiveResponse?.(null);
      return;
    }
    const now = Date.now();
    const agent = db.getAgentRecord(turnAgentId);
    const botName = agent?.name ?? 'RokBot';
    const ownerUserId = agent?.ownerUserId ?? session.userId;

    let resolvedUserText = userText.trim();
    let userWav: Buffer | null = null;
    let sttDroppedAsEcho = false;
    let sttEmptyTranscript = false;
    let sttErrorDetail: string | undefined;
    let prefetchedVision: Promise<unknown> | undefined;
    if (userPcm && userPcm.length > 0) {
      prefetchedVision = hooks?.vision?.prefetchFrame();
      const sttPcm = normalizePcm16ForStt(userPcm);
      userWav = encodePcm16ToWav(sttPcm, SAMPLE_RATE, 1);
      if (!resolvedUserText) {
        const stt = await transcribeAudio(db.dataDir, {
          audio: userWav,
          mimeType: 'audio/wav',
          filename: 'voice-turn.wav',
          signal: respState.abortController.signal,
          language: activeCall.voice.language,
          fetchImpl,
          onError: (err) => {
            sttErrorDetail = err;
          },
        });
        if (respState.cancelled || respState.abortController.signal.aborted) {
          if (!respState.cancelled) {
            respState.completed = true;
            respState.drained = true;
          }
          setActiveResponse?.(null);
          return;
        }
        const sttText = stt?.text?.trim() ?? '';
        if (sttText) {
          const recentBotText = hooks?.getRecentAssistantEcho();
          if (recentBotText) {
            const cleaned = stripAssistantEchoFromTranscript(sttText, recentBotText);
            if (!cleaned) {
              sttDroppedAsEcho = true;
            } else {
              resolvedUserText = cleaned;
            }
          } else {
            resolvedUserText = sttText;
          }
        } else if (stt) {
          // STT provider succeeded normally (HTTP 200) but transcribed silence/inaudible audio as empty text.
          sttEmptyTranscript = true;
        }
      }
    }
    if (sttDroppedAsEcho) {
      // Pure speaker self-echo transcribed from playback; ignore silently without triggering a self-reply.
      respState.completed = true;
      respState.drained = true;
      setActiveResponse?.(null);
      return;
    }
    if (sttEmptyTranscript) {
      // STT returned empty transcript for silence or brief noise; do not report stt_unavailable or trigger a reply.
      respState.completed = true;
      respState.drained = true;
      setActiveResponse?.(null);
      sendEvent('response.cancelled', { response_id: respId });
      return;
    }
    if (!resolvedUserText) {
      // Fail closed when real audio PCM was submitted in non-demo mode and STT failed or is unconfigured
      if (userPcm && userPcm.length > 0 && !isDemoVoiceMode(turnAgentId)) {
        const sttMsg = sttErrorDetail
          ? `Speech transcription failed: ${sttErrorDetail}`
          : 'STT provider is unconfigured';
        sendEvent('error', {
          error: {
            type: 'server_error',
            code: 'stt_unavailable',
            message: sttMsg,
          },
          code: 'stt_unavailable',
          message: sttMsg,
        });
        respState.completed = true;
        respState.drained = true;
        setActiveResponse?.(null);
        return;
      }
      resolvedUserText = '语音对话输入';
    }

    if (respState.cancelled || respState.abortController.signal.aborted) {
      if (!respState.cancelled) {
        respState.completed = true;
        respState.drained = true;
      }
      setActiveResponse?.(null);
      return;
    }

    let userCached = false;
    if (userWav) {
      userCached = context.cacheTurnWav(turnAgentId, 'user', resolvedUserText, userWav);
    }

    const caller: VoiceCallTurnRecord = {
      speaker: 'user', text: resolvedUserText, timestampMs: now, hasCachedAudio: userCached,
    };

    const isDemoMode = isDemoVoiceMode(turnAgentId);
    const chunker = new VoiceSentenceChunker();
    const pcmCoalescer = new PcmStreamCoalescer();
    let streamedReplySoFar = '';
    let turnRecorded = false;
    let chunkIndex = 0;
    let emittedAnyAudioChunk = false;
    let ttsErrorDetail: string | undefined;
    let ttsErrorEmitted = false;
    let segmentUsedEstimatedFallback = false;
    const mp3Cache = new BoundedReplayAudioBuffer();
    const pcmCache = new BoundedReplayAudioBuffer();
    let streamedPcmBytes = 0;

    const recordInterruptedTurn = () => {
      if (turnRecorded) return;
      turnRecorded = true;
      chunker.buffer = '';
      chunker.carryTag = '';
      mp3Cache.clear();
      pcmCache.clear();
      setActiveResponse?.(null);
      // Also separate two callers when cancelled before the first token. Otherwise
      // strict role alternation would merge the new prompt into the previous one.
      const interrupted: VoiceCallTurnRecord = {
        speaker: 'assistant',
        text: `${streamedReplySoFar.trim()} [interrupted]`.trim(),
        timestampMs: now + 5,
        hasCachedAudio: false,
      };
      respState.attachReceipt(interrupted);
      hooks?.onAssistantSpoken(interrupted.modelFacingText ?? '');
      appendCallTurns(callTurns, caller, interrupted);
    };

    // Persist synchronously on cancellation. A socket close may save the receipt
    // before an aborted provider settles its promise.
    respState.onInterrupt = recordInterruptedTurn;

    // Emit user STT completion + response header immediately so client subtitles stream live from token #1
    sendEvent('conversation.item.input_audio_transcription.completed', { response_id: respId, item_id: itemId, transcript: resolvedUserText });
    sendEvent('response.created', { response: { id: respId, status: 'in_progress' } });
    sendEvent('response.output_item.added', { response_id: respId, item: { id: outItemId, role: 'assistant' } });

    const emitPcmBuffers = (buffers: Buffer[]) => {
      for (const pcm of buffers) {
        if (respState.cancelled || respState.abortController.signal.aborted || pcm.length === 0) return;
        streamedPcmBytes += pcm.length;
        pcmCache.push(pcm);
        respState.sent(pcm.length / (SAMPLE_RATE * 2 / 1000));
        sendEvent('response.audio.delta', {
          response_id: respId,
          item_id: outItemId,
          delta: pcm.toString('base64'),
        });
      }
    };

    const emitTtsUnavailableIfNeeded = () => {
      if (
        ttsErrorEmitted ||
        emittedAnyAudioChunk ||
        isDemoMode ||
        respState.cancelled ||
        respState.abortController.signal.aborted
      ) {
        return;
      }
      ttsErrorEmitted = true;
      const ttsMsg = ttsErrorDetail
        ? `Text-to-speech failed: ${ttsErrorDetail}`
        : 'Text-to-speech synthesis failed or TTS provider is unavailable';
      sendEvent('error', {
        error: {
          type: 'server_error',
          code: 'tts_unavailable',
          message: ttsMsg,
        },
        code: 'tts_unavailable',
        message: ttsMsg,
      });
    };

    const pipeline = createVoiceSynthesisPipeline<VoiceTtsStreamChunk>({
      prefetch: 1,
      signal: respState.abortController.signal,
      synthesize: (text, sig) =>
        synthesizeSpeechStreamAudio({
          text,
          voice: activeCall.voice.voiceId,
          speed: activeCall.voice.speed,
          signal: sig,
          dataDir: db.dataDir,
          fetchImpl,
          allowDemoFallback: isDemoMode,
          onError: (err) => {
            ttsErrorDetail = err;
          },
        }),
      onSegmentStart: (text) => {
        segmentUsedEstimatedFallback = false;
        respState.beginSegment(text, estimateSpokenVoiceDurationMs(text, activeCall.voice.speed));
      },
      onSegmentEnd: () => respState.endSegment(),
      onChunk: (chunk, text) => {
        if (respState.cancelled || respState.abortController.signal.aborted) return;
        if (chunk.kind === 'pcm') {
          if (chunk.data.length === 0) return;
          emittedAnyAudioChunk = true;
          respState.addSegmentAudio(chunk.data.length / (SAMPLE_RATE * 2 / 1000));
          emitPcmBuffers(pcmCoalescer.push(chunk.data));
        } else if (chunk.data.length > 0) {
          emittedAnyAudioChunk = true;
          const parsedMs = parseMp3DurationMs(chunk.data);
          let ms: number;
          if (parsedMs !== null) {
            ms = parsedMs;
          } else if (!segmentUsedEstimatedFallback) {
            segmentUsedEstimatedFallback = true;
            ms = estimateSpokenVoiceDurationMs(text, activeCall.voice.speed);
          } else {
            ms = Math.max(50, Math.round((chunk.data.length / 6000) * 1000));
          }
          respState.addSegmentAudio(ms);
          respState.sent(ms);
          if (chunk.contentType.includes('mpeg') || chunk.contentType.includes('mp3')) {
            mp3Cache.push(chunk.data);
          }
          sendEvent('response.audio.mp3', {
            response_id: respId,
            item_id: outItemId,
            chunk_index: chunkIndex++,
            is_chunk: true,
            audio: chunk.data.toString('base64'),
            mimeType: chunk.contentType,
          });
        }
      },
    });

    const enqueueSpeakableSegment = (rawSegment: string) => {
      if (respState.cancelled || respState.abortController.signal.aborted) return;
      const speakable = stripMarkdownForSpeech(rawSegment);
      if (!speakable) return;
      pipeline.push(speakable);
    };

    const feedTextDelta = (delta: string) => {
      if (!delta || respState.cancelled || respState.abortController.signal.aborted) return;
      streamedReplySoFar += delta;
      sendEvent('response.audio_transcript.delta', { response_id: respId, item_id: outItemId, delta });
      for (const seg of chunker.push(delta)) {
        enqueueSpeakableSegment(seg);
      }
    };

    let replyText = '';
    let endVoiceCallRequested = false;
    let endVoiceCallReason: string | undefined;
    if (!isDemoMode && kernel) {
      if (prefetchedVision) {
        await prefetchedVision;
      }
      if (respState.cancelled || respState.abortController.signal.aborted) {
        recordInterruptedTurn();
        return;
      }
      const visionContext = hooks?.vision?.getTurnContext();
      const sidecar = activeCall.sidecar ??= new VoiceSidecarState();
      const llmRes = await kernel.streamVoiceTurn(
        turnAgentId,
        ownerUserId,
        resolvedUserText,
        (delta) => feedTextDelta(delta),
        respState.abortController.signal,
        [...callTurns],
        visionContext,
        { responseId: respId, session: sidecar, caller },
      );

      if (respState.cancelled || respState.abortController.signal.aborted) {
        await pipeline.finish().catch(() => {});
        recordInterruptedTurn();
        return;
      }

      if (!llmRes.ok || !llmRes.text.trim()) {
        await pipeline.finish().catch(() => {});
        if (respState.abortController.signal.aborted) {
          recordInterruptedTurn();
          return;
        }
        // Preserve both the user turn and an assistant failure boundary so adjacent user turns never coalesce.
        if (!turnRecorded) {
          turnRecorded = true;
          appendCallTurns(callTurns, caller, {
            speaker: 'assistant',
            text: '[failed]',
            modelFacingText: '[previous assistant reply failed]',
            timestampMs: now + 5,
            hasCachedAudio: false,
          });
        }
        const errCode = llmRes.errorCode || 'voice_llm_failed';
        const errMsg = llmRes.error || 'Voice model returned an empty reply.';
        sendEvent('error', {
          error: {
            type: 'server_error',
            code: errCode,
            message: errMsg,
          },
          code: errCode,
          message: errMsg,
        });
        sendEvent('response.done', { response: { id: respId, status: 'failed' } });
        respState.completed = true;
        if (!emittedAnyAudioChunk) {
          respState.drained = true;
        }
        setActiveResponse?.(null);
        return;
      }
      replyText = llmRes.text;
      if (llmRes.endVoiceCall) {
        endVoiceCallRequested = true;
        endVoiceCallReason = llmRes.endVoiceCallReason;
      }
    }

    if (respState.cancelled || respState.abortController.signal.aborted) {
      await pipeline.finish().catch(() => {});
      recordInterruptedTurn();
      return;
    }

    if (!replyText) {
      replyText = buildVoiceReply(botName, resolvedUserText);
      feedTextDelta(replyText);
    }

    if (!respState.cancelled && !respState.abortController.signal.aborted) {
      for (const seg of chunker.flush()) {
        enqueueSpeakableSegment(seg);
      }
    }

    await pipeline.finish().catch((err) => {
      if (!ttsErrorDetail) {
        ttsErrorDetail = err instanceof Error ? err.message : String(err);
      }
    });

    if (!respState.cancelled && !respState.abortController.signal.aborted) {
      emitPcmBuffers(pcmCoalescer.flush());
      if (ttsErrorDetail || !emittedAnyAudioChunk) {
        emitTtsUnavailableIfNeeded();
      }
    }

    if (respState.cancelled || respState.abortController.signal.aborted) {
      recordInterruptedTurn();
      return;
    }

    const botTurnRecord: VoiceCallTurnRecord = {
      speaker: 'assistant',
      text: replyText,
      timestampMs: now + 5,
      hasCachedAudio: false,
    };

    let estimatedAudioMs = 0;
    if (mp3Cache.hasChunks && streamedPcmBytes === 0) {
      const normalizedMp3 = Buffer.concat(
        mp3Cache.take().map((chunk, idx) => (idx === 0 ? chunk : stripId3v2Header(chunk))),
      );
      estimatedAudioMs = estimateMp3DurationMs(normalizedMp3, replyText, activeCall.voice.speed);
      botTurnRecord.hasCachedAudio = context.cacheTurnAudio(
        turnAgentId,
        'assistant',
        replyText,
        normalizedMp3,
        'audio/mpeg',
      );
    } else if (pcmCache.hasChunks) {
      const combinedPcm = Buffer.concat(pcmCache.take());
      estimatedAudioMs = Math.max(250, Math.round((combinedPcm.length / (SAMPLE_RATE * 2)) * 1000));
      const combinedWav = encodePcm16ToWav(combinedPcm, SAMPLE_RATE, 1);
      botTurnRecord.hasCachedAudio = context.cacheTurnWav(turnAgentId, 'assistant', replyText, combinedWav);
    } else if (streamedPcmBytes > 0) {
      estimatedAudioMs = Math.max(250, Math.round((streamedPcmBytes / (SAMPLE_RATE * 2)) * 1000));
    } else if (replyText.trim()) {
      estimatedAudioMs = estimateSpokenVoiceDurationMs(replyText, activeCall.voice.speed);
    }
    mp3Cache.clear();
    pcmCache.clear();

    if (respState.cancelled || respState.abortController.signal.aborted) {
      recordInterruptedTurn();
      return;
    }

    if (!turnRecorded) {
      turnRecorded = true;
      respState.attachReceipt(botTurnRecord);
      appendCallTurns(callTurns, caller, botTurnRecord);
    }

    const updated = db.updateAgentFields(turnAgentId, {
      lastActivityAtMs: now + 5,
    });

    if (updated) {
      bus?.publish(
        'agent-upserted',
        { activeAgentId: turnAgentId, agent: db.toAgentSummary(updated, false) },
        { ownerUserId: updated.ownerUserId, agentId: turnAgentId },
      );
    }

    if (respState.cancelled || respState.abortController.signal.aborted) {
      setActiveResponse?.(null);
      return;
    }

    respState.completed = true;
    hooks?.onAssistantSpoken(replyText);
    sendEvent('response.audio_transcript.done', { response_id: respId, item_id: outItemId, transcript: replyText });
    sendEvent('response.audio.done', { response_id: respId });
    sendEvent('response.playback.done', { response_id: respId, item_id: outItemId });
    sendEvent('response.done', { response: { id: respId, status: 'completed' } });
    setActiveResponse?.(null);
    if (endVoiceCallRequested) {
      hooks?.onEndCallRequested?.({
        reason: endVoiceCallReason,
        afterItemId: outItemId,
        waitForPlayback: emittedAnyAudioChunk || Boolean(replyText.trim()),
        estimatedAudioMs,
        spokenText: replyText,
      });
    }
  }

  return { speakSystemNotice, processVoiceTurn };
}
