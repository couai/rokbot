import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient, HostSseEnvelopeSchema } from '@rokbot/protocol';
import { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { WorkerCompletion } from '../src/kernel/worker-completion.js';
import {
  parseSendToUserReason,
  parseWorkerStatusMarker,
  resolveWorkerOutcomeStatusHint,
  shouldDeferWorkerWakeup,
  shouldWakeParentForWorker,
} from '../src/kernel/worker-wakeup-policy.js';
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
  vi.restoreAllMocks();
});

interface MockChatReply {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  delayMs?: number;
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
        if (reply.delayMs && reply.delayMs > 0) {
          await new Promise((r) => setTimeout(r, reply.delayMs));
        }
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        if (reply.text) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] })}\n\n`,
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
        close: () => new Promise<void>((done) => srv.close(() => done())),
      });
    });
  });
}

async function bootServer(baseUrl: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-wakeup-policy-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'TestDevice' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'mock-prov', name: 'Mock', apiFormat: 'openai', baseUrl, apiKey: 'mock-key' }],
      profiles: [
        {
          id: 'mock-prof',
          name: 'Mock GPT',
          providerId: 'mock-prov',
          model: 'mock-model',
          contextWindowTokens: 1_000_000,
          summaryThresholdTokens: 750_000,
        },
      ],
      defaultRoute: { profileId: 'mock-prof', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  await server.start(false);
  return { server, client: new HostHttpClient({ baseUrl: server.url, token }), token, userId: admin.id };
}

async function collectSseEvents(url: string, token: string) {
  const ac = new AbortController();
  const events: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  const res = await fetch(`${url}/events?channels=activity-inbox,transcript`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ac.signal,
  });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let sep = buf.indexOf('\n\n');
        while (sep !== -1) {
          const chunk = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          for (const line of chunk.split('\n')) {
            if (line.startsWith('data: ')) {
              try {
                const parsed = JSON.parse(line.slice(6)) as { channel?: string; payload?: Record<string, unknown> };
                if (parsed.channel) {
                  events.push({ channel: parsed.channel, payload: parsed.payload ?? {} });
                }
              } catch {
                // ignore
              }
            }
          }
          sep = buf.indexOf('\n\n');
        }
      }
    } catch {
      // aborted on close
    }
  })();
  return {
    events,
    close: async () => {
      ac.abort();
      await pump.catch(() => {});
    },
  };
}

describe('Worker wakeup policy, idle deferral, self-reported status & SendToUser.reason (#711 #712 #715)', () => {
  it('validates SendToUser.reason whitelist, parses worker <<STATUS>> markers, and enforces priority rules', () => {
    expect(parseSendToUserReason('done')).toBe('done');
    expect(parseSendToUserReason(' NEED_DECISION ')).toBe('need_decision');
    expect(parseSendToUserReason('failed')).toBe('failed');
    expect(parseSendToUserReason('progress')).toBe('progress');
    expect(parseSendToUserReason('invalid_reason')).toBeUndefined();
    expect(parseSendToUserReason(42)).toBeUndefined();

    const parsed = parseWorkerStatusMarker('Updated 2 files.\n<<STATUS: done>>');
    expect(parsed.hint).toBe('done');
    expect(parsed.cleanedText).toBe('Updated 2 files.');

    // Error status always resolves to failed regardless of marker
    expect(
      resolveWorkerOutcomeStatusHint({
        outcomeStatus: 'error',
        resultText: '<<STATUS: done>>',
        explicitHint: 'done',
      }),
    ).toBe('failed');

    // Explicit need_decision phrasing upgrades done marker to need_decision
    expect(
      resolveWorkerOutcomeStatusHint({
        outcomeStatus: 'done',
        resultText: '发现两种迁移方案，需要您确认后再继续。\n<<STATUS: done>>',
        explicitHint: 'done',
      }),
    ).toBe('need_decision');

    // Missing marker stays undefined (safe fallback wakes parent)
    expect(
      resolveWorkerOutcomeStatusHint({
        outcomeStatus: 'done',
        resultText: 'Plain summary without marker',
      }),
    ).toBeUndefined();

    expect(shouldWakeParentForWorker({ statusHint: 'done' })).toBe(false);
    expect(shouldWakeParentForWorker({ statusHint: 'done', notifyOnComplete: true })).toBe(true);
    expect(shouldWakeParentForWorker({ statusHint: 'done', requireParentReport: true })).toBe(true);
    expect(shouldWakeParentForWorker({ statusHint: 'need_decision' })).toBe(true);
    expect(shouldWakeParentForWorker({ statusHint: 'failed' })).toBe(true);
    expect(shouldWakeParentForWorker({ statusHint: undefined })).toBe(true);

    const now = 1_000_000;
    expect(
      shouldDeferWorkerWakeup({
        items: [{ statusHint: 'need_decision' }],
        hasActiveTurn: true,
        lastUserMessageAtMs: now - 5_000,
        nowMs: now,
        activeChatWindowMs: 300_000,
      }),
    ).toBe(true);
    // Failed outcomes always bypass deferral
    expect(
      shouldDeferWorkerWakeup({
        items: [{ statusHint: 'failed' }],
        hasActiveTurn: true,
        lastUserMessageAtMs: now - 5_000,
        nowMs: now,
        activeChatWindowMs: 300_000,
      }),
    ).toBe(false);
  });

  it('#711: TurnLifecycle notifies multiple convId-scoped idle subscribers and defers non-failed wakeups until idle or fallback timeout', async () => {
    const idleLogA: string[] = [];
    const idleLogB: string[] = [];
    const turns = new TurnLifecycle((convId) => idleLogA.push(convId));
    const unsubB = turns.subscribeIdle((convId) => idleLogB.push(convId));

    let releaseActiveTurn!: () => void;
    const activeTurnGate = new Promise<void>((resolve) => {
      releaseActiveTurn = resolve;
    });
    const activeTurnPromise = turns.enqueue(
      'conv-1',
      async () => {
        await activeTurnGate;
      },
      () => {},
    );
    // Wait a microtask so activeTurn starts and turns.current('conv-1') is set
    await new Promise((r) => setTimeout(r, 10));
    expect(turns.current('conv-1')).toBeDefined();

    const wakeCalls: Array<{ convId: string; prompt: string }> = [];
    let runningSiblings: Array<{ id: string; conversationAgentId: string; background: boolean; peerDelegation?: unknown }> = [];
    const completion = new WorkerCompletion(
      {
        db: {
          db: { open: true },
          getAgentRecord: () => ({ id: 'conv-1', ownerUserId: 'u1', isGroup: false }),
          getSubagentSession: () => null,
          createActivityItem: (p: Record<string, unknown>) => ({ id: 'act-1', ...p }),
          markActivityRead: () => 1,
        } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['db'],
        bus: { publish: () => {} } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['bus'],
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
        toolSpills: {} as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['toolSpills'],
        turns,
        getLastUserMessageAtMs: () => Date.now(),
        syncActiveProgress: () => {},
        runHiddenTurn: async (agentId, _userId, prompt) => {
          wakeCalls.push({ convId: agentId, prompt });
        },
      },
      { coalesceMs: 40, activeChatWindowMs: 60_000, maxDeferMs: 5_000 },
    );

    // 1. Sibling A settles with need_decision while Sibling B is running AND user turn is active -> coalesce -> idle defer
    runningSiblings = [{ id: 'sub-b', conversationAgentId: 'conv-1', background: true }];
    completion.settle(
      {
        id: 'sub-a',
        parentAgentId: 'conv-1',
        conversationAgentId: 'conv-1',
        subagentType: 'generalPurpose',
        prompt: 'Inspect config',
        status: 'done',
        startedAtMs: Date.now(),
        stepsCompleted: 1,
        background: true,
      },
      { id: 'sub-a', status: 'done', statusHint: 'need_decision', result: 'Need choice A/B', stepsCompleted: 1, durationMs: 50 },
    );
    await new Promise((r) => setTimeout(r, 70));
    // Must still be deferred because conv-1 has active user turn!
    expect(wakeCalls).toHaveLength(0);
    expect(completion.hasPendingWakeup('conv-1')).toBe(true);

    // 2. Now finish the active user turn -> TurnLifecycle.onIdle('conv-1') fires -> flushes deferred wakeup!
    releaseActiveTurn();
    await activeTurnPromise;
    await turns.drain('conv-1');
    await new Promise((r) => setTimeout(r, 15));
    expect(idleLogA).toEqual(['conv-1']);
    expect(idleLogB).toEqual(['conv-1']);
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0]!.prompt).toContain('Need choice A/B');
    expect(completion.hasPendingWakeup('conv-1')).toBe(false);

    // 3. Fallback timeout flushes if active turn lasts longer than maxDeferMs, while failed wakes immediately
    unsubB();
    const completionShortCap = new WorkerCompletion(
      {
        db: {
          db: { open: true },
          getAgentRecord: () => ({ id: 'conv-2', ownerUserId: 'u1', isGroup: false }),
          getSubagentSession: () => null,
          createActivityItem: (p: Record<string, unknown>) => ({ id: 'act-2', ...p }),
          markActivityRead: () => 1,
        } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['db'],
        bus: { publish: () => {} } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['bus'],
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
          listRunningSubagents: () => [],
        } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['subagents'],
        pendingWorkLedger: { shuttingDown: false, disarmSubagent: () => {} } as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['pendingWorkLedger'],
        toolSpills: {} as unknown as ConstructorParameters<typeof WorkerCompletion>[0]['toolSpills'],
        turns,
        getLastUserMessageAtMs: () => Date.now(),
        syncActiveProgress: () => {},
        runHiddenTurn: async (agentId, _userId, prompt) => {
          wakeCalls.push({ convId: agentId, prompt });
        },
      },
      { coalesceMs: 0, activeChatWindowMs: 60_000, maxDeferMs: 80 },
    );

    let releaseTurn2!: () => void;
    const p2 = turns.enqueue('conv-2', () => new Promise<void>((r) => { releaseTurn2 = r; }), () => {});
    await new Promise((r) => setTimeout(r, 10));

    // Error wakes immediately without waiting for idle or maxDeferMs
    completionShortCap.settle(
      {
        id: 'sub-err',
        parentAgentId: 'conv-2',
        conversationAgentId: 'conv-2',
        subagentType: 'generalPurpose',
        prompt: 'Build app',
        status: 'error',
        startedAtMs: Date.now(),
        stepsCompleted: 1,
        background: true,
      },
      { id: 'sub-err', status: 'error', result: '', error: 'Compile failed', stepsCompleted: 1, durationMs: 20 },
    );
    expect(wakeCalls).toHaveLength(2);
    expect(wakeCalls[1]!.prompt).toContain('Compile failed');

    // Non-failed wakeup waits up to maxDeferMs (80ms) and then force-flushes
    completionShortCap.settle(
      {
        id: 'sub-nd2',
        parentAgentId: 'conv-2',
        conversationAgentId: 'conv-2',
        subagentType: 'generalPurpose',
        prompt: 'Deploy preview',
        status: 'done',
        startedAtMs: Date.now(),
        stepsCompleted: 1,
        background: true,
      },
      { id: 'sub-nd2', status: 'done', statusHint: 'need_decision', result: 'Choose target env', stepsCompleted: 1, durationMs: 20 },
    );
    expect(wakeCalls).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 130));
    expect(wakeCalls).toHaveLength(3);
    expect(wakeCalls[2]!.prompt).toContain('Choose target env');

    releaseTurn2();
    await p2;
    completion.stop();
    completionShortCap.stop();
  });

  it('#712: <<STATUS: done>> writes activity-inbox only without waking parent, while notifyOnComplete=true still wakes parent', async () => {
    let wakeCalls = 0;
    const mock = await startMockOpenAi((body) => {
      const joined = body.messages.map((m) => String(m.content)).join('\n');
      if (joined.includes('[A background task just completed]')) {
        wakeCalls += 1;
        return { text: 'Explicitly requested report delivered!' };
      }
      if (joined.includes('SILENT_BG_TASK')) {
        return { text: 'Refactored helper cleanly.\n<<STATUS: done>>' };
      }
      if (joined.includes('NOTIFY_BG_TASK')) {
        return { text: 'All 18 tests passed.\n<<STATUS: done>>' };
      }
      return { text: 'ok' };
    });
    mockServers.push(mock);

    const { server, client, token, userId } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'WorkerStatusBot', description: 'test' });
    const sse = await collectSseEvents(server.url, token);

    // 1. Silent background task self-reporting <<STATUS: done>> -> activity-inbox only, zero parent wake
    const silentRes = await server.kernel.dispatchWorkerTask({
      parentAgentId: agent.id,
      conversationAgentId: agent.id,
      userId,
      prompt: 'SILENT_BG_TASK',
      subagentType: 'generalPurpose',
      background: true,
      fork: false,
    });
    expect(silentRes).toMatchObject({ ok: true });
    const silentOutcome = await server.kernel.awaitSubagent(String(silentRes.subagentId), 1_500, agent.id);
    if (!silentOutcome) {
      throw new Error(
        `Worker did not settle: calls=${mock.calls.length} lastMsgs=${JSON.stringify(mock.calls.at(-1)?.messages.map((m) => ({ role: m.role, len: String(m.content).length, head: String(m.content).slice(0, 80) })))} subagents=${JSON.stringify(server.kernel.listSubagents(agent.id))}`,
      );
    }
    expect(silentOutcome).toMatchObject({ status: 'done', statusHint: 'done' });
    await new Promise((r) => setTimeout(r, 100));
    await server.kernel.drainAgent(agent.id);

    expect(wakeCalls).toBe(0);
    const inbox1 = server.db.listActivityInbox(userId, { agentId: agent.id });
    const silentAct = inbox1.find((i) => i.payload?.subagentId === silentRes.subagentId);
    expect(silentAct).toBeDefined();
    expect(silentAct?.payload?.statusHint).toBe('done');
    expect(String(silentAct?.body ?? '')).not.toContain('<<STATUS:');
    for (
      let i = 0;
      i < 40 &&
      !sse.events.some((e) => e.channel === 'activity-inbox' && e.payload.itemId === silentAct?.id);
      i++
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(
      sse.events.some(
        (e) =>
          e.channel === 'activity-inbox' &&
          e.payload.itemId === silentAct?.id &&
          e.payload.statusHint === 'done' &&
          HostSseEnvelopeSchema.safeParse(e).success,
      ),
    ).toBe(true);

    // 2. User-waiting task with notifyOnComplete: true and <<STATUS: done>> -> wakes parent
    const notifyRes = await server.kernel.dispatchWorkerTask({
      parentAgentId: agent.id,
      conversationAgentId: agent.id,
      userId,
      prompt: 'NOTIFY_BG_TASK',
      subagentType: 'generalPurpose',
      background: true,
      fork: false,
      notifyOnComplete: true,
    });
    await server.kernel.awaitSubagent(String(notifyRes.subagentId), 5_000, agent.id);
    for (let i = 0; i < 40 && wakeCalls === 0; i++) {
      await server.kernel.drainAgent(agent.id);
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(wakeCalls).toBe(1);
    const entries = (await client.getAgentTranscriptTail({ id: agent.id })).entries;
    expect(
      entries.some(
        (e) =>
          e.kind === 'send-message' &&
          String((e as { message?: { content?: string } }).message?.content ?? '').includes(
            'Explicitly requested report delivered!',
          ),
      ),
    ).toBe(true);
    await sse.close();
  });

  it('#715: SendToUser validates reason whitelist without blocking invalid values and syncs reason into activity payload & SSE', async () => {
    const mock = await startMockOpenAi((body) => {
      const joined = body.messages.map((m) => String(m.content)).join('\n');
      if (joined.includes('[A background task just completed]')) {
        const hasToolResult = body.messages.some((m) => m.role === 'tool');
        if (!hasToolResult) {
          return {
            toolCalls: [
              {
                id: 'stu-reason-1',
                name: 'SendToUser',
                arguments: {
                  content: '需要你确认是否继续部署到生产环境。',
                  reason: 'need_decision',
                  end_turn: true,
                },
              },
            ],
          };
        }
        return { text: '' };
      }
      return { text: '请选择要部署的环境。\n<<STATUS: need_decision>>' };
    });
    mockServers.push(mock);

    const { server, client, token, userId } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'ReasonSyncBot', description: 'test' });
    const sse = await collectSseEvents(server.url, token);

    // Direct SendToUser whitelist behavior: invalid reason does not block delivery
    const invalidRes = await server.kernel.tools.execute(agent.id, userId, 'SendToUser', {
      content: 'Invalid reason still delivers cleanly.',
      reason: 'made_up_reason',
    });
    expect(invalidRes.isError).toBe(false);
    expect((invalidRes.output as Record<string, unknown>).ok).toBe(true);
    expect((invalidRes.output as Record<string, unknown>).reason).toBeUndefined();

    // Background worker with need_decision -> hidden wake turn calls SendToUser(reason: 'need_decision')
    const bg = server.kernel.spawnBackgroundSubagent({
      parentAgentId: agent.id,
      conversationAgentId: agent.id,
      userId,
      prompt: 'Check deployment readiness',
      subagentType: 'generalPurpose',
    });
    await server.kernel.awaitSubagent(String(bg.subagentId), 5_000, agent.id);
    for (let i = 0; i < 40; i++) {
      await server.kernel.drainAgent(agent.id);
      const inbox = server.db.listActivityInbox(userId, { agentId: agent.id });
      const act = inbox.find((x) => x.payload?.subagentId === bg.subagentId);
      if (act?.payload?.reason === 'need_decision') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const inbox = server.db.listActivityInbox(userId, { agentId: agent.id });
    const act = inbox.find((x) => x.payload?.subagentId === bg.subagentId);
    expect(act?.payload?.statusHint).toBe('need_decision');
    expect(act?.payload?.needsAttention).toBe(true);
    expect(act?.payload?.reason).toBe('need_decision');

    for (
      let i = 0;
      i < 40 &&
      !sse.events.some(
        (e) =>
          e.channel === 'activity-inbox' &&
          e.payload.action === 'updated' &&
          e.payload.itemId === act?.id &&
          e.payload.reason === 'need_decision',
      );
      i++
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const updatedSse = sse.events.find(
      (e) =>
        e.channel === 'activity-inbox' &&
        e.payload.action === 'updated' &&
        e.payload.itemId === act?.id &&
        e.payload.reason === 'need_decision',
    );
    expect(updatedSse).toBeDefined();
    expect(HostSseEnvelopeSchema.safeParse(updatedSse).success).toBe(true);

    const tail = (await client.getAgentTranscriptTail({ id: agent.id })).entries;
    const sendMsg = tail.find(
      (e) =>
        e.kind === 'send-message' &&
        String((e as { message?: { content?: string } }).message?.content ?? '').includes(
          '需要你确认是否继续部署到生产环境',
        ),
    ) as { reason?: string } | undefined;
    expect(sendMsg?.reason).toBe('need_decision');

    await sse.close();
  });

  it('#711 + #712 E2E: active user turn defers need_decision worker wakeup until user turn finishes idle', async () => {
    let releaseUserTurn!: () => void;
    const userTurnGate = new Promise<void>((r) => {
      releaseUserTurn = r;
    });
    const eventsOrder: string[] = [];
    const mock = await startMockOpenAi(async (body) => {
      const joined = body.messages.map((m) => String(m.content)).join('\n');
      if (joined.includes('[A background task just completed]')) {
        eventsOrder.push('wakeup-started');
        return { text: 'Need your decision on migration step.' };
      }
      if (joined.includes('Analyze DB migration')) {
        return { text: 'Choose option A or B.\n<<STATUS: need_decision>>' };
      }
      if (joined.includes('USER_CHATTING_TURN')) {
        eventsOrder.push('user-turn-started');
        await userTurnGate;
        eventsOrder.push('user-turn-finished');
        return { text: 'Sure, README updated.' };
      }
      return { text: 'ok' };
    });
    mockServers.push(mock);

    const { server, client, userId } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'IdleDeferE2E', description: 'test' });

    // Start an active user turn
    await client.sendPrompt({ agentId: agent.id, clientNonce: 'n-chat-1', prompt: 'USER_CHATTING_TURN' });
    for (let i = 0; i < 40 && !eventsOrder.includes('user-turn-started'); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(eventsOrder).toEqual(['user-turn-started']);

    // While user turn is active, spawn & settle a need_decision background worker
    const bg = server.kernel.spawnBackgroundSubagent({
      parentAgentId: agent.id,
      conversationAgentId: agent.id,
      userId,
      prompt: 'Analyze DB migration',
      subagentType: 'generalPurpose',
    });
    await server.kernel.awaitSubagent(String(bg.subagentId), 5_000, agent.id);
    await new Promise((r) => setTimeout(r, 80));

    // Must still be deferred while user turn is running
    expect(server.kernel.hasPendingBackgroundWakeup(agent.id)).toBe(true);
    expect(eventsOrder).not.toContain('wakeup-started');

    // Finish user turn -> TurnLifecycle.onIdle flushes deferred wakeup after user turn completes
    releaseUserTurn();
    for (let i = 0; i < 40 && !eventsOrder.includes('wakeup-started'); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await server.kernel.drainAgent(agent.id);
    expect(eventsOrder).toEqual(['user-turn-started', 'user-turn-finished', 'wakeup-started']);
  });
});
