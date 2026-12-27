import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache } from '../src/server/external-services.js';
import { computePcm16Rms, normalizePcm16ForStt } from '../src/server/voice.js';

function makePcm16Sine(frames: number, amplitude: number, sampleRate = 24000): Buffer {
  const buf = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf;
}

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

describe('Host PCM normalization & STT language auto-detect', () => {
  it('boosts quiet PCM16 speech without clipping and leaves loud speech and silence unchanged', () => {
    const silence = Buffer.alloc(960, 0);
    expect(normalizePcm16ForStt(silence)).toBe(silence);

    // ~0.006 RMS quiet Windows speech
    const quiet = makePcm16Sine(2400, Math.round(0.006 * Math.SQRT2 * 32768));
    const quietRms = computePcm16Rms(quiet);
    expect(quietRms).toBeGreaterThan(0.004);
    expect(quietRms).toBeLessThan(0.01);

    const boosted = normalizePcm16ForStt(quiet);
    const boostedRms = computePcm16Rms(boosted);
    expect(boostedRms).toBeGreaterThan(0.05);
    expect(boostedRms).toBeLessThan(0.2);

    // Healthy loud speech (~0.21 RMS) returned untouched
    const loud = makePcm16Sine(2400, 10_000);
    expect(normalizePcm16ForStt(loud)).toBe(loud);
  });

  it('/local/audio/transcriptions omits language=en when client does not specify language, and forwards explicit language', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-stt-lang-'));
    tmpDirs.push(tmpDir);

    const receivedBodies: string[] = [];
    const mockStt = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      receivedBodies.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: '你好世界', language: 'zh' }));
    });
    httpServers.push(mockStt);
    await new Promise<void>((r) => mockStt.listen(0, '127.0.0.1', () => r()));
    const sttPort = (mockStt.address() as { port: number }).port;

    fs.writeFileSync(
      path.join(tmpDir, 'speech.json'),
      JSON.stringify({
        version: 1,
        enabled: true,
        provider: 'openai',
        endpoint: `http://127.0.0.1:${sttPort}/v1/audio/transcriptions`,
        apiKey: 'sk-test',
        model: 'whisper-1',
      }),
    );

    const server = createHostServer({ dataDir: tmpDir, port: 0, host: '127.0.0.1' });
    servers.push(server);
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Boss', password: 'password123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'pc-stt-lang', password: 'password123' },
      server.url,
    );
    const token = paired.token;

    const sampleAudio = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ').toString('base64');

    // 1. No language specified -> upstream multipart must NOT contain name="language"
    const r1 = await fetch(`${server.url}/local/audio/transcriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ audioBase64: sampleAudio, mimeType: 'audio/wav' }),
    });
    expect(r1.status).toBe(200);
    expect(receivedBodies[0]).not.toContain('name="language"');

    // 2. Explicit language: 'en' -> upstream multipart MUST contain name="language" and 'en'
    const r2 = await fetch(`${server.url}/local/audio/transcriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ audioBase64: sampleAudio, mimeType: 'audio/wav', language: 'en' }),
    });
    expect(r2.status).toBe(200);
    expect(receivedBodies[1]).toContain('name="language"');
    expect(receivedBodies[1]).toContain('\r\nen\r\n');
  });
});
