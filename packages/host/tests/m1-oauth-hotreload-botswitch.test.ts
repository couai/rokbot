import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAnthropicProvider } from '../src/kernel/providers/anthropic.js';
import { sanitizeModelConfig } from '../src/kernel/model-presets.js';
import { ROKBOT_FAVICON_SVG } from '../src/server/admin-ui-svg.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { uuid } from '../src/util/ids.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function setupServer(opts: { forceDemoLlm?: boolean; fetchImpl?: FetchLike; webDistDir?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-m1-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: opts.forceDemoLlm ?? false,
    fetchImpl: opts.fetchImpl,
    webDistDir: opts.webDistDir,
  });
  await server.start(false);

  const setupRes = await fetch(`${server.url}/admin/api/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'admin-password-1' }),
  });
  expect(setupRes.status).toBe(201);
  const adminCookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;

  const adminLogin = server.auth.login(
    { deviceName: 'AdminMac', platform: 'desktop', clientDeviceId: 'adm-m1', username: 'admin', password: 'admin-password-1' },
    server.url,
  );

  const member = server.auth.createUser({
    username: 'member1',
    displayName: 'Member',
    password: 'member-password-1',
    role: 'member',
  });
  const memberLogin = server.auth.login(
    { deviceName: 'MemberPhone', platform: 'ios', clientDeviceId: 'mem-m1', username: 'member1', password: 'member-password-1' },
    server.url,
  );

  cleanups.push({ server, dir });
  return {
    dir,
    server,
    adminCookie,
    adminToken: adminLogin.token,
    memberId: member.id,
    memberToken: memberLogin.token,
    adminHeaders: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
  };
}

function makeSseTextResponse(text: string): Response {
  const body =
    `data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ delta: { content: text } }] })}\n\n` +
    `data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n` +
    'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('Milestone M1: OAuth, Hot-Reload, Per-Bot Model Switching, Webhooks & Favicons', () => {
  it('supports Magpie-style OAuth catalog, PKCE + GET /oauth/callback XSS/single-use, code#state, SSRF guard, and secret redaction', async () => {
    const tokenRequests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fetchMock: FetchLike = async (url, init) => {
      if (url.includes('/oauth/token')) {
        const hdrs: Record<string, string> = {};
        if (init.headers && typeof init.headers === 'object') {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
            hdrs[k.toLowerCase()] = v;
          }
        }
        tokenRequests.push({ url, headers: hdrs, body: String(init.body ?? '') });
        return new Response(
          JSON.stringify({
            access_token: 'oa-access-secret-1',
            refresh_token: 'oa-refresh-secret-1',
            expires_in: 3600,
            email: 'dev@rokbot.ai',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const { server, adminCookie, adminHeaders, adminToken, memberToken } = await setupServer({ fetchImpl: fetchMock });

    // 1. Catalog returns all 7 Magpie-style OAuth providers
    const catRes = await fetch(`${server.url}/admin/api/model/oauth/catalog`, { headers: { Cookie: adminCookie } });
    expect(catRes.status).toBe(200);
    const catJson = (await catRes.json()) as { catalog: Array<{ oauthProviderId: string }>; accounts: unknown[] };
    expect(catJson.catalog.map((c) => c.oauthProviderId)).toEqual([
      'openai-codex',
      'anthropic-claude',
      'google-gemini',
      'github-copilot',
      'cursor',
      'qwen-portal',
      'custom-oauth',
    ]);

    // 2. SSRF guard blocks metadata/link-local/private/non-https URLs
    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.10.20/oauth',
      'http://[fe80::1]/oauth',
      'https://0.0.0.0/oauth',
      'http://evil.example.com/oauth',
    ]) {
      const ssrfStart = await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          oauthProviderId: 'custom-oauth',
          apiFormat: 'openai-chat',
          baseUrl: 'https://api.example.com/v1',
          authUrl: badUrl,
          tokenUrl: 'https://auth.example.com/token',
          clientId: 'cid-1',
        }),
      });
      expect(ssrfStart.status).toBe(400);
    }

    // 3. custom-oauth normalizes 'openai-chat' -> 'openai' & completes via GET /oauth/callback with single-use state
    const customStart = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        oauthProviderId: 'custom-oauth',
        providerId: 'prov-custom-oa',
        providerName: 'Custom HTTPS OAuth',
        apiFormat: 'openai-chat',
        baseUrl: 'https://custom-oauth.example.com/v1',
        authUrl: 'https://custom-oauth.example.com/oauth/authorize',
        tokenUrl: 'https://custom-oauth.example.com/oauth/token',
        clientId: 'cid-custom',
        clientSecret: 'super-client-secret-999',
        models: ['custom-model-1'],
      }),
    });
    expect(customStart.status).toBe(200);
    const customStartJson = (await customStart.json()) as { sessionId: string; state: string; flow: string; authorizeUrl: string };
    expect(customStartJson.flow).toBe('pkce');
    expect(customStartJson.authorizeUrl).toContain('code_challenge_method=S256');

    // Callback HTML on GET /oauth/callback completes atomically
    const cbHtmlRes = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(customStartJson.state)}&code=auth-code-1`,
    );
    expect(cbHtmlRes.status).toBe(200);
    expect(cbHtmlRes.headers.get('content-type')).toContain('text/html');
    const cbHtml = await cbHtmlRes.text();
    expect(cbHtml).toContain('Model OAuth Connected');

    // Replay of the same single-use state must fail cleanly!
    const replayRes = await fetch(
      `${server.url}/admin/api/model/oauth/complete`,
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ state: customStartJson.state, code: 'auth-code-1' }),
      },
    );
    expect(replayRes.status).toBeGreaterThanOrEqual(400);

    // XSS escaping check on GET /oauth/callback error reflection
    const xssStart = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ oauthProviderId: 'openai-codex' }),
    });
    const xssStartJson = (await xssStart.json()) as { state: string };
    const xssCb = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(xssStartJson.state)}&error=access_denied&error_description=${encodeURIComponent('<script>alert("xss")</script>&"')}`,
    );
    expect(xssCb.status).toBe(400);
    const xssHtml = await xssCb.text();
    expect(xssHtml).not.toContain('<script>alert("xss")</script>');
    expect(xssHtml).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');

    // 4. Anthropic Claude code#state split parsing + preserves existing defaultRoute
    const claudeStart = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ oauthProviderId: 'anthropic-claude' }),
    });
    const claudeStartJson = (await claudeStart.json()) as { sessionId: string; state: string };
    const claudeComplete = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        sessionId: claudeStartJson.sessionId,
        code: `claude-auth-code#${claudeStartJson.state}`,
      }),
    });
    expect(claudeComplete.status).toBe(200);
    const claudeDone = (await claudeComplete.json()) as {
      providerId: string;
      account: { id: string; accountLabel: string };
      profilesCreated: Array<{ id: string; model: string }>;
    };
    expect(claudeDone.profilesCreated.some((p) => p.model === 'claude-sonnet-4-6')).toBe(true);
    expect(tokenRequests.some((r) => r.headers['anthropic-beta'] === 'oauth-2025-04-20' && r.headers['content-type'] === 'application/json')).toBe(true);

    // 5. Secret redaction across all non-secret APIs & backup export
    const adminModelText = await (await fetch(`${server.url}/admin/api/model`, { headers: { Cookie: adminCookie } })).text();
    const localModelText = await (await fetch(`${server.url}/local/model`, { headers: { Authorization: `Bearer ${adminToken}` } })).text();
    const summaryText = await (await fetch(`${server.url}/local/model/summary`, { headers: { Authorization: `Bearer ${memberToken}` } })).text();
    const accountsText = await (await fetch(`${server.url}/admin/api/model/oauth/accounts`, { headers: { Cookie: adminCookie } })).text();
    const backupText = await (await fetch(`${server.url}/admin/api/backup/export?includeCredentials=0`, { headers: { Cookie: adminCookie } })).text();

    for (const txt of [adminModelText, localModelText, summaryText, accountsText, backupText]) {
      expect(txt).not.toContain('oa-access-secret-1');
      expect(txt).not.toContain('oa-refresh-secret-1');
      expect(txt).not.toContain('super-client-secret-999');
    }

    // Verify sanitizeModelConfig preserves OAuth fields and real key detection is active
    const modelJson = JSON.parse(adminModelText) as { config: { providers: Array<{ id: string; apiFormat: string; authType?: string; oauthAccountId?: string }> } };
    const customProv = modelJson.config.providers.find((p) => p.id === 'prov-custom-oa')!;
    expect(customProv.apiFormat).toBe('openai');
    expect(customProv.authType).toBe('oauth');
    expect(customProv.oauthAccountId).toBeTruthy();

    expect(server.router.hasRealConfiguredKey()).toBe(true);
    expect(server.kernel.isDemoLlmMode()).toBe(false);

    // Backup import into fresh server with missing OAuth account marks oauthStatus: 'expired' cleanly
    const backupObj = JSON.parse(backupText) as Record<string, unknown>;
    const fresh = await setupServer();
    const impRes = await fetch(`${fresh.server.url}/admin/api/backup/import`, {
      method: 'POST',
      headers: fresh.adminHeaders,
      body: JSON.stringify(backupObj),
    });
    expect(impRes.status).toBe(200);
    const freshModel = (await (await fetch(`${fresh.server.url}/admin/api/model`, { headers: { Cookie: fresh.adminCookie } })).json()) as {
      config: { providers: Array<{ id: string; oauthStatus?: string }> };
    };
    expect(freshModel.config.providers.find((p) => p.id === 'prov-custom-oa')?.oauthStatus).toBe('expired');
  });

  it('supports RFC 8628 Device Code polling, Copilot exchange, concurrent refresh lock, Anthropic OAuth headers, and 401 retry', async () => {
    let devicePollCount = 0;
    let copilotExchanges = 0;
    let refreshCalls = 0;
    let anthropicCalls = 0;
    let modelsSyncHeaders: Record<string, string> = {};

    const fetchMock: FetchLike = async (url, init) => {
      const hdrs: Record<string, string> = {};
      if (init.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          hdrs[k.toLowerCase()] = v;
        }
      }

      if (url === 'https://github.com/login/device/code') {
        return new Response(
          JSON.stringify({
            device_code: 'gh-dev-code-1',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://github.com/login/oauth/access_token') {
        devicePollCount += 1;
        if (devicePollCount === 1) {
          return new Response(JSON.stringify({ error: 'authorization_pending' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({ access_token: 'gho_github_token_1', token_type: 'bearer' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://api.github.com/copilot_internal/v2/token') {
        copilotExchanges += 1;
        return new Response(
          JSON.stringify({ token: `copilot_runtime_tok_${copilotExchanges}`, expires_at: Math.floor(Date.now() / 1000) + 1800 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://console.anthropic.com/v1/oauth/token') {
        const bodyStr = String(init.body ?? '');
        const bodyJson = JSON.parse(bodyStr) as { grant_type?: string };
        if (bodyJson.grant_type === 'refresh_token') {
          refreshCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          return new Response(
            JSON.stringify({
              access_token: `ant_fresh_tok_${refreshCalls}`,
              refresh_token: `ant_refresh_${refreshCalls}`,
              expires_in: 3600,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            access_token: 'ant_stale_tok_0',
            refresh_token: 'ant_refresh_0',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://api.anthropic.com/v1/models') {
        modelsSyncHeaders = hdrs;
        return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === 'https://api.anthropic.com/v1/messages') {
        anthropicCalls += 1;
        expect(hdrs['x-api-key']).toBeUndefined();
        expect(hdrs['anthropic-beta']).toBe('oauth-2025-04-20');
        if (hdrs.authorization === 'Bearer ant_stale_tok_0') {
          return new Response(JSON.stringify({ error: { message: 'token expired' } }), { status: 401 });
        }
        const sse =
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Refreshed OAuth Reply' } })}\n\n` +
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } })}\n\n` +
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`;
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }

      throw new Error(`unexpected fetch: ${url}`);
    };

    const { server, adminHeaders } = await setupServer({ fetchImpl: fetchMock });

    // 1. Direct Anthropic provider OAuth header unit check
    const antProv = createAnthropicProvider(
      { id: 'ant', name: 'Ant', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'ant_tok_direct', authMode: 'oauth' },
      async (u, init) => {
        const h = init.headers as Record<string, string>;
        expect(h['x-api-key']).toBeUndefined();
        expect(h.Authorization).toBe('Bearer ant_tok_direct');
        expect(h['anthropic-beta']).toBe('oauth-2025-04-20');
        const sse =
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } })}\n\n` +
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`;
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      },
    );
    let directText = '';
    for await (const ev of antProv.stream({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] })) {
      if (ev.type === 'text') directText += ev.delta;
    }
    expect(directText).toBe('OK');

    // 2. GitHub Copilot Device Flow + non-blocking poll
    const devStart = await (
      await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ oauthProviderId: 'github-copilot' }),
      })
    ).json() as { sessionId: string; flow: string; userCode: string };
    expect(devStart.flow).toBe('device');
    expect(devStart.userCode).toBe('ABCD-1234');

    const poll1 = await (
      await fetch(`${server.url}/admin/api/model/oauth/sessions/${devStart.sessionId}`, { headers: { Cookie: adminHeaders.Cookie } })
    ).json() as { status: string };
    expect(poll1.status).toBe('pending');

    const poll2 = await (
      await fetch(`${server.url}/admin/api/model/oauth/sessions/${devStart.sessionId}`, { headers: { Cookie: adminHeaders.Cookie } })
    ).json() as { status: string; account: { id: string } };
    expect(poll2.status).toBe('completed');
    expect(copilotExchanges).toBe(1);
    expect(await server.modelOAuth.resolveAccessToken(poll2.account.id)).toBe('copilot_runtime_tok_1');

    // 3. Anthropic OAuth + syncCatalog headers + 401 forced refresh + retry + concurrent refresh serialization
    const antStart = await (
      await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ oauthProviderId: 'anthropic-claude' }),
      })
    ).json() as { sessionId: string; state: string };
    const antDone = await (
      await fetch(`${server.url}/admin/api/model/oauth/complete`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ sessionId: antStart.sessionId, code: `ant-code#${antStart.state}` }),
      })
    ).json() as { providerId: string; account: { id: string }; profilesCreated: Array<{ id: string }> };

    const syncRes = await server.router.syncCatalog({ providerId: antDone.providerId });
    expect(syncRes.ok).toBe(true);
    expect(modelsSyncHeaders['x-api-key']).toBeUndefined();
    expect(modelsSyncHeaders['anthropic-beta']).toBe('oauth-2025-04-20');
    expect(modelsSyncHeaders.authorization).toBe('Bearer ant_stale_tok_0');

    // Concurrent resolveAccessToken({ forceRefresh: true }) shares ONE HTTP refresh call
    const [t1, t2, t3] = await Promise.all([
      server.modelOAuth.resolveAccessToken(antDone.account.id, { forceRefresh: true }),
      server.modelOAuth.resolveAccessToken(antDone.account.id, { forceRefresh: true }),
      server.modelOAuth.resolveAccessToken(antDone.account.id, { forceRefresh: true }),
    ]);
    expect(refreshCalls).toBe(1);
    expect(t1).toBe('ant_fresh_tok_1');
    expect(t2).toBe('ant_fresh_tok_1');
    expect(t3).toBe('ant_fresh_tok_1');

    // Force token back to stale in DB to verify 401 -> forceRefresh -> retry once inside streamWithFallback()
    const { encryptVaultSecret } = await import('../src/util/vault-crypto.js');
    server.db.db
      .prepare('UPDATE model_oauth_accounts SET access_token_enc = ? WHERE id = ?')
      .run(JSON.stringify(encryptVaultSecret(server.db.dataDir, 'ant_stale_tok_0')), antDone.account.id);

    const streamProfile = antDone.profilesCreated[0]!;
    server.db.mutateModelConfig((cfg) => {
      cfg.defaultRoute = { profileId: streamProfile.id, effort: 'default', fallbacks: [] };
      return { config: cfg };
    });

    let streamed = '';
    for await (const { event } of server.router.streamWithFallback('main', {
      messages: [{ role: 'user', content: 'hello' }],
    })) {
      if (event.type === 'text') streamed += event.delta;
    }
    expect(streamed).toBe('Refreshed OAuth Reply');
    expect(anthropicCalls).toBe(2);
    expect(refreshCalls).toBe(2);

    // sanitizeModelConfig preserves OAuth fields
    const sanitized = sanitizeModelConfig(server.db.getModelConfigRow().config);
    const sanAnt = sanitized.providers.find((p) => p.id === antDone.providerId)!;
    expect(sanAnt.authType).toBe('oauth');
    expect(sanAnt.oauthAccountId).toBe(antDone.account.id);
    expect(sanAnt.oauthStatus).toBe('connected');
  });

  it('supports unified in-process hot-reload (unchanged PID, voice.json cache invalidation, scoped pinnedCandidate clearing, and SSE model-config)', async () => {
    const { dir, server, adminCookie, adminHeaders, adminToken } = await setupServer({ forceDemoLlm: true });

    // /health exposes { ok, initialized, version, fullVersion, bootId }
    const health = (await (await fetch(`${server.url}/health`)).json()) as Record<string, unknown>;
    expect(health).toMatchObject({ ok: true, initialized: true });

    const diag1 = (await (await fetch(`${server.url}/admin/api/diagnostics`, { headers: { Cookie: adminCookie } })).json()) as {
      pid: number;
      uptimeSec: number;
      demoLlm: boolean;
    };
    expect(diag1.pid).toBe(process.pid);
    expect(typeof diag1.uptimeSec).toBe('number');
    expect(diag1.demoLlm).toBe(true);

    // Connect SSE listener before hot-reload
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${server.url}/events?channels=model-config,host-settings`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: sseAbort.signal,
    });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const pumpSse = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted at end
      }
    })();

    // Write voice.json, read it once (cached), then update voice.json and call POST /admin/api/reload { scope: 'media' }
    const voicePath = path.join(dir, 'voice.json');
    fs.writeFileSync(
      voicePath,
      JSON.stringify({ enabled: true, selection: { enabled: true, candidates: [{ id: 'v1', name: 'Voice One' }] } }),
    );
    const optsBefore = await (await fetch(`${server.url}/local/voice/options`, { headers: { Authorization: `Bearer ${adminToken}` } })).json() as {
      voices: Array<{ id: string }>;
    };
    expect(optsBefore.voices.map((v) => v.id)).toEqual(['v1']);

    fs.writeFileSync(
      voicePath,
      JSON.stringify({ enabled: true, selection: { enabled: true, candidates: [{ id: 'v2', name: 'Voice Two' }] } }),
    );
    const reloadRes = await fetch(`${server.url}/admin/api/reload`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ scope: 'all' }),
    });
    expect(reloadRes.status).toBe(200);
    const reloadJson = (await reloadRes.json()) as { ok: boolean; pid: number; uptimeSec: number };
    expect(reloadJson.ok).toBe(true);
    expect(reloadJson.pid).toBe(diag1.pid);
    expect(reloadJson.uptimeSec).toBeGreaterThanOrEqual(diag1.uptimeSec);

    const optsAfter = await (await fetch(`${server.url}/local/voice/options`, { headers: { Authorization: `Bearer ${adminToken}` } })).json() as {
      voices: Array<{ id: string }>;
    };
    expect(optsAfter.voices.map((v) => v.id)).toEqual(['v2']);

    await new Promise((r) => setTimeout(r, 80));
    expect(sseBuf).toContain('model-config');
    expect(sseBuf).toContain('host-settings');
    sseAbort.abort();
    await pumpSse;

    // Scoped reloadFromDb({ agentId }) only clears that bot's pinnedCandidate, leaving other bots & cooldowns intact
    const routerAny = server.router as unknown as {
      pinnedCandidate: Map<string, { profileId: string; primaryProfileId: string; expiresAtMs: number }>;
      providerCooldownUntil: Map<string, number>;
    };
    routerAny.pinnedCandidate.set('bot-a:chat', { profileId: 'prof-demo', primaryProfileId: 'prof-demo', expiresAtMs: Date.now() + 60_000 });
    routerAny.pinnedCandidate.set('bot-b:chat', { profileId: 'prof-demo', primaryProfileId: 'prof-demo', expiresAtMs: Date.now() + 60_000 });
    routerAny.providerCooldownUntil.set('prov-x', Date.now() + 60_000);

    server.router.reloadFromDb({ agentId: 'bot-b' });
    expect(routerAny.pinnedCandidate.has('bot-b:chat')).toBe(false);
    expect(routerAny.pinnedCandidate.has('bot-a:chat')).toBe(true);
    expect(routerAny.providerCooldownUntil.has('prov-x')).toBe(true);
  });

  it('switches idle bot model immediately while another bot is busy, snapshots busy bot turn route, and enforces role/group guards', async () => {
    let releaseBotATool!: () => void;
    const botAToolGate = new Promise<void>((r) => {
      releaseBotATool = r;
    });
    const requestsSeen: Array<{ botId: string; model: string }> = [];
    let botAStep = 0;

    const fetchMock: FetchLike = async (url, init) => {
      if (url.endsWith('/chat/completions')) {
        const body = JSON.parse(String(init.body ?? '{}')) as { model: string; messages: Array<{ role: string; content: string }> };
        const hasToolResult = body.messages.some((m) => m.role === 'tool');
        if (body.model === 'model-a') {
          requestsSeen.push({ botId: 'bot-a', model: body.model });
          botAStep += 1;
          if (!hasToolResult) {
            // Emit a tool call on step 0 to keep Bot A mid-turn across steps!
            const sse =
              `data: ${JSON.stringify({
                choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'list_library_files', arguments: '{}' } }] } }],
              })}\n\n` +
              `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n` +
              'data: [DONE]\n\n';
            return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
          }
          return makeSseTextResponse('Bot A finished with model-a');
        }
        requestsSeen.push({ botId: 'bot-b', model: body.model });
        return makeSseTextResponse(`Reply from ${body.model}`);
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const { server, adminToken, memberToken, memberId } = await setupServer({ forceDemoLlm: false, fetchImpl: fetchMock });
    const adminUser = server.db.getUserByUsername('admin')!;

    // Seed two real OpenAI-compatible profiles: model-a and model-b
    await fetch(`${server.url}/local/model`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        providers: [
          { id: 'prov-1', name: 'MockLLM', apiFormat: 'openai', baseUrl: 'https://mock.llm.local/v1', apiKey: 'sk-mock-secret' },
        ],
        profiles: [
          { id: 'prof-a', name: 'Model A', providerId: 'prov-1', model: 'model-a', efforts: ['default', 'low', 'medium', 'high'] },
          { id: 'prof-b', name: 'Model B', providerId: 'prov-1', model: 'model-b', efforts: ['default', 'low', 'medium', 'high'] },
        ],
        defaultRoute: { profileId: 'prof-a', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      }),
    });

    // Create Bot A (admin), Bot B (admin), Group G (admin), and Member Bot M (member)
    const now = Date.now();
    for (const [id, owner, isGroup] of [
      ['bot-a', adminUser.id, false],
      ['bot-b', adminUser.id, false],
      ['group-g', adminUser.id, true],
      ['bot-m', memberId, false],
    ] as const) {
      server.db.insertAgent({
        id,
        ownerUserId: owner,
        name: id,
        title: id,
        description: '',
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
        isGroup,
        voice: {},
        createdAtMs: now,
        updatedAtMs: now,
      });
    }

    // Member can read /local/model/summary (zero secrets, canEditDefaultRoute=false), cannot call /local/model or /local/model/default-route
    const memSummary = await fetch(`${server.url}/local/model/summary`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memSummary.status).toBe(200);
    const memSumText = await memSummary.text();
    expect(memSumText).not.toContain('sk-mock-secret');
    const memSumJson = JSON.parse(memSumText) as { ok: boolean; canEditDefaultRoute: boolean; profiles: Array<{ id: string }> };
    expect(memSumJson.ok).toBe(true);
    expect(memSumJson.canEditDefaultRoute).toBe(false);
    expect(memSumJson.profiles.length).toBe(2);

    expect((await fetch(`${server.url}/local/model`, { headers: { Authorization: `Bearer ${memberToken}` } })).status).toBe(403);
    expect(
      (
        await fetch(`${server.url}/local/model/default-route`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ profileId: 'prof-b' }),
        })
      ).status,
    ).toBe(403);

    // Group agent rejects per-bot model switch with 400
    const grpSwitch = await fetch(`${server.url}/local/agents/group-g/model`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'prof-b' }),
    });
    expect(grpSwitch.status).toBe(400);

    // Pause Bot A during its tool execution so Bot A stays busy across steps
    const origExecute = server.kernel.tools.execute.bind(server.kernel.tools);
    server.kernel.tools.execute = async (agentId, userId, name, args, ctx) => {
      if (agentId === 'bot-a') {
        await botAToolGate;
      }
      return origExecute(agentId, userId, name, args, ctx);
    };

    server.kernel.sendPrompt({
      agentId: 'bot-a',
      userId: adminUser.id,
      clientNonce: uuid(),
      prompt: 'Run tool on bot A',
    });

    // Wait until Bot A is inside step 0 tool call
    for (let i = 0; i < 40 && botAStep === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(server.kernel.isAgentBusy('bot-a')).toBe(true);
    expect(server.kernel.isAgentBusy('bot-b')).toBe(false);

    // Switch idle Bot B to prof-b while Bot A is busy -> immediate!
    const t0 = Date.now();
    const switchB = await fetch(`${server.url}/local/agents/bot-b/model`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'prof-b', effort: 'high' }),
    });
    const elapsedMs = Date.now() - t0;
    expect(switchB.status).toBe(200);
    expect(elapsedMs).toBeLessThan(200);
    const switchBJson = (await switchB.json()) as { applied: string; wasBusy: boolean; route: { profileId: string; effort: string } };
    expect(switchBJson.applied).toBe('immediate');
    expect(switchBJson.wasBusy).toBe(false);
    expect(switchBJson.route).toEqual({ profileId: 'prof-b', effort: 'high', fallbacks: [] });

    // Send prompt to Bot B while Bot A is STILL busy -> Bot B completes immediately with model-b!
    server.kernel.sendPrompt({
      agentId: 'bot-b',
      userId: adminUser.id,
      clientNonce: uuid(),
      prompt: 'Hello Bot B',
    });
    await server.kernel.drainAgent('bot-b');
    expect(requestsSeen.some((r) => r.botId === 'bot-b' && r.model === 'model-b')).toBe(true);

    // Switch busy Bot A to prof-b mid-turn -> applied: 'next_turn', wasBusy: true
    const switchA = await fetch(`${server.url}/local/agents/bot-a/model`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'prof-b', effort: 'medium' }),
    });
    expect(switchA.status).toBe(200);
    const switchAJson = (await switchA.json()) as { applied: string; wasBusy: boolean };
    expect(switchAJson.applied).toBe('next_turn');
    expect(switchAJson.wasBusy).toBe(true);

    // Release Bot A tool -> step 1 of Bot A's active turn MUST still use snapshotted model-a!
    releaseBotATool();
    await server.kernel.drainAgent('bot-a');
    expect(requestsSeen.filter((r) => r.botId === 'bot-a').every((r) => r.model === 'model-a')).toBe(true);

    // Member can switch their own bot via RPC setBotModelRoute
    const rpcSwitch = await fetch(`${server.url}/api/setBotModelRoute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'bot-m', profileId: 'prof-b', effort: 'low' }),
    });
    expect(rpcSwitch.status).toBe(200);
    expect(((await rpcSwitch.json()) as { applied: string }).applied).toBe('immediate');

    // Admin can switch defaultRoute via POST /local/model/default-route
    const defRouteRes = await fetch(`${server.url}/local/model/default-route`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'prof-b', effort: 'medium' }),
    });
    expect(defRouteRes.status).toBe(200);
    expect(((await defRouteRes.json()) as { defaultRoute: { profileId: string; effort: string } }).defaultRoute).toEqual({
      profileId: 'prof-b',
      effort: 'medium',
      fallbacks: [],
    });
  });

  it('requires agentId on POST /local/webhooks and serves Option C ROKBOT_FAVICON_SVG on /favicon.* and /web/favicon.*', async () => {
    const webDist = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-webdist-m1-'));
    cleanups.push({ dir: webDist });
    fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><body>SPA</body></html>');

    const { server, adminToken } = await setupServer({ forceDemoLlm: true, webDistDir: webDist });

    // POST /local/webhooks requires non-empty agentId
    const badWh = await fetch(`${server.url}/local/webhooks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Global Not Allowed', targetUrl: 'https://example.com/hook' }),
    });
    expect(badWh.status).toBe(400);

    // /favicon.svg, /favicon.ico, /web/favicon.svg, /web/favicon.ico all serve ROKBOT_FAVICON_SVG (not SPA index.html)
    for (const p of ['/favicon.svg', '/favicon.ico', '/web/favicon.svg', '/web/favicon.ico']) {
      const res = await fetch(`${server.url}${p}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('image/svg+xml');
      const body = await res.text();
      expect(body).toBe(ROKBOT_FAVICON_SVG);
    }
  });

  it('allows LAN http redirectUri for PKCE & ignores redirectUri on Device flow, handles Copilot exchange failures cleanly, and scrubs session secrets', async () => {
    const fetchMock: FetchLike = async (url) => {
      const u = String(url);
      if (u === 'https://github.com/login/device/code') {
        return new Response(
          JSON.stringify({
            device_code: 'dev-fail-1',
            user_code: 'FAIL-0001',
            verification_uri: 'https://github.com/login/device',
            expires_in: 600,
            interval: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u === 'https://github.com/login/oauth/access_token') {
        return new Response(JSON.stringify({ access_token: 'gho_raw_tok', token_type: 'bearer' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === 'https://api.github.com/copilot_internal/v2/token') {
        return new Response(JSON.stringify({ message: 'Copilot license unavailable' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === 'https://auth.openai.com/oauth/token') {
        return new Response(JSON.stringify({ access_token: 'tok-lan-1', refresh_token: 'ref-lan-1', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${u}`);
    };

    const { server, adminCookie } = await setupServer({ fetchImpl: fetchMock });

    // 1. PKCE start with ROKBOT_PUBLIC_URL=http://192.168.31.169:18990 (LAN HTTP deps.origin) succeeds
    const prevPublicUrl = process.env.ROKBOT_PUBLIC_URL;
    process.env.ROKBOT_PUBLIC_URL = 'http://192.168.31.169:18990';
    let lanStart: { sessionId: string; redirectUri: string; state: string };
    try {
      const lanStartRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'Content-Type': 'application/json',
          'x-rokbot-csrf': '1',
        },
        body: JSON.stringify({ oauthProviderId: 'openai-codex', clientSecret: 'my-secret-123' }),
      });
      expect(lanStartRes.status).toBe(200);
      lanStart = (await lanStartRes.json()) as { sessionId: string; redirectUri: string; state: string };
      expect(lanStart.redirectUri).toBe('http://localhost:1455/auth/callback');
    } finally {
      if (prevPublicUrl === undefined) delete process.env.ROKBOT_PUBLIC_URL;
      else process.env.ROKBOT_PUBLIC_URL = prevPublicUrl;
    }

    // SSRF guard still blocks metadata/link-local/javascript redirectUri and non-loopback http authUrl
    for (const badRedirect of ['javascript:alert(1)', 'http://169.254.169.254/cb', 'http://[fe80::1]/cb', 'http://0.0.0.0/cb']) {
      const badRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
        body: JSON.stringify({ oauthProviderId: 'openai-codex', redirectUri: badRedirect }),
      });
      expect(badRes.status).toBe(400);
    }
    const badAuthRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        oauthProviderId: 'custom-oauth',
        baseUrl: 'https://api.example.com/v1',
        authUrl: 'http://192.168.31.169:8080/oauth/authorize',
        tokenUrl: 'https://api.example.com/oauth/token',
        clientId: 'cid-1',
      }),
    });
    expect(badAuthRes.status).toBe(400);

    // Complete PKCE session and verify code_verifier & client_secret_enc are scrubbed in SQLite
    const compRes = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ state: lanStart.state, code: 'ok-code' }),
    });
    expect(compRes.status).toBe(200);
    const scrubbedRow = server.db.db
      .prepare('SELECT status, code_verifier, client_secret_enc, device_code FROM model_oauth_sessions WHERE session_id = ?')
      .get(lanStart.sessionId) as {
        status: string;
        code_verifier: string | null;
        client_secret_enc: string | null;
        device_code: string | null;
      };
    expect(scrubbedRow.status).toBe('completed');
    expect(scrubbedRow.code_verifier).toBeNull();
    expect(scrubbedRow.client_secret_enc).toBeNull();
    expect(scrubbedRow.device_code).toBeNull();

    // 2. Device code flow succeeds even with LAN HTTP origin / odd redirectUri, and Copilot exchange failure moves status to 'failed' (not stuck in 'exchanging')
    const devStartRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'Content-Type': 'application/json',
        'x-rokbot-csrf': '1',
        'x-forwarded-proto': 'http',
        'x-forwarded-host': '192.168.31.169:18990',
      },
      body: JSON.stringify({ oauthProviderId: 'github-copilot', redirectUri: 'not-used-in-device' }),
    });
    expect(devStartRes.status).toBe(200);
    const devStart = (await devStartRes.json()) as { sessionId: string };

    const devPollRes = await fetch(`${server.url}/admin/api/model/oauth/sessions/${devStart.sessionId}`, {
      headers: { Cookie: adminCookie },
    });
    expect(devPollRes.status).toBe(200);
    const devPollJson = (await devPollRes.json()) as { status: string; error?: string };
    expect(devPollJson.status).toBe('failed');
    expect(devPollJson.error).toContain('Copilot token exchange failed');

    const devRow = server.db.db
      .prepare('SELECT status, error, device_code FROM model_oauth_sessions WHERE session_id = ?')
      .get(devStart.sessionId) as { status: string; error: string | null; device_code: string | null };
    expect(devRow.status).toBe('failed');
    expect(devRow.error).toContain('Copilot token exchange failed');
    expect(devRow.device_code).toBeNull();
  });

  it('falls back to secondary candidate in streamWithFallback when primary OAuth account is missing or expired without refresh token', async () => {
    const fetchMock: FetchLike = async () =>
      new Response(
        'data: {"id":"1","choices":[{"delta":{"content":"fallback-ok"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );

    const { server } = await setupServer({ fetchImpl: fetchMock });

    server.db.mutateModelConfig(() => ({
      config: {
        version: 1,
        providers: [
          {
            id: 'prov-oauth-broken',
            name: 'Broken OAuth',
            apiFormat: 'openai',
            baseUrl: 'https://api.example.com/v1',
            authType: 'oauth',
            oauthProviderId: 'openai-codex',
            oauthAccountId: 'moauth_missing_account',
            oauthStatus: 'expired',
          },
          {
            id: 'prov-fallback',
            name: 'Healthy Fallback',
            apiFormat: 'openai',
            baseUrl: 'https://fallback.example.com/v1',
            apiKey: 'sk-fallback',
          },
        ],
        profiles: [
          {
            id: 'prof-oauth-broken',
            name: 'Broken Primary',
            providerId: 'prov-oauth-broken',
            model: 'gpt-broken',
            efforts: ['default'],
            contextWindowTokens: 128_000,
            summaryThresholdTokens: 96_000,
          },
          {
            id: 'prof-fallback',
            name: 'Healthy Fallback',
            providerId: 'prov-fallback',
            model: 'gpt-fallback',
            efforts: ['default'],
            contextWindowTokens: 128_000,
            summaryThresholdTokens: 96_000,
          },
        ],
        defaultRoute: {
          profileId: 'prof-oauth-broken',
          effort: 'default',
          fallbacks: [{ profileId: 'prof-fallback', effort: 'default' }],
        },
        botRoutes: {},
        scenarioRoutes: {},
      },
    }));
    server.kernel.router.reloadFromDb();

    let collected = '';
    let chosenProfile = '';
    for await (const chunk of server.kernel.router.streamWithFallback('agent-main', {
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      chosenProfile = chunk.candidate.profileId;
      if (chunk.event.type === 'text') collected += chunk.event.delta;
    }

    expect(chosenProfile).toBe('prof-fallback');
    expect(collected).toBe('fallback-ok');
  });

  it('serves relative Vite assets and root icons requested under deep /web/* SPA routes while keeping HTML fallback for SPA pages', async () => {
    const webDist = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-webdist-deep-'));
    cleanups.push({ dir: webDist });
    fs.mkdirSync(path.join(webDist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><body>DEEP-SPA</body></html>');
    fs.writeFileSync(path.join(webDist, 'assets', 'index-abc12345.js'), 'console.log("rokbot-bundle");');
    fs.writeFileSync(path.join(webDist, 'assets', 'index-abc12345.css'), 'body { color: #111; }');
    fs.writeFileSync(path.join(webDist, 'rokbot-icon-192.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const { server } = await setupServer({ forceDemoLlm: true, webDistDir: webDist });

    const jsRes = await fetch(`${server.url}/web/chat/assets/index-abc12345.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('application/javascript');
    expect(await jsRes.text()).toBe('console.log("rokbot-bundle");');

    const cssRes = await fetch(`${server.url}/web/chat/main/thread/assets/index-abc12345.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('content-type')).toContain('text/css');
    expect(await cssRes.text()).toBe('body { color: #111; }');

    const iconRes = await fetch(`${server.url}/web/chat/rokbot-icon-192.png`);
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get('content-type')).toContain('image/png');

    const spaRes = await fetch(`${server.url}/web/chat/main`);
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get('content-type')).toContain('text/html');
    expect(await spaRes.text()).toContain('DEEP-SPA');

    const travRes = await fetch(`${server.url}/web/chat/assets/..%2f..%2fetc/passwd`);
    expect(travRes.status).toBe(403);
  });
});
