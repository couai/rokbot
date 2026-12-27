import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostServer } from '../src/server/app.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { runWebSearch, type FetchLike } from '../src/server/external-services.js';

const cleanups: Array<{ server: HostServer; dir: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    await item.server.stop().catch(() => undefined);
    fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function setupServer(fetchImpl?: FetchLike) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r95-ws-'));
  const server = new HostServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: true,
    fetchImpl,
  });
  await server.start();
  cleanups.push({ server, dir });
  server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'r95-test-password-123',
  });
  const loginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'r95-test-password-123' }),
  });
  expect(loginRes.status).toBe(200);
  const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  return { server, dir, cookie };
}

describe('r95 web search sync & Exa/custom HTTP JSON adapters (#315)', () => {
  it('exposes exa and http-json options in Admin UI and preserves unknown provider values', () => {
    expect(ADMIN_HTML).toContain('"id":"exa"');
    expect(ADMIN_HTML).toContain('"label":"Exa"');
    expect(ADMIN_HTML).toContain('"id":"http-json"');
    expect(ADMIN_HTML).toContain('"label":"Custom (HTTP JSON)"');
    expect(ADMIN_HTML).toContain("var curWsProv = String(ws.provider || 'duckduckgo').trim();");
    expect(ADMIN_HTML).toContain('var opts = getUiWebSearchProtocols(curWsProv);');
    expect(ADMIN_HTML).toContain('out.push([cur, cur]);');
  });

  it('syncs tavily, exa, and custom http-json into web-services.json while preserving existing custom providers', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
    const mockFetch: FetchLike = async (url, init) => {
      const headersObj: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headersObj[k.toLowerCase()] = String(v);
        }
      }
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      calls.push({ url: String(url), method: init?.method ?? 'GET', headers: headersObj, body: bodyStr });
      if (String(url).includes('api.exa.ai/search')) {
        return new Response(
          JSON.stringify({
            results: [{ title: 'Exa Result', url: 'https://exa.ai/doc', text: 'Exa snippet text' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (String(url).includes('api.tavily.com/search')) {
        return new Response(
          JSON.stringify({
            answer: 'Tavily answer',
            results: [{ title: 'Tavily Result', url: 'https://tavily.com/doc', content: 'Tavily snippet' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          results: [{ title: 'Custom Result', url: 'https://custom.example/page', snippet: 'Custom snippet' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const { server, dir, cookie } = await setupServer(mockFetch);

    // Pre-seed a user-defined custom provider that must survive Admin saves.
    fs.writeFileSync(
      path.join(dir, 'web-services.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'my-keep-provider',
            name: 'User Custom Shim',
            adapter: 'http-json',
            baseUrl: 'https://shim.example.local',
            enabled: true,
          },
        ],
        defaults: { search: 'my-keep-provider' },
        models: [],
      }),
    );

    const putCfg = async (webSearch: Record<string, unknown>) => {
      const r = await fetch(`${server.url}/admin/api/media-config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' },
        body: JSON.stringify({ webSearch }),
      });
      expect(r.status).toBe(200);
    };

    // 1. Exa
    await putCfg({ enabled: true, provider: 'exa', apiKey: 'exa-test-key', baseUrl: '', maxResults: 3 });
    let wsJson = JSON.parse(fs.readFileSync(path.join(dir, 'web-services.json'), 'utf8')) as {
      providers: Array<{ id: string; adapter: string }>;
      defaults: { search?: string };
    };
    expect(wsJson.providers.some((p) => p.id === 'my-keep-provider')).toBe(true);
    expect(wsJson.defaults.search).toBe('admin-web-exa');
    const exaRes = await runWebSearch(dir, 'rokbot test', 3, mockFetch);
    expect(exaRes.ok).toBe(true);
    expect(exaRes.results[0]).toEqual({ title: 'Exa Result', url: 'https://exa.ai/doc', snippet: 'Exa snippet text' });
    const exaCall = calls.at(-1)!;
    expect(exaCall.url).toBe('https://api.exa.ai/search');
    expect(exaCall.headers['x-api-key']).toBe('exa-test-key');

    // Test endpoint for Exa
    const exaTestRes = await fetch(`${server.url}/admin/api/media-config/test-web-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ query: 'rokbot exa live' }),
    });
    expect(exaTestRes.status).toBe(200);
    const exaTestJson = (await exaTestRes.json()) as { ok: boolean; provider: string; results: unknown[] };
    expect(exaTestJson.ok).toBe(true);
    expect(exaTestJson.provider).toBe('exa');
    expect(exaTestJson.results).toHaveLength(1);

    // 2. Tavily
    await putCfg({ enabled: true, provider: 'tavily', apiKey: 'tvly-test-key', baseUrl: '', maxResults: 4 });
    wsJson = JSON.parse(fs.readFileSync(path.join(dir, 'web-services.json'), 'utf8')) as {
      providers: Array<{ id: string; adapter: string }>;
      defaults: { search?: string };
    };
    expect(wsJson.providers.some((p) => p.id === 'my-keep-provider')).toBe(true);
    expect(wsJson.defaults.search).toBe('admin-web-tavily');
    const tavilyRes = await runWebSearch(dir, 'rokbot tavily', 4, mockFetch);
    expect(tavilyRes.ok).toBe(true);
    expect(tavilyRes.answer).toBe('Tavily answer');
    expect(calls.at(-1)!.url).toBe('https://api.tavily.com/search');

    // 3. Custom HTTP JSON
    await putCfg({
      enabled: true,
      provider: 'http-json',
      apiKey: 'custom-key',
      baseUrl: 'https://search-proxy.example.com/search',
      maxResults: 2,
    });
    wsJson = JSON.parse(fs.readFileSync(path.join(dir, 'web-services.json'), 'utf8')) as {
      providers: Array<{ id: string; adapter: string; baseUrl?: string }>;
      defaults: { search?: string };
    };
    expect(wsJson.providers.some((p) => p.id === 'my-keep-provider')).toBe(true);
    expect(wsJson.defaults.search).toBe('admin-web-http-json');
    const customRes = await runWebSearch(dir, 'rokbot custom', 2, mockFetch);
    expect(customRes.ok).toBe(true);
    expect(customRes.results[0]?.title).toBe('Custom Result');
    expect(calls.at(-1)!.url).toBe('https://search-proxy.example.com/search');
  });
});
