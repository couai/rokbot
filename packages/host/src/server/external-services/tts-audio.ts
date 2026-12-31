import {
  PcmResampler,
  VOICE_PCM_OUTPUT_SAMPLE_RATE,
  WavStreamDecoder,
  parseSampleRateHeader,
} from '../voice-stream-audio.js';
import { readErrorSnippet } from './http.js';
import {
  Mp3FrameChunker,
  probeFfmpegAvailable,
  streamCompressedAudioToPcm24k,
} from './mp3-stream.js';

export const MAX_TTS_AUDIO_BYTES = 32 * 1024 * 1024;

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

function isLikelyTextErrorPrefix(buf: Buffer): boolean {
  let i = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    i = 3;
  }
  while (i < buf.length) {
    const b = buf[i]!;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
      i++;
      continue;
    }
    if (b !== 0x7b /* { */ && b !== 0x5b /* [ */ && b !== 0x3c /* < */) {
      return false;
    }
    break;
  }
  if (i >= buf.length) {
    return buf.length <= 512;
  }
  const sample = buf.subarray(i);
  for (let j = 0; j < sample.length; j++) {
    const b = sample[j]!;
    if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b === 0x7f) {
      return false;
    }
  }
  // Streaming fatal UTF-8 decode accepts incomplete trailing sequences across chunk/slice boundaries
  // and literal U+FFFD in JSON strings while rejecting genuinely invalid UTF-8 PCM bytes.
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Reject empty buffers and upstream HTML / JSON error payloads masquerading as TTS audio.
 * Returns null when the payload appears valid, or a descriptive error string.
 */
export function validateTtsAudioPayload(buf: Buffer, contentType?: string): string | null {
  if (buf.length === 0) {
    return 'TTS returned empty audio buffer';
  }
  const rawCt = (contentType ?? '').toLowerCase();
  if (rawCt.includes('text/') || rawCt.includes('application/json') || rawCt.includes('application/problem+json')) {
    return `TTS returned non-audio response (${rawCt}): ${buf.toString('utf8', 0, 160)}`;
  }
  if (isRiffWavePrefix(buf) || isMp3MagicPrefix(buf)) {
    return null;
  }
  let sniff = buf.subarray(0, 2048).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  while (sniff.startsWith('<!--')) {
    const endIdx = sniff.indexOf('-->');
    if (endIdx < 0) break;
    sniff = sniff.slice(endIdx + 3).trimStart();
  }
  if (/^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<\?xml\b)/i.test(sniff)) {
    return 'TTS returned HTML error payload instead of audio';
  }
  if ((sniff.startsWith('{') || sniff.startsWith('[')) && buf.length <= 65_536) {
    try {
      const jsonText = buf.toString('utf8').replace(/^\uFEFF/, '').trim();
      const parsed = JSON.parse(jsonText) as unknown;
      if (parsed && typeof parsed === 'object') {
        return `TTS returned JSON error payload instead of audio: ${sniff.slice(0, 120)}`;
      }
    } catch {
      // not JSON
    }
  }
  return null;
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
 * Streams validated raw audio bytes directly from an HTTP Response body without buffering to EOF.
 * Rejects text/JSON/HTML error responses using the same prefix sniffing guard as TTS validation.
 */
function assertWithinTtsAudioLimit(totalBytes: number): void {
  if (totalBytes > MAX_TTS_AUDIO_BYTES) {
    throw new Error(`TTS audio response exceeds maximum size (${MAX_TTS_AUDIO_BYTES} bytes)`);
  }
}

