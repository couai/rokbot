import fs from 'node:fs';
import path from 'node:path';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { HostDatabase } from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import { sha256Hex } from '../../util/ids.js';
import {
  estimateMp3DurationMs,
  estimateWavDurationMs,
  isValidMp3Buffer,
  isValidWavBuffer,
  normalizeVoicePreference,
  synthesizeDemoWav,
  synthesizeSpeechAudio,
  type NormalizedVoicePreference,
} from '../voice-synthesis.js';
import { normalizeCacheText } from './playback-turns.js';

const VOICE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const VOICE_CACHE_TMP_TTL_MS = 60 * 60 * 1000;
const VOICE_CACHE_MAX_BYTES = 100 * 1024 * 1024;
const HEADER_PROBE_BYTES = 64 * 1024;
const PRUNE_DEBOUNCE_MS = 50;

/**
 * Returns the byte offset after any leading ID3v2 tag(s) in an MP3 buffer.
 */
function findMp3AudioStart(buf: Buffer): number {
  let audioStart = 0;
  while (
    audioStart + 10 <= buf.length &&
    buf[audioStart] === 0x49 &&
    buf[audioStart + 1] === 0x44 &&
    buf[audioStart + 2] === 0x33
  ) {
    const flags = buf[audioStart + 5]!;
    const tagSize =
      ((buf[audioStart + 6]! & 0x7f) << 21) |
      ((buf[audioStart + 7]! & 0x7f) << 14) |
      ((buf[audioStart + 8]! & 0x7f) << 7) |
      (buf[audioStart + 9]! & 0x7f);
    audioStart += 10 + tagSize + (flags & 0x10 ? 10 : 0);
  }
  return audioStart;
}

/**
 * Checks whether the first MPEG audio frame carries a Xing, Info, or VBRI total-frame header.
 */
function hasMp3FrameCountTag(buf: Buffer, audioStart: number): boolean {
  if (audioStart >= buf.length) return false;
  const scanLimit = Math.min(buf.length - 4, audioStart + 4096);
  for (let i = audioStart; i <= scanLimit; i++) {
    const b0 = buf[i]!;
    const b1 = buf[i + 1]!;
    const b2 = buf[i + 2]!;
    const b3 = buf[i + 3]!;
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) continue;

    const version = (b1 >> 3) & 0x03;
    const layer = (b1 >> 1) & 0x03;
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const sampleRateIdx = (b2 >> 2) & 0x03;
    const isMono = ((b3 >> 6) & 0x03) === 3;
    if (version === 1 || layer === 0 || bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) {
      continue;
    }

    if (layer === 1) {
      const sideInfoSize = version === 3 ? (isMono ? 17 : 32) : isMono ? 9 : 17;
      const xingOffset = i + 4 + sideInfoSize;
      if (xingOffset + 12 <= buf.length) {
        const tag = buf.toString('ascii', xingOffset, xingOffset + 4);
        if (tag === 'Xing' || tag === 'Info') {
          const flags = buf.readUInt32BE(xingOffset + 4);
          if ((flags & 0x01) !== 0 && buf.readUInt32BE(xingOffset + 8) > 0) {
            return true;
          }
        }
      }
      const vbriOffset = i + 4 + 32;
      if (vbriOffset + 18 <= buf.length && buf.toString('ascii', vbriOffset, vbriOffset + 4) === 'VBRI') {
        if (buf.readUInt32BE(vbriOffset + 14) > 0) {
          return true;
        }
      }
    }
    return false;
  }
  return false;
}

/**
 * Estimates MP3 duration using only a bounded header probe plus the full file size.
 */
function estimateMp3DurationFromProbe(headerBuf: Buffer, totalSize: number, text: string): number {
  if (totalSize <= headerBuf.length) {
    return estimateMp3DurationMs(headerBuf, text);
  }
  const audioStart = findMp3AudioStart(headerBuf);
  const probeMs = estimateMp3DurationMs(headerBuf, text);
  if (hasMp3FrameCountTag(headerBuf, audioStart)) {
    return probeMs;
  }
  const audioOffset = Math.min(Math.max(0, audioStart), headerBuf.length - 1);
  const probeAudioBytes = Math.max(1, headerBuf.length - audioOffset);
  const totalAudioBytes = Math.max(probeAudioBytes, totalSize - audioOffset);
  return Math.max(250, Math.round((probeMs * totalAudioBytes) / probeAudioBytes));
}

