import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  clearExternalServiceConfigCache,
  synthesizeSpeechDirect,
  synthesizeSpeechStreamDirect,
  type VoiceFileConfig,
} from '../src/server/external-services.js';
import { clearTtsStreamFormatCache } from '../src/server/external-services/tts.js';
import { Mp3FrameChunker, setFfmpegAvailableForTesting } from '../src/server/external-services/mp3-stream.js';
import { streamTtsResponseToChunks } from '../src/server/external-services/tts-audio.js';
import { synthesizeDemoWav } from '../src/server/voice-synthesis.js';

/** MPEG-1 Layer III, 128 kbps, 44.1 kHz, no padding -> 417 bytes, ~26.122 ms per frame. */
function buildValidMp3Frame(fill = 0x2a): Buffer {
  const frame = Buffer.alloc(417, fill);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  return frame;
}

function buildMp3Frames(count: number): Buffer {
  const frames: Buffer[] = [];
  for (let i = 0; i < count; i += 1) {
    frames.push(buildValidMp3Frame((i * 17 + 0x21) & 0xff));
  }
  return Buffer.concat(frames);
}

function buildId3v2Header(): Buffer {
  // 10-byte empty ID3v2.3 header (syncsafe size = 0)
  return Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
}

function createTwoStageReadableStream(
  firstChunk: Buffer,
  secondChunk: Buffer,
): { stream: ReadableStream<Uint8Array>; releaseSecond: () => void } {
  let releaseSecond!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(firstChunk));
      void gate.then(
        () => {
          try {
            controller.enqueue(new Uint8Array(secondChunk));
            controller.close();
          } catch {
            // Stream may already be canceled on abort/cleanup.
          }
        },
        () => {
          try {
            controller.close();
          } catch {
            // ignore
          }
        },
      );
    },
  });

  return { stream, releaseSecond };
}

function writeVoiceConfig(dataDir: string, endpoint = 'https://tts.test/v1/audio/speech'): void {
  fs.writeFileSync(
    path.join(dataDir, 'voice.json'),
    JSON.stringify({
      version: 1,
      enabled: true,
      tts: {
        provider: 'openai',
        endpoint,
        apiKey: 'sk-test-streaming',
        model: 'tts-1',
        voice: 'alloy',
        speed: 1.0,
      },
    }),
  );
}

async function readFirstChunk(
  res: Response,
): Promise<{ first: Uint8Array; reader: ReadableStreamDefaultReader<Uint8Array> }> {
  if (!res.body) throw new Error('Expected streaming response body');
  const reader = res.body.getReader();
  const { value, done } = await reader.read();
  if (done || !value || value.byteLength === 0) {
    throw new Error('Expected non-empty first stream chunk');
  }
  return { first: value, reader };
}

