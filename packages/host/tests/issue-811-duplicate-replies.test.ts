import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolCall } from '../src/kernel/providers/types.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { createInFlightKickoffGuard } from '../src/kernel/turn-kickoff.js';
import { WorkerCompletion } from '../src/kernel/worker-completion.js';
import { createWorkerToolStep, isWorkerBookkeepingTool } from '../src/kernel/worker/execution.js';
import { WorkerSession } from '../src/kernel/worker/lifecycle.js';
import type { WorkerContext } from '../src/kernel/worker/context.js';
import type { WorkerLoopDeps } from '../src/kernel/worker/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  delete process.env.ROKBOT_AUTO_BG_TURN_HANDOFF;
  delete process.env.ROKBOT_AUTO_BG_TURN_STEPS;
  delete process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS;
  delete process.env.ROKBOT_AUTO_BG_TURN_MS;
  delete process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS;
  vi.restoreAllMocks();
  await Promise.allSettled(
    servers.splice(0).map(async (s) => {
      s.kernel.backgroundJobs.shutdownAll();
      await s.stop();
    }),
  );
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedChatBody {
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
}

function startMockOpenAi(
  handler: (body: RecordedChatBody, callIndex: number, res: http.ServerResponse) => void,
) {
  return new Promise<{ url: string; calls: RecordedChatBody[]; close: () => Promise<void> }>((resolve) => {
    const calls: RecordedChatBody[] = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedChatBody;
        const idx = calls.length;
        calls.push(body);
        handler(body, idx, res);
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const close = () => new Promise<void>((r) => srv.close(() => r()));
      mockServers.push({ close });
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, calls, close });
    });
  });
}

function writeSseText(res: http.ServerResponse, text: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-text',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-text',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 16, total_tokens: 116 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseToolCalls(
  res: http.ServerResponse,
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-tc',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: toolCalls.map((toolCall, idx) => ({
              index: idx,
              id: toolCall.id,
              type: 'function',
              function: {
                name: toolCall.name,
                arguments: JSON.stringify(toolCall.arguments),
              },
            })),
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-tc',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function createTestServer(opts?: { seedFiles?: Record<string, string> }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue-811-'));
  tmpDirs.push(dataDir);
  const wsDir = path.join(dataDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'a.txt'), 'alpha');
  fs.writeFileSync(path.join(wsDir, 'report.txt'), 'report-body');
  if (opts?.seedFiles) {
    for (const [name, content] of Object.entries(opts.seedFiles)) {
      fs.writeFileSync(path.join(wsDir, name), content);
    }
  }
  const server = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm: false,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
    hostBoxGuiEnabled: false,
  });
  servers.push(server);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  server.db.setHostSettings(admin.id, 'admin', {
    localToolPermission: 'always',
    autoReviewMode: 'off',
  });
  return { server, admin, wsDir };
}

function configureModel(server: HostServer, mockUrl: string) {
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-test' }],
      profiles: [{ id: 'prof-main', name: 'Main', providerId: 'p-mock', model: 'main-model' }],
      defaultRoute: { profileId: 'prof-main', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
}

function makeToolCall(name: string, id = `tc-${name}`, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args };
}

