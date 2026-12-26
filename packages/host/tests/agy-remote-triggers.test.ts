import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  vi.restoreAllMocks();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

interface MockAgyRpcState {
  trajectories: Record<string, Record<string, unknown>>;
  conversations: Record<string, { projectId?: string; title?: string }>;
  projects: Array<{ id: string; name: string; folders?: string[] }>;
  sseClients: Set<http.ServerResponse>;
}

async function startMockAgyUpstream(state: MockAgyRpcState): Promise<{ url: string; port: number }> {
  const srv = http.createServer((req, res) => {
    const reqUrl = (req.url || '/').split('?')[0] || '/';
    if (reqUrl === '/__agy_events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ v: 'test', hubOnline: true })}\n\n`);
      state.sseClients.add(res);
      req.on('close', () => state.sseClients.delete(res));
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      } catch {
        // ignore
      }
      if (reqUrl.endsWith('/GetAllCascadeTrajectories')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ trajectorySummaries: state.trajectories }));
        return;
      }
      if (reqUrl.endsWith('/GetConversation')) {
        const cid = String(body.conversationId ?? '');
        const conv = state.conversations[cid];
        if (!conv) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: cid,
            metadata: { ...(conv.projectId ? { projectId: conv.projectId } : {}) },
            annotations: { ...(conv.title ? { title: conv.title } : {}) },
          }),
        );
        return;
      }
      if (reqUrl.endsWith('/ListConversations')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            conversations: Object.entries(state.conversations).map(([id, c]) => ({
              id,
              metadata: { ...(c.projectId ? { projectId: c.projectId } : {}) },
              annotations: { ...(c.title ? { title: c.title } : {}) },
            })),
          }),
        );
        return;
      }
      if (reqUrl.endsWith('/ListProjects')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ projectIds: state.projects.map((p) => p.id) }));
        return;
      }
      if (reqUrl.endsWith('/ReadProjects')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            projects: state.projects.map((p) => ({
              id: p.id,
              name: p.name,
              projectResources: {
                resources: (p.folders ?? []).map((f) => ({ folder: { folderUri: `file://${f}` } })),
              },
            })),
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const c of state.sseClients) {
          try {
            c.end();
          } catch {
            // ignore
          }
        }
        state.sseClients.clear();
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  );
  return { url: `http://127.0.0.1:${port}`, port };
}

