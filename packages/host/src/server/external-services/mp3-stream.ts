import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MP3_BITRATES_V1_L1 = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0];
const MP3_BITRATES_V1_L2 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0];
const MP3_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATES_V2_L1 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0];
const MP3_BITRATES_V2_L23 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];

const MP3_SAMPLE_RATES: Record<number, readonly [number, number, number]> = {
  3: [44100, 48000, 32000], // MPEG 1
  2: [22050, 24000, 16000], // MPEG 2
  0: [11025, 12000, 8000], // MPEG 2.5
};

interface MpegFrameHeader {
  frameLength: number;
  durationMs: number;
}

function parseMpegFrameHeader(buf: Buffer, offset: number): MpegFrameHeader | null {
  if (offset + 4 > buf.length) return null;
  const b0 = buf[offset]!;
  const b1 = buf[offset + 1]!;
  const b2 = buf[offset + 2]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const version = (b1 >> 3) & 0x03; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5, 1=reserved
  const layer = (b1 >> 1) & 0x03; // 3=L1, 2=L2, 1=L3, 0=reserved
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleRateIdx = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;

  if (version === 1 || layer === 0 || bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) {
    return null;
  }
  const srTable = MP3_SAMPLE_RATES[version];
  if (!srTable) return null;
  const sampleRate = srTable[sampleRateIdx]!;

  const bitrateTable =
    version === 3
      ? layer === 3
        ? MP3_BITRATES_V1_L1
        : layer === 2
          ? MP3_BITRATES_V1_L2
          : MP3_BITRATES_V1_L3
      : layer === 3
        ? MP3_BITRATES_V2_L1
        : MP3_BITRATES_V2_L23;
  const bitrateKbps = bitrateTable[bitrateIdx]!;
  if (bitrateKbps <= 0) return null;
  const bitrateBps = bitrateKbps * 1000;

  const samplesPerFrame = layer === 3 ? 384 : layer === 2 || version === 3 ? 1152 : 576;
  const frameLength =
    layer === 3
      ? (Math.floor((12 * bitrateBps) / sampleRate) + padding) * 4
      : Math.floor(((samplesPerFrame / 8) * bitrateBps) / sampleRate) + padding;
  if (frameLength < 4) return null;

  return {
    frameLength,
    durationMs: (samplesPerFrame / sampleRate) * 1000,
  };
}

export interface Mp3FrameChunkerOptions {
  firstChunkMs?: number;
  nextChunkMs?: number;
  minFirstFrames?: number;
  minNextFrames?: number;
}

const MAX_FALLBACK_RETAIN_BYTES = 2 * 1024 * 1024;

/**
 * Splits a streaming MP3 byte stream into clean MPEG-frame-aligned sub-chunks
 * so clients can begin decoding and playing before the upstream response hits EOF.
 * Falls back to emitting untouched raw bytes on `flush()` if no valid MPEG frames were seen
 * (for example, non-MPEG payloads or synthetic test fixtures).
 */
export class Mp3FrameChunker {
  private readonly firstChunkMs: number;
  private readonly nextChunkMs: number;
  private readonly minFirstFrames: number;
  private readonly minNextFrames: number;

  private buffer: Buffer = Buffer.alloc(0);
  private pendingFrames: Buffer[] = [];
  private accumulatedMs = 0;
  private accumulatedFrames = 0;
  private emittedAny = false;
  private totalValidFrames = 0;
  private rawFallbackChunks: Buffer[] = [];
  private rawFallbackBytes = 0;
  private synced = false;
  private skippingId3Remaining = 0;

  constructor(opts: Mp3FrameChunkerOptions = {}) {
    this.firstChunkMs = opts.firstChunkMs ?? 320;
    this.nextChunkMs = opts.nextChunkMs ?? 480;
    this.minFirstFrames = opts.minFirstFrames ?? 4;
    this.minNextFrames = opts.minNextFrames ?? 6;
  }

