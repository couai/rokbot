import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TryCuaDriverClient } from '../src/box/trycua-driver-client.js';
import { CuaRelay } from '../src/kernel/cua-relay.js';
import { computeNextCronRunMs } from '../src/kernel/scheduler/cron.js';
import { SummaryStreams } from '../src/kernel/summary-streams.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { uuid } from '../src/util/ids.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface MockMessage {
  role?: string;
  content?: string;
  tool_call_id?: string;
  name?: string;
}

function startMockOpenAi(
  handler: (
    callIndex: number,
    body: { messages?: MockMessage[] },
  ) =>
    | {
        status?: number;
        errorBody?: Record<string, unknown>;
        text?: string;
        toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
      }
    | Promise<{
        status?: number;
        errorBody?: Record<string, unknown>;
        text?: string;
        toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
      }>,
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
      let parsedBody: { messages?: MockMessage[] } = {};
      try {
        parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsedBody;
      } catch {
        parsedBody = {};
      }
      const reply = await handler(++count, parsedBody);
      if (reply.status && reply.status >= 400) {
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply.errorBody ?? { error: { message: 'mock error' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (reply.toolCalls && reply.toolCalls.length > 0) {
        for (const [i, tc] of reply.toolCalls.entries()) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: i,
                        id: tc.id,
                        type: 'function',
                        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                      },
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
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: reply.text ?? 'done' }, finish_reason: 'stop' }],
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`));
  });
}

async function bootServer(opts?: { mockUrl?: string }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w62-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: !opts?.mockUrl,
    boxMode: 'host',
    hostBoxWorkspaceDir: path.join(dir, 'workspace'),
  });
  if (opts?.mockUrl) {
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: opts.mockUrl, apiKey: 'sk-mock-1234' }],
        profiles: [
          {
            id: 'prof-mock',
            name: 'MockM',
            providerId: 'p-mock',
            model: 'mock-model',
            contextWindowTokens: 200_000,
            summaryThresholdTokens: 150_000,
          },
        ],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
  }
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const admin1 = server.auth.setupFirstRun({
    username: 'admin1',
    displayName: 'Admin One',
    password: 'admin1-password-123',
  });
  const admin2 = server.auth.createUser({
    username: 'admin2',
    displayName: 'Admin Two',
    password: 'admin2-password-123',
    role: 'admin',
  });
  const alice = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'alice-password-123',
    role: 'member',
  });

  const adminLogin = async (username: string, password: string) => {
    const res = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  };

  const admin1Cookie = await adminLogin('admin1', 'admin1-password-123');
  const admin2Cookie = await adminLogin('admin2', 'admin2-password-123');
  const admin1Token = server.auth.login(
    { deviceName: 'Admin1Device', platform: 'desktop', username: 'admin1', password: 'admin1-password-123' },
    server.url,
  ).token;

  return { server, dir, admin1, admin2, alice, admin1Cookie, admin2Cookie, admin1Token };
}

async function waitFor<T>(read: () => T, done: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting; last value: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('Wave 62 Host Hardening (4 P1s + 6 P2s)', () => {
  it('P1 #1: enforces AUTOMATION_TOOL_DENY on parked sibling batch and threads role/automationRun into executeApprovedToolCall', async () => {
    const mockUrl = await startMockOpenAi((idx) => {
      if (idx > 1) {
        return { text: 'automation-finished' };
      }
      return {
        toolCalls: [
          { id: 'tc-box-1', name: 'box_exec', arguments: { command: 'echo hello-w62' } },
          { id: 'tc-deny-2', name: 'DeleteRoutine', arguments: { id: 'other-routine-id' } },
          { id: 'tc-ok-3', name: 'eval_math', arguments: { expression: '2 + 3' } },
        ],
      };
    });

    const { server, admin1 } = await bootServer({ mockUrl });
    server.db.setHostSettings(admin1.id, 'admin', { localToolPermission: 'ask' });

    const tools = (server.kernel as unknown as {
      tools: {
        execute: (
          agentId: string,
          userId: string,
          name: string,
          args: Record<string, unknown>,
          opts?: { role?: string; automationRun?: { runId: string; automationId: string } },
        ) => Promise<{ output: Record<string, unknown>; isError?: boolean }>;
      };
    }).tools;
    const origExec = tools.execute.bind(tools);
    const seenExecs: Array<{ name: string; role?: string; runId?: string }> = [];
    vi.spyOn(tools, 'execute').mockImplementation(async (agentId, userId, name, args, opts) => {
      seenExecs.push({ name, role: opts?.role, runId: opts?.automationRun?.runId });
      if (name === 'box_exec') {
        return { output: { stdout: 'ok', exitCode: 0 }, isError: false };
      }
      return origExec(agentId, userId, name, args, opts);
    });

    const otherAuto = server.scheduler.createAutomation('main', {
      name: 'Protected Routine',
      triggerType: 'manual',
      prompt: 'do not delete me',
    });
    const auto = server.scheduler.createAutomation('main', {
      name: 'Sibling Policy Routine',
      triggerType: 'manual',
      prompt: 'run tools',
      unattendedPolicy: 'ask',
    });

    const runPromise = server.scheduler.triggerNow('main', auto.id, undefined, 'manual');
    const pendingRow = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT entry_id FROM approvals WHERE agent_id = 'main' AND status = 'pending'")
          .get() as { entry_id: string } | undefined,
      (v) => v !== undefined,
    );

    await server.kernel.resolveApproval({ agentId: 'main', entryId: pendingRow!.entry_id, decision: 'allow' });
    await expect(runPromise).resolves.toBe(true);

    // Other routine was never deleted
    expect(server.scheduler.getAutomation('main', otherAuto.id)).not.toBeNull();
    // Denied parked sibling was blocked before tools.execute and emitted blockedByRolePolicy transcript result
    expect(seenExecs.some((e) => e.name === 'DeleteRoutine')).toBe(false);
    const boxExec = seenExecs.find((e) => e.name === 'box_exec');
    expect(boxExec?.role).toBe('automation');
    expect(boxExec?.runId).toBeTruthy();
    const mathExec = seenExecs.find((e) => e.name === 'eval_math');
    expect(mathExec?.role).toBe('automation');
    expect(mathExec?.runId).toBe(boxExec?.runId);

    const entries = server.db.getTranscriptTail('main', undefined, 50).entries;
    const deniedResult = entries.find(
      (e) =>
        e.kind === 'tool-result' &&
        (e as { toolCallId?: string }).toolCallId === 'tc-deny-2',
    ) as { isError?: boolean; output?: Record<string, unknown> } | undefined;
    expect(deniedResult?.isError).toBe(true);
    expect(deniedResult?.output).toEqual({
      error: 'Tool not available in automation runs',
      blockedByRolePolicy: true,
    });
  }, 20_000);

  it('P1 #2: notifies automationApprovalWaiters on run interruption instead of hanging until timeout', async () => {
    const mockUrl = await startMockOpenAi(() => ({
      toolCalls: [{ id: 'tc-int-1', name: 'box_exec', arguments: { command: 'touch /tmp/w62-interrupt' } }],
    }));

    const { server, admin1 } = await bootServer({ mockUrl });
    server.db.setHostSettings(admin1.id, 'admin', { localToolPermission: 'ask' });
    server.scheduler.setRunTimeoutMs(60_000);

    const auto = server.scheduler.createAutomation('main', {
      name: 'Interruptible Routine',
      triggerType: 'manual',
      prompt: 'request approval then wait',
      unattendedPolicy: 'ask',
    });

    const runPromise = server.scheduler.triggerNow('main', auto.id, undefined, 'manual');
    const pendingRow = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT entry_id FROM approvals WHERE agent_id = 'main' AND status = 'pending'")
          .get() as { entry_id: string } | undefined,
      (v) => v !== undefined,
    );

    const startedAt = Date.now();
    server.kernel.interruptAgentRun('main');
    await expect(runPromise).rejects.toThrow(/run_timeout: Routine run aborted while awaiting approval/);
    expect(Date.now() - startedAt).toBeLessThan(5_000);

    const rowAfter = server.db.db
      .prepare('SELECT status FROM approvals WHERE entry_id = ?')
      .get(pendingRow!.entry_id) as { status: string };
    expect(rowAfter.status).toBe('expired');
  }, 15_000);

  it('P1 #3: enforces userId ownership on /admin/api/computers and /admin/api/computers/:id/cua', async () => {
    const { server, admin1, admin2, alice, admin1Cookie } = await bootServer();

    server.cuaRelay.registerComputer({ id: 'comp-admin1', label: 'Admin1 Mac', platform: 'darwin', cuaEnabled: true }, admin1.id);
    server.cuaRelay.registerComputer({ id: 'comp-admin2', label: 'Admin2 Mac', platform: 'darwin', cuaEnabled: true }, admin2.id);
    server.cuaRelay.registerComputer({ id: 'comp-alice', label: 'Alice Mac', platform: 'darwin', cuaEnabled: true }, alice.id);
    server.cuaRelay.registerComputer({ id: 'comp-unowned', label: 'Shared Mac', platform: 'darwin', cuaEnabled: true });

    const headers1 = { Cookie: admin1Cookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' };

    const listRes = await fetch(`${server.url}/admin/api/computers`, { headers: { Cookie: admin1Cookie } });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { computers: Array<{ id: string }> };
    const listedIds = listJson.computers.map((c) => c.id);
    expect(listedIds).toContain('comp-admin1');
    expect(listedIds).toContain('comp-unowned');
    expect(listedIds).not.toContain('comp-admin2');
    expect(listedIds).not.toContain('comp-alice');

    // Other users' computers are forbidden on PATCH/PUT/DELETE and POST /cua
    for (const targetId of ['comp-alice', 'comp-admin2']) {
      const patchRes = await fetch(`${server.url}/admin/api/computers/${targetId}`, {
        method: 'PATCH',
        headers: headers1,
        body: JSON.stringify({ label: 'Hijacked' }),
      });
      expect(patchRes.status).toBe(403);

      const delRes = await fetch(`${server.url}/admin/api/computers/${targetId}`, {
        method: 'DELETE',
        headers: headers1,
      });
      expect(delRes.status).toBe(403);

      const cuaRes = await fetch(`${server.url}/admin/api/computers/${targetId}/cua`, {
        method: 'POST',
        headers: headers1,
        body: JSON.stringify({ action: 'screenshot' }),
      });
      expect(cuaRes.status).toBe(404);
    }

    // Own + unowned computers succeed
    const ownPatch = await fetch(`${server.url}/admin/api/computers/comp-admin1`, {
      method: 'PATCH',
      headers: headers1,
      body: JSON.stringify({ label: 'Admin1 Updated' }),
    });
    expect(ownPatch.status).toBe(200);

    const dispatchPromise = fetch(`${server.url}/admin/api/computers/comp-admin1/cua`, {
      method: 'POST',
      headers: headers1,
      body: JSON.stringify({ action: 'screenshot', timeoutMs: 5_000 }),
    });
    const pending = await waitFor(
      () => server.cuaRelay.pullPending('comp-admin1'),
      (cmds) => cmds.length === 1,
    );
    server.cuaRelay.submitResult('comp-admin1', pending[0]!.requestId, { ok: true, action: 'screenshot' });
    const ownCua = await dispatchPromise;
    expect(ownCua.status).toBe(200);

    const unownedDel = await fetch(`${server.url}/admin/api/computers/comp-unowned`, {
      method: 'DELETE',
      headers: headers1,
    });
    expect(unownedDel.status).toBe(200);
  });

  it('P1 #4: disconnects live MCP sessions on /local/devices/:id/revoke and /local/account/password (revokeOtherDevices)', async () => {
    const { server } = await bootServer();
    const devA = server.auth.login(
      { deviceName: 'DevA', platform: 'web', clientDeviceId: 'dev-a', username: 'alice', password: 'alice-password-123' },
      server.url,
    );
    const devB = server.auth.login(
      { deviceName: 'DevB', platform: 'desktop', clientDeviceId: 'dev-b', username: 'alice', password: 'alice-password-123' },
      server.url,
    );

    const initMcp = async (token: string) => {
      const res = await fetch(`${server.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }),
      });
      expect(res.status).toBe(200);
      return res.headers.get('mcp-session-id')!;
    };

    const mcpSessions = (server.mcp as unknown as { sessions: Map<string, unknown> }).sessions;
    const sidB = await initMcp(devB.token);
    expect(mcpSessions.has(sidB)).toBe(true);

    // Revoking devB removes its live MCP session immediately
    const revokeRes = await fetch(`${server.url}/local/devices/${encodeURIComponent(devB.deviceId)}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${devA.token}` },
    });
    expect(revokeRes.status).toBe(200);
    expect(mcpSessions.has(sidB)).toBe(false);

    // Login devC, establish live MCP session + SSE stream, then change password with revokeOtherDevices=true
    const devC = server.auth.login(
      { deviceName: 'DevC', platform: 'desktop', clientDeviceId: 'dev-c', username: 'alice', password: 'alice-password-123' },
      server.url,
    );
    const sidC = await initMcp(devC.token);
    const sidA = await initMcp(devA.token);
    expect(mcpSessions.has(sidC)).toBe(true);
    expect(mcpSessions.has(sidA)).toBe(true);

    const pwRes = await fetch(`${server.url}/local/account/password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${devA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: 'alice-password-123',
        newPassword: 'alice-new-password-456',
        revokeOtherDevices: true,
      }),
    });
    expect(pwRes.status).toBe(200);
    expect(mcpSessions.has(sidC)).toBe(false);
    expect(mcpSessions.has(sidA)).toBe(true);
  });

  it('P2 #1: hitl rokbot_ask_user sets awaitingUserResponse.kind = "user-form"', async () => {
    const { server, admin1Token } = await bootServer();

    const askRes = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${admin1Token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'rokbot_ask_user',
          arguments: { agentId: 'main', question: 'Proceed?', wait: false },
        },
      }),
    });
    expect(askRes.status).toBe(200);
    const awaiting = server.db.getAgentRecord('main')!.awaitingUserResponse as Record<string, unknown> | null;
    expect(awaiting).toMatchObject({ kind: 'user-form' });
    expect(awaiting).not.toHaveProperty('type');
  });

  it('P2 #2: turn-steps decrements turnState.stepIndex when steer pivots during overflow compaction', async () => {
    let callCount = 0;
    let releaseOverflowCompaction!: () => void;
    const compactionGate = new Promise<void>((resolve) => {
      releaseOverflowCompaction = resolve;
    });
    let compactionEntered!: () => void;
    const compactionEnteredPromise = new Promise<void>((resolve) => {
      compactionEntered = resolve;
    });

    const mockUrl = await startMockOpenAi(async (idx) => {
      callCount = idx;
      if (idx === 1) {
        return {
          status: 400,
          errorBody: { error: { message: 'prompt is too long: 150000 tokens > 128000 maximum', code: 'context_length_exceeded' } },
        };
      }
      return { text: `ok-after-pivot-${idx}` };
    });

    const { server, admin1 } = await bootServer({ mockUrl });

    // Seed enough transcript entries so overflow compaction invokes streamSummaryText
    for (let i = 0; i < 24; i++) {
      server.db.appendTranscriptEntry('main', {
        kind: 'message',
        id: `seed-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `history entry ${i} ${'x'.repeat(200)}`,
        timestampMs: Date.now() - (30 - i) * 1000,
      });
    }

    vi.spyOn(SummaryStreams.prototype, 'streamSummaryText').mockImplementation(async () => {
      compactionEntered();
      await compactionGate;
      return 'compacted summary';
    });

    const startSpanSpy = vi.spyOn(server.kernel.tracer, 'startSpan');

    const { accepted } = server.kernel.sendPrompt({
      agentId: 'main',
      userId: admin1.id,
      clientNonce: uuid(),
      prompt: 'trigger overflow',
    });
    expect(accepted).toBe(true);

    await compactionEnteredPromise;
    // Steer while tryOverflow is awaiting compaction -> sets pivoted = true
    server.kernel.steerActiveTurn('main', 'pivot prompt');
    releaseOverflowCompaction();
    await server.kernel.drainAgent('main');

    expect(callCount).toBe(2);
    const llmSteps = startSpanSpy.mock.calls
      .filter(([name]) => name === 'llm.step')
      .map(([, attrs]) => (attrs as { stepIndex?: number })?.stepIndex);
    // Step 0 failed with overflow + pivoted; decrementing stepIndex means the resumed step still runs at stepIndex 0 (not 1)
    expect(llmSteps).toEqual([0, 0]);
  });

  it('P2 #3: TryCuaDriverClient.callTool isolates per-call abort without disposing shared child process', async () => {
    const notifications: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const pendingReplies = new Map<number, (result: Record<string, unknown>) => void>();
    let killCount = 0;

    const fakeSpawn = ((_bin: string, _args: string[]) => {
      const proc = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => boolean;
      };
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => {
        killCount += 1;
        queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM'));
        return true;
      };
      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += String(chunk);
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
          if (msg.id === undefined) {
            notifications.push({ method: msg.method, params: msg.params });
          } else if (msg.method === 'initialize') {
            proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } })}\n`);
          } else if (msg.method === 'tools/list') {
            proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_windows' }] } })}\n`);
          } else if (msg.method === 'tools/call') {
            const reqId = msg.id;
            pendingReplies.set(reqId, (result) => {
              proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: reqId, result })}\n`);
            });
          }
        }
      });
      return proc as unknown as ReturnType<typeof spawn>;
    }) as unknown as typeof spawn;

    const client = new TryCuaDriverClient('/fake/cua-driver', { spawnImpl: fakeSpawn });
    cleanups.push(() => client.dispose());

    const ac1 = new AbortController();
    const call1 = client.callTool('list_windows', {}, { signal: ac1.signal });
    const call2 = client.callTool('list_windows', {});

    await waitFor(() => pendingReplies.size, (n) => n === 2);
    const [id1, id2] = Array.from(pendingReplies.keys());

    ac1.abort();
    await expect(call1).rejects.toMatchObject({ name: 'AbortError' });
    expect(killCount).toBe(0);
    expect(notifications.some((n) => n.method === 'notifications/cancelled' && n.params?.requestId === id1)).toBe(true);

    // Second concurrent call on the same shared child process still completes cleanly
    pendingReplies.get(id2!)!({ content: [{ type: 'text', text: 'windows-ok' }] });
    const res2 = await call2;
    expect(res2.ok).toBe(true);
    expect(res2.text).toBe('windows-ok');
  });

  it('P2 #4: CuaRelay.dispatchCommand fast-fails when target computer is offline or not cuaReady', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w62-cua-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const relay = new CuaRelay(db);

    relay.registerComputer({ id: 'desk-offline', label: 'Offline Mac', platform: 'darwin', cuaEnabled: true, cuaReady: true });
    db.db.prepare('UPDATE registered_computers SET connected = 0 WHERE id = ?').run('desk-offline');

    relay.registerComputer({ id: 'desk-unready', label: 'Unready Mac', platform: 'darwin', cuaEnabled: true, cuaReady: false });

    const t0 = Date.now();
    const offlineRes = await relay.dispatchCommand('desk-offline', 'screenshot', {}, 120_000);
    expect(offlineRes.ok).toBe(false);
    expect(offlineRes.durationMs).toBe(0);
    expect(offlineRes.error).toContain('offline');

    const unreadyRes = await relay.dispatchCommand('desk-unready', 'screenshot', {}, 120_000);
    expect(unreadyRes.ok).toBe(false);
    expect(unreadyRes.durationMs).toBe(0);
    expect(unreadyRes.error).toContain('not ready');
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('P2 #5: routes webhook vs cron/manual turns using explicit trigger metadata instead of prompt substring matching', async () => {
    const { server } = await bootServer();
    const sendPromptSpy = vi.spyOn(server.kernel, 'sendPrompt');
    const hiddenTurnSpy = vi.spyOn(server.kernel, 'runHiddenTurn');

    // A cron routine whose prompt happens to contain "[Inbound Webhook Payload]" must NOT be routed via sendPrompt
    const cronAuto = server.scheduler.createAutomation('main', {
      name: 'Docs Routine',
      triggerType: 'cron',
      cron: '0 9 * * *',
      prompt: 'Summarize the [Inbound Webhook Payload] schema.',
      enabled: true,
    });
    await server.scheduler.triggerNow('main', cronAuto.id, undefined, 'manual');
    expect(sendPromptSpy).not.toHaveBeenCalled();
    expect(hiddenTurnSpy).toHaveBeenCalledWith(
      'main',
      expect.any(String),
      'Summarize the [Inbound Webhook Payload] schema.',
      expect.objectContaining({
        role: 'automation',
        automationRun: expect.objectContaining({ trigger: 'manual' }),
      }),
    );

    // An actual inbound webhook request routes via sendPrompt with trigger: 'webhook' (even on empty JSON body)
    const hookAuto = server.scheduler.createAutomation('main', {
      name: 'Real Webhook',
      triggerType: 'webhook',
      prompt: 'Handle hook',
      enabled: true,
    });
    const cred = server.scheduler.getWebhookCredential('main', hookAuto.id)!;
    const whRes = await fetch(`${server.url}${cred.url}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cred.secret}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(whRes.status).toBe(200);
    expect(sendPromptSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'main',
        role: 'automation',
        automationRun: expect.objectContaining({ trigger: 'webhook' }),
      }),
    );
  });

  it('P2 #6: rejects unschedulable impossible cron dates instead of persisting next_run_at_ms = NULL', async () => {
    const { server, admin1Token } = await bootServer();

    expect(computeNextCronRunMs('0 0 30 2 *', Date.UTC(2026, 0, 1), 'UTC')).toBeNull();
    expect(computeNextCronRunMs('0 0 31 4 *', Date.UTC(2026, 0, 1), 'UTC')).toBeNull();

    // Direct scheduler.createAutomation rejects enabled impossible cron dates
    expect(() =>
      server.scheduler.createAutomation('main', {
        name: 'Feb 30',
        triggerType: 'cron',
        cron: '0 0 30 2 *',
        prompt: 'never runs',
        enabled: true,
      }),
    ).toThrow(/no upcoming run time/i);

    // HTTP POST /local/automations returns 400
    const badCreateRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: 'main',
        name: 'Apr 31',
        triggerType: 'cron',
        cron: '0 0 31 4 *',
        prompt: 'never runs',
        enabled: true,
      }),
    });
    expect(badCreateRes.status).toBe(400);

    // Disabled impossible cron can be created, but enabling it later via updateAutomation is rejected
    const disabled = server.scheduler.createAutomation('main', {
      name: 'Disabled Impossible',
      triggerType: 'cron',
      cron: '0 0 30 2 *',
      prompt: 'disabled',
      enabled: false,
    });
    expect(disabled.nextRunAtMs).toBeNull();
    expect(() =>
      server.scheduler.updateAutomation('main', disabled.id, { enabled: true }),
    ).toThrow(/no upcoming run time/i);

    // Updating a valid routine to an impossible cron is also rejected
    const valid = server.scheduler.createAutomation('main', {
      name: 'Valid Routine',
      triggerType: 'cron',
      cron: '0 9 * * *',
      prompt: 'runs daily',
      enabled: true,
    });
    expect(() =>
      server.scheduler.updateAutomation('main', valid.id, { cron: '0 0 31 2 *' }),
    ).toThrow(/no upcoming run time/i);
  });
});
