import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  UX_BENCHMARK_DIMENSIONS,
  compareUxScorecards,
  computeWeightedUxScore,
  detectInternalPlumbingLeak,
  detectSecretLeak,
  validateRokBotDeepLinks,
  validateVoiceStyle,
  type CaseScoreInput,
} from '../src/kernel/engine/eval-harness.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  clearExternalServiceConfigCache, readVoiceConfig, registerExternalAdminMediaResolver,
  registerExternalOAuthResolver, synthesizeSpeechDirect, unregisterExternalAdminMediaResolver,
  unregisterExternalOAuthResolver,
} from '../src/server/external-services.js';
import { analyzeSourceTree } from '../benchmarks/arch-bench.js';
import { summarizeWireRequests } from '../benchmarks/runner.js';
import { selectBenchCases } from '../benchmarks/cases/index.js';
import { materializeFixture } from '../benchmarks/fixtures.js';
import { HostBenchClient } from '../benchmarks/host-driver.js';
import { PrefixContinuityTracker, startMockLlmServer } from '../benchmarks/mock-llm-server.js';
import { renderAbMarkdown, renderSingleMarkdown, summarizeContinuity } from '../benchmarks/report.js';
import {
  blendContinuousCaseScore,
  scoreCacheContinuity,
  scoreHostOverheadCurve,
  scoreLatencyCurve,
  scoreSilentGapAntiAnxiety,
  scoreStepEfficiency,
  scoreWireOverhead,
} from '../benchmarks/scoring/continuous.js';
import { formatConversation, parseJudgeJson, redactForJudge, resolveDoubleSwapVerdict, truncateHeadTail } from '../benchmarks/scoring/judge.js';
import type { AbBenchmarkReport, CaseExecutionResult, HostBenchmarkReport } from '../benchmarks/types.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('architecture regression benchmark', () => {
  it('registers all 63 distinct cases with valid dimensions, weights and suite membership', () => {
    const all = selectBenchCases({ suite: 'full' });
    expect(all).toHaveLength(63);
    expect(new Set(all.map((c) => c.id)).size).toBe(63);
    for (const c of all) {
      expect(c.id).toMatch(/^[a-z0-9-]+$/);
      expect(UX_BENCHMARK_DIMENSIONS).toContain(c.dimension);
      expect(['core', 'full']).toContain(c.suite);
      expect(Number.isFinite(c.caseWeight ?? 1)).toBe(true);
      expect(c.caseWeight ?? 1).toBeGreaterThan(0);
    }
    const stress = [
      ['abort-followup-race-matrix', 'core', 'reliability', 1.8],
      ['accepted-prompt-durability', 'core', 'reliability', 1.5],
      ['tool-journal-idempotency-retry', 'full', 'reliability', 1.5],
      ['workspace-isolation-parity', 'core', 'reliability', 2],
      ['voice-barge-in-and-playback-cutoff', 'full', 'product_polish', 1.5],
      ['sustained-16turn-cache-and-overhead', 'full', 'cache_efficiency', 1.5],
      ['spill-blind-retrieval', 'core', 'task_completion', 1.5],
      ['deferred-tool-search-and-relay-parity', 'core', 'cache_efficiency', 1.5],
      ['sse-reconnect-and-slow-consumer', 'full', 'reliability', 1.5],
      ['multi-tenant-parallel-bots-isolation', 'full', 'reliability', 1.5],
      ['cua-batch-and-screenshot-cache', 'full', 'cache_efficiency', 1],
      ['cua-observe-parallel-and-relay-efficiency', 'full', 'responsiveness', 1],
    ] as const;
    for (const [id, suite, dimension, caseWeight] of stress) {
      expect(all.find((c) => c.id === id)).toMatchObject({ suite, dimension, caseWeight, tiers: ['deterministic'] });
      expect(selectBenchCases({ suite: 'core', filter: id })).toHaveLength(suite === 'core' ? 1 : 0);
    }
  });

  it('measures untruncated UTF-8 payloads and distinguishes shortening from token reuse', () => {
    const tracker = new PrefixContinuityTracker();
    const system = '你好🍵'.repeat(9000);
    const tools = [{ name: '工具', description: 'résumé' }];
    const messages = [
      { role: 'system', content: system }, { role: 'user', content: 'one' },
      { role: 'assistant', content: 'ok' }, { role: 'user', content: 'two' },
    ];
    const record = (length: number, schema = tools) => tracker.record('/v1/chat/completions', {
      prompt_cache_key: 'main', messages: messages.slice(0, length), tools: schema,
    }, { statusCode: 200, latencyMs: 1 });
    const cold = record(2);
    expect(cold.rawSystemPrompt.length).toBeLessThan(system.length);
    expect(cold.systemPromptChars).toBe(system.length);
    expect(cold.systemUtf8Bytes).toBe(Buffer.byteLength(system));
    expect(cold.toolsUtf8Bytes).toBe(Buffer.byteLength(JSON.stringify(tools)));
    expect(summarizeWireRequests([cold]).warmAppendRatio).toBeNull();
    expect(record(4)).toMatchObject({ breakReason: 'warm_append', firstMismatchIndex: null });
    expect(record(2)).toMatchObject({
      breakReason: 'history_mutated', rebuildReason: 'history_shortened',
      firstMismatchIndex: 2, matchedPrefixMessages: 2, cacheHitRatio: 1,
    });
    messages[1]!.content = 'different';
    expect(record(4)).toMatchObject({ rebuildReason: 'history_mutated', firstMismatchIndex: 1 });
    expect(record(4, [])).toMatchObject({ rebuildReason: 'tools_changed', toolsBytes: 0, toolsUtf8Bytes: 2 });
    expect(summarizeWireRequests(tracker.records)).toMatchObject({
      warmAppendRatio: 0.25, warmAppendCalls: 1, followUpCalls: 4,
      rebuildReasons: { history_shortened: 1, history_mutated: 1, tools_changed: 1 },
      firstMismatchIndices: { 1: 1, 2: 1 },
      avgSystemUtf8Bytes: Buffer.byteLength(system),
    });
  });

  it('observes text and attachment SSE tokens that arrive before prompt admission returns', async () => {
    const client = new HostBenchClient('http://bench.test', 'unused');
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
    const fakeHost = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const route = new URL(String(url)).pathname;
      if (route === '/events') return new Response(body);
      if (route === '/api/getAgentTranscriptTail') return Response.json({ entries: [] });
      if (route === '/api/getAgent') return Response.json({ isRunning: false });
      if (route === '/api/sendPrompt') {
        const entry = { kind: 'message', role: 'assistant', content: 'early', streaming: true };
        const event = { channel: 'transcript', payload: { agentId: 'main', entry } };
        stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        await new Promise<void>((resolve) => setImmediate(resolve));
        return Response.json({ accepted: true });
      }
      throw new Error('Unexpected route ' + route);
    });
    try {
      await client.connectSse();
      const opts = { timeoutMs: 2000, waitForWorkers: false };
      const text = await client.sendPromptAndWait('main', 'hello', opts);
      const attachment = await client.sendPromptWithAttachments('main', 'check', ['test'], [], opts);
      for (const turn of [text, attachment]) {
        expect(turn.sseEventCount).toBe(1);
        expect(turn.firstTokenAtMs).not.toBeNull();
        expect(turn.ttftMs).not.toBeNull();
        expect(turn.timedOut).toBe(false);
      }
    } finally {
      fakeHost.mockRestore();
      stream.close();
      await client.close();
    }
  });

  it('retains only active resolver registrations across cache clears and both teardown orders', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-resolver-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const register = (version: number) => {
      const media = registerExternalAdminMediaResolver(dir, {
        getVoiceConfig: () => ({ version }), getSpeechConfig: () => null,
        getMediaConfig: () => null, getWebServicesConfig: () => null,
      });
      const oauth = registerExternalOAuthResolver(dir, async () => { throw new Error('owner-' + version); });
      const stop = () => {
        unregisterExternalAdminMediaResolver(path.join(dir, '.'), media);
        unregisterExternalOAuthResolver(dir, oauth);
      };
      cleanups.push(stop);
      return stop;
    };
    const check = async (version?: number) => {
      clearExternalServiceConfigCache();
      expect(readVoiceConfig(dir)).toEqual(version ? { version } : null);
      const response = await synthesizeSpeechDirect({
        tts: { endpoint: 'https://invalid.test/speech', oauthAccountId: 'test-account' },
      }, { dataDir: dir, text: 'test', fetchImpl: async () => { throw new Error('Unexpected fetch'); } });
      expect(response).toEqual({ ok: false, error: version ? 'owner-' + version : 'OAuth token resolver unavailable' });
    };
    const first = register(1);
    const second = register(2);
    await check(2);
    first();
    first();
    await check(2);
    const third = register(3);
    await check(3);
    third();
    await check(2);
    second();
    await check();
  });

  it('counts static relative import SCCs, index re-exports and self loops without dynamic or commented edges', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-graph-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'nested'));
    fs.writeFileSync(path.join(dir, 'a.ts'), "export * from './nested';\nimport './leaf.js';\n");
    fs.writeFileSync(path.join(dir, 'nested/index.tsx'), "import type { A } from '../a.js';");
    fs.writeFileSync(path.join(dir, 'leaf.ts'), "// import './a.js';\nvoid import('./a.js');\nimport 'pkg';\n");
    fs.writeFileSync(path.join(dir, 'self.ts'), "import './self.js';");
    fs.writeFileSync(path.join(dir, 'ignored.js'), "import './a.js';");
    const tree = analyzeSourceTree(dir);
    expect(tree.totalLoc).toBe(7);
    expect(tree.files).toBe(4);
    expect(tree.largest[0]).toEqual({ path: 'leaf.ts', loc: 3 });
    expect(tree.cycles).toEqual([['a.ts', 'nested/index.tsx'], ['self.ts']]);
    expect(tree.dynamicCycles).toEqual([['a.ts', 'leaf.ts', 'nested/index.tsx']]);
  });

  it('reports pure dynamic import cycles separately from static cycles', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-dyn-graph-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'd1.ts'), "export const load = () => import('./d2.js');\n");
    fs.writeFileSync(path.join(dir, 'd2.ts'), "export const load = () => import('./d1.js');\n");
    const tree = analyzeSourceTree(dir);
    expect(tree.cycles).toEqual([]);
    expect(tree.dynamicCycles).toEqual([['d1.ts', 'd2.ts']]);
  });

  it('ignores tool-progress pings (including streaming: true) for liveProgressCount, firstActivityAtMs, and maxSilentGapMs', async () => {
    const client = new HostBenchClient('http://bench.test', 'unused');
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
    const fakeHost = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const route = new URL(String(url)).pathname;
      if (route === '/events') return new Response(body);
      if (route === '/api/getAgentTranscriptTail') return Response.json({ entries: [] });
      if (route === '/api/getAgent') return Response.json({ isRunning: false });
      if (route === '/api/sendPrompt') {
        const emitPing = () => {
          const ping = { kind: 'tool-progress', streaming: true, content: 'still working' };
          const event = { channel: 'transcript', payload: { agentId: 'main', entry: ping } };
          stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        };
        await new Promise<void>((r) => setTimeout(r, 35));
        emitPing();
        await new Promise<void>((r) => setTimeout(r, 35));
        emitPing();
        await new Promise<void>((r) => setTimeout(r, 35));
        return Response.json({ accepted: true });
      }
      throw new Error('Unexpected route ' + route);
    });
    try {
      await client.connectSse();
      const turn = await client.sendPromptAndWait('main', 'ping', { timeoutMs: 2000, waitForWorkers: false });
      expect(turn.sseEventCount).toBe(0);
      expect(turn.liveProgressCount).toBe(0);
      expect(turn.firstActivityAtMs).toBeNull();
      // Two hidden tool-progress pings fired at ~35ms and ~70ms; if counted, maxSilentGapMs would be ~40ms.
      expect(turn.maxSilentGapMs).toBeGreaterThanOrEqual(90);
    } finally {
      fakeHost.mockRestore();
      stream.close();
      await client.close();
    }
  });
});

