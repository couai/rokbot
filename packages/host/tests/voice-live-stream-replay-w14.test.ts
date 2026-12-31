import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveAudioBuffer, pipeLiveAudioBufferToResponse } from '../src/server/voice/live-audio-stream.js';
import { VoiceReplay } from '../src/server/voice/replay.js';
import { encodePcm16ToWav, estimateMp3DurationMs, estimateWavDurationMs } from '../src/server/voice-synthesis.js';
import { HostDatabase } from '../src/storage/db.js';

/** Builds a valid MPEG-1 Layer III 128 kbps 44.1 kHz frame (417 bytes, ~26.122 ms). */
function buildMp3Frame(fill = 0x2a): Buffer {
  const frame = Buffer.alloc(417, fill);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  return frame;
}

function buildMp3Buffer(frameCount: number): Buffer {
  const frame = buildMp3Frame();
  const out = Buffer.allocUnsafe(frame.length * frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    frame.copy(out, i * frame.length);
  }
  return out;
}

function buildMp3WithXingHeader(totalFrames: number, paddedLength: number): Buffer {
  const buf = Buffer.alloc(paddedLength, 0);
  // MPEG-1 Layer III 128 kbps 44.1 kHz stereo -> sideInfoSize = 32, Xing at offset 4 + 32 = 36
  const frame = buildMp3Frame(0x00);
  frame.copy(buf, 0);
  buf.write('Xing', 36, 'ascii');
  buf.writeUInt32BE(0x00000001, 40); // FRAMES_FLAG
  buf.writeUInt32BE(totalFrames, 44);
  return buf;
}

