import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateOAuthRedirectUri, validateOAuthUrl } from '../src/kernel/oauth-providers.js';
import type { ChatMessage, FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function setupServer(opts: { fetchImpl?: FetchLike; webDistDir?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-challenger-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: false,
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
    { deviceName: 'AdminMac', platform: 'desktop', clientDeviceId: 'chal-adm', username: 'admin', password: 'admin-password-1' },
    server.url,
  );
  cleanups.push({ server, dir });
  return {
    dir,
    server,
    adminCookie,
    adminToken: adminLogin.token,
    adminHeaders: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
  };
}

function makeOpenAiSse(text: string, toolCall?: { id: string; name: string; args: Record<string, unknown> }): Response {
  const chunks: string[] = [];
  if (toolCall) {
    chunks.push(
      `data: ${JSON.stringify({
        id: 'chatcmpl-tc',
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: toolCall.id,
                  type: 'function',
                  function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) },
                },
              ],
            },
          },
        ],
      })}\n\n`,
    );
    chunks.push(
      `data: ${JSON.stringify({ id: 'chatcmpl-tc', choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
    );
  } else {
    chunks.push(`data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ delta: { content: text } }] })}\n\n`);
    chunks.push(
      `data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
    );
  }
  chunks.push('data: [DONE]\n\n');
  return new Response(chunks.join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('Gate 2 Empirical Challenger R1 Probes', () => {
  it('1a-base. Probes standard SSRF edge cases (IPv6 mapped, octal/dec/hex, uppercase HTTP, localhost.evil.com, userinfo)', () => {
    expect(() => validateOAuthUrl('HTTP://127.0.0.1:8080/token')).not.toThrow();
    expect(() => validateOAuthUrl('HTTP://localhost:8080/token')).not.toThrow();
    expect(() => validateOAuthUrl('HTTP://evil.com/token')).toThrow();

    expect(() => validateOAuthUrl('https://user:pass@evil.com/token')).toThrow();
    expect(() => validateOAuthUrl('http://user:pass@127.0.0.1/token')).toThrow();
    expect(() => validateOAuthRedirectUri('https://user:pass@evil.com/cb')).toThrow();
    expect(() => validateOAuthRedirectUri('http://user:pass@127.0.0.1/cb')).toThrow();

    expect(() => validateOAuthUrl('http://localhost.evil.com/token')).toThrow();
    expect(() => validateOAuthUrl('https://localhost.evil.com/token')).not.toThrow();

    expect(() => validateOAuthUrl('http://[::ffff:127.0.0.1]/token')).toThrow();
    expect(() => validateOAuthUrl('https://[::ffff:127.0.0.1]/token')).toThrow();
    expect(() => validateOAuthUrl('http://[::ffff:169.254.169.254]/token')).toThrow();
    expect(() => validateOAuthUrl('https://[::ffff:169.254.169.254]/token')).toThrow();
    expect(() => validateOAuthRedirectUri('http://[::ffff:169.254.169.254]/cb')).toThrow();
    expect(() => validateOAuthRedirectUri('http://[::ffff:a9fe:a9fe]/cb')).toThrow();

    expect(() => validateOAuthUrl('http://0251.0376.0251.0376/token')).toThrow();
    expect(() => validateOAuthUrl('https://0251.0376.0251.0376/token')).toThrow();
    expect(() => validateOAuthUrl('https://2852039166/token')).toThrow();
    expect(() => validateOAuthUrl('https://0xa9fea9fe/token')).toThrow();
    expect(() => validateOAuthRedirectUri('http://0251.0376.0251.0376/cb')).toThrow();
    expect(() => validateOAuthRedirectUri('http://2852039166/cb')).toThrow();
    expect(() => validateOAuthRedirectUri('http://0xa9fea9fe/cb')).toThrow();
  });

  it('1a-bug-trailing-dot. Regression: OAuth SSRF guard must strip trailing dots on metadata/.internal/.local hosts', () => {
    expect(() => validateOAuthUrl('https://metadata.google.internal./token')).toThrow();
    expect(() => validateOAuthUrl('https://metadata./token')).toThrow();
    expect(() => validateOAuthUrl('https://secret.internal./token')).toThrow();
    expect(() => validateOAuthUrl('https://printer.local./token')).toThrow();
    expect(() => validateOAuthRedirectUri('http://metadata.google.internal./cb')).toThrow();
    expect(() => validateOAuthRedirectUri('http://metadata./cb')).toThrow();
  });

  it('1b-race-xss. Probes Anthropic mismatched code#state, concurrent /oauth/callback race (10x), and XSS escaping', async () => {
    let exchangeCalls = 0;
    const fetchMock: FetchLike = async (url) => {
      if (url.includes('/oauth/token')) {
        exchangeCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return new Response(
          JSON.stringify({
            access_token: `tok-${exchangeCalls}`,
            refresh_token: 'rt-1',
            expires_in: 3600,
            email: 'attacker"><script>alert(1)</script>@evil.com',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    const { server, adminHeaders } = await setupServer({ fetchImpl: fetchMock });

    const s1 = (await (
      await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ oauthProviderId: 'anthropic-claude' }),
      })
    ).json()) as { sessionId: string; state: string };

    const mismatchRes = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ sessionId: s1.sessionId, code: 'mycode#wrongstate' }),
    });
    expect(mismatchRes.status).toBe(400);

    const mismatch2Res = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ sessionId: s1.sessionId, state: s1.state, code: 'mycode#wrongstate' }),
    });
    expect(mismatch2Res.status).toBe(400);

    // Concurrent GET /oauth/callback race with same state: only ONE request wins!
    const s2 = (await (
      await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          oauthProviderId: 'openai-codex',
          providerId: 'prov-race"><script>alert(9)</script>',
        }),
      })
    ).json()) as { sessionId: string; state: string };

    const raceResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${server.url}/oauth/callback?state=${encodeURIComponent(s2.state)}&code=race-code`),
      ),
    );
    const statuses = raceResponses.map((r) => r.status);
    const bodies = await Promise.all(raceResponses.map((r) => r.text()));
    expect(statuses.filter((st) => st === 200).length).toBe(1);
    expect(statuses.filter((st) => st === 409).length).toBe(9);
    expect(exchangeCalls).toBe(1);

    const winIdx = statuses.indexOf(200);
    expect(bodies[winIdx]).not.toContain('<script>alert(1)</script>');
    expect(bodies[winIdx]).not.toContain('<script>alert(9)</script>');
    expect(bodies[winIdx]).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('1b-bug-code-hash-missing-state. Regression: Anthropic code# with empty/missing state after # must be rejected', async () => {
    const fetchMock: FetchLike = async () =>
      new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    const { server, adminHeaders } = await setupServer({ fetchImpl: fetchMock });

    const s1 = (await (
      await fetch(`${server.url}/admin/api/model/oauth/start`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ oauthProviderId: 'anthropic-claude' }),
      })
    ).json()) as { sessionId: string; state: string };

    // Malformed `code#` (trailing `#` with empty state) should fail 400 rather than consuming the session
    const emptyHashStateRes = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ sessionId: s1.sessionId, code: 'mycode#' }),
    });
    expect(emptyHashStateRes.status).toBe(400);
  });

  it('2. Probes 10 concurrent bot model writes + default-route write (zero lost updates), Busy/Idle bot isolation, and Prompt/Capability integrity', async () => {
    let botAStep = 0;
    let releaseBotAStep1!: () => void;
    const botAStep1Gate = new Promise<void>((resolve) => {
      releaseBotAStep1 = resolve;
    });
    let notifyBotAStep1Started!: () => void;
    const botAStep1Started = new Promise<void>((resolve) => {
      notifyBotAStep1Started = resolve;
    });

    const recordedRequests: Array<{ model: string; effort?: string; messages: ChatMessage[]; toolsCount: number }> = [];

    const fetchMock: FetchLike = async (url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        model: string;
        reasoning_effort?: string;
        messages?: ChatMessage[];
        tools?: unknown[];
      };
      recordedRequests.push({
        model: body.model,
        effort: body.reasoning_effort,
        messages: body.messages ?? [],
        toolsCount: Array.isArray(body.tools) ? body.tools.length : 0,
      });

      if (url.includes('bot-a-host')) {
        botAStep += 1;
        if (botAStep === 1) {
          notifyBotAStep1Started();
          await botAStep1Gate;
          return makeOpenAiSse('', {
            id: 'call-1',
            name: 'ListTrackedTasks',
            args: {},
          });
        }
        return makeOpenAiSse(`BotA finished step ${botAStep} on ${body.model}`);
      }
      return makeOpenAiSse(`BotB reply on ${body.model}`);
    };

    const { server, adminHeaders, adminToken } = await setupServer({ fetchImpl: fetchMock });
    const ownerId = server.db.listUsers()[0]!.id;

    // Configure 4 real profiles
    const putModelRes = await fetch(`${server.url}/admin/api/model`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        version: 1,
        providers: [
          { id: 'prov-a', name: 'Provider A', apiFormat: 'openai', baseUrl: 'https://bot-a-host.example.com/v1', apiKey: 'k-a' },
          { id: 'prov-b', name: 'Provider B', apiFormat: 'openai', baseUrl: 'https://bot-b-host.example.com/v1', apiKey: 'k-b' },
        ],
        profiles: [
          { id: 'prof-a1', name: 'A1', providerId: 'prov-a', model: 'model-a1', efforts: ['default', 'low', 'medium', 'high'] },
          { id: 'prof-b1', name: 'B1', providerId: 'prov-b', model: 'model-b1', efforts: ['default', 'low', 'medium', 'high'] },
          { id: 'prof-b2', name: 'B2', providerId: 'prov-b', model: 'model-b2', efforts: ['default', 'low', 'medium', 'high'] },
          { id: 'prof-b3', name: 'B3', providerId: 'prov-b', model: 'model-b3', efforts: ['default', 'low', 'medium', 'high'] },
        ],
        defaultRoute: { profileId: 'prof-a1', effort: 'default', fallbacks: [] },
        botRoutes: {},
      }),
    });
    expect(putModelRes.status).toBe(200);

    // Create 10 bots
    const botIds: string[] = [];
    const now = Date.now();
    for (let i = 0; i < 10; i++) {
      const id = `bot-chal-${i}`;
      server.db.insertAgent({
        id,
        ownerUserId: ownerId,
        name: `Bot${i}`,
        title: `Bot ${i}`,
        description: `Desc ${i}`,
        instructions: `Persona instructions for Bot${i}`,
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
        isGroup: false,
        voice: {},
        createdAtMs: now,
        updatedAtMs: now,
      });
      botIds.push(id);
    }

    // Fire 10 concurrent POST /local/agents/:id/model + 1 concurrent POST /local/model/default-route
    const profileCycle = ['prof-b1', 'prof-b2', 'prof-b3', 'prof-a1'];
    const concurrentResults = await Promise.all([
      ...botIds.map((id, idx) =>
        fetch(`${server.url}/local/agents/${id}/model`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ profileId: profileCycle[idx % profileCycle.length], effort: 'medium' }),
        }),
      ),
      fetch(`${server.url}/local/model/default-route`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId: 'prof-b1', effort: 'low' }),
      }),
    ]);
    for (const r of concurrentResults) {
      expect(r.status).toBe(200);
    }

    const afterSummary = (await (
      await fetch(`${server.url}/local/model/summary`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).json()) as {
      defaultRoute: { profileId: string; effort: string };
      botRoutes: Record<string, { profileId: string; effort: string }>;
    };
    expect(afterSummary.defaultRoute.profileId).toBe('prof-b1');
    expect(afterSummary.defaultRoute.effort).toBe('low');
    for (let i = 0; i < 10; i++) {
      expect(afterSummary.botRoutes[botIds[i]!]?.profileId).toBe(profileCycle[i % profileCycle.length]);
    }

    // Busy/Idle Bot Isolation:
    const botA = botIds[0]!;
    const botB = botIds[1]!;
    await fetch(`${server.url}/local/agents/${botA}/model`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'prof-a1', effort: 'default' }),
    });

    server.db.setAgentMemory(botB, 'BotB secret memory: likes espresso');
    server.db.setUserMemory(ownerId, 'User memory: timezone Tokyo');

    server.kernel.sendPrompt({
      agentId: botA,
      userId: ownerId,
      clientNonce: 'nonce-a-1',
      prompt: 'Run a tool check',
    });
    await botAStep1Started;

    // Switch Bot A mid-turn -> applied: 'next_turn', wasBusy: true
    const midTurnSwitchA = (await (
      await fetch(`${server.url}/local/agents/${botA}/model`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId: 'prof-b1', effort: 'high' }),
      })
    ).json()) as { applied: string; wasBusy: boolean };
    expect(midTurnSwitchA.applied).toBe('next_turn');
    expect(midTurnSwitchA.wasBusy).toBe(true);

    // Rapidly switch Bot B 3 times while Bot A is blocked
    const t0 = Date.now();
    for (const prof of ['prof-b1', 'prof-b2', 'prof-b3']) {
      const swRes = (await (
        await fetch(`${server.url}/local/agents/${botB}/model`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ profileId: prof, effort: 'high' }),
        })
      ).json()) as { applied: string; wasBusy: boolean; route: { profileId: string } };
      expect(swRes.applied).toBe('immediate');
      expect(swRes.wasBusy).toBe(false);
    }
    expect(Date.now() - t0).toBeLessThan(500);

    // Run Bot B turn while Bot A is STILL blocked
    server.kernel.sendPrompt({
      agentId: botB,
      userId: ownerId,
      clientNonce: 'nonce-b-1',
      prompt: 'Hello Bot B',
    });
    await server.kernel.drainAgent(botB);

    const botBReq = recordedRequests.find((r) => r.model === 'model-b3');
    expect(botBReq).toBeDefined();
    expect(botBReq!.effort).toBe('high');
    expect(botBReq!.toolsCount).toBeGreaterThan(5);
    const sysMsg = botBReq!.messages.find((m) => m.role === 'system')?.content ?? '';
    expect(sysMsg).toContain('You are RokBot');
    expect(sysMsg).toContain('Persona instructions for Bot1');
    expect(sysMsg).toContain('BotB secret memory: likes espresso');
    expect(sysMsg).toContain('User memory: timezone Tokyo');
    expect(sysMsg).toContain('model-b3');

    // Release Bot A step 1 -> step 2 MUST still run on snapshotted model-a1!
    releaseBotAStep1();
    await server.kernel.drainAgent(botA);
    const botAReqs = recordedRequests.filter((r) => r.model === 'model-a1');
    expect(botAReqs.length).toBe(2);
    expect(recordedRequests.some((r) => r.model === 'model-b1')).toBe(false);
  });

  it('4a. Probes Web UI deep asset resolution & path traversal blocking', async () => {
    const webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-webdist-'));
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<html><body>RokBot</body></html>');
    fs.writeFileSync(path.join(webDir, 'assets', 'index.js'), 'console.log("ok");');
    cleanups.push({ dir: webDir });

    const { server } = await setupServer({ webDistDir: webDir });

    const deepJs = await fetch(`${server.url}/web/chat/main/deep/sub/assets/index.js`);
    expect(deepJs.status).toBe(200);
    expect(deepJs.headers.get('content-type')).toContain('application/javascript');
    expect(await deepJs.text()).toContain('console.log("ok")');

    for (const trav of [
      '/web/chat/assets/..%2fetc/passwd',
      '/web/chat/assets/%2e%2e%2fetc/passwd',
    ]) {
      const res = await fetch(`${server.url}${trav}`);
      expect(res.status).toBe(403);
    }
    // Raw HTTP wire request (without fetch WHATWG URL dot-segment normalization)
    const rawWireStatus = await new Promise<number>((resolve, reject) => {
      const parsed = new URL(server.url);
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: '/web/chat/assets/%2e%2e/etc/passwd',
          method: 'GET',
        },
        (resp) => {
          resp.resume();
          resp.on('end', () => resolve(resp.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
    // HostServer uses new URL(), which normalizes %2e%2e segments to /web/chat/etc/passwd (SPA index.html, never /etc/passwd)
    expect([200, 403]).toContain(rawWireStatus);

    // Mixed .%2e / %2e. never traverses outside webDir either (no /etc/passwd leakage)
    for (const mixed of ['/web/chat/assets/.%2e/etc/passwd', '/web/chat/assets/%2e./etc/passwd']) {
      const res = await fetch(`${server.url}${mixed}`);
      const text = await res.text();
      expect(text).not.toContain('root:');
    }
  });
});
