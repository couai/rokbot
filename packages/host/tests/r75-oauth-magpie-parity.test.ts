import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<{ server: HostServer; dir: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    await item.server.stop();
    fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

function makeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
}

async function setupAdmin(fetchImpl: FetchLike) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r75-oauth-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: false, fetchImpl });
  await server.start(false);
  const setupRes = await fetch(`${server.url}/admin/api/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'admin-password-123', displayName: 'Admin' }),
  });
  const adminCookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  cleanups.push({ server, dir });
  return { server, adminCookie, headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie } };
}

describe('Real Magpie / sub2api OAuth parity (r75)', () => {
  it('supports Codex, Claude, Gemini (default client w/o secret leak), Qwen PKCE device, and Copilot headers', async () => {
    const recorded: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
    const codexJwt = makeJwt({
      email: 'codex@rokbot.dev',
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-chatgpt-99' },
    });

    const fetchMock: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
      const body = typeof init?.body === 'string' ? init.body : '';
      recorded.push({ url, method: init?.method ?? 'GET', headers: hdrs, body });

      if (url === 'https://auth.openai.com/oauth/token') {
        return new Response(JSON.stringify({ access_token: codexJwt, refresh_token: 'rt-codex', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'https://chatgpt.com/backend-api/codex/responses') {
        return new Response(
          'data: {"type":"response.output_text.delta","delta":"hello codex"}\n\n' +
          'data: {"type":"response.completed","response":{"usage":{"input_tokens":4,"output_tokens":2}}}\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(
          JSON.stringify({
            access_token: 'ya29.gemini-tok',
            refresh_token: 'rt-gemini',
            id_token: makeJwt({ email: 'gemini@rokbot.dev' }),
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://chat.qwen.ai/api/v1/oauth2/device/code') {
        return new Response(
          JSON.stringify({
            device_code: 'qwen-dev-1',
            user_code: 'QWEN-888',
            verification_uri: 'https://chat.qwen.ai/authorize',
            expires_in: 600,
            interval: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://chat.qwen.ai/api/v1/oauth2/token') {
        return new Response(
          JSON.stringify({
            access_token: 'qwen-access-1',
            refresh_token: 'qwen-refresh-1',
            resource_url: 'portal.qwen.ai',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://github.com/login/device/code') {
        return new Response(
          JSON.stringify({
            device_code: 'gh-dev-1',
            user_code: 'GHCP-111',
            verification_uri: 'https://github.com/login/device',
            expires_in: 600,
            interval: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        return new Response(JSON.stringify({ access_token: 'gho_copilot_1', token_type: 'bearer' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'https://api.github.com/copilot_internal/v2/token') {
        return new Response(
          JSON.stringify({
            token: 'tid=copilot-rt-1',
            expires_at: Math.floor(Date.now() / 1000) + 1800,
            endpoints: { api: 'https://api.individual.githubcopilot.com' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api.individual.githubcopilot.com/chat/completions') {
        return new Response(
          'data: {"choices":[{"delta":{"content":"hi copilot"}}]}\n\n' +
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n' +
          'data: [DONE]\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      return new Response('unexpected', { status: 500 });
    };

    const { server, adminCookie, headers } = await setupAdmin(fetchMock);

    // 1. Catalog must NEVER leak secrets
    const catText = await (await fetch(`${server.url}/admin/api/model/oauth/catalog`, { headers: { Cookie: adminCookie } })).text();
    expect(catText).not.toContain('test-gemini-oauth-secret-xyz');
    expect(catText).not.toContain('defaultClientSecret');

    // 2. OpenAI Codex PKCE + loopback redirect + runtime Codex headers & store:false
    const codexStart = (await (
      await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ oauthProviderId: 'openai-codex' }),
      })
    ).json()) as { sessionId: string; state: string; redirectUri: string; authorizeUrl: string };
    expect(codexStart.redirectUri).toBe('http://localhost:1455/auth/callback');
    expect(codexStart.authorizeUrl).toContain('originator=codex_cli_rs');

    const codexDone = (await (
      await fetch(`${server.url}/admin/api/model/oauth/complete`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sessionId: codexStart.sessionId, code: 'cx-1', state: codexStart.state }),
      })
    ).json()) as { ok: boolean; profilesCreated: Array<{ id: string }> };
    expect(codexDone.ok).toBe(true);

    const codexTest = await server.router.testProfile(codexDone.profilesCreated[0]!.id);
    expect(codexTest.ok).toBe(true);
    const codexReq = recorded.find((r) => r.url === 'https://chatgpt.com/backend-api/codex/responses')!;
    expect(codexReq.headers.originator).toBe('codex_cli_rs');
    // Per yetone/magpie codex_request.go, OpenAI-Beta is omitted on HTTP requests
    expect(codexReq.headers['openai-beta']).toBeUndefined();
    expect(codexReq.headers['chatgpt-account-id']).toBe('acct-chatgpt-99');
    const codexBody = JSON.parse(codexReq.body) as Record<string, unknown>;
    expect(codexBody.store).toBe(false);
    expect(typeof codexBody.instructions).toBe('string');
    expect(codexBody.max_output_tokens).toBeUndefined();
    expect(codexBody.temperature).toBeUndefined();

    // 3. Anthropic Claude default callback redirectUri
    const claudeStart = (await (
      await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ oauthProviderId: 'anthropic-claude' }),
      })
    ).json()) as { redirectUri: string };
    expect(claudeStart.redirectUri).toBe('https://console.anthropic.com/oauth/code/callback');

    // 4. Google Gemini env-configured client_id + loopback redirect + client_secret sent on token exchange
    const prevGemId = process.env.ROKBOT_GEMINI_OAUTH_CLIENT_ID;
    const prevGemSecret = process.env.ROKBOT_GEMINI_OAUTH_CLIENT_SECRET;
    process.env.ROKBOT_GEMINI_OAUTH_CLIENT_ID = 'test-gemini-oauth-client.example';
    process.env.ROKBOT_GEMINI_OAUTH_CLIENT_SECRET = 'test-gemini-oauth-secret-xyz';
    try {
      const gemStart = (await (
        await fetch(`${server.url}/admin/api/model/oauth/start`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ oauthProviderId: 'google-gemini' }),
        })
      ).json()) as { sessionId: string; state: string; redirectUri: string; authorizeUrl: string };
      expect(gemStart.redirectUri).toBe('http://localhost:8085/oauth2callback');
      expect(gemStart.authorizeUrl).toContain('test-gemini-oauth-client.example');

      const gemDone = (await (
        await fetch(`${server.url}/admin/api/model/oauth/complete`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ sessionId: gemStart.sessionId, code: 'gem-1', state: gemStart.state }),
        })
      ).json()) as { ok: boolean; account: { accountLabel: string } };
      expect(gemDone.ok).toBe(true);
      expect(gemDone.account.accountLabel).toBe('gemini@rokbot.dev');
      const gemTokReq = recorded.find((r) => r.url === 'https://oauth2.googleapis.com/token')!;
      expect(gemTokReq.body).toContain('client_secret=test-gemini-oauth-secret-xyz');
    } finally {
      if (prevGemId === undefined) delete process.env.ROKBOT_GEMINI_OAUTH_CLIENT_ID;
      else process.env.ROKBOT_GEMINI_OAUTH_CLIENT_ID = prevGemId;
      if (prevGemSecret === undefined) delete process.env.ROKBOT_GEMINI_OAUTH_CLIENT_SECRET;
      else process.env.ROKBOT_GEMINI_OAUTH_CLIENT_SECRET = prevGemSecret;
    }

    // 5. Qwen Portal PKCE on device code flow + resource_url applied as baseUrl
    const qwenStart = (await (
      await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ oauthProviderId: 'qwen-portal' }),
      })
    ).json()) as { sessionId: string; flow: string };
    expect(qwenStart.flow).toBe('device');
    const qwenDevReq = recorded.find((r) => r.url === 'https://chat.qwen.ai/api/v1/oauth2/device/code')!;
    expect(qwenDevReq.body).toContain('code_challenge=');
    expect(qwenDevReq.body).toContain('code_challenge_method=S256');

    const qwenPoll = (await (
      await fetch(`${server.url}/admin/api/model/oauth/sessions/${qwenStart.sessionId}`, { headers: { Cookie: adminCookie } })
    ).json()) as { status: string; providerId: string };
    expect(qwenPoll.status).toBe('completed');
    const qwenTokReq = recorded.find((r) => r.url === 'https://chat.qwen.ai/api/v1/oauth2/token')!;
    expect(qwenTokReq.body).toContain('code_verifier=');

    // 6. GitHub Copilot endpoints.api + required editor headers at runtime
    const cpStart = (await (
      await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ oauthProviderId: 'github-copilot' }),
      })
    ).json()) as { sessionId: string };
    const cpPoll = (await (
      await fetch(`${server.url}/admin/api/model/oauth/sessions/${cpStart.sessionId}`, { headers: { Cookie: adminCookie } })
    ).json()) as { status: string; providerId: string };
    expect(cpPoll.status).toBe('completed');

    const modelRes = (await (await fetch(`${server.url}/admin/api/model`, { headers: { Cookie: adminCookie } })).json()) as {
      config: { providers: Array<{ id: string; baseUrl: string }>; profiles: Array<{ id: string; providerId: string }> };
    };
    expect(modelRes.config.providers.find((p) => p.id === cpPoll.providerId)?.baseUrl).toBe('https://api.individual.githubcopilot.com');
    const cpProfile = modelRes.config.profiles.find((p) => p.providerId === cpPoll.providerId)!;
    const cpTest = await server.router.testProfile(cpProfile.id);
    expect(cpTest.ok).toBe(true);
    const cpChatReq = recorded.find((r) => r.url === 'https://api.individual.githubcopilot.com/chat/completions')!;
    expect(cpChatReq.headers['copilot-integration-id']).toBe('vscode-chat');
    expect(cpChatReq.headers['editor-version']).toMatch(/^vscode\//);
  });
});
