import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { isAgentGoneForeignKeyError } from '../src/kernel/kernel.js';
import {
  createMaxStepsFallbackNotice,
  createMaxStepsWrapUpPrompt,
  createStepBudgetWarningReminder,
  createSubagentMaxStepsFallbackText,
} from '../src/kernel/engine/turn-state.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

interface MockChatRequest {
  model?: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
  tools?: Array<{ type?: string; function?: { name?: string } }>;
}

interface MockChatReply {
  status?: number;
  errorBody?: Record<string, unknown>;
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  delayMs?: number;
}

const servers: HostServer[] = [];
const tempDirs: string[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const savedEnv: Record<string, string | undefined> = {};

function startMockLlm(
  handler: (body: MockChatRequest, callIndex: number) => MockChatReply | Promise<MockChatReply>,
) {
  let count = 0;
  return new Promise<{
    url: string;
    calls: MockChatRequest[];
    close: () => Promise<void>;
  }>((resolve) => {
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

      if (reply.delayMs && reply.delayMs > 0) {
        await new Promise<void>((r) => {
          const timer = setTimeout(r, reply.delayMs);
          req.on('close', () => {
            clearTimeout(timer);
            r();
          });
        });
        if (req.destroyed || res.writableEnded) return;
      }

      if (reply.status && reply.status >= 400) {
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply.errorBody ?? { error: { message: 'mock error' } }));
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
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        calls,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

async function bootServer(baseUrl: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-maxsteps-'));
  tempDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'TestDev' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-key-1234' }],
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
    },
    'ok',
    null,
  );
  await server.start(false);
  return { server, client: new HostHttpClient({ baseUrl: server.url, token }), userId: admin.id };
}

function messageText(message: { content: unknown }): string {
  if (typeof message.content === 'string') return message.content;
  try {
    return JSON.stringify(message.content);
  } catch {
    return String(message.content);
  }
}

function hasTools(body: MockChatRequest): boolean {
  return Array.isArray(body.tools) && body.tools.length > 0;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out waiting for condition');
}

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if ('ROKBOT_MAX_STEPS' in savedEnv) {
    if (savedEnv.ROKBOT_MAX_STEPS === undefined) delete process.env.ROKBOT_MAX_STEPS;
    else process.env.ROKBOT_MAX_STEPS = savedEnv.ROKBOT_MAX_STEPS;
    delete savedEnv.ROKBOT_MAX_STEPS;
  }
  vi.restoreAllMocks();
});

