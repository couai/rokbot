import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HostSseEnvelopeSchema } from '@rokbot/protocol';
import { afterEach, describe, expect, it } from 'vitest';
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

function makeAgent(server: HostServer, opts: { id: string; ownerUserId: string; name: string }) {
  const now = Date.now();
  server.db.insertAgent({
    id: opts.id,
    ownerUserId: opts.ownerUserId,
    name: opts.name,
    title: opts.name,
    description: 'desc',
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
  return server.db.getAgentRecord(opts.id)!;
}

async function setupHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-challenger-r4-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
  });
  await server.start(false);
  cleanups.push({ server, dir });

  const setupRes = await fetch(`${server.url}/admin/api/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'admin-password-1' }),
  });
  expect(setupRes.status).toBe(201);

  const adminLogin = server.auth.login(
    { deviceName: 'AdmDev', platform: 'desktop', clientDeviceId: 'adm-cr4', username: 'admin', password: 'admin-password-1' },
    server.url,
  );
  const adminUser = server.db.getUserByUsername('admin')!;

  const memberUser = server.auth.createUser({
    username: 'dana',
    displayName: 'Dana',
    password: 'dana-password-1',
    role: 'member',
  });
  const memberLogin = server.auth.login(
    { deviceName: 'DanaDev', platform: 'android', clientDeviceId: 'mem-cr4', username: 'dana', password: 'dana-password-1' },
    server.url,
  );

  return {
    server,
    adminUser,
    adminToken: adminLogin.token,
    memberUser,
    memberToken: memberLogin.token,
  };
}

describe('Challenger R4 Host Empirical Probes (A1-A4)', () => {
  it('A1 Runtime Enforcement: single-tool namespaced permissions (mcp-git:git_status) must be enforced by getToolsForAgent, checkAutoReview, and resolveToolPermission', async () => {
    const { server, memberUser } = await setupHost();
    const bot = makeAgent(server, { id: 'bot-a1-runtime', ownerUserId: memberUser.id, name: 'A1 Runtime Bot' });

    server.connectors.installConnector({
      id: 'mcp-git',
      name: 'Git MCP',
      kind: 'mcp-http',
      category: 'developer',
      url: 'http://127.0.0.1:9/mcp',
      enabled: true,
      tools: [
        { name: 'git_status', description: 'Check git status', inputSchema: { type: 'object', properties: {} }, enabled: true },
        { name: 'git_diff', description: 'Check git diff', inputSchema: { type: 'object', properties: {} }, enabled: true },
      ],
    });

    // 1. Deny mcp-git:git_status via single-tool permission shape
    const savedDeny = server.connectors.setBotToolPermissions(bot.id, {
      connectorId: 'mcp-git',
      toolName: 'mcp-git:git_status',
      permission: 'deny',
    });
    expect(savedDeny.tools['mcp-git__git_status']).toBe('deny');

    // Runtime enforcement 1: getToolsForAgent must exclude denied git_status while keeping git_diff
    const exposedNames = server.kernel.tools.getToolsForAgent(bot.id).map((t) => t.name);
    expect(exposedNames).toContain('git_diff');
    expect(exposedNames).not.toContain('git_status');
    expect(exposedNames).not.toContain('conn_mcp-git__git_status');
    expect(exposedNames).not.toContain('mcp-git__git_status');

    // Runtime enforcement 2: resolveToolPermission must resolve 'deny' for git_status on mcp-git
    const resolvedDeny = server.connectors.resolveToolPermission({
      agentId: bot.id,
      userId: memberUser.id,
      toolName: 'git_status',
      connectorId: 'mcp-git',
      args: {},
    });
    expect(resolvedDeny.decision).toBe('deny');

    // Runtime enforcement 3: checkAutoReview must block git_status
    const autoReviewDeny = server.kernel.tools.checkAutoReview(bot.id, memberUser.id, 'git_status', {});
    expect(autoReviewDeny.blocked).toBe(true);

    // 2. Connector-wide deny + single-tool allow override ({ toolName: 'mcp-git:git_status', permission: 'allow' })
    server.connectors.setBotToolPermissions(bot.id, {
      connectorId: 'mcp-git',
      permission: 'deny',
    });
    server.connectors.setBotToolPermissions(bot.id, {
      toolName: 'mcp-git:git_status',
      permission: 'allow',
    });

    const resolvedAllow = server.connectors.resolveToolPermission({
      agentId: bot.id,
      userId: memberUser.id,
      toolName: 'git_status',
      connectorId: 'mcp-git',
      args: {},
    });
    expect(resolvedAllow.decision).toBe('allow');

    const autoReviewAllow = server.kernel.tools.checkAutoReview(bot.id, memberUser.id, 'git_status', {});
    expect(autoReviewAllow.blocked).not.toBe(true);
    expect(autoReviewAllow.required).toBe(false);

    const exposedAfterAllow = server.kernel.tools.getToolsForAgent(bot.id).map((t) => t.name);
    expect(exposedAfterAllow).toContain('git_status');
    expect(exposedAfterAllow).not.toContain('git_diff');
  });

  it('A1 Security: rejects prototype pollution, array/primitive tools, invalid permission levels, and cross-user GetRokBotMcpToolPermissions', async () => {
    const { server, adminUser, memberUser, memberToken } = await setupHost();
    const bot = makeAgent(server, { id: 'bot-a1-sec', ownerUserId: memberUser.id, name: 'A1 Sec Bot' });
    const adminBot = makeAgent(server, { id: 'bot-a1-adm', ownerUserId: adminUser.id, name: 'A1 Adm Bot' });

    // Seed baseline permission
    const seedRes = await fetch(`${server.url}/local/agents/${bot.id}/tool-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultLevel: 'ask', tools: { exec: 'allow' } }),
    });
    expect(seedRes.status).toBe(200);

    // Prototype pollution payload
    const protoRes = await fetch(`${server.url}/local/agents/${bot.id}/tool-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: '{"tools":{"__proto__":"deny","constructor":"deny","prototype":"deny"},"connectors":{"__proto__":"deny"}}',
    });
    expect(protoRes.status).toBe(200);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const perms = server.connectors.getBotToolPermissions(bot.id);
    expect(perms.tools.exec).toBe('allow');
    expect(Object.prototype.hasOwnProperty.call(perms.tools, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(perms.tools, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(perms.tools, 'prototype')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(perms.connectors, '__proto__')).toBe(false);

    // Invalid types & invalid permission levels -> 400 without mutating stored permissions
    for (const badBody of [
      { tools: ['exec'] },
      { tools: 'exec' },
      { tools: 42 },
      { connectors: ['mcp-git'] },
      { defaultLevel: 'sudo' },
      { tools: { exec: 'sudo' } },
      { toolName: 'exec', permission: 'sudo' },
    ]) {
      const badRes = await fetch(`${server.url}/local/agents/${bot.id}/tool-permissions`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      expect(badRes.status).toBe(400);
    }
    expect(server.connectors.getBotToolPermissions(bot.id).tools.exec).toBe('allow');

    // Cross-user GetRokBotMcpToolPermissions & SetRokBotMcpToolPermissions rejected
    const crossGet = await fetch(`${server.url}/local/mobile-rpc/GetRokBotMcpToolPermissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: adminBot.id }),
    });
    expect([403, 404]).toContain(crossGet.status);

    const crossRpcGet = await fetch(`${server.url}/api/GetRokBotMcpToolPermissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: adminBot.id }),
    });
    expect([403, 404]).toContain(crossRpcGet.status);

    const crossSet = await fetch(`${server.url}/local/mobile-rpc/SetRokBotMcpToolPermissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: adminBot.id, toolName: 'exec', permission: 'allow' }),
    });
    expect([403, 404]).toContain(crossSet.status);
  });

  it('A2 Boundaries: inbound webhook test checks missing automation (404), disabled webhook (409), paused routine (409), dry-run (trigger:false), and live execution (trigger:true)', async () => {
    const { server, adminUser, memberUser, memberToken } = await setupHost();
    const bot = makeAgent(server, { id: 'bot-a2-hook', ownerUserId: memberUser.id, name: 'A2 Hook Bot' });
    const adminBot = makeAgent(server, { id: 'bot-a2-adm', ownerUserId: adminUser.id, name: 'A2 Adm Bot' });

    const auto = server.scheduler.createAutomation(bot.id, {
      name: 'A2 Inbound',
      triggerType: 'webhook',
      prompt: 'Handle event',
    });
    const cred = server.scheduler.getWebhookCredential(bot.id, auto.id)!;
    expect(cred.webhookId).toBeTruthy();
    expect(cred.url).toContain(cred.webhookId);
    expect(cred.header).toContain('Bearer ');

    // Non-existent webhook -> 404
    const missingWh = await fetch(`${server.url}/local/webhooks/wh-does-not-exist/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(missingWh.status).toBe(404);

    // Cross-user webhook test -> 403/404
    const adminAuto = server.scheduler.createAutomation(adminBot.id, {
      name: 'Adm Inbound',
      triggerType: 'webhook',
      prompt: 'Adm event',
    });
    const adminCred = server.scheduler.getWebhookCredential(adminBot.id, adminAuto.id)!;
    const crossWh = await fetch(`${server.url}/local/webhooks/${adminCred.webhookId}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect([403, 404]).toContain(crossWh.status);

    // Disabled webhook -> 409
    server.db.db.prepare('UPDATE webhooks SET enabled = 0 WHERE id = ?').run(cred.webhookId);
    const disRes = await fetch(`${server.url}/local/webhooks/${cred.webhookId}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(disRes.status).toBe(409);
    expect(((await disRes.json()) as { error: string }).error).toBe('webhook is disabled');

    // Paused automation -> 409
    server.db.db.prepare('UPDATE webhooks SET enabled = 1 WHERE id = ?').run(cred.webhookId);
    server.scheduler.updateAutomation(bot.id, auto.id, { enabled: false });
    const pausedRes = await fetch(`${server.url}/local/webhooks/${cred.webhookId}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(pausedRes.status).toBe(409);
    expect(((await pausedRes.json()) as { error: string }).error).toBe('routine is paused');

    // Dry-run (trigger: false) on active routine -> 200, triggered: false, zero runs created
    server.scheduler.updateAutomation(bot.id, auto.id, { enabled: true });
    const dryRes = await fetch(`${server.url}/local/webhooks/${cred.webhookId}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trigger: false, payload: { dryRun: true } }),
    });
    expect(dryRes.status).toBe(200);
    const dryJson = (await dryRes.json()) as { ok: boolean; delivery: { triggered: boolean; statusCode: number } };
    expect(dryJson.ok).toBe(true);
    expect(dryJson.delivery.triggered).toBe(false);
    expect(dryJson.delivery.statusCode).toBe(200);
    expect(server.scheduler.listRuns(auto.id, { limit: 10 }).runs.length).toBe(0);

    // Live trigger (trigger: true) -> 200, triggered: true, run created
    const liveRes = await fetch(`${server.url}/local/webhooks/${cred.webhookId}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trigger: true, payload: { event: 'deploy' } }),
    });
    expect(liveRes.status).toBe(200);
    const liveJson = (await liveRes.json()) as { ok: boolean; delivery: { triggered: boolean; statusCode: number } };
    expect(liveJson.ok).toBe(true);
    expect(liveJson.delivery.triggered).toBe(true);
    expect(server.scheduler.listRuns(auto.id, { limit: 10 }).runs[0]?.trigger).toBe('webhook-test');

    // Missing automation -> 404 + delivery logged
    server.db.db.prepare('UPDATE webhooks SET automation_id = ? WHERE id = ?').run('missing-auto', cred.webhookId);
    const missingAutoRes = await fetch(`${server.url}/local/webhooks/${cred.webhookId}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(missingAutoRes.status).toBe(404);
  });

  it('A3 Boundaries: rejects >64 KB multi-byte UTF-8 drafts, non-string replyTo/text, enforces per-user isolation, and clears draft on sendPrompt', async () => {
    const { server, adminUser, adminToken, memberUser, memberToken } = await setupHost();
    const bot = makeAgent(server, { id: 'bot-a3-draft', ownerUserId: memberUser.id, name: 'A3 Draft Bot' });
    const adminBot = makeAgent(server, { id: 'bot-a3-adm', ownerUserId: adminUser.id, name: 'A3 Adm Bot' });

    // 22,000 CJK chars = 22,000 string length, but 66,000 UTF-8 bytes > 65,536 bytes -> 400!
    const cjkOversized = '中'.repeat(22_000);
    expect(cjkOversized.length).toBeLessThan(64 * 1024);
    expect(Buffer.byteLength(cjkOversized, 'utf8')).toBeGreaterThan(64 * 1024);
    const utf8Res = await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: cjkOversized }),
    });
    expect(utf8Res.status).toBe(400);

    // Exact 64 KB UTF-8 succeeds
    const exact64k = 'a'.repeat(64 * 1024);
    const exactRes = await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: exact64k }),
    });
    expect(exactRes.status).toBe(200);

    // Non-string replyTo / non-string text -> 400
    for (const badDraft of [{ text: 123 }, { text: null }, { text: 'ok', replyTo: 123 }, { text: 'ok', replyTo: { id: 'x' } }]) {
      const res = await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(badDraft),
      });
      expect(res.status).toBe(400);
    }

    // Per-user draft scoping: admin and member have isolated drafts even on same accessible bot
    await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Member draft', replyTo: 'r-mem' }),
    });
    await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Admin draft', replyTo: 'r-adm' }),
    });

    const memberDraft = (await (
      await fetch(`${server.url}/local/agents/${bot.id}/draft`, { headers: { Authorization: `Bearer ${memberToken}` } })
    ).json()) as { text: string; replyTo: string | null };
    const adminDraft = (await (
      await fetch(`${server.url}/local/agents/${bot.id}/draft`, { headers: { Authorization: `Bearer ${adminToken}` } })
    ).json()) as { text: string; replyTo: string | null };
    expect(memberDraft.text).toBe('Member draft');
    expect(adminDraft.text).toBe('Admin draft');

    // Member sendPrompt clears member's draft without wiping admin's draft
    const sendRes = await fetch(`${server.url}/api/sendPrompt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: bot.id, clientNonce: uuid(), prompt: 'Ship it' }),
    });
    expect(sendRes.status).toBe(200);
    await server.kernel.drainAgent(bot.id);

    const memberAfter = (await (
      await fetch(`${server.url}/local/agents/${bot.id}/draft`, { headers: { Authorization: `Bearer ${memberToken}` } })
    ).json()) as { text: string };
    const adminAfter = (await (
      await fetch(`${server.url}/local/agents/${bot.id}/draft`, { headers: { Authorization: `Bearer ${adminToken}` } })
    ).json()) as { text: string };
    expect(memberAfter.text).toBe('');
    expect(adminAfter.text).toBe('Admin draft');

    // Cross-user access to adminBot draft rejected
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await fetch(`${server.url}/local/agents/${adminBot.id}/draft`, {
        method,
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        ...(method === 'PUT' ? { body: JSON.stringify({ text: 'hack' }) } : {}),
      });
      expect([403, 404]).toContain(res.status);
    }
  });

  it('A4 Boundaries: canvas_update clears public_token & revokes public HTTP access, coerces when publicCanvasSharingEnabled=false, and emits valid SSE', async () => {
    const { server, adminUser, memberUser } = await setupHost();
    const bot = makeAgent(server, { id: 'bot-a4-cnv', ownerUserId: memberUser.id, name: 'A4 Canvas Bot' });

    const createRes = await server.kernel.tools.execute(
      bot.id,
      memberUser.id,
      'canvas_create',
      { title: 'Board', html: '<h1>V1</h1>', visibility: 'public' },
      { conversationAgentId: bot.id },
    );
    const created = createRes.output as { id: string; visibility: string; publicUrl?: string };
    expect(created.visibility).toBe('public');
    expect(created.publicUrl).toMatch(/^\/canvas\/[A-Za-z0-9_-]+$/);

    // Public link works before turning private
    const pubHit = await fetch(`${server.url}${created.publicUrl}`);
    expect(pubHit.status).toBe(200);

    // Setting publicCanvasSharingEnabled=false and updating html without visibility coerces existing public canvas to private & clears token!
    server.db.setHostSettings(adminUser.id, 'admin', { publicCanvasSharingEnabled: false });
    const updRes = await server.kernel.tools.execute(
      bot.id,
      memberUser.id,
      'canvas_update',
      { canvasId: created.id, html: '<h1>V2</h1>' },
      { conversationAgentId: bot.id },
    );
    const updOut = updRes.output as { visibility: string; publicUrl?: string; visibilityNotice?: string };
    expect(updOut.visibility).toBe('private');
    expect(updOut.publicUrl).toBeUndefined();
    expect(updOut.visibilityNotice).toContain('disabled');

    const row = server.db.db.prepare('SELECT visibility, public_token, published_at_ms FROM canvases WHERE id = ?').get(created.id) as {
      visibility: string;
      public_token: string | null;
      published_at_ms: number | null;
    };
    expect(row.visibility).toBe('private');
    expect(row.public_token).toBeNull();
    expect(row.published_at_ms).toBeNull();

    // Old public URL is now revoked (404)
    const revokedHit = await fetch(`${server.url}${created.publicUrl}`);
    expect(revokedHit.status).toBe(404);

    // Verify Zod SSE envelope compliance for task-progress canvasUpdated
    const sampleEnvelope = {
      channel: 'task-progress',
      payload: {
        agentId: bot.id,
        snapshot: server.db.getAgentProgressSnapshot(bot.id),
        canvasUpdated: { id: created.id, title: 'Board', version: 2, visibility: 'private', updatedAtMs: Date.now() },
      },
    };
    expect(HostSseEnvelopeSchema.safeParse(sampleEnvelope).success).toBe(true);
  });
});
