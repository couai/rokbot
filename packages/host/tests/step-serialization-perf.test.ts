import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as contextCacheTracker from '../src/kernel/engine/context-cache-tracker.js';
import { snapshotToolCatalog } from '../src/kernel/providers/canonical-json.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import type { ChatMessage, FetchLike, StreamEvent, ToolSpec } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { readSyncedCatalog } from '../src/kernel/router-catalog.js';
import { detectRecentSilentToolContagion } from '../src/kernel/turn-delivery.js';
import { prepareStepRequest } from '../src/kernel/turn-step-request.js';
import { createStepUsage } from '../src/kernel/turn-usage.js';
import { HostDatabase } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const openDbs: HostDatabase[] = [];
const rawDbs: Database.Database[] = [];

function makeDb(prefix = 'step-perf-'): HostDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  const db = new HostDatabase(dir);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (rawDbs.length > 0) {
    try {
      rawDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

async function drainEvents(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

function makeSseResponse(): Response {
  const body =
    'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n' +
    'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('step serialization and routing performance optimizations', () => {
  describe('openai-chat memoization and mutation safety', () => {
    it('memoizes tc.arguments canonicalization and invalidates on nested or top-level mutation', async () => {
      const payloads: Record<string, unknown>[] = [];
      const provider = createOpenAiChatProvider(
        {
          id: 'p1',
          name: 'P1',
          apiFormat: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
        },
        async (_url, init) => {
          payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return makeSseResponse();
        },
      );

      const args: Record<string, unknown> = {
        z: 1,
        nested: { b: true, a: ['x'] },
      };
      const messages: ChatMessage[] = [
        { role: 'user', content: 'run' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'tc-1', name: 'my_tool', arguments: args }],
        },
        { role: 'tool', toolCallId: 'tc-1', name: 'my_tool', content: 'done' },
      ];

      await drainEvents(provider.stream({ model: 'gpt-4o', messages }));
      await drainEvents(provider.stream({ model: 'gpt-4o', messages }));

      const firstArgs = ((payloads[0]!.messages as Record<string, unknown>[])[1]!.tool_calls as Array<{
        function: { arguments: string };
      }>)[0]!.function.arguments;
      const secondArgs = ((payloads[1]!.messages as Record<string, unknown>[])[1]!.tool_calls as Array<{
        function: { arguments: string };
      }>)[0]!.function.arguments;
      expect(firstArgs).toBe('{"nested":{"a":["x"],"b":true},"z":1}');
      expect(secondArgs).toBe(firstArgs);

      // Mutate nested array and top-level key in-place
      (args.nested as { a: string[] }).a.push('y');
      args.a = 0;

      await drainEvents(provider.stream({ model: 'gpt-4o', messages }));
      const thirdArgs = ((payloads[2]!.messages as Record<string, unknown>[])[1]!.tool_calls as Array<{
        function: { arguments: string };
      }>)[0]!.function.arguments;
      expect(thirdArgs).toBe('{"a":0,"nested":{"a":["x","y"],"b":true},"z":1}');
    });

    it('caches mappedTools, toolsDigest, and cohort key safely across frozen and mutated tools', async () => {
      const payloads: Record<string, unknown>[] = [];
      const provider = createOpenAiChatProvider(
        {
          id: 'p1',
          name: 'P1',
          apiFormat: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
        },
        async (_url, init) => {
          payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return makeSseResponse();
        },
      );

      const staticSys = 'S'.repeat(600);
      const msgs: ChatMessage[] = [
        { role: 'system', content: staticSys },
        { role: 'user', content: 'hello' },
      ];
      const metadata = { tenantKey: 'tenant-1', agentId: 'bot-1' };

      // 1. Frozen snapshotToolCatalog tools: lazy digest + stable cache across calls
      const frozenTools = snapshotToolCatalog([
        {
          name: 'alpha',
          description: 'Alpha tool',
          parameters: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } } },
        },
      ]);

      await drainEvents(provider.stream({ model: 'gpt-4o', messages: msgs, tools: frozenTools, promptCache: false, metadata }));
      await drainEvents(provider.stream({ model: 'gpt-4o', messages: msgs, tools: frozenTools, promptCache: true, metadata }));
      await drainEvents(provider.stream({ model: 'gpt-4o', messages: msgs, tools: frozenTools, promptCache: true, metadata }));

      expect(payloads[0]!.prompt_cache_key).toBeUndefined();
      expect(typeof payloads[1]!.prompt_cache_key).toBe('string');
      expect(payloads[2]!.prompt_cache_key).toBe(payloads[1]!.prompt_cache_key);

      // 2. Mutable tools: mutating schema or pushing a tool must update wire tools and cohort key
      const mutableTools: ToolSpec[] = [
        {
          name: 'beta',
          description: 'Beta v1',
          parameters: { type: 'object', properties: { x: { type: 'string' } } },
        },
      ];
      await drainEvents(provider.stream({ model: 'gpt-4o', messages: msgs, tools: mutableTools, promptCache: true, metadata }));
      const keyBefore = payloads[3]!.prompt_cache_key;

      (mutableTools[0]!.parameters.properties as Record<string, { type: string }>).x!.type = 'number';
      await drainEvents(provider.stream({ model: 'gpt-4o', messages: msgs, tools: mutableTools, promptCache: true, metadata }));
      const keyAfterPropEdit = payloads[4]!.prompt_cache_key;
      expect(keyAfterPropEdit).not.toBe(keyBefore);
      expect(
        ((payloads[4]!.tools as Array<{ function: { parameters: { properties: { x: { type: string } } } } }>)[0]!
          .function.parameters.properties.x.type),
      ).toBe('number');

      mutableTools.push({
        name: 'gamma',
        description: 'Gamma',
        parameters: { type: 'object', properties: {} },
      });
      await drainEvents(provider.stream({ model: 'gpt-4o', messages: msgs, tools: mutableTools, promptCache: true, metadata }));
      expect((payloads[5]!.tools as unknown[]).length).toBe(2);
      expect(payloads[5]!.prompt_cache_key).not.toBe(keyAfterPropEdit);
    });
  });

  describe('turn-step-request CUA visual guard', () => {
    it('skips getModelConfigRow and estimateChatMessagesSize when lastStepWasCuaVisual is false', () => {
      const db = makeDb();
      const router = new ModelRouter(db, { forceDemo: true });
      const getModelConfigSpy = vi.spyOn(db, 'getModelConfigRow');
      const estimateSpy = vi.spyOn(contextCacheTracker, 'estimateChatMessagesSize');

      const tools = snapshotToolCatalog([
        { name: 'SendToUser', description: 'Send', parameters: { type: 'object', properties: {} } },
      ]);
      const deps = {
        db,
        router,
        tools: {
          getToolsForAgent: () => tools,
        } as unknown as Parameters<typeof prepareStepRequest>[0]['tools'],
        history: {
          getEffectiveActivatedTools: () => new Set<string>(),
          getDeferredPartitionOptions: () => ({
            enabled: false,
            threshold: 0,
            hideHeavyTools: false,
            managedShell: false,
            memoryEnabled: false,
            isGroup: false,
          }),
        } as unknown as Parameters<typeof prepareStepRequest>[0]['history'],
        lastObservedContext: new Map(),
        planRequestContext: vi.fn(async (_agentId, messages) => ({
          messages,
          rebuildReason: 'none' as const,
          nextSentState: {
            messages,
            sourceHashes: messages.map(() => 'h'),
            rebuiltTokens: 100,
            appends: 0,
            tools: [],
            model: 'rokbot-demo-1',
            providerId: 'prov-demo',
            scope: 'prov-demo\nrokbot-demo-1',
            atMs: Date.now(),
            compactionSeq: 0,
          },
        })),
      };

      const msgs: ChatMessage[] = [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'working', toolCalls: [{ id: '1', name: 'SendToUser', arguments: {} }] },
      ];
      const baseParams = {
        conversation: { id: 'main', ownerUserId: 'u1' } as never,
        speaker: { id: 'main', name: 'Main' } as never,
        userId: 'u1',
        requestId: 'req-1',
        messages: msgs,
        sentState: null,
        routeSnapshot: router.snapshotRoute('main'),
        stepSignal: new AbortController().signal,
      };
      // Prime synced catalog cache before spying on getModelConfigRow inside prepareStepRequest.
      readSyncedCatalog(db);
      getModelConfigSpy.mockClear();
      estimateSpy.mockClear();

      prepareStepRequest(deps, { ...baseParams, lastStepWasCuaVisual: false });
      // Only resolveCandidates inside router calls getModelConfigRow (1 call), NOT prepareStepRequest itself.
      expect(getModelConfigSpy).toHaveBeenCalledTimes(1);
      expect(estimateSpy).not.toHaveBeenCalled();

      getModelConfigSpy.mockClear();
      estimateSpy.mockClear();

      prepareStepRequest(deps, { ...baseParams, lastStepWasCuaVisual: true });
      // When lastStepWasCuaVisual is true, prepareStepRequest reads configuredCuaRoute + estimates warm tokens.
      expect(getModelConfigSpy).toHaveBeenCalledTimes(2);
      expect(estimateSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('turn-delivery lazy estimatedTokens', () => {
    it('evaluates lazy estimatedTokens callback only when all earlier preconditions pass', () => {
      // 1. Single user message (lastUserIdx <= 0) -> callback NOT called
      const cb1 = vi.fn(() => 200_000);
      expect(detectRecentSilentToolContagion([{ role: 'user', content: 'hi' }], { estimatedTokens: cb1 }).shouldReinforce).toBe(false);
      expect(cb1).not.toHaveBeenCalled();

      // 2. Step-0 marker present -> callback NOT called
      const cb2 = vi.fn(() => 200_000);
      expect(
        detectRecentSilentToolContagion(
          [
            { role: 'user', content: 't1' },
            { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'read', arguments: {} }] },
            { role: 'user', content: '<system_reminder>Interactive user turn (not a silent routine).</system_reminder>' },
            { role: 'user', content: 't2' },
          ],
          { estimatedTokens: cb2 },
        ).shouldReinforce,
      ).toBe(false);
      expect(cb2).not.toHaveBeenCalled();

      // 3. Silent streak (>= 2) -> returns true early without calling callback
      const cb3 = vi.fn(() => 10_000);
      expect(
        detectRecentSilentToolContagion(
          [
            { role: 'user', content: 't1' },
            { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'read', arguments: {} }] },
            { role: 'user', content: 't2' },
            { role: 'assistant', content: '', toolCalls: [{ id: '2', name: 'read', arguments: {} }] },
            { role: 'user', content: 't3' },
          ],
          { estimatedTokens: cb3 },
        ),
      ).toEqual({ shouldReinforce: true, reason: 'silent_streak' });
      expect(cb3).not.toHaveBeenCalled();

      // 4. Single silent tool turn -> callback IS evaluated once
      const cb4 = vi.fn(() => 150_000);
      expect(
        detectRecentSilentToolContagion(
          [
            { role: 'user', content: 't1' },
            { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'read', arguments: {} }] },
            { role: 'user', content: 't2' },
          ],
          { estimatedTokens: cb4 },
        ),
      ).toEqual({ shouldReinforce: true, reason: 'long_context_silent_tail' });
      expect(cb4).toHaveBeenCalledTimes(1);

      // 5. Numeric overload remains supported
      expect(
        detectRecentSilentToolContagion(
          [
            { role: 'user', content: 't1' },
            { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'read', arguments: {} }] },
            { role: 'user', content: 't2' },
          ],
          { estimatedTokens: 150_000 },
        ),
      ).toEqual({ shouldReinforce: true, reason: 'long_context_silent_tail' });
    });
  });

  describe('turn-usage lazy and memoized toolsDigest', () => {
    it('computes toolsDigest lazily and caches across steps for frozen catalogs', () => {
      const db = makeDb();
      const router = new ModelRouter(db, { forceDemo: true });
      const digestSpy = vi.spyOn(contextCacheTracker, 'messageDigest');

      const offeredTools = snapshotToolCatalog([
        {
          name: 'box_read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ]);
      const messages: ChatMessage[] = [{ role: 'user', content: 'hello' }];
      const candidate = {
        providerId: 'prov-demo',
        profileId: 'prof-demo',
        model: 'rokbot-demo-1',
        effort: 'default',
        contextWindowTokens: 128_000,
        summaryThresholdTokens: 96_000,
      };
      const plan = {
        messages,
        rebuildReason: 'none' as const,
        nextSentState: {
          messages,
          sourceHashes: ['h1'],
          rebuiltTokens: 20,
          appends: 0,
          tools: offeredTools,
          model: 'rokbot-demo-1',
          providerId: 'prov-demo',
          scope: 'prov-demo\nrokbot-demo-1',
          atMs: Date.now(),
          compactionSeq: 0,
        },
      };
      const fingerprints = new Map();
      const usageDeps = {
        db,
        router,
        tracer: {
          startSpan: () => ({ id: 's1' }),
          endSpan: () => {},
        } as unknown as Parameters<typeof createStepUsage>[0]['tracer'],
        modelObserver: { isEnabled: () => false, record: () => {} } as unknown as Parameters<typeof createStepUsage>[0]['modelObserver'],
        lastObservedContext: new Map(),
        lastRequestFingerprints: fingerprints,
        contextCacheTracker: new contextCacheTracker.ContextCacheTracker(),
        setSentPrefixState: () => {},
        setLastRequestFingerprint: (k: string, fp: unknown) => fingerprints.set(k, fp),
      };

      // Constructing createStepUsage alone must NOT digest tools
      const step0 = createStepUsage(usageDeps, {
        convId: 'main',
        userId: 'u1',
        requestId: 'r1',
        botId: 'main',
        stepIndex: 0,
        stepStartMs: Date.now(),
        stepCompactionSeq: 0,
        offeredTools,
        prefixCacheKey: 'main:main:chat',
        plan,
        agg: { input: 0, output: 0 },
      });
      expect(digestSpy).not.toHaveBeenCalled();

      // commit() triggers requestFingerprint -> hashes tools once + 1 message
      const streamStub = {
        reply: { draft: { text: 'hi' }, firstTokenMs: null },
        reasoning: '',
        toolCalls: [],
        stopReason: 'stop',
      } as unknown as Parameters<ReturnType<typeof createStepUsage>['commit']>[1];

      step0.commit(candidate, streamStub);
      expect(digestSpy).toHaveBeenCalledTimes(2);
      const firstToolsDigest = fingerprints.get('main:main:chat').toolsDigest;
      expect(typeof firstToolsDigest).toBe('string');

      // Next step with same frozen offeredTools reuses cached toolsDigest (only hashes message!)
      digestSpy.mockClear();
      const step1 = createStepUsage(usageDeps, {
        convId: 'main',
        userId: 'u1',
        requestId: 'r2',
        botId: 'main',
        stepIndex: 1,
        stepStartMs: Date.now(),
        stepCompactionSeq: 0,
        offeredTools,
        prefixCacheKey: 'main:main:chat',
        plan,
        agg: { input: 0, output: 0 },
      });
      step1.commit(candidate, streamStub);
      expect(digestSpy).toHaveBeenCalledTimes(1);
      expect(fingerprints.get('main:main:chat').toolsDigest).toBe(firstToolsDigest);
    });
  });

  describe('router-catalog and router/candidates caching', () => {
    it('caches readSyncedCatalog per db, clones mutations away, and invalidates on writes and data_version changes', () => {
      const db = makeDb();
      const getJsonSpy = vi.spyOn(db, 'getJsonScope');
      const getConfigSpy = vi.spyOn(db, 'getModelConfigRow');

      const cat1 = readSyncedCatalog(db);
      const cat2 = readSyncedCatalog(db);
      expect(cat2).toEqual(cat1);
      expect(getJsonSpy).toHaveBeenCalledTimes(1);
      expect(getConfigSpy).toHaveBeenCalledTimes(1);

      // Mutating returned view must not pollute cached catalog
      cat1['prov-demo']!.models.push({
        id: 'mutated-model',
        displayName: 'Mutated',
        modality: 'chat',
        source: 'manual',
      });
      cat1['prov-demo']!.counts.chat = 999;
      const cat3 = readSyncedCatalog(db);
      expect(cat3['prov-demo']!.models.some((m) => m.id === 'mutated-model')).toBe(false);
      expect(cat3['prov-demo']!.counts.chat).not.toBe(999);
      expect(getJsonSpy).toHaveBeenCalledTimes(1);

      // Unrelated host_settings scope must NOT invalidate
      db.setJsonScope('unrelated_scope', { foo: 'bar' });
      readSyncedCatalog(db);
      expect(getJsonSpy).toHaveBeenCalledTimes(1);

      // Updating model_catalog_synced_v2 MUST invalidate immediately
      db.setJsonScope('model_catalog_synced_v2', {
        'prov-demo': {
          models: [{ id: 'custom-v2', displayName: 'Custom V2', modality: 'chat', source: 'manual' }],
          syncedAtMs: Date.now(),
          source: 'live',
        },
      });
      const cat4 = readSyncedCatalog(db);
      expect(cat4['prov-demo']!.models.some((m) => m.id === 'custom-v2')).toBe(true);
      expect(getJsonSpy).toHaveBeenCalledTimes(2);

      // Updating model_config MUST invalidate immediately
      db.mutateModelConfig((cfg) => {
        cfg.providers.push({
          id: 'prov-extra',
          name: 'Extra',
          apiFormat: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'k',
          enabled: true,
        });
        return { config: cfg };
      });
      const cat5 = readSyncedCatalog(db);
      expect(cat5['prov-extra']).toBeDefined();
      expect(getJsonSpy).toHaveBeenCalledTimes(3);

      // External connection write MUST invalidate via PRAGMA data_version
      const extDb = new Database(db.dbPath);
      rawDbs.push(extDb);
      extDb
        .prepare(
          'INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms',
        )
        .run(
          'model_catalog_synced_v2',
          JSON.stringify({
            'prov-extra': {
              models: [{ id: 'ext-model', displayName: 'Ext', modality: 'chat', source: 'live' }],
              syncedAtMs: Date.now(),
              source: 'live',
            },
          }),
          Date.now(),
        );
      const cat6 = readSyncedCatalog(db);
      expect(cat6['prov-extra']!.models.some((m) => m.id === 'ext-model')).toBe(true);
      expect(getJsonSpy).toHaveBeenCalledTimes(4);
    });

    it('reuses cached LlmProvider in resolveCandidates until config or fetchImpl changes', () => {
      const db = makeDb();
      let fetchFn: FetchLike = async () => makeSseResponse();
      const router = new ModelRouter(db, {
        forceDemo: false,
        fetchImpl: (url, init) => fetchFn(url, init),
      });

      router.updateConfig({
        version: 1,
        providers: [
          {
            id: 'prov-openai',
            name: 'OpenAI',
            apiFormat: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-1',
            enabled: true,
          },
        ],
        profiles: [
          { id: 'prof-1', name: 'Prof 1', providerId: 'prov-openai', model: 'gpt-4o' },
        ],
        defaultRoute: { profileId: 'prof-1', effort: 'default' },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      });

      const snap = router.snapshotRoute('main');
      const first = router.resolveCandidates('main', undefined, snap)[0]!;
      const second = router.resolveCandidates('main', undefined, snap)[0]!;
      expect(second.provider).toBe(first.provider);

      // Config change (apiKey) must invalidate cached provider
      router.updateConfig({
        version: 1,
        providers: [
          {
            id: 'prov-openai',
            name: 'OpenAI',
            apiFormat: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-2',
            enabled: true,
          },
        ],
        profiles: [
          { id: 'prof-1', name: 'Prof 1', providerId: 'prov-openai', model: 'gpt-4o' },
        ],
        defaultRoute: { profileId: 'prof-1', effort: 'default' },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      });
      const third = router.resolveCandidates('main')[0]!;
      expect(third.provider).not.toBe(first.provider);

      // Changing fetchImpl reference on runtime must invalidate cached provider
      let dynamicFetch: FetchLike = async () => makeSseResponse();
      const routerDynamic = new ModelRouter(db, {
        forceDemo: false,
        fetchImpl: dynamicFetch,
      });
      const r1 = routerDynamic.resolveCandidates('main')[0]!;
      const r2 = routerDynamic.resolveCandidates('main')[0]!;
      expect(r2.provider).toBe(r1.provider);

      // Replace opts.fetchImpl
      (routerDynamic as unknown as { opts: { fetchImpl?: FetchLike } }).opts.fetchImpl = async () => makeSseResponse();
      const r3 = routerDynamic.resolveCandidates('main')[0]!;
      expect(r3.provider).not.toBe(r1.provider);
    });
  });
});