  push(chunk: Buffer | Uint8Array): Buffer[] {
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (input.length === 0) return [];

    if (this.totalValidFrames === 0 && !this.emittedAny && this.rawFallbackBytes < MAX_FALLBACK_RETAIN_BYTES) {
      const remainingCap = MAX_FALLBACK_RETAIN_BYTES - this.rawFallbackBytes;
      const keep = input.length <= remainingCap ? input : input.subarray(0, remainingCap);
      this.rawFallbackChunks.push(Buffer.from(keep));
      this.rawFallbackBytes += keep.length;
    }

    this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, input]) : input;
    return this.drain(false);
  }

  flush(): Buffer | null {
    this.drain(true);
    if (this.totalValidFrames === 0 && !this.emittedAny) {
      this.buffer = Buffer.alloc(0);
      this.pendingFrames = [];
      this.accumulatedMs = 0;
      this.accumulatedFrames = 0;
      if (this.rawFallbackChunks.length === 0) return null;
      const raw =
        this.rawFallbackChunks.length === 1
          ? this.rawFallbackChunks[0]!
          : Buffer.concat(this.rawFallbackChunks);
      this.rawFallbackChunks = [];
      this.rawFallbackBytes = 0;
      return raw.length > 0 ? raw : null;
    }

    if (this.pendingFrames.length > 0) {
      const out = this.takePending();
      this.buffer = Buffer.alloc(0);
      this.rawFallbackChunks = [];
      this.rawFallbackBytes = 0;
      return out;
    }

    this.buffer = Buffer.alloc(0);
    this.rawFallbackChunks = [];
    this.rawFallbackBytes = 0;
    return null;
  }

  private takePending(): Buffer {
    const out =
      this.pendingFrames.length === 1
        ? this.pendingFrames[0]!
        : Buffer.concat(this.pendingFrames);
    this.pendingFrames = [];
    this.accumulatedMs = 0;
    this.accumulatedFrames = 0;
    this.emittedAny = true;
    return out;
  }

  private drain(isEof: boolean): Buffer[] {
    const emitted: Buffer[] = [];
    let offset = 0;

    while (offset < this.buffer.length) {
      if (this.skippingId3Remaining > 0) {
        const available = this.buffer.length - offset;
        if (available < this.skippingId3Remaining) {
          this.skippingId3Remaining -= available;
          offset = this.buffer.length;
          break;
        }
        offset += this.skippingId3Remaining;
        this.skippingId3Remaining = 0;
        continue;
      }

      if (!this.synced) {
        const remaining = this.buffer.length - offset;
        if (remaining < 10) {
          // Wait for more bytes in case an ID3v2 header or MPEG header is split across chunks.
          if (!isEof) break;
          if (remaining < 4) break;
        }
        if (
          remaining >= 10 &&
          this.buffer[offset] === 0x49 &&
          this.buffer[offset + 1] === 0x44 &&
          this.buffer[offset + 2] === 0x33
        ) {
          const flags = this.buffer[offset + 5]!;
          const tagSize =
            ((this.buffer[offset + 6]! & 0x7f) << 21) |
            ((this.buffer[offset + 7]! & 0x7f) << 14) |
            ((this.buffer[offset + 8]! & 0x7f) << 7) |
            (this.buffer[offset + 9]! & 0x7f);
          const totalTag = 10 + tagSize + (flags & 0x10 ? 10 : 0);
          if (remaining < totalTag) {
            this.skippingId3Remaining = totalTag - remaining;
            offset = this.buffer.length;
            break;
          }
          offset += totalTag;
          continue;
        }
      }

      if (offset + 4 > this.buffer.length) break;
      const hdr = parseMpegFrameHeader(this.buffer, offset);
      if (!hdr) {
        offset += 1;
        this.synced = false;
        continue;
      }

      const nextOffset = offset + hdr.frameLength;
      if (nextOffset > this.buffer.length) {
        // Incomplete frame; wait for remaining bytes.
        break;
      }

      if (!this.synced) {
        if (nextOffset + 4 <= this.buffer.length) {
          if (!parseMpegFrameHeader(this.buffer, nextOffset)) {
            offset += 1;
            continue;
          }
          this.synced = true;
        } else if (!isEof) {
          // Wait for next frame header to confirm MPEG sync before emitting.
          break;
        } else {
          this.synced = true;
        }
      }

      const frame = this.buffer.subarray(offset, nextOffset);
      this.pendingFrames.push(Buffer.from(frame));
      this.accumulatedMs += hdr.durationMs;
      this.accumulatedFrames += 1;
      this.totalValidFrames += 1;
      if (this.rawFallbackChunks.length > 0) {
        this.rawFallbackChunks = [];
        this.rawFallbackBytes = 0;
      }
      offset = nextOffset;

      const minFrames = this.emittedAny ? this.minNextFrames : this.minFirstFrames;
      const targetMs = this.emittedAny ? this.nextChunkMs : this.firstChunkMs;
      if (this.accumulatedFrames >= minFrames && this.accumulatedMs >= targetMs) {
        emitted.push(this.takePending());
      }
    }

    this.buffer = offset >= this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(offset);
    return emitted;
  }
}

let cachedFfmpegAvailable: boolean | null = null;
let ffmpegAvailableOverride: boolean | null = null;

export function setFfmpegAvailableForTesting(available: boolean | null): void {
  ffmpegAvailableOverride = available;
}

export async function probeFfmpegAvailable(): Promise<boolean> {
  if (ffmpegAvailableOverride !== null) {
    return ffmpegAvailableOverride;
  }
  if (cachedFfmpegAvailable !== null) {
    return cachedFfmpegAvailable;
  }
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 2000, windowsHide: true });
    cachedFfmpegAvailable = true;
  } catch {
    cachedFfmpegAvailable = false;
  }
  return cachedFfmpegAvailable;
}

