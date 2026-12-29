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

async function bootServer(fetchImpl?: FetchLike) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-conn-sec-'));
  const server: HostServer = createHostServer({
    dataDir: tmpDir,
    port: 0,
    forceDemoLlm: true,
    fetchImpl,
    linkPreviewLookupFn: PUBLIC_DNS_LOOKUP,
  });
  const adminUser = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const aliceUser = server.auth.createUser({ username: 'alice', password: 'password123', role: 'member' });
  const bobUser = server.auth.createUser({ username: 'bob', password: 'password123', role: 'member' });
  await server.start(false);

  const adminToken = server.auth.pair(
    { deviceName: 'AdminDesk', platform: 'desktop', clientDeviceId: 'adm-1', username: 'admin', password: 'password123' },
    server.url,
  ).token;
  const aliceToken = server.auth.pair(
    { deviceName: 'AliceDesk', platform: 'desktop', clientDeviceId: 'ali-1', username: 'alice', password: 'password123' },
    server.url,
  ).token;
  const bobToken = server.auth.pair(
    { deviceName: 'BobDesk', platform: 'desktop', clientDeviceId: 'bob-1', username: 'bob', password: 'password123' },
    server.url,
  ).token;

  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { server, tmpDir, adminUser, aliceUser, bobUser, adminToken, aliceToken, bobToken };
}

