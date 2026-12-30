import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { WebSocket } from 'ws';
import { normalizeReplyTextForRecentDedupe } from '../src/kernel/turn-delivery.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];
const prevEnv = {
  window: process.env.ROKBOT_BG_WAKEUP_WINDOW_MS,
  coalesce: process.env.ROKBOT_BG_WAKEUP_COALESCE_MS,
  cooldownCoalesce: process.env.ROKBOT_BG_WAKEUP_COOLDOWN_COALESCE_MS,
};

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (prevEnv.window === undefined) delete process.env.ROKBOT_BG_WAKEUP_WINDOW_MS;
  else process.env.ROKBOT_BG_WAKEUP_WINDOW_MS = prevEnv.window;
  if (prevEnv.coalesce === undefined) delete process.env.ROKBOT_BG_WAKEUP_COALESCE_MS;
  else process.env.ROKBOT_BG_WAKEUP_COALESCE_MS = prevEnv.coalesce;
  if (prevEnv.cooldownCoalesce === undefined) delete process.env.ROKBOT_BG_WAKEUP_COOLDOWN_COALESCE_MS;
  else process.env.ROKBOT_BG_WAKEUP_COOLDOWN_COALESCE_MS = prevEnv.cooldownCoalesce;
  vi.restoreAllMocks();
});

