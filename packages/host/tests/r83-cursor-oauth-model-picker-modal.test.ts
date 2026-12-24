import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { ADMIN_UI_CORE_JS } from '../src/server/admin-ui-core.js';
import { ADMIN_UI_PAGES_CAPABILITIES_JS } from '../src/server/admin-ui-pages-capabilities.js';
import { ADMIN_UI_PAGES_PRIMARY_JS } from '../src/server/admin-ui-pages-primary.js';
import { ADMIN_UI_PROVIDER_ICONS_JS } from '../src/server/provider-icons.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r83-cursor-'));
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const hdr = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${hdr}.${body}.sig`;
}

describe('r83: Cursor OAuth, Magpie Model Picker, Compact Providers Modal & Merged Free/Local', () => {
  const dirs: string[] = [];
  const servers: HostServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function bootServer(fetchImpl?: FetchLike) {
    const dataDir = makeTempDir();
    dirs.push(dataDir);
    const srv = createHostServer({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      forceDemoLlm: false,
      fetchImpl,
    });
    servers.push(srv);
    await srv.start(false);
    const url = srv.url;

    const setupRes = await fetch(`${url}/admin/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password-1234', displayName: 'Admin' }),
    });
    expect(setupRes.ok).toBe(true);
    const cookieHeader = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    return {
      srv,
      url,
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookieHeader },
    };
  }

  it('1. completes Cursor loginDeepControl poll flow, syncs live models & fetches quota', async () => {
    const futureExp = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
    const cursorJwt = makeFakeJwt({ sub: 'user_cursor_1', exp: futureExp });
    let pollCalls = 0;

    const mockFetch: FetchLike = async (input) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes('api2.cursor.sh/auth/poll')) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
        }
        return new Response(JSON.stringify({ accessToken: cursorJwt, refreshToken: 'cur_ref_1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('DashboardService/GetMe')) {
        return new Response(JSON.stringify({ email: 'dev@cursor-test.local' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('DashboardService/GetPlanInfo')) {
        return new Response(JSON.stringify({ planInfo: { planName: 'Pro+' }, isMerged: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('AiService/AvailableModels')) {
        return new Response(
          JSON.stringify({
            models: [
              { modelId: 'claude-4.5-sonnet', clientDisplayName: 'Claude 4.5 Sonnet', maxContextWindow: 200_000 },
              { modelId: 'gpt-5', clientDisplayName: 'GPT-5', maxContextWindow: 400_000 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u.includes('AgentService/GetUsableModels')) {
        return new Response(JSON.stringify({ models: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('DashboardService/GetCurrentPeriodUsage')) {
        const now = Date.now();
        return new Response(
          JSON.stringify({
            billingCycleStart: now - 5 * 86_400_000,
            billingCycleEnd: now + 25 * 86_400_000,
            planUsage: { totalPercentUsed: 24, autoPercentUsed: 10, apiPercentUsed: 35 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const { url, headers } = await bootServer(mockFetch);

    // Start Cursor OAuth
    const startRes = await fetch(`${url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ oauthProviderId: 'cursor' }),
    });
    expect(startRes.ok).toBe(true);
    const started = (await startRes.json()) as {
      ok: boolean;
      sessionId: string;
      flow: string;
      authorizeUrl: string;
    };
    expect(started.ok).toBe(true);
    expect(started.flow).toBe('cursor-poll');
    expect(started.authorizeUrl).toContain('https://cursor.com/loginDeepControl?');
    expect(started.authorizeUrl).toContain('challenge=');
    expect(started.authorizeUrl).toContain('uuid=');
    expect(started.authorizeUrl).toContain('mode=login');
    expect(started.authorizeUrl).toContain('redirectTarget=cli');

    // First poll: 404 -> pending
    const poll1 = (await (await fetch(`${url}/admin/api/model/oauth/sessions/${started.sessionId}`, { headers })).json()) as {
      status: string;
    };
    expect(poll1.status).toBe('pending');

    // Second poll: 200 -> completed
    const poll2 = (await (await fetch(`${url}/admin/api/model/oauth/sessions/${started.sessionId}`, { headers })).json()) as {
      status: string;
      providerId: string;
      account: { accountLabel: string; planType?: string };
    };
    expect(poll2.status).toBe('completed');
    expect(poll2.account.accountLabel).toBe('dev@cursor-test.local');
    expect(poll2.account.planType).toBe('Pro+');

    // Verify synced models
    const modelRes = (await (await fetch(`${url}/admin/api/model`, { headers })).json()) as {
      syncedCatalogs: Record<string, { models: Array<{ id: string }> }>;
    };
    const cursorModels = modelRes.syncedCatalogs[poll2.providerId]?.models ?? [];
    expect(cursorModels.some((m) => m.id === 'auto')).toBe(true);
    expect(cursorModels.some((m) => m.id === 'claude-4.5-sonnet')).toBe(true);

    // Verify quota card
    const quotaRes = (await (await fetch(`${url}/admin/api/model/oauth/quotas?refresh=1`, { headers })).json()) as {
      cards: Array<{ oauthProviderId: string; planType?: string | null; windows: Array<{ name: string; usedPercent: number }> }>;
    };
    const cursorCard = quotaRes.cards.find((c) => c.oauthProviderId === 'cursor');
    expect(cursorCard).toBeTruthy();
    expect(cursorCard?.planType).toBe('Pro+');
    expect(cursorCard?.windows.some((w) => w.name === 'Included' && Math.round(w.usedPercent) === 24)).toBe(true);
  });

  it('2. exchanges pasted Cursor API key (key_...) via /auth/exchange_user_api_key', async () => {
    const exchangedJwt = makeFakeJwt({ sub: 'cur_api_1', exp: Math.floor(Date.now() / 1000) + 86400 });
    let sawAuthHeader = '';

    const mockFetch: FetchLike = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes('/auth/exchange_user_api_key')) {
        const hdrs = new Headers(init?.headers);
        sawAuthHeader = hdrs.get('authorization') ?? '';
        return new Response(JSON.stringify({ accessToken: exchangedJwt }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('DashboardService/GetMe')) {
        return new Response(JSON.stringify({ email: 'apikey@cursor-test.local' }), { status: 200 });
      }
      if (u.includes('DashboardService/GetPlanInfo')) {
        return new Response(JSON.stringify({ planInfo: { planName: 'Pro' } }), { status: 200 });
      }
      if (u.includes('AvailableModels')) {
        return new Response(JSON.stringify({ models: [{ modelId: 'gpt-5', clientDisplayName: 'GPT-5' }] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const { url, headers } = await bootServer(mockFetch);
    const startRes = (await (
      await fetch(`${url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ oauthProviderId: 'cursor' }),
      })
    ).json()) as { sessionId: string };

    const compRes = await fetch(`${url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId: startRes.sessionId, token: 'key_test_123' }),
    });
    expect(compRes.ok).toBe(true);
    const comp = (await compRes.json()) as { status: string; account: { accountLabel: string; planType?: string } };
    expect(sawAuthHeader).toBe('Bearer key_test_123');
    expect(comp.status).toBe('completed');
    expect(comp.account.accountLabel).toBe('apikey@cursor-test.local');
    expect(comp.account.planType).toBe('Pro');
  });

  it('3. exposes cursor in subscriptions catalog and free/local tags on commonProviders', async () => {
    const { url, headers } = await bootServer();
    const cat = (await (await fetch(`${url}/admin/api/model/providers/catalog`, { headers })).json()) as {
      subscriptions: Array<{ oauthProviderId: string; iconKey: string; shortName: string }>;
      commonProviders: Array<{ id: string; freeTier?: boolean; requiresKey: boolean }>;
    };
    const curSub = cat.subscriptions.find((s) => s.oauthProviderId === 'cursor');
    expect(curSub).toBeTruthy();
    expect(curSub?.iconKey).toBe('cursor');
    expect(curSub?.shortName).toBe('Cursor');

    const freeIds = [
      'gemini-free',
      'groq-free',
      'nvidia-nim',
      'cerebras-free',
      'github-models',
      'siliconflow-free',
      'modelscope-cn',
      'openrouter-free',
      'ollama-local',
      'lmstudio-local',
      'vllm-local',
      'llamacpp-local',
    ];
    for (const id of freeIds) {
      const p = cat.commonProviders.find((x) => x.id === id);
      expect(p, `missing common provider: ${id}`).toBeTruthy();
      expect(p!.freeTier === true || p!.requiresKey === false).toBe(true);
    }
  });

  it('4. parses all Admin UI scripts cleanly and serves Magpie picker, modal, and Cursor SSR markers', async () => {
    expect(() => new Function(ADMIN_UI_PROVIDER_ICONS_JS)).not.toThrow();
    expect(() => new Function(ADMIN_UI_CORE_JS)).not.toThrow();
    expect(() => new Function(ADMIN_UI_PAGES_PRIMARY_JS)).not.toThrow();
    expect(() => new Function(ADMIN_UI_PAGES_CAPABILITIES_JS)).not.toThrow();

    const { url } = await bootServer();
    const html = await (await fetch(`${url}/admin/`)).text();
    for (const marker of [
      'mp-popover',
      'mp-rail',
      '筛选，或输入任意模型 ID',
      'mq-connected-grid',
      'openProviderDetailModal',
      'modal-card-wide',
      'free_local',
      'cursor-poll',
      'ROKBOT_PROVIDER_ICONS',
      'magpie-quota-card',
      'oauthRefreshAllBtn',
    ]) {
      expect(html, `missing SSR marker: ${marker}`).toContain(marker);
    }
  });
});
