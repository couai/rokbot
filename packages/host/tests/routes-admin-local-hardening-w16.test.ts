import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { REDACTED_ACP_ENV_VALUE } from '../src/kernel/acp/registry.js';

describe('Admin & Local Routes Hardening (W16)', () => {
  const servers: HostServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function startHost(opts?: { fetchImpl?: typeof fetch }) {
    const dataDir = mkTemp('rokbot-w16-');
    const server = createHostServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      forceDemoLlm: true,
      ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'AdminPassword!1',
    });
    await server.start(false);
    servers.push(server);

    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Origin: server.url },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword!1' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const session = server.auth.login(
      { username: 'admin', password: 'AdminPassword!1', deviceName: 'TestW16', platform: 'desktop' },
      server.url,
    );

    return {
      server,
      dataDir,
      admin,
      adminHeaders: {
        Cookie: cookie,
        Origin: server.url,
        'x-rokbot-csrf': '1',
        'Content-Type': 'application/json',
      },
      localHeaders: {
        Authorization: `Bearer ${session.token}`,
        'Content-Type': 'application/json',
      },
    };
  }

  function writeMockAcpScript(dir: string): string {
    const scriptPath = path.join(dir, 'mock-acp-w16.mjs');
    fs.writeFileSync(
      scriptPath,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  const msg = JSON.parse(s);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: 'MockW16', version: '1.0' } },
    }) + '\\n');
  }
});
`,
      { mode: 0o755 },
    );
    return scriptPath;
  }

  it('1a. masks sensitive ACP env values on GET/PUT /admin/api/acp/agents while preserving vault refs, non-secret metadata, and stored secrets on toggle', async () => {
    const { server, dataDir, adminHeaders } = await startHost();
    const mockScript = writeMockAcpScript(dataDir);

    const putRes = await fetch(`${server.url}/admin/api/acp/agents/mock-w16`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Mock W16',
        command: process.execPath,
        args: [mockScript],
        sandbox: 'none',
        env: {
          API_KEY: 'raw-secret-api-key-value',
          AUTH_TOKEN: 'raw-auth-token-value',
          CUSTOM_CRED: 'sk-ant-1234567890abcdefghij',
          VAULT_REF: '{{vault:MY_SECRET}}',
          NODE_ENV: 'production',
        },
        enabled: true,
      }),
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as { ok: boolean; agent: { env: Record<string, string> } };
    expect(putJson.agent.env).toEqual({
      API_KEY: REDACTED_ACP_ENV_VALUE,
      AUTH_TOKEN: REDACTED_ACP_ENV_VALUE,
      CUSTOM_CRED: REDACTED_ACP_ENV_VALUE,
      VAULT_REF: '{{vault:MY_SECRET}}',
      NODE_ENV: 'production',
    });

    const getRes = await fetch(`${server.url}/admin/api/acp/agents`, { headers: adminHeaders });
    expect(getRes.status).toBe(200);
    const getBodyText = await getRes.text();
    expect(getBodyText).not.toContain('raw-secret-api-key-value');
    expect(getBodyText).not.toContain('raw-auth-token-value');
    expect(getBodyText).not.toContain('sk-ant-1234567890abcdefghij');

    const getJson = JSON.parse(getBodyText) as { agents: Array<{ id: string; env?: Record<string, string>; enabled: boolean }> };
    const found = getJson.agents.find((a) => a.id === 'mock-w16')!;
    expect(found.env).toEqual({
      API_KEY: REDACTED_ACP_ENV_VALUE,
      AUTH_TOKEN: REDACTED_ACP_ENV_VALUE,
      CUSTOM_CRED: REDACTED_ACP_ENV_VALUE,
      VAULT_REF: '{{vault:MY_SECRET}}',
      NODE_ENV: 'production',
    });

    // Simulate Admin UI toggle sending back the redacted profile object
    const toggleRes = await fetch(`${server.url}/admin/api/acp/agents/mock-w16`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ ...found, enabled: false }),
    });
    expect(toggleRes.status).toBe(200);

    // Underlying stored profile must retain the original unredacted secrets
    const stored = server.kernel.acpRegistry.getProfile('mock-w16')!;
    expect(stored.enabled).toBe(false);
    expect(stored.env).toEqual({
      API_KEY: 'raw-secret-api-key-value',
      AUTH_TOKEN: 'raw-auth-token-value',
      CUSTOM_CRED: 'sk-ant-1234567890abcdefghij',
      VAULT_REF: '{{vault:MY_SECRET}}',
      NODE_ENV: 'production',
    });
  });

  it('1b. validates body.cwd on POST /admin/api/acp/agents/probe even when sandbox === "none"', async () => {
    const { server, dataDir, adminHeaders } = await startHost();
    const mockScript = writeMockAcpScript(dataDir);
    const wsDir = mkTemp('rokbot-w16-ws-');

    const badCwds: Array<{ cwd: unknown; expectedStatus: number[] }> = [
      { cwd: 123, expectedStatus: [400] },
      { cwd: 'relative/subdir', expectedStatus: [400] },
      { cwd: '../escape', expectedStatus: [400] },
      { cwd: `${wsDir}/../etc`, expectedStatus: [400] },
      { cwd: `${wsDir}\0bad`, expectedStatus: [400] },
      { cwd: path.join(wsDir, 'does-not-exist'), expectedStatus: [400] },
      { cwd: mockScript, expectedStatus: [400] }, // file, not directory
      { cwd: path.join(dataDir, 'host.db'), expectedStatus: [403] },
      { cwd: '/dev', expectedStatus: [403] },
    ];

    if (process.platform !== 'win32') {
      const linkToDb = path.join(wsDir, 'db-link');
      fs.symlinkSync(path.join(dataDir, 'host.db'), linkToDb);
      badCwds.push({ cwd: linkToDb, expectedStatus: [403] });
    }

    for (const tc of badCwds) {
      const res = await fetch(`${server.url}/admin/api/acp/agents/probe`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          command: process.execPath,
          args: [mockScript],
          sandbox: 'none',
          cwd: tc.cwd,
        }),
      });
      expect(tc.expectedStatus, `cwd=${String(tc.cwd)}`).toContain(res.status);
    }

    // Direct registry.probeSpec also fails closed when allowedCwds[0] is unsafe
    const directBad = await server.kernel.acpRegistry.probeSpec({
      command: process.execPath,
      args: [mockScript],
      sandbox: 'none',
      allowedCwds: ['../escape'],
    });
    expect(directBad.ok).toBe(false);
    expect(directBad.error).toMatch(/traversal|Invalid cwd/i);

    // Valid safe workspace dir succeeds with sandbox: 'none'
    const okRes = await fetch(`${server.url}/admin/api/acp/agents/probe`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        command: process.execPath,
        args: [mockScript],
        sandbox: 'none',
        cwd: wsDir,
      }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { ok: boolean; agentInfo?: { name: string } };
    expect(okJson.ok).toBe(true);
    expect(okJson.agentInfo?.name).toBe('MockW16');
  });

  it('2a. validates finite timeoutMs and clamps to [1_000..120_000] on POST /admin/api/computers/:id/cua', async () => {
    const { server, adminHeaders } = await startHost();
    const dispatchSpy = vi
      .spyOn(server.cuaRelay, 'dispatchCommand')
      .mockResolvedValue({ ok: true, action: 'screenshot' });

    for (const rawBody of [
      '{"action":"screenshot","timeoutMs":1e309}',
      '{"action":"screenshot","timeoutMs":null}',
      '{"action":"screenshot","timeoutMs":"NaN"}',
      '{"action":"screenshot","timeoutMs":"5000"}',
    ]) {
      const badRes = await fetch(`${server.url}/admin/api/computers/comp-1/cua`, {
        method: 'POST',
        headers: adminHeaders,
        body: rawBody,
      });
      expect(badRes.status, rawBody).toBe(400);
    }
    expect(dispatchSpy).not.toHaveBeenCalled();

    const lowRes = await fetch(`${server.url}/admin/api/computers/comp-1/cua`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ action: 'screenshot', timeoutMs: 250 }),
    });
    expect(lowRes.status).toBe(200);
    expect(dispatchSpy.mock.calls[0]?.[3]).toBe(1_000);

    const highRes = await fetch(`${server.url}/admin/api/computers/comp-1/cua`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ action: 'screenshot', timeoutMs: 999_999 }),
    });
    expect(highRes.status).toBe(200);
    expect(dispatchSpy.mock.calls[1]?.[3]).toBe(120_000);

    const negRes = await fetch(`${server.url}/admin/api/computers/comp-1/cua`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ action: 'screenshot', timeoutMs: -50 }),
    });
    expect(negRes.status).toBe(200);
    expect(dispatchSpy.mock.calls[2]?.[3]).toBe(1_000);
  });

  it('2b. gates allowInsecureForTest on POST /boxes/instabox/machines and /boxes/instabox unless loopback or test/env flag', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/v1/machines')) {
        return new Response(JSON.stringify({ machines: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'unexpected ' + url }), { status: 404 });
    };
    const { server, adminHeaders } = await startHost({ fetchImpl: mockFetch });
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAllowEnv = process.env.ROKBOT_ALLOW_INSECURE_INSTABOX;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.ROKBOT_ALLOW_INSECURE_INSTABOX;

      // Non-loopback http:// rejected even if body sets allowInsecureForTest: true
      const prodMachinesRes = await fetch(`${server.url}/admin/api/boxes/instabox/machines`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          apiKey: 'ibk_test_key_1234567890abcdef',
          baseUrl: 'http://instabox.internal.example:8080',
          allowInsecureForTest: true,
        }),
      });
      expect(prodMachinesRes.status).toBe(400);

      const prodOnboardRes = await fetch(`${server.url}/admin/api/boxes/instabox`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          apiKey: 'ibk_test_key_1234567890abcdef',
          baseUrl: 'http://instabox.internal.example:8080',
          allowInsecureForTest: true,
        }),
      });
      expect(prodOnboardRes.status).toBe(400);

      // Loopback http://127.0.0.1 still allowed in production
      const loopbackRes = await fetch(`${server.url}/admin/api/boxes/instabox/machines`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          apiKey: 'ibk_test_key_1234567890abcdef',
          baseUrl: 'http://127.0.0.1:18080',
          allowInsecureForTest: true,
        }),
      });
      expect(loopbackRes.status).toBe(200);

      // Explicit env opt-in ROKBOT_ALLOW_INSECURE_INSTABOX=1 allows non-loopback http
      process.env.ROKBOT_ALLOW_INSECURE_INSTABOX = '1';
      const optInRes = await fetch(`${server.url}/admin/api/boxes/instabox/machines`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          apiKey: 'ibk_test_key_1234567890abcdef',
          baseUrl: 'http://instabox.internal.example:8080',
          allowInsecureForTest: true,
        }),
      });
      expect(optInRes.status).toBe(200);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevAllowEnv === undefined) delete process.env.ROKBOT_ALLOW_INSECURE_INSTABOX;
      else process.env.ROKBOT_ALLOW_INSECURE_INSTABOX = prevAllowEnv;
    }
  });

  it('3. persists sanitizedContent on PATCH /local/memory/items/:id and queries activity-inbox in a single listActivityInbox pass', async () => {
    const { server, admin, localHeaders } = await startHost();

    // Create memory item
    const createRes = await fetch(`${server.url}/local/memory/items`, {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({
        scope: 'user',
        category: 'preference',
        content: 'Initial preference text',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { item: { id: string } };

    // PATCH trims/sanitizes consistently with POST and rejects credential/threat payloads
    const patchBad = await fetch(`${server.url}/local/memory/items/${created.item.id}`, {
      method: 'PATCH',
      headers: localHeaders,
      body: JSON.stringify({ content: 'my secret sk-1234567890abcdefghij' }),
    });
    expect(patchBad.status).toBe(400);

    const patchOk = await fetch(`${server.url}/local/memory/items/${created.item.id}`, {
      method: 'PATCH',
      headers: localHeaders,
      body: JSON.stringify({ content: '   Updated sanitized preference   ' }),
    });
    expect(patchOk.status).toBe(200);
    const patchJson = (await patchOk.json()) as { item: { content: string } };
    expect(patchJson.item.content).toBe('Updated sanitized preference');

    // Seed activity inbox items (2 unread, 1 read)
    const a1 = server.db.createActivityItem({ userId: admin.id, agentId: 'main', kind: 'info', title: 'U1' });
    server.db.createActivityItem({ userId: admin.id, agentId: 'main', kind: 'info', title: 'U2' });
    const a3 = server.db.createActivityItem({ userId: admin.id, agentId: 'main', kind: 'info', title: 'R1' });
    server.db.markActivityRead(admin.id, a3.id);

    const listSpy = vi.spyOn(server.db, 'listActivityInbox');

    // Case A: default query where items.length < limit (derives unreadCount without second query)
    const allRes = await fetch(`${server.url}/local/activity-inbox`, { headers: localHeaders });
    expect(allRes.status).toBe(200);
    const allJson = (await allRes.json()) as { items: unknown[]; unreadCount: number };
    expect(allJson.items).toHaveLength(3);
    expect(allJson.unreadCount).toBe(2);
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Case B: filtered/capped query where COUNT(*) is used instead of a second listActivityInbox
    listSpy.mockClear();
    const cappedRes = await fetch(`${server.url}/local/activity-inbox?status=read&limit=1`, { headers: localHeaders });
    expect(cappedRes.status).toBe(200);
    const cappedJson = (await cappedRes.json()) as { items: Array<{ id: string }>; unreadCount: number };
    expect(cappedJson.items).toHaveLength(1);
    expect(cappedJson.items[0]!.id).toBe(a3.id);
    expect(cappedJson.unreadCount).toBe(2);
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Case C: status=unread with limit=1 (items.length === limit -> still returns accurate total unreadCount=2)
    listSpy.mockClear();
    const unreadLimitedRes = await fetch(`${server.url}/local/activity-inbox?status=unread&limit=1`, { headers: localHeaders });
    expect(unreadLimitedRes.status).toBe(200);
    const unreadLimitedJson = (await unreadLimitedRes.json()) as { items: Array<{ id: string }>; unreadCount: number };
    expect(unreadLimitedJson.items).toHaveLength(1);
    expect(unreadLimitedJson.unreadCount).toBe(2);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(a1.id).toBeTruthy();
  });

  it('4. validates keepRecentMessages on POST /local/context/:agentId/slim', async () => {
    const { server, localHeaders } = await startHost();
    const slimSpy = vi.spyOn(server.kernel, 'slimLegacyContext');

    for (const rawBody of [
      '{"keepRecentMessages":-1}',
      '{"keepRecentMessages":1e309}',
      '{"keepRecentMessages":null}',
      '{"keepRecentMessages":"NaN"}',
      '{"keepRecentMessages":2.5}',
    ]) {
      const badRes = await fetch(`${server.url}/local/context/main/slim`, {
        method: 'POST',
        headers: localHeaders,
        body: rawBody,
      });
      expect(badRes.status, rawBody).toBe(400);
    }
    expect(slimSpy).not.toHaveBeenCalled();

    const clampRes = await fetch(`${server.url}/local/context/main/slim`, {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ keepRecentMessages: 50_000 }),
    });
    expect(clampRes.status).toBe(200);
    expect(slimSpy).toHaveBeenCalledWith('main', { keepRecentMessages: 10_000 });

    slimSpy.mockClear();
    const zeroRes = await fetch(`${server.url}/local/context/main/slim`, {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ keepRecentMessages: 0 }),
    });
    expect(zeroRes.status).toBe(200);
    expect(slimSpy).toHaveBeenCalledWith('main', { keepRecentMessages: 0 });
  });

  it('5. caps preview stored in proactive_history on POST /local/agents/:id/proactive/test without splitting surrogate pairs', async () => {
    const { server, admin, localHeaders } = await startHost();
    // 511 'a's + 1 surrogate-pair emoji (2 UTF-16 units) + trailing chars -> must truncate at 511 without orphan high surrogate
    const longHint = 'a'.repeat(511) + '🚀' + 'b'.repeat(2000);

    const res = await fetch(`${server.url}/local/agents/main/proactive/test`, {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ promptHint: longHint }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; preview: string };
    expect(json.ok).toBe(true);
    expect(json.preview.length).toBeLessThanOrEqual(512);
    expect(json.preview).toBe('a'.repeat(511));

    const hist = server.db.getJsonScope<Array<{ preview?: string }>>(`proactive_history:${admin.id}`, []);
    expect(hist.length).toBeGreaterThanOrEqual(1);
    expect(hist[0]!.preview).toBe('a'.repeat(511));
  });
});
