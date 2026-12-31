import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { signWebhookHmac } from '../src/kernel/scheduler.js';
import { AUTOMATION_TOOL_DENY, isToolDeniedByRolePolicy } from '../src/kernel/tools/role-policy.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { WEBHOOK_TIMESTAMP_WINDOW_MS } from '../src/server/app/webhooks.js';
import { uuid } from '../src/util/ids.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startTestHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w14-ingress-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: true,
  });
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-1',
  });
  await server.start(false);

  const adminBearer = server.auth.login(
    {
      deviceName: 'AdminDesktop',
      platform: 'desktop',
      clientDeviceId: 'adm-desk-1',
      username: 'admin',
      password: 'admin-password-1',
    },
    server.url,
  ).token;

  const webLoginRes = await fetch(`${server.url}/connect/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceName: 'AdminWeb',
      platform: 'web',
      clientDeviceId: 'adm-web-1',
      username: 'admin',
      password: 'admin-password-1',
    }),
  });
  const webCookie = (webLoginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

  const member = server.auth.createUser({
    username: 'member1',
    displayName: 'Member One',
    password: 'member-password-1',
    role: 'member',
  });
  const memberToken = server.auth.login(
    {
      deviceName: 'MemberPhone',
      platform: 'ios',
      clientDeviceId: 'mem-1',
      username: 'member1',
      password: 'member-password-1',
    },
    server.url,
  ).token;

  const now = Date.now();
  const memberAgentId = 'member-bot-1';
  server.db.insertAgent({
    id: memberAgentId,
    ownerUserId: member.id,
    name: 'Member Bot',
    title: 'Member Bot',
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

  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { server, admin, adminBearer, webCookie, member, memberToken, memberAgentId };
}

async function expectWsRejected(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      ws.close();
      reject(new Error(`Expected WebSocket upgrade to be rejected for ${url}`));
    });
    ws.once('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function expectWsAccepted(url: string, headers: Record<string, string>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      ws.close();
      resolve();
    });
    ws.once('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      ws.terminate();
      reject(new Error(`Expected WebSocket upgrade to succeed, got HTTP ${res.statusCode}`));
    });
    ws.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function insertWebhook(
  server: HostServer,
  opts: {
    id?: string;
    agentId: string | null;
    ownerUserId?: string | null;
    name?: string;
    direction?: string;
    secret?: string;
    enabled?: number;
  },
): { id: string; secret: string } {
  const id = opts.id ?? uuid();
  const secret = opts.secret ?? `sec-${uuid()}`;
  server.db.db
    .prepare(
      `INSERT INTO webhooks (id, agent_id, owner_user_id, name, direction, target_url, events_json, secret, enabled, created_at_ms)
       VALUES (?, ?, ?, ?, ?, '', '["*"]', ?, ?, ?)`,
    )
    .run(id, opts.agentId, opts.ownerUserId ?? null, opts.name ?? 'W14 Hook', opts.direction ?? 'inbound', secret, opts.enabled ?? 1, Date.now());
  return { id, secret };
}

describe('W14 Server Ingress & Webhooks Security Hardening', () => {
  it('1. prevents CSWSH on desktop tunnel WebSocket upgrades for cookie-authenticated requests while keeping Bearer upgrades working', async () => {
    const { server, adminBearer, webCookie } = await startTestHost();
    const wsBase = server.url.replace(/^http:/, 'ws:');
    const tunnelPaths = [
      '/local/plugins/agy-remote/tunnel?machineId=m1',
      '/local/plugins/coding-workbench/tunnel?machineId=m2',
      '/local/plugins/coding-workbench/proxy-tunnel?machineId=m3',
    ];

    for (const tunnelPath of tunnelPaths) {
      const wsUrl = `${wsBase}${tunnelPath}`;

      // Unauthenticated -> 401
      expect(await expectWsRejected(wsUrl, {})).toBe(401);

      // Cookie auth + cross-origin Origin -> 403
      expect(
        await expectWsRejected(wsUrl, {
          Cookie: webCookie,
          Origin: 'http://evil.attacker.example:5173',
        }),
      ).toBe(403);

      // Cookie auth + cross-port loopback Origin -> 403
      expect(
        await expectWsRejected(wsUrl, {
          Cookie: webCookie,
          Origin: 'http://localhost:5173',
        }),
      ).toBe(403);

      // Cookie auth + Sec-Fetch-Site: cross-site -> 403
      expect(
        await expectWsRejected(wsUrl, {
          Cookie: webCookie,
          'Sec-Fetch-Site': 'cross-site',
        }),
      ).toBe(403);

      // Cookie auth + cross-origin Referer -> 403
      expect(
        await expectWsRejected(wsUrl, {
          Cookie: webCookie,
          Referer: 'http://evil.attacker.example/exploit.html',
        }),
      ).toBe(403);

      // Cookie auth + same-origin -> 101 accepted
      await expectWsAccepted(wsUrl, {
        Cookie: webCookie,
        Origin: server.url,
        'Sec-Fetch-Site': 'same-origin',
      });

      // Bearer auth + arbitrary Origin -> 101 accepted
      await expectWsAccepted(wsUrl, {
        Authorization: `Bearer ${adminBearer}`,
        Origin: 'http://localhost:5173',
      });
    }
  });

  it('2. passes role="automation" on generic inbound webhooks so AUTOMATION_TOOL_DENY applies, and isolates target agent', async () => {
    const { server, admin, member, memberAgentId } = await startTestHost();

    // 2a. Generic inbound webhook with agent_id set dispatches sendPrompt with role: 'automation'
    const memberHook = insertWebhook(server, {
      agentId: memberAgentId,
      ownerUserId: member.id,
      name: 'Member Generic Hook',
    });

    const sendSpy = vi.spyOn(server.kernel, 'sendPrompt');
    const pivotPayload = JSON.stringify({
      agentId: 'main', // must be ignored in favor of row.agent_id
      prompt: 'Run isolated member task',
    });
    const pivotRes = await fetch(`${server.url}/webhooks/trigger/${memberHook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${memberHook.secret}`,
      },
      body: pivotPayload,
    });
    expect(pivotRes.status).toBe(200);
    const pivotJson = (await pivotRes.json()) as { ok: boolean; dispatched: boolean; agentId: string };
    expect(pivotJson).toMatchObject({ ok: true, dispatched: true, agentId: memberAgentId });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: memberAgentId,
        userId: member.id,
        prompt: 'Run isolated member task',
        recordHabit: false,
        role: 'automation',
      }),
    );
    for (const deniedTool of ['vault_list_secrets', 'CreateAgent', 'message_agent', 'UpdateProfile']) {
      expect(AUTOMATION_TOOL_DENY.has(deniedTool)).toBe(true);
      expect(isToolDeniedByRolePolicy(deniedTool, 'automation')).toBe(true);
    }

    // 2b. Webhook with null agent_id MUST NOT allow parsed.agentId or owner fallback pivoting
    sendSpy.mockClear();
    const globalHook = insertWebhook(server, {
      agentId: null,
      ownerUserId: admin.id,
      name: 'Unbound Global Hook',
    });

    for (const body of [
      { agentId: 'main', prompt: 'Pivot to main' },
      { agentId: memberAgentId, prompt: 'Pivot to member' },
      { prompt: 'Fallback to first owner agent' },
    ]) {
      const res = await fetch(`${server.url}/webhooks/trigger/${globalHook.id}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${globalHook.secret}`,
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      const errJson = (await res.json()) as { error: string };
      expect(errJson.error).toMatch(/agent_id/i);
    }
    expect(sendSpy).not.toHaveBeenCalled();

    const failedDeliveries = server.db.db
      .prepare('SELECT status_code, ok, error FROM webhook_deliveries WHERE webhook_id = ?')
      .all(globalHook.id) as Array<{ status_code: number; ok: number; error: string }>;
    expect(failedDeliveries).toHaveLength(3);
    expect(failedDeliveries.every((d) => d.status_code === 400 && d.ok === 0)).toBe(true);
  });

  it('3. enforces bounded timestamp + nonce replay protection on HMAC webhooks while preserving legacy callers', async () => {
    const { server, admin } = await startTestHost();
    const hook = insertWebhook(server, {
      agentId: 'main',
      ownerUserId: admin.id,
      name: 'HMAC Replay Hook',
    });
    vi.spyOn(server.kernel, 'sendPrompt').mockReturnValue({ accepted: true });

    const body = JSON.stringify({ prompt: 'hello' });

    // Legacy non-timestamped HMAC still works
    const legacySig = signWebhookHmac(hook.secret, body);
    const legacyRes = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-signature-256': `sha256=${legacySig}`,
      },
      body,
    });
    expect(legacyRes.status).toBe(200);

    // Timestamp (seconds) + nonce HMAC succeeds once, then replay is rejected with 401
    const tsSec = String(Math.floor(Date.now() / 1000));
    const nonce1 = `nonce-${uuid()}`;
    const sig1 = signWebhookHmac(hook.secret, `${tsSec}.${nonce1}.${body}`);
    const okTsNonce = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': tsSec,
        'x-rokbot-nonce': nonce1,
        'x-rokbot-signature-256': `sha256=${sig1}`,
      },
      body,
    });
    expect(okTsNonce.status).toBe(200);

    // Replaying exact same nonce (even with a newly signed timestamp) -> 401
    const tsSec2 = String(Math.floor(Date.now() / 1000) + 1);
    const sigReplayNonce = signWebhookHmac(hook.secret, `${tsSec2}.${nonce1}.${body}`);
    const replayNonceRes = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': tsSec2,
        'x-rokbot-nonce': nonce1,
        'x-rokbot-signature-256': `sha256=${sigReplayNonce}`,
      },
      body,
    });
    expect(replayNonceRes.status).toBe(401);

    // Timestamp (ms) without nonce succeeds once, then identical replay is rejected with 401
    const tsMs = String(Date.now());
    const sigTsOnly = signWebhookHmac(hook.secret, `${tsMs}.${body}`);
    const okTsOnly = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': tsMs,
        'x-rokbot-signature-256': `sha256=${sigTsOnly}`,
      },
      body,
    });
    expect(okTsOnly.status).toBe(200);

    const replayTsOnly = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': tsMs,
        'x-rokbot-signature-256': `sha256=${sigTsOnly}`,
      },
      body,
    });
    expect(replayTsOnly.status).toBe(401);

    // Expired timestamp (> 5 min skew) -> 401
    const expiredTs = String(Date.now() - WEBHOOK_TIMESTAMP_WINDOW_MS - 30_000);
    const expiredNonce = `nonce-${uuid()}`;
    const expiredSig = signWebhookHmac(hook.secret, `${expiredTs}.${expiredNonce}.${body}`);
    const expiredRes = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': expiredTs,
        'x-rokbot-nonce': expiredNonce,
        'x-rokbot-signature-256': `sha256=${expiredSig}`,
      },
      body,
    });
    expect(expiredRes.status).toBe(401);

    // Nonce without timestamp -> 401; malformed timestamp -> 401; legacy rawBody sig with timestamp header -> 401
    const nonceOnlyRes = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-nonce': `nonce-${uuid()}`,
        'x-rokbot-signature-256': `sha256=${legacySig}`,
      },
      body,
    });
    expect(nonceOnlyRes.status).toBe(401);

    const badTsRes = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': 'not-a-timestamp',
        'x-rokbot-signature-256': `sha256=${legacySig}`,
      },
      body,
    });
    expect(badTsRes.status).toBe(401);

    const untrustedTsRes = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': String(Date.now()),
        'x-rokbot-signature-256': `sha256=${legacySig}`,
      },
      body,
    });
    expect(untrustedTsRes.status).toBe(401);
  });

  it('3b. rejects replays of future-dated (+4m59s) webhooks past +5m01s within the 2x timestamp acceptance window', async () => {
    const { server, admin } = await startTestHost();
    const hook = insertWebhook(server, {
      agentId: 'main',
      ownerUserId: admin.id,
      name: 'Future Skew Replay Hook',
    });
    const sendSpy = vi.spyOn(server.kernel, 'sendPrompt').mockReturnValue({ accepted: true });

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    const body = JSON.stringify({ prompt: 'future-skew-check' });
    const futureTsMs = String(t0 + WEBHOOK_TIMESTAMP_WINDOW_MS - 1_000); // t0 + 4m59s
    const nonce = `future-nonce-${uuid()}`;
    const sigWithNonce = signWebhookHmac(hook.secret, `${futureTsMs}.${nonce}.${body}`);
    const sigTsOnly = signWebhookHmac(hook.secret, `${futureTsMs}.${body}`);

    const initialNonceRes = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': futureTsMs,
        'x-rokbot-nonce': nonce,
        'x-rokbot-signature-256': `sha256=${sigWithNonce}`,
      },
      body,
    });
    expect(initialNonceRes.status).toBe(200);

    const initialTsOnlyRes = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': futureTsMs,
        'x-rokbot-signature-256': `sha256=${sigTsOnly}`,
      },
      body,
    });
    expect(initialTsOnlyRes.status).toBe(200);
    expect(sendSpy).toHaveBeenCalledTimes(2);

    // Advance to t0 + 5m01s: original 5m replay TTL would have expired while ts is still within +/-5m
    vi.setSystemTime(t0 + WEBHOOK_TIMESTAMP_WINDOW_MS + 1_000);

    const replayAt5m01sNonce = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': futureTsMs,
        'x-rokbot-nonce': nonce,
        'x-rokbot-signature-256': `sha256=${sigWithNonce}`,
      },
      body,
    });
    expect(replayAt5m01sNonce.status).toBe(401);
    await expect(replayAt5m01sNonce.json()).resolves.toMatchObject({ error: 'webhook replay detected' });

    const replayAt5m01sTsOnly = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': futureTsMs,
        'x-rokbot-signature-256': `sha256=${sigTsOnly}`,
      },
      body,
    });
    expect(replayAt5m01sTsOnly.status).toBe(401);
    await expect(replayAt5m01sTsOnly.json()).resolves.toMatchObject({ error: 'webhook replay detected' });

    // Still rejected near the end of the acceptance window (t0 + 9m58s, 4m59s after futureTsMs)
    vi.setSystemTime(t0 + 2 * WEBHOOK_TIMESTAMP_WINDOW_MS - 2_000);
    const replayAt9m58s = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-timestamp': futureTsMs,
        'x-rokbot-signature-256': `sha256=${sigTsOnly}`,
      },
      body,
    });
    expect(replayAt9m58s.status).toBe(401);
    expect(sendSpy).toHaveBeenCalledTimes(2);
  });

  it('4. parses full bounded 256 KiB payload before truncating derived strings and avoids mid-UTF-8 splits', async () => {
    const { server, admin } = await startTestHost();
    const hook = insertWebhook(server, {
      agentId: 'main',
      ownerUserId: admin.id,
      name: 'Large UTF8 Hook',
    });
    const sendSpy = vi.spyOn(server.kernel, 'sendPrompt').mockReturnValue({ accepted: true });

    // > 16 KiB JSON payload where multi-byte CJK/emoji padding precedes `prompt`
    const largeJsonBody = JSON.stringify({
      padding: `${'中'.repeat(6000)}${'🚀'.repeat(100)}`,
      prompt: 'Prompt parsed past 16 KiB boundary',
    });
    expect(Buffer.byteLength(largeJsonBody, 'utf8')).toBeGreaterThan(18_000);
    expect(Buffer.byteLength(largeJsonBody, 'utf8')).toBeLessThan(256 * 1024);

    const jsonRes = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hook.secret}`,
      },
      body: largeJsonBody,
    });
    expect(jsonRes.status).toBe(200);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'main',
        prompt: 'Prompt parsed past 16 KiB boundary',
        role: 'automation',
      }),
    );

    // Non-JSON payload spanning 16 KiB with 3-byte/4-byte UTF-8 aligned to cross byte 16384 mid-character
    sendSpy.mockClear();
    const nonJsonText = `ab${'🚀'.repeat(5000)}${'汉'.repeat(2000)}`;
    const nonJsonRes = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        Authorization: `Bearer ${hook.secret}`,
      },
      body: nonJsonText,
    });
    expect(nonJsonRes.status).toBe(200);
    const promptSent = String(sendSpy.mock.calls[0]![0].prompt);
    expect(promptSent).not.toContain('\uFFFD');

    const logs = server.db.db
      .prepare('SELECT payload_json FROM webhook_deliveries WHERE webhook_id = ? ORDER BY received_at_ms ASC')
      .all(hook.id) as Array<{ payload_json: string }>;
    expect(logs).toHaveLength(2);
    for (const row of logs) {
      expect(row.payload_json).not.toContain('\uFFFD');
    }

    // Over 256 KiB still fails with 413
    const tooLargeRes = await fetch(`${server.url}/webhooks/trigger/${hook.id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hook.secret}`,
      },
      body: 'a'.repeat(256 * 1024 + 100),
    });
    expect(tooLargeRes.status).toBe(413);
  });

  it('5. enforces assertSafeEndpointUrlSync SSRF validation on POST/PATCH/PUT /local/webhooks matching admin localhost policy', async () => {
    const { server, adminBearer, memberToken, memberAgentId } = await startTestHost();

    const blockedAlways = [
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://10.0.0.5/hook',
      'http://172.16.0.1/hook',
      'http://192.168.1.50/hook',
      'http://100.64.0.1/hook',
      'file:///etc/passwd',
      'ftp://hooks.example.com/hook',
      'not-a-valid-url',
    ];

    // Member cannot create webhooks targeting localhost OR private/metadata/non-HTTP URLs
    for (const badUrl of [
      ...blockedAlways,
      'http://127.0.0.1:8080/hook',
      'http://localhost:3000/hook',
      'http://[::1]:8080/hook',
    ]) {
      const res = await fetch(`${server.url}/local/webhooks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'SSRF Member',
          agentId: memberAgentId,
          direction: 'outbound',
          targetUrl: badUrl,
        }),
      });
      expect(res.status).toBe(400);
    }

    // Member can create public HTTPS webhook and PATCH rejects SSRF URLs
    const memberCreate = await fetch(`${server.url}/local/webhooks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Member Public Hook',
        agentId: memberAgentId,
        direction: 'outbound',
        targetUrl: 'https://hooks.example.com/ok',
      }),
    });
    expect(memberCreate.status).toBe(201);
    const memberHookId = ((await memberCreate.json()) as { id: string }).id;

    for (const badPatchUrl of ['http://127.0.0.1:9999/hook', 'http://169.254.169.254/latest', 'http://10.1.2.3/hook']) {
      const patchRes = await fetch(`${server.url}/local/webhooks/${memberHookId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetUrl: badPatchUrl }),
      });
      expect(patchRes.status).toBe(400);
      const putRes = await fetch(`${server.url}/local/webhooks/${memberHookId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetUrl: badPatchUrl }),
      });
      expect(putRes.status).toBe(400);
    }

    // Admin still gets blocked on metadata/private IPs, but allowed on localhost
    for (const badAdminUrl of blockedAlways) {
      const res = await fetch(`${server.url}/local/webhooks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminBearer}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'SSRF Admin',
          agentId: 'main',
          direction: 'outbound',
          targetUrl: badAdminUrl,
        }),
      });
      expect(res.status).toBe(400);
    }

    const adminLocalCreate = await fetch(`${server.url}/local/webhooks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminBearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Local Admin Hook',
        agentId: 'main',
        direction: 'outbound',
        targetUrl: 'http://127.0.0.1:9001/hook',
      }),
    });
    expect(adminLocalCreate.status).toBe(201);
    const adminHookId = ((await adminLocalCreate.json()) as { id: string }).id;

    const adminBadPatch = await fetch(`${server.url}/local/webhooks/${adminHookId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminBearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: 'http://192.168.1.50/hook' }),
    });
    expect(adminBadPatch.status).toBe(400);

    const adminGoodPatch = await fetch(`${server.url}/local/webhooks/${adminHookId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminBearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: 'http://localhost:9002/hook' }),
    });
    expect(adminGoodPatch.status).toBe(200);
  });
});
