import {
  PcmResampler,
  VOICE_PCM_OUTPUT_SAMPLE_RATE,
  WavStreamDecoder,
  parseSampleRateHeader,
} from '../voice-stream-audio.js';

export type VoiceTtsStreamChunk =
  | { kind: 'pcm'; data: Buffer }
  | { kind: 'mp3'; data: Buffer; contentType: string };

function isRiffWavePrefix(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf.toString('latin1', 0, 4) === 'RIFF' &&
    buf.toString('latin1', 8, 12) === 'WAVE'
  );
}

function isMp3MagicPrefix(buf: Buffer): boolean {
  if (buf.length < 2) return false;
  if (buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    return true; // ID3v2
  }
  return buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0; // MPEG audio frame sync
}

export function normalizeAudioMimeType(rawMime: string, fallback = 'audio/mpeg'): string {
  const ct = rawMime.toLowerCase().split(';')[0]!.trim();
  if (ct.includes('wav')) return 'audio/wav';
  if (ct.includes('mpeg') || ct.includes('mp3')) return 'audio/mpeg';
  if (ct.includes('ogg')) return 'audio/ogg';
  if (ct.includes('opus')) return 'audio/opus';
  if (ct.includes('flac')) return 'audio/flac';
  if (ct.includes('mp4') || ct.includes('m4a')) return 'audio/mp4';
  if (ct.includes('pcm') || ct.includes('raw')) return ct || 'audio/pcm';
  if (ct.startsWith('audio/')) return ct;
  return fallback;
}

