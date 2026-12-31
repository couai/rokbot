import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];
const origFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function bootTestHost(fetchImpl?: typeof fetch) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w24c-models-'));
  const server: HostServer = createHostServer({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: true,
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

  return { server, adminJson };
}

function mockHttpsRequestPinnedCapture(
  handler: (url: URL, opts: https.RequestOptions, body: string) => {
    status: number;
    headers?: Record<string, string>;
    body: string | Buffer;
  },
) {
  const captured: Array<{
    url: string;
    method?: string;
    pinnedAddresses: Array<{ address: string; family?: number }>;
  }> = [];

  vi.spyOn(https, 'request').mockImplementation((urlInput, opts, cb) => {
    const urlObj = urlInput instanceof URL ? urlInput : new URL(String(urlInput));
    const reqOpts = (opts ?? {}) as https.RequestOptions;
    const pinnedAddresses: Array<{ address: string; family?: number }> = [];
    if (typeof reqOpts.lookup === 'function') {
      reqOpts.lookup(urlObj.hostname, { all: true } as never, (_err, addrs) => {
        if (Array.isArray(addrs)) {
          for (const a of addrs) pinnedAddresses.push({ address: a.address, family: a.family });
        }
      });
    }
    captured.push({ url: urlObj.toString(), method: reqOpts.method, pinnedAddresses });

    const chunks: Buffer[] = [];
    const req = new EventEmitter() as http.ClientRequest & {
      write: (chunk: unknown) => boolean;
      end: (chunk?: unknown) => void;
    };
    req.write = (chunk: unknown) => {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    req.end = (chunk?: unknown) => {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const reply = handler(urlObj, reqOpts, Buffer.concat(chunks).toString('utf8'));
      const buf = Buffer.isBuffer(reply.body) ? reply.body : Buffer.from(reply.body);
      const readable = Readable.from(buf.byteLength > 0 ? [buf] : []);
      const res = Object.assign(readable, {
        statusCode: reply.status,
        headers: reply.headers ?? { 'content-type': 'application/json' },
      });
      (cb as (r: http.IncomingMessage) => void)(res as unknown as http.IncomingMessage);
    };
    return req;
  });

  return captured;
}

describe('Wave 24C: Admin Models SSRF DNS-pinning, redirect fail-closed, & response size bounds', () => {
  it('pins DNS via createPinnedFetch across detect-protocol, test-models, fetch-icon, and credits, preventing TOCTOU rebinding', async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const lookupCalls: string[] = [];
    vi.spyOn(dns, 'lookup').mockImplementation((async (hostname: string) => {
      lookupCalls.push(hostname);
      if (hostname === 'cdn-safe.example.test') {
        return [{ address: '93.184.216.35', family: 4 }];
      }
      if (hostname === 'decision.example.test') {
        return [{ address: '93.184.216.36', family: 4 }];
      }
      if (hostname === 'rebind-cdn.example.test') {
        return [{ address: '169.254.169.254', family: 4 }];
      }
      // First call returns public IP; if any unpinned call re-resolved it would get 127.0.0.1
      if (lookupCalls.filter((h) => h === hostname).length === 1) {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      return [{ address: '127.0.0.1', family: 4 }];
    }) as typeof dns.lookup);

    const captured = mockHttpsRequestPinnedCapture((urlObj) => {
      if (urlObj.pathname.endsWith('/models')) {
        return { status: 200, body: JSON.stringify({ data: [{ id: 'gpt-5.4' }] }) };
      }
      if (urlObj.pathname.endsWith('/chat/completions')) {
        return { status: 200, body: JSON.stringify({ id: 'chat_1', choices: [{ message: { content: 'ok' } }] }) };
      }
      if (urlObj.pathname.endsWith('/rerank')) {
        return { status: 200, body: JSON.stringify({ results: [{ index: 0, relevance_score: 0.99 }] }) };
      }
      if (urlObj.pathname === '/credits' || urlObj.pathname === '/v1/credits') {
        return { status: 200, body: JSON.stringify({ data: { total_credits: 25, total_usage: 5 } }) };
      }
      if (urlObj.hostname === 'icon-html.example.test' && urlObj.pathname === '/') {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><head><link rel="icon" href="https://cdn-safe.example.test/brand.png"></head></html>',
        };
      }
      if (urlObj.hostname === 'cdn-safe.example.test' && urlObj.pathname === '/brand.png') {
        return { status: 200, headers: { 'content-type': 'image/png' }, body: fakePng };
      }
      return { status: 404, body: 'not found' };
    });

    const ctx = await bootTestHost();

    // 1. detect-protocol pins DNS once and uses createPinnedFetch for /models + protocol probes
    lookupCalls.length = 0;
    captured.length = 0;
    const detRes = await ctx.adminJson('POST', '/model/providers/detect-protocol', {
      baseUrl: 'https://det-pin.example.test/v1',
      apiKey: 'sk-pin',
    });
    expect(detRes.status).toBe(200);
    expect(detRes.json.ok).toBe(true);
    expect(detRes.json.discoveredModels).toEqual(['gpt-5.4']);
    expect(lookupCalls).toEqual(['det-pin.example.test']);
    expect(captured.length).toBeGreaterThanOrEqual(2);
    expect(captured.every((c) => c.pinnedAddresses[0]?.address === '93.184.216.34')).toBe(true);

    // 2. test-models pins baseUrl and extraEndpoints.decision separately
    lookupCalls.length = 0;
    captured.length = 0;
    const tmChatRes = await ctx.adminJson('POST', '/model/providers/test-models', {
      baseUrl: 'https://tm-pin.example.test/v1',
      apiFormat: 'openai',
      apiKey: 'sk-pin',
      models: ['gpt-5.4'],
    });
    expect(tmChatRes.status).toBe(200);
    expect((tmChatRes.json.results as Array<{ ok: boolean }>).every((r) => r.ok)).toBe(true);
    expect(lookupCalls).toEqual(['tm-pin.example.test']);
    const chatCall = captured.find((c) => c.url.includes('tm-pin.example.test'));
    expect(chatCall?.pinnedAddresses[0]?.address).toBe('93.184.216.34');

    lookupCalls.length = 0;
    captured.length = 0;
    const tmDecRes = await ctx.adminJson('POST', '/model/providers/test-models', {
      baseUrl: 'https://tm-pin.example.test/v1',
      apiFormat: 'openai',
      apiKey: 'sk-pin',
      models: ['cohere/rerank-v3.5'],
      extraEndpoints: { decision: 'https://decision.example.test/v1/rerank' },
    });
    expect(tmDecRes.status).toBe(200);
    expect((tmDecRes.json.results as Array<{ ok: boolean }>).every((r) => r.ok)).toBe(true);
    expect(lookupCalls).toEqual(['tm-pin.example.test', 'decision.example.test']);
    const decCall = captured.find((c) => c.url.includes('decision.example.test'));
    expect(decCall?.pinnedAddresses[0]?.address).toBe('93.184.216.36');

    // 3. fetch-icon pins base origin and cross-origin <link rel="icon"> separately
    lookupCalls.length = 0;
    captured.length = 0;
    const iconRes = await ctx.adminJson('POST', '/model/providers/fetch-icon', {
      baseUrl: 'https://icon-html.example.test/v1',
    });
    expect(iconRes.status).toBe(200);
    expect(iconRes.json.ok).toBe(true);
    expect(String(iconRes.json.dataUrl)).toMatch(/^data:image\/png;base64,/);
    expect(lookupCalls).toEqual(['icon-html.example.test', 'cdn-safe.example.test']);
    const cdnCall = captured.find((c) => c.url === 'https://cdn-safe.example.test/brand.png');
    expect(cdnCall?.pinnedAddresses[0]?.address).toBe('93.184.216.35');

    // 4. credits pins DNS via createPinnedFetch
    const currentCfg = (await ctx.adminJson('GET', '/model')).json.config as {
      providers: Array<Record<string, unknown>>;
    };
    currentCfg.providers.push({
      id: 'prov-pin-cred',
      name: 'Pinned Credits',
      apiFormat: 'openai',
      baseUrl: 'https://cred-pin.example.test/v1',
      apiKey: 'sk-pin-cred',
      fetchModelsList: false,
      streamEnabled: true,
      errorHandling: 'host',
    });
    expect((await ctx.adminJson('PUT', '/model', currentCfg)).status).toBe(200);

    lookupCalls.length = 0;
    captured.length = 0;
    const credRes = await ctx.adminJson('POST', '/model/providers/prov-pin-cred/credits', {});
    expect(credRes.status).toBe(200);
    expect(credRes.json.ok).toBe(true);
    expect(credRes.json.remainingCredits).toBe(20);
    expect(lookupCalls).toEqual(['cred-pin.example.test']);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.pinnedAddresses[0]?.address).toBe('93.184.216.34');
  });

  it('rejects DNS rebinding to private/metadata IPs and blocks 3xx redirects without hitting redirect targets', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation((async (hostname: string) => {
      if (hostname.startsWith('rebind-')) {
        return [{ address: '169.254.169.254', family: 4 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    }) as typeof dns.lookup);

    const captured = mockHttpsRequestPinnedCapture((urlObj) => {
      if (urlObj.hostname === 'redir.example.test') {
        return {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
          body: '',
        };
      }
      if (urlObj.hostname === 'icon-evil-cdn.example.test' && urlObj.pathname === '/') {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><head><link rel="icon" href="https://rebind-cdn.example.test/evil.png"></head></html>',
        };
      }
      return { status: 404, body: '' };
    });

    const ctx = await bootTestHost();

    // 1. DNS rebinding rejected with 403 (and 200 ok:false for fetch-icon) before any socket request
    const detRebind = await ctx.adminJson('POST', '/model/providers/detect-protocol', {
      baseUrl: 'https://rebind-det.example.test/v1',
    });
    expect(detRebind.status).toBe(403);

    const tmRebind = await ctx.adminJson('POST', '/model/providers/test-models', {
      baseUrl: 'https://rebind-tm.example.test/v1',
      models: ['gpt-4o'],
    });
    expect(tmRebind.status).toBe(403);

    const iconRebind = await ctx.adminJson('POST', '/model/providers/fetch-icon', {
      baseUrl: 'https://rebind-icon.example.test/v1',
    });
    expect(iconRebind.status).toBe(200);
    expect(iconRebind.json.ok).toBe(false);

    const cfg = (await ctx.adminJson('GET', '/model')).json.config as {
      providers: Array<Record<string, unknown>>;
    };
    cfg.providers.push(
      {
        id: 'prov-rebind-cred',
        name: 'Rebind Credits',
        apiFormat: 'openai',
        baseUrl: 'https://rebind-cred.example.test/v1',
        apiKey: 'sk-1',
        fetchModelsList: false,
        streamEnabled: true,
        errorHandling: 'host',
      },
      {
        id: 'prov-redir-cred',
        name: 'Redirect Credits',
        apiFormat: 'openai',
        baseUrl: 'https://redir.example.test/v1',
        apiKey: 'sk-1',
        fetchModelsList: false,
        streamEnabled: true,
        errorHandling: 'host',
      },
    );
    expect((await ctx.adminJson('PUT', '/model', cfg)).status).toBe(200);

    const credRebind = await ctx.adminJson('POST', '/model/providers/prov-rebind-cred/credits', {});
    expect(credRebind.status).toBe(403);
    expect(captured).toHaveLength(0);

    // 2. Cross-origin <link rel="icon"> pointing to DNS-rebinding CDN never issues request to rebind-cdn
    const evilCdnIcon = await ctx.adminJson('POST', '/model/providers/fetch-icon', {
      baseUrl: 'https://icon-evil-cdn.example.test/v1',
    });
    expect(evilCdnIcon.status).toBe(200);
    expect(evilCdnIcon.json.ok).toBe(false);
    expect(captured.some((c) => c.url.includes('rebind-cdn.example.test'))).toBe(false);

    // 3. 302 redirect via createPinnedFetch fails closed across detect-protocol, test-models, fetch-icon, credits
    captured.length = 0;
    const detRedir = await ctx.adminJson('POST', '/model/providers/detect-protocol', {
      baseUrl: 'https://redir.example.test/v1',
    });
    expect(detRedir.status).toBe(200);
    expect(detRedir.json.ok).toBe(false);
    expect(
      (detRedir.json.results as Array<{ ok: boolean; error?: string }>).every(
        (r) => !r.ok && /redirect/i.test(r.error ?? ''),
      ),
    ).toBe(true);

    const tmRedir = await ctx.adminJson('POST', '/model/providers/test-models', {
      baseUrl: 'https://redir.example.test/v1',
      models: ['gpt-4o'],
    });
    expect(tmRedir.status).toBe(200);
    expect(
      (tmRedir.json.results as Array<{ ok: boolean; error?: string }>).every(
        (r) => !r.ok && /redirect/i.test(r.error ?? ''),
      ),
    ).toBe(true);

    const iconRedir = await ctx.adminJson('POST', '/model/providers/fetch-icon', {
      baseUrl: 'https://redir.example.test/v1',
    });
    expect(iconRedir.status).toBe(200);
    expect(iconRedir.json.ok).toBe(false);

    const credRedir = await ctx.adminJson('POST', '/model/providers/prov-redir-cred/credits', {});
    expect(credRedir.status).toBe(200);
    expect(credRedir.json.ok).toBe(false);
    expect(String(credRedir.json.error ?? '')).toMatch(/redirect/i);
    expect(captured.every((c) => c.url.includes('redir.example.test'))).toBe(true);
  });

  it('enforces bounded response reads on chunked bodies without Content-Length', async () => {
    const chunkedStream = (chunkBytes: number, chunkCount: number, fill = 0x61, onCancel?: () => void) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          let emitted = 0;
          const pushNext = () => {
            if (emitted >= chunkCount) {
              controller.close();
              return;
            }
            emitted += 1;
            controller.enqueue(new Uint8Array(chunkBytes).fill(fill));
          };
          for (let i = 0; i < Math.min(chunkCount, 4); i++) pushNext();
          // Remaining chunks pulled lazily so cancellation stops early
          this._push = pushNext;
          this._emitted = () => emitted;
        },
        pull(controller) {
          const self = this as unknown as { _push: () => void; _emitted: () => number };
          if (self._emitted() < chunkCount) {
            self._push();
          } else {
            controller.close();
          }
        },
        cancel() {
          onCancel?.();
        },
      } as UnderlyingDefaultSource<Uint8Array>);

    let iconChunksCancelled = false;
    let modelsCancelled = false;
    let creditsCancelled = false;
    let htmlChunksCancelled = false;

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      // 1. > 2 MiB chunked /models JSON without Content-Length
      if (url === 'https://huge-models.example.test/v1/models') {
        return new Response(
          chunkedStream(512 * 1024, 6, 0x20, () => {
            modelsCancelled = true;
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      // 2. > 64 KiB chunked error body without Content-Length
      if (url.startsWith('https://huge-models.example.test/v1/') || url === 'https://huge-models.example.test/v1/chat/completions') {
        return new Response(chunkedStream(32 * 1024, 8, 0x45), { status: 400 });
      }
      // 3. > 48 KiB chunked icon without Content-Length
      if (url.startsWith('https://huge-icon.example.test/') && url !== 'https://huge-icon.example.test') {
        return new Response(
          chunkedStream(24 * 1024, 6, 0x89, () => {
            iconChunksCancelled = true;
          }),
          { status: 200, headers: { 'Content-Type': 'image/png' } },
        );
      }
      // 4. > 64 KiB chunked HTML fallback without Content-Length
      if (url === 'https://huge-icon.example.test') {
        return new Response(
          chunkedStream(32 * 1024, 6, 0x20, () => {
            htmlChunksCancelled = true;
          }),
          { status: 200, headers: { 'Content-Type': 'text/html' } },
        );
      }
      // 5. > 2 MiB chunked /credits JSON without Content-Length
      if (url === 'https://huge-credits.example.test/v1/credits') {
        return new Response(
          chunkedStream(512 * 1024, 6, 0x20, () => {
            creditsCancelled = true;
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const ctx = await bootTestHost(mockFetch);

    // detect-protocol: oversized /models is aborted cleanly (non-fatal) and huge error bodies are bounded
    const detRes = await ctx.adminJson('POST', '/model/providers/detect-protocol', {
      baseUrl: 'https://huge-models.example.test/v1',
      apiKey: 'sk-1',
    });
    expect(detRes.status).toBe(200);
    expect(detRes.json.discoveredModels).toEqual([]);
    expect(modelsCancelled).toBe(true);
    const detResults = detRes.json.results as Array<{ ok: boolean; error?: string }>;
    expect(detResults.every((r) => !r.ok && (r.error?.length ?? 0) <= 140)).toBe(true);

    // test-models: huge error body is bounded
    const tmRes = await ctx.adminJson('POST', '/model/providers/test-models', {
      baseUrl: 'https://huge-models.example.test/v1',
      apiFormat: 'openai',
      apiKey: 'sk-1',
      models: ['gpt-4o'],
    });
    expect(tmRes.status).toBe(200);
    const tmResults = tmRes.json.results as Array<{ ok: boolean; error?: string }>;
    expect(tmResults[0]?.ok).toBe(false);
    expect((tmResults[0]?.error ?? '').length).toBeLessThanOrEqual(140);

    // fetch-icon: > 48 KiB chunked icon and > 64 KiB chunked HTML fallback are both cancelled early
    const iconRes = await ctx.adminJson('POST', '/model/providers/fetch-icon', {
      baseUrl: 'https://huge-icon.example.test/v1',
    });
    expect(iconRes.status).toBe(200);
    expect(iconRes.json.ok).toBe(false);
    expect(iconChunksCancelled).toBe(true);
    expect(htmlChunksCancelled).toBe(true);

    // credits: > 2 MiB chunked JSON is rejected with exceeds maximum size
    const cfg = (await ctx.adminJson('GET', '/model')).json.config as {
      providers: Array<Record<string, unknown>>;
    };
    cfg.providers.push({
      id: 'prov-huge-cred',
      name: 'Huge Credits',
      apiFormat: 'openai',
      baseUrl: 'https://huge-credits.example.test/v1',
      apiKey: 'sk-1',
      fetchModelsList: false,
      streamEnabled: true,
      errorHandling: 'host',
    });
    expect((await ctx.adminJson('PUT', '/model', cfg)).status).toBe(200);

    const credRes = await ctx.adminJson('POST', '/model/providers/prov-huge-cred/credits', {});
    expect(credRes.status).toBe(200);
    expect(credRes.json.ok).toBe(false);
    expect(String(credRes.json.error ?? '')).toMatch(/exceeds maximum size/i);
    expect(creditsCancelled).toBe(true);
  });
});
