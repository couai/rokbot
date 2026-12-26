import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function setupHost(opts: { forceDemoLlm?: boolean; fetchImpl?: FetchLike } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r5-polish-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: opts.forceDemoLlm ?? true,
    fetchImpl: opts.fetchImpl,
  });
  await server.start(false);
  cleanups.push({ server, dir });

  const setupRes = await fetch(`${server.url}/admin/api/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'admin-password-1' }),
  });
  expect(setupRes.status).toBe(201);
  const adminCookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;

  const adminLogin = server.auth.login(
    { deviceName: 'AdminMac', platform: 'desktop', clientDeviceId: 'adm-r5', username: 'admin', password: 'admin-password-1' },
    server.url,
  );
  const adminUser = server.db.getUserByUsername('admin')!;

  const memberUser = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'alice-password-1',
    role: 'member',
  });
  const memberLogin = server.auth.login(
    { deviceName: 'AlicePhone', platform: 'ios', clientDeviceId: 'mem-r5', username: 'alice', password: 'alice-password-1' },
    server.url,
  );

  return {
    dir,
    server,
    adminCookie,
    adminHeaders: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
    adminUser,
    adminToken: adminLogin.token,
    memberUser,
    memberToken: memberLogin.token,
  };
}

describe('Round 5 Polish (Track A)', () => {
  it('A1: POST /local/model/oauth/refresh enforces admin auth, validates inputs, scrubs errors, hot-reloads, and projects live expiry', async () => {
    let failRefresh = false;
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/oauth/token')) {
        if (failRefresh) {
          return new Response('refresh rejected for token sk-proj-secret-leak-9999999999', { status: 400 });
        }
        return new Response(
          JSON.stringify({
            access_token: 'oauth-access-fresh-1',
            refresh_token: 'oauth-refresh-fresh-1',
            expires_in: 3600,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const { server, adminHeaders, adminToken, memberToken } = await setupHost({ fetchImpl: mockFetch });

    // Start + complete a custom OAuth session
    const startRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        oauthProviderId: 'custom-oauth',
        providerName: 'Custom OAuth',
        clientId: 'cli-r5',
        authUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/oauth/token',
        baseUrl: 'https://api.example.com/v1',
        models: ['custom-model-1'],
      }),
    });
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as { sessionId: string; state: string };

    const compRes = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        sessionId: startJson.sessionId,
        state: startJson.state,
        code: 'auth-code-123',
        accountLabel: 'alice@example.com',
        models: ['custom-model-1'],
      }),
    });
    expect(compRes.status).toBe(200);
    const compJson = (await compRes.json()) as {
      account: { id: string; providerId: string; status: string };
      profilesCreated: Array<{ id: string }>;
    };
    const accountId = compJson.account.id;
    const profileId = compJson.profilesCreated[0]!.id;

    // Member without step-up gets 403
    const memRefresh = await fetch(`${server.url}/local/model/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId }),
    });
    expect(memRefresh.status).toBe(403);

    // Missing selector returns 400
    const badReq = await fetch(`${server.url}/local/model/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(badReq.status).toBe(400);

    // Unknown profile returns 404
    const notFoundReq = await fetch(`${server.url}/local/model/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'does-not-exist' }),
    });
    expect(notFoundReq.status).toBe(404);

    // Non-OAuth profile returns 400
    server.db.mutateModelConfig((cfg) => {
      cfg.providers.push({
        id: 'apikey-prov',
        name: 'API Key Provider',
        apiFormat: 'openai',
        baseUrl: 'https://api.example.com/v1',
        authType: 'api-key',
      });
      cfg.profiles.push({
        id: 'apikey-prof',
        name: 'API Key Profile',
        providerId: 'apikey-prov',
        model: 'gpt-test',
        efforts: ['default'],
      });
      return { config: cfg, result: null };
    });
    server.hotReloadConfig('models');
    const nonOAuthReq = await fetch(`${server.url}/local/model/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'apikey-prof' }),
    });
    expect(nonOAuthReq.status).toBe(400);

    // Simulate expired timestamp in SQLite + model_config while stored status is still 'connected'
    const pastExpiry = Date.now() - 10_000;
    server.db.db
      .prepare('UPDATE model_oauth_accounts SET expires_at_ms = ?, status = ? WHERE id = ?')
      .run(pastExpiry, 'connected', accountId);
    server.db.mutateModelConfig((cfg) => {
      const p = cfg.providers.find((x) => x.oauthAccountId === accountId);
      if (p) {
        p.oauthStatus = 'connected';
        p.oauthExpiresAtMs = pastExpiry;
      }
      return { config: cfg, result: null };
    });
    server.hotReloadConfig('models');

    // Live expiry should project 'expired' in listAccounts, getAccountSummary, and GET /local/model/summary
    expect(server.modelOAuth.getAccountSummary(accountId)?.status).toBe('expired');
    expect(server.modelOAuth.listAccounts().find((a) => a.id === accountId)?.status).toBe('expired');

    // Member must NOT receive admin's OAuth email/status; admin sees live 'expired'
    const memberSummaryRes = await fetch(`${server.url}/local/model/summary`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memberSummaryRes.status).toBe(200);
    const memberSummaryJson = (await memberSummaryRes.json()) as {
      profiles: Array<{ id: string; oauthStatus?: string; accountLabel?: string }>;
    };
    expect(memberSummaryJson.profiles.find((p) => p.id === profileId)?.accountLabel).toBeUndefined();

    const summaryExpiredRes = await fetch(`${server.url}/local/model/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(summaryExpiredRes.status).toBe(200);
    const summaryExpiredJson = (await summaryExpiredRes.json()) as {
      revision: number;
      profiles: Array<{ id: string; oauthStatus?: string; accountLabel?: string; oauthExpiresAtMs?: number }>;
    };
    const expiredProf = summaryExpiredJson.profiles.find((p) => p.id === profileId);
    expect(expiredProf?.oauthStatus).toBe('expired');
    expect(expiredProf?.accountLabel).toBe('alice@example.com');

    // Successful refresh updates expiry, reloads config, and clears live 'expired' state
    const prevRev = summaryExpiredJson.revision;
    const okRefresh = await fetch(`${server.url}/local/model/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId }),
    });
    expect(okRefresh.status).toBe(200);
    const okJson = (await okRefresh.json()) as {
      ok: boolean;
      pid: number;
      revision: number;
      account: { status: string; expiresAtMs: number };
    };
    expect(okJson.ok).toBe(true);
    expect(okJson.pid).toBe(process.pid);
    expect(Number(okJson.revision)).toBeGreaterThan(Number(prevRev));
    expect(okJson.account.status).toBe('connected');
    expect(okJson.account.expiresAtMs).toBeGreaterThan(Date.now());

    // Error secret scrubbing on refresh failure
    failRefresh = true;
    const errRefresh = await fetch(`${server.url}/local/model/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ oauthAccountId: accountId }),
    });
    expect(errRefresh.status).toBeGreaterThanOrEqual(400);
    const errText = await errRefresh.text();
    expect(errText).not.toContain('sk-proj-secret-leak-9999999999');
  });

  it('A2: buildChatHistory forwards user-attachment captions; editMessage & regenerateMessage support user-attachment batches', async () => {
    const { server, adminUser } = await setupHost({ forceDemoLlm: true });
    const rpcCtx = { user: adminUser, hasAdminStepUp: true, tokenId: 'test', deviceId: 'test', scopes: [] as string[], expiresAtMs: Date.now() + 60_000 };
    const fakeReq = { headers: {} } as never;
    const created = (await server.rpc.dispatch('createAgent', { name: 'MediaBot' }, rpcCtx, fakeReq)) as { agent: { id: string } };
    const agent = { id: created.agent.id };

    const attDir = path.join(server.db.dataDir, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const file1 = path.join(attDir, 'photo1.txt');
    const file2 = path.join(attDir, 'photo2.txt');
    fs.writeFileSync(file1, 'Diagram content 1', 'utf8');
    fs.writeFileSync(file2, 'Diagram content 2', 'utf8');

    const batchId = `batch-${uuid()}`;
    const tsBase = Date.now();
    const e1 = server.db.appendTranscriptEntry(agent.id, {
      id: uuid(),
      timestampMs: tsBase,
      kind: 'user-attachment',
      file_path: file1,
      file_name: 'photo1.txt',
      mimeType: 'text/plain',
      caption: 'Please inspect photo1',
      batchId,
    });
    const e2 = server.db.appendTranscriptEntry(agent.id, {
      id: uuid(),
      timestampMs: tsBase + 1,
      kind: 'user-attachment',
      file_path: file2,
      file_name: 'photo2.txt',
      mimeType: 'text/plain',
      batchId,
    });
    const e3 = server.db.appendTranscriptEntry(agent.id, {
      id: uuid(),
      timestampMs: tsBase + 2,
      kind: 'message',
      role: 'assistant',
      content: 'Initial analysis',
    });

    // Verify buildChatHistory forwards caption onto user message built from user-attachment
    const agentRec = server.db.getAgentRecord(agent.id)!;
    const history = (server.kernel as unknown as {
      buildChatHistory(convId: string, speaker: typeof agentRec): Array<{ role: string; content: unknown }>;
    }).buildChatHistory(agent.id, agentRec);
    const firstUserMsg = history.find((m) => m.role === 'user');
    expect(firstUserMsg).toBeDefined();
    expect(String(firstUserMsg?.content)).toContain('Please inspect photo1');
    expect(String(firstUserMsg?.content)).toContain('photo1.txt');
    expect(String(firstUserMsg?.content)).toContain('photo2.txt');

    // editMessage on user-attachment (e1) with rerun: true preserves sibling e2 and branches e3
    const editRes = (await server.rpc.dispatch('editMessage', {
      agentId: agent.id,
      entryId: e1.id,
      content: 'Updated caption for batch',
      rerun: true,
    }, rpcCtx, fakeReq)) as { ok: boolean; entry: { content: string; caption: string; originalContent: string }; branchedIds: string[] };

    expect(editRes.ok).toBe(true);
    expect(editRes.entry.content).toBe('Updated caption for batch');
    expect(editRes.entry.caption).toBe('Updated caption for batch');
    expect(editRes.entry.originalContent).toBe('Please inspect photo1');
    expect(editRes.branchedIds).toContain(e3.id);
    expect(editRes.branchedIds).not.toContain(e2.id);

    // Wait briefly for follow-up demo assistant turn to finish so we can test regenerateMessage
    await new Promise((r) => setTimeout(r, 150));

    // Add a new assistant entry if demo run hasn't written one yet, ensuring predictable state
    const tailBeforeRegen = server.db.getTranscriptTail(agent.id, undefined, 100).entries.filter(
      (e) => !(e as { branched?: boolean }).branched,
    );
    const e4 =
      tailBeforeRegen.find((e) => (e.kind === 'message' && (e as { role?: string }).role === 'assistant') || e.kind === 'send-message') ??
      server.db.appendTranscriptEntry(agent.id, {
        id: uuid(),
        timestampMs: Date.now(),
        kind: 'message',
        role: 'assistant',
        content: 'Second analysis',
      });

    const regenRes = (await server.rpc.dispatch('regenerateMessage', {
      agentId: agent.id,
      entryId: e1.id,
    }, rpcCtx, fakeReq)) as { ok: boolean; regeneratedFromId?: string; branchedIds: string[] };

    expect(regenRes.ok).toBe(true);
    expect(regenRes.branchedIds).toContain(e4.id);
    expect(regenRes.branchedIds).not.toContain(e1.id);
    expect(regenRes.branchedIds).not.toContain(e2.id);

    // Verify e2 is still unbranched in DB
    const refreshedE2 = server.db.getTranscriptEntry(agent.id, e2.id) as { branched?: boolean } | null;
    expect(refreshedE2?.branched).not.toBe(true);
  });

  it('A2: GET /admin/api/diagnostics reports oauthHealth, POST /admin/api/model/oauth/refresh-all batches cleanly, and Admin UI renders Refresh All + expiry badges', async () => {
    let returnRefreshToken = true;
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/oauth/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'oauth-access-batch-1',
            ...(returnRefreshToken ? { refresh_token: 'oauth-refresh-batch-1' } : {}),
            expires_in: 3600,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const { server, adminHeaders } = await setupHost({ fetchImpl: mockFetch });

    // Create 1 refreshable account via OAuth onboarding
    const s1 = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        oauthProviderId: 'custom-oauth',
        providerName: 'Good OAuth',
        clientId: 'cli-good',
        authUrl: 'https://good.example.com/authorize',
        tokenUrl: 'https://good.example.com/oauth/token',
        baseUrl: 'https://good.example.com/v1',
        models: ['m1'],
      }),
    });
    const j1 = (await s1.json()) as { sessionId: string; state: string };
    const c1 = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ sessionId: j1.sessionId, state: j1.state, code: 'good-code', accountLabel: 'good@example.com' }),
    });
    const jc1 = (await c1.json()) as { account: { id: string } };

    // Create a 2nd account without refresh_token and mark its expires_at_ms in the past
    returnRefreshToken = false;
    const s2 = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        oauthProviderId: 'custom-oauth',
        providerName: 'Expired OAuth',
        clientId: 'cli-bad',
        authUrl: 'https://bad.example.com/authorize',
        tokenUrl: 'https://bad.example.com/oauth/token',
        baseUrl: 'https://bad.example.com/v1',
        models: ['m2'],
      }),
    });
    const j2 = (await s2.json()) as { sessionId: string; state: string };
    const c2 = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ sessionId: j2.sessionId, state: j2.state, code: 'bad-code', accountLabel: 'expired@example.com' }),
    });
    const jc2 = (await c2.json()) as { account: { id: string } };
    const expiredId = jc2.account.id;
    server.db.db
      .prepare('UPDATE model_oauth_accounts SET expires_at_ms = ? WHERE id = ?')
      .run(Date.now() - 5000, expiredId);

    // Check GET /admin/api/diagnostics oauthHealth
    const diagRes = await fetch(`${server.url}/admin/api/diagnostics`, { headers: adminHeaders });
    expect(diagRes.status).toBe(200);
    const diagJson = (await diagRes.json()) as {
      oauthHealth: { total: number; connected: number; expired: number; error: number };
    };
    expect(diagJson.oauthHealth).toEqual({
      total: 2,
      connected: 1,
      expired: 1,
      error: 0,
    });

    // POST /admin/api/model/oauth/refresh-all succeeds for good account & reports error cleanly for no-refresh-token account
    const refAllRes = await fetch(`${server.url}/admin/api/model/oauth/refresh-all`, {
      method: 'POST',
      headers: adminHeaders,
      body: '{}',
    });
    expect(refAllRes.status).toBe(200);
    const refAllJson = (await refAllRes.json()) as {
      ok: boolean;
      refreshed: number;
      failed: number;
      pid: number;
      results: Array<{ id: string; ok: boolean; error?: string }>;
    };
    expect(refAllJson.ok).toBe(true);
    expect(refAllJson.pid).toBe(process.pid);
    expect(refAllJson.refreshed).toBe(1);
    expect(refAllJson.failed).toBe(1);
    expect(refAllJson.results.find((r) => r.id === jc1.account.id)?.ok).toBe(true);
    expect(refAllJson.results.find((r) => r.id === expiredId)?.ok).toBe(false);

    // Verify Admin HTML includes oauthRefreshAllBtn & expiry badges
    const html = await (await fetch(`${server.url}/admin/`)).text();
    expect(html).toContain('oauthRefreshAllBtn');
    expect(html).toContain('/model/oauth/refresh-all');
    expect(html).toContain('Expiring soon');
  });
});
