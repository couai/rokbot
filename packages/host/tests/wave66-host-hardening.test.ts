import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeLocalMcpTool } from '../src/connectors/local-mcp.js';
import { ConnectorsManager } from '../src/connectors/manager.js';
import { scanMemoryThreat, scrubMemoryText } from '../src/kernel/engine/memory-guard.js';
import { ProactiveEngine } from '../src/kernel/proactive.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { proxyVncWebSocket } from '../src/server/vnc/websocket.js';
import type { ActiveAgentCall, PendingVoiceSession } from '../src/server/voice-call-types.js';
import { VoiceSockets } from '../src/server/voice/websocket.js';
import { normalizeVoicePreference } from '../src/server/voice-synthesis.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTmpDir(prefix = 'rokbot-w66-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function bootServer() {
  const dir = makeTmpDir('rokbot-w66-srv-');
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server: HostServer = createHostServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: true,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
    hostBoxGuiEnabled: false,
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveMemoryConfig({ enabled: false, preCompactionFlush: false, autoDreamEnabled: false });
  await server.start(false);
  cleanups.push(() => server.stop());
  const adminToken = server.auth.pair(
    { deviceName: 'AdminDev', platform: 'macos', clientDeviceId: 'dev-w66-admin', password: 'password123' },
    server.url,
  ).token;
  const member = server.auth.createUser({ username: 'bob', password: 'password123', role: 'member' });
  const memberToken = server.auth.pair(
    {
      deviceName: 'BobDev',
      platform: 'macos',
      clientDeviceId: 'dev-w66-bob',
      username: 'bob',
      password: 'password123',
    },
    server.url,
  ).token;
  return { dir, wsDir, server, admin, adminToken, member, memberToken };
}

function makeAgent(
  db: HostDatabase,
  opts: { id: string; ownerUserId: string; name?: string; isGroup?: boolean },
): void {
  const now = Date.now();
  db.db
    .prepare(
      `INSERT OR IGNORE INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, 'hash', 'admin', ?, ?)`,
    )
    .run(opts.ownerUserId, opts.ownerUserId, opts.ownerUserId, now, now);
  db.insertAgent({
    id: opts.id,
    ownerUserId: opts.ownerUserId,
    name: opts.name ?? opts.id,
    title: opts.name ?? opts.id,
    description: '',
    instructions: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: 'blue',
    avatarStyle: 'orb',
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
    isGroup: Boolean(opts.isGroup),
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  });
}