export type CompressedTranscodeChunk =
  | { kind: 'pcm'; data: Buffer }
  | { kind: 'fallback'; rawBytes: Buffer };

/**
 * Pipes a compressed audio stream (MP3/OGG/AAC/etc.) through `ffmpeg` in real time,
 * outputting 2-byte-aligned 24 kHz mono signed 16-bit LE PCM chunks as they decode.
 * If `ffmpeg` fails before emitting any PCM bytes, yields `{ kind: 'fallback', rawBytes }`
 * with up to 2 MiB of retained input so callers can fall back to raw compressed streaming.
 */
export async function* streamCompressedAudioToPcm24k(
  chunks: AsyncIterable<Buffer>,
  opts: {
    contentType?: string;
    signal?: AbortSignal;
    ffmpegPath?: string;
  } = {},
): AsyncGenerator<CompressedTranscodeChunk> {
  if (opts.signal?.aborted) return;
  const ct = (opts.contentType ?? '').toLowerCase();
  const isMp3 = ct.includes('mpeg') || ct.includes('mp3');
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    ...(isMp3 ? ['-f', 'mp3'] : []),
    '-i',
    'pipe:0',
    '-f',
    's16le',
    '-ac',
    '1',
    '-ar',
    '24000',
    'pipe:1',
  ];

  const child = spawn(opts.ffmpegPath ?? 'ffmpeg', args, {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });

  let yieldedPcm = false;
  let spawnErrored = false;
  let exitCode: number | null = null;
  let exited = false;
  const retainedRaw: Buffer[] = [];
  let retainedBytes = 0;
  let remainder: Buffer = Buffer.alloc(0);

  const onAbort = () => {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  child.on('error', () => {
    spawnErrored = true;
    exited = true;
    try {
      child.stdout?.destroy();
    } catch {
      // ignore
    }
  });
  const exitPromise = new Promise<void>((resolve) => {
    child.once('close', (code) => {
      exitCode = code;
      exited = true;
      resolve();
    });
    child.once('error', () => {
      resolve();
    });
  });

  child.stdin?.on('error', () => {
    // Ignore EPIPE when ffmpeg exits early on malformed input.
  });

  const writerPromise = (async () => {
    try {
      for await (const raw of chunks) {
        if (opts.signal?.aborted) break;
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (buf.length === 0) continue;
        if (!yieldedPcm && retainedBytes < MAX_FALLBACK_RETAIN_BYTES) {
          const cap = MAX_FALLBACK_RETAIN_BYTES - retainedBytes;
          retainedRaw.push(buf.length <= cap ? Buffer.from(buf) : Buffer.from(buf.subarray(0, cap)));
          retainedBytes += Math.min(buf.length, cap);
        }
        if (child.stdin && !child.stdin.destroyed && child.stdin.writable && !exited && !spawnErrored) {
          const ok = child.stdin.write(buf);
          if (!ok && !exited && !spawnErrored && !opts.signal?.aborted) {
            await new Promise<void>((resolve) => {
              const finish = () => {
                child.stdin?.removeListener('drain', finish);
                child.stdin?.removeListener('close', finish);
                child.stdin?.removeListener('error', finish);
                opts.signal?.removeEventListener('abort', finish);
                resolve();
              };
              child.stdin?.once('drain', finish);
              child.stdin?.once('close', finish);
              child.stdin?.once('error', finish);
              opts.signal?.addEventListener('abort', finish, { once: true });
            });
          }
        }
      }
    } catch {
      // Swallow write/iterator failures if aborted; stdout/exit check handles fallback.
    } finally {
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        // ignore
      }
    }
  })();

  try {
    if (child.stdout) {
      for await (const piece of child.stdout) {
        if (opts.signal?.aborted) break;
        const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
        if (buf.length === 0) continue;
        const combined = remainder.length > 0 ? Buffer.concat([remainder, buf]) : buf;
        const usable = combined.length - (combined.length % 2);
        remainder = usable === combined.length ? Buffer.alloc(0) : Buffer.from(combined.subarray(usable));
        if (usable > 0) {
          yieldedPcm = true;
          if (retainedRaw.length > 0) {
            retainedRaw.length = 0;
            retainedBytes = 0;
          }
          yield { kind: 'pcm', data: usable === combined.length ? combined : combined.subarray(0, usable) };
        }
      }
    }

    await exitPromise;
    if (!yieldedPcm && !opts.signal?.aborted) {
      await writerPromise.catch(() => {});
      if (retainedRaw.length > 0 && (spawnErrored || exitCode !== 0 || retainedBytes > 0)) {
        yield {
          kind: 'fallback',
          rawBytes: retainedRaw.length === 1 ? retainedRaw[0]! : Buffer.concat(retainedRaw),
        };
      }
    }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // ignore
    }
    if (!exited && child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    await writerPromise.catch(() => {});
  }
}
