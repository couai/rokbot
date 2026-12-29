import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRunLiveActivitySnapshot } from '@rokbot/protocol';
import { EventBus } from '../src/events/bus.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { AutomationScheduler } from '../src/kernel/scheduler.js';
import { deliverOutboundWebhook } from '../src/kernel/webhooks.js';
import { PushDispatcher } from '../src/notifications/push.js';
import { ComposioGatewayManager } from '../src/connectors/composio.js';
import { ConnectorsManager } from '../src/connectors/manager.js';
import { executeDeclarativeHttpAction, executeNativeConnectorTool } from '../src/connectors/native-executors.js';
import { OAuthPkceManager } from '../src/connectors/oauth.js';
import { PluginEngine } from '../src/plugins/engine.js';
import { HostDatabase } from '../src/storage/db.js';

const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34' }];

const cleanups: Array<() => Promise<void> | void> = [];
const origFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createTempDb(): HostDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-ssrf-redir-'));
  const db = new HostDatabase(dir);
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

function seedAdmin(db: HostDatabase): string {
  const now = Date.now();
  const id = 'admin-1';
  db.insertUser({
    id,
    username: 'admin',
    displayName: 'Admin',
    role: 'admin',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  db.insertAgent({
    id: 'main',
    ownerUserId: id,
    name: 'RokBot',
    title: 'RokBot',
    description: '',
    instructions: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: 'blue',
    avatarStyle: 'orb',
    isActive: true,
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
  });
  return id;
}

interface RedirectTestServer {
  baseUrl: string;
  redirectHits: string[];
  secretHits: Array<{ path: string; headers: http.IncomingHttpHeaders }>;
  receivedHeaders: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }>;
  /** Forwards real undici fetch (including redirect/signal/headers) to local test server. */
  rewritingFetch: FetchLike;
}

async function startRedirectServer(): Promise<RedirectTestServer> {
  const redirectHits: string[] = [];
  const secretHits: Array<{ path: string; headers: http.IncomingHttpHeaders }> = [];
  const receivedHeaders: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> = [];

  const srv = http.createServer(async (req, res) => {
    const urlPath = req.url ?? '/';
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = Buffer.concat(chunks).toString('utf8');

    if (urlPath.startsWith('/redirect-302')) {
      redirectHits.push(urlPath);
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/internal-secret` });
      res.end();
      return;
    }
    if (urlPath.startsWith('/redirect-307')) {
      redirectHits.push(urlPath);
      res.writeHead(307, { Location: `http://127.0.0.1:${port}/internal-secret` });
      res.end();
      return;
    }
    if (urlPath.startsWith('/internal-secret')) {
      secretHits.push({ path: urlPath, headers: req.headers });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ secret: 'AWS_METADATA_LEAK' }));
      return;
    }
    receivedHeaders.push({ path: urlPath, headers: req.headers, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));

  const baseUrl = `http://127.0.0.1:${port}`;
  const rewritingFetch: FetchLike = (input, init) => {
    const parsed = new URL(input);
    const localUrl = `${baseUrl}${parsed.pathname}${parsed.search}`;
    return origFetch(localUrl, init);
  };

  return { baseUrl, redirectHits, secretHits, receivedHeaders, rewritingFetch };
}

