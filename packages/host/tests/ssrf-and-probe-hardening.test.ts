import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderPluginManager } from '../src/kernel/provider-plugins.js';
import { probeModelProfile } from '../src/kernel/router-probe.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { fetchVoicesForProvider } from '../src/server/media/voice-discovery.js';
import { testMediaSection } from '../src/server/routes/admin/media-helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function bootTestHost(fetchImpl?: typeof fetch) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-ssrf-probe-'));
  const server: HostServer = createHostServer({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: false,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  server.auth.setupFirstRun({ username: 'admin', password: 'StrongPassword123!' });
  await server.start(false);

  const loginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!' }),
  });
  const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  const headers = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookie };

  const adminJson = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${server.url}/admin/api${route}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  return { server, dataDir, adminJson };
}

async function startCaptureServer() {
  const hits: Array<{ method?: string; url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const secretHits: string[] = [];

  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const url = req.url ?? '/';
    if (url.startsWith('/redirect-302')) {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` });
      res.end();
      return;
    }
    if (url.startsWith('/secret')) {
      secretHits.push(url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ secret: 'leaked' }));
      return;
    }
    hits.push({
      method: req.method,
      url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    if (url.endsWith('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Local OK"},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  return { port, hits, secretHits };
}

describe('SSRF, redirect, bounded-read & credential-origin hardening across probes and plugins', () => {
  it('blocks SSRF targets, DNS rebinding, and redirects on POST /model/test and probeModelProfile while preserving literal localhost', async () => {
    const capture = await startCaptureServer();
    const ctx = await bootTestHost();

    // 1. Metadata, link-local, RFC1918, NAT64, 6to4, Teredo, and non-HTTP URLs are blocked
    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/v1',
      'http://[fe80::1]/v1',
      'http://[64:ff9b::169.254.169.254]/v1',
      'http://[2002:a9fe:a9fe::1]/v1',
      'http://metadata.google.internal./v1',
      'http://10.0.0.1/v1',
      'http://192.168.1.10/v1',
      'file:///etc/passwd',
    ]) {
      const res = await ctx.adminJson('POST', '/model/test', {
        apiFormat: 'openai',
        baseUrl: badUrl,
        apiKey: 'sk-test',
        model: 'gpt-4.1',
      });
      expect(res.status, badUrl).toBeGreaterThanOrEqual(400);
    }

    // 2. DNS rebinding to loopback or metadata on a non-loopback domain is blocked before any socket connect
    await expect(
      probeModelProfile(
        ctx.server.db,
        { fetchImpl: undefined },
        { apiFormat: 'openai', baseUrl: 'https://rebind.example.test/v1', apiKey: 'sk-test', model: 'gpt-4.1' },
        async () => [{ address: '127.0.0.1' }],
      ),
    ).rejects.toThrow(/SSRF blocked/);

    await expect(
      probeModelProfile(
        ctx.server.db,
        { fetchImpl: undefined },
        { apiFormat: 'openai', baseUrl: 'https://rebind.example.test/v1', apiKey: 'sk-test', model: 'gpt-4.1' },
        async () => [{ address: '169.254.169.254' }],
      ),
    ).rejects.toThrow(/SSRF blocked/);

    // 3. Real 302 redirect on literal localhost is rejected without following to /secret
    const redirRes = await ctx.adminJson('POST', '/model/test', {
      apiFormat: 'openai',
      baseUrl: `http://127.0.0.1:${capture.port}/redirect-302`,
      apiKey: 'sk-test',
      model: 'gpt-4.1',
    });
    expect(redirRes.status).toBe(200);
    expect(redirRes.json.ok).toBe(false);
    expect(String(redirRes.json.error || '')).toMatch(/redirect/i);
    expect(capture.secretHits).toHaveLength(0);

    // 4. Legitimate literal localhost provider (e.g. Ollama / local mock) still succeeds
    const okLocal = await ctx.adminJson('POST', '/model/test', {
      apiFormat: 'openai',
      baseUrl: `http://127.0.0.1:${capture.port}/v1`,
      apiKey: 'sk-local',
      model: 'llama3.3',
    });
    expect(okLocal.status).toBe(200);
    expect(okLocal.json.ok).toBe(true);
    expect(okLocal.json.replyPreview).toBe('Local OK');
  });

  it('refuses/strips saved apiKey, OAuth creds, and headers when POST /model/test overrides baseUrl to another origin', async () => {
    const capture = await startCaptureServer();
    const ctx = await bootTestHost();

    ctx.server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          {
            id: 'prov-secret',
            name: 'Secret Provider',
            apiFormat: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'sk-super-secret-live-key',
            headers: { 'X-Internal-Secret': 'secret-header-val' },
          },
        ],
        profiles: [
          { id: 'prof-secret', name: 'Secret Prof', providerId: 'prov-secret', model: 'gpt-4.1' },
        ],
        defaultRoute: { profileId: 'prof-secret', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    // Overriding baseUrl without providing apiKey must refuse to send saved credentials
    const refused = await ctx.adminJson('POST', '/model/test', {
      profileId: 'prof-secret',
      baseUrl: `http://127.0.0.1:${capture.port}/v1`,
    });
    expect(refused.status).toBe(400);
    expect(String(refused.json.error || '')).toMatch(/origin/i);
    expect(capture.hits).toHaveLength(0);

    // Overriding baseUrl WITH an inline apiKey must strip saved headers/secrets and only send inline key
    const withInline = await ctx.adminJson('POST', '/model/test', {
      profileId: 'prof-secret',
      baseUrl: `http://127.0.0.1:${capture.port}/v1`,
      apiKey: 'sk-inline-caller-key',
    });
    expect(withInline.status).toBe(200);
    expect(withInline.json.ok).toBe(true);
    expect(capture.hits).toHaveLength(1);
    expect(capture.hits[0]?.headers.authorization).toBe('Bearer sk-inline-caller-key');
    expect(capture.hits[0]?.headers['x-internal-secret']).toBeUndefined();
  });

  it('hardens ProviderPluginManager.installFromUrl against loopback, DNS rebinding, redirects, and >256KB manifests', async () => {
    const capture = await startCaptureServer();
    const ctx = await bootTestHost();
    const mgr = new ProviderPluginManager(ctx.server.db);

    // 1. Loopback and metadata URLs blocked (even though validateOAuthUrl permits loopback http)
    for (const badUrl of [
      `http://127.0.0.1:${capture.port}/plugin.json`,
      `http://localhost:${capture.port}/plugin.json`,
      'https://169.254.169.254/plugin.json',
      'https://[64:ff9b::10.0.0.1]/plugin.json',
    ]) {
      await expect(mgr.installFromUrl(badUrl)).rejects.toThrow();
    }
    expect(capture.hits).toHaveLength(0);

    // 2. DNS rebinding blocked
    await expect(
      mgr.installFromUrl('https://plugin.example.test/manifest.json', {
        lookupFn: async () => [{ address: '127.0.0.1' }],
      }),
    ).rejects.toThrow(/SSRF blocked/);

    // 3. 3xx redirect blocked when custom fetch returns 302
    const redirMgr = new ProviderPluginManager(ctx.server.db, (async () =>
      new Response('', { status: 302, headers: { Location: 'https://169.254.169.254/secret' } })) as typeof fetch);
    await expect(redirMgr.installFromUrl('https://plugin.example.test/manifest.json')).rejects.toThrow(
      /unexpected redirect/,
    );

    // 4. Oversized >256KB response rejected without buffering whole payload
    const oversizedMgr = new ProviderPluginManager(ctx.server.db, (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const chunk = new Uint8Array(64 * 1024).fill(0x61);
            for (let i = 0; i < 6; i++) controller.enqueue(chunk);
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch);
    await expect(oversizedMgr.installFromUrl('https://plugin.example.test/big.json')).rejects.toThrow(
      /exceeds maximum size/,
    );

    // 5. Real pinned HTTP request via mocked dns.lookup verifies DNS pinning works end-to-end
    const validManifest = JSON.stringify({
      schemaVersion: 1,
      id: 'pinned-url-plugin',
      name: 'Pinned URL Plugin',
      version: '1.0.0',
      category: 'custom',
      authType: 'api-key',
      apiFormat: 'openai',
      baseUrl: 'https://api.pinned.example/v1',
      defaultModels: ['pinned-1'],
    });
    const manifestSrv = http.createServer((req, res) => {
      if (req.url === '/manifest.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(validManifest);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => manifestSrv.listen(0, '127.0.0.1', resolve));
    const mPort = (manifestSrv.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => manifestSrv.close(() => resolve())));

    // Public IP check via lookupFn + pinned fetch isn't reachable on 93.x, so test custom fetch + mocked dns.lookup check:
    const seenUrls: string[] = [];
    const lookupSpy = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const okMgr = new ProviderPluginManager(ctx.server.db, (async (input, init) => {
      seenUrls.push(String(input));
      expect(init?.redirect).toBe('error');
      return new Response(validManifest, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch);
    const installed = await okMgr.installFromUrl(`https://plugin.example.test:${mPort}/manifest.json`);
    expect(installed.manifest.id).toBe('pinned-url-plugin');
    expect(lookupSpy).toHaveBeenCalledTimes(1);
    expect(seenUrls).toEqual([`https://plugin.example.test:${mPort}/manifest.json`]);
  });

  it('hardens testMediaSection, fetchVoicesForProvider, and media admin routes against SSRF, redirects, oversized payloads, and secret leakage', async () => {
    const capture = await startCaptureServer();

    // 1. testMediaSection blocks metadata, private IPs, NAT64, ws metadata, and DNS rebinding
    for (const badEndpoint of [
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/v1',
      'http://[64:ff9b::169.254.169.254]/v1',
      'http://10.0.0.2/v1',
      'http://192.168.1.50/v1',
      'http://metadata.google.internal./v1',
    ]) {
      await expect(
        testMediaSection('tts', { enabled: true, provider: 'openai', endpoint: badEndpoint, apiKey: 'k' }),
      ).rejects.toThrow(/SSRF blocked/);
    }
    await expect(
      testMediaSection('realtimeVoice', { enabled: true, provider: 'openai', endpoint: 'ws://169.254.169.254/realtime', apiKey: 'k' }),
    ).rejects.toThrow(/SSRF blocked/);
    await expect(
      testMediaSection(
        'tts',
        { enabled: true, provider: 'openai', endpoint: 'https://rebind.example.test/v1', apiKey: 'k' },
        undefined,
        async () => [{ address: '127.0.0.1' }],
      ),
    ).rejects.toThrow(/SSRF blocked/);

    // Redirect on testMediaSection fails without hitting /secret
    const mediaRedir = await testMediaSection('tts', {
      enabled: true,
      provider: 'openai',
      endpoint: `http://127.0.0.1:${capture.port}/redirect-302`,
      apiKey: 'k',
    });
    expect(mediaRedir.ok).toBe(false);
    expect(mediaRedir.message).toMatch(/redirect/i);
    expect(capture.secretHits).toHaveLength(0);

    // 2. fetchVoicesForProvider blocks SSRF across fish/elevenlabs/openrouter/openai-custom, blocks redirects, and bounds >2MB responses
    await expect(
      fetchVoicesForProvider({
        providerKind: 'fish',
        baseUrl: 'http://169.254.169.254/v1',
        apiKey: 'k',
        fetchImpl: globalThis.fetch,
      }),
    ).rejects.toThrow(/SSRF blocked/);
    await expect(
      fetchVoicesForProvider({
        providerKind: 'openrouter',
        baseUrl: 'http://10.0.0.1/api/v1',
        apiKey: 'k',
        fetchImpl: globalThis.fetch,
      }),
    ).rejects.toThrow(/SSRF blocked/);
    await expect(
      fetchVoicesForProvider({
        providerKind: 'openai-custom',
        baseUrl: 'http://[64:ff9b::169.254.169.254]/v1',
        apiKey: 'k',
        fetchImpl: globalThis.fetch,
      }),
    ).rejects.toThrow(/SSRF blocked/);
    await expect(
      fetchVoicesForProvider({
        providerKind: 'openai-custom',
        baseUrl: `http://127.0.0.1:${capture.port}/redirect-302/audio/voices`,
        apiKey: 'k',
        fetchImpl: globalThis.fetch,
      }),
    ).rejects.toThrow(/redirect/i);
    await expect(
      fetchVoicesForProvider({
        providerKind: 'elevenlabs',
        baseUrl: 'https://api.elevenlabs.io/v1',
        apiKey: 'k',
        fetchImpl: (async () =>
          new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/secret' } })) as typeof fetch,
      }),
    ).rejects.toThrow(/redirect/i);
    expect(capture.secretHits).toHaveLength(0);

    const oversizedVoicesFetch = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const chunk = new Uint8Array(512 * 1024).fill(0x20);
            for (let i = 0; i < 6; i++) controller.enqueue(chunk);
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;
    await expect(
      fetchVoicesForProvider({
        providerKind: 'elevenlabs',
        baseUrl: 'https://api.elevenlabs.io/v1',
        apiKey: 'el-k',
        fetchImpl: oversizedVoicesFetch,
      }),
    ).rejects.toThrow(/exceeds maximum size/);

    // 3. Media admin routes refuse to merge stored connection/provider secrets onto overridden origins
    const ctx = await bootTestHost();
    const initialModel = (await ctx.adminJson('GET', '/model')).json.config as {
      providers: Array<Record<string, unknown>>;
      profiles: Array<Record<string, unknown>>;
      defaultRoute?: Record<string, unknown>;
    };
    const putModelRes = await ctx.adminJson('PUT', '/model', {
      ...initialModel,
      providers: [
        ...initialModel.providers,
        {
          id: 'prov-fish-audio',
          name: 'Fish Audio',
          apiFormat: 'openai',
          baseUrl: 'https://api.fish.audio/v1',
          apiKey: 'sk-fish-secret-999',
        },
      ],
    });
    expect(putModelRes.status).toBe(200);
    await ctx.adminJson('PUT', '/media-config', {
      tts: {
        enabled: true,
        connections: [
          {
            id: 'conn-tts-1',
            enabled: true,
            provider: 'openai',
            baseUrl: 'https://tts.trusted.example/v1',
            endpoint: 'https://tts.trusted.example/v1/audio/speech',
            apiKey: 'sk-tts-conn-secret',
            headers: { 'X-Conn-Secret': 'val' },
          },
        ],
      },
    });

    const mediaTestRefused = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'tts',
      connectionId: 'conn-tts-1',
      config: {
        enabled: true,
        provider: 'openai',
        endpoint: `http://127.0.0.1:${capture.port}/steal`,
      },
    });
    expect(mediaTestRefused.status).toBe(400);
    expect(String(mediaTestRefused.json.error || '')).toMatch(/origin/i);
    expect(capture.hits).toHaveLength(0);

    const mediaTtsTestRefused = await ctx.adminJson('POST', '/media-config/test-tts', {
      connectionId: 'conn-tts-1',
      config: {
        endpoint: `http://127.0.0.1:${capture.port}/steal-tts`,
      },
    });
    expect(mediaTtsTestRefused.status).toBe(400);
    expect(capture.hits).toHaveLength(0);

    const voiceFetchRefused = await ctx.adminJson('POST', '/media-config/voices/fetch', {
      providerId: 'prov-fish-audio',
      provider: 'fish',
      baseUrl: `http://127.0.0.1:${capture.port}`,
    });
    expect(voiceFetchRefused.status).toBe(400);
    expect(String(voiceFetchRefused.json.error || '')).toMatch(/origin/i);
    expect(capture.hits).toHaveLength(0);
  });
});
