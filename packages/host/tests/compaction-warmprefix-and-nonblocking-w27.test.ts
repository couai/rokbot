import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import {
  AutoCompactionController,
  selectCompactionArchiveEntries,
} from '../src/kernel/compaction.js';
import {
  SummarizationOrchestrator,
  type SummarizableEntry,
} from '../src/kernel/engine/summarization-orchestrator.js';
import type { ChatMessage, ToolSpec } from '../src/kernel/providers/types.js';
import { ModelRouter } from '../src/kernel/router.js';
import { SummaryStreams } from '../src/kernel/summary-streams.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

function deferred<T = string>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w27-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('tenant-u1', 'u1', 'User 1', 'hash', 'admin', ?, ?)",
    )
    .run(now, now);
  db.db
    .prepare(
      "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES ('main', 'Main', 'tenant-u1', 0, ?, ?)",
    )
    .run(now, now);
  return {
    dir,
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function startMockOpenAiChatServer(
  handler: (body: Record<string, unknown>, callIndex: number) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const idx = bodies.length;
      bodies.push(body);
      const out = handler(body, idx);

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (out.text) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: out.text }, finish_reason: null }] })}\n\n`,
        );
      }
      if (out.toolCalls && out.toolCalls.length > 0) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: out.toolCalls.map((tc, i) => ({
                    index: i,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  })),
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
        );
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: 18_000,
            completion_tokens: 12,
            prompt_tokens_details: { cached_tokens: 16_000 },
          },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404).end();
  });

  return new Promise<{ url: string; bodies: Array<Record<string, unknown>>; close: () => Promise<void> }>(
    (resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        resolve({
          url: `http://127.0.0.1:${addr.port}/v1`,
          bodies,
          close: () => new Promise<void>((r) => server.close(() => r())),
        });
      });
    },
  );
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Wave 27F: warmPrefix cohort KV parity & speculative summary alignment', () => {
  it.each(['openai', 'openai-responses'] as const)(
    'passes tenantKey, cohort-eligible scenario, and baseToolCount on warmPrefix so prompt_cache_key matches live %s turn',
    async (apiFormat) => {
      const { db, cleanup } = makeTempDb();
      cleanups.push(cleanup);

      const captured: Array<{
        headers: Record<string, string>;
        body: Record<string, unknown>;
      }> = [];
      let failWarmOnce = false;

      const customFetch: typeof fetch = async (_url, init) => {
        const headers: Record<string, string> = {};
        if (init?.headers) {
          new Headers(init.headers).forEach((v, k) => {
            headers[k.toLowerCase()] = v;
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        captured.push({ headers, body });

        if (failWarmOnce) {
          failWarmOnce = false;
          return new Response(JSON.stringify({ error: { message: 'warm prefix rejected' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }

        const sse =
          apiFormat === 'openai-responses'
            ? [
                `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: 'Summary text' })}\n\n`,
                `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', model: 'gpt-6-test', usage: { input_tokens: 100, output_tokens: 10 } } })}\n\n`,
              ].join('')
            : [
                `data: ${JSON.stringify({ choices: [{ delta: { content: 'Summary text' }, finish_reason: 'stop' }] })}\n\n`,
                'data: [DONE]\n\n',
              ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      };

      db.saveModelConfig({
        version: 1,
        providers: [
          {
            id: 'relay',
            name: 'Relay',
            apiFormat,
            baseUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-test-123',
          },
        ],
        profiles: [
          {
            id: 'chat-prof',
            name: 'Chat',
            providerId: 'relay',
            model: 'gpt-6-test',
          },
          {
            id: 'cmp-prof',
            name: 'Cold Compaction',
            providerId: 'relay',
            model: 'gpt-6-cold',
          },
        ],
        defaultRoute: { profileId: 'chat-prof', effort: 'default', fallbacks: [] },
        scenarioRoutes: { compaction: { profileId: 'cmp-prof' } },
      });

      const router = new ModelRouter(db, { fetchImpl: customFetch });
      const summaries = new SummaryStreams({ db, router });

      const staticSys = `Static policy prefix.\n${'Always preserve exact KV prefix alignment. '.repeat(25)}`;
      expect(staticSys.length).toBeGreaterThanOrEqual(512);

      const tools: ToolSpec[] = [
        { name: 'AlphaTool', description: 'Alpha tool', parameters: { type: 'object', properties: {} } },
        { name: 'BetaTool', description: 'Beta tool', parameters: { type: 'object', properties: {} } },
        // Simulated ToolSearch-activated tail tool beyond baseToolCount
        { name: 'ZetaDeferredTool', description: 'Deferred tool', parameters: { type: 'object', properties: {} } },
      ];
      const baseToolCount = 2;

      const warmMessages: ChatMessage[] = [
        { role: 'system', content: staticSys },
        { role: 'user', content: 'Earlier user message' },
        { role: 'assistant', content: 'Earlier assistant reply' },
      ];

      // 1. Live chat turn request (baseToolCount=2, tenantKey='tenant-u1', no scenario)
      for await (const _ev of router.streamWithFallback('main', {
        messages: [...warmMessages, { role: 'user', content: 'Next live question' }],
        tools,
        toolOrder: 'session',
        baseToolCount,
        signal: new AbortController().signal,
        metadata: { agentId: 'main', botId: 'main', tenantKey: 'tenant-u1' },
      })) {
        // drain
      }

      // 2. Warm compaction request via SummaryStreams.streamSummaryText
      const warmRes = await summaries.streamSummaryText({
        agentId: 'main',
        systemPrompt: 'Summarize',
        transcriptText: 'Earlier conversation',
        signal: new AbortController().signal,
        warmPrefix: { messages: warmMessages, tools, baseToolCount },
      });
      expect(warmRes).toBe('Summary text');

      // 3. Cold fallback attempt when warm attempt fails (must route to scenario: 'compaction' cleanly)
      failWarmOnce = true;
      const coldRes = await summaries.streamSummaryText({
        agentId: 'main',
        systemPrompt: 'Summarize',
        transcriptText: 'Earlier conversation',
        signal: new AbortController().signal,
        warmPrefix: { messages: warmMessages, tools, baseToolCount },
      });
      expect(coldRes).toBe('Summary text');

      expect(captured).toHaveLength(4);
      const liveReq = captured[0]!;
      const warmReq = captured[1]!;
      const coldReq = captured[3]!;

      expect(liveReq.body.prompt_cache_key).toBeTruthy();
      expect(warmReq.body.prompt_cache_key).toBe(liveReq.body.prompt_cache_key);
      expect(warmReq.headers['session-id']).toBe(liveReq.headers['session-id']);
      expect(warmReq.body.model).toBe('gpt-6-test');

      // Cold fallback stays separated on the compaction scenario route without tools
      expect(coldReq.body.model).toBe('gpt-6-cold');
      expect(coldReq.body.tools).toBeUndefined();
      expect(coldReq.body.prompt_cache_key).not.toBe(liveReq.body.prompt_cache_key);
    },
  );

  it('aligns maybeStartBackgroundSummarization across boundary, markers, and trailing send-message/turn-ended so post-turn compaction makes ZERO second LLM call', async () => {
    let summaryLlmCalls = 0;
    let step = 0;
    const mock = await startMockOpenAiChatServer((body) => {
      const msgs = body.messages as Array<{ content?: unknown }> | undefined;
      const lastContent = String(msgs?.at(-1)?.content ?? '');
      if (lastContent.includes('Summarize the conversation ABOVE') || lastContent.includes('7-section handoff note')) {
        summaryLlmCalls += 1;
        return { text: `## Standing User Rules & Preferences\n- Speculative summary #${summaryLlmCalls}` };
      }
      step += 1;
      if (step === 1) {
        return {
          toolCalls: [{ id: 'tc-list-1', name: 'ListNotes', arguments: {} }],
        };
      }
      return { text: 'Completed multi-step reply.' };
    });
    cleanups.push(mock.close);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w27-e2e-'));
    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      forceDemoLlm: false,
      boxMode: 'host',
      hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.db.saveMemoryConfig({ enabled: false, preCompactionFlush: false, autoDreamEnabled: false });
    server.db.saveModelConfig({
      version: 1,
      providers: [
        { id: 'mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' },
      ],
      profiles: [
        {
          id: 'prof',
          name: 'Primary',
          providerId: 'mock',
          model: 'mock-model',
          contextMode: 'auto',
          contextWindowTokens: 128_000,
          summaryThresholdTokens: 5_000,
        },
      ],
      defaultRoute: { profileId: 'prof', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    server.router.reloadFromDb();
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // Seed old entries + prior compaction boundary
    const pad = 'x'.repeat(900);
    for (let i = 1; i <= 6; i++) {
      server.db.appendTranscriptEntry('main', {
        kind: 'message',
        id: `old-${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `Old entry ${i}`,
        timestampMs: 1_700_000_000_000 + i * 100,
      });
    }
    const priorEndSeq = Number(server.db.getTranscriptEntry('main', 'old-6')!.seq);
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'cmp-prior',
      summary: 'Prior summary',
      isSummary: true,
      compactedCount: 6,
      compactedThroughSeq: priorEndSeq,
      timestampMs: 1_700_000_001_000,
    } as unknown as TolerantTranscriptEntry);

    // Seed post-boundary entries including non-model markers (`runtime-context`, `kickoff-*`, `contextExcluded`)
    // and a tool-call/tool-result pair right around the archive split boundary.
    for (let i = 1; i <= 18; i++) {
      server.db.appendTranscriptEntry('main', {
        kind: 'message',
        id: `live-${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `Live message ${i} ${pad}`,
        timestampMs: 1_700_000_002_000 + i * 100,
      });
      if (i === 5) {
        server.db.appendTranscriptEntry('main', {
          kind: 'runtime-context',
          id: 'rctx-1',
          content: 'runtime delta marker',
          timestampMs: 1_700_000_002_550,
        } as unknown as TolerantTranscriptEntry);
      }
      if (i === 6) {
        server.db.appendTranscriptEntry('main', {
          kind: 'send-message',
          id: 'kickoff-transient-1',
          message: { type: 'text', content: 'Working on it...' },
          timestampMs: 1_700_000_002_650,
        } as unknown as TolerantTranscriptEntry);
      }
      if (i === 8) {
        server.db.appendTranscriptEntry('main', {
          kind: 'turn-ended',
          id: 'te-silent-1',
          turnId: 'turn-silent-1',
          requestId: 'req-silent-1',
          status: 'completed',
          contextExcluded: true,
          timestampMs: 1_700_000_002_850,
        } as unknown as TolerantTranscriptEntry);
      }
    }

    const summarizeNowSpy = vi.spyOn(server.kernel.summarizer, 'summarizeNow');

    server.kernel.sendPrompt({
      agentId: 'main',
      userId: admin.id,
      prompt: 'Run a tool step and finish',
      clientNonce: 'w27-aligned-1',
    });
    await server.kernel.drainAgent('main');

    // Only ONE summary LLM call (the speculative background one); post-turn compaction hit cache with 0 extra calls!
    expect(summaryLlmCalls).toBe(1);
    expect(summarizeNowSpy).toHaveBeenCalledTimes(1);
    const summarizeResult = await summarizeNowSpy.mock.results[0]!.value;
    expect(summarizeResult.source).toBe('background_cache');

    const latestCmp = server.db.getLatestActiveCompaction('main');
    expect(latestCmp).not.toBeNull();
    expect(latestCmp!.id).not.toBe('cmp-prior');
    expect(latestCmp!.summary).toContain('Speculative summary #1');
    // Trailing send-message and turn-ended remain live after compactedThroughSeq (not skipped!).
    const afterCmp = server.db.getActiveTranscriptAfterSeq('main', latestCmp!.compactedThroughSeq!, 200);
    expect(afterCmp.some((e) => e.kind === 'send-message' && !e.id.startsWith('kickoff-'))).toBe(true);
    expect(afterCmp.some((e) => e.kind === 'turn-ended')).toBe(true);
  });

  it('awaits matching in-flight speculative summary in summarizeNow and rejects stale summary if history mutated before cutoff', async () => {
    const { db, cleanup } = makeTempDb();
    cleanups.push(cleanup);
    const bus = new EventBus(db);
    const summarizer = new SummarizationOrchestrator();
    const controller = new AutoCompactionController(db, bus, summarizer);

    for (let i = 1; i <= 24; i++) {
      db.appendTranscriptEntry('main', {
        kind: 'message',
        id: `m-${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `Turn ${i}`,
        timestampMs: 1_700_000_000_000 + i * 100,
      });
    }

    const bgGate = deferred<string>();
    const streamSummaryFn = vi.fn(async () => bgGate.promise);

    // Speculative job starts on the 8-entry prefix [m-1..m-8]
    const archiveAtStep0 = selectCompactionArchiveEntries(db, 'main', 16, { preferTailFastPath: true });
    expect(archiveAtStep0.map((e) => e.id)).toEqual(
      Array.from({ length: 8 }, (_, k) => `m-${k + 1}`),
    );
    expect(
      summarizer.maybeStartBackgroundSummarization({
        agentId: 'main',
        entries: archiveAtStep0 as unknown as SummarizableEntry[],
        estimatedTokens: 90_000,
        summaryThresholdTokens: 100_000,
        streamSummaryFn,
      }),
    ).toBe(true);
    expect(streamSummaryFn).toHaveBeenCalledTimes(1);

    // Trailing send-message + turn-ended arrive before post-turn compaction runs while bg job is still in flight
    db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'sm-final',
      message: { type: 'text', content: 'Final answer' },
      timestampMs: 1_700_000_010_000,
    });
    db.appendTranscriptEntry('main', {
      kind: 'turn-ended',
      id: 'te-final',
      turnId: 't-1',
      requestId: 'r-1',
      status: 'completed',
      timestampMs: 1_700_000_010_100,
    } as unknown as TolerantTranscriptEntry);

    const compactPromise = controller.compactIfNeededAsync({
      agentId: 'main',
      ownerUserId: 'tenant-u1',
      estimatedTokens: 120_000,
      summaryThresholdTokens: 100_000,
      useLlm: true,
      streamSummaryFn,
    });

    // Resolve the in-flight background summary shortly after compactIfNeededAsync started
    await new Promise((r) => setTimeout(r, 15));
    bgGate.resolve('In-flight speculative summary');

    const cmpRes = await compactPromise;
    expect(cmpRes.compacted).toBe(true);
    // te-final is a turn-ended marker excluded by AutoCompactionController.liveContextEntries
    expect(cmpRes.entryCountRetained).toBe(17);
    // Zero second LLM call!
    expect(streamSummaryFn).toHaveBeenCalledTimes(1);
    const cmp1 = db.getLatestActiveCompaction('main')!;
    expect(cmp1.summary).toBe('In-flight speculative summary');
    expect(cmp1.compactedThroughSeq).toBe(db.getTranscriptEntry('main', 'm-8')!.seq);

    // Now test mutation before cutoff: start speculative summary, then branch an entry before cutoff!
    const archive2 = selectCompactionArchiveEntries(db, 'main', 8, { preferTailFastPath: true });
    expect(archive2.length).toBeGreaterThan(0);
    const mutatedStreamFn = vi
      .fn()
      .mockResolvedValueOnce('Stale speculative summary')
      .mockResolvedValueOnce('Fresh post-mutation summary');
    expect(
      summarizer.maybeStartBackgroundSummarization({
        agentId: 'main',
        entries: archive2 as unknown as SummarizableEntry[],
        estimatedTokens: 90_000,
        summaryThresholdTokens: 100_000,
        streamSummaryFn: mutatedStreamFn,
      }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 15));

    // Mutate/branch an entry inside archive2 before cutoff
    db.markBranchedFromSeq('main', Number(archive2[1]!.seq), Number(archive2[1]!.seq));
    // Re-seed enough live entries so compaction still has >8 entries
    for (let i = 1; i <= 14; i++) {
      db.appendTranscriptEntry('main', {
        kind: 'message',
        id: `post-branch-${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `Post-branch ${i}`,
        timestampMs: 1_700_000_020_000 + i * 100,
      });
    }

    const resAfterBranch = await new AutoCompactionController(db, bus, summarizer).compactIfNeededAsync({
      agentId: 'main',
      ownerUserId: 'tenant-u1',
      estimatedTokens: 120_000,
      summaryThresholdTokens: 100_000,
      keepRecentEntries: 8,
      useLlm: true,
      streamSummaryFn: mutatedStreamFn,
    });
    expect(resAfterBranch.compacted).toBe(true);
    expect(mutatedStreamFn).toHaveBeenCalledTimes(2);
    expect(db.getLatestActiveCompaction('main')!.summary).toBe('Fresh post-mutation summary');
  });

  it('reuses speculative background summary when turn-started and turn-ended markers appear between turns inside toArchive', async () => {
    const { db, cleanup } = makeTempDb();
    cleanups.push(cleanup);
    const bus = new EventBus(db);
    const summarizer = new SummarizationOrchestrator();
    const controller = new AutoCompactionController(db, bus, summarizer);

    // Seed multi-turn history with turn-started/turn-ended markers interleaved INSIDE the archive prefix
    let ts = 1_700_000_000_000;
    for (let turn = 1; turn <= 12; turn++) {
      db.appendTranscriptEntry('main', {
        kind: 'turn-started',
        id: `ts-${turn}`,
        turnId: `t-${turn}`,
        requestId: `req-${turn}`,
        steeredEntryIds: [],
        timestampMs: ts++,
      } as unknown as TolerantTranscriptEntry);
      db.appendTranscriptEntry('main', {
        kind: 'message',
        id: `u-${turn}`,
        role: 'user',
        content: `User turn ${turn}`,
        timestampMs: ts++,
      });
      db.appendTranscriptEntry('main', {
        kind: 'message',
        id: `a-${turn}`,
        role: 'assistant',
        content: `Assistant turn ${turn}`,
        timestampMs: ts++,
      });
      db.appendTranscriptEntry('main', {
        kind: 'turn-ended',
        id: `te-${turn}`,
        turnId: `t-${turn}`,
        requestId: `req-${turn}`,
        status: 'completed',
        steeredEntryIds: [],
        durationMs: 10,
        usage: { input: 100, output: 20, total: 120 },
        timestampMs: ts++,
      } as unknown as TolerantTranscriptEntry);
    }

    const { prepareAutoCompactionPlan } = await import('../src/kernel/compaction.js');
    const bgPlan = prepareAutoCompactionPlan(db, 'main', 16, { preferTailFastPath: true });
    expect(bgPlan.toArchive).toHaveLength(8);
    expect(bgPlan.toArchive.some((e) => e.kind === 'turn-started' || e.kind === 'turn-ended')).toBe(false);

    const streamSummaryFn = vi.fn(async () => 'Speculative summary across turn markers');
    expect(
      summarizer.maybeStartBackgroundSummarization({
        agentId: 'main',
        entries: bgPlan.toArchive as unknown as SummarizableEntry[],
        estimatedTokens: 90_000,
        summaryThresholdTokens: 100_000,
        streamSummaryFn,
      }),
    ).toBe(true);

    // Append another turn (with markers) after speculative job started, simulating post-turn arrival
    db.appendTranscriptEntry('main', {
      kind: 'turn-started',
      id: 'ts-13',
      turnId: 't-13',
      requestId: 'req-13',
      steeredEntryIds: [],
      timestampMs: ts++,
    } as unknown as TolerantTranscriptEntry);
    db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'u-13',
      role: 'user',
      content: 'User turn 13',
      timestampMs: ts++,
    });
    db.appendTranscriptEntry('main', {
      kind: 'turn-ended',
      id: 'te-13',
      turnId: 't-13',
      requestId: 'req-13',
      status: 'completed',
      steeredEntryIds: [],
      durationMs: 10,
      usage: { input: 100, output: 20, total: 120 },
      timestampMs: ts++,
    } as unknown as TolerantTranscriptEntry);

    const cmpRes = await controller.compactIfNeededAsync({
      agentId: 'main',
      ownerUserId: 'tenant-u1',
      estimatedTokens: 120_000,
      summaryThresholdTokens: 100_000,
      useLlm: true,
      streamSummaryFn,
    });
    expect(cmpRes.compacted).toBe(true);
    // Zero second LLM call: AutoCompactionController excluded turn markers just like prepareAutoCompactionPlan!
    expect(streamSummaryFn).toHaveBeenCalledTimes(1);
    expect(db.getLatestActiveCompaction('main')!.summary).toBe('Speculative summary across turn markers');
  });
});
