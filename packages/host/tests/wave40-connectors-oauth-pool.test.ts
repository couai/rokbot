import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorsManager } from '../src/connectors/manager.js';
import { ConnectorAccounts } from '../src/connectors/manager/accounts.js';
import { McpTransport } from '../src/connectors/manager/mcp-transport.js';
import { ConnectorPermissions, isPrivilegedConnectorIdForMember } from '../src/connectors/manager/permissions.js';
import { OAuthPkceManager, validateOAuthEndpointUrl } from '../src/connectors/oauth.js';
import { StdioMcpPool } from '../src/connectors/stdio-pool.js';
import { ModelOAuthManager } from '../src/kernel/oauth-providers.js';
import { OAuthLoopbackListeners } from '../src/kernel/oauth/loopback.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

function makeTempDb(prefix = 'rokbot-w40-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new HostDatabase(dir);
  const now = Date.now();
  const admin = { id: 'admin-w40', username: 'admin', role: 'admin' as const };
  const member = { id: 'member-w40', username: 'member', role: 'member' as const };
  db.insertUser({
    id: admin.id,
    username: admin.username,
    displayName: 'Admin',
    role: 'admin',
    passwordHash: 'hash-admin',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  db.insertUser({
    id: member.id,
    username: member.username,
    displayName: 'Member',
    role: 'member',
    passwordHash: 'hash-member',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, admin, member };
}

describe('Wave 40A: Connectors, OAuth, SSE/Stdio Pool & Permission Hot-Path Fixes', () => {
  it('P1 #5: enforces HTTPS on OAuth/DCR endpoints and rejects completeCallback without tokenUrl/clientId', async () => {
    const { db, admin } = makeTempDb();
    const connectors = new ConnectorsManager(db, { lookupFn: PUBLIC_DNS });
    cleanups.push(() => connectors.close());
    connectors.installConnector({ id: 'notion', name: 'Notion', kind: 'oauth' });

    // Non-loopback plaintext http:// and embedded credentials are rejected
    expect(() => validateOAuthEndpointUrl('http://auth.example.com/authorize', 'authorizeUrl')).toThrow(/https/i);
    expect(() => validateOAuthEndpointUrl('http://127.0.0.1/authorize', 'authorizeUrl')).toThrow(/SSRF|https/i);
    expect(() => validateOAuthEndpointUrl('https://user:pass@auth.example.com/authorize', 'authorizeUrl')).toThrow(
      /credentials/i,
    );
    expect(validateOAuthEndpointUrl('https://auth.example.com/authorize', 'authorizeUrl').protocol).toBe('https:');

    const fetchSpy = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://mcp.example.com/mcp') {
        return new Response('Unauthorized', { status: 401 });
      }
      if (url.includes('/.well-known/oauth-protected-resource')) {
        return new Response('', { status: 404 });
      }
      if (url === 'https://mcp.example.com/.well-known/oauth-authorization-server') {
        return Response.json({
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token',
          registration_endpoint: 'http://insecure-dcr.example.com/register',
        });
      }
      return new Response('', { status: 404 });
    });

    const oauth = new OAuthPkceManager(db, connectors, fetchSpy as unknown as FetchLike, PUBLIC_DNS);

    // startAuthorization & saveOAuthAppConfig reject http:// endpoints
    expect(() =>
      oauth.startAuthorization({
        userId: admin.id,
        connectorId: 'notion',
        authorizeUrl: 'http://auth.example.com/authorize',
        clientId: 'cid',
        redirectUri: 'https://app.example.com/cb',
      }),
    ).toThrow(/https/i);
    expect(() =>
      oauth.startAuthorization({
        userId: admin.id,
        connectorId: 'notion',
        authorizeUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'http://auth.example.com/token',
        clientId: 'cid',
        redirectUri: 'https://app.example.com/cb',
      }),
    ).toThrow(/https/i);
    expect(() =>
      oauth.saveOAuthAppConfig('notion', {
        clientId: 'cid',
        authorizeUrl: 'http://auth.example.com/authorize',
      }),
    ).toThrow(/https/i);

    // DCR rejects plaintext http:// registration_endpoint without sending POST /register
    const disc = await oauth.discoverAndRegisterMcpOAuth({
      connectorId: 'mcp-dcr-http',
      endpointUrl: 'https://mcp.example.com/mcp',
      redirectUri: 'https://app.example.com/cb',
    });
    expect(disc.ok).toBe(false);
    expect(disc.reason).toMatch(/registrationUrl.*https/i);
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('insecure-dcr.example.com'))).toBe(false);

    // completeCallback rejects instead of fabricating oauth2-pkce-* when tokenUrl or clientId is absent
    const missingTokenUrl = oauth.startAuthorization({
      userId: admin.id,
      connectorId: 'notion',
      authorizeUrl: 'https://auth.example.com/authorize',
      clientId: 'cid-only',
      redirectUri: 'https://app.example.com/cb',
    });
    await expect(
      oauth.completeCallback({ state: missingTokenUrl.state, code: 'code-without-token-url' }),
    ).rejects.toThrow(/tokenUrl and clientId are required/i);
    expect(oauth.getStateStatus(missingTokenUrl.state, admin.id)?.status).toBe('error');
    expect(connectors.listAccounts('notion')).toHaveLength(0);

    const missingClientId = oauth.startAuthorization({
      userId: admin.id,
      connectorId: 'notion',
      authorizeUrl: 'https://auth.example.com/authorize',
      tokenUrl: 'https://auth.example.com/token',
      clientId: '',
      redirectUri: 'https://app.example.com/cb',
    });
    await expect(
      oauth.completeCallback({ state: missingClientId.state, code: 'code-without-cid' }),
    ).rejects.toThrow(/tokenUrl and clientId are required/i);
    expect(connectors.listAccounts('notion')).toHaveLength(0);
  });

  it('P1 #6a: OAuthLoopbackListeners returns HTTP 400 cleanly on malformed Host/URL requests', async () => {
    const { db } = makeTempDb();
    const listeners = new OAuthLoopbackListeners(
      db,
      async () => {
        throw new Error('should not execute callback');
      },
      { enableLoopbackListeners: true },
    );
    cleanups.push(() => listeners.close());

    // Reserve an ephemeral free port then hand it to loopback listener
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const started = await listeners.ensure(port, '/oauth/callback');
    expect(started).toBe(true);

    const rawResponse = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write('GET /oauth/callback?code=1 HTTP/1.1\r\nHost: bad host:invalid\r\nConnection: close\r\n\r\n');
      });
      const chunks: Buffer[] = [];
      sock.on('data', (c) => chunks.push(Buffer.from(c)));
      sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      sock.on('error', reject);
    });

    expect(rawResponse).toMatch(/^HTTP\/1\.1 400 /);
    expect(rawResponse).toContain('Bad request');
  });

  it('P1 #6b: ModelOAuthManager coalesces concurrent device polls and guards failure UPDATE against overwriting completed/exchanging', async () => {
    const { db, admin } = makeTempDb();

    let tokenCalls = 0;
    let releaseFirstPoll!: () => void;
    const firstPollGate = new Promise<void>((resolve) => {
      releaseFirstPoll = resolve;
    });

    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://device.example.com/oauth/device/code') {
        return Response.json({
          device_code: 'dev-code-1',
          user_code: 'USER-1234',
          verification_uri: 'https://device.example.com/verify',
          expires_in: 600,
          interval: 1,
        });
      }
      if (url === 'https://device.example.com/oauth/token') {
        tokenCalls += 1;
        await firstPollGate;
        return Response.json({
          access_token: 'tok-device-win',
          refresh_token: 'ref-device-win',
          expires_in: 3600,
        });
      }
      return new Response('', { status: 404 });
    };

    const mgr = new ModelOAuthManager(db, mockFetch, {
      enableLoopbackListeners: false,
    });
    cleanups.push(() => mgr.close());

    // Ensure DNS lookup for device.example.com doesn't hit network inside prepareOAuthOutboundFetch
    const dns = await import('node:dns/promises');
    vi.spyOn(dns.default, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);

    const started = await mgr.startSession({
      adminUserId: admin.id,
      oauthProviderId: 'custom-oauth',
      flowType: 'device',
      apiFormat: 'openai',
      baseUrl: 'https://api.example.com/v1',
      authUrl: 'https://device.example.com/oauth/device/code',
      tokenUrl: 'https://device.example.com/oauth/token',
      clientId: 'dev-client-1',
    });
    const sessionId = String(started.sessionId);

    // Fire two concurrent polls while token endpoint is blocked -> coalesced to 1 fetch
    const p1 = mgr.getSessionStatus(sessionId);
    const p2 = mgr.getSessionStatus(sessionId);
    await new Promise((r) => setTimeout(r, 25));
    expect(tokenCalls).toBe(1);
    releaseFirstPoll();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe('completed');
    expect(r2.status).toBe('completed');
    expect(tokenCalls).toBe(1);

    // Case 2: if session becomes completed/exchanging while a poll is in-flight and returns error 400,
    // failure UPDATE must NOT overwrite 'completed' or 'exchanging'
    let releaseLosingPoll!: () => void;
    const losingPollGate = new Promise<void>((resolve) => {
      releaseLosingPoll = resolve;
    });
    const losingFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://device.example.com/oauth/device/code') {
        return Response.json({
          device_code: 'dev-code-2',
          user_code: 'USER-5678',
          verification_uri: 'https://device.example.com/verify',
          expires_in: 600,
          interval: 1,
        });
      }
      if (url === 'https://device.example.com/oauth/token') {
        await losingPollGate;
        return Response.json({ error: 'invalid_grant', error_description: 'already used' }, { status: 400 });
      }
      return new Response('', { status: 404 });
    };

    const mgr2 = new ModelOAuthManager(db, losingFetch, {
      enableLoopbackListeners: false,
    });
    cleanups.push(() => mgr2.close());

    const started2 = await mgr2.startSession({
      adminUserId: admin.id,
      oauthProviderId: 'custom-oauth',
      flowType: 'device',
      apiFormat: 'openai',
      baseUrl: 'https://api.example.com/v1',
      authUrl: 'https://device.example.com/oauth/device/code',
      tokenUrl: 'https://device.example.com/oauth/token',
      clientId: 'dev-client-2',
    });
    const sess2 = String(started2.sessionId);
    const losingPromise = mgr2.getSessionStatus(sess2);
    await new Promise((r) => setTimeout(r, 25));

    // Simulate another worker completing the session while losingPromise was awaiting tokenUrl
    db.db
      .prepare("UPDATE model_oauth_sessions SET status = 'completed', updated_at_ms = ? WHERE session_id = ?")
      .run(Date.now(), sess2);

    releaseLosingPoll();
    const losingRes = await losingPromise;
    expect(losingRes.status).toBe('completed');
    const rowAfter = db.db
      .prepare('SELECT status, error FROM model_oauth_sessions WHERE session_id = ?')
      .get(sess2) as { status: string; error: string | null };
    expect(rowAfter.status).toBe('completed');
    expect(rowAfter.error).toBeNull();
  });

  it('P1 #7a: McpTransport aborts mid-handshake legacy SSE streams immediately on clearSessions / clearAllSessions', async () => {
    const { db } = makeTempDb();
    let sseAborted = false;
    let sseStarted!: () => void;
    const sseStartedPromise = new Promise<void>((resolve) => {
      sseStarted = resolve;
    });

    const srv = http.createServer((req, res) => {
      if (req.method === 'POST') {
        res.writeHead(405, { 'Content-Type': 'text/plain' });
        res.end('Method Not Allowed');
        return;
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        // Intentionally do NOT send `event: endpoint` yet so handshake stays open
        res.write(': keepalive\n\n');
        sseStarted();
        req.on('close', () => {
          sseAborted = true;
        });
      }
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    cleanups.push(() => {
      srv.closeAllConnections?.();
      return new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    db.db
      .prepare(
        `INSERT INTO connectors (id, name, kind, status, url, config_json, auth_json, tools_json, enabled, owner_user_id, shared_with_members, created_at_ms, updated_at_ms)
         VALUES ('sse-mid', 'SSE Mid', 'mcp-sse', 'connected', ?, '{}', '{}', '[]', 1, NULL, 0, 1, 1)`,
      )
      .run(`http://127.0.0.1:${port}/sse`);

    const stdioPool = new StdioMcpPool();
    const accounts = new ConnectorAccounts(db, () => null, () => {});
    const transport = new McpTransport({
      db,
      fetchImpl: globalThis.fetch as unknown as FetchLike,
      lookupFn: PUBLIC_DNS,
      stdioPool,
      accounts,
      emitConnectorsChanged: () => {},
    });
    cleanups.push(() => {
      transport.clearAllSessions();
      stdioPool.shutdownAll();
    });

    // 1. clearSessions aborts mid-handshake stream
    const pendingRpc = transport.jsonRpc('sse-mid', `http://127.0.0.1:${port}/sse`, 'initialize', {});
    await sseStartedPromise;
    transport.clearSessions('sse-mid');
    await expect(pendingRpc).rejects.toThrow(/closed during handshake|aborted/i);
    await new Promise((r) => setTimeout(r, 30));
    expect(sseAborted).toBe(true);
    expect((transport as unknown as { legacySseSessions: Map<string, unknown> }).legacySseSessions.size).toBe(0);

    // 2. clearAllSessions also aborts mid-handshake stream
    sseAborted = false;
    const sseStartedPromise2 = new Promise<void>((resolve) => {
      sseStarted = resolve;
    });
    const pendingRpc2 = transport.jsonRpc('sse-mid', `http://127.0.0.1:${port}/sse`, 'initialize', {});
    await sseStartedPromise2;
    transport.clearAllSessions();
    await expect(pendingRpc2).rejects.toThrow(/closed during handshake|aborted/i);
    await new Promise((r) => setTimeout(r, 30));
    expect(sseAborted).toBe(true);
    expect((transport as unknown as { legacySseSessions: Map<string, unknown> }).legacySseSessions.size).toBe(0);
  });

  it('P1 #7b: StdioMcpPool never respawns child after close() or dispose()/shutdownAll() during restart backoff', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-stdio-race-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const spawnLog = path.join(dir, 'spawns.log');
    const script = `
      const fs = require('fs');
      fs.appendFileSync(${JSON.stringify(spawnLog)}, String(process.pid) + '\\n');
      process.exit(1);
    `;
    const cfg = { command: process.execPath, args: ['-e', script] };

    // 1. close(connectorId) during sleepWithAbort prevents respawn and unblocks caller promptly
    const pool1 = new StdioMcpPool({ backoffBaseMs: 2_000, maxRestartBackoffMs: 5_000, maxRestarts: 5 });
    cleanups.push(() => pool1.shutdownAll());

    await expect(pool1.request('c-close', cfg, 'tools/list', {})).rejects.toThrow();
    expect(fs.readFileSync(spawnLog, 'utf8').trim().split('\n')).toHaveLength(1);

    const sleepingReq = pool1.request('c-close', cfg, 'tools/list', {});
    await new Promise((r) => setTimeout(r, 20));
    pool1.close('c-close');
    await expect(sleepingReq).rejects.toThrow(/closed/i);
    await new Promise((r) => setTimeout(r, 40));
    // Must STILL have only 1 spawn — no respawn after close()!
    expect(fs.readFileSync(spawnLog, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(pool1.isRunning('c-close')).toBe(false);

    // 2. dispose()/shutdownAll() during sleepWithAbort prevents respawn and blocks later requests
    const spawnLog2 = path.join(dir, 'spawns2.log');
    const script2 = `
      const fs = require('fs');
      fs.appendFileSync(${JSON.stringify(spawnLog2)}, String(process.pid) + '\\n');
      process.exit(1);
    `;
    const cfg2 = { command: process.execPath, args: ['-e', script2] };
    const pool2 = new StdioMcpPool({ backoffBaseMs: 2_000, maxRestartBackoffMs: 5_000, maxRestarts: 5 });
    cleanups.push(() => pool2.shutdownAll());

    await expect(pool2.request('c-disp', cfg2, 'tools/list', {})).rejects.toThrow();
    expect(fs.readFileSync(spawnLog2, 'utf8').trim().split('\n')).toHaveLength(1);

    const sleepingReq2 = pool2.request('c-disp', cfg2, 'tools/list', {});
    await new Promise((r) => setTimeout(r, 20));
    pool2.dispose();
    await expect(sleepingReq2).rejects.toThrow(/shutting down/i);
    await expect(pool2.request('c-disp', cfg2, 'tools/list', {})).rejects.toThrow(/shutting down/i);
    expect(fs.readFileSync(spawnLog2, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('P1 #9a: ensureFreshAccountToken avoids decrypting all accounts and ConnectorAccounts.getAccountById fetches single row', async () => {
    const { db, admin } = makeTempDb();
    const connectors = new ConnectorsManager(db, { lookupFn: PUBLIC_DNS });
    cleanups.push(() => connectors.close());
    connectors.installConnector({ id: 'multi-oauth', name: 'Multi OAuth', kind: 'oauth' });

    const accts = [];
    for (let i = 0; i < 4; i++) {
      accts.push(
        connectors.addAccount('multi-oauth', {
          label: `Account ${i}`,
          accessToken: `tok-${i}`,
          refreshToken: `ref-${i}`,
          expiresAtMs: Date.now() + 3600_000,
          ownerUserId: admin.id,
          extraCredentials: { tokenUrl: 'https://oauth.example.com/token', clientId: 'cid-1' },
        }),
      );
    }
    const expiringAcct = connectors.addAccount('multi-oauth', {
      label: 'Expiring',
      accessToken: 'tok-old',
      refreshToken: 'ref-old',
      expiresAtMs: Date.now() + 10_000,
      ownerUserId: admin.id,
      extraCredentials: { tokenUrl: 'https://oauth.example.com/token', clientId: 'cid-1' },
    });

    const listSpy = vi.spyOn(connectors, 'listAccounts');
    const getCredsSpy = vi.spyOn(connectors, 'getAccountCredentials');

    const oauth = new OAuthPkceManager(
      db,
      connectors,
      async () =>
        Response.json({
          access_token: 'tok-new',
          refresh_token: 'ref-new',
          expires_in: 3600,
        }),
      PUBLIC_DNS,
    );

    // Non-expiring account: zero listAccounts calls and zero credential decryptions
    await oauth.ensureFreshAccountToken({
      userId: admin.id,
      connectorId: 'multi-oauth',
      accountId: accts[0]!.id,
    });
    expect(listSpy).not.toHaveBeenCalled();
    expect(getCredsSpy).not.toHaveBeenCalled();

    // Expiring account: zero listAccounts calls; only target account is unsealed & refreshed
    await oauth.ensureFreshAccountToken({
      userId: admin.id,
      connectorId: 'multi-oauth',
      accountId: expiringAcct.id,
    });
    expect(listSpy).not.toHaveBeenCalled();
    expect(getCredsSpy.mock.calls.every(([id]) => id === expiringAcct.id)).toBe(true);
    expect(connectors.getAccountCredentials(expiringAcct.id).accessToken).toBe('tok-new');

    // Targeted getAccountById on ConnectorAccounts returns exact row without decrypting siblings
    const acctStore = new ConnectorAccounts(db, () => connectors.getConnector('multi-oauth'), () => {});
    const single = acctStore.getAccountById('multi-oauth', accts[1]!.id);
    expect(single?.id).toBe(accts[1]!.id);
    expect(single?.label).toBe('Account 1');
    expect(acctStore.getAccountById('multi-oauth', 'nonexistent')).toBeNull();
  });

  it('P1 #9b: ConnectorPermissions caches rules, bot permissions & connector privilege lookups without structuredClone on hot path and invalidates on writes', () => {
    const { db, admin, member } = makeTempDb();
    const now = Date.now();
    db.db
      .prepare("INSERT INTO agents (id, owner_user_id, name, created_at_ms, updated_at_ms) VALUES ('main', ?, 'Main', ?, ?)")
      .run(admin.id, now, now);
    const connectors = new ConnectorsManager(db);
    cleanups.push(() => connectors.close());
    const perms = new ConnectorPermissions(db);

    connectors.installConnector({
      id: 'shared-crm',
      name: 'Shared CRM',
      kind: 'mcp-http',
      url: 'https://crm.example.com/mcp',
      ownerUserId: null,
      sharedWithMembers: true,
    });

    perms.setBotToolPermissions('main', {
      defaultLevel: 'ask',
      connectors: { 'shared-crm': 'allow' },
    });
    const rule = perms.createAutoApproveRule({
      name: 'Allow CRM Read',
      action: 'allow',
      instruction: 'crm_read',
      ownerUserId: member.id,
    });

    // Warm caches
    expect(
      perms.resolveToolPermission({
        agentId: 'main',
        userId: member.id,
        toolName: 'shared-crm__crm_read',
        connectorId: 'shared-crm',
      }).decision,
    ).toBe('allow');

    // Hot path must not invoke structuredClone or re-query cached tables
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    const prepareSpy = vi.spyOn(db.db, 'prepare');

    for (let i = 0; i < 5; i++) {
      const res = perms.resolveToolPermission({
        agentId: 'main',
        userId: member.id,
        toolName: 'shared-crm__crm_read',
        connectorId: 'shared-crm',
      });
      expect(res.decision).toBe('allow');
    }
    expect(cloneSpy.mock.calls.some(([arg]) => Array.isArray(arg))).toBe(false);

    const queriedSql = prepareSpy.mock.calls.map(([sql]) => String(sql));
    expect(queriedSql.some((s) => s.includes('FROM bot_tool_permissions'))).toBe(false);
    expect(queriedSql.some((s) => s.includes('FROM auto_approve_rules'))).toBe(false);
    expect(queriedSql.some((s) => s.includes('FROM connectors'))).toBe(false);

    // Mutations invalidate caches immediately:
    // 1. Bot tool permission update
    perms.setBotToolPermissions('main', {
      defaultLevel: 'ask',
      connectors: { 'shared-crm': 'deny' },
    });
    expect(
      perms.resolveToolPermission({
        agentId: 'main',
        userId: admin.id,
        toolName: 'shared-crm__crm_read',
        connectorId: 'shared-crm',
      }).decision,
    ).toBe('deny');

    // 2. Auto-approve rule update/delete (clear connector override first)
    perms.setBotToolPermissions('main', {
      defaultLevel: 'ask',
      connectors: { 'shared-crm': 'inherit' },
    });
    expect(
      perms.resolveToolPermission({
        agentId: 'main',
        userId: member.id,
        toolName: 'shared-crm__crm_read',
        connectorId: 'shared-crm',
      }).decision,
    ).toBe('allow');
    perms.updateAutoApproveRule(rule.id, { action: 'block' });
    expect(
      perms.resolveToolPermission({
        agentId: 'main',
        userId: member.id,
        toolName: 'shared-crm__crm_read',
        connectorId: 'shared-crm',
      }).decision,
    ).toBe('deny');
    perms.deleteAutoApproveRule(rule.id);
    expect(
      perms.resolveToolPermission({
        agentId: 'main',
        userId: member.id,
        toolName: 'shared-crm__crm_read',
        connectorId: 'shared-crm',
      }).decision,
    ).toBe('ask');

    // 3. Direct SQL trigger invalidation on connectors table
    expect(isPrivilegedConnectorIdForMember(db, 'shared-crm')).toBe(false);
    db.db.prepare('UPDATE connectors SET shared_with_members = 0 WHERE id = ?').run('shared-crm');
    expect(isPrivilegedConnectorIdForMember(db, 'shared-crm')).toBe(true);

    // 4. Direct SQL trigger invalidation on bot_tool_permissions table
    db.db
      .prepare("UPDATE bot_tool_permissions SET default_level = 'allow' WHERE agent_id = ?")
      .run('main');
    expect(perms.getBotToolPermissions('main').defaultLevel).toBe('allow');
  });
});