export function extractJsonAudioPayload(json: unknown):
  | { kind: 'url'; url: string }
  | { kind: 'buffer'; buffer: Buffer; contentType: string }
  | null {
  if (!json || typeof json !== 'object') return null;
  const obj = json as {
    url?: unknown;
    audio_url?: unknown;
    audio?: unknown;
    audio_base64?: unknown;
    media_type?: unknown;
    mime_type?: unknown;
    content_type?: unknown;
    data?: Array<{ url?: unknown; b64_json?: unknown }>;
  };
  const dlUrl =
    (typeof obj.url === 'string' && obj.url.trim()) ||
    (typeof obj.audio_url === 'string' && obj.audio_url.trim()) ||
    (typeof obj.data?.[0]?.url === 'string' && obj.data[0].url.trim()) ||
    '';
  if (dlUrl) {
    return { kind: 'url', url: dlUrl };
  }
  const rawB64 =
    (typeof obj.audio === 'string' && obj.audio.trim()) ||
    (typeof obj.audio_base64 === 'string' && obj.audio_base64.trim()) ||
    (typeof obj.data?.[0]?.b64_json === 'string' && obj.data[0].b64_json.trim()) ||
    '';
  if (!rawB64) return null;
  const dataUrlMatch = /^data:([^;,]+)(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(rawB64);
  const b64Body = (dataUrlMatch ? dataUrlMatch[2]! : rawB64).replace(/\s+/g, '');
  const buf = Buffer.from(b64Body, 'base64');
  if (buf.length === 0) return null;
  const rawMime =
    (dataUrlMatch ? dataUrlMatch[1]! : '') ||
    (typeof obj.media_type === 'string' ? obj.media_type : '') ||
    (typeof obj.mime_type === 'string' ? obj.mime_type : '') ||
    (typeof obj.content_type === 'string' ? obj.content_type : '');
  return {
    kind: 'buffer',
    buffer: buf,
    contentType: rawMime ? normalizeAudioMimeType(rawMime) : 'audio/mpeg',
  };
}

/**
 * Stream a TTS HTTP response body into 24kHz mono PCM16 chunks, or automatically yield
 * an MP3 chunk if the server sends compressed audio (either via content-type or ID3/MPEG magic).
 */
export async function* streamTtsResponseToChunks(
  resp: Response,
  opts: {
    signal?: AbortSignal;
    onDetectedMp3?: () => void;
    fallbackSampleRate?: number;
  } = {},
): AsyncGenerator<VoiceTtsStreamChunk> {
  const rawCt = (resp.headers.get('content-type') ?? '').toLowerCase();
  const audioMediaHeader = (resp.headers.get('x-audio-media-type') ?? '').toLowerCase();
  const effectiveMediaCt = audioMediaHeader || rawCt;
  const baseCt = effectiveMediaCt.split(';')[0]!.trim();

  if (rawCt.includes('text/')) {
    const snippet = (await resp.text().catch(() => '')).slice(0, 160);
    throw new Error(`TTS returned non-audio response (${rawCt}): ${snippet}`);
  }

  const isExplicitCompressed =
    effectiveMediaCt.includes('mpeg') ||
    effectiveMediaCt.includes('mp3') ||
    effectiveMediaCt.includes('ogg') ||
    effectiveMediaCt.includes('aac') ||
    effectiveMediaCt.includes('opus') ||
    effectiveMediaCt.includes('flac') ||
    effectiveMediaCt.includes('mp4');

  if (isExplicitCompressed) {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length === 0) throw new Error('TTS returned empty audio buffer');
    opts.onDetectedMp3?.();
    yield { kind: 'mp3', data: buf, contentType: baseCt || 'audio/mpeg' };
    return;
  }

  const isExplicitRawPcm =
    effectiveMediaCt.includes('audio/pcm') ||
    effectiveMediaCt.includes('audio/x-pcm') ||
    effectiveMediaCt.includes('audio/raw');
  const fallbackRate = opts.fallbackSampleRate ?? parseSampleRateHeader(resp.headers) ?? VOICE_PCM_OUTPUT_SAMPLE_RATE;

  const hasReadableStream = Boolean(resp.body && typeof resp.body.getReader === 'function');
  const decoder = new WavStreamDecoder({ fallbackSampleRate: fallbackRate });
  let resampler: PcmResampler | null = null;
  let sniffed = false;
  let sniffBuf: Buffer = Buffer.alloc(0);
  let collectedMp3: Buffer[] | null = null;
  let yieldedAny = false;

  const emitRaw = (chunk: Buffer): Buffer | null => {
    const pcmChunk = decoder.push(chunk);
    if (decoder.format && !resampler) {
      resampler = new PcmResampler(decoder.format, VOICE_PCM_OUTPUT_SAMPLE_RATE);
    }
    if (resampler && pcmChunk.length > 0) {
      const out = resampler.push(pcmChunk);
      if (out.length > 0) return out;
    }
    return null;
  };

  if (hasReadableStream) {
    const reader = resp.body!.getReader();
    try {
      while (true) {
        opts.signal?.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        if (!buf.length) continue;

        if (collectedMp3) {
          collectedMp3.push(buf);
          continue;
        }

        if (!sniffed) {
          sniffBuf = sniffBuf.length ? Buffer.concat([sniffBuf, buf]) : buf;
          if (sniffBuf.length < 12) continue;
          sniffed = true;
          if (!isExplicitRawPcm && !isRiffWavePrefix(sniffBuf) && isMp3MagicPrefix(sniffBuf)) {
            collectedMp3 = [sniffBuf];
            sniffBuf = Buffer.alloc(0);
            continue;
          }
          const out = emitRaw(sniffBuf);
          sniffBuf = Buffer.alloc(0);
          if (out) {
            yieldedAny = true;
            yield { kind: 'pcm', data: out };
          }
          continue;
        }

        const out = emitRaw(buf);
        if (out) {
          yieldedAny = true;
          yield { kind: 'pcm', data: out };
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } else {
    const full = Buffer.from(await resp.arrayBuffer());
    if (full.length === 0) throw new Error('TTS returned empty audio buffer');
    if (!isExplicitRawPcm && !isRiffWavePrefix(full) && isMp3MagicPrefix(full)) {
      opts.onDetectedMp3?.();
      yield { kind: 'mp3', data: full, contentType: 'audio/mpeg' };
      return;
    }
    sniffed = true;
    const out = emitRaw(full);
    if (out) {
      yieldedAny = true;
      yield { kind: 'pcm', data: out };
    }
  }

  if (collectedMp3) {
    const mp3 = Buffer.concat(collectedMp3);
    if (mp3.length === 0) throw new Error('TTS returned empty audio buffer');
    opts.onDetectedMp3?.();
    yield { kind: 'mp3', data: mp3, contentType: 'audio/mpeg' };
    return;
  }

  if (!sniffed && sniffBuf.length > 0) {
    if (!isExplicitRawPcm && !isRiffWavePrefix(sniffBuf) && isMp3MagicPrefix(sniffBuf)) {
      opts.onDetectedMp3?.();
      yield { kind: 'mp3', data: sniffBuf, contentType: 'audio/mpeg' };
      return;
    }
    const out = emitRaw(sniffBuf);
    if (out) {
      yieldedAny = true;
      yield { kind: 'pcm', data: out };
    }
  }

  const tailIn = decoder.finish();
  if (!resampler && decoder.format) {
    resampler = new PcmResampler(decoder.format, VOICE_PCM_OUTPUT_SAMPLE_RATE);
  }
  if (resampler && tailIn.length > 0) {
    const out = resampler.push(tailIn);
    if (out.length > 0) {
      yieldedAny = true;
      yield { kind: 'pcm', data: out };
    }
  }
  if (resampler) {
    const flushed = resampler.flush();
    if (flushed.length > 0) {
      yieldedAny = true;
      yield { kind: 'pcm', data: flushed };
    }
  }

  if (!yieldedAny) {
    throw new Error('TTS returned empty audio buffer');
  }
}
