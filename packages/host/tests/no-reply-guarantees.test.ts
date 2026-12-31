import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { createReplyBuffer } from '../src/kernel/turn-reply-buffer.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { buildBasePromptForRole } from '../src/kernel/prompt-assembler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS;
  delete process.env.ROKBOT_AUTO_BG_TURN_MS;
  delete process.env.ROKBOT_AUTO_BG_TURN_STEPS;
  delete process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS;
  delete process.env.ROKBOT_WORKER_WAKEUP_COALESCE_MS;
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockReplySpec {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

function startMockOpenAi(
  handler: (
    body: { messages: Array<{ role: string; content: unknown }>; tools?: unknown[] },
    callIndex: number,
  ) => MockReplySpec | Promise<MockReplySpec>,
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
          tools?: unknown[];
        };
        calls.push(body);
        const idx = ++count;
        const reply = await handler(body, idx);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        if (reply.text) {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', content: reply.text }, finish_reason: null }],
            })}\n\n`,
          );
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
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: reply.toolCalls && reply.toolCalls.length > 0 ? 'tool_calls' : 'stop',
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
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

async function bootServer(
  mockBaseUrl: string,
  opts?: { streamingReplies?: boolean; workspaceRoot?: string },
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-no-reply-'));
  tmpDirs.push(dir);
  const workspaceRoot = opts?.workspaceRoot ?? path.join(dir, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    boxMode: 'host',
    hostBoxWorkspaceDir: workspaceRoot,
    forceDemoLlm: false,
  });
  servers.push(server);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    password: 'password123',
    displayName: 'Admin',
  });
  const { token } = server.auth.login({
    username: 'admin',
    password: 'password123',
    deviceName: 'TestRunner',
  });
  server.db.setHostSettings(admin.id, 'admin', {
    streamingReplies: opts?.streamingReplies ?? false,
    localToolPermission: 'always',
  });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [
        {
          id: 'prov-mock',
          name: 'Mock',
          apiFormat: 'openai',
          baseUrl: mockBaseUrl,
          apiKey: 'sk-mock-key-1234',
        },
      ],
      profiles: [
        {
          id: 'prof-mock',
          name: 'MockModel',
          providerId: 'prov-mock',
          model: 'mock-gpt',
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
  return { server, client: new HostHttpClient({ baseUrl: server.url, token }), workspaceRoot, userId: admin.id };
}

async function createCleanAgent(client: HostHttpClient, server: HostServer, name: string) {
  const created = await client.createAgent({ name });
  await server.kernel.drainAgent(created.agent.id);
  return created.agent;
}

describe('No-reply guarantees, catch-up replyTo, and non-disappearing message regression', () => {
  it('1. Guarantee #1: emits deterministic kickoff-* before slow tool finishes when model calls tool silently, and skips exact JSON turns', async () => {
    process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS = '30';
    const mock = await startMockOpenAi(async (body) => {
      const nonSys = JSON.stringify(body.messages.slice(1));
      if (nonSys.includes('帮我查一下目录状态') && !nonSys.includes('ok-done')) {
        return {
          toolCalls: [
            {
              id: 'tc-slow-1',
              name: 'box_exec',
              arguments: { command: 'sleep 0.2 && echo ok-done' },
            },
          ],
        };
      }
      if (nonSys.includes('ok-done') && !nonSys.includes('valid JSON')) {
        return { text: '检查完了，输出是 ok-done。' };
      }
      if (nonSys.includes('valid JSON') && !nonSys.includes('tc-json-1')) {
        return {
          toolCalls: [
            {
              id: 'tc-json-1',
              name: 'box_exec',
              arguments: { command: 'sleep 0.12 && echo 42' },
            },
          ],
        };
      }
      return { text: '{"answer":42}' };
    });

    const { server, client } = await bootServer(mock.url);
    const created = await createCleanAgent(client, server, 'KickoffGuardBot');
    const agentId = created.id;
    let callNum = 0;
    const origCalls = mock.calls.length;
    void callNum;

    await client.sendPrompt({ agentId, clientNonce: 'g1-normal', prompt: '帮我查一下目录状态' });
    await server.kernel.drainAgent(agentId);

    const afterNormal = server.db.getTranscriptTail(agentId, undefined, 50).entries;
    const sendMsgs = afterNormal.filter((e) => e.kind === 'send-message');
    expect(sendMsgs.some((e) => e.id?.startsWith('kickoff-') && (e as { syntheticFallback?: boolean }).syntheticFallback === true)).toBe(true);
    expect(sendMsgs.some((e) => e.id?.startsWith('reply-') && (e as { message?: { content?: string } }).message?.content === '检查完了，输出是 ok-done。')).toBe(true);

    const kickoffSeq = sendMsgs.find((e) => e.id?.startsWith('kickoff-'))!.seq!;
    const finalSeq = sendMsgs.find((e) => e.id?.startsWith('reply-'))!.seq!;
    expect(kickoffSeq).toBeLessThan(finalSeq);

    // Exact JSON turn must skip pre-tool kickoff
    await client.sendPrompt({ agentId, clientNonce: 'g1-json', prompt: 'Run command and output ONLY valid JSON matching {"answer": number}' });
    await server.kernel.drainAgent(agentId);

    const afterJson = server.db.getTranscriptTail(agentId, undefined, 50).entries;
    const jsonTurnKickoffs = afterJson.filter((e) => e.kind === 'send-message' && e.id?.startsWith('kickoff-') && (e.seq ?? 0) > finalSeq);
    expect(jsonTurnKickoffs).toHaveLength(0);
    expect(afterJson.some((e) => e.kind === 'send-message' && (e as { message?: { content?: string } }).message?.content === '{"answer":42}')).toBe(true);
  });

  it('2a. Guarantee #2: TurnLifecycle prioritizes queued user turns ahead of queued background wakeups', async () => {
    const lifecycle = new TurnLifecycle();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const p1 = lifecycle.enqueue('a1', async () => {
      order.push('active');
      await firstGate;
    }, () => {}, 'active', { priority: 'background' });

    const pBg1 = lifecycle.enqueue('a1', async () => {
      order.push('bg1');
    }, () => {}, 'bg1', { priority: 'background' });

    const pBg2 = lifecycle.enqueue('a1', async () => {
      order.push('bg2');
    }, () => {}, 'bg2', { priority: 'background' });

    const pUser = lifecycle.enqueue('a1', async () => {
      order.push('user');
    }, () => {}, 'user', { priority: 'user' });

    releaseFirst();
    await Promise.all([p1, pBg1, pBg2, pUser]);
    expect(order).toEqual(['active', 'user', 'bg1', 'bg2']);
  });

  it('2b. Guarantee #2: preempts an active pre-tool hidden wakeup when a user sends a new message, replies to user first, then runs wakeup', async () => {
    let releaseHiddenModel!: () => void;
    const hiddenStarted = new Promise<void>((r) => {
      releaseHiddenModel = r;
    });
    let hiddenCallCount = 0;

    const mock = await startMockOpenAi(async (body, _idx) => {
      const lastMsg = body.messages[body.messages.length - 1];
      const lastText = typeof lastMsg?.content === 'string' ? lastMsg.content : '';
      if (lastText.includes('hidden-bg-check')) {
        hiddenCallCount += 1;
        if (hiddenCallCount === 1) {
          releaseHiddenModel();
          await new Promise((r) => setTimeout(r, 1500));
          return { text: 'late hidden output' };
        }
        return { text: 'NO_REPLY' };
      }
      return { text: '我在这里，先回你的消息！' };
    });

    const { server, client } = await bootServer(mock.url);
    const created = await client.createAgent({ name: 'PreemptHiddenBot' });
    const agentId = created.agent.id;
    const ownerId = server.db.getAgentRecord(agentId)!.ownerUserId;

    void server.kernel.runHiddenTurn(agentId, ownerId, 'hidden-bg-check', {
      role: 'parent',
      contextNotice: true,
    });
    await hiddenStarted;

    const t0 = Date.now();
    await client.sendPrompt({ agentId, clientNonce: 'u-preempt-1', prompt: '现在进展怎么样？' });
    await server.kernel.drainAgent(agentId);
    const elapsedMs = Date.now() - t0;

    expect(elapsedMs).toBeLessThan(1200);
    const msgs = server.db
      .getTranscriptTail(agentId, undefined, 50)
      .entries.filter((e) => e.kind === 'send-message');
    expect(msgs.some((m) => (m as { message?: { content?: string } }).message?.content === '我在这里，先回你的消息！')).toBe(true);
  });

  it('3 & 4. Guarantee #3 + Catch-up replyTo: handed-off turn forbids NO_REPLY on worker wakeup, guarantees visible reply, and auto-attaches replyTo to the missed user entry', async () => {
    process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS = '15';
    process.env.ROKBOT_AUTO_BG_TURN_MS = '10';
    process.env.ROKBOT_AUTO_BG_TURN_STEPS = '1';
    process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS = '0';
    process.env.ROKBOT_WORKER_WAKEUP_COALESCE_MS = '20';

    let allowWorkerFinish!: () => void;
    const workerGate = new Promise<void>((r) => {
      allowWorkerFinish = r;
    });

    const mock = await startMockOpenAi(async (body) => {
      const nonSys = JSON.stringify(body.messages.slice(1));
      // Wakeup after worker completes: reject NO_REPLY on SendToUser first, then emit catch-up reply
      if (nonSys.includes('[A background task just completed]')) {
        if (nonSys.includes('deliver a clear first-person reply instead of NO_REPLY')) {
          return { text: '补回前面那条：已确认结果是 42。' };
        }
        return {
          toolCalls: [{ id: 't-bad-silent', name: 'SendToUser', arguments: { content: 'NO_REPLY', end_turn: true } }],
        };
      }
      // Second user prompt (M2) answered cleanly while worker runs
      if (nonSys.includes('顺便问下天气')) {
        return { text: '第二条问题已收到：今天晴。' };
      }
      // Step 2 inside handed-off worker (after worker-step-1 ran)
      if (nonSys.includes('worker-step-1')) {
        await workerGate;
        return { text: '第一个问题的后台检查已完成，结论是 42。' };
      }
      // Step 1 on M1: silently execute slow tool -> will hand off to background worker
      if (nonSys.includes('查一下部署为什么慢')) {
        return {
          toolCalls: [{ id: 't-handoff-1', name: 'box_exec', arguments: { command: 'echo worker-step-1' } }],
        };
      }
      return { text: '已处理。' };
    });

    const { server, client } = await bootServer(mock.url);
    const created = await createCleanAgent(client, server, 'HandoffCatchUpBot');
    const agentId = created.id;

    // 1) User sends M1 (gets handed off to background worker)
    await client.sendPrompt({ agentId, clientNonce: 'm1-handoff', prompt: '查一下部署为什么慢' });
    await server.kernel.drainAgent(agentId);

    const handedOffWorkers = server.kernel.listSubagents(agentId);
    expect(handedOffWorkers).toHaveLength(1);

    const afterHandoffEntries = server.db.getTranscriptTail(agentId, undefined, 50).entries;
    const m1UserEntry = afterHandoffEntries.find((e) => e.kind === 'message' && (e as { content?: string }).content === '查一下部署为什么慢');
    expect(m1UserEntry?.id).toBeTruthy();

    // 2) User sends M2 in between while M1's worker is still running
    await client.sendPrompt({ agentId, clientNonce: 'm2-between', prompt: '顺便问下天气' });
    await server.kernel.drainAgent(agentId);

    // 3) Let M1's handed-off worker finish and wake parent
    allowWorkerFinish();
    await server.kernel.awaitSubagent(handedOffWorkers[0]!.id, 5_000, agentId);
    await new Promise((r) => setTimeout(r, 150));
    await server.kernel.drainAgent(agentId);

    const finalEntries = server.db.getTranscriptTail(agentId, undefined, 50).entries;
    const summary = finalEntries.map((e) => `${e.kind}:${e.id}:${(e as { message?: { content?: string } }).message?.content ?? (e as { content?: string }).content ?? ''}`);
    const catchUpReply = finalEntries.find(
      (e) =>
        e.kind === 'send-message' &&
        !e.id?.startsWith('kickoff-') &&
        String((e as { message?: { content?: string } }).message?.content ?? '').includes('42'),
    );
    expect(catchUpReply, `entries=${JSON.stringify(summary)} calls=${mock.calls.length}`).toBeTruthy();
    // Auto-attached replyTo pointing back to M1 because M2 & its reply intervened!
    expect((catchUpReply as { replyTo?: string }).replyTo).toBe(m1UserEntry!.id);
  });

  it('3b. Guarantee #3: empty-response retry exhaustion on 1:1 user turn never ends with zero visible replies', async () => {
    const mock = await startMockOpenAi(async () => ({ text: '' }));
    const { server, client } = await bootServer(mock.url);
    const created = await client.createAgent({ name: 'NeverEmptyExitBot' });
    const agentId = created.agent.id;

    await client.sendPrompt({ agentId, clientNonce: 'empty-exit-1', prompt: '为什么上次没有回复？' });
    await server.kernel.drainAgent(agentId);

    const msgs = server.db
      .getTranscriptTail(agentId, undefined, 50)
      .entries.filter((e) => e.kind === 'send-message');
    expect(msgs.length).toBeGreaterThanOrEqual(1);
    expect(String((msgs[msgs.length - 1] as { message?: { content?: string } }).message?.content ?? '').trim().length).toBeGreaterThan(0);
  });

  it('4b. EN & ZH parent prompts include concise catch-up quote / replyTo rule within static byte budget', async () => {
    const mock = await startMockOpenAi(async () => ({ text: 'ok' }));
    const { server, client } = await bootServer(mock.url);
    const created = await client.createAgent({ name: 'PromptRuleCheck' });
    const conv = server.db.getAgentRecord(created.agent.id)!;
    const enPrompt = buildBasePromptForRole('parent', undefined, { locale: 'en' });
    const zhPrompt = buildBasePromptForRole('parent', undefined, { locale: 'zh' });

    expect(enPrompt).toContain('SendToUser(replyTo)');
    expect(zhPrompt).toContain('SendToUser(replyTo)');
    expect(zhPrompt).toContain('隔了几条才补回');
    expect(Buffer.byteLength(buildBasePromptForRole('parent', undefined, { locale: 'en' }), 'utf8')).toBeLessThanOrEqual(9_500);
    expect(server.kernel.prompts.assemble({
      role: 'parent',
      locale: 'en',
      speaker: conv,
      conversation: conv,
      userId: conv.ownerUserId,
      boxMode: 'host',
      boxWorkspaceRoot: '/tmp',
      boxGuiAvailable: false,
      cuaAvailable: false,
    }).prompt.length).toBeGreaterThan(0);
  });

  it('5a. Disappearing message fix (cross-turn): delivered send-message stays visible after subsequent SendToUser(NO_REPLY) turn & empty turn', async () => {
    const mock = await startMockOpenAi(async (body) => {
      const nonSys = JSON.stringify(body.messages.slice(1));
      if (nonSys.includes('汇报修复进展')) {
        return { text: '两个修复线程仍在运行，有进展后再汇报。' };
      }
      if (nonSys.includes('background check')) {
        return { toolCalls: [{ id: 'stu-no-reply', name: 'SendToUser', arguments: { content: 'NO_REPLY', end_turn: true } }] };
      }
      return { text: 'NO_REPLY' };
    });

    const { server, client } = await bootServer(mock.url);
    const created = await createCleanAgent(client, server, 'NonDisappearingBot');
    const agentId = created.id;
    const ownerId = server.db.getAgentRecord(agentId)!.ownerUserId;

    const removedEvents: string[][] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, scope) => {
      if (channel === 'transcript') {
        const p = payload as { type?: string; agentId?: string; entryIds?: string[] };
        if (p.agentId === agentId && p.type === 'removed' && Array.isArray(p.entryIds)) {
          removedEvents.push(p.entryIds);
        }
      }
      return origPublish(channel, payload, scope);
    });

    await client.sendPrompt({ agentId, clientNonce: 'msg-1', prompt: '汇报修复进展' });
    await server.kernel.drainAgent(agentId);

    await server.kernel.runHiddenTurn(agentId, ownerId, 'background check', { role: 'parent', contextNotice: true });
    await server.kernel.drainAgent(agentId);

    await server.kernel.runHiddenTurn(agentId, ownerId, 'routine tick', { role: 'automation', contextNotice: true });
    await server.kernel.drainAgent(agentId);

    expect(removedEvents).toHaveLength(0);
    const windowRes = server.db.getTranscriptWindowForDisplay(agentId, undefined, 80);
    const delivered = windowRes.entries.find(
      (e) =>
        e.kind === 'send-message' &&
        (e as { message?: { content?: string } }).message?.content === '两个修复线程仍在运行，有进展后再汇报。',
    );
    expect(delivered).toBeTruthy();
  });

  it('5b. Disappearing message fix (same-turn): createReplyBuffer never deletes an already-finalized send-message via remove()', async () => {
    const mock = await startMockOpenAi(async () => ({ text: 'ok' }));
    const { server, client } = await bootServer(mock.url);
    const created = await client.createAgent({ name: 'ProtectedFinalizeBot' });
    const agentId = created.agent.id;
    const conversation = server.db.getAgentRecord(agentId)!;

    const publishedRemoved: string[][] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, scope) => {
      if (channel === 'transcript') {
        const p = payload as { type?: string; agentId?: string; entryIds?: string[] };
        if (p.agentId === agentId && p.type === 'removed' && Array.isArray(p.entryIds)) {
          publishedRemoved.push(p.entryIds);
        }
      }
      return origPublish(channel, payload, scope);
    });

    const delivery = new TurnDelivery(server.kernel.turns, agentId, false);
    const ac = new AbortController();
    const buf = createReplyBuffer(
      { db: server.db, bus: server.bus },
      {
        conversation,
        speaker: conversation,
        userId: conversation.ownerUserId,
        requestId: 'req-protect-1',
        author: undefined,
        streamingRepliesEnabled: false,
        isSilenceAllowedTurn: false,
        delivery,
        verifyingReply: false,
      },
      ac.signal,
      () => {},
    );

    buf.append('这条消息已真实送达给用户。');
    buf.finalize();
    const finalizedId = buf.draft.entryId!;
    expect(finalizedId).toBeTruthy();

    // Simulate later cleanup/suppression/interruption trying to remove the finalized draft
    buf.remove();

    expect(publishedRemoved).toHaveLength(0);
    expect(server.db.getTranscriptEntry(agentId, finalizedId)).toBeTruthy();
    expect(
      server.db.getTranscriptWindowForDisplay(agentId, undefined, 80).entries.some((e) => e.id === finalizedId),
    ).toBe(true);
  });
});
