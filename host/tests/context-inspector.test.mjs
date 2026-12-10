import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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
import { createContextApi } from '../server/context-api.mjs';

test('categorizeContextPayload splits system, tools, tool_results, conversation, redacts secrets, and strips image bytes', () => {
  const messages = [
    { role: 'system', content: 'You are a helpful coding assistant. Authorization: Bearer sk-super-secret-token-123456' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Inspect this screenshot' },
        { type: 'image', mimeType: 'image/png', image: 'data:image/png;base64,' + 'A'.repeat(2000) },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'Let me run a command.' },
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'RunShell', args: { cmd: 'ls -la' } },
      ],
    },
    {
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: 'call-1', result: { stdout: 'a.txt\nb.txt', token: 'sk-ant-api03-abcdef1234567890' } },
      ],
    },
  ];
  const tools = [
    {
      name: 'RunShell',
      description: 'Execute a shell command',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
    },
  ];

  const snapshot = buildSessionContextSnapshot({ messages, tools, inFlight: false });
  // Ensure raw base64 payload was stripped into an image-ref descriptor.
  const userImg = snapshot.messages[1].content[1];
  assert.equal(userImg.type, 'image-ref');
  assert.equal(userImg.mimeType, 'image/png');
  assert.ok(!('image' in userImg));

  const res = categorizeContextPayload({ messages: snapshot.messages, tools: snapshot.tools });
  assert.deepEqual(res.counts, { system: 1, tools: 1, toolResults: 1, conversation: 2 });
  assert.equal(res.items.length, 5);

  const sysItem = res.items.find(i => i.category === 'system');
  assert.ok(sysItem);
  assert.doesNotMatch(sysItem.content, /sk-super-secret-token-123456/);
  assert.match(sysItem.content, /\[redacted/);

  const toolResItem = res.items.find(i => i.category === 'tool_results');
  assert.equal(toolResItem.title, 'RunShell');
  assert.doesNotMatch(toolResItem.content, /sk-ant-api03-abcdef1234567890/);
});

test('reconcileCategoryTokens scales proportions to match observed provider inputTokens exactly', () => {
  const reconciled = reconcileCategoryTokens(
    { system: 1000, tools: 2000, toolResults: 12000, conversation: 5000 },
    64_900,
  );
  assert.equal(
    reconciled.system + reconciled.tools + reconciled.toolResults + reconciled.conversation,
    64_900,
  );
  assert.ok(reconciled.toolResults > reconciled.conversation);
  assert.ok(reconciled.conversation > reconciled.tools);
});

test('buildContextInspectResult resolves threshold precedence, prompt cache hit rate, health, and transcript fallback', () => {
  const snapshot = buildSessionContextSnapshot({
    messages: [
      { role: 'system', content: 'System prompt text' },
      { role: 'user', content: 'Hello world' },
    ],
    tools: [{ name: 'Search', description: 'Search docs', parameters: { type: 'object', properties: {} } }],
    candidate: {
      model: 'claude-sonnet-4-5',
      providerName: 'sub2api',
      apiFormat: 'anthropic',
      summaryThresholdTokens: 160_000,
    },
    requestContext: { contextWindowTokens: 1_000_000, summaryThresholdTokens: 160_000 },
    usage: { inputTokens: 140_000, cacheReadTokens: 130_000, cacheWriteTokens: 5_000, outputTokens: 800 },
  });

  const result = buildContextInspectResult({
    agent: { id: 'bot-1', name: 'Coder', isGroup: false },
    liveSnapshot: snapshot,
    autoCompactionConfig: { enabled: true, thresholdPercent: 75, capPercent: 90, idleMs: 300_000, minGrowthTokens: 1_000 },
    includeItems: true,
    category: 'all',
  });

  assert.equal(result.source, 'live');
  assert.equal(result.usedTokens, 140_000);
  assert.equal(result.contextWindowTokens, 1_000_000);
  assert.equal(result.remainingTokens, 860_000);
  assert.equal(result.health, 'near_threshold'); // 140K >= 160K * 0.8 (128K)
  assert.equal(result.compaction.enabled, true);
  assert.equal(result.compaction.thresholdTokens, 160_000);
  assert.equal(result.compaction.thresholdSource, 'model');
  assert.equal(result.promptCache.supported, true);
  assert.ok(result.promptCache.hitRatePercent > 90);

  // Disabled compaction still reports disabled cleanly.
  const disabledRes = buildContextInspectResult({
    agent: { id: 'bot-1', name: 'Coder', isGroup: false },
    liveSnapshot: snapshot,
    autoCompactionConfig: { enabled: false, idleMs: 300_000, minGrowthTokens: 1_000, capPercent: 90 },
  });
  assert.equal(disabledRes.compaction.enabled, false);
  assert.equal(disabledRes.compaction.thresholdTokens, null);
  assert.equal(disabledRes.compaction.thresholdSource, 'disabled');

  // Transcript fallback after a summary entry.
  const fallback = buildContextInspectResult({
    agent: { id: 'bot-1', name: 'Coder', isGroup: false },
    transcriptEntries: [
      { kind: 'message', role: 'user', content: 'Old message before summary' },
      { kind: 'summary', summary: 'Prior decisions summarized.' },
      { kind: 'message', role: 'user', content: 'Latest follow-up' },
    ],
    autoCompactionConfig: { enabled: true, capPercent: 90, idleMs: 300_000, minGrowthTokens: 1_000 },
    routeSummary: { primary: { model: 'gpt-5.2', contextWindowTokens: 400_000 } },
  });
  assert.equal(fallback.source, 'transcript');
  assert.equal(fallback.items.length, 2);
  assert.match(fallback.items[0].content, /Prior decisions summarized/);
  assert.equal(fallback.compaction.thresholdTokens, 360_000);
  assert.equal(fallback.compaction.thresholdSource, 'default-90%');
});

