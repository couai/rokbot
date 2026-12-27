/**
 * Legacy-proven streaming voice synthesis utilities ported from `host/server/voice-stream.mjs`
 * and `host/server/voice-audio.mjs`:
 * - `VoiceSentenceChunker`: short first segment for fast TTFA, larger follow-up segments for smooth prosody,
 *   emotion/tone tag carry-over, and protection for decimals/domains/ellipses.
 * - `createVoiceSynthesisPipeline`: prefetch=1 pipelined TTS synthesis with strict FIFO output order.
 * - `WavStreamDecoder`, `pcmToInt16LE`, `PcmResampler`: streaming WAV/PCM decoding and Hann-windowed sinc
 *   resampling to 24kHz mono 16-bit signed LE PCM.
 * - `PcmStreamCoalescer`: initial jitter pre-buffer + underrun re-buffering with immediate end-of-turn flush.
 */

export const VOICE_PCM_OUTPUT_SAMPLE_RATE = 24_000;
const MIN_SAMPLE_RATE = 8_000;
const MAX_SAMPLE_RATE = 192_000;
const LUT_SIZE = 2_048;

export const VOICE_CHUNK_DEFAULTS = Object.freeze({
  firstStrongMin: 14,
  firstSoftMin: 28,
  firstHardMax: 60,
  nextStrongMin: 40,
  nextSoftMin: 70,
  nextHardMax: 120,
});

export interface VoiceChunkThresholds {
  firstStrongMin: number;
  firstSoftMin: number;
  firstHardMax: number;
  nextStrongMin: number;
  nextSoftMin: number;
  nextHardMax: number;
}

const STRONG_BREAK_RE = /[。！？.!?\n]/;
const SOFT_BREAK_RE = /[，,、；;：:]/;
const CLOSING_PUNCT_RE = /[”’」』）)\]"']/;
const SPEAKABLE_RE = /[\p{L}\p{N}]/u;

export function isSpeakable(text: string): boolean {
  return SPEAKABLE_RE.test(text);
}

/**
 * Splits streamed LLM text deltas into speakable clauses/sentences for low-latency TTS.
 * Uses shorter thresholds on the first segment so playback starts quickly while keeping
 * follow-up segments larger for smooth prosody.
 */
export class VoiceSentenceChunker {
  public buffer = '';
  public emittedFirst = false;
  public carryTag = '';
  public readonly thresholds: VoiceChunkThresholds;

  constructor(options: Partial<VoiceChunkThresholds> = {}) {
    this.thresholds = { ...VOICE_CHUNK_DEFAULTS, ...options };
  }

  push(delta: string): string[] {
    if (typeof delta !== 'string' || !delta) return [];
    this.buffer += delta;
    const out: string[] = [];
    while (true) {
      const cut = this.nextBoundary();
      if (cut <= 0) break;
      const segment = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut);
      if (segment && isSpeakable(segment)) {
        out.push(this.withTag(segment));
        this.emittedFirst = true;
      }
    }
    return out;
  }

  // Keep emotion/tone tags such as [温柔] across split segments so TTS does not reset tone.
  withTag(segment: string): string {
    const m = /^\s*(\[[^\]\n]{1,12}\])/.exec(segment);
    if (m && m[1]) {
      this.carryTag = m[1];
      return segment;
    }
    return this.carryTag ? `${this.carryTag} ${segment}` : segment;
  }

  flush(): string[] {
    const tail = this.buffer.trim();
    this.buffer = '';
    if (!tail || !isSpeakable(tail)) return [];
    const tagged = this.withTag(tail);
    this.emittedFirst = true;
    return [tagged];
  }

  getRemainder(): string {
    return this.buffer.replace(/^\s+/, '');
  }

  nextBoundary(): number {
    const trimmedStart = this.buffer.search(/\S/);
    if (trimmedStart === -1) return 0;

    const { firstStrongMin, firstSoftMin, firstHardMax, nextStrongMin, nextSoftMin, nextHardMax } = this.thresholds;
    const strongMin = this.emittedFirst ? nextStrongMin : firstStrongMin;
    const softMin = this.emittedFirst ? nextSoftMin : firstSoftMin;
    const hardMax = this.emittedFirst ? nextHardMax : firstHardMax;

    let visible = 0;
    let lastWhitespace = -1;
    let lastSoftBreak = -1;
    for (let i = trimmedStart; i < this.buffer.length; i++) {
      const ch = this.buffer[i]!;
      if (!/\s/.test(ch)) visible += 1;
      else lastWhitespace = i + 1;

      if (STRONG_BREAK_RE.test(ch) && visible >= strongMin) {
        if (ch === '.') {
          if (i + 1 >= this.buffer.length) return 0;
          if ((i > 0 && this.buffer[i - 1] === '.') || /[A-Za-z0-9.]/.test(this.buffer[i + 1]!)) continue;
        }
        let end = i + 1;
        while (end < this.buffer.length && CLOSING_PUNCT_RE.test(this.buffer[end]!)) end += 1;
        return end;
      }
      if (SOFT_BREAK_RE.test(ch)) {
        lastSoftBreak = i + 1;
        if (visible >= softMin) return i + 1;
      }
      if (visible >= hardMax) {
        if (lastSoftBreak > trimmedStart) return lastSoftBreak;
        if (lastWhitespace > trimmedStart) return lastWhitespace;
        const code = this.buffer.charCodeAt(i);
        return code >= 0xd800 && code <= 0xdbff && i + 1 < this.buffer.length ? i + 2 : i + 1;
      }
    }
    return 0;
  }
}

