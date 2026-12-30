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
const LIVE_TICKET_TTL_MS = 2 * 60 * 1000;
const FILE_TICKET_TTL_MS = 5 * 60 * 1000;
const LIVE_IDLE_ABORT_MS = 20_000;

export type AudioStreamTicketEntry =
  | {
      kind: 'live';
      buffer: LiveAudioBuffer;
      expiresAtMs: number;
      idleTimer?: ReturnType<typeof setTimeout>;
      touched: boolean;
    }
  | {
      kind: 'file';
      absPath: string;
      contentType: string;
      fileName: string;
      expiresAtMs: number;
    };

export class AudioStreamTicketStore {
  private readonly tickets = new Map<string, AudioStreamTicketEntry>();

  private prune(now = Date.now()): void {
    for (const [id, entry] of this.tickets.entries()) {
      if (entry.expiresAtMs <= now) {
        this.deleteEntry(id, entry);
      }
    }
    while (this.tickets.size >= MAX_TICKETS) {
      const oldest = this.tickets.entries().next().value;
      if (!oldest) break;
      this.deleteEntry(oldest[0], oldest[1]);
    }
  }

  private deleteEntry(id: string, entry: AudioStreamTicketEntry): void {
    if (entry.kind === 'live') {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      entry.buffer.abort();
    }
    this.tickets.delete(id);
  }

  private registerLiveTicket(buffer: LiveAudioBuffer): { ticket: string; expiresAtMs: number } {
    this.prune();
    const ticket = newToken();
    const expiresAtMs = Date.now() + LIVE_TICKET_TTL_MS;
    const entry: AudioStreamTicketEntry = {
      kind: 'live',
      buffer,
      expiresAtMs,
      touched: false,
    };
    const idleTimer = setTimeout(() => {
      if (!entry.touched) {
        buffer.abort();
        this.tickets.delete(ticket);
      }
    }, LIVE_IDLE_ABORT_MS);
    idleTimer.unref?.();
    entry.idleTimer = idleTimer;
    this.tickets.set(ticket, entry);
    return { ticket, expiresAtMs };
  }

  private registerFileTicket(file: {
    absPath: string;
    contentType: string;
    fileName: string;
  }): { ticket: string; expiresAtMs: number } {
    this.prune();
    const ticket = newToken();
    const expiresAtMs = Date.now() + FILE_TICKET_TTL_MS;
    this.tickets.set(ticket, {
      kind: 'file',
      absPath: file.absPath,
      contentType: file.contentType,
      fileName: file.fileName,
      expiresAtMs,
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
    dataDir: string;
    fetchImpl?: FetchLike;
  }): { ok: true; streamUrl: string; mimeType: string; expiresAtMs: number } {
    const cleaned = stripMarkdownForSpeech(opts.text) || opts.text.trim() || ' ';
    const hasTts = hasAnyVoiceTtsConfigured(opts.dataDir);
    const buffer = new LiveAudioBuffer();
    buffer.setContentType(hasTts ? 'audio/mpeg' : 'audio/wav');
    const { ticket, expiresAtMs } = this.registerLiveTicket(buffer);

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

      if (opts.text.length <= 180) {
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
        if (buffer.totalBytes === 0) pushDemoFallback();
        buffer.finish();
        return;
      }

      const chunker = new VoiceSentenceChunker();
      const segments = [...chunker.push(opts.text), ...chunker.flush()];
      if (segments.length <= 1) {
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
          synthesize: (segText, segSig) =>
            synthesizeSpeechRawStreamAudio({
              text: segText,
              voice: opts.voice,
              speed: opts.speed,
              signal: segSig,
              dataDir: opts.dataDir,
              fetchImpl: opts.fetchImpl,
              allowDemoFallback: false,
            }),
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
        await pipeline.finish().catch(() => {});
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

    const cached = opts.replay.resolveCachedTurnAudioFile(opts.agentId, opts.speaker, trimmed);
    if (cached) {
      const ext = cached.mimeType === 'audio/mpeg' ? 'mp3' : 'wav';
      const { ticket, expiresAtMs } = this.registerFileTicket({
        absPath: cached.filePath,
        contentType: cached.mimeType,
        fileName: `replay.${ext}`,
      });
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

    const agent = opts.db.getAgentRecord(opts.agentId);
    const resolvedVoice = normalizeVoicePreference(opts.voice, normalizeVoicePreference(agent?.voice));
    const hasTts = hasAnyVoiceTtsConfigured(opts.db.dataDir);
    const buffer = new LiveAudioBuffer();
    buffer.setContentType(hasTts ? 'audio/mpeg' : 'audio/wav');
    const { ticket, expiresAtMs } = this.registerLiveTicket(buffer);

    void (async () => {
      const signal = buffer.abortController.signal;
      try {
        for await (const chunk of synthesizeSpeechRawStreamAudio({
          text: trimmed,
          voice: resolvedVoice.voiceId,
          speed: resolvedVoice.speed,
          signal,
          dataDir: opts.db.dataDir,
          fetchImpl: opts.fetchImpl,
          allowDemoFallback: true,
        })) {
          if (signal.aborted) return;
          if (buffer.totalBytes === 0 && chunk.contentType) {
            buffer.setContentType(chunk.contentType);
          }
          buffer.push(chunk.data);
        }
        if (buffer.totalBytes > 0 && !signal.aborted) {
          const full = buffer.concatBuffer();
          const mimeType: 'audio/mpeg' | 'audio/wav' =
            buffer.contentType.includes('mpeg') || buffer.contentType.includes('mp3')
              ? 'audio/mpeg'
              : 'audio/wav';
          opts.replay.cacheTurnAudio(opts.agentId, 'assistant', trimmed, full, mimeType);
        }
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
      this.deleteEntry(id, entry);
    }
  }
}
