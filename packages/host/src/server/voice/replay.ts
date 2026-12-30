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
const VOICE_CACHE_MAX_BYTES = 100 * 1024 * 1024;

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
  constructor(
    private readonly db: HostDatabase,
    private readonly fetchImpl?: FetchLike,
  ) {}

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

  resolveCachedTurnAudioFile(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
  ): { filePath: string; mimeType: 'audio/mpeg' | 'audio/wav'; size: number; durationMs: number } | null {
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
          return {
            filePath,
            mimeType: 'audio/mpeg',
            size: stat.size,
            durationMs: estimateMp3DurationMs(buf, text),
          };
        }
        if (ext === 'wav' && isValidWavBuffer(buf)) {
          return {
            filePath,
            mimeType: 'audio/wav',
            size: stat.size,
            durationMs: estimateWavDurationMs(buf),
          };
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

  private prepareReplay(params: ReplayTurnParams): ReplayedTurn | { trimmed: string; resolvedVoice: NormalizedVoicePreference } {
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
    return { trimmed, resolvedVoice };
  }

  replayTurn(params: ReplayTurnParams): ReplayedTurn {
    const prepared = this.prepareReplay(params);
    if ('ok' in prepared) return prepared;
    const { trimmed, resolvedVoice } = prepared;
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

  async replayTurnAsync(params: ReplayTurnParams): Promise<ReplayedTurn> {
    const prepared = this.prepareReplay(params);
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
}
