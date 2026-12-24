import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('r90: modal backdrop drag-close fix, Magpie custom provider & advanced config', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(fetchImpl?: typeof fetch) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r90-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: false,
      ...(fetchImpl ? { fetchImpl } : {}),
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

    return { server, adminJson };
  }

  it('protects all modals from drag-select-to-backdrop accidental close and compiles inline JS', () => {
    expect(ADMIN_HTML).toContain('function bindModalBackdropClose');
    expect(ADMIN_HTML).toContain('backdrop.onmousedown');
    expect(ADMIN_HTML).not.toContain('if (backdrop) backdrop.onclick = function (e) { if (e.target && e.target.id === \'modalBackdrop\')');
    expect(ADMIN_HTML).toContain('pmDetectProtocolBtn');
    expect(ADMIN_HTML).toContain('pmTestSelectedModelsBtn');
    expect(ADMIN_HTML).toContain('pmFetchIconBtn');
    expect(ADMIN_HTML).toContain('pmAdvToggle');
    expect(ADMIN_HTML).toContain('pmMoreEpToggle');
    expect(ADMIN_HTML).toContain('pdmSaveAdvBtn');
    expect(ADMIN_HTML).toContain('pdmAdvHeaders');
    expect(ADMIN_HTML).toContain('pdmMaxOutInput');

    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(ADMIN_HTML);
    expect(scriptMatch).toBeTruthy();
    expect(() => new vm.Script(scriptMatch![1]!)).not.toThrow();
  });

  it('round-trips Magpie advanced provider fields and forwards custom headers + maxOutputTokens on stream', async () => {
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (_input, init) => {
      seenHeaders = Object.fromEntries(new Headers(init?.headers).entries());
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const sse = [
        'data: {"choices":[{"delta":{"content":"ok"}}]}',
        '',
        'data: {"choices":[{"finish_reason":"stop"}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n');
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };

    const ctx = await setupHost(mockFetch);
    const put = await ctx.adminJson('PUT', '/model', {
      version: 1,
      providers: [
        {
          id: 'prov-relay',
          name: 'My Relay',
          apiFormat: 'openai',
          baseUrl: 'https://relay.example.com/v1',
          apiKey: 'rk-secret',
          enabled: true,
          iconKey: 'openai',
          iconDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          headers: { 'X-Tenant-Tag': 'magpie-test' },
          extraEndpoints: { anthropic: 'https://relay.example.com/anthropic', stt: 'https://relay.example.com/v1/asr' },
          defaultContextWindowTokens: 256000,
          defaultMaxOutputTokens: 16384,
          modelMaxOutputTokens: { 'gpt-5.4': 65536 },
          fallbackProfileId: 'prof-fb',
          onlyViaRouting: true,
          timeoutMs: 45000,
        },
        {
          id: 'prov-fb',
          name: 'Fallback Relay',
          apiFormat: 'openai',
          baseUrl: 'https://fb.example.com/v1',
          apiKey: 'fb-secret',
        },
      ],
      profiles: [
        { id: 'prof-main', name: 'Main GPT-5.4', providerId: 'prov-relay', model: 'gpt-5.4' },
        { id: 'prof-fb', name: 'Fallback', providerId: 'prov-fb', model: 'gpt-4o-mini' },
      ],
      defaultRoute: { profileId: 'prof-main', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    });
    expect(put.status).toBe(200);

    const got = await ctx.adminJson('GET', '/model');
    const prov = ((got.json.config as { providers: Array<Record<string, unknown>> }).providers).find((p) => p.id === 'prov-relay');
    expect(prov).toBeDefined();
    expect(prov?.headers).toEqual({ 'X-Tenant-Tag': 'magpie-test' });
    expect(prov?.extraEndpoints).toEqual({
      anthropic: 'https://relay.example.com/anthropic',
      stt: 'https://relay.example.com/v1/asr',
    });
    expect(prov?.iconKey).toBe('openai');
    expect(prov?.defaultContextWindowTokens).toBe(256000);
    expect(prov?.defaultMaxOutputTokens).toBe(16384);
    expect(prov?.modelMaxOutputTokens).toEqual({ 'gpt-5.4': 65536 });
    expect(prov?.fallbackProfileId).toBe('prof-fb');
    expect(prov?.onlyViaRouting).toBe(true);
    expect(prov?.timeoutMs).toBe(45000);

    const chunks: string[] = [];
    for await (const { event } of ctx.server.router.streamWithFallback('agent-1', {
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      if (event.type === 'text') chunks.push(event.delta);
    }
    expect(chunks.join('')).toBe('ok');
    expect(seenHeaders['x-tenant-tag']).toBe('magpie-test');
    expect(seenBody.max_tokens ?? seenBody.max_completion_tokens).toBe(65536);
  });

  it('supports detect-protocol, test-models, and SSRF-safe fetch-icon', async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }, { id: 'claude-sonnet-4-5' }] }), { status: 200 });
      }
      if (url.endsWith('/responses')) {
        return new Response(JSON.stringify({ id: 'resp_1', output: [] }), { status: 200 });
      }
      if (url.endsWith('/chat/completions') || url.endsWith('/v1/messages')) {
        return new Response('unsupported', { status: 404 });
      }
      if (url.endsWith('/favicon.svg')) {
        return new Response('not found', { status: 404 });
      }
      if (url.endsWith('/apple-touch-icon.png')) {
        return new Response(fakePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('not found', { status: 404 });
    };

    const ctx = await setupHost(mockFetch);

    const det = await ctx.adminJson('POST', '/model/providers/detect-protocol', {
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'rk-123',
    });
    expect(det.status).toBe(200);
    expect(det.json.ok).toBe(true);
    expect(det.json.detectedFormat).toBe('openai-responses');
    expect(det.json.discoveredModels).toEqual(['gpt-5.4', 'claude-sonnet-4-5']);

    const tm = await ctx.adminJson('POST', '/model/providers/test-models', {
      baseUrl: 'https://relay.example.com/v1',
      apiFormat: 'openai-responses',
      apiKey: 'rk-123',
      models: ['gpt-5.4'],
    });
    expect(tm.status).toBe(200);
    expect((tm.json.results as Array<{ ok: boolean; model: string }>)[0]?.ok).toBe(true);

    const icon = await ctx.adminJson('POST', '/model/providers/fetch-icon', {
      baseUrl: 'https://relay.example.com/v1',
    });
    expect(icon.status).toBe(200);
    expect(icon.json.ok).toBe(true);
    expect(String(icon.json.dataUrl)).toMatch(/^data:image\/png;base64,/);

    const ssrf = await ctx.adminJson('POST', '/model/providers/fetch-icon', {
      baseUrl: 'http://127.0.0.1:8080/v1',
    });
    expect(ssrf.status).toBe(200);
    expect(ssrf.json.ok).toBe(false);
  });
});