async function drainReader(reader: ReadableStreamDefaultReader<Uint8Array>, first: Uint8Array): Promise<Buffer> {
  const chunks: Buffer[] = [Buffer.from(first)];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

const servers: HostServer[] = [];
const tmpDirs: string[] = [];
const releaseHooks: Array<() => void> = [];

beforeEach(() => {
  clearExternalServiceConfigCache();
  clearTtsStreamFormatCache();
  setFfmpegAvailableForTesting(null);
});

afterEach(async () => {
  while (releaseHooks.length > 0) {
    releaseHooks.pop()?.();
  }
  clearExternalServiceConfigCache();
  clearTtsStreamFormatCache();
  setFfmpegAvailableForTesting(null);
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Audio streaming improvements (Host)', () => {
  it('Mp3FrameChunker emits frame-aligned MP3 chunks before flush, strips ID3v2, and passes non-MPEG bytes through', () => {
    const payload = Buffer.concat([buildId3v2Header(), buildMp3Frames(40)]);
    const chunker = new Mp3FrameChunker();
    const emitted: Buffer[] = [];

    // Feed unaligned 300-byte slices (frame size is 417 bytes).
    for (let offset = 0; offset < payload.length; offset += 300) {
      emitted.push(...chunker.push(payload.subarray(offset, offset + 300)));
    }
    expect(emitted.length).toBeGreaterThanOrEqual(1);
    const flushed = chunker.flush();
    const allChunks = flushed ? [...emitted, flushed] : emitted;

    for (const chunk of allChunks) {
      expect(chunk[0]).toBe(0xff);
      expect(chunk[1]).toBe(0xfb);
      expect(chunk.length % 417).toBe(0);
    }
    const combined = Buffer.concat(allChunks);
    expect(combined.length).toBe(40 * 417);
    expect(combined.subarray(0, 3).toString('ascii')).not.toBe('ID3');

    // Synthetic non-MPEG fixture passes through intact on flush().
    const dummy = Buffer.concat([buildId3v2Header(), Buffer.alloc(1024, 0x55)]);
    const dummyChunker = new Mp3FrameChunker();
    expect(dummyChunker.push(dummy)).toHaveLength(0);
    expect(dummyChunker.flush()).toEqual(dummy);
  });

  it('streamTtsResponseToChunks yields incremental MP3 chunks before upstream EOF when ffmpeg is unavailable', async () => {
    setFfmpegAvailableForTesting(false);
    const wave1 = buildMp3Frames(20);
    const wave2 = buildMp3Frames(20);
    const { stream, releaseSecond } = createTwoStageReadableStream(wave1, wave2);
    releaseHooks.push(releaseSecond);

    const resp = new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    });

    const gen = streamTtsResponseToChunks(resp, { transcodeCompressedToPcm: true });
    // First chunk must arrive while wave2 is still blocked behind the deferred promise.
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect(first.value?.kind).toBe('mp3');
    expect((first.value?.data.length ?? 0) % 417).toBe(0);

    // Now release the remainder and confirm total output completes cleanly.
    releaseSecond();
    const chunks: Buffer[] = [first.value!.data];
    for await (const item of gen) {
      expect(item.kind).toBe('mp3');
      chunks.push(item.data);
    }
    expect(Buffer.concat(chunks).length).toBe(40 * 417);
  });

  it('ElevenLabs streaming hits /stream?output_format=pcm_24000, falls back to mp3_44100_128 on 403 and caches mp3, while non-stream URL stays unchanged', async () => {
    const requests: Array<{ url: string; accept: string | null }> = [];
    const mp3Payload = buildMp3Frames(20);
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      requests.push({ url, accept: headers.get('accept') });
      if (url.includes('output_format=pcm_24000')) {
        return new Response('tier denied', { status: 403 });
      }
      return new Response(new Uint8Array(mp3Payload), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    };

    const elCfg: VoiceFileConfig = {
      version: 1,
      enabled: true,
      tts: {
        provider: 'elevenlabs',
        endpoint: 'https://api.elevenlabs.io/v1/text-to-speech',
        apiKey: 'el-test-key',
        model: 'eleven_multilingual_v2',
        voice: 'v123',
        speed: 1.0,
      },
    };

    setFfmpegAvailableForTesting(false);
    const firstChunks = [];
    for await (const c of synthesizeSpeechStreamDirect(elCfg, { text: 'Hello ElevenLabs', fetchImpl: mockFetch })) {
      firstChunks.push(c);
    }
    expect(firstChunks.length).toBeGreaterThanOrEqual(1);
    expect(requests).toEqual([
      {
        url: 'https://api.elevenlabs.io/v1/text-to-speech/v123/stream?output_format=pcm_24000',
        accept: 'audio/pcm',
      },
      {
        url: 'https://api.elevenlabs.io/v1/text-to-speech/v123/stream?output_format=mp3_44100_128',
        accept: 'audio/mpeg',
      },
    ]);

    // Second streaming call must use the cached mp3 format directly.
    const secondChunks = [];
    for await (const c of synthesizeSpeechStreamDirect(elCfg, { text: 'Cached format', fetchImpl: mockFetch })) {
      secondChunks.push(c);
    }
    expect(secondChunks.length).toBeGreaterThanOrEqual(1);
    expect(requests[2]?.url).toBe('https://api.elevenlabs.io/v1/text-to-speech/v123/stream?output_format=mp3_44100_128');

    // Non-streaming synthesizeSpeechDirect keeps the original URL without /stream.
    const nonStream = await synthesizeSpeechDirect(elCfg, { text: 'Non-streaming', fetchImpl: mockFetch });
    expect(nonStream.ok).toBe(true);
    expect(requests[3]?.url).toBe('https://api.elevenlabs.io/v1/text-to-speech/v123');
  });

  it('streams live voice memo chunks before upstream EOF via auth & ticket URL, then removes liveStreamUrl and serves HTTP 206 Range', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-live-memo-'));
    tmpDirs.push(tmpDir);
    writeVoiceConfig(tmpDir);

    const wave1 = buildMp3Frames(16);
    const wave2 = buildMp3Frames(12);
    let releaseUpstream: (() => void) | null = null;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/audio/speech')) {
        const pair = createTwoStageReadableStream(wave1, wave2);
        releaseUpstream = pair.releaseSecond;
        releaseHooks.push(pair.releaseSecond);
        return new Response(pair.stream, {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true, fetchImpl: mockFetch });
    servers.push(server);
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'LiveMemoTest' });
    await server.start(false);

    const entryId = 'voice-live-test-1';
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: entryId,
      streaming: false,
      voice_memo: true,
      message: {
        type: 'voice',
        voice_memo: true,
        content: '',
        attachments: [
          {
            kind: 'audio',
            fileName: `${entryId}.mp3`,
            mimeType: 'audio/mpeg',
            transcript: '测试实时流式语音条合成播放',
            audioStatus: 'failed',
            audioError: 'previous failure',
          },
        ],
      },
      timestampMs: Date.now(),
    });

    const retryRes = await fetch(`${server.url}/local/voice/memo/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', entryId }),
    });
    expect(retryRes.status).toBe(200);

    // Entry should now be synthesizing with liveStreamUrl populated.
    const synthEntry = server.db.getTranscriptEntry('main', entryId) as {
      message?: { attachments?: Array<{ audioStatus?: string; liveStreamUrl?: string }> };
    };
    const synthAtt = synthEntry.message?.attachments?.[0];
    expect(synthAtt?.audioStatus).toBe('synthesizing');
    expect(synthAtt?.liveStreamUrl).toContain('/local/voice/memo/stream');

    // Issue unauthenticated ticket (for iOS AVPlayer / Safari).
    const ticketRes = await fetch(`${server.url}/local/voice/memo/ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', entryId }),
    });
    expect(ticketRes.status).toBe(200);
    const ticketJson = (await ticketRes.json()) as { ok: boolean; streamUrl: string };
    expect(ticketJson.ok).toBe(true);

    // Both authenticated and ticketed GET must deliver wave1 BEFORE upstream finishes.
    const [authStreamRes, ticketStreamRes] = await Promise.all([
      fetch(`${server.url}${synthAtt!.liveStreamUrl}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      fetch(`${server.url}${ticketJson.streamUrl}`),
    ]);
    expect(authStreamRes.status).toBe(200);
    expect(authStreamRes.headers.get('x-rokbot-audio-live')).toBe('1');
    expect(ticketStreamRes.status).toBe(200);
    expect(ticketStreamRes.headers.get('x-rokbot-audio-live')).toBe('1');

    const authRead = await readFirstChunk(authStreamRes);
    const ticketRead = await readFirstChunk(ticketStreamRes);
    expect(authRead.first.byteLength).toBeGreaterThan(0);
    expect(ticketRead.first.byteLength).toBeGreaterThan(0);

    // Upstream is STILL open until we release wave2.
    expect(releaseUpstream).not.toBeNull();
    releaseUpstream!();

    const [authFull, ticketFull] = await Promise.all([
      drainReader(authRead.reader, authRead.first),
      drainReader(ticketRead.reader, ticketRead.first),
    ]);
    const expectedTotal = Buffer.concat([wave1, wave2]);
    expect(authFull).toEqual(expectedTotal);
    expect(ticketFull).toEqual(expectedTotal);

    // Wait for finalize patch to commit ready state and strip liveStreamUrl.
    const deadline = Date.now() + 3000;
    let readyAtt: { audioStatus?: string; liveStreamUrl?: string; path?: string } | undefined;
    while (Date.now() < deadline) {
      const e = server.db.getTranscriptEntry('main', entryId) as {
        message?: { attachments?: Array<{ audioStatus?: string; liveStreamUrl?: string; path?: string }> };
      };
      readyAtt = e.message?.attachments?.[0];
      if (readyAtt?.audioStatus === 'ready') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(readyAtt?.audioStatus).toBe('ready');
    expect(readyAtt?.liveStreamUrl).toBeUndefined();
    expect(readyAtt?.path).toBeTruthy();

    // Finalized stream supports RFC 7233 HTTP 206 Range.
    const rangeRes = await fetch(`${server.url}/local/voice/memo/stream?agentId=main&entryId=${entryId}`, {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=0-99' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-99/${expectedTotal.length}`);
    expect(Buffer.from(await rangeRes.arrayBuffer())).toEqual(expectedTotal.subarray(0, 100));
  });

  it('streams read-aloud via ticket (reusable within TTL, rejects cross-site/invalid) and keeps POST /local/audio/speech backward compatible', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-read-aloud-'));
    tmpDirs.push(tmpDir);
    writeVoiceConfig(tmpDir);

    const wave1 = buildMp3Frames(14);
    const wave2 = buildMp3Frames(10);
    const pendingReleases: Array<() => void> = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/audio/speech')) {
        const pair = createTwoStageReadableStream(wave1, wave2);
        pendingReleases.push(pair.releaseSecond);
        releaseHooks.push(pair.releaseSecond);
        return new Response(pair.stream, {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true, fetchImpl: mockFetch });
    servers.push(server);
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'ReadAloudTest' });
    await server.start(false);

    const createRes = await fetch(`${server.url}/local/audio/speech/stream`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Streaming read aloud test', agentId: 'main' }),
    });
    expect(createRes.status).toBe(200);
    const ticket = (await createRes.json()) as { ok: boolean; streamUrl: string };
    expect(ticket.ok).toBe(true);
    expect(ticket.streamUrl).toContain('/local/audio/speech/stream?ticket=');

    // Cross-site request rejected.
    const crossSiteRes = await fetch(`${server.url}${ticket.streamUrl}`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(crossSiteRes.status).toBe(403);

    // Invalid ticket rejected.
    const invalidRes = await fetch(`${server.url}/local/audio/speech/stream?ticket=invalid-ticket`);
    expect([401, 403, 404]).toContain(invalidRes.status);

    // First reader receives wave1 before upstream finishes.
    const r1 = await fetch(`${server.url}${ticket.streamUrl}`);
    expect(r1.status).toBe(200);
    const read1 = await readFirstChunk(r1);
    expect(read1.first.byteLength).toBeGreaterThan(0);

    // Second reader (e.g., AVPlayer probe + replay) can reuse the ticket within TTL.
    const r2 = await fetch(`${server.url}${ticket.streamUrl}`, {
      headers: { Range: 'bytes=0-1' },
    });
    expect(r2.status).toBe(200);
    const read2 = await readFirstChunk(r2);
    expect(read2.first.byteLength).toBeGreaterThan(0);

    while (pendingReleases.length > 0) pendingReleases.pop()?.();
    const expected = Buffer.concat([wave1, wave2]);
    expect(await drainReader(read1.reader, read1.first)).toEqual(expected);
    expect(await drainReader(read2.reader, read2.first)).toEqual(expected);

    // POST /local/audio/speech binary streams incrementally before EOF.
    const binPromise = fetch(`${server.url}/local/audio/speech`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Direct binary stream', agentId: 'main' }),
    });
    const binRes = await binPromise;
    expect(binRes.status).toBe(200);
    const binRead = await readFirstChunk(binRes);
    expect(binRead.first.byteLength).toBeGreaterThan(0);
    while (pendingReleases.length > 0) pendingReleases.pop()?.();
    expect(await drainReader(binRead.reader, binRead.first)).toEqual(expected);

    // Accept: application/json remains backward compatible.
    const jsonPromise = fetch(`${server.url}/local/audio/speech`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ text: 'JSON compat', agentId: 'main' }),
    });
    // Wait briefly so mockFetch queues wave2 release hook, then release all.
    setTimeout(() => {
      while (pendingReleases.length > 0) pendingReleases.pop()?.();
    }, 30);
    const jsonRes = await jsonPromise;
    expect(jsonRes.status).toBe(200);
    const jsonBody = (await jsonRes.json()) as { audio: string; mimeType: string };
    expect(jsonBody.mimeType).toContain('audio/');
    expect(Buffer.from(jsonBody.audio, 'base64')).toEqual(expected);
  });

  it('POST /local/voice/replay/stream serves cached turns via Range 206, returns 404 cache_expired for user turns, and streams+caches uncached assistant turns', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-replay-stream-'));
    tmpDirs.push(tmpDir);
    writeVoiceConfig(tmpDir);

    const wave1 = buildMp3Frames(14);
    const wave2 = buildMp3Frames(10);
    let releaseAssistant: (() => void) | null = null;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/audio/speech')) {
        const pair = createTwoStageReadableStream(wave1, wave2);
        releaseAssistant = pair.releaseSecond;
        releaseHooks.push(pair.releaseSecond);
        return new Response(pair.stream, {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true, fetchImpl: mockFetch });
    servers.push(server);
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'ReplayTest' });
    await server.start(false);

    // 1. Expired user turn -> 404 cache_expired.
    const expiredRes = await fetch(`${server.url}/local/voice/replay/stream`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', speaker: 'user', text: 'missing user recording' }),
    });
    expect(expiredRes.status).toBe(404);
    const expiredBody = (await expiredRes.json()) as { ok: boolean; code?: string };
    expect(expiredBody.ok).toBe(false);
    expect(expiredBody.code).toBe('cache_expired');

    // 2. Cached turn -> source: 'cache' and HTTP 206 Range.
    const cachedWav = synthesizeDemoWav('cached user turn').wav;
    server.voice.replay.cacheTurnWav('main', 'user', 'cached user turn', cachedWav);
    const cachedTicketRes = await fetch(`${server.url}/local/voice/replay/stream`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', speaker: 'user', text: 'cached user turn' }),
    });
    expect(cachedTicketRes.status).toBe(200);
    const cachedTicket = (await cachedTicketRes.json()) as { source?: string; streamUrl: string };
    expect(cachedTicket.source).toBe('cache');
    const cachedRangeRes = await fetch(`${server.url}${cachedTicket.streamUrl}`, {
      headers: { Range: 'bytes=0-43' },
    });
    expect(cachedRangeRes.status).toBe(206);
    expect(Buffer.from(await cachedRangeRes.arrayBuffer())).toEqual(cachedWav.subarray(0, 44));

    // 3. Uncached assistant turn -> streams live before EOF and caches to disk.
    const liveTicketRes = await fetch(`${server.url}/local/voice/replay/stream`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', speaker: 'assistant', text: 'uncached assistant turn' }),
    });
    expect(liveTicketRes.status).toBe(200);
    const liveTicket = (await liveTicketRes.json()) as { source?: string; streamUrl: string };
    expect(liveTicket.source).toBe('tts');
    const liveRes = await fetch(`${server.url}${liveTicket.streamUrl}`);
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers.get('x-rokbot-audio-live')).toBe('1');
    const liveRead = await readFirstChunk(liveRes);
    expect(liveRead.first.byteLength).toBeGreaterThan(0);

    expect(releaseAssistant).not.toBeNull();
    releaseAssistant!();
    const expected = Buffer.concat([wave1, wave2]);
    expect(await drainReader(liveRead.reader, liveRead.first)).toEqual(expected);

    // Wait briefly for cache write to finish, then confirm next request returns source: 'cache'.
    const deadline = Date.now() + 2000;
    let rehitSource: string | undefined;
    while (Date.now() < deadline) {
      const checkRes = await fetch(`${server.url}/local/voice/replay/stream`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'main', speaker: 'assistant', text: 'uncached assistant turn' }),
      });
      const checkJson = (await checkRes.json()) as { source?: string };
      rehitSource = checkJson.source;
      if (rehitSource === 'cache') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(rehitSource).toBe('cache');
  });
});