describe('Bug 1: maxSteps wrap-up and fallback', () => {
  it('injects a one-time soft step-budget warning and forces a tool-less wrap-up summary at maxSteps', async () => {
    savedEnv.ROKBOT_MAX_STEPS = process.env.ROKBOT_MAX_STEPS;
    process.env.ROKBOT_MAX_STEPS = '6';
    const mock = await startMockLlm((body, idx) => {
      if (hasTools(body)) {
        return {
          toolCalls: [{ id: `tc-${idx}`, name: 'ListTrackedTasks', arguments: { nonce: `step-${idx}` } }],
        };
      }
      expect(messageText(body.messages[body.messages.length - 1]!)).toContain(createMaxStepsWrapUpPrompt(6).slice(0, 40));
      return { text: 'Here is my wrap-up summary after hitting the step budget.' };
    });
    mockServers.push(mock);

    const { server, client } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'MaxStepsBot', description: 'test' });
    await client.sendPrompt({ agentId: agent.id, clientNonce: 'max-sl-1', prompt: 'Do a long task' });
    await server.kernel.drainAgent(agent.id);

    const toolRequests = mock.calls.filter((c) => hasTools(c));
    const wrapRequests = mock.calls.filter((c) => !hasTools(c));
    expect(toolRequests.length).toBe(6);
    expect(wrapRequests.length).toBe(1);
    expect(wrapRequests[0]!.messages.some((m) => messageText(m).includes('Step budget warning'))).toBe(true);
    expect(
      wrapRequests[0]!.messages.filter((m) => messageText(m).includes('Step budget warning')).length,
    ).toBe(1);
    expect(toolRequests[0]!.messages.some((m) => messageText(m).includes('Step budget warning'))).toBe(false);
    expect(wrapRequests[0]!.messages.some((m) => messageText(m).includes(createStepBudgetWarningReminder(1, 6).slice(0, 40)))).toBe(true);

    const tail = server.db.getTranscriptTail(agent.id, undefined, 40).entries;
    const replies = tail
      .filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies.some((r) => r.includes('Here is my wrap-up summary after hitting the step budget.'))).toBe(true);
    const ended = [...tail].reverse().find((e) => e.kind === 'turn-ended') as { status?: string } | undefined;
    expect(ended?.status).toBe('completed');
  });

  it('sends a visible fallback notice when the wrap-up call returns empty text', async () => {
    savedEnv.ROKBOT_MAX_STEPS = process.env.ROKBOT_MAX_STEPS;
    process.env.ROKBOT_MAX_STEPS = '2';
    const mock = await startMockLlm((body, idx) => {
      if (hasTools(body)) {
        return {
          toolCalls: [{ id: `tc-${idx}`, name: 'ListTrackedTasks', arguments: { nonce: `step-${idx}` } }],
        };
      }
      return { text: '' };
    });
    mockServers.push(mock);

    const { server, client } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'EmptyWrapBot', description: 'test' });
    await client.sendPrompt({ agentId: agent.id, clientNonce: 'max-sl-empty', prompt: 'Do work' });
    await server.kernel.drainAgent(agent.id);

    const entries = server.db.getTranscriptTail(agent.id, undefined, 40).entries;
    const replies = entries
      .filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies.some((r) => r.includes(createMaxStepsFallbackNotice(2)))).toBe(true);
  });

  it('sends a visible fallback notice when the wrap-up call fails', async () => {
    savedEnv.ROKBOT_MAX_STEPS = process.env.ROKBOT_MAX_STEPS;
    process.env.ROKBOT_MAX_STEPS = '2';
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const mock = await startMockLlm((body, idx) => {
      if (hasTools(body)) {
        return {
          toolCalls: [{ id: `tc-${idx}`, name: 'ListTrackedTasks', arguments: { nonce: `step-${idx}` } }],
        };
      }
      return { status: 400, errorBody: { error: { message: 'wrap-up failed' } } };
    });
    mockServers.push(mock);

    const { server, client } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'FailWrapBot', description: 'test' });
    await client.sendPrompt({ agentId: agent.id, clientNonce: 'max-sl-fail', prompt: 'Do work' });
    await server.kernel.drainAgent(agent.id);

    const entries = server.db.getTranscriptTail(agent.id, undefined, 40).entries;
    const replies = entries
      .filter((e) => e.kind === 'send-message')
      .map((e) => String((e as { message?: { content?: string } }).message?.content ?? ''));
    expect(replies.some((r) => r.includes(createMaxStepsFallbackNotice(2)))).toBe(true);
    expect(consoleError).toHaveBeenCalled();
  });

  it('does not trigger wrap-up on a normal completion or an aborted turn', async () => {
    savedEnv.ROKBOT_MAX_STEPS = process.env.ROKBOT_MAX_STEPS;
    process.env.ROKBOT_MAX_STEPS = '2';
    const normalMock = await startMockLlm(() => ({ text: 'NORMAL_REPLY_DONE' }));
    mockServers.push(normalMock);
    const normal = await bootServer(normalMock.url);
    const { agent: normalBot } = await normal.client.createAgent({ name: 'NormalBot', description: 'test' });
    await normal.client.sendPrompt({ agentId: normalBot.id, clientNonce: 'normal-1', prompt: 'Say hi' });
    await normal.server.kernel.drainAgent(normalBot.id);
    expect(normalMock.calls.length).toBe(1);
    const normalEntries = normal.server.db.getTranscriptTail(normalBot.id, undefined, 20).entries;
    expect(
      normalEntries.some(
        (e) =>
          e.kind === 'send-message' &&
          String((e as { message?: { content?: string } }).message?.content ?? '').includes('NORMAL_REPLY_DONE'),
      ),
    ).toBe(true);
    expect(
      normalEntries.some(
        (e) =>
          e.kind === 'send-message' &&
          String((e as { message?: { content?: string } }).message?.content ?? '').includes(
            createMaxStepsFallbackNotice(2),
          ),
      ),
    ).toBe(false);

    const abortMock = await startMockLlm((body, idx) => {
      if (hasTools(body)) {
        return {
          delayMs: 300,
          toolCalls: [{ id: `tc-${idx}`, name: 'ListTrackedTasks', arguments: { nonce: `step-${idx}` } }],
        };
      }
      return { text: 'SHOULD_NOT_WRAP' };
    });
    mockServers.push(abortMock);
    const aborted = await bootServer(abortMock.url);
    const { agent: abortBot } = await aborted.client.createAgent({ name: 'AbortBot', description: 'test' });
    await aborted.client.sendPrompt({ agentId: abortBot.id, clientNonce: 'abort-1', prompt: 'Long task' });
    await waitFor(() => abortMock.calls.length >= 1);
    aborted.server.kernel.interruptAgentRun(abortBot.id);
    await aborted.server.kernel.drainAgent(abortBot.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(abortMock.calls.every((c) => hasTools(c))).toBe(true);
    const abortEntries = aborted.server.db.getTranscriptTail(abortBot.id, undefined, 30).entries;
    expect(
      abortEntries.some(
        (e) =>
          e.kind === 'send-message' &&
          String((e as { message?: { content?: string } }).message?.content ?? '').includes('SHOULD_NOT_WRAP'),
      ),
    ).toBe(false);
    const abortEnded = [...abortEntries].reverse().find((e) => e.kind === 'turn-ended') as
      | { status?: string }
      | undefined;
    expect(abortEnded?.status).toBe('interrupted');
  });

  it('executeSubagentLoop performs a tool-less wrap-up at maxSteps and uses an explicit fallback text', async () => {
    const mock = await startMockLlm((body, idx) => {
      if (hasTools(body)) {
        return {
          toolCalls: [{ id: `sub-tc-${idx}`, name: 'ListTrackedTasks', arguments: { nonce: `sub-${idx}` } }],
        };
      }
      return { text: 'SUBAGENT_WRAP_SUMMARY_OK' };
    });
    mockServers.push(mock);
    const { server, client, userId } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'SubagentParent', description: 'test' });
    const res = await server.kernel.runSubagent({
      parentAgentId: agent.id,
      conversationAgentId: agent.id,
      userId,
      prompt: 'Do subagent work',
      subagentType: 'generalPurpose',
      maxSteps: 2,
    });
    expect(res.ok).toBe(true);
    expect(res.result).toBe('SUBAGENT_WRAP_SUMMARY_OK');
    expect(mock.calls.filter((c) => hasTools(c)).length).toBe(2);
    expect(mock.calls.filter((c) => !hasTools(c)).length).toBe(1);
    const wrapReq = mock.calls.find((c) => !hasTools(c))!;
    expect(messageText(wrapReq.messages[wrapReq.messages.length - 1]!)).toContain('maximum tool-step limit');

    const emptyMock = await startMockLlm((body, idx) => {
      if (hasTools(body)) {
        return {
          toolCalls: [{ id: `sub-empty-${idx}`, name: 'ListTrackedTasks', arguments: { nonce: `sub-empty-${idx}` } }],
        };
      }
      return { text: '' };
    });
    mockServers.push(emptyMock);
    const emptyHost = await bootServer(emptyMock.url);
    const { agent: agent2 } = await emptyHost.client.createAgent({ name: 'SubagentParent2', description: 'test' });
    const res2 = await emptyHost.server.kernel.runSubagent({
      parentAgentId: agent2.id,
      conversationAgentId: agent2.id,
      userId: emptyHost.userId,
      prompt: 'Do subagent work',
      subagentType: 'generalPurpose',
      maxSteps: 2,
    });
    expect(res2.ok).toBe(true);
    expect(res2.result).toBe(createSubagentMaxStepsFallbackText(2));
  });
});