interface PipelineItem<TChunk> {
  text: string;
  signal?: AbortSignal;
  chunks: TChunk[];
  done: boolean;
  error: unknown;
  notify: (() => void) | null;
}

/**
 * Pipelines sentence-level TTS synthesis so sentence k+1 starts fetching audio while
 * sentence k streams chunks to the WebSocket in strict FIFO order.
 */
export function createVoiceSynthesisPipeline<TChunk>(opts: {
  synthesize: (text: string, signal?: AbortSignal) => AsyncIterable<TChunk>;
  onChunk: (chunk: TChunk, text: string) => void | Promise<void>;
  onSegmentStart?: (text: string) => void | Promise<void>;
  onSegmentEnd?: (text: string) => void | Promise<void>;
  signal?: AbortSignal;
  prefetch?: number;
}): { push(text: string): void; finish(): Promise<void> } {
  const { synthesize, onChunk, onSegmentStart, onSegmentEnd, signal, prefetch = 1 } = opts;
  const maxConcurrent = Math.max(1, 1 + Math.max(0, prefetch));
  const pendingStarts: Array<PipelineItem<TChunk>> = [];
  const queue: Array<PipelineItem<TChunk>> = [];
  let draining: Promise<void> | null = null;
  let firstError: unknown = null;
  let hasError = false;
  let runningSyntheses = 0;
  let finished = false;

  const startItem = (item: PipelineItem<TChunk>) => {
    runningSyntheses += 1;
    void (async () => {
      try {
        for await (const chunk of synthesize(item.text, item.signal)) {
          if (item.signal?.aborted) break;
          item.chunks.push(chunk);
          item.notify?.();
        }
        item.done = true;
      } catch (error) {
        item.error = error;
        item.done = true;
      } finally {
        runningSyntheses -= 1;
        item.notify?.();
        pumpStarts();
      }
    })();
  };

  const pumpStarts = () => {
    while (runningSyntheses < maxConcurrent && pendingStarts.length > 0 && !signal?.aborted && !hasError) {
      startItem(pendingStarts.shift()!);
    }
  };

  const drain = async () => {
    while (queue.length > 0) {
      if (signal?.aborted) break;
      const item = queue[0]!;
      if (onSegmentStart) await onSegmentStart(item.text);
      while (true) {
        if (signal?.aborted) break;
        while (item.chunks.length > 0) {
          if (signal?.aborted) break;
          const chunk = item.chunks.shift()!;
          await onChunk(chunk, item.text);
        }
        if (item.done) {
          if (item.error) throw item.error;
          break;
        }
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            finishWait();
          };
          const finishWait = () => {
            if (signal) signal.removeEventListener('abort', onAbort);
            if (item.notify === finishWait) item.notify = null;
            resolve();
          };
          item.notify = finishWait;
          if (signal) signal.addEventListener('abort', onAbort, { once: true });
          if (item.chunks.length > 0 || item.done || signal?.aborted) {
            finishWait();
          }
        });
        item.notify = null;
      }
      if (!signal?.aborted && onSegmentEnd) await onSegmentEnd(item.text);
      queue.shift();
    }
  };

  const ensureDraining = (): Promise<void> => {
    if (!draining) {
      draining = drain()
        .catch((error) => {
          if (!hasError) {
            hasError = true;
            firstError = error;
          }
          throw error;
        })
        .finally(() => {
          draining = null;
          if (queue.length > 0 && !signal?.aborted && !hasError) {
            void ensureDraining().catch(() => {});
          }
        });
    }
    return draining;
  };

  return {
    push(text: string) {
      if (finished || signal?.aborted || hasError) return;
      if (typeof text !== 'string' || !text.trim() || !isSpeakable(text)) return;
      const item: PipelineItem<TChunk> = {
        text: text.trim(),
        signal,
        chunks: [],
        done: false,
        error: null,
        notify: null,
      };
      queue.push(item);
      pendingStarts.push(item);
      pumpStarts();
      void ensureDraining().catch(() => {});
    },
    async finish() {
      finished = true;
      while (queue.length > 0 || draining) {
        if (signal?.aborted) break;
        if (draining) {
          try {
            await draining;
          } catch {
            if (hasError) break;
          }
        } else {
          try {
            await ensureDraining();
          } catch {
            if (hasError) break;
          }
        }
      }
      if (hasError) throw firstError;
    },
  };
}

