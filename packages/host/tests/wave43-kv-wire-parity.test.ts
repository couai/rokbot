import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyPrefixCacheStatus, ContextObservations, type RequestFingerprint } from '../src/kernel/context-observations.js';
import { planContext, turnReminder, type SentPrefixState } from '../src/kernel/context-planner.js';
import { ContextCacheTracker } from '../src/kernel/engine/context-cache-tracker.js';
import { partitionDeferredTools } from '../src/kernel/engine/deferred-tools.js';
import { systemPromptMessage } from '../src/kernel/prompt/sections.js';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import { snapshotToolCatalog } from '../src/kernel/providers/canonical-json.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import { createOpenAiResponsesProvider } from '../src/kernel/providers/openai-responses.js';
import type { ChatMessage, FetchLike, StreamEvent } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { createStepUsage } from '../src/kernel/turn-usage.js';
import { WorkerLoop } from '../src/kernel/worker-loop.js';
import { prepareWorkerContext } from '../src/kernel/worker/context.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function mkTmpDir(prefix = 'wave43-kv-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDb(): HostDatabase {
  const db = new HostDatabase(mkTmpDir('wave43-db-'));
  cleanups.push(() => db.close());
  return db;
}

async function drainEvents(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

function makeSseResponse(frames: string[], status = 200): Response {
  return new Response(frames.join(''), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/json' : 'text/event-stream' },
  });
}

