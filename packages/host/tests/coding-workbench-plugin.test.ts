import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { getPluginEngine } from '../src/plugins/engine.js';

describe('Coding Workbench Plugin v2 (proxy tunnel, auth, Bot tools, triggers & notifications)', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminToken: string;
  let adminUserId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-wb-plg-'));
    server = createHostServer({ dataDir: path.join(tmpDir, 'data'), port: 0, forceDemoLlm: true });
    const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    adminUserId = setup.id;
    await server.start(false);
    adminToken = server.auth.pair(
      { deviceName: 'AdminDesktop', platform: 'macos', clientDeviceId: 'desk-1', password: 'password123' },
      server.url,
    ).token;

    // Install & enable coding-workbench plugin
    const inst = await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'coding-workbench' }),
    });
    expect(inst.status).toBe(200);
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('proxies HTTP/UI through /local/plugins/coding-workbench/proxy-tunnel, enforces auth, runs Bot tools, and dispatches task_done + waiting_for_user triggers', async () => {
    // 1. Unauthenticated access to /plugins/coding-workbench/ is rejected
    const unauth = await fetch(`${server.url}/plugins/coding-workbench/`, {
      headers: { Accept: 'application/json' },
    });
    expect(unauth.status).toBe(401);

    // 2. Connect mock desktop proxy-tunnel
    const wsUrl = `${server.url.replace('http://', 'ws://')}/local/plugins/coding-workbench/proxy-tunnel?machineId=desk-mac-1`;
    const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${adminToken}` } });
    const requestsSeen: string[] = [];
    const headersSeen: Array<{ method: string; path: string; headers: Record<string, unknown> }> = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (msg.type === 'welcome') {
        ws.send(
          JSON.stringify({
            type: 'hello',
            label: 'MacBook Pro',
            platform: 'darwin',
            hubOnline: true,
            hubPid: 4242,
            hubPort: 18998,
            runningCount: 1,
            waitingCount: 0,
            engines: { codex: true, claude: true },
          }),
        );
        return;
      }
      if (msg.type === 'http_req') {
        const reqId = String(msg.reqId);
        const reqPath = String(msg.path || '/');
        requestsSeen.push(`${String(msg.method)} ${reqPath}`);
        headersSeen.push({
          method: String(msg.method),
          path: reqPath,
          headers: (msg.headers && typeof msg.headers === 'object' ? msg.headers : {}) as Record<string, unknown>,
        });
        let status = 200;
        let headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
        let body = '';
        if (reqPath === '/' || reqPath.startsWith('/?')) {
          headers = { 'content-type': 'text/html; charset=utf-8' };
          body = '<!doctype html><html><body>Mock Workbench UI</body></html>';
        } else if (reqPath === '/api/health') {
          body = JSON.stringify({
            ok: true,
            engines: { codex: true, claude: true },
            runningCount: 1,
            waitingCount: 0,
            engineDetails: [{ id: 'codex', available: true, version: '0.180.0' }],
          });
        } else if (reqPath === '/api/projects') {
          body = JSON.stringify({ ok: true, projects: [{ id: 'p1', name: 'rokbot', path: '/tmp/rokbot', branch: 'main' }] });
        } else if (reqPath === '/api/threads' && msg.method === 'POST') {
          status = 201;
          body = JSON.stringify({ ok: true, thread: { id: 'thr-1', projectId: 'p1', title: 'Fix Codex probe', status: 'idle' } });
        } else if (reqPath.startsWith('/api/threads/thr-1/turns') && msg.method === 'POST') {
          body = JSON.stringify({ ok: true });
        } else if (reqPath.startsWith('/api/threads/thr-1/diff')) {
          body = JSON.stringify({ branch: 'main', ahead: 1, behind: 0, files: [{ path: 'a.ts', status: 'M', additions: 2, deletions: 1, patch: '+x\n-y' }] });
        } else {
          body = JSON.stringify({ ok: true });
        }
        ws.send(JSON.stringify({ type: 'http_res_start', reqId, status, headers }));
        ws.send(JSON.stringify({ type: 'http_res_chunk', reqId, data: Buffer.from(body, 'utf8').toString('base64') }));
        ws.send(JSON.stringify({ type: 'http_res_end', reqId }));
      }
    });

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    // Allow hello frame to register
    await new Promise((r) => setTimeout(r, 80));

    try {
      // 3. proxy-machines lists connected machine with engines metadata
      const machRes = await fetch(`${server.url}/local/plugins/coding-workbench/proxy-machines`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(machRes.status).toBe(200);
      const machJson = (await machRes.json()) as { machines: Array<{ machineId: string; engines: { codex: boolean } }> };
      expect(machJson.machines[0]?.machineId).toBe('desk-mac-1');
      expect(machJson.machines[0]?.engines.codex).toBe(true);

      // 4. Ticket -> signed cookie -> proxied HTML UI
      const engine = getPluginEngine(server.db, { bus: server.bus });
      const ticketRes = engine.issueUiTicket('coding-workbench', adminUserId);
      expect(ticketRes.url.startsWith('/plugins/coding-workbench/?ticket=')).toBe(true);
      const legacyRedirectRes = await fetch(
        `${server.url}/plugin-ui/coding-workbench/?theme=dark&lang=zh&machine=desk-mac-1&ticket=${encodeURIComponent(ticketRes.ticket)}`,
        { redirect: 'manual' },
      );
      expect(legacyRedirectRes.status).toBe(302);
      expect(legacyRedirectRes.headers.get('location')).toBe(
        `/plugins/coding-workbench/?theme=dark&lang=zh&machine=desk-mac-1&ticket=${encodeURIComponent(ticketRes.ticket)}`,
      );
      const uiRes = await fetch(`${server.url}${ticketRes.url}`, { headers: { Accept: 'text/html' } });
      expect(uiRes.status).toBe(200);
      expect(uiRes.headers.get('x-frame-options')).toBeNull();
      expect(await uiRes.text()).toContain('Mock Workbench UI');

      // 4b. Proxied remote POST strips Origin header before forwarding to loopback tunnel
      const postRes = await fetch(`${server.url}/plugins/coding-workbench/api/threads`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          Origin: 'https://mobile.example.com',
        },
        body: JSON.stringify({ projectId: 'p1', title: 'Remote thread' }),
      });
      expect(postRes.status).toBe(201);
      const forwardedPost = headersSeen.find((h) => h.method === 'POST' && h.path === '/api/threads');
      expect(forwardedPost).toBeDefined();
      const forwardedKeys = Object.keys(forwardedPost!.headers).map((k) => k.toLowerCase());
      expect(forwardedKeys).not.toContain('origin');

      // 5. Bot LLM tools: status, projects, start_task (with notifyOnDone), get_diff
      const statusOut = await engine.executeTool('main', adminUserId, 'plugin_coding_workbench_status', {});
      expect(statusOut.isError).toBeFalsy();
      expect((statusOut.output as { online: boolean }).online).toBe(true);

      const projOut = await engine.executeTool('main', adminUserId, 'plugin_coding_workbench_projects', {});
      expect((projOut.output as { projects: Array<{ id: string }> }).projects[0]?.id).toBe('p1');

      const startOut = await engine.executeTool('main', adminUserId, 'plugin_coding_workbench_start_task', {
        projectId: 'p1',
        prompt: 'Fix detection',
        notifyOnDone: true,
        notifyAgentId: 'main',
      });
      expect(startOut.isError).toBeFalsy();
      expect((startOut.output as { threadId: string; url: string }).url).toBe('/plugins/coding-workbench/c/thr-1');

      const diffOut = await engine.executeTool('main', adminUserId, 'plugin_coding_workbench_get_diff', { threadId: 'thr-1' });
      expect((diffOut.output as { files: unknown[] }).files).toHaveLength(1);

      // 6. Verify manifest declares no home.banner slot (bottom-left >_ button is canonical entry)
      const rtRes = await fetch(`${server.url}/local/plugins/runtime?agentId=main`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const rt = (await rtRes.json()) as {
        workbenchTabs: Array<{ id: string; renderMode: string; entryUrl?: string }>;
        slots: Record<string, Array<{ pluginId: string }>>;
      };
      expect(rt.workbenchTabs.find((t) => t.id === 'coding-workbench')).toMatchObject({
        renderMode: 'iframe',
        entryUrl: '/plugins/coding-workbench/',
      });
      expect((rt.slots['home.banner'] ?? []).some((s) => s.pluginId === 'coding-workbench')).toBe(false);

      // 7. waiting_for_user & task_done frames emit notifications with deep link
      ws.send(
        JSON.stringify({
          type: 'waiting_for_user',
          threadId: 'thr-1',
          title: 'Fix Codex probe',
          projectId: 'p1',
          approvalId: 'app-1',
          approvalTitle: '审批命令执行',
        }),
      );
      ws.send(
        JSON.stringify({
          type: 'task_done',
          threadId: 'thr-1',
          title: 'Fix Codex probe',
          projectId: 'p1',
          elapsedSec: 12,
        }),
      );
      await new Promise((r) => setTimeout(r, 150));

      const notifs = server.db.db
        .prepare("SELECT title, deep_link FROM notifications WHERE user_id = ? AND agent_id = 'coding-workbench'")
        .all(adminUserId) as Array<{ title: string; deep_link: string }>;
      expect(notifs.some((n) => n.title.includes('等待审批') && n.deep_link.includes('rokbot://plugins/coding-workbench?c=thr-1'))).toBe(true);
      expect(notifs.some((n) => n.title.includes('任务完成') && n.deep_link.includes('rokbot://plugins/coding-workbench?c=thr-1'))).toBe(true);

      const activities = server.db.db
        .prepare("SELECT agent_id, title, payload_json FROM activity_inbox WHERE user_id = ? AND kind = 'plugin-task'")
        .all(adminUserId) as Array<{ agent_id: string | null; title: string; payload_json: string }>;
      expect(activities.some((a) => a.agent_id === null && a.title.includes('等待审批') && a.payload_json.includes('"pluginId":"coding-workbench"'))).toBe(true);
      expect(activities.some((a) => a.agent_id === null && a.title.includes('任务完成') && a.payload_json.includes('"threadId":"thr-1"'))).toBe(true);
    } finally {
      ws.close();
    }
  });
});
