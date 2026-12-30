import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  delete process.env.ROKBOT_AUTO_BG_TURN_HANDOFF;
  delete process.env.ROKBOT_AUTO_BG_TURN_STEPS;
  delete process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS;
  delete process.env.ROKBOT_AUTO_BG_TURN_MS;
  delete process.env.ROKBOT_AUTO_BG_PROMOTE_ON_INTERJECT_MS;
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-adaptive-handoff-'));
  tmpDirs.push(dataDir);
  const wsDir = path.join(dataDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'a.txt'), 'alpha');
  fs.writeFileSync(path.join(wsDir, 'b.txt'), 'beta');
  fs.writeFileSync(path.join(wsDir, 'c.txt'), 'gamma');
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

describe('Adaptive auto-background turn hand-off & regex-free interjections', () => {
  it('keeps fast 0-2 tool-step turns directly on the main thread with zero workers spawned', async () => {
    const mock = await startMockOpenAi((body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      if (!s.includes('tc_fast_1')) {
        writeSseToolCalls(res, [{ id: 'tc_fast_1', name: 'box_read_file', arguments: { path: 'a.txt' } }]);
        return;
      }
      writeSseText(res, 'FAST_MAIN_DONE: alpha');
    });
    const { server, admin } = createTestServer();
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'fast-1', prompt: '读一下 a.txt' });
    await server.kernel.drainAgent(bot.id);

    expect(server.kernel.listSubagents(bot.id)).toHaveLength(0);
    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 20)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies).toContain('FAST_MAIN_DONE: alpha');
  });

  it('auto-hands-off heavy multi-step turn with KV-cache prefix parity and wakes parent with final result', async () => {
    process.env.ROKBOT_AUTO_BG_TURN_STEPS = '2';
    process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS = '0';

    const mock = await startMockOpenAi((body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      if (s.includes('[A background task just completed]')) {
        writeSseText(res, 'WAKE_FINAL: 三个文件都已汇总完毕 (alpha, beta, gamma)');
        return;
      }
      if (!s.includes('tc_s1')) {
        writeSseToolCalls(res, [{ id: 'tc_s1', name: 'box_read_file', arguments: { path: 'a.txt' } }]);
        return;
      }
      if (!s.includes('tc_s2')) {
        writeSseToolCalls(res, [{ id: 'tc_s2', name: 'box_read_file', arguments: { path: 'b.txt' } }]);
        return;
      }
      if (!s.includes('tc_s3')) {
        writeSseToolCalls(res, [{ id: 'tc_s3', name: 'box_read_file', arguments: { path: 'c.txt' } }]);
        return;
      }
      writeSseText(res, '汇总结果：alpha, beta, gamma');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'heavy-1', prompt: '依次读三个文件并汇总' });
    await server.kernel.drainAgent(bot.id);

    const workers = server.kernel.listSubagents(bot.id);
    expect(workers.length).toBeGreaterThanOrEqual(1);
    const workerId = workers[0]!.id;
    await server.kernel.awaitSubagent(workerId, 5_000, bot.id);
    await server.kernel.drainAgent(bot.id);

    const ctx = server.kernel.inspectContext(bot.id, false);
    expect(ctx.lastForkParity?.parityOk).toBe(true);
    expect(ctx.lastForkParity?.toolsParityOk).toBe(true);

    // Worker call reused the exact parent system prompt and tool schema list
    const mainReq = mock.calls[0]!;
    const workerReq = mock.calls[2]!;
    expect(workerReq.messages[0]?.content).toBe(mainReq.messages[0]?.content);
    expect(workerReq.tools?.map((t) => t.function?.name)).toEqual(mainReq.tools?.map((t) => t.function?.name));

    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 40)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies).toContain('WAKE_FINAL: 三个文件都已汇总完毕 (alpha, beta, gamma)');
  });

  it('screenshot regression: never swallows quoted follow-up or emits canned status-* templates; delivers live background context + replyTo', async () => {
    let releaseStep2!: () => void;
    let step2StartedResolve!: () => void;
    const step2Started = new Promise<void>((r) => {
      step2StartedResolve = r;
    });
    const step2Hold = new Promise<void>((r) => {
      releaseStep2 = r;
    });
    const seenCacheQueryBodies: RecordedChatBody[] = [];
    const seenQuoteQueryBodies: RecordedChatBody[] = [];

    const mock = await startMockOpenAi((body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
      const lastUserText = String(lastUser?.content ?? '');

      if (lastUserText.includes('为什么又没回复了')) {
        seenQuoteQueryBodies.push(body);
        writeSseText(res, '我刚才已经开始看缓存问题了，马上给你结论。');
        return;
      }
      if (lastUserText.includes('看一下缓存问题')) {
        seenCacheQueryBodies.push(body);
        writeSseText(res, '收到，我看一下缓存问题。刚才那个任务还在后台继续跑。');
        return;
      }
      if (s.includes('[A background task just completed]')) {
        writeSseText(res, '原任务已完成。');
        return;
      }
      if (!s.includes('tc_long_1')) {
        writeSseToolCalls(res, [{ id: 'tc_long_1', name: 'box_read_file', arguments: { path: 'a.txt' } }]);
        return;
      }
      if (!s.includes('tc_long_2')) {
        step2StartedResolve();
        void step2Hold.then(() => {
          if (!res.writableEnded) writeSseText(res, '原任务结果');
        });
        return;
      }
      writeSseText(res, '原任务结果');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    // Start Task 1
    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 't1-screen', prompt: '先帮我改 PR' });
    await step2Started;

    // Insert new task while Task 1 is waiting on Step 2 LLM call (should preempt & hand off immediately)
    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 't2-cache', prompt: '看一下缓存问题' });
    await new Promise((r) => setTimeout(r, 80));

    const cacheEntry = server.db
      .getTranscriptTail(bot.id, undefined, 20)
      .entries.find((e) => e.kind === 'message' && e.clientNonce === 't2-cache');
    expect(cacheEntry?.id).toBeTruthy();

    // Quote the inserted task and ask "为什么又没回复了"
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 't3-quote',
      prompt: '为什么又没回复了',
      replyTo: cacheEntry!.id,
    });
    releaseStep2();

    await server.kernel.drainAgent(bot.id);
    for (const w of server.kernel.listSubagents(bot.id).filter((s) => s.status === 'running')) {
      await server.kernel.awaitSubagent(w.id, 5_000, bot.id);
    }
    await server.kernel.drainAgent(bot.id);

    const allEntries = server.db.getTranscriptTail(bot.id, undefined, 50).entries;
    // Zero canned status-* bubbles anywhere
    expect(allEntries.filter((e) => String(e.id ?? '').startsWith('status-'))).toHaveLength(0);
    const allTexts = allEntries
      .filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(allTexts.some((t) => t.includes('正在处理中：') || t.includes('正在准备下一步'))).toBe(false);

    // Main LLM saw the quoted message context on t3
    expect(seenQuoteQueryBodies.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(seenQuoteQueryBodies[0]!.messages)).toContain('看一下缓存问题');

    // Main LLM saw live background worker context & control tools on t2
    expect(seenCacheQueryBodies.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(seenCacheQueryBodies[0]!.messages)).toContain('Active background work is currently running');
    const cacheToolNames = seenCacheQueryBodies[0]!.tools?.map((t) => t.function?.name) ?? [];
    expect(cacheToolNames).toContain('MessageWorker');
    expect(cacheToolNames).toContain('CancelWorker');
  });

  it('preempts an idle post-tool LLM sample on yield and hands off immediately', async () => {
    let step2StartedResolve!: () => void;
    let releaseStep2!: () => void;
    const step2Started = new Promise<void>((r) => {
      step2StartedResolve = r;
    });
    const step2Hold = new Promise<void>((r) => {
      releaseStep2 = r;
    });

    const mock = await startMockOpenAi((body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
      if (String(lastUser?.content ?? '').includes('URGENT_PING')) {
        writeSseText(res, 'URGENT_PONG');
        return;
      }
      if (s.includes('[A background task just completed]')) {
        writeSseText(res, 'BG_PREEMPT_DONE');
        return;
      }
      if (!s.includes('tc_pre_1')) {
        writeSseToolCalls(res, [{ id: 'tc_pre_1', name: 'box_read_file', arguments: { path: 'a.txt' } }]);
        return;
      }
      if (!s.includes('tc_pre_2')) {
        // First time (main step 2): stall so yield can preempt it
        if (!s.includes('Active background work')) {
          step2StartedResolve();
          void step2Hold.then(() => {
            if (!res.writableEnded) writeSseText(res, 'WORKER_DONE');
          });
          return;
        }
      }
      writeSseText(res, 'WORKER_DONE');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    const t0 = Date.now();
    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'pre-1', prompt: '读取分析 a.txt' });
    await step2Started;
    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'pre-2', prompt: 'URGENT_PING' });

    // Wait for URGENT_PONG without releasing stalled main step 2!
    let gotPong = false;
    for (let i = 0; i < 60; i++) {
      const entries = server.db.getTranscriptTail(bot.id, undefined, 20).entries;
      if (
        entries.some(
          (e) =>
            e.kind === 'send-message' &&
            String((e as { message?: { content?: string } }).message?.content ?? '').includes('URGENT_PONG'),
        )
      ) {
        gotPong = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    releaseStep2();
    expect(gotPong).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3_000);
    const handedOffWorkers = server.kernel.listSubagents(bot.id);
    expect(handedOffWorkers.length).toBeGreaterThanOrEqual(1);
    expect(handedOffWorkers[0]?.model).toBe('main-model');

    for (const w of server.kernel.listSubagents(bot.id).filter((s) => s.status === 'running')) {
      await server.kernel.awaitSubagent(w.id, 5_000, bot.id);
    }
    await server.kernel.drainAgent(bot.id);
  });

  it('promotes a slow box_exec to background early via promoteSignal on interjection without killing it', async () => {
    process.env.ROKBOT_AUTO_BG_PROMOTE_ON_INTERJECT_MS = '150';
    const mock = await startMockOpenAi((body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
      const lastText = String(lastUser?.content ?? '');
      if (lastText.includes('QUICK_CHECK')) {
        writeSseText(res, 'QUICK_REPLY_OK');
        return;
      }
      if (s.includes('SHELL_ALIVE_DONE') || lastText.includes('[Background command finished')) {
        writeSseText(res, 'BG_SHELL_REPORTED');
        return;
      }
      if (!s.includes('tc_slow_sh')) {
        writeSseToolCalls(res, [
          { id: 'tc_slow_sh', name: 'box_exec', arguments: { command: 'sleep 0.7 && echo SHELL_ALIVE_DONE' } },
        ]);
        return;
      }
      writeSseText(res, 'PROMOTED_ACK');
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'sh-1', prompt: '跑慢命令' });
    for (let i = 0; i < 40; i++) {
      if (server.kernel.turnSteer.getTurnSnapshot(bot.id)?.activeTool?.toolName === 'box_exec') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const interjectAt = Date.now();
    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'sh-2', prompt: 'QUICK_CHECK' });

    await server.kernel.drainAgent(bot.id);
    const quickLatencyMs = Date.now() - interjectAt;
    expect(quickLatencyMs).toBeLessThan(2_000);
    expect(server.kernel.backgroundJobs.listJobs(bot.id).length).toBeGreaterThanOrEqual(1);

    // Wait for promoted shell to finish and verify it was NOT killed
    await new Promise((r) => setTimeout(r, 900));
    await server.kernel.drainAgent(bot.id);
    const job = server.kernel.backgroundJobs.listJobs(bot.id)[0]!;
    expect(job.status).toBe('completed');
    const read = server.kernel.backgroundJobs.readJob(bot.id, job.jobId);
    expect(read.output).toContain('SHELL_ALIVE_DONE');

    const replies = server.db
      .getTranscriptTail(bot.id, undefined, 40)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies).toContain('QUICK_REPLY_OK');
  });

  it('skips duplicate parent wakeup when a handed-off worker delivers directly via SendToUser(end_turn: true)', async () => {
    process.env.ROKBOT_AUTO_BG_TURN_STEPS = '1';
    process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS = '0';

    let wakeupCalls = 0;
    const mock = await startMockOpenAi((body, _idx, res) => {
      const s = JSON.stringify(body.messages);
      if (s.includes('[A background task just completed]')) {
        wakeupCalls += 1;
        writeSseText(res, 'DUPLICATE_WAKE');
        return;
      }
      if (!s.includes('tc_d1')) {
        writeSseToolCalls(res, [{ id: 'tc_d1', name: 'box_read_file', arguments: { path: 'a.txt' } }]);
        return;
      }
      writeSseToolCalls(res, [
        {
          id: 'tc_send_final',
          name: 'SendToUser',
          arguments: { content: 'DIRECT_WORKER_DELIVERY', end_turn: true },
        },
      ]);
    });

    const { server, admin } = createTestServer();
    configureModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'direct-1', prompt: '读取后直接发给我' });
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
    expect(replies).toEqual(['DIRECT_WORKER_DELIVERY']);
  });
});
