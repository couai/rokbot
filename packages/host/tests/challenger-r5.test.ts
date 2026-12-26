import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function setupHost(opts: { forceDemoLlm?: boolean; fetchImpl?: FetchLike } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-challenger-r5-'));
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
    { deviceName: 'AdminMac', platform: 'desktop', clientDeviceId: 'adm-ch-r5', username: 'admin', password: 'admin-password-1' },
    server.url,
  );
  const adminUser = server.db.getUserByUsername('admin')!;

  server.auth.createUser({
    username: 'member1',
    displayName: 'Member',
    password: 'member-password-1',
    role: 'member',
  });
  const memberLogin = server.auth.login(
    { deviceName: 'MemberPhone', platform: 'ios', clientDeviceId: 'mem-ch-r5', username: 'member1', password: 'member-password-1' },
    server.url,
  );

  return {
    dir,
    server,
    adminCookie,
    adminHeaders: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
    adminUser,
    adminToken: adminLogin.token,
    memberToken: memberLogin.token,
  };
}

describe('Challenger R5 Probes (Track A)', () => {
  it('A1/A2 Security: OAuth refresh error secrets (JSON-quoted tokens & Bearer) are redacted in all HTTP responses and persisted lastError', async () => {
    let failMode = false;
    const leakyErrorPayload = JSON.stringify({
      error: 'invalid_grant',
      error_description: 'Authorization: Bearer secret_b',
      access_token: 'secret_a',
      refresh_token: 'secret_r',
      client_secret: 'secret_c',
      id_token: 'secret_i',
    });

    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/oauth/token')) {
        if (failMode) {
          return new Response(leakyErrorPayload, {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            access_token: 'initial-access-tok',
            refresh_token: 'initial-refresh-tok',
            expires_in: 3600,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const { server, adminHeaders, adminToken } = await setupHost({ fetchImpl: mockFetch });

    const startRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        oauthProviderId: 'custom-oauth',
        providerName: 'Leaky OAuth',
        clientId: 'cli-leaky',
        authUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/oauth/token',
        baseUrl: 'https://api.example.com/v1',
        models: ['leaky-model'],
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
        code: 'code-1',
        accountLabel: 'sec@example.com',
      }),
    });
    expect(compRes.status).toBe(200);
    const compJson = (await compRes.json()) as { account: { id: string } };
    const accountId = compJson.account.id;

    failMode = true;
    const secrets = ['secret_a', 'secret_r', 'secret_c', 'secret_i', 'secret_b'];
    const leaks: string[] = [];

    // 1. POST /local/model/oauth/refresh
    const localRes = await fetch(`${server.url}/local/model/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ oauthAccountId: accountId }),
    });
    expect(localRes.status).toBeGreaterThanOrEqual(400);
    const localText = await localRes.text();
    for (const sec of secrets) {
      if (localText.includes(sec)) leaks.push(`POST /local/model/oauth/refresh:${sec}`);
    }

    // 2. POST /admin/api/model/oauth/refresh-all
    const refreshAllRes = await fetch(`${server.url}/admin/api/model/oauth/refresh-all`, {
      method: 'POST',
      headers: adminHeaders,
      body: '{}',
    });
    expect(refreshAllRes.status).toBe(200);
    const refreshAllText = await refreshAllRes.text();
    for (const sec of secrets) {
      if (refreshAllText.includes(sec)) leaks.push(`POST /admin/api/model/oauth/refresh-all:${sec}`);
    }

    // 3. POST /admin/api/model/oauth/accounts/:id/refresh
    const adminSingleRes = await fetch(`${server.url}/admin/api/model/oauth/accounts/${encodeURIComponent(accountId)}/refresh`, {
      method: 'POST',
      headers: adminHeaders,
      body: '{}',
    });
    expect(adminSingleRes.status).toBeGreaterThanOrEqual(400);
    const adminSingleText = await adminSingleRes.text();
    for (const sec of secrets) {
      if (adminSingleText.includes(sec)) leaks.push(`POST /admin/api/model/oauth/accounts/:id/refresh:${sec}`);
    }

    // 4. Persisted lastError in GET /admin/api/model/oauth/accounts & GET /admin/api/model/oauth/catalog
    const accountsRes = await fetch(`${server.url}/admin/api/model/oauth/accounts`, { headers: adminHeaders });
    expect(accountsRes.status).toBe(200);
    const accountsText = await accountsRes.text();
    for (const sec of secrets) {
      if (accountsText.includes(sec)) leaks.push(`GET /admin/api/model/oauth/accounts:${sec}`);
    }

    const catalogRes = await fetch(`${server.url}/admin/api/model/oauth/catalog`, { headers: adminHeaders });
    expect(catalogRes.status).toBe(200);
    const catalogText = await catalogRes.text();
    for (const sec of secrets) {
      if (catalogText.includes(sec)) leaks.push(`GET /admin/api/model/oauth/catalog:${sec}`);
    }

    expect(leaks).toEqual([]);
  });

  it('A1 Boundary: member 403, missing body 400, non-OAuth provider 400, unknown account 404, and expiring past expiresAtMs -> expired', async () => {
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/oauth/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'tok-1',
            refresh_token: 'ref-1',
            expires_in: 3600,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const { server, adminHeaders, adminToken, memberToken } = await setupHost({ fetchImpl: mockFetch });

    const startRes = await fetch(`${server.url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        oauthProviderId: 'custom-oauth',
        providerId: 'prov-oauth-test',
        providerName: 'Test OAuth',
        clientId: 'cli-test',
        authUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/oauth/token',
        baseUrl: 'https://api.example.com/v1',
        models: ['test-model'],
      }),
    });
    const startJson = (await startRes.json()) as { sessionId: string; state: string };
    const compRes = await fetch(`${server.url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ sessionId: startJson.sessionId, state: startJson.state, code: 'ok', models: ['test-model'] }),
    });
    const compJson = (await compRes.json()) as { account: { id: string; providerId: string }; profilesCreated: Array<{ id: string }> };
    const accountId = compJson.account.id;
    const profileId = compJson.profilesCreated[0]!.id;

    // Member 403
    const memRes = await fetch(`${server.url}/local/model/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId }),
    });
    expect(memRes.status).toBe(403);

    // Missing body 400
    const missingBodyRes = await fetch(`${server.url}/local/model/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(missingBodyRes.status).toBe(400);

    // Non-OAuth providerId 400
    server.db.mutateModelConfig((cfg) => {
      cfg.providers.push({
        id: 'prov-api-key',
        name: 'API Key',
        apiFormat: 'openai',
        baseUrl: 'https://api.example.com/v1',
        authType: 'api-key',
      });
      return { config: cfg, result: null };
    });
    server.hotReloadConfig('models');
    const nonOAuthProvRes = await fetch(`${server.url}/local/model/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'prov-api-key' }),
    });
    expect(nonOAuthProvRes.status).toBe(400);

    // Unknown oauthAccountId 404
    const unknownAcctRes = await fetch(`${server.url}/local/model/oauth/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ oauthAccountId: 'moauth_missing_999' }),
    });
    expect(unknownAcctRes.status).toBe(404);

    // Stored 'expiring' and 'connected' past expiresAtMs project as 'expired'
    const past = Date.now() - 30_000;
    server.db.db
      .prepare('UPDATE model_oauth_accounts SET expires_at_ms = ?, status = ? WHERE id = ?')
      .run(past, 'expiring', accountId);
    server.db.mutateModelConfig((cfg) => {
      const p = cfg.providers.find((x) => x.oauthAccountId === accountId);
      if (p) {
        p.oauthStatus = 'expiring' as never;
        p.oauthExpiresAtMs = past;
      }
      return { config: cfg, result: null };
    });
    server.hotReloadConfig('models');

    expect(server.modelOAuth.listAccounts().find((a) => a.id === accountId)?.status).toBe('expired');
    expect(server.modelOAuth.getAccountSummary(accountId)?.status).toBe('expired');

    // Privacy: member must NOT receive admin's OAuth status/email details; admin sees live 'expired'
    const memberSummaryRes = await fetch(`${server.url}/local/model/summary`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memberSummaryRes.status).toBe(200);
    const memberSummaryJson = (await memberSummaryRes.json()) as {
      profiles: Array<{ id: string; oauthStatus?: string; accountLabel?: string }>;
    };
    expect(memberSummaryJson.profiles.find((p) => p.id === profileId)?.accountLabel).toBeUndefined();

    const summaryRes = await fetch(`${server.url}/local/model/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(summaryRes.status).toBe(200);
    const summaryJson = (await summaryRes.json()) as {
      profiles: Array<{ id: string; oauthStatus?: string }>;
    };
    expect(summaryJson.profiles.find((p) => p.id === profileId)?.oauthStatus).toBe('expired');
  });

  it('A2 Boundary: regenerateMessage targeting assistant reply after multi-attachment batch [e1(caption), e2(no caption)] preserves caption promptText and both attachments', async () => {
    const { server, adminUser } = await setupHost({ forceDemoLlm: true });
    const rpcCtx = {
      user: adminUser,
      hasAdminStepUp: true,
      tokenId: 'test',
      deviceId: 'test',
      scopes: [] as string[],
      expiresAtMs: Date.now() + 60_000,
    };
    const fakeReq = { headers: {} } as never;
    const created = (await server.rpc.dispatch('createAgent', { name: 'BatchRegenBot' }, rpcCtx, fakeReq)) as {
      agent: { id: string };
    };
    const agentId = created.agent.id;

    const attDir = path.join(server.db.dataDir, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const file1 = path.join(attDir, 'first.txt');
    const file2 = path.join(attDir, 'second.txt');
    fs.writeFileSync(file1, 'Content 1', 'utf8');
    fs.writeFileSync(file2, 'Content 2', 'utf8');

    const batchId = `batch-${uuid()}`;
    const tsBase = Date.now();
    const e1 = server.db.appendTranscriptEntry(agentId, {
      id: uuid(),
      timestampMs: tsBase,
      kind: 'user-attachment',
      file_path: file1,
      file_name: 'first.txt',
      mimeType: 'text/plain',
      caption: 'Compare both attachments carefully',
      batchId,
    });
    const e2 = server.db.appendTranscriptEntry(agentId, {
      id: uuid(),
      timestampMs: tsBase + 1,
      kind: 'user-attachment',
      file_path: file2,
      file_name: 'second.txt',
      mimeType: 'text/plain',
      batchId,
    });
    const e3 = server.db.appendTranscriptEntry(agentId, {
      id: uuid(),
      timestampMs: tsBase + 2,
      kind: 'message',
      role: 'assistant',
      content: 'First assistant reply',
    });

    const followUpSpy = vi.spyOn(server.kernel, 'runFollowUpTurn');

    // Target the ASSISTANT reply e3 (normal UI Regenerate action!)
    const regenRes = (await server.rpc.dispatch(
      'regenerateMessage',
      { agentId, entryId: e3.id },
      rpcCtx,
      fakeReq,
    )) as { ok: boolean; branchedIds: string[] };

    expect(regenRes.ok).toBe(true);
    expect(regenRes.branchedIds).toContain(e3.id);
    expect(regenRes.branchedIds).not.toContain(e1.id);
    expect(regenRes.branchedIds).not.toContain(e2.id);

    // promptText must retain e1's caption even though backward search stopped on e2
    expect(followUpSpy).toHaveBeenCalledTimes(1);
    expect(followUpSpy.mock.calls[0]![2]).toBe('Compare both attachments carefully');

    // LLM history must still contain both attachments and the caption
    const agentRec = server.db.getAgentRecord(agentId)!;
    const history = (server.kernel as unknown as {
      buildChatHistory(convId: string, speaker: typeof agentRec): Array<{ role: string; content: unknown }>;
    }).buildChatHistory(agentId, agentRec);
    const userMsg = history.find((m) => m.role === 'user');
    expect(userMsg).toBeDefined();
    expect(String(userMsg?.content)).toContain('Compare both attachments carefully');
    expect(String(userMsg?.content)).toContain('first.txt');
    expect(String(userMsg?.content)).toContain('second.txt');
  });
});
