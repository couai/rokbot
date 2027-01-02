import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { startMockLlmServer, type MockLlmServerHandle } from '../benchmarks/mock-llm-server.js';
import { autoCompactionThreshold } from '../src/kernel/compaction.js';
import { inferModelContextWindow } from '../src/kernel/model-catalog.js';
import { resolveModelReference } from '../src/kernel/model-pricing.js';
import { referenceContextWindow } from '../src/kernel/providers/model-policy.js';
import { ModelRouter } from '../src/kernel/router.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { ADMIN_UI_SETUP_JS } from '../src/server/admin-ui-setup.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(prefix = 'issue-835-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDb(prefix = 'issue-835-db-'): HostDatabase {
  const db = new HostDatabase(makeTmpDir(prefix));
  cleanups.push(() => db.close());
  return db;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function adminLogin(baseUrl: string, password = 'test-password-123'): Promise<string> {
  const res = await fetch(`${baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

describe('Issue #835: context window resolution across wizard, aliases, routing, and compaction', () => {
  it('resolves known large-window aliases while keeping smaller models and unknown models conservative', () => {
    // Known large-window models with custom gateway/aggregator namespaces & aliases
    expect(resolveModelReference('opencode-go/deepseek-v4.1-flash').contextWindowTokens).toBe(1_048_576);
    expect(resolveModelReference('group/auto-deepseek-v4-1-flash').contextWindowTokens).toBe(1_048_576);
    expect(resolveModelReference('opencode-go/deepseek-v4-1-flash@latest').contextWindowTokens).toBe(1_048_576);
    expect(resolveModelReference('custom-gw/claude-opus-4-6:thinking').contextWindowTokens).toBe(1_000_000);
    expect(resolveModelReference('custom-gw/claude-4.6-sonnet').contextWindowTokens).toBe(1_000_000);
    expect(resolveModelReference('my-proxy/gpt-5.4').contextWindowTokens).toBe(1_050_000);
    expect(resolveModelReference('my-proxy/gemini-2.5-pro').contextWindowTokens).toBe(1_048_576);
    expect(resolveModelReference('bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0').contextWindowTokens).toBe(200_000);
    expect(referenceContextWindow('opencode-go/deepseek-v4.1-flash')?.contextWindowTokens).toBe(1_048_576);

    // Smaller-window variants must NOT be inflated by tail-stripping or greedy regexes
    expect(resolveModelReference('my-proxy/gpt-5.4-mini-2026-01-01').contextWindowTokens).toBe(400_000);
    expect(resolveModelReference('gpt-5-chat').contextWindowTokens).toBe(128_000);
    expect(resolveModelReference('gpt-5.1-chat').contextWindowTokens).toBe(128_000);
    expect(resolveModelReference('gpt-5.2-chat').contextWindowTokens).toBe(128_000);
    expect(resolveModelReference('gpt-5.3-chat').contextWindowTokens).toBe(128_000);
    expect(resolveModelReference('gemini-2.0-flash-thinking-exp').contextWindowTokens).toBe(32_768);
    expect(resolveModelReference('gemini-2.0-flash-thinking-exp-1219').contextWindowTokens).toBe(32_768);
    expect(resolveModelReference('gpt-4').contextWindowTokens).toBe(8_192);
    expect(resolveModelReference('gpt-4-32k').contextWindowTokens).toBe(32_768);
    expect(resolveModelReference('qwen3-8b').contextWindowTokens).toBe(32_768);
    expect(resolveModelReference('qwen3-32b-instruct').contextWindowTokens).toBe(32_768);

    // Unknown or explicit small-suffix synthetic models must NOT inflate via fuzzy substring matching
    const unknownCases = [
      'synthetic/unknown-model-v1',
      'my-turbo1-8k',
      'custom-gemini-8k',
      'custom-gpt-5-lite',
      'custom-claude-mini',
      'deepseek-v4-32k',
      'deepseek-v4-distill-7b',
      'gpt-5.4-32k',
      'qwen3-235b-8k',
    ];
    for (const modelId of unknownCases) {
      expect(resolveModelReference(modelId).contextWindowTokens, modelId).toBeUndefined();
      expect(referenceContextWindow(modelId), modelId).toBeNull();
      expect(inferModelContextWindow(modelId), modelId).toBe(128_000);
    }
  });

  it('heals existing profiles missing contextWindowTokens at routing time while preserving overrides, manual disabling, and provider limits', () => {
    const db = makeDb();
    const router = new ModelRouter(db);
    const provider = {
      id: 'prov-setup-custom',
      name: 'Custom',
      apiFormat: 'openai' as const,
      baseUrl: 'https://synthetic-gateway.example/v1',
      apiKey: 'sk-synthetic',
    };

    const resolveSingle = (
      profilePatch: Record<string, unknown>,
      providerPatch: Record<string, unknown> = {},
      compaction?: { defaults: { mode?: 'auto' | 'manual'; thresholdTokens?: number } },
    ) => {
      router.updateConfig({
        version: 1,
        providers: [{ ...provider, ...providerPatch }],
        profiles: [
          {
            id: 'prof-setup-custom',
            name: 'Custom · model',
            providerId: 'prov-setup-custom',
            model: 'opencode-go/deepseek-v4.1-flash',
            efforts: ['low', 'medium', 'high'],
            ...profilePatch,
          },
        ],
        defaultRoute: { profileId: 'prof-setup-custom', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
        ...(compaction ? { compaction } : {}),
      });
      const cand = router.resolveCandidates('main')[0]!;
      const catalogEntry = router.listCatalog().models[0]!;
      return { cand, catalogEntry, threshold: autoCompactionThreshold(cand, router.getCompactionDefaults()) };
    };

    // 1. Existing setup-created profile without contextWindowTokens resolves 1M + 400k compaction threshold
    const healed = resolveSingle({});
    expect(healed.cand.contextWindowTokens).toBe(1_048_576);
    expect(healed.cand.summaryThresholdTokens).toBe(400_000);
    expect(healed.threshold).toBe(400_000);
    expect(healed.catalogEntry.contextWindowTokens).toBe(1_048_576);
    expect(healed.catalogEntry.summaryThresholdTokens).toBe(400_000);

    // 2. Legacy 0/0 auto-detect sentinel also resolves 1M + 400k
    const autoPair = resolveSingle({ contextWindowTokens: 0, summaryThresholdTokens: 0 });
    expect(autoPair.cand.contextWindowTokens).toBe(1_048_576);
    expect(autoPair.threshold).toBe(400_000);

    // 3. Unknown model without contextWindowTokens conservatively falls back to 128k / 96k
    const unknown = resolveSingle({ model: 'synthetic-gw/custom-small-7b' });
    expect(unknown.cand.contextWindowTokens).toBe(128_000);
    expect(unknown.cand.summaryThresholdTokens).toBe(96_000);
    expect(unknown.threshold).toBe(96_000);

    // 4. Explicit profile contextWindowTokens overrides catalog
    const explicitWin = resolveSingle({ contextWindowTokens: 64_000 });
    expect(explicitWin.cand.contextWindowTokens).toBe(64_000);
    expect(explicitWin.cand.summaryThresholdTokens).toBe(48_000);
    expect(explicitWin.threshold).toBe(48_000);

    // 5. Explicit profile summaryThresholdTokens (in auto mode) overrides default 400k
    const explicitThreshold = resolveSingle({ contextMode: 'auto', summaryThresholdTokens: 50_000 });
    expect(explicitThreshold.cand.contextWindowTokens).toBe(1_048_576);
    expect(explicitThreshold.threshold).toBe(50_000);

    // 6. Manual disabling via contextMode: 'manual' keeps window accurate and disables auto compaction
    const manualMode = resolveSingle({ contextMode: 'manual' });
    expect(manualMode.cand.contextWindowTokens).toBe(1_048_576);
    expect(manualMode.cand.contextMode).toBe('manual');
    expect(manualMode.threshold).toBe(0);

    // 7. Manual disabling via auto + summaryThresholdTokens: 0 disables auto compaction
    const zeroThreshold = resolveSingle({ contextMode: 'auto', summaryThresholdTokens: 0 });
    expect(zeroThreshold.cand.contextWindowTokens).toBe(1_048_576);
    expect(zeroThreshold.threshold).toBe(0);

    // 8. Global compaction defaults (manual, or 350k auto without clamping to 96k)
    const globalManual = resolveSingle({ contextMode: 'inherit' }, {}, { defaults: { mode: 'manual' } });
    expect(globalManual.cand.contextWindowTokens).toBe(1_048_576);
    expect(globalManual.threshold).toBe(0);

    const globalAuto350k = resolveSingle({ contextMode: 'inherit' }, {}, { defaults: { mode: 'auto', thresholdTokens: 350_000 } });
    expect(globalAuto350k.cand.contextWindowTokens).toBe(1_048_576);
    expect(globalAuto350k.cand.summaryThresholdTokens).toBe(350_000);
    expect(globalAuto350k.threshold).toBe(350_000);

    // 9. Provider limits (per-model, provider default, and synced catalog) override builtin catalog
    // Note: updateConfig without `compaction` keeps stored `compaction`; clear explicitly for clean baseline
    router.updateCompactionDefaults({ mode: null, thresholdTokens: null });
    const provPerModel = resolveSingle(
      { contextMode: 'inherit' },
      { modelContextWindows: { 'opencode-go/deepseek-v4.1-flash': 200_000 } },
    );
    expect(provPerModel.cand.contextWindowTokens).toBe(200_000);
    expect(provPerModel.threshold).toBe(150_000);

    const provDefault = resolveSingle(
      { contextMode: 'inherit' },
      { modelContextWindows: null, defaultContextWindowTokens: 256_000 },
    );
    expect(provDefault.cand.contextWindowTokens).toBe(256_000);
    expect(provDefault.threshold).toBe(192_000);

    // 10. Synced provider catalog reporting a lower limit (128k) overrides builtin 1M
    const syncedRouterDb = makeDb('issue-835-synced-limit-');
    syncedRouterDb.setJsonScope('model_catalog_synced_v2', {
      'prov-setup-custom': {
        models: [
          {
            id: 'opencode-go/deepseek-v4.1-flash',
            displayName: 'DeepSeek v4.1 Flash',
            modality: 'chat',
            contextWindowTokens: 128_000,
            source: 'live',
          },
        ],
        syncedAtMs: Date.now(),
        source: 'live',
      },
    });
    const syncedRouter = new ModelRouter(syncedRouterDb);
    syncedRouter.updateConfig({
      version: 1,
      providers: [provider],
      profiles: [
        {
          id: 'prof-setup-custom',
          name: 'Custom · model',
          providerId: 'prov-setup-custom',
          model: 'opencode-go/deepseek-v4.1-flash',
        },
      ],
      defaultRoute: { profileId: 'prof-setup-custom', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    });
    const syncedLimited = syncedRouter.resolveCandidates('main')[0]!;
    expect(syncedLimited.contextWindowTokens).toBe(128_000);
    expect(syncedLimited.summaryThresholdTokens).toBe(96_000);

    // 11. Runtime observed ceiling clamps effectiveCtx and threshold
    const candBeforeCeiling = router.resolveCandidates('main')[0]!;
    router.recordObservedContextCeiling(
      candBeforeCeiling,
      'maximum context length is 163840 tokens',
      undefined,
      Date.now(),
    );
    const clamped = router.resolveCandidates('main')[0]!;
    expect(clamped.contextWindowTokens).toBe(163_840);
    expect(clamped.summaryThresholdTokens).toBeLessThan(163_840);
  });

  it('first-run setup wizard resolves contextWindowTokens & threshold via pricing lookup and skips inflating unknown models', async () => {
    const dataDir = makeTmpDir('issue-835-wizard-');
    const prevSync = process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
    process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = '1';
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    cleanups.push(async () => {
      await server.stop();
      if (prevSync === undefined) delete process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
      else process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = prevSync;
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'test-password-123' });
    await server.start(false);

    const cookie = await adminLogin(server.url);
    const headers = { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' };

    const runWizardSave = async (modelId: string) => {
      const elements = new Map<string, Record<string, unknown>>();
      const getEl = (id: string) => {
        if (!elements.has(id)) elements.set(id, { id, value: '', textContent: '', disabled: false });
        return elements.get(id)!;
      };
      getEl('setupModelBaseUrl').value = 'https://synthetic-gateway.example/v1';
      getEl('setupModelId').value = modelId;
      getEl('setupModelFormat').value = 'openai';
      getEl('setupModelApiKey').value = 'sk-synthetic-key';

      const sandbox: Record<string, unknown> = {
        PROVIDER_PRESETS: [{ id: 'custom', label: 'Custom', baseUrl: '', apiFormat: 'openai', defaultModel: '' }],
        state: { initialized: false, setupStep: 2, modelResp: null },
        document: {
          getElementById: (id: string) => getEl(id),
          querySelectorAll: () => [],
        },
        api: async (sub: string, init?: { method?: string; body?: string }) => {
          const resp = await fetch(`${server.url}/admin/api${sub}`, {
            method: init?.method ?? 'GET',
            headers,
            ...(init?.body ? { body: init.body } : {}),
          });
          return resp.json();
        },
        t: (_zh: string, en: string) => en,
        esc: (s: unknown) => String(s ?? ''),
        toast: () => {},
        render: () => {},
        RokBotSvg: { icon: () => '', livingLogo: () => '', botAvatar: () => '', qrSvg: () => '' },
        langSelectHtml: () => '',
        switchHtml: () => '',
        effectiveTheme: () => 'light',
        toggleTheme: () => {},
        setLang: () => {},
        navigate: () => {},
        window: { location: { origin: server.url } },
      };

      vm.runInNewContext(`${ADMIN_UI_SETUP_JS}\n_setupDraft.presetId = 'custom';\nbindSetupWizardEvents();`, sandbox);
      const onclick = getEl('setupSaveModelBtn').onclick as () => Promise<void>;
      await onclick();
      return (sandbox.state as { modelResp: { config: { profiles: Array<Record<string, unknown>> } } }).modelResp;
    };

    const largeRes = await runWizardSave('opencode-go/deepseek-v4.1-flash');
    const largeProf = largeRes.config.profiles.find((p) => p.id === 'prof-setup-custom')!;
    expect(largeProf.contextWindowTokens).toBe(1_048_576);
    expect(largeProf.summaryThresholdTokens).toBe(400_000);
    expect(largeProf.efforts).toEqual(['default', 'none', 'low', 'high', 'max']);

    const unknownRes = await runWizardSave('synthetic-gw/unknown-model-x');
    const unknownProf = unknownRes.config.profiles.find((p) => p.id === 'prof-setup-custom')!;
    expect(unknownProf.contextWindowTokens).toBeUndefined();
    expect(unknownProf.summaryThresholdTokens).toBeUndefined();
    expect(server.router.resolveCandidates('main')[0]!.contextWindowTokens).toBe(128_000);
  });

  it('prevents premature 96k compaction on a 1M setup profile, and aligns apply-default, custom-model, and /local/model/summary', async () => {
    const dataDir = makeTmpDir('issue-835-e2e-');
    const prevSync = process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
    process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = '1';
    const mockLlm: MockLlmServerHandle = await startMockLlmServer();
    const server: HostServer = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    cleanups.push(async () => {
      await server.stop();
      await mockLlm.close();
      if (prevSync === undefined) delete process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
      else process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = prevSync;
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'test-password-123' });
    await server.start(false);

    // Seed an existing setup profile without contextWindowTokens (exact issue #835 shape)
    server.db.saveModelConfig({
      version: 1,
      providers: [
        {
          id: 'prov-setup-custom',
          name: 'Custom',
          apiFormat: 'openai',
          baseUrl: mockLlm.url,
          apiKey: 'sk-synthetic',
        },
      ],
      profiles: [
        {
          id: 'prof-setup-custom',
          name: 'Custom · opencode-go/deepseek-v4.1-flash',
          providerId: 'prov-setup-custom',
          model: 'opencode-go/deepseek-v4.1-flash',
          efforts: ['low', 'medium', 'high'],
        },
      ],
      defaultRoute: { profileId: 'prof-setup-custom', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    });
    server.router.reloadFromDb();

    // Seed synthetic long history (~110k tokens > 96k legacy threshold, well below 400k)
    const bigTurn = 'word '.repeat(5_500);
    for (let i = 0; i < 20; i++) {
      server.db.appendTranscriptEntry('main', {
        kind: 'message',
        id: `hist-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: bigTurn,
        timestampMs: Date.now(),
      });
    }

    const inspected = server.kernel.inspectContext('main');
    expect(inspected.contextWindowTokens).toBe(1_048_576);
    expect(inspected.compaction.thresholdTokens).toBe(400_000);

    mockLlm.setScript(() => ({ text: 'Continuing conversation without premature compaction.' }));
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Keep going', clientNonce: 'n-835' });
    await server.kernel.drainAgent('main');
    expect(server.db.getLatestActiveCompaction('main')).toBeNull();

    // /local/model/summary reflects the resolved 1M context window for the missing-window profile
    const localToken = server.auth.login(
      {
        deviceName: 'SyntheticDev',
        platform: 'desktop',
        clientDeviceId: 'syn-835',
        username: 'admin',
        password: 'test-password-123',
      },
      server.url,
    ).token;
    const localSummaryRes = await fetch(`${server.url}/local/model/summary`, {
      headers: { Authorization: `Bearer ${localToken}` },
    });
    expect(localSummaryRes.status).toBe(200);
    const localSummaryJson = (await localSummaryRes.json()) as {
      profiles: Array<{ id: string; contextWindowTokens?: number }>;
    };
    expect(localSummaryJson.profiles.find((p) => p.id === 'prof-setup-custom')?.contextWindowTokens).toBe(1_048_576);

    const cookie = await adminLogin(server.url);

    // apply-default without prior catalog sync resolves builtin 1M window & 400k compaction cap
    const authHeaders = { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' };
    const applyRes = await fetch(`${server.url}/admin/api/model/providers/prov-setup-custom/apply-default`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ target: 'chat', model: 'custom-gw/claude-opus-4-6' }),
    });
    expect(applyRes.status).toBe(200);
    const applyJson = (await applyRes.json()) as {
      profileId: string;
      config: { profiles: Array<{ id: string; contextWindowTokens?: number; summaryThresholdTokens?: number }> };
    };
    const appliedProf = applyJson.config.profiles.find((p) => p.id === applyJson.profileId)!;
    expect(appliedProf.contextWindowTokens).toBe(1_000_000);
    expect(appliedProf.summaryThresholdTokens).toBe(400_000);

    // custom-model without contextWindowTokens resolves known large-window model (not hardcoded 128k)
    const customRes = await fetch(`${server.url}/admin/api/model/providers/prov-setup-custom/custom-model`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ model: 'my-gw/gpt-5.4', modality: 'chat', enableProfile: true }),
    });
    expect(customRes.status).toBe(200);
    const customJson = (await customRes.json()) as {
      entry: { contextWindowTokens?: number };
      profileCreated?: { contextWindowTokens?: number; summaryThresholdTokens?: number };
    };
    expect(customJson.entry.contextWindowTokens).toBe(1_050_000);
    expect(customJson.profileCreated?.contextWindowTokens).toBe(1_050_000);
    expect(customJson.profileCreated?.summaryThresholdTokens).toBe(400_000);

    // Admin HTML custom picker item no longer hardcodes data-mp-enable-ctx="128000"
    expect(ADMIN_HTML).not.toContain('data-mp-enable-ctx="128000"');
  });
});