function makeWorkerHarness(server: HostServer, adminId: string, execFn?: (name: string, args: Record<string, unknown>) => Record<string, unknown>) {
  const bot = server.db.listAllAgentRecords()[0]!;
  const ac = new AbortController();
  const ctx = {
    subagentId: `sub-${Math.random().toString(36).slice(2, 8)}`,
    parentAgentId: bot.id,
    conversationAgentId: bot.id,
    signal: ac.signal,
    drainSteers: () => [],
  };
  const deps = {
    db: server.db,
    workerActivity: {
      subagentLiveActivity: new Map(),
      workerChangedFiles: new Map(),
      backgroundWakeSkip: new Set<string>(),
    },
    pendingWorkLedger: {
      updateSubagentProgress: vi.fn(),
    },
    workingState: {
      observeToolOutcome: vi.fn(),
    },
    syncActiveProgress: vi.fn(),
    toolSpills: undefined,
    toolJournal: {
      run: async ({ execute }: { execute: () => Promise<unknown> }) => ({
        status: 'executed',
        value: await execute(),
      }),
    },
    tools: {
      isReadOnlyTool: () => false,
      checkAutoReview: () => ({ required: false, blocked: false, approvalType: 'none', actionSignature: '' }),
      execute: vi.fn(async (_speakerId: string, _userId: string, name: string, args: Record<string, unknown>) => {
        if (execFn) return execFn(name, args);
        return { output: { ok: true }, isError: false };
      }),
    },
    turnAttachments: {
      collectVisionFrames: () => [],
      buildVisionObservationMessage: () => null,
    },
    results: {
      publishToolArtifacts: vi.fn(),
    },
  } as unknown as WorkerLoopDeps;

  const session = new WorkerSession(
    deps,
    {
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: adminId,
      prompt: 'worker task',
      subagentType: 'generalPurpose',
      background: true,
    },
    bot,
    bot,
    'main-model',
  );
  const context = {
    excludedTools: new Set<string>(),
    messages: [],
    modelSupportsVision: false,
    refreshTools: () => [],
    discover: vi.fn(),
  } as unknown as WorkerContext;

  return { bot, ctx, deps, session, context };
}

