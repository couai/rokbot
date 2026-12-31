import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  AgyRemoteEventBridge,
  detectRunningNonDaemonSteps,
  extractHierarchyFromObject,
  hasDaemonFlag,
  isChildConversation,
} from '../src/plugins/agy-remote.js';
import { getPluginEngine } from '../src/plugins/engine.js';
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

interface MockConversation {
  projectId?: string;
  title?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  runState?: string;
}

interface MockAgyState {
  trajectories: Record<string, Record<string, unknown>>;
  conversations: Record<string, MockConversation>;
  steps: Record<string, Array<Record<string, unknown>>>;
  projects: Array<{ id: string; name: string; folders?: string[] }>;
  sseClients: Set<http.ServerResponse>;
}

async function startMockAgy(state: MockAgyState): Promise<{ url: string; port: number }> {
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
            metadata: {
              ...(conv.projectId ? { projectId: conv.projectId } : {}),
              ...(conv.parentConversationId ? { parentConversationId: conv.parentConversationId } : {}),
              ...(conv.rootConversationId ? { rootConversationId: conv.rootConversationId } : {}),
            },
            annotations: { ...(conv.title ? { title: conv.title } : {}) },
            state: { runState: conv.runState ?? 'RUN_STATE_IDLE' },
          }),
        );
        return;
      }
      if (reqUrl.endsWith('/ListConversations')) {
        const parentFilter = typeof body.parentConversationId === 'string' ? body.parentConversationId : undefined;
        const list = Object.entries(state.conversations)
          .filter(([, c]) => (parentFilter === undefined ? true : c.parentConversationId === parentFilter))
          .map(([id, c]) => ({
            id,
            metadata: {
              ...(c.projectId ? { projectId: c.projectId } : {}),
              ...(c.parentConversationId ? { parentConversationId: c.parentConversationId } : {}),
              ...(c.rootConversationId ? { rootConversationId: c.rootConversationId } : {}),
            },
            annotations: { ...(c.title ? { title: c.title } : {}) },
            state: { runState: c.runState ?? 'RUN_STATE_IDLE' },
          }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ conversations: list }));
        return;
      }
      if (reqUrl.endsWith('/GetCascadeTrajectorySteps')) {
        const cid = String(body.cascadeId ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ steps: state.steps[cid] ?? [] }));
        return;
      }
      if (reqUrl.endsWith('/CreateConversation')) {
        const id = 'conv-created-1';
        state.conversations[id] = {
          projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
          title: typeof body.title === 'string' ? body.title : 'Created Task',
          runState: 'RUN_STATE_IDLE',
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            conversation: {
              id,
              metadata: {
                ...(body.projectId ? { projectId: body.projectId } : {}),
                rootConversationId: id,
              },
              annotations: { title: state.conversations[id]!.title },
              state: { runState: 'RUN_STATE_IDLE' },
            },
          }),
        );
        return;
      }
      if (reqUrl.endsWith('/SendUserCascadeMessage') || reqUrl.endsWith('/CancelCascadeInvocation')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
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

function attachTunnelProxy(ws: WebSocket, targetPort: number): void {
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

async function setupIsolatedHost(prefix: string) {
  const prevDaemonDir = process.env.ANTIGRAVITY_DAEMON_DIR;
  const emptyDaemonDir = await makeTempDir(`${prefix}-daemon-`);
  process.env.ANTIGRAVITY_DAEMON_DIR = emptyDaemonDir;
  cleanups.push(async () => {
    if (prevDaemonDir === undefined) delete process.env.ANTIGRAVITY_DAEMON_DIR;
    else process.env.ANTIGRAVITY_DAEMON_DIR = prevDaemonDir;
  });

  const dataDir = await makeTempDir(`${prefix}-data-`);
  const host = new HostServer({ dataDir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
  await host.start(false);
  cleanups.push(() => host.stop());

  const admin = host.auth.setupFirstRun({
    username: 'admin',
    password: 'password-admin-1',
    displayName: 'Admin',
  });
  const token = host.auth.login(
    { username: 'admin', password: 'password-admin-1', deviceName: 'Mac', platform: 'desktop' },
    'http://127.0.0.1',
  ).token;

  await fetch(`${host.url}/local/plugins/marketplace/install`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'agy-remote' }),
  });

  const nowMs = Date.now();
  host.db.insertAgent({
    id: 'xhs-bot',
    ownerUserId: admin.id,
    name: '小红书',
    title: '小红书',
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
  const agent = host.db.getAgentRecord('xhs-bot')!;

  return { host, admin, token, agent, pluginEngine: getPluginEngine(host.db) };
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('task-hierarchy pure helpers', () => {
  it('extracts hierarchy fields and distinguishes child conversations', () => {
    expect(extractHierarchyFromObject({ metadata: { parentConversationId: 'main-1', rootConversationId: 'main-1' } })).toEqual({
      parentConversationId: 'main-1',
      rootConversationId: 'main-1',
    });
    expect(isChildConversation('sub-1', { parentConversationId: 'main-1' })).toBe(true);
    expect(isChildConversation('grand-1', { rootConversationId: 'main-1' })).toBe(true);
    expect(isChildConversation('main-1', { rootConversationId: 'main-1' })).toBe(false);
    expect(isChildConversation('main-1', {})).toBe(false);
  });

  it('detects daemon flags and separates running daemon vs non-daemon steps', () => {
    expect(hasDaemonFlag({ args: { IsDaemon: true } })).toBe(true);
    expect(hasDaemonFlag({ generic: { input: '{"isDaemon": true, "cmd": "vite"}' } })).toBe(true);
    expect(hasDaemonFlag({ args: { IsDaemon: false } })).toBe(false);

    const res = detectRunningNonDaemonSteps([
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: {
          toolCalls: [
            { id: 'tc-daemon', name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } },
          ],
        },
      },
      {
        type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
        status: 'CORTEX_STEP_STATUS_RUNNING',
        metadata: { toolCall: { id: 'tc-daemon' } },
        runCommand: { commandLine: 'npm run dev', toolSummary: 'Start dev server' },
      },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: {
          toolCalls: [
            { id: 'tc-bg', name: 'run_command', args: { CommandLine: 'bun render.ts' } },
          ],
        },
      },
      {
        type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
        status: 'CORTEX_STEP_STATUS_RUNNING',
        metadata: { toolCall: { id: 'tc-bg' } },
        runCommand: { commandLine: 'bun render.ts', toolSummary: 'Render screenshots' },
      },
    ]);
    expect(res.count).toBe(1);
    expect(res.labels).toEqual(['Render screenshots']);
  });

  it('excludes running step when preceding planner response only launched a daemon call without matching toolCallId', () => {
    const res = detectRunningNonDaemonSteps([
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: {
          toolCalls: [{ name: 'run_command', args: { CommandLine: 'python3 serve.py', IsDaemon: true } }],
        },
      },
      {
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_RUNNING',
        generic: { toolName: 'run_command', summary: 'Serve files on LAN' },
      },
    ]);
    expect(res.count).toBe(0);
  });
});

