import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FREE_MODEL_PRESETS } from '../src/kernel/model-presets.js';
import { verifyWebhookHmac, signWebhookHmac } from '../src/kernel/scheduler.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

const cleanupItems: Array<{ server?: HostServer; httpServer?: http.Server; dir?: string }> = [];

afterEach(async () => {
  while (cleanupItems.length > 0) {
    const item = cleanupItems.pop()!;
    if (item.server) await item.server.stop();
    if (item.httpServer) {
      await new Promise<void>((resolve) => item.httpServer!.close(() => resolve()));
    }
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function startTestHost(opts: { webDistDir?: string; forceDemoLlm?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r14-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: opts.forceDemoLlm ?? true,
    webDistDir: opts.webDistDir,
  });
  server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'admin-password-1' });
  await server.start(false);

  const adminLogin = server.auth.login(
    { deviceName: 'AdminDesktop', platform: 'desktop', clientDeviceId: 'adm-1', username: 'admin', password: 'admin-password-1' },
    server.url,
  );

  const member = server.auth.createUser({
    username: 'member1',
    displayName: 'Member One',
    password: 'member-password-1',
    role: 'member',
  });
  const memberLogin = server.auth.login(
    { deviceName: 'MemberPhone', platform: 'ios', clientDeviceId: 'mem-1', username: 'member1', password: 'member-password-1' },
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
  };
}

