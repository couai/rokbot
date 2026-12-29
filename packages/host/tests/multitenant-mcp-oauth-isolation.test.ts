import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34' }];

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

async function bootMultiTenantServer(fetchImpl?: FetchLike) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mt-mcp-oauth-'));
  const server: HostServer = createHostServer({
    dataDir: tmpDir,
    port: 0,
    forceDemoLlm: true,
    fetchImpl,
    linkPreviewLookupFn: PUBLIC_DNS_LOOKUP,
  });
  await server.start(false);

  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-123',
  });
  const alice = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'alice-password-123',
    role: 'member',
  });
  const bob = server.auth.createUser({
    username: 'bob',
    displayName: 'Bob',
    password: 'bob-password-123',
    role: 'member',
  });

  const adminToken = server.auth.pair(
    { deviceName: 'AdminDesk', platform: 'desktop', clientDeviceId: 'adm-1', username: 'admin', password: 'admin-password-123' },
    server.url,
  ).token;
  const aliceToken = server.auth.pair(
    { deviceName: 'AliceDesk', platform: 'desktop', clientDeviceId: 'ali-1', username: 'alice', password: 'alice-password-123' },
    server.url,
  ).token;
  const bobToken = server.auth.pair(
    { deviceName: 'BobDesk', platform: 'desktop', clientDeviceId: 'bob-1', username: 'bob', password: 'bob-password-123' },
    server.url,
  ).token;

  const aliceAgentId = server.db.listOwnedAgentRecords(alice.id)[0]!.id;
  const bobAgentId = server.db.listOwnedAgentRecords(bob.id)[0]!.id;

  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { server, admin, alice, bob, adminToken, aliceToken, bobToken, aliceAgentId, bobAgentId };
}

