import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Read when the kernel modules load: keeps the real cards in this file short-lived.
vi.hoisted(() => {
  process.env.ROKBOT_APPROVAL_CARD_TTL_MS = '1500';
});

import { HostHttpClient } from '@rokbot/protocol';
import { APPROVAL_SWEEP_INTERVAL_MS, ApprovalExpirySweeper, type PendingApproval } from '../src/kernel/approval-expiry.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const SECOND = 1_000;

/* ---------------------------------------------------------------------------------------------- */
/* The sweeper on its own                                                                         */
/* ---------------------------------------------------------------------------------------------- */

function makeSweeper(pending: PendingApproval[] | (() => PendingApproval[]), failFor?: string) {
  const expired: Array<[string, string]> = [];
  const sweeper = new ApprovalExpirySweeper({
    listPending: () => (typeof pending === 'function' ? pending() : pending),
    expire: async (agentId, entryId) => {
      if (entryId === failFor) throw new Error('approval entry not found');
      expired.push([agentId, entryId]);
    },
  });
  return { sweeper, expired };
}

describe('ApprovalExpirySweeper', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('settles a card once its lifetime has passed, and only once', async () => {
    const { sweeper, expired } = makeSweeper([]);
    sweeper.schedule('bot', 'apr-1', Date.now() + 30 * SECOND);

    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(expired).toEqual([]);

    await vi.advanceTimersByTimeAsync(SECOND);
    expect(expired).toEqual([['bot', 'apr-1']]);

    await vi.advanceTimersByTimeAsync(5 * 60 * SECOND);
    expect(expired).toEqual([['bot', 'apr-1']]);
  });

  it('forgets a card that was settled some other way', async () => {
    const { sweeper, expired } = makeSweeper([]);
    sweeper.schedule('bot', 'apr-1', Date.now() + 30 * SECOND);
    sweeper.forget('bot', 'apr-1');

    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(expired).toEqual([]);
  });

  it('ignores a card without a usable deadline', async () => {
    const { sweeper, expired } = makeSweeper([]);
    sweeper.schedule('bot', 'apr-1', null);
    sweeper.schedule('bot', 'apr-2', undefined);
    sweeper.schedule('bot', 'apr-3', 0);
    sweeper.schedule('bot', 'apr-4', Number.NaN);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * SECOND);
    expect(expired).toEqual([]);
  });

  it('does not arm setTimeout when delay exceeds the 32-bit signed limit (~24.85 days)', async () => {
    const { sweeper, expired } = makeSweeper([]);
    sweeper.schedule('bot', 'apr-far', Date.now() + 30 * 24 * 60 * 60 * SECOND);

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(expired).toEqual([]);
  });

  it('sweeping settles overdue cards, arms the others and skips cards without a deadline', async () => {
    const now = Date.now();
    const { sweeper, expired } = makeSweeper([
      { agentId: 'a', entryId: 'overdue', expiresAtMs: now - SECOND },
      { agentId: 'a', entryId: 'later', expiresAtMs: now + 5 * SECOND },
      { agentId: 'b', entryId: 'no-deadline', expiresAtMs: null },
    ]);

    await sweeper.sweep();
    expect(expired).toEqual([['a', 'overdue']]);

    await vi.advanceTimersByTimeAsync(5 * SECOND + 500);
    expect(expired).toEqual([
      ['a', 'overdue'],
      ['a', 'later'],
    ]);
  });

  it('start() sweeps at once and then periodically; stop() clears every timer', async () => {
    let pending: PendingApproval[] = [{ agentId: 'a', entryId: 'before-start', expiresAtMs: Date.now() - SECOND }];
    const { sweeper, expired } = makeSweeper(() => pending);
    sweeper.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(expired).toEqual([['a', 'before-start']]);

    // A card whose own timer was lost, as after a restart, is caught by the periodic sweep.
    pending = [{ agentId: 'a', entryId: 'lost-timer', expiresAtMs: Date.now() - SECOND }];
    await vi.advanceTimersByTimeAsync(APPROVAL_SWEEP_INTERVAL_MS);
    expect(expired).toEqual([
      ['a', 'before-start'],
      ['a', 'lost-timer'],
    ]);

    sweeper.schedule('a', 'armed-before-stop', Date.now() + SECOND);
    sweeper.stop();
    pending = [{ agentId: 'a', entryId: 'after-stop', expiresAtMs: Date.now() - SECOND }];
    await vi.advanceTimersByTimeAsync(10 * APPROVAL_SWEEP_INTERVAL_MS);
    expect(expired).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps going when settling one card fails', async () => {
    const now = Date.now();
    const { sweeper, expired } = makeSweeper(
      [
        { agentId: 'a', entryId: 'gone', expiresAtMs: now - SECOND },
        { agentId: 'a', entryId: 'overdue', expiresAtMs: now - SECOND },
      ],
      'gone',
    );

    await expect(sweeper.sweep()).resolves.toBeUndefined();
    expect(expired).toEqual([['a', 'overdue']]);

    sweeper.schedule('a', 'gone', Date.now() + SECOND);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(expired).toEqual([['a', 'overdue']]);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* With the real kernel                                                                            */
/* ---------------------------------------------------------------------------------------------- */

const servers: HostServer[] = [];
const httpServers: http.Server[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(httpServers.splice(0).map((srv) => new Promise<void>((r) => srv.close(() => r()))));
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function startMockOpenAi(
  handler: (
    callIndex: number,
    body: { messages?: Array<{ role?: string; content?: string }> },
  ) => { toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }> },
) {
  let count = 0;
  return new Promise<string>((resolve) => {
    const srv = http.createServer(async (req, res) => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      let parsedBody: { messages?: Array<{ role?: string; content?: string }> } = {};
      try {
        parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsedBody;
      } catch {
        parsedBody = {};
      }
      const reply = handler(++count, parsedBody);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (reply.toolCalls) {
        for (const [i, tc] of reply.toolCalls.entries()) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      { index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.arguments) } },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
        }
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    httpServers.push(srv);
    srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`));
  });
}

/** A server with the mock model configured; `start()` starts it, so data can be seeded first. */
function bootServer(mockUrl: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-approval-expiry-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Test' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-mock-1234' }],
      profiles: [
        { id: 'prof-mock', name: 'MockM', providerId: 'p-mock', model: 'mock-model', contextWindowTokens: 200_000, summaryThresholdTokens: 150_000 },
      ],
      defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  return {
    server,
    adminId: admin.id,
    start: () => server.start(false),
    client: () => new HostHttpClient({ baseUrl: server.url, token }),
  };
}

async function waitFor<T>(read: () => T, done: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting; last value: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const approvalRow = (server: HostServer, entryId: string) =>
  server.db.db.prepare('SELECT status FROM approvals WHERE entry_id = ?').get(entryId) as { status: string } | undefined;

/** Status of a card whichever container it is in (`approval`, `ask`, `challenge`, `credentialRequest`). */
const cardStatus = (server: HostServer, agentId: string, entryId: string): string | null => {
  const message = (server.db.getTranscriptEntry(agentId, entryId) as { message?: Record<string, unknown> } | null)
    ?.message;
  const box = (message?.approval ?? message?.ask ?? message?.challenge ?? message?.credentialRequest) as
    | { status?: string }
    | undefined;
  return box?.status ?? null;
};

/** Writes a waiting card the way the kernel does, for cards that already exist when the Host starts. */
function seedWaitingCard(server: HostServer, entryId: string, expiresAtMs: number): void {
  const now = Date.now();
  server.db.appendTranscriptEntry('main', {
    id: entryId,
    kind: 'send-message',
    streaming: false,
    requestId: `rq-${entryId}`,
    message: {
      type: 'auto-review-approval',
      title: 'Run a command',
      approval: {
        requestId: `rq-${entryId}`,
        toolName: 'box_exec',
        title: 'Run a command',
        subtitle: 'Requires approval',
        command: 'rm -rf /tmp/demo-test-dir',
        reason: 'High-risk command',
        status: 'pending',
        expiresAtMs,
      },
    },
    timestampMs: now,
  });
  server.db.db
    .prepare(
      `INSERT INTO approvals (id, agent_id, entry_id, approval_type, tool_name, action_signature, tool_args_json, status, expires_at_ms, created_at_ms)
       VALUES (?, 'main', ?, 'auto-review-approval', 'box_exec', 'sig', '{}', 'pending', ?, ?)`,
    )
    .run(`apr-row-${entryId}`, entryId, expiresAtMs, now);
  server.db.updateAgentFields('main', { awaitingUserResponse: { kind: 'approval', entryId } });
}

describe('approval card expiry in the kernel', () => {
  it('expires a card on its own: nothing runs, the card reads expired and the agent stops waiting', async () => {
    const mockUrl = await startMockOpenAi(() => ({
      toolCalls: [{ id: 'tc-apr', name: 'box_exec', arguments: { command: 'rm -rf /tmp/demo-test-dir' } }],
    }));
    const { server, adminId, start, client } = bootServer(mockUrl);
    await start();
    server.db.setHostSettings(adminId, 'admin', { localToolPermission: 'ask' });

    await client().sendPrompt({ agentId: 'main', clientNonce: 'apr-expiry-1', prompt: 'Delete the demo test directory' });
    const row = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT entry_id, expires_at_ms FROM approvals WHERE status = 'pending'")
          .get() as { entry_id: string; expires_at_ms: number } | undefined,
      (value) => value !== undefined,
    );
    expect(row!.expires_at_ms - Date.now()).toBeLessThanOrEqual(1_500);
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toEqual({ kind: 'approval', entryId: row!.entry_id });
    expect(cardStatus(server, 'main', row!.entry_id)).toBe('pending');

    await waitFor(() => approvalRow(server, row!.entry_id)?.status, (status) => status === 'expired');

    expect(cardStatus(server, 'main', row!.entry_id)).toBe('expired');
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toBeNull();
    // The paused action was never carried out.
    const tail = server.db.getTranscriptTail('main', undefined, 100).entries;
    expect(tail.some((e) => e.kind === 'tool-result')).toBe(false);
    expect(tail.some((e) => e.kind === 'tool-call' && e.name === 'box_exec')).toBe(false);
  });

  it('settles cards that expired while the Host was down, and leaves a card that is still valid alone', async () => {
    const { server, start } = bootServer('http://127.0.0.1:9/v1');
    seedWaitingCard(server, 'apr-overdue', Date.now() - 60 * SECOND);
    seedWaitingCard(server, 'apr-valid', Date.now() + 24 * 60 * 60 * SECOND);
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toEqual({
      kind: 'approval',
      entryId: 'apr-valid',
    });

    await start();

    expect(approvalRow(server, 'apr-overdue')?.status).toBe('expired');
    expect(cardStatus(server, 'main', 'apr-overdue')).toBe('expired');
    expect(approvalRow(server, 'apr-valid')?.status).toBe('pending');
    expect(cardStatus(server, 'main', 'apr-valid')).toBe('pending');
    // The agent still waits on its valid card.
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toEqual({
      kind: 'approval',
      entryId: 'apr-valid',
    });
  });

  it('keeps "expire" an internal decision', async () => {
    const { server, start } = bootServer('http://127.0.0.1:9/v1');
    await start();
    seedWaitingCard(server, 'apr-rpc', Date.now() + 24 * 60 * 60 * SECOND);
    const admin = server.db.getUserByUsername('admin')!;
    const rpcCtx = {
      user: admin,
      hasAdminStepUp: true,
      tokenId: 'test',
      deviceId: 'test',
      scopes: [] as string[],
      expiresAtMs: Date.now() + 60_000,
    };

    await expect(
      server.rpc.dispatch('resolveApproval', { agentId: 'main', entryId: 'apr-rpc', decision: 'expire' }, rpcCtx, {
        headers: {},
      } as never),
    ).rejects.toThrow(/must be allow\|allow-once\|deny\|always/);
    expect(approvalRow(server, 'apr-rpc')?.status).toBe('pending');
  });

  it('refuses premature internal decision "expire" before expiresAtMs is reached', async () => {
    const { server, start } = bootServer('http://127.0.0.1:9/v1');
    await start();
    seedWaitingCard(server, 'apr-not-due', Date.now() + 24 * 60 * 60 * SECOND);

    await server.kernel.resolveApproval({ agentId: 'main', entryId: 'apr-not-due', decision: 'expire' });

    expect(approvalRow(server, 'apr-not-due')?.status).toBe('pending');
    expect(cardStatus(server, 'main', 'apr-not-due')).toBe('pending');
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toEqual({
      kind: 'approval',
      entryId: 'apr-not-due',
    });
  });

  it('appends a continuation user prompt after tool results when resuming an approved tool call', async () => {
    const capturedBodies: Array<{ messages?: Array<{ role?: string; content?: string }> }> = [];
    const mockUrl = await startMockOpenAi((callIndex, body) => {
      capturedBodies.push(body);
      if (callIndex === 1) {
        return {
          toolCalls: [{ id: 'tc-cont', name: 'box_exec', arguments: { command: 'rm -rf /tmp/demo-test-dir' } }],
        };
      }
      return {};
    });
    const { server, adminId, start, client } = bootServer(mockUrl);
    await start();
    server.db.setHostSettings(adminId, 'admin', { localToolPermission: 'ask' });

    await client().sendPrompt({ agentId: 'main', clientNonce: 'apr-cont-1', prompt: 'Delete the demo test directory' });
    const row = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT entry_id FROM approvals WHERE status = 'pending'")
          .get() as { entry_id: string } | undefined,
      (value) => value !== undefined,
    );

    await server.kernel.resolveApproval({ agentId: 'main', entryId: row!.entry_id, decision: 'allow-once' });
    await server.kernel.drainAgent('main');
    await waitFor(() => capturedBodies.length, (len) => len >= 2);

    expect(cardStatus(server, 'main', row!.entry_id)).toBe('approved');
    const resumeMsgs = capturedBodies[1]!.messages ?? [];
    const toolIdx = resumeMsgs.findIndex((m) => m.role === 'tool');
    expect(toolIdx).toBeGreaterThanOrEqual(0);
    const lastMsg = resumeMsgs[resumeMsgs.length - 1];
    expect(lastMsg?.role).toBe('user');
    expect(String(lastMsg?.content ?? '')).toContain('[System: Continue');
    expect(resumeMsgs.length - 1).toBeGreaterThan(toolIdx);
  });
});
