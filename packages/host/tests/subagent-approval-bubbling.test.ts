import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';

interface MockChatRequest {
  model?: string;
  messages: Array<{
    role: string;
    content: unknown;
    tool_calls?: unknown[];
    tool_call_id?: string;
    name?: string;
  }>;
  tools?: unknown[];
}

interface MockChatReply {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function saveEnv(key: string) {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
});

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part) {
          return String((part as { text?: unknown }).text ?? '');
        }
        return JSON.stringify(part);
      })
      .join('');
  }
  return content == null ? '' : JSON.stringify(content);
}

function lastUserText(body: MockChatRequest): string {
  const users = body.messages.filter((m) => m.role === 'user');
  return contentToText(users[users.length - 1]?.content);
}

function toolMessages(body: MockChatRequest): string[] {
  return body.messages.filter((m) => m.role === 'tool').map((m) => contentToText(m.content));
}

function startMockLlm(handler: (body: MockChatRequest, callIndex: number) => MockChatReply | Promise<MockChatReply>) {
  let count = 0;
  return new Promise<{ url: string; calls: MockChatRequest[]; close: () => Promise<void> }>((resolve) => {
    const calls: MockChatRequest[] = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as MockChatRequest;
      calls.push(body);
      const idx = ++count;
      let reply: MockChatReply;
      try {
        reply = await handler(body, idx);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
        return;
      }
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
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const handle = {
        url: `http://127.0.0.1:${addr.port}/v1`,
        calls,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      };
      mockServers.push(handle);
      resolve(handle);
    });
  });
}

async function bootHost(handler: (body: MockChatRequest, callIndex: number) => MockChatReply | Promise<MockChatReply>) {
  const mock = await startMockLlm(handler);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-subagent-approval-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, host: '127.0.0.1', forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'TestDev' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-mock-key-1234' }],
      profiles: [
        {
          id: 'prof-mock',
          name: 'MockM',
          providerId: 'p-mock',
          model: 'mock-model',
          contextWindowTokens: 128_000,
          summaryThresholdTokens: 96_000,
        },
      ],
      defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    } as never,
    'ok',
    null,
  );
  await server.start(false);
  const client = new HostHttpClient({ baseUrl: server.url, token });
  return { server, client, admin, userId: admin.id, mock };
}

async function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out waiting for condition');
}

async function createBot(client: HostHttpClient, name = 'Bot') {
  const { agent } = await client.createAgent({ name, description: 'test' } as never);
  return agent;
}

function setToolPermissions(server: HostServer, agentId: string, tools: Record<string, 'allow' | 'ask' | 'deny'>) {
  server.connectors.setBotToolPermissions(agentId, { defaultLevel: 'allow', tools, connectors: {} });
}

function pendingApprovalRows(server: HostServer, agentId: string) {
  return server.db.db
    .prepare("SELECT * FROM approvals WHERE agent_id = ? AND status = 'pending' ORDER BY created_at_ms ASC")
    .all(agentId) as Array<Record<string, any>>;
}

function approvalRow(server: HostServer, agentId: string, entryId: string) {
  return server.db.db
    .prepare('SELECT * FROM approvals WHERE agent_id = ? AND entry_id = ?')
    .get(agentId, entryId) as Record<string, any> | undefined;
}

function cardBox(server: HostServer, agentId: string, entryId: string): Record<string, any> | undefined {
  const entry = server.db.getTranscriptEntry(agentId, entryId) as
    | { message?: { type?: string; approval?: Record<string, any>; ask?: Record<string, any> } }
    | null;
  if (!entry?.message) return undefined;
  return entry.message.approval ?? entry.message.ask;
}

function cardEntries(server: HostServer, agentId: string) {
  return (server.db.getTranscriptTail(agentId, undefined, 500).entries as Array<Record<string, any>>).filter(
    (e) => e.kind === 'send-message' && typeof e.id === 'string' && e.id.startsWith('apr-'),
  );
}

function spyToolExecutions(server: HostServer, toolName: string) {
  const calls: Array<Record<string, unknown>> = [];
  const orig = server.kernel.tools.execute.bind(server.kernel.tools);
  const spy = vi
    .spyOn(server.kernel.tools, 'execute')
    .mockImplementation(async (...args: Parameters<typeof server.kernel.tools.execute>) => {
      if (args[2] === toolName) calls.push((args[3] ?? {}) as Record<string, unknown>);
      return orig(...args);
    });
  return { spy, calls };
}

async function dispatchWorker(
  server: HostServer,
  agentId: string,
  userId: string,
  prompt: string,
  extra: Record<string, unknown> = {},
) {
  return await server.kernel.dispatchWorkerTask({
    parentAgentId: agentId,
    conversationAgentId: agentId,
    userId,
    prompt,
    subagentType: 'generalPurpose',
    background: true,
    ...extra,
  });
}

async function waitWorkerStatus(
  server: HostServer,
  subagentId: string,
  expected: 'done' | 'aborted' | 'error' = 'done',
  timeoutMs = 6000,
) {
  try {
    await waitFor(() => {
      const rec = server.kernel.subagents.getSubagent(subagentId);
      return Boolean(rec && rec.status === expected);
    }, timeoutMs);
  } catch {
    const rec = server.kernel.subagents.getSubagent(subagentId);
    throw new Error(
      `worker ${subagentId} did not reach ${expected}; current=${rec?.status ?? 'missing'} error=${rec?.error ?? ''} result=${rec?.result ?? ''}`,
    );
  }
}

