import type { FetchLike } from '../../kernel/providers/types.js';
import type { HostDatabase } from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import { newToken } from '../../util/ids.js';
import { VoiceSentenceChunker, createVoiceSynthesisPipeline } from '../voice-stream-audio.js';
import {
  hasAnyVoiceTtsConfigured,
  normalizeVoicePreference,
  stripId3v2Header,
  stripMarkdownForSpeech,
  synthesizeDemoWav,
  synthesizeSpeechRawStreamAudio,
} from '../voice-synthesis.js';
import { LiveAudioBuffer } from './live-audio-stream.js';
import type { VoiceReplay } from './replay.js';

const MAX_TICKETS = 256;
export const MAX_TICKETS_PER_USER = 32;
export const LIVE_TICKET_TTL_MS = 2 * 60 * 1000;
const FILE_TICKET_TTL_MS = 5 * 60 * 1000;
const LIVE_IDLE_ABORT_MS = 20_000;
export const LIVE_ORPHAN_ABORT_GRACE_MS = 30_000;

export type AudioStreamTicketEntry =
  | {
      kind: 'live';
      userId: string;
      buffer: LiveAudioBuffer;
      expiresAtMs: number;
      idleTimer?: ReturnType<typeof setTimeout>;
      ttlTimer?: ReturnType<typeof setTimeout>;
      touched: boolean;
    }
  | {
      kind: 'file';
      userId: string;
      absPath: string;
      contentType: string;
      fileName: string;
      expiresAtMs: number;
      readyPromise?: Promise<void>;
    };

export class AudioStreamTicketStore {
  private readonly tickets = new Map<string, AudioStreamTicketEntry>();
  private readonly orphanedLiveBuffers = new Map<LiveAudioBuffer, ReturnType<typeof setTimeout>>();
  private readonly maxTickets: number;
  private readonly maxTicketsPerUser: number;
  private readonly orphanGraceMs: number;

  constructor(opts: { maxTickets?: number; maxTicketsPerUser?: number; orphanGraceMs?: number } = {}) {
    this.maxTickets = Math.max(1, opts.maxTickets ?? MAX_TICKETS);
    this.maxTicketsPerUser = Math.max(1, opts.maxTicketsPerUser ?? MAX_TICKETS_PER_USER);
    this.orphanGraceMs = Math.max(1, opts.orphanGraceMs ?? LIVE_ORPHAN_ABORT_GRACE_MS);
  }

  private normalizeUserId(userId?: string): string {
    const clean = typeof userId === 'string' ? userId.trim() : '';
    return clean || '__anonymous__';
  }

  private findOldestForUser(userId: string): [string, AudioStreamTicketEntry] | undefined {
    for (const pair of this.tickets.entries()) {
      if (pair[1].userId === userId) return pair;
    }
    return undefined;
  }

  private findEvictionFallback(): [string, AudioStreamTicketEntry] | undefined {
    const counts = new Map<string, number>();
    for (const entry of this.tickets.values()) {
      counts.set(entry.userId, (counts.get(entry.userId) ?? 0) + 1);
    }
    let largestUser: string | undefined;
    let largestCount = 0;
    for (const [uid, count] of counts.entries()) {
      if (count > largestCount) {
        largestCount = count;
        largestUser = uid;
      }
    }
    return (largestUser ? this.findOldestForUser(largestUser) : undefined) ?? this.tickets.entries().next().value;
  }

  private prune(now = Date.now(), incomingUserId?: string): void {
    for (const [id, entry] of this.tickets.entries()) {
      if (entry.expiresAtMs <= now) {
        this.deleteEntry(id, entry);
      }
    }
    if (incomingUserId) {
      let userCount = 0;
      for (const entry of this.tickets.values()) {
        if (entry.userId === incomingUserId) userCount += 1;
      }
      while (userCount >= this.maxTicketsPerUser) {
        const oldestUserEntry = this.findOldestForUser(incomingUserId);
        if (!oldestUserEntry) break;
        this.deleteEntry(oldestUserEntry[0], oldestUserEntry[1]);
        userCount -= 1;
      }
    }
    while (this.tickets.size >= this.maxTickets) {
      const candidate =
        (incomingUserId ? this.findOldestForUser(incomingUserId) : undefined) ??
        this.findEvictionFallback();
      if (!candidate) break;
      this.deleteEntry(candidate[0], candidate[1]);
    }
  }

