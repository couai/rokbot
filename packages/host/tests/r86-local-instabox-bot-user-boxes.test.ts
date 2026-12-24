import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

interface MockBoxd {
  url: string;
  vncUrl: string;
  requests: Array<{ path: string; method: string; auth?: string; cookie?: string; body?: unknown }>;
  close: () => Promise<void>;
}

async function startMockBoxd(label: string, expectedToken?: string, expectedCookie?: string): Promise<MockBoxd> {
  const requests: MockBoxd['requests'] = [];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown = undefined;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    requests.push({
      path: u.pathname,
      method: req.method ?? 'GET',
      auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
      body,
    });

    if (u.pathname === '/health') {
      if (expectedToken && req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'bad token' } }));
        return;
      }
      if (expectedCookie && req.headers.cookie !== expectedCookie) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'forbidden', message: 'missing edge cookie' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ready: true, label, services: { desktop: true, window: { available: true } } }));
      return;
    }

    if (u.pathname === '/v1/exec' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'exec-1',
          stdout: `FROM=${label}`,
          stderr: '',
          stdoutBase64: false,
          stderrBase64: false,
          exitCode: 0,
          signal: null,
          timedOut: false,
          cancelled: false,
          truncated: false,
          durationMs: 5,
        }),
      );
      return;
    }

    if (u.pathname === '/vnc.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><head></head><body>VNC-${label}</body></html>`);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const url = `http://127.0.0.1:${addr.port}`;
  return {
    url,
    vncUrl: url,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('r86: Local Box, Multi-Box Registry, Instabox Onboarding, Per-Bot & Per-User Boxes', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(
    opts: Parameters<typeof createHostServer>[0] extends infer T ? Omit<T, 'dataDir' | 'port'> : never = {},
  ) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r86-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      ...opts,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    await server.start(false);
    const adminLogin = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
    });
    const adminCookie = (adminLogin.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

    const adminJson = async (method: string, route: string, body?: unknown) => {
      const res = await fetch(`${server.url}/admin/api${route}`, {
        method,
        headers: {
          Cookie: adminCookie,
          'x-rokbot-csrf': '1',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return { tmpDir, server, adminCookie, adminJson };
  }

  it('auto-discovers built-in Local Box (kind=local), renders clean Admin UI without "独立远程 Box" mislabel, and compiles every <script>', async () => {
    const boxLocal = await startMockBoxd('LOCAL-A', 'tok-local-a');
    cleanups.push(boxLocal.close);

    const ctx = await setupHost({
      boxMode: 'local',
      boxExecUrl: boxLocal.url,
      boxWindowUrl: boxLocal.url,
      boxDesktopVncUrl: boxLocal.vncUrl,
      boxToken: 'tok-local-a',
    });

    expect(ctx.server.boxManager.getMode()).toBe('local');
    const boxesRes = await ctx.adminJson('GET', '/boxes');
    expect(boxesRes.status).toBe(200);
    const boxes = boxesRes.json.boxes as Array<Record<string, unknown>>;
    expect(boxes.length).toBe(1);
    expect(boxes[0]!.id).toBe('local');
    expect(boxes[0]!.kind).toBe('local');
    expect(boxes[0]!.builtin).toBe(true);
    expect(boxes[0]!.isDefault).toBe(true);
    expect(boxes[0]!.name).toBe('本机 Box');
    // Token must be redacted
    expect(boxes[0]!.hasToken).toBe(true);
    expect(JSON.stringify(boxes[0])).not.toContain('tok-local-a');

    // Cannot delete built-in local box
    const delBuiltin = await ctx.adminJson('DELETE', '/boxes/local');
    expect(delBuiltin.status).toBe(400);

    // Health test passes
    const testRes = await ctx.adminJson('POST', '/boxes/local/test');
    expect(testRes.status).toBe(200);
    expect(testRes.json.ok).toBe(true);
    expect(testRes.json.status).toBe('running');

    // Admin HTML check: new UI markers present, old misleading label removed, all <script> tags parse cleanly
    const html = await (await fetch(`${ctx.server.url}/admin/`)).text();
    expect(html).toContain('本机 / 容器 Box');
    expect(html).toContain('一键接入 Instabox 云电脑');
    expect(html).toContain('指定 Bot 单独 Box');
    expect(html).toContain('多用户 Box 策略与用户专属 Box 分配');
    expect(html).not.toContain('独立远程 Box 配置');
    expect(html).not.toContain('远程沙箱 (Remote Box)');

    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const m of scripts) {
      const code = m[1] ?? '';
      if (!code.trim()) continue;
      expect(() => new Function(code)).not.toThrow();
    }
  });

  it('supports Multi-Box Registry CRUD, secret redaction, and rejects persisted ibk_ API keys', async () => {
    const boxB = await startMockBoxd('REMOTE-B', 'secret-tok-b', '__Host-instabox_port_auth=ibp_edge_cookie_9999');
    cleanups.push(boxB.close);

    const ctx = await setupHost({ boxMode: 'local' });

    // Reject API key persistence
    const rejectKey = await ctx.adminJson('POST', '/boxes', {
      name: 'Bad Box',
      kind: 'remote',
      endpoint: { url: boxB.url, apiKey: 'ibk_should_never_be_saved_123456' },
    });
    expect(rejectKey.status).toBe(400);

    const created = await ctx.adminJson('POST', '/boxes', {
      id: 'node-b',
      name: '东京节点',
      kind: 'remote',
      endpoint: {
        url: boxB.url,
        token: 'secret-tok-b',
        edgeCookie: '__Host-instabox_port_auth=ibp_edge_cookie_9999',
        privateNetwork: true,
      },
    });
    expect(created.status).toBe(201);
    const createdStr = JSON.stringify(created.json);
    expect(createdStr).not.toContain('secret-tok-b');
    expect(createdStr).not.toContain('ibp_edge_cookie_9999');
    expect((created.json.box as Record<string, unknown>).hasToken).toBe(true);
    expect((created.json.box as Record<string, unknown>).hasEdgeCookie).toBe(true);

    const testRes = await ctx.adminJson('POST', '/boxes/node-b/test');
    expect(testRes.status).toBe(200);
    expect(testRes.json.ok).toBe(true);
    const healthReq = boxB.requests.find((r) => r.path === '/health');
    expect(healthReq?.auth).toBe('Bearer secret-tok-b');
    expect(healthReq?.cookie).toBe('__Host-instabox_port_auth=ibp_edge_cookie_9999');
  });

  it('onboards Instabox cloud desktop with in-memory-only API key (never written to DB or exec cmd)', async () => {
    const fakeApiKey = 'ibk_test_super_secret_key_1234567890';
    const fakeEdgeToken = 'ibp_edge_token_abcdef123456';
    let capturedExecCmd = '';
    let capturedExecEnvs: Record<string, string> | undefined;
    let capturedNodeToken = '';

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const headers = new Headers(init?.headers);

      if (url === 'https://api.instabox.sh/v1/snapshots' && method === 'GET') {
        return new Response(
          JSON.stringify({ snapshots: [{ id: 'sn_slim_1', name: 'box-native-root-v2-slim', status: 'ready' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api.instabox.sh/v1/machines' && method === 'POST') {
        return new Response(
          JSON.stringify({ machineId: 'm_test0001', machine: { id: 'm_test0001', name: body.name, state: 'creating' } }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api.instabox.sh/v1/machines/m_test0001' && method === 'GET') {
        return new Response(
          JSON.stringify({ id: 'm_test0001', name: 'ib-cloud', state: 'running', runtime: { ready: true } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api.instabox.sh/v1/machines/m_test0001/exec' && method === 'POST') {
        capturedExecCmd = String(body.cmd ?? '');
        capturedExecEnvs = body.envs as Record<string, string> | undefined;
        capturedNodeToken = capturedExecEnvs?.ROKBOT_NODE_TOKEN ?? '';
        return new Response(JSON.stringify({ exitCode: 0, stdout: '{"ok":true}', stderr: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://api.instabox.sh/v1/machines/m_test0001/ports' && method === 'GET') {
        return new Response(JSON.stringify({ ports: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://api.instabox.sh/v1/machines/m_test0001/ports' && method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'p_1',
            port: 18443,
            url: 'https://18443-m_test0001.instabox.tech',
            access: 'private',
            token: fakeEdgeToken,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://18443-m_test0001.instabox.tech/health') {
        expect(headers.get('authorization')).toBe(`Bearer ${capturedNodeToken}`);
        expect(headers.get('cookie')).toBe(`__Host-instabox_port_auth=${fakeEdgeToken}`);
        return new Response(JSON.stringify({ ok: true, ready: true, services: { desktop: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'unexpected ' + url }), { status: 404 });
    };

    const ctx = await setupHost({ boxMode: 'local', fetchImpl: mockFetch });
    const res = await ctx.adminJson('POST', '/boxes/instabox', {
      apiKey: fakeApiKey,
      name: 'My Instabox',
      assignBotId: 'main',
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.created).toBe(true);
    expect(res.json.desktopReady).toBe(true);

    // Token passed strictly via envs, never interpolated into shell command
    expect(capturedNodeToken.length).toBeGreaterThanOrEqual(32);
    expect(capturedExecCmd).not.toContain(capturedNodeToken);
    expect(capturedExecCmd).not.toContain(fakeApiKey);

    // Registered as instabox box and bound to main
    const regBox = res.json.box as Record<string, unknown>;
    expect(regBox.kind).toBe('instabox');
    expect(ctx.server.boxManager.getBotBinding('main')).toBe(regBox.id);

    // Zero API key or edge token leaked to API response or SQLite
    expect(JSON.stringify(res.json)).not.toContain(fakeApiKey);
    expect(JSON.stringify(res.json)).not.toContain(fakeEdgeToken);
    const dbDump = JSON.stringify(
      ctx.server.db.db.prepare('SELECT settings_json FROM host_settings').all(),
    );
    expect(dbDump).not.toContain(fakeApiKey);
    expect(dbDump).not.toContain('ibk_');
  });

  it('enforces per-Bot dedicated Box binding without silent fallback and routes VNC tickets', async () => {
    const boxA = await startMockBoxd('BOX-A', 'tok-a');
    const boxB = await startMockBoxd('BOX-B', 'tok-b', '__Host-instabox_port_auth=ibp_vnc_b_123456');
    cleanups.push(boxA.close, boxB.close);

    const ctx = await setupHost({
      boxMode: 'local',
      boxExecUrl: boxA.url,
      boxWindowUrl: boxA.url,
      boxDesktopVncUrl: boxA.vncUrl,
      boxToken: 'tok-a',
    });
    const adminUser = ctx.server.db.listUsers()[0]!;
    const makeAgent = (id: string, ownerUserId: string, name: string) => {
      const now = Date.now();
      ctx.server.db.insertAgent({
        id,
        ownerUserId,
        name,
        title: name,
        description: '',
        role: 'assistant',
        avatarPath: null,
        avatarVersion: 1,
        avatarShape: 'orb',
        avatarColor: 'blue',
        isActive: false,
        isRunning: false,
        isComposingMessage: false,
        hasUnread: false,
        unreadCount: 0,
        lastViewedAtMs: 0,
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
      });
      return { id, ownerUserId, name };
    };
    const botB = makeAgent('bot-b', adminUser.id, 'Bot B');
    const botNone = makeAgent('bot-none', adminUser.id, 'Bot None');
    const botHost = makeAgent('bot-host', adminUser.id, 'Bot Host');

    await ctx.adminJson('POST', '/boxes', {
      id: 'box-b',
      name: 'Instabox B',
      kind: 'instabox',
      endpoint: {
        url: boxB.url,
        execUrl: boxB.url,
        desktopVncUrl: boxB.vncUrl,
        token: 'tok-b',
        edgeCookie: '__Host-instabox_port_auth=ibp_vnc_b_123456',
        privateNetwork: true,
      },
    });

    await ctx.adminJson('PUT', `/bots/${botB.id}/box`, { executionBoxId: 'box-b' });
    await ctx.adminJson('PUT', `/bots/${botNone.id}/box`, { executionBoxId: 'none' });
    await ctx.adminJson('PUT', `/bots/${botHost.id}/box`, { executionBoxId: 'host' });

    // main inherits default local Box A
    const execMain = await ctx.server.kernel.tools.execute('main', adminUser.id, 'box_exec', { command: 'whoami' });
    expect(execMain.isError).toBe(false);
    expect(String((execMain.output as { stdout: string }).stdout)).toBe('FROM=BOX-A');

    // botB routes to Box B
    const execB = await ctx.server.kernel.tools.execute(botB.id, adminUser.id, 'box_exec', { command: 'whoami' });
    expect(execB.isError).toBe(false);
    expect(String((execB.output as { stdout: string }).stdout)).toBe('FROM=BOX-B');

    // VNC proxy routes botB's ticket to Box B with edgeCookie
    const ticketB = ctx.server.boxManager.issueVncTicket(botB.id, 'desktop', '1', { userId: adminUser.id, boxId: 'box-b' });
    const vncResB = await fetch(`${ctx.server.url}/vnc/desktop/vnc.html?ticket=${encodeURIComponent(ticketB)}`);
    expect(vncResB.status).toBe(200);
    expect(await vncResB.text()).toContain('VNC-BOX-B');
    expect(boxB.requests.find((r) => r.path === '/vnc.html')?.cookie).toBe('__Host-instabox_port_auth=ibp_vnc_b_123456');

    // botNone hides box tools & fails closed
    expect(ctx.server.kernel.tools.getToolsForAgent(botNone.id).map((t) => t.name)).not.toContain('box_exec');
    const execNone = await ctx.server.kernel.tools.execute(botNone.id, adminUser.id, 'box_exec', { command: 'whoami' });
    expect(execNone.isError).toBe(true);
    expect(String((execNone.output as { error: string }).error)).toContain('E_NO_BOX');

    // botHost executes locally on Host
    const execHost = await ctx.server.kernel.tools.execute(botHost.id, adminUser.id, 'box_exec', { command: 'echo ON-HOST' });
    expect(execHost.isError).toBe(false);
    expect(String((execHost.output as { stdout: string }).stdout)).toContain('ON-HOST');

    // Delete box-b -> botB MUST fail closed with E_BOX_UNAVAILABLE (never fall back to BOX-A)
    const beforeCountA = boxA.requests.filter((r) => r.path === '/v1/exec').length;
    await ctx.adminJson('DELETE', '/boxes/box-b');
    const execBAfterDelete = await ctx.server.kernel.tools.execute(botB.id, adminUser.id, 'box_exec', { command: 'whoami' });
    expect(execBAfterDelete.isError).toBe(true);
    expect(String((execBAfterDelete.output as { error: string }).error)).toContain('E_BOX_UNAVAILABLE');
    expect(boxA.requests.filter((r) => r.path === '/v1/exec').length).toBe(beforeCountA);
  });

  it('supports per-User Box assignment and 3-tier tenant box policy', async () => {
    const boxA = await startMockBoxd('BOX-A', 'tok-a');
    const boxAlice = await startMockBoxd('BOX-ALICE', 'tok-alice');
    cleanups.push(boxA.close, boxAlice.close);

    const ctx = await setupHost({
      boxMode: 'local',
      boxExecUrl: boxA.url,
      boxWindowUrl: boxA.url,
      boxToken: 'tok-a',
    });

    await ctx.adminJson('POST', '/boxes', {
      id: 'alice-box',
      name: 'Alice Box',
      kind: 'remote',
      endpoint: { url: boxAlice.url, execUrl: boxAlice.url, token: 'tok-alice', privateNetwork: true },
    });

    const userRes = await ctx.adminJson('POST', '/users', {
      username: 'alice',
      displayName: 'Alice',
      password: 'alice-password-123',
      role: 'member',
      box: { executionBoxId: 'alice-box', preset: 'high', idleStopMinutes: 45, enabled: true },
    });
    expect(userRes.status).toBe(201);
    const aliceId = String((userRes.json.user as { id: string }).id);
    const now = Date.now();
    ctx.server.db.insertAgent({
      id: 'alice-bot',
      ownerUserId: aliceId,
      name: 'Alice Bot',
      title: 'Alice Bot',
      description: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'orb',
      avatarColor: 'blue',
      isActive: false,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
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
    });
    const aliceBot = { id: 'alice-bot' };

    // Alice's bot inherits Alice's assigned Box
    const execAlice = await ctx.server.kernel.tools.execute(aliceBot.id, aliceId, 'box_exec', { command: 'id' });
    expect(execAlice.isError).toBe(false);
    expect(String((execAlice.output as { stdout: string }).stdout)).toBe('FROM=BOX-ALICE');

    // Disable Alice's Box -> Alice's bot cannot execute box tools
    const disableRes = await ctx.adminJson('PUT', `/users/${aliceId}/box`, { enabled: false });
    expect(disableRes.status).toBe(200);
    expect(ctx.server.kernel.tools.getToolsForAgent(aliceBot.id).map((t) => t.name)).not.toContain('box_exec');
    const execDisabled = await ctx.server.kernel.tools.execute(aliceBot.id, aliceId, 'box_exec', { command: 'id' });
    expect(execDisabled.isError).toBe(true);

    // Tenant Box Policy CRUD across shared -> per-user -> advanced
    for (const mode of ['shared', 'per-user', 'advanced'] as const) {
      const pRes = await ctx.adminJson('PUT', '/tenant-box-policy', { mode });
      expect(pRes.status).toBe(200);
      expect((pRes.json.policy as { mode: string }).mode).toBe(mode);
    }
    const getPol = await ctx.adminJson('GET', '/tenant-box-policy');
    expect((getPol.json.policy as { mode: string }).mode).toBe('advanced');
  });
});