describe('Subagent approval bubbling', () => {
  it('1. allow-once and allow decisions both settle the card and execute the tool exactly once in the worker', async () => {
    for (const decision of ['allow-once', 'allow'] as const) {
      const wakePrompts: string[] = [];
      const { server, client, userId } = await bootHost((body) => {
        const lastUser = lastUserText(body);
        if (lastUser.includes('[A background task just completed]')) {
          wakePrompts.push(lastUser);
          return { text: 'WAKE_OK' };
        }
        const marker = `WORKER-ONCE-${decision}`;
        if (lastUser.includes(marker)) {
          if (toolMessages(body).length === 0) {
            return {
              toolCalls: [
                {
                  id: `tc-${decision}`,
                  name: 'WriteNote',
                  arguments: { title: `Note-${decision}`, content: 'hello world' },
                },
              ],
            };
          }
          return { text: `DONE-${decision}` };
        }
        return { text: 'OK' };
      });
      const bot = await createBot(client);
      setToolPermissions(server, bot.id, { WriteNote: 'ask' });
      const { calls: writeNoteCalls } = spyToolExecutions(server, 'WriteNote');

      const dispatched = await dispatchWorker(server, bot.id, userId, `WORKER-ONCE-${decision}`);
      expect(dispatched.ok).toBe(true);
      const subagentId = String(dispatched.subagentId);
      await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
      const row = pendingApprovalRows(server, bot.id)[0]!;
      const entryId = String(row.entry_id);

      const agentPending = server.db.getAgentRecord(bot.id)!;
      expect(agentPending.awaitingUserResponse).toEqual({ kind: 'approval', entryId });
      expect((agentPending.activeProgress as Record<string, unknown> | null)?.pendingApprovals).toBe(1);
      expect(cardBox(server, bot.id, entryId)?.status).toBe('pending');
      expect(writeNoteCalls).toHaveLength(0);

      await server.kernel.resolveApproval({ agentId: bot.id, entryId, decision });
      expect(approvalRow(server, bot.id, entryId)?.status).toBe('approved');
      expect(cardBox(server, bot.id, entryId)?.status).toBe('approved');
      expect(cardBox(server, bot.id, entryId)?.decisionAtMs).toBeTypeOf('number');

      await waitWorkerStatus(server, subagentId, 'done');
      await waitFor(() => wakePrompts.some((p) => p.includes('DONE-') || p.includes('finished')));
      expect(writeNoteCalls).toHaveLength(1);
      const after = server.db.getAgentRecord(bot.id)!;
      expect(after.awaitingUserResponse).toBeNull();
      expect((after.activeProgress as Record<string, unknown> | null)?.pendingApprovals ?? 0).toBe(0);
    }
  });

  it('2. always records a 24h grant on speaker.id and reuses it for a second identical tool call without a second card', async () => {
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) return { text: 'WAKE_OK' };
      if (lastUser.includes('WORKER-ALWAYS')) {
        const tools = toolMessages(body);
        if (tools.length === 0) {
          return {
            toolCalls: [
              {
                id: 'tc-always-1',
                name: 'WriteNote',
                arguments: { title: 'AlwaysNote', content: 'stable signature' },
              },
            ],
          };
        }
        if (tools.length === 1) {
          return {
            toolCalls: [
              {
                id: 'tc-always-2',
                name: 'WriteNote',
                arguments: { title: 'AlwaysNote', content: 'stable signature' },
              },
            ],
          };
        }
        return { text: 'ALWAYS-DONE' };
      }
      return { text: 'OK' };
    });
    const bot = await createBot(client);
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });
    const { calls: writeNoteCalls } = spyToolExecutions(server, 'WriteNote');

    const dispatched = await dispatchWorker(server, bot.id, userId, 'WORKER-ALWAYS');
    const subagentId = String(dispatched.subagentId);
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const entryId = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);

    await server.kernel.resolveApproval({ agentId: bot.id, entryId, decision: 'always' });
    await waitWorkerStatus(server, subagentId, 'done');
    await waitFor(() => writeNoteCalls.length === 2);

    const grantRows = server.db.db
      .prepare("SELECT * FROM approvals WHERE agent_id = ? AND status = 'always-allowed'")
      .all(bot.id) as Array<Record<string, any>>;
    expect(grantRows).toHaveLength(1);
    expect(grantRows[0]!.agent_id).toBe(bot.id);
    expect(grantRows[0]!.decision).toBe('always');
    expect(pendingApprovalRows(server, bot.id)).toHaveLength(0);
    expect(cardEntries(server, bot.id)).toHaveLength(1);
    expect(writeNoteCalls).toHaveLength(2);
    const check = server.kernel.tools.checkAutoReview(bot.id, userId, 'WriteNote', {
      title: 'AlwaysNote',
      content: 'stable signature',
    });
    expect(check.required).toBe(false);
  });

  it('3. deny executes no tool and returns a denied error to the worker', async () => {
    let workerToolResult = '';
    let dispatchedSubagentId = '';
    let liveActivityBeforeNextStep: unknown = 'unset';
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) return { text: 'WAKE_OK' };
      if (lastUser.includes('WORKER-DENY')) {
        const tools = toolMessages(body);
        if (tools.length === 0) {
          return {
            toolCalls: [
              { id: 'tc-deny', name: 'WriteNote', arguments: { title: 'DeniedNote', content: 'nope' } },
            ],
          };
        }
        liveActivityBeforeNextStep = (server.kernel as any).subagentLiveActivity.get(dispatchedSubagentId) ?? null;
        workerToolResult = tools[0] ?? '';
        return { text: 'DENY-DONE' };
      }
      return { text: 'OK' };
    });
    const bot = await createBot(client);
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });
    const { calls: writeNoteCalls } = spyToolExecutions(server, 'WriteNote');

    const dispatched = await dispatchWorker(server, bot.id, userId, 'WORKER-DENY');
    const subagentId = String(dispatched.subagentId);
    dispatchedSubagentId = subagentId;
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const entryId = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);
    expect(String((server.kernel as any).subagentLiveActivity.get(subagentId)?.activity ?? '')).toContain('等待审批');

    await server.kernel.resolveApproval({ agentId: bot.id, entryId, decision: 'deny' });
    await waitWorkerStatus(server, subagentId, 'done');

    expect(writeNoteCalls).toHaveLength(0);
    expect(workerToolResult).toContain('"denied":true');
    expect(approvalRow(server, bot.id, entryId)?.status).toBe('denied');
    expect(cardBox(server, bot.id, entryId)?.status).toBe('denied');
    expect(server.db.getAgentRecord(bot.id)!.awaitingUserResponse).toBeNull();
    expect(liveActivityBeforeNextStep).toBeNull();
    expect((server.kernel as any).subagentLiveActivity.has(subagentId)).toBe(false);
  });

  it('4. expiry sweep settles the card as expired, runs no tool, and returns an expired error to the worker', async () => {
    let workerToolResult = '';
    let dispatchedSubagentId = '';
    let liveActivityBeforeNextStep: unknown = 'unset';
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) return { text: 'WAKE_OK' };
      if (lastUser.includes('WORKER-EXPIRE')) {
        const tools = toolMessages(body);
        if (tools.length === 0) {
          return {
            toolCalls: [
              { id: 'tc-expire', name: 'WriteNote', arguments: { title: 'ExpiredNote', content: 'old' } },
            ],
          };
        }
        liveActivityBeforeNextStep = (server.kernel as any).subagentLiveActivity.get(dispatchedSubagentId) ?? null;
        workerToolResult = tools[0] ?? '';
        return { text: 'EXPIRE-DONE' };
      }
      return { text: 'OK' };
    });
    const bot = await createBot(client);
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });
    const { calls: writeNoteCalls } = spyToolExecutions(server, 'WriteNote');

    const dispatched = await dispatchWorker(server, bot.id, userId, 'WORKER-EXPIRE');
    const subagentId = String(dispatched.subagentId);
    dispatchedSubagentId = subagentId;
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const entryId = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);
    expect(String((server.kernel as any).subagentLiveActivity.get(subagentId)?.activity ?? '')).toContain('等待审批');

    // Move the card's deadline into the past and run the real sweeper.
    const past = Date.now() - 1_000;
    server.db.db.prepare('UPDATE approvals SET expires_at_ms = ? WHERE agent_id = ? AND entry_id = ?').run(past, bot.id, entryId);
    const entry = server.db.getTranscriptEntry(bot.id, entryId) as { message: Record<string, any> };
    const updatedEntry = {
      ...entry,
      message: { ...entry.message, approval: { ...entry.message.approval, expiresAtMs: past } },
    };
    server.db.updateTranscriptEntry(bot.id, updatedEntry as never);
    await server.kernel.approvalExpiry.sweep();

    await waitWorkerStatus(server, subagentId, 'done');
    expect(writeNoteCalls).toHaveLength(0);
    expect(workerToolResult).toContain('"expired":true');
    expect(approvalRow(server, bot.id, entryId)?.status).toBe('expired');
    expect(cardBox(server, bot.id, entryId)?.status).toBe('expired');
    expect(server.db.getAgentRecord(bot.id)!.awaitingUserResponse).toBeNull();
    expect(liveActivityBeforeNextStep).toBeNull();
    expect((server.kernel as any).subagentLiveActivity.has(subagentId)).toBe(false);
  });

  it('5. abort closes the card as expired without parent wakeup, and abort/settle races settle exactly once', async () => {
    const wakePrompts: string[] = [];
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) {
        wakePrompts.push(lastUser);
        return { text: 'WAKE_OK' };
      }
      for (const marker of ['WORKER-ABORT', 'WORKER-ABORT-FIRST', 'WORKER-ALLOW-FIRST', 'WORKER-EXPIRE-RACE']) {
        if (lastUser.includes(marker)) {
          const tools = toolMessages(body);
          if (tools.length === 0) {
            return {
              toolCalls: [
                {
                  id: `tc-${marker}`,
                  name: 'WriteNote',
                  arguments: { title: marker, content: marker },
                },
              ],
            };
          }
          return { text: `${marker}-DONE` };
        }
      }
      return { text: 'OK' };
    });
    const bot = await createBot(client);
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });
    const { calls: writeNoteCalls } = spyToolExecutions(server, 'WriteNote');
    const runFollowUpSpy = vi.spyOn(server.kernel, 'runFollowUpTurn');

    // A) canonical abort while waiting
    const w1 = await dispatchWorker(server, bot.id, userId, 'WORKER-ABORT');
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const card1 = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);
    const cancelled = server.kernel.cancelWorker({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      subagentId: String(w1.subagentId),
      reason: 'test abort',
    });
    expect(cancelled.ok).toBe(true);
    await waitWorkerStatus(server, String(w1.subagentId), 'aborted');
    expect(writeNoteCalls).toHaveLength(0);
    expect(approvalRow(server, bot.id, card1)?.status).toBe('expired');
    expect(approvalRow(server, bot.id, card1)?.decision).toBe('expire');
    expect(cardBox(server, bot.id, card1)?.status).toBe('expired');
    expect(server.db.getAgentRecord(bot.id)!.awaitingUserResponse).toBeNull();
    expect(runFollowUpSpy).not.toHaveBeenCalled();
    expect(wakePrompts).toHaveLength(0);
    expect((server.kernel as any).pendingSubagentApprovals.size).toBe(0);

    // B) abort wins before a late allow click: card expired, zero execution, late allow is a no-op.
    const w2 = await dispatchWorker(server, bot.id, userId, 'WORKER-ABORT-FIRST');
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const card2 = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);
    server.kernel.cancelWorker({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      subagentId: String(w2.subagentId),
      reason: 'abort first',
    });
    await server.kernel.resolveApproval({ agentId: bot.id, entryId: card2, decision: 'allow-once' });
    await waitWorkerStatus(server, String(w2.subagentId), 'aborted');
    expect(approvalRow(server, bot.id, card2)?.status).toBe('expired');
    expect(cardBox(server, bot.id, card2)?.status).toBe('expired');
    expect(writeNoteCalls).toHaveLength(0);
    expect((server.kernel as any).pendingSubagentApprovals.size).toBe(0);

    // C) allow wins first, then a racing abort cannot flip the decision or double-execute.
    const w3 = await dispatchWorker(server, bot.id, userId, 'WORKER-ALLOW-FIRST');
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const card3 = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);
    const allowPromise = server.kernel.resolveApproval({ agentId: bot.id, entryId: card3, decision: 'allow-once' });
    // The abort-side card cancellation races after the allow click already claimed the card.
    (server.kernel as any).cancelPendingSubagentApproval(bot.id, card3, 'late abort race');
    await allowPromise;
    await waitWorkerStatus(server, String(w3.subagentId), 'done');
    expect(approvalRow(server, bot.id, card3)?.status).toBe('approved');
    expect(approvalRow(server, bot.id, card3)?.decision).toBe('allow-once');
    expect(cardBox(server, bot.id, card3)?.status).toBe('approved');
    expect(writeNoteCalls).toHaveLength(1);
    expect((server.kernel as any).pendingSubagentApprovals.size).toBe(0);

    // D) sweeper wins first, then abort is a no-op; single terminal state and zero execution.
    const w4 = await dispatchWorker(server, bot.id, userId, 'WORKER-EXPIRE-RACE');
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const card4 = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);
    const past = Date.now() - 1_000;
    server.db.db.prepare('UPDATE approvals SET expires_at_ms = ? WHERE agent_id = ? AND entry_id = ?').run(past, bot.id, card4);
    const entry4 = server.db.getTranscriptEntry(bot.id, card4) as { message: Record<string, any> };
    server.db.updateTranscriptEntry(bot.id, {
      ...entry4,
      message: { ...entry4.message, approval: { ...entry4.message.approval, expiresAtMs: past } },
    } as never);
    await server.kernel.approvalExpiry.sweep();
    server.kernel.cancelWorker({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      subagentId: String(w4.subagentId),
      reason: 'late abort after expire',
    });
    await waitFor(() => server.kernel.subagents.getSubagent(String(w4.subagentId))?.status !== 'running');
    expect(approvalRow(server, bot.id, card4)?.status).toBe('expired');
    expect(cardBox(server, bot.id, card4)?.status).toBe('expired');
    expect(writeNoteCalls).toHaveLength(1);
    expect((server.kernel as any).pendingSubagentApprovals.size).toBe(0);
  });

  it('6. approval wait time counts against the subagent wall-clock deadline and late allow expires without execution', async () => {
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) return { text: 'WAKE_OK' };
      if (lastUser.includes('WORKER-TIMEOUT')) {
        if (toolMessages(body).length === 0) {
          return {
            toolCalls: [
              { id: 'tc-timeout', name: 'WriteNote', arguments: { title: 'TimeoutNote', content: 'slow' } },
            ],
          };
        }
        return { text: 'TIMEOUT-DONE' };
      }
      return { text: 'OK' };
    });
    const bot = await createBot(client);
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });
    const { calls: writeNoteCalls } = spyToolExecutions(server, 'WriteNote');

    const loop = (server.kernel as any).executeSubagentLoop({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId,
      prompt: 'WORKER-TIMEOUT',
      subagentType: 'generalPurpose',
      background: true,
      bubbleApprovals: true,
      timeoutMs: 5_000,
    });
    try {
      await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
      const entryId = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);
      const realNow = Date.now.bind(Date);
      const offsetMs = 7_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
      try {
        await server.kernel.resolveApproval({ agentId: bot.id, entryId, decision: 'allow-once' });
        await waitFor(() => loop.record.status !== 'running', 6000);
        const outcome = await loop.promise;
        expect(outcome.ok).toBe(false);
        expect(outcome.error ?? '').toContain('wall-clock timeout');
        expect(writeNoteCalls).toHaveLength(0);
        expect(approvalRow(server, bot.id, entryId)?.status).toBe('expired');
        expect(cardBox(server, bot.id, entryId)?.status).toBe('expired');
        expect(server.db.getAgentRecord(bot.id)!.awaitingUserResponse).toBeNull();
        expect((server.kernel as any).pendingSubagentApprovals.size).toBe(0);
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      if (loop.record.status === 'running') {
        server.kernel.cancelWorker({
          parentAgentId: bot.id,
          conversationAgentId: bot.id,
          subagentId: loop.record.id,
        });
      }
    }
  });

  it('7. a worker waiting for approval is exempt from the 15-minute stall watchdog', async () => {
    const stallPrompts: string[] = [];
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) return { text: 'WAKE_OK' };
      if (lastUser.includes('has made no progress')) stallPrompts.push(lastUser);
      if (lastUser.includes('WORKER-STALL')) {
        if (toolMessages(body).length === 0) {
          return {
            toolCalls: [
              { id: 'tc-stall', name: 'WriteNote', arguments: { title: 'StallNote', content: 'wait' } },
            ],
          };
        }
        return { text: 'STALL-DONE' };
      }
      return { text: 'OK' };
    });
    const bot = await createBot(client);
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });
    const progressSpy = vi.spyOn(server.kernel.pendingWorkLedger, 'updateSubagentProgress');

    const dispatched = await dispatchWorker(server, bot.id, userId, 'WORKER-STALL');
    const subagentId = String(dispatched.subagentId);
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const entryId = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);

    await waitFor(() =>
      server.kernel.pendingWorkLedger.listLiveWork(bot.id).some((w) => w.workId === subagentId && w.awaitingApproval === true),
    );
    const noticed = server.kernel.backgroundWatchdog.tick(Date.now() + 20 * 60_000);
    expect(noticed).toBe(0);
    const stalledActivities = server.db.db
      .prepare("SELECT COUNT(*) AS cnt FROM activity_inbox WHERE kind = 'subagent-stalled'")
      .get() as { cnt: number };
    expect(Number(stalledActivities.cnt)).toBe(0);
    expect(stallPrompts).toHaveLength(0);

    await server.kernel.resolveApproval({ agentId: bot.id, entryId, decision: 'allow-once' });
    await waitWorkerStatus(server, subagentId, 'done');
    expect(
      progressSpy.mock.calls.some((c) => (c[2] as { awaitingApproval?: boolean } | undefined)?.awaitingApproval === true),
    ).toBe(true);
    expect(
      progressSpy.mock.calls.some((c) => (c[2] as { awaitingApproval?: boolean } | undefined)?.awaitingApproval === false),
    ).toBe(true);
  });

  it('8. two concurrent approval cards backfill awaitingUserResponse and pendingApprovals after settling the pointed card', async () => {
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) return { text: 'WAKE_OK' };
      if (lastUser.includes('WORKER-TWO-A')) {
        if (toolMessages(body).length === 0) {
          return {
            toolCalls: [{ id: 'tc-a', name: 'WriteNote', arguments: { title: 'TwoA', content: 'a' } }],
          };
        }
        return { text: 'A-DONE' };
      }
      if (lastUser.includes('WORKER-TWO-B')) {
        if (toolMessages(body).length === 0) {
          return {
            toolCalls: [{ id: 'tc-b', name: 'WriteNote', arguments: { title: 'TwoB', content: 'b' } }],
          };
        }
        return { text: 'B-DONE' };
      }
      return { text: 'OK' };
    });
    const bot = await createBot(client);
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });

    const wa = await dispatchWorker(server, bot.id, userId, 'WORKER-TWO-A');
    const wb = await dispatchWorker(server, bot.id, userId, 'WORKER-TWO-B');
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 2);
    const rows = pendingApprovalRows(server, bot.id);
    const pointedWait = (server.db.getAgentRecord(bot.id)!.awaitingUserResponse ?? null) as { entryId?: string } | null;
    const pointedId = String(pointedWait?.entryId);
    expect(rows.some((r) => r.entry_id === pointedId)).toBe(true);
    const otherId = String(rows.find((r) => r.entry_id !== pointedId)!.entry_id);
    expect((server.db.getAgentRecord(bot.id)!.activeProgress as Record<string, unknown>).pendingApprovals).toBe(2);

    await server.kernel.resolveApproval({ agentId: bot.id, entryId: pointedId, decision: 'allow-once' });
    const mid = server.db.getAgentRecord(bot.id)!;
    expect(mid.awaitingUserResponse).toEqual({ kind: 'approval', entryId: otherId });
    expect((mid.activeProgress as Record<string, unknown> | null)?.pendingApprovals).toBe(1);

    await server.kernel.resolveApproval({ agentId: bot.id, entryId: otherId, decision: 'allow-once' });
    await waitWorkerStatus(server, String(wa.subagentId), 'done');
    await waitWorkerStatus(server, String(wb.subagentId), 'done');
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 0);
    const end = server.db.getAgentRecord(bot.id)!;
    expect(end.awaitingUserResponse).toBeNull();
    expect((end.activeProgress as Record<string, unknown> | null)?.pendingApprovals ?? 0).toBe(0);
  });

  it('9. an ordinary new message while waiting neither cancels the worker nor clears the pending approval flag', async () => {
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) return { text: 'WAKE_OK' };
      if (lastUser.includes('WORKER-MSG')) {
        if (toolMessages(body).length === 0) {
          return {
            toolCalls: [
              { id: 'tc-msg', name: 'WriteNote', arguments: { title: 'MsgNote', content: 'waiting' } },
            ],
          };
        }
        return { text: 'MSG-DONE' };
      }
      if (lastUser.includes('normal chat message')) {
        return { text: 'NORMAL_REPLY_OK' };
      }
      return { text: 'OK' };
    });
    const bot = await createBot(client);
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });

    const dispatched = await dispatchWorker(server, bot.id, userId, 'WORKER-MSG');
    const subagentId = String(dispatched.subagentId);
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const entryId = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId,
      prompt: 'normal chat message',
      clientNonce: 'normal-chat-1',
    } as never);
    await waitFor(() =>
      (server.db.getTranscriptTail(bot.id, undefined, 200).entries as Array<Record<string, any>>).some(
        (e) => e.kind === 'send-message' && e.message?.type === 'text' && String(e.message?.content ?? '').includes('NORMAL_REPLY_OK'),
      ),
    );
    await waitFor(() => !server.kernel.isAgentBusy(bot.id));

    expect(server.kernel.subagents.getSubagent(subagentId)?.status).toBe('running');
    expect(approvalRow(server, bot.id, entryId)?.status).toBe('pending');
    expect(server.db.getAgentRecord(bot.id)!.awaitingUserResponse).toEqual({ kind: 'approval', entryId });

    await server.kernel.resolveApproval({ agentId: bot.id, entryId, decision: 'allow-once' });
    await waitWorkerStatus(server, subagentId, 'done');
    expect(approvalRow(server, bot.id, entryId)?.status).toBe('approved');
  });

  it('10. group member worker routes its approval card and always grant to the member DM, with only a notice in the group', async () => {
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) {
        return { text: 'GROUP_SUMMARY_OK' };
      }
      if (lastUser.includes('WORKER-GROUP')) {
        if (toolMessages(body).length === 0) {
          return {
            toolCalls: [
              { id: 'tc-group', name: 'WriteNote', arguments: { title: 'GroupNote', content: 'group' } },
            ],
          };
        }
        return { text: 'GROUP-WORKER-DONE' };
      }
      return { text: 'OK' };
    });
    const member = await createBot(client, 'MemberBot');
    const peer = await createBot(client, 'PeerBot');
    const { agent: group } = await client.createGroup({ name: 'Room', memberAgentIds: [member.id, peer.id] } as never);
    setToolPermissions(server, member.id, { WriteNote: 'ask' });

    const dispatched = await server.kernel.dispatchWorkerTask({
      parentAgentId: member.id,
      conversationAgentId: group.id,
      userId,
      prompt: 'WORKER-GROUP',
      subagentType: 'generalPurpose',
      background: true,
    });
    expect(dispatched.ok).toBe(true);
    const subagentId = String(dispatched.subagentId);
    await waitFor(() => pendingApprovalRows(server, member.id).length === 1);
    const cardRow = pendingApprovalRows(server, member.id)[0]!;
    const entryId = String(cardRow.entry_id);

    expect(pendingApprovalRows(server, group.id)).toHaveLength(0);
    expect(server.db.getAgentRecord(member.id)!.awaitingUserResponse).toEqual({ kind: 'approval', entryId });
    expect((server.db.getAgentRecord(member.id)!.activeProgress as Record<string, unknown>).pendingApprovals).toBe(1);

    const groupEntries = server.db.getTranscriptTail(group.id, undefined, 200).entries as Array<Record<string, any>>;
    expect(groupEntries.some((e) => e.kind === 'send-message' && e.id === entryId)).toBe(false);
    expect(
      groupEntries.some(
        (e) =>
          e.kind === 'send-message' &&
          e.message?.type === 'text' &&
          String(e.message?.content ?? '').includes('审批卡片已发送到我的 1:1 私聊窗口'),
      ),
    ).toBe(true);
    expect(cardEntries(server, member.id).some((e) => e.id === entryId)).toBe(true);

    await server.kernel.resolveApproval({ agentId: member.id, entryId, decision: 'always' });
    await waitWorkerStatus(server, subagentId, 'done');
    const grant = server.db.db
      .prepare("SELECT * FROM approvals WHERE agent_id = ? AND entry_id = ?")
      .get(member.id, entryId) as Record<string, any>;
    expect(grant.status).toBe('always-allowed');
    expect(grant.agent_id).toBe(member.id);
    expect(server.kernel.tools.checkAutoReview(member.id, userId, 'WriteNote', { title: 'GroupNote', content: 'group' }).required).toBe(false);

    await waitFor(() =>
      (server.db.getTranscriptTail(group.id, undefined, 300).entries as Array<Record<string, any>>).some(
        (e) =>
          e.kind === 'send-message' &&
          e.message?.type === 'text' &&
          String(e.message?.content ?? '').includes('GROUP_SUMMARY_OK'),
      ),
    );
  });

  it('11. a restart-orphaned subagent approval card safely expires on allow/always with zero execution, no follow-up, one transcript update, and an expired activity item', async () => {
    for (const decision of ['allow-once', 'always'] as const) {
      const { server, client, userId } = await bootHost(() => ({ text: 'OK' }));
      const bot = await createBot(client);
      setToolPermissions(server, bot.id, { WriteNote: 'ask' });
      const entryId = `apr-orphan-${decision}`;
      const now = Date.now();
      const expiresAtMs = now + 60_000;
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'send-message',
        id: entryId,
        streaming: false,
        requestId: 'req-orphan',
        message: {
          type: 'auto-review-approval',
          title: 'Approve WriteNote',
          approval: {
            requestId: 'tc-orphan',
            toolName: 'WriteNote',
            title: 'Approve WriteNote',
            subtitle: 'Requires approval',
            command: JSON.stringify({ title: 'OrphanNote' }),
            reason: 'restart test',
            status: 'pending',
            expiresAtMs,
          },
        },
        timestampMs: now,
      } as never);
      server.db.db
        .prepare(
          `INSERT INTO approvals (id, agent_id, entry_id, approval_type, tool_name, action_signature, tool_args_json, status, expires_at_ms, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          `apr-row-orphan-${decision}`,
          bot.id,
          entryId,
          'auto-review-approval',
          'WriteNote',
          'WriteNote',
          JSON.stringify({
            toolCallId: 'tc-orphan',
            toolName: 'WriteNote',
            arguments: { title: 'OrphanNote', content: 'must not run' },
            requestId: 'req-orphan',
            journalTurnId: 'req-orphan:step-0',
            userId,
            speakerId: bot.id,
            subagentApproval: { subagentId: 'sub-gone', subagentType: 'generalPurpose', background: true },
          }),
          expiresAtMs,
          now,
        );
      server.db.updateAgentFields(bot.id, { awaitingUserResponse: { kind: 'approval', entryId } });
      const activity = server.db.createActivityItem({
        userId,
        agentId: bot.id,
        kind: 'approval-needed',
        title: 'Approve WriteNote',
        body: 'restart test',
        payload: {
          entryId,
          requestId: 'req-orphan',
          approvalType: 'auto-review-approval',
          toolName: 'WriteNote',
        },
      });
      const { calls: writeNoteCalls } = spyToolExecutions(server, 'WriteNote');
      const followUpSpy = vi.spyOn(server.kernel, 'runFollowUpTurn');
      const hiddenSpy = vi.spyOn(server.kernel, 'runHiddenTurn');
      const transcriptUpdates: Array<Record<string, any>> = [];
      const origPublish = server.bus.publish.bind(server.bus);
      vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, opts) => {
        const p = payload as { type?: string; agentId?: string; entry?: { id?: string } };
        if (channel === 'transcript' && p.type === 'updated' && p.agentId === bot.id && p.entry?.id === entryId) {
          transcriptUpdates.push(p as Record<string, any>);
        }
        return origPublish(channel, payload, opts);
      });

      await server.kernel.resolveApproval({ agentId: bot.id, entryId, decision });

      expect(writeNoteCalls, `decision=${decision}`).toHaveLength(0);
      expect(followUpSpy).not.toHaveBeenCalled();
      expect(hiddenSpy).not.toHaveBeenCalled();
      const row = approvalRow(server, bot.id, entryId);
      expect(row?.status).toBe('expired');
      expect(row?.decision).toBe('expire');
      expect(row?.always_allow_until_ms ?? null).toBeNull();
      const box = cardBox(server, bot.id, entryId);
      expect(box?.status).toBe('expired');
      expect(String(box?.reason)).toContain('Subagent session ended before approval was resolved');
      expect(server.db.getAgentRecord(bot.id)!.awaitingUserResponse).toBeNull();
      const ineligible = server.kernel.tools.checkAutoReview(bot.id, userId, 'WriteNote', {
        title: 'OrphanNote',
        content: 'must not run',
      });
      expect(ineligible.required).toBe(true);
      const inboxItem = server.db
        .listActivityInbox(userId, { agentId: bot.id, limit: 50 })
        .find((item) => item.id === activity.id);
      expect(inboxItem?.status).toBe('resolved');
      expect(inboxItem?.payload.resolution).toBe('expired');
      expect(transcriptUpdates).toHaveLength(1);
      expect(transcriptUpdates[0]!.entry.message.approval.status).toBe('expired');
      const toolCalls = (server.db.getTranscriptTail(bot.id, undefined, 200).entries as Array<Record<string, any>>).filter(
        (e) => e.kind === 'tool-call' && e.toolCallId === 'tc-orphan',
      );
      expect(toolCalls).toHaveLength(0);
    }
  });

  it('12. unattended loops, voice workers, foreground tasks, explicit false, and blocked tools never raise approval cards', async () => {
    const voiceNotices: Array<Record<string, unknown>> = [];
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) return { text: 'WAKE_OK' };
      if (lastUser.includes('has made no progress')) return { text: 'ISOLATED' };
      for (const marker of [
        'FOREGROUND-TASK',
        'EXPLICIT-FALSE',
        'BLOCKED-DENY',
        'RALPH-OBJECTIVE',
        'WORKFLOW-OBJECTIVE',
        'VOICE-TASK',
      ]) {
        if (lastUser.includes(marker)) {
          if (body.messages.filter((m) => m.role === 'tool').length === 0) {
            return {
              toolCalls: [
                {
                  id: `tc-${marker}`,
                  name: 'WriteNote',
                  arguments: { title: marker, content: marker },
                },
              ],
            };
          }
          return { text: `${marker}-DONE` };
        }
      }
      return { text: 'OK' };
    });
    const bot = await createBot(client);
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });
    const { calls: writeNoteCalls } = spyToolExecutions(server, 'WriteNote');
    server.kernel.setVoiceMainThreadNoticeHandler((notice) => {
      voiceNotices.push(notice as unknown as Record<string, unknown>);
    });

    // runRalphLoop: default does not bubble and does not hang.
    const ralph = await server.kernel.runRalphLoop({
      agentId: bot.id,
      conversationAgentId: bot.id,
      userId,
      objective: 'RALPH-OBJECTIVE',
      maxRounds: 1,
    });
    expect(ralph).toBeTruthy();
    expect(pendingApprovalRows(server, bot.id)).toHaveLength(0);
    expect(cardEntries(server, bot.id)).toHaveLength(0);
    expect(writeNoteCalls).toHaveLength(0);

    // runWorkflow: default does not bubble and does not hang.
    const wf = await server.kernel.runWorkflow({
      agentId: bot.id,
      conversationAgentId: bot.id,
      userId,
      spec: { name: 'wf', steps: [{ id: 's1', kind: 'subagent', prompt: 'WORKFLOW-OBJECTIVE' }] },
    });
    expect(wf.ok).toBe(true);
    expect(pendingApprovalRows(server, bot.id)).toHaveLength(0);
    expect(writeNoteCalls).toHaveLength(0);

    // Voice worker: no card, no hang, immediate voice notice.
    const voiceRes = await (server.kernel as any).dispatchVoiceWorkerTask({
      agentId: bot.id,
      userId,
      task: 'VOICE-TASK',
      includeLiveScreen: false,
      interruptCurrent: false,
      reuseCurrentTask: false,
      visionImages: [],
      visionNote: '',
    });
    expect(voiceRes.ok).toBe(true);
    await waitWorkerStatus(server, String(voiceRes.subagentId), 'done');
    expect(pendingApprovalRows(server, bot.id)).toHaveLength(0);
    expect(cardEntries(server, bot.id)).toHaveLength(0);
    expect(
      voiceNotices.some((n) => n.kind === 'approval-needed' && n.origin === 'voice'),
    ).toBe(true);
    expect(writeNoteCalls).toHaveLength(0);

    // Foreground Task default: no card.
    const fgRes = await server.kernel.tools.execute(bot.id, userId, 'Task', {
      prompt: 'FOREGROUND-TASK',
    });
    expect(fgRes.isError).toBeFalsy();
    expect(pendingApprovalRows(server, bot.id)).toHaveLength(0);
    expect(cardEntries(server, bot.id)).toHaveLength(0);
    expect(writeNoteCalls).toHaveLength(0);

    // Explicit bubbleApprovals: false on a background worker: no card.
    const explicit = await dispatchWorker(server, bot.id, userId, 'EXPLICIT-FALSE', { bubbleApprovals: false });
    await waitWorkerStatus(server, String(explicit.subagentId), 'done');
    expect(pendingApprovalRows(server, bot.id)).toHaveLength(0);
    expect(cardEntries(server, bot.id)).toHaveLength(0);
    expect(writeNoteCalls).toHaveLength(0);

    // review.blocked (deny policy): no card, no execution.
    setToolPermissions(server, bot.id, { WriteNote: 'deny' });
    const blocked = await dispatchWorker(server, bot.id, userId, 'BLOCKED-DENY');
    await waitWorkerStatus(server, String(blocked.subagentId), 'done');
    expect(pendingApprovalRows(server, bot.id)).toHaveLength(0);
    expect(cardEntries(server, bot.id)).toHaveLength(0);
    expect(writeNoteCalls).toHaveLength(0);

    // Sanity: a same-step mutating/required tool has zero executions while awaiting approval.
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });
    const waiting = await dispatchWorker(server, bot.id, userId, 'BLOCKED-DENY');
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    expect(writeNoteCalls).toHaveLength(0);
    const waitedCard = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);
    await server.kernel.resolveApproval({ agentId: bot.id, entryId: waitedCard, decision: 'deny' });
    await waitWorkerStatus(server, String(waiting.subagentId), 'done');
    expect(writeNoteCalls).toHaveLength(0);
  });

  it('13. request_approval returns a synthesized approved result and local-tool-permission cards use the ask container', async () => {
    let requestApprovalResult = '';
    let dispatchedSubagentId = '';
    let liveActivityBeforeNextStep: unknown = 'unset';
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) return { text: 'WAKE_OK' };
      if (lastUser.includes('WORKER-REQ-APPROVAL')) {
        const tools = toolMessages(body);
        if (tools.length === 0) {
          return {
            toolCalls: [
              {
                id: 'tc-req-approval',
                name: 'request_approval',
                arguments: {
                  approvalType: 'auto-review-approval',
                  toolName: 'box_exec',
                  title: 'Approve command',
                  subtitle: 'Run deploy dry-run',
                  command: 'npm run deploy -- --dry-run',
                  reason: 'needs approval',
                },
              },
            ],
          };
        }
        liveActivityBeforeNextStep = (server.kernel as any).subagentLiveActivity.get(dispatchedSubagentId) ?? null;
        requestApprovalResult = tools[0] ?? '';
        return { text: 'REQ-APPROVAL-DONE' };
      }
      if (lastUser.includes('WORKER-CUA-CARD')) {
        if (toolMessages(body).length === 0) {
          return {
            toolCalls: [
              {
                id: 'tc-cua',
                name: 'plg_cua_driver_local_exec',
                arguments: { computerId: 'desk-1', command: 'echo hi' },
              },
            ],
          };
        }
        return { text: 'CUA-CARD-DONE' };
      }
      return { text: 'OK' };
    });
    const bot = await createBot(client);
    setToolPermissions(server, bot.id, {});
    const { calls: reqApprovalExecCalls } = spyToolExecutions(server, 'request_approval');

    const dispatched = await dispatchWorker(server, bot.id, userId, 'WORKER-REQ-APPROVAL');
    const subagentId = String(dispatched.subagentId);
    dispatchedSubagentId = subagentId;
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const reqEntryId = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);
    expect(String((server.kernel as any).subagentLiveActivity.get(subagentId)?.activity ?? '')).toContain('等待审批');
    await server.kernel.resolveApproval({ agentId: bot.id, entryId: reqEntryId, decision: 'allow-once' });
    await waitWorkerStatus(server, subagentId, 'done');

    expect(reqApprovalExecCalls).toHaveLength(0);
    const reqResult = JSON.parse(requestApprovalResult) as Record<string, unknown>;
    expect(reqResult.approved).toBe(true);
    expect(reqResult.decision).toBe('allow-once');
    expect(reqResult.command).toBe('npm run deploy -- --dry-run');
    expect(requestApprovalResult).not.toContain('Unknown tool');
    expect(liveActivityBeforeNextStep).toBeNull();
    expect((server.kernel as any).subagentLiveActivity.has(subagentId)).toBe(false);

    // CUA / local-tool-permission card shape matches FloatingApprovalShell contract.
    setToolPermissions(server, bot.id, { plg_cua_driver_local_exec: 'ask' });
    const cuaWorker = await dispatchWorker(server, bot.id, userId, 'WORKER-CUA-CARD');
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const cuaRow = pendingApprovalRows(server, bot.id)[0]!;
    const cuaEntryId = String(cuaRow.entry_id);
    const cuaEntry = server.db.getTranscriptEntry(bot.id, cuaEntryId) as {
      message?: { type?: string; ask?: Record<string, unknown>; approval?: Record<string, unknown> };
    };
    expect(cuaRow.approval_type).toBe('local-tool-permission');
    expect(cuaEntry.message?.type).toBe('local-tool-permission');
    expect(cuaEntry.message?.ask?.status).toBe('pending');
    expect(cuaEntry.message?.ask?.toolName).toBe('plg_cua_driver_local_exec');
    expect(cuaEntry.message?.approval).toBeUndefined();

    await server.kernel.resolveApproval({ agentId: bot.id, entryId: cuaEntryId, decision: 'deny' });
    await waitWorkerStatus(server, String(cuaWorker.subagentId), 'done');
    expect(approvalRow(server, bot.id, cuaEntryId)?.status).toBe('denied');
  });

  it('14. cancellation releases the waiting worker when the approval row was externally settled or the DB is closed', async () => {
    const { server, client, userId } = await bootHost((body) => {
      const lastUser = lastUserText(body);
      if (lastUser.includes('[A background task just completed]')) return { text: 'WAKE_OK' };
      if (lastUser.includes('WORKER-ABORT-EXTERNAL-EXPIRE')) {
        if (toolMessages(body).length === 0) {
          return {
            toolCalls: [
              {
                id: 'tc-external-expire',
                name: 'WriteNote',
                arguments: { title: 'ExternalExpireNote', content: 'must not run' },
              },
            ],
          };
        }
        return { text: 'ABORTED-OK' };
      }
      return { text: 'OK' };
    });
    const bot = await createBot(client);
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });
    const { calls: writeNoteCalls } = spyToolExecutions(server, 'WriteNote');

    const dispatched = await dispatchWorker(server, bot.id, userId, 'WORKER-ABORT-EXTERNAL-EXPIRE');
    const subagentId = String(dispatched.subagentId);
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);
    const entryId = String(pendingApprovalRows(server, bot.id)[0]!.entry_id);
    expect((server.kernel as any).pendingSubagentApprovals.size).toBe(1);

    // Simulate an external path settling the approvals row before the abort runs: claim.changes === 0.
    server.db.db
      .prepare("UPDATE approvals SET status = 'expired', decision = 'expire' WHERE agent_id = ? AND entry_id = ?")
      .run(bot.id, entryId);
    expect(pendingApprovalRows(server, bot.id)).toHaveLength(0);

    server.kernel.cancelWorker({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      subagentId,
      reason: 'abort after external expiry',
    });
    await waitWorkerStatus(server, subagentId, 'aborted');
    expect(writeNoteCalls).toHaveLength(0);
    expect((server.kernel as any).pendingSubagentApprovals.size).toBe(0);
    expect((server.kernel as any).subagentLiveActivity.has(subagentId)).toBe(false);

    // DB closed while a waiter is still registered: cancel must still release it instead of hanging.
    const { server: closedServer, client: closedClient } = await bootHost(() => ({ text: 'OK' }));
    const closedBot = await createBot(closedClient);
    const waiterKey = (closedServer.kernel as any).subagentApprovalWaiterKey(closedBot.id, 'apr-closed-db');
    expect(waiterKey).toBe(`${closedBot.id}\u0000apr-closed-db`);
    const resolve = vi.fn();
    (closedServer.kernel as any).pendingSubagentApprovals.set(waiterKey, {
      subagentId: 'sub-closed-db',
      approvalTargetId: closedBot.id,
      entryId: 'apr-closed-db',
      resolve,
    });
    const originalDb = closedServer.db.db;
    (closedServer.db as any).db = { open: false } as any;
    try {
      (closedServer.kernel as any).cancelPendingSubagentApproval(closedBot.id, 'apr-closed-db', 'db closed');
    } finally {
      (closedServer.db as any).db = originalDb;
    }
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith('abort');
    expect((closedServer.kernel as any).pendingSubagentApprovals.size).toBe(0);
  });

  it('15. legacy workerApproval: true orphan card safely expires on allow without executing the tool', async () => {
    const { server, client, userId } = await bootHost(() => ({ text: 'OK' }));
    const bot = await createBot(client);
    const entryId = 'apr-legacy-worker';
    const now = Date.now();
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: entryId,
      streaming: false,
      requestId: 'req-legacy-worker',
      message: {
        type: 'auto-review-approval',
        title: 'Approve legacy worker WriteNote',
        approval: {
          requestId: 'tc-legacy-worker',
          toolName: 'WriteNote',
          title: 'Approve legacy worker WriteNote',
          subtitle: 'legacy test',
          command: 'WriteNote',
          reason: 'legacy card',
          status: 'pending',
          expiresAtMs: now + 600_000,
        },
      },
      timestampMs: now,
    } as never);
    server.db.db
      .prepare(
        `INSERT INTO approvals (id, agent_id, entry_id, approval_type, tool_name, action_signature, tool_args_json, status, expires_at_ms, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        'apr-row-legacy-worker',
        bot.id,
        entryId,
        'auto-review-approval',
        'WriteNote',
        'WriteNote',
        JSON.stringify({
          toolCallId: 'tc-legacy-worker',
          toolName: 'WriteNote',
          arguments: { title: 'LegacyNote', content: 'must not run' },
          requestId: 'req-legacy-worker',
          userId,
          speakerId: bot.id,
          workerApproval: true,
        }),
        now + 600_000,
        now,
      );
    const { calls: writeNoteCalls } = spyToolExecutions(server, 'WriteNote');
    await server.kernel.resolveApproval({ agentId: bot.id, entryId, decision: 'always' });
    expect(writeNoteCalls).toHaveLength(0);
    const row = approvalRow(server, bot.id, entryId);
    expect(row?.status).toBe('expired');
    expect(row?.decision).toBe('expire');
    expect(row?.always_allow_until_ms ?? null).toBeNull();
  });

  it('16. worker approval cards include worker label, collapsed/truncated task summary in subtitle, and structured source metadata', async () => {
    const { server, client, userId } = await bootHost((body) => {
      if (toolMessages(body).length === 0) {
        return {
          toolCalls: [
            {
              id: 'tc-worker-src',
              name: 'WriteNote',
              arguments: { title: 'WorkerSrc', content: 'from worker' },
            },
          ],
        };
      }
      return { text: 'worker done' };
    });
    const bot = await createBot(client, 'SrcBot');
    setToolPermissions(server, bot.id, { WriteNote: 'ask' });

    const longTask = 'Fix   broken\nbuild   script in   packages/host/scripts/verify-everything-before-release-now.ts please';
    const dispatched = await dispatchWorker(server, bot.id, userId, longTask, {
      subagentType: 'generalPurpose',
    });
    expect(dispatched.ok).toBe(true);
    await waitFor(() => pendingApprovalRows(server, bot.id).length === 1);

    const row = pendingApprovalRows(server, bot.id)[0]!;
    const box = cardBox(server, bot.id, row.entry_id);
    expect(box).toBeDefined();
    expect(box?.subtitle).toContain('[Worker: generalPurpose · Fix broken build script in packages/host/scripts/verify-ev');
    expect(box?.subtitle).toContain('Requires approval');
    expect(box?.subtitle).not.toContain('\n');
    expect(box?.source).toEqual({
      kind: 'worker',
      subagentId: dispatched.subagentId,
      subagentType: 'generalPurpose',
      taskSummary: expect.stringMatching(/^Fix broken build script in packages\/host\/scripts\/verify-.*…$/),
    });
    expect((box?.source as { taskSummary?: string })?.taskSummary?.length).toBeLessThanOrEqual(60);

    await server.kernel.resolveApproval({ agentId: bot.id, entryId: row.entry_id, decision: 'allow-once' });
    await waitFor(() => server.kernel.subagents.getSubagent(String(dispatched.subagentId))?.status === 'done');
  });
});
