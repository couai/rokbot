import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canExtractForMemoryContext,
  filterToolsForWorkerDomain,
  HybridMemoryEngine,
  isMemoryToolAllowedForContext,
  memoryCapabilityFor,
  MemoryExtractionController,
  partitionDeferredTools,
  resolveTurnMemoryContextKind,
} from '../src/kernel/engine/index.js';
import type { ToolSpec } from '../src/kernel/providers/types.js';
import { PromptAssembler } from '../src/kernel/prompt-assembler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function startMockOpenAi(
  handler: (
    callIndex: number,
    body?: {
      messages?: Array<{ role: string; content: unknown }>;
      tools?: Array<{ function?: { name?: string } }>;
    },
  ) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  let count = 0;
  return new Promise<{ url: string; bodies: Array<Record<string, unknown>>; close: () => Promise<void> }>((resolve) => {
    const bodies: Array<Record<string, unknown>> = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      let parsedBody:
        | {
            messages?: Array<{ role: string; content: unknown }>;
            tools?: Array<{ function?: { name?: string } }>;
          }
        | undefined;
      try {
        parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        parsedBody = undefined;
      }
      if (parsedBody) bodies.push(parsedBody as Record<string, unknown>);
      const reply = handler(count++, parsedBody);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (reply.toolCalls?.length) {
        for (let i = 0; i < reply.toolCalls.length; i++) {
          const tc = reply.toolCalls[i]!;
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: i,
                        id: tc.id,
                        type: 'function',
                        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
        }
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: reply.text ?? 'done' }, finish_reason: 'stop' }],
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const close = () => new Promise<void>((r) => srv.close(() => r()));
    cleanups.push(close);
    srv.listen(0, '127.0.0.1', () =>
      resolve({ url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`, bodies, close }),
    );
  });
}

async function bootServer(opts?: { mockUrl?: string }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue790-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: !opts?.mockUrl,
    boxMode: 'host',
    hostBoxWorkspaceDir: path.join(dir, 'workspace'),
  });
  cleanups.push(async () => {
    server.kernel.backgroundJobs.shutdownAll();
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  if (opts?.mockUrl) {
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: opts.mockUrl, apiKey: 'sk-mock-1234' }],
        profiles: [
          {
            id: 'prof-mock',
            name: 'MockM',
            providerId: 'p-mock',
            model: 'mock-model',
            contextWindowTokens: 200_000,
            summaryThresholdTokens: 150_000,
          },
        ],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
  }
  await server.start(false);
  return { server, admin, dir };
}

describe('Issue #790: memory visibility, read-only workers, group speaker attribution, and extraction boundaries', () => {
  it('Q5: single-source memoryCapabilityFor matrix defines exact capabilities for every contextKind', () => {
    expect(memoryCapabilityFor('direct')).toEqual({
      durable: true,
      prefetch: true,
      toolWrites: true,
      extract: true,
    });
    expect(memoryCapabilityFor('group')).toEqual({
      durable: true,
      prefetch: true,
      toolWrites: true,
      extract: 'config_group',
    });
    expect(memoryCapabilityFor('worker')).toEqual({
      durable: true,
      prefetch: false,
      toolWrites: false,
      extract: 'settled_summary',
    });
    expect(memoryCapabilityFor('acp')).toEqual({
      durable: false,
      prefetch: false,
      toolWrites: false,
      extract: false,
    });
    expect(memoryCapabilityFor('automation')).toEqual({
      durable: true,
      prefetch: false,
      toolWrites: true,
      extract: 'config_cron',
    });
    expect(memoryCapabilityFor('hidden')).toEqual({
      durable: true,
      prefetch: false,
      toolWrites: true,
      extract: 'on_visible_reply',
    });

    expect(resolveTurnMemoryContextKind({ isGroup: false, isHiddenTurn: false })).toBe('direct');
    expect(resolveTurnMemoryContextKind({ isGroup: true, isHiddenTurn: false })).toBe('group');
    expect(resolveTurnMemoryContextKind({ isWorker: true, isGroup: true })).toBe('worker');
    expect(resolveTurnMemoryContextKind({ role: 'generalPurpose' })).toBe('worker');
    expect(resolveTurnMemoryContextKind({ isAcp: true })).toBe('acp');
    expect(resolveTurnMemoryContextKind({ role: 'automation' })).toBe('automation');
    expect(resolveTurnMemoryContextKind({ isHiddenTurn: true })).toBe('hidden');

    expect(isMemoryToolAllowedForContext('RecallMemory', 'worker')).toBe(true);
    expect(isMemoryToolAllowedForContext('ManageMemory', 'worker')).toBe(false);
    expect(isMemoryToolAllowedForContext('UpdateMemory', 'worker')).toBe(false);
    expect(isMemoryToolAllowedForContext('ManageMemory', 'direct')).toBe(true);
    expect(isMemoryToolAllowedForContext('RecallMemory', 'acp')).toBe(false);

    expect(canExtractForMemoryContext('direct', { extractFromGroupChat: false, extractFromCron: false })).toBe(true);
    expect(canExtractForMemoryContext('group', { extractFromGroupChat: false, extractFromCron: false })).toBe(false);
    expect(canExtractForMemoryContext('group', { extractFromGroupChat: true, extractFromCron: false })).toBe(true);
    expect(canExtractForMemoryContext('automation', { extractFromGroupChat: false, extractFromCron: false })).toBe(false);
    expect(canExtractForMemoryContext('automation', { extractFromGroupChat: false, extractFromCron: true })).toBe(true);
    expect(canExtractForMemoryContext('hidden', { extractFromGroupChat: false, extractFromCron: false, hasVisibleReply: false })).toBe(false);
    expect(canExtractForMemoryContext('hidden', { extractFromGroupChat: false, extractFromCron: false, hasVisibleReply: true })).toBe(true);
    expect(canExtractForMemoryContext('worker', { extractFromGroupChat: true, extractFromCron: true })).toBe(false);
    expect(canExtractForMemoryContext('acp', { extractFromGroupChat: true, extractFromCron: true })).toBe(false);
  });

  it('Q1: workers keep RecallMemory and <durable-memory-data> but drop and reject ManageMemory/UpdateMemory at tool & worker layers', async () => {
    const sampleTools: ToolSpec[] = [
      { name: 'SendToUser', description: '', parameters: {} },
      { name: 'RecallMemory', description: '', parameters: {} },
      { name: 'ManageMemory', description: '', parameters: {} },
      { name: 'UpdateMemory', description: '', parameters: {} },
      { name: 'box_exec', description: '', parameters: {} },
    ];
    for (const domain of ['CODE_WORKSPACE', 'DESKTOP_CUA', 'WEB_RESEARCH', 'ADMIN_MCP', 'GENERAL'] as const) {
      const names = filterToolsForWorkerDomain(sampleTools, domain).map((t) => t.name);
      expect(names).toContain('RecallMemory');
      expect(names).not.toContain('ManageMemory');
      expect(names).not.toContain('UpdateMemory');
    }
    const partitioned = partitionDeferredTools(sampleTools, new Set(), {
      enabled: true,
      threshold: 2,
      memoryWriteEnabled: false,
    });
    expect(partitioned.activeTools.map((t) => t.name)).toContain('RecallMemory');
    expect(partitioned.activeTools.map((t) => t.name)).not.toContain('ManageMemory');
    expect(partitioned.activeTools.map((t) => t.name)).not.toContain('UpdateMemory');
    expect(partitioned.deferredCatalog.map((t) => t.name)).not.toContain('ManageMemory');
    expect(partitioned.deferredCatalog.map((t) => t.name)).not.toContain('UpdateMemory');

    const { server, admin } = await bootServer();
    const engine = new HybridMemoryEngine(server.db);
    engine.manageItem({
      action: 'add',
      scope: 'agent',
      ownerId: 'main',
      category: 'fact',
      content: 'Parent bot works on project Chronos',
      source: 'manual',
    });

    // Direct tool-layer defense: RecallMemory works, ManageMemory & UpdateMemory are rejected for workers
    const recallRes = await server.kernel.tools.execute('main', admin.id, 'RecallMemory', { query: 'Chronos' }, { isWorker: true });
    expect(recallRes.isError).toBeFalsy();
    expect(JSON.stringify(recallRes.output)).toContain('Chronos');

    const manageRes = await server.kernel.tools.execute(
      'main',
      admin.id,
      'ManageMemory',
      { action: 'add', scope: 'agent', content: 'Worker tried to mutate memory' },
      { isWorker: true },
    );
    expect(manageRes.isError).toBe(true);
    expect(manageRes.output).toMatchObject({ ok: false, error: 'worker_memory_write_blocked' });

    const updateRes = await server.kernel.tools.execute(
      'main',
      admin.id,
      'UpdateMemory',
      { scope: 'agent', mode: 'append', content: '- Worker append attempt' },
      { role: 'generalPurpose' },
    );
    expect(updateRes.isError).toBe(true);
    expect(updateRes.output).toMatchObject({ ok: false, error: 'worker_memory_write_blocked' });

    const itemsAfterDirect = server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'main' }], status: 'active' });
    expect(itemsAfterDirect).toHaveLength(1);

    // End-to-end worker prompt + authorization check (both non-fork and fork)
    let seenSystemPrompt = '';
    let seenNonForkTools: string[] = [];
    const mock = await startMockOpenAi((callIdx, body) => {
      if (callIdx === 0) {
        const sys = body?.messages?.find((m) => m.role === 'system');
        seenSystemPrompt = typeof sys?.content === 'string' ? sys.content : '';
        seenNonForkTools = (body?.tools ?? []).map((t) => t.function?.name ?? '');
        return {
          toolCalls: [
            { id: 'w-mem-1', name: 'ManageMemory', arguments: { action: 'add', scope: 'agent', content: 'Sneaky worker write' } },
            { id: 'w-mem-2', name: 'UpdateMemory', arguments: { scope: 'agent', mode: 'append', content: '- Sneaky update' } },
            { id: 'w-rec-1', name: 'RecallMemory', arguments: { query: 'Chronos' } },
          ],
        };
      }
      if (callIdx === 1) {
        return { text: 'Checked Chronos memory.\n<<STATUS: done>>' };
      }
      // Forked worker attempt
      if (callIdx === 2) {
        return {
          toolCalls: [
            { id: 'f-mem-1', name: 'ManageMemory', arguments: { action: 'add', scope: 'agent', content: 'Fork worker write' } },
          ],
        };
      }
      return { text: 'Fork done.\n<<STATUS: done>>' };
    });

    const { server: liveSrv, admin: liveAdmin } = await bootServer({ mockUrl: mock.url });
    liveSrv.db.saveMemoryConfig({ enabled: true });
    new HybridMemoryEngine(liveSrv.db).manageItem({
      action: 'add',
      scope: 'agent',
      ownerId: 'main',
      category: 'fact',
      content: 'Parent bot works on project Chronos',
      source: 'manual',
    });

    const nonFork = await liveSrv.kernel.runSubagent({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: liveAdmin.id,
      prompt: 'Inspect Chronos memory and return findings',
      subagentType: 'generalPurpose',
      fork: false,
    });
    expect(nonFork.ok).toBe(true);
    expect(seenSystemPrompt).toContain('<durable-memory-data>');
    expect(seenSystemPrompt).toContain('Chronos');
    expect(seenSystemPrompt).toContain('Memory is read-only inside subagents');
    expect(seenNonForkTools).toContain('RecallMemory');
    expect(seenNonForkTools).not.toContain('ManageMemory');
    expect(seenNonForkTools).not.toContain('UpdateMemory');

    const forked = await liveSrv.kernel.runSubagent({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: liveAdmin.id,
      prompt: 'Try writing memory inside fork',
      subagentType: 'generalPurpose',
      fork: true,
    });
    expect(forked.ok).toBe(true);
    // Neither worker attempt wrote into main's memory_items
    const finalItems = liveSrv.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'main' }], status: 'active' });
    expect(finalItems.map((i) => i.content)).toEqual(['Parent bot works on project Chronos']);
  });

  it('Q3: group chat extraction writes to speaking member speaker.id (not group.id) and aligns with ## Memory prompt read scope', async () => {
    const promptsReceived: string[] = [];
    const mock = await startMockOpenAi((callIdx, body) => {
      if (callIdx === 0) {
        return { text: '好的，我记住你喜欢用 PostgreSQL 17 了。' };
      }
      // Memory extraction LLM call
      const userMsg = body?.messages?.find((m) => m.role === 'user');
      promptsReceived.push(typeof userMsg?.content === 'string' ? userMsg.content : '');
      return {
        text: JSON.stringify({
          operations: [
            {
              op: 'ADD',
              scope: 'user', // should be downgraded to 'agent' on speaker.id in group chat
              category: 'preference',
              content: 'User prefers PostgreSQL 17 for backend storage',
            },
          ],
        }),
      };
    });

    const { server, admin } = await bootServer({ mockUrl: mock.url });
    server.db.saveMemoryConfig({
      enabled: true,
      extractFromGroupChat: true,
      minNewTurns: 1,
      idleSeconds: 0,
    });

    const mainRec = server.db.getAgentRecord('main')!;
    server.db.insertAgent({ ...mainRec, id: 'bot-architect', name: 'Architect', isActive: false });
    server.db.insertAgent({ ...mainRec, id: 'bot-reviewer', name: 'Reviewer', isActive: false });
    server.db.insertAgent(
      { ...mainRec, id: 'group-backend', name: 'Backend Room', isActive: false, isGroup: true },
      ['bot-architect', 'bot-reviewer'],
    );
    const memberA = server.db.getAgentRecord('bot-architect')!;
    const memberB = server.db.getAgentRecord('bot-reviewer')!;
    const group = server.db.getAgentRecord('group-backend')!;
    expect(memberB.id).toBe('bot-reviewer');

    const syncSpy = vi.spyOn(server.kernel.memoryManager, 'syncTurnExternal');
    const noteSpy = vi.spyOn(server.kernel.memoryExtractor, 'noteTurnCompleted');

    server.kernel.sendPrompt({
      agentId: group.id,
      userId: admin.id,
      prompt: '@Architect 请记住我们这个项目统一用 PostgreSQL 17 作为主库',
      clientNonce: 'grp-q3-1',
    });
    await server.kernel.drainAgent(group.id);

    await vi.waitFor(() => {
      expect(noteSpy).toHaveBeenCalled();
    });
    const noteCall = noteSpy.mock.calls[0]?.[0];
    expect(noteCall?.agentId).toBe(memberA.id);
    expect(noteCall?.transcriptAgentId).toBe(group.id);
    expect(noteCall?.isGroupChat).toBe(true);
    expect(syncSpy).toHaveBeenCalledWith(expect.objectContaining({ agentId: memberA.id, isGroup: true }));

    // Trigger incremental extraction immediately (idleSeconds clamps to >=10s) using the group transcript
    const extractRes = await server.kernel.memoryExtractor.extractIncrementalForAgent(memberA.id, {
      transcriptAgentId: group.id,
      source: 'auto_extract',
    });
    expect(extractRes.ok).toBe(true);
    expect(extractRes.added).toBe(1);

    const memA = server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: memberA.id }], status: 'active' });
    const memGroup = server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: group.id }], status: 'active' });
    const memUser = server.db.listMemoryItems({ owners: [{ scope: 'user', ownerId: admin.id }], status: 'active' });
    expect(memA[0]!.content).toContain('PostgreSQL 17');
    expect(memGroup).toHaveLength(0);
    expect(memUser).toHaveLength(0);

    // Subsequent prompt assembly for memberA in the group reads memberA's ## Memory section
    const assembler = new PromptAssembler(server.db);
    const assembled = assembler.assemble({
      role: 'parent',
      speaker: memberA,
      conversation: group,
      userId: admin.id,
      isGroup: true,
    });
    expect(assembled.prompt).toContain('PostgreSQL 17');
    expect(promptsReceived.length).toBeGreaterThan(0);
  });

  it('Q4: automation and hidden turns skip prefetchForTurn while direct and group turns run prefetchForTurn', async () => {
    const mock = await startMockOpenAi(() => ({ text: 'ok' }));
    const { server, admin } = await bootServer({ mockUrl: mock.url });
    const prefetchSpy = vi.spyOn(server.kernel.memoryManager, 'prefetchForTurn').mockResolvedValue(null);

    // 1. Direct 1:1 turn -> prefetches
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Tell me about our database design', clientNonce: 'q4-dm' });
    await server.kernel.drainAgent('main');
    expect(prefetchSpy).toHaveBeenCalledTimes(1);

    // 2. Automation turn -> skips prefetch
    prefetchSpy.mockClear();
    await server.kernel.executeTurn('main', admin.id, 'Run scheduled daily audit', undefined, { role: 'automation' });
    expect(prefetchSpy).not.toHaveBeenCalled();

    // 3. Hidden turn -> skips prefetch
    await server.kernel.runHiddenTurn('main', admin.id, '[System: worker finished]', { role: 'parent', contextNotice: true });
    await server.kernel.drainAgent('main');
    expect(prefetchSpy).not.toHaveBeenCalled();
  });

  it('Plan B: silent worker completion (<<STATUS: done>>) extracts summary into parent memory without writing transcript_entries', async () => {
    const extractedPrompts: string[] = [];
    const { server, admin } = await bootServer();
    server.db.saveMemoryConfig({ enabled: true });
    const extractor = new MemoryExtractionController({
      db: server.db,
      bus: server.bus,
      memoryEngine: new HybridMemoryEngine(server.db),
      memoryManager: server.kernel.memoryManager,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async (p) => {
        extractedPrompts.push(p.userPrompt);
        return JSON.stringify({
          operations: [
            {
              op: 'ADD',
              scope: 'agent',
              category: 'fact',
              content: 'Staging Redis cluster endpoint is redis-staging.internal:6380',
            },
          ],
        });
      },
    });
    // Wire our non-demo extractor into WorkerCompletion for this test
    (server.kernel.workerCompletion as unknown as { deps: { memoryExtractor?: MemoryExtractionController } }).deps.memoryExtractor = extractor;

    const initialSeq = server.db.nextSeq('main');
    const initialCursor = server.db.getMemoryExtractionCursor('main').lastExtractedSeq;

    server.kernel.workerCompletion.settle(
      {
        id: 'sub-silent-1',
        parentAgentId: 'main',
        conversationAgentId: 'main',
        subagentType: 'generalPurpose',
        prompt: 'Check staging Redis endpoint in infra config',
        status: 'done',
        startedAtMs: Date.now() - 1000,
        endedAtMs: Date.now(),
        stepsCompleted: 2,
        background: true,
      },
      {
        status: 'done',
        result: '<think>internal reasoning</think>Found staging Redis at redis-staging.internal:6380 in deploy/staging.yaml.\n<<STATUS: done>>',
        stepsCompleted: 2,
        statusHint: 'done',
      },
    );

    await vi.waitFor(() => {
      const items = server.db.listMemoryItems({ owners: [{ scope: 'agent', ownerId: 'main' }], status: 'active' });
      expect(items.some((i) => i.content.includes('redis-staging.internal:6380'))).toBe(true);
    }, { timeout: 5000 });

    // No subagent entry appended to transcript_entries, and lastExtractedSeq untouched
    expect(server.db.nextSeq('main')).toBe(initialSeq);
    const tail = server.db.getTranscriptTail('main', undefined, 50).entries;
    expect(tail.some((e) => (e as { kind?: string }).kind === 'subagent')).toBe(false);
    expect(server.db.getMemoryExtractionCursor('main').lastExtractedSeq).toBe(initialCursor);
    expect(extractedPrompts[0]).toContain('redis-staging.internal:6380');
    expect(extractedPrompts[0]).not.toContain('<<STATUS: done>>');
    expect(extractedPrompts[0]).not.toContain('internal reasoning');
  });

  it('hidden turn extraction triggers ONLY when the current turn emits a visible reply and never leaks hiddenPrompt as userText', async () => {
    let step = 0;
    const mock = await startMockOpenAi(() => {
      step += 1;
      if (step === 1) return { text: 'Turn 1 visible reply from earlier conversation.' };
      if (step === 2) return { text: 'NO_REPLY' }; // silent hidden turn despite prior turn having visible reply
      return { text: 'Task completed: updated staging deployment.' }; // visible hidden turn reply
    });

    const { server, admin } = await bootServer({ mockUrl: mock.url });
    server.db.saveMemoryConfig({ minNewTurns: 3, idleSeconds: 10 });

    const noteSpy = vi.spyOn(server.kernel.memoryExtractor, 'noteTurnCompleted');
    const syncSpy = vi.spyOn(server.kernel.memoryManager, 'syncTurnExternal');

    // Turn 1: visible normal turn
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Check the service', clientNonce: 'ht-1' });
    await server.kernel.drainAgent('main');
    await new Promise((r) => setTimeout(r, 30));
    expect(noteSpy).toHaveBeenCalledTimes(1);

    noteSpy.mockClear();
    syncSpy.mockClear();

    // Turn 2: silent hidden turn (NO_REPLY) while previous turn's visible reply is in recent 24 transcript entries
    await server.kernel.runHiddenTurn('main', admin.id, '[System: Remember that my timezone is Asia/Tokyo]', {
      role: 'parent',
      contextNotice: true,
    });
    await server.kernel.drainAgent('main');
    await new Promise((r) => setTimeout(r, 30));
    expect(noteSpy).not.toHaveBeenCalled();
    expect(syncSpy).not.toHaveBeenCalled();

    // Turn 3: hidden turn that actually emits a visible reply
    await server.kernel.runHiddenTurn(
      'main',
      admin.id,
      '[System: Remember that my timezone is Asia/Tokyo — report to user]',
      { role: 'parent', contextNotice: true },
    );
    await server.kernel.drainAgent('main');
    await vi.waitFor(() => {
      expect(noteSpy).toHaveBeenCalledTimes(1);
    });
    const call = noteSpy.mock.calls[0]?.[0];
    expect(call?.contextKind).toBe('hidden');
    expect(call?.hasVisibleReply).toBe(true);
    expect(call?.userText).toBeUndefined();
    expect(syncSpy).not.toHaveBeenCalled();
  });
});