describe('SSRF redirect hardening & PushDispatcher hardening', () => {
  it('blocks 302/307 redirects and sets timeout signal across PushDispatcher transports', async () => {
    const db = createTempDb();
    const srv = await startRedirectServer();

    const observedInits: RequestInit[] = [];
    const spyingFetch: FetchLike = (input, init) => {
      observedInits.push(init);
      return srv.rewritingFetch(input, init);
    };

    const dispatcher = new PushDispatcher(db, spyingFetch, PUBLIC_DNS_LOOKUP);

    // Real HTTP 302/307 redirects must be rejected without ever hitting /internal-secret
    const webhookRes = await dispatcher.dispatchToDeviceConfig(
      { provider: 'webhook', webhookUrl: 'https://push.example.test/redirect-307' },
      { title: 'Alert', body: 'Body' },
    );
    expect(webhookRes.delivered).toBe(false);
    expect(webhookRes.error).toBeTruthy();

    const barkRes = await dispatcher.dispatchToDeviceConfig(
      { provider: 'bark', barkUrl: 'https://push.example.test/redirect-302' },
      { title: 'Alert', body: 'Body' },
    );
    expect(barkRes.delivered).toBe(false);

    const ntfyRedirectRes = await dispatcher.dispatchToDeviceConfig(
      { provider: 'ntfy', ntfyUrl: 'https://push.example.test/redirect-307' },
      { title: 'Alert', body: 'Body' },
    );
    expect(ntfyRedirectRes.delivered).toBe(false);

    const upRes = await dispatcher.dispatchToDeviceConfig(
      { provider: 'unifiedpush', endpoint: 'https://push.example.test/redirect-302' },
      { title: 'Alert', body: 'Body' },
    );
    expect(upRes.delivered).toBe(false);

    expect(srv.secretHits).toHaveLength(0);
    expect(observedInits).toHaveLength(4);
    for (const init of observedInits) {
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }

    // Verify pushover, apns, fcm, and dispatchApnsLiveActivity also pass redirect: 'error' and AbortSignal
    const providerInits: Array<{ url: string; init: RequestInit }> = [];
    const mockDispatcher = new PushDispatcher(
      db,
      async (url, init) => {
        providerInits.push({ url, init });
        return new Response('{}', { status: 200 });
      },
      PUBLIC_DNS_LOOKUP,
    );

    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    expect(
      (
        await mockDispatcher.dispatchToDeviceConfig(
          { provider: 'pushover', userKey: 'u1', apiToken: 't1' },
          { title: 'Hi', body: 'Msg' },
        )
      ).delivered,
    ).toBe(true);

    expect(
      (
        await mockDispatcher.dispatchToDeviceConfig(
          { provider: 'apns', deviceToken: 'devtok', keyId: 'K1', teamId: 'T1', privateKey: pem, sandbox: true },
          { title: 'Hi', body: 'Msg' },
        )
      ).delivered,
    ).toBe(true);

    expect(
      (
        await mockDispatcher.dispatchToDeviceConfig(
          { provider: 'fcm', deviceToken: 'fcmtok', projectId: 'proj-1', accessToken: 'ya29.tok' },
          { title: 'Hi', body: 'Msg' },
        )
      ).delivered,
    ).toBe(true);

    const snapshot = buildRunLiveActivitySnapshot({
      agentId: 'main',
      agentName: 'RokBot',
      phase: 'tool',
      done: 1,
      total: 2,
      isRunning: true,
      startedAtMs: Date.now(),
    });
    expect(
      (
        await mockDispatcher.dispatchApnsLiveActivity(
          { token: 'livetok', keyId: 'K1', teamId: 'T1', privateKey: pem, sandbox: true },
          { event: 'update', snapshot },
        )
      ).delivered,
    ).toBe(true);

    expect(providerInits).toHaveLength(4);
    for (const { init } of providerInits) {
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('encodes CJK/emoji and strips CRLF in ntfy Title header so real undici fetch succeeds without ByteString TypeError', async () => {
    const db = createTempDb();
    const srv = await startRedirectServer();
    const dispatcher = new PushDispatcher(db, srv.rewritingFetch, PUBLIC_DNS_LOOKUP);

    // CJK + emoji + CRLF injection attempt
    const utf8Res = await dispatcher.dispatchToDeviceConfig(
      { provider: 'ntfy', ntfyUrl: 'https://ntfy.example.test/rokbot-topic' },
      { title: '任务完成 🎉\r\nX-Injected: evil', body: '正文内容' },
    );
    expect(utf8Res.delivered).toBe(true);
    expect(utf8Res.statusCode).toBe(200);
    expect(srv.receivedHeaders).toHaveLength(1);
    const req1 = srv.receivedHeaders[0]!;
    expect(req1.headers['x-injected']).toBeUndefined();
    const rawTitleHeader = String(req1.headers.title ?? '');
    expect(rawTitleHeader).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    const b64 = rawTitleHeader.slice('=?UTF-8?B?'.length, -'?='.length);
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    expect(decoded).toBe('任务完成 🎉 X-Injected: evil');
    expect(req1.body).toBe('正文内容');

    // Plain ASCII title stays unencoded plain ASCII
    const asciiRes = await dispatcher.dispatchToDeviceConfig(
      { provider: 'ntfy', ntfyUrl: 'https://ntfy.example.test/rokbot-ascii' },
      { title: 'RokBot Alert', body: 'Plain body' },
    );
    expect(asciiRes.delivered).toBe(true);
    expect(srv.receivedHeaders[1]!.headers.title).toBe('RokBot Alert');
  });

  it('blocks HTTP 302/307 redirects in deliverOutboundWebhook, AutomationScheduler, and PluginEngine.dispatchWebhook', async () => {
    const db = createTempDb();
    const adminId = seedAdmin(db);
    const srv = await startRedirectServer();

    // 1. kernel/webhooks.ts deliverOutboundWebhook
    const hookId = 'wh-redir-1';
    db.db
      .prepare(
        `INSERT INTO webhooks (id, agent_id, name, target_url, secret, enabled, created_at_ms)
         VALUES (?, 'main', 'Redirect Hook', ?, 'sec-1', 1, ?)`,
      )
      .run(hookId, `${srv.baseUrl}/redirect-307`, Date.now());

    const whRes = await deliverOutboundWebhook(
      db,
      { id: hookId, target_url: `${srv.baseUrl}/redirect-307`, secret: 'sec-1' },
      'test',
      { hello: 'world' },
      origFetch as unknown as FetchLike,
      { allowLocalhost: true },
    );
    expect(whRes.ok).toBe(false);
    expect(whRes.statusCode).toBe(0);
    expect(whRes.error).toBeTruthy();
    expect(srv.secretHits).toHaveLength(0);

    // 2. plugins/engine.ts fireWebhook (should also not retry blocked redirect)
    const redirectHitsBeforePlugin = srv.redirectHits.length;
    const bus = new EventBus(db);
    const pluginEngine = new PluginEngine(db, { bus, fetchImpl: origFetch as unknown as FetchLike });
    pluginEngine.installPlugin({ pluginId: 'webhook-automator', config: { allowLocalhost: true } });
    const pluginRes = await pluginEngine.executeTool(
      'main',
      adminId,
      'plugin_fire_webhook',
      { url: `${srv.baseUrl}/redirect-302`, event: 'ssrf.test' },
    );
    expect(pluginRes.isError).toBe(true);
    expect(srv.secretHits).toHaveLength(0);
    expect(srv.redirectHits.length - redirectHitsBeforePlugin).toBe(1);

    // 3. kernel/scheduler.ts AutomationScheduler.deliverOutboundWebhook
    const redirectHitsBeforeScheduler = srv.redirectHits.length;
    const scheduler = new AutomationScheduler(db, bus);
    const schedRes = await scheduler.deliverOutboundWebhook(hookId, 'sched.test', { ok: 1 });
    expect(schedRes.delivered).toBe(false);
    expect(schedRes.status).toBe(0);
    expect(srv.secretHits).toHaveLength(0);
    expect(srv.redirectHits.length - redirectHitsBeforeScheduler).toBe(1);
  });

  it('blocks redirects on remote OAuth MCP, OAuth token/metadata/DCR, Composio, native executors, and declarative HTTP actions', async () => {
    const db = createTempDb();
    const adminId = seedAdmin(db);
    const srv = await startRedirectServer();

    const connectors = new ConnectorsManager(db, {
      fetchImpl: srv.rewritingFetch,
      lookupFn: PUBLIC_DNS_LOOKUP,
    });
    const oauth = new OAuthPkceManager(db, connectors, srv.rewritingFetch, PUBLIC_DNS_LOOKUP);
    const composio = new ComposioGatewayManager(db, srv.rewritingFetch, PUBLIC_DNS_LOOKUP);
    connectors.setRuntimeDeps({ oauth, composio });

    // 1. Remote OAuth MCP (kind === 'oauth') carries Authorization: Bearer and must reject redirects
    let beforeHits = srv.redirectHits.length;
    connectors.installConnector({
      id: 'oauth-remote-mcp',
      name: 'OAuth Remote MCP',
      kind: 'oauth',
      url: 'https://mcp.oauth-test.example/redirect-307',
      tools: [{ name: 'ping_oauth_mcp', description: 'Ping', inputSchema: { type: 'object', properties: {} }, enabled: true }],
    });
    connectors.addAccount('oauth-remote-mcp', {
      label: 'OAuth Acct',
      accessToken: 'secret-oauth-bearer-token',
      authProvider: 'mcp-oauth',
      extraCredentials: {
        authProvider: 'mcp-oauth',
        mcpEndpointUrl: 'https://mcp.oauth-test.example/redirect-307',
      },
    });
    const mcpExec = await connectors.executeTool('oauth-remote-mcp', 'ping_oauth_mcp', {}, { userId: adminId, role: 'admin' });
    expect(mcpExec.isError).toBe(true);
    expect(srv.redirectHits.length).toBeGreaterThan(beforeHits);
    expect(srv.secretHits).toHaveLength(0);

    // 2. OAuth metadata discovery & DCR must reject redirects
    beforeHits = srv.redirectHits.length;
    const discRes = await oauth.discoverAndRegisterMcpOAuth({
      connectorId: 'oauth-remote-mcp',
      endpointUrl: 'https://mcp.oauth-test.example/redirect-302',
      redirectUri: 'https://app.example.test/oauth/callback',
    });
    expect(discRes.ok).toBe(false);
    expect(srv.redirectHits.length).toBeGreaterThan(beforeHits);
    expect(srv.secretHits).toHaveLength(0);

    // 2b. OAuth DCR POST must reject redirects even after valid metadata discovery
    beforeHits = srv.redirectHits.length;
    const dcrFetch: FetchLike = (input, init) => {
      if (input.endsWith('/.well-known/oauth-authorization-server')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              authorization_endpoint: 'https://auth.dcr-test.example/authorize',
              token_endpoint: 'https://auth.dcr-test.example/token',
              registration_endpoint: 'https://auth.dcr-test.example/redirect-307',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (input.includes('/.well-known/oauth-protected-resource')) {
        return Promise.resolve(new Response('', { status: 404 }));
      }
      if (input === 'https://auth.dcr-test.example/mcp') {
        return Promise.resolve(new Response('Unauthorized', { status: 401 }));
      }
      return srv.rewritingFetch(input, init);
    };
    const oauthDcr = new OAuthPkceManager(db, connectors, dcrFetch, PUBLIC_DNS_LOOKUP);
    const dcrRes = await oauthDcr.discoverAndRegisterMcpOAuth({
      connectorId: 'oauth-dcr-test',
      endpointUrl: 'https://auth.dcr-test.example/mcp',
      redirectUri: 'https://app.example.test/oauth/callback',
    });
    expect(dcrRes.ok).toBe(false);
    expect(srv.redirectHits.length).toBe(beforeHits + 1);
    expect(srv.secretHits).toHaveLength(0);

    // 3. OAuth token exchange (completeCallback) must reject redirects
    beforeHits = srv.redirectHits.length;
    const started = oauth.startAuthorization({
      userId: adminId,
      connectorId: 'oauth-remote-mcp',
      authorizeUrl: 'https://auth.oauth-test.example/authorize',
      tokenUrl: 'https://auth.oauth-test.example/redirect-307',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'https://app.example.test/oauth/callback',
    });
    await expect(oauth.completeCallback({ state: started.state, code: 'auth-code' })).rejects.toThrow();
    expect(srv.redirectHits.length).toBe(beforeHits + 1);
    expect(srv.secretHits).toHaveLength(0);

    // 4. OAuth token refresh must reject redirects
    beforeHits = srv.redirectHits.length;
    const refreshAcct = connectors.addAccount('oauth-remote-mcp', {
      label: 'Refresh Acct',
      accessToken: 'old-tok',
      refreshToken: 'ref-tok',
      extraCredentials: {
        tokenUrl: 'https://auth.oauth-test.example/redirect-307',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      },
    });
    await expect(
      oauth.refreshAccountToken({ userId: adminId, connectorId: 'oauth-remote-mcp', accountId: refreshAcct.id }),
    ).rejects.toThrow();
    expect(srv.redirectHits.length).toBe(beforeHits + 1);
    expect(srv.secretHits).toHaveLength(0);

    // 5. Declarative HTTP action must reject redirects without leaking Bearer token
    beforeHits = srv.redirectHits.length;
    await expect(
      executeDeclarativeHttpAction({
        action: {
          method: 'GET',
          urlTemplate: 'https://api.crm.example/redirect-307',
          authPlacement: 'bearer',
        },
        args: {},
        config: {},
        token: 'declarative-secret-token',
        fetchImpl: srv.rewritingFetch,
        lookupFn: PUBLIC_DNS_LOOKUP,
      }),
    ).rejects.toThrow();
    expect(srv.redirectHits.length).toBe(beforeHits + 1);
    expect(srv.secretHits).toHaveLength(0);

    // 6. Native executor (e.g. GitHub) must pass redirect: 'error'
    const nativeInits: RequestInit[] = [];
    const nativeFetch: FetchLike = async (_url, init) => {
      nativeInits.push(init);
      return new Response('[]', { status: 200 });
    };
    const nativeRes = await executeNativeConnectorTool({
      presetId: 'github',
      toolName: 'github_list_repos',
      args: {},
      creds: {},
      token: 'ghp_secret',
      fetchImpl: nativeFetch,
      lookupFn: PUBLIC_DNS_LOOKUP,
    });
    expect(nativeRes?.isError).toBe(false);
    expect(nativeInits).toHaveLength(1);
    expect(nativeInits[0]!.redirect).toBe('error');

    // 7. Composio gateway must reject redirects without leaking x-api-key
    beforeHits = srv.redirectHits.length;
    composio.saveConfig({
      apiKey: 'ak_composio_secret',
      enabled: true,
      baseUrl: 'https://composio.example.test/redirect-302',
    });
    const compTest = await composio.testConnection();
    expect(compTest.ok).toBe(false);
    expect(srv.redirectHits.length).toBe(beforeHits + 1);
    expect(srv.secretHits).toHaveLength(0);
  });
});