export async function* streamRawAudioResponse(
  resp: Response,
  opts: {
    signal?: AbortSignal;
    fallbackContentType?: string;
  } = {},
): AsyncGenerator<{ data: Buffer; contentType: string }> {
  const rawCt = (resp.headers.get('content-type') ?? '').toLowerCase();
  const audioMediaHeader = (resp.headers.get('x-audio-media-type') ?? '').toLowerCase();
  const effectiveMediaCt = audioMediaHeader || rawCt;

  if (rawCt.includes('text/') || rawCt.includes('application/json') || rawCt.includes('application/problem+json')) {
    const snippet = (await readErrorSnippet(resp)).slice(0, 160);
    throw new Error(`TTS returned non-audio response (${rawCt}): ${snippet}`);
  }

  const contentType = normalizeAudioMimeType(effectiveMediaCt, opts.fallbackContentType ?? 'audio/mpeg');
  const hasReadableStream = Boolean(resp.body && typeof resp.body.getReader === 'function');

  if (!hasReadableStream) {
    const full = Buffer.from(await resp.arrayBuffer());
    assertWithinTtsAudioLimit(full.length);
    const fullErr = validateTtsAudioPayload(full, effectiveMediaCt || rawCt);
    if (fullErr) throw new Error(fullErr);
    yield { data: full, contentType };
    return;
  }

  const reader = resp.body!.getReader();
  let sniffed = false;
  let sniffBuf: Buffer = Buffer.alloc(0);
  let yieldedAny = false;
  let totalBytes = 0;
  try {
    while (true) {
      opts.signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      if (!buf.length) continue;
      totalBytes += buf.length;
      assertWithinTtsAudioLimit(totalBytes);

      if (!sniffed) {
        sniffBuf = sniffBuf.length ? Buffer.concat([sniffBuf, buf]) : buf;
        if (sniffBuf.length < 12) continue;
        if (sniffBuf.length < 65_536 && isLikelyTextErrorPrefix(sniffBuf)) {
          continue;
        }
        const sniffErr = validateTtsAudioPayload(sniffBuf, effectiveMediaCt || rawCt);
        if (sniffErr) throw new Error(sniffErr);
        sniffed = true;
        yieldedAny = true;
        const out = sniffBuf;
        sniffBuf = Buffer.alloc(0);
        yield { data: out, contentType };
        continue;
      }

      yieldedAny = true;
      yield { data: buf, contentType };
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  if (!sniffed && sniffBuf.length > 0) {
    const tailErr = validateTtsAudioPayload(sniffBuf, effectiveMediaCt || rawCt);
    if (tailErr) throw new Error(tailErr);
    yieldedAny = true;
    yield { data: sniffBuf, contentType };
  }

  if (!yieldedAny) {
    throw new Error('TTS returned empty audio buffer');
  }
}

async function* streamCompressedChunks(
  rawChunks: AsyncIterable<Buffer>,
  contentType: string,
  opts: {
    signal?: AbortSignal;
    onDetectedMp3?: () => void;
    transcodeCompressedToPcm?: boolean;
  },
): AsyncGenerator<VoiceTtsStreamChunk> {
  const lowerCt = contentType.toLowerCase();
  let notifiedMp3 = false;
  const notifyMp3 = () => {
    if (!notifiedMp3) {
      notifiedMp3 = true;
      opts.onDetectedMp3?.();
    }
  };

  if (opts.transcodeCompressedToPcm !== false && (await probeFfmpegAvailable())) {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (opts.signal?.aborted) {
      ac.abort();
    } else {
      opts.signal?.addEventListener('abort', onAbort, { once: true });
    }
    let totalInputBytes = 0;
    let totalOutputBytes = 0;
    let inputLimitError: Error | null = null;
    const boundedRawChunks = (async function* (): AsyncGenerator<Buffer> {
      for await (const chunk of rawChunks) {
        if (chunk.length === 0) continue;
        totalInputBytes += chunk.length;
        if (totalInputBytes > MAX_TTS_AUDIO_BYTES) {
          inputLimitError = new Error(`TTS audio response exceeds maximum size (${MAX_TTS_AUDIO_BYTES} bytes)`);
          ac.abort();
          throw inputLimitError;
        }
        yield chunk;
      }
    })();
    let yieldedPcm = false;
    try {
      for await (const out of streamCompressedAudioToPcm24k(boundedRawChunks, {
        contentType,
        signal: ac.signal,
      })) {
        if (inputLimitError) throw inputLimitError;
        if (out.kind === 'pcm') {
          yieldedPcm = true;
          totalOutputBytes += out.data.length;
          assertWithinTtsAudioLimit(totalOutputBytes);
          yield { kind: 'pcm', data: out.data };
        } else if (!yieldedPcm && out.rawBytes.length > 0) {
          notifyMp3();
          const isMp3 = lowerCt.includes('mpeg') || lowerCt.includes('mp3') || isMp3MagicPrefix(out.rawBytes);
          if (isMp3) {
            const chunker = new Mp3FrameChunker();
            for (const frameChunk of chunker.push(out.rawBytes)) {
              totalOutputBytes += frameChunk.length;
              assertWithinTtsAudioLimit(totalOutputBytes);
              yield { kind: 'mp3', data: frameChunk, contentType: 'audio/mpeg' };
            }
            const tail = chunker.flush();
            if (tail && tail.length > 0) {
              totalOutputBytes += tail.length;
              assertWithinTtsAudioLimit(totalOutputBytes);
              yield { kind: 'mp3', data: tail, contentType: 'audio/mpeg' };
            }
          } else {
            totalOutputBytes += out.rawBytes.length;
            assertWithinTtsAudioLimit(totalOutputBytes);
            yield { kind: 'mp3', data: out.rawBytes, contentType: lowerCt || 'audio/mpeg' };
          }
        }
      }
      if (inputLimitError) throw inputLimitError;
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
    }
    return;
  }

  const isExplicitMp3 = lowerCt.includes('mpeg') || lowerCt.includes('mp3');
  const isOtherCompressed =
    !isExplicitMp3 &&
    (lowerCt.includes('ogg') ||
      lowerCt.includes('aac') ||
      lowerCt.includes('opus') ||
      lowerCt.includes('flac') ||
      lowerCt.includes('mp4'));

  if (isOtherCompressed) {
    const parts: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of rawChunks) {
      if (chunk.length > 0) {
        totalBytes += chunk.length;
        assertWithinTtsAudioLimit(totalBytes);
        notifyMp3();
        parts.push(chunk);
      }
    }
    if (parts.length === 0) throw new Error('TTS returned empty audio buffer');
    yield { kind: 'mp3', data: parts.length === 1 ? parts[0]! : Buffer.concat(parts), contentType: lowerCt };
    return;
  }

  const chunker = new Mp3FrameChunker();
  let yieldedAny = false;
  let totalBytes = 0;
  for await (const chunk of rawChunks) {
    if (chunk.length === 0) continue;
    totalBytes += chunk.length;
    assertWithinTtsAudioLimit(totalBytes);
    notifyMp3();
    for (const frameChunk of chunker.push(chunk)) {
      if (frameChunk.length > 0) {
        yieldedAny = true;
        yield { kind: 'mp3', data: frameChunk, contentType: 'audio/mpeg' };
      }
    }
  }
  const tail = chunker.flush();
  if (tail && tail.length > 0) {
    notifyMp3();
    yieldedAny = true;
    yield { kind: 'mp3', data: tail, contentType: 'audio/mpeg' };
  }
  if (!yieldedAny) {
    throw new Error('TTS returned empty audio buffer');
  }
}

/**
 * Stream a TTS HTTP response body into 24kHz mono PCM16 chunks (via native WAV/PCM streaming or
 * real-time ffmpeg transcoding when available), or incremental MPEG-frame-aligned MP3 chunks.
 */
export async function* streamTtsResponseToChunks(
  resp: Response,
  opts: {
    signal?: AbortSignal;
    onDetectedMp3?: () => void;
    fallbackSampleRate?: number;
    transcodeCompressedToPcm?: boolean;
  } = {},
): AsyncGenerator<VoiceTtsStreamChunk> {
  const rawCt = (resp.headers.get('content-type') ?? '').toLowerCase();
  const audioMediaHeader = (resp.headers.get('x-audio-media-type') ?? '').toLowerCase();
  const effectiveMediaCt = audioMediaHeader || rawCt;
  const baseCt = effectiveMediaCt.split(';')[0]!.trim();

  if (rawCt.includes('text/') || rawCt.includes('application/json') || rawCt.includes('application/problem+json')) {
    const snippet = (await readErrorSnippet(resp)).slice(0, 160);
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
    const rawStream = (async function* (): AsyncGenerator<Buffer> {
      for await (const chunk of streamRawAudioResponse(resp, {
        signal: opts.signal,
        fallbackContentType: baseCt || 'audio/mpeg',
      })) {
        yield chunk.data;
      }
    })();
    yield* streamCompressedChunks(rawStream, baseCt || 'audio/mpeg', opts);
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
  let detectedMp3Initial: Buffer | null = null;
  let readerForMp3: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let yieldedAny = false;
  let totalInputBytes = 0;
  let totalOutputBytes = 0;

  const emitRaw = (chunk: Buffer): Buffer | null => {
    const pcmChunk = decoder.push(chunk);
    if (decoder.format && !resampler) {
      resampler = new PcmResampler(decoder.format, VOICE_PCM_OUTPUT_SAMPLE_RATE);
    }
    if (resampler && pcmChunk.length > 0) {
      const out = resampler.push(pcmChunk);
      if (out.length > 0) {
        totalOutputBytes += out.length;
        assertWithinTtsAudioLimit(totalOutputBytes);
        return out;
      }
    }
    return null;
  };

  if (hasReadableStream) {
    const reader = resp.body!.getReader();
    let handoffToMp3 = false;
    try {
      while (true) {
        opts.signal?.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        if (!buf.length) continue;
        totalInputBytes += buf.length;
        assertWithinTtsAudioLimit(totalInputBytes);

        if (!sniffed) {
          sniffBuf = sniffBuf.length ? Buffer.concat([sniffBuf, buf]) : buf;
          if (sniffBuf.length < 12) continue;
          // Hold sniffing up to JSON validation cap (64 KiB) only for printable BOM/whitespace/JSON/HTML/XML prefixes so raw PCM bytes `{`/`[`/`<` yield immediately.
          if (sniffBuf.length < 65_536 && isLikelyTextErrorPrefix(sniffBuf)) {
            continue;
          }
          const sniffErr = validateTtsAudioPayload(sniffBuf, rawCt);
          if (sniffErr) throw new Error(sniffErr);
          sniffed = true;
          if (!isExplicitRawPcm && !isRiffWavePrefix(sniffBuf) && isMp3MagicPrefix(sniffBuf)) {
            detectedMp3Initial = sniffBuf;
            sniffBuf = Buffer.alloc(0);
            readerForMp3 = reader;
            handoffToMp3 = true;
            break;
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
      if (!handoffToMp3) {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }

    if (handoffToMp3 && readerForMp3 && detectedMp3Initial) {
      const first = detectedMp3Initial;
      const activeReader = readerForMp3;
      const mp3Stream = (async function* (): AsyncGenerator<Buffer> {
        try {
          yield first;
          while (true) {
            opts.signal?.throwIfAborted();
            const { value, done } = await activeReader.read();
            if (done) break;
            const buf = Buffer.from(value);
            if (buf.length > 0) {
              totalInputBytes += buf.length;
              assertWithinTtsAudioLimit(totalInputBytes);
              yield buf;
            }
          }
        } finally {
          await activeReader.cancel().catch(() => {});
          activeReader.releaseLock();
        }
      })();
      yield* streamCompressedChunks(mp3Stream, 'audio/mpeg', opts);
      return;
    }
  } else {
    const full = Buffer.from(await resp.arrayBuffer());
    assertWithinTtsAudioLimit(full.length);
    const fullErr = validateTtsAudioPayload(full, rawCt);
    if (fullErr) throw new Error(fullErr);
    if (!isExplicitRawPcm && !isRiffWavePrefix(full) && isMp3MagicPrefix(full)) {
      const single = (async function* (): AsyncGenerator<Buffer> {
        yield full;
      })();
      yield* streamCompressedChunks(single, 'audio/mpeg', opts);
      return;
    }
    sniffed = true;
    const out = emitRaw(full);
    if (out) {
      yieldedAny = true;
      yield { kind: 'pcm', data: out };
    }
  }

  if (!sniffed && sniffBuf.length > 0) {
    const tailErr = validateTtsAudioPayload(sniffBuf, rawCt);
    if (tailErr) throw new Error(tailErr);
    if (!isExplicitRawPcm && !isRiffWavePrefix(sniffBuf) && isMp3MagicPrefix(sniffBuf)) {
      const single = (async function* (): AsyncGenerator<Buffer> {
        yield sniffBuf;
      })();
      yield* streamCompressedChunks(single, 'audio/mpeg', opts);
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
      totalOutputBytes += out.length;
      assertWithinTtsAudioLimit(totalOutputBytes);
      yieldedAny = true;
      yield { kind: 'pcm', data: out };
    }
  }
  if (resampler) {
    const flushed = resampler.flush();
    if (flushed.length > 0) {
      totalOutputBytes += flushed.length;
      assertWithinTtsAudioLimit(totalOutputBytes);
      yieldedAny = true;
      yield { kind: 'pcm', data: flushed };
    }
  }

  if (!yieldedAny) {
    throw new Error('TTS returned empty audio buffer');
  }
}