describe('Issue #811: eliminate duplicate assistant replies after auto-handoff & send_file captions', () => {
  it('preserves deliveredToUser across worker terminal closing text when SendToUser omitted end_turn (E2E)', async () => {
    process.env.ROKBOT_AUTO_BG_TURN_STEPS = '1';
    process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS = '0';

    let wakeupCalls = 0;
    const mock = await startMockOpenAi((body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      if (s.includes('[A background task just completed]')) {
        wakeupCalls += 1;
        writeSseText(res, 'REDUNDANT_PARENT_REPLY');
        return;
      }
      if (!s.includes('tc_step1')) {
        writeSseToolCalls(res, [{ id: 'tc_step1', name: 'box_read_file', arguments: { path: 'a.txt' } }]);
        return;
      }
      if (!s.includes('tc_stu_no_end')) {
        // Worker delivers via SendToUser WITHOUT end_turn: true
        writeSseToolCalls(res, [
          {
            id: 'tc_stu_no_end',
            name: 'SendToUser',
            arguments: { content: 'DIRECT_ANSWER_WITHOUT_END_TURN' },
          },
        ]);
        return;
      }
      // Next step: terminal closing summary with toolCalls.length === 0
      writeSseText(res, 'Internal closing summary: I already answered the user.');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'n-closing-1', prompt: '读取 a.txt 并直接告诉我' });
    await server.kernel.drainAgent(bot.id);
    for (const w of server.kernel.listSubagents(bot.id).filter((s) => s.status === 'running')) {
      await server.kernel.awaitSubagent(w.id, 5_000, bot.id);
    }
    await new Promise((r) => setTimeout(r, 150));
    await server.kernel.drainAgent(bot.id);

    expect(wakeupCalls).toBe(0);
    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 20)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies).toEqual(['DIRECT_ANSWER_WITHOUT_END_TURN']);
  });

  it('shouldEmitBeforeHandoff honors explicit ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS, yieldRequested, and tool/3s thresholds', () => {
    const { server } = createTestServer();
    const bot = server.db.listAllAgentRecords()[0]!;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
      const delivery = new TurnDelivery(server.kernel.turns, bot.id, false);
      const guard = createInFlightKickoffGuard(
        { db: server.db, bus: server.bus },
        {
          convId: bot.id,
          ownerUserId: bot.ownerUserId,
          requestId: 'req-handoff-grace',
          delivery,
          isGroup: false,
          isHiddenTurn: false,
          isDemoLlmMode: () => false,
          getTargetUserPrompt: () => '读取 a.txt',
        },
      );

      // 1. Default (unset env): fast 1-step turn at 200ms with 5ms tool wait must NOT emit
      guard.armForToolBatch([makeToolCall('box_read_file', 'tc-fast', { path: 'a.txt' })], 0);
      vi.advanceTimersByTime(5);
      guard.cancel();
      vi.advanceTimersByTime(195);
      expect(guard.shouldEmitBeforeHandoff(false)).toBe(false);
      // Yielded interjection ALWAYS emits
      expect(guard.shouldEmitBeforeHandoff(true)).toBe(true);

      // 2. Explicit large grace (5000ms) must NOT be bypassed at 200ms
      process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS = '5000';
      expect(guard.shouldEmitBeforeHandoff(false)).toBe(false);

      // 3. Explicit small grace (20ms) emits once elapsed
      process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS = '20';
      expect(guard.shouldEmitBeforeHandoff(false)).toBe(true);

      // 4. Default (unset env) emits once turn elapsed reaches 3000ms
      delete process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS;
      vi.advanceTimersByTime(2_800);
      expect(guard.shouldEmitBeforeHandoff(false)).toBe(true);
      guard.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not emit spurious kickoff-* duplicate on fast-tool auto-handoff when Step 0 LLM latency exceeds 150ms', async () => {
    process.env.ROKBOT_AUTO_BG_TURN_STEPS = '1';
    process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS = '0';

    let wakeupCalls = 0;
    const mock = await startMockOpenAi(async (body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      if (s.includes('[A background task just completed]')) {
        wakeupCalls += 1;
        writeSseText(res, 'REDUNDANT_PARENT_REPLY');
        return;
      }
      if (!s.includes('tc_slow_llm_step1')) {
        // Simulate CI/network Step 0 LLM latency (>150ms and >250ms) before returning a fast tool call
        await new Promise((r) => setTimeout(r, 260));
        writeSseToolCalls(res, [{ id: 'tc_slow_llm_step1', name: 'box_read_file', arguments: { path: 'a.txt' } }]);
        return;
      }
      if (!s.includes('tc_slow_llm_stu')) {
        writeSseToolCalls(res, [
          {
            id: 'tc_slow_llm_stu',
            name: 'SendToUser',
            arguments: { content: 'DIRECT_ANSWER_WITHOUT_END_TURN' },
          },
        ]);
        return;
      }
      writeSseText(res, 'Internal closing summary: already delivered.');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'n-slow-llm-1', prompt: '读取 a.txt 并直接告诉我' });
    await server.kernel.drainAgent(bot.id);
    for (const w of server.kernel.listSubagents(bot.id).filter((s) => s.status === 'running')) {
      await server.kernel.awaitSubagent(w.id, 5_000, bot.id);
    }
    await new Promise((r) => setTimeout(r, 150));
    await server.kernel.drainAgent(bot.id);

    expect(wakeupCalls).toBe(0);
    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 20)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies).toEqual(['DIRECT_ANSWER_WITHOUT_END_TURN']);
  });

  it('shouldEmitBeforeHandoff honors explicit ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS, yieldRequested, and tool/3s thresholds', () => {
    const { server } = createTestServer();
    const bot = server.db.listAllAgentRecords()[0]!;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
      const delivery = new TurnDelivery(server.kernel.turns, bot.id, false);
      const guard = createInFlightKickoffGuard(
        { db: server.db, bus: server.bus },
        {
          convId: bot.id,
          ownerUserId: bot.ownerUserId,
          requestId: 'req-handoff-grace',
          delivery,
          isGroup: false,
          isHiddenTurn: false,
          isDemoLlmMode: () => false,
          getTargetUserPrompt: () => '读取 a.txt',
        },
      );

      // 1. Default (unset env): fast 1-step turn at 200ms with 5ms tool wait must NOT emit
      guard.armForToolBatch([makeToolCall('box_read_file', 'tc-fast', { path: 'a.txt' })], 0);
      vi.advanceTimersByTime(5);
      guard.cancel();
      vi.advanceTimersByTime(195);
      expect(guard.shouldEmitBeforeHandoff(false)).toBe(false);
      // Yielded interjection ALWAYS emits
      expect(guard.shouldEmitBeforeHandoff(true)).toBe(true);

      // 2. Explicit large grace (5000ms) must NOT be bypassed at 200ms
      process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS = '5000';
      expect(guard.shouldEmitBeforeHandoff(false)).toBe(false);

      // 3. Explicit small grace (20ms) emits once elapsed
      process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS = '20';
      expect(guard.shouldEmitBeforeHandoff(false)).toBe(true);

      // 4. Default (unset env) emits once turn elapsed reaches 3000ms
      delete process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS;
      vi.advanceTimersByTime(2_800);
      expect(guard.shouldEmitBeforeHandoff(false)).toBe(true);
      guard.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reset deliveredToUser/endAfterSendToUser on bookkeeping tools (ManageMemory, send_file, box_send_file) and supports camelCase endTurn', async () => {
    const { server, admin } = createTestServer();
    const { ctx, deps, session, context } = makeWorkerHarness(server, admin.id, (name, args) => {
      if (name === 'SendToUser') {
        const endTurn = args.end_turn === true || args.endTurn === true;
        return { output: { ok: true, ...(endTurn ? { endTurn: true } : {}) }, isError: false };
      }
      return { output: { ok: true }, isError: false };
    });

    expect(isWorkerBookkeepingTool('ManageMemory')).toBe(true);
    expect(isWorkerBookkeepingTool('send_file')).toBe(true);
    expect(isWorkerBookkeepingTool('box_send_file')).toBe(true);
    expect(isWorkerBookkeepingTool('box_exec')).toBe(false);

    // 1. SendToUser with camelCase endTurn + trailing ManageMemory + send_file + box_send_file
    const step0 = createWorkerToolStep(session, ctx, context, 0);
    await step0.execute(
      [
        makeToolCall('SendToUser', 'tc-stu-camel', { content: 'Delivered cleanly', endTurn: true }),
        makeToolCall('ManageMemory', 'tc-mem', { action: 'add', section: 'Notes', content: 'remember' }),
        makeToolCall('send_file', 'tc-sf', { path: 'report.txt', caption: 'Report' }),
        makeToolCall('box_send_file', 'tc-bsf', { path: 'a.txt' }),
      ],
      [],
    );
    expect(session.deliveredToUser).toBe(true);
    expect(session.endAfterSendToUser).toBe(true);

    // 2. Substantive non-bookkeeping tool DOES reset deliveredToUser and endAfterSendToUser
    const step1 = createWorkerToolStep(session, ctx, context, 1);
    await step1.execute([makeToolCall('box_exec', 'tc-exec', { command: 'echo hi' })], []);
    expect(session.deliveredToUser).toBe(false);
    expect(session.endAfterSendToUser).toBe(false);

    // 3. reason: 'progress' must NOT set deliveredToUser = true
    const step2 = createWorkerToolStep(session, ctx, context, 2);
    await step2.execute(
      [makeToolCall('SendToUser', 'tc-prog', { content: 'Working on it...', reason: 'progress' })],
      [],
    );
    expect(session.deliveredToUser).toBe(false);

    // 4. Non-progress SendToUser without end_turn followed by ManageMemory finishes with backgroundWakeSkip
    const step3 = createWorkerToolStep(session, ctx, context, 3);
    await step3.execute(
      [
        makeToolCall('SendToUser', 'tc-final', { content: 'Here is the final answer', reason: 'done' }),
        makeToolCall('ManageMemory', 'tc-mem2', { action: 'add', section: 'Notes', content: 'done' }),
      ],
      [],
    );
    expect(session.deliveredToUser).toBe(true);
    expect(session.endAfterSendToUser).toBe(false);

    await session.finish(ctx, [], 'Closing internal summary');
    expect(deps.workerActivity.backgroundWakeSkip.has(ctx.subagentId)).toBe(true);
  });

  it('SendToUser tool execution & TurnDelivery accept camelCase endTurn', async () => {
    const { server, admin } = createTestServer();
    const bot = server.db.listAllAgentRecords()[0]!;

    const toolRes = await server.kernel.tools.execute(bot.id, admin.id, 'SendToUser', {
      content: 'CamelCase endTurn delivery',
      endTurn: true,
    });
    expect(toolRes.isError).toBe(false);
    expect((toolRes.output as Record<string, unknown>).endTurn).toBe(true);

    const delivery = new TurnDelivery(server.kernel.turns, bot.id, false);
    delivery.recordBatch(
      [makeToolCall('SendToUser', 'tc-camel-batch', { content: 'CamelCase endTurn delivery', endTurn: true })],
      {
        toolOutcomeOkById: new Map([['tc-camel-batch', true]]),
        toolOutcomeRawById: new Map([['tc-camel-batch', { ok: true, endTurn: true }]]),
      },
      0,
    );
    expect(delivery.shouldEndTurn).toBe(true);
  });

  it('clears requireParentReport on pre-replied handoff (>=160 chars non-progress) and avoids duplicate parent wakeup', async () => {
    process.env.ROKBOT_AUTO_BG_TURN_STEPS = '1';
    process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS = '0';

    const substantiveReply =
      'Here is the complete and detailed explanation of the configuration, covering every setting, environment variable, and fallback rule you asked about in full detail so you can proceed immediately.';
    expect(substantiveReply.length).toBeGreaterThanOrEqual(160);

    let wakeupCalls = 0;
    const mock = await startMockOpenAi((body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      if (s.includes('[A background task just completed]')) {
        wakeupCalls += 1;
        writeSseText(res, 'DUPLICATE_AFTER_PRE_REPLY');
        return;
      }
      if (!s.includes('tc_pre_reply')) {
        // Main turn delivers a substantive >=160-char reply via SendToUser (no end_turn) alongside a tool call, triggering handoff
        writeSseToolCalls(res, [
          { id: 'tc_pre_reply', name: 'SendToUser', arguments: { content: substantiveReply, reason: 'done' } },
          { id: 'tc_bg_read', name: 'box_read_file', arguments: { path: 'a.txt' } },
        ]);
        return;
      }
      // Worker finishes quietly without <<STATUS: done>>
      writeSseText(res, 'Background verification complete.');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'n-prereply-1', prompt: '请解释配置并顺便校验 a.txt' });
    await server.kernel.drainAgent(bot.id);

    const workers = server.kernel.listSubagents(bot.id);
    expect(workers.length).toBe(1);
    expect(workers[0]!.requireParentReport).toBeFalsy();

    await server.kernel.awaitSubagent(workers[0]!.id, 5_000, bot.id);
    await new Promise((r) => setTimeout(r, 150));
    await server.kernel.drainAgent(bot.id);

    expect(wakeupCalls).toBe(0);
    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 20)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies).toEqual([substantiveReply]);
  });

  it('keeps requireParentReport true when pre-handoff reply is progress-only or short', async () => {
    process.env.ROKBOT_AUTO_BG_TURN_STEPS = '1';
    process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS = '0';

    const longProgress =
      'I am currently scanning all workspace files and running initial diagnostics across multiple modules; I will follow up with the final results as soon as the full scan completes.';
    expect(longProgress.length).toBeGreaterThanOrEqual(160);

    let wakeupCalls = 0;
    const mock = await startMockOpenAi((body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      if (s.includes('[A background task just completed]')) {
        wakeupCalls += 1;
        writeSseText(res, 'FINAL_REPORT_AFTER_PROGRESS');
        return;
      }
      if (!s.includes('tc_prog_reply')) {
        writeSseToolCalls(res, [
          { id: 'tc_prog_reply', name: 'SendToUser', arguments: { content: longProgress, reason: 'progress' } },
          { id: 'tc_bg_read2', name: 'box_read_file', arguments: { path: 'a.txt' } },
        ]);
        return;
      }
      writeSseText(res, 'Worker finished reading a.txt.');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'n-prog-handoff', prompt: '扫描并汇报 a.txt' });
    await server.kernel.drainAgent(bot.id);

    const workers = server.kernel.listSubagents(bot.id);
    expect(workers.length).toBe(1);
    expect(workers[0]!.requireParentReport).toBe(true);

    await server.kernel.awaitSubagent(workers[0]!.id, 5_000, bot.id);
    await new Promise((r) => setTimeout(r, 150));
    await server.kernel.drainAgent(bot.id);

    expect(wakeupCalls).toBe(1);
  });

  it('WorkerCompletion.settle() suppresses wake when parallel parent already posted substantive reply, while flushing coalesced siblings', async () => {
    const { server, admin } = createTestServer();
    const bot = server.db.listAllAgentRecords()[0]!;

    const wakeCalls: Array<{ prompt: string }> = [];
    let runningSiblings: Array<{ id: string; conversationAgentId: string; background: boolean; peerDelegation?: unknown }> = [];
    const completion = new WorkerCompletion(
      {
        db: server.db,
        bus: server.bus,
        observations: {
          lastObservedContext: new Map(),
          lastObservedWorkerContext: new Map(),
        } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['observations'],
        workerActivity: {
          workerChangedFiles: new Map(),
          backgroundWakeSkip: new Set(),
          subagentLiveActivity: new Map(),
          lastStickyWorkerByConv: new Map(),
        } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['workerActivity'],
        voiceActivity: {
          lastStickyVoiceWorkerByConv: new Map(),
          recentVoiceWorkerOutcomesByAgent: new Map(),
        } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['voiceActivity'],
        workerResourceLock: { release: () => {} } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['workerResourceLock'],
        idleCompaction: { markActivity: () => {} } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['idleCompaction'],
        subagents: {
          listRunningSubagents: () => runningSiblings,
        } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['subagents'],
        pendingWorkLedger: { shuttingDown: false, disarmSubagent: () => {} } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['pendingWorkLedger'],
        toolSpills: {
          put: () => {
            throw new Error('not expected');
          },
        } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['toolSpills'],
        syncActiveProgress: () => {},
        runHiddenTurn: async (_agentId, _userId, prompt) => {
          wakeCalls.push({ prompt });
        },
      },
      { coalesceMs: 5_000, activeChatWindowMs: 0 },
    );

    const userEntry = server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-parallel-1',
      role: 'user',
      content: 'Analyze the deployment status',
      timestampMs: 1_000,
    });
    const targetSeq = userEntry.seq!;

    // Parallel parent/proactive turn posts a substantive >= 160-char reply
    const parallelReply =
      'I have completed the full deployment audit across all nodes and clusters: every service passed health checks, traffic routing is balanced, and no errors remain in the logs.';
    expect(parallelReply.length).toBeGreaterThanOrEqual(160);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'send-parallel-1',
      streaming: false,
      requestId: 'req-parallel-1',
      message: { type: 'text', content: parallelReply },
      timestampMs: 1_500,
    });

    // 1. Sibling A settles with need_decision while Sibling B is running -> buffered in coalesce
    runningSiblings = [{ id: 'sub-b', conversationAgentId: bot.id, background: true }];
    completion.settle(
      {
        id: 'sub-a',
        parentAgentId: bot.id,
        conversationAgentId: bot.id,
        subagentType: 'generalPurpose',
        prompt: 'Confirm schema change',
        status: 'done',
        startedAtMs: 1_100,
        stepsCompleted: 1,
        background: true,
        targetUserSeq: targetSeq,
      },
      { id: 'sub-a', status: 'done', statusHint: 'need_decision', result: 'Confirm migration?', stepsCompleted: 1, durationMs: 50 },
    );
    expect(wakeCalls).toHaveLength(0);
    expect(completion.hasPendingWakeup(bot.id)).toBe(true);

    // 2. Sibling B settles as done (with requireParentReport: true) -> suppressed by parallel parent reply,
    //    AND must flush Sibling A immediately from coalesce buffer!
    runningSiblings = [];
    completion.settle(
      {
        id: 'sub-b',
        parentAgentId: bot.id,
        conversationAgentId: bot.id,
        subagentType: 'generalPurpose',
        prompt: 'Check deployment',
        status: 'done',
        startedAtMs: 1_100,
        stepsCompleted: 2,
        background: true,
        requireParentReport: true,
        targetUserSeq: targetSeq,
      },
      { id: 'sub-b', status: 'done', result: 'Deployment is healthy.', stepsCompleted: 2, durationMs: 80 },
    );
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0]!.prompt).toContain('Confirm migration?');
    expect(wakeCalls[0]!.prompt).not.toContain('Deployment is healthy.');
    expect(completion.hasPendingWakeup(bot.id)).toBe(false);

    // 3. If a newer user message arrives after the reply, settle() must NOT suppress wake
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-newer-2',
      role: 'user',
      content: 'Also check staging please',
      timestampMs: 2_000,
    });
    completion.settle(
      {
        id: 'sub-c',
        parentAgentId: bot.id,
        conversationAgentId: bot.id,
        subagentType: 'generalPurpose',
        prompt: 'Check staging',
        status: 'done',
        startedAtMs: 1_100,
        stepsCompleted: 1,
        background: true,
        requireParentReport: true,
        targetUserSeq: targetSeq,
      },
      { id: 'sub-c', status: 'done', result: 'Staging checked.', stepsCompleted: 1, durationMs: 40 },
    );
    expect(wakeCalls).toHaveLength(2);
    expect(wakeCalls[1]!.prompt).toContain('Staging checked.');

    void admin;
    completion.stop();
  });

  it('deduplicates send_file and box_send_file captions in TurnDelivery and suppresses duplicate trailing text bubble (E2E)', async () => {
    const caption = 'Here is the generated quarterly summary report with all verified metrics.';
    const delivery = new TurnDelivery({} as never, 'main', false);

    // Failed send_file must not populate sentTexts
    delivery.recordBatch(
      [makeToolCall('send_file', 'tc-fail-sf', { path: 'missing.txt', caption })],
      {
        toolOutcomeOkById: new Map([['tc-fail-sf', false]]),
        toolOutcomeRawById: new Map([['tc-fail-sf', { error: 'missing' }]]),
      },
      0,
    );
    expect(delivery.alreadyDelivered(caption)).toBe(false);

    // Successful send_file & box_send_file push normalized caption into sentTexts
    delivery.recordBatch(
      [
        makeToolCall('send_file', 'tc-ok-sf', { path: 'report.txt', caption: `  ${caption}  ` }),
        makeToolCall('box_send_file', 'tc-ok-bsf', { path: 'a.txt', caption: 'Second attachment   caption   here.' }),
      ],
      {
        toolOutcomeOkById: new Map([
          ['tc-ok-sf', true],
          ['tc-ok-bsf', true],
        ]),
        toolOutcomeRawById: new Map([
          ['tc-ok-sf', { ok: true }],
          ['tc-ok-bsf', { ok: true }],
        ]),
      },
      1,
    );
    expect(delivery.alreadyDelivered(caption)).toBe(true);
    expect(delivery.alreadyDelivered('Second attachment caption here.')).toBe(true);
    expect(delivery.alreadyDelivered('Completely different summary text.')).toBe(false);

    // E2E: send_file(path, caption) alongside box_read_file followed by streaming the same caption -> no duplicate text bubble
    const mock = await startMockOpenAi((body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      if (!s.includes('tc_e2e_sf')) {
        writeSseToolCalls(res, [
          { id: 'tc_e2e_sf', name: 'send_file', arguments: { path: 'report.txt', caption } },
          { id: 'tc_e2e_read', name: 'box_read_file', arguments: { path: 'a.txt' } },
        ]);
        return;
      }
      writeSseText(res, caption);
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'n-sf-dedupe', prompt: '把 report.txt 发给我并读一下 a.txt' });
    await server.kernel.drainAgent(bot.id);

    const sendEntries = server.db
      .getTranscriptTail(bot.id, undefined, 20)
      .entries.filter((e) => e.kind === 'send-message');
    expect(sendEntries).toHaveLength(1);
    expect((sendEntries[0] as { message?: { type?: string; content?: string } }).message?.type).toBe('file');
    expect((sendEntries[0] as { message?: { content?: string } }).message?.content).toBe(caption);
  });
});
