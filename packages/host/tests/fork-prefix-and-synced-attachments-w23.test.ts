import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatHistory } from '../src/kernel/chat-history.js';
import {
  cloneMessagePreservingMarkers,
  isContextReminder,
  isSyntheticTimeAnchor,
  markSyntheticTimeAnchor,
  planContext,
  stablePrefixMessageDigest,
  turnReminder,
  type SentPrefixState,
} from '../src/kernel/context-planner.js';
import { buildByteExactForkMessages } from '../src/kernel/engine/fork-prefix.js';
import {
  hasEmbeddedVolatileSection,
  isCrossTaskVolatileSection,
  PromptAssembler,
  splitCrossTaskPrompt,
} from '../src/kernel/prompt-assembler.js';
import { resolvePromptCacheRetentionMs } from '../src/kernel/prompt-retention.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { WorkerLoop } from '../src/kernel/worker-loop.js';
import type { WorkerLoopDeps } from '../src/kernel/worker/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function createTestServer(opts?: { boxMode?: 'none' | 'local' | 'host' }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w23-fork-'));
  const server: HostServer = createHostServer({
    dataDir: tmpDir,
    port: 0,
    forceDemoLlm: true,
    ...(opts?.boxMode ? { boxMode: opts.boxMode } : {}),
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveMemoryConfig({
    enabled: false,
    preCompactionFlush: false,
    autoDreamEnabled: false,
  });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { server, admin };
}

function startDualProviderMockServer() {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const ch of req) chunks.push(ch as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    requests.push({ path: req.url ?? '', body });

    if (req.url === '/anthropic/v1/messages' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":1}}}\n\n');
      res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic ok"}}\n\n');
      res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
      res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n');
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
      return;
    }
    if (req.url === '/openai/v1/chat/completions' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'OpenAI ok' }, finish_reason: 'stop' }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 4 } })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404).end();
  });

  return new Promise<{ url: string; requests: typeof requests; close: () => Promise<void> }>((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const close = () => new Promise<void>((r) => srv.close(() => r()));
      cleanups.push(close);
      resolve({ url: `http://127.0.0.1:${addr.port}`, requests, close });
    });
  });
}