test('createContextInspector captures snapshots, persists across restarts, updates on noteCompacted, and serves contextApi HTTP', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rokbot-ctx-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const host = {
    transcript: {
      listAgentsSync: () => [
        { id: 'bot-a', name: 'Alpha', isGroup: false },
        { id: 'bot-other', name: 'Secret', isGroup: false },
      ],
    },
  };

  const inspector1 = createContextInspector({
    host,
    dataDir: dir,
    getModelRouteSummary: () => ({ primary: { model: 'claude-sonnet-4-5', providerName: 'Anthropic', contextWindowTokens: 200_000 } }),
  });

  const snap = buildSessionContextSnapshot({
    messages: [
      { role: 'system', content: 'Stay concise.' },
      { role: 'user', content: 'Analyze logs' },
    ],
    tools: [{ name: 'ReadFile', description: 'Read a file', parameters: { type: 'object' } }],
    candidate: { model: 'claude-sonnet-4-5', providerName: 'Anthropic', apiFormat: 'anthropic' },
    requestContext: { contextWindowTokens: 200_000, summaryThresholdTokens: 0 },
    usage: { inputTokens: 12_000, cacheReadTokens: 8_000, cacheWriteTokens: 1_000, outputTokens: 300 },
  });
  inspector1.recordSnapshot('bot-a', snap);

  // Fresh inspector instance reads persisted snapshot from disk.
  const inspector2 = createContextInspector({ host, dataDir: dir });
  const inspected = await inspector2.inspect('bot-a', { includeItems: true });
  assert.equal(inspected.source, 'cached');
  assert.equal(inspected.usedTokens, 12_000);
  assert.equal(inspected.breakdown.toolsCount, 1);

  // noteCompacted resets history to post-compaction summary.
  inspector2.noteCompacted('bot-a', { source: 'manual-force', beforeTokens: 12_000 });
  const postCompact = await inspector2.inspect('bot-a', { includeItems: true });
  assert.equal(postCompact.source, 'post-compaction');
  assert.ok(postCompact.usedTokens < 12_000);
  assert.equal(postCompact.compaction.lastCompacted.inputTokensAtCompaction, 12_000);

  // HTTP context-api routing, tenant isolation, and forced compaction RPC.
  const rpcCalls = [];
  const api = createContextApi({
    hostCall: async (_method, args) => {
      rpcCalls.push(args);
      if (args.action === 'rokbot.context.inspect') return inspector2.inspect(args.agentId, args);
      if (args.action === 'rokbot.context.overview') return { items: await inspector2.overview(args.agentIds) };
      if (args.action === 'rokbot.context.compact') return { ok: true, agentId: args.agentId, forced: args.force, interruptedActiveRun: true };
      throw new Error('Unexpected RPC');
    },
    canAccessAgent: (_uid, id) => id === 'bot-a',
    listAccessibleAgentIds: async () => ['bot-a'],
    autoCompactionSettings: { current: () => ({ enabled: true, thresholdPercent: 80, capPercent: 90, idleMs: 300_000, minGrowthTokens: 1_000 }) },
  });

  const makeRes = () => {
    let status = 0;
    let body = '';
    return {
      headersSent: false,
      writeHead(code) { status = code; },
      end(chunk) { body = chunk ? String(chunk) : ''; this.headersSent = true; },
      json() { return JSON.parse(body); },
      get status() { return status; },
    };
  };

  // Inaccessible Bot -> 404
  await assert.rejects(
    api.handleContext({
      request: { method: 'GET', url: '/local/context/bot-other' },
      response: makeRes(),
      path: '/local/context/bot-other',
      prefix: '/local',
    }),
    err => err.status === 404,
  );

  // Accessible Bot inspect
  const res1 = makeRes();
  await api.handleContext({
    request: { method: 'GET', url: '/local/context/bot-a?includeItems=1&category=system' },
    response: res1,
    path: '/local/context/bot-a',
    prefix: '/local',
  });
  assert.equal(res1.status, 200);
  const body1 = res1.json();
  assert.equal(body1.agentId, 'bot-a');
  assert.ok(body1.items.every(i => i.category === 'system'));

  // Force compact POST
  const res2 = makeRes();
  const reqCompact = {
    method: 'POST',
    url: '/local/context/bot-a/compact',
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ force: true })); },
  };
  await api.handleContext({
    request: reqCompact,
    response: res2,
    path: '/local/context/bot-a/compact',
    prefix: '/local',
  });
  assert.equal(res2.status, 200);
  const body2 = res2.json();
  assert.equal(body2.forced, true);
  assert.ok(body2.snapshot && body2.snapshot.agentId === 'bot-a');
  assert.match(body2.message, /强制压缩/);
  const compactCall = rpcCalls.find(c => c.action === 'rokbot.context.compact');
  assert.ok(compactCall);
  assert.equal(compactCall.force, true);
});
