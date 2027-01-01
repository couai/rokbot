import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OAuthPkceManager } from '../src/connectors/oauth.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { handleAgyRemoteHttp } from '../src/plugins/agy-remote/http-proxy.js';
import { handleAgyRemoteUpgrade } from '../src/plugins/agy-remote/ws-proxy.js';
import * as codexBridge from '../src/plugins/coding-workbench/codex-bridge.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { serveAvatar } from '../src/server/app/media.js';
import { getAgentAvatar, setAgentAvatarBytes } from '../src/server/rpc/agents.js';
import type { AgentRecord } from '../src/storage/db.js';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34' }];

// Minimal valid image magic headers + payloads
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
const WEBP_BYTES = Buffer.from('RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x10\x00\x00\x00', 'binary');

describe('Wave 50-H2: Cross-tenant skills, OAuth error/DCR LRU, avatar MIME/containment, admin user box check, agy-remote, attachments & ACP probe coalescing', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootServer(fetchImpl?: FetchLike) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w50-'));
    const server: HostServer = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
      fetchImpl,
      linkPreviewLookupFn: PUBLIC_DNS,
      boxMode: 'host',
      hostBoxGuiEnabled: false,
      hostBoxWorkspaceDir: path.join(dataDir, 'workspace'),
    });
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123',
    });
    const memberA = server.auth.createUser({
      username: 'member_a',
      displayName: 'Member A',
      password: 'member-password-123',
      role: 'member',
    });
    const memberB = server.auth.createUser({
      username: 'member_b',
      displayName: 'Member B',
      password: 'member-password-123',
      role: 'member',
    });
    await server.start(false);
    const adminSession = server.auth.login(
      { username: 'admin', password: 'admin-password-123', deviceName: 'AdminDesk', platform: 'desktop' },
      server.url,
    );
    const memberASession = server.auth.login(
      { username: 'member_a', password: 'member-password-123', deviceName: 'MemberADesk', platform: 'desktop' },
      server.url,
    );
    const memberBSession = server.auth.login(
      { username: 'member_b', password: 'member-password-123', deviceName: 'MemberBDesk', platform: 'desktop' },
      server.url,
    );

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const loginAdminCookie = async () => {
      const res = await fetch(`${server.url}/admin/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Origin: server.url },
        body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
      });
      expect(res.status).toBe(200);
      const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
      return {
        Cookie: cookie,
        'x-rokbot-csrf': '1',
        Origin: server.url,
        'Content-Type': 'application/json',
      };
    };

    const makeAgent = (id: string, ownerUserId: string, name: string): AgentRecord => {
      const now = Date.now();
      return {
        id,
        ownerUserId,
        name,
        title: name,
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
        lastViewedAtMs: 0,
        lastActivityAtMs: 0,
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
    };

    return {
      dataDir,
      server,
      admin,
      adminToken: adminSession.token,
      memberA,
      memberAToken: memberASession.token,
      memberB,
      memberBToken: memberBSession.token,
      loginAdminCookie,
      makeAgent,
    };
  }

  it('1. P0-2: bot-scoped skill with published=1 does NOT leak cross-tenant on GET /local/skills, skillsCatalog, or runAgentWorkflow', async () => {
    const { server, admin, memberA, memberAToken, memberB, memberBToken, makeAgent } = await bootServer();
    const botA = makeAgent('bot-a-w50', memberA.id, 'Bot A');
    const botB = makeAgent('bot-b-w50', memberB.id, 'Bot B');
    server.db.insertAgent(botA);
    server.db.insertAgent(botB);
    const now = Date.now();

    const insertSkill = server.db.db.prepare(
      'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertSkill.run('sk-botA-pub', botA.id, 'Secret BotA Skill', 'private prompt', 'secret-body', memberA.id, 1, now, now);
    insertSkill.run('sk-botB-priv', botB.id, 'BotB Skill', 'own prompt', 'own-body', memberB.id, 0, now, now);
    insertSkill.run('sk-global-pub', null, 'Global Published Skill', 'public', 'global-body', admin.id, 1, now, now);

    // Member B calling GET /local/skills (no agentId) must NOT see Member A's published bot-scoped skill
    const localSkillsRes = await fetch(`${server.url}/local/skills`, {
      headers: { Authorization: `Bearer ${memberBToken}` },
    });
    expect(localSkillsRes.status).toBe(200);
    const localSkillsJson = (await localSkillsRes.json()) as { skills: Array<{ id: string }> };
    const localIds = localSkillsJson.skills.map((s) => s.id);
    expect(localIds).not.toContain('sk-botA-pub');
    expect(localIds).toContain('sk-botB-priv');
    expect(localIds).toContain('sk-global-pub');

    // Member B calling skillsCatalog RPC must NOT see Member A's published bot-scoped skill
    const catalogRes = await fetch(`${server.url}/api/skillsCatalog`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberBToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(catalogRes.status).toBe(200);
    const catalogJson = (await catalogRes.json()) as { items: Array<{ id: string }> };
    const catalogIds = catalogJson.items.map((s) => s.id);
    expect(catalogIds).not.toContain('sk-botA-pub');
    expect(catalogIds).toContain('sk-botB-priv');
    expect(catalogIds).toContain('sk-global-pub');

    // Member A CAN see their own bot-scoped published skill
    const ownerRes = await fetch(`${server.url}/local/skills`, {
      headers: { Authorization: `Bearer ${memberAToken}` },
    });
    const ownerIds = ((await ownerRes.json()) as { skills: Array<{ id: string }> }).skills.map((s) => s.id);
    expect(ownerIds).toContain('sk-botA-pub');

    // Member B cannot execute Member A's published bot-scoped skill via runAgentWorkflow (assertAgentAccess -> 404)
    const runRes = await fetch(`${server.url}/api/runAgentWorkflow`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberBToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: botB.id, workflowId: 'sk-botA-pub' }),
    });
    expect(runRes.status).toBe(404);
  });

  it('2. P1-4 & Perf-12: oauth.completeCallback preserves status="error" on fetch/body throw and DCR cache uses true LRU without SQLite writes on hits', async () => {
    let tokenBehavior: 'throw-fetch' | 'oversized' = 'throw-fetch';
    let dcrSeq = 0;
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://auth.example.com/token') {
        if (tokenBehavior === 'throw-fetch') {
          throw new Error('network reset during token exchange');
        }
        return new Response('x'.repeat(600 * 1024), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://mcp.dcr.example/mcp') {
        return new Response('Unauthorized', { status: 401 });
      }
      if (url.includes('/.well-known/oauth-protected-resource')) {
        return new Response('', { status: 404 });
      }
      if (url.includes('/.well-known/oauth-authorization-server')) {
        return Response.json({
          authorization_endpoint: 'https://auth.dcr.example/authorize',
          token_endpoint: 'https://auth.dcr.example/token',
          registration_endpoint: 'https://auth.dcr.example/register',
        });
      }
      if (url === 'https://auth.dcr.example/register') {
        dcrSeq += 1;
        return Response.json({ client_id: `dcr-cid-${dcrSeq}`, token_endpoint_auth_method: 'none' });
      }
      return new Response('not found', { status: 404 });
    };

    const { server, admin } = await bootServer(mockFetch);
    server.connectors.installConnector({
      id: 'oauth-err-test',
      name: 'OAuth Error Test',
      kind: 'oauth',
      ownerUserId: null,
      sharedWithMembers: true,
    });

    // 2a. tokenFetchFn throws -> completeCallback rejects AND getStateStatus returns status: 'error'
    tokenBehavior = 'throw-fetch';
    const stFetchErr = server.oauth.startAuthorization({
      userId: admin.id,
      connectorId: 'oauth-err-test',
      authorizeUrl: 'https://auth.example.com/authorize',
      tokenUrl: 'https://auth.example.com/token',
      clientId: 'cid-1',
      redirectUri: `${server.url}/oauth/callback`,
    });
    await expect(
      server.oauth.completeCallback({
        state: stFetchErr.state,
        code: 'code-1',
        expectedUserId: admin.id,
      }),
    ).rejects.toThrow(/network reset/);
    expect(server.oauth.getStateStatus(stFetchErr.state, admin.id)).toMatchObject({
      status: 'error',
      error: expect.stringContaining('network reset'),
    });

    // 2b. readBoundedResponseText throws -> completeCallback rejects AND getStateStatus returns status: 'error'
    tokenBehavior = 'oversized';
    const stBodyErr = server.oauth.startAuthorization({
      userId: admin.id,
      connectorId: 'oauth-err-test',
      authorizeUrl: 'https://auth.example.com/authorize',
      tokenUrl: 'https://auth.example.com/token',
      clientId: 'cid-1',
      redirectUri: `${server.url}/oauth/callback`,
    });
    await expect(
      server.oauth.completeCallback({
        state: stBodyErr.state,
        code: 'code-2',
        expectedUserId: admin.id,
      }),
    ).rejects.toThrow();
    expect(server.oauth.getStateStatus(stBodyErr.state, admin.id)).toMatchObject({
      status: 'error',
    });

    // 2c. DCR cache true LRU: fill 128 entries, hit mcp-0 (0 DB writes), add mcp-128 -> mcp-1 evicted, mcp-0 kept
    const oauthDcr = new OAuthPkceManager(server.db, server.connectors, mockFetch, PUBLIC_DNS);
    for (let i = 0; i < 128; i++) {
      const disc = await oauthDcr.discoverAndRegisterMcpOAuth({
        connectorId: `mcp-${i}`,
        endpointUrl: 'https://mcp.dcr.example/mcp',
        redirectUri: `${server.url}/oauth/callback`,
      });
      expect(disc.ok).toBe(true);
    }

    const setJsonSpy = vi.spyOn(server.db, 'setJsonScope');
    const hitRes = await oauthDcr.discoverAndRegisterMcpOAuth({
      connectorId: 'mcp-0',
      endpointUrl: 'https://mcp.dcr.example/mcp',
      redirectUri: `${server.url}/oauth/callback`,
    });
    expect(hitRes.ok).toBe(true);
    expect(hitRes.clientId).toBe('dcr-cid-1');
    expect(setJsonSpy).not.toHaveBeenCalled();

    const extraRes = await oauthDcr.discoverAndRegisterMcpOAuth({
      connectorId: 'mcp-128',
      endpointUrl: 'https://mcp.dcr.example/mcp',
      redirectUri: `${server.url}/oauth/callback`,
    });
    expect(extraRes.ok).toBe(true);

    const storedDcr = server.db.getJsonScope<Record<string, unknown>>('connector_dcr_clients', {});
    expect(Object.keys(storedDcr)).toHaveLength(128);
    expect(storedDcr[`mcp-0::${server.url}/oauth/callback`]).toBeDefined();
    expect(storedDcr[`mcp-1::${server.url}/oauth/callback`]).toBeUndefined();
    expect(storedDcr[`mcp-128::${server.url}/oauth/callback`]).toBeDefined();
  });

  it('3. P1-5: getAgentAvatar & serveAvatar detect JPEG/WebP/GIF MIME types and enforce agentsDir symlink/O_NOFOLLOW containment', async () => {
    const { dataDir, server, admin, adminToken } = await bootServer();
    const deps = { db: server.db, auth: server.auth, bus: server.bus, kernel: server.kernel } as never;
    const auth = { user: admin, device: null, via: 'bearer', hasAdminStepUp: false } as never;

    const callServeAvatar = async (version: number) => {
      const sig = server.db.signAvatarUrl('main', version);
      const url = new URL(`${server.url}/avatars/main?v=${version}&sig=${encodeURIComponent(sig)}`);
      const chunks: Buffer[] = [];
      let status = 0;
      let headers: Record<string, string | string[] | undefined> = {};
      await new Promise<void>((resolve) => {
        const res = {
          headersSent: false,
          writableEnded: false,
          destroyed: false,
          writeHead(code: number, hdrs: Record<string, string>) {
            status = code;
            headers = hdrs;
            this.headersSent = true;
            return this;
          },
          end(chunk?: Buffer | string) {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            this.writableEnded = true;
            resolve();
            return this;
          },
        } as unknown as http.ServerResponse;
        void serveAvatar(
          {
            req: { headers: { authorization: `Bearer ${adminToken}` } } as unknown as http.IncomingMessage,
            res,
            url,
            method: 'GET',
            services: server as unknown as Parameters<typeof serveAvatar>[0]['services'],
            publicOrigin: server.url,
            webDistDir: '',
          },
          'main',
        );
      });
      return { status, headers, body: Buffer.concat(chunks) };
    };

    for (const [label, bytes, expectedMime] of [
      ['jpeg', JPEG_BYTES, 'image/jpeg'],
      ['webp', WEBP_BYTES, 'image/webp'],
      ['gif', GIF_BYTES, 'image/gif'],
    ] as const) {
      await setAgentAvatarBytes({
        deps,
        method: 'setAgentAvatarBytes',
        args: { id: 'main', pngBase64: bytes.toString('base64') },
        auth,
        req: {} as never,
        slim: false,
      });
      const rec = server.db.getAgentRecord('main')!;
      const rpcRes = (await getAgentAvatar({
        deps,
        method: 'getAgentAvatar',
        args: { id: 'main' },
        auth,
        req: {} as never,
        slim: false,
      })) as { dataUrl: string | null };
      expect(rpcRes.dataUrl, label).toBe(`data:${expectedMime};base64,${bytes.toString('base64')}`);

      const httpRes = await callServeAvatar(rec.avatarVersion);
      expect(httpRes.status, label).toBe(200);
      expect(httpRes.headers['Content-Type'], label).toBe(expectedMime);
      expect(httpRes.body.equals(bytes), label).toBe(true);
    }

    // Outside-agentsDir path must be rejected by getAgentAvatar
    const outsideFile = path.join(dataDir, 'outside-avatar.jpg');
    fs.writeFileSync(outsideFile, JPEG_BYTES);
    server.db.updateAgentFields('main', { avatarPath: outsideFile, avatarVersion: 99 });
    expect(
      await getAgentAvatar({
        deps,
        method: 'getAgentAvatar',
        args: { id: 'main' },
        auth,
        req: {} as never,
        slim: false,
      }),
    ).toEqual({ dataUrl: null });

    // Symlink inside agentsDir pointing outside must be rejected by getAgentAvatar
    if (process.platform !== 'win32') {
      const avatarDir = path.join(server.db.agentsDir, 'main');
      fs.mkdirSync(avatarDir, { recursive: true });
      const symlinkAvatar = path.join(avatarDir, 'symlink-avatar.png');
      fs.symlinkSync(outsideFile, symlinkAvatar);
      server.db.updateAgentFields('main', { avatarPath: symlinkAvatar, avatarVersion: 100 });
      expect(
        await getAgentAvatar({
          deps,
          method: 'getAgentAvatar',
          args: { id: 'main' },
          auth,
          req: {} as never,
          slim: false,
        }),
      ).toEqual({ dataUrl: null });
    }
  });

  it('4. P1-6: POST /admin/api/users rejects executionBoxId="host" for member role without creating user, while allowing admin', async () => {
    const { server, loginAdminCookie } = await bootServer();
    const adminHeaders = await loginAdminCookie();

    const rejectRes = await fetch(`${server.url}/admin/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'blocked_host_member',
        password: 'password-1234',
        role: 'member',
        box: { executionBoxId: 'host', enabled: true },
      }),
    });
    expect(rejectRes.status).toBe(403);
    expect(server.db.getUserByUsername('blocked_host_member')).toBeNull();

    // Admin user with executionBoxId: 'host' succeeds
    const okAdminRes = await fetch(`${server.url}/admin/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'allowed_host_admin',
        password: 'password-1234',
        role: 'admin',
        box: { executionBoxId: 'host', enabled: true },
      }),
    });
    expect(okAdminRes.status).toBe(201);
    const createdAdmin = server.db.getUserByUsername('allowed_host_admin');
    expect(createdAdmin?.role).toBe('admin');
  });

  it('5. P1-7: agy-remote returns JSON offline errors for non-HTML Accept, enforces upstream timeout, and destroys connecting WS backend on early client close', async () => {
    let serverMode: '502' | 'hang' = '502';
    const stalledRes: http.ServerResponse[] = [];
    const mockUpstream = http.createServer((_req, res) => {
      if (serverMode === '502') {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('upstream port dead');
        return;
      }
      stalledRes.push(res);
    });
    await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upPort = (mockUpstream.address() as { port: number }).port;
    cleanups.push(async () => {
      for (const r of stalledRes) {
        if (!r.writableEnded) r.destroy();
      }
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
    });

    const { server, admin, adminToken } = await bootServer();
    await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });
    await fetch(`${server.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: `http://127.0.0.1:${upPort}` }),
    });

    const engine = getPluginEngine(server.db, { bus: server.bus });

    const invokeProxy = async (accept: string, upstreamTimeoutMs?: number) => {
      let status = 0;
      let headers: Record<string, string | string[] | undefined> = {};
      const chunks: Buffer[] = [];
      const req = Object.assign(new PassThrough(), {
        method: 'GET',
        url: '/plugins/agy-remote/api/ping',
        headers: { host: '127.0.0.1', accept },
        socket: { remoteAddress: '127.0.0.1', encrypted: false },
      }) as unknown as http.IncomingMessage;
      req.end();
      const res = Object.assign(new PassThrough(), {
        headersSent: false,
        removeHeader: vi.fn(),
        writeHead(code: number, hdrs: Record<string, string | string[]>) {
          status = code;
          headers = hdrs;
          this.headersSent = true;
          return this;
        },
        end(chunk?: Buffer | string) {
          if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          PassThrough.prototype.end.call(this);
          return this;
        },
      }) as unknown as http.ServerResponse;
      await handleAgyRemoteHttp(
        req,
        res,
        new URL('http://127.0.0.1/plugins/agy-remote/api/ping'),
        { user: admin, device: null, via: 'bearer', hasAdminStepUp: false },
        { db: server.db, engine, bus: server.bus, upstreamTimeoutMs },
      );
      return { status, headers, body: Buffer.concat(chunks).toString('utf8') };
    };

    // 5a. Upstream error when Accept=application/json -> JSON { ok: false, error }
    await fetch(`${server.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: 'http://127.0.0.1:59997' }),
    });
    const jsonErrRes = await invokeProxy('application/json');
    expect(jsonErrRes.status).toBe(502);
    expect(String(jsonErrRes.headers['Content-Type'] ?? '')).toContain('application/json');
    const parsedErr = JSON.parse(jsonErrRes.body) as { ok: boolean; error: string };
    expect(parsedErr.ok).toBe(false);
    expect(typeof parsedErr.error).toBe('string');

    // 5b. Upstream timeout -> destroys request & returns 502 JSON for non-HTML Accept
    await fetch(`${server.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: `http://127.0.0.1:${upPort}` }),
    });
    serverMode = 'hang';
    const timeoutRes = await invokeProxy('application/json', 80);
    expect(timeoutRes.status).toBe(502);
    expect(String(timeoutRes.headers['Content-Type'] ?? '')).toContain('application/json');
    expect(JSON.parse(timeoutRes.body)).toMatchObject({
      ok: false,
      error: expect.stringContaining('timeout'),
    });

    // 5c. Upstream timeout with Accept=text/html -> returns friendly offline HTML
    const htmlTimeoutRes = await invokeProxy('text/html', 80);
    expect(htmlTimeoutRes.status).toBe(502);
    expect(String(htmlTimeoutRes.headers['Content-Type'] ?? '')).toContain('text/html');
    expect(htmlTimeoutRes.body).toContain('timeout');

    // 5d. ws-proxy client close before connect settles calls backend.destroy(); after connect calls backend.end()
    const connectSpy = vi.spyOn(net, 'connect');
    let onConnectCb: (() => void) | undefined;
    const makeMockBackend = () => {
      const s = new PassThrough() as unknown as net.Socket;
      (s as unknown as { destroyed: boolean }).destroyed = false;
      s.destroy = vi.fn(() => {
        (s as unknown as { destroyed: boolean }).destroyed = true;
        return s;
      });
      s.end = vi.fn(() => s);
      return s;
    };

    const backendBefore = makeMockBackend();
    connectSpy.mockImplementation(((_port: number, _host: string, cb?: () => void) => {
      onConnectCb = cb;
      return backendBefore;
    }) as unknown as typeof net.connect);

    const clientBefore = new PassThrough() as unknown as net.Socket;
    (clientBefore as unknown as { destroyed: boolean }).destroyed = false;
    await handleAgyRemoteUpgrade(
      { headers: { host: '127.0.0.1', origin: server.url }, url: '/plugins/agy-remote/ws' } as http.IncomingMessage,
      clientBefore,
      Buffer.alloc(0),
      new URL(`${server.url}/plugins/agy-remote/ws`),
      {
        db: server.db,
        engine,
        bus: server.bus,
        authenticate: () => ({ user: admin, device: null, via: 'bearer', hasAdminStepUp: false }),
      },
    );
    clientBefore.emit('close');
    expect(backendBefore.destroy).toHaveBeenCalledTimes(1);
    expect(backendBefore.end).not.toHaveBeenCalled();

    const backendAfter = makeMockBackend();
    connectSpy.mockImplementation(((_port: number, _host: string, cb?: () => void) => {
      onConnectCb = cb;
      return backendAfter;
    }) as unknown as typeof net.connect);
    const clientAfter = new PassThrough() as unknown as net.Socket;
    (clientAfter as unknown as { destroyed: boolean }).destroyed = false;
    await handleAgyRemoteUpgrade(
      { headers: { host: '127.0.0.1', origin: server.url }, url: '/plugins/agy-remote/ws' } as http.IncomingMessage,
      clientAfter,
      Buffer.alloc(0),
      new URL(`${server.url}/plugins/agy-remote/ws`),
      {
        db: server.db,
        engine,
        bus: server.bus,
        authenticate: () => ({ user: admin, device: null, via: 'bearer', hasAdminStepUp: false }),
      },
    );
    onConnectCb?.();
    clientAfter.emit('close');
    expect(backendAfter.end).toHaveBeenCalledTimes(1);
    expect(backendAfter.destroy).not.toHaveBeenCalled();
  });

  it('6. Perf-10b & Perf-12: attachments.ts reuses <8KB plainTextCache for smaller reads, gcStaleUploads guards active stems, and acp-agents coalesces concurrent probes', async () => {
    const { server, adminToken, loginAdminCookie } = await bootServer();
    const adminHeaders = await loginAdminCookie();
    const att = server.attachments;

    // 6a. <8KB probe cache reuse: read 4KB on 10KB file, then read 1KB -> hits cache without re-opening
    const payload = 'Z'.repeat(10 * 1024);
    await att.saveLibraryFileAsync('main', 'medium.txt', Buffer.from(payload).toString('base64'));
    const r4k = await att.readTextAsync('main', 'library/medium.txt', 4096);
    expect(r4k.kind).toBe('text');
    expect(r4k.text.length).toBe(4096);
    expect(r4k.truncated).toBe(true);

    const openSpy = vi.spyOn(fs.promises, 'open');
    const r1k = await att.readTextAsync('main', 'library/medium.txt', 1024);
    expect(r1k.kind).toBe('text');
    expect(r1k.text.length).toBe(1024);
    expect(r1k.truncated).toBe(true);
    expect(openSpy).not.toHaveBeenCalled();

    // 6b. gcStaleUploads() also skips active locked upload stems
    const stagingRoot = path.join(path.dirname(server.db.agentsDir), '.uploads');
    fs.mkdirSync(stagingRoot, { recursive: true });
    const internal = att as unknown as {
      getStagingPaths: (u: string, a: string, id: string) => { metaPath: string; partPath: string };
      uploadLocks: Map<string, Promise<void>>;
      lastUploadGcMs: number;
      gcStaleUploads: () => void;
    };
    const activePaths = internal.getStagingPaths('u1', 'main', 'sync-active');
    const stalePaths = internal.getStagingPaths('u1', 'main', 'sync-stale');
    fs.writeFileSync(activePaths.metaPath, '{}');
    fs.writeFileSync(activePaths.partPath, '123');
    fs.writeFileSync(stalePaths.metaPath, '{}');
    fs.writeFileSync(stalePaths.partPath, '456');
    const oldTime = new Date(Date.now() - 48 * 3600_000);
    fs.utimesSync(activePaths.metaPath, oldTime, oldTime);
    fs.utimesSync(activePaths.partPath, oldTime, oldTime);
    fs.utimesSync(stalePaths.metaPath, oldTime, oldTime);
    fs.utimesSync(stalePaths.partPath, oldTime, oldTime);

    internal.uploadLocks.set('u1:main:sync-active', Promise.resolve());
    internal.lastUploadGcMs = 0;
    internal.gcStaleUploads();
    internal.uploadLocks.delete('u1:main:sync-active');

    expect(fs.existsSync(activePaths.metaPath)).toBe(true);
    expect(fs.existsSync(activePaths.partPath)).toBe(true);
    expect(fs.existsSync(stalePaths.metaPath)).toBe(false);
    expect(fs.existsSync(stalePaths.partPath)).toBe(false);

    // 6c. acp-agents concurrent GET /admin/api/acp/agents coalesces in-flight preset probes on expired/cold cache
    let releaseProbes!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbes = resolve;
    });
    const probeSpy = vi.spyOn(codexBridge, 'probeCliExecutable').mockImplementation(async (cmd) => {
      await probeGate;
      return { available: false, command: cmd };
    });

    // Advance Date.now far past any prior cachedPresetProbes TTL so cache is guaranteed expired/cold
    const futureNow = Date.now() + 3_600_000;
    vi.spyOn(Date, 'now').mockReturnValue(futureNow);

    const presetCount = new Set(
      server.kernel.acpRegistry.listPresets().map((p) => p.command.trim()).filter(Boolean),
    ).size;

    const req1 = fetch(`${server.url}/admin/api/acp/agents`, {
      headers: adminHeaders,
    });
    const req2 = fetch(`${server.url}/admin/api/acp/agents`, {
      headers: adminHeaders,
    });
    // Allow both handlers to enter detectPresetBinaries while probeGate is pending
    await new Promise((r) => setTimeout(r, 30));
    releaseProbes();

    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(probeSpy).toHaveBeenCalledTimes(presetCount);

    // 6d. Migrated route handlers use toAgentSummariesAsync instead of sync toAgentSummary
    const syncSummarySpy = vi.spyOn(server.db, 'toAgentSummary');
    const asyncSummariesSpy = vi.spyOn(server.db, 'toAgentSummariesAsync');
    const [intentRes, adminAgentsRes, adminOverviewRes] = await Promise.all([
      fetch(`${server.url}/local/app-intents/ListRokBotAgents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: '{}',
      }),
      fetch(`${server.url}/admin/api/agents`, { headers: adminHeaders }),
      fetch(`${server.url}/admin/api/overview`, { headers: adminHeaders }),
    ]);
    expect(intentRes.status).toBe(200);
    expect(adminAgentsRes.status).toBe(200);
    expect(adminOverviewRes.status).toBe(200);
    expect(asyncSummariesSpy).toHaveBeenCalledTimes(3);
    expect(syncSummarySpy).not.toHaveBeenCalled();
  });
});
