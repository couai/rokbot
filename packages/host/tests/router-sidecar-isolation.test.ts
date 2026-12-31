import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { resolveCandidates, sidecarCooldownKey } from '../src/kernel/router/candidates.js';
import { HostDatabase } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const dbs: HostDatabase[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeOpenAiSseResponse(text: string): Response {
  const payload =
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n';
  return new Response(payload, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function setupTwoRouteRouter(fetchImpl: FetchLike) {
  const db = new HostDatabase(makeTempDir('rokbot-sidecar-isolation-'));
  dbs.push(db);
  db.saveModelConfig({
    version: 1,
    providers: [
      {
        id: 'p-primary',
        name: 'Primary',
        apiFormat: 'openai',
        baseUrl: 'https://primary.example/v1',
        apiKey: 'k-primary',
      },
      {
        id: 'p-fallback',
        name: 'Fallback',
        apiFormat: 'openai',
        baseUrl: 'https://fallback.example/v1',
        apiKey: 'k-fallback',
      },
    ],
    profiles: [
      { id: 'prof-primary', name: 'Primary', providerId: 'p-primary', model: 'gpt-primary' },
      { id: 'prof-fallback', name: 'Fallback', providerId: 'p-fallback', model: 'gpt-fallback' },
    ],
    defaultRoute: {
      profileId: 'prof-primary',
      effort: 'default',
      fallbacks: [{ profileId: 'prof-fallback', effort: 'default' }],
    },
    botRoutes: {},
    scenarioRoutes: {},
  });
  const router = new ModelRouter(db, {
    forceDemo: false,
    fetchImpl,
    transientRetryDelaysMs: [0],
  });
  return { db, router };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ModelRouter sidecar transient cooldown isolation', () => {
  it('keeps foreground chat pinned to its warm KV primary after sidecar transient 503/429/504 cooldowns while isolating subsequent sidecar routing', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    let primarySidecarStatus: number | null = 503;
    const requests: Array<{ host: string; sidecar: boolean }> = [];
    const mockFetch: FetchLike = async (url, init) => {
      const host = new URL(url).hostname;
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
      const isSidecar = String(body.messages?.[0]?.content ?? '').startsWith('sidecar:');
      requests.push({ host, sidecar: isSidecar });
      if (host === 'primary.example' && isSidecar && primarySidecarStatus !== null) {
        return new Response(JSON.stringify({ error: { message: 'transient overload' } }), {
          status: primarySidecarStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return makeOpenAiSseResponse(`ok-${host}`);
    };

    const { router } = setupTwoRouteRouter(mockFetch);

    const run = async (prompt: string, sidecar: boolean) => {
      let chosenProfile = '';
      for await (const { candidate } of router.streamWithFallback('main', {
        messages: [{ role: 'user', content: `${sidecar ? 'sidecar' : 'fg'}:${prompt}` }],
        ...(sidecar ? { metadata: { agentId: 'main', sidecar: true } } : {}),
      })) {
        chosenProfile = candidate.profileId;
      }
      return chosenProfile;
    };

    // 1. Foreground turn 1 establishes warm KV pin on prof-primary.
    expect(await run('hello', false)).toBe('prof-primary');
    expect(requests).toEqual([{ host: 'primary.example', sidecar: false }]);

    const routerAny = router as unknown as {
      providerCooldownUntil: Map<string, number>;
      routeCooldownUntil: Map<string, number>;
      pinnedCandidate: Map<string, { profileId: string; primaryProfileId: string; expiresAtMs: number }>;
      routePinUsers: Map<string, { active: number }>;
    };
    expect(routerAny.pinnedCandidate.get('main:chat')?.profileId).toBe('prof-primary');

    // 2. Sidecar fails transiently with 503 on primary and fails over to fallback.
    requests.length = 0;
    expect(await run('kickoff-1', true)).toBe('prof-fallback');
    expect(requests).toEqual([
      { host: 'primary.example', sidecar: true },
      { host: 'fallback.example', sidecar: true },
    ]);

    // Foreground cooldowns and pin remain untouched; sidecar-only cooldown is recorded.
    expect(routerAny.providerCooldownUntil.get('p-primary')).toBeUndefined();
    expect(routerAny.routeCooldownUntil.get('prof-primary')).toBeUndefined();
    expect(routerAny.providerCooldownUntil.get(sidecarCooldownKey('p-primary'))).toBeGreaterThan(now);
    expect(routerAny.routeCooldownUntil.get(sidecarCooldownKey('prof-primary'))).toBeGreaterThan(now);
    expect(routerAny.pinnedCandidate.get('main:chat')?.profileId).toBe('prof-primary');
    expect(routerAny.routePinUsers.size).toBe(0);

    // 3. Foreground turn 2 still resolves prof-primary first and keeps warm KV affinity.
    requests.length = 0;
    now += 1_000;
    expect(router.resolveCandidates('main').map((c) => c.profileId)).toEqual(['prof-primary', 'prof-fallback']);
    expect(await run('followup-1', false)).toBe('prof-primary');
    expect(requests).toEqual([{ host: 'primary.example', sidecar: false }]);

    // 4. Subsequent sidecar request routes directly to prof-fallback while sidecar cooldown is active.
    requests.length = 0;
    now += 1_000;
    expect(await run('kickoff-2', true)).toBe('prof-fallback');
    expect(requests).toEqual([{ host: 'fallback.example', sidecar: true }]);

    // 5. Same isolation holds for 429 and 504 timeout after sidecar cooldown expires.
    for (const status of [429, 504] as const) {
      now += 20_000;
      primarySidecarStatus = status;
      requests.length = 0;
      expect(await run(`kickoff-${status}`, true)).toBe('prof-fallback');
      expect(routerAny.providerCooldownUntil.get('p-primary')).toBeUndefined();
      expect(routerAny.routeCooldownUntil.get('prof-primary')).toBeUndefined();
      expect(routerAny.routeCooldownUntil.get(sidecarCooldownKey('prof-primary'))).toBeGreaterThan(now);
      requests.length = 0;
      expect(await run(`followup-${status}`, false)).toBe('prof-primary');
      expect(requests).toEqual([{ host: 'primary.example', sidecar: false }]);
    }

    // 6. Once sidecar cooldown expires and primary succeeds for sidecar, sidecar cooldown clears cleanly.
    now += 20_000;
    primarySidecarStatus = null;
    requests.length = 0;
    expect(await run('kickoff-recovered', true)).toBe('prof-primary');
    expect(routerAny.routeCooldownUntil.get(sidecarCooldownKey('prof-primary'))).toBeUndefined();
    expect(routerAny.providerCooldownUntil.get(sidecarCooldownKey('p-primary'))).toBeUndefined();
  });

  it('still enforces shared hard quota and auth circuit-breakers when a sidecar hits insufficient_quota or 401', async () => {
    let now = 1_700_000_500_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    let failMode: 'quota' | 'auth' = 'quota';
    const requests: string[] = [];
    const mockFetch: FetchLike = async (url) => {
      const host = new URL(url).hostname;
      requests.push(host);
      if (host === 'primary.example') {
        if (failMode === 'quota') {
          return new Response(
            JSON.stringify({ error: { code: 'insufficient_quota', message: 'quota exhausted' } }),
            { status: 429, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return makeOpenAiSseResponse('ok-fallback');
    };

    const { router } = setupTwoRouteRouter(mockFetch);
    const routerAny = router as unknown as {
      providerCooldownUntil: Map<string, number>;
    };

    const runSidecar = async () => {
      let chosen = '';
      for await (const { candidate } of router.streamWithFallback('main', {
        messages: [{ role: 'user', content: 'sidecar:check' }],
        metadata: { agentId: 'main', sidecar: true },
      })) {
        chosen = candidate.profileId;
      }
      return chosen;
    };

    // Hard quota exhaustion on sidecar MUST set shared providerCooldownUntil so foreground avoids it too.
    expect(await runSidecar()).toBe('prof-fallback');
    expect(routerAny.providerCooldownUntil.get('p-primary')).toBeGreaterThan(now);
    expect(router.resolveCandidates('main').map((c) => c.profileId)).toEqual(['prof-fallback', 'prof-primary']);

    // Clear and verify 401 auth failure on sidecar also shares providerCooldownUntil circuit-breaker.
    routerAny.providerCooldownUntil.clear();
    failMode = 'auth';
    now += 1_000;
    expect(await runSidecar()).toBe('prof-fallback');
    expect(routerAny.providerCooldownUntil.get('p-primary')).toBeGreaterThan(now);
    expect(router.resolveCandidates('main').map((c) => c.profileId)).toEqual(['prof-fallback', 'prof-primary']);
  });

  it('separates resolveCandidates({ sidecar: true }) route preference from foreground pinnedCandidate', () => {
    const now = Date.now();
    const { db, router } = setupTwoRouteRouter(async () => makeOpenAiSseResponse('ok'));
    const routerAny = router as unknown as {
      providerCooldownUntil: Map<string, number>;
      routeCooldownUntil: Map<string, number>;
      pinnedCandidate: Map<string, { profileId: string; primaryProfileId: string; expiresAtMs: number }>;
      routePinUsers: Map<string, { active: number }>;
      demoProvider: unknown;
      runtime: unknown;
    };

    // Foreground has pinned prof-fallback, while sidecar has no cooldown on prof-primary.
    routerAny.pinnedCandidate.set('main:chat', {
      profileId: 'prof-fallback',
      primaryProfileId: 'prof-primary',
      expiresAtMs: now + 60_000,
    });
    // Sidecar transient cooldown exists on prof-primary? First check without sidecar cooldown:
    const ctx = {
      db,
      runtime: routerAny.runtime as any,
      demoProvider: routerAny.demoProvider as any,
      providerCooldownUntil: routerAny.providerCooldownUntil,
      routeCooldownUntil: routerAny.routeCooldownUntil,
      pinnedCandidate: routerAny.pinnedCandidate,
      routePinUsers: routerAny.routePinUsers,
      isDemoForced: () => false,
      snapshotRoute: (id: string, sc?: any) => router.snapshotRoute(id, sc),
      getSyncedCatalogV2: () => router.getSyncedCatalogV2(),
      getObservedContextCeiling: (...args: any[]) => (router as any).getObservedContextCeiling(...args),
    };

    expect(resolveCandidates(ctx, 'main').map((c) => c.profileId)).toEqual(['prof-fallback', 'prof-primary']);
    expect(resolveCandidates(ctx, 'main', undefined, undefined, { sidecar: true }).map((c) => c.profileId)).toEqual([
      'prof-primary',
      'prof-fallback',
    ]);

    // Now add sidecar-only cooldown on prof-primary and clear foreground pin:
    routerAny.pinnedCandidate.clear();
    routerAny.routeCooldownUntil.set(sidecarCooldownKey('prof-primary'), now + 15_000);
    expect(resolveCandidates(ctx, 'main').map((c) => c.profileId)).toEqual(['prof-primary', 'prof-fallback']);
    expect(resolveCandidates(ctx, 'main', undefined, undefined, { sidecar: true }).map((c) => c.profileId)).toEqual([
      'prof-fallback',
      'prof-primary',
    ]);
  });
});
