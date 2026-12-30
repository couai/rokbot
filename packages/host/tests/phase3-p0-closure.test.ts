import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { compactMessagesInPlaceForOverflow } from '../src/kernel/compaction.js';
import { SummarizationOrchestrator, TurnSteerController } from '../src/kernel/engine/index.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockChatReply {
  status?: number;
  errorBody?: Record<string, unknown>;
  text?: string;
  reasoning?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  delayMs?: number;
  holdOpenMs?: number;
}

function startMockLlm(
  handler: (
    body: { messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }> },
    callIndex: number,
  ) => MockChatReply | Promise<MockChatReply>,
) {
  let count = 0;
  return new Promise<{ url: string; calls: Array<{ messages: Array<{ role: string; content: unknown }> }>; close: () => Promise<void> }>((resolve) => {
    const calls: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
        };
        calls.push(body);
        const idx = ++count;
        const reply = await handler(body, idx);

        if (reply.delayMs && reply.delayMs > 0) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, reply.delayMs);
            req.on('close', () => {
              clearTimeout(t);
              r();
            });
          });
          if (req.destroyed || res.writableEnded) return;
        }

        if (reply.status && reply.status >= 400) {
          res.writeHead(reply.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(reply.errorBody ?? { error: { message: 'error' } }));
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        if (reply.reasoning) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: reply.reasoning }, finish_reason: null }] })}\n\n`);
        }
        if (reply.holdOpenMs && reply.holdOpenMs > 0) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, reply.holdOpenMs);
            req.on('close', () => {
              clearTimeout(t);
              r();
            });
          });
          if (req.destroyed || res.writableEnded) return;
        }
        if (reply.text) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] })}\n\n`);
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
        res.write('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":10}}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        calls,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

async function bootServer(baseUrl: string): Promise<{ server: HostServer; client: HostHttpClient; userId: string }> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-p3-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Phase3Test' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-key-1234' }],
      profiles: [{ id: 'prof-mock', name: 'MockM', providerId: 'p-mock', model: 'mock-model', contextWindowTokens: 128_000, summaryThresholdTokens: 96_000 }],
      defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  await server.start(false);
  return { server, client: new HostHttpClient({ baseUrl: server.url, token }), userId: admin.id };
}