describe('AGY Remote main-task-only completion and Bot working status', () => {
  it('suppresses child/subagent task_done on poll, SSE, and WS tunnel, while allowing explicit child-pinned triggers without broadcast', async () => {
    const { host, admin, token, agent } = await setupIsolatedHost('rokbot-agy-child');
    const projectId = 'proj-1';
    const state: MockAgyState = {
      trajectories: {
        'main-1': { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Main task' },
        'sub-1': { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Child task' },
      },
      conversations: {
        'main-1': { projectId, rootConversationId: 'main-1', title: 'Main task', runState: 'RUN_STATE_RUNNING' },
        'sub-1': {
          projectId,
          parentConversationId: 'main-1',
          rootConversationId: 'main-1',
          title: 'Child task',
          runState: 'RUN_STATE_RUNNING',
        },
      },
      steps: {},
      projects: [{ id: projectId, name: 'liuliplay' }],
      sseClients: new Set(),
    };
    const agy = await startMockAgy(state);

    const wsUrl = `${host.url.replace(/^http:/, 'ws:')}/local/plugins/agy-remote/tunnel?machineId=mbp-child`;
    const deskWs = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
    cleanups.push(async () => deskWs.close());
    attachTunnelProxy(deskWs, agy.port);
    await new Promise<void>((resolve, reject) => {
      deskWs.once('open', () => {
        deskWs.send(JSON.stringify({ type: 'hello', label: 'MBP', platform: 'darwin', hubOnline: true }));
        resolve();
      });
      deskWs.once('error', reject);
    });
    host.agyBridge.start();
    await waitFor(() => state.sseClients.size > 0);

    const woken: Array<{ agentId: string; prompt: string }> = [];
    host.pluginTriggers.setWakeBot(async (agentId, _userId, prompt) => {
      woken.push({ agentId, prompt });
      return { ok: true };
    });

    const notifs: unknown[] = [];
    const origPublish = host.bus.publishNotification.bind(host.bus);
    vi.spyOn(host.bus, 'publishNotification').mockImplementation((uid, n) => {
      notifs.push(n);
      return origPublish(uid, n);
    });

    // Wildcard project trigger must NEVER fire for child 'sub-1'.
    host.pluginTriggers.createTrigger(
      {
        name: 'Project Watch',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: agent.id,
        projectId,
      },
      { userId: admin.id, role: 'admin' },
    );

    await host.agyBridge.pollNow();
    // Child completes via poll
    state.trajectories['sub-1'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Child task' };
    state.conversations['sub-1']!.runState = 'RUN_STATE_IDLE';
    await host.agyBridge.pollNow();

    // Child completes via SSE
    for (const c of state.sseClients) {
      c.write(`event: task_done\ndata: ${JSON.stringify({ id: 'sub-1', title: 'Child task', elapsedSec: 3 })}\n\n`);
    }
    // Child completes via WS frame
    deskWs.send(JSON.stringify({ type: 'task_done', id: 'sub-1', title: 'Child task', elapsedSec: 4 }));
    await new Promise((r) => setTimeout(r, 150));

    expect(woken).toHaveLength(0);
    expect(notifs).toHaveLength(0);

    // Explicit trigger pinned to child 'sub-1' DOES wake, but STILL does not broadcast global task_done notification.
    host.pluginTriggers.createTrigger(
      {
        name: 'Pinned Child Watch',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: agent.id,
        conversationId: 'sub-1',
        oneShot: true,
      },
      { userId: admin.id, role: 'admin' },
    );
    deskWs.send(JSON.stringify({ type: 'task_done', id: 'sub-1', title: 'Child task', elapsedSec: 5 }));
    await waitFor(() => woken.length === 1);
    expect(woken[0]?.prompt).toContain('sub-1');
    expect(notifs).toHaveLength(0);
  });

  it('waits until all child subagents finish and parent finishes synthesis (with settle fallback), keeping Bot in working status', async () => {
    const { host, admin, token, agent, pluginEngine } = await setupIsolatedHost('rokbot-agy-subagents');
    let fakeNow = 1_700_000_000_000;
    const bridge = new AgyRemoteEventBridge(host.db, host.bus, pluginEngine, host.agyRuntime, host.pluginTriggers, {
      subtaskSettleMs: 8_000,
      pollIntervalMs: 60_000,
      now: () => fakeNow,
      onAgentWorkChanged: (id) => {
        host.kernel.syncActiveProgress(id, { publish: true });
      },
    });
    const unreg = host.kernel.registerExternalWorkerProvider((id) => bridge.getLiveWorkersForAgent(id));
    cleanups.push(async () => unreg());
    bridge.start();
    cleanups.push(async () => bridge.stop());

    const projectId = 'proj-main';
    const state: MockAgyState = {
      trajectories: {
        'main-1': { status: 'CASCADE_RUN_STATUS_RUNNING', summary: '重制宣传图', stepCount: 10 },
        'sub-1': { status: 'CASCADE_RUN_STATUS_RUNNING', summary: '子任务 1' },
        'sub-2': { status: 'CASCADE_RUN_STATUS_RUNNING', summary: '子任务 2' },
      },
      conversations: {
        'main-1': { projectId, rootConversationId: 'main-1', title: '重制宣传图', runState: 'RUN_STATE_RUNNING' },
        'sub-1': { projectId, parentConversationId: 'main-1', rootConversationId: 'main-1', title: '子任务 1', runState: 'RUN_STATE_RUNNING' },
        'sub-2': { projectId, parentConversationId: 'main-1', rootConversationId: 'main-1', title: '子任务 2', runState: 'RUN_STATE_RUNNING' },
      },
      steps: {},
      projects: [{ id: projectId, name: 'liuliplay' }],
      sseClients: new Set(),
    };
    const agy = await startMockAgy(state);
    await fetch(`${host.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: agy.url }),
    });

    const woken: string[] = [];
    host.pluginTriggers.setWakeBot(async (_a, _u, prompt) => {
      woken.push(prompt);
      return { ok: true };
    });

    const events: Array<{ type: string; agent?: { id: string; activeProgress: Record<string, unknown> | null } }> = [];
    const origPublish = host.bus.publish.bind(host.bus);
    vi.spyOn(host.bus, 'publish').mockImplementation((channel, payload, scope) => {
      if (channel === 'agent-upserted' && payload && typeof payload === 'object') {
        events.push({
          type: channel,
          agent: (payload as { agent?: { id: string; activeProgress: Record<string, unknown> | null } }).agent,
        });
      }
      return origPublish(channel, payload, scope);
    });

    host.pluginTriggers.createTrigger(
      {
        name: '完成提醒 · 重制宣传图',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: agent.id,
        conversationId: 'main-1',
        oneShot: true,
      },
      { userId: admin.id, role: 'admin' },
    );

    // Initial baseline poll
    await bridge.pollNow();
    let rec = host.db.getAgentRecord(agent.id)!;
    expect(rec.activeProgress?.phase).toBe('working');
    expect(rec.activeProgress?.kind).toBe('workers');
    expect(rec.activeProgress?.lane).toBe('worker');
    expect(rec.activeProgress?.runningWorkers).toBe(1);
    const snap = host.db.getAgentProgressSnapshot(agent.id)!;
    expect(snap.workers.some((w) => w.kind === 'agy-remote' && w.workId === 'agy:main-1')).toBe(true);
    expect(events.some((e) => e.agent?.id === agent.id && e.agent?.activeProgress?.phase === 'working')).toBe(true);

    // Main yields while both sub-1 and sub-2 are running -> MUST NOT fire task_done!
    state.trajectories['main-1'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: '重制宣传图', stepCount: 12 };
    state.conversations['main-1']!.runState = 'RUN_STATE_IDLE';
    await bridge.pollNow();
    expect(woken).toHaveLength(0);
    rec = host.db.getAgentRecord(agent.id)!;
    expect(rec.activeProgress?.phase).toBe('working');
    expect((rec.activeProgress?.workersPreview as Array<{ activity?: string }>)?.[0]?.activity).toContain('2 个子任务');

    // sub-1 completes, parent wakes and yields while sub-2 is still running -> MUST NOT fire!
    state.trajectories['sub-1'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: '子任务 1' };
    state.conversations['sub-1']!.runState = 'RUN_STATE_IDLE';
    state.trajectories['main-1'] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: '重制宣传图', stepCount: 15 };
    await bridge.pollNow();
    state.trajectories['main-1'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: '重制宣传图', stepCount: 16 };
    await bridge.pollNow();
    expect(woken).toHaveLength(0);
    rec = host.db.getAgentRecord(agent.id)!;
    expect(rec.activeProgress?.phase).toBe('working');
    expect((rec.activeProgress?.workersPreview as Array<{ activity?: string }>)?.[0]?.activity).toContain('1 个子任务');

    // sub-2 completes -> enters settle window (still waiting, no task_done yet)
    state.trajectories['sub-2'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: '子任务 2' };
    state.conversations['sub-2']!.runState = 'RUN_STATE_IDLE';
    await bridge.pollNow();
    expect(woken).toHaveLength(0);
    rec = host.db.getAgentRecord(agent.id)!;
    expect(rec.activeProgress?.phase).toBe('working');
    expect((rec.activeProgress?.workersPreview as Array<{ activity?: string }>)?.[0]?.activity).toContain('汇总中');

    // Parent wakes up to synthesize, then finishes cleanly (0 subtasks) -> fires EXACTLY ONCE and clears progress!
    state.trajectories['main-1'] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: '重制宣传图', stepCount: 20 };
    await bridge.pollNow();
    expect(woken).toHaveLength(0);
    state.trajectories['main-1'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: '重制宣传图', stepCount: 22 };
    await bridge.pollNow();

    expect(woken).toHaveLength(1);
    rec = host.db.getAgentRecord(agent.id)!;
    expect(rec.activeProgress).toBeNull();
    expect(events.some((e) => e.agent?.id === agent.id && e.agent?.activeProgress === null)).toBe(true);

    // Fallback settle test: if last child finishes and parent never wakes, task_done fires after subtaskSettleMs.
    host.pluginTriggers.createTrigger(
      {
        name: 'Fallback Settle Trigger',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: agent.id,
        conversationId: 'main-2',
        oneShot: true,
      },
      { userId: admin.id, role: 'admin' },
    );
    state.conversations['main-2'] = { projectId, rootConversationId: 'main-2', title: 'Fallback task', runState: 'RUN_STATE_RUNNING' };
    state.conversations['sub-f'] = { projectId, parentConversationId: 'main-2', rootConversationId: 'main-2', title: 'Fallback sub', runState: 'RUN_STATE_RUNNING' };
    state.trajectories['main-2'] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Fallback task' };
    state.trajectories['sub-f'] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Fallback sub' };
    await bridge.pollNow();

    state.trajectories['main-2'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Fallback task' };
    state.conversations['main-2']!.runState = 'RUN_STATE_IDLE';
    await bridge.pollNow();
    expect(woken).toHaveLength(1);

    state.trajectories['sub-f'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Fallback sub' };
    state.conversations['sub-f']!.runState = 'RUN_STATE_IDLE';
    await bridge.pollNow();
    expect(woken).toHaveLength(1); // settle started

    fakeNow += 4_000;
    await bridge.pollNow();
    expect(woken).toHaveLength(1); // still within 8s settle window

    fakeNow += 5_000;
    await bridge.pollNow();
    expect(woken).toHaveLength(2); // fired after settle elapsed
    expect(host.db.getAgentRecord(agent.id)?.activeProgress).toBeNull();
  });

  it('blocks task_done on running non-daemon steps and allows immediate task_done on daemon steps', async () => {
    const { host, admin, token, agent } = await setupIsolatedHost('rokbot-agy-steps');
    const state: MockAgyState = {
      trajectories: {
        'main-bg': { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Render task', stepCount: 5 },
        'main-daemon': { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Dev server task', stepCount: 5 },
      },
      conversations: {
        'main-bg': { rootConversationId: 'main-bg', title: 'Render task', runState: 'RUN_STATE_RUNNING' },
        'main-daemon': { rootConversationId: 'main-daemon', title: 'Dev server task', runState: 'RUN_STATE_RUNNING' },
      },
      steps: {
        'main-bg': [
          {
            type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
            status: 'CORTEX_STEP_STATUS_RUNNING',
            runCommand: { commandLine: 'bun render.ts', toolSummary: 'Render 17 images' },
          },
        ],
        'main-daemon': [
          {
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            status: 'CORTEX_STEP_STATUS_DONE',
            plannerResponse: {
              toolCalls: [{ id: 'tc-d1', name: 'run_command', args: { CommandLine: 'python3 serve.py', IsDaemon: true } }],
            },
          },
          {
            type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
            status: 'CORTEX_STEP_STATUS_RUNNING',
            metadata: { toolCall: { id: 'tc-d1' } },
            runCommand: { commandLine: 'python3 serve.py', toolSummary: 'Start LAN server' },
          },
        ],
      },
      projects: [],
      sseClients: new Set(),
    };
    const agy = await startMockAgy(state);
    await fetch(`${host.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: agy.url }),
    });

    const woken: string[] = [];
    host.pluginTriggers.setWakeBot(async (_a, _u, prompt) => {
      woken.push(prompt);
      return { ok: true };
    });

    host.pluginTriggers.createTrigger(
      { name: 'BG Step Watch', pluginId: 'agy-remote', events: ['task_done'], action: 'wake', agentId: agent.id, conversationId: 'main-bg', oneShot: true },
      { userId: admin.id, role: 'admin' },
    );
    host.pluginTriggers.createTrigger(
      { name: 'Daemon Step Watch', pluginId: 'agy-remote', events: ['task_done'], action: 'wake', agentId: agent.id, conversationId: 'main-daemon', oneShot: true },
      { userId: admin.id, role: 'admin' },
    );

    host.agyBridge.start();
    await host.agyBridge.pollNow();

    // Both main conversations yield to IDLE.
    state.trajectories['main-bg'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Render task', stepCount: 6 };
    state.trajectories['main-daemon'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Dev server task', stepCount: 6 };
    await host.agyBridge.pollNow();

    // Daemon-only main-daemon fires immediately; non-daemon main-bg stays blocked & working!
    expect(woken).toHaveLength(1);
    expect(woken[0]).toContain('main-daemon');
    expect(host.db.getAgentRecord(agent.id)?.activeProgress?.phase).toBe('working');

    // Now finish the non-daemon step and let main-bg wake and finish.
    state.steps['main-bg'] = [
      {
        type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
        status: 'CORTEX_STEP_STATUS_DONE',
        runCommand: { commandLine: 'bun render.ts', toolSummary: 'Render 17 images' },
      },
    ];
    state.trajectories['main-bg'] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Render task', stepCount: 7 };
    await host.agyBridge.pollNow();
    state.trajectories['main-bg'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Render task', stepCount: 8 };
    await host.agyBridge.pollNow();

    expect(woken).toHaveLength(2);
    expect(woken[1]).toContain('main-bg');
    expect(host.db.getAgentRecord(agent.id)?.activeProgress).toBeNull();
  });

  it('ignores stale idle triggers, optimistically marks Bot working on start/send, clears on cancel and tunnel disconnect', async () => {
    const { host, admin, token, agent, pluginEngine } = await setupIsolatedHost('rokbot-agy-status');
    const state: MockAgyState = {
      trajectories: {
        'stale-conv': { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Old idle task' },
      },
      conversations: {
        'stale-conv': { rootConversationId: 'stale-conv', title: 'Old idle task', runState: 'RUN_STATE_IDLE' },
      },
      steps: {},
      projects: [{ id: 'p1', name: 'rokbot' }],
      sseClients: new Set(),
    };
    const agy = await startMockAgy(state);

    // 1. Stale enabled trigger for an IDLE conversation must NOT show working.
    host.pluginTriggers.createTrigger(
      { name: 'Stale Watch', pluginId: 'agy-remote', events: ['task_done'], action: 'wake', agentId: agent.id, conversationId: 'stale-conv' },
      { userId: admin.id, role: 'admin' },
    );

    const wsUrl = `${host.url.replace(/^http:/, 'ws:')}/local/plugins/agy-remote/tunnel?machineId=mbp-status`;
    const deskWs = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
    attachTunnelProxy(deskWs, agy.port);
    await new Promise<void>((resolve, reject) => {
      deskWs.once('open', () => {
        deskWs.send(JSON.stringify({ type: 'hello', label: 'MBP', platform: 'darwin', hubOnline: true }));
        resolve();
      });
      deskWs.once('error', reject);
    });
    host.agyBridge.start();
    await host.agyBridge.pollNow();
    expect(host.db.getAgentRecord(agent.id)?.activeProgress).toBeNull();

    // 2. Direct HTTP start_task with notifyOnDone immediately marks Bot as working (optimistic start).
    await fetch(`${host.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: agy.url }),
    });
    const started = await pluginEngine.executeTool(
      agent.id,
      admin.id,
      'plugin_agy_remote_start_task',
      { prompt: 'Do work', title: 'Optimistic Task', notifyOnDone: true, notifyAgentId: agent.id },
      { conversationAgentId: agent.id },
    );
    expect(started.isError).not.toBe(true);
    expect(host.db.getAgentRecord(agent.id)?.activeProgress?.phase).toBe('working');
    expect(host.db.getAgentRecord(agent.id)?.activeProgress?.runningWorkers).toBe(1);

    // 3. cancel_task immediately clears working state.
    const cancelled = await pluginEngine.executeTool(
      agent.id,
      admin.id,
      'plugin_agy_remote_cancel_task',
      { conversationId: 'conv-created-1' },
      { conversationAgentId: agent.id },
    );
    expect(cancelled.isError).not.toBe(true);
    expect(host.db.getAgentRecord(agent.id)?.activeProgress).toBeNull();

    // 4. Switch back to tunnel auto mode, confirm running task shows working, and disconnect clears it.
    await fetch(`${host.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: 'auto' }),
    });
    state.trajectories['tunnel-task'] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Tunnel task' };
    state.conversations['tunnel-task'] = { rootConversationId: 'tunnel-task', title: 'Tunnel task', runState: 'RUN_STATE_RUNNING' };
    host.pluginTriggers.createTrigger(
      { name: 'Tunnel Watch', pluginId: 'agy-remote', events: ['task_done'], action: 'wake', agentId: agent.id, conversationId: 'tunnel-task' },
      { userId: admin.id, role: 'admin' },
    );
    await host.agyBridge.pollNow();
    expect(host.db.getAgentRecord(agent.id)?.activeProgress?.phase).toBe('working');

    // Disconnect tunnel and poll -> working state clears promptly.
    await new Promise<void>((resolve) => {
      deskWs.once('close', () => resolve());
      deskWs.close();
    });
    await host.agyBridge.pollNow();
    expect(host.db.getAgentRecord(agent.id)?.activeProgress).toBeNull();
  });

  it('defaults start_task and send_message to live working status + oneShot wake, deduplicates per conv, and supports notifyOnDone=false', async () => {
    const { host, admin, token, agent, pluginEngine } = await setupIsolatedHost('rokbot-agy-default-wake');
    const nowMs = Date.now();
    host.db.insertAgent({
      id: 'reviewer-bot',
      ownerUserId: admin.id,
      name: '评审助手',
      title: '评审助手',
      description: '',
      instructions: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'green',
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

    const state: MockAgyState = {
      trajectories: {},
      conversations: {
        'conv-follow-only': { rootConversationId: 'conv-follow-only', title: 'Existing Conv', runState: 'RUN_STATE_IDLE' },
        'conv-silent': { rootConversationId: 'conv-silent', title: 'Silent Conv', runState: 'RUN_STATE_IDLE' },
      },
      steps: {},
      projects: [{ id: 'p-default', name: 'rokbot' }],
      sseClients: new Set(),
    };
    const agy = await startMockAgy(state);
    await fetch(`${host.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: agy.url }),
    });

    const woken: Array<{ agentId: string; prompt: string }> = [];
    host.pluginTriggers.setWakeBot(async (agentId, _userId, prompt) => {
      woken.push({ agentId, prompt });
      return { ok: true };
    });
    host.agyBridge.start();
    await waitFor(() => state.sseClients.size > 0);
    await host.agyBridge.pollNow();

    // 1. start_task WITHOUT notifyOnDone defaults to working status + oneShot wake trigger on calling Bot
    const startRes = await pluginEngine.executeTool(
      agent.id,
      admin.id,
      'plugin_agy_remote_start_task',
      { prompt: 'Build feature X', title: 'Feature X' },
      { conversationAgentId: agent.id },
    );
    expect(startRes.isError).not.toBe(true);
    const startOut = startRes.output as { id: string; trigger: { id: string; oneShot: boolean; agentId: string } | null };
    expect(startOut.id).toBe('conv-created-1');
    expect(startOut.trigger).toBeTruthy();
    expect(startOut.trigger?.oneShot).toBe(true);
    expect(startOut.trigger?.agentId).toBe(agent.id);
    expect(host.db.getAgentRecord(agent.id)?.activeProgress?.phase).toBe('working');
    expect(host.db.getAgentProgressSnapshot(agent.id)?.workers).toEqual([
      expect.objectContaining({ kind: 'agy-remote', workId: 'agy:conv-created-1', status: 'running' }),
    ]);

    // 2. Calling send_message on the same conv WITHOUT notifyOnDone reuses/updates existing enabled trigger (no duplicate!)
    const followRes1 = await pluginEngine.executeTool(
      agent.id,
      admin.id,
      'plugin_agy_remote_send_message',
      { conversationId: 'conv-created-1', prompt: 'Also add tests' },
      { conversationAgentId: agent.id },
    );
    expect(followRes1.isError).not.toBe(true);
    const followOut1 = followRes1.output as { trigger: { id: string } | null };
    expect(followOut1.trigger?.id).toBe(startOut.trigger?.id);

    const followRes2 = await pluginEngine.executeTool(
      agent.id,
      admin.id,
      'plugin_agy_remote_send_message',
      { conversationId: 'conv-created-1', prompt: 'One more check' },
      { conversationAgentId: agent.id },
    );
    expect(followRes2.isError).not.toBe(true);
    expect((followRes2.output as { trigger: { id: string } | null }).trigger?.id).toBe(startOut.trigger?.id);
    expect(host.pluginTriggers.listEnabledTriggers('agy-remote')).toHaveLength(1);

    // Trajectory becomes running, then finishes -> wakes calling Bot ONCE and clears working status
    state.trajectories['conv-created-1'] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Feature X', stepCount: 3 };
    await host.agyBridge.pollNow();
    expect(host.db.getAgentRecord(agent.id)?.activeProgress?.phase).toBe('working');

    state.trajectories['conv-created-1'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Feature X', stepCount: 5 };
    await host.agyBridge.pollNow();
    expect(woken).toHaveLength(1);
    expect(woken[0]?.agentId).toBe(agent.id);
    expect(woken[0]?.prompt).toContain('conv-created-1');
    expect(host.db.getAgentRecord(agent.id)?.activeProgress).toBeNull();
    expect(host.pluginTriggers.listEnabledTriggers('agy-remote')).toHaveLength(0);

    // 3. send_message on a separate conversation WITHOUT notifyOnDone creates a new oneShot trigger (pruning the fired one),
    // marks Bot running, wakes on task_done, and clears status
    const followOnlyRes = await pluginEngine.executeTool(
      agent.id,
      admin.id,
      'plugin_agy_remote_send_message',
      { conversationId: 'conv-follow-only', prompt: 'Continue existing thread' },
      { conversationAgentId: agent.id },
    );
    expect(followOnlyRes.isError).not.toBe(true);
    const followOnlyTrigger = (followOnlyRes.output as { trigger: { id: string } | null }).trigger;
    expect(followOnlyTrigger).toBeTruthy();
    // Completed oneShot trigger from conv-created-1 was pruned automatically on createTrigger
    expect(host.pluginTriggers.listTriggers({ pluginId: 'agy-remote', userId: admin.id }).map((t) => t.id)).toEqual([
      followOnlyTrigger!.id,
    ]);
    expect(host.db.getAgentRecord(agent.id)?.activeProgress?.phase).toBe('working');

    state.trajectories['conv-follow-only'] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Existing Conv' };
    await host.agyBridge.pollNow();
    state.trajectories['conv-follow-only'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Existing Conv' };
    await host.agyBridge.pollNow();
    expect(woken).toHaveLength(2);
    expect(host.db.getAgentRecord(agent.id)?.activeProgress).toBeNull();

    // 4. Explicit notifyOnDone: false does NOT create a wake trigger and does NOT wake Bot,
    // while still showing Bot as running while active and clearing when task_done / idle
    const silentRes = await pluginEngine.executeTool(
      agent.id,
      admin.id,
      'plugin_agy_remote_send_message',
      { conversationId: 'conv-silent', prompt: 'Run silently', notifyOnDone: false },
      { conversationAgentId: agent.id },
    );
    expect(silentRes.isError).not.toBe(true);
    expect((silentRes.output as { trigger: unknown }).trigger).toBeNull();
    expect(host.pluginTriggers.listEnabledTriggers('agy-remote')).toHaveLength(0);
    expect(host.db.getAgentRecord(agent.id)?.activeProgress?.phase).toBe('working');
    expect(host.db.getAgentProgressSnapshot(agent.id)?.workers).toEqual([
      expect.objectContaining({ kind: 'agy-remote', workId: 'agy:conv-silent', status: 'running' }),
    ]);

    state.trajectories['conv-silent'] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Silent Conv' };
    await host.agyBridge.pollNow();
    expect(host.db.getAgentRecord(agent.id)?.activeProgress?.phase).toBe('working');

    state.trajectories['conv-silent'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Silent Conv' };
    await host.agyBridge.pollNow();
    expect(woken).toHaveLength(2); // still 2: silent task did NOT wake Bot
    expect(host.db.getAgentRecord(agent.id)?.activeProgress).toBeNull();

    // 5. Explicit notifyAgentName / notifyEvents / notifyPrompt semantics remain intact, including waiting_for_user
    // and follow-up send_message without overriding notifyEvents/notifyPrompt preserves them
    state.conversations['conv-custom'] = { rootConversationId: 'conv-custom', title: 'Custom Conv', runState: 'RUN_STATE_RUNNING' };
    state.trajectories['conv-custom'] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Custom Conv' };
    await host.agyBridge.pollNow();

    const customWatchRes = await pluginEngine.executeTool(
      agent.id,
      admin.id,
      'plugin_agy_remote_send_message',
      {
        conversationId: 'conv-custom',
        prompt: 'Needs review',
        notifyAgentName: '评审助手',
        notifyEvents: ['task_done', 'waiting_for_user'],
        notifyPrompt: 'Custom wake {{conversationId}} {{event}}',
      },
      { conversationAgentId: agent.id },
    );
    expect(customWatchRes.isError).not.toBe(true);
    const customTrigger = (customWatchRes.output as { trigger: { id: string; agentId: string; events: string[] } }).trigger;
    expect(customTrigger.agentId).toBe('reviewer-bot');
    expect(customTrigger.events).toEqual(['task_done', 'waiting_for_user']);
    expect(host.db.getAgentRecord('reviewer-bot')?.activeProgress?.phase).toBe('working');
    expect(host.db.getAgentRecord(agent.id)?.activeProgress).toBeNull();

    // Follow-up from reviewer-bot without notifyEvents/notifyPrompt preserves custom events & prompt
    const followCustom = await pluginEngine.executeTool(
      'reviewer-bot',
      admin.id,
      'plugin_agy_remote_send_message',
      { conversationId: 'conv-custom', prompt: 'Extra detail' },
      { conversationAgentId: 'reviewer-bot' },
    );
    expect((followCustom.output as { trigger: { id: string; events: string[]; promptTemplate: string } }).trigger).toMatchObject({
      id: customTrigger.id,
      events: ['task_done', 'waiting_for_user'],
      promptTemplate: 'Custom wake {{conversationId}} {{event}}',
    });

    // waiting_for_user wakes reviewer-bot once with custom prompt and clears running state
    state.trajectories['conv-custom'] = { status: 'CASCADE_RUN_STATUS_WAITING_FOR_USER', summary: 'Custom Conv' };
    await host.agyBridge.pollNow();
    expect(woken).toHaveLength(3);
    expect(woken[2]).toEqual({ agentId: 'reviewer-bot', prompt: 'Custom wake conv-custom waiting_for_user' });
    expect(host.db.getAgentRecord('reviewer-bot')?.activeProgress).toBeNull();

    // 6. cancel_task deletes auto-created oneShot trigger (no leak) while preserving persistent oneShot=false watch
    const cancelTaskRes = await pluginEngine.executeTool(
      agent.id,
      admin.id,
      'plugin_agy_remote_start_task',
      { prompt: 'Task to cancel', title: 'Cancelled Task' },
      { conversationAgentId: agent.id },
    );
    const cancelTriggerId = (cancelTaskRes.output as { trigger: { id: string } }).trigger.id;
    const persistentWatch = host.pluginTriggers.createTrigger(
      {
        name: 'Persistent Watch',
        pluginId: 'agy-remote',
        conversationId: 'conv-created-1',
        agentId: agent.id,
        events: ['task_done'],
        oneShot: false,
      },
      { userId: admin.id, role: 'admin' },
    );
    await pluginEngine.executeTool(
      agent.id,
      admin.id,
      'plugin_agy_remote_cancel_task',
      { conversationId: 'conv-created-1' },
      { conversationAgentId: agent.id },
    );
    const remainingIds = host.pluginTriggers.listEnabledTriggers('agy-remote').map((t) => t.id);
    expect(remainingIds).not.toContain(cancelTriggerId);
    expect(remainingIds).toContain(persistentWatch.id);
    expect(host.db.getAgentRecord(agent.id)?.activeProgress).toBeNull();
  });

  it('keeps notifyOnDone=false working status past optimistic grace while running and expires cleanly once idle', async () => {
    const { host, admin, token, agent, pluginEngine } = await setupIsolatedHost('rokbot-agy-silent-grace');
    let fakeNow = 1_750_000_000_000;
    const bridge = new AgyRemoteEventBridge(host.db, host.bus, pluginEngine, host.agyRuntime, host.pluginTriggers, {
      pollIntervalMs: 60_000,
      optimisticStartGraceMs: 20_000,
      now: () => fakeNow,
      onAgentWorkChanged: (id) => {
        host.kernel.syncActiveProgress(id, { publish: true });
      },
    });
    const unreg = host.kernel.registerExternalWorkerProvider((id) => bridge.getLiveWorkersForAgent(id));
    cleanups.push(async () => unreg());
    pluginEngine.attachAgyTaskListener((ev) => {
      if (ev.kind === 'started') bridge.noteTaskDispatched(ev);
      else if (ev.kind === 'cancelled') bridge.noteTaskCancelled(ev.conversationId);
    });
    bridge.start();
    cleanups.push(async () => bridge.stop());

    const state: MockAgyState = {
      trajectories: {},
      conversations: {
        'conv-grace': { rootConversationId: 'conv-grace', title: 'Grace Task', runState: 'RUN_STATE_RUNNING' },
      },
      steps: {},
      projects: [],
      sseClients: new Set(),
    };
    const agy = await startMockAgy(state);
    await fetch(`${host.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: agy.url }),
    });

    await pluginEngine.executeTool(
      agent.id,
      admin.id,
      'plugin_agy_remote_send_message',
      { conversationId: 'conv-grace', prompt: 'Long silent run', notifyOnDone: false },
      { conversationAgentId: agent.id },
    );
    expect(host.db.getAgentRecord(agent.id)?.activeProgress?.phase).toBe('working');

    // Trajectory becomes running, and remains working even past the 20s optimistic grace window
    state.trajectories['conv-grace'] = { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Grace Task' };
    await bridge.pollNow();
    fakeNow += 30_000;
    await bridge.pollNow();
    expect(host.db.getAgentRecord(agent.id)?.activeProgress?.phase).toBe('working');

    // Once trajectory returns to IDLE, dispatched tracking is pruned and working state clears
    state.trajectories['conv-grace'] = { status: 'CASCADE_RUN_STATUS_IDLE', summary: 'Grace Task' };
    await bridge.pollNow();
    expect(host.db.getAgentRecord(agent.id)?.activeProgress).toBeNull();
  });
});
