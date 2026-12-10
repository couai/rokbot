import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildContextInspectResult,
  buildSessionContextSnapshot,
  categorizeContextPayload,
  createContextInspector,
  reconcileCategoryTokens,
} from '../runtime/context-inspector.mjs';
import { summarizeAgent } from '../runtime/host-summarize.mjs';
import { createModelSession } from '../runtime/model-session.mjs';
import { createContextApi } from '../server/context-api.mjs';

function sseResponse(text = 'OK', usage = { prompt_tokens: 1200, completion_tokens: 45, total_tokens: 1245, prompt_tokens_details: { cached_tokens: 900 } }, model = 'claude-sonnet-4-6') {
  const chunks = [
    `data: ${JSON.stringify({
      id: 'cmpl-ctx-1',
      model,
      choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
      usage,
    })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  return new Response(chunks, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('buildSessionContextSnapshot redacts secrets and strips raw image bytes', () => {
  const hugePng = Buffer.alloc(1024, 0x89);
  const snap = buildSessionContextSnapshot({
    messages: [
      { role: 'system', content: 'Use token sk-ant-secret1234567890 and Bearer abcdefghij1234' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Analyze this screenshot' },
          { type: 'image', image: hugePng, mimeType: 'image/png' },
        ],
      },
    ],
    tools: [
      { name: 'read_file', description: 'Read file with {"apiKey":"my-secret-value-123"}', parameters: { type: 'object', properties: {} } },
    ],
    candidate: { model: 'claude-sonnet-4-6', providerName: 'Anthropic', apiFormat: 'anthropic' },
    requestContext: { contextWindowTokens: 200_000, summaryThresholdTokens: 150_000 },
    usage: { inputTokens: 64900, cacheReadTokens: 60000, cacheWriteTokens: 1200, outputTokens: 300 },
    inFlight: false,
  });

  const serialized = JSON.stringify(snap);
  assert.doesNotMatch(serialized, /sk-ant-secret1234567890/);
  assert.doesNotMatch(serialized, /abcdefghij1234/);
  assert.doesNotMatch(serialized, /my-secret-value-123/);
  assert.equal(snap.messages[1].content[1].type, 'image-ref');
  assert.equal(snap.messages[1].content[1].byteLength, 1024);
  assert.equal(snap.tools[0].name, 'read_file');
});

test('categorizeContextPayload and reconcileCategoryTokens split into Magpie 4 categories and sum to observed tokens', () => {
  const messages = [
    { role: 'system', content: 'You are RokBot.' },
    {
      role: 'user',
      content: 'Read config.json',
    },
    {
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: 'tc-1', toolName: 'read_file', args: { path: 'config.json' } }],
    },
    {
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: 'tc-1', toolName: 'read_file', result: { ok: true, data: 'x'.repeat(800) } }],
    },
  ];
  const tools = [
    { name: 'read_file', description: 'Read a file from disk', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  ];
  const cat = categorizeContextPayload({ messages, tools });
  assert.equal(cat.counts.system, 1);
  assert.equal(cat.counts.tools, 1);
  assert.equal(cat.counts.toolResults, 1);
  assert.equal(cat.counts.conversation, 2);
  assert.ok(cat.items.some(it => it.category === 'tool_results' && it.title === 'read_file'));

  const reconciled = reconcileCategoryTokens(cat.rawTokens, 64900);
  const sum = reconciled.system + reconciled.tools + reconciled.toolResults + reconciled.conversation;
  assert.equal(sum, 64900);
});

test('buildContextInspectResult computes prompt cache hit rate, health, backend compaction threshold, and transcript fallback', () => {
  const liveSnapshot = buildSessionContextSnapshot({
    messages: [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Hello world' },
    ],
    tools: [{ name: 'bash', description: 'Run command', parameters: { type: 'object' } }],
    candidate: { model: 'claude-sonnet-4-6', providerName: 'sub2api', apiFormat: 'anthropic' },
    requestContext: { contextWindowTokens: 1_000_000, summaryThresholdTokens: 0 },
    usage: { inputTokens: 64900, cacheReadTokens: 63600, cacheWriteTokens: 1300, outputTokens: 200 },
    inFlight: false,
  });

  const inspected = buildContextInspectResult({
    agent: { id: 'bot-1', name: 'Tester', isGroup: false },
    liveSnapshot,
    autoCompactionConfig: { enabled: true, thresholdPercent: 75, capPercent: 90, idleMs: 300_000, minGrowthTokens: 1000 },
    isRunning: false,
    includeItems: true,
  });

  assert.equal(inspected.ok, true);
  assert.equal(inspected.source, 'live');
  assert.equal(inspected.usedTokens, 64900);
  assert.equal(inspected.contextWindowTokens, 1_000_000);
  assert.equal(inspected.remainingTokens, 935100);
  assert.equal(inspected.health, 'healthy');
  assert.equal(inspected.promptCache.supported, true);
  assert.equal(inspected.promptCache.hitRatePercent, 98);
  assert.equal(inspected.compaction.enabled, true);
  assert.equal(inspected.compaction.thresholdSource, 'percent');
  assert.ok(inspected.compaction.thresholdTokens > 0);
  assert.equal(inspected.compaction.capTokens, 900_000);

  // Transcript fallback starts from the newest summary checkpoint.
  const fallback = buildContextInspectResult({
    agent: { id: 'bot-1', name: 'Tester', isGroup: false },
    transcriptEntries: [
      { kind: 'message', role: 'user', content: 'Old message before compaction' },
      { kind: 'summary', summary: 'Compacted summary checkpoint' },
      { kind: 'message', role: 'user', content: 'Fresh message after compaction' },
    ],
    autoCompactionConfig: { enabled: true, thresholdTokens: 120_000, capPercent: 90, idleMs: 60_000 },
  });
  assert.equal(fallback.source, 'transcript');
  assert.equal(fallback.items.length, 2);
  assert.match(fallback.items[0].content, /Compacted summary checkpoint/);
  assert.equal(fallback.compaction.thresholdSource, 'absolute');
  assert.equal(fallback.compaction.thresholdTokens, 120_000);
});

test('model-session getContextSnapshot preserves prior usage during inFlight and clears inFlight on completion or abort', async () => {
  let callIndex = 0;
  let releaseSecond;
  const session = createModelSession({
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'test-key',
    model: 'claude-sonnet-4-6',
    apiFormat: 'openai',
    contextWindowTokens: 200_000,
    fetchImpl: async (_url, { signal }) => {
      callIndex += 1;
      if (callIndex === 1) return sseResponse('First reply');
      return await new Promise((resolve, reject) => {
        releaseSecond = () => resolve(sseResponse('Second reply', { prompt_tokens: 2400, completion_tokens: 20, total_tokens: 2420 }));
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });

  const observed = [];
  session.setContextSnapshotObserver(snap => observed.push(snap));

  const exec1 = session.getExecutor([{ role: 'user', content: 'Turn 1' }]);
  const s1 = exec1.stream({}, 'inv-1', []);
  for await (const _chunk of s1.fullStream) {}
  await s1.response;

  const afterTurn1 = session.getContextSnapshot();
  assert.equal(afterTurn1.inFlight, false);
  assert.equal(afterTurn1.usage.inputTokens, 1200);
  assert.equal(afterTurn1.usage.cacheReadTokens, 900);

  // Turn 2 enters inFlight: prior usage is preserved while streaming.
  const exec2 = session.getExecutor([{ role: 'user', content: 'Turn 1' }, { role: 'assistant', content: 'First reply' }, { role: 'user', content: 'Turn 2' }]);
  const ac = new AbortController();
  const s2 = exec2.stream({ signal: ac.signal }, 'inv-2', []);
  const pendingStep = s2.fullStream.next();
  await new Promise(resolve => setTimeout(resolve, 20));
  const midFlight = session.getContextSnapshot();
  assert.equal(midFlight.inFlight, true);
  assert.equal(midFlight.usage?.inputTokens, 1200);

  // Abort turn 2 -> inFlight resets to false.
  ac.abort(new DOMException('Cancelled', 'AbortError'));
  await assert.rejects(pendingStep);
  assert.equal(session.getContextSnapshot().inFlight, false);
  assert.ok(observed.length >= 3);
  if (releaseSecond) releaseSecond();
});

test('summarizeAgent with force:true interrupts an active run and completes compaction, or throws 409 on timeout', async () => {
  const agentId = '7bbf2710-6f8d-4393-a952-7c6392719ff6';

  const makeFixture = ({ clearOnInterrupt }) => {
    const session = { id: agentId };
    const lifecycle = {
      inFlightRunCounts: new Map([[session, 1]]),
      runningAgentIds() { return new Set([...this.inFlightRunCounts.keys()].map(s => s.id)); },
      beginSessionRun(s) { this.inFlightRunCounts.set(s, 1); },
      endSessionRun(s) { this.inFlightRunCounts.delete(s); },
      async enqueueExclusiveRun(_id, task) { return await task(); },
    };
    const runner = {
      promptGlue: { assembleTurnAction: async () => ({ action: 'orig' }) },
      async run() { return {}; },
    };
    const host = {
      transcript: {
        listAgentsSync: () => [{ id: agentId, name: 'Busy Bot', isGroup: false }],
        sessions: { resolveBackgroundSession: async () => session },
        runnerRegistry: { getRunner: () => runner },
        runLifecycle: lifecycle,
        roster: { emitAgentUpdate: async () => {} },
        interruptAgentRun: () => {
          if (clearOnInterrupt) {
            setTimeout(() => lifecycle.inFlightRunCounts.delete(session), 30);
          }
          return { hadActiveRun: true };
        },
      },
    };
    return host;
  };

  // Case 1: interrupt succeeds quickly -> returns forced: true, interruptedActiveRun: true
  const res = await summarizeAgent(makeFixture({ clearOnInterrupt: true }), {}, agentId, { force: true, interruptWaitMs: 1000 });
  assert.equal(res.ok, true);
  assert.equal(res.forced, true);
  assert.equal(res.interruptedActiveRun, true);

  // Case 2: active run never clears -> throws 409
  await assert.rejects(
    summarizeAgent(makeFixture({ clearOnInterrupt: false }), {}, agentId, { force: true, interruptWaitMs: 120 }),
    err => err.status === 409,
  );
});

test('createContextApi serves GET /local/context/overview, GET /local/context/:id, POST /local/context/:id/compact, and enforces tenant access', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-ctx-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const agentId = 'bot-alpha';
  const host = {
    transcript: {
      listAgentsSync: () => [{ id: agentId, name: 'Alpha', isGroup: false }, { id: 'bot-other', name: 'Other', isGroup: false }],
      runLifecycle: { runningAgentIds: () => new Set() },
      rokbotAutoCompaction: { getStatus: () => ({ enabled: true, config: { enabled: true, thresholdPercent: 75, capPercent: 90, idleMs: 300_000 }, agents: {} }) },
    },
  };
  const inspector = createContextInspector({
    host,
    dataDir: dir,
    getModelRouteSummary: () => ({ primary: { model: 'claude-sonnet-4-6', providerName: 'sub2api', apiFormat: 'anthropic', contextWindowTokens: 200_000 } }),
  });
  inspector.recordSnapshot(agentId, buildSessionContextSnapshot({
    messages: [{ role: 'system', content: 'Sys' }, { role: 'user', content: 'Hi there' }],
    tools: [],
    candidate: { model: 'claude-sonnet-4-6', providerName: 'sub2api', apiFormat: 'anthropic' },
    requestContext: { contextWindowTokens: 200_000, summaryThresholdTokens: 0 },
    usage: { inputTokens: 12000, cacheReadTokens: 8000, cacheWriteTokens: 0, outputTokens: 100 },
  }));

  const contextApi = createContextApi({
    hostCall: async (_method, args) => {
      if (args.action === 'rokbot.context.overview') return { items: await inspector.overview(args.agentIds) };
      if (args.action === 'rokbot.context.inspect') return await inspector.inspect(args.agentId, args);
      if (args.action === 'rokbot.context.compact') {
        inspector.noteCompacted(args.agentId, { source: 'manual-force', beforeTokens: 12000 });
        return { ok: true, agentId: args.agentId, status: 'completed', forced: true, interruptedActiveRun: false };
      }
      throw new Error(`Unexpected RPC ${args.action}`);
    },
    canAccessAgent: (_uid, id) => id === agentId,
    listAccessibleAgentIds: async () => [agentId],
    autoCompactionSettings: { current: () => ({ enabled: true, thresholdPercent: 75, capPercent: 90, idleMs: 300_000 }) },
    models: { publicConfig: async () => ({ profiles: [], providers: [] }) },
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const handled = await contextApi.handleContext({
        request: req,
        response: res,
        path: url.pathname,
        prefix: '/local',
        userId: 'user-1',
        url,
      });
      if (handled === false) {
        res.statusCode = 404;
        res.end('{}');
      }
    } catch (err) {
      res.statusCode = err.status ?? 500;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: err.message }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const ov = await fetch(`${base}/local/context/overview`).then(r => r.json());
  assert.equal(ov.ok, true);
  assert.equal(ov.items.length, 1);
  assert.equal(ov.items[0].usedTokens, 12000);

  const detail = await fetch(`${base}/local/context/${agentId}?includeItems=1`).then(r => r.json());
  assert.equal(detail.ok, true);
  assert.equal(detail.items.length, 2);
  assert.equal(detail.compaction.thresholdSource, 'percent');
  assert.ok(detail.compaction.thresholdTokens > 0);

  const forbidden = await fetch(`${base}/local/context/bot-other`);
  assert.equal(forbidden.status, 404);

  const compacted = await fetch(`${base}/local/context/${agentId}/compact`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ force: true }),
  }).then(r => r.json());
  assert.equal(compacted.ok, true);
  assert.equal(compacted.forced, true);
  assert.equal(compacted.snapshot.source, 'post-compaction');
  assert.ok(compacted.snapshot.usedTokens < 12000);
});