describe('Bug 2: deleting a running bot must not crash the host', () => {
  it('deleteAgents interrupts and deletes a running bot without FK errors or unhandledRejection', async () => {
    const mock = await startMockLlm((body, idx) => {
      if (messageText(body.messages[body.messages.length - 1] ?? { content: '' }).includes('healthy bot')) {
        return { text: 'HEALTHY_BOT_OK' };
      }
      return {
        delayMs: 300,
        toolCalls: [{ id: `del-tc-${idx}`, name: 'ListTrackedTasks', arguments: { nonce: `del-${idx}` } }],
      };
    });
    mockServers.push(mock);
    const { server, client } = await bootServer(mock.url);
    const { agent: victim } = await client.createAgent({ name: 'VictimBot', description: 'test' });
    const { agent: healthy } = await client.createAgent({ name: 'HealthyBot', description: 'test' });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await client.sendPrompt({ agentId: victim.id, clientNonce: 'victim-1', prompt: 'Long running task' });
      await waitFor(() => mock.calls.length >= 1);
      expect(server.kernel.isAgentBusy(victim.id)).toBe(true);
      const delRes = await client.deleteAgents([victim.id]);
      expect(delRes.deletedIds).toContain(victim.id);
      await server.kernel.drainAgent(victim.id);

      await client.sendPrompt({ agentId: healthy.id, clientNonce: 'healthy-1', prompt: 'Please answer, healthy bot' });
      await server.kernel.drainAgent(healthy.id);
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(server.db.getAgentRecord(victim.id)).toBeNull();
    const healthyEntries = server.db.getTranscriptTail(healthy.id, undefined, 20).entries;
    expect(
      healthyEntries.some(
        (e) =>
          e.kind === 'send-message' &&
          String((e as { message?: { content?: string } }).message?.content ?? '').includes('HEALTHY_BOT_OK'),
      ),
    ).toBe(true);
    expect(unhandled).toEqual([]);
    const errorTexts = consoleError.mock.calls.flat().map((v) => String(v));
    expect(errorTexts.some((t) => t.includes('SQLITE_CONSTRAINT_FOREIGNKEY'))).toBe(false);
  });

  it('guards executeTurn catch and turn-ended writes when the bot row disappears mid-turn', async () => {
    let serverRef: HostServer | undefined;
    let raceAgentId = '';
    const mock = await startMockLlm((body, idx) => {
      if (!hasTools(body)) return { text: 'WRAP_NOT_EXPECTED' };
      if (idx === 1 && serverRef && raceAgentId) {
        serverRef.db.deleteAgents([raceAgentId]);
      }
      return {
        toolCalls: [{ id: `race-tc-${idx}`, name: 'ListTrackedTasks', arguments: { nonce: `race-${idx}` } }],
      };
    });
    mockServers.push(mock);
    const { server, client } = await bootServer(mock.url);
    serverRef = server;
    const { agent } = await client.createAgent({ name: 'RaceBot', description: 'test' });
    raceAgentId = agent.id;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await client.sendPrompt({ agentId: agent.id, clientNonce: 'race-1', prompt: 'Run then vanish' });
      await waitFor(() => mock.calls.length >= 1);
      await server.kernel.drainAgent(agent.id);
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(server.db.getAgentRecord(agent.id)).toBeNull();
    expect(unhandled).toEqual([]);
    const errorTexts = consoleError.mock.calls.flat().map((v) => String(v));
    expect(errorTexts.some((t) => t.includes('SQLITE_CONSTRAINT_FOREIGNKEY'))).toBe(false);
  });

  it('accounts for FK foreign-key error detection helper', () => {
    expect(isAgentGoneForeignKeyError(new Error('SQLITE_CONSTRAINT_FOREIGNKEY: FOREIGN KEY constraint failed'))).toBe(true);
    expect(
      isAgentGoneForeignKeyError(Object.assign(new Error('foreign key'), { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })),
    ).toBe(true);
    expect(isAgentGoneForeignKeyError(new Error('other error'))).toBe(false);
    expect(isAgentGoneForeignKeyError(null)).toBe(false);
  });
});