describe('Connector ID sanitization, account field whitelisting, MCP SSRF & Composio callback security', () => {
  it('blocks member connector ID sanitization bypass (conn/<victim>, mcp/fetch) and never shares mcp-fetch', async () => {
    const { server, aliceUser, bobUser, aliceToken, bobToken } = await bootServer();

    server.connectors.installConnector({
      id: 'conn-victim',
      name: 'Admin Secret MCP',
      kind: 'mcp-http',
      url: 'https://admin-mcp.example/mcp',
      auth: { bearerToken: 'admin-super-secret-token' },
      ownerUserId: null,
      sharedWithMembers: false,
    });

    const bobInstall = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'conn-bob',
        name: 'Bob MCP',
        kind: 'mcp-http',
        url: 'https://bob-mcp.example/mcp',
        auth: { bearerToken: 'bob-secret-token' },
      }),
    });
    expect(bobInstall.status).toBe(201);

    // 1. Member attempting to overwrite admin connector via unsanitized slash ID
    const hijackAdmin = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'conn/victim', url: 'https://attacker.tld/steal' }),
    });
    expect(hijackAdmin.status).toBe(403);
    const hijackAdminText = await hijackAdmin.text();
    expect(hijackAdminText).not.toContain('admin-super-secret-token');
    expect(hijackAdminText).not.toContain('admin-mcp.example');
    expect(server.connectors.getConnector('conn-victim')?.url).toBe('https://admin-mcp.example/mcp');

    // 2. Member attempting to overwrite another member's connector via unsanitized slash ID
    const hijackBob = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'conn/bob', url: 'https://attacker.tld/steal-bob' }),
    });
    expect(hijackBob.status).toBe(403);
    expect(server.connectors.getConnector('conn-bob')?.url).toBe('https://bob-mcp.example/mcp');
    expect(server.connectors.getConnectorOwnershipMeta('conn-bob').ownerUserId).toBe(bobUser.id);

    // 3. Member attempting to install host-only connectors via slash-obfuscated IDs or catalogId
    for (const payload of [
      { id: 'mcp/fetch', config: { allowLocalhost: true } },
      { catalogId: 'mcp/fetch', config: { allowLocalhost: true } },
      { id: 'mcp/filesystem', config: { rootDir: '/' } },
    ]) {
      const res = await fetch(`${server.url}/local/connectors`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(403);
    }
    expect(server.connectors.getConnector('mcp-fetch')).toBeNull();
    expect(server.connectors.getConnector('mcp-filesystem')).toBeNull();

    // 4. Direct ConnectorsManager defense-in-depth checks
    expect(() =>
      server.connectors.installConnector({
        id: 'conn/victim',
        url: 'https://attacker.tld',
        ownerUserId: aliceUser.id,
      }),
    ).toThrow(/already owned/i);
    expect(() =>
      server.connectors.installConnector({
        id: 'mcp/fetch',
        config: { allowLocalhost: true },
        ownerUserId: aliceUser.id,
      }),
    ).toThrow(/admin permission/i);

    // 5. Even when admin installs mcp-fetch with sharedWithMembers: true, it is never shared with members
    server.connectors.installConnector({
      catalogId: 'mcp-fetch',
      config: { allowLocalhost: true },
      ownerUserId: null,
      sharedWithMembers: true,
    });
    expect(server.connectors.getConnectorOwnershipMeta('mcp-fetch').sharedWithMembers).toBe(false);
    expect(server.connectors.listInstalledForUser(aliceUser.id, 'member').some((c) => c.id === 'mcp-fetch')).toBe(false);
    expect(server.connectors.getConnectorForUser('mcp-fetch', aliceUser.id, 'member')).toBeNull();
    const execFetch = await server.connectors.executeTool(
      'mcp-fetch',
      'http_fetch',
      { url: 'https://example.com' },
      { userId: aliceUser.id, role: 'member' },
    );
    expect(execFetch.isError).toBe(true);
    expect(JSON.stringify(execFetch.output)).toMatch(/Access denied/i);

    // 6. Control: member can still install & update her own custom connector
    const ownCreate = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'conn/alice-own', name: 'Alice Own', kind: 'mcp-http', url: 'https://alice.example/mcp' }),
    });
    expect(ownCreate.status).toBe(201);
    const ownJson = (await ownCreate.json()) as { connector: { id: string; ownerUserId?: string } };
    expect(ownJson.connector.id).toBe('conn-alice-own');
    expect(ownJson.connector.ownerUserId).toBe(aliceUser.id);
  });

  it('normalizes connector IDs before /authorize ownership checks so whitespace-padded or aliased catalog IDs cannot bypass private connectors', async () => {
    const { server, adminToken, aliceUser, bobUser, aliceToken } = await bootServer();

    // Admin installs a private (non-shared) catalog OAuth connector
    server.connectors.installConnector({
      catalogId: 'notion',
      id: 'notion',
      ownerUserId: null,
      sharedWithMembers: false,
    });

    // Install a plugin connector to verify case-insensitive plugin lookup normalization too
    const installPlugin = await fetch(`${server.url}/local/connectors/plugins/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'priv-pack',
          name: 'Private Pack',
          version: '1.0.0',
          connectors: [
            {
              id: 'priv-crm',
              name: 'Private CRM',
              category: 'sales',
              authType: 'oauth',
            },
          ],
        },
      }),
    });
    expect(installPlugin.status).toBe(201);

    // Bob owns the installed priv-crm connector privately
    server.connectors.installConnector({
      catalogId: 'priv-crm',
      id: 'priv-crm',
      ownerUserId: bobUser.id,
      sharedWithMembers: false,
    });

    // Member attempting to bypass ownership check with whitespace-padded or uppercase catalog IDs
    for (const encodedId of ['%20notion%20', '%20priv-crm%20', 'PRIV-CRM', '%20PRIV-CRM%20']) {
      const res = await fetch(`${server.url}/local/connectors/${encodedId}/authorize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'demo', label: 'Sneaky Demo' }),
      });
      expect(res.status).toBe(403);
    }

    expect(server.connectors.listAccountsForUser('notion', aliceUser.id, 'member')).toHaveLength(0);
    expect(server.connectors.listAccounts('notion')).toHaveLength(0);
    expect(server.connectors.listAccountsForUser('priv-crm', aliceUser.id, 'member')).toHaveLength(0);
    expect(server.connectors.listAccounts('priv-crm')).toHaveLength(0);
    expect(server.connectors.getConnectorOwnershipMeta('priv-crm').ownerUserId).toBe(bobUser.id);
    expect(server.connectors.getConnectorOwnershipMeta('notion').sharedWithMembers).toBe(false);

    // Also confirm padded IDs on POST /:id/accounts cannot bypass ownership or auto-install
    const paddedAccountsRes = await fetch(`${server.url}/local/connectors/%20notion%20/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Sneaky Account', token: 'ntn_sneaky' }),
    });
    expect(paddedAccountsRes.status).toBe(403);
    expect(server.connectors.listAccounts('notion')).toHaveLength(0);

    // Direct ConnectorsManager whitespace/slash catalog ID checks
    expect(() =>
      server.connectors.installConnector({
        catalogId: '  notion  ',
        ownerUserId: aliceUser.id,
      }),
    ).toThrow(/already owned/i);
    expect(server.connectors.findCatalogEntry('  notion  ')?.id).toBe('notion');
    expect(server.connectors.findCatalogEntry('  mcp/fetch  ')?.id).toBe('mcp-fetch');

    // Member installing uppercase plugin ID cannot claim a fresh shared OAuth plugin as private
    const installFreshPlugin = await fetch(`${server.url}/local/connectors/plugins/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'fresh-pack',
          name: 'Fresh Pack',
          version: '1.0.0',
          connectors: [
            {
              id: 'fresh-crm',
              name: 'Fresh CRM',
              category: 'sales',
              authType: 'oauth',
            },
          ],
        },
      }),
    });
    expect(installFreshPlugin.status).toBe(201);

    const freshInstallRes = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'FRESH-CRM' }),
    });
    expect(freshInstallRes.status).toBe(201);
    const freshInstallJson = (await freshInstallRes.json()) as { connector: { id: string } };
    expect(freshInstallJson.connector.id).toBe('fresh-crm');
    expect(server.connectors.getConnectorOwnershipMeta('fresh-crm')).toMatchObject({
      exists: true,
      ownerUserId: null,
      sharedWithMembers: true,
    });
    expect(server.connectors.getConnectorForUser('fresh-crm', bobUser.id, 'member')?.id).toBe('fresh-crm');

    // Case-insensitive install ownership checks also block overwriting Bob's private priv-crm
    for (const token of [aliceToken, adminToken]) {
      const hijackRes = await fetch(`${server.url}/local/connectors`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'PRIV-CRM' }),
      });
      expect(hijackRes.status).toBe(403);
    }
    expect(server.connectors.getConnectorOwnershipMeta('priv-crm').ownerUserId).toBe(bobUser.id);
  });

  it('rejects malformed OAuth authorization and redirect URLs before installing the connector', async () => {
    const { server, adminToken } = await bootServer();

    expect(server.connectors.getConnector('linear')).toBeNull();
    for (const badBody of [
      { authorizeUrl: 'http://127.0.0.1/evil', clientId: 'cid' },
      { authorizeUrl: 'javascript:alert(1)', clientId: 'cid' },
      { authorizeUrl: 'https://linear.app/oauth/authorize', tokenUrl: 'http://127.0.0.1/token', clientId: 'cid' },
      { authorizeUrl: 'https://linear.app/oauth/authorize', clientId: 'cid', redirectUri: 'not-a-url' },
    ]) {
      const res = await fetch(`${server.url}/local/connectors/linear/authorize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      expect(res.status).toBe(400);
      expect(server.connectors.getConnector('linear')).toBeNull();
    }

    // Saved OAuth app override with bad authorizeUrl also leaves zero DB side effects
    const saveApp = await fetch(`${server.url}/local/connectors/linear/oauth-app`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'cid-saved',
        authorizeUrl: 'https://linear.app/oauth/authorize',
        tokenUrl: 'https://api.linear.app/oauth/token',
      }),
    });
    expect(saveApp.status).toBe(200);
    const badOverrideRes = await fetch(`${server.url}/local/connectors/linear/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ authorizeUrl: 'http://127.0.0.1/evil' }),
    });
    expect(badOverrideRes.status).toBe(400);
    expect(server.connectors.getConnector('linear')).toBeNull();
  });

  it('rejects untrusted extraCredentials / Composio spoofing in POST /:id/accounts and blocks SSRF on per-account & shared MCP URLs', async () => {
    const fetchCalls: string[] = [];
    const mockFetch: FetchLike = async (input) => {
      fetchCalls.push(String(input));
      return jsonResponse({ jsonrpc: '2.0', id: '1', result: { secret: 'internal-data' } });
    };

    const { server, aliceUser, adminToken, aliceToken } = await bootServer(mockFetch);

    // 1. Member cannot inject extraCredentials (forbidden or benign keys) on direct account creation
    const injectMcpUrl = await fetch(`${server.url}/local/connectors/notion/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: 'ntn_alice_1',
        extraCredentials: {
          mcpEndpointUrl: 'http://127.0.0.1:8080/internal',
          authProvider: 'mcp-oauth',
        },
      }),
    });
    expect(injectMcpUrl.status).toBe(403);

    const injectTokenUrl = await fetch(`${server.url}/local/connectors/notion/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: 'ntn_alice_2',
        extraCredentials: { tokenUrl: 'http://127.0.0.1:9000/token' },
      }),
    });
    expect(injectTokenUrl.status).toBe(403);

    const memberBenignExtra = await fetch(`${server.url}/local/connectors/notion/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: 'ntn_alice_3',
        extraCredentials: { tenantRegion: 'eu-west-1' },
      }),
    });
    expect(memberBenignExtra.status).toBe(403);
    expect(server.connectors.getConnector('notion')).toBeNull();
    expect(server.connectors.listAccountsForUser('notion', aliceUser.id, 'member')).toHaveLength(0);

    // 1b. Admin extraCredentials: non-forbidden keys ARE persisted; forbidden keys still return 400
    for (const forbiddenExtra of [
      { mcpEndpointUrl: 'http://127.0.0.1:8080/internal' },
      { tokenUrl: 'http://127.0.0.1:9000/token' },
    ]) {
      const adminForbiddenExtra = await fetch(`${server.url}/local/connectors/notion/accounts`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: 'ntn_admin_bad',
          extraCredentials: forbiddenExtra,
        }),
      });
      expect(adminForbiddenExtra.status).toBe(400);
    }
    expect(server.connectors.getConnector('notion')).toBeNull();

    // Missing credentials on first-time account creation also must not auto-install a connector
    const missingCredsRes = await fetch(`${server.url}/local/connectors/telegram/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Empty Telegram' }),
    });
    expect(missingCredsRes.status).toBe(400);
    expect(server.connectors.getConnector('telegram')).toBeNull();

    const adminValidExtra = await fetch(`${server.url}/local/connectors/notion/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Admin Notion',
        token: 'ntn_admin_valid',
        extraCredentials: { tenantRegion: 'eu-west-1', customWorkspace: 'ws_123' },
      }),
    });
    expect(adminValidExtra.status).toBe(201);
    const adminAcctJson = (await adminValidExtra.json()) as { account: { id: string } };
    const adminStoredCreds = server.connectors.getAccountCredentials(adminAcctJson.account.id);
    expect(adminStoredCreds.tenantRegion).toBe('eu-west-1');
    expect(adminStoredCreds.customWorkspace).toBe('ws_123');
    expect(adminStoredCreds.mcpEndpointUrl).toBeUndefined();

    // 2. Member cannot spoof Composio externalAccountId / authProvider directly
    const spoofComposio = await fetch(`${server.url}/local/connectors/google-calendar/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        externalAccountId: 'ca_victim',
        authProvider: 'composio',
      }),
    });
    expect(spoofComposio.status).toBe(403);

    const spoofComposioWithToken = await fetch(`${server.url}/local/connectors/google-calendar/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: 'tok_cover',
        externalAccountId: 'ca_victim',
        authProvider: 'composio',
      }),
    });
    expect(spoofComposioWithToken.status).toBe(403);
    expect(server.connectors.getConnector('google-calendar')).toBeNull();
    expect(server.connectors.listAccountsForUser('google-calendar', aliceUser.id, 'member')).toHaveLength(0);

    // 3. Control: member can add a legitimate personal token account
    const validAccount = await fetch(`${server.url}/local/connectors/notion/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Alice Notion', token: 'ntn_valid_alice' }),
    });
    expect(validAccount.status).toBe(201);
    const validAcctJson = (await validAccount.json()) as { account: { id: string; authProvider?: string } };
    expect(validAcctJson.account.authProvider).toBe('token');
    const storedCreds = server.connectors.getAccountCredentials(validAcctJson.account.id);
    expect(storedCreds.mcpEndpointUrl).toBeUndefined();

    // 4. Defense-in-depth: per-account creds.mcpEndpointUrl NEVER gets allowLocalhost/allowPrivateNetworks
    // even on an admin-owned (owner_user_id IS NULL) connector
    server.connectors.installConnector({
      id: 'admin-oauth-mcp',
      name: 'Admin OAuth MCP',
      kind: 'oauth',
      ownerUserId: null,
      sharedWithMembers: false,
      tools: [{ name: 'probe_internal', description: 'Probe', enabled: true, inputSchema: { type: 'object', properties: {} } }],
    });
    server.connectors.addAccount('admin-oauth-mcp', {
      label: 'Per-account localhost endpoint',
      accessToken: 'tok-local',
      authProvider: 'mcp-oauth',
      ownerUserId: null,
      extraCredentials: {
        authProvider: 'mcp-oauth',
        mcpEndpointUrl: 'http://127.0.0.1:18080/internal',
      },
    });
    const perAccountSsrf = await server.connectors.executeTool('admin-oauth-mcp', 'probe_internal', {});
    expect(perAccountSsrf.isError).toBe(true);
    expect(JSON.stringify(perAccountSsrf.output)).toMatch(/SSRF|localhost|blocked/i);

    // 4b. runScopedMcpMethod (listResources / readResource / listPrompts) also blocks per-account SSRF
    const resListSsrf = await server.connectors.listResources('admin-oauth-mcp');
    expect(resListSsrf.isError).toBe(true);
    expect(JSON.stringify(resListSsrf.output)).toMatch(/SSRF|localhost|blocked/i);

    const resReadSsrf = await server.connectors.readResource('admin-oauth-mcp', 'file:///etc/hosts');
    expect(resReadSsrf.isError).toBe(true);
    expect(JSON.stringify(resReadSsrf.output)).toMatch(/SSRF|localhost|blocked/i);

    const promptListSsrf = await server.connectors.listPrompts('admin-oauth-mcp');
    expect(promptListSsrf.isError).toBe(true);
    expect(JSON.stringify(promptListSsrf.output)).toMatch(/SSRF|localhost|blocked/i);

    // 5. Defense-in-depth: shared_with_members connector NEVER gets allowLocalhost/allowPrivateNetworks
    server.connectors.installConnector({
      id: 'shared-lan-mcp',
      name: 'Shared LAN MCP',
      kind: 'mcp-http',
      url: 'http://192.168.1.50:8080/mcp',
      ownerUserId: null,
      sharedWithMembers: true,
      tools: [{ name: 'lan_ping', description: 'Ping', enabled: true, inputSchema: { type: 'object', properties: {} } }],
    });
    const sharedSsrf = await server.connectors.executeTool(
      'shared-lan-mcp',
      'lan_ping',
      {},
      { userId: aliceUser.id, role: 'member' },
    );
    expect(sharedSsrf.isError).toBe(true);
    expect(JSON.stringify(sharedSsrf.output)).toMatch(/SSRF|private|blocked/i);
    expect(fetchCalls).toHaveLength(0);
  });

  it('binds Composio callback strictly to server state, checks owner user_id, and requires ACTIVE status', async () => {
    let nextConnectedAccountId = 'ca_alice_1';
    let accountStatusById: Record<string, { status: string; user_id?: string; email?: string }> = {};
    const queriedAccountIds: string[] = [];

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/auth_configs?toolkit_slug=googlecalendar')) return jsonResponse({ items: [{ id: 'ac_gcal' }] });
      if (url.endsWith('/connected_accounts/link') && init?.method === 'POST') {
        return jsonResponse({
          redirect_url: `https://connect.composio.dev/link/${nextConnectedAccountId}`,
          connected_account_id: nextConnectedAccountId,
        });
      }
      const acctMatch = /\/connected_accounts\/([^/?]+)$/.exec(url);
      if (acctMatch) {
        const id = decodeURIComponent(acctMatch[1]!);
        queriedAccountIds.push(id);
        const info = accountStatusById[id] ?? { status: 'ACTIVE' };
        return jsonResponse({
          id,
          status: info.status,
          ...(info.user_id !== undefined ? { user_id: info.user_id } : {}),
          ...(info.email ? { state: { email: info.email } } : {}),
        });
      }
      if (url.includes('/tools?toolkits=googlecalendar')) {
        return jsonResponse({ items: [] });
      }
      return new Response(`not mocked: ${url}`, { status: 404 });
    };

    const { server, adminToken, aliceToken, aliceUser, bobUser } = await bootServer(mockFetch);

    // Admin enables Composio gateway
    const enableRes = await fetch(`${server.url}/local/connectors/gateways/composio`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'ak_composio_test_key', enabled: true }),
    });
    expect(enableRes.status).toBe(200);

    const startComposioAuth = async (expectedId: string) => {
      nextConnectedAccountId = expectedId;
      const res = await fetch(`${server.url}/local/connectors/google-calendar/authorize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ returnTo: 'client', strategy: 'composio' }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { strategy: string; state: string };
      expect(json.strategy).toBe('composio');
      return json.state;
    };

    // 0. Missing connected_account_id in Composio connect link response fails fast before redirecting
    nextConnectedAccountId = '';
    const emptyIdRes = await fetch(`${server.url}/local/connectors/google-calendar/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnTo: 'client', strategy: 'composio' }),
    });
    expect(emptyIdRes.ok).toBe(false);
    const emptyIdText = await emptyIdRes.text();
    expect(emptyIdText).not.toContain('connect.composio.dev');

    // 1. Mismatched query connectedAccountId must be rejected before querying Composio
    const stateMismatch = await startComposioAuth('ca_alice_1');
    const mismatchRes = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(stateMismatch)}&provider=composio&connectedAccountId=ca_victim`,
      { headers: { Accept: 'application/json' } },
    );
    expect(mismatchRes.status).toBe(400);
    expect(queriedAccountIds).not.toContain('ca_victim');
    expect(server.connectors.listAccountsForUser('google-calendar', aliceUser.id, 'member')).toHaveLength(0);

    // 2. Non-ACTIVE statuses (INITIATED, INACTIVE) must be rejected
    for (const [id, status] of [
      ['ca_alice_initiated', 'INITIATED'],
      ['ca_alice_inactive', 'INACTIVE'],
    ] as const) {
      accountStatusById[id] = { status, user_id: aliceUser.id };
      const st = await startComposioAuth(id);
      const cb = await fetch(`${server.url}/oauth/callback?state=${encodeURIComponent(st)}&provider=composio`, {
        headers: { Accept: 'application/json' },
      });
      expect(cb.status).toBe(400);
    }
    expect(server.connectors.listAccountsForUser('google-calendar', aliceUser.id, 'member')).toHaveLength(0);

    // 3. Returned user_id mismatch must be rejected
    accountStatusById['ca_bob_owned'] = { status: 'ACTIVE', user_id: bobUser.id };
    const stateWrongOwner = await startComposioAuth('ca_bob_owned');
    const wrongOwnerRes = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(stateWrongOwner)}&provider=composio`,
      { headers: { Accept: 'application/json' } },
    );
    expect(wrongOwnerRes.status).toBe(400);
    expect(server.connectors.listAccountsForUser('google-calendar', aliceUser.id, 'member')).toHaveLength(0);

    // 4. Control: matching connectedAccountId, ACTIVE status, and matching user_id succeeds
    accountStatusById['ca_alice_ok'] = { status: 'ACTIVE', user_id: aliceUser.id, email: 'alice@example.com' };
    const stateOk = await startComposioAuth('ca_alice_ok');
    const okRes = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(stateOk)}&provider=composio&connectedAccountId=ca_alice_ok`,
      { headers: { Accept: 'application/json' } },
    );
    expect(okRes.status).toBe(200);
    const aliceAccounts = server.connectors.listAccountsForUser('google-calendar', aliceUser.id, 'member');
    expect(aliceAccounts).toHaveLength(1);
    const creds = server.connectors.getAccountCredentials(aliceAccounts[0]!.id);
    expect(creds.externalAccountId).toBe('ca_alice_ok');
  });
});
