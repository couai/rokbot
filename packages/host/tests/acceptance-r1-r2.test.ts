import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { readVoiceConfig } from '../src/server/external-services.js';
import { uuid } from '../src/util/ids.js';

const cleanupItems: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanupItems.length > 0) {
    const item = cleanupItems.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

async function startAcceptanceHost(opts: {
  forceDemoLlm?: boolean;
  fetchImpl?: FetchLike;
  webDistDir?: string;
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-accept-r1-r2-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: opts.forceDemoLlm ?? false,
    fetchImpl: opts.fetchImpl,
    webDistDir: opts.webDistDir,
    keepaliveMs: 1000,
  });
  server.auth.setupFirstRun({ username: 'admin', displayName: 'Boss', password: 'admin-password-1' });
  await server.start(false);

  const adminLogin = server.auth.login(
    {
      deviceName: 'AdminDesktop',
      platform: 'desktop',
      clientDeviceId: 'acc-adm-1',
      username: 'admin',
      password: 'admin-password-1',
    },
    server.url,
  );

  const member = server.auth.createUser({
    username: 'member1',
    displayName: 'Member One',
    password: 'member-password-1',
    role: 'member',
  });
  const memberLogin = server.auth.login(
    {
      deviceName: 'MemberWeb',
      platform: 'web',
      clientDeviceId: 'acc-mem-1',
      username: 'member1',
      password: 'member-password-1',
    },
    server.url,
  );

  const adminSessionRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'admin-password-1' }),
  });
  const adminCookie = (adminSessionRes.headers.get('set-cookie') ?? '').split(';')[0]!;

  cleanupItems.push({ server, dir });
  return {
    server,
    dir,
    adminToken: adminLogin.token,
    memberToken: memberLogin.token,
    memberId: member.id,
    adminCookie,
    adminClient: new HostHttpClient({ baseUrl: server.url, token: adminLogin.token }),
    memberClient: new HostHttpClient({ baseUrl: server.url, token: memberLogin.token }),
  };
}

function makeJwtWithEmail(email: string): string {
  const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ email, sub: `sub-${email}` })).toString('base64url');
  return `${hdr}.${payload}.sig`;
}