  private deleteEntry(id: string, entry: AudioStreamTicketEntry, forceAbort = false): void {
    if (entry.kind === 'live') {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      if (entry.ttlTimer) {
        clearTimeout(entry.ttlTimer);
        entry.ttlTimer = undefined;
      }
      if (forceAbort || entry.buffer.activeReaders === 0) {
        const existingOrphanTimer = this.orphanedLiveBuffers.get(entry.buffer);
        if (existingOrphanTimer) {
          clearTimeout(existingOrphanTimer);
          this.orphanedLiveBuffers.delete(entry.buffer);
        }
        entry.buffer.abort();
      } else if (!entry.buffer.done && !this.orphanedLiveBuffers.has(entry.buffer)) {
        // Bound orphaned active-reader streams so upstream TTS cannot leak indefinitely
        // after capacity eviction or TTL expiry while still letting healthy readers finish.
        const graceTimer = setTimeout(() => {
          this.orphanedLiveBuffers.delete(entry.buffer);
          if (!entry.buffer.done) {
            entry.buffer.abort();
          }
        }, this.orphanGraceMs);
        graceTimer.unref?.();
        this.orphanedLiveBuffers.set(entry.buffer, graceTimer);
      }
    }
    this.tickets.delete(id);
  }

  private registerLiveTicket(buffer: LiveAudioBuffer, userId?: string): { ticket: string; expiresAtMs: number } {
    const ownerUserId = this.normalizeUserId(userId);
    this.prune(Date.now(), ownerUserId);
    const ticket = newToken();
    const existing = this.tickets.get(ticket);
    if (existing) {
      this.deleteEntry(ticket, existing);
    }
    const expiresAtMs = Date.now() + LIVE_TICKET_TTL_MS;
    const entry: AudioStreamTicketEntry = {
      kind: 'live',
      userId: ownerUserId,
      buffer,
      expiresAtMs,
      touched: false,
    };
    const idleTimer = setTimeout(() => {
      if (!entry.touched && this.tickets.get(ticket) === entry) {
        this.deleteEntry(ticket, entry);
      }
    }, LIVE_IDLE_ABORT_MS);
    idleTimer.unref?.();
    entry.idleTimer = idleTimer;

    const ttlTimer = setTimeout(() => {
      if (this.tickets.get(ticket) === entry) {
        this.deleteEntry(ticket, entry);
      }
    }, LIVE_TICKET_TTL_MS);
    ttlTimer.unref?.();
    entry.ttlTimer = ttlTimer;

    this.tickets.set(ticket, entry);
    return { ticket, expiresAtMs };
  }

  private registerFileTicket(
    file: {
      absPath: string;
      contentType: string;
      fileName: string;
      readyPromise?: Promise<void>;
    },
    userId?: string,
  ): { ticket: string; expiresAtMs: number } {
    const ownerUserId = this.normalizeUserId(userId);
    this.prune(Date.now(), ownerUserId);
    const ticket = newToken();
    const existing = this.tickets.get(ticket);
    if (existing) {
      this.deleteEntry(ticket, existing);
    }
    const expiresAtMs = Date.now() + FILE_TICKET_TTL_MS;
    this.tickets.set(ticket, {
      kind: 'file',
      userId: ownerUserId,
      absPath: file.absPath,
      contentType: file.contentType,
      fileName: file.fileName,
      expiresAtMs,
      readyPromise: file.readyPromise,
    });
    return { ticket, expiresAtMs };
  }

  get(ticket: string): AudioStreamTicketEntry | null {
    this.prune();
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    if (entry.expiresAtMs <= Date.now()) {
      this.deleteEntry(ticket, entry);
      return null;
    }
    if (entry.kind === 'live' && !entry.touched) {
      entry.touched = true;
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
    }
    return entry;
  }