export interface WavAudioFormat {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataLength: number | null;
}

function headerValue(headers: Headers | Record<string, string | string[] | undefined> | null | undefined, name: string): string {
  if (!headers) return '';
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) || '';
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');
    }
  }
  return '';
}

function validSampleRate(value: unknown): number | null {
  const rate = Number(value);
  return Number.isInteger(rate) && rate >= MIN_SAMPLE_RATE && rate <= MAX_SAMPLE_RATE ? rate : null;
}

export function parseSampleRateHeader(
  headers: Headers | Record<string, string | string[] | undefined> | null | undefined,
): number | null {
  for (const mediaHeader of ['content-type', 'x-audio-media-type']) {
    const rawMedia = headerValue(headers, mediaHeader);
    const match = /;\s*rate\s*=\s*"?(\d+)"?/i.exec(rawMedia);
    if (match) {
      const rate = validSampleRate(match[1]);
      if (rate) return rate;
    }
  }
  for (const name of ['x-audio-sample-rate', 'x-sample-rate', 'sample-rate']) {
    const raw = headerValue(headers, name).trim();
    if (!raw) continue;
    const rate = validSampleRate(raw);
    if (rate) return rate;
  }
  return null;
}

function validateWavFormat(fmt: Omit<WavAudioFormat, 'dataLength'> | null): asserts fmt is Omit<WavAudioFormat, 'dataLength'> {
  const valid =
    fmt != null &&
    ((fmt.audioFormat === 1 && [8, 16, 24, 32].includes(fmt.bitsPerSample)) ||
      (fmt.audioFormat === 3 && fmt.bitsPerSample === 32)) &&
    fmt.channels >= 1 &&
    fmt.channels <= 8 &&
    fmt.sampleRate >= MIN_SAMPLE_RATE &&
    fmt.sampleRate <= MAX_SAMPLE_RATE;
  if (!valid) {
    throw new Error('Voice service returned invalid WAV audio');
  }
}

/** Streaming WAV/PCM splitter that strips RIFF headers and detects native audio format. */
export class WavStreamDecoder {
  public readonly fallbackSampleRate: number;
  public readonly maxHeaderBytes: number;
  public mode: 'detect' | 'wav_header' | 'raw' | 'data' | 'done' = 'detect';
  public buffer: Buffer = Buffer.alloc(0);
  public offset = 0;
  public fmt: Omit<WavAudioFormat, 'dataLength'> | null = null;
  public format: WavAudioFormat | null = null;
  public dataConsumed = 0;

  constructor({
    fallbackSampleRate = VOICE_PCM_OUTPUT_SAMPLE_RATE,
    maxHeaderBytes = 65_536,
  }: { fallbackSampleRate?: number; maxHeaderBytes?: number } = {}) {
    this.fallbackSampleRate = fallbackSampleRate;
    this.maxHeaderBytes = maxHeaderBytes;
  }