function attachTunnelHttpProxy(ws: WebSocket, targetPort: number): void {
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    if (msg.type === 'http_req') {
      const reqId = String(msg.reqId);
      const body = typeof msg.body === 'string' ? Buffer.from(msg.body, 'base64') : undefined;
      const pReq = http.request(
        {
          host: '127.0.0.1',
          port: targetPort,
          method: String(msg.method ?? 'GET'),
          path: String(msg.path ?? '/'),
          headers: { ...((msg.headers ?? {}) as Record<string, string>), host: `127.0.0.1:${targetPort}` },
        },
        (pRes) => {
          ws.send(JSON.stringify({ type: 'http_res_start', reqId, status: pRes.statusCode ?? 200, headers: pRes.headers }));
          pRes.on('data', (c: Buffer) => {
            ws.send(JSON.stringify({ type: 'http_res_chunk', reqId, data: c.toString('base64') }));
          });
          pRes.on('end', () => {
            ws.send(JSON.stringify({ type: 'http_res_end', reqId }));
          });
        },
      );
      pReq.on('error', (err) => {
        ws.send(JSON.stringify({ type: 'http_res_error', reqId, error: err.message }));
      });
      if (body && body.length > 0) pReq.write(body);
      pReq.end();
    }
  });
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('AGY Remote EventBridge triggers (tunnel + HTTP + metadata enrichment)', () => {
  it('polls tunnel sessions with upstreamUrl=auto, enriches projectId/projectName, fires matching triggers, and enforces ownerUserId isolation', async () => {
    const prevDaemonDir = process.env.ANTIGRAVITY_DAEMON_DIR;
    const emptyDaemonDir = await makeTempDir('agy-empty-daemon-');
    process.env.ANTIGRAVITY_DAEMON_DIR = emptyDaemonDir;
    cleanups.push(async () => {
      if (prevDaemonDir === undefined) delete process.env.ANTIGRAVITY_DAEMON_DIR;
      else process.env.ANTIGRAVITY_DAEMON_DIR = prevDaemonDir;
    });

    const dataDir = await makeTempDir('rokbot-agy-trg-tunnel-');
    const host = new HostServer({ dataDir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    await host.start(false);
    host.agyBridge.start();
    cleanups.push(() => host.stop());

    const userA = host.auth.setupFirstRun({
      username: 'alice',
      password: 'password-alice-1',
      displayName: 'Alice',
    });
    const userB = host.auth.createUser({
      username: 'bob',
      password: 'password-bob-1',
      role: 'member',
      displayName: 'Bob',
    });
    const tokA = host.auth.login(
      { username: 'alice', password: 'password-alice-1', deviceName: 'MacA', platform: 'desktop' },
      'http://127.0.0.1',
    ).token;

    const installRes = await fetch(`${host.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });
    expect(installRes.status).toBe(200);

    const woken: Array<{ agentId: string; userId: string; prompt: string }> = [];
    host.pluginTriggers.setWakeBot(async (agentId, userId, prompt) => {
      woken.push({ agentId, userId, prompt });
      // Also verify concurrent trigger creation inside wakeBotFn is preserved!
      if (woken.length === 1) {
        host.pluginTriggers.createTrigger(
          {
            name: 'Follow-up Trigger',
            pluginId: 'agy-remote',
            events: ['task_done'],
            agentId: 'main',
            projectId: 'de88f8d8-a2fa-40ed-8bb6-cb5b629f85d2',
            projectName: 'rokbot',
          },
          { userId: userA.id, role: 'admin' },
        );
      }
      return { ok: true };
    });

    const projectId = 'de88f8d8-a2fa-40ed-8bb6-cb5b629f85d2';
    const convId = 'conv-merge-345';
    const mockState: MockAgyRpcState = {
      trajectories: {
        [convId]: {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          summary: 'Merge PR #345',
        },
      },
      conversations: {
        [convId]: { projectId, title: 'Merge PR #345' },
      },
      projects: [{ id: projectId, name: 'rokbot', folders: ['/Users/alice/workspace/rokbot'] }],
      sseClients: new Set(),
    };
    const mockAgy = await startMockAgyUpstream(mockState);

    const wsUrl = `${host.url.replace(/^http:/, 'ws:')}/local/plugins/agy-remote/tunnel?machineId=mbp-alice`;
    const deskWs = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${tokA}` } });
    cleanups.push(async () => deskWs.close());
    attachTunnelHttpProxy(deskWs, mockAgy.port);
    await new Promise<void>((resolve, reject) => {
      deskWs.once('open', () => {
        deskWs.send(JSON.stringify({ type: 'hello', label: 'Alice MBP', platform: 'darwin', hubOnline: true }));
        resolve();
      });
      deskWs.once('error', reject);
    });
    await waitFor(() => host.agyRuntime.tunnelHub.getSession(userA.id, 'mbp-alice') ?? false);

    // Create trigger matching production DB structure: projectId + conversationId + dataFilter.projectName
    const trgA = host.pluginTriggers.createTrigger(
      {
        name: '完成提醒 · Merge #345',
        pluginId: 'agy-remote',
        events: ['task_done', 'waiting_for_user'],
        action: 'wake',
        agentId: 'main',
        projectId,
        projectName: 'rokbot',
        conversationId: convId,
        oneShot: true,
      },
      { userId: userA.id, role: 'admin' },
    );
    expect(trgA.dataFilter.projectName).toBe('rokbot');

    // Another user's trigger for the same project/conversation must NOT fire on userA's tunnel
    const nowMs = Date.now();
    host.db.insertAgent({
      id: 'bob-bot',
      ownerUserId: userB.id,
      name: 'BobBot',
      title: 'BobBot',
      description: '',
      instructions: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'blue',
      avatarStyle: 'solid',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: { enabled: false },
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
    const trgB = host.pluginTriggers.createTrigger(
      {
        name: 'Bob trigger',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: 'bob-bot',
        projectId,
        projectName: 'rokbot',
        conversationId: convId,
      },
      { userId: userB.id, role: 'member' },
    );

    // Poll 1: seeds RUNNING state (should not fire yet)
    await host.agyBridge.pollNow();
    expect(woken).toHaveLength(0);

    // Transition to WAITING_FOR_USER -> should wake userA's trigger
    mockState.trajectories[convId] = { status: 'CASCADE_RUN_STATUS_WAITING_FOR_USER', summary: 'Merge PR #345' };
    await host.agyBridge.pollNow();
    expect(woken).toHaveLength(1);
    expect(woken[0]?.userId).toBe(userA.id);
    expect(woken[0]?.prompt).toContain('rokbot');
    expect(woken[0]?.prompt).toContain(convId);

    // Verify oneShot disabled trgA, incremented firedCount, recorded history, preserved Follow-up Trigger, and isolated userB
    const listA = host.pluginTriggers.listTriggers({ pluginId: 'agy-remote', userId: userA.id, role: 'admin' });
    const updatedA = listA.find((t) => t.id === trgA.id)!;
    expect(updatedA.firedCount).toBe(1);
    expect(updatedA.lastFiredAt).toBeTruthy();
    expect(updatedA.enabled).toBe(false);
    expect(listA.some((t) => t.name === 'Follow-up Trigger')).toBe(true);

    const listB = host.pluginTriggers.listTriggers({ pluginId: 'agy-remote', userId: userB.id, role: 'member' });
    expect(listB.find((t) => t.id === trgB.id)?.firedCount).toBe(0);

    const histA = host.pluginTriggers.getHistory({ pluginId: 'agy-remote', userId: userA.id, role: 'admin' });
    expect(histA.some((h) => h.triggerId === trgA.id && h.event === 'waiting_for_user' && h.ok)).toBe(true);

    // Now test RUNNING -> IDLE (task_done) against Follow-up Trigger (with projectId + dataFilter.projectName)
    mockState.trajectories[convId] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Merge PR #345' };
    await host.agyBridge.pollNow();
    mockState.trajectories[convId] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Merge PR #345' };
    await host.agyBridge.pollNow();

    expect(woken).toHaveLength(2);
    expect(woken[1]?.userId).toBe(userA.id);
    const histAfterDone = host.pluginTriggers.getHistory({ pluginId: 'agy-remote', userId: userA.id, role: 'admin' });
    expect(histAfterDone.some((h) => h.event === 'task_done' && h.ok)).toBe(true);
  });

  it('enriches SSE /__agy_events over tunnel and HTTP with projectId/projectName and logs malformed/error paths', async () => {
    const prevDaemonDir = process.env.ANTIGRAVITY_DAEMON_DIR;
    const emptyDaemonDir = await makeTempDir('agy-empty-daemon-sse-');
    process.env.ANTIGRAVITY_DAEMON_DIR = emptyDaemonDir;
    cleanups.push(async () => {
      if (prevDaemonDir === undefined) delete process.env.ANTIGRAVITY_DAEMON_DIR;
      else process.env.ANTIGRAVITY_DAEMON_DIR = prevDaemonDir;
    });

    const dataDir = await makeTempDir('rokbot-agy-trg-sse-');
    const host = new HostServer({ dataDir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    await host.start(false);
    host.agyBridge.start();
    cleanups.push(() => host.stop());

    const admin = host.auth.setupFirstRun({
      username: 'admin-sse',
      password: 'password-sse-1',
      displayName: 'Admin',
    });
    const tok = host.auth.login(
      { username: 'admin-sse', password: 'password-sse-1', deviceName: 'Mac', platform: 'desktop' },
      'http://127.0.0.1',
    ).token;

    await fetch(`${host.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });

    const woken: Array<{ prompt: string }> = [];
    host.pluginTriggers.setWakeBot(async (_agentId, _userId, prompt) => {
      woken.push({ prompt });
      return { ok: true };
    });

    const projectId = 'de88f8d8-a2fa-40ed-8bb6-cb5b629f85d2';
    const convTunnel = 'conv-sse-tunnel';
    const convHttp = 'conv-sse-http';
    const mockState: MockAgyRpcState = {
      trajectories: {},
      conversations: {
        [convTunnel]: { projectId, title: 'Tunnel SSE Task' },
        [convHttp]: { projectId, title: 'HTTP SSE Task' },
      },
      projects: [{ id: projectId, name: 'rokbot', folders: ['/Users/alice/workspace/rokbot'] }],
      sseClients: new Set(),
    };
    const mockAgy = await startMockAgyUpstream(mockState);

    // 1. Tunnel SSE /__agy_events (upstreamUrl = auto)
    const wsUrl = `${host.url.replace(/^http:/, 'ws:')}/local/plugins/agy-remote/tunnel?machineId=mbp-sse`;
    const deskWs = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${tok}` } });
    cleanups.push(async () => deskWs.close());
    attachTunnelHttpProxy(deskWs, mockAgy.port);
    await new Promise<void>((resolve, reject) => {
      deskWs.once('open', () => {
        deskWs.send(JSON.stringify({ type: 'hello', label: 'SSE MBP', platform: 'darwin', hubOnline: true }));
        resolve();
      });
      deskWs.once('error', reject);
    });
    await waitFor(() => mockState.sseClients.size > 0);

    host.pluginTriggers.createTrigger(
      {
        name: 'Tunnel SSE Watcher',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: 'main',
        projectId,
        projectName: 'rokbot',
        conversationId: convTunnel,
        oneShot: true,
      },
      { userId: admin.id, role: 'admin' },
    );

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Malformed SSE JSON should warn instead of failing silently
    for (const c of mockState.sseClients) {
      c.write('event: task_done\ndata: {bad-json\n\n');
    }
    await waitFor(() => warnSpy.mock.calls.some((args) => String(args[0]).includes('malformed SSE JSON')));

    // Valid SSE task_done WITHOUT projectId/projectName gets enriched and hits the trigger
    for (const c of mockState.sseClients) {
      c.write(`event: task_done\ndata: ${JSON.stringify({ id: convTunnel, title: 'Tunnel SSE Task', elapsedSec: 12 })}\n\n`);
    }
    await waitFor(() => woken.length === 1);
    expect(woken[0]?.prompt).toContain('Tunnel SSE Task');
    expect(woken[0]?.prompt).toContain('rokbot');

    // 2. Tunnel task_done WS frame also enriches and fires
    host.pluginTriggers.createTrigger(
      {
        name: 'Tunnel Frame Watcher',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: 'main',
        projectId,
        projectName: 'rokbot',
        conversationId: convHttp,
        oneShot: true,
      },
      { userId: admin.id, role: 'admin' },
    );
    deskWs.send(JSON.stringify({ type: 'task_done', id: convHttp, title: 'HTTP SSE Task', elapsedSec: 5 }));
    await waitFor(() => woken.length === 2);
    expect(woken[1]?.prompt).toContain('HTTP SSE Task');

    // 3. Explicit HTTP upstream SSE also enriches and fires
    const httpOnlyState: MockAgyRpcState = {
      trajectories: {},
      conversations: { 'conv-direct-http': { projectId, title: 'Direct HTTP SSE' } },
      projects: [{ id: projectId, name: 'rokbot' }],
      sseClients: new Set(),
    };
    const httpAgy = await startMockAgyUpstream(httpOnlyState);
    const dataDirHttp = await makeTempDir('rokbot-agy-trg-http-');
    const hostHttp = new HostServer({ dataDir: dataDirHttp, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    const adminHttp = hostHttp.auth.setupFirstRun({
      username: 'admin-http',
      password: 'password-http-1',
      displayName: 'Admin HTTP',
    });
    const tokHttp = hostHttp.auth.login(
      { username: 'admin-http', password: 'password-http-1', deviceName: 'Mac', platform: 'desktop' },
      'http://127.0.0.1',
    ).token;
    await hostHttp.start(false);
    cleanups.push(() => hostHttp.stop());

    await fetch(`${hostHttp.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokHttp}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });
    await fetch(`${hostHttp.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokHttp}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: httpAgy.url }),
    });

    const wokenHttp: string[] = [];
    hostHttp.pluginTriggers.setWakeBot(async (_a, _u, prompt) => {
      wokenHttp.push(prompt);
      return { ok: true };
    });
    hostHttp.pluginTriggers.createTrigger(
      {
        name: 'HTTP SSE Watcher',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: 'main',
        projectId,
        projectName: 'rokbot',
        conversationId: 'conv-direct-http',
        oneShot: true,
      },
      { userId: adminHttp.id, role: 'admin' },
    );

    // Restart bridge so connect() uses the newly configured upstreamUrl immediately
    hostHttp.agyBridge.stop();
    hostHttp.agyBridge.start();
    await waitFor(() => httpOnlyState.sseClients.size > 0);
    for (const c of httpOnlyState.sseClients) {
      c.write(`event: task_done\ndata: ${JSON.stringify({ id: 'conv-direct-http', title: 'Direct HTTP SSE', elapsedSec: 7 })}\n\n`);
    }
    await waitFor(() => wokenHttp.length === 1);
    expect(wokenHttp[0]).toContain('Direct HTTP SSE');
    expect(wokenHttp[0]).toContain('rokbot');
  });

  it('matches workspace folder fallback when GetConversation omits projectId and treats empty projectName filter safely', async () => {
    const prevDaemonDir = process.env.ANTIGRAVITY_DAEMON_DIR;
    const emptyDaemonDir = await makeTempDir('agy-empty-daemon-ws-');
    process.env.ANTIGRAVITY_DAEMON_DIR = emptyDaemonDir;
    cleanups.push(async () => {
      if (prevDaemonDir === undefined) delete process.env.ANTIGRAVITY_DAEMON_DIR;
      else process.env.ANTIGRAVITY_DAEMON_DIR = prevDaemonDir;
    });

    const dataDir = await makeTempDir('rokbot-agy-trg-ws-');
    const host = new HostServer({ dataDir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    await host.start(false);
    host.agyBridge.start();
    cleanups.push(() => host.stop());

    const admin = host.auth.setupFirstRun({
      username: 'admin-ws',
      password: 'password-ws-1',
      displayName: 'Admin WS',
    });
    const tok = host.auth.login(
      { username: 'admin-ws', password: 'password-ws-1', deviceName: 'Mac', platform: 'desktop' },
      'http://127.0.0.1',
    ).token;
    await fetch(`${host.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });

    const projectId = 'de88f8d8-a2fa-40ed-8bb6-cb5b629f85d2';
    const convId = 'conv-ws-fallback';
    const mockState: MockAgyRpcState = {
      trajectories: {
        [convId]: {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          summary: 'Workspace fallback task',
          workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/alice/workspace/rokbot' }],
        },
      },
      conversations: {}, // GetConversation returns 404; must infer from trajectory workspaces + ReadProjects
      projects: [{ id: projectId, name: 'rokbot', folders: ['/Users/alice/workspace/rokbot'] }],
      sseClients: new Set(),
    };
    const mockAgy = await startMockAgyUpstream(mockState);
    await fetch(`${host.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: mockAgy.url }),
    });

    const woken: string[] = [];
    host.pluginTriggers.setWakeBot(async (_a, _u, prompt) => {
      woken.push(prompt);
      return { ok: true };
    });

    // Trigger with explicit projectId + projectName
    const t1 = host.pluginTriggers.createTrigger(
      {
        name: 'Workspace Matched Trigger',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: 'main',
        projectId,
        projectName: 'rokbot',
        conversationId: convId,
      },
      { userId: admin.id, role: 'admin' },
    );

    // Trigger created with empty projectName: '' should not store an empty filter that blocks events
    const t2 = host.pluginTriggers.createTrigger(
      {
        name: 'Empty projectName Trigger',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: 'main',
        projectName: '',
        conversationId: convId,
      },
      { userId: admin.id, role: 'admin' },
    );
    expect(t2.dataFilter.projectName).toBeUndefined();

    await host.agyBridge.pollNow();
    mockState.trajectories[convId] = {
      status: 'CASCADE_RUN_STATUS_IDLE',
      summary: 'Workspace fallback task',
      workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/alice/workspace/rokbot' }],
    };
    await host.agyBridge.pollNow();

    expect(woken).toHaveLength(2);
    const triggers = host.pluginTriggers.listTriggers({ pluginId: 'agy-remote', userId: admin.id, role: 'admin' });
    expect(triggers.find((t) => t.id === t1.id)?.firedCount).toBe(1);
    expect(triggers.find((t) => t.id === t2.id)?.firedCount).toBe(1);
  });
});
