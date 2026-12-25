import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { compareSemver } from '../src/plugins/hot-plug.js';
import { PluginProxyRegistry } from '../src/plugins/proxy-registry.js';
import {
  cancelAgyTask,
  createAgyTask,
  getAgyConversationDetail,
  getAgyEnrichedStatus,
  listAgyConversations,
  listAgyProjects,
  normalizeAgyUpstreamInput,
  respondAgyInteraction,
  sendAgyMessage,
  updateAgyConversation,
} from '../src/plugins/agy-remote-client.js';
import { PromptAssembler } from '../src/kernel/prompt-assembler.js';

describe('Plugin Platform v2 & deep AGY Remote integration', () => {
  let tmpDir: string;
  let server: HostServer;
  let authHeader: Record<string, string>;
  let adminUserId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-plg-v2-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    adminUserId = setup.id;
    const login = server.auth.login(
      { username: 'admin', password: 'password123', deviceName: 'test' },
      'http://127.0.0.1',
    );
    authHeader = { Authorization: `Bearer ${login.token}` };
    await server.start(false);
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('normalizes AGY upstream URLs with ?project= and rejects public/credentialed URLs', () => {
    expect(normalizeAgyUpstreamInput('http://192.168.31.169:55999/?project=de88f8d8-a2fa-40ed-8bb6-cb5b629f85d2')).toEqual({
      origin: 'http://192.168.31.169:55999',
      projectId: 'de88f8d8-a2fa-40ed-8bb6-cb5b629f85d2',
    });
    expect(normalizeAgyUpstreamInput('http://127.0.0.1:55999')).toEqual({
      origin: 'http://127.0.0.1:55999',
      projectId: '',
    });
    expect(normalizeAgyUpstreamInput('auto')).toBeNull();
    expect(normalizeAgyUpstreamInput('https://evil.example.com:55999')).toBeNull();
    expect(normalizeAgyUpstreamInput('http://user:pass@127.0.0.1:55999')).toBeNull();
  });

  it('queries and controls mock Antigravity Connect RPC endpoints', async () => {
    let hubOnline = true;
    const mock = http.createServer((req, res) => {
      const url = req.url ?? '/';
      if (url === '/__agy_health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, hubOnline, hubPid: 1234, runningCount: 1, caffeinate: { enabled: false }, version: '1.2.0' }));
        return;
      }
      if (!hubOnline) {
        res.writeHead(503, { 'content-type': 'text/html' });
        res.end('<!doctype html><html><body>offline</body></html>');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (url.endsWith('/ListProjects')) {
          res.end(JSON.stringify({ projectIds: ['p1'] }));
        } else if (url.endsWith('/ReadProjects')) {
          res.end(JSON.stringify({ projects: [{ id: 'p1', name: 'rokbot', projectResources: { resources: [{ folder: { folderUri: 'file:///tmp/rokbot', defaultBranch: 'main' } }] } }] }));
        } else if (url.endsWith('/GetAllCascadeTrajectories')) {
          res.end(JSON.stringify({ trajectorySummaries: { c1: { status: 'CASCADE_RUN_STATUS_RUNNING', summary: 'Running task', trajectoryId: 't1', stepCount: 2 } } }));
        } else if (url.endsWith('/ListConversations')) {
          res.end(JSON.stringify({ conversations: [{ id: 'c1', metadata: { projectId: 'p1' }, annotations: { title: 'Task Alpha' }, state: { runState: 'RUN_STATE_RUNNING' } }] }));
        } else if (url.endsWith('/GetConversation')) {
          res.end(JSON.stringify({ id: 'c1', metadata: { projectId: 'p1' }, annotations: { title: 'Task Alpha' }, state: { runState: 'RUN_STATE_WAITING' } }));
        } else if (url.endsWith('/GetCascadeTrajectorySteps')) {
          res.end(JSON.stringify({
            steps: [
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'run build' }] } },
              { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'WAITING', plannerResponse: { response: 'Need permission' }, requestedInteraction: { interaction: { permission: { reason: 'Allow npm test' } } }, metadata: { sourceTrajectoryStepInfo: { trajectoryId: 't1' } } },
            ],
          }));
        } else if (url.endsWith('/CreateConversation')) {
          res.end(JSON.stringify({ conversation: { id: 'c2', metadata: { projectId: 'p1' }, annotations: { title: 'New Task' }, state: { runState: 'RUN_STATE_RUNNING' } } }));
        } else if (url.endsWith('/UpdateConversation')) {
          res.end(JSON.stringify({ annotations: { title: 'Renamed' } }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
    const addr = mock.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    try {
      const projects = await listAgyProjects(baseUrl);
      expect(projects[0]?.name).toBe('rokbot');
      const convs = await listAgyConversations(baseUrl, { status: 'running' });
      expect(convs[0]?.title).toBe('Task Alpha');
      const status = await getAgyEnrichedStatus(baseUrl);
      expect(status.runningTasks[0]?.id).toBe('c1');
      const detail = await getAgyConversationDetail(baseUrl, 'c1');
      expect(detail.latestReply).toBe('Need permission');
      expect(detail.pendingInteractions.length).toBe(1);
      const created = await createAgyTask(baseUrl, { prompt: 'do work', projectName: 'rokbot' });
      expect(created.id).toBe('c2');
      expect((await sendAgyMessage(baseUrl, { conversationId: 'c1', prompt: 'continue' })).ok).toBe(true);
      expect((await respondAgyInteraction(baseUrl, { conversationId: 'c1', allow: true })).ok).toBe(true);
      expect((await updateAgyConversation(baseUrl, { conversationId: 'c1', title: 'Renamed' })).ok).toBe(true);
      expect((await cancelAgyTask(baseUrl, { conversationId: 'c1' })).ok).toBe(true);

      hubOnline = false;
      await expect(listAgyProjects(baseUrl)).rejects.toThrow(/offline/i);
    } finally {
      await new Promise<void>((resolve) => mock.close(() => resolve()));
    }
  });

  it('runs cross-plugin trigger engine, permissions, cooldown dedupe, wildcard, and tenant isolation', async () => {
    const woken: Array<{ agentId: string; userId: string; prompt: string }> = [];
    server.pluginTriggers.setWakeBot(async (agentId, userId, prompt) => {
      woken.push({ agentId, userId, prompt });
      return { ok: true };
    });
    server.pluginTriggers.registerPluginMeta('ci-watcher', {
      events: ['build_failed'],
      permissions: { botWake: true, notifications: true },
    });
    server.pluginTriggers.registerPluginMeta('untrusted-ext', {
      events: ['ping'],
      permissions: { botWake: false },
    });

    const trg = server.pluginTriggers.createTrigger(
      {
        name: 'CI Fail',
        pluginId: 'ci-watcher',
        events: ['build_failed'],
        action: 'both',
        agentId: 'main',
        promptTemplate: 'Build failed on {{repo}}',
        cooldownMs: 60_000,
      },
      { userId: adminUserId, role: 'admin' },
    );

    // Tenant isolation: another member cannot see or delete admin's trigger
    expect(server.pluginTriggers.listTriggers({ userId: 'other-user', role: 'member' })).toHaveLength(0);
    expect(() => server.pluginTriggers.deleteTrigger(trg.id, { userId: 'other-user', role: 'member' })).toThrow();

    const first = await server.pluginTriggers.handleEvent({
      pluginId: 'ci-watcher',
      event: 'build_failed',
      ownerUserId: adminUserId,
      data: { repo: 'rokbot' },
    });
    expect(first.fired?.length).toBe(1);
    expect(woken[0]?.prompt).toContain('Build failed on rokbot');

    // Immediate duplicate suppressed by cooldown
    const dup = await server.pluginTriggers.handleEvent({
      pluginId: 'ci-watcher',
      event: 'build_failed',
      ownerUserId: adminUserId,
      data: { repo: 'rokbot' },
    });
    expect(dup.fired?.length).toBe(0);

    // bot.wake permission gating
    const denied = await server.pluginTriggers.handleEvent({
      pluginId: 'untrusted-ext',
      event: 'bot.wake',
      ownerUserId: adminUserId,
      data: { agentId: 'main', prompt: 'hi' },
    });
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe('permission_denied');

    const allowed = await server.pluginTriggers.handleEvent({
      pluginId: 'ci-watcher',
      event: 'bot.wake',
      ownerUserId: adminUserId,
      data: { agentId: 'main', prompt: 'allowed wake' },
    });
    expect(allowed.ok).toBe(true);
  });

  it('serves generic trigger CRUD/test routes, reload, upgrade, and dynamic promptInstructions', async () => {
    // 1. Trigger REST CRUD + test
    const createRes = await fetch(`${server.url}/local/plugins/triggers`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Rest Trigger', pluginId: 'demo-src', events: ['done'], agentId: 'main', action: 'notify' }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { ok: boolean; trigger: { id: string } };
    expect(created.ok).toBe(true);

    const listRes = await fetch(`${server.url}/local/plugins/triggers`, { headers: authHeader });
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as { triggers: unknown[] }).triggers.length).toBeGreaterThanOrEqual(1);

    const testRes = await fetch(`${server.url}/local/plugins/triggers/${created.trigger.id}/test`, {
      method: 'POST',
      headers: authHeader,
    });
    expect(testRes.status).toBe(200);

    const delRes = await fetch(`${server.url}/local/plugins/triggers/${created.trigger.id}`, {
      method: 'DELETE',
      headers: authHeader,
    });
    expect(delRes.status).toBe(200);

    // 2. Dynamic promptInstructions injection via PromptAssembler
    const engine = getPluginEngine(server.db);
    engine.installPlugin({ pluginId: 'agy-remote' });
    const assembler = new PromptAssembler(server.db);
    const agent = server.db.listAgentRecordsForUser(adminUserId, 'admin')[0]!;
    const assembled = assembler.assemble({
      speaker: agent,
      conversation: agent,
      userId: adminUserId,
      role: 'parent',
      isGroup: false,
      boxAvailable: false,
      boxMode: 'none',
    });
    expect(assembled.prompt).toContain('## Plugin instructions');
    expect(assembled.prompt).toContain('plugin_agy_remote_status');

    // Disable plugin -> instructions disappear dynamically
    engine.togglePlugin('agy-remote', false);
    const assembledOff = assembler.assemble({
      speaker: agent,
      conversation: agent,
      userId: adminUserId,
      role: 'parent',
      isGroup: false,
      boxAvailable: false,
      boxMode: 'none',
    });
    expect(assembledOff.prompt).not.toContain('plugin_agy_remote_status');

    // 3. Reload endpoint + compareSemver + override/upgrade
    expect(compareSemver('2.0.0', '1.2.0')).toBe(1);
    const reloadRes = await fetch(`${server.url}/local/plugins/marketplace/reload`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });
    expect(reloadRes.status).toBe(200);

    const upgradeRes = await fetch(`${server.url}/local/plugins/marketplace/upgrade`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({
        pluginId: 'agy-remote',
        bundle: {
          manifest: {
            id: 'agy-remote',
            apiVersion: 2,
            version: '2.0.0',
            name: { zh: 'AGY Remote', en: 'AGY Remote' },
            category: 'development',
            promptInstructions: 'Custom v2 instruction',
          },
          files: [{ path: 'ui/index.html', content: '<h1>v2</h1>' }],
        },
      }),
    });
    expect(upgradeRes.status).toBe(200);
    const upgraded = (await upgradeRes.json()) as { plugin: { version: string; overridingBuiltin?: boolean } };
    expect(upgraded.plugin.version).toBe('2.0.0');
    expect(upgraded.plugin.overridingBuiltin).toBe(true);

    // Reverting built-in override restores built-in manifest
    const reverted = engine.uninstallPlugin('agy-remote');
    expect(reverted.revertedToBuiltin).toBe(true);
    expect(engine.getInstalled('agy-remote')?.version).toBe('1.2.0');
  });

  it('routes /plugins/<id>/* generically via PluginProxyRegistry', async () => {
    const reg = new PluginProxyRegistry();
    const seen: string[] = [];
    reg.register('demo-proxy', {
      handleHttp: (_req, _res, url) => {
        seen.push(`http:${url.pathname}`);
        return true;
      },
      handleUpgrade: (_req, _sock, _head, url) => {
        seen.push(`ws:${url.pathname}`);
        return true;
      },
    });
    expect(await reg.handleHttp({} as http.IncomingMessage, {} as http.ServerResponse, new URL('http://localhost/plugins/demo-proxy/a'), {})).toBe(true);
    expect(await reg.handleUpgrade({} as http.IncomingMessage, {} as never, Buffer.alloc(0), new URL('http://localhost/plugins/demo-proxy/ws'), {})).toBe(true);
    expect(await reg.handleHttp({} as http.IncomingMessage, {} as http.ServerResponse, new URL('http://localhost/plugins/missing/a'), {})).toBe(false);
    expect(seen).toEqual(['http:/plugins/demo-proxy/a', 'ws:/plugins/demo-proxy/ws']);
  });
});
