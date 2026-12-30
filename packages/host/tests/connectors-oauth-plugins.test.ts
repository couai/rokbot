import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { validatePluginManifest } from '../src/plugins/types.js';
import { executeDeclarativeHttpAction } from '../src/connectors/native-executors.js';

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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-conn-v2-'));
  const server: HostServer = createHostServer({
    dataDir: tmpDir,
    port: 0,
    forceDemoLlm: true,
    fetchImpl,
    linkPreviewLookupFn: PUBLIC_DNS_LOOKUP,
  });
  server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const member = server.auth.createUser({ username: 'member', password: 'password123', role: 'member' });
  await server.start(false);
  const adminToken = server.auth.pair(
    { deviceName: 'AdminDesk', platform: 'desktop', clientDeviceId: 'adm-1', password: 'password123' },
    server.url,
  ).token;
  const memberToken = server.auth.pair(
    { deviceName: 'MemberDesk', platform: 'desktop', clientDeviceId: 'mem-1', username: 'member', password: 'password123' },
    server.url,
  ).token;
  const adminUser = server.db.getUserByUsername('admin')!;

  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { server, tmpDir, adminToken, memberToken, adminUser, memberUser: member };
}

describe('Connectors OAuth 2.1 DCR, Composio Gateway, Native Executors, Plugin Hot Reload & Chat Auth Card', () => {
  it('keeps custom MCP auth and headers private across edits and hides tools after a 401 until a successful retest', async () => {
    const calls: Array<{ method: string; token: string | null; key: string | null }> = [];
    let rejectMethod = 'tools/call';
    const { server, adminToken } = await bootServer(async (_url, init) => {
      expect(init.redirect).toBe('error');
      const { method } = JSON.parse(String(init.body));
      const headers = new Headers(init.headers);
      calls.push({ method, token: headers.get('authorization'), key: headers.get('x-api-key') });
      if (method === rejectMethod) return new Response('do-not-echo', { status: 401 });
      return jsonResponse({ jsonrpc: '2.0', result: { tools: [{ name: 'private_echo' }] } });
    });
    const save = async (method: 'POST' | 'PATCH', fields: Record<string, unknown>) => {
      const res = await fetch(`${server.url}/local/connectors${method === 'PATCH' ? '/private-mcp' : ''}`, {
        method, headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      });
      expect(res.ok).toBe(true);
      expect(await res.text()).not.toMatch(/secret-|do-not-echo/);
    };
    const manager = server.connectors;
    await save('POST', {
      id: 'private-mcp', name: 'Private MCP', url: 'https://mcp.example.org', kind: 'mcp-http',
      auth: { bearerToken: 'secret-token' }, config: { headers: { 'X-API-Key': 'secret-key' } },
    });
    await save('PATCH', { name: 'Renamed', config: { note: 'retained' } });
    expect(JSON.stringify(manager.exportPackage('private-mcp'))).not.toContain('secret-');
    expect(JSON.stringify(server.db.db.prepare('SELECT config_json, auth_json FROM connectors WHERE id = ?').get('private-mcp'))).not.toContain('secret-');
    expect((await manager.testConnector('private-mcp')).ok).toBe(true);
    expect(manager.findToolOwner('private_echo')).not.toBeNull();
    const failed = await manager.executeTool('private-mcp', 'private_echo', {});
    expect(failed).toMatchObject({ isError: true, output: { code: 'AUTH_REQUIRED' } });
    expect(JSON.stringify(failed)).not.toContain('do-not-echo');
    expect(manager.getConnector('private-mcp')?.status).toBe('auth-required');
    expect(manager.findToolOwner('private_echo')).toBeNull();
    await manager.executeTool('private-mcp', 'private_echo', {});
    expect((await manager.listResources('private-mcp')).isError).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['initialize', 'tools/list', 'tools/call']);
    expect(calls.every((c) => c.token === 'Bearer secret-token' && c.key === 'secret-key')).toBe(true);

    rejectMethod = 'initialize';
    expect(await manager.testConnector('private-mcp')).toMatchObject({ ok: false, status: 'auth-required' });
    expect(calls).toHaveLength(4); // A rejected initialize must not fall through to tools/list.
    await save('PATCH', { headers: { 'X-API-Key': 'secret-new-key' } });
    expect(manager.findToolOwner('private_echo')).toBeNull();
    rejectMethod = '';
    expect((await manager.testConnector('private-mcp')).ok).toBe(true);
    expect(manager.findToolOwner('private_echo')).not.toBeNull();
    expect(calls.at(-1)).toMatchObject({ token: 'Bearer secret-token', key: 'secret-new-key' });

    rejectMethod = 'initialize';
    await save('PATCH', { auth: { bearerToken: 'secret-replacement' } });
    const before = calls.length;
    expect(await manager.executeTool('private-mcp', 'private_echo', {})).toMatchObject({ isError: true, output: { code: 'AUTH_REQUIRED' } });
    expect(calls.slice(before)).toEqual([{ method: 'initialize', token: 'Bearer secret-replacement', key: 'secret-new-key' }]);
    expect(manager.findToolOwner('private_echo')).toBeNull();
    rejectMethod = '';
    await save('PATCH', { url: '   ' });
    expect(await manager.testConnector('private-mcp')).toMatchObject({ ok: false, status: 'auth-required' });
    expect(manager.findToolOwner('private_echo')).toBeNull();
    await save('PATCH', { url: 'https://mcp.example.org', auth: { apiKey: 'secret-api-key' } });
    expect((await manager.testConnector('private-mcp')).ok).toBe(true);
    expect(calls.at(-1)).toMatchObject({ token: 'Bearer secret-api-key', key: 'secret-new-key' });
    await save('PATCH', { headers: { authorization: 'Basic secret-authorization' } });
    await manager.executeTool('private-mcp', 'private_echo', {});
    expect(calls.at(-1)?.token).toBe('Basic secret-authorization');
  });

  it('returns setup_required without silently installing connector when OAuth is not configured', async () => {
    const mockFetch: FetchLike = async () => new Response('not found', { status: 404 });
    const { server, adminToken } = await bootServer(mockFetch);

    const res = await fetch(`${server.url}/local/connectors/google-calendar/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnTo: 'client' }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      status: string;
      needsSetup: boolean;
      redirectUri: string;
      composioToolkit: string;
      defaults: { authorizeUrl: string; tokenUrl: string };
    };
    expect(json.ok).toBe(true);
    expect(json.status).toBe('setup_required');
    expect(json.needsSetup).toBe(true);
    expect(json.redirectUri).toBe(`${server.url}/oauth/callback`);
    expect(json.composioToolkit).toBe('googlecalendar');
    expect(json.defaults.authorizeUrl).toContain('accounts.google.com');
    expect(server.connectors.getConnector('google-calendar')).toBeNull();
  });

  it('saves encrypted Pre-registered OAuth App config, redacts secret, enforces admin write, and lets member start OAuth', async () => {
    const { server, adminToken, memberToken } = await bootServer();

    // Member cannot configure OAuth app
    const memWrite = await fetch(`${server.url}/local/connectors/google-calendar/oauth-app`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'bad', clientSecret: 'bad' }),
    });
    expect(memWrite.status).toBe(403);

    // Admin configures OAuth app
    const saveRes = await fetch(`${server.url}/local/connectors/google-calendar/oauth-app`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'gcal-client-123',
        clientSecret: 'super-secret-xyz',
      }),
    });
    expect(saveRes.status).toBe(200);
    const savedText = await saveRes.text();
    expect(savedText).not.toContain('super-secret-xyz');
    const savedJson = JSON.parse(savedText) as { oauthApp: { configured: boolean; hasClientSecret: boolean; clientId: string } };
    expect(savedJson.oauthApp.configured).toBe(true);
    expect(savedJson.oauthApp.hasClientSecret).toBe(true);
    expect(savedJson.oauthApp.clientId).toBe('gcal-client-123');

    // Member can GET redacted metadata and start OAuth using saved app
    const getRes = await fetch(`${server.url}/local/connectors/google-calendar/oauth-app`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).not.toContain('super-secret-xyz');

    const startRes = await fetch(`${server.url}/local/connectors/google-calendar/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnTo: 'client' }),
    });
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as { strategy: string; authorizeUrl: string; state: string };
    expect(startJson.strategy).toBe('oauth-app');
    expect(startJson.authorizeUrl).toContain('client_id=gcal-client-123');
    expect(startJson.authorizeUrl).toContain('access_type=offline');
    expect(startJson.state).toBeTruthy();

    // Admin deletes OAuth app
    const delRes = await fetch(`${server.url}/local/connectors/google-calendar/oauth-app`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.status).toBe(200);
    expect(server.oauth.getOAuthAppConfig('google-calendar')).toBeNull();
  });

  it('completes full MCP OAuth 2.1 Discovery (RFC 9728 + RFC 8414 + DCR) + PKCE + Streamable HTTP session + 401 refresh + status polling isolation', async () => {
    let mcpCallCount = 0;
    let capturedAuthHeaders: string[] = [];
    let capturedSessionHeaders: string[] = [];
    let capturedBasicAuth = '';

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);

      if (url === 'https://mcp.notion.com/mcp' && !headers.get('authorization')) {
        return new Response('Unauthorized', {
          status: 401,
          headers: {
            'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.notion.com/.well-known/oauth-protected-resource/mcp"',
          },
        });
      }
      if (url === 'https://mcp.notion.com/.well-known/oauth-protected-resource/mcp') {
        return jsonResponse({
          resource: 'https://mcp.notion.com/mcp',
          authorization_servers: ['https://auth.notion.example'],
          scopes_supported: ['notion:read'],
        });
      }
      if (url === 'https://auth.notion.example/.well-known/oauth-authorization-server') {
        return jsonResponse({
          issuer: 'https://auth.notion.example',
          authorization_endpoint: 'https://auth.notion.example/authorize',
          token_endpoint: 'https://auth.notion.example/token',
          registration_endpoint: 'https://auth.notion.example/register',
          token_endpoint_auth_methods_supported: ['client_secret_basic'],
        });
      }
      if (url === 'https://auth.notion.example/register') {
        return jsonResponse({
          client_id: 'dcr-notion-id',
          client_secret: 'dcr-notion-secret',
          token_endpoint_auth_method: 'client_secret_basic',
        });
      }
      if (url === 'https://auth.notion.example/token') {
        capturedBasicAuth = headers.get('authorization') ?? '';
        const bodyText = String(init?.body ?? '');
        if (bodyText.includes('grant_type=refresh_token')) {
          return jsonResponse({
            access_token: 'mcp-tok-refreshed',
            refresh_token: 'mcp-ref-2',
            expires_in: 3600,
          });
        }
        return jsonResponse({
          access_token: 'mcp-tok-initial',
          refresh_token: 'mcp-ref-1',
          expires_in: 3600,
        });
      }
      if (url === 'https://mcp.notion.com/mcp') {
        const authHdr = headers.get('authorization') ?? '';
        capturedAuthHeaders.push(authHdr);
        const sessHdr = headers.get('mcp-session-id') ?? '';
        if (sessHdr) capturedSessionHeaders.push(sessHdr);
        const rpc = JSON.parse(String(init?.body ?? '{}')) as { id: string; method: string };
        if (rpc.method === 'initialize') {
          return jsonResponse(
            { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2024-11-05' } },
            200,
            { 'Mcp-Session-Id': 'sess-notion-42' },
          );
        }
        if (rpc.method === 'tools/list') {
          return jsonResponse({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                {
                  name: 'notion_mcp_query',
                  description: 'Live MCP query tool',
                  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
                },
              ],
            },
          });
        }
        if (rpc.method === 'tools/call') {
          mcpCallCount += 1;
          if (mcpCallCount === 1 && authHdr === 'Bearer mcp-tok-initial') {
            return new Response('Token expired', { status: 401 });
          }
          return jsonResponse({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { found: ['Roadmap Page'] },
          });
        }
      }
      return new Response(`unexpected ${url}`, { status: 404 });
    };

    const { server, adminToken, memberToken, adminUser } = await bootServer(mockFetch);

    // Start auto OAuth -> should discover RFC 9728 + RFC 8414 + DCR
    const beginRes = await fetch(`${server.url}/local/connectors/notion/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnTo: 'client' }),
    });
    expect(beginRes.status).toBe(200);
    const beginJson = (await beginRes.json()) as {
      ok: boolean;
      strategy: string;
      state: string;
      authorizeUrl: string;
    };
    expect(beginJson.strategy).toBe('mcp-dcr');
    expect(beginJson.authorizeUrl).toContain('auth.notion.example/authorize');
    expect(beginJson.authorizeUrl).toContain('client_id=dcr-notion-id');
    expect(beginJson.authorizeUrl).toContain('resource=https%3A%2F%2Fmcp.notion.com%2Fmcp');

    // Polling status: pending for owner, 404 for another user
    const pollPending = await fetch(`${server.url}/local/connectors/oauth/status?state=${encodeURIComponent(beginJson.state)}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(pollPending.status).toBe(200);
    expect(((await pollPending.json()) as { status: string }).status).toBe('pending');

    const pollOther = await fetch(`${server.url}/local/connectors/oauth/status?state=${encodeURIComponent(beginJson.state)}`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(pollOther.status).toBe(404);

    // Callback completes exchange with client_secret_basic & runs auto tools/list
    const cbRes = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(beginJson.state)}&code=auth-code-1`,
      { headers: { Accept: 'text/html' } },
    );
    expect(cbRes.status).toBe(200);
    const cbHtml = await cbRes.text();
    expect(cbHtml).toContain("postMessage(");
    expect(cbHtml).toContain("'*'");
    expect(cbHtml).not.toContain('auth-code-1');
    expect(capturedBasicAuth).toBe(`Basic ${Buffer.from('dcr-notion-id:dcr-notion-secret').toString('base64')}`);

    // Status now reports completed with accountId
    const pollDone = await fetch(`${server.url}/local/connectors/oauth/status?state=${encodeURIComponent(beginJson.state)}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(pollDone.status).toBe(200);
    const doneJson = (await pollDone.json()) as { status: string; accountId: string };
    expect(doneJson.status).toBe('completed');
    expect(doneJson.accountId).toBeTruthy();

    // Auto-populated tool executes with Mcp-Session-Id & auto-refreshes on 401
    const conn = server.connectors.getConnector('notion')!;
    expect(conn.tools.some((t) => t.name === 'notion_mcp_query')).toBe(true);
    const execRes = await server.connectors.executeTool('notion', 'notion_mcp_query', { q: 'roadmap' }, {
      userId: adminUser.id,
      role: 'admin',
    });
    expect(execRes.isError).toBeFalsy();
    expect(execRes.output).toEqual({ found: ['Roadmap Page'] });
    expect(capturedSessionHeaders).toContain('sess-notion-42');
    expect(capturedAuthHeaders).toContain('Bearer mcp-tok-refreshed');
  });

  it('stores real token without creating fake demo account and executes Feishu, Telegram, GitHub, Slack & Notion natively', async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization') });

      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return jsonResponse({ code: 0, tenant_access_token: 't-feishu-live', expire: 7200 });
      }
      if (url.includes('/open-apis/im/v1/chats')) {
        return jsonResponse({ code: 0, data: { items: [{ chat_id: 'oc_123', name: 'Core Team' }] } });
      }
      if (url.includes('/open-apis/im/v1/messages')) {
        return jsonResponse({ code: 0, data: { message_id: 'om_999' } });
      }
      if (url.includes('/open-apis/docx/v1/documents/doc_1/raw_content')) {
        return jsonResponse({ code: 0, data: { content: 'Spec body' } });
      }
      if (url.includes('api.telegram.org/bot')) {
        if (url.endsWith('/getMe')) return jsonResponse({ ok: true, result: { username: 'rok_test_bot' } });
        if (url.endsWith('/sendMessage')) return jsonResponse({ ok: true, result: { message_id: 7 } });
      }
      if (url.includes('api.github.com/repos/org/repo/issues')) {
        return jsonResponse([{ number: 12, title: 'Fix OAuth' }]);
      }
      if (url.includes('slack.com/api/conversations.list')) {
        return jsonResponse({ ok: true, channels: [{ id: 'C1', name: 'general' }] });
      }
      if (url === 'https://api.notion.com/v1/search') {
        return jsonResponse({ results: [{ id: 'pg_1' }] });
      }
      return new Response(`not mocked: ${url}`, { status: 404 });
    };

    const { server, adminToken, adminUser } = await bootServer(mockFetch);

    // Reject empty credentials without demo:true
    const emptyRes = await fetch(`${server.url}/local/connectors/telegram/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Empty' }),
    });
    expect(emptyRes.status).toBe(400);

    // Telegram direct token (auto-installs catalog entry, preserves real token, verify:true runs getMe)
    const tgRes = await fetch(`${server.url}/local/connectors/telegram/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'My Bot', token: '123456:REAL_TG_TOKEN', verify: true }),
    });
    expect(tgRes.status).toBe(201);
    const tgJson = (await tgRes.json()) as { account: { id: string; authProvider: string }; health: { ok: boolean; message: string } };
    expect(tgJson.account.authProvider).toBe('token');
    expect(tgJson.health.ok).toBe(true);
    expect(tgJson.health.message).toContain('rok_test_bot');
    const tgCreds = server.connectors.getAccountCredentials(tgJson.account.id);
    expect(tgCreds.demo).toBe(false);
    expect(tgCreds.accessToken).toBe('123456:REAL_TG_TOKEN');

    const tgSend = await server.connectors.executeTool('telegram', 'telegram_send_message', { chat_id: '100', text: 'hi' });
    expect(tgSend.isError).toBeFalsy();

    // Feishu appId + appSecret -> tenant_access_token -> chats/messages/docs
    const fsRes = await fetch(`${server.url}/local/connectors/feishu/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ region: 'feishu', appId: 'cli_abc', appSecret: 'sec_xyz', verify: true }),
    });
    expect(fsRes.status).toBe(201);
    expect(((await fsRes.json()) as { health: { ok: boolean } }).health.ok).toBe(true);

    const chats = await server.connectors.executeTool('feishu', 'feishu_list_chats', {}, { userId: adminUser.id, role: 'admin' });
    expect(JSON.stringify(chats.output)).toContain('Core Team');
    const sent = await server.connectors.executeTool('feishu', 'feishu_send_message', { receive_id: 'oc_123', text: 'hello' });
    expect(JSON.stringify(sent.output)).toContain('om_999');
    const doc = await server.connectors.executeTool('feishu', 'feishu_read_doc', { document_id: 'doc_1' });
    expect(JSON.stringify(doc.output)).toContain('Spec body');

    // GitHub PAT, Slack Bot Token, Notion Integration Token
    await fetch(`${server.url}/local/connectors/github/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'ghp_real' }),
    });
    const ghIssues = await server.connectors.executeTool('github', 'github_list_issues', { repo: 'org/repo' });
    expect(JSON.stringify(ghIssues.output)).toContain('Fix OAuth');

    await fetch(`${server.url}/local/connectors/slack/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'xoxb-real' }),
    });
    const slCh = await server.connectors.executeTool('slack', 'slack_list_channels', {});
    expect(JSON.stringify(slCh.output)).toContain('general');

    await fetch(`${server.url}/local/connectors/notion/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'ntn_real' }),
    });
    const ntSearch = await server.connectors.executeTool('notion', 'notion_search', { query: 'PRD' });
    expect(JSON.stringify(ntSearch.output)).toContain('pg_1');
  });

  it('supports Composio Managed Gateway end-to-end with per-user user_id isolation', async () => {
    let executedPayload: Record<string, unknown> | null = null;
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/auth_configs?limit=1')) return jsonResponse({ items: [{ id: 'ac_1' }] });
      if (url.includes('/auth_configs?toolkit_slug=googlecalendar')) return jsonResponse({ items: [] });
      if (url.endsWith('/auth_configs') && init?.method === 'POST') {
        return jsonResponse({ id: 'ac_gcal_managed' });
      }
      if (url.endsWith('/connected_accounts/link') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { callback_url: string };
        expect(body.callback_url).toContain('state=');
        return jsonResponse({
          redirect_url: 'https://connect.composio.dev/link/ln_123',
          connected_account_id: 'ca_mem_1',
        });
      }
      if (url.endsWith('/connected_accounts/ca_mem_1')) {
        return jsonResponse({ id: 'ca_mem_1', status: 'ACTIVE', state: { email: 'alice@example.com' } });
      }
      if (url.includes('/tools?toolkits=googlecalendar')) {
        return jsonResponse({
          items: [
            {
              slug: 'GOOGLECALENDAR_LIST_EVENTS',
              name: 'List Events',
              description: 'List events from Google Calendar',
              input_parameters: { type: 'object', properties: { maxResults: { type: 'number' } } },
            },
          ],
        });
      }
      if (url.endsWith('/tools/execute/GOOGLECALENDAR_LIST_EVENTS')) {
        executedPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return jsonResponse({ successful: true, data: { events: [{ summary: 'Standup' }] } });
      }
      return new Response(`not mocked: ${url}`, { status: 404 });
    };

    const { server, adminToken, memberToken, memberUser } = await bootServer(mockFetch);

    // Member cannot set Composio API key
    const memSet = await fetch(`${server.url}/local/connectors/gateways/composio`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'ak_forbidden' }),
    });
    expect(memSet.status).toBe(403);

    // Admin sets Composio API key & checks redaction
    const saveRes = await fetch(`${server.url}/local/connectors/gateways/composio`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'ak_composio_secret_9876', enabled: true }),
    });
    expect(saveRes.status).toBe(200);
    expect(await saveRes.text()).not.toContain('ak_composio_secret_9876');

    const testRes = await fetch(`${server.url}/local/connectors/gateways/composio/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(((await testRes.json()) as { ok: boolean }).ok).toBe(true);

    // Member connects Google Calendar via Composio one-click link
    const authRes = await fetch(`${server.url}/local/connectors/google-calendar/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnTo: 'client' }),
    });
    const authJson = (await authRes.json()) as { strategy: string; state: string; authorizeUrl: string };
    expect(authJson.strategy).toBe('composio');
    expect(authJson.authorizeUrl).toBe('https://connect.composio.dev/link/ln_123');

    // Callback WITHOUT `code` completes Composio flow and syncs toolkit tools
    const cbRes = await fetch(`${server.url}/oauth/callback?state=${encodeURIComponent(authJson.state)}&provider=composio`, {
      headers: { Accept: 'application/json' },
    });
    expect(cbRes.status).toBe(200);

    const execRes = await server.connectors.executeTool(
      'google-calendar',
      'GOOGLECALENDAR_LIST_EVENTS',
      { maxResults: 5 },
      { userId: memberUser.id, role: 'member' },
    );
    expect(execRes.isError).toBeFalsy();
    expect(JSON.stringify(execRes.output)).toContain('Standup');
    expect(executedPayload?.user_id).toBe(memberUser.id);
    expect(executedPayload?.connected_account_id).toBe('ca_mem_1');
  });

  it('supports pluginized connectors with declarative httpActions and zero-restart hot reload', async () => {
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.crmx.example/v1/contacts?q=alice') {
        return jsonResponse({ contacts: [{ id: 'c1', name: 'Alice' }] });
      }
      return new Response('not found', { status: 404 });
    };
    const { server, tmpDir, adminToken, adminUser } = await bootServer(mockFetch);

    // 1. Install disk connector pack via API
    const installRes = await fetch(`${server.url}/local/connectors/plugins/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'crmx-pack',
          name: 'CRM X Pack',
          version: '1.0.0',
          connectors: [
            {
              id: 'crmx',
              name: 'CRM X',
              description: 'Custom CRM X plugin connector',
              category: 'sales',
              authType: 'bearer',
              defaultTools: [
                {
                  name: 'crmx_search',
                  description: 'Search contacts',
                  readOnlyHint: true,
                  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
                },
              ],
              httpActions: {
                crmx_search: {
                  method: 'GET',
                  urlTemplate: 'https://api.crmx.example/v1/contacts',
                  queryParams: { q: '{{q}}' },
                  authPlacement: 'bearer',
                },
              },
            },
          ],
        },
      }),
    });
    expect(installRes.status).toBe(201);
    expect(server.connectors.findCatalogEntry('crmx')?.sourcePluginId).toBe('crmx-pack');

    // Connect account & execute declarative HTTP action
    await fetch(`${server.url}/local/connectors/crmx/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'crmx-live-tok' }),
    });
    const out = await server.connectors.executeTool('crmx', 'crmx_search', { q: 'alice' }, {
      userId: adminUser.id,
      role: 'admin',
    });
    expect(out.isError).toBeFalsy();
    expect(out.output).toEqual({ contacts: [{ id: 'c1', name: 'Alice' }] });

    // 2. Edit disk pack JSON and hot-reload -> version updates immediately
    const packPath = path.join(tmpDir, 'connector-plugins', 'crmx-pack.json');
    const diskDoc = JSON.parse(fs.readFileSync(packPath, 'utf8')) as { version: string };
    diskDoc.version = '1.2.0';
    fs.writeFileSync(packPath, JSON.stringify(diskDoc, null, 2), 'utf8');

    const reloadRes = await fetch(`${server.url}/local/connectors/plugins/reload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(reloadRes.status).toBe(200);
    expect(server.connectors.findCatalogEntry('crmx')?.pluginVersion).toBe('1.2.0');

    // 3. Also test plugin-engine contributed connector hot reload
    const engine = getPluginEngine(server.db, { bus: server.bus });
    engine.createCustomPlugin({
      manifest: {
        id: 'acme-plugin',
        name: { zh: 'Acme 插件', en: 'Acme Plugin' },
        description: { zh: '测试插件连接器', en: 'Test plugin connector' },
        version: '1.0.0',
        author: 'Test',
        category: 'productivity',
        icon: 'puzzle',
        permissions: ['connectors'],
        connectors: [
          {
            id: 'acme-conn',
            name: 'Acme Connector',
            category: 'office',
            authType: 'bearer',
            defaultTools: [{ name: 'acme_ping', description: 'Ping Acme' }],
          },
        ],
      },
    });
    expect(server.connectors.findCatalogEntry('acme-conn')?.sourcePluginId).toBe('acme-plugin');

    engine.togglePlugin('acme-plugin', false);
    expect(server.connectors.findCatalogEntry('acme-conn')).toBeUndefined();

    // 4. Delete disk pack -> hot-removed from catalog
    const delRes = await fetch(`${server.url}/local/connectors/plugins/crmx-pack`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.status).toBe(200);
    expect(server.connectors.findCatalogEntry('crmx')).toBeUndefined();
  });

  it('emits connector-auth renderedCard from kernel tool request_connector_auth', async () => {
    const { server, adminUser } = await bootServer();
    const res = await server.kernel.tools.execute(
      'main',
      adminUser.id,
      'request_connector_auth',
      { connectorId: 'google-calendar', reason: 'Need calendar access to check meetings' },
    );
    expect(res.isError).toBeFalsy();
    expect(res.renderedCard?.cardType).toBe('connector-auth');
    expect(res.renderedCard?.data.connectorId).toBe('google-calendar');
    expect(res.renderedCard?.data.status).toBe('auth-required');
  });

  it('supports leading {{config.baseUrl}} and {{args.*}} in declarative httpActions urlTemplate with SSRF safety (#629)', async () => {
    const requestedUrls: string[] = [];
    const mockFetch: FetchLike = async (input) => {
      requestedUrls.push(typeof input === 'string' ? input : input.toString());
      return jsonResponse([{ number: 1, title: 'Demo issue' }]);
    };

    // 1. validatePluginManifest accepts leading {{config.baseUrl}} and rejects leading {{args.url}}
    const validManifest = validatePluginManifest({
      id: 'gitea-pack',
      name: { zh: 'Gitea', en: 'Gitea' },
      description: { zh: '自托管 Git', en: 'Self-hosted Git' },
      version: '1.0.0',
      author: 'Test',
      category: 'productivity',
      icon: 'git-branch',
      permissions: ['connectors'],
      connectors: [
        {
          id: 'gitea-custom',
          name: 'Gitea',
          category: 'dev',
          authType: 'bearer',
          defaultTools: [{ name: 'gitea_list_issues', description: 'List issues', readOnlyHint: true }],
          httpActions: {
            gitea_list_issues: {
              method: 'GET',
              urlTemplate: '{{config.baseUrl}}/api/v1/repos/{{args.owner}}/{{args.repo}}/issues',
              queryParams: { state: '{{args.state}}' },
              authPlacement: 'header',
              authHeaderName: 'Authorization',
              authPrefix: 'token ',
            },
          },
        },
      ],
    });
    expect(validManifest.connectors?.[0]?.httpActions?.gitea_list_issues?.urlTemplate).toBe(
      '{{config.baseUrl}}/api/v1/repos/{{args.owner}}/{{args.repo}}/issues',
    );

    expect(() =>
      validatePluginManifest({
        id: 'bad-pack',
        name: { zh: 'Bad', en: 'Bad' },
        description: { zh: 'Bad', en: 'Bad' },
        version: '1.0.0',
        author: 'Test',
        category: 'productivity',
        icon: 'puzzle',
        permissions: ['connectors'],
        connectors: [
          {
            id: 'bad-conn',
            name: 'Bad',
            category: 'dev',
            authType: 'bearer',
            defaultTools: [{ name: 'bad_fetch', description: 'Bad fetch' }],
            httpActions: {
              bad_fetch: { method: 'GET', urlTemplate: '{{args.url}}/issues' },
            },
          },
        ],
      }),
    ).toThrow(/urlTemplate/);

    // 2. Plugin registry also accepts {{config.baseUrl}} and rejects {{args.url}}
    const { server, adminToken } = await bootServer(mockFetch);
    const badRes = await fetch(`${server.url}/local/connectors/plugins`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pack: {
          id: 'bad-reg-pack',
          name: 'Bad Reg',
          version: '1.0.0',
          connectors: [
            {
              id: 'bad-reg',
              name: 'Bad Reg',
              category: 'dev',
              authType: 'bearer',
              httpActions: { bad_act: { method: 'GET', urlTemplate: '{{args.url}}/api' } },
            },
          ],
        },
      }),
    });
    expect(badRes.status).toBe(400);

    // 3. Execution normalizes trailing slash on config.baseUrl and URL-encodes {{args.*}} segments
    const action = validManifest.connectors![0]!.httpActions!.gitea_list_issues!;
    const okRes = await executeDeclarativeHttpAction({
      action,
      args: { owner: 'my org', repo: 'foo/bar', state: 'open' },
      config: { baseUrl: 'https://gitea.example.com/' },
      token: 'gt-tok',
      fetchImpl: mockFetch,
      lookupFn: PUBLIC_DNS_LOOKUP,
    });
    expect(okRes.isError).toBeFalsy();
    expect(requestedUrls[0]).toBe(
      'https://gitea.example.com/api/v1/repos/my%20org/foo%2Fbar/issues?state=open',
    );

    // 4. Non-http(s) and loopback/private baseUrl are rejected cleanly
    const ftpRes = await executeDeclarativeHttpAction({
      action,
      args: { owner: 'org', repo: 'repo' },
      config: { baseUrl: 'ftp://gitea.example.com' },
      token: 'gt-tok',
      fetchImpl: mockFetch,
      lookupFn: PUBLIC_DNS_LOOKUP,
    });
    expect(ftpRes.isError).toBe(true);

    const loopbackRes = await executeDeclarativeHttpAction({
      action,
      args: { owner: 'org', repo: 'repo' },
      config: { baseUrl: 'http://127.0.0.1:3000' },
      token: 'gt-tok',
      fetchImpl: mockFetch,
      lookupFn: async () => [{ address: '127.0.0.1' }],
    });
    expect(loopbackRes.isError).toBe(true);
    expect(requestedUrls).toHaveLength(1);
  });
});