  private emitData(chunk: Buffer): Buffer {
    if (!chunk.length || !this.format) return Buffer.alloc(0);
    const limit = this.format.dataLength;
    if (limit === null) return chunk;
    const remaining = limit - this.dataConsumed;
    if (remaining <= 0) {
      this.mode = 'done';
      return Buffer.alloc(0);
    }
    const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
    this.dataConsumed += slice.length;
    if (this.dataConsumed >= limit) this.mode = 'done';
    return slice;
  }

  push(input: Buffer | Uint8Array): Buffer {
    const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input);
    if (!chunk.length || this.mode === 'done') return Buffer.alloc(0);
    if (this.mode === 'raw' || this.mode === 'data') return this.emitData(chunk);

    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

    if (this.mode === 'detect') {
      if (this.buffer.length < 12) return Buffer.alloc(0);
      if (
        this.buffer.toString('latin1', 0, 4) === 'RIFF' &&
        this.buffer.toString('latin1', 8, 12) === 'WAVE'
      ) {
        this.mode = 'wav_header';
        this.offset = 12;
      } else {
        this.mode = 'raw';
        this.format = {
          audioFormat: 1,
          channels: 1,
          sampleRate: this.fallbackSampleRate,
          bitsPerSample: 16,
          dataLength: null,
        };
        const out = this.buffer;
        this.buffer = Buffer.alloc(0);
        return out;
      }
    }

    if (this.buffer.length > this.maxHeaderBytes) {
      throw new Error('Voice service returned invalid WAV audio');
    }

    while (this.offset + 8 <= this.buffer.length) {
      const id = this.buffer.toString('latin1', this.offset, this.offset + 4);
      const size = this.buffer.readUInt32LE(this.offset + 4);
      if (id === 'data') {
        validateWavFormat(this.fmt);
        const dataLength = size === 0 || size === 0xffffffff ? null : size;
        this.format = { ...this.fmt, dataLength };
        this.mode = 'data';
        const rest = this.buffer.subarray(this.offset + 8);
        this.buffer = Buffer.alloc(0);
        return this.emitData(rest);
      }
      const padded = size + (size & 1);
      const nextOffset = this.offset + 8 + padded;
      if (this.offset + 8 + size > this.maxHeaderBytes) {
        throw new Error('Voice service returned invalid WAV audio');
      }
      if (nextOffset > this.buffer.length) return Buffer.alloc(0);
      if (id === 'fmt ') {
        if (size < 16) throw new Error('Voice service returned invalid WAV audio');
        let audioFormat = this.buffer.readUInt16LE(this.offset + 8);
        const channels = this.buffer.readUInt16LE(this.offset + 10);
        const sampleRate = this.buffer.readUInt32LE(this.offset + 12);
        const bitsPerSample = this.buffer.readUInt16LE(this.offset + 22);
        if (audioFormat === 0xfffe && size >= 40) {
          audioFormat = this.buffer.readUInt16LE(this.offset + 32);
        }
        this.fmt = { audioFormat, channels, sampleRate, bitsPerSample };
      }
      this.offset = nextOffset;
    }

    return Buffer.alloc(0);
  }

  finish(): Buffer {
    if (this.mode === 'detect' && this.buffer.length > 0) {
      this.mode = 'raw';
      this.format = {
        audioFormat: 1,
        channels: 1,
        sampleRate: this.fallbackSampleRate,
        bitsPerSample: 16,
        dataLength: null,
      };
      const out = this.buffer;
      this.buffer = Buffer.alloc(0);
      return out;
    }
    if (this.mode !== 'raw' && this.mode !== 'data' && this.mode !== 'done') {
      throw new Error('Voice service returned invalid WAV audio');
    }
    return Buffer.alloc(0);
  }
}