describe('Wave 23A: warm fork KV provenance, forked providerId inheritance, and synced_attachments volatility', () => {
  it('preserves WeakSet provenance markers in buildByteExactForkMessages when cloneMessage is supplied', async () => {
    const sys: ChatMessage = { role: 'system', content: 'You are RokBot.' };
    const anchor = markSyntheticTimeAnchor({ role: 'user', content: '[Time anchor]' });
    const userMsg: ChatMessage = { role: 'user', content: 'Inspect repo' };
    const reminder = turnReminder({ role: 'user', content: '<system-reminder>Runtime delta</system-reminder>' });

    const parentMessages: ChatMessage[] = [sys, anchor, userMsg, reminder];
    const parentPlan = await planContext(parentMessages, { maxContextTokens: 100_000 });

    const forkMessages = buildByteExactForkMessages({
      parentMessages,
      taskPrompt: 'Check tests',
      cloneMessage: cloneMessagePreservingMarkers,
    });

    expect(forkMessages[1]).not.toBe(parentMessages[1]);
    expect(forkMessages[3]).not.toBe(parentMessages[3]);
    expect(isSyntheticTimeAnchor(forkMessages[1]!)).toBe(true);
    expect(isContextReminder(forkMessages[3]!)).toBe(true);

    // Pure engine callers omitting cloneMessage still shallow-copy safely.
    const defaultCloned = buildByteExactForkMessages({
      parentMessages,
      taskPrompt: 'Check tests',
    });
    expect(isContextReminder(defaultCloned[3]!)).toBe(false);

    // Re-planning the fork against parent's SentPrefixState remains a warm append.
    const forkPlan = await planContext(forkMessages, {
      maxContextTokens: 100_000,
      previous: parentPlan.nextSentState,
    });
    expect(forkPlan.rebuildReason).toBe('none');
    expect(forkPlan.nextSentState.appends).toBe(parentPlan.nextSentState.appends + 1);
  });

  it('inherits sourceHashes, compactionSeq, and prunedTools into initialForkSentState for warm forks', async () => {
    const { server, admin } = await createTestServer();
    const bot = server.db.getAgentRecord('main')!;
    const tools = server.kernel.tools.getToolsForAgent(bot.id, {
      conversationAgentId: bot.id,
      userId: admin.id,
      modelSupportsVision: false,
    });

    const sys: ChatMessage = { role: 'system', content: 'You are RokBot.' };
    const anchor = markSyntheticTimeAnchor({ role: 'user', content: '[Time anchor]' });
    const asstTool: ChatMessage = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'tc-big', name: 'ReadNote', arguments: { path: 'big.md' } }],
    };
    const toolPreview: ChatMessage = {
      role: 'tool',
      toolCallId: 'tc-big',
      name: 'ReadNote',
      content: '[pruned old tool output]',
    };
    const reminder = turnReminder({ role: 'user', content: '<system-reminder>Synced</system-reminder>' });

    const parentMsgs = [sys, anchor, asstTool, toolPreview, reminder];
    const sourceHashes = [
      stablePrefixMessageDigest(sys),
      stablePrefixMessageDigest(anchor),
      stablePrefixMessageDigest(asstTool),
      stablePrefixMessageDigest(toolPreview),
      `reminder:${stablePrefixMessageDigest(reminder)}`,
    ];
    const prunedTools = new Map([[sourceHashes[3]!, toolPreview as Extract<ChatMessage, { role: 'tool' }>]]);

    const parentState: SentPrefixState = {
      sourceHashes,
      messages: parentMsgs,
      rebuiltTokens: 2500,
      appends: 2,
      compactionSeq: 3,
      prunedTools,
      tools,
      model: 'rokbot-demo-1',
      providerId: 'prov-demo',
    };

    (server.kernel as unknown as { setSentPrefixState: (k: string, s: SentPrefixState) => void }).setSentPrefixState(
      'main:main:chat',
      parentState,
    );

    const kernelDeps = (server.kernel as unknown as { workerLoop: { deps: WorkerLoopDeps } }).workerLoop.deps;
    const planCalls: Array<{
      previous: SentPrefixState | null;
      compactionSeq: number | undefined;
      rebuildReason: string;
      appends: number;
      prunedContent: string | undefined;
    }> = [];

    const wrappedDeps: WorkerLoopDeps = {
      ...kernelDeps,
      planRequestContext: async (agentId, messages, previous, maxContextTokens, signal, scope, retentionMs, compactionSeq) => {
        const plan = await kernelDeps.planRequestContext(
          agentId,
          messages,
          previous,
          maxContextTokens,
          signal,
          scope,
          retentionMs,
          compactionSeq,
        );
        planCalls.push({
          previous,
          compactionSeq,
          rebuildReason: plan.rebuildReason,
          appends: plan.nextSentState.appends,
          prunedContent: plan.messages.find((m) => m.role === 'tool')?.content,
        });
        return plan;
      },
    };

    const loop = new WorkerLoop(wrappedDeps);
    const res = await loop.executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      prompt: 'Summarize findings',
      subagentType: 'generalPurpose',
      background: false,
      fork: true,
      maxSteps: 1,
    }).promise;

    expect(res.ok).toBe(true);
    expect(planCalls.length).toBeGreaterThanOrEqual(1);
    const firstPlan = planCalls[0]!;
    expect(firstPlan.previous).not.toBeNull();
    expect(firstPlan.previous!.sourceHashes).toEqual(sourceHashes);
    expect(firstPlan.previous!.compactionSeq).toBe(3);
    expect(firstPlan.previous!.prunedTools?.get(sourceHashes[3]!)).toEqual(toolPreview);
    expect(firstPlan.compactionSeq).toBe(3);
    expect(firstPlan.rebuildReason).toBe('none');
    expect(firstPlan.appends).toBe(3);
    expect(firstPlan.prunedContent).toBe('[pruned old tool output]');
  });

  it('falls back to stablePrefixMessageDigest when cachedParent.sourceHashes length mismatches messages length', async () => {
    const { server, admin } = await createTestServer();
    const sys: ChatMessage = { role: 'system', content: 'You are RokBot.' };
    const usr: ChatMessage = { role: 'user', content: 'Hello' };

    (server.kernel as unknown as { setSentPrefixState: (k: string, s: SentPrefixState) => void }).setSentPrefixState(
      'main:main:chat',
      {
        sourceHashes: ['stale-only-one'],
        messages: [sys, usr],
        rebuiltTokens: 100,
        appends: 1,
        compactionSeq: 1,
        model: 'rokbot-demo-1',
        providerId: 'prov-demo',
      },
    );

    const kernelDeps = (server.kernel as unknown as { workerLoop: { deps: WorkerLoopDeps } }).workerLoop.deps;
    let capturedPrevious: SentPrefixState | null = null;
    const loop = new WorkerLoop({
      ...kernelDeps,
      planRequestContext: async (agentId, messages, previous, maxContextTokens, signal, scope, retentionMs, compactionSeq) => {
        if (!capturedPrevious) capturedPrevious = previous;
        return kernelDeps.planRequestContext(
          agentId,
          messages,
          previous,
          maxContextTokens,
          signal,
          scope,
          retentionMs,
          compactionSeq,
        );
      },
    });

    const res = await loop.executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      prompt: 'Check fallback',
      subagentType: 'generalPurpose',
      background: false,
      fork: true,
      maxSteps: 1,
    }).promise;

    expect(res.ok).toBe(true);
    expect(capturedPrevious).not.toBeNull();
    expect(capturedPrevious!.sourceHashes).toEqual([
      stablePrefixMessageDigest(sys),
      stablePrefixMessageDigest(usr),
    ]);
    expect(capturedPrevious!.compactionSeq).toBe(1);
  });

  it('inherits cachedForkParent.providerId and aligns subApiFormat retention & route in WorkerLoop', async () => {
    const mock = await startDualProviderMockServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w23-prov-'));
    const server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: false });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.db.saveMemoryConfig({ enabled: false, preCompactionFlush: false, autoDreamEnabled: false });
    server.db.saveModelConfig({
      providers: [
        {
          id: 'prov-openai',
          name: 'OpenAI Primary',
          apiFormat: 'openai',
          baseUrl: `${mock.url}/openai/v1`,
          apiKey: 'sk-openai-test',
        },
        {
          id: 'prov-anthropic',
          name: 'Anthropic Fallback',
          apiFormat: 'anthropic',
          baseUrl: `${mock.url}/anthropic/v1`,
          apiKey: 'sk-anthropic-test',
        },
      ],
      profiles: [
        { id: 'prof-openai', name: 'OpenAI Profile', providerId: 'prov-openai', model: 'gpt-primary' },
        { id: 'prof-anthropic', name: 'Anthropic Profile', providerId: 'prov-anthropic', model: 'claude-fallback' },
      ],
      defaultRoute: {
        profileId: 'prof-openai',
        effort: 'default',
        fallbacks: [{ profileId: 'prof-anthropic', effort: 'default' }],
      },
      botRoutes: {},
      scenarioRoutes: {
        subagent: { profileId: 'prof-openai', effort: 'default' },
      },
    });
    server.router.reloadFromDb();
    await server.start(false);

    // Parent previously executed on the Anthropic fallback provider.
    const parentMsgs: ChatMessage[] = [
      { role: 'system', content: 'You are RokBot.' },
      { role: 'user', content: 'Parent turn' },
    ];
    (server.kernel as unknown as { setSentPrefixState: (k: string, s: SentPrefixState) => void }).setSentPrefixState(
      'main:main:chat',
      {
        sourceHashes: parentMsgs.map(stablePrefixMessageDigest),
        messages: parentMsgs,
        rebuiltTokens: 200,
        appends: 0,
        providerId: 'prov-anthropic',
        model: 'claude-fallback',
      },
    );

    const kernelDeps = (server.kernel as unknown as { workerLoop: { deps: WorkerLoopDeps } }).workerLoop.deps;
    const planArgs: Array<{ scope: string; retentionMs: number }> = [];
    const loop = new WorkerLoop({
      ...kernelDeps,
      planRequestContext: async (agentId, messages, previous, maxContextTokens, signal, scope, retentionMs, compactionSeq) => {
        planArgs.push({ scope, retentionMs });
        return kernelDeps.planRequestContext(
          agentId,
          messages,
          previous,
          maxContextTokens,
          signal,
          scope,
          retentionMs,
          compactionSeq,
        );
      },
    });

    const forkRes = await loop.executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      prompt: 'Forked task on fallback provider',
      subagentType: 'generalPurpose',
      background: false,
      fork: true,
      maxSteps: 1,
    }).promise;

    expect(forkRes.ok).toBe(true);
    expect(forkRes.result).toBe('Anthropic ok');
    expect(planArgs[0]).toEqual({
      scope: 'prov-anthropic\nclaude-fallback',
      retentionMs: resolvePromptCacheRetentionMs('anthropic', 'claude-fallback'),
    });
    expect(mock.requests.map((r) => r.path)).toEqual(['/anthropic/v1/messages']);

    // Normal non-forked subagent continues to use the subagent route (OpenAI primary).
    const normalRes = await loop.executeSubagentLoop({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      prompt: 'Normal subagent task',
      subagentType: 'generalPurpose',
      background: false,
      fork: false,
      maxSteps: 1,
    }).promise;

    expect(normalRes.ok).toBe(true);
    expect(normalRes.result).toBe('OpenAI ok');
    expect(planArgs.at(-1)).toEqual({
      scope: 'prov-openai\ngpt-primary',
      retentionMs: resolvePromptCacheRetentionMs('openai', 'gpt-primary'),
    });
  });

  it('splits synced_attachments into volatileReminder on turn 1 and recognizes embedded legacy baselines', async () => {
    const { server, admin } = await createTestServer({ boxMode: 'local' });
    const bot = server.db.getAgentRecord('main')!;
    const assembler = new PromptAssembler(server.db);

    const noAttach = assembler.assemble({
      role: 'parent',
      speaker: bot,
      conversation: bot,
      userId: admin.id,
      boxMode: 'local',
      boxAvailable: true,
      syncedAttachments: [],
    });
    const withAttach = assembler.assemble({
      role: 'parent',
      speaker: bot,
      conversation: bot,
      userId: admin.id,
      boxMode: 'local',
      boxAvailable: true,
      syncedAttachments: [{ name: 'report.pdf', hostPath: '/tmp/report.pdf', boxPath: '/workspace/report.pdf' }],
    });

    const syncedSec = withAttach.sections.find((s) => s.key === 'synced_attachments');
    expect(syncedSec).toBeDefined();
    expect(isCrossTaskVolatileSection(syncedSec!, { boxMode: 'local' })).toBe(true);
    expect(hasEmbeddedVolatileSection(withAttach.prompt, { boxMode: 'local' })).toBe(true);

    const splitNoAttach = splitCrossTaskPrompt(noAttach, { boxMode: 'local' });
    const splitWithAttach = splitCrossTaskPrompt(withAttach, { boxMode: 'local' });
    expect(splitWithAttach.staticPrompt).toBe(splitNoAttach.staticPrompt);
    expect(splitWithAttach.staticPrompt).not.toContain('## Turn attachments synced to Box');
    expect(splitWithAttach.staticPrompt).not.toContain('/workspace/report.pdf');
    expect(splitWithAttach.volatileReminder).toContain('## Turn attachments synced to Box');
    expect(splitWithAttach.volatileReminder).toContain('/workspace/report.pdf');

    // Turn-1 synced_attachments through ChatHistory splits into volatileTail, not messages[0].
    const history = (server.kernel as unknown as { history: ChatHistory }).history;
    const turn1Built = history.buildChatHistory('main', bot, {
      role: 'parent',
      userId: admin.id,
      pinSystemBaseline: true,
      syncedAttachments: [{ name: 'report.pdf', hostPath: '/tmp/report.pdf', boxPath: '/workspace/report.pdf' }],
    });
    expect(turn1Built[0]!.content).not.toContain('## Turn attachments synced to Box');
    expect(turn1Built[0]!.content).not.toContain('/workspace/report.pdf');
    const tailMsg = turn1Built.find((m) => m.role === 'system' && m.volatileTail === true);
    expect(tailMsg).toBeDefined();
    expect(tailMsg!.content).toContain('## Turn attachments synced to Box');
    expect(tailMsg!.content).toContain('/workspace/report.pdf');

    // Legacy pinned baseline containing embedded heading must not be duplicated into volatileTail.
    const baselineKey = 'main:main:parent:chat';
    const existingBaseline = server.db.getPromptBaseline(baselineKey)!;
    server.db.upsertPromptBaseline({
      cacheKey: baselineKey,
      agentId: 'main',
      staticDigest: existingBaseline.staticDigest,
      pinnedSystemPrompt: `${existingBaseline.pinnedSystemPrompt}\n\n## Turn attachments synced to Box\n- "report.pdf": \`/workspace/report.pdf\``,
      initialRuntimeDigest: existingBaseline.initialRuntimeDigest,
      lastRuntimeSectionsJson: existingBaseline.lastRuntimeSectionsJson,
      lastRuntimeDigest: existingBaseline.lastRuntimeDigest,
    });
    (history as unknown as { pinnedRuntimeTails: Map<string, string | null> }).pinnedRuntimeTails.clear();
    const legacyBuilt = history.buildChatHistory('main', bot, {
      role: 'parent',
      userId: admin.id,
      pinSystemBaseline: true,
      syncedAttachments: [{ name: 'report.pdf', hostPath: '/tmp/report.pdf', boxPath: '/workspace/report.pdf' }],
    });
    expect(legacyBuilt.some((m) => m.role === 'system' && m.volatileTail === true)).toBe(false);
  });
});
