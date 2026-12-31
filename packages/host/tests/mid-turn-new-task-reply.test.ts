import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { reorderUnsteeredMidTurnEntries } from '../src/kernel/chat-history.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  delete process.env.ROKBOT_AUTO_BG_PROMOTE_MS;
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedChatBody {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
  tools?: Array<{ type: string; function?: { name: string } }>;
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

function createTestServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-midturn-repro-'));
  tmpDirs.push(dataDir);
  const wsDir = path.join(dataDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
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
  return { server, admin, dataDir, wsDir };
}

function configureModel(server: HostServer, mockUrl: string, withDecisionGate = false) {
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-test' }],
      profiles: [
        { id: 'prof-main', name: 'Main', providerId: 'p-mock', model: 'main-model' },
        ...(withDecisionGate ? [{ id: 'prof-gate', name: 'Gate', providerId: 'p-mock', model: 'gate-model' }] : []),
      ],
      defaultRoute: { profileId: 'prof-main', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: withDecisionGate
        ? { decisionGate: { profileId: 'prof-gate', effort: 'default', fallbacks: [] } }
        : {},
    },
    'ok',
    null,
  );
}

describe('Mid-turn new task reply regression suite', () => {
  it('replies to steered mid-turn task even when Turn 1 already delivered via SendToUser(end_turn: true)', async () => {
    let execStartedResolve!: () => void;
    const execStarted = new Promise<void>((r) => {
      execStartedResolve = r;
    });

    const mock = await startMockOpenAi((body, _idx, res) => {
      const lastMsg = body.messages[body.messages.length - 1]!;
      const serialized = JSON.stringify(body.messages);
      if (lastMsg.role === 'user' && String(lastMsg.content).includes('Task2_Weather')) {
        writeSseText(res, 'M2_REPLY: 今天天气晴朗 25 度');
        return;
      }
      if (!serialized.includes('M1_EXEC_DONE')) {
        execStartedResolve();
        writeSseToolCalls(res, [
          {
            id: 'tc_exec_1b',
            name: 'box_exec',
            arguments: { command: 'sleep 0.35 && echo M1_EXEC_DONE' },
          },
          {
            id: 'tc_send_1b',
            name: 'SendToUser',
            arguments: { content: 'M1_DONE_VIA_SEND: 任务1完成', end_turn: true },
          },
        ]);
        return;
      }
      writeSseText(res, 'M1_AFTER');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url, false);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm1-1b',
      prompt: 'Task1_LongExec',
    });

    await execStarted;
    await new Promise((r) => setTimeout(r, 150));
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm2-1b',
      prompt: 'Task2_Weather',
    });

    await server.kernel.drainAgent(bot.id);
    // Allow any handed-off background worker to finish delivering its result
    for (const w of server.kernel.listSubagents(bot.id).filter((s) => s.status === 'running')) {
      await server.kernel.awaitSubagent(w.id, 5_000, bot.id);
    }
    await server.kernel.drainAgent(bot.id);

    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 50)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));

    expect(replies).toContain('M1_DONE_VIA_SEND: 任务1完成');
    expect(replies).toContain('M2_REPLY: 今天天气晴朗 25 度');
  });

  it('delivers reply for Turn 2 queued directly behind a slow Turn 1 and sees user M2 AFTER M1 completes or hands off', async () => {
    const turn2MessagesLog: Array<{ role: string; content: unknown }>[] = [];
    const mock = await startMockOpenAi((body, _idx, res) => {
      const lastMsg = body.messages[body.messages.length - 1]!;
      const serialized = JSON.stringify(body.messages);
      if (String(lastMsg.content).includes('Task2_CountFiles')) {
        turn2MessagesLog.push(body.messages.map((m) => ({ role: m.role, content: m.content })));
        writeSseText(res, 'M2_REPLY: 当前共 3 个文件');
        return;
      }
      if (!serialized.includes('M1_EXEC_DONE')) {
        writeSseToolCalls(res, [
          {
            id: 'tc_exec_2',
            name: 'box_exec',
            arguments: { command: 'sleep 0.35 && echo M1_EXEC_DONE' },
          },
        ]);
        return;
      }
      writeSseText(res, 'M1_DONE_REPLY: 任务一完成了');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url, false);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm1-2',
      prompt: 'Task1_LongExec',
    });

    await new Promise((r) => setTimeout(r, 150));
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm2-2',
      prompt: 'Task2_CountFiles',
    });

    await server.kernel.drainAgent(bot.id);
    for (const w of server.kernel.listSubagents(bot.id).filter((s) => s.status === 'running')) {
      await server.kernel.awaitSubagent(w.id, 5_000, bot.id);
    }
    await server.kernel.drainAgent(bot.id);

    expect(turn2MessagesLog).toHaveLength(1);
    const tail = turn2MessagesLog[0]!.at(-1);
    expect(tail?.role).toBe('user');
    expect(String(tail?.content)).toContain('Task2_CountFiles');

    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 50)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));

    expect(replies).toContain('M2_REPLY: 当前共 3 个文件');
    expect(replies.some((r) => r.includes('M1_DONE_REPLY'))).toBe(true);
  });

  it('does not issue a dangling Turn 1 assistant-ending call when M2 queues during streaming Turn 1', async () => {
    let streamStartedResolve!: () => void;
    const streamStarted = new Promise<void>((r) => {
      streamStartedResolve = r;
    });
    const invalidAssistantEndingCalls: RecordedChatBody[] = [];

    const mock = await startMockOpenAi((body, _idx, res) => {
      if (body.model === 'gate-model') {
        const content = JSON.stringify(body.messages);
        if (content.includes('Classify the user')) {
          writeSseText(res, 'APPEND_CONTEXT');
          return;
        }
        writeSseText(res, 'QUEUE_NEXT_TURN');
        return;
      }
      const lastMsg = body.messages[body.messages.length - 1]!;
      if (lastMsg.role === 'assistant') {
        invalidAssistantEndingCalls.push(body);
        res.writeHead(400).end('messages cannot end with assistant');
        return;
      }
      if (lastMsg.role === 'user' && String(lastMsg.content).includes('Task2_AfterStream')) {
        writeSseText(res, 'M2_REPLY: 已处理第二条');
        return;
      }
      // Stream Turn 1 reply slowly after sending first visible token so steer queues without preempting
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'c-slow',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'M1_STREAM_' }, finish_reason: null }],
        })}\n\n`,
      );
      streamStartedResolve();
      setTimeout(() => {
        if (res.writableEnded) return;
        res.write(
          `data: ${JSON.stringify({
            id: 'c-slow',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: 'DONE' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'c-slow',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 16, total_tokens: 116 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }, 250);
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url, true);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm1-dangling',
      prompt: 'Task1_Stream',
    });

    await streamStarted;
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm2-dangling',
      prompt: 'Task2_AfterStream',
    });

    await server.kernel.drainAgent(bot.id);

    expect(invalidAssistantEndingCalls).toHaveLength(0);
    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 50)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies).toContain('M1_STREAM_DONE');
    expect(replies).toContain('M2_REPLY: 已处理第二条');
  });

  it('delivers reply for mid-turn task and auto-promoted background command without regex routing', async () => {
    process.env.ROKBOT_AUTO_BG_PROMOTE_MS = '200';
    const mock = await startMockOpenAi((body, _idx, res) => {
      const serialized = JSON.stringify(body.messages);
      const lastMsg = body.messages[body.messages.length - 1]!;
      const lastText = String(lastMsg.content ?? '');
      if (lastText.includes('今天的构建状态')) {
        writeSseText(res, 'M2_REPLY: 构建状态全部绿色');
        return;
      }
      if (lastText.includes('[A background task just completed]')) {
        writeSseText(res, 'M1_BG_FINAL: 后台命令已完成');
        return;
      }
      if (lastText.includes('[Background command finished')) {
        writeSseText(res, 'M1_BG_FINAL: 后台命令已完成');
        return;
      }
      if (!serialized.includes('promotedToBackground')) {
        writeSseToolCalls(res, [
          {
            id: 'tc_exec_bg',
            name: 'box_exec',
            arguments: { command: 'sleep 0.65 && echo M1_BG_OK' },
          },
        ]);
        return;
      }
      writeSseText(res, 'M1_PROMOTED_ACK: 正在后台执行');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url, false);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm1-bg',
      prompt: 'Task1_AutoPromote',
    });

    await new Promise((r) => setTimeout(r, 100));
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm2-bg',
      prompt: '另外帮我查一下今天的构建状态',
    });

    await server.kernel.drainAgent(bot.id);
    for (const w of server.kernel.listSubagents(bot.id).filter((s) => s.status === 'running')) {
      await server.kernel.awaitSubagent(w.id, 5_000, bot.id);
    }
    await new Promise((r) => setTimeout(r, 900));
    await server.kernel.drainAgent(bot.id);

    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 50)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));

    expect(replies).toContain('M2_REPLY: 构建状态全部绿色');
    expect(replies).toContain('M1_BG_FINAL: 后台命令已完成');
  });

  it('clears hidden-turn duplicate suppression when a real user message is steered mid-turn', async () => {
    let hiddenToolStartedResolve!: () => void;
    const hiddenToolStarted = new Promise<void>((r) => {
      hiddenToolStartedResolve = r;
    });

    const mock = await startMockOpenAi((body, _idx, res) => {
      const lastMsg = body.messages[body.messages.length - 1]!;
      const serialized = JSON.stringify(body.messages);
      if (lastMsg.role === 'user' && String(lastMsg.content).includes('UserQuestionDuringHidden')) {
        // Identical short answer to a recent bot reply — must NOT be suppressed as duplicate hidden reply
        writeSseText(res, 'SAME_TEXT_OK');
        return;
      }
      if (!serialized.includes('HIDDEN_TOOL_DONE')) {
        hiddenToolStartedResolve();
        writeSseToolCalls(res, [
          {
            id: 'tc_hidden_exec',
            name: 'box_exec',
            arguments: { command: 'sleep 0.35 && echo HIDDEN_TOOL_DONE' },
          },
        ]);
        return;
      }
      writeSseText(res, 'HIDDEN_DONE');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url, false);
    const bot = server.db.listAllAgentRecords()[0]!;

    // Seed an earlier visible reply with the same text
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'reply-prior',
      streaming: false,
      message: { type: 'text', content: 'SAME_TEXT_OK' },
      timestampMs: Date.now() - 1000,
    });

    void server.kernel.runHiddenTurn(bot.id, admin.id, '[Background check]', {
      role: 'parent',
      contextNotice: true,
    });

    await hiddenToolStarted;
    await new Promise((r) => setTimeout(r, 100));
    server.kernel.steerActiveTurn(bot.id, 'UserQuestionDuringHidden');

    await server.kernel.drainAgent(bot.id);

    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 50)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));

    expect(replies.filter((r) => r === 'SAME_TEXT_OK')).toHaveLength(2);
  });

  it('reorderUnsteeredMidTurnEntries defers unsteered mid-turn user units after turn-ended while preserving steered entries', () => {
    const entries: TolerantTranscriptEntry[] = [
      { kind: 'message', id: 'u1', role: 'user', content: 'Task 1', seq: 1, timestampMs: 1 },
      { kind: 'tool-call', id: 'tc1', toolCallId: 'c1', name: 'box_exec', status: 'done', requestId: 'req-1', seq: 3, timestampMs: 3 },
      { kind: 'message', id: 'u2-steered', role: 'user', content: 'Steer Task 1', seq: 4, timestampMs: 4 },
      { kind: 'message', id: 'u3-queued', role: 'user', content: 'Task 2', seq: 5, timestampMs: 5 },
      { kind: 'send-message', id: 'status-1', replyTo: 'u3-queued', message: { type: 'text', content: 'working' }, seq: 6, timestampMs: 6 },
      { kind: 'tool-result', id: 'tr1', toolCallId: 'c1', isError: false, output: { ok: true }, requestId: 'req-1', seq: 7, timestampMs: 7 },
      { kind: 'send-message', id: 'sm1', message: { type: 'text', content: 'Task 1 done' }, requestId: 'req-1', seq: 8, timestampMs: 8 },
    ];
    const markers = [
      { seq: 2, kind: 'turn-started' as const, requestId: 'req-1', steeredEntryIds: ['u2-steered'] },
      { seq: 9, kind: 'turn-ended' as const, requestId: 'req-1', steeredEntryIds: ['u2-steered'] },
    ];

    const reordered = reorderUnsteeredMidTurnEntries(entries, markers);
    expect(reordered.map((e) => e.id)).toEqual([
      'u1',
      'tc1',
      'u2-steered',
      'tr1',
      'sm1',
      'u3-queued',
      'status-1',
    ]);
  });

  it('reorderUnsteeredMidTurnEntries treats turn-ended as a hard boundary when delayed approval results reuse an earlier requestId', () => {
    const entries: TolerantTranscriptEntry[] = [
      { kind: 'message', id: 'uA', role: 'user', content: 'Turn A', seq: 1, timestampMs: 1 },
      { kind: 'send-message', id: 'aprA', message: { type: 'auto-review-approval', approval: { status: 'pending' } }, requestId: 'req-A', seq: 3, timestampMs: 3 },
      { kind: 'message', id: 'uB', role: 'user', content: 'Turn B', seq: 5, timestampMs: 5 },
      { kind: 'send-message', id: 'smB', message: { type: 'text', content: 'Answer B' }, requestId: 'req-B', seq: 7, timestampMs: 7 },
      { kind: 'tool-call', id: 'tcA', toolCallId: 'cA', name: 'box_exec', status: 'done', requestId: 'req-A', seq: 9, timestampMs: 9 },
      { kind: 'tool-result', id: 'trA', toolCallId: 'cA', isError: false, output: { ok: true }, requestId: 'req-A', seq: 10, timestampMs: 10 },
    ];
    const markers = [
      { seq: 2, kind: 'turn-started' as const, requestId: 'req-A', steeredEntryIds: [] },
      { seq: 4, kind: 'turn-ended' as const, requestId: 'req-A', steeredEntryIds: [] },
      { seq: 6, kind: 'turn-started' as const, requestId: 'req-B', steeredEntryIds: [] },
      { seq: 8, kind: 'turn-ended' as const, requestId: 'req-B', steeredEntryIds: [] },
    ];

    const reordered = reorderUnsteeredMidTurnEntries(entries, markers);
    expect(reordered.map((e) => e.id)).toEqual(['uA', 'aprA', 'uB', 'smB', 'tcA', 'trA']);
  });

  it('fences Turn 1 startup history from a message admitted during async memory prefetch so Turn 2 handles it once', async () => {
    let prefetchStartedResolve!: () => void;
    let releasePrefetchResolve!: () => void;
    const prefetchStarted = new Promise<void>((r) => {
      prefetchStartedResolve = r;
    });
    const releasePrefetch = new Promise<void>((r) => {
      releasePrefetchResolve = r;
    });

    const turn1SeenPrompts: string[] = [];
    const mock = await startMockOpenAi((body, _idx, res) => {
      const serialized = JSON.stringify(body.messages);
      const lastMsg = body.messages[body.messages.length - 1]!;
      if (String(lastMsg.content).includes('Task2_StartupRace')) {
        writeSseText(res, 'M2_REPLY: startup race handled once');
        return;
      }
      turn1SeenPrompts.push(serialized);
      writeSseText(res, 'M1_REPLY: first task done');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url, false);
    const bot = server.db.listAllAgentRecords()[0]!;

    const origPrefetch = server.kernel.memoryManager.prefetchForTurn.bind(server.kernel.memoryManager);
    vi.spyOn(server.kernel.memoryManager, 'prefetchForTurn').mockImplementationOnce(async (args) => {
      prefetchStartedResolve();
      await releasePrefetch;
      return origPrefetch(args);
    });

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm1-startup',
      prompt: 'Task1_Startup',
    });

    await prefetchStarted;
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm2-startup',
      prompt: 'Task2_StartupRace',
    });
    releasePrefetchResolve();

    await server.kernel.drainAgent(bot.id);

    expect(turn1SeenPrompts).toHaveLength(1);
    expect(turn1SeenPrompts[0]).not.toContain('Task2_StartupRace');

    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 50)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));

    expect(replies).toContain('M1_REPLY: first task done');
    expect(replies.filter((r) => r === 'M2_REPLY: startup race handled once')).toHaveLength(1);
  });

  it('delivers M1, M2, and M3 in order when M2 and M3 arrive during streaming M1 without assistant-ending calls', async () => {
    let streamStartedResolve!: () => void;
    const streamStarted = new Promise<void>((r) => {
      streamStartedResolve = r;
    });
    const invalidAssistantEndingCalls: RecordedChatBody[] = [];

    const mock = await startMockOpenAi((body, _idx, res) => {
      const lastMsg = body.messages[body.messages.length - 1]!;
      if (lastMsg.role === 'assistant') {
        invalidAssistantEndingCalls.push(body);
        res.writeHead(400).end('messages cannot end with assistant');
        return;
      }
      if (lastMsg.role === 'user' && String(lastMsg.content).includes('Task2_Race')) {
        writeSseText(res, 'M2_REPLY');
        return;
      }
      if (lastMsg.role === 'user' && String(lastMsg.content).includes('Task3_Race')) {
        writeSseText(res, 'M3_REPLY');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'c-slow-race',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'M1_STREAM_' }, finish_reason: null }],
        })}\n\n`,
      );
      streamStartedResolve();
      setTimeout(() => {
        if (res.writableEnded) return;
        res.write(
          `data: ${JSON.stringify({
            id: 'c-slow-race',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: 'DONE' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'c-slow-race',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 16, total_tokens: 116 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }, 200);
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url, false);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm1-race',
      prompt: 'Task1_Race',
    });

    await streamStarted;
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm2-race',
      prompt: 'Task2_Race',
    });
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'm3-race',
      prompt: 'Task3_Race',
    });

    await server.kernel.drainAgent(bot.id);

    expect(invalidAssistantEndingCalls).toHaveLength(0);
    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 50)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies).toContain('M1_STREAM_DONE');
    expect(replies).toContain('M2_REPLY');
    expect(replies).toContain('M3_REPLY');
  });

  it('updates catch-up replyTo target to the steered entry and seq so replies neither point to stale M1 nor miss M2 on later M3', async () => {
    let execStartedResolve!: () => void;
    const execStarted = new Promise<void>((r) => {
      execStartedResolve = r;
    });
    let onSteeredStepHandler: (() => void) | undefined;

    const mock = await startMockOpenAi((body, _idx, res) => {
      const lastMsg = body.messages[body.messages.length - 1]!;
      const serialized = JSON.stringify(body.messages);
      if (lastMsg.role === 'user' && String(lastMsg.content).includes('Task2_SteeredTarget')) {
        onSteeredStepHandler?.();
        writeSseText(res, 'M2_STEERED_REPLY');
        return;
      }
      if (!serialized.includes('M1_EXEC_OK')) {
        execStartedResolve();
        writeSseToolCalls(res, [
          {
            id: 'tc_steer_target',
            name: 'box_exec',
            arguments: { command: 'sleep 0.25 && echo M1_EXEC_OK' },
          },
        ]);
        return;
      }
      writeSseText(res, 'M1_FALLBACK');
    });

    // Case A: steered mid-turn with no later intervening message -> replyTo must NOT point to stale M1
    {
      const { server, admin } = createTestServer();
      configureModel(server, mock.url, false);
      const bot = server.db.listAllAgentRecords()[0]!;

      server.kernel.sendPrompt({
        agentId: bot.id,
        userId: admin.id,
        clientNonce: 'm1-steer-a',
        prompt: 'Task1_InitialA',
      });

      await execStarted;
      const m2Entry = server.db.appendTranscriptEntry(bot.id, {
        kind: 'message',
        id: 'm2-steered-a',
        role: 'user',
        content: 'Task2_SteeredTarget',
        timestampMs: Date.now(),
      });
      const steerRes = server.kernel.turnSteer.trySteer(bot.id, {
        text: 'Task2_SteeredTarget',
        entryId: m2Entry.id,
      });
      expect(steerRes.steered).toBe(true);

      await server.kernel.drainAgent(bot.id);
      const replyEntry = server.db
        .getTranscriptTail(bot.id, undefined, 50)
        .entries.find(
          (e) =>
            e.kind === 'send-message' &&
            String((e as { message?: { content?: string } }).message?.content ?? '').includes('M2_STEERED_REPLY'),
        ) as { replyTo?: string } | undefined;
      expect(replyEntry).toBeTruthy();
      expect(replyEntry?.replyTo).toBeUndefined();
    }

    // Case B: steered mid-turn to M2, then M3 arrives after M2 -> catch-up replyTo must target M2 (not stale M1)
    {
      execStartedResolve = () => {};
      const execStartedB = new Promise<void>((r) => {
        execStartedResolve = r;
      });
      const { server, admin } = createTestServer();
      configureModel(server, mock.url, false);
      const bot = server.db.listAllAgentRecords()[0]!;

      server.kernel.sendPrompt({
        agentId: bot.id,
        userId: admin.id,
        clientNonce: 'm1-steer-b',
        prompt: 'Task1_InitialB',
      });

      await execStartedB;
      const m2Entry = server.db.appendTranscriptEntry(bot.id, {
        kind: 'message',
        id: 'm2-steered-b',
        role: 'user',
        content: 'Task2_SteeredTarget',
        timestampMs: Date.now(),
      });
      onSteeredStepHandler = () => {
        server.db.appendTranscriptEntry(bot.id, {
          kind: 'message',
          id: 'm3-after-m2',
          role: 'user',
          content: 'Task3_Intervening',
          timestampMs: Date.now(),
        });
      };
      const steerRes = server.kernel.turnSteer.trySteer(bot.id, {
        text: 'Task2_SteeredTarget',
        entryId: m2Entry.id,
      });
      expect(steerRes.steered).toBe(true);

      await server.kernel.drainAgent(bot.id);
      const replyEntry = server.db
        .getTranscriptTail(bot.id, undefined, 50)
        .entries.find(
          (e) =>
            e.kind === 'send-message' &&
            String((e as { message?: { content?: string } }).message?.content ?? '').includes('M2_STEERED_REPLY'),
        ) as { replyTo?: string } | undefined;
      expect(replyEntry).toBeTruthy();
      expect(replyEntry?.replyTo).toBe(m2Entry.id);
    }
  });
});