export function pcmToInt16LE(
  pcm: Buffer,
  { audioFormat = 1, bitsPerSample = 16 }: { audioFormat?: number; bitsPerSample?: number } = {},
): Buffer {
  if (audioFormat === 1 && bitsPerSample === 16) return pcm;
  const bytesPerSample = bitsPerSample / 8;
  const count = Math.floor(pcm.length / bytesPerSample);
  const out = Buffer.allocUnsafe(count * 2);
  if (audioFormat === 1 && bitsPerSample === 8) {
    for (let i = 0; i < count; i++) out.writeInt16LE((pcm[i]! - 128) << 8, i * 2);
    return out;
  }
  if (audioFormat === 1 && bitsPerSample === 24) {
    for (let i = 0; i < count; i++) {
      const off = i * 3;
      let sample = pcm[off]! | (pcm[off + 1]! << 8) | (pcm[off + 2]! << 16);
      if (sample & 0x800000) sample |= ~0xffffff;
      out.writeInt16LE(sample >> 8, i * 2);
    }
    return out;
  }
  if (audioFormat === 1 && bitsPerSample === 32) {
    for (let i = 0; i < count; i++) out.writeInt16LE(pcm.readInt32LE(i * 4) >> 16, i * 2);
    return out;
  }
  if (audioFormat === 3 && bitsPerSample === 32) {
    for (let i = 0; i < count; i++) {
      const clamped = Math.max(-1, Math.min(1, pcm.readFloatLE(i * 4)));
      out.writeInt16LE(Math.round(clamped < 0 ? clamped * 32768 : clamped * 32767), i * 2);
    }
    return out;
  }
  throw new Error('Voice service returned invalid WAV audio');
}

function readNormalizedSample(buffer: Buffer, offset: number, audioFormat: number, bitsPerSample: number): number {
  if (audioFormat === 1 && bitsPerSample === 16) return buffer.readInt16LE(offset) / 32768;
  if (audioFormat === 1 && bitsPerSample === 8) return (buffer[offset]! - 128) / 128;
  if (audioFormat === 1 && bitsPerSample === 24) {
    let sample = buffer[offset]! | (buffer[offset + 1]! << 8) | (buffer[offset + 2]! << 16);
    if (sample & 0x800000) sample |= ~0xffffff;
    return sample / 8388608;
  }
  if (audioFormat === 1 && bitsPerSample === 32) return buffer.readInt32LE(offset) / 2147483648;
  if (audioFormat === 3 && bitsPerSample === 32) return Math.max(-1, Math.min(1, buffer.readFloatLE(offset)));
  throw new Error('Voice service returned invalid WAV audio');
}

function buildSincLut(fc: number, radius: number): Float64Array {
  const lut = new Float64Array(LUT_SIZE + 1);
  lut[0] = 1;
  for (let i = 1; i <= LUT_SIZE; i++) {
    const u = i / LUT_SIZE;
    const x = 2 * fc * radius * u;
    const sinc = Math.sin(Math.PI * x) / (Math.PI * x);
    const hann = 0.5 * (1 + Math.cos(Math.PI * u));
    lut[i] = sinc * hann;
  }
  return lut;
}

/** Streaming Hann-windowed sinc resampler outputting 24 kHz mono 16-bit signed LE PCM. */
export class PcmResampler {
  public readonly audioFormat: number;
  public readonly channels: number;
  public readonly sampleRate: number;
  public readonly bitsPerSample: number;
  public readonly outputRate: number;
  public readonly bytesPerSample: number;
  public readonly frameBytes: number;
  public readonly passthrough: boolean;
  public remainder: Buffer = Buffer.alloc(0);

  private ratio = 1;
  private radius = 12;
  private lut: Float64Array | null = null;
  private samples: Float32Array = new Float32Array(0);
  private length = 0;
  private headOffset = 0;
  private totalInputFrames = 0;
  private outIndex = 0;

  constructor(
    format: Partial<Omit<WavAudioFormat, 'dataLength'>> = {},
    outputRate = VOICE_PCM_OUTPUT_SAMPLE_RATE,
  ) {
    const audioFormat = format.audioFormat ?? 1;
    const channels = format.channels ?? 1;
    const sampleRate = format.sampleRate ?? VOICE_PCM_OUTPUT_SAMPLE_RATE;
    const bitsPerSample = format.bitsPerSample ?? 16;
    validateWavFormat({ audioFormat, channels, sampleRate, bitsPerSample });
    this.audioFormat = audioFormat;
    this.channels = channels;
    this.sampleRate = sampleRate;
    this.bitsPerSample = bitsPerSample;
    this.outputRate = outputRate;
    this.bytesPerSample = bitsPerSample / 8;
    this.frameBytes = channels * this.bytesPerSample;
    this.passthrough =
      audioFormat === 1 && channels === 1 && bitsPerSample === 16 && sampleRate === outputRate;

    if (!this.passthrough) {
      this.ratio = sampleRate / outputRate;
      const scale = Math.max(1, this.ratio);
      const fc = 0.45 / scale;
      this.radius = Math.ceil(12 * scale);
      this.lut = buildSincLut(fc, this.radius);
      this.samples = new Float32Array(16_384);
    }
  }