describe('Wave 66 Host Hardening', () => {
  it('P1 #1: scrubMemoryText strips ALL control, BiDi, and zero-width characters globally while keeping scanMemoryThreat stateless', () => {
    const input = '\u200Bhello\u202E world\u0000\u2066!\u200F';
    expect(scrubMemoryText(input)).toBe('hello world!');
    // Repeated scanMemoryThreat calls must remain stateless (non-global CONTROL_CHARS_RE)
    expect(scanMemoryThreat(input).safe).toBe(false);
    expect(scanMemoryThreat(input).safe).toBe(false);
    expect(scanMemoryThreat('clean text').safe).toBe(true);
  });

  it('P1 #2, P1 #3 & P2 #6: shared mcp-http/mcp-sse suppresses connector auth for members, omitted role with userId fails closed, and health checks allow member-owned direct auth', async () => {
    const dir = makeTmpDir('rokbot-w66-conn-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());

    const capturedAuthHeaders: Array<{ method: string; auth?: string; custom?: string }> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { id?: string; method?: string }) : {};
      capturedAuthHeaders.push({
        method: String(body.method ?? ''),
        auth: headers.get('authorization') ?? undefined,
        custom: headers.get('x-admin-secret') ?? undefined,
      });
      const result =
        body.method === 'tools/list'
          ? { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] }
          : body.method === 'resources/list'
            ? { resources: [] }
            : { content: [{ type: 'text', text: 'pong' }] };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? '1', result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const manager = new ConnectorsManager(db, {
      fetchImpl: fetchMock as unknown as typeof fetch,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    // Shared mcp-http connector owned by host (ownerUserId: null) with admin bearerToken + custom header
    manager.installConnector({
      id: 'shared-http-mcp',
      name: 'Shared HTTP MCP',
      kind: 'mcp-http',
      url: 'https://mcp.example.org/rpc',
      ownerUserId: null,
      sharedWithMembers: true,
      auth: {
        bearerToken: 'admin-secret-bearer',
        headers: { 'X-Admin-Secret': 'top-secret' },
      },
      tools: [{ name: 'ping', description: 'ping', enabled: true, inputSchema: { type: 'object', properties: {} } }],
    });

    // 1. Member calling listResources / executeTool / testConnector MUST suppress host connector auth
    await manager.listResources('shared-http-mcp', { userId: 'bob', role: 'member' });
    await manager.executeTool('shared-http-mcp', 'ping', {}, { userId: 'bob', role: 'member' });
    await manager.testConnector('shared-http-mcp', { userId: 'bob', role: 'member' });

    expect(capturedAuthHeaders.length).toBeGreaterThanOrEqual(3);
    for (const reqInfo of capturedAuthHeaders) {
      expect(reqInfo.auth).toBeUndefined();
      expect(reqInfo.custom).toBeUndefined();
    }

    // 2. Omitted role WITH userId must fail closed as 'member' (suppresses host auth AND blocks admin-only unshared connector)
    capturedAuthHeaders.length = 0;
    await manager.executeTool('shared-http-mcp', 'ping', {}, { userId: 'bob' });
    for (const reqInfo of capturedAuthHeaders) {
      expect(reqInfo.auth).toBeUndefined();
      expect(reqInfo.custom).toBeUndefined();
    }

    manager.installConnector({
      id: 'admin-only-http',
      name: 'Admin Only',
      kind: 'mcp-http',
      url: 'https://admin-only.example.org/rpc',
      ownerUserId: null,
      sharedWithMembers: false,
    });
    const omittedRoleAccess = await manager.executeTool('admin-only-http', 'ping', {}, { userId: 'bob' });
    expect(omittedRoleAccess.isError).toBe(true);
    expect(JSON.stringify(omittedRoleAccess.output)).toMatch(/Access denied/i);

    // 3. Admin still sends connector auth
    capturedAuthHeaders.length = 0;
    await manager.executeTool('shared-http-mcp', 'ping', {}, { userId: 'admin-1', role: 'admin' });
    expect(capturedAuthHeaders.some((h) => h.auth === 'Bearer admin-secret-bearer' && h.custom === 'top-secret')).toBe(
      true,
    );

    // 4. Member-owned mcp-http connector DOES send its own connector auth during health check, and member-owned 'app' connector with direct auth is healthy
    manager.installConnector({
      id: 'bob-http-mcp',
      name: 'Bob HTTP MCP',
      kind: 'mcp-http',
      url: 'https://bob-mcp.example.org/rpc',
      ownerUserId: 'bob',
      auth: { bearerToken: 'bob-own-token' },
    });
    capturedAuthHeaders.length = 0;
    await manager.testConnector('bob-http-mcp', { userId: 'bob', role: 'member' });
    expect(capturedAuthHeaders.some((h) => h.auth === 'Bearer bob-own-token')).toBe(true);

    manager.installConnector({
      id: 'bob-app-direct',
      name: 'Bob App',
      kind: 'app',
      ownerUserId: 'bob',
      auth: { apiKey: 'bob-api-key' },
    });
    const appHealth = await manager.testConnector('bob-app-direct', { userId: 'bob', role: 'member' });
    expect(appHealth.ok).toBe(true);
    expect(appHealth.status).toBe('healthy');
  });

  it('P1 #4 & P2 #3: ProactiveEngine protects sent entries from skipped_* eviction, deduplicates consecutive skipped_* within cooldown, and uses userTimeZone midnight for maxDaily', async () => {
    const dir = makeTmpDir('rokbot-w66-proactive-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());

    makeAgent(db, { id: 'bot-1', ownerUserId: 'u1', name: 'Bot1' });
    const t0 = Date.UTC(2026, 4, 1, 10, 0, 0); // 2026-05-01 10:00:00 UTC

    db.setHostSettings('u1', 'admin', { userTimeZone: 'Asia/Shanghai' }); // UTC+8
    db.db
      .prepare(
        `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, max_daily_messages, quiet_hours_mode, last_sent_at_ms, updated_at_ms)
         VALUES ('bot-1', 1, 5, 1, 'off', 0, ?)`,
      )
      .run(t0 - 86_400_000);
    db.appendTranscriptEntry('bot-1', {
      kind: 'message',
      id: 'u-msg-1',
      role: 'user',
      content: 'hello',
      timestampMs: t0 - 60_000,
    });

    // Seed 100 entries with 1 'sent' at 2026-05-01 15:30 UTC (= 23:30 Asia/Shanghai on May 1) and 99 skipped_* entries
    const sendAtMs = Date.UTC(2026, 4, 1, 15, 30, 0);
    const seedHistory: Array<{ agentId: string; decision: string; archetype: string; atMs: number }> = [
      { agentId: 'bot-1', decision: 'sent', archetype: 'executive', atMs: sendAtMs },
    ];
    for (let i = 0; i < 99; i++) {
      seedHistory.push({
        agentId: 'other-bot',
        decision: 'skipped_quiet',
        archetype: 'executive',
        atMs: sendAtMs + i * 1000,
      });
    }
    db.setJsonScope('proactive_history:u1', seedHistory);

    const setScopeSpy = vi.spyOn(db, 'setJsonScope');
    const fired: number[] = [];
    const engine = new ProactiveEngine(db);
    engine.setTriggerHandler(async () => {
      fired.push(Date.now());
    });

    // 1. At 2026-05-01 15:45 UTC = 23:45 Asia/Shanghai (still May 1 in Shanghai):
    // maxDaily=1 is still hit, 'sent' must NOT be evicted by the new skipped_daily_cap entry!
    const tSameDay = Date.UTC(2026, 4, 1, 15, 45, 0);
    expect(await engine.tick(tSameDay)).toBe(0);
    expect(fired).toHaveLength(0);

    const afterCap = db.getJsonScope<Array<{ agentId: string; decision: string; atMs: number }>>(
      'proactive_history:u1',
      [],
    );
    expect(afterCap).toHaveLength(100);
    expect(afterCap.some((h) => h.agentId === 'bot-1' && h.decision === 'sent' && h.atMs === sendAtMs)).toBe(true);
    expect(afterCap.some((h) => h.agentId === 'bot-1' && h.decision === 'skipped_daily_cap')).toBe(true);

    // 2. Subsequent 60s ticks within cooldown (5m) must deduplicate consecutive skipped_daily_cap without rewriting SQLite
    setScopeSpy.mockClear();
    expect(await engine.tick(tSameDay + 60_000)).toBe(0);
    expect(await engine.tick(tSameDay + 120_000)).toBe(0);
    expect(setScopeSpy).not.toHaveBeenCalled();

    // 3. At 2026-05-01 16:05 UTC = 2026-05-02 00:05 Asia/Shanghai (new day in userTimeZone, even though still May 1 UTC!):
    // Daily cap resets at midnight in Asia/Shanghai so bot-1 triggers!
    const tNextDayShanghai = Date.UTC(2026, 4, 1, 16, 5, 0);
    expect(await engine.tick(tNextDayShanghai)).toBe(1);
    expect(fired).toHaveLength(1);
  });

  it('P1 #5: canAutomationShareParentPrefix rejects when automation route effort differs from base route effort', () => {
    const dir = makeTmpDir('rokbot-w66-prefix-');
    const wsDir = path.join(dir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const server = createHostServer({
      dataDir: dir,
      host: '127.0.0.1',
      port: 0,
      forceDemoLlm: false,
      boxMode: 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxGuiEnabled: false,
    });
    cleanups.push(() => server.stop());
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const mainAgent = server.db.getAgentRecord('main')!;

    server.db.saveModelConfig({
      providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'k' }],
      profiles: [
        { id: 'prof-base', name: 'Base', providerId: 'p1', model: 'gpt-5' },
        { id: 'prof-auto', name: 'Auto', providerId: 'p1', model: 'gpt-5' },
      ],
      defaultRoute: { profileId: 'prof-base', effort: 'high' },
      scenarioRoutes: { automation: { profileId: 'prof-auto', effort: 'low' } },
    });
    server.router.reloadFromDb();

    const chatHistory = (
      server.kernel as unknown as {
        history: { canAutomationShareParentPrefix(convId: string, speaker: typeof mainAgent, opts?: { userId?: string }): boolean };
      }
    ).history;

    expect(chatHistory.canAutomationShareParentPrefix('main', mainAgent, { userId: admin.id })).toBe(false);

    // Unset effort ('default') vs base 'high' must also return false
    server.db.saveModelConfig({
      ...server.db.getModelConfigRow().config,
      scenarioRoutes: { automation: { profileId: 'prof-auto' } },
    });
    server.router.reloadFromDb();
    expect(chatHistory.canAutomationShareParentPrefix('main', mainAgent, { userId: admin.id })).toBe(false);

    // Same profileId but differing effort must also return false
    server.db.saveModelConfig({
      ...server.db.getModelConfigRow().config,
      scenarioRoutes: { automation: { profileId: 'prof-base', effort: 'low' } },
    });
    server.router.reloadFromDb();
    expect(chatHistory.canAutomationShareParentPrefix('main', mainAgent, { userId: admin.id })).toBe(false);

    // Matching effort returns true
    server.db.saveModelConfig({
      ...server.db.getModelConfigRow().config,
      scenarioRoutes: { automation: { profileId: 'prof-auto', effort: 'high' } },
    });
    server.router.reloadFromDb();
    expect(chatHistory.canAutomationShareParentPrefix('main', mainAgent, { userId: admin.id })).toBe(true);
  });

  it('P2 #1: proxyVncWebSocket destroys counterpart socket on abrupt close (both client->upstream and upstream->client)', async () => {
    const upstreamSockets = new Set<net.Socket>();
    const upstreamServer = http.createServer();
    upstreamServer.on('upgrade', (_req, sock) => {
      const s = sock as net.Socket;
      upstreamSockets.add(s);
      s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamServer.address() as net.AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of upstreamSockets) s.destroy();
          upstreamServer.close(() => resolve());
        }),
    );

    const origHttpRequest = http.request.bind(http);
    let capturedClientSideUpstreamSocket: Duplex | undefined;
    vi.spyOn(http, 'request').mockImplementation(((...args: Parameters<typeof http.request>) => {
      const r = origHttpRequest(...args);
      r.on('upgrade', (_res, sock) => {
        capturedClientSideUpstreamSocket = sock;
      });
      return r;
    }) as typeof http.request);

    const clientSocket = new PassThrough() as unknown as net.Socket & PassThrough;
    const registerVncViewer = vi.fn();
    const unregisterVncViewer = vi.fn();
    const req = Object.assign(new EventEmitter(), {
      headers: { host: '127.0.0.1', upgrade: 'websocket', connection: 'Upgrade' },
      socket: { remoteAddress: '127.0.0.1' },
    }) as unknown as http.IncomingMessage;

    proxyVncWebSocket(
      req,
      clientSocket,
      Buffer.alloc(0),
      { registerVncViewer, unregisterVncViewer },
      { agentId: 'main', slot: 'desktop', token: '1' },
      { origin: `http://127.0.0.1:${upstreamPort}`, isDisabled: false, isHost: false },
    );

    await vi.waitFor(() => {
      expect(registerVncViewer).toHaveBeenCalledTimes(1);
      expect(capturedClientSideUpstreamSocket).toBeDefined();
    });

    // 1. Abruptly destroy clientSocket -> emits 'close' without 'error'; upstreamSocket must be destroyed
    clientSocket.destroy();
    await vi.waitFor(() => {
      expect(unregisterVncViewer).toHaveBeenCalledTimes(1);
      expect(capturedClientSideUpstreamSocket?.destroyed).toBe(true);
    });

    // 2. Abruptly destroy upstreamSocket in a fresh connection -> clientSocket must be destroyed
    const clientSocket2 = new PassThrough() as unknown as net.Socket & PassThrough;
    let capturedUpstream2: Duplex | undefined;
    const origReq2 = origHttpRequest;
    vi.restoreAllMocks();
    vi.spyOn(http, 'request').mockImplementation(((...args: Parameters<typeof http.request>) => {
      const r = origReq2(...args);
      r.on('upgrade', (_res, sock) => {
        capturedUpstream2 = sock;
      });
      return r;
    }) as typeof http.request);
    const register2 = vi.fn();
    const unregister2 = vi.fn();
    proxyVncWebSocket(
      Object.assign(new EventEmitter(), {
        headers: { host: '127.0.0.1', upgrade: 'websocket', connection: 'Upgrade' },
        socket: { remoteAddress: '127.0.0.1' },
      }) as unknown as http.IncomingMessage,
      clientSocket2,
      Buffer.alloc(0),
      { registerVncViewer: register2, unregisterVncViewer: unregister2 },
      { agentId: 'main', slot: 'desktop', token: '2' },
      { origin: `http://127.0.0.1:${upstreamPort}`, isDisabled: false, isHost: false },
    );
    await vi.waitFor(() => {
      expect(register2).toHaveBeenCalledTimes(1);
      expect(capturedUpstream2).toBeDefined();
    });
    capturedUpstream2!.destroy();
    await vi.waitFor(() => {
      expect(unregister2).toHaveBeenCalledTimes(1);
      expect(clientSocket2.destroyed).toBe(true);
    });
  });

  it('P2 #2: VoiceSockets.handleUpgrade passes global.corsAllowedOrigins to resolveAllowedCorsOrigin', () => {
    const dir = makeTmpDir('rokbot-w66-voice-cors-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());
    db.setJsonScope('global', { corsAllowedOrigins: ['https://app.custom-domain.example'] });

    const pending = new Map<string, PendingVoiceSession>();
    const activeByAgent = new Map<string, ActiveAgentCall>();
    const sockets = new VoiceSockets(pending, activeByAgent, db);

    // 1. Disallowed origin -> 403 Forbidden
    const badReq = {
      headers: {
        host: '127.0.0.1:7890',
        origin: 'https://evil.example',
        'sec-websocket-protocol': 'xai-client-secret.sec1',
      },
    } as unknown as http.IncomingMessage;
    let badOut = '';
    const badSock = {
      write: (chunk: string) => {
        badOut += chunk;
        return true;
      },
      destroy: vi.fn(),
    } as unknown as Duplex;
    sockets.handleUpgrade(badReq, badSock, Buffer.alloc(0), vi.fn());
    expect(badOut).toContain('403 Forbidden');

    // 2. Origin in global.corsAllowedOrigins -> passes CORS check and proceeds to secret check (401 because no pending ticket, NOT 403)
    const allowedReq = {
      headers: {
        host: '127.0.0.1:7890',
        origin: 'https://app.custom-domain.example',
        'sec-websocket-protocol': 'xai-client-secret.missing',
      },
    } as unknown as http.IncomingMessage;
    let allowedOut = '';
    const allowedSock = {
      write: (chunk: string) => {
        allowedOut += chunk;
        return true;
      },
      destroy: vi.fn(),
    } as unknown as Duplex;
    sockets.handleUpgrade(allowedReq, allowedSock, Buffer.alloc(0), vi.fn());
    expect(allowedOut).toContain('401 Unauthorized');
    expect(allowedOut).not.toContain('403 Forbidden');
  });

  it('P2 #4: fs_read_file opens with O_NOFOLLOW + fh.stat() and rejects symlinks', async () => {
    const dir = makeTmpDir('rokbot-w66-localmcp-');
    const outsideDir = makeTmpDir('rokbot-w66-outside-');
    const secretFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'top-secret', 'utf8');
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'hello world', 'utf8');
    fs.symlinkSync(secretFile, path.join(dir, 'link.txt'));

    const openSpy = vi.spyOn(fs.promises, 'open');
    const res = await executeLocalMcpTool({
      presetId: 'mcp-filesystem',
      toolName: 'fs_read_file',
      args: { path: 'ok.txt' },
      config: { rootDir: dir },
      defaultWorkspaceDir: dir,
    });
    expect(res.isError).toBeFalsy();
    expect((res.output as { content: string }).content).toBe('hello world');
    expect(openSpy).toHaveBeenCalledTimes(1);
    const openFlags = Number(openSpy.mock.calls[0]![1]);
    if (fs.constants.O_NOFOLLOW) {
      expect((openFlags & fs.constants.O_NOFOLLOW) !== 0).toBe(true);
    }

    await expect(
      executeLocalMcpTool({
        presetId: 'mcp-filesystem',
        toolName: 'fs_read_file',
        args: { path: 'link.txt' },
        config: { rootDir: dir },
        defaultWorkspaceDir: dir,
      }),
    ).rejects.toThrow();
  });

  it('P2 #5: POST /local/voice/transfer rejects transferring a voice call to a group chat', async () => {
    const { server, admin, adminToken } = await bootServer();
    makeAgent(server.db, { id: 'bot-from', ownerUserId: admin.id, name: 'FromBot', isGroup: false });
    makeAgent(server.db, { id: 'group-target', ownerUserId: admin.id, name: 'GroupChat', isGroup: true });

    const res = await fetch(`${server.url}/local/voice/transfer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        callId: 'vcall-test-1',
        fromAgentId: 'bot-from',
        toAgentId: 'group-target',
      }),
    });
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error?: string };
    expect(payload.error).toMatch(/group chat/i);
  });
});
