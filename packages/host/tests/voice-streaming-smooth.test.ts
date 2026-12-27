import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  clearExternalServiceConfigCache,
  synthesizeSpeechStreamDirect,
  type VoiceFileConfig,
} from '../src/server/external-services.js';
import {
  INITIAL_BUFFER_BYTES,
  PcmResampler,
  PcmStreamCoalescer,
  VOICE_CHUNK_DEFAULTS,
  VoiceSentenceChunker,
  WavStreamDecoder,
  createVoiceSynthesisPipeline,
} from '../src/server/voice-stream-audio.js';

const servers: HostServer[] = [];
const httpServers: http.Server[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  clearExternalServiceConfigCache();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(
    httpServers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))),
  );
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildWav(opts: {
  sampleRate: number;
  channels: number;
  frames: number;
  streamingHeader?: boolean;
  amplitude?: number;
}): Buffer {
  const { sampleRate, channels, frames, streamingHeader = false, amplitude = 12_000 } = opts;
  const dataBytes = frames * channels * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(streamingHeader ? 0xffffffff : 36 + dataBytes, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(streamingHeader ? 0xffffffff : dataBytes, 40);

  const pcm = Buffer.alloc(dataBytes);
  for (let i = 0; i < frames; i++) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    for (let ch = 0; ch < channels; ch++) {
      pcm.writeInt16LE(val, (i * channels + ch) * 2);
    }
  }
  return Buffer.concat([header, pcm]);
}