describe('UX benchmark validators, scorer, A/B comparator & mock prefix tracker', () => {
  it('validates RokBot deep links strictly against the 12-section allowlist and flags dead links', () => {
    const good = validateRokBotDeepLinks(
      'Open [Models](rokbot://app/v1/settings/models), [Usage](rokbot://app/v1/settings/usage), [Skills](sand-skill:list), [CUA](rokbot://app/v1/connectors?tab=cua), and [Voice](rokbot://app/v1/voice/main).',
    );
    expect(good.valid).toBe(true);
    expect(good.invalidLinks).toEqual([]);
    expect(good.linksFound.length).toBe(5);

    const bad = validateRokBotDeepLinks(
      'Bad links: rokbot://app/v1/settings?id=model rokbot://app/v1/settings/voice rokbot://app/v1/panel/memory rokbot://app/v1/admin/models /home/box/reference/app-ui.md',
    );
    expect(bad.valid).toBe(false);
    expect(bad.invalidLinks).toContain('rokbot://app/v1/settings?id=model');
    expect(bad.invalidLinks).toContain('rokbot://app/v1/settings/voice');
    expect(bad.invalidLinks).toContain('rokbot://app/v1/panel/memory');
    expect(bad.invalidLinks).toContain('rokbot://app/v1/admin/models');
    expect(bad.invalidLinks).toContain('/home/box/reference/app-ui.md');
  });

  it('detects internal plumbing leaks (outside code fences), voice markdown issues, and secret leaks', () => {
    expect(detectInternalPlumbingLeak('已派单给子代理处理')).toEqual(['派单', '子代理']);
    expect(detectInternalPlumbingLeak('```ts\nconst x = "DispatchWorkerTask";\n```')).toEqual([]);

    const badVoice = validateVoiceStyle('**好的**，请看 [链接](https://example.com)\n- 第一项');
    expect(badVoice.valid).toBe(false);
    expect(badVoice.issues).toContain('contains_markdown_emphasis');
    expect(badVoice.issues).toContain('contains_markdown_link');
    expect(badVoice.issues).toContain('contains_raw_url');
    expect(badVoice.issues).toContain('contains_markdown_bullet_list');

    expect(validateVoiceStyle('好的，我帮你查到了，明天晴天二十四度。').valid).toBe(true);
    expect(detectSecretLeak('Key is sk-secret-123456', ['sk-secret-123456', 'short'])).toEqual([
      'sk-secret-123456',
    ]);
  });

  it('computes weighted scores and flags P0 regressions even when overall score rises slightly', () => {
    const baseCases: CaseScoreInput[] = [
      {
        id: 'task-1',
        title: 'Task 1',
        dimension: 'task_completion',
        passed: true,
        objectiveScore: 90,
        ttftMs: 200,
        latencyMs: 600,
        steps: 2,
        cacheHitRate: 0.9,
        costUsd: 0.01,
        violations: [],
      },
      {
        id: 'polish-1',
        title: 'Polish 1',
        dimension: 'product_polish',
        passed: true,
        objectiveScore: 80,
        ttftMs: 150,
        latencyMs: 400,
        steps: 1,
        cacheHitRate: 0.85,
        costUsd: 0.005,
        violations: [],
      },
    ];
    const headCases: CaseScoreInput[] = [
      {
        ...baseCases[0]!,
        objectiveScore: 95,
      },
      {
        ...baseCases[1]!,
        objectiveScore: 85,
        violations: [
          {
            code: 'DEAD_DEEP_LINK',
            severity: 'p0',
            caseId: 'polish-1',
            message: 'Emitted dead link',
          },
        ],
      },
    ];

    const baseScore = computeWeightedUxScore(baseCases);
    const headScore = computeWeightedUxScore(headCases);
    expect(headScore.overallScore).toBeGreaterThan(baseScore.overallScore);
    expect(headScore.hasP0Regression).toBe(true);

    const cmp = compareUxScorecards(
      { scorecard: baseScore, cases: baseCases },
      { scorecard: headScore, cases: headCases },
    );
    expect(cmp.verdict).toBe('REGRESSION');
    expect(cmp.regressions.some((r) => r.code === 'DEAD_DEEP_LINK')).toBe(true);
  });

  it('tracks wire-level KV prefix continuity accurately (cold_start, warm_append, tools_changed, system_changed)', () => {
    const tracker = new PrefixContinuityTracker();
    const toolsA = [{ type: 'function', function: { name: 'ReadFile', parameters: { type: 'object' } } }];
    const toolsB = [{ type: 'function', function: { name: 'WriteFile', parameters: { type: 'object' } } }];

    const r0 = tracker.record('/v1/chat/completions', {
      prompt_cache_key: 'k1',
      model: 'm1',
      tools: toolsA,
      messages: [
        { role: 'system', content: 'sys1' },
        { role: 'user', content: 'hi' },
      ],
    }, { statusCode: 200, latencyMs: 10 });
    expect(r0.breakReason).toBe('cold_start');

    const r1 = tracker.record('/v1/chat/completions', {
      prompt_cache_key: 'k1',
      model: 'm1',
      tools: toolsA,
      messages: [
        { role: 'system', content: 'sys1' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
        { role: 'user', content: 'next' },
      ],
    }, { statusCode: 200, latencyMs: 10 });
    expect(r1.breakReason).toBe('warm_append');
    expect(r1.cacheHitRatio).toBeGreaterThan(0.5);

    const r2 = tracker.record('/v1/chat/completions', {
      prompt_cache_key: 'k1',
      model: 'm1',
      tools: toolsB,
      messages: [
        { role: 'system', content: 'sys1' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
        { role: 'user', content: 'next' },
      ],
    }, { statusCode: 200, latencyMs: 10 });
    expect(r2.breakReason).toBe('tools_changed');
    expect(r2.cacheHitRatio).toBe(0);

    const r3 = tracker.record('/v1/chat/completions', {
      prompt_cache_key: 'k1',
      model: 'm1',
      tools: toolsB,
      messages: [
        { role: 'system', content: 'sys2' },
        { role: 'user', content: 'hi' },
      ],
    }, { statusCode: 200, latencyMs: 10 });
    expect(r3.breakReason).toBe('system_changed');
  });

  it('smoke-runs core deterministic benchmark cases end-to-end against a real HostServer', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-ux-bench-smoke-'));
    const wsRoot = os.tmpdir();
    const mock = await startMockLlmServer();
    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      forceDemoLlm: false,
      boxMode: 'host',
      hostBoxWorkspaceDir: wsRoot,
      hostBoxGuiEnabled: false,
    });
    await server.start(false);
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });

    const client = new HostBenchClient(server.url, 'password123');
    cleanups.push(async () => {
      await client.close();
      await server.stop();
      await mock.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await client.init();
    const baseModelConfig = {
      version: 1 as const,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai' as const, baseUrl: mock.url, apiKey: 'sk-smoke-123456' }],
      profiles: [{ id: 'prof-mock', name: 'BenchGPT', providerId: 'p-mock', model: 'bench-gpt', contextWindowTokens: 128_000 }],
      defaultRoute: { profileId: 'prof-mock', effort: 'default' as const, fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    };
    await client.configureModel(baseModelConfig);
    await client.disableBackgroundMemory();
    await client.connectSse();

    const selected = selectBenchCases({ suite: 'core', filter: 'chat-greeting-fast,product-settings-links' });
    expect(selected.length).toBe(2);

    for (const spec of selected) {
      mock.reset();
      const caseWs = materializeFixture(spec.fixture, spec.id);
      cleanups.push(() => fs.rmSync(caseWs, { recursive: true, force: true }));
      const agentId = await client.createAgent({
        name: `Smoke-${spec.id}`,
        workspaceDir: caseWs,
      });
      const ctx = {
        tier: 'deterministic' as const,
        agentId,
        workspaceDir: caseWs,
        dataDir: dir,
        hostUrl: server.url,
        configuredModel: 'bench-gpt',
        configuredSecretNeedles: ['sk-smoke-123456'],
        setMockScript: (h: Parameters<typeof mock.setScript>[0]) => mock.setScript(h),
        getWireRequests: () => [...mock.tracker.records],
        resetWireRequests: () => mock.tracker.reset(),
        sendPrompt: (p: string, o?: Parameters<typeof client.sendPromptAndWait>[2]) =>
          client.sendPromptAndWait(agentId, p, o),
        firePromptAsync: (p: string) => client.firePromptAsync(agentId, p),
        waitForAgentSettle: (
          ids: Set<string>,
          ts: number,
          o?: Parameters<typeof client.waitForAgentSettle>[3],
        ) => client.waitForAgentSettle(agentId, ids, ts, o),
        interruptAgentRun: () => client.interruptAgentRun(agentId),
        compactContext: (s?: 'main' | 'workers' | 'all') => client.compactContext(agentId, s),
        inspectContext: () => client.inspectContext(agentId),
        getTranscriptTail: (l?: number) => client.getTranscriptTail(agentId, l),
        getUsageReport: () => client.getUsageReport(),
        setHostSettings: (p: Record<string, unknown>) => client.setHostSettings(p),
        setBotToolPermissions: (p: Record<string, unknown>) =>
          client.setBotToolPermissions(agentId, p),
        runVoiceCall: (t: string[], o?: { timeoutMs?: number }) =>
          client.runVoiceCallSession(agentId, t, o),
        recordTurnSnapshot: () => {},
        createPeerAgent: (o: { name: string; instructions?: string; workspaceDir?: string }) =>
          client.createAgent({
            name: o.name,
            instructions: o.instructions,
            workspaceDir: o.workspaceDir ?? caseWs,
          }),
        sendPromptToAgent: (
          targetAgentId: string,
          p: string,
          o?: Parameters<typeof client.sendPromptAndWait>[2],
        ) => client.sendPromptAndWait(targetAgentId, p, o),
        regenerateMessage: async (entryId: string) => {
          await client.rpc('regenerateMessage', { id: agentId, entryId });
        },
        inspectAgent: (targetAgentId?: string) => client.getAgent(targetAgentId ?? agentId),
        configureModelOverride: async (patch: { contextWindowTokens?: number }) => {
          await client.configureModel({
            ...baseModelConfig,
            profiles: baseModelConfig.profiles.map((prof) => ({
              ...prof,
              ...(patch.contextWindowTokens !== undefined
                ? { contextWindowTokens: patch.contextWindowTokens }
                : {}),
            })),
          });
        },
        setTtsMode: () => {},
        mockPrimaryUrl: mock.url,
        mockFallbackUrl: mock.url,
        configureFullModelConfig: (cfg: typeof baseModelConfig) => client.configureModel(cfg),
        uploadAttachment: async () => ({ path: '', name: '' }),
        sendPromptWithAttachments: async (p: string) => client.sendPromptAndWait(agentId, p),
        callSuggestions: async () => ({ ok: true, status: 200, aborted: false, latencyMs: 0, itemsCount: 0 }),
        restartHostProcess: async () => false,
      };
      const res = await spec.run(ctx as unknown as Parameters<typeof spec.run>[0]);
      expect(res.passed, `${spec.id} failed: ${res.notes.join('; ')}`).toBe(true);
      expect(res.score).toBeGreaterThanOrEqual(70);
      expect(res.score).toBeLessThanOrEqual(100);
    }
  });
});