  createSpeechStream(opts: {
    text: string;
    voice?: string;
    speed?: number;
    userId?: string;
    dataDir: string;
    fetchImpl?: FetchLike;
  }): { ok: true; streamUrl: string; mimeType: string; expiresAtMs: number } {
    const cleaned = stripMarkdownForSpeech(opts.text) || opts.text.trim() || ' ';
    const hasTts = hasAnyVoiceTtsConfigured(opts.dataDir);
    const buffer = new LiveAudioBuffer();
    buffer.setContentType(hasTts ? 'audio/mpeg' : 'audio/wav');
    const { ticket, expiresAtMs } = this.registerLiveTicket(buffer, opts.userId);

    void this.runSpeechStream(buffer, {
      text: cleaned,
      voice: opts.voice,
      speed: opts.speed,
      dataDir: opts.dataDir,
      fetchImpl: opts.fetchImpl,
      hasTts,
    });

    return {
      ok: true,
      streamUrl: `/local/audio/speech/stream?ticket=${encodeURIComponent(ticket)}`,
      mimeType: hasTts ? 'audio/mpeg' : 'audio/wav',
      expiresAtMs,
    };
  }

  private async runSpeechStream(
    buffer: LiveAudioBuffer,
    opts: {
      text: string;
      voice?: string;
      speed?: number;
      dataDir: string;
      fetchImpl?: FetchLike;
      hasTts: boolean;
    },
  ): Promise<void> {
    const signal = buffer.abortController.signal;
    const pushDemoFallback = () => {
      if (signal.aborted || buffer.totalBytes > 0) return;
      const demo = synthesizeDemoWav(opts.text, { voiceId: opts.voice, speed: opts.speed });
      buffer.setContentType('audio/wav');
      buffer.push(demo.wav);
    };

    try {
      if (!opts.hasTts) {
        pushDemoFallback();
        buffer.finish();
        return;
      }

      const streamSingleShot = async (streamText: string) => {
        let streamError = '';
        for await (const chunk of synthesizeSpeechRawStreamAudio({
          text: streamText,
          voice: opts.voice,
          speed: opts.speed,
          signal,
          dataDir: opts.dataDir,
          fetchImpl: opts.fetchImpl,
          allowDemoFallback: false,
          onError: (msg) => {
            if (!streamError) streamError = msg;
          },
        })) {
          if (signal.aborted) return;
          if (buffer.totalBytes === 0 && chunk.contentType) {
            buffer.setContentType(chunk.contentType);
          }
          buffer.push(chunk.data);
        }
        if (streamError && !signal.aborted) {
          throw new Error(streamError);
        }
      };

      if (opts.text.length <= 180) {
        await streamSingleShot(opts.text);
        if (buffer.totalBytes === 0) pushDemoFallback();
        buffer.finish();
        return;
      }

      const chunker = new VoiceSentenceChunker();
      const segments = [...chunker.push(opts.text), ...chunker.flush()];
      if (segments.length <= 1) {
        await streamSingleShot(opts.text);
        if (buffer.totalBytes === 0) pushDemoFallback();
        buffer.finish();
        return;
      }

      const pipelineAbort = new AbortController();
      const onOuterAbort = () => pipelineAbort.abort();
      signal.addEventListener('abort', onOuterAbort, { once: true });
      let segmentIdx = -1;
      let isFirstChunkOfSegment = true;
      let fallbackToSingleShot = false;

      try {
        const pipeline = createVoiceSynthesisPipeline<{ data: Buffer; contentType: string }>({
          prefetch: 1,
          signal: pipelineAbort.signal,
          synthesize: async function* (segText, segSig) {
            let segErr = '';
            for await (const chunk of synthesizeSpeechRawStreamAudio({
              text: segText,
              voice: opts.voice,
              speed: opts.speed,
              signal: segSig,
              dataDir: opts.dataDir,
              fetchImpl: opts.fetchImpl,
              allowDemoFallback: false,
              onError: (msg) => {
                if (!segErr) segErr = msg;
              },
            })) {
              yield chunk;
            }
            if (segErr && !segSig?.aborted) {
              throw new Error(segErr);
            }
          },
          onSegmentStart: () => {
            segmentIdx += 1;
            isFirstChunkOfSegment = true;
          },
          onChunk: (chunk) => {
            if (signal.aborted || fallbackToSingleShot || chunk.data.length === 0) return;
            const isMp3 = chunk.contentType.toLowerCase().includes('mpeg') || chunk.contentType.toLowerCase().includes('mp3');
            if (segmentIdx === 0 && isFirstChunkOfSegment && !isMp3) {
              // Avoid concatenating multi-segment non-MP3 containers (e.g., WAV RIFF headers).
              fallbackToSingleShot = true;
              pipelineAbort.abort();
              return;
            }
            if (buffer.totalBytes === 0 && chunk.contentType) {
              buffer.setContentType(chunk.contentType);
            }
            const out =
              segmentIdx > 0 && isFirstChunkOfSegment && isMp3
                ? stripId3v2Header(chunk.data)
                : chunk.data;
            isFirstChunkOfSegment = false;
            if (out.length > 0) {
              buffer.push(out);
            }
          },
        });
        for (const seg of segments) {
          pipeline.push(seg);
        }
        try {
          await pipeline.finish();
        } catch (pipelineErr) {
          if (!fallbackToSingleShot) {
            throw pipelineErr;
          }
        }
      } finally {
        signal.removeEventListener('abort', onOuterAbort);
      }

      if (fallbackToSingleShot && !signal.aborted && buffer.totalBytes === 0) {
        for await (const chunk of synthesizeSpeechRawStreamAudio({
          text: opts.text,
          voice: opts.voice,
          speed: opts.speed,
          signal,
          dataDir: opts.dataDir,
          fetchImpl: opts.fetchImpl,
          allowDemoFallback: false,
        })) {
          if (signal.aborted) return;
          if (buffer.totalBytes === 0 && chunk.contentType) {
            buffer.setContentType(chunk.contentType);
          }
          buffer.push(chunk.data);
        }
      }

      if (buffer.totalBytes === 0) pushDemoFallback();
      buffer.finish();
    } catch (err) {
      if (signal.aborted) return;
      if (buffer.totalBytes === 0) {
        pushDemoFallback();
        if (buffer.totalBytes > 0) {
          buffer.finish();
          return;
        }
      }
      buffer.fail(err instanceof Error ? err.message : String(err));
    }
  }