describe('Phase 3 P0 closures vs Cursor original Host', () => {
  it('P0-1: compactMessagesInPlaceForOverflow preserves tool_use/tool_result adjacency and inline retry recovers mid-turn', async () => {
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'old task 1' },
      { role: 'assistant', content: 'old answer 1' },
      { role: 'user', content: 'old task 2' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'ping', arguments: {} }] },
      { role: 'tool', toolCallId: 'tc1', name: 'ping', content: 'pong' },
      { role: 'user', content: 'latest' },
    ];
    const compacted = await compactMessagesInPlaceForOverflow({
      agentId: 'ag-1',
      messages: msgs,
      attempt: 1,
      summarizer: new SummarizationOrchestrator(),
      useLlm: false,
    });
    expect(compacted).not.toBeNull();
    // Retained tail must not start with an orphaned role:'tool' message.
    expect(compacted!.messages[0]!.role).toBe('system');
    expect(compacted!.messages[1]!.role).toBe('user');
    expect(compacted!.messages[1]!.content).toContain('[Conversation summary');
    expect(compacted!.messages[2]!.role).not.toBe('tool');

    // End-to-end mid-turn overflow recovery inside AgentKernel.
    let overflowedOnce = false;
    const mock = await startMockLlm((body) => {
      const hasSummary = body.messages.some((m) => String(m.content).includes('[Conversation summary'));
      if (!overflowedOnce && body.messages.length >= 4 && !hasSummary) {
        overflowedOnce = true;
        return {
          status: 400,
          errorBody: { error: { message: 'prompt is too long: 140000 tokens > 128000 maximum', code: 'context_length_exceeded' } },
        };
      }
      return { text: 'Recovered after inline compaction' };
    });
    mockServers.push(mock);

    const { server, client } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'OverflowBot', description: 'test' });
    for (let i = 0; i < 4; i++) {
      server.db.appendTranscriptEntry(agent.id, {
        kind: 'message',
        id: `hist-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `history turn ${i}`,
        timestampMs: Date.now() + i,
      });
    }
    await client.sendPrompt({ agentId: agent.id, clientNonce: 'ovf-1', prompt: 'Finish the job' });
    await server.kernel.drainAgent(agent.id);

    const entries = (await client.getAgentTranscriptTail({ id: agent.id })).entries;
    expect(entries.some((e) => e.kind === 'context-compaction' && (e as { isSummary?: boolean }).isSummary === true)).toBe(true);
    expect(
      entries.some(
        (e) =>
          e.kind === 'send-message' &&
          String((e as { message?: { content?: string } }).message?.content ?? '').includes('Recovered after inline compaction'),
      ),
    ).toBe(true);
    const lastEnded = [...entries].reverse().find((e) => e.kind === 'turn-ended') as { status?: string };
    expect(lastEnded.status).toBe('completed');
  });

  it('P0-2: background subagent tracks in PendingWorkLedger, disarms on settle, auto-wakes parent Bot, and watchdog detects stalls', async () => {
    const mock = await startMockLlm((body) => {
      const joined = body.messages.map((m) => String(m.content)).join('\n');
      if (joined.includes('[A background task just completed]')) {
        return { text: 'Parent received background result and finished!' };
      }
      return { text: 'BG_RESULT_42' };
    });
    mockServers.push(mock);

    const { server, client, userId } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'WakeParentBot', description: 'orch' });

    const bg = server.kernel.spawnBackgroundSubagent({
      parentAgentId: agent.id,
      conversationAgentId: agent.id,
      userId,
      prompt: 'Run slow analysis',
      subagentType: 'generalPurpose',
      maxSteps: 2,
    });
    expect(server.kernel.pendingWorkLedger.listLiveWork(agent.id).some((w) => w.workId === bg.subagentId)).toBe(true);

    const outcome = await server.kernel.awaitSubagent(bg.subagentId, 5_000);
    expect(outcome?.status).toBe('done');
    expect(server.kernel.pendingWorkLedger.listLiveWork(agent.id).some((w) => w.workId === bg.subagentId)).toBe(false);

    // Wait briefly for the auto-wake hidden turn to enqueue & drain.
    let woke = false;
    for (let i = 0; i < 40; i++) {
      await server.kernel.drainAgent(agent.id);
      const entries = (await client.getAgentTranscriptTail({ id: agent.id })).entries;
      if (
        entries.some(
          (e) =>
            e.kind === 'send-message' &&
            String((e as { message?: { content?: string } }).message?.content ?? '').includes(
              'Parent received background result and finished!',
            ),
        )
      ) {
        woke = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(woke).toBe(true);

    // Verify watchdog stall detection emits activity-inbox item.
    server.kernel.pendingWorkLedger.armSubagent(agent.id, 'sub-stalled-1', { title: 'stuck job' }, Date.now() - 20 * 60_000);
    const noticed = server.kernel.backgroundWatchdog.tick(Date.now());
    expect(noticed).toBe(1);
    const inbox = server.db.listActivityInbox(userId);
    expect(inbox.some((i) => i.kind === 'subagent-stalled')).toBe(true);
    await server.kernel.drainAgent(agent.id);
  });

  it('P0-3: ToolExecutionJournal records deferred on approval pause and replays cached result on duplicate resolveApproval', async () => {
    const mock = await startMockLlm((body) => {
      if (body.messages.some((m) => m.role === 'tool')) {
        return { text: 'Approved work done.' };
      }
      return {
        toolCalls: [{ id: 'tc-journal-1', name: 'box_exec', arguments: { command: 'echo once' } }],
      };
    });
    mockServers.push(mock);

    const { server, client } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'JournalBot', description: 'test' });

    const origCheck = server.kernel.tools.checkAutoReview.bind(server.kernel.tools);
    const origExec = server.kernel.tools.execute.bind(server.kernel.tools);
    let execCount = 0;
    server.kernel.tools.checkAutoReview = () => ({
      required: true,
      blocked: false,
      approvalType: 'auto-review-approval',
      actionSignature: 'sig-echo-once',
      reason: 'Confirm command',
    });
    server.kernel.tools.execute = async (agId, uid, toolName, args, ctx) => {
      if (toolName === 'box_exec') {
        execCount++;
        return { output: { stdout: 'ran-once', execCount }, isError: false };
      }
      return origExec(agId, uid, toolName, args, ctx);
    };

    try {
      await client.sendPrompt({ agentId: agent.id, clientNonce: 'j-1', prompt: 'run echo once' });
      await server.kernel.drainAgent(agent.id);

      const entries = (await client.getAgentTranscriptTail({ id: agent.id })).entries;
      const aprCard = entries.find(
        (e) =>
          e.kind === 'send-message' &&
          (e as { message?: { type?: string } }).message?.type === 'auto-review-approval',
      );
      expect(aprCard?.id).toBeTruthy();

      server.kernel.tools.checkAutoReview = origCheck;

      // Resolve once -> executes tool exactly once.
      await server.kernel.resolveApproval({ agentId: agent.id, entryId: aprCard!.id!, decision: 'allow-once' });
      await server.kernel.drainAgent(agent.id);
      expect(execCount).toBe(1);

      // Resolve a second time for the same approval card -> ToolExecutionJournal replays cached result!
      await server.kernel.resolveApproval({ agentId: agent.id, entryId: aprCard!.id!, decision: 'allow-once' });
      await server.kernel.drainAgent(agent.id);
      expect(execCount).toBe(1);
    } finally {
      server.kernel.tools.checkAutoReview = origCheck;
      server.kernel.tools.execute = origExec;
    }
  });

  it('P0-4: mid-turn user steer preempts idle reasoning sample and injects follow-up into the same turn', async () => {
    // Unit check on TurnSteerController handle ownership & leftover draining.
    const ctrl = new TurnSteerController();
    const h1 = ctrl.registerTurn('a1');
    let preempted = false;
    ctrl.setIdleSamplePreempter('a1', h1, () => {
      preempted = true;
      return true;
    });
    expect(ctrl.trySteer('a1', { text: 'pivot now' })).toEqual({ steered: true, preemptedIdleSample: true });
    expect(preempted).toBe(true);
    expect(ctrl.drain('a1', h1).map((s) => s.text)).toEqual(['pivot now']);
    const h2 = ctrl.registerTurn('a1');
    expect(ctrl.unregisterTurn('a1', h1)).toEqual([]);
    expect(ctrl.isActive('a1')).toBe(true);
    ctrl.unregisterTurn('a1', h2);

    // End-to-end idle sample preemption inside AgentKernel.
    let step1Started!: () => void;
    const step1Ready = new Promise<void>((r) => {
      step1Started = r;
    });
    const mock = await startMockLlm(async (body, idx) => {
      if (idx === 1) {
        step1Started();
        return { reasoning: 'thinking...', holdOpenMs: 500, text: 'STALE_REPLY' };
      }
      const joined = body.messages.map((m) => String(m.content)).join('\n');
      return { text: joined.includes('actually answer blue') ? 'STEERED_BLUE' : 'MISS' };
    });
    mockServers.push(mock);

    const { server, client } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'SteerBot', description: 'test' });

    const sendPromise = client.sendPrompt({ agentId: agent.id, clientNonce: 'steer-1', prompt: 'what color?' });
    await step1Ready;
    await new Promise((r) => setTimeout(r, 40));

    // Programmatic steer preempts the idle reasoning sample and injects follow-up into the same turn.
    const steerRes = server.kernel.steerActiveTurn(agent.id, 'actually answer blue');
    expect(steerRes.steered).toBe(true);
    await sendPromise;
    await server.kernel.drainAgent(agent.id);

    const entries = (await client.getAgentTranscriptTail({ id: agent.id })).entries;
    const assistantReplies = entries
      .filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(assistantReplies.some((t) => t.includes('STEERED_BLUE'))).toBe(true);
    expect(assistantReplies.some((t) => t.includes('STALE_REPLY'))).toBe(false);
  });
});
