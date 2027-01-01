import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  clearExternalServiceConfigCache,
  synthesizeSpeechDirect,
  type VoiceFileConfig,
} from '../src/server/external-services.js';
import { clearTtsStreamFormatCache } from '../src/server/external-services/tts.js';
import { setFfmpegAvailableForTesting } from '../src/server/external-services/mp3-stream.js';

const DEEPGRAM_KEY = 'dg-test-key';

describe('Deepgram auth scheme (Host)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    clearExternalServiceConfigCache();
    clearTtsStreamFormatCache();
    setFfmpegAvailableForTesting(null);
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    clearExternalServiceConfigCache();
    clearTtsStreamFormatCache();
    setFfmpegAvailableForTesting(null);
  });

  async function setupHost(fetchImpl: typeof fetch) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-deepgram-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      fetchImpl,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    await server.start(false);

    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
    });
    const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

    const adminJson = async (method: string, route: string, body?: unknown) => {
      const res = await fetch(`${server.url}/admin/api${route}`, {
        method,
        headers: {
          Cookie: adminCookie,
          'x-rokbot-csrf': '1',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return { server, tmpDir, adminJson };
  }

  it('probes Deepgram STT/TTS sections with the Token auth scheme instead of Bearer', async () => {
    const probes: Array<{ url: string; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get('authorization');
      probes.push({ url, auth });
      if (url === 'https://api.deepgram.com/v1/projects') {
        if (auth === `Token ${DEEPGRAM_KEY}`) {
          return new Response(JSON.stringify({ projects: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ err_code: 'INVALID_AUTH', err_msg: 'Invalid credentials.' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('', { status: 401 });
    };

    const ctx = await setupHost(mockFetch);

    const stt = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'stt',
      config: {
        enabled: true,
        provider: 'deepgram',
        endpoint: 'https://api.deepgram.com/v1/listen',
        apiKey: DEEPGRAM_KEY,
      },
    });
    expect(stt.status).toBe(200);
    expect(stt.json.ok).toBe(true);

    const tts = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'tts',
      config: {
        enabled: true,
        provider: 'deepgram',
        endpoint: 'https://api.deepgram.com/v1/speak',
        model: 'aura-2-thalia-en',
        apiKey: DEEPGRAM_KEY,
      },
    });
    expect(tts.status).toBe(200);
    expect(tts.json.ok).toBe(true);

    const badKey = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'stt',
      config: {
        enabled: true,
        provider: 'deepgram',
        endpoint: 'https://api.deepgram.com/v1/listen',
        apiKey: 'dg-invalid-key',
      },
    });
    expect(badKey.status).toBe(200);
    expect(badKey.json.ok).toBe(false);
    expect(String(badKey.json.message)).toContain('Authentication failed');

    const deepgramProbes = probes.filter((p) => p.url.includes('deepgram'));
    expect(deepgramProbes.map((p) => p.url)).toEqual([
      'https://api.deepgram.com/v1/projects',
      'https://api.deepgram.com/v1/projects',
      'https://api.deepgram.com/v1/projects',
    ]);
    expect(deepgramProbes.map((p) => p.auth)).toEqual([
      `Token ${DEEPGRAM_KEY}`,
      `Token ${DEEPGRAM_KEY}`,
      'Token dg-invalid-key',
    ]);
  });

  it('speaks with Deepgram using Token auth, model/encoding query params and a text body', async () => {
    setFfmpegAvailableForTesting(false);
    const calls: Array<{ url: string; auth: string | null; body: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({
        url,
        auth: new Headers(init?.headers).get('authorization'),
        body: String(init?.body ?? ''),
      });
      return new Response(new Uint8Array(1024), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    };

    const cfg: VoiceFileConfig = {
      version: 1,
      enabled: true,
      tts: {
        provider: 'deepgram',
        endpoint: 'https://api.deepgram.com/v1/speak',
        apiKey: DEEPGRAM_KEY,
        model: 'aura-2-thalia-en',
        voice: '',
        speed: 1.0,
      },
    };

    const res = await synthesizeSpeechDirect(cfg, { text: 'hello deepgram', fetchImpl: mockFetch });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);

    const call = calls[0]!;
    expect(call.auth).toBe(`Token ${DEEPGRAM_KEY}`);
    const parsed = new URL(call.url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe('https://api.deepgram.com/v1/speak');
    expect(parsed.searchParams.get('model')).toBe('aura-2-thalia-en');
    expect(parsed.searchParams.get('encoding')).toBe('mp3');
    expect(JSON.parse(call.body)).toEqual({ text: 'hello deepgram' });
  });
});