  createReplayStream(opts: {
    agentId: string;
    speaker: 'user' | 'assistant';
    text: string;
    voice?: unknown;
    userId?: string;
    replay: VoiceReplay;
    db: HostDatabase;
    fetchImpl?: FetchLike;
  }): {
    ok: true;
    source: 'cache' | 'tts';
    mimeType: string;
    durationMs?: number;
    streamUrl: string;
    expiresAtMs: number;
  } {
    const trimmed = opts.text.trim();
    if (!trimmed) {
      throw new HttpError(400, 'text is required');
    }
    const agent = opts.db.getAgentRecord(opts.agentId);
    const ownerUserId = this.normalizeUserId(opts.userId ?? agent?.ownerUserId);

    const cached = opts.replay.resolveCachedTurnAudioFile(opts.agentId, opts.speaker, trimmed, opts.voice);
    return this.buildReplayStreamResponse(opts, trimmed, agent, ownerUserId, cached);
  }

  async createReplayStreamAsync(opts: {
    agentId: string;
    speaker: 'user' | 'assistant';
    text: string;
    voice?: unknown;
    userId?: string;
    replay: VoiceReplay;
    db: HostDatabase;
    fetchImpl?: FetchLike;
  }): Promise<{
    ok: true;
    source: 'cache' | 'tts';
    mimeType: string;
    durationMs?: number;
    streamUrl: string;
    expiresAtMs: number;
  }> {
    const trimmed = opts.text.trim();
    if (!trimmed) {
      throw new HttpError(400, 'text is required');
    }
    const agent = opts.db.getAgentRecord(opts.agentId);
    const ownerUserId = this.normalizeUserId(opts.userId ?? agent?.ownerUserId);

    const cached = await opts.replay.resolveCachedTurnAudioFileAsync(opts.agentId, opts.speaker, trimmed, opts.voice);
    return this.buildReplayStreamResponse(opts, trimmed, agent, ownerUserId, cached);
  }