function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('Acceptance R1 & R2: Host OAuth, Hot-Reload, Per-Bot Switching, and Admin/Favicon Parity', () => {
  it('supports magpie-style OAuth catalog, PKCE/Device/code#state/callbackUrl flows, XSS escaping, single-use state, and SSRF validation', async () => {
    const fetchCalls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    let devicePollCount = 0;

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const body = typeof init?.body === 'string' ? init.body : '';
      fetchCalls.push({ url, headers, body });

      if (url === 'https://console.anthropic.com/v1/oauth/token') {
        return new Response(
          JSON.stringify({
            access_token: 'sk-ant-oauth-secret-1',
            refresh_token: 'rt-ant-secret-1',
            expires_in: 3600,
            account_email: 'claude-user@example.com',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://auth.openai.com/oauth/token') {
        return new Response(
          JSON.stringify({
            access_token: makeJwtWithEmail('codex-user@example.com'),
            refresh_token: 'rt-openai-secret-1',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://github.com/login/device/code') {
        return new Response(
          JSON.stringify({
            device_code: 'dev-code-123',
            user_code: 'ROK-4242',
            verification_uri: 'https://github.com/login/device',
            expires_in: 600,
            interval: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://github.com/login/oauth/access_token') {
        devicePollCount += 1;
        if (devicePollCount === 1) {
          return new Response(JSON.stringify({ error: 'authorization_pending' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            access_token: 'gho-device-secret-1',
            token_type: 'bearer',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://api.github.com/copilot_internal/v2/token') {
        return new Response(
          JSON.stringify({
            token: 'copilot-runtime-secret-1',
            expires_at: Math.floor(Date.now() / 1000) + 1800,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ login: 'octocat-qa' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ error: `unexpected url: ${url}` }), { status: 500 });
    };

    const { server, adminCookie } = await startAcceptanceHost({
      forceDemoLlm: false,
      fetchImpl: mockFetch,
    });

    // 1. Catalog lists all 6 Magpie-style providers
    const catRes = await fetch(`${server.url}/admin/api/model/oauth/catalog`, {
      headers: { Cookie: adminCookie },
    });
    expect(catRes.status).toBe(200);
    const catJson = (await catRes.json()) as {
      ok: boolean;
      catalog: Array<{ oauthProviderId: string }>;
    };
    expect(catJson.ok).toBe(true);
    expect(catJson.catalog.map((c) => c.oauthProviderId)).toEqual([
      'openai-codex',
      'anthropic-claude',
      'google-gemini',
      'github-copilot',
      'cursor',
      'qwen-portal',
      'custom-oauth',
    ]);

    // 2. SSRF validation blocks metadata/private/non-loopback http targets on custom-oauth
    for (const badPayload of [
      {
        oauthProviderId: 'custom-oauth',
        authUrl: 'http://169.254.169.254/latest/meta-data/',
        tokenUrl: 'https://auth.example.com/token',
        baseUrl: 'https://api.example.com/v1',
        clientId: 'cid-1',
      },
      {
        oauthProviderId: 'custom-oauth',
        authUrl: 'http://evil.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
        baseUrl: 'https://api.example.com/v1',
        clientId: 'cid-1',
      },
      {
        oauthProviderId: 'custom-oauth',
        authUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://[fe80::1]/token',
        baseUrl: 'https://api.example.com/v1',
        clientId: 'cid-1',
      },
      {
        oauthProviderId: 'custom-oauth',
        authUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
        baseUrl: 'https://0.0.0.0/v1',
        clientId: 'cid-1',
      },
    ]) {
      const ssrfRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
        body: JSON.stringify(badPayload),
      });
      expect(ssrfRes.status).toBe(400);
    }

    // custom-oauth normalizes apiFormat 'openai-chat' -> 'openai'
    const customStart = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        oauthProviderId: 'custom-oauth',
        providerId: 'prov-custom-norm',
        apiFormat: 'openai-chat',
        authUrl: 'https://idp.example.com/oauth/authorize',
        tokenUrl: 'https://idp.example.com/oauth/token',
        baseUrl: 'https://llm.example.com/v1',
        clientId: 'custom-cid',
        models: ['custom-model-1'],
      }),
    });
    expect(customStart.status).toBe(200);
    const customJson = (await customStart.json()) as { sessionId: string; flow: string };
    expect(customJson.flow).toBe('pkce');
    const customComp = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ sessionId: customJson.sessionId, token: 'custom-access-tok' }),
    });
    expect(customComp.status).toBe(200);
    const customModelRes = (await (
      await fetch(`${server.url}/admin/api/model`, { headers: { Cookie: adminCookie } })
    ).json()) as { config: { providers: Array<{ id: string; apiFormat: string }> } };
    expect(customModelRes.config.providers.find((p) => p.id === 'prov-custom-norm')?.apiFormat).toBe('openai');

    // 3. Anthropic PKCE start + manual code#state completion + demoLlm flips to false
    const antStartRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ oauthProviderId: 'anthropic-claude' }),
    });
    expect(antStartRes.status).toBe(200);
    const antStart = (await antStartRes.json()) as {
      sessionId: string;
      state: string;
      flow: string;
      authorizeUrl: string;
    };
    expect(antStart.flow).toBe('pkce');
    expect(antStart.authorizeUrl).toContain('code_challenge_method=S256');

    const antCompleteRes = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        sessionId: antStart.sessionId,
        code: `ant-auth-code-99#${antStart.state}`,
      }),
    });
    expect(antCompleteRes.status).toBe(200);
    const antComplete = (await antCompleteRes.json()) as {
      ok: boolean;
      status: string;
      account: { id: string; accountLabel: string; status: string };
    };
    expect(antComplete.ok).toBe(true);
    expect(antComplete.status).toBe('completed');
    expect(antComplete.account.accountLabel).toBe('claude-user@example.com');

    // Verify Anthropic token exchange used JSON + anthropic-beta header
    const antTokenCall = fetchCalls.find((c) => c.url === 'https://console.anthropic.com/v1/oauth/token');
    expect(antTokenCall?.headers['anthropic-beta']).toBe('oauth-2025-04-20');
    expect(antTokenCall?.headers['content-type']).toBe('application/json');

    // Diagnostics reports demoLlm: false once OAuth provider is connected
    const diagRes = await fetch(`${server.url}/admin/api/diagnostics`, {
      headers: { Cookie: adminCookie },
    });
    expect(diagRes.status).toBe(200);
    const diagJson = (await diagRes.json()) as { demoLlm: boolean; pid: number; uptimeSec: number };
    expect(diagJson.demoLlm).toBe(false);

    // 4. OpenAI PKCE start + callbackUrl completion + single-use state replay rejection
    const oaiStartRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ oauthProviderId: 'openai-codex' }),
    });
    const oaiStart = (await oaiStartRes.json()) as { sessionId: string; state: string };

    const oaiCompleteRes = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        sessionId: oaiStart.sessionId,
        callbackUrl: `http://localhost:1455/auth/callback?code=oai-code-1&state=${oaiStart.state}`,
      }),
    });
    expect(oaiCompleteRes.status).toBe(200);

    // Replay same state via /admin/api/model/oauth/complete fails cleanly (409)
    const replayRes = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        sessionId: oaiStart.sessionId,
        code: 'oai-code-1',
        state: oaiStart.state,
      }),
    });
    expect(replayRes.status).toBe(409);

    // 5. GET /oauth/callback HTML escaping (XSS) & atomic single-use state
    const xssStartRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ oauthProviderId: 'openai-codex', providerId: 'prov-xss-test' }),
    });
    const xssStart = (await xssStartRes.json()) as { state: string };

    const xssCbRes = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(xssStart.state)}&error=${encodeURIComponent('<script>alert(1)</script>')}&error_description=${encodeURIComponent('<img src=x onerror=alert(2)>')}`,
    );
    expect(xssCbRes.status).toBe(400);
    const xssHtml = await xssCbRes.text();
    expect(xssHtml).not.toContain('<script>alert(1)</script>');
    expect(xssHtml).not.toContain('<img src=x');
    expect(xssHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    // Valid browser callback completes + replay fails
    const okStartRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ oauthProviderId: 'openai-codex', providerId: 'prov-cb-ok' }),
    });
    const okStart = (await okStartRes.json()) as { state: string };

    const okCbRes = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(okStart.state)}&code=cb-code-77`,
    );
    expect(okCbRes.status).toBe(200);
    expect(await okCbRes.text()).toContain('Model OAuth Connected');

    const cbReplayRes = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(okStart.state)}&code=cb-code-77`,
    );
    expect(cbReplayRes.status).toBe(409);

    // 6. GitHub Copilot Device Code flow + non-blocking polling
    const devStartRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ oauthProviderId: 'github-copilot' }),
    });
    expect(devStartRes.status).toBe(200);
    const devStart = (await devStartRes.json()) as {
      sessionId: string;
      flow: string;
      userCode: string;
      verificationUri: string;
    };
    expect(devStart.flow).toBe('device');
    expect(devStart.userCode).toBe('ROK-4242');

    const poll1Res = await fetch(`${server.url}/admin/api/model/oauth/sessions/${devStart.sessionId}`, {
      headers: { Cookie: adminCookie },
    });
    expect(poll1Res.status).toBe(200);
    expect(((await poll1Res.json()) as { status: string }).status).toBe('pending');

    const poll2Res = await fetch(`${server.url}/admin/api/model/oauth/sessions/${devStart.sessionId}`, {
      headers: { Cookie: adminCookie },
    });
    expect(poll2Res.status).toBe(200);
    const poll2 = (await poll2Res.json()) as {
      status: string;
      account: { accountLabel: string; oauthProviderId: string; status: string };
    };
    expect(poll2.status).toBe('completed');
    expect(poll2.account.oauthProviderId).toBe('github-copilot');
    expect(poll2.account.status).toBe('connected');
    expect(poll2.account.accountLabel).toContain('GitHub Copilot');

    // 7. Regression: openai-codex keeps registered loopback callback even with LAN ROKBOT_PUBLIC_URL;
    //    custom-oauth falls back to LAN ROKBOT_PUBLIC_URL/oauth/callback cleanly
    const prevPublicUrl = process.env.ROKBOT_PUBLIC_URL;
    process.env.ROKBOT_PUBLIC_URL = 'http://192.168.31.169:18990';
    try {
      const codexRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
        body: JSON.stringify({ oauthProviderId: 'openai-codex' }),
      });
      expect(codexRes.status).toBe(200);
      const codexStart = (await codexRes.json()) as { ok: boolean; redirectUri: string; authorizeUrl: string };
      expect(codexStart.ok).toBe(true);
      expect(codexStart.redirectUri).toBe('http://localhost:1455/auth/callback');
      expect(codexStart.authorizeUrl).toContain('originator=codex_cli_rs');

      const lanCustomRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
        body: JSON.stringify({
          oauthProviderId: 'custom-oauth',
          authUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          baseUrl: 'https://llm.example.com/v1',
          clientId: 'lan-cid-1',
        }),
      });
      expect(lanCustomRes.status).toBe(200);
      const lanCustom = (await lanCustomRes.json()) as { ok: boolean; redirectUri: string };
      expect(lanCustom.ok).toBe(true);
      expect(lanCustom.redirectUri).toBe('http://192.168.31.169:18990/oauth/callback');

      const lanDevRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
        body: JSON.stringify({ oauthProviderId: 'github-copilot' }),
      });
      expect(lanDevRes.status).toBe(200);
    } finally {
      if (prevPublicUrl === undefined) delete process.env.ROKBOT_PUBLIC_URL;
      else process.env.ROKBOT_PUBLIC_URL = prevPublicUrl;
    }
  });

  it('enforces OAuth concurrent refresh lock, 401 forced refresh retry, Anthropic Bearer headers, secret redaction, and redacted backup import fallback', async () => {
    let antTokenCounter = 0;
    let antMessagesAttempt = 0;
    const observedHeaders: Array<{ url: string; auth?: string; beta?: string; xApiKey?: string }> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const h = new Headers(init?.headers);
      observedHeaders.push({
        url,
        auth: h.get('authorization') ?? undefined,
        beta: h.get('anthropic-beta') ?? undefined,
        xApiKey: h.get('x-api-key') ?? undefined,
      });

      if (url === 'https://console.anthropic.com/v1/oauth/token') {
        antTokenCounter += 1;
        const bodyObj = JSON.parse(String(init?.body ?? '{}')) as { grant_type?: string };
        const suffix = bodyObj.grant_type === 'refresh_token' ? `refreshed-${antTokenCounter}` : 'initial-1';
        return new Response(
          JSON.stringify({
            access_token: `sk-ant-oat01-${suffix}`,
            refresh_token: `rt-ant-${suffix}`,
            expires_in: 3600,
            account: { email_address: 'bearer@example.com' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://api.anthropic.com/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://api.anthropic.com/v1/messages') {
        antMessagesAttempt += 1;
        if (antMessagesAttempt === 1) {
          return new Response(JSON.stringify({ error: { message: 'token revoked' } }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK-after-refresh"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
        ]);
      }

      return new Response('not found', { status: 404 });
    };

    const { server, adminCookie, adminToken, memberToken } = await startAcceptanceHost({
      forceDemoLlm: false,
      fetchImpl: mockFetch,
    });

    // Connect Anthropic OAuth account
    const startRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ oauthProviderId: 'anthropic-claude' }),
    });
    const startJson = (await startRes.json()) as { sessionId: string; state: string };

    const compRes = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ sessionId: startJson.sessionId, code: `code-1#${startJson.state}` }),
    });
    const compJson = (await compRes.json()) as {
      providerId: string;
      account: { id: string };
      profilesCreated: Array<{ id: string }>;
    };
    const accountId = compJson.account.id;
    const profileId = compJson.profilesCreated[0]!.id;

    // 1. Concurrent refresh lock: expire token in DB then call resolveAccessToken concurrently
    server.db.db
      .prepare('UPDATE model_oauth_accounts SET expires_at_ms = ? WHERE id = ?')
      .run(Date.now() + 10_000, accountId);

    const tokenCountBeforeConcurrent = antTokenCounter;
    const [tokA, tokB] = await Promise.all([
      server.modelOAuth.resolveAccessToken(accountId),
      server.modelOAuth.resolveAccessToken(accountId),
    ]);
    expect(tokA).toBe(tokB);
    expect(antTokenCounter - tokenCountBeforeConcurrent).toBe(1);

    // 2. syncCatalog sends Bearer + anthropic-beta and omits x-api-key
    const syncRes = await fetch(`${server.url}/admin/api/model/sync`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ providerId: compJson.providerId }),
    });
    expect(syncRes.status).toBe(200);
    const syncReq = [...observedHeaders].reverse().find((h) => h.url === 'https://api.anthropic.com/v1/models');
    expect(syncReq?.auth).toBe(`Bearer ${tokA}`);
    expect(syncReq?.beta).toBe('oauth-2025-04-20');
    expect(syncReq?.xApiKey).toBeUndefined();

    // 3. 401 before streaming output triggers forceRefresh + retry once
    const testRes = await fetch(`${server.url}/admin/api/model/test`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ profileId }),
    });
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as { ok: boolean; reply: string };
    expect(testJson.ok).toBe(true);
    expect(testJson.reply).toContain('OK-after-refresh');
    expect(antMessagesAttempt).toBe(2);

    const msgReqs = observedHeaders.filter((h) => h.url === 'https://api.anthropic.com/v1/messages');
    expect(msgReqs).toHaveLength(2);
    expect(msgReqs[0]?.xApiKey).toBeUndefined();
    expect(msgReqs[1]?.xApiKey).toBeUndefined();
    expect(msgReqs[1]?.beta).toBe('oauth-2025-04-20');
    expect(msgReqs[1]?.auth).not.toBe(msgReqs[0]?.auth);

    // 4. Secret redaction across all read/export endpoints
    const latestSecret = msgReqs[1]!.auth!.replace('Bearer ', '');
    const endpointsToCheck = [
      { url: `${server.url}/admin/api/model`, headers: { Cookie: adminCookie } },
      { url: `${server.url}/admin/api/model/oauth/accounts`, headers: { Cookie: adminCookie } },
      { url: `${server.url}/local/model`, headers: { Authorization: `Bearer ${adminToken}` } },
      { url: `${server.url}/local/model/summary`, headers: { Authorization: `Bearer ${memberToken}` } },
      { url: `${server.url}/admin/api/backup/export`, headers: { Cookie: adminCookie } },
    ];
    let redactedBackupText = '';
    for (const ep of endpointsToCheck) {
      const r = await fetch(ep.url, { headers: ep.headers });
      expect(r.status).toBe(200);
      const txt = await r.text();
      if (ep.url.endsWith('/backup/export')) redactedBackupText = txt;
      expect(txt).not.toContain('sk-ant-oat01');
      expect(txt).not.toContain('rt-ant-');
      expect(txt).not.toContain(latestSecret);
      expect(txt).not.toContain('ciphertext');
    }

    // 5. Deleting OAuth account + importing redacted backup marks orphaned oauthStatus: 'expired' cleanly
    const delRes = await fetch(`${server.url}/admin/api/model/oauth/accounts/${accountId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1' },
    });
    expect(delRes.status).toBe(200);

    const backupPayload = JSON.parse(redactedBackupText) as Record<string, unknown>;
    const impRes = await fetch(`${server.url}/admin/api/backup/import`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify(backupPayload),
    });
    expect(impRes.status).toBe(200);

    const afterImportRes = await fetch(`${server.url}/admin/api/model`, {
      headers: { Cookie: adminCookie },
    });
    const afterImport = (await afterImportRes.json()) as {
      config: { providers: Array<{ id: string; oauthStatus?: string }> };
    };
    const orphaned = afterImport.config.providers.find((p) => p.id === compJson.providerId);
    expect(orphaned?.oauthStatus).toBe('expired');
  });

  it('hot-reloads models, media (voice.json), and runtime config in-process with unchanged PID, monotonic uptime, and SSE events', async () => {
    const { server, dir, adminCookie, adminToken } = await startAcceptanceHost({ forceDemoLlm: true });

    // 1. /health exposes { ok, initialized, version, fullVersion, bootId }
    const healthRes = await fetch(`${server.url}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true, initialized: true });

    const diagBefore = (await (
      await fetch(`${server.url}/admin/api/diagnostics`, { headers: { Cookie: adminCookie } })
    ).json()) as { pid: number; uptimeSec: number };

    // 2. Connect SSE client for model-config + host-settings
    const ac = new AbortController();
    const sseRes = await fetch(`${server.url}/events?channels=model-config,host-settings`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    let sseBuf = '';

    // Prime voice.json cache before media-config update to verify hot-reload cache invalidation
    expect(readVoiceConfig(dir)).toBeNull();

    // 3. Update media-config -> updates voice.json & clears cache immediately
    const mediaRes = await fetch(`${server.url}/admin/api/media-config`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        tts: {
          provider: 'openai',
          model: 'tts-1-hd',
          endpoint: 'http://127.0.0.1:5055/v1/audio/speech',
        },
      }),
    });
    expect(mediaRes.status).toBe(200);
    const voiceCfg = readVoiceConfig(dir);
    expect(voiceCfg?.tts?.endpoint).toBe('http://127.0.0.1:5055/v1/audio/speech');
    expect(voiceCfg?.tts?.model).toBe('tts-1-hd');

    // 4. Unified /admin/api/reload + /admin/api/model/reload + /local/model/reload/force preserve PID & uptime
    const reloadAllRes = await fetch(`${server.url}/admin/api/reload`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ scope: 'all' }),
    });
    expect(reloadAllRes.status).toBe(200);
    const reloadAll = (await reloadAllRes.json()) as { ok: boolean; pid: number; uptimeSec: number; scope: string };
    expect(reloadAll.ok).toBe(true);
    expect(reloadAll.pid).toBe(diagBefore.pid);
    expect(reloadAll.uptimeSec).toBeGreaterThanOrEqual(diagBefore.uptimeSec);

    const forceRes = await fetch(`${server.url}/local/model/reload/force`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(forceRes.status).toBe(202);
    const forceJson = (await forceRes.json()) as { ok: boolean; pid: number; uptimeSec: number };
    expect(forceJson.pid).toBe(diagBefore.pid);
    expect(forceJson.uptimeSec).toBeGreaterThanOrEqual(diagBefore.uptimeSec);

    // Verify SSE emitted model-config and host-settings without disconnecting
    const deadline = Date.now() + 3000;
    while (
      (!sseBuf.includes('"channel":"model-config"') || !sseBuf.includes('"channel":"host-settings"')) &&
      Date.now() < deadline
    ) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += dec.decode(value, { stream: true });
    }
    ac.abort();
    expect(sseBuf).toContain('"channel":"model-config"');
    expect(sseBuf).toContain('"channel":"host-settings"');
  });

  it('switches an idle bot model immediately while another bot is busy, snapshots busy bot route at turn start across multi-step tools, and enforces member/group rules', async () => {
    const requestedCalls: Array<{ model: string; reasoningEffort?: string; stepHint: string }> = [];

    let releaseBotAStep1!: () => void;
    const botAStep1Gate = new Promise<void>((resolve) => {
      releaseBotAStep1 = resolve;
    });
    let markBotAStep1Started!: () => void;
    const botAStep1Started = new Promise<void>((resolve) => {
      markBotAStep1Started = resolve;
    });

    const mockFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        reasoning_effort?: string;
        messages: Array<{ role: string; content: unknown }>;
      };
      const isToolFollowUp = body.messages[body.messages.length - 1]?.role === 'tool';
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
      const userText = typeof lastUser?.content === 'string' ? lastUser.content : '';
      const stepHint = isToolFollowUp ? 'step2-after-tool' : userText;
      requestedCalls.push({
        model: body.model,
        ...(body.reasoning_effort ? { reasoningEffort: body.reasoning_effort } : {}),
        stepHint,
      });

      if (userText.includes('BOT_A_TURN_1') && !isToolFollowUp) {
        markBotAStep1Started();
        await botAStep1Gate;
        return sseResponse([
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_calc_1',
                      type: 'function',
                      function: { name: 'demo_calculator', arguments: '{"expression":"6*7"}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      }

      const replyText = isToolFollowUp
        ? `Done tool on ${body.model}`
        : `Reply from ${body.model} for ${userText}`;

      return sseResponse([
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: replyText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })}\n\n`,
        'data: [DONE]\n\n',
      ]);
    };

    const { server, adminToken, memberToken, adminClient, memberClient } = await startAcceptanceHost({
      forceDemoLlm: false,
      fetchImpl: mockFetch,
    });

    // Configure two profiles under an OpenAI provider
    const putModelRes = await fetch(`${server.url}/local/model`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'prov-main',
            name: 'Test OpenAI',
            apiFormat: 'openai',
            baseUrl: 'https://api.openai.test/v1',
            apiKey: 'sk-test-secret-xyz',
          },
        ],
        profiles: [
          { id: 'prof-a', name: 'Model Alpha', providerId: 'prov-main', model: 'model-alpha' },
          { id: 'prof-b', name: 'Model Beta', providerId: 'prov-main', model: 'model-beta' },
        ],
        defaultRoute: { profileId: 'prof-a', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      }),
    });
    expect(putModelRes.status).toBe(200);

    // Create Bot A, Bot B (shared with member via owner or member creates Bot B), and Group
    const botA = (await adminClient.createAgent({ name: 'Bot Alpha' })).agent.id;
    const botB = (await memberClient.createAgent({ name: 'Bot Beta' })).agent.id;
    const botC = (await adminClient.createAgent({ name: 'Bot Gamma' })).agent.id;
    const grp = (await adminClient.createGroup({ name: 'Team Group', memberAgentIds: [botA, botC] })).agent.id;

    // Group agent cannot set a per-bot route -> 400
    const grpRes = await fetch(`${server.url}/local/agents/${grp}/model`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'prof-b' }),
    });
    expect(grpRes.status).toBe(400);

    // Invalid profileId / effort -> 400
    const badProfRes = await fetch(`${server.url}/local/agents/${botB}/model`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'nonexistent-profile' }),
    });
    expect(badProfRes.status).toBe(400);

    const badEffortRes = await fetch(`${server.url}/local/agents/${botB}/model`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'prof-b', effort: 'ultra-bogus' }),
    });
    expect(badEffortRes.status).toBe(400);

    // Member can read /local/model/summary (zero secrets) while /local/model & /local/model/default-route remain 403
    const memSummaryRes = await fetch(`${server.url}/local/model/summary`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memSummaryRes.status).toBe(200);
    const memSummaryText = await memSummaryRes.text();
    expect(memSummaryText).not.toContain('sk-test-secret-xyz');
    const memSummary = JSON.parse(memSummaryText) as {
      ok: boolean;
      canEditDefaultRoute: boolean;
      profiles: Array<{ id: string }>;
    };
    expect(memSummary.ok).toBe(true);
    expect(memSummary.canEditDefaultRoute).toBe(false);
    expect(memSummary.profiles.map((p) => p.id)).toEqual(['prof-a', 'prof-b']);

    const memFullModelRes = await fetch(`${server.url}/local/model`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memFullModelRes.status).toBe(403);

    const memDefaultRouteRes = await fetch(`${server.url}/local/model/default-route`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'prof-b' }),
    });
    expect(memDefaultRouteRes.status).toBe(403);

    // Start Bot A Turn 1 and wait until Bot A is actively inside step 1
    await adminClient.sendPrompt({ agentId: botA, clientNonce: uuid(), prompt: 'BOT_A_TURN_1' });
    await botAStep1Started;

    // While Bot A is busy: switch idle Bot B to prof-b (effort: 'high') -> immediate!
    const t0 = Date.now();
    const switchBotBRes = await fetch(`${server.url}/local/agents/${botB}/model`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'prof-b', effort: 'high' }),
    });
    const elapsedMs = Date.now() - t0;
    expect(switchBotBRes.status).toBe(200);
    expect(elapsedMs).toBeLessThan(500);
    const switchBotB = (await switchBotBRes.json()) as {
      ok: boolean;
      applied: string;
      wasBusy: boolean;
      route: { profileId: string; effort: string };
    };
    expect(switchBotB.ok).toBe(true);
    expect(switchBotB.applied).toBe('immediate');
    expect(switchBotB.wasBusy).toBe(false);
    expect(switchBotB.route).toMatchObject({ profileId: 'prof-b', effort: 'high' });

    // Bot B's next turn executes immediately with model-beta while Bot A is STILL busy!
    await memberClient.sendPrompt({ agentId: botB, clientNonce: uuid(), prompt: 'BOT_B_PROMPT' });
    await server.kernel.drainAgent(botB);
    const botBCall = requestedCalls.find((c) => c.stepHint.includes('BOT_B_PROMPT'));
    expect(botBCall?.model).toBe('model-beta');
    expect(botBCall?.reasoningEffort).toBe('high');

    // Switch busy Bot A to prof-b -> applied: 'next_turn', wasBusy: true
    const switchBotARes = await fetch(`${server.url}/local/agents/${botA}/model`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'prof-b' }),
    });
    expect(switchBotARes.status).toBe(200);
    const switchBotA = (await switchBotARes.json()) as { applied: string; wasBusy: boolean };
    expect(switchBotA.applied).toBe('next_turn');
    expect(switchBotA.wasBusy).toBe(true);

    // Release Bot A step 1 -> step 2 (after demo_calculator) MUST still use turn-start snapshot (model-alpha)
    releaseBotAStep1();
    await server.kernel.drainAgent(botA);

    const botAStep2Call = requestedCalls.find((c) => c.stepHint === 'step2-after-tool');
    expect(botAStep2Call?.model).toBe('model-alpha');

    // Bot A's next turn now uses model-beta
    await adminClient.sendPrompt({ agentId: botA, clientNonce: uuid(), prompt: 'BOT_A_TURN_2' });
    await server.kernel.drainAgent(botA);
    const botATurn2Call = requestedCalls.find((c) => c.stepHint.includes('BOT_A_TURN_2'));
    expect(botATurn2Call?.model).toBe('model-beta');
  });

  it('removes global webhook form from Admin UI, enforces agentId on POST /local/webhooks, and serves Option C favicons on /favicon.* and /web/favicon.*', async () => {
    const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-webdist-'));
    try {
      fs.mkdirSync(path.join(webDistDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><body>WebApp</body></html>');
      fs.writeFileSync(path.join(webDistDir, 'assets', 'index-test.js'), 'console.log("rokbot-web");');
      const { server, adminToken } = await startAcceptanceHost({ forceDemoLlm: true, webDistDir });

      // 1. Admin HTML has no global newWebhookForm in Diagnostics
      expect(ADMIN_HTML).not.toContain('id="newWebhookForm"');
      expect(ADMIN_HTML).toContain('id="newBotWebhookForm"');

      // 2. POST /local/webhooks without agentId returns 400 Bad Request
      const badWhRes = await fetch(`${server.url}/local/webhooks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Global Attempt', direction: 'inbound' }),
      });
      expect(badWhRes.status).toBe(400);
      expect(((await badWhRes.json()) as { error: string }).error).toContain('agentId is required');

      // 3. Option C Pebble Spark favicons served cleanly on /favicon.* and /web/favicon.*
      for (const favPath of ['/favicon.svg', '/favicon.ico', '/web/favicon.svg', '/web/favicon.ico']) {
        const res = await fetch(`${server.url}${favPath}`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type') ?? '').toContain('image/svg+xml');
        const svg = await res.text();
        expect(svg).toContain('<svg');
        expect(svg).toContain('#faf7ef');
      }

      // 4. /web/chat/main deep route serves index.html and relative assets resolve cleanly (while traversal is blocked)
      const deepRes = await fetch(`${server.url}/web/chat/main`);
      expect(deepRes.status).toBe(200);
      expect(await deepRes.text()).toContain('WebApp');

      const deepAssetRes = await fetch(`${server.url}/web/chat/assets/index-test.js`);
      expect(deepAssetRes.status).toBe(200);
      expect(deepAssetRes.headers.get('content-type') ?? '').toContain('javascript');
      expect(await deepAssetRes.text()).toContain('rokbot-web');

      const traversalRes = await fetch(`${server.url}/web/chat/assets/../../etc/passwd`);
      expect(await traversalRes.text()).not.toContain('root:x:');
    } finally {
      fs.rmSync(webDistDir, { recursive: true, force: true });
    }
  });
});