  private ensureCapacity(extra: number) {
    if (this.length + extra <= this.samples.length) return;
    let nextCap = Math.max(16_384, this.samples.length * 2);
    while (nextCap < this.length + extra) nextCap *= 2;
    const next = new Float32Array(nextCap);
    next.set(this.samples.subarray(0, this.length));
    this.samples = next;
  }

  private kernelWeight(distance: number): number {
    const abs = Math.abs(distance);
    if (abs >= this.radius || !this.lut) return 0;
    const pos = (abs / this.radius) * LUT_SIZE;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const base = this.lut[idx]!;
    return idx >= LUT_SIZE ? base : base + (this.lut[idx + 1]! - base) * frac;
  }

  private synthesizeSample(pos: number): number {
    const start = Math.max(0, Math.floor(pos - this.radius));
    const end = Math.min(this.length - 1, Math.ceil(pos + this.radius));
    let acc = 0;
    let weightSum = 0;
    for (let k = start; k <= end; k++) {
      const w = this.kernelWeight(pos - k);
      acc += this.samples[k]! * w;
      weightSum += w;
    }
    const normalized = weightSum > 0 ? acc / weightSum : 0;
    const clamped = Math.max(-1, Math.min(1, normalized));
    return Math.round(clamped < 0 ? clamped * 32768 : clamped * 32767);
  }

  push(input: Buffer | Uint8Array): Buffer {
    const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input);
    if (!chunk.length) return Buffer.alloc(0);
    const data = this.remainder.length ? Buffer.concat([this.remainder, chunk]) : chunk;
    const usable = data.length - (data.length % this.frameBytes);
    this.remainder = usable === data.length ? Buffer.alloc(0) : Buffer.from(data.subarray(usable));
    if (!usable) return Buffer.alloc(0);
    if (this.passthrough) return Buffer.from(data.subarray(0, usable));

    const frameCount = usable / this.frameBytes;
    this.ensureCapacity(frameCount);
    for (let f = 0; f < frameCount; f++) {
      let sum = 0;
      const frameOffset = f * this.frameBytes;
      for (let ch = 0; ch < this.channels; ch++) {
        sum += readNormalizedSample(
          data,
          frameOffset + ch * this.bytesPerSample,
          this.audioFormat,
          this.bitsPerSample,
        );
      }
      this.samples[this.length++] = sum / this.channels;
    }
    this.totalInputFrames += frameCount;

    const out: number[] = [];
    while (true) {
      const pos = this.outIndex * this.ratio - this.headOffset;
      if (Math.ceil(pos + this.radius) >= this.length) break;
      out.push(this.synthesizeSample(pos));
      this.outIndex++;
    }

    const minKeep = Math.floor(this.outIndex * this.ratio - this.headOffset - this.radius);
    if (minKeep >= 4096) {
      this.samples.copyWithin(0, minKeep, this.length);
      this.length -= minKeep;
      this.headOffset += minKeep;
    }

    if (!out.length) return Buffer.alloc(0);
    const buffer = Buffer.allocUnsafe(out.length * 2);
    for (let i = 0; i < out.length; i++) buffer.writeInt16LE(out[i]!, i * 2);
    return buffer;
  }

  flush(): Buffer {
    if (this.passthrough) {
      this.remainder = Buffer.alloc(0);
      return Buffer.alloc(0);
    }
    if (!this.length || !this.totalInputFrames) return Buffer.alloc(0);
    const targetOutFrames = Math.round((this.totalInputFrames * this.outputRate) / this.sampleRate);
    const out: number[] = [];
    while (this.outIndex < targetOutFrames) {
      const pos = this.outIndex * this.ratio - this.headOffset;
      out.push(this.synthesizeSample(pos));
      this.outIndex++;
    }
    if (!out.length) return Buffer.alloc(0);
    const buffer = Buffer.allocUnsafe(out.length * 2);
    for (let i = 0; i < out.length; i++) buffer.writeInt16LE(out[i]!, i * 2);
    return buffer;
  }
}