describe('Wave 43F: Host Prompt KV & Provider Wire Parity', () => {
  describe('1. [P0] turn-usage prefix ratio & unexpected-miss suppression', () => {
    function setupStepUsage(apiFormat: 'openai' | 'anthropic' = 'openai') {
      const db = makeDb();
      const router = new ModelRouter(db, { forceDemo: true });
      const fingerprints = new Map<string, RequestFingerprint>();
      const lastObservedContext = new Map();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const offeredTools = snapshotToolCatalog([
        { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } },
      ]);
      const candidate = {
        providerId: 'prov-1',
        profileId: 'prof-1',
        model: apiFormat === 'anthropic' ? 'claude-sonnet-4-6' : 'gpt-5',
        effort: 'default',
        contextWindowTokens: 128_000,
        providerConfig: {
          id: 'prov-1',
          name: 'Test',
          apiFormat,
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
        },
      } as never;
      const deps = {
        db,
        router,
        tracer: { startSpan: () => ({ id: 's' }), endSpan: () => {} } as never,
        modelObserver: { isEnabled: () => false, record: () => {} } as never,
        lastObservedContext,
        lastRequestFingerprints: fingerprints,
        contextCacheTracker: new ContextCacheTracker(),
        setSentPrefixState: () => {},
        setLastRequestFingerprint: (k: string, fp: RequestFingerprint) => fingerprints.set(k, fp),
      };
      const streamStub = {
        reply: { draft: { text: 'ok' }, firstTokenMs: null },
        reasoning: '',
        toolCalls: [],
        stopReason: 'stop',
      } as never;
      const makePlan = (messages: ChatMessage[]) => ({
        messages,
        rebuildReason: 'none' as const,
        estimatedTokens: 1000,
        selectMessagesForProvider: () => messages,
        nextSentState: {
          sourceHashes: messages.map((_, idx) => `h-${idx}`),
          messages,
          rebuiltTokens: 1000,
          appends: 0,
        },
      });
      return { fingerprints, lastObservedContext, warnSpy, offeredTools, candidate, deps, streamStub, makePlan };
    }

    it('computes hitRatio against prev.inputTokens and stores committedAtMs, inputTokens, cacheActive', () => {
      const { fingerprints, lastObservedContext, warnSpy, offeredTools, candidate, deps, streamStub, makePlan } =
        setupStepUsage('anthropic');
      const m0: ChatMessage[] = [{ role: 'system', content: 'Sys' }, { role: 'user', content: 'Step 0' }];
      const s0 = createStepUsage(deps, {
        convId: 'c1',
        userId: 'u1',
        requestId: 'r0',
        botId: 'b1',
        stepIndex: 0,
        stepStartMs: Date.now(),
        stepCompactionSeq: 0,
        offeredTools,
        prefixCacheKey: 'k1',
        plan: makePlan(m0),
        agg: { input: 0, output: 0 },
      });
      s0.record(candidate, { input: 10_000, output: 20, cacheRead: 0, cacheWrite: 10_000 }, null);
      s0.commit(candidate, streamStub);

      const fp0 = fingerprints.get('k1')!;
      expect(fp0.inputTokens).toBe(10_000);
      expect(fp0.cacheActive).toBe(true);
      expect(typeof fp0.committedAtMs).toBe('number');

      // Step 1 adds 25k tokens of new tool outputs/images (total input = 35k),
      // while the entire 10k prefix hits cache (9.5k / 10k = 95% >= 50%).
      const m1: ChatMessage[] = [
        ...m0,
        { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'read', arguments: {} }] },
        { role: 'tool', toolCallId: 't1', name: 'read', content: 'large payload' },
      ];
      const s1 = createStepUsage(deps, {
        convId: 'c1',
        userId: 'u1',
        requestId: 'r1',
        botId: 'b1',
        stepIndex: 1,
        stepStartMs: Date.now(),
        stepCompactionSeq: 0,
        offeredTools,
        prefixCacheKey: 'k1',
        plan: makePlan(m1),
        agg: { input: 0, output: 0 },
      });
      s1.record(candidate, { input: 35_000, output: 20, cacheRead: 9_500 }, null);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(lastObservedContext.get('c1')?.cacheBreakReason).toBeNull();
    });

    it('suppresses unexpected miss when prev.inputTokens < 4096 && !prev.cacheActive, or TTL expired, or non-caching provider', () => {
      // Case A: prev.inputTokens < 4096 && !prev.cacheActive -> suppressed even when step 1 grows >= 4096
      {
        const { warnSpy, lastObservedContext, offeredTools, candidate, deps, streamStub, makePlan } =
          setupStepUsage('openai');
        const m0: ChatMessage[] = [{ role: 'user', content: 'Small prompt' }];
        const s0 = createStepUsage(deps, {
          convId: 'cA',
          userId: 'u1',
          requestId: 'r0',
          botId: 'b1',
          stepIndex: 0,
          stepStartMs: Date.now(),
          stepCompactionSeq: 0,
          offeredTools,
          prefixCacheKey: 'kA',
          plan: makePlan(m0),
          agg: { input: 0, output: 0 },
        });
        s0.record(candidate, { input: 2_000, output: 10, cacheRead: 0 }, null);
        s0.commit(candidate, streamStub);

        const s1 = createStepUsage(deps, {
          convId: 'cA',
          userId: 'u1',
          requestId: 'r1',
          botId: 'b1',
          stepIndex: 1,
          stepStartMs: Date.now(),
          stepCompactionSeq: 0,
          offeredTools,
          prefixCacheKey: 'kA',
          plan: makePlan([...m0, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'big' }]),
          agg: { input: 0, output: 0 },
        });
        s1.record(candidate, { input: 6_000, output: 10, cacheRead: 0 }, null);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(lastObservedContext.get('cA')?.cacheBreakReason).toBeNull();
      }

      // Case B: elapsed time since prev.committedAtMs exceeds resolvePromptCacheRetentionMs('openai', ...) (5m)
      {
        const { fingerprints, warnSpy, lastObservedContext, offeredTools, candidate, deps, streamStub, makePlan } =
          setupStepUsage('openai');
        const m0: ChatMessage[] = [{ role: 'user', content: 'Turn 1' }];
        const s0 = createStepUsage(deps, {
          convId: 'cB',
          userId: 'u1',
          requestId: 'r0',
          botId: 'b1',
          stepIndex: 0,
          stepStartMs: Date.now(),
          stepCompactionSeq: 0,
          offeredTools,
          prefixCacheKey: 'kB',
          plan: makePlan(m0),
          agg: { input: 0, output: 0 },
        });
        s0.record(candidate, { input: 10_000, output: 10, cacheRead: 0 }, null);
        s0.commit(candidate, streamStub);
        // Backdate committedAtMs beyond 5m openai retention
        const fp = fingerprints.get('kB')!;
        fingerprints.set('kB', { ...fp, committedAtMs: Date.now() - 6 * 60_000 });

        const s1 = createStepUsage(deps, {
          convId: 'cB',
          userId: 'u1',
          requestId: 'r1',
          botId: 'b1',
          stepIndex: 0,
          stepStartMs: Date.now(),
          stepCompactionSeq: 0,
          offeredTools,
          prefixCacheKey: 'kB',
          plan: makePlan([...m0, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'Turn 2' }]),
          agg: { input: 0, output: 0 },
        });
        s1.record(candidate, { input: 10_500, output: 10, cacheRead: 0 }, null);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(lastObservedContext.get('cB')?.cacheBreakReason).toBeNull();
      }

      // Case C: prior warm-eligible steps for (providerId, model) had zero cacheRead/cacheWrite
      {
        const { warnSpy, lastObservedContext, offeredTools, candidate, deps, streamStub, makePlan } =
          setupStepUsage('openai');
        const m0: ChatMessage[] = [{ role: 'user', content: 'Turn 1' }];
        const s0 = createStepUsage(deps, {
          convId: 'cC',
          userId: 'u1',
          requestId: 'r0',
          botId: 'b1',
          stepIndex: 0,
          stepStartMs: Date.now(),
          stepCompactionSeq: 0,
          offeredTools,
          prefixCacheKey: 'kC',
          plan: makePlan(m0),
          agg: { input: 0, output: 0 },
        });
        s0.record(candidate, { input: 10_000, output: 10, cacheRead: 0 }, null);
        s0.commit(candidate, streamStub);

        const m1 = [...m0, { role: 'assistant' as const, content: 'ok' }, { role: 'user' as const, content: 'Turn 2' }];
        const s1 = createStepUsage(deps, {
          convId: 'cC',
          userId: 'u1',
          requestId: 'r1',
          botId: 'b1',
          stepIndex: 1,
          stepStartMs: Date.now(),
          stepCompactionSeq: 0,
          offeredTools,
          prefixCacheKey: 'kC',
          plan: makePlan(m1),
          agg: { input: 0, output: 0 },
        });
        // First warm-eligible miss warns once
        s1.record(candidate, { input: 10_500, output: 10, cacheRead: 0 }, null);
        s1.commit(candidate, streamStub);
        expect(warnSpy).toHaveBeenCalledTimes(1);

        // Subsequent warm-eligible steps on same non-caching (providerId, model) suppress alert
        warnSpy.mockClear();
        const m2 = [...m1, { role: 'assistant' as const, content: 'ok2' }, { role: 'user' as const, content: 'Turn 3' }];
        const s2 = createStepUsage(deps, {
          convId: 'cC',
          userId: 'u1',
          requestId: 'r2',
          botId: 'b1',
          stepIndex: 2,
          stepStartMs: Date.now(),
          stepCompactionSeq: 0,
          offeredTools,
          prefixCacheKey: 'kC',
          plan: makePlan(m2),
          agg: { input: 0, output: 0 },
        });
        s2.record(candidate, { input: 11_000, output: 10, cacheRead: 0 }, null);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(lastObservedContext.get('cC')?.cacheBreakReason).toBeNull();
      }
    });
  });

  describe('2. [P1] OpenRouter cache_control keeps Step 0 user0 wire format identical on Step 1+', () => {
    it.each(['anthropic/claude-sonnet-4', 'google/gemini-2.5-pro'])(
      'preserves firstUser cache_control on Step 1+ for %s',
      async (model) => {
        const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
        const fetchImpl: FetchLike = async (_url, init) => {
          bodies.push(JSON.parse(String(init.body)));
          return makeSseResponse([
            'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ]);
        };
        const provider = createOpenAiChatProvider(
          {
            id: 'or',
            name: 'OpenRouter',
            apiFormat: 'openai',
            baseUrl: 'https://openrouter.ai/api/v1',
            apiKey: 'sk-or',
          },
          fetchImpl,
        );

        const step0Msgs: ChatMessage[] = [
          { role: 'system', content: 'Static system instructions\n\nBot suffix', cachePrefixLength: 26 },
          { role: 'user', content: 'Inspect the repository' },
        ];
        await drainEvents(provider.stream({ model, promptCache: true, messages: step0Msgs }));

        const step1Msgs: ChatMessage[] = [
          ...step0Msgs,
          { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'a.ts' } }] },
          { role: 'tool', toolCallId: 'c1', name: 'read', content: 'file contents' },
        ];
        await drainEvents(provider.stream({ model, promptCache: true, messages: step1Msgs }));

        expect(bodies).toHaveLength(2);
        // Step 0 prefix [system, user0] must be byte-identical to Step 1 prefix [system, user0]
        expect(bodies[1]!.messages[0]).toEqual(bodies[0]!.messages[0]);
        expect(bodies[1]!.messages[1]).toEqual(bodies[0]!.messages[1]);
        expect(bodies[1]!.messages[1]).toEqual({
          role: 'user',
          content: [{ type: 'text', text: 'Inspect the repository', cache_control: { type: 'ephemeral' } }],
        });
        // Step 1 also marks lastStable (tool result) as the 3rd breakpoint
        expect(bodies[1]!.messages[3]).toEqual({
          role: 'tool',
          tool_call_id: 'c1',
          content: [{ type: 'text', text: 'file contents', cache_control: { type: 'ephemeral' } }],
        });
      },
    );
  });

  describe('3. [P1] Forked/handoff subagents propagate baseToolCount for cohort prompt_cache_key parity', () => {
    it.each(['openai', 'openai-responses'] as const)(
      'keeps prompt_cache_key identical between parent after ToolSearch and handoff worker on %s',
      async (apiFormat) => {
        const tmpDir = mkTmpDir(`wave43-handoff-${apiFormat}-`);
        const captured: Array<{
          headers: Record<string, string>;
          body: Record<string, unknown>;
        }> = [];
        const fetchImpl: FetchLike = async (_url, init) => {
          const headers = (init.headers ?? {}) as Record<string, string>;
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          captured.push({ headers, body });
          if (apiFormat === 'openai') {
            return makeSseResponse([
              'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n',
              'data: [DONE]\n\n',
            ]);
          }
          return makeSseResponse([
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"done"}\n\n',
            'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","model":"gpt-5","usage":{"input_tokens":100,"output_tokens":5}}}\n\n',
          ]);
        };

        const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: false });
        cleanups.push(() => server.stop());
        const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
        server.db.saveModelConfig({
          providers: [
            {
              id: 'p-relay',
              name: 'Relay',
              apiFormat,
              baseUrl: 'https://relay.example.com/v1',
              apiKey: 'sk-test',
            },
          ],
          profiles: [{ id: 'prof-1', name: 'GPT-5', providerId: 'p-relay', model: 'gpt-5' }],
          defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
        });
        server.router.reloadFromDb();
        (server.router as unknown as { opts: { fetchImpl?: FetchLike } }).opts.fetchImpl = fetchImpl;
        await server.start(false);

        const catalog = server.kernel.tools.getToolsForAgent('main', {
          conversationAgentId: 'main',
          userId: admin.id,
        });
        const partOpts = { enabled: true, threshold: 5 };
        const basePart = partitionDeferredTools(catalog, new Set(), partOpts);
        const deferredToolName = basePart.deferredCatalog[0]?.name ?? 'ManagePlugin';
        const afterSearch = partitionDeferredTools(catalog, new Set([deferredToolName]), partOpts);
        expect(afterSearch.activeTools.length).toBeGreaterThan(basePart.baseToolCount);

        const staticSys = 'S'.repeat(700);
        const parentMessages: ChatMessage[] = [
          { role: 'system', content: staticSys, cachePrefixLength: staticSys.length },
          { role: 'user', content: 'Run check' },
          { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'ToolSearch', arguments: {} }] },
          { role: 'tool', toolCallId: 'tc1', name: 'ToolSearch', content: JSON.stringify({ ok: true, activated: [deferredToolName] }) },
        ];

        // 1) Parent request (with baseToolCount and ToolSearch-activated ExtraPluginTool)
        for await (const _ of server.router.streamWithFallback('main', {
          messages: parentMessages,
          tools: afterSearch.activeTools,
          toolOrder: 'session',
          baseToolCount: afterSearch.baseToolCount,
          promptCache: true,
          metadata: { agentId: 'main', botId: 'main', tenantKey: admin.id },
        })) {
          // drain
        }

        // 2) Handoff worker via WorkerLoop (must propagate sentState.baseToolCount into WorkerContext & router)
        const kernel = server.kernel as unknown as {
          workerActivity: ConstructorParameters<typeof WorkerLoop>[0]['workerActivity'];
          voiceActivity: ConstructorParameters<typeof WorkerLoop>[0]['voiceActivity'];
          pendingWorkLedger: ConstructorParameters<typeof WorkerLoop>[0]['pendingWorkLedger'];
          toolJournal: ConstructorParameters<typeof WorkerLoop>[0]['toolJournal'];
          subagents: ConstructorParameters<typeof WorkerLoop>[0]['subagents'];
          summarizer: ConstructorParameters<typeof WorkerLoop>[0]['summarizer'];
          toolSpills: ConstructorParameters<typeof WorkerLoop>[0]['toolSpills'];
          workingState: ConstructorParameters<typeof WorkerLoop>[0]['workingState'];
          autoReviewCache: ConstructorParameters<typeof WorkerLoop>[0]['autoReviewCache'];
          history: ConstructorParameters<typeof WorkerLoop>[0]['history'];
          results: ConstructorParameters<typeof WorkerLoop>[0]['results'];
          turnAttachments: ConstructorParameters<typeof WorkerLoop>[0]['turnAttachments'];
          summaries: ConstructorParameters<typeof WorkerLoop>[0]['summaries'];
          approvals: ConstructorParameters<typeof WorkerLoop>[0]['approvals'];
          resolvePromptBoxEnv: ConstructorParameters<typeof WorkerLoop>[0]['resolvePromptBoxEnv'];
          syncActiveProgress: ConstructorParameters<typeof WorkerLoop>[0]['syncActiveProgress'];
          planRequestContext: ConstructorParameters<typeof WorkerLoop>[0]['planRequestContext'];
          getSentPrefixState: ConstructorParameters<typeof WorkerLoop>[0]['getSentPrefixState'];
          observations: ContextObservations;
        };

        const sentState: SentPrefixState = {
          sourceHashes: parentMessages.map((_, i) => `h-${i}`),
          messages: parentMessages,
          rebuiltTokens: 500,
          appends: 1,
          tools: afterSearch.activeTools,
          baseToolCount: afterSearch.baseToolCount,
          model: 'gpt-5',
          providerId: 'p-relay',
        };
        const workerLoop = new WorkerLoop({
          db: server.db,
          router: server.router,
          connectors: undefined,
          observations: kernel.observations,
          workerActivity: kernel.workerActivity,
          voiceActivity: kernel.voiceActivity,
          prompts: server.kernel.prompts,
          tools: server.kernel.tools,
          pendingWorkLedger: kernel.pendingWorkLedger,
          toolJournal: kernel.toolJournal,
          subagents: kernel.subagents,
          summarizer: kernel.summarizer,
          contextCacheTracker: server.kernel.contextCacheTracker,
          toolSpills: kernel.toolSpills,
          workingState: kernel.workingState,
          autoReviewCache: kernel.autoReviewCache,
          isDemoLlmMode: () => false,
          getSentPrefixState: (...args: Parameters<typeof kernel.getSentPrefixState>) =>
            kernel.getSentPrefixState(...args),
          resolvePromptBoxEnv: (...args: Parameters<typeof kernel.resolvePromptBoxEnv>) =>
            kernel.resolvePromptBoxEnv(...args),
          syncActiveProgress: (...args: Parameters<typeof kernel.syncActiveProgress>) =>
            kernel.syncActiveProgress(...args),
          planRequestContext: (...args: Parameters<typeof kernel.planRequestContext>) =>
            kernel.planRequestContext(...args),
          results: kernel.results,
          turnAttachments: kernel.turnAttachments,
          history: kernel.history,
          summaries: kernel.summaries,
          approvals: kernel.approvals,
        });

        const handle = workerLoop.executeSubagentLoop({
          parentAgentId: 'main',
          conversationAgentId: 'main',
          userId: admin.id,
          prompt: 'Continue check',
          subagentType: 'worker',
          background: true,
          handoff: {
            messages: parentMessages,
            sentState,
            tools: afterSearch.activeTools,
            routeSnapshot: server.router.snapshotRoute('main'),
            providerId: 'p-relay',
            profileId: 'prof-1',
            model: 'gpt-5',
            maxRemainingSteps: 4,
          },
        });
        const res = await handle.promise;
        expect(res.ok).toBe(true);
        expect(captured).toHaveLength(2);
        expect(typeof captured[0]!.body.prompt_cache_key).toBe('string');
        expect(captured[1]!.body.prompt_cache_key).toBe(captured[0]!.body.prompt_cache_key);
        expect(captured[1]!.headers['session-id']).toBe(captured[0]!.headers['session-id']);
      },
    );

    it('propagates cachedParent.baseToolCount into forked WorkerContext', async () => {
      const tmpDir = mkTmpDir('wave43-fork-ctx-');
      const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
      cleanups.push(() => server.stop());
      const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      await server.start(false);

      const speaker = server.db.getAgentRecord('main')!;
      const permitted = server.kernel.tools.getToolsForAgent('main', {
        conversationAgentId: 'main',
        userId: admin.id,
      });
      const baseTools = permitted.slice(0, 3);
      const kernel = server.kernel as unknown as {
        history: ConstructorParameters<typeof WorkerLoop>[0]['history'];
        turnAttachments: ConstructorParameters<typeof WorkerLoop>[0]['turnAttachments'];
        observations: ContextObservations;
        resolvePromptBoxEnv: ConstructorParameters<typeof WorkerLoop>[0]['resolvePromptBoxEnv'];
      };
      const parentSent: SentPrefixState = {
        sourceHashes: ['s0', 'u0'],
        messages: [
          { role: 'system', content: 'Sys' },
          { role: 'user', content: 'Hi' },
        ],
        rebuiltTokens: 100,
        appends: 0,
        tools: baseTools,
        baseToolCount: 2,
        model: 'gpt-5',
        providerId: 'p-1',
      };
      const sessionMock = {
        deps: {
          db: server.db,
          tools: server.kernel.tools,
          history: kernel.history,
          turnAttachments: kernel.turnAttachments,
          observations: kernel.observations,
          prompts: server.kernel.prompts,
          getSentPrefixState: () => parentSent,
          resolvePromptBoxEnv: (...args: Parameters<typeof kernel.resolvePromptBoxEnv>) =>
            kernel.resolvePromptBoxEnv(...args),
        },
        params: {
          parentAgentId: 'main',
          conversationAgentId: 'main',
          userId: admin.id,
          prompt: 'Inspect',
          subagentType: 'worker' as const,
          background: true,
          fork: true,
        },
        conv: speaker,
        speaker,
        activeWorktree: undefined,
        prepareWorkspace: async () => {},
      } as unknown as Parameters<typeof prepareWorkerContext>[0];

      const ctx = await prepareWorkerContext(
        sessionMock,
        { subagentId: 'sub-fork-1', signal: new AbortController().signal } as never,
        undefined,
        'GENERAL',
        false,
      );
      expect(ctx.shareParentCacheKey).toBe(true);
      expect(ctx.baseToolCount).toBe(2);
      expect(ctx.initialForkSentState?.baseToolCount).toBe(2);
    });
  });

  describe('4. [P1] Anthropic Step 0 caches system[1] when first user message is turnContinuation or reminder', () => {
    it('attaches cache_control to system[1] on Step 0 and keeps <= 4 breakpoints on Step 1', async () => {
      const bodies: Array<{ system: Array<Record<string, unknown>>; messages: Array<Record<string, unknown>> }> = [];
      const fetchImpl: FetchLike = async (_url, init) => {
        bodies.push(JSON.parse(String(init.body)));
        return makeSseResponse([
          'data: {"type":"message_stop"}\n\n',
        ]);
      };
      const provider = createAnthropicProvider(
        { id: 'anth', name: 'Anthropic', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-ant' },
        fetchImpl,
      );
      const shared = 'Shared system rules';
      const profile = '## Bot profile\n- Name: Alpha';
      const sysMsg = systemPromptMessage(
        {
          role: 'parent',
          promptId: 'parent',
          prompt: `${shared}\n\n${profile}`,
          staticDigest: 'd1',
          sections: [{ tier: 'bot', key: 'profile', content: profile }],
          runtimeContext: { digest: 'r1', sections: [] },
        },
        `${shared}\n\n${profile}`,
      );

      // Step 0 with turnContinuation user message
      await drainEvents(
        provider.stream({
          model: 'claude-sonnet-4-6',
          promptCache: true,
          tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }],
          messages: [sysMsg, { role: 'user', content: 'Continue autonomous task.', turnContinuation: true }],
        }),
      );
      expect(bodies[0]!.system).toEqual([
        { type: 'text', text: shared, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: `\n\n${profile}`, cache_control: { type: 'ephemeral' } },
      ]);
      expect(JSON.stringify(bodies[0]).match(/"cache_control"/g)).toHaveLength(3);

      // Step 0 with <system-reminder> user message + Step 1 tool_result
      await drainEvents(
        provider.stream({
          model: 'claude-sonnet-4-6',
          promptCache: true,
          tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }],
          messages: [
            sysMsg,
            { role: 'user', content: '<system-reminder>Heartbeat tick</system-reminder>' },
            { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'read', arguments: { path: 'x' } }] },
            { role: 'tool', toolCallId: 't1', name: 'read', content: 'ok' },
          ],
        }),
      );
      expect(bodies[1]!.system).toEqual([
        { type: 'text', text: shared, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: `\n\n${profile}`, cache_control: { type: 'ephemeral' } },
      ]);
      // tools (1) + system[0] (1) + system[1] (1) + tool_result (1) = 4
      expect(JSON.stringify(bodies[1]).match(/"cache_control"/g)).toHaveLength(4);
    });
  });

  describe('5. [P1] Wire/fingerprint desync on providerAdaptation mutations & un-originated reasoning', () => {
    it('strips prior-turn reasoning when reasoningOrigin is absent (matching openai-chat wire stripping)', async () => {
      const priorAssistant: ChatMessage = {
        role: 'assistant',
        content: 'Checked files.',
        reasoning: 'secret prior thought without origin',
      };
      const priorPlain: ChatMessage = {
        role: 'assistant',
        content: 'Plain reply.',
      };
      const priorResponses: ChatMessage = {
        role: 'assistant',
        content: 'Responses reply.',
        reasoning: 'responses summary',
        reasoningOrigin: { apiFormat: 'openai-responses' },
      };
      const plan = await planContext(
        [
          { role: 'system', content: 'Sys' },
          { role: 'user', content: 'Turn 1' },
          priorAssistant,
          priorPlain,
          priorResponses,
          { role: 'user', content: 'Turn 2' },
        ],
        { maxContextTokens: 128_000 },
      );

      expect(plan.messages[2]).toEqual({ role: 'assistant', content: 'Checked files.' });
      expect((plan.messages[2] as { reasoning?: string }).reasoning).toBeUndefined();
      // Plain assistant messages without reasoning/origin keep identity (no unnecessary clone)
      expect(plan.messages[3]).toEqual(priorPlain);
      // openai-responses reasoning stays untouched
      expect(plan.messages[4]).toEqual(priorResponses);
    });

    it('classifies 400 providerAdaptation mutations as history-rewritten instead of provider-evicted-or-cold', async () => {
      const db = makeDb();
      let callIdx = 0;
      const fetchImpl: FetchLike = async (_url, init) => {
        callIdx += 1;
        const body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; reasoning_content?: string }> };
        if (callIdx === 2 && body.messages.some((m) => m.reasoning_content !== undefined)) {
          return makeSseResponse(
            [JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_content', param: 'reasoning_content' } })],
            400,
          );
        }
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10000,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":0}}}\n\n',
          'data: [DONE]\n\n',
        ]);
      };
      db.saveModelConfig({
        providers: [
          {
            id: 'p-or',
            name: 'Relay',
            apiFormat: 'openai',
            baseUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-test',
          },
        ],
        profiles: [{ id: 'prof-or', name: 'Chat', providerId: 'p-or', model: 'deepseek-chat' }],
        defaultRoute: { profileId: 'prof-or', effort: 'default', fallbacks: [] },
      });
      const router = new ModelRouter(db, { forceDemo: false, fetchImpl });
      const fingerprints = new Map<string, RequestFingerprint>();
      const lastObservedContext = new Map();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const offeredTools = snapshotToolCatalog([]);
      const deps = {
        db,
        router,
        tracer: { startSpan: () => ({ id: 's' }), endSpan: () => {} } as never,
        modelObserver: { isEnabled: () => false, record: () => {} } as never,
        lastObservedContext,
        lastRequestFingerprints: fingerprints,
        contextCacheTracker: new ContextCacheTracker(),
        setSentPrefixState: () => {},
        setLastRequestFingerprint: (k: string, fp: RequestFingerprint) => fingerprints.set(k, fp),
      };
      const msgs: ChatMessage[] = [
        { role: 'system', content: 'Sys' },
        { role: 'user', content: 'Run' },
        { role: 'assistant', content: '', reasoning: 'thought', reasoningOrigin: { apiFormat: 'openai', providerId: 'p-or', model: 'deepseek-chat' }, toolCalls: [{ id: 'c1', name: 'read', arguments: {} }] },
        { role: 'tool', toolCallId: 'c1', name: 'read', content: 'ok' },
      ];
      const streamStub = {
        reply: { draft: { text: 'ok' }, firstTokenMs: null },
        reasoning: '',
        toolCalls: [],
        stopReason: 'stop',
      } as never;

      // Step 0 succeeds with default adaptation (before reasoning_content triggers 400)
      const s0Msgs = msgs.slice(0, 2);
      const s0 = createStepUsage(deps, {
        convId: 'c-adapt',
        userId: 'u1',
        requestId: 'r0',
        botId: 'main',
        stepIndex: 0,
        stepStartMs: Date.now(),
        stepCompactionSeq: 0,
        offeredTools,
        prefixCacheKey: 'main:main:chat',
        plan: {
          messages: s0Msgs,
          rebuildReason: 'none',
          estimatedTokens: 100,
          selectMessagesForProvider: () => s0Msgs,
          nextSentState: { sourceHashes: ['a', 'b'], messages: s0Msgs, rebuiltTokens: 100, appends: 0 },
        },
        agg: { input: 0, output: 0 },
      });
      for await (const { event, candidate } of router.streamWithFallback('main', {
        messages: s0Msgs,
        promptCache: true,
      })) {
        if (event.type === 'usage') s0.record(candidate, event.usage, null);
      }
      s0.commit(router.resolveCandidates('main')[0]!, streamStub);
      expect(fingerprints.get('main:main:chat')?.adaptationVersion).toBeUndefined();

      // Step 1 triggers 400 on reasoning_content -> adaptation.stripReasoning = true -> retry succeeds with 0 cacheRead
      const s1 = createStepUsage(deps, {
        convId: 'c-adapt',
        userId: 'u1',
        requestId: 'r1',
        botId: 'main',
        stepIndex: 1,
        stepStartMs: Date.now(),
        stepCompactionSeq: 0,
        offeredTools,
        prefixCacheKey: 'main:main:chat',
        plan: {
          messages: msgs,
          rebuildReason: 'none',
          estimatedTokens: 200,
          selectMessagesForProvider: () => msgs,
          nextSentState: { sourceHashes: ['a', 'b', 'c', 'd'], messages: msgs, rebuiltTokens: 100, appends: 1 },
        },
        agg: { input: 0, output: 0 },
      });
      let lastCand = router.resolveCandidates('main')[0]!;
      for await (const { event, candidate } of router.streamWithFallback('main', {
        messages: msgs,
        promptCache: true,
      })) {
        lastCand = candidate;
        if (event.type === 'usage') s1.record(candidate, event.usage, null);
      }
      s1.commit(lastCand, streamStub);

      expect(lastObservedContext.get('c-adapt')).toMatchObject({
        cacheStatus: 'history-rewritten',
        cacheBreakReason: 'history-rewritten',
      });
      expect(warnSpy).not.toHaveBeenCalled();
      expect(fingerprints.get('main:main:chat')?.adaptationVersion).toBe('sr|');

      // Direct classifyPrefixCacheStatus check for dropped parameter digest changes
      const baseFp: RequestFingerprint = {
        providerId: 'p',
        model: 'm',
        effort: 'default',
        toolsDigest: 'td',
        messageDigests: ['m0', 'm1'],
        compactionSeq: 0,
      };
      expect(
        classifyPrefixCacheStatus(baseFp, {
          ...baseFp,
          adaptationVersion: '|cache_control,prompt_cache_key',
          messageDigests: ['m0', 'm1', 'm2'],
        }),
      ).toBe('history-rewritten');
    });
  });
});