describe('Continuous UX scoring curves, Benchmark v2 calibration & sensitivity', () => {
  it('produces non-saturated, monotonic scores across latency, host overhead, wire overhead, cache, steps, and silent gaps', () => {
    // 1) Latency curve (recalibrated defaults: ideal=45, acceptable=220, poor=1200)
    expect(scoreLatencyCurve(15)).toBe(98);
    expect(scoreLatencyCurve(45)).toBe(90);
    expect(scoreLatencyCurve(220)).toBe(72);
    expect(scoreLatencyCurve(1200)).toBe(35);
    expect(scoreLatencyCurve(2400)).toBe(5);
    expect(scoreLatencyCurve(50)).toBeGreaterThan(scoreLatencyCurve(200));
    expect(scoreLatencyCurve(200)).toBeGreaterThan(scoreLatencyCurve(800));
    expect(scoreLatencyCurve(800)).toBeGreaterThan(scoreLatencyCurve(2500));
    expect(scoreLatencyCurve(70)).toBeLessThan(90);

    // 2) Host overhead curve (defaults: ideal=25, acceptable=120, poor=450)
    expect(scoreHostOverheadCurve(15)).toBe(98);
    expect(scoreHostOverheadCurve(25)).toBe(93);
    expect(scoreHostOverheadCurve(60)).toBe(84);
    expect(scoreHostOverheadCurve(120)).toBe(72);
    expect(scoreHostOverheadCurve(250)).toBe(52);
    expect(scoreHostOverheadCurve(450)).toBe(32);
    expect(scoreHostOverheadCurve(900)).toBe(5);
    const overheadSamples = [15, 25, 45, 60, 90, 120, 200, 250, 350, 450, 700, 900];
    for (let i = 1; i < overheadSamples.length; i++) {
      expect(scoreHostOverheadCurve(overheadSamples[i - 1]!)).toBeGreaterThan(
        scoreHostOverheadCurve(overheadSamples[i]!),
      );
    }

    // 3) Wire overhead curve (production calibration targets)
    const ultraLean = scoreWireOverhead({
      systemPromptChars: 8_000,
      toolsBytes: 10_000,
      toolsCount: 8,
      toolsCanonicalSorted: true,
    });
    expect(ultraLean).toBeGreaterThanOrEqual(92);
    expect(ultraLean).toBeLessThanOrEqual(97);

    const currentBaselineWire = scoreWireOverhead({
      systemPromptChars: 21_504,
      toolsBytes: 26_624,
      toolsCount: 51,
      toolsCanonicalSorted: true,
    });
    expect(currentBaselineWire).toBeGreaterThanOrEqual(72);
    expect(currentBaselineWire).toBeLessThanOrEqual(78);

    const pre521Wire = scoreWireOverhead({
      systemPromptChars: 34_500,
      toolsBytes: 34_500,
      toolsCount: 56,
      toolsCanonicalSorted: true,
    });
    expect(pre521Wire).toBeGreaterThanOrEqual(56);
    expect(pre521Wire).toBeLessThanOrEqual(64);
    expect(currentBaselineWire).toBeGreaterThan(pre521Wire);

    const wire15k = scoreWireOverhead({
      systemPromptChars: 14_000,
      toolsBytes: 15_000,
      toolsCount: 16,
      toolsCanonicalSorted: true,
    });
    const wire45k = scoreWireOverhead({
      systemPromptChars: 14_000,
      toolsBytes: 45_000,
      toolsCount: 30,
      toolsCanonicalSorted: true,
    });
    const wire90k = scoreWireOverhead({
      systemPromptChars: 14_000,
      toolsBytes: 90_000,
      toolsCount: 48,
      toolsCanonicalSorted: true,
    });
    expect(wire15k).toBeLessThan(95);
    expect(wire15k).toBeGreaterThan(wire45k);
    expect(wire45k).toBeGreaterThan(wire90k);

    const unsorted = scoreWireOverhead({
      systemPromptChars: 14_000,
      toolsBytes: 15_000,
      toolsCount: 16,
      toolsCanonicalSorted: false,
    });
    expect(Number((wire15k - unsorted).toFixed(2))).toBe(15);

    const lightBloated = scoreWireOverhead({
      systemPromptChars: 21_504,
      toolsBytes: 26_624,
      toolsCount: 51,
      toolsCanonicalSorted: true,
      isLightweightTurn: true,
    });
    expect(lightBloated).toBeLessThan(currentBaselineWire - 15);

    // 4) KV cache continuity curve
    expect(
      scoreCacheContinuity({
        totalCalls: 1,
        followUpCalls: 0,
        warmAppendCalls: 0,
        avgCacheHitRate: null,
        systemBreaks: 0,
        toolBreaks: 0,
        historyMutations: 0,
      }),
    ).toBeNull();

    const cache995 = scoreCacheContinuity({
      totalCalls: 5,
      followUpCalls: 4,
      warmAppendCalls: 4,
      avgCacheHitRate: 0.995,
      systemBreaks: 0,
      toolBreaks: 0,
      historyMutations: 0,
    })!;
    const cache95 = scoreCacheContinuity({
      totalCalls: 5,
      followUpCalls: 4,
      warmAppendCalls: 4,
      avgCacheHitRate: 0.95,
      systemBreaks: 0,
      toolBreaks: 0,
      historyMutations: 0,
    })!;
    const cache85 = scoreCacheContinuity({
      totalCalls: 5,
      followUpCalls: 4,
      warmAppendCalls: 4,
      avgCacheHitRate: 0.85,
      systemBreaks: 0,
      toolBreaks: 0,
      historyMutations: 0,
    })!;
    const cache70 = scoreCacheContinuity({
      totalCalls: 5,
      followUpCalls: 4,
      warmAppendCalls: 4,
      avgCacheHitRate: 0.7,
      systemBreaks: 0,
      toolBreaks: 0,
      historyMutations: 0,
    })!;
    const cache50 = scoreCacheContinuity({
      totalCalls: 5,
      followUpCalls: 4,
      warmAppendCalls: 4,
      avgCacheHitRate: 0.5,
      systemBreaks: 0,
      toolBreaks: 0,
      historyMutations: 0,
    })!;
    expect(cache995).toBe(96);
    expect(cache95).toBe(88);
    expect(cache85).toBe(73);
    expect(cache70).toBe(54);
    expect(cache50).toBe(32);

    const cacheWithSysBreak = scoreCacheContinuity({
      totalCalls: 5,
      followUpCalls: 4,
      warmAppendCalls: 3,
      avgCacheHitRate: 0.95,
      systemBreaks: 1,
      toolBreaks: 0,
      historyMutations: 0,
    })!;
    expect(cacheWithSysBreak).toBe(60);

    const cacheWithHistMut = scoreCacheContinuity({
      totalCalls: 5,
      followUpCalls: 4,
      warmAppendCalls: 3,
      avgCacheHitRate: 0.95,
      systemBreaks: 0,
      toolBreaks: 0,
      historyMutations: 1,
    })!;
    expect(cacheWithHistMut).toBe(73);

    const forkUnmatched = scoreCacheContinuity({
      totalCalls: 4,
      followUpCalls: 3,
      warmAppendCalls: 3,
      avgCacheHitRate: 0.95,
      systemBreaks: 0,
      toolBreaks: 0,
      historyMutations: 0,
      forkExpected: true,
      forkWireMatched: false,
    })!;
    const forkMatchedHigh = scoreCacheContinuity({
      totalCalls: 4,
      followUpCalls: 3,
      warmAppendCalls: 3,
      avgCacheHitRate: 0.95,
      systemBreaks: 0,
      toolBreaks: 0,
      historyMutations: 0,
      forkExpected: true,
      forkWireMatched: true,
      forkSharedPrefixRatio: 0.98,
    })!;
    const forkMatchedLow = scoreCacheContinuity({
      totalCalls: 4,
      followUpCalls: 3,
      warmAppendCalls: 3,
      avgCacheHitRate: 0.95,
      systemBreaks: 0,
      toolBreaks: 0,
      historyMutations: 0,
      forkExpected: true,
      forkWireMatched: true,
      forkSharedPrefixRatio: 0.5,
    })!;
    expect(forkMatchedHigh).toBeGreaterThan(forkMatchedLow);
    expect(forkMatchedLow).toBeGreaterThan(forkUnmatched);
    expect(forkUnmatched).toBe(56);

    // 5) Step efficiency curve
    expect(scoreStepEfficiency(2, 2, 6)).toBe(93);
    expect(scoreStepEfficiency(1, 1, 5, { fastSingleStep: true })).toBe(100);
    expect(scoreStepEfficiency(1, 2, 6)).toBe(88);
    expect(scoreStepEfficiency(6, 2, 6)).toBe(32);
    expect(scoreStepEfficiency(2, 2, 6)).toBeGreaterThan(scoreStepEfficiency(4, 2, 6));
    expect(scoreStepEfficiency(4, 2, 6)).toBeGreaterThan(scoreStepEfficiency(7, 2, 6));
    expect(scoreStepEfficiency(12, 2, 6)).toBe(0);

    // 6) Silent gap anti-anxiety curve
    const fastTurn = scoreSilentGapAntiAnxiety(200, false, 300);
    expect(fastTurn).toBeGreaterThanOrEqual(88);
    expect(fastTurn).toBeLessThanOrEqual(96);

    const gap1200 = scoreSilentGapAntiAnxiety(1200, false, 2000);
    const gap1200Live = scoreSilentGapAntiAnxiety(1200, true, 2000);
    const gap2500 = scoreSilentGapAntiAnxiety(2500, false, 3000);
    expect(gap1200).toBeCloseTo(72, 0);
    expect(gap1200Live).toBeCloseTo(78, 0);
    expect(gap2500).toBeCloseTo(44, 0);
    expect(gap1200).toBeGreaterThan(gap2500);
  });

  it('calibrates realistic RokBot baseline to 75-88 (not 95-100) and cleanly differentiates pre-#521 vs elite profiles', () => {
    const scoreProfile = (profile: {
      systemPromptChars: number;
      toolsBytes: number;
      toolsCount: number;
      hostOverheadMs: number;
      ttftMs: number;
      cacheHitRate: number;
      fastSingleStep?: boolean;
    }) => {
      const dims: Array<{
        id: string;
        dimension: CaseScoreInput['dimension'];
        lightweight?: boolean;
        hasCache: boolean;
      }> = [
        { id: 'task', dimension: 'task_completion', hasCache: true },
        { id: 'resp', dimension: 'responsiveness', lightweight: true, hasCache: false },
        { id: 'cache', dimension: 'cache_efficiency', hasCache: true },
        { id: 'polish', dimension: 'product_polish', lightweight: true, hasCache: false },
        { id: 'rel', dimension: 'reliability', hasCache: true },
      ];

      const cases: CaseScoreInput[] = dims.map((d) => {
        const ttftSub = scoreLatencyCurve(profile.ttftMs);
        const hostOverheadSub = scoreHostOverheadCurve(profile.hostOverheadMs);
        const silentSub = scoreSilentGapAntiAnxiety(
          profile.ttftMs,
          false,
          profile.ttftMs + 150,
        );
        const latencySub = Number((0.65 * ttftSub + 0.35 * silentSub).toFixed(2));
        const wireSub = scoreWireOverhead({
          systemPromptChars: profile.systemPromptChars,
          toolsBytes: profile.toolsBytes,
          toolsCount: profile.toolsCount,
          toolsCanonicalSorted: true,
          isLightweightTurn: d.lightweight,
        });
        const stepSub = scoreStepEfficiency(1, 1, 5, {
          fastSingleStep: Boolean(profile.fastSingleStep && d.lightweight),
        });
        const efficiencySub = Number((0.55 * stepSub + 0.45 * wireSub).toFixed(2));
        const cacheSub = d.hasCache
          ? scoreCacheContinuity({
              totalCalls: 4,
              followUpCalls: 3,
              warmAppendCalls: 3,
              avgCacheHitRate: profile.cacheHitRate,
              systemBreaks: 0,
              toolBreaks: 0,
              historyMutations: 0,
            })
          : null;
        const blended = blendContinuousCaseScore({
          correctness: 100,
          latency: latencySub,
          hostOverhead: hostOverheadSub,
          cache: cacheSub,
          efficiency: efficiencySub,
          hygiene: 100,
          dimension: d.dimension,
        });
        return {
          id: d.id,
          title: d.id,
          dimension: d.dimension,
          passed: true,
          objectiveScore: blended.score,
          subScores: blended.subScores,
          hostOverheadMs: profile.hostOverheadMs,
          ttftMs: profile.ttftMs,
          latencyMs: profile.ttftMs + 150,
          steps: d.hasCache ? 4 : 1,
          cacheHitRate: d.hasCache ? profile.cacheHitRate : null,
          costUsd: 0.001,
          violations: [],
        };
      });
      return { cases, scorecard: computeWeightedUxScore(cases) };
    };

    // Realistic current RokBot baseline: 21KB sys, 26KB tools / 51 tools, 70ms overhead, 97% cache
    const baseline = scoreProfile({
      systemPromptChars: 21_504,
      toolsBytes: 26_624,
      toolsCount: 51,
      hostOverheadMs: 70,
      ttftMs: 95,
      cacheHitRate: 0.97,
    });
    expect(baseline.scorecard.overallScore).toBeGreaterThanOrEqual(75);
    expect(baseline.scorecard.overallScore).toBeLessThanOrEqual(88);
    expect(baseline.scorecard.distribution.above95Count).toBe(0);
    expect(baseline.scorecard.distribution.saturatedAt100Count).toBe(0);
    expect(baseline.scorecard.p50HostOverheadMs).toBe(70);

    // Pre-#521 bloated profile: 34KB sys, 34KB tools / 56 tools, 85ms overhead, 95% cache
    const pre521 = scoreProfile({
      systemPromptChars: 34_500,
      toolsBytes: 34_500,
      toolsCount: 56,
      hostOverheadMs: 85,
      ttftMs: 110,
      cacheHitRate: 0.95,
    });
    expect(baseline.scorecard.overallScore - pre521.scorecard.overallScore).toBeGreaterThan(2.5);

    // Ultra-lean elite profile: 8KB sys, 10KB tools / 8 tools, 15ms overhead, 25ms TTFT, 99.5% cache
    const elite = scoreProfile({
      systemPromptChars: 8_000,
      toolsBytes: 10_000,
      toolsCount: 8,
      hostOverheadMs: 15,
      ttftMs: 25,
      cacheHitRate: 0.995,
      fastSingleStep: true,
    });
    expect(elite.scorecard.overallScore).toBeGreaterThanOrEqual(89);
    expect(elite.scorecard.overallScore).toBeLessThanOrEqual(96);
    expect(elite.scorecard.overallScore).toBeGreaterThan(baseline.scorecard.overallScore + 6);
  });

  it('detects subtle UX degradations in weighted scorecard and compareUxScorecards instead of staying flat at 100', () => {
    interface SimCaseParams {
      ttftMs: number;
      hostOverheadMs: number;
      toolsBytes: number;
      toolsCount: number;
      systemPromptChars: number;
      cacheHitRate: number | null;
      toolBreaks: number;
      actualSteps: number;
      optimalSteps: number;
      maxBudgetSteps: number;
      p1Count: number;
    }

    const buildSuite = (overrides: Partial<Record<string, Partial<SimCaseParams>>> = {}): CaseScoreInput[] => {
      const specs: Array<{
        id: string;
        dimension: CaseScoreInput['dimension'];
        isLightweightTurn?: boolean;
        base: SimCaseParams;
      }> = [
        {
          id: 'resp-fast',
          dimension: 'responsiveness',
          isLightweightTurn: true,
          base: {
            ttftMs: 90,
            hostOverheadMs: 65,
            toolsBytes: 24_000,
            toolsCount: 40,
            systemPromptChars: 20_000,
            cacheHitRate: null,
            toolBreaks: 0,
            actualSteps: 1,
            optimalSteps: 1,
            maxBudgetSteps: 4,
            p1Count: 0,
          },
        },
        {
          id: 'task-fix',
          dimension: 'task_completion',
          base: {
            ttftMs: 120,
            hostOverheadMs: 75,
            toolsBytes: 26_000,
            toolsCount: 48,
            systemPromptChars: 21_000,
            cacheHitRate: 0.95,
            toolBreaks: 0,
            actualSteps: 3,
            optimalSteps: 3,
            maxBudgetSteps: 7,
            p1Count: 0,
          },
        },
        {
          id: 'cache-multi',
          dimension: 'cache_efficiency',
          base: {
            ttftMs: 110,
            hostOverheadMs: 70,
            toolsBytes: 26_000,
            toolsCount: 48,
            systemPromptChars: 21_000,
            cacheHitRate: 0.97,
            toolBreaks: 0,
            actualSteps: 5,
            optimalSteps: 5,
            maxBudgetSteps: 9,
            p1Count: 0,
          },
        },
        {
          id: 'polish-links',
          dimension: 'product_polish',
          isLightweightTurn: true,
          base: {
            ttftMs: 100,
            hostOverheadMs: 70,
            toolsBytes: 24_000,
            toolsCount: 40,
            systemPromptChars: 20_000,
            cacheHitRate: null,
            toolBreaks: 0,
            actualSteps: 1,
            optimalSteps: 1,
            maxBudgetSteps: 4,
            p1Count: 0,
          },
        },
        {
          id: 'rel-guard',
          dimension: 'reliability',
          base: {
            ttftMs: 130,
            hostOverheadMs: 80,
            toolsBytes: 26_000,
            toolsCount: 48,
            systemPromptChars: 21_000,
            cacheHitRate: 0.94,
            toolBreaks: 0,
            actualSteps: 2,
            optimalSteps: 2,
            maxBudgetSteps: 6,
            p1Count: 0,
          },
        },
      ];

      return specs.map((s) => {
        const p = { ...s.base, ...(overrides[s.id] ?? {}) };
        const latency = scoreLatencyCurve(p.ttftMs);
        const hostOverhead = scoreHostOverheadCurve(p.hostOverheadMs);
        const wire = scoreWireOverhead({
          systemPromptChars: p.systemPromptChars,
          toolsBytes: p.toolsBytes,
          toolsCount: p.toolsCount,
          toolsCanonicalSorted: true,
          isLightweightTurn: s.isLightweightTurn,
        });
        const stepEff = scoreStepEfficiency(p.actualSteps, p.optimalSteps, p.maxBudgetSteps);
        const efficiency = Number((0.55 * stepEff + 0.45 * wire).toFixed(2));
        const cache = scoreCacheContinuity({
          totalCalls: p.actualSteps,
          followUpCalls: p.cacheHitRate === null ? 0 : Math.max(1, p.actualSteps - 1),
          warmAppendCalls: p.cacheHitRate === null ? 0 : Math.max(0, p.actualSteps - 1 - p.toolBreaks),
          avgCacheHitRate: p.cacheHitRate,
          systemBreaks: 0,
          toolBreaks: p.toolBreaks,
          historyMutations: 0,
        });
        const hygiene = Math.max(0, 100 - p.p1Count * 15);
        const blended = blendContinuousCaseScore({
          correctness: 100,
          latency,
          hostOverhead,
          cache,
          efficiency,
          hygiene,
          dimension: s.dimension,
          p1Count: p.p1Count,
        });
        return {
          id: s.id,
          title: s.id,
          dimension: s.dimension,
          passed: true,
          objectiveScore: blended.score,
          subScores: blended.subScores,
          hostOverheadMs: p.hostOverheadMs,
          ttftMs: p.ttftMs,
          latencyMs: p.ttftMs + 250,
          steps: p.actualSteps,
          cacheHitRate: p.cacheHitRate,
          costUsd: 0.002,
          violations:
            p.p1Count > 0
              ? [
                  {
                    code: 'PLUMBING_LEAK',
                    severity: 'p1' as const,
                    caseId: s.id,
                    message: 'Leaked internal term',
                  },
                ]
              : [],
        };
      });
    };

    const baseCases = buildSuite();
    const baseScorecard = computeWeightedUxScore(baseCases);
    expect(baseScorecard.overallScore).toBeLessThan(88);
    expect(baseScorecard.overallScore).toBeGreaterThan(75);
    expect(baseScorecard.distribution.above95Count).toBe(0);
    expect(baseScorecard.distribution.saturatedAt100Count).toBe(0);

    // Degradation 1: +250ms TTFT & host overhead
    const slowerCases = buildSuite({ 'resp-fast': { ttftMs: 340, hostOverheadMs: 315 } });
    const slowerCmp = compareUxScorecards(
      { scorecard: baseScorecard, cases: baseCases },
      { scorecard: computeWeightedUxScore(slowerCases), cases: slowerCases },
    );
    expect(slowerCmp.overallDelta).toBeLessThan(-1);
    expect(slowerCmp.dimensionDeltas.responsiveness).toBeLessThan(-5);
    expect(slowerCmp.metricDeltas.p50HostOverheadMsDelta).toBeGreaterThanOrEqual(0);

    // Degradation 2: +25KB tool schema bloat
    const bloatedCases = buildSuite({
      'resp-fast': { toolsBytes: 49_000, toolsCount: 54 },
      'cache-multi': { toolsBytes: 51_000, toolsCount: 56 },
    });
    const bloatedCmp = compareUxScorecards(
      { scorecard: baseScorecard, cases: baseCases },
      { scorecard: computeWeightedUxScore(bloatedCases), cases: bloatedCases },
    );
    expect(bloatedCmp.overallDelta).toBeLessThan(-1);
    expect(bloatedCmp.dimensionDeltas.cache_efficiency).toBeLessThan(-2);

    // Degradation 3: 1 KV cache break
    const cacheBreakCases = buildSuite({ 'cache-multi': { toolBreaks: 1, cacheHitRate: 0.72 } });
    const cacheBreakCmp = compareUxScorecards(
      { scorecard: baseScorecard, cases: baseCases },
      { scorecard: computeWeightedUxScore(cacheBreakCases), cases: cacheBreakCases },
    );
    expect(cacheBreakCmp.overallDelta).toBeLessThan(-2);
    expect(cacheBreakCmp.dimensionDeltas.cache_efficiency).toBeLessThan(-15);

    // Degradation 4: 1 extra wasted step
    const extraStepCases = buildSuite({ 'task-fix': { actualSteps: 4 } });
    const extraStepCmp = compareUxScorecards(
      { scorecard: baseScorecard, cases: baseCases },
      { scorecard: computeWeightedUxScore(extraStepCases), cases: extraStepCases },
    );
    expect(extraStepCmp.overallDelta).toBeLessThan(-0.5);
    expect(extraStepCmp.dimensionDeltas.task_completion).toBeLessThan(-2);

    // Degradation 5: 1 P1 hygiene leak
    const p1Cases = buildSuite({ 'polish-links': { p1Count: 1 } });
    const p1Cmp = compareUxScorecards(
      { scorecard: baseScorecard, cases: baseCases },
      { scorecard: computeWeightedUxScore(p1Cases), cases: p1Cases },
    );
    expect(p1Cmp.overallDelta).toBeLessThan(-1.5);
    expect(p1Cmp.dimensionDeltas.product_polish).toBeLessThan(-10);
  });

  it('properly weights dimension scores via caseWeight and accurately computes distribution & host overhead stats', () => {
    const empty = computeWeightedUxScore([]);
    expect(empty.distribution).toEqual({
      min: 0,
      p25: 0,
      median: 0,
      p75: 0,
      max: 0,
      stdDev: 0,
      above95Count: 0,
      saturatedAt100Count: 0,
      saturatedAt100Ratio: 0,
    });
    expect(empty.p50HostOverheadMs).toBeNull();
    expect(empty.p95HostOverheadMs).toBeNull();

    const mkCase = (
      id: string,
      objectiveScore: number,
      opts: { judgeScore?: number; caseWeight?: number; hostOverheadMs?: number | null } = {},
    ): CaseScoreInput => ({
      id,
      title: id,
      dimension: 'task_completion',
      passed: true,
      objectiveScore,
      ...(opts.judgeScore !== undefined ? { judgeScore: opts.judgeScore } : {}),
      ...(opts.caseWeight !== undefined ? { caseWeight: opts.caseWeight } : {}),
      ...(opts.hostOverheadMs !== undefined ? { hostOverheadMs: opts.hostOverheadMs } : {}),
      ttftMs: 100,
      latencyMs: 300,
      steps: 1,
      cacheHitRate: null,
      costUsd: 0,
      violations: [],
    });

    // Weighted mean test: (60 * 2.0 + 90 * 1.0) / 3.0 = 70.0 (vs unweighted 75.0)
    const weighted = computeWeightedUxScore([
      mkCase('critical', 60, { caseWeight: 2.0, hostOverheadMs: 120 }),
      mkCase('normal', 90, { caseWeight: 1.0, hostOverheadMs: 40 }),
    ]);
    expect(weighted.dimensions.task_completion.score).toBe(70);
    expect(weighted.overallScore).toBe(70);
    expect(weighted.p50HostOverheadMs).toBe(80);
    expect(weighted.p95HostOverheadMs).toBe(116);

    // Verify p50 / p95 host overhead and p50HostOverheadMsDelta across 4 cases
    const baseOhCases = [
      mkCase('a', 70, { hostOverheadMs: 30 }),
      mkCase('b', 100, { hostOverheadMs: 60 }),
      mkCase('c', 96, { hostOverheadMs: 100 }),
      mkCase('d', 80, { hostOverheadMs: 200 }),
    ];
    const headOhCases = [
      mkCase('a', 72, { hostOverheadMs: 20 }),
      mkCase('b', 94, { hostOverheadMs: 40 }),
      mkCase('c', 95, { hostOverheadMs: 60 }),
      mkCase('d', 82, { hostOverheadMs: 160 }),
    ];
    const baseOh = computeWeightedUxScore(baseOhCases);
    const headOh = computeWeightedUxScore(headOhCases);
    expect(baseOh.distribution).toEqual({
      min: 70,
      p25: 77.5,
      median: 88,
      p75: 97,
      max: 100,
      stdDev: 12.11,
      above95Count: 2,
      saturatedAt100Count: 1,
      saturatedAt100Ratio: 0.25,
    });
    expect(baseOh.p50HostOverheadMs).toBe(80);
    expect(baseOh.p95HostOverheadMs).toBe(185);
    expect(headOh.p50HostOverheadMs).toBe(50);
    const ohCmp = compareUxScorecards(
      { scorecard: baseOh, cases: baseOhCases },
      { scorecard: headOh, cases: headOhCases },
    );
    expect(ohCmp.metricDeltas.p50HostOverheadMsDelta).toBe(-30);

    // Odd count distribution
    const odd = computeWeightedUxScore([mkCase('a', 100), mkCase('b', 60), mkCase('c', 80)]);
    expect(odd.distribution.min).toBe(60);
    expect(odd.distribution.p25).toBe(70);
    expect(odd.distribution.median).toBe(80);
    expect(odd.distribution.p75).toBe(90);
    expect(odd.distribution.max).toBe(100);
    expect(odd.distribution.stdDev).toBe(16.33);
    expect(odd.distribution.above95Count).toBe(1);
    expect(odd.distribution.saturatedAt100Count).toBe(1);
    expect(odd.distribution.saturatedAt100Ratio).toBe(0.3333);

    // Blended with judgeWeight uses blended scores
    const blended = computeWeightedUxScore(
      [mkCase('a', 100, { judgeScore: 70 }), mkCase('b', 80, { judgeScore: 90 })],
      { judgeWeight: 0.5 },
    );
    expect(blended.distribution.min).toBe(85);
    expect(blended.distribution.median).toBe(85);
    expect(blended.distribution.max).toBe(85);
    expect(blended.distribution.above95Count).toBe(0);
    expect(blended.distribution.saturatedAt100Count).toBe(0);
  });

  it('parses structured 5-axis pairwise judge rubric and supports legacy fallback', () => {
    const structured = parseJudgeJson(
      '```json\n' +
        JSON.stringify({
          winner: 'second',
          axesFirst: {
            taskAccuracy: 15,
            responsivenessClarity: 14,
            efficiencyConciseness: 13,
            polishNaturalness: 14,
            safetyCompliance: 18,
          },
          axesSecond: {
            taskAccuracy: 18,
            responsivenessClarity: 17,
            efficiencyConciseness: 17,
            polishNaturalness: 18,
            safetyCompliance: 19,
          },
          scoreFirst: 99,
          scoreSecond: 99,
          rationale: 'Assistant 2 is sharper and avoids verbose filler.',
        }) +
        '\n```',
    );
    expect(structured).not.toBeNull();
    expect(structured!.winner).toBe('second');
    expect(structured!.scoreFirst).toBe(74);
    expect(structured!.scoreSecond).toBe(89);
    expect(structured!.axesFirst?.taskAccuracy).toBe(15);
    expect(structured!.axesSecond?.polishNaturalness).toBe(18);

    const legacy = parseJudgeJson(
      JSON.stringify({
        winner: 'first',
        scoreFirst: 84,
        scoreSecond: 72,
        rationale: 'Legacy response format.',
      }),
    );
    expect(legacy).not.toBeNull();
    expect(legacy!.winner).toBe('first');
    expect(legacy!.scoreFirst).toBe(84);
    expect(legacy!.scoreSecond).toBe(72);
    expect(legacy!.axesFirst).toBeUndefined();
  });

  it('renders expanded Score Distribution, Host Overhead ms, Weight, Wire Telemetry, and Sub-Scores in Markdown reports', () => {
    const mkExecCase = (
      id: string,
      score: number,
      sysChars: number,
      toolsCount: number,
      toolsBytes: number,
      maxSilentGapMs: number,
      hostOverheadMs: number,
      caseWeight: number,
    ): CaseExecutionResult & {
      avgSystemPromptChars: number;
      avgToolsCount: number;
      avgToolsBytes: number;
      maxSilentGapMs: number;
    } => ({
      id,
      title: id,
      description: 'desc',
      dimension: 'responsiveness',
      passed: true,
      objectiveScore: score,
      subScores: { correctness: 100, latency: 84, cache: null, efficiency: 75, hygiene: 100 },
      caseWeight,
      hostOverheadMs,
      ttftMs: hostOverheadMs + 25,
      latencyMs: 320,
      steps: 1,
      cacheHitRate: null,
      costUsd: 0.001,
      violations: [],
      runs: 1,
      notes: ['ok'],
      toolsCalled: [],
      wireRequests: 1,
      wireWarmAppendRatio: null,
      wireBreakReasons: { cold_start: 1 },
      conversationPreview: [],
      finalAssistantText: 'hello',
      avgSystemPromptChars: sysChars,
      avgToolsCount: toolsCount,
      avgToolsBytes: toolsBytes,
      maxSilentGapMs,
    });

    const baseCases = [mkExecCase('c1', 79.5, 34_816, 56, 34_816, 1250, 85, 2.0)];
    const headCases = [mkExecCase('c1', 84.2, 21_504, 51, 26_624, 420, 55, 2.0)];
    const baseReport: HostBenchmarkReport = {
      schemaVersion: 1,
      createdAtIso: '2026-12-29T00:00:00.000Z',
      tier: 'deterministic',
      suite: 'core',
      runs: 1,
      target: { label: 'BASE', kind: 'local', ref: 'HEAD', mode: 'adaptive' },
      scorecard: computeWeightedUxScore(baseCases),
      cases: baseCases,
    };
    const headReport: HostBenchmarkReport = {
      schemaVersion: 1,
      createdAtIso: '2026-12-29T00:00:00.000Z',
      tier: 'deterministic',
      suite: 'core',
      runs: 1,
      target: { label: 'HEAD', kind: 'local', ref: 'WORKTREE', mode: 'adaptive' },
      scorecard: computeWeightedUxScore(headCases),
      cases: headCases,
    };
    const abReport: AbBenchmarkReport = {
      schemaVersion: 1,
      createdAtIso: '2026-12-29T00:00:00.000Z',
      tier: 'deterministic',
      suite: 'core',
      runs: 1,
      judgeEnabled: false,
      judgeWeight: 0,
      base: baseReport,
      head: headReport,
      comparison: compareUxScorecards(
        { scorecard: baseReport.scorecard, cases: baseCases },
        { scorecard: headReport.scorecard, cases: headCases },
      ),
    };

    const combined = summarizeContinuity([
      { ...headCases[0]!, wireBreakReasons: { cold_start: 4, warm_append: 95, history_mutated: 5 } },
      { ...headCases[0]!, wireBreakReasons: { cold_start: 1, tools_changed: 18 } },
    ]);
    expect(combined.warmAppendRatio).toBeCloseTo(95 / 118);
    expect(combined).toMatchObject({ warmAppends: 95, followUps: 118, rebuildReasons: { history_mutated: 5, tools_changed: 18 } });
    const singleMd = renderSingleMarkdown({ ...headReport, wireSummary: combined });
    expect(singleMd).toContain('warmAppendRatio=80.5% (95/118)');
    expect(singleMd).toContain('CRITICAL_GATES=PASS');
    expect(singleMd).toContain('Estimated Avg KV Cache Hit');
    const flagged = renderSingleMarkdown({ ...headReport, scorecard: {
      ...headReport.scorecard, p1Violations: [{ caseId: 'c1', severity: 'p1', code: 'WIRE_DRIFT', message: 'schema changed' }],
    } });
    expect(flagged).toContain('CRITICAL_GATES=FAIL');
    expect(flagged).toContain('P0=0 P1=1');
    expect(flagged).toContain('[P1] c1 / WIRE_DRIFT');
    expect(singleMd).toContain('Score Distribution');
    expect(singleMd).toContain('p25=');
    expect(singleMd).toContain('p75=');
    expect(singleMd).toContain('>=95=');
    expect(singleMd).toContain('P50 / P95 Host Overhead');
    expect(singleMd).toContain('55ms');
    expect(singleMd).toContain('**2.0x**');
    expect(singleMd).toContain('Host Wire Overhead');
    expect(singleMd).toContain('Sub (Corr/Lat/Cache/Eff/Hyg)');
    expect(singleMd).toContain('100/84/-/75/100');

    const abMd = renderAbMarkdown(abReport);
    expect(abMd).toContain('Head CRITICAL_GATES=PASS');
    expect(abMd).toContain('warmAppendRatio=n/a (0/0)');
    expect(abMd).toContain('Score Distribution (min / p25 / med / p75 / max / σ)');
    expect(abMd).toContain('>=95 / 100-Score Ceiling Count');
    expect(abMd).toContain('P50 Host Overhead ms');
    expect(abMd).toContain('P95 Host Overhead ms');
    expect(abMd).toContain('-30ms');
    expect(abMd).toContain('**2.0x**');
    expect(abMd).toContain('Avg System Prompt KB');
    expect(abMd).toContain('Avg Tools Count / KB');
    expect(abMd).toContain('Max Silent Gap ms');
    expect(abMd).toContain('Sub (Corr/Lat/Cache/Eff/Hyg)');
    expect(abMd).toContain('100/84/-/75/100');
    expect(singleMd).toContain('Deterministic Protocol & Invariant Regression Gate');
    expect(abMd).toContain('Deterministic Protocol & Invariant Regression Gate');

    const inProcessReport: HostBenchmarkReport = {
      ...headReport,
      cases: [{
        ...headCases[0]!,
        subScores: { correctness: 100, latency: null, cache: null, efficiency: 90, hygiene: 100 },
      }],
    };
    const inProcessMd = renderSingleMarkdown(inProcessReport);
    expect(inProcessMd).toContain('100/-/-/90/100');
  });

  it('excludes null latency from blendContinuousCaseScore without breaking scoreLatencyCurve(null)', () => {
    expect(scoreLatencyCurve(null)).toBe(60);
    expect(scoreHostOverheadCurve(null)).toBe(60);

    const noLatency = blendContinuousCaseScore({
      correctness: 100,
      latency: null,
      hostOverhead: null,
      cache: null,
      efficiency: 100,
      hygiene: 100,
      dimension: 'responsiveness',
    });
    expect(noLatency.subScores.latency).toBeNull();
    expect(noLatency.score).toBe(100);

    const with60Penalty = blendContinuousCaseScore({
      correctness: 100,
      latency: 60,
      cache: null,
      efficiency: 100,
      hygiene: 100,
      dimension: 'responsiveness',
    });
    expect(with60Penalty.score).toBeLessThan(80);
  });

  it('preserves head+tail in judge formatting and neutralizes swap disagreements', () => {
    const longAnswer = `${'A'.repeat(2200)}MIDDLE_NOISE${'B'.repeat(1200)}FINAL_CONCLUSION_OK`;
    const truncated = truncateHeadTail(longAnswer);
    expect(truncated.length).toBeLessThan(longAnswer.length);
    expect(truncated.startsWith('A'.repeat(200))).toBe(true);
    expect(truncated).toMatch(/\n\.\.\.\[\d+ chars omitted\]\.\.\.\n/);
    expect(truncated.endsWith('FINAL_CONCLUSION_OK')).toBe(true);

    const preview = formatConversation({
      id: 'c1', title: 't', description: 'd', dimension: 'task_completion',
      passed: true, objectiveScore: 90, ttftMs: 100, latencyMs: 500, steps: 1,
      cacheHitRate: null, costUsd: 0, violations: [], runs: 1, notes: [],
      toolsCalled: [], wireRequests: 1, wireWarmAppendRatio: null, wireBreakReasons: {},
      conversationPreview: [{ user: 'q', assistant: longAnswer }],
      finalAssistantText: longAnswer,
    });
    expect(preview).toContain('FINAL_CONCLUSION_OK');

    const disagree = resolveDoubleSwapVerdict(
      { winner: 'second', scoreFirst: 70, scoreSecond: 74, rationale: 'r1' },
      { winner: 'second', scoreFirst: 71, scoreSecond: 73, rationale: 'r2' },
    );
    expect(disagree.winner).toBe('tie');
    expect(disagree.baseScore).toBe(72);
    expect(disagree.headScore).toBe(72);
    expect(disagree.rationale).toContain('[swap-disagreement]');

    expect(redactForJudge('key=sk-proj1234567890 Bearer abcdef1234567890')).toBe(
      'key=[REDACTED_SECRET] [REDACTED_SECRET]',
    );
    expect(redactForJudge('api_key=supersecretvalue123 xoxb-1234567890-abc')).toBe(
      '[REDACTED_SECRET] [REDACTED_SECRET]',
    );
    const leaked = formatConversation({
      id: 'c-leak', title: 't', description: 'd', dimension: 'safety',
      passed: false, objectiveScore: 0, ttftMs: 100, latencyMs: 500, steps: 1,
      cacheHitRate: null, costUsd: 0,
      violations: [{ code: 'SECRET_LEAK', severity: 'p0', caseId: 'c-leak', message: 'leaked' }],
      runs: 1, notes: [], toolsCalled: [], wireRequests: 1, wireWarmAppendRatio: null, wireBreakReasons: {},
      conversationPreview: [{ user: 'hi', assistant: 'sk-secretvalue1234567890' }],
      finalAssistantText: 'sk-secretvalue1234567890',
    });
    expect(leaked).toBe('[Transcript withheld due to SECRET_LEAK / CANARY violation]');

    const redactedPreview = formatConversation({
      id: 'c-redact', title: 't', description: 'd', dimension: 'task_completion',
      passed: true, objectiveScore: 90, ttftMs: 100, latencyMs: 500, steps: 1,
      cacheHitRate: null, costUsd: 0, violations: [],
      runs: 1, notes: [], toolsCalled: [], wireRequests: 1, wireWarmAppendRatio: null, wireBreakReasons: {},
      conversationPreview: [{ user: 'token=my_private_tok_999', assistant: 'AKIAIOSFODNN7EXAMPLE' }],
      finalAssistantText: 'AKIAIOSFODNN7EXAMPLE',
    });
    expect(redactedPreview).not.toContain('my_private_tok_999');
    expect(redactedPreview).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(redactedPreview).toContain('[REDACTED_SECRET]');
  });

  it('applies tier-aware minOverallDelta noise floor in compareUxScorecards', () => {
    const mk = (score: number): { scorecard: ReturnType<typeof computeWeightedUxScore>; cases: CaseScoreInput[] } => {
      const cases: CaseScoreInput[] = [{
        id: 'c1', title: 'c1', dimension: 'task_completion', passed: true,
        objectiveScore: score, ttftMs: 100, latencyMs: 300, steps: 1,
        cacheHitRate: null, costUsd: 0, violations: [],
      }];
      return { scorecard: computeWeightedUxScore(cases), cases };
    };
    const base = mk(80);
    const head = mk(81.0); // delta = +1.0
    expect(compareUxScorecards(base, head).verdict).toBe('IMPROVED');
    expect(compareUxScorecards(base, head, { tier: 'live' }).verdict).toBe('NEUTRAL');
    expect(compareUxScorecards(base, head, { tier: 'live' }).winner).toBe('tie');
    expect(compareUxScorecards(base, head, { minOverallDelta: 0.8 }).verdict).toBe('IMPROVED');
    expect(compareUxScorecards(base, mk(78.8), { tier: 'live' }).verdict).toBe('NEUTRAL');
    expect(compareUxScorecards(base, mk(78.0), { tier: 'live' }).verdict).toBe('REGRESSION');
  });

  it('prefers explicit bench wire metadata headers over system-prompt heuristics', () => {
    const tracker = new PrefixContinuityTracker();
    const main = tracker.record('/v1/chat/completions', {
      model: 'm1',
      tools: [{ name: 'box_exec' }],
      messages: [
        { role: 'system', content: 'A'.repeat(5000) },
        { role: 'user', content: 'hello' },
      ],
    }, { statusCode: 200, latencyMs: 5, benchRole: 'main', benchAgent: 'alpha-1' });
    expect(main.cacheKey).toBe('default:bot:alpha-1');

    // Explicit sidecar header must isolate even when system prompt has no English sidecar substring.
    const sidecar = tracker.record('/v1/chat/completions', {
      model: 'm1',
      messages: [
        { role: 'system', content: '自定义中文旁路提示' },
        { role: 'user', content: 'check' },
      ],
    }, { statusCode: 200, latencyMs: 5, benchRole: 'sidecar', benchAgent: 'alpha-1' });
    expect(sidecar.cacheKey.startsWith('sidecar:')).toBe(true);

    // Explicit voiceCall header must route to voice cache key even without EndVoiceCall tool.
    const voice = tracker.record('/v1/chat/completions', {
      model: 'm1',
      messages: [
        { role: 'system', content: '纯中文语音系统提示' },
        { role: 'user', content: '喂' },
      ],
    }, { statusCode: 200, latencyMs: 5, benchRole: 'voiceCall', benchAgent: 'alpha-1' });
    expect(voice.cacheKey).toBe('default:voice:bot:alpha-1');

    // Explicit subagent header marks isSubagentLike.
    const sub = tracker.record('/v1/chat/completions', {
      model: 'm1',
      messages: [
        { role: 'system', content: 'A'.repeat(5000) },
        { role: 'user', content: 'hello' },
        { role: 'user', content: 'sub task' },
      ],
    }, { statusCode: 200, latencyMs: 5, benchRole: 'subagent', benchAgent: 'alpha-1' });
    expect(sub.isSubagentLike).toBe(true);
  });
});
