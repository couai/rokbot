import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CuaRelay } from '../src/kernel/cua-relay.js';
import type { LlmProvider, StreamEvent } from '../src/kernel/providers/types.js';
import { ProviderError } from '../src/kernel/providers/types.js';
import { streamWithFallback } from '../src/kernel/router/stream.js';
import type { ResolvedCandidate } from '../src/kernel/router/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase, type AgentRecord } from '../src/storage/db.js';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w63-'));
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: !opts?.mockUrl,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
    hostBoxGuiEnabled: false,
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

  return { server, dir, wsDir, admin1, admin2, alice, admin1Cookie, admin2Cookie, admin1Token };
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

async function connectVoiceWs(websocketUrl: string, clientSecret: string): Promise<{
  ws: WebSocket;
  closedPromise: Promise<{ code: number; reason: string }>;
}> {
  const ws = new WebSocket(websocketUrl, ['realtime', `xai-client-secret.${clientSecret}`]);
  const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, closedPromise };
}

describe('Wave 63 Host Hardening (2 P1s + 3 P2s)', () => {
  it('P1 #1: scopes computer enumeration on overview routes and enforces ownership on remote update apply', async () => {
    const { server, admin1, admin2, alice, admin1Cookie, admin1Token } = await bootServer();

    server.cuaRelay.registerComputer({ id: 'comp-a1', label: 'A1 Mac', platform: 'darwin', appVersion: '1.0.0' }, admin1.id);
    server.cuaRelay.registerComputer({ id: 'comp-a2', label: 'A2 Mac', platform: 'darwin', appVersion: '1.0.0' }, admin2.id);
    server.cuaRelay.registerComputer({ id: 'comp-alice', label: 'Alice Mac', platform: 'darwin', appVersion: '1.0.0' }, alice.id);
    server.cuaRelay.registerComputer({ id: 'comp-unowned', label: 'Shared Mac', platform: 'darwin', appVersion: '1.0.0' });

    // GET /admin/api/overview only lists admin1's + unowned computers
    const adminOvRes = await fetch(`${server.url}/admin/api/overview`, {
      headers: { Cookie: admin1Cookie },
    });
    expect(adminOvRes.status).toBe(200);
    const adminOv = (await adminOvRes.json()) as { computers: Array<{ id: string }>; connectedDesktopsCount: number };
    const adminOvIds = adminOv.computers.map((c) => c.id);
    expect(adminOvIds).toContain('comp-a1');
    expect(adminOvIds).toContain('comp-unowned');
    expect(adminOvIds).not.toContain('comp-a2');
    expect(adminOvIds).not.toContain('comp-alice');
    expect(adminOv.connectedDesktopsCount).toBe(2);

    // GET /admin/api/updates/overview only lists admin1's + unowned computers
    const adminUpdOvRes = await fetch(`${server.url}/admin/api/updates/overview`, {
      headers: { Cookie: admin1Cookie },
    });
    expect(adminUpdOvRes.status).toBe(200);
    const adminUpdOv = (await adminUpdOvRes.json()) as { computers: Array<{ id: string }> };
    const adminUpdIds = adminUpdOv.computers.map((c) => c.id);
    expect(adminUpdIds).toContain('comp-a1');
    expect(adminUpdIds).toContain('comp-unowned');
    expect(adminUpdIds).not.toContain('comp-a2');
    expect(adminUpdIds).not.toContain('comp-alice');

    // GET /local/updates/overview only lists admin1's + unowned computers
    const localUpdOvRes = await fetch(`${server.url}/local/updates/overview`, {
      headers: { Authorization: `Bearer ${admin1Token}` },
    });
    expect(localUpdOvRes.status).toBe(200);
    const localUpdOv = (await localUpdOvRes.json()) as { computers: Array<{ id: string }> };
    const localUpdIds = localUpdOv.computers.map((c) => c.id);
    expect(localUpdIds).toContain('comp-a1');
    expect(localUpdIds).toContain('comp-unowned');
    expect(localUpdIds).not.toContain('comp-a2');
    expect(localUpdIds).not.toContain('comp-alice');

    // POST /local/updates/computers/:id/apply blocks cross-user computers (403)
    for (const forbiddenId of ['comp-a2', 'comp-alice']) {
      const applyRes = await fetch(`${server.url}/local/updates/computers/${forbiddenId}/apply`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetVersion: '2.0.0' }),
      });
      expect(applyRes.status).toBe(403);
      expect(server.cuaRelay.getPendingComputerUpdateCommand(forbiddenId)).toBeNull();
    }

    // Own and unowned computers succeed
    for (const allowedId of ['comp-a1', 'comp-unowned']) {
      const applyRes = await fetch(`${server.url}/local/updates/computers/${allowedId}/apply`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetVersion: '2.0.0' }),
      });
      expect(applyRes.status).toBe(200);
      expect(server.cuaRelay.getPendingComputerUpdateCommand(allowedId)?.targetVersion).toBe('2.0.0');
    }

    // Direct CuaRelay.queueComputerUpdateCommand enforces caller ownership
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w63-cua-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const relay = new CuaRelay(db);
    relay.registerComputer({ id: 'c-u1', label: 'U1', platform: 'darwin' }, 'u1');
    relay.registerComputer({ id: 'c-u2', label: 'U2', platform: 'darwin' }, 'u2');
    relay.registerComputer({ id: 'c-unowned', label: 'Shared', platform: 'darwin' });

    expect(() =>
      relay.queueComputerUpdateCommand('c-u2', {
        requestedBy: 'u1',
        caller: { userId: 'u1', role: 'admin' },
      }),
    ).toThrow(/Access denied/i);

    expect(() =>
      relay.queueComputerUpdateCommand('c-unowned', {
        requestedBy: 'u1',
        caller: { userId: 'u1', role: 'member' },
      }),
    ).toThrow(/Access denied/i);

    expect(() =>
      relay.queueComputerUpdateCommand('c-u2', {
        requestedBy: 'u1',
        caller: { userId: 'u1', role: 'member' },
      }),
    ).toThrow(/Access denied/i);

    const okMember = relay.queueComputerUpdateCommand('c-u1', {
      requestedBy: 'u1',
      targetVersion: '3.0.0',
      caller: { userId: 'u1', role: 'member' },
    });
    expect(okMember.command.targetVersion).toBe('3.0.0');
  });

  it('P1 #2: disconnects live MCP SSE/sessions & Voice WS on /local/device/revoke, /web/api/logout, and /web/api/change-password', async () => {
    const { server, alice } = await bootServer();

    const initMcpSession = async (headers: Record<string, string>) => {
      const res = await fetch(`${server.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'w63', version: '1.0' } },
        }),
      });
      expect(res.status).toBe(200);
      await res.body?.cancel();
      return res.headers.get('mcp-session-id')!;
    };

    const openMcpSse = async (headers: Record<string, string>, sessionId: string) => {
      const controller = new AbortController();
      const res = await fetch(`${server.url}/mcp`, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'mcp-session-id': sessionId,
          ...headers,
        },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const closedPromise = (async () => {
        try {
          for (;;) {
            const { done } = await reader.read();
            if (done) return true;
          }
        } catch {
          return true;
        }
      })();
      return { closedPromise, abort: () => controller.abort() };
    };

    const mcpSessions = (server.mcp as unknown as { sessions: Map<string, unknown> }).sessions;

    // 1. POST /local/device/revoke disconnects MCP session + SSE stream (and voice)
    const devSelf = server.auth.login(
      { deviceName: 'SelfDev', platform: 'desktop', clientDeviceId: 'w63-self', username: 'alice', password: 'alice-password-123' },
      server.url,
    );
    const sidSelf = await initMcpSession({ Authorization: `Bearer ${devSelf.token}` });
    const sseSelf = await openMcpSse({ Authorization: `Bearer ${devSelf.token}` }, sidSelf);
    expect(mcpSessions.has(sidSelf)).toBe(true);

    const revSelfRes = await fetch(`${server.url}/local/device/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${devSelf.token}` },
    });
    expect(revSelfRes.status).toBe(200);
    expect(mcpSessions.has(sidSelf)).toBe(false);
    await expect(sseSelf.closedPromise).resolves.toBe(true);

    // 2. POST /web/api/logout disconnects Voice WS + MCP session + MCP SSE stream
    const webLoginRes = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceName: 'WebBrowser',
        platform: 'web',
        clientDeviceId: 'w63-web-1',
        username: 'alice',
        password: 'alice-password-123',
      }),
    });
    expect(webLoginRes.status).toBe(201);
    const webLoginJson = (await webLoginRes.json()) as { deviceId: string; token: string };
    const webCookie = (webLoginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    const aliceAgent = server.db.listOwnedAgentRecords(alice.id)[0]!;
    const aliceAgent2: AgentRecord = {
      ...aliceAgent,
      id: 'alice-agent-2',
      name: 'Alice Bot 2',
    };
    server.db.insertAgent(aliceAgent2);
    const voiceWeb = server.voice.createSession({
      agentId: aliceAgent.id,
      userId: alice.id,
      deviceId: webLoginJson.deviceId,
      origin: server.url,
    });
    const voiceWebConn = await connectVoiceWs(voiceWeb.websocketUrl, voiceWeb.clientSecret);
    expect(voiceWebConn.ws.readyState).toBe(WebSocket.OPEN);
    const sidWeb = await initMcpSession({ Authorization: `Bearer ${webLoginJson.token}` });
    const sseWeb = await openMcpSse({ Authorization: `Bearer ${webLoginJson.token}` }, sidWeb);
    expect(mcpSessions.has(sidWeb)).toBe(true);

    const logoutRes = await fetch(`${server.url}/web/api/logout`, {
      method: 'POST',
      headers: { Cookie: webCookie, 'x-rokbot-web': '1' },
    });
    expect(logoutRes.status).toBe(200);
    expect((await voiceWebConn.closedPromise).code).toBe(4001);
    expect(mcpSessions.has(sidWeb)).toBe(false);
    await expect(sseWeb.closedPromise).resolves.toBe(true);

    // 3. POST /web/api/change-password with revokeOtherDevices=true disconnects other devices' Voice WS + MCP SSE/sessions while keeping current device
    const devKeep = server.auth.login(
      { deviceName: 'KeepDev', platform: 'desktop', clientDeviceId: 'w63-keep', username: 'alice', password: 'alice-password-123' },
      server.url,
    );
    const devOther = server.auth.login(
      { deviceName: 'OtherDev', platform: 'android', clientDeviceId: 'w63-other', username: 'alice', password: 'alice-password-123' },
      server.url,
    );

    const voiceKeep = server.voice.createSession({
      agentId: aliceAgent.id,
      userId: alice.id,
      deviceId: devKeep.deviceId,
      origin: server.url,
    });
    const voiceOther = server.voice.createSession({
      agentId: aliceAgent2.id,
      userId: alice.id,
      deviceId: devOther.deviceId,
      origin: server.url,
    });
    const voiceKeepConn = await connectVoiceWs(voiceKeep.websocketUrl, voiceKeep.clientSecret);
    const voiceOtherConn = await connectVoiceWs(voiceOther.websocketUrl, voiceOther.clientSecret);
    expect(voiceKeepConn.ws.readyState).toBe(WebSocket.OPEN);
    expect(voiceOtherConn.ws.readyState).toBe(WebSocket.OPEN);

    const sidKeep = await initMcpSession({ Authorization: `Bearer ${devKeep.token}` });
    const sidOther = await initMcpSession({ Authorization: `Bearer ${devOther.token}` });
    const sseOther = await openMcpSse({ Authorization: `Bearer ${devOther.token}` }, sidOther);

    const chpwRes = await fetch(`${server.url}/web/api/change-password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${devKeep.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: 'alice-password-123',
        newPassword: 'alice-password-456',
        revokeOtherDevices: true,
      }),
    });
    expect(chpwRes.status).toBe(200);
    expect((await voiceOtherConn.closedPromise).code).toBe(4001);
    expect(voiceKeepConn.ws.readyState).toBe(WebSocket.OPEN);
    expect(mcpSessions.has(sidOther)).toBe(false);
    expect(mcpSessions.has(sidKeep)).toBe(true);
    await expect(sseOther.closedPromise).resolves.toBe(true);

    voiceKeepConn.ws.close();
  });

  it('P2 #1: parkApprovalCard shares pointsToOtherPendingCard guard, webhooks, activity-inbox, and notification/push dispatch', async () => {
    const mockUrl = await startMockOpenAi((idx) => {
      if (idx > 1) return { text: 'all-approved' };
      return {
        toolCalls: [
          { id: 'tc-apr-1', name: 'box_exec', arguments: { command: 'echo first-step' } },
          { id: 'tc-apr-2', name: 'box_exec', arguments: { command: 'echo second-step' } },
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
        ) => Promise<{ output: Record<string, unknown>; isError?: boolean }>;
      };
    }).tools;
    const origExec = tools.execute.bind(tools);
    vi.spyOn(tools, 'execute').mockImplementation(async (agentId, userId, name, args) => {
      if (name === 'box_exec') {
        return { output: { stdout: 'ok', exitCode: 0 }, isError: false };
      }
      return origExec(agentId, userId, name, args);
    });

    const webhookEvents: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
    const webhooks = (server.kernel as unknown as {
      webhooks: { emitWebhookEvent: (agentId: string, eventType: string, payload: Record<string, unknown>) => void };
    }).webhooks;
    vi.spyOn(webhooks, 'emitWebhookEvent').mockImplementation((_agentId, eventType, payload) => {
      webhookEvents.push({ eventType, payload });
    });

    const pushCalls: Array<{ userId: string; title: string; notificationId?: string }> = [];
    vi.spyOn(server.push, 'dispatchToUserDevices').mockImplementation(async (userId, payload) => {
      pushCalls.push({ userId, title: payload.title, notificationId: payload.notificationId });
      return [];
    });

    const activityBusEvents: Array<Record<string, unknown>> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, scope) => {
      if (channel === 'activity-inbox') {
        activityBusEvents.push(payload as Record<string, unknown>);
      }
      return origPublish(channel, payload, scope);
    });

    const { accepted } = server.kernel.sendPrompt({
      agentId: 'main',
      userId: admin1.id,
      clientNonce: uuid(),
      prompt: 'run two commands',
    });
    expect(accepted).toBe(true);

    const card1 = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT entry_id FROM approvals WHERE agent_id = 'main' AND status = 'pending'")
          .get() as { entry_id: string } | undefined,
      (v) => v !== undefined,
    );

    const webhookCountBefore = webhookEvents.length;
    const pushCountBefore = pushCalls.length;
    const listInbox = () =>
      server.db.db
        .prepare('SELECT id, kind, payload_json FROM activity_inbox WHERE user_id = ? ORDER BY created_at_ms DESC')
        .all(admin1.id) as Array<{ id: string; kind: string; payload_json: string }>;
    const activityBefore = listInbox().length;
    const notifsBefore = (
      server.db.db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ?').get(admin1.id) as { c: number }
    ).c;

    // Resolving card 1 parks card 2 via parkApprovalCard
    await server.kernel.resolveApproval({ agentId: 'main', entryId: card1!.entry_id, decision: 'allow' });

    const card2 = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT entry_id FROM approvals WHERE agent_id = 'main' AND status = 'pending' AND entry_id != ?")
          .get(card1!.entry_id) as { entry_id: string } | undefined,
      (v) => v !== undefined,
    );

    // parkApprovalCard must have emitted webhook, activity-inbox, notification, and push for card 2
    const parkedWebhooks = webhookEvents.slice(webhookCountBefore).filter((e) => e.eventType === 'approval.requested');
    expect(parkedWebhooks).toHaveLength(1);
    expect(parkedWebhooks[0]!.payload.entryId).toBe(card2!.entry_id);

    const activityAfter = listInbox();
    expect(activityAfter.length).toBe(activityBefore + 1);
    expect(activityAfter[0]!.kind).toBe('approval-needed');
    expect((JSON.parse(activityAfter[0]!.payload_json) as { entryId?: string }).entryId).toBe(card2!.entry_id);
    expect(activityBusEvents.some((e) => e.action === 'created' && e.itemId === activityAfter[0]!.id)).toBe(true);

    const notifsAfter = (
      server.db.db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ?').get(admin1.id) as { c: number }
    ).c;
    expect(notifsAfter).toBe(notifsBefore + 1);
    expect(pushCalls.length).toBe(pushCountBefore + 1);

    // Verify pointsToOtherPendingCard guard inside parkApprovalCard directly:
    // While card2 is still pending and pointed to by awaitingUserResponse, parking another card must not overwrite awaitingUserResponse
    const approvals = (server.kernel as unknown as {
      approvals: {
        parkApprovalCard: (p: Record<string, unknown>) => void;
      };
    }).approvals;
    const mainRec = server.db.getAgentRecord('main')!;
    approvals.parkApprovalCard({
      agent: mainRec,
      requestId: 'req-guard-test',
      journalTurnId: 'turn-guard-test',
      speakerId: 'main',
      userId: admin1.id,
      toolCallId: 'tc-guard-test',
      toolName: 'box_exec',
      args: { command: 'echo guarded' },
      review: { required: true, approvalType: 'local-tool-permission', actionSignature: 'sig-guard', reason: 'guard test' },
      nextParked: null,
    });
    const awaitingAfter = server.db.getAgentRecord('main')!.awaitingUserResponse as { kind?: string; entryId?: string };
    expect(awaitingAfter).toEqual({ kind: 'approval', entryId: card2!.entry_id });

    // Clean up pending cards
    await server.kernel.resolveApproval({ agentId: 'main', entryId: card2!.entry_id, decision: 'deny' });
    const card3 = server.db.db
      .prepare("SELECT entry_id FROM approvals WHERE agent_id = 'main' AND status = 'pending'")
      .get() as { entry_id: string } | undefined;
    if (card3) {
      await server.kernel.resolveApproval({ agentId: 'main', entryId: card3.entry_id, decision: 'deny' });
    }
    await server.kernel.drainAgent('main');
  }, 20_000);

  it('P2 #2: box_grep honors AbortSignal (pre-aborted & client.exec) and box_mkdir blocks forbidden paths', async () => {
    const { server, admin1, wsDir } = await bootServer();
    server.db.setHostSettings(admin1.id, 'admin', { localToolPermission: 'always' });
    fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'needle\n', 'utf8');

    const client = server.kernel.boxManager.getClientForAgent('main', admin1.id)!;
    const mkdirSpy = vi.spyOn(client, 'mkdir');

    // 1. box_mkdir blocks forbidden hidden segments before calling client.mkdir
    for (const forbiddenDir of ['.ssh', '/workspace/.aws/keys', '.env.local', 'sub/../.ssh']) {
      const res = await server.kernel.tools.execute('main', admin1.id, 'box_mkdir', { path: forbiddenDir });
      expect(res.isError).toBe(true);
      expect((res.output as { error?: string }).error).toMatch(/forbidden path is blocked in box_mkdir/i);
    }
    expect(mkdirSpy).not.toHaveBeenCalled();

    // Allowed directory proceeds normally
    const okMkdir = await server.kernel.tools.execute('main', admin1.id, 'box_mkdir', { path: 'safe-subdir' });
    expect(okMkdir.isError).toBeFalsy();
    expect(mkdirSpy).toHaveBeenCalledTimes(1);

    // 2. box_grep throws immediately when signal is already aborted
    const preAborted = new AbortController();
    preAborted.abort();
    const execSpy = vi.spyOn(client, 'exec');
    await expect(
      server.kernel.tools.execute(
        'main',
        admin1.id,
        'box_grep',
        { pattern: 'needle', path: 'hello.txt' },
        { signal: preAborted.signal },
      ),
    ).rejects.toThrow(/abort/i);
    expect(execSpy).not.toHaveBeenCalled();

    // 3. box_grep passes signal into client.exec fallback (e.g. glob syntax unsupported by local matcher) and propagates AbortError
    const midAbort = new AbortController();
    let seenSignal: AbortSignal | undefined;
    let wasAbortedInsideExec: boolean | undefined;
    execSpy.mockImplementationOnce(async (_req, signal) => {
      seenSignal = signal;
      wasAbortedInsideExec = signal?.aborted;
      midAbort.abort();
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    });
    await expect(
      server.kernel.tools.execute(
        'main',
        admin1.id,
        'box_grep',
        { pattern: 'needle', path: 'hello.txt', glob: '*(hello).txt' },
        { signal: midAbort.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(seenSignal).toBeDefined();
    expect(wasAbortedInsideExec).toBe(false);
    expect(seenSignal?.aborted).toBe(true);
  });

  it('P2 #3: streamWithFallback discards pre-visible done:error buffers and deduplicates pooled apiKeys[] on quota error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w63-router-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const now = Date.now();
    db.insertUser({
      id: 'u1',
      username: 'u1',
      displayName: 'User One',
      role: 'admin',
      passwordHash: 'hash',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
    const routerAgent: AgentRecord = {
      id: 'router-agent',
      ownerUserId: 'u1',
      name: 'Router Agent',
      title: '',
      description: '',
      instructions: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'blue',
      avatarStyle: 'orb',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: now,
      lastActivityAtMs: now,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    };
    db.insertAgent(routerAgent);

    const mkCtx = () => ({
      db,
      runtime: {} as never,
      opts: { transientRetryDelaysMs: [0] },
      activeUserRequests: new Map<string, number>(),
      activeProviderRequests: new Map<string, number>(),
      providerCooldownUntil: new Map<string, number>(),
      routeCooldownUntil: new Map<string, number>(),
      pinnedCandidate: new Map(),
      routePinUsers: new Map(),
      isDemoForced: () => false,
      getAdaptationState: () => ({
        dropped: new Set<string>(),
        stripReasoning: false,
        useMaxCompletionTokens: false,
        toolImagesAsMessage: false,
      }),
      buildProviderForCandidate: async (c: ResolvedCandidate) => c.provider!,
      recordObservedContextCeiling: vi.fn(),
      recordLog: vi.fn(),
      trimRoutePins: vi.fn(),
    });

    // 1. Pre-visible usage + done(stopReason='error') without throw must NOT flush buffered usage/error events
    const errStreamProvider: LlmProvider = {
      id: 'p-err-buf',
      apiFormat: 'openai',
      async *stream() {
        yield { type: 'usage', usage: { inputTokens: 42, outputTokens: 7 } };
        yield { type: 'done', stopReason: 'error' };
      },
    };
    const errCand: ResolvedCandidate = {
      providerId: 'p-err-buf',
      profileId: 'prof-err-buf',
      model: 'm-err',
      effort: 'default',
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 96_000,
      provider: errStreamProvider,
      supportsVision: false,
      visionCapability: 'unsupported',
    };
    const emitted: StreamEvent[] = [];
    for await (const { event } of streamWithFallback(mkCtx(), [errCand], 'router-agent', {
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      emitted.push(event);
    }
    expect(emitted).toEqual([]);

    // 2. Quota exhaustion skips subsequent candidates sharing the same active key in pooled apiKeys[]
    const calledProviders: string[] = [];
    const quotaProviderA: LlmProvider = {
      id: 'p-pool-a',
      apiFormat: 'openai',
      async *stream() {
        calledProviders.push('p-pool-a');
        throw new ProviderError('insufficient_quota', 429, false, 'p-pool-a', { code: 'insufficient_quota' });
      },
    };
    const quotaProviderB: LlmProvider = {
      id: 'p-pool-b',
      apiFormat: 'openai',
      async *stream() {
        calledProviders.push('p-pool-b');
        yield { type: 'text', delta: 'should-be-skipped' };
        yield { type: 'done', stopReason: 'stop' };
      },
    };
    const okProviderC: LlmProvider = {
      id: 'p-pool-c',
      apiFormat: 'openai',
      async *stream() {
        calledProviders.push('p-pool-c');
        yield { type: 'text', delta: 'from-distinct-pool-key' };
        yield { type: 'done', stopReason: 'stop' };
      },
    };

    const candA: ResolvedCandidate = {
      providerId: 'p-pool-a',
      profileId: 'prof-a',
      model: 'm-a',
      effort: 'default',
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 96_000,
      provider: quotaProviderA,
      supportsVision: false,
      visionCapability: 'unsupported',
      providerConfig: {
        id: 'p-pool-a',
        name: 'Pool A',
        apiFormat: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKeys: [{ id: 'k1', apiKey: 'Bearer sk-shared-pool-key', active: true }],
      },
    };
    const candB: ResolvedCandidate = {
      providerId: 'p-pool-b',
      profileId: 'prof-b',
      model: 'm-b',
      effort: 'default',
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 96_000,
      provider: quotaProviderB,
      supportsVision: false,
      visionCapability: 'unsupported',
      providerConfig: {
        id: 'p-pool-b',
        name: 'Pool B',
        apiFormat: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKeys: [{ id: 'k2', apiKey: 'sk-shared-pool-key', active: true }],
      },
    };
    const candC: ResolvedCandidate = {
      providerId: 'p-pool-c',
      profileId: 'prof-c',
      model: 'm-c',
      effort: 'default',
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 96_000,
      provider: okProviderC,
      supportsVision: false,
      visionCapability: 'unsupported',
      providerConfig: {
        id: 'p-pool-c',
        name: 'Pool C',
        apiFormat: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKeys: [{ id: 'k3', apiKey: 'sk-distinct-pool-key', active: true }],
      },
    };

    const poolEvents: StreamEvent[] = [];
    for await (const { event } of streamWithFallback(mkCtx(), [candA, candB, candC], 'router-agent', {
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      poolEvents.push(event);
    }
    expect(calledProviders).toEqual(['p-pool-a', 'p-pool-c']);
    expect(poolEvents.some((e) => e.type === 'text' && e.delta === 'from-distinct-pool-key')).toBe(true);
  });
});
