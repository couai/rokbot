import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextModeSchema, ModelRoutingConfigSchema, type ModelRoutingConfig } from '@rokbot/protocol';
import { autoCompactionThreshold, defaultAutoCompactionThreshold, effectiveContextMode } from '../src/kernel/compaction.js';
import { quickConnectPreset } from '../src/kernel/model-presets.js';
import { ModelRouter } from '../src/kernel/router.js';
import { parseCompactionDefaults, publicModelConfig } from '../src/kernel/router-config.js';
import { patchModelProfile } from '../src/kernel/router-profiles.js';
import { createIdleCompaction } from '../src/kernel/runtime-services.js';
import { HostDatabase } from '../src/storage/db.js';
import { HttpError } from '../src/util/http.js';

const tmpDirs: string[] = [];
const dbs: HostDatabase[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeDb(prefix = 'compaction-defaults-'): HostDatabase {
  const db = new HostDatabase(makeTmpDir(prefix));
  dbs.push(db);
  return db;
}

afterEach(() => {
  while (dbs.length > 0) dbs.pop()!.close();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

type Candidate = Pick<Parameters<typeof autoCompactionThreshold>[0], 'summaryThresholdTokens' | 'contextMode'>;

function statusOf(fn: () => unknown): number {
  try {
    fn();
  } catch (err) {
    return err instanceof HttpError ? err.status : -1;
  }
  return 0;
}

const provider = {
  id: 'prov',
  name: 'P',
  apiFormat: 'openai' as const,
  baseUrl: 'https://llm.example/v1',
  apiKey: 'sk-test-key',
  defaultContextWindowTokens: 200_000,
  defaultSummaryThresholdTokens: 64_000,
  modelSummaryThresholds: { 'm-prov': 70_000 } as Record<string, number>,
};

function baseConfig(): ModelRoutingConfig {
  return {
    version: 1,
    providers: [provider],
    profiles: [
      { id: 'inherit', name: 'inherit', providerId: 'prov', model: 'm-inherit', contextMode: 'inherit' },
      { id: 'legacy', name: 'legacy', providerId: 'prov', model: 'm-legacy' },
      { id: 'auto', name: 'auto', providerId: 'prov', model: 'm-auto', contextMode: 'auto', contextWindowTokens: 100_000, summaryThresholdTokens: 50_000 },
      { id: 'manual', name: 'manual', providerId: 'prov', model: 'm-manual', contextMode: 'manual', summaryThresholdTokens: 30_000 },
      { id: 'auto-prov', name: 'auto-prov', providerId: 'prov', model: 'm-prov', contextMode: 'auto' },
      { id: 'auto-derived', name: 'auto-derived', providerId: 'prov', model: 'm-derived', contextMode: 'auto' },
      { id: 'auto-pair0', name: 'auto-pair0', providerId: 'prov', model: 'm-pair0', contextMode: 'auto', contextWindowTokens: 0, summaryThresholdTokens: 0 },
      { id: 'inherit-small', name: 'inherit-small', providerId: 'prov', model: 'm-inherit', contextMode: 'inherit', contextWindowTokens: 128_000 },
      { id: 'inherit-zero', name: 'inherit-zero', providerId: 'prov', model: 'm-inherit-zero', contextMode: 'inherit', summaryThresholdTokens: 0 },
      { id: 'inherit-own', name: 'inherit-own', providerId: 'prov', model: 'm-inherit-own', contextMode: 'inherit', summaryThresholdTokens: 20_000 },
    ],
    defaultRoute: { profileId: 'inherit', effort: 'default', fallbacks: [] },
    botRoutes: Object.fromEntries(PROFILE_IDS.map((id) => [id, { profileId: id, effort: 'default', fallbacks: [] }])),
    botVoiceRoutes: {},
    scenarioRoutes: {},
  };
}

const PROFILE_IDS = ['inherit', 'legacy', 'auto', 'manual', 'auto-prov', 'auto-derived', 'auto-pair0', 'inherit-small', 'inherit-zero', 'inherit-own'] as const;

/** Field-by-field snapshot of what every profile resolves to when it is the primary route. */
function resolveAll(router: ModelRouter) {
  const out: Record<string, { contextWindowTokens: number; summaryThresholdTokens: number; contextMode?: string }> = {};
  for (const id of PROFILE_IDS) {
    const cand = router.resolveCandidates(id)[0]!;
    out[id] = {
      contextWindowTokens: cand.contextWindowTokens,
      summaryThresholdTokens: cand.summaryThresholdTokens,
      ...(cand.contextMode ? { contextMode: cand.contextMode } : {}),
    };
  }
  return out;
}

describe('autoCompactionThreshold resolution', () => {
  it('OLD GUARD: explicit auto keeps its own threshold (or the 96k default)', () => {
    expect(autoCompactionThreshold({ contextMode: 'auto', summaryThresholdTokens: 40_000 })).toBe(40_000);
    expect(autoCompactionThreshold({ contextMode: 'auto' })).toBe(96_000);
    expect(autoCompactionThreshold({ contextMode: 'auto', summaryThresholdTokens: undefined })).toBe(96_000);
  });

  it('OLD GUARD: explicit manual is 0 regardless of any configured threshold', () => {
    expect(autoCompactionThreshold({ contextMode: 'manual', summaryThresholdTokens: 40_000 })).toBe(0);
    expect(autoCompactionThreshold({ contextMode: 'manual', summaryThresholdTokens: 40_000 }, { mode: 'auto', thresholdTokens: 10_000 })).toBe(0);
  });

  it('OLD GUARD: a global threshold never overrides an explicit auto profile', () => {
    const global = { mode: 'auto' as const, thresholdTokens: 200_000 };
    expect(autoCompactionThreshold({ contextMode: 'auto', summaryThresholdTokens: 40_000 }, global)).toBe(40_000);
    expect(autoCompactionThreshold({ contextMode: 'auto' }, global)).toBe(96_000);
  });

  it('OLD GUARD: an unset candidate still maps to 96k without defaults', () => {
    expect(autoCompactionThreshold()).toBe(96_000);
    expect(autoCompactionThreshold(undefined, { mode: 'auto' })).toBe(96_000);
  });

  it('inherit uses the global threshold when the global mode is auto', () => {
    expect(autoCompactionThreshold({ contextMode: 'inherit', summaryThresholdTokens: 10_000 }, { mode: 'auto', thresholdTokens: 120_000 })).toBe(120_000);
    // No explicit mode means auto.
    expect(autoCompactionThreshold({ contextMode: 'inherit' }, { thresholdTokens: 120_000 })).toBe(120_000);
  });

  it('inherit without a usable global threshold falls back to the candidate / 96k', () => {
    expect(autoCompactionThreshold({ contextMode: 'inherit', summaryThresholdTokens: 10_000 })).toBe(10_000);
    expect(autoCompactionThreshold({ contextMode: 'inherit', summaryThresholdTokens: 10_000 }, { mode: 'auto' })).toBe(10_000);
    expect(autoCompactionThreshold({ contextMode: 'inherit' }, { mode: 'auto', thresholdTokens: 0 })).toBe(96_000);
    expect(autoCompactionThreshold({ contextMode: 'inherit' }, {})).toBe(96_000);
  });

  it('inherit + global manual resolves to 0 (no automatic compaction)', () => {
    expect(autoCompactionThreshold({ contextMode: 'inherit', summaryThresholdTokens: 10_000 }, { mode: 'manual' })).toBe(0);
    expect(autoCompactionThreshold({ contextMode: 'inherit' }, { mode: 'manual', thresholdTokens: 120_000 })).toBe(0);
  });

  it('profile contextMode undefined behaves exactly like inherit', () => {
    const candidates: Candidate[] = [
      { summaryThresholdTokens: 10_000 },
      { summaryThresholdTokens: 10_000, contextMode: 'inherit' },
      {},
      { contextMode: 'inherit' },
    ];
    for (const defaults of [undefined, {}, { mode: 'auto' as const }, { mode: 'auto' as const, thresholdTokens: 120_000 }, { mode: 'manual' as const }]) {
      expect(autoCompactionThreshold(candidates[0], defaults)).toBe(autoCompactionThreshold(candidates[1], defaults));
      expect(autoCompactionThreshold(candidates[2], defaults)).toBe(autoCompactionThreshold(candidates[3], defaults));
    }
  });

  it('changing the global defaults takes effect on the very next call with the same candidate', () => {
    const cand: Candidate = { contextMode: 'inherit', summaryThresholdTokens: 10_000 };
    expect(autoCompactionThreshold(cand, { mode: 'auto', thresholdTokens: 120_000 })).toBe(120_000);
    expect(autoCompactionThreshold(cand, { mode: 'auto', thresholdTokens: 60_000 })).toBe(60_000);
    expect(autoCompactionThreshold(cand, { mode: 'manual', thresholdTokens: 60_000 })).toBe(0);
    expect(autoCompactionThreshold(cand, undefined)).toBe(10_000);
  });

  it('effectiveContextMode mirrors the mode half of the same resolution', () => {
    expect(effectiveContextMode({ contextMode: 'auto' }, { mode: 'manual' })).toBe('auto');
    expect(effectiveContextMode({ contextMode: 'manual' }, { mode: 'auto' })).toBe('manual');
    expect(effectiveContextMode({ contextMode: 'inherit' }, { mode: 'manual' })).toBe('manual');
    expect(effectiveContextMode(undefined, { mode: 'manual' })).toBe('manual');
    expect(effectiveContextMode({ contextMode: 'inherit' })).toBe('auto');
    expect(effectiveContextMode()).toBe('auto');
  });
});

describe('candidate resolution (router/candidates)', () => {
  function makeRouter(config: ModelRoutingConfig) {
    const router = new ModelRouter(makeDb());
    router.updateConfig(config);
    return router;
  }

  it('OLD GUARD: explicit auto/manual profiles resolve field-by-field like before', () => {
    const router = makeRouter(baseConfig());
    const all = resolveAll(router);
    expect(all['auto']).toEqual({ contextWindowTokens: 100_000, summaryThresholdTokens: 50_000, contextMode: 'auto' });
    expect(all['manual']).toEqual({ contextWindowTokens: 200_000, summaryThresholdTokens: 30_000, contextMode: 'manual' });
    expect(all['auto-prov']).toEqual({ contextWindowTokens: 200_000, summaryThresholdTokens: 70_000, contextMode: 'auto' });
    expect(all['auto-derived']).toEqual({ contextWindowTokens: 200_000, summaryThresholdTokens: 64_000, contextMode: 'auto' });
    // The legacy 0/0 pair still means "auto detect": provider defaults, not a disabled sentinel.
    expect(all['auto-pair0']).toEqual({ contextWindowTokens: 200_000, summaryThresholdTokens: 64_000, contextMode: 'auto' });
  });

  it('without global defaults, inherit and legacy profiles resolve exactly like an auto profile', () => {
    const router = makeRouter(baseConfig());
    const all = resolveAll(router);
    expect(all['inherit']).toEqual({ contextWindowTokens: 200_000, summaryThresholdTokens: 64_000, contextMode: 'auto' });
    expect(all['legacy']).toEqual(all['inherit']);
    expect(autoCompactionThreshold(router.resolveCandidates('inherit')[0])).toBe(64_000);
  });

  it('inherit candidates carry the effective mode and the global threshold', () => {
    const router = makeRouter({ ...baseConfig(), compaction: { defaults: { mode: 'auto', thresholdTokens: 80_000 } } });
    const all = resolveAll(router);
    expect(all['inherit']).toEqual({ contextWindowTokens: 200_000, summaryThresholdTokens: 80_000, contextMode: 'auto' });
    expect(all['legacy']).toEqual(all['inherit']);
    expect(router.getCompactionDefaults()).toEqual({ mode: 'auto', thresholdTokens: 80_000 });
  });

  it('OLD GUARD: global auto threshold leaves every explicit profile untouched', () => {
    const without = resolveAll(makeRouter(baseConfig()));
    const withGlobal = resolveAll(makeRouter({ ...baseConfig(), compaction: { defaults: { mode: 'auto', thresholdTokens: 80_000 } } }));
    for (const id of ['auto', 'manual', 'auto-prov', 'auto-derived', 'auto-pair0']) {
      expect(withGlobal[id], id).toEqual(without[id]);
    }
  });

  it('clamps a global threshold that is not below an inheriting profile window (stored default untouched)', () => {
    const router = makeRouter({ ...baseConfig(), compaction: { defaults: { mode: 'auto', thresholdTokens: 400_000 } } });
    const cand = router.resolveCandidates('inherit-small')[0]!;
    expect(cand.contextWindowTokens).toBe(128_000);
    // 400k could never trigger on a 128k window: it clamps to 75% like patchModelProfile does.
    expect(cand.summaryThresholdTokens).toBe(96_000);
    expect(cand.contextMode).toBe('auto');
    expect(autoCompactionThreshold(cand, router.getCompactionDefaults())).toBe(96_000);
    // Clamping happens at resolution only; the stored global default keeps its value.
    expect(router.getCompactionDefaults()).toEqual({ mode: 'auto', thresholdTokens: 400_000 });
  });

  it('leaves a global threshold below the profile window alone', () => {
    const router = makeRouter({ ...baseConfig(), compaction: { defaults: { mode: 'auto', thresholdTokens: 100_000 } } });
    expect(router.resolveCandidates('inherit-small')[0]!.summaryThresholdTokens).toBe(100_000);
  });

  it('inherit ignores the profile own threshold: a stale 0 no longer beats the global default', () => {
    const router = makeRouter({ ...baseConfig(), compaction: { defaults: { mode: 'auto', thresholdTokens: 96_000 } } });
    const cand = router.resolveCandidates('inherit-zero')[0]!;
    expect(cand.summaryThresholdTokens).toBe(96_000);
    expect(cand.contextMode).toBe('auto');
    expect(autoCompactionThreshold(cand, router.getCompactionDefaults())).toBe(96_000);
  });

  it('inherit without a global threshold falls back to the provider chain, not the profile value (0 or not)', () => {
    const router = makeRouter(baseConfig());
    const all = resolveAll(router);
    // Provider default 64k: neither the stored 0 (previously "disabled") nor the stored 20k is used.
    expect(all['inherit-zero']).toEqual({ contextWindowTokens: 200_000, summaryThresholdTokens: 64_000, contextMode: 'auto' });
    expect(all['inherit-own']).toEqual(all['inherit-zero']);
    expect(autoCompactionThreshold(router.resolveCandidates('inherit-zero')[0])).toBe(64_000);
  });

  it('OLD GUARD: an explicit auto profile still treats its own 0 as "no automatic summary"', () => {
    const zero = makeRouter({
      ...baseConfig(),
      profiles: baseConfig().profiles.map((p) => (p.id === 'auto' ? { ...p, contextWindowTokens: 200_000, summaryThresholdTokens: 0 } : p)),
    });
    const explicitZero = zero.resolveCandidates('auto')[0]!;
    expect(explicitZero.summaryThresholdTokens).toBe(0);
    expect(autoCompactionThreshold(explicitZero, { mode: 'auto', thresholdTokens: 10_000 })).toBe(0);
    const manual = zero.resolveCandidates('manual')[0]!;
    expect(manual.summaryThresholdTokens).toBe(30_000);
    expect(autoCompactionThreshold(manual, { mode: 'auto', thresholdTokens: 10_000 })).toBe(0);
  });

  it('global manual marks inherit candidates manual while keeping the numeric threshold; explicit profiles unchanged', () => {
    const without = resolveAll(makeRouter(baseConfig()));
    const router = makeRouter({ ...baseConfig(), compaction: { defaults: { mode: 'manual', thresholdTokens: 80_000 } } });
    const all = resolveAll(router);
    expect(all['inherit']).toEqual({ contextWindowTokens: 200_000, summaryThresholdTokens: 80_000, contextMode: 'manual' });
    expect(all['legacy']).toEqual(all['inherit']);
    expect(autoCompactionThreshold(router.resolveCandidates('inherit')[0])).toBe(0);
    expect(autoCompactionThreshold(router.resolveCandidates('inherit')[0], router.getCompactionDefaults())).toBe(0);
    for (const id of ['auto', 'manual', 'auto-prov', 'auto-derived', 'auto-pair0']) {
      expect(all[id], id).toEqual(without[id]);
    }
    // An explicit auto profile still compacts automatically under a global manual default.
    expect(autoCompactionThreshold(router.resolveCandidates('auto')[0])).toBe(50_000);
  });

  it('global manual without a threshold keeps the old derivation on the candidate but disables compaction', () => {
    const router = makeRouter({ ...baseConfig(), compaction: { defaults: { mode: 'manual' } } });
    const cand = router.resolveCandidates('inherit')[0]!;
    expect(cand.contextMode).toBe('manual');
    expect(cand.summaryThresholdTokens).toBe(64_000);
    expect(autoCompactionThreshold(cand)).toBe(0);
  });

  it('updating the global defaults takes effect on the next resolve of the same router', () => {
    const router = makeRouter(baseConfig());
    const before = router.resolveCandidates('inherit')[0]!;
    expect(before.summaryThresholdTokens).toBe(64_000);
    router.updateCompactionDefaults({ mode: 'auto', thresholdTokens: 70_000 });
    const after = router.resolveCandidates('inherit')[0]!;
    expect(after.summaryThresholdTokens).toBe(70_000);
    expect(after.contextMode).toBe('auto');
    router.updateCompactionDefaults({ mode: 'manual' });
    const manual = router.resolveCandidates('inherit')[0]!;
    expect(manual.contextMode).toBe('manual');
    expect(autoCompactionThreshold(manual)).toBe(0);
  });
});

describe('global compaction defaults: schema, parsing, persistence', () => {
  it('protocol schema accepts the tri-state context mode and an optional compaction block', () => {
    expect(ContextModeSchema.parse('inherit')).toBe('inherit');
    const parsed = ModelRoutingConfigSchema.parse({
      ...baseConfig(),
      compaction: { defaults: { mode: 'manual', thresholdTokens: 1_000 } },
    });
    expect(parsed.compaction).toEqual({ defaults: { mode: 'manual', thresholdTokens: 1_000 } });
    // A legacy config without the block still parses.
    expect(ModelRoutingConfigSchema.parse(baseConfig()).compaction).toBeUndefined();
  });

  it('parseCompactionDefaults validates mode and thresholdTokens with 400s', () => {
    expect(parseCompactionDefaults({ mode: 'auto', thresholdTokens: 1_000 })).toEqual({ mode: 'auto', thresholdTokens: 1_000 });
    expect(parseCompactionDefaults({})).toEqual({});
    expect(statusOf(() => parseCompactionDefaults({ mode: 'inherit' }))).toBe(400);
    expect(statusOf(() => parseCompactionDefaults({ thresholdTokens: -1 }))).toBe(400);
    expect(statusOf(() => parseCompactionDefaults({ thresholdTokens: 1.5 }))).toBe(400);
    expect(statusOf(() => parseCompactionDefaults({ thresholdTokens: 100_000_001 }))).toBe(400);
    expect(statusOf(() => parseCompactionDefaults({ thresholdTokens: '1000' }))).toBe(400);
    expect(statusOf(() => parseCompactionDefaults([]))).toBe(400);
  });

  it('PUT persists compaction, exposes it via publicModelConfig / getPublicResponse / getCompactionDefaults', () => {
    const router = makeRouterForPersistence();
    router.updateConfig({ ...baseConfig(), compaction: { defaults: { mode: 'auto', thresholdTokens: 123_000 } } });
    expect(router['db'].getModelConfigRow().config.compaction).toEqual({ defaults: { mode: 'auto', thresholdTokens: 123_000 } });
    expect(router.getPublicResponse(true).config.compaction).toEqual({ defaults: { mode: 'auto', thresholdTokens: 123_000 } });
    expect(router.getCompactionDefaults()).toEqual({ mode: 'auto', thresholdTokens: 123_000 });
    expect(publicModelConfig(router['db'], true, undefined, () => false, () => false).config.compaction).toEqual({
      defaults: { mode: 'auto', thresholdTokens: 123_000 },
    });
  });

  it('a PUT without compaction keeps the stored defaults; compaction: null clears them', () => {
    const router = makeRouterForPersistence();
    router.updateConfig({ ...baseConfig(), compaction: { defaults: { thresholdTokens: 50_000 } } });
    router.updateConfig(baseConfig());
    expect(router.getCompactionDefaults()).toEqual({ thresholdTokens: 50_000 });
    router.updateConfig({ ...baseConfig(), compaction: null });
    expect(router.getCompactionDefaults()).toBeUndefined();
    expect(router['db'].getModelConfigRow().config.compaction).toBeUndefined();
  });

  it('PUT rejects an invalid compaction block with 400 and leaves the stored config untouched', () => {
    const router = makeRouterForPersistence();
    router.updateConfig(baseConfig());
    const revision = router['db'].getModelConfigRow().revision;
    expect(statusOf(() => router.updateConfig({ ...baseConfig(), compaction: { defaults: { mode: 'both' } } }))).toBe(400);
    expect(statusOf(() => router.updateConfig({ ...baseConfig(), compaction: { defaults: { thresholdTokens: -5 } } }))).toBe(400);
    expect(statusOf(() => router.updateConfig({ ...baseConfig(), compaction: 'manual' }))).toBe(400);
    expect(router['db'].getModelConfigRow().revision).toBe(revision);
  });

  it('updateCompactionDefaults merges a partial patch and honours null as clear', () => {
    const router = makeRouterForPersistence();
    router.updateConfig(baseConfig());
    const first = router.updateCompactionDefaults({ mode: 'auto', thresholdTokens: 123_000 });
    expect(first.config.compaction).toEqual({ defaults: { mode: 'auto', thresholdTokens: 123_000 } });
    router.updateCompactionDefaults({ thresholdTokens: 45_000 });
    expect(router.getCompactionDefaults()).toEqual({ mode: 'auto', thresholdTokens: 45_000 });
    router.updateCompactionDefaults({ thresholdTokens: null });
    expect(router.getCompactionDefaults()).toEqual({ mode: 'auto' });
    router.updateCompactionDefaults({ mode: null });
    expect(router.getCompactionDefaults()).toEqual({});
    expect(statusOf(() => router.updateCompactionDefaults({ thresholdTokens: -1 }))).toBe(400);
    expect(router.getCompactionDefaults()).toEqual({});
  });

  it('profile PATCH accepts "inherit" and keeps it through the public config', () => {
    const router = makeRouterForPersistence();
    router.updateConfig(baseConfig());
    const { profile, response } = router.updateProfileQuick('auto', { contextMode: 'inherit' });
    expect(profile.contextMode).toBe('inherit');
    expect(response.config.profiles.find((p) => p.id === 'auto')?.contextMode).toBe('inherit');
    expect(router.resolveCandidates('auto')[0]?.contextMode).toBe('auto');
    const { next } = patchModelProfile(baseConfig(), 'manual', { contextMode: 'inherit' });
    expect(next.contextMode).toBe('inherit');
  });
});

function makeRouterForPersistence() {
  return new ModelRouter(makeDb('persist-'));
}

describe('catalog context-window sync follows the effective mode', () => {
  const LIVE_WINDOW = 300_000;
  const windowsOf = (router: ModelRouter) =>
    Object.fromEntries(router['db'].getModelConfigRow().config.profiles.map((p) => [p.id, p.contextWindowTokens]));

  function makeSyncRouter(config: ModelRoutingConfig) {
    const fetchImpl = (async (url: string | URL) => {
      if (String(url).includes('/models')) {
        return new Response(
          JSON.stringify({
            data: ['m-inherit', 'm-legacy', 'm-auto', 'm-manual'].map((id) => ({ id, context_window: LIVE_WINDOW })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    const router = new ModelRouter(makeDb('sync-'), { fetchImpl });
    router.updateConfig(config);
    return router;
  }

  it('inherit profiles keep syncing the live context window while the global default is auto', async () => {
    const router = makeSyncRouter({ ...baseConfig(), compaction: { defaults: { mode: 'auto' } } });
    await router.syncCatalog({ providerId: 'prov', autoImportChatProfiles: false });
    expect(windowsOf(router)).toMatchObject({ inherit: LIVE_WINDOW, legacy: LIVE_WINDOW, auto: LIVE_WINDOW });
  });

  it('a global manual default stops inherit profiles from syncing; explicit auto still syncs and explicit manual never does', async () => {
    const router = makeSyncRouter({ ...baseConfig(), compaction: { defaults: { mode: 'manual' } } });
    await router.syncCatalog({ providerId: 'prov', autoImportChatProfiles: false });
    expect(windowsOf(router)).toMatchObject({ inherit: undefined, legacy: undefined, auto: LIVE_WINDOW, manual: undefined });
  });

  it('OLD GUARD: an explicit manual profile never syncs even with no global default', async () => {
    const router = makeSyncRouter(baseConfig());
    await router.syncCatalog({ providerId: 'prov', autoImportChatProfiles: false });
    expect(windowsOf(router)).toMatchObject({ inherit: LIVE_WINDOW, manual: undefined });
    expect(router['db'].getModelConfigRow().config.profiles.find((p) => p.id === 'manual')?.summaryThresholdTokens).toBe(30_000);
  });
});

describe('idle compaction scheduler shares the resolution', () => {
  function idleHandlers(router: unknown) {
    const scheduler = createIdleCompaction({
      db: { db: { open: true } },
      router,
      turns: { busy: () => false },
      toolSpills: {},
      observations: { lastMicroCompactionByAgent: new Map() },
      memoryExtractor: {},
      compactIfNeeded: vi.fn(),
      invalidateSentPrefixState: () => {},
      compactIdleWorkersForAgent: async () => 0,
    } as never);
    return (scheduler as unknown as {
      handlers: {
        getContextWindowTokens: (agentId: string) => number | null;
        getSummaryThresholdTokens: (agentId: string) => number | null;
      };
    }).handlers;
  }

  it('inherit + global manual disables idle compaction exactly like an explicit manual profile', () => {
    const handlers = idleHandlers({
      resolveCandidates: () => [{ contextMode: 'inherit', summaryThresholdTokens: 40_000, contextWindowTokens: 200_000 }],
      getCompactionDefaults: () => ({ mode: 'manual' }),
    });
    expect(handlers.getContextWindowTokens('a1')).toBeNull();
    expect(handlers.getSummaryThresholdTokens('a1')).toBeNull();
  });

  it('OLD GUARD: explicit auto ignores a global manual default and explicit manual ignores a global auto default', () => {
    const auto = idleHandlers({
      resolveCandidates: () => [{ contextMode: 'auto', summaryThresholdTokens: 40_000, contextWindowTokens: 200_000 }],
      getCompactionDefaults: () => ({ mode: 'manual' }),
    });
    expect(auto.getContextWindowTokens('a1')).toBe(200_000);
    expect(auto.getSummaryThresholdTokens('a1')).toBe(40_000);
    const manual = idleHandlers({
      resolveCandidates: () => [{ contextMode: 'manual', summaryThresholdTokens: 40_000, contextWindowTokens: 200_000 }],
      getCompactionDefaults: () => ({ mode: 'auto', thresholdTokens: 10_000 }),
    });
    expect(manual.getContextWindowTokens('a1')).toBeNull();
    expect(manual.getSummaryThresholdTokens('a1')).toBeNull();
  });

  it('inherit + global auto threshold reports the global threshold for a real router', () => {
    const router = new ModelRouter(makeDb('idle-'));
    router.updateConfig({ ...baseConfig(), compaction: { defaults: { mode: 'auto', thresholdTokens: 90_000 } } });
    const handlers = idleHandlers(router);
    expect(handlers.getContextWindowTokens('inherit')).toBe(200_000);
    expect(handlers.getSummaryThresholdTokens('inherit')).toBe(90_000);
  });
});

describe('window-scaled default compaction threshold (#721)', () => {
  it('scales defaultAutoCompactionThreshold as min(window * 0.75, window - 100K, 400K) and keeps 75% below 400K', () => {
    expect(defaultAutoCompactionThreshold()).toBe(96_000);
    expect(defaultAutoCompactionThreshold(0)).toBe(96_000);
    expect(defaultAutoCompactionThreshold(8_000)).toBe(6_000);
    expect(defaultAutoCompactionThreshold(128_000)).toBe(96_000);
    expect(defaultAutoCompactionThreshold(200_000)).toBe(150_000);
    expect(defaultAutoCompactionThreshold(256_000)).toBe(192_000);
    expect(defaultAutoCompactionThreshold(400_000)).toBe(300_000);
    expect(defaultAutoCompactionThreshold(512_000)).toBe(384_000);
    expect(defaultAutoCompactionThreshold(1_000_000)).toBe(400_000);
    expect(defaultAutoCompactionThreshold(1_048_576)).toBe(400_000);
    expect(defaultAutoCompactionThreshold(2_000_000)).toBe(400_000);
  });

  it('autoCompactionThreshold uses contextWindowTokens when summaryThresholdTokens is unset and honors explicit overrides', () => {
    expect(autoCompactionThreshold({ contextMode: 'auto', contextWindowTokens: 128_000 })).toBe(96_000);
    expect(autoCompactionThreshold({ contextMode: 'auto', contextWindowTokens: 200_000 })).toBe(150_000);
    expect(autoCompactionThreshold({ contextMode: 'auto', contextWindowTokens: 400_000 })).toBe(300_000);
    expect(autoCompactionThreshold({ contextMode: 'auto', contextWindowTokens: 1_000_000 })).toBe(400_000);
    expect(autoCompactionThreshold({ contextWindowTokens: 1_000_000 })).toBe(400_000);
    expect(autoCompactionThreshold({ contextMode: 'inherit', contextWindowTokens: 1_000_000 }, {})).toBe(400_000);

    // Explicit manual mode always disables automatic compaction even on large windows.
    expect(autoCompactionThreshold({ contextMode: 'manual', contextWindowTokens: 1_000_000 })).toBe(0);
    // Explicit profile threshold still wins over the formula.
    expect(autoCompactionThreshold({ contextMode: 'auto', contextWindowTokens: 1_000_000, summaryThresholdTokens: 600_000 })).toBe(600_000);
    expect(autoCompactionThreshold({ contextMode: 'auto', contextWindowTokens: 1_000_000, summaryThresholdTokens: 0 })).toBe(0);
    // Explicit global threshold wins for inherit profiles.
    expect(autoCompactionThreshold({ contextMode: 'inherit', contextWindowTokens: 1_000_000 }, { mode: 'auto', thresholdTokens: 500_000 })).toBe(500_000);
  });

  it('ModelRouter, listCatalog, patchModelProfile and quickConnectPreset derive 400K cap for 1M windows', () => {
    const db = makeDb('window-tier-');
    const router = new ModelRouter(db);
    router.updateConfig({
      version: 1,
      providers: [{ id: 'p', name: 'P', apiFormat: 'openai', baseUrl: 'https://llm.example/v1', apiKey: 'sk-test' }],
      profiles: [
        { id: 'p-128', name: '128k', providerId: 'p', model: 'm-128', contextWindowTokens: 128_000 },
        { id: 'p-200', name: '200k', providerId: 'p', model: 'm-200', contextWindowTokens: 200_000 },
        { id: 'p-400', name: '400k', providerId: 'p', model: 'm-400', contextWindowTokens: 400_000 },
        { id: 'p-1m', name: '1m', providerId: 'p', model: 'm-1m', contextWindowTokens: 1_000_000 },
        { id: 'p-1m-explicit', name: '1m-explicit', providerId: 'p', model: 'm-1m-exp', contextMode: 'auto', contextWindowTokens: 1_000_000, summaryThresholdTokens: 650_000 },
      ],
      defaultRoute: { profileId: 'p-1m', effort: 'default', fallbacks: [] },
      botRoutes: {
        'b-128': { profileId: 'p-128', effort: 'default', fallbacks: [] },
        'b-200': { profileId: 'p-200', effort: 'default', fallbacks: [] },
        'b-400': { profileId: 'p-400', effort: 'default', fallbacks: [] },
        'b-1m': { profileId: 'p-1m', effort: 'default', fallbacks: [] },
        'b-1m-exp': { profileId: 'p-1m-explicit', effort: 'default', fallbacks: [] },
      },
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });

    expect(router.resolveCandidates('b-128')[0]!.summaryThresholdTokens).toBe(96_000);
    expect(router.resolveCandidates('b-200')[0]!.summaryThresholdTokens).toBe(150_000);
    expect(router.resolveCandidates('b-400')[0]!.summaryThresholdTokens).toBe(300_000);
    expect(router.resolveCandidates('b-1m')[0]!.summaryThresholdTokens).toBe(400_000);
    expect(autoCompactionThreshold(router.resolveCandidates('b-1m')[0], router.getCompactionDefaults())).toBe(400_000);
    expect(router.resolveCandidates('b-1m-exp')[0]!.summaryThresholdTokens).toBe(650_000);

    const catalog = router.listCatalog().models;
    expect(catalog.find((m) => m.id === 'm-1m')).toMatchObject({ contextWindowTokens: 1_000_000, summaryThresholdTokens: 400_000 });
    expect(catalog.find((m) => m.id === 'm-400')).toMatchObject({ contextWindowTokens: 400_000, summaryThresholdTokens: 300_000 });

    const patched = patchModelProfile(db.getModelConfigRow().config, 'p-128', { contextWindowTokens: 1_000_000 });
    expect(patched.next.summaryThresholdTokens).toBe(400_000);

    // Preset quick-connect infers the model window and lets the formula derive 400K instead of hardcoding 96K.
    const presetDb = makeDb('preset-1m-');
    const connected = quickConnectPreset(presetDb, {
      presetId: 'gemini-free',
      apiKey: 'sk-gemini-test',
      models: ['gemini-2.5-pro'],
      setAsDefault: true,
    });
    const presetProf = presetDb.getModelConfigRow().config.profiles.find((p) => p.id === connected.profileId)!;
    expect(presetProf.contextWindowTokens).toBe(1_048_576);
    expect(presetProf.summaryThresholdTokens).toBeUndefined();
    const presetRouter = new ModelRouter(presetDb);
    const presetCand = presetRouter.resolveCandidates('bot-1')[0]!;
    expect(presetCand.contextWindowTokens).toBe(1_048_576);
    expect(presetCand.summaryThresholdTokens).toBe(400_000);
    expect(autoCompactionThreshold(presetCand, presetRouter.getCompactionDefaults())).toBe(400_000);
  });
});