describe('Multi-tenant MCP, RPC & OAuth isolation', () => {
  it('blocks listResources, readResource, and listPrompts across tenants and prevents shared OAuth token leakage', async () => {
    const outbound: Array<{ url: string; method: string; auth: string | null; sessionId: string | null }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const rpc = JSON.parse(String(init?.body ?? '{}')) as { id: string; method: string; params?: Record<string, unknown> };
      const auth = headers.get('authorization');
      outbound.push({ url, method: rpc.method, auth, sessionId: headers.get('mcp-session-id') });
      if (rpc.method === 'initialize') {
        const sess = auth === 'Bearer bob-oauth-tok' ? 'sess-bob' : 'sess-admin';
        return jsonResponse({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18' } }, 200, {
          'Mcp-Session-Id': sess,
        });
      }
      if (rpc.method === 'resources/list') {
        return jsonResponse({ jsonrpc: '2.0', id: rpc.id, result: { resources: [{ uri: `res://${auth}` }] } });
      }
      if (rpc.method === 'resources/read') {
        return jsonResponse({ jsonrpc: '2.0', id: rpc.id, result: { contents: [{ uri: rpc.params?.uri, text: `for:${auth}` }] } });
      }
      if (rpc.method === 'prompts/list') {
        return jsonResponse({ jsonrpc: '2.0', id: rpc.id, result: { prompts: [{ name: `prompt:${auth}` }] } });
      }
      return jsonResponse({ jsonrpc: '2.0', id: rpc.id, result: { ok: true } });
    };

    const { server, admin, alice, bob, bobAgentId } = await bootMultiTenantServer(mockFetch);

    server.connectors.installConnector({
      id: 'admin-unshared-mcp',
      name: 'Admin Private MCP',
      kind: 'mcp-http',
      url: 'https://admin-mcp.example.com/mcp',
      auth: { bearerToken: 'admin-private-secret' },
      ownerUserId: null,
      sharedWithMembers: false,
    });
    server.connectors.installConnector({
      id: 'alice-private-mcp',
      name: 'Alice Private MCP',
      kind: 'mcp-http',
      url: 'https://alice-mcp.example.com/mcp',
      auth: { bearerToken: 'alice-private-secret' },
      ownerUserId: alice.id,
      sharedWithMembers: false,
    });
    server.connectors.installConnector({
      id: 'admin-stdio-mcp',
      name: 'Admin Stdio MCP',
      kind: 'stdio',
      config: { command: 'node', args: ['-e', 'process.exit(0)'] },
      ownerUserId: null,
      sharedWithMembers: false,
    });
    server.connectors.installConnector({
      id: 'shared-oauth-mcp',
      name: 'Shared OAuth MCP',
      kind: 'oauth',
      url: 'https://shared-oauth.example.com/mcp',
      auth: { bearerToken: 'host-secret-must-not-leak' },
      ownerUserId: null,
      sharedWithMembers: true,
    });
    server.connectors.addAccount('shared-oauth-mcp', {
      label: 'Admin OAuth',
      accessToken: 'admin-oauth-secret',
      authProvider: 'mcp-oauth',
      ownerUserId: null,
      extraCredentials: { mcpEndpointUrl: 'https://shared-oauth.example.com/mcp' },
    });

    const bobCaller = { userId: bob.id, role: 'member' as const };
    const adminCaller = { userId: admin.id, role: 'admin' as const };

    // Bob cannot access unshared admin connector, Alice's private connector, or host-local stdio connector
    for (const targetId of ['admin-unshared-mcp', 'alice-private-mcp', 'admin-stdio-mcp']) {
      expect((await server.connectors.listResources(targetId, bobCaller)).isError).toBe(true);
      expect((await server.connectors.readResource(targetId, 'memo://secret', bobCaller)).isError).toBe(true);
      expect((await server.connectors.listPrompts(targetId, bobCaller)).isError).toBe(true);
    }

    // Admin cannot access Alice's private connector either
    expect((await server.connectors.listResources('alice-private-mcp', adminCaller)).isError).toBe(true);
    expect((await server.connectors.readResource('alice-private-mcp', 'memo://secret', adminCaller)).isError).toBe(true);
    expect((await server.connectors.listPrompts('alice-private-mcp', adminCaller)).isError).toBe(true);

    // Bob without a personal account on shared OAuth connector is denied and never uses admin's token or host auth_json
    for (const res of [
      await server.connectors.listResources('shared-oauth-mcp', bobCaller),
      await server.connectors.readResource('shared-oauth-mcp', 'memo://doc', bobCaller),
      await server.connectors.listPrompts('shared-oauth-mcp', bobCaller),
      await server.kernel.tools.execute(bobAgentId, bob.id, 'McpListResources', { connectorId: 'shared-oauth-mcp' }),
      await server.kernel.tools.execute(bobAgentId, bob.id, 'McpReadResource', { connectorId: 'shared-oauth-mcp', uri: 'memo://doc' }),
      await server.kernel.tools.execute(bobAgentId, bob.id, 'McpListPrompts', { connectorId: 'shared-oauth-mcp' }),
    ]) {
      expect(res.isError).toBe(true);
    }
    expect(outbound).toHaveLength(0);

    // Admin uses admin's own OAuth token and gets admin's session
    const admRes = await server.connectors.listResources('shared-oauth-mcp', adminCaller);
    expect(admRes.isError).toBeFalsy();
    expect(outbound.some((c) => c.auth === 'Bearer admin-oauth-secret')).toBe(true);

    // Once Bob connects his personal account, Bob uses ONLY Bob's token and a separate MCP session
    server.connectors.addAccount('shared-oauth-mcp', {
      label: 'Bob OAuth',
      accessToken: 'bob-oauth-tok',
      authProvider: 'mcp-oauth',
      ownerUserId: bob.id,
      extraCredentials: { mcpEndpointUrl: 'https://shared-oauth.example.com/mcp' },
    });
    const beforeBob = outbound.length;
    const bobList = await server.connectors.listResources('shared-oauth-mcp', bobCaller);
    const bobRead = await server.connectors.readResource('shared-oauth-mcp', 'memo://bob', bobCaller);
    const bobPrompts = await server.connectors.listPrompts('shared-oauth-mcp', bobCaller);
    expect(bobList.isError).toBeFalsy();
    expect(bobRead.isError).toBeFalsy();
    expect(bobPrompts.isError).toBeFalsy();

    const bobCalls = outbound.slice(beforeBob);
    expect(bobCalls.length).toBeGreaterThanOrEqual(3);
    expect(bobCalls.every((c) => c.auth === 'Bearer bob-oauth-tok')).toBe(true);
    expect(bobCalls.some((c) => c.sessionId === 'sess-admin')).toBe(false);
    expect(bobCalls.some((c) => c.sessionId === 'sess-bob')).toBe(true);
  });

  it('scopes connectors.list, getMcpState, listBoxMcpServers, and GetAvailableMcpServers per caller', async () => {
    const { server, alice, bob, adminToken, bobToken } = await bootMultiTenantServer();

    server.connectors.installConnector({
      id: 'admin-only-http',
      name: 'Admin Only',
      kind: 'mcp-http',
      url: 'https://admin-only.example.com/mcp',
      ownerUserId: null,
      sharedWithMembers: false,
    });
    server.connectors.installConnector({
      catalogId: 'mcp-filesystem',
      ownerUserId: null,
      sharedWithMembers: false,
    });
    server.connectors.installConnector({
      id: 'alice-only-http',
      name: 'Alice Only',
      kind: 'mcp-http',
      url: 'https://alice-only.example.com/mcp',
      ownerUserId: alice.id,
      sharedWithMembers: false,
    });
    server.connectors.installConnector({
      id: 'bob-only-http',
      name: 'Bob Only',
      kind: 'mcp-http',
      url: 'https://bob-only.example.com/mcp',
      ownerUserId: bob.id,
      sharedWithMembers: false,
    });
    server.connectors.installConnector({
      id: 'shared-oauth',
      name: 'Shared OAuth',
      kind: 'oauth',
      ownerUserId: null,
      sharedWithMembers: true,
    });
    const adminAcct = server.connectors.addAccount('shared-oauth', {
      label: 'Admin Acct',
      accessToken: 'adm-tok',
      ownerUserId: null,
    });
    const aliceAcct = server.connectors.addAccount('shared-oauth', {
      label: 'Alice Acct',
      accessToken: 'ali-tok',
      ownerUserId: alice.id,
    });
    const bobAcct = server.connectors.addAccount('shared-oauth', {
      label: 'Bob Acct',
      accessToken: 'bob-tok',
      ownerUserId: bob.id,
    });

    const postJson = async (token: string, urlPath: string) => {
      const res = await fetch(`${server.url}${urlPath}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    };

    const assertBobVisible = (items: Array<{ id: string; accounts: Array<{ id: string }> }>) => {
      const ids = items.map((c) => c.id);
      expect(ids).toContain('bob-only-http');
      expect(ids).toContain('shared-oauth');
      expect(ids).not.toContain('admin-only-http');
      expect(ids).not.toContain('mcp-filesystem');
      expect(ids).not.toContain('alice-only-http');
      const shared = items.find((c) => c.id === 'shared-oauth')!;
      expect(shared.accounts.map((a) => a.id)).toEqual([bobAcct.id]);
    };

    const listRes = await postJson(bobToken, '/api/connectors.list');
    assertBobVisible(listRes.connectors as Array<{ id: string; accounts: Array<{ id: string }> }>);
    const catalogIds = (listRes.catalog as Array<{ id: string }>).map((c) => c.id);
    expect(catalogIds).not.toContain('mcp-filesystem');

    const mcpStateRes = await postJson(bobToken, '/api/getMcpState');
    assertBobVisible(mcpStateRes.servers as Array<{ id: string; accounts: Array<{ id: string }> }>);

    const boxMcpRes = await postJson(bobToken, '/api/listBoxMcpServers');
    assertBobVisible(boxMcpRes.servers as Array<{ id: string; accounts: Array<{ id: string }> }>);

    const mobileRes = await postJson(bobToken, '/local/mobile-rpc/GetAvailableMcpServers');
    assertBobVisible(mobileRes.servers as Array<{ id: string; accounts: Array<{ id: string }> }>);

    // Admin sees host connectors + only admin accounts, never Alice/Bob private connectors or member accounts
    const adminMcpState = await postJson(adminToken, '/api/getMcpState');
    const adminServers = adminMcpState.servers as Array<{ id: string; accounts: Array<{ id: string }> }>;
    const adminIds = adminServers.map((c) => c.id);
    expect(adminIds).toContain('admin-only-http');
    expect(adminIds).toContain('mcp-filesystem');
    expect(adminIds).toContain('shared-oauth');
    expect(adminIds).not.toContain('alice-only-http');
    expect(adminIds).not.toContain('bob-only-http');
    const adminShared = adminServers.find((c) => c.id === 'shared-oauth')!;
    expect(adminShared.accounts.map((a) => a.id)).toEqual([adminAcct.id]);
    expect(adminShared.accounts.map((a) => a.id)).not.toContain(aliceAcct.id);
  });

  it('rejects cross-tenant /local/oauth/refresh, blocks HTTP-200 error token corruption, and enforces /local/oauth/start authz', async () => {
    let tokenEndpointResponse: () => Response = () => jsonResponse({ error: 'invalid_grant' }, 200);
    const mockFetch: FetchLike = async () => tokenEndpointResponse();
    const { server, alice, adminToken, aliceToken, bobToken } = await bootMultiTenantServer(mockFetch);

    server.connectors.installConnector({
      id: 'shared-oauth',
      name: 'Shared OAuth',
      kind: 'oauth',
      ownerUserId: null,
      sharedWithMembers: true,
    });
    server.connectors.installConnector({
      id: 'admin-unshared',
      name: 'Admin Unshared',
      kind: 'oauth',
      ownerUserId: null,
      sharedWithMembers: false,
    });
    server.connectors.installConnector({
      id: 'alice-private',
      name: 'Alice Private',
      kind: 'oauth',
      ownerUserId: alice.id,
      sharedWithMembers: false,
    });
    server.connectors.installConnector({
      catalogId: 'mcp-filesystem',
      ownerUserId: null,
      sharedWithMembers: false,
    });

    const adminAcct = server.connectors.addAccount('shared-oauth', {
      label: 'Admin',
      accessToken: 'admin-real-token',
      refreshToken: 'admin-ref',
      ownerUserId: null,
      extraCredentials: { tokenUrl: 'https://oauth.example.com/token', clientId: 'cid-1' },
    });
    const aliceAcct = server.connectors.addAccount('shared-oauth', {
      label: 'Alice',
      accessToken: 'alice-real-token',
      refreshToken: 'alice-ref',
      ownerUserId: alice.id,
      extraCredentials: { tokenUrl: 'https://oauth.example.com/token', clientId: 'cid-1' },
    });

    // Cross-tenant refresh attempts rejected with 403
    const bobRefreshAlice = await fetch(`${server.url}/local/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectorId: 'shared-oauth', accountId: aliceAcct.id }),
    });
    expect(bobRefreshAlice.status).toBe(403);

    const bobRefreshAdmin = await fetch(`${server.url}/local/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectorId: 'shared-oauth', accountId: adminAcct.id }),
    });
    expect(bobRefreshAdmin.status).toBe(403);

    const adminRefreshAlice = await fetch(`${server.url}/local/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectorId: 'shared-oauth', accountId: aliceAcct.id }),
    });
    expect(adminRefreshAlice.status).toBe(403);

    // HTTP 200 error payloads and missing access_token fail without overwriting stored token
    for (const badBody of [{ error: 'invalid_grant' }, { ok: false, error: 'revoked' }, {}]) {
      tokenEndpointResponse = () => jsonResponse(badBody, 200);
      const res = await fetch(`${server.url}/local/oauth/refresh`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectorId: 'shared-oauth', accountId: aliceAcct.id }),
      });
      expect(res.status).toBe(400);
      expect(server.connectors.getAccountCredentials(aliceAcct.id).accessToken).toBe('alice-real-token');
    }

    // Valid token response updates credentials in place
    tokenEndpointResponse = () =>
      jsonResponse({ access_token: 'alice-rotated-token', refresh_token: 'alice-ref-2', expires_in: 3600 }, 200);
    const okRefresh = await fetch(`${server.url}/local/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectorId: 'shared-oauth', accountId: aliceAcct.id }),
    });
    expect(okRefresh.status).toBe(200);
    expect(server.connectors.getAccountCredentials(aliceAcct.id).accessToken).toBe('alice-rotated-token');

    // POST /local/oauth/start enforces existence, ownership/sharedWithMembers, and host-only checks
    const startOAuth = (token: string, connectorId: string) =>
      fetch(`${server.url}/local/oauth/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          connectorId,
          authorizeUrl: 'https://oauth.example.com/authorize',
          clientId: 'cid-1',
        }),
      });

    expect((await startOAuth(bobToken, 'nonexistent-conn')).status).toBe(404);
    expect((await startOAuth(bobToken, 'admin-unshared')).status).toBe(403);
    expect((await startOAuth(bobToken, 'alice-private')).status).toBe(403);
    expect((await startOAuth(bobToken, 'mcp-filesystem')).status).toBe(403);
    expect((await startOAuth(adminToken, 'alice-private')).status).toBe(403);
    expect((await startOAuth(bobToken, 'shared-oauth')).status).toBe(200);
  });

  it('scopes setActiveAccount, addAccount default, and removeAccount promotion per owner on a shared connector', async () => {
    const { server, alice, bob, bobToken } = await bootMultiTenantServer();

    server.connectors.installConnector({
      id: 'shared-oauth',
      name: 'Shared OAuth',
      kind: 'oauth',
      ownerUserId: null,
      sharedWithMembers: true,
    });

    const adminAcct = server.connectors.addAccount('shared-oauth', {
      label: 'Admin Default',
      accessToken: 'adm-1',
      ownerUserId: null,
    });
    const aliceAcct = server.connectors.addAccount('shared-oauth', {
      label: 'Alice Default',
      accessToken: 'ali-1',
      ownerUserId: alice.id,
    });
    const bobAcct1 = server.connectors.addAccount('shared-oauth', {
      label: 'Bob 1',
      accessToken: 'bob-1',
      ownerUserId: bob.id,
    });
    const bobAcct2 = server.connectors.addAccount('shared-oauth', {
      label: 'Bob 2',
      accessToken: 'bob-2',
      ownerUserId: bob.id,
      setDefault: false,
    });

    expect(adminAcct.isDefault).toBe(true);
    expect(aliceAcct.isDefault).toBe(true);
    expect(bobAcct1.isDefault).toBe(true);
    expect(bobAcct2.isDefault).toBe(false);

    // Bob switches active account to bobAcct2 via HTTP PATCH
    const patchRes = await fetch(`${server.url}/local/connectors/shared-oauth/accounts/${bobAcct2.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ isDefault: true }),
    });
    expect(patchRes.status).toBe(200);

    const byId = new Map(server.connectors.listAccounts('shared-oauth').map((a) => [a.id, a]));
    expect(byId.get(bobAcct2.id)?.isDefault).toBe(true);
    expect(byId.get(bobAcct1.id)?.isDefault).toBe(false);
    expect(byId.get(aliceAcct.id)?.isDefault).toBe(true);
    expect(byId.get(adminAcct.id)?.isDefault).toBe(true);

    // Removing Bob's active account promotes Bob's remaining account without touching Alice or Admin
    server.connectors.removeAccount('shared-oauth', bobAcct2.id);
    const afterRemove = new Map(server.connectors.listAccounts('shared-oauth').map((a) => [a.id, a]));
    expect(afterRemove.get(bobAcct1.id)?.isDefault).toBe(true);
    expect(afterRemove.get(aliceAcct.id)?.isDefault).toBe(true);
    expect(afterRemove.get(adminAcct.id)?.isDefault).toBe(true);
  });

  it('avoids redundant double-refresh on staggered concurrent 401 responses in mcpJsonRpc', async () => {
    let refreshCount = 0;
    let resolveDelayed401!: () => void;
    const delayed401Gate = new Promise<void>((r) => {
      resolveDelayed401 = r;
    });
    let firstCallRefreshed!: () => void;
    const firstCallRefreshedDone = new Promise<void>((r) => {
      firstCallRefreshed = r;
    });
    let sawFirst401 = false;
    let sawSecondInitialCall = false;

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      if (url === 'https://oauth.example.com/token') {
        refreshCount += 1;
        return jsonResponse({ access_token: 'tok-v2', refresh_token: 'ref-v2', expires_in: 3600 }, 200);
      }
      const rpc = JSON.parse(String(init?.body ?? '{}')) as { id: string; method: string; params?: { name?: string } };
      if (rpc.method === 'initialize') {
        return jsonResponse({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18' } }, 200);
      }
      const auth = headers.get('authorization');
      if (auth === 'Bearer tok-v1') {
        if (!sawFirst401) {
          sawFirst401 = true;
          return new Response('expired', { status: 401 });
        }
        sawSecondInitialCall = true;
        // Wait until first call has finished rotating token in DB so this 401 arrives post-refresh
        await firstCallRefreshedDone;
        resolveDelayed401();
        return new Response('expired', { status: 401 });
      }
      if (auth === 'Bearer tok-v2') {
        firstCallRefreshed();
        return jsonResponse({ jsonrpc: '2.0', id: rpc.id, result: { ok: true, tool: rpc.params?.name } }, 200);
      }
      return new Response('unexpected auth', { status: 500 });
    };

    const { server, alice } = await bootMultiTenantServer(mockFetch);
    server.connectors.installConnector({
      id: 'shared-oauth',
      name: 'Shared OAuth',
      kind: 'oauth',
      url: 'https://mcp.example.com/mcp',
      ownerUserId: null,
      sharedWithMembers: true,
    });
    server.connectors.addAccount('shared-oauth', {
      label: 'Alice',
      accessToken: 'tok-v1',
      refreshToken: 'ref-v1',
      authProvider: 'mcp-oauth',
      ownerUserId: alice.id,
      extraCredentials: {
        tokenUrl: 'https://oauth.example.com/token',
        clientId: 'cid-1',
        mcpEndpointUrl: 'https://mcp.example.com/mcp',
      },
    });

    const caller = { userId: alice.id, role: 'member' as const };
    const [r1, r2] = await Promise.all([
      server.connectors.executeTool('shared-oauth', 'tool_a', {}, caller),
      server.connectors.executeTool('shared-oauth', 'tool_b', {}, caller),
    ]);
    await delayed401Gate;

    expect(sawSecondInitialCall).toBe(true);
    expect(r1.isError).toBeFalsy();
    expect(r2.isError).toBeFalsy();
    expect(refreshCount).toBe(1);
  });
});
