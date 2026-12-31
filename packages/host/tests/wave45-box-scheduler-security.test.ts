import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxdClient } from '../src/box/client.js';
import { MAX_VNC_VIEWERS, VNC_VIEWER_TTL_MS, VncSessions } from '../src/box/client/vnc.js';
import type { ToolCall } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { deleteAgents } from '../src/server/rpc/agents.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function bootHost(opts: {
  boxMode?: 'none' | 'host' | 'local' | 'remote';
  boxExecUrl?: string;
  hostBoxWorkspaceDir?: string;
  hostBoxAllowedRoots?: string[];
} = {}) {
  const tmpDir = mkTmpDir('rokbot-w45-');
  const server: HostServer = createHostServer({
    dataDir: tmpDir,
    port: 0,
    forceDemoLlm: true,
    boxMode: opts.boxMode ?? 'none',
    ...(opts.boxExecUrl ? { boxExecUrl: opts.boxExecUrl, boxWindowUrl: opts.boxExecUrl } : {}),
    ...(opts.hostBoxWorkspaceDir ? { hostBoxWorkspaceDir: opts.hostBoxWorkspaceDir } : {}),
    ...(opts.hostBoxAllowedRoots ? { hostBoxAllowedRoots: opts.hostBoxAllowedRoots } : {}),
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
  await server.start(false);
  cleanups.push(() => server.stop());

  const adminLogin = await server.auth.loginAsync(
    { username: 'admin', password: 'admin-password-123', platform: 'desktop', deviceName: 'AdminDesk' },
    server.url,
  );
  const memberUser = server.auth.createUser({
    username: 'member1',
    displayName: 'Member One',
    password: 'member-password-123',
    role: 'member',
  });
  const memberDev1 = await server.auth.loginAsync(
    { username: 'member1', password: 'member-password-123', platform: 'ios', deviceName: 'Phone1' },
    server.url,
  );
  const memberDev2 = await server.auth.loginAsync(
    { username: 'member1', password: 'member-password-123', platform: 'web', deviceName: 'Web2' },
    server.url,
  );

  return { server, tmpDir, admin, adminLogin, memberUser, memberDev1, memberDev2 };
}

function insertTestAgent(db: HostDatabase, id: string, ownerUserId: string, name = id): void {
  const now = Date.now();
  db.insertAgent({
    id,
    ownerUserId,
    name,
    title: name,
    description: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'blob',
    avatarColor: '#3B82F6',
    isActive: false,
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
  });
}

describe('Wave 45C Box, Scheduler, Webhook & Approval Security', () => {
  /* ------------------------------------------------------------------ */
  /* 1. BoxdClient privateNetwork:true hostname DNS SSRF & pinning      */
  /* ------------------------------------------------------------------ */
  it('1. BoxdClient with privateNetwork:true blocks metadata/link-local/unspecified DNS targets and pins resolved IPs', async () => {
    let serverHits = 0;
    const srv = http.createServer((req, res) => {
      serverHits += 1;
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ready: true }));
        return;
      }
      if (req.url === '/v1/files/stat?path=%2Fredir') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest' });
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as net.AddressInfo).port;

    // 1a. Hostname resolving to blocked metadata / link-local / unspecified IPs is rejected even with privateNetwork:true
    for (const blockedIp of ['169.254.169.254', 'fe80::1', '0.0.0.0', '::']) {
      const client = new BoxdClient(
        {
          execBaseUrl: `http://box-rebind.example.test:${port}`,
          windowBaseUrl: `http://box-rebind.example.test:${port}`,
          token: 'secret-tok',
          privateNetwork: true,
        },
        globalThis.fetch,
        undefined,
        async () => [{ address: blockedIp, family: blockedIp.includes(':') ? 6 : 4 }],
      );
      await expect(client.health()).rejects.toMatchObject({ name: 'BoxdError', status: 403, code: 'ssrf_blocked' });
    }
    expect(serverHits).toBe(0);

    // 1b. Literal metadata / link-local / unspecified IPs are also blocked with privateNetwork:true
    for (const badHost of ['169.254.169.254', '[fe80::1]', '0.0.0.0', 'metadata.google.internal']) {
      const client = new BoxdClient({
        execBaseUrl: `http://${badHost}:${port}`,
        windowBaseUrl: `http://${badHost}:${port}`,
        privateNetwork: true,
      });
      await expect(client.health()).rejects.toMatchObject({ name: 'BoxdError', status: 403, code: 'ssrf_blocked' });
    }

    // 1c. Hostname resolving to private/loopback IP with privateNetwork:true succeeds via pinned fetch (preventing rebinding)
    let lookupCalls = 0;
    const pinnedClient = new BoxdClient(
      {
        execBaseUrl: `http://private-box.example.test:${port}`,
        windowBaseUrl: `http://private-box.example.test:${port}`,
        token: 'secret-tok',
        privateNetwork: true,
      },
      globalThis.fetch,
      undefined,
      async () => {
        lookupCalls += 1;
        // First lookup returns 127.0.0.1; if pinning didn't work, Node's native DNS would fail on *.example.test
        return [{ address: '127.0.0.1', family: 4 }];
      },
    );
    await expect(pinnedClient.health()).resolves.toMatchObject({ ok: true, ready: true });
    expect(lookupCalls).toBe(1);
    expect(serverHits).toBe(1);

    // 1d. Redirects are still blocked for privateNetwork:true hostnames using pinned fetch
    await expect(pinnedClient.statFile('/redir')).rejects.toThrow(/unexpected redirect/i);
  });

  /* ------------------------------------------------------------------ */
  /* 2. ensureBoxInner vs cleanupDeletedAgent race & per-caller tickets */
  /* ------------------------------------------------------------------ */
  it('2a. cleanupDeletedAgent waits for in-flight ensureBox, aborts local writes, and deletes newly created remote fork', async () => {
    let createForkStarted!: () => void;
    let releaseCreateFork!: () => void;
    const createForkStartedPromise = new Promise<void>((r) => {
      createForkStarted = r;
    });
    const releaseCreateForkPromise = new Promise<void>((r) => {
      releaseCreateFork = r;
    });

    const deletedForkIds: number[] = [];
    const srv = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ready: true }));
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/forks') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ forks: [] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/forks') {
        createForkStarted();
        void releaseCreateForkPromise.then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 42, port: 19999, name: 'bot-race', gui: true, vncToken: '52' }));
        });
        return;
      }
      if (req.method === 'DELETE' && req.url?.startsWith('/v1/forks/')) {
        const idStr = req.url.replace('/v1/forks/', '').split('?')[0];
        deletedForkIds.push(Number(idStr));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as net.AddressInfo).port;

    const { server, memberUser } = await bootHost({
      boxMode: 'local',
      boxExecUrl: `http://127.0.0.1:${port}`,
    });
    const botId = 'bot-race';
    insertTestAgent(server.db, botId, memberUser.id, 'Race Bot');

    // Start ensureBox in background; pause inside POST /v1/forks
    const ensurePromise = server.boxManager.ensureBox(botId, {
      userId: memberUser.id,
      deviceId: 'dev-race',
    });
    await createForkStartedPromise;

    // Delete agent while ensureBox is mid-flight
    const delResult = deleteAgents({
      deps: {
        db: server.db,
        auth: server.auth,
        bus: server.bus,
        kernel: server.kernel,
        boxManager: server.boxManager,
      },
      method: 'deleteAgents',
      args: { ids: [botId] },
      auth: { user: memberUser, device: null, via: 'bearer', hasAdminStepUp: false },
      req: {} as http.IncomingMessage,
      slim: false,
    } as never);
    expect(delResult).toMatchObject({ ok: true, deletedIds: [botId] });

    // Unblock createFork and wait for ensureBox + cleanupDeletedAgent to settle
    releaseCreateFork();
    const status = await ensurePromise;
    expect(status.state).toBe('stopped');
    expect(status.vncUrl).toBe('');

    // Wait a tick for async remote fork deletion to complete
    for (let i = 0; i < 40 && deletedForkIds.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(deletedForkIds).toContain(42);
    expect(server.db.db.prepare('SELECT * FROM boxes WHERE agent_id = ?').get(botId)).toBeUndefined();
    expect(server.db.getJsonScope<Record<string, unknown>>('box_fork_origins', {})).not.toHaveProperty(botId);
    const verifiedForks = (server.boxManager as unknown as { verifiedForks: Map<string, unknown> }).verifiedForks;
    expect(verifiedForks.has(botId)).toBe(false);
    const vncTickets = (
      server.boxManager as unknown as { vnc: { vncTickets: Map<string, { agentId: string }> } }
    ).vnc.vncTickets;
    expect([...vncTickets.values()].filter((t) => t.agentId === botId)).toHaveLength(0);
  });

  it('2b. concurrent ensureBox callers receive distinct VNC tickets bound to their own userId/deviceId', async () => {
    let createForkCalls = 0;
    const forkSrv = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ready: true }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/exec') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ exitCode: 0, stdout: 'tint2_alive=1\n', stderr: '' }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => forkSrv.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => forkSrv.close(() => r())));
    const forkPort = (forkSrv.address() as net.AddressInfo).port;

    let gateHealth!: () => void;
    const healthGatePromise = new Promise<void>((r) => {
      gateHealth = r;
    });
    const primarySrv = http.createServer((req, res) => {
      if (req.url === '/health') {
        void healthGatePromise.then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ready: true }));
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/forks') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ forks: [] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/forks') {
        createForkCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 7, port: forkPort, name: 'bot-shared', gui: true, vncToken: '17' }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => primarySrv.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => primarySrv.close(() => r())));
    const primaryPort = (primarySrv.address() as net.AddressInfo).port;

    const { server, admin, adminLogin, memberUser, memberDev1 } = await bootHost({
      boxMode: 'local',
      boxExecUrl: `http://127.0.0.1:${primaryPort}`,
    });
    insertTestAgent(server.db, 'bot-shared', admin.id, 'Shared Bot');

    const p1 = server.boxManager.ensureBox('bot-shared', { userId: admin.id, deviceId: adminLogin.deviceId });
    const p2 = server.boxManager.ensureBox('bot-shared', { userId: memberUser.id, deviceId: memberDev1.deviceId });
    gateHealth();

    const [st1, st2] = await Promise.all([p1, p2]);
    expect(createForkCalls).toBe(1);

    const extractTicket = (vncUrl: string): string => {
      const outer = new URL(`http://host${vncUrl}`);
      const innerPath = outer.searchParams.get('path')!;
      return new URL(`http://host/${innerPath}`).searchParams.get('ticket')!;
    };
    const t1 = extractTicket(st1.vncUrl);
    const t2 = extractTicket(st2.vncUrl);
    expect(t1).not.toBe(t2);

    expect(server.boxManager.validateVncTicket(t1)).toMatchObject({
      agentId: 'bot-shared',
      slot: 'fork',
      userId: admin.id,
      deviceId: adminLogin.deviceId,
    });
    expect(server.boxManager.validateVncTicket(t2)).toMatchObject({
      agentId: 'bot-shared',
      slot: 'fork',
      userId: memberUser.id,
      deviceId: memberDev1.deviceId,
    });

    // Revoking memberDev1 only invalidates t2, leaving t1 intact
    server.boxManager.revokeTicketsForDevice(memberDev1.deviceId);
    expect(server.boxManager.validateVncTicket(t2)).toBeNull();
    expect(server.boxManager.validateVncTicket(t1)).not.toBeNull();
  });

  /* ------------------------------------------------------------------ */
  /* 3. Stale inbound webhook after switching triggerType               */
  /* ------------------------------------------------------------------ */
  it('3. deactivates linked webhook when switching triggerType away from webhook and rejects stale webhooks with 409', async () => {
    const { server, memberUser } = await bootHost();
    insertTestAgent(server.db, 'bot-wh-switch', memberUser.id, 'Hook Switch Bot');

    const auto = server.scheduler.createAutomation('bot-wh-switch', {
      name: 'Hook Routine',
      triggerType: 'webhook',
      prompt: 'Run from hook',
    });
    const cred = server.scheduler.getWebhookCredential('bot-wh-switch', auto.id)!;
    expect(cred.webhookId).toBeTruthy();

    // Verify webhook works initially
    const okRes = await fetch(`${server.url}/webhooks/trigger/${cred.webhookId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cred.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'initial' }),
    });
    expect(okRes.status).toBe(200);

    // Switch triggerType away from 'webhook' -> 'cron'
    const updated = server.scheduler.updateAutomation('bot-wh-switch', auto.id, {
      triggerType: 'cron',
      cron: '*/15 * * * *',
    })!;
    expect(updated.triggerType).toBe('cron');
    expect(updated.webhook).toBeUndefined();
    const hookRowAfterSwitch = server.db.db.prepare('SELECT enabled FROM webhooks WHERE id = ?').get(cred.webhookId) as { enabled: number } | undefined;
    expect(hookRowAfterSwitch?.enabled).toBe(0);

    // Old webhook URL no longer triggers the routine (404)
    const afterSwitchRes = await fetch(`${server.url}/webhooks/trigger/${cred.webhookId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cred.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'stale' }),
    });
    expect(afterSwitchRes.status).toBe(404);

    // Switching back to 'webhook' re-enables the preserved webhook & secret and accepts triggers again
    const reHooked = server.scheduler.updateAutomation('bot-wh-switch', auto.id, {
      triggerType: 'webhook',
    })!;
    expect(reHooked.triggerType).toBe('webhook');
    expect(reHooked.webhook?.id).toBe(cred.webhookId);
    const reEnabledRes = await fetch(`${server.url}/webhooks/trigger/${cred.webhookId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cred.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 're-enabled' }),
    });
    expect(reEnabledRes.status).toBe(200);
  });

  /* ------------------------------------------------------------------ */
  /* 4. P2: tickInFlight, VncSessions.vncViewers bounds/TTL, fail-closed */
  /* ------------------------------------------------------------------ */
  it('4a. AutomationScheduler.tick guards against concurrent re-entrant ticks', async () => {
    const { server, admin } = await bootHost();
    insertTestAgent(server.db, 'bot-tick', admin.id, 'Tick Bot');
    const t0 = Date.UTC(2026, 11, 28, 8, 0, 0);
    const auto = server.scheduler.createAutomation('bot-tick', {
      name: 'Reentrant Guard',
      triggerType: 'cron',
      cron: '* * * * *',
      prompt: 'Ping',
    });
    server.db.db.prepare('UPDATE automations SET next_run_at_ms = ? WHERE id = ?').run(t0 - 1000, auto.id);

    let overlappingResult: number | null = null;
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation(((channel: string, payload: unknown, scope?: unknown) => {
      if (channel === 'automations' && overlappingResult === null) {
        // Re-entrant call to tick() while first tick() is still executing
        void server.scheduler.tick(t0).then((n) => {
          overlappingResult = n;
        });
      }
      return origPublish(channel as never, payload as never, scope as never);
    }) as typeof server.bus.publish);

    const firstCount = await server.scheduler.tick(t0);
    expect(firstCount).toBe(1);
    expect(overlappingResult).toBe(0);
  });

  it('4b. VncSessions.vncViewers enforces TTL pruning and bounded capacity', () => {
    const vnc = new VncSessions();
    const now = Date.now();

    // Expired viewer record (> VNC_VIEWER_TTL_MS old) is pruned on listVncViewers() and registerVncViewer()
    vnc.registerVncViewer({
      id: 'viewer-stale',
      agentId: 'main',
      slot: 'desktop',
      connectedAtMs: now - VNC_VIEWER_TTL_MS - 1000,
    });
    expect(vnc.listVncViewers()).toEqual([]);

    // Bounded capacity (MAX_VNC_VIEWERS) evicts oldest active viewers
    for (let i = 0; i < MAX_VNC_VIEWERS + 10; i += 1) {
      vnc.registerVncViewer({
        id: `viewer-${i}`,
        agentId: 'main',
        slot: 'desktop',
        connectedAtMs: now + i,
      });
    }
    const viewers = vnc.listVncViewers();
    expect(viewers).toHaveLength(MAX_VNC_VIEWERS);
    expect(viewers.some((v) => v.id === 'viewer-0')).toBe(false);
    expect(viewers.some((v) => v.id === `viewer-${MAX_VNC_VIEWERS + 9}`)).toBe(true);
  });

  it('4c. ApprovalCoordinator.runWithOneShotPathAccess fails closed when withOneShotPathAccess rejects', async () => {
    const tmpRoot = fs.realpathSync.native(mkTmpDir('rokbot-w45-path-'));
    const dataDir = path.join(tmpRoot, 'data');
    const wsDir = path.join(tmpRoot, 'workspace');
    const extraRoot = path.join(tmpRoot, 'extra-root');
    const siblingDir = path.join(wsDir, 'sibling-project');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(extraRoot, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    const targetFile = path.join(siblingDir, 'secret.txt');
    fs.writeFileSync(targetFile, 'sensitive-content', 'utf8');

    const server = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxAllowedRoots: [extraRoot],
      hostBoxGuiEnabled: false,
      hostBoxFullFs: false,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    cleanups.push(() => server.stop());

    server.boxManager.setBotWorkspaceDir('main', extraRoot);
    server.connectors.setBotToolPermissions('main', { tools: { box_read_file: 'allow' } });

    const candidate = server.router.resolveCandidates('main')[0]!;
    let first = true;
    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* () {
      if (first) {
        first = false;
        const call: ToolCall = { id: 'read-fail-closed', name: 'box_read_file', arguments: { path: targetFile } };
        yield { candidate, event: { type: 'tool-call', call } } as const;
        yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
      } else {
        yield { candidate, event: { type: 'text', delta: 'Refused.' } } as const;
        yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
      }
    });

    const executeSpy = vi.spyOn(server.kernel.tools, 'execute');
    server.kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Read secret.', clientNonce: 'fc-1' });
    await server.kernel.drainAgent('main');

    const card = server.db.db
      .prepare("SELECT entry_id, action_signature FROM approvals WHERE agent_id = 'main' AND status = 'pending'")
      .get() as { entry_id: string; action_signature: string } | undefined;
    expect(card?.action_signature).toBe(`path-access:${siblingDir}`);
    expect(executeSpy).not.toHaveBeenCalled();

    // Simulate grant refusal (e.g., symlink swap or policy change between parking and allow-once resolution)
    vi.spyOn(server.boxManager, 'withOneShotPathAccess').mockRejectedValue(
      new Error('path is not grantable'),
    );

    await expect(
      server.kernel.resolveApproval({ agentId: 'main', entryId: card!.entry_id, decision: 'allow-once' }),
    ).resolves.toBeUndefined();
    await server.kernel.drainAgent('main');

    // Must fail closed: tool execution was NEVER invoked without the one-shot grant
    expect(executeSpy).not.toHaveBeenCalled();
    expect(server.db.getTranscriptTail('main').entries).toContainEqual(
      expect.objectContaining({
        kind: 'tool-result',
        toolCallId: 'read-fail-closed',
        isError: true,
        output: expect.objectContaining({ error: expect.stringContaining('One-shot path access refused') }),
      }),
    );
  });
});