  private buildReplayStreamResponse(
    opts: {
      agentId: string;
      speaker: 'user' | 'assistant';
      text: string;
      voice?: unknown;
      userId?: string;
      replay: VoiceReplay;
      db: HostDatabase;
      fetchImpl?: FetchLike;
    },
    trimmed: string,
    agent: ReturnType<HostDatabase['getAgentRecord']>,
    ownerUserId: string | undefined,
    cached: ReturnType<VoiceReplay['resolveCachedTurnAudioFile']>,
  ): {
    ok: true;
    source: 'cache' | 'tts';
    mimeType: string;
    durationMs?: number;
    streamUrl: string;
    expiresAtMs: number;
  } {
    if (cached) {
      const ext = cached.mimeType === 'audio/mpeg' ? 'mp3' : 'wav';
      const { ticket, expiresAtMs } = this.registerFileTicket(
        {
          absPath: cached.filePath,
          contentType: cached.mimeType,
          fileName: `replay.${ext}`,
          readyPromise: cached.pendingPromise,
        },
        ownerUserId,
      );
      return {
        ok: true,
        source: 'cache',
        mimeType: cached.mimeType,
        durationMs: cached.durationMs,
        streamUrl: `/local/voice/replay/stream?ticket=${encodeURIComponent(ticket)}`,
        expiresAtMs,
      };
    }

    if (opts.speaker === 'user') {
      throw new HttpError(404, 'Audio cache expired', undefined, {
        ok: false,
        error: 'Audio cache expired',
        code: 'cache_expired',
      });
    }

    const resolvedVoice = normalizeVoicePreference(opts.voice, normalizeVoicePreference(agent?.voice));
    const hasTts = hasAnyVoiceTtsConfigured(opts.db.dataDir);
    const buffer = new LiveAudioBuffer();
    buffer.setContentType(hasTts ? 'audio/mpeg' : 'audio/wav');
    const { ticket, expiresAtMs } = this.registerLiveTicket(buffer, ownerUserId);

    void (async () => {
      const signal = buffer.abortController.signal;
      let lastError = '';
      try {
        for await (const chunk of synthesizeSpeechRawStreamAudio({
          text: trimmed,
          voice: resolvedVoice.voiceId,
          speed: resolvedVoice.speed,
          signal,
          dataDir: opts.db.dataDir,
          fetchImpl: opts.fetchImpl,
          allowDemoFallback: true,
          onError: (err) => {
            if (!lastError) lastError = err;
          },
        })) {
          if (signal.aborted) return;
          if (chunk.data.length === 0) continue;
          if (buffer.totalBytes === 0 && chunk.contentType) {
            buffer.setContentType(chunk.contentType);
          }
          buffer.push(chunk.data);
        }
        if (signal.aborted) return;
        if (lastError || buffer.totalBytes === 0) {
          buffer.fail(lastError || 'empty TTS audio stream');
          return;
        }
        const full = buffer.concatBuffer();
        const mimeType: 'audio/mpeg' | 'audio/wav' =
          buffer.contentType.includes('mpeg') || buffer.contentType.includes('mp3')
            ? 'audio/mpeg'
            : 'audio/wav';
        opts.replay.cacheTurnAudio(opts.agentId, 'assistant', trimmed, full, mimeType, resolvedVoice);
        buffer.finish();
      } catch (err) {
        if (!signal.aborted) {
          buffer.fail(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return {
      ok: true,
      source: 'tts',
      mimeType: hasTts ? 'audio/mpeg' : 'audio/wav',
      streamUrl: `/local/voice/replay/stream?ticket=${encodeURIComponent(ticket)}`,
      expiresAtMs,
    };
  }

  closeAll(): void {
    for (const [id, entry] of this.tickets.entries()) {
      this.deleteEntry(id, entry, true);
    }
    for (const [buffer, timer] of this.orphanedLiveBuffers.entries()) {
      clearTimeout(timer);
      buffer.abort();
    }
    this.orphanedLiveBuffers.clear();
  }
}