export type ReplayTurnParams = {
  agentId: string;
  speaker: 'user' | 'assistant';
  text: string;
  voice?: unknown;
  callId?: string;
};

export type ReplayedTurn = {
  ok: true;
  audioBase64: string;
  audio: string;
  mimeType: 'audio/mpeg' | 'audio/wav';
  source: 'cache' | 'tts';
  durationMs: number;
};

export class VoiceReplay {
  private readonly ensuredDirs = new Set<string>();
  private readonly pendingWrites = new Map<
    string,
    { buf: Buffer; mimeType: 'audio/mpeg' | 'audio/wav'; promise: Promise<void> }
  >();
  private writeSeq = 0;
  private pruneTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneInFlight: Promise<void> | null = null;
  private pruneAgain = false;

  constructor(
    private readonly db: HostDatabase,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private turnCachePath(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
    ext: 'mp3' | 'wav' = 'wav',
    voice?: unknown,
  ): string {
    const safeAgent = agentId.replace(/[^A-Za-z0-9_.-]/g, '_');
    const normText = normalizeCacheText(text);
    let hashInput = `${speaker}\0${normText}`;
    if (speaker === 'assistant') {
      const agent = this.db.getAgentRecord(agentId);
      const resolved = normalizeVoicePreference(voice, normalizeVoicePreference(agent?.voice));
      hashInput = `${speaker}\0${resolved.voiceId}\0${resolved.speed}\0${normText}`;
    }
    const hash = sha256Hex(hashInput);
    return path.join(this.db.voiceCacheDir, safeAgent, `${hash}.${ext}`);
  }

  private enqueueCacheWrite(filePath: string, data: Buffer, mimeType: 'audio/mpeg' | 'audio/wav'): void {
    const prev = this.pendingWrites.get(filePath);
    const writePromise = (prev ? prev.promise : Promise.resolve())
      .then(() => this.writeCacheFileAsync(filePath, data))
      .catch(() => {
        // ignore cache write errors
      })
      .finally(() => {
        const current = this.pendingWrites.get(filePath);
        if (current?.promise === writePromise) {
          this.pendingWrites.delete(filePath);
        }
        this.schedulePrune();
      });
    this.pendingWrites.set(filePath, { buf: data, mimeType, promise: writePromise });
  }

  private async writeCacheFileAsync(filePath: string, data: Buffer): Promise<void> {
    const dir = path.dirname(filePath);
    if (!this.ensuredDirs.has(dir)) {
      await fs.promises.mkdir(dir, { recursive: true });
      this.ensuredDirs.add(dir);
    }
    const tmpPath = `${filePath}.${process.pid}.${++this.writeSeq}.tmp`;
    try {
      try {
        await fs.promises.writeFile(tmpPath, data);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          this.ensuredDirs.delete(dir);
          await fs.promises.mkdir(dir, { recursive: true });
          this.ensuredDirs.add(dir);
          await fs.promises.writeFile(tmpPath, data);
        } else {
          throw err;
        }
      }
      await fs.promises.rename(tmpPath, filePath);
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  private readFileHeaderBytes(filePath: string, maxBytes = HEADER_PROBE_BYTES): Buffer {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      let totalRead = 0;
      while (totalRead < maxBytes) {
        const bytesRead = fs.readSync(fd, buf, totalRead, maxBytes - totalRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      return totalRead === maxBytes ? buf : buf.subarray(0, totalRead);
    } finally {
      fs.closeSync(fd);
    }
  }

  private async readFileHeaderBytesAsync(filePath: string, maxBytes = HEADER_PROBE_BYTES): Promise<Buffer> {
    const fh = await fs.promises.open(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      let totalRead = 0;
      while (totalRead < maxBytes) {
        const { bytesRead } = await fh.read(buf, totalRead, maxBytes - totalRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      return totalRead === maxBytes ? buf : buf.subarray(0, totalRead);
    } finally {
      await fh.close();
    }
  }

  private schedulePrune(): void {
    if (this.pruneTimer) return;
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = null;
      void this.pruneCacheIfNeeded();
    }, PRUNE_DEBOUNCE_MS);
    this.pruneTimer.unref?.();
  }

  cacheTurnAudio(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
    buf: Buffer,
    mimeType = 'audio/mpeg',
    voice?: unknown,
  ): boolean {
    if (!text.trim() || buf.length === 0) return false;
    const isMp3 = mimeType.toLowerCase().includes('mpeg') || mimeType.toLowerCase().includes('mp3');
    if (isMp3 && isValidMp3Buffer(buf)) {
      const filePath = this.turnCachePath(agentId, speaker, text, 'mp3', voice);
      this.enqueueCacheWrite(filePath, buf, 'audio/mpeg');
      return true;
    }
    return this.cacheTurnWav(agentId, speaker, text, buf, voice);
  }

  cacheTurnWav(agentId: string, speaker: 'user' | 'assistant', text: string, wav: Buffer, voice?: unknown): boolean {
    if (!text.trim() || !isValidWavBuffer(wav)) return false;
    const filePath = this.turnCachePath(agentId, speaker, text, 'wav', voice);
    this.enqueueCacheWrite(filePath, wav, 'audio/wav');
    return true;
  }

  readCachedTurnAudio(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
    voice?: unknown,
  ): { buffer: Buffer; mimeType: 'audio/mpeg' | 'audio/wav' } | null {
    for (const ext of ['mp3', 'wav'] as const) {
      const filePath = this.turnCachePath(agentId, speaker, text, ext, voice);
      const pending = this.pendingWrites.get(filePath);
      if (pending) {
        return { buffer: pending.buf, mimeType: pending.mimeType };
      }
      try {
        const stat = fs.statSync(filePath);
        if (Date.now() - stat.mtimeMs > VOICE_CACHE_TTL_MS) {
          void fs.promises.unlink(filePath).catch(() => {});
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

  async readCachedTurnAudioAsync(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
    voice?: unknown,
  ): Promise<{ buffer: Buffer; mimeType: 'audio/mpeg' | 'audio/wav' } | null> {
    for (const ext of ['mp3', 'wav'] as const) {
      const filePath = this.turnCachePath(agentId, speaker, text, ext, voice);
      const pending = this.pendingWrites.get(filePath);
      if (pending) {
        return { buffer: pending.buf, mimeType: pending.mimeType };
      }
      try {
        const stat = await fs.promises.stat(filePath);
        if (Date.now() - stat.mtimeMs > VOICE_CACHE_TTL_MS) {
          void fs.promises.unlink(filePath).catch(() => {});
          continue;
        }
        const buf = await fs.promises.readFile(filePath);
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

  resolveCachedTurnAudioFile(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
    voice?: unknown,
  ): { filePath: string; mimeType: 'audio/mpeg' | 'audio/wav'; size: number; durationMs: number; pendingPromise?: Promise<void> } | null {
    for (const ext of ['mp3', 'wav'] as const) {
      const filePath = this.turnCachePath(agentId, speaker, text, ext, voice);
      const pending = this.pendingWrites.get(filePath);
      if (pending) {
        if (ext === 'mp3' && pending.mimeType === 'audio/mpeg') {
          return {
            filePath,
            mimeType: 'audio/mpeg',
            size: pending.buf.length,
            durationMs: estimateMp3DurationMs(pending.buf, text),
            pendingPromise: pending.promise,
          };
        }
        if (ext === 'wav' && pending.mimeType === 'audio/wav') {
          return {
            filePath,
            mimeType: 'audio/wav',
            size: pending.buf.length,
            durationMs: estimateWavDurationMs(pending.buf),
            pendingPromise: pending.promise,
          };
        }
      }
      try {
        const stat = fs.statSync(filePath);
        if (Date.now() - stat.mtimeMs > VOICE_CACHE_TTL_MS) {
          void fs.promises.unlink(filePath).catch(() => {});
          continue;
        }
        const headerBuf = this.readFileHeaderBytes(filePath);
        if (ext === 'mp3' && isValidMp3Buffer(headerBuf)) {
          return {
            filePath,
            mimeType: 'audio/mpeg',
            size: stat.size,
            durationMs: estimateMp3DurationFromProbe(headerBuf, stat.size, text),
          };
        }
        if (ext === 'wav' && isValidWavBuffer(headerBuf)) {
          const byteRate = headerBuf.readUInt32LE(28);
          const dataBytes = Math.max(0, stat.size - 44);
          return {
            filePath,
            mimeType: 'audio/wav',
            size: stat.size,
            durationMs: byteRate > 0 ? Math.max(1, Math.round((dataBytes / byteRate) * 1000)) : 0,
          };
        }
      } catch {
        // try next format
      }
    }
    return null;
  }

  async resolveCachedTurnAudioFileAsync(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
    voice?: unknown,
  ): Promise<{ filePath: string; mimeType: 'audio/mpeg' | 'audio/wav'; size: number; durationMs: number; pendingPromise?: Promise<void> } | null> {
    for (const ext of ['mp3', 'wav'] as const) {
      const filePath = this.turnCachePath(agentId, speaker, text, ext, voice);
      const pending = this.pendingWrites.get(filePath);
      if (pending) {
        if (ext === 'mp3' && pending.mimeType === 'audio/mpeg') {
          return {
            filePath,
            mimeType: 'audio/mpeg',
            size: pending.buf.length,
            durationMs: estimateMp3DurationMs(pending.buf, text),
            pendingPromise: pending.promise,
          };
        }
        if (ext === 'wav' && pending.mimeType === 'audio/wav') {
          return {
            filePath,
            mimeType: 'audio/wav',
            size: pending.buf.length,
            durationMs: estimateWavDurationMs(pending.buf),
            pendingPromise: pending.promise,
          };
        }
      }
      try {
        const stat = await fs.promises.stat(filePath);
        if (Date.now() - stat.mtimeMs > VOICE_CACHE_TTL_MS) {
          void fs.promises.unlink(filePath).catch(() => {});
          continue;
        }
        const headerBuf = await this.readFileHeaderBytesAsync(filePath);
        if (ext === 'mp3' && isValidMp3Buffer(headerBuf)) {
          return {
            filePath,
            mimeType: 'audio/mpeg',
            size: stat.size,
            durationMs: estimateMp3DurationFromProbe(headerBuf, stat.size, text),
          };
        }
        if (ext === 'wav' && isValidWavBuffer(headerBuf)) {
          const byteRate = headerBuf.readUInt32LE(28);
          const dataBytes = Math.max(0, stat.size - 44);
          return {
            filePath,
            mimeType: 'audio/wav',
            size: stat.size,
            durationMs: byteRate > 0 ? Math.max(1, Math.round((dataBytes / byteRate) * 1000)) : 0,
          };
        }
      } catch {
        // try next format
      }
    }
    return null;
  }

  readCachedTurnWav(agentId: string, speaker: 'user' | 'assistant', text: string, voice?: unknown): Buffer | null {
    const filePath = this.turnCachePath(agentId, speaker, text, 'wav', voice);
    const pending = this.pendingWrites.get(filePath);
    if (pending && pending.mimeType === 'audio/wav') {
      return pending.buf;
    }
    try {
      const stat = fs.statSync(filePath);
      if (Date.now() - stat.mtimeMs > VOICE_CACHE_TTL_MS) {
        void fs.promises.unlink(filePath).catch(() => {});
        return null;
      }
      const buf = fs.readFileSync(filePath);
      return isValidWavBuffer(buf) ? buf : null;
    } catch {
      return null;
    }
  }

  async readCachedTurnWavAsync(agentId: string, speaker: 'user' | 'assistant', text: string, voice?: unknown): Promise<Buffer | null> {
    const filePath = this.turnCachePath(agentId, speaker, text, 'wav', voice);
    const pending = this.pendingWrites.get(filePath);
    if (pending && pending.mimeType === 'audio/wav') {
      return pending.buf;
    }
    try {
      const stat = await fs.promises.stat(filePath);
      if (Date.now() - stat.mtimeMs > VOICE_CACHE_TTL_MS) {
        void fs.promises.unlink(filePath).catch(() => {});
        return null;
      }
      const buf = await fs.promises.readFile(filePath);
      return isValidWavBuffer(buf) ? buf : null;
    } catch {
      return null;
    }
  }

  private pruneCacheIfNeeded(): Promise<void> {
    if (this.pruneInFlight) {
      this.pruneAgain = true;
      return this.pruneInFlight;
    }
    const run = (async () => {
      do {
        this.pruneAgain = false;
        await this.pruneCacheDirAsync();
      } while (this.pruneAgain);
    })().finally(() => {
      if (this.pruneInFlight === run) {
        this.pruneInFlight = null;
      }
    });
    this.pruneInFlight = run;
    return run;
  }

  private async pruneCacheDirAsync(): Promise<void> {
    let dirs: string[];
    try {
      dirs = await fs.promises.readdir(this.db.voiceCacheDir);
    } catch {
      return;
    }

    const files: { path: string; size: number; mtimeMs: number }[] = [];
    let totalSize = 0;
    const now = Date.now();

    for (const dir of dirs) {
      const subDir = path.join(this.db.voiceCacheDir, dir);
      let subStat: fs.Stats;
      try {
        subStat = await fs.promises.stat(subDir);
      } catch {
        continue;
      }
      if (!subStat.isDirectory()) continue;

      let entries: string[];
      try {
        entries = await fs.promises.readdir(subDir);
      } catch {
        continue;
      }

      for (const fn of entries) {
        const full = path.join(subDir, fn);
        let st: fs.Stats;
        try {
          st = await fs.promises.stat(full);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        if (fn.endsWith('.tmp')) {
          if (now - st.mtimeMs > VOICE_CACHE_TMP_TTL_MS) {
            try {
              await fs.promises.unlink(full);
            } catch {
              // ignore ENOENT or concurrent removal
            }
          }
          continue;
        }
        if (now - st.mtimeMs > VOICE_CACHE_TTL_MS) {
          try {
            await fs.promises.unlink(full);
          } catch {
            // ignore ENOENT or concurrent removal
          }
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
        try {
          await fs.promises.unlink(f.path);
          totalSize -= f.size;
        } catch {
          // ignore ENOENT if already removed concurrently
        }
      }
    }
  }

  private prepareReplay(params: ReplayTurnParams): ReplayedTurn | { trimmed: string; resolvedVoice: NormalizedVoicePreference } {
    const trimmed = params.text.trim();
    if (!trimmed) {
      throw new HttpError(400, 'text is required');
    }
    const cached = this.readCachedTurnAudio(params.agentId, params.speaker, trimmed, params.voice);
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
    return { trimmed, resolvedVoice };
  }

  private async prepareReplayAsync(
    params: ReplayTurnParams,
  ): Promise<ReplayedTurn | { trimmed: string; resolvedVoice: NormalizedVoicePreference }> {
    const trimmed = params.text.trim();
    if (!trimmed) {
      throw new HttpError(400, 'text is required');
    }
    const cached = await this.readCachedTurnAudioAsync(params.agentId, params.speaker, trimmed, params.voice);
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
    return { trimmed, resolvedVoice };
  }

  replayTurn(params: ReplayTurnParams): ReplayedTurn {
    const prepared = this.prepareReplay(params);
    if ('ok' in prepared) return prepared;
    const { trimmed, resolvedVoice } = prepared;
    const { wav, durationMs } = synthesizeDemoWav(trimmed, resolvedVoice);
    this.cacheTurnWav(params.agentId, 'assistant', trimmed, wav, resolvedVoice);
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

  async replayTurnAsync(params: ReplayTurnParams): Promise<ReplayedTurn> {
    const prepared = await this.prepareReplayAsync(params);
    if ('ok' in prepared) return prepared;
    const { trimmed, resolvedVoice } = prepared;
    const synth = await synthesizeSpeechAudio({
      text: trimmed,
      voice: resolvedVoice.voiceId,
      speed: resolvedVoice.speed,
      dataDir: this.db.dataDir,
      fetchImpl: this.fetchImpl,
    });
    const mimeType: 'audio/mpeg' | 'audio/wav' =
      synth.contentType.includes('mpeg') || synth.contentType.includes('mp3') ? 'audio/mpeg' : 'audio/wav';
    this.cacheTurnAudio(params.agentId, 'assistant', trimmed, synth.buffer, mimeType, resolvedVoice);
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
}