describe('Round 14: Free Model Presets, Webhooks, Admin UI & Performance', () => {
  it('exposes curated FREE_MODEL_PRESETS and quick-connects without clobbering existing defaultRoute', async () => {
    const { server, adminToken, memberToken, adminCookie } = await startTestHost();

    expect(FREE_MODEL_PRESETS.map((p) => p.id)).toEqual([
      'openrouter-free',
      'groq-free',
      'github-models',
      'gemini-free',
      'siliconflow-free',
      'cerebras-free',
      'deepseek-official',
      'ollama-local',
      'lmstudio-local',
    ]);

    const presetsRes = await fetch(`${server.url}/local/models/presets`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(presetsRes.status).toBe(200);
    const presetsJson = (await presetsRes.json()) as { ok: boolean; presets: Array<{ id: string; requiresKey: boolean; models: string[] }> };
    expect(presetsJson.ok).toBe(true);
    expect(presetsJson.presets).toHaveLength(9);
    const orFree = presetsJson.presets.find((p) => p.id === 'openrouter-free')!;
    expect(orFree.requiresKey).toBe(true);
    expect(orFree.models).toContain('deepseek/deepseek-r1:free');
    expect(presetsJson.presets.find((p) => p.id === 'ollama-local')!.requiresKey).toBe(false);

    // Member without admin step-up is rejected
    const forbiddenRes = await fetch(`${server.url}/local/models/quick-connect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: 'ollama-local' }),
    });
    expect(forbiddenRes.status).toBe(403);

    // requiresKey: true preset rejects missing apiKey
    const missingKeyRes = await fetch(`${server.url}/local/models/quick-connect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: 'openrouter-free' }),
    });
    expect(missingKeyRes.status).toBe(400);

    // Set an explicit custom active defaultRoute first
    const customDefaultPut = await fetch(`${server.url}/local/model`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        providers: [
          { id: 'prov-existing', name: 'Existing Custom', apiFormat: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-existing-secret' },
        ],
        profiles: [
          { id: 'prof-existing-main', name: 'Existing Main', providerId: 'prov-existing', model: 'gpt-existing' },
        ],
        defaultRoute: { profileId: 'prof-existing-main', effort: 'high', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      }),
    });
    expect(customDefaultPut.status).toBe(200);

    // Quick-connect OpenRouter Free WITHOUT setAsDefault -> preserves existing defaultRoute and never leaks apiKey
    const qc1Res = await fetch(`${server.url}/local/models/quick-connect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        presetId: 'openrouter-free',
        apiKey: 'sk-or-secret-value',
        model: 'deepseek/deepseek-r1:free',
      }),
    });
    expect(qc1Res.status).toBe(200);
    const qc1Text = await qc1Res.text();
    expect(qc1Text).not.toContain('sk-or-secret-value');
    expect(qc1Text).not.toContain('sk-existing-secret');
    const qc1 = JSON.parse(qc1Text) as {
      ok: boolean;
      providerId: string;
      profileId: string;
      defaultRouteChanged: boolean;
      config: {
        providers: Array<{ id: string; hasApiKey: boolean; apiKey?: string }>;
        profiles: Array<{ id: string; model: string; providerId: string }>;
        defaultRoute: { profileId: string; effort: string };
      };
    };
    expect(qc1.ok).toBe(true);
    expect(qc1.defaultRouteChanged).toBe(false);
    expect(qc1.config.defaultRoute).toEqual({ profileId: 'prof-existing-main', effort: 'high', fallbacks: [] });
    const addedProv = qc1.config.providers.find((p) => p.id === 'prov-openrouter-free')!;
    expect(addedProv.hasApiKey).toBe(true);
    expect(addedProv.apiKey).toBeUndefined();
    expect(qc1.config.profiles.some((p) => p.id === qc1.profileId && p.model === 'deepseek/deepseek-r1:free')).toBe(true);

    // Admin API quick-connect Ollama local (requiresKey: false) WITH setAsDefault: true
    const adminPresets = await fetch(`${server.url}/admin/api/models/presets`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminPresets.status).toBe(200);

    const qc2Res = await fetch(`${server.url}/admin/api/models/quick-connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
      body: JSON.stringify({ presetId: 'ollama-local', setAsDefault: true }),
    });
    expect(qc2Res.status).toBe(200);
    const qc2 = (await qc2Res.json()) as {
      ok: boolean;
      defaultRouteChanged: boolean;
      profileId: string;
      config: { defaultRoute: { profileId: string }; profiles: Array<{ id: string; model: string }> };
    };
    expect(qc2.defaultRouteChanged).toBe(true);
    expect(qc2.config.defaultRoute.profileId).toBe(qc2.profileId);
    expect(qc2.config.profiles.some((p) => p.model === 'qwen2.5:14b')).toBe(true);
    expect(qc2.config.profiles.some((p) => p.model === 'llama3.2')).toBe(true);
  });

  it('supports /local/webhooks CRUD, HMAC outbound test delivery, logs, SSRF guard, and inbound turn dispatch', async () => {
    const { server, adminToken } = await startTestHost();

    // Start local HTTP receiver to capture signed outbound webhooks
    const received: Array<{ event: string | undefined; sig: string | undefined; rawBody: string; parsed: Record<string, unknown> }> = [];
    const receiver = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        received.push({
          event: req.headers['x-rokbot-event'] as string | undefined,
          sig: req.headers['x-rokbot-signature'] as string | undefined,
          rawBody,
          parsed: JSON.parse(rawBody) as Record<string, unknown>,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ received: true }));
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    cleanupItems.push({ httpServer: receiver });
    const receiverPort = (receiver.address() as { port: number }).port;

    // 1. Create outbound+inbound webhook via POST /local/webhooks
    const createRes = await fetch(`${server.url}/local/webhooks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'R14 Test Hook',
        agentId: 'main',
        direction: 'both',
        targetUrl: `http://127.0.0.1:${receiverPort}/hook`,
        events: ['message.created', 'reply.completed', 'approval.requested', 'task.completed'],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      ok: boolean;
      id: string;
      secret: string;
      webhook: { id: string; agentId: string; direction: string; inboundUrl: string; events: string[] };
    };
    expect(created.ok).toBe(true);
    expect(created.secret).toBeTruthy();
    expect(created.webhook.direction).toBe('both');
    expect(created.webhook.inboundUrl).toBe(`/webhooks/trigger/${created.id}`);

    // 2. List webhooks (?agentId=main) - secret must NOT be returned
    const listRes = await fetch(`${server.url}/local/webhooks?agentId=main`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(created.secret);
    const listJson = JSON.parse(listText) as { webhooks: Array<{ id: string }> };
    expect(listJson.webhooks.some((w) => w.id === created.id)).toBe(true);

    // 3. Test delivery via POST /local/webhooks/:id/test
    const testRes = await fetch(`${server.url}/local/webhooks/${created.id}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as { ok: boolean; delivery: { statusCode: number } };
    expect(testJson.ok).toBe(true);
    expect(testJson.delivery.statusCode).toBe(200);

    expect(received).toHaveLength(1);
    expect(received[0]!.event).toBe('test');
    expect(verifyWebhookHmac(created.secret, received[0]!.rawBody, received[0]!.sig)).toBe(true);

    // 4. Verify async kernel events: message.created, reply.completed, approval.requested, task.completed
    server.kernel.sendPrompt({
      agentId: 'main',
      userId: server.db.getAgentRecord('main')!.ownerUserId,
      clientNonce: uuid(),
      prompt: 'trigger approval',
    });
    await server.kernel.drainAgent('main');
    server.db.mutateAgentTask('main', { op: 'create', title: 'Complete deployment', done: true });
    await server.kernel.drainWebhooks();

    const eventsDelivered = received.map((r) => r.event);
    expect(eventsDelivered).toContain('message.created');
    expect(eventsDelivered).toContain('approval.requested');
    expect(eventsDelivered).toContain('reply.completed');
    expect(eventsDelivered).toContain('task.completed');

    for (const item of received) {
      expect(verifyWebhookHmac(created.secret, item.rawBody, item.sig)).toBe(true);
    }

    // Check logs endpoint
    const logsRes = await fetch(`${server.url}/local/webhooks/${created.id}/logs`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(logsRes.status).toBe(200);
    const logsJson = (await logsRes.json()) as { logs: Array<{ statusCode: number; ok: boolean }> };
    expect(logsJson.logs.length).toBeGreaterThanOrEqual(5);
    expect(logsJson.logs.every((l) => l.ok && l.statusCode === 200)).toBe(true);

    // 5. Inbound trigger /webhooks/trigger/:id dispatches a real Bot turn
    const beforeLen = server.db.getTranscriptTail('main', undefined, 200).entries.length;
    const inboundPayload = JSON.stringify({ event: 'ci.finished', message: 'Inbound webhook turn hello' });
    const badInbound = await fetch(`${server.url}${created.webhook.inboundUrl}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-signature-256': 'sha256=deadbeef' },
      body: inboundPayload,
    });
    expect(badInbound.status).toBe(401);

    const sig = signWebhookHmac(created.secret, inboundPayload);
    const okInbound = await fetch(`${server.url}${created.webhook.inboundUrl}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-signature-256': `sha256=${sig}` },
      body: inboundPayload,
    });
    expect(okInbound.status).toBe(200);
    const inboundJson = (await okInbound.json()) as { ok: boolean; triggered: boolean; dispatched: boolean; agentId: string };
    expect(inboundJson.dispatched).toBe(true);
    expect(inboundJson.agentId).toBe('main');

    await server.kernel.drainAgent('main');
    await server.kernel.drainWebhooks();
    const afterTail = server.db.getTranscriptTail('main', undefined, 200).entries;
    expect(afterTail.length).toBeGreaterThan(beforeLen);
    expect(
      afterTail.some((e) => e.kind === 'message' && String((e as { content?: string }).content).includes('Inbound webhook turn hello')),
    ).toBe(true);

    // 6. SSRF check blocks link-local metadata 169.254.169.254 at both CRUD and delivery time
    const ssrfRes = await fetch(`${server.url}/local/webhooks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'SSRF Metadata Hook',
        agentId: 'main',
        direction: 'outbound',
        targetUrl: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      }),
    });
    expect(ssrfRes.status).toBe(400);

    const ssrfStoredId = uuid();
    server.db.db
      .prepare(
        `INSERT INTO webhooks (id, agent_id, owner_user_id, name, direction, target_url, events_json, secret, enabled, created_at_ms)
         VALUES (?, 'main', ?, 'Stored SSRF Metadata Hook', 'outbound', 'http://169.254.169.254/latest/meta-data/iam/security-credentials/', '["*"]', 'ssrf-secret', 1, ?)`,
      )
      .run(ssrfStoredId, server.db.getAgentRecord('main')!.ownerUserId, Date.now());
    const ssrfTest = await fetch(`${server.url}/local/webhooks/${ssrfStoredId}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(ssrfTest.status).toBe(200);
    const ssrfTestJson = (await ssrfTest.json()) as { ok: boolean; delivery: { statusCode: number; error: string } };
    expect(ssrfTestJson.ok).toBe(false);
    expect(ssrfTestJson.delivery.statusCode).toBe(0);
    expect(ssrfTestJson.delivery.error).toMatch(/169\.254\.169\.254|link-local|metadata/i);

    // 7. PATCH and DELETE webhook
    const patchRes = await fetch(`${server.url}/local/webhooks/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed Hook', enabled: false }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { webhook: { name: string; enabled: boolean } };
    expect(patchJson.webhook.name).toBe('Renamed Hook');
    expect(patchJson.webhook.enabled).toBe(false);

    const delRes = await fetch(`${server.url}/local/webhooks/${created.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.status).toBe(200);
  });

  it('uses only configured inbound webhook auth headers and restores defaults when cleared', async () => {
    const { server, adminToken } = await startTestHost();
    const headers = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
    const collectionUrl = `${server.url}/local/webhooks`;
    const created = await fetch(collectionUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Codeup', agentId: 'main', inboundTokenHeader: 'X-Codeup-Token' }),
    });
    expect(created.status).toBe(201);
    const { id, secret, webhook } = await created.json() as {
      id: string; secret: string; webhook: { inboundUrl: string; inboundTokenHeader: string };
    };
    expect(webhook.inboundTokenHeader).toBe('x-codeup-token');

    const webhookUrl = `${collectionUrl}/${id}`;
    const configure = (patch: Record<string, unknown>) => fetch(webhookUrl, {
      method: 'PATCH', headers, body: JSON.stringify(patch),
    });
    expect((await configure({ inboundSignatureHeader: 'X-Codeup-Token' })).status).toBe(400);
    expect((await configure({ inboundSignatureHeader: 'invalid: value' })).status).toBe(400);
    for (const header of [' Host ', 'Content-Length', 'Content-Type', 'Transfer-Encoding', 'Connection', 'Cookie', 'Accept', 'User-Agent']) {
      expect((await configure({ inboundSignatureHeader: header })).status, header).toBe(400);
    }
    expect((await configure({ inboundTokenHeader: 'Host' })).status).toBe(400);

    const payload = '{"event":"push"}';
    const signature = `sha256=${signWebhookHmac(secret, payload)}`;
    const trigger = (auth: Record<string, string>, body = payload) => fetch(`${server.url}${webhook.inboundUrl}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body,
    });
    expect((await trigger({ 'X-Codeup-Token': 'wrong-secret' })).status).toBe(401);
    expect((await trigger({ Authorization: `Bearer ${secret}` })).status).toBe(401);
    expect((await trigger({ 'X-RokBot-Signature-256': signature })).status).toBe(401);
    expect((await trigger({ 'X-RokBot-Signature': signature })).status).toBe(401);
    expect((await trigger({ 'X-Codeup-Token': secret })).status).toBe(200);
    expect((await trigger({ 'X-Codeup-Token': signature }, '{}')).status).toBe(401);
    expect((await trigger({ 'X-Codeup-Token': signature })).status).toBe(200);

    expect((await configure({ inboundSignatureHeader: 'X-Hub-Signature-256' })).status).toBe(200);
    expect((await trigger({ 'X-Codeup-Token': secret })).status).toBe(200);
    expect((await trigger({ 'X-Hub-Signature-256': signature }, '{}')).status).toBe(401);
    expect((await trigger({ 'X-Hub-Signature-256': signature })).status).toBe(200);

    expect((await configure({ inboundTokenHeader: null })).status).toBe(200);
    expect((await trigger({ 'X-Codeup-Token': secret })).status).toBe(401);
    expect((await trigger({ Authorization: `Bearer ${secret}` })).status).toBe(401);
    expect((await trigger({ 'X-RokBot-Signature-256': signature })).status).toBe(401);
    expect((await trigger({ 'X-Hub-Signature-256': secret })).status).toBe(401);
    expect((await trigger({ 'X-Hub-Signature-256': signature })).status).toBe(200);

    expect((await configure({ inboundTokenHeader: null, inboundSignatureHeader: null })).status).toBe(200);
    expect((await trigger({ 'X-Codeup-Token': secret })).status).toBe(401);
    expect((await trigger({ Authorization: `Bearer ${secret}` })).status).toBe(200);
    expect((await trigger({ 'X-RokBot-Signature': signature })).status).toBe(200);
    await server.kernel.drainAgent('main');
  });

  it('serves Admin UI quick-connect & deduplicated Plugins Marketplace with custom JSON installer', async () => {
    const { server, adminCookie } = await startTestHost();

    expect(ADMIN_HTML).toContain('免费 / 本地模型一键接入');
    expect(ADMIN_HTML).toContain('/models/presets');
    expect(ADMIN_HTML).toContain('/models/quick-connect');
    expect(ADMIN_HTML).toContain('插件扩展平台 (Plugins & UI Slots)');
    expect(ADMIN_HTML).toContain('安装自定义插件 JSON');

    // Admin Plugins Marketplace excludes MCP connector duplicates
    const mktRes = await fetch(`${server.url}/admin/api/plugins/marketplace`, {
      headers: { Cookie: adminCookie },
    });
    expect(mktRes.status).toBe(200);
    const mktJson = (await mktRes.json()) as { items: Array<{ id: string }> };
    expect(mktJson.items.some((i) => i.id.startsWith('mcp-'))).toBe(false);
    expect(mktJson.items.some((i) => i.id === 'gmail')).toBe(false);
    expect(mktJson.items.some((i) => i.id === 'markdown-exporter')).toBe(true);
    expect(mktJson.items.some((i) => i.id === 'coding-workbench')).toBe(true);
    expect(mktJson.items.some((i) => i.id === 'ui-aurora-theme')).toBe(false);

    // Custom plugin JSON install strips inline script XSS
    const customRes = await fetch(`${server.url}/admin/api/plugins/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
      body: JSON.stringify({
        manifest: {
          id: 'custom-r14-widget',
          name: { zh: '测试扩展', en: 'Test Widget' },
          version: '1.0.0',
          category: 'ui',
          ui: {
            panelHtml: '<div>Safe<script>alert(1)</script><button onclick="evil()">Go</button></div>',
          },
        },
      }),
    });
    expect(customRes.status).toBe(200);
    const customJson = (await customRes.json()) as { manifest: { ui: { panelHtml: string } } };
    expect(customJson.manifest.ui.panelHtml).not.toContain('<script');
    expect(customJson.manifest.ui.panelHtml).not.toContain('onclick=');
  });

  it('creates SQLite performance indexes and returns ETag / Cache-Control / 304 on /avatars/* and web-dist assets', async () => {
    const webDist = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-webdist-'));
    cleanupItems.push({ dir: webDist });
    fs.mkdirSync(path.join(webDist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><body>Web</body></html>');
    fs.writeFileSync(path.join(webDist, 'assets', 'app-1a2b3c4d.js'), 'console.log("rokbot");');

    const { server, adminToken } = await startTestHost({ webDistDir: webDist });

    // 1. Verify SQLite indexes exist
    const indexes = (
      server.db.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(indexes).toContain('idx_webhooks_agent_enabled');
    expect(indexes).toContain('idx_plugins_enabled');
    expect(indexes).toContain('idx_transcript_agent_ts');

    // 2. Verify /web/assets/* hashed asset Cache-Control + ETag + 304
    const asset1 = await fetch(`${server.url}/web/assets/app-1a2b3c4d.js`);
    expect(asset1.status).toBe(200);
    expect(asset1.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const assetEtag = asset1.headers.get('etag');
    expect(assetEtag).toBeTruthy();

    const asset304 = await fetch(`${server.url}/web/assets/app-1a2b3c4d.js`, {
      headers: { 'If-None-Match': assetEtag! },
    });
    expect(asset304.status).toBe(304);

    // 3. Verify /web/index.html uses no-cache + ETag + 304
    const html1 = await fetch(`${server.url}/web/`);
    expect(html1.status).toBe(200);
    expect(html1.headers.get('cache-control')).toBe('no-cache, must-revalidate');
    const htmlEtag = html1.headers.get('etag')!;
    const html304 = await fetch(`${server.url}/web/`, {
      headers: { 'If-None-Match': htmlEtag },
    });
    expect(html304.status).toBe(304);

    // 4. Verify /avatars/:id Cache-Control + ETag + 304 (even with weak ETag header)
    const genRes = await fetch(`${server.url}/local/avatar/generate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', prompt: 'blue geometric orb' }),
    });
    expect(genRes.status).toBe(200);
    const genJson = (await genRes.json()) as { dataUrl: string };
    const pngBase64 = genJson.dataUrl.split(',')[1]!;
    const setAvRes = await fetch(`${server.url}/api/setAgentAvatarBytes`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'main', pngBase64 }),
    });
    expect(setAvRes.status).toBe(200);
    const setAvJson = (await setAvRes.json()) as { avatarUrl: string };
    // Unsigned unauthenticated returns 404
    const unsignedAv = await fetch(`${server.url}/avatars/main`);
    expect(unsignedAv.status).toBe(404);
    const av1 = await fetch(`${server.url}${setAvJson.avatarUrl}`);
    expect(av1.status).toBe(200);
    expect(av1.headers.get('cache-control')).toBe('private, max-age=3600');
    const avEtag = av1.headers.get('etag')!;
    const av304 = await fetch(`${server.url}${setAvJson.avatarUrl}`, {
      headers: { 'If-None-Match': `W/${avEtag}` },
    });
    expect(av304.status).toBe(304);
  });
});
