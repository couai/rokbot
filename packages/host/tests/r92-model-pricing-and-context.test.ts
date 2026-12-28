import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inferModelContextWindow, parseOpenRouterModelsPayload } from '../src/kernel/model-catalog.js';
import {
  buildUsagePricesMap,
  computeUsageCostUsd,
  exportUsagePricesFile,
  MODELS_DEV_CACHE_FILE,
  parseModelsDevPayload,
  parseOpenRouterPricingPerMillion,
  resolveModelPricing,
  resolveModelReference,
  syncModelsDevCatalog,
  USAGE_PRICES_FILE,
} from '../src/kernel/model-pricing.js';
import { ModelRouter } from '../src/kernel/router.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { buildUsageReport } from '../src/storage/usage.js';

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'r92-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function adminLogin(baseUrl: string, password = 'test-password-123'): Promise<string> {
  const res = await fetch(`${baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  return setCookie.split(';')[0] ?? '';
}

describe('r92: default model pricing (Magpie/models.dev) & fast active-model context editing', () => {
  it('resolves builtin defaults, free models, and dot/hyphen/aggregator aliases', () => {
    const ds = resolveModelReference('group/auto-deepseek-v4-1-flash');
    expect(ds.pricing?.input).toBe(0.14);
    expect(ds.pricing?.output).toBe(0.28);
    expect(ds.contextWindowTokens).toBe(1_048_576);

    expect(inferModelContextWindow('claude-sonnet-5-5')).toBe(1_000_000);
    const cs = resolveModelReference('claude-sonnet-5-5');
    expect(cs.pricing?.input).toBe(3);
    expect(cs.pricing?.output).toBe(15);
    expect(cs.contextWindowTokens).toBe(1_000_000);

    const free = resolveModelReference('google/gemma-4-31b-it:free');
    expect(free.pricing?.input).toBe(0);
    expect(free.pricing?.output).toBe(0);
  });

  it('converts OpenRouter $/token pricing to $/1M and ignores negative sentinels', () => {
    const parsed = parseOpenRouterPricingPerMillion({
      prompt: '0.0000025',
      completion: '0.00001',
      input_cache_read: '0.00000025',
      input_cache_write: '0.000003',
    });
    expect(parsed).toMatchObject({
      input: 2.5,
      output: 10,
      cacheRead: 0.25,
      cacheWrite: 3,
      source: 'openrouter',
    });

    expect(parseOpenRouterPricingPerMillion({ prompt: '-1', completion: '-1' })).toBeUndefined();

    const orModels = parseOpenRouterModelsPayload({
      data: [
        {
          id: 'openai/gpt-5.4',
          name: 'OpenAI: GPT-5.4',
          context_length: 1_050_000,
          pricing: { prompt: '0.0000025', completion: '0.000015', input_cache_read: '0.00000025' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        },
      ],
    });
    expect(orModels[0]?.costPerMillion?.input).toBe(2.5);
    expect(orModels[0]?.costPerMillion?.output).toBe(15);
    expect(orModels[0]?.costPerMillion?.source).toBe('openrouter');
  });

  it('syncs models.dev compact cache and prefers official provider on bare ID collision', async () => {
    const tmpDir = makeTmpDir('r92-modelsdev-');
    const fakePayload = {
      openrouter: {
        models: {
          'anthropic/claude-sonnet-5': {
            id: 'anthropic/claude-sonnet-5',
            cost: { input: 9.9, output: 99 },
            limit: { context: 200_000, output: 8_192 },
          },
        },
      },
      anthropic: {
        models: {
          'claude-sonnet-5': {
            id: 'claude-sonnet-5',
            cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
            limit: { context: 1_000_000, output: 128_000 },
          },
        },
      },
      customlab: {
        models: {
          'nova-x1': {
            id: 'nova-x1',
            cost: { input: 0.4, output: 1.6, cache_read: 0.05 },
            limit: { context: 512_000, output: 32_768 },
          },
        },
      },
    };
    const parsed = parseModelsDevPayload(fakePayload);
    expect(parsed.entries['claude-sonnet-5']?.input).toBe(2);
    expect(parsed.entries['claude-sonnet-5']?.contextWindowTokens).toBe(1_000_000);

    const mockFetch = async () =>
      new Response(JSON.stringify(fakePayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const res = await syncModelsDevCatalog(tmpDir, {
      fetchImpl: mockFetch as typeof fetch,
      force: true,
    });
    expect(res.ok).toBe(true);
    expect(res.meta.providerCount).toBe(3);
    expect(res.meta.modelCount).toBe(3);
    expect(fs.existsSync(path.join(tmpDir, MODELS_DEV_CACHE_FILE))).toBe(true);

    const lookedUp = resolveModelReference('nova-x1', { dataDir: tmpDir });
    expect(lookedUp.pricing?.input).toBe(0.4);
    expect(lookedUp.pricing?.output).toBe(1.6);
    expect(lookedUp.pricing?.source).toBe('models.dev');
    expect(lookedUp.contextWindowTokens).toBe(512_000);
  });

  it('computes USD usage cost matching host-core uncached input math', () => {
    const cost = computeUsageCostUsd(
      { inputTokens: 100_000, outputTokens: 10_000, cachedTokens: 80_000, cacheWriteTokens: 0 },
      { input: 2, output: 10, cacheRead: 0.2, currency: 'USD', source: 'models.dev' },
    );
    expect(cost).not.toBeNull();
    expect(Math.abs((cost ?? 0) - 0.156)).toBeLessThan(1e-9);
  });

  it('treats the legacy Host "auto" value 0 as unset instead of a 0-token window', () => {
    const db = new HostDatabase(makeTmpDir('r92-auto-window-'));
    try {
      const router = new ModelRouter(db);
      const limitsFor = (limits: Record<string, unknown>) => {
        router.updateConfig({
          version: 1,
          providers: [
            { id: 'prov', name: 'P', apiFormat: 'openai', baseUrl: 'https://llm.example/v1', apiKey: 'sk-test-key' },
          ],
          profiles: [{ id: 'prof', name: 'm', providerId: 'prov', model: 'custom-model', ...limits }],
          defaultRoute: { profileId: 'prof', effort: 'default', fallbacks: [] },
          botRoutes: {},
          scenarioRoutes: {},
        });
        const cand = router.resolveCandidates('bot-1', 'subagent')[0]!;
        const listed = router.listCatalog().models.find((m) => m.id === 'custom-model')!;
        const pick = (x: { contextWindowTokens: number; summaryThresholdTokens: number }) => [
          x.contextWindowTokens,
          x.summaryThresholdTokens,
        ];
        expect(pick(listed)).toEqual(pick(cand));
        return pick(cand);
      };

      expect(limitsFor({ contextWindowTokens: 0, summaryThresholdTokens: 0, contextMode: 'auto' })).toEqual([128_000, 96_000]);
      expect(limitsFor({ contextWindowTokens: 0, summaryThresholdTokens: 0 })).toEqual([128_000, 96_000]);
      // An explicit window with threshold 0 still means "no automatic summary".
      expect(limitsFor({ contextWindowTokens: 200_000, summaryThresholdTokens: 0, contextMode: 'manual' })).toEqual([200_000, 0]);
      expect(limitsFor({ contextWindowTokens: 200_000, summaryThresholdTokens: 150_000 })).toEqual([200_000, 150_000]);
    } finally {
      db.close();
    }
  });

  it('auto-populates pricing, exports usage-prices.json, supports updateProfileQuick, and prices null-cost rows', () => {
    const tmpDir = makeTmpDir('r92-router-');
    const prevEnv = process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
    process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = '1';
    const db = new HostDatabase(tmpDir);
    try {
      const router = new ModelRouter(db);
      router.updateConfig({
        version: 1,
        providers: [
          {
            id: 'prov-main',
            name: 'Main',
            apiFormat: 'openai',
            baseUrl: 'https://llm.example/v1',
            apiKey: 'sk-test-key',
          },
        ],
        profiles: [
          {
            id: 'prof-ds',
            name: 'ds',
            providerId: 'prov-main',
            model: 'auto/deepseek-v4.1-flash',
            contextWindowTokens: 1_048_576,
            summaryThresholdTokens: 400_000,
          },
          {
            id: 'prof-sonnet',
            name: 'sonnet',
            providerId: 'prov-main',
            model: 'claude-sonnet-5-5',
            contextWindowTokens: 200_000,
            summaryThresholdTokens: 150_000,
          },
        ],
        defaultRoute: {
          profileId: 'prof-ds',
          effort: 'default',
          fallbacks: [{ profileId: 'prof-sonnet', effort: 'default' }],
        },
        botRoutes: {},
        scenarioRoutes: {},
      });

      const pub = router.getPublicResponse(true);
      const dsProf = pub.config.profiles.find((p) => p.id === 'prof-ds');
      expect(dsProf?.pricing?.input).toBe(0.14);
      expect(dsProf?.pricing?.output).toBe(0.28);
      expect(dsProf?.pricing?.source).toBe('builtin');
      expect(fs.existsSync(path.join(tmpDir, USAGE_PRICES_FILE))).toBe(true);

      const updated = router.updateProfileQuick('prof-ds', {
        contextWindowTokens: 512_000,
        summaryThresholdTokens: 384_000,
        pricing: { input: 0.2, output: 0.5, cacheRead: 0.02, currency: 'USD' },
      });
      expect(updated.profile.contextWindowTokens).toBe(512_000);
      expect(updated.profile.summaryThresholdTokens).toBe(384_000);
      expect(updated.profile.pricing?.input).toBe(0.2);
      expect(updated.profile.pricing?.source).toBe('custom');
      expect(updated.response.config.profiles.find((p) => p.id === 'prof-sonnet')?.contextWindowTokens).toBe(200_000);

      const reverted = router.updateProfileQuick('prof-ds', { resetPricing: true });
      expect(reverted.profile.pricing?.input).toBe(0.14);
      expect(reverted.profile.pricing?.source).toBe('builtin');

      db.recordUsage({
        userId: 'u1',
        agentId: 'bot-1',
        providerId: 'prov-main',
        profileId: 'prof-ds',
        model: 'group/auto-deepseek-v4-1-flash',
        input: 100_000,
        output: 10_000,
        cacheRead: 50_000,
      });
      const report = buildUsageReport(db, 'u1', 'admin', {
        timeZone: 'UTC',
        range: '7d',
        scope: 'all',
        filters: {},
        offset: 0,
        limit: 20,
        resolvePrice: (m, pid, prId) => router.getPricingForModel(m, { providerId: pid, profileId: prId }),
      });
      expect(report.priced).toBe(true);
      expect(report.totals.cost).not.toBeNull();
      expect(report.totals.cost ?? 0).toBeGreaterThan(0);
      expect(report.totals.costRecorded).toBe(1);

      const map = buildUsagePricesMap(tmpDir, router.getPublicResponse(true).config);
      expect(map['deepseek-v4.1-flash']).toBeDefined();
      expect(exportUsagePricesFile(tmpDir, router.getPublicResponse(true).config)).not.toBeNull();
      expect(resolveModelPricing('auto/deepseek-v4.1-flash', { dataDir: tmpDir })?.input).toBe(0.14);
    } finally {
      if (prevEnv === undefined) delete process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
      else process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = prevEnv;
      db.close();
    }
  });

  it('serves pricing lookup/sync, PATCH /model/profiles/:id, and priced usage reports over HTTP', async () => {
    const dataDir = makeTmpDir('r92-http-');
    const prevEnv = process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
    process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = '1';

    const fakeModelsDev = {
      deepseek: {
        models: {
          'deepseek-v4.1-flash': {
            id: 'deepseek-v4.1-flash',
            cost: { input: 0.12, output: 0.24, cache_read: 0.012 },
            limit: { context: 1_048_576, output: 65_536 },
          },
        },
      },
      anthropic: {
        models: {
          'claude-sonnet-5.5': {
            id: 'claude-sonnet-5.5',
            cost: { input: 2.8, output: 14, cache_read: 0.28, cache_write: 3.5 },
            limit: { context: 1_000_000, output: 128_000 },
          },
        },
      },
    };

    const mockFetch: FetchLike = async (url) => {
      if (String(url).includes('models.dev')) {
        return new Response(JSON.stringify(fakeModelsDev), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const server = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
      fetchImpl: mockFetch,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'test-password-123' });
    await server.start(false);
    try {
      const baseUrl = server.url;
      const cookieHeader = await adminLogin(baseUrl);
      const authHeaders = { 'Content-Type': 'application/json', Cookie: cookieHeader, 'x-rokbot-csrf': '1' };

      // Configure two profiles
      const getInit = await fetch(`${baseUrl}/admin/api/model`, { headers: { Cookie: cookieHeader } });
      const initJson = (await getInit.json()) as {
        config: {
          version: number;
          providers: Array<Record<string, unknown>>;
          profiles: Array<Record<string, unknown>>;
          defaultRoute: Record<string, unknown>;
        };
        pricingCatalogMeta?: { builtinCount: number };
      };
      expect(initJson.pricingCatalogMeta?.builtinCount).toBeGreaterThan(50);

      const cfg = initJson.config;
      cfg.providers.push({
        id: 'prov-main',
        name: 'Main',
        apiFormat: 'openai',
        baseUrl: 'https://llm.example/v1',
        apiKey: 'sk-test-123',
      });
      cfg.profiles.push(
        {
          id: 'prof-ds',
          name: 'ds',
          providerId: 'prov-main',
          model: 'auto/deepseek-v4.1-flash',
          contextWindowTokens: 1_048_576,
          summaryThresholdTokens: 400_000,
        },
        {
          id: 'prof-sonnet',
          name: 'sonnet',
          providerId: 'prov-main',
          model: 'claude-sonnet-5-5',
          contextWindowTokens: 200_000,
          summaryThresholdTokens: 150_000,
        },
      );
      cfg.defaultRoute = {
        profileId: 'prof-ds',
        effort: 'default',
        fallbacks: [{ profileId: 'prof-sonnet', effort: 'default' }],
      };

      const putRes = await fetch(`${baseUrl}/admin/api/model`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify(cfg),
      });
      expect(putRes.status).toBe(200);

      // Sync mocked models.dev catalog
      const syncRes = await fetch(`${baseUrl}/admin/api/model/pricing/sync`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ force: true }),
      });
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as {
        ok: boolean;
        meta: { providerCount: number; modelCount: number; cacheReady: boolean };
        config: { profiles: Array<{ id: string; pricing?: { input: number; source?: string } }> };
      };
      expect(syncJson.ok).toBe(true);
      expect(syncJson.meta.cacheReady).toBe(true);
      expect(syncJson.meta.modelCount).toBe(2);
      expect(syncJson.config.profiles.find((p) => p.id === 'prof-ds')?.pricing).toMatchObject({
        input: 0.12,
        source: 'models.dev',
      });
      expect(fs.existsSync(path.join(dataDir, USAGE_PRICES_FILE))).toBe(true);

      // Lookup claude-sonnet-5-5 returns 1M + models.dev pricing
      const lookupRes = await fetch(`${baseUrl}/admin/api/model/pricing/lookup?model=claude-sonnet-5-5`, {
        headers: { Cookie: cookieHeader },
      });
      expect(lookupRes.status).toBe(200);
      const lookupJson = (await lookupRes.json()) as {
        contextWindowTokens: number | null;
        pricing: { input: number; output: number; source?: string } | null;
      };
      expect(lookupJson.contextWindowTokens).toBe(1_000_000);
      expect(lookupJson.pricing?.input).toBe(2.8);
      expect(lookupJson.pricing?.source).toBe('models.dev');

      // PATCH single profile context & custom pricing without touching sibling
      const patchRes = await fetch(`${baseUrl}/admin/api/model/profiles/prof-ds`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({
          contextWindowTokens: 512_000,
          summaryThresholdTokens: 384_000,
          pricing: { input: 0.3, output: 0.6, cacheRead: 0.03, currency: 'USD' },
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as {
        profile: { contextWindowTokens: number; summaryThresholdTokens: number; pricing?: { input: number; source?: string } };
        config: { profiles: Array<{ id: string; contextWindowTokens?: number }> };
      };
      expect(patchJson.profile.contextWindowTokens).toBe(512_000);
      expect(patchJson.profile.pricing?.input).toBe(0.3);
      expect(patchJson.profile.pricing?.source).toBe('custom');
      expect(patchJson.config.profiles.find((p) => p.id === 'prof-sonnet')?.contextWindowTokens).toBe(200_000);

      // Reset pricing reverts to models.dev (0.12)
      const resetRes = await fetch(`${baseUrl}/admin/api/model/profiles/prof-ds`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ resetPricing: true }),
      });
      expect(resetRes.status).toBe(200);
      const resetJson = (await resetRes.json()) as { profile: { pricing?: { input: number; source?: string } } };
      expect(resetJson.profile.pricing?.input).toBe(0.12);
      expect(resetJson.profile.pricing?.source).toBe('models.dev');

      // Historical null-cost usage row gets priced in /admin/api/usage/report
      server.db.recordUsage({
        userId: 'admin',
        agentId: 'bot-1',
        providerId: 'prov-main',
        profileId: 'prof-ds',
        model: 'group/auto-deepseek-v4-1-flash',
        input: 100_000,
        output: 10_000,
        cacheRead: 50_000,
      });
      const repRes = await fetch(`${baseUrl}/admin/api/usage/report?range=7d`, {
        headers: { Cookie: cookieHeader },
      });
      expect(repRes.status).toBe(200);
      const repJson = (await repRes.json()) as { priced: boolean; totals: { cost: number | null; costRecorded: number } };
      expect(repJson.priced).toBe(true);
      expect(repJson.totals.costRecorded).toBe(1);
      expect(repJson.totals.cost).not.toBeNull();
      expect(repJson.totals.cost ?? 0).toBeGreaterThan(0);
    } finally {
      await server.stop();
      if (prevEnv === undefined) delete process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
      else process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = prevEnv;
    }
  });

  it('compiles all ADMIN_HTML script blocks cleanly and exposes quick context, pricing sync, and Cost KPI controls', () => {
    const scriptMatches = [...ADMIN_HTML.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (let i = 0; i < scriptMatches.length; i++) {
      const code = scriptMatches[i]![1]!;
      expect(() => new Function(code), `script block #${i} failed syntax check`).not.toThrow();
    }
    expect(ADMIN_HTML).toContain('heroQuickCtxBtn');
    expect(ADMIN_HTML).toContain('heroQuickPriceBtn');
    expect(ADMIN_HTML).toContain('syncPricingCatalogBtn');
    expect(ADMIN_HTML).toContain('openQuickModelTuningModal');
    expect(ADMIN_HTML).toContain('models.dev');
    expect(ADMIN_HTML).toContain('预估费用');
  });
});