describe('Voice streaming smoothing & legacy parity', () => {
  it('VoiceSentenceChunker uses legacy thresholds, batches short follow-ups, preserves tags, and guards dots', () => {
    expect(VOICE_CHUNK_DEFAULTS).toEqual({
      firstStrongMin: 14,
      firstSoftMin: 28,
      firstHardMax: 60,
      nextStrongMin: 40,
      nextSoftMin: 70,
      nextHardMax: 120,
    });

    const chunker = new VoiceSentenceChunker();
    // Emotion tag carries over across splits
    const segs1 = chunker.push('[温柔] 你好呀，我刚刚帮你看完了全部的构建日志。');
    expect(segs1).toEqual(['[温柔] 你好呀，我刚刚帮你看完了全部的构建日志。']);

    // Short follow-up sentences MUST batch together until >= 40 visible chars
    expect(chunker.push('好的。')).toEqual([]);
    expect(chunker.push('没问题。')).toEqual([]);
    expect(chunker.push('我来看看。')).toEqual([]);
    const batched = chunker.push('现在已经为你整理好了所有的关键结果和下一步的详细修复建议。');
    expect(batched.length).toBe(1);
    expect(batched[0]).toBe(
      '[温柔] 好的。没问题。我来看看。现在已经为你整理好了所有的关键结果和下一步的详细修复建议。',
    );

    // Decimal, domain, ellipsis, and trailing period protection
    const dotChunker = new VoiceSentenceChunker();
    expect(dotChunker.push('The version is 3.14 on rokbot.dev right now... wait.')).toEqual([]);
    // Trailing '.' waits for next char to disambiguate abbreviation/decimal
    expect(dotChunker.push(' Still checking')).toEqual([
      'The version is 3.14 on rokbot.dev right now... wait.',
    ]);
    expect(dotChunker.flush()).toEqual(['Still checking']);
  });

  it('createVoiceSynthesisPipeline prefetches chunk k+1 in parallel while emitting in strict FIFO order', async () => {
    const started: string[] = [];
    const emitted: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const pipeline = createVoiceSynthesisPipeline<string>({
      prefetch: 1,
      synthesize: async function* (text) {
        started.push(text);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (text === 'first') {
            await firstGate;
            yield 'A1';
            yield 'A2';
          } else if (text === 'second') {
            yield 'B1';
          } else {
            yield 'C1';
          }
        } finally {
          inFlight -= 1;
        }
      },
      onChunk: (chunk) => {
        emitted.push(chunk);
      },
    });

    pipeline.push('first');
    pipeline.push('second');
    pipeline.push('third');

    // Allow microtasks to schedule prefetch=1 (maxConcurrent=2)
    await new Promise((r) => setTimeout(r, 10));
    expect(maxInFlight).toBe(2);
    expect(started).toContain('first');
    expect(started).toContain('second');
    expect(emitted).toEqual([]); // strict FIFO waits for 'first'

    releaseFirst();
    await pipeline.finish();
    expect(started).toEqual(['first', 'second', 'third']);
    expect(emitted).toEqual(['A1', 'A2', 'B1', 'C1']);
  });

  it('WavStreamDecoder + PcmResampler accurately decodes chunked 44.1kHz stereo WAV to 24kHz mono PCM16', () => {
    const inputFrames = 4410; // 100ms @ 44.1kHz
    const wav = buildWav({ sampleRate: 44_100, channels: 2, frames: inputFrames, streamingHeader: true });
    const decoder = new WavStreamDecoder({ fallbackSampleRate: 24_000 });
    let resampler: PcmResampler | null = null;
    const outChunks: Buffer[] = [];

    // Split across tiny arbitrary boundaries including right inside RIFF header
    for (let i = 0; i < wav.length; i += 7) {
      const slice = wav.subarray(i, Math.min(wav.length, i + 7));
      const raw = decoder.push(slice);
      if (decoder.format && !resampler) {
        resampler = new PcmResampler(decoder.format, 24_000);
      }
      if (resampler && raw.length > 0) {
        const out = resampler.push(raw);
        if (out.length > 0) outChunks.push(out);
      }
    }
    const tail = decoder.finish();
    if (resampler && tail.length > 0) outChunks.push(resampler.push(tail));
    if (resampler) outChunks.push(resampler.flush());

    const pcm = Buffer.concat(outChunks);
    expect(pcm.length % 2).toBe(0);
    const outFrames = pcm.length / 2;
    expect(Math.abs(outFrames - 2400)).toBeLessThanOrEqual(2);
  });

  it('PcmStreamCoalescer pre-buffers initial burst, re-buffers on underrun, and flushes short tails immediately', () => {
    let fakeNow = 1000;
    const coalescer = new PcmStreamCoalescer({ now: () => fakeNow });
    const small = Buffer.alloc(4800, 1); // 100ms

    // Below INITIAL_BUFFER_BYTES (28800 = 600ms) -> held back
    expect(coalescer.push(small)).toEqual([]);
    // flush() immediately emits short reply
    const shortFlushed = coalescer.flush();
    expect(Buffer.concat(shortFlushed).length).toBe(4800);

    // Fresh turn: pre-buffer until 600ms
    const turn2 = new PcmStreamCoalescer({ now: () => fakeNow });
    expect(turn2.push(Buffer.alloc(INITIAL_BUFFER_BYTES - 4800, 2))).toEqual([]);
    const firstBurst = turn2.push(small);
    expect(Buffer.concat(firstBurst).length).toBe(INITIAL_BUFFER_BYTES);

    // Advance clock past paced playback -> triggers mid-turn underrun re-buffer (480ms = 23040 bytes)
    fakeNow += 1200;
    expect(turn2.push(Buffer.alloc(9600, 3))).toEqual([]); // normally >= MIN_CHUNK_BYTES, but rebuffering!
    const rebuffered = turn2.push(Buffer.alloc(14400, 3)); // total 24000 >= 23040
    expect(Buffer.concat(rebuffered).length).toBe(24_000);
  });

  it('synthesizeSpeechStreamDirect negotiates wav -> pcm -> mp3 fallback and caches format per provider', async () => {
    const requestedFormats: string[] = [];
    const wavPayload = buildWav({ sampleRate: 24_000, channels: 1, frames: 2400 });
    const mockFetch = async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { response_format?: string };
      const fmt = body.response_format ?? '';
      requestedFormats.push(fmt);
      if (fmt === 'wav') {
        return new Response('wav unsupported', { status: 400 });
      }
      if (fmt === 'pcm') {
        return new Response('pcm unsupported', { status: 422 });
      }
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 1]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    };

    const cfg: VoiceFileConfig = {
      version: 1,
      enabled: true,
      tts: {
        provider: 'openai',
        endpoint: 'https://tts-fallback.example.com/v1/audio/speech',
        apiKey: 'sk-test',
        model: 'tts-1',
      },
    };

    const chunks1 = [];
    for await (const c of synthesizeSpeechStreamDirect(cfg, { text: 'hello world', fetchImpl: mockFetch })) {
      chunks1.push(c);
    }
    expect(requestedFormats).toEqual(['wav', 'pcm', 'mp3']);
    expect(chunks1).toHaveLength(1);
    expect(chunks1[0]!.kind).toBe('mp3');

    // Second call uses cached 'mp3' immediately (no extra failed wav/pcm requests!)
    const chunks2 = [];
    for await (const c of synthesizeSpeechStreamDirect(cfg, { text: 'second call', fetchImpl: mockFetch })) {
      chunks2.push(c);
    }
    expect(requestedFormats).toEqual(['wav', 'pcm', 'mp3', 'mp3']);
    expect(chunks2[0]!.kind).toBe('mp3');

    // Separate WAV-capable provider streams PCM16 directly without MP3 fallback
    clearExternalServiceConfigCache();
    const wavChunks = [];
    const wavFetch = async () =>
      new Response(new Uint8Array(wavPayload), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      });
    for await (const c of synthesizeSpeechStreamDirect(cfg, { text: 'wav ok', fetchImpl: wavFetch })) {
      wavChunks.push(c);
    }
    expect(wavChunks.every((c) => c.kind === 'pcm')).toBe(true);
    const totalPcmBytes = wavChunks.reduce((sum, c) => sum + c.data.length, 0);
    expect(totalPcmBytes).toBe(2400 * 2);
  });

  it('VoiceGateway streams continuous 24kHz PCM response.audio.delta from WAV TTS and caches combined WAV', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-smooth-'));
    tmpDirs.push(tmpDir);

    let inFlight = 0;
    let maxInFlight = 0;
    const requestedFormats: string[] = [];
    const wavChunk = buildWav({ sampleRate: 24_000, channels: 1, frames: 4800 });

    const mockServer = http.createServer(async (req, res) => {
      const bufs: Buffer[] = [];
      for await (const ch of req) bufs.push(ch as Buffer);
      const raw = Buffer.concat(bufs).toString('utf8');
      if (req.url === '/v1/audio/speech' && req.method === 'POST') {
        const parsed = JSON.parse(raw) as { response_format?: string };
        requestedFormats.push(parsed.response_format ?? '');
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        setTimeout(() => {
          inFlight -= 1;
          res.writeHead(200, { 'Content-Type': 'audio/wav' });
          res.end(wavChunk);
        }, 25);
        return;
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const reply =
          '你好，我现在开始为你处理今天的全部任务。第一部分已经完成整理，接下来我会继续检查剩余的测试和构建结果并汇报给你。';
        for (let i = 0; i < reply.length; i += 12) {
          const piece = reply.slice(i, i + 12);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', r));
    httpServers.push(mockServer);
    const port = (mockServer.address() as { port: number }).port;

    fs.writeFileSync(
      path.join(tmpDir, 'voice.json'),
      JSON.stringify({
        version: 1,
        enabled: true,
        tts: {
          provider: 'openai',
          endpoint: `http://127.0.0.1:${port}/v1/audio/speech`,
          apiKey: 'sk-test',
          model: 'tts-1',
          voice: 'alloy',
        },
      }),
    );

    const server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: false });
    servers.push(server);
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'SmoothTest' });
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'p-mock',
            name: 'Mock',
            apiFormat: 'openai',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: 'sk-llm',
          },
        ],
        profiles: [{ id: 'prof-mock', name: 'MockM', providerId: 'p-mock', model: 'gpt-test' }],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
    await server.start(false);

    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main' }),
    });
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as { websocketUrl: string; clientSecret: string };

    const events: Array<{ type: string; delta?: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; delta?: string };
        events.push(msg);
        if (msg.type === 'conversation.created') {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', text: '帮我处理今天的工作' }));
        } else if (msg.type === 'response.done') {
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    const pcmDeltas = events.filter((e) => e.type === 'response.audio.delta');
    const mp3Events = events.filter((e) => e.type === 'response.audio.mp3');
    expect(pcmDeltas.length).toBeGreaterThanOrEqual(1);
    expect(mp3Events).toHaveLength(0);
    expect(requestedFormats.every((f) => f === 'wav')).toBe(true);
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });

  it('synthesizeSpeechStreamDirect for OpenRouter fish-audio/s3-pro:free tries mp3 first (no wav 404), falls back to 44.1kHz pcm on 404, and streams response.audio.mp3 in VoiceGateway', async () => {
    const requested: Array<{ url: string; body: Record<string, unknown> }> = [];
    const pcm44kFrames = 4410; // 100ms at 44.1kHz
    const rawPcm44k = Buffer.alloc(pcm44kFrames * 2);
    for (let i = 0; i < pcm44kFrames; i++) {
      rawPcm44k.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 44_100)), i * 2);
    }

    const pcmFallbackFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requested.push({ url, body });
      if (body.response_format === 'mp3') {
        return new Response('mp3 unavailable', { status: 404 });
      }
      return new Response(new Uint8Array(rawPcm44k), {
        status: 200,
        headers: { 'Content-Type': 'audio/pcm' },
      });
    };

    const orCfg: VoiceFileConfig = {
      version: 1,
      enabled: true,
      tts: {
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or-test',
        model: 'fish-audio/s3-pro:free',
        voice: 'alloy',
        speed: 1.0,
      },
    };

    const chunks = [];
    for await (const c of synthesizeSpeechStreamDirect(orCfg, {
      text: '测试 OpenRouter 语音通话',
      voice: 'alloy',
      fetchImpl: pcmFallbackFetch,
    })) {
      chunks.push(c);
    }
    expect(requested.map((r) => r.body.response_format)).toEqual(['mp3', 'pcm']);
    expect(requested[0]?.url).toBe('https://openrouter.ai/api/v1/audio/speech');
    expect(requested[0]?.body.voice).toBeUndefined();
    expect(requested[0]?.body.speed).toBeUndefined();
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunks.every((c) => c.kind === 'pcm')).toBe(true);
    // Resampled from 44.1kHz -> 24kHz (~2400 samples = ~4800 bytes for 100ms)
    const outBytes = chunks.reduce((sum, c) => sum + c.data.length, 0);
    expect(outBytes).toBeGreaterThan(4000);
    expect(outBytes).toBeLessThan(5600);

    // End-to-end VoiceGateway with OpenRouter fish-audio/s3-pro:free emits response.audio.mp3
    clearExternalServiceConfigCache();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-or-mp3-'));
    tmpDirs.push(tmpDir);
    const fakeMp3 = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      Buffer.alloc(1024, 0x55),
    ]);
    const orCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('openrouter.ai/api/v1/audio/speech')) {
        orCalls.push({
          url,
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(new Uint8Array(fakeMp3), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      return new Response('not found', { status: 404 });
    };
    fs.writeFileSync(
      path.join(tmpDir, 'voice.json'),
      JSON.stringify({
        version: 1,
        enabled: true,
        tts: {
          provider: 'openrouter',
          endpoint: 'https://openrouter.ai/api/v1',
          apiKey: 'sk-or-test',
          model: 'fish-audio/s3-pro:free',
          voice: 'alloy',
        },
      }),
    );

    const server = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      fetchImpl: mockFetch,
    });
    servers.push(server);
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'OrTest' });
    await server.start(false);

    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main' }),
    });
    const sess = (await sessRes.json()) as { websocketUrl: string; clientSecret: string };

    const events: Array<{ type: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string };
        events.push(msg);
        if (msg.type === 'conversation.created') {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', text: '你好' }));
        } else if (msg.type === 'response.done') {
          ws.close(1000, 'done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });

    expect(orCalls.length).toBeGreaterThanOrEqual(1);
    expect(orCalls[0]?.url).toBe('https://openrouter.ai/api/v1/audio/speech');
    expect(orCalls[0]?.body.response_format).toBe('mp3');
    expect(orCalls[0]?.body.voice).toBeUndefined();
    expect(orCalls[0]?.body.speed).toBeUndefined();
    expect(events.some((e) => e.type === 'response.audio.mp3')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });
});