async function startTestHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end(err instanceof Error ? err.message : String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe('LiveAudioBuffer, pipeLiveAudioBufferToResponse, and VoiceReplay hardening (w14)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('LiveAudioBuffer.fail() aborts abortController immediately on direct failure and on MAX_LIVE_AUDIO_BYTES overflow', () => {
    const buf = new LiveAudioBuffer();
    let aborted = false;
    buf.abortController.signal.addEventListener('abort', () => {
      aborted = true;
    });

    buf.push(Buffer.from('partial-chunk'));
    buf.fail('upstream tts crashed');

    expect(aborted).toBe(true);
    expect(buf.abortController.signal.aborted).toBe(true);
    expect(buf.done).toBe(true);
    expect(buf.error).toBe('upstream tts crashed');

    const overflowBuf = new LiveAudioBuffer();
    const eightMb = Buffer.alloc(8 * 1024 * 1024, 0x11);
    overflowBuf.push(eightMb);
    overflowBuf.push(eightMb);
    overflowBuf.push(eightMb);
    expect(overflowBuf.abortController.signal.aborted).toBe(false);

    // Pushing 1 more byte exceeds 24 MiB MAX_LIVE_AUDIO_BYTES
    overflowBuf.push(Buffer.from([0x22]));
    expect(overflowBuf.isOverflowed()).toBe(true);
    expect(overflowBuf.done).toBe(true);
    expect(overflowBuf.error).toContain('memory limit');
    expect(overflowBuf.abortController.signal.aborted).toBe(true);
  });

  it('pipeLiveAudioBufferToResponse never serves truncated/failed partial buffer as 200/206 cacheable', async () => {
    const failedPartial = new LiveAudioBuffer();
    failedPartial.setContentType('audio/mpeg');
    failedPartial.push(buildMp3Frame());
    failedPartial.fail('upstream stream failed mid-flight');

    const srv1 = await startTestHttpServer(async (req, res) => {
      await pipeLiveAudioBufferToResponse(req, res, failedPartial, {
        cacheControl: 'private, max-age=86400, immutable',
        fileName: 'broken.mp3',
      });
    });
    cleanups.push(() => srv1.close());

    const resFull = await fetch(`${srv1.url}/audio`);
    expect(resFull.status).toBe(502);
    expect(resFull.headers.get('cache-control')).toBe('no-store');
    const jsonFull = (await resFull.json()) as { ok: boolean; error: string };
    expect(jsonFull.ok).toBe(false);
    expect(jsonFull.error).toBe('upstream stream failed mid-flight');

    const resRange = await fetch(`${srv1.url}/audio`, { headers: { Range: 'bytes=0-63' } });
    expect(resRange.status).toBe(502);
    expect(resRange.headers.get('cache-control')).toBe('no-store');

    // Mid-stream failure after 200 live headers were already sent: response must be destroyed, not cleanly ended.
    const liveBuf = new LiveAudioBuffer();
    liveBuf.setContentType('audio/mpeg');
    const firstChunk = buildMp3Frame(0x55);
    liveBuf.push(firstChunk);

    let capturedRes: http.ServerResponse | null = null;
    const srv2 = await startTestHttpServer(async (req, res) => {
      capturedRes = res;
      await pipeLiveAudioBufferToResponse(req, res, liveBuf, {
        cacheControl: 'private, max-age=86400, immutable',
      });
    });
    cleanups.push(() => srv2.close());

    const streamRes = await fetch(`${srv2.url}/live`);
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('cache-control')).toBe('no-store');
    const reader = streamRes.body!.getReader();
    const firstRead = await reader.read();
    expect(Buffer.from(firstRead.value!)).toEqual(firstChunk);

    liveBuf.fail('mid-stream upstream abort');

    let sawStreamAbort = false;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
      }
    } catch {
      sawStreamAbort = true;
    }
    expect(sawStreamAbort).toBe(true);
    expect(capturedRes?.destroyed).toBe(true);
  });

  it('VoiceReplay.resolveCachedTurnAudioFile probes only 64 KiB header without fs.readFileSync and estimates full WAV/MP3 durations', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-replay-probe-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());
    const replay = new VoiceReplay(db);

    const agentDir = path.join(db.voiceCacheDir, 'main');
    fs.mkdirSync(agentDir, { recursive: true });

    // 1. Large WAV (~240 KiB, well above 64 KiB probe size)
    const largeWav = encodePcm16ToWav(Buffer.alloc(240_000, 0x01), 24_000, 1);
    const wavPath = (replay as unknown as {
      turnCachePath: (a: string, s: 'user' | 'assistant', t: string, e: 'mp3' | 'wav') => string;
    }).turnCachePath('main', 'assistant', 'large wav sample', 'wav');
    fs.writeFileSync(wavPath, largeWav);

    // 2. Large CBR MP3 (~166 KiB, 400 frames, well above 64 KiB probe size)
    const largeMp3 = buildMp3Buffer(400);
    const mp3Path = (replay as unknown as {
      turnCachePath: (a: string, s: 'user' | 'assistant', t: string, e: 'mp3' | 'wav') => string;
    }).turnCachePath('main', 'assistant', 'large mp3 sample', 'mp3');
    fs.writeFileSync(mp3Path, largeMp3);

    // 3. Large MP3 with Xing header (> 64 KiB file, Xing declares 2000 frames)
    const xingMp3 = buildMp3WithXingHeader(2000, 128 * 1024);
    const xingPath = (replay as unknown as {
      turnCachePath: (a: string, s: 'user' | 'assistant', t: string, e: 'mp3' | 'wav') => string;
    }).turnCachePath('main', 'assistant', 'large xing mp3 sample', 'mp3');
    fs.writeFileSync(xingPath, xingMp3);

    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const readSyncSpy = vi.spyOn(fs, 'readSync');

    const wavMeta = replay.resolveCachedTurnAudioFile('main', 'assistant', 'large wav sample');
    expect(wavMeta).not.toBeNull();
    expect(wavMeta!.mimeType).toBe('audio/wav');
    expect(wavMeta!.size).toBe(largeWav.length);
    expect(wavMeta!.durationMs).toBe(estimateWavDurationMs(largeWav));

    const mp3Meta = replay.resolveCachedTurnAudioFile('main', 'assistant', 'large mp3 sample');
    expect(mp3Meta).not.toBeNull();
    expect(mp3Meta!.mimeType).toBe('audio/mpeg');
    expect(mp3Meta!.size).toBe(largeMp3.length);
    // Allow 1% tolerance for probe-scaled duration vs full-file walk
    const expectedMp3Ms = estimateMp3DurationMs(largeMp3, 'large mp3 sample');
    expect(Math.abs(mp3Meta!.durationMs - expectedMp3Ms)).toBeLessThanOrEqual(Math.round(expectedMp3Ms * 0.02));

    const xingMeta = replay.resolveCachedTurnAudioFile('main', 'assistant', 'large xing mp3 sample');
    expect(xingMeta).not.toBeNull();
    expect(xingMeta!.size).toBe(xingMp3.length);
    expect(xingMeta!.durationMs).toBe(estimateMp3DurationMs(xingMp3, 'large xing mp3 sample'));

    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).toHaveBeenCalled();
    for (const call of readSyncSpy.mock.calls) {
      expect(call[3]).toBeLessThanOrEqual(64 * 1024);
    }
  });

  it('VoiceReplay uses async writes, coalesces pruning, and survives ENOENT mid-prune', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-replay-prune-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());
    const replay = new VoiceReplay(db);

    const writeFileSyncSpy = vi.spyOn(fs, 'writeFileSync');
    const readdirSyncSpy = vi.spyOn(fs, 'readdirSync');
    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const readdirAsyncSpy = vi.spyOn(fs.promises, 'readdir');

    const mp3 = buildMp3Buffer(10);
    const wav = encodePcm16ToWav(Buffer.alloc(4800, 0x02), 24_000, 1);

    expect(replay.cacheTurnAudio('main', 'assistant', 'burst turn 1', mp3, 'audio/mpeg')).toBe(true);
    expect(replay.cacheTurnAudio('main', 'assistant', 'burst turn 2', mp3, 'audio/mpeg')).toBe(true);
    expect(replay.cacheTurnWav('main', 'user', 'burst turn 3', wav)).toBe(true);

    // No synchronous filesystem writes or pruning calls during caching
    expect(writeFileSyncSpy).not.toHaveBeenCalled();
    expect(readdirSyncSpy).not.toHaveBeenCalled();
    expect(statSyncSpy).not.toHaveBeenCalled();

    // Wait for async writes + debounced prune to finish
    await vi.waitFor(() => {
      expect(readdirAsyncSpy).toHaveBeenCalled();
    });
    const readdirCountAfterBurst = readdirAsyncSpy.mock.calls.filter(
      (c) => String(c[0]) === db.voiceCacheDir,
    ).length;
    expect(readdirCountAfterBurst).toBe(1);

    // Seed two expired files and simulate ENOENT on one entry during prune
    const agentDir = path.join(db.voiceCacheDir, 'main');
    const vanishedPath = path.join(agentDir, 'vanished.mp3');
    const stalePath = path.join(agentDir, 'stale.mp3');
    fs.writeFileSync(vanishedPath, mp3);
    fs.writeFileSync(stalePath, mp3);
    const expiredDate = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(vanishedPath, expiredDate, expiredDate);
    fs.utimesSync(stalePath, expiredDate, expiredDate);

    const origStat = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (target, ...rest) => {
      if (String(target) === vanishedPath) {
        const err = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return origStat(target, ...(rest as []));
    });

    await (replay as unknown as { pruneCacheIfNeeded: () => Promise<void> }).pruneCacheIfNeeded();

    expect(fs.existsSync(stalePath)).toBe(false);
  });
});