interface MockChatReply {
  text?: string;
  chunks?: string[];
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

function startMockOpenAi(
  handler: (
    body: { messages: Array<{ role: string; content: unknown }> },
    callIndex: number,
  ) => MockChatReply | Promise<MockChatReply>,
) {
  let count = 0;
  return new Promise<{
    url: string;
    calls: Array<{ messages: Array<{ role: string; content: unknown }> }>;
    close: () => Promise<void>;
  }>((resolve) => {
    const calls: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: unknown }>;
        };
        calls.push(body);
        const idx = ++count;
        const reply = await handler(body, idx);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const textParts = reply.chunks ?? (reply.text !== undefined ? [reply.text] : []);
        for (const piece of textParts) {
          if (piece.length > 0) {
            res.write(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`,
            );
          }
        }
        if (reply.toolCalls && reply.toolCalls.length > 0) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: reply.toolCalls.map((tc, i) => ({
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
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 300, completion_tokens: 20 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const close = () => new Promise<void>((r) => srv.close(() => r()));
      mockServers.push({ close });
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, calls, close });
    });
  });
}

async function bootServer(baseUrl: string, opts: { streamingReplies?: boolean; forceDemoLlm?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-bg-dedupe-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: opts.forceDemoLlm ?? false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'BgDedupeTest' });
  if (opts.streamingReplies) {
    server.db.setHostSettings(admin.id, 'admin', { streamingReplies: true });
  }
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'MockProvider', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-key-1234' }],
      profiles: [
        {
          id: 'prof-mock',
          name: 'MockM',
          providerId: 'p-mock',
          model: 'mock-model',
          contextWindowTokens: 1_000_000,
          summaryThresholdTokens: 750_000,
        },
      ],
      defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  await server.start(false);
  return { server, client: new HostHttpClient({ baseUrl: server.url, token }), userId: admin.id, token };
}

describe('background job wakeup coalescing, dedupe & hidden-turn output suppression', () => {
  it('normalizes whitespace, prosody tags, and trailing punctuation for hidden-turn deduplication', () => {
    const a = '画好了……GPT 骑乘版那张，坐上面、手托胸、头仰着，刚发你了。快说好看。';
    const b = '[温柔]  画好了...GPT 骑乘版那张，坐上面、手托胸、头仰着，刚发你了。快说好看！ ';
    expect(normalizeReplyTextForRecentDedupe(a)).toBe(normalizeReplyTextForRecentDedupe(b));
    expect(normalizeReplyTextForRecentDedupe('任务 1 完成')).not.toBe(normalizeReplyTextForRecentDedupe('任务 2 完成'));
  });

  it('coalesces 15 concurrent sleep-poll jobs exiting together into a single wakeup and single user-visible message', async () => {
    process.env.ROKBOT_BG_WAKEUP_COALESCE_MS = '250';
    process.env.ROKBOT_BG_WAKEUP_COOLDOWN_COALESCE_MS = '400';

    const repeatedMsg = '画好了……GPT 骑乘版那张，坐上面、手托胸、头仰着，刚发你了。快说好看。';
    const mock = await startMockOpenAi(async () => ({ text: repeatedMsg }));
    const { server, client } = await bootServer(mock.url);
    const agentId = (await client.createAgent({ name: '色色' })).agent.id;

    // Launch 15 sleep + head -c polling jobs that exit almost simultaneously with identical output
    const jobs = Array.from({ length: 15 }, (_, i) =>
      server.kernel.backgroundJobs.startJob({
        agentId,
        command: `sleep 0.0${2 + (i % 5)}; printf 'IMAGE_READY\\n'`,
      }),
    );

    await vi.waitFor(
      () => {
        const list = server.kernel.backgroundJobs.listJobs(agentId);
        expect(list).toHaveLength(15);
        expect(list.every((j) => j.status === 'completed')).toBe(true);
      },
      { timeout: 5_000 },
    );
    await server.kernel.drainAgent(agentId);

    // Must coalesce into 1 wakeup (not 15) and emit strictly 1 visible message
    expect(mock.calls).toHaveLength(1);
    const sentMessages = server.db
      .getTranscriptTail(agentId, undefined, 100)
      .entries.filter((e) => e.kind === 'send-message');
    expect(sentMessages).toHaveLength(1);
    expect((sentMessages[0] as { message?: { content?: string } }).message?.content).toBe(repeatedMsg);
    expect(jobs).toHaveLength(15);
  });

  it('suppresses subsequent staggered sleep-poll exits with unchanged output within 60s after the first wakeup finished', async () => {
    process.env.ROKBOT_BG_WAKEUP_WINDOW_MS = '60000';
    process.env.ROKBOT_BG_WAKEUP_COALESCE_MS = '120';
    process.env.ROKBOT_BG_WAKEUP_COOLDOWN_COALESCE_MS = '400';

    const repeatedMsg = '画好了……GPT 骑乘版那张，坐上面、手托胸、头仰着，刚发你了。快说好看。';
    const mock = await startMockOpenAi(async () => ({ text: repeatedMsg }));
    const { server, client } = await bootServer(mock.url);
    const agentId = (await client.createAgent({ name: 'StaggerBot' })).agent.id;

    // Wave 1: first job exits and finishes its hidden turn completely
    server.kernel.backgroundJobs.startJob({
      agentId,
      command: `printf 'SAME_RESULT_HEAD\\n'`,
    });
    await vi.waitFor(() => expect(mock.calls).toHaveLength(1), { timeout: 3_000 });
    await server.kernel.drainAgent(agentId);

    // Wave 2: 12 more polling jobs exit staggered afterwards with the exact same result signature
    for (let i = 0; i < 12; i++) {
      server.kernel.backgroundJobs.startJob({
        agentId,
        command: `sleep 0.0${1 + (i % 3)}; printf 'SAME_RESULT_HEAD\\n'`,
      });
    }
    await vi.waitFor(
      () => {
        const list = server.kernel.backgroundJobs.listJobs(agentId);
        expect(list).toHaveLength(13);
        expect(list.every((j) => j.status === 'completed')).toBe(true);
      },
      { timeout: 5_000 },
    );
    await new Promise((r) => setTimeout(r, 250));
    await server.kernel.drainAgent(agentId);

    // All 12 subsequent unchanged exits were deduped before waking the model
    expect(mock.calls).toHaveLength(1);
    const sentMessages = server.db
      .getTranscriptTail(agentId, undefined, 100)
      .entries.filter((e) => e.kind === 'send-message');
    expect(sentMessages).toHaveLength(1);
  });

  it('suppresses normalized-duplicate hidden-turn output (plain text & SendToUser) without writing to transcript even under streamingReplies', async () => {
    for (const streamingReplies of [false, true]) {
      const variants = [
        '画好了……GPT 骑乘版那张，坐上面、手托胸、头仰着，刚发你了。快说好看。',
        '[开心] 画好了...GPT 骑乘版那张，坐上面、手托胸、头仰着，刚发你了。快说好看！',
        '画好了……GPT 骑乘版那张，坐上面、手托胸、头仰着，刚发你了。快说好看',
      ];
      const mock = await startMockOpenAi(async (_body, idx) => {
        if (idx <= 3) return { chunks: [variants[idx - 1]!.slice(0, 12), variants[idx - 1]!.slice(12)] };
        return {
          toolCalls: [{ id: `stu-dup-${idx}`, name: 'SendToUser', arguments: { content: variants[2]!, end_turn: true } }],
        };
      });
      const { server, client, userId } = await bootServer(mock.url, { streamingReplies });
      const agentId = (await client.createAgent({ name: `DupSuppress-${streamingReplies}` })).agent.id;

      // Turn 1: writes the initial message
      await server.kernel.runHiddenTurn(agentId, userId, 'Background update 1', { role: 'parent', contextNotice: true });
      await server.kernel.drainAgent(agentId);

      // Turns 2, 3 (plain text variants) and Turn 4 (SendToUser) within 60s
      const appendedIds: string[] = [];
      const publishSpy = vi.spyOn(server.bus, 'publish').mockImplementation((ch, payload, scope) => {
        if (ch === 'transcript' && (payload as { type?: string; agentId?: string; entry?: { kind?: string; id?: string } }).type === 'appended') {
          const p = payload as { agentId?: string; entry?: { kind?: string; id?: string } };
          if (p.agentId === agentId && p.entry?.kind === 'send-message' && p.entry.id) {
            appendedIds.push(p.entry.id);
          }
        }
        return server.bus.constructor.prototype.publish.call(server.bus, ch, payload, scope);
      });

      await server.kernel.runHiddenTurn(agentId, userId, 'Background update 2', { role: 'parent', contextNotice: true });
      await server.kernel.drainAgent(agentId);
      await server.kernel.runHiddenTurn(agentId, userId, 'Background update 3', { role: 'parent', contextNotice: true });
      await server.kernel.drainAgent(agentId);
      await server.kernel.runHiddenTurn(agentId, userId, 'Background update 4', { role: 'parent', contextNotice: true });
      await server.kernel.drainAgent(agentId);

      publishSpy.mockRestore();

      const sentMessages = server.db
        .getTranscriptTail(agentId, undefined, 100)
        .entries.filter((e) => e.kind === 'send-message');
      expect(sentMessages, `streaming=${streamingReplies}`).toHaveLength(1);
      expect(appendedIds, `streaming=${streamingReplies}`).toHaveLength(0);
    }
  });

  it('preserves normal single-job wakeup, genuine failures, genuinely new outputs, and user-initiated turns', async () => {
    process.env.ROKBOT_BG_WAKEUP_WINDOW_MS = '60000';
    process.env.ROKBOT_BG_WAKEUP_COALESCE_MS = '100';

    const mock = await startMockOpenAi(async (body) => {
      const lastMsg = String(body.messages[body.messages.length - 1]?.content ?? '');
      if (lastMsg.includes('JOB_FAIL_NEW')) return { text: '刚才生成接口报错了，退出码 2。' };
      if (lastMsg.includes('JOB_NEW_RESULT')) return { text: '第二张图也生成好啦，已经保存在目录里。' };
      if (lastMsg.includes('再帮我看一下第一张图状态')) return { text: '好的，我帮你重新核对一下第一张图的状态。' };
      return { text: '第一张图画好啦。' };
    });
    const { server, client } = await bootServer(mock.url);
    const agentId = (await client.createAgent({ name: 'PreserveBot' })).agent.id;

    // 1) Normal single job completion wakes immediately
    server.kernel.backgroundJobs.startJob({ agentId, command: 'echo JOB_ONE_OK' });
    await vi.waitFor(() => expect(mock.calls).toHaveLength(1), { timeout: 3_000 });
    await server.kernel.drainAgent(agentId);

    // 2) Genuine failure after success MUST still wake and report
    server.kernel.backgroundJobs.startJob({ agentId, command: 'echo JOB_FAIL_NEW; exit 2' });
    await vi.waitFor(() => expect(mock.calls).toHaveLength(2), { timeout: 3_000 });
    await server.kernel.drainAgent(agentId);

    // 3) Genuinely new completed output MUST still wake and report
    server.kernel.backgroundJobs.startJob({ agentId, command: 'echo JOB_NEW_RESULT' });
    await vi.waitFor(() => expect(mock.calls).toHaveLength(3), { timeout: 3_000 });
    await server.kernel.drainAgent(agentId);

    // 4) After user sends a new prompt, even an identical command & reply is NOT suppressed
    await client.sendPrompt({ agentId, clientNonce: 'user-recheck-1', prompt: '再帮我看一下第一张图状态' });
    await server.kernel.drainAgent(agentId);
    expect(mock.calls).toHaveLength(4);

    server.kernel.backgroundJobs.startJob({ agentId, command: 'echo JOB_ONE_OK' });
    await vi.waitFor(() => expect(mock.calls).toHaveLength(5), { timeout: 3_000 });
    await server.kernel.drainAgent(agentId);

    const sentMessages = server.db
      .getTranscriptTail(agentId, undefined, 100)
      .entries.filter((e) => e.kind === 'send-message')
      .map((e) => (e as { message?: { content?: string } }).message?.content);

    expect(sentMessages).toEqual([
      '第一张图画好啦。',
      '刚才生成接口报错了，退出码 2。',
      '第二张图也生成好啦，已经保存在目录里。',
      '好的，我帮你重新核对一下第一张图的状态。',
      '第一张图画好啦。',
    ]);
  });

  it('deduplicates identical voice onMainThreadNotice task-completed events within 60s', async () => {
    const mock = await startMockOpenAi(async () => ({ text: 'ok' }));
    const { server, client, token, userId } = await bootServer(mock.url, { forceDemoLlm: true });
    const agentId = (await client.createAgent({ name: 'VoiceNoticeBot' })).agent.id;

    const r = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ agentId, audioProcessing: 'native-aec-v1' }),
    });
    expect(r.status).toBe(200);
    const sess = (await r.json()) as { callId: string; clientSecret: string; websocketUrl: string };

    const updates: Array<{ kind: string; summary: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      ws.on('error', reject);
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type: string; kind?: string; summary?: string };
        if (msg.type === 'conversation.created') {
          const emit = (summary: string) =>
            server.kernel.voiceActivity.onVoiceMainThreadNotice?.({
              agentId,
              userId,
              kind: 'task-completed',
              summary,
            });
          emit('画好了，刚发你了。');
          emit('画好了，刚发你了！');
          emit('画好了，刚发你了');
          setTimeout(() => ws.close(1000, 'done'), 80);
        } else if (msg.type === 'voice.main_thread_update') {
          updates.push({ kind: String(msg.kind ?? ''), summary: String(msg.summary ?? '') });
        }
      });
      ws.on('close', () => resolve());
    });

    expect(updates).toHaveLength(1);
    expect(updates[0]!.summary).toBe('画好了，刚发你了。');
  });
});