export const INITIAL_BUFFER_BYTES = 28_800; // 600ms @ 24kHz mono 16-bit PCM (48 bytes/ms)
export const MIN_CHUNK_BYTES = 9_600; // 200ms @ 24kHz mono 16-bit PCM
export const MAX_CHUNK_BYTES = 14_400; // 300ms @ 24kHz mono 16-bit PCM
export const REBUFFER_BYTES = 23_040; // 480ms @ 24kHz mono 16-bit PCM

/**
 * Coalesces tiny PCM16 fragments into smooth 2-byte-aligned chunks, applies an initial
 * jitter pre-buffer on turn start, re-buffers on mid-turn playback underrun, and flushes
 * immediately on end-of-turn so short replies never stall.
 */
export class PcmStreamCoalescer {
  private readonly initialBufferBytes: number;
  private readonly minChunkBytes: number;
  private readonly maxChunkBytes: number;
  private readonly rebufferBytes: number;
  private readonly now: () => number;

  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private remainder: Buffer = Buffer.alloc(0);
  private emittedAny = false;
  private rebuffering = false;
  private paceOriginAt = 0;
  private pacedAudioMs = 0;

  constructor(opts: {
    initialBufferBytes?: number;
    minChunkBytes?: number;
    maxChunkBytes?: number;
    rebufferBytes?: number;
    now?: () => number;
  } = {}) {
    this.initialBufferBytes = opts.initialBufferBytes ?? INITIAL_BUFFER_BYTES;
    this.minChunkBytes = opts.minChunkBytes ?? MIN_CHUNK_BYTES;
    this.maxChunkBytes = opts.maxChunkBytes ?? MAX_CHUNK_BYTES;
    this.rebufferBytes = opts.rebufferBytes ?? REBUFFER_BYTES;
    this.now = opts.now ?? Date.now;
  }

  push(pcm: Buffer): Buffer[] {
    if (!pcm.length) return [];
    const combined = this.remainder.length ? Buffer.concat([this.remainder, pcm]) : pcm;
    const usable = combined.length - (combined.length % 2);
    this.remainder = usable === combined.length ? Buffer.alloc(0) : Buffer.from(combined.subarray(usable));
    if (!usable) return [];

    const aligned = usable === combined.length ? combined : combined.subarray(0, usable);
    this.pending.push(aligned);
    this.pendingBytes += aligned.length;

    const currentNow = this.now();
    if (
      this.emittedAny &&
      !this.rebuffering &&
      this.paceOriginAt > 0 &&
      currentNow >= this.paceOriginAt + this.pacedAudioMs
    ) {
      this.rebuffering = true;
    }

    const threshold = !this.emittedAny
      ? this.initialBufferBytes
      : this.rebuffering
        ? this.rebufferBytes
        : this.minChunkBytes;

    if (this.pendingBytes < threshold) {
      return [];
    }
    return this.drainPending(false);
  }

  flush(): Buffer[] {
    this.remainder = Buffer.alloc(0);
    if (this.pendingBytes === 0) return [];
    return this.drainPending(true);
  }

  private drainPending(force: boolean): Buffer[] {
    if (this.pendingBytes === 0) return [];
    const joined =
      this.pending.length === 1 ? this.pending[0]! : Buffer.concat(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;

    const out: Buffer[] = [];
    const step = this.maxChunkBytes - (this.maxChunkBytes % 2);
    for (let offset = 0; offset < joined.length; offset += step) {
      out.push(joined.subarray(offset, Math.min(joined.length, offset + step)));
    }

    const currentNow = this.now();
    if (this.paceOriginAt === 0 || currentNow >= this.paceOriginAt + this.pacedAudioMs) {
      this.paceOriginAt = currentNow;
      this.pacedAudioMs = 0;
    }
    this.pacedAudioMs += joined.length / 48;
    this.emittedAny = true;
    if (force || joined.length >= this.rebufferBytes) {
      this.rebuffering = false;
    }
    return out;
  }
}
