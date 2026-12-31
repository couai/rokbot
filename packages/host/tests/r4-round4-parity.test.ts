import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HostSseEnvelopeSchema } from '@rokbot/protocol';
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

async function setupHost(opts: { forceDemoLlm?: boolean; fetchImpl?: FetchLike } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r4-tracka-'));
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

  const adminLogin = server.auth.login(
    { deviceName: 'AdmDev', platform: 'desktop', clientDeviceId: 'adm-r4', username: 'admin', password: 'admin-password-1' },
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
    { deviceName: 'DanaDev', platform: 'android', clientDeviceId: 'mem-r4', username: 'dana', password: 'dana-password-1' },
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

async function openSseCapture(url: string, token: string) {
  const ac = new AbortController();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: ac.signal });
  expect(res.status).toBe(200);
  const events: Array<{ channel: string; payload: unknown }> = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let dataRaw = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
          }
          if (dataRaw) {
            try {
              const parsed = JSON.parse(dataRaw) as { channel?: string; payload?: unknown };
              if (parsed && typeof parsed.channel === 'string') {
                events.push({ channel: parsed.channel, payload: parsed.payload });
              }
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // expected on abort
    }
  })();

  for (let i = 0; i < 40 && !events.some((e) => e.channel === 'box-disk-pressure'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }

  return {
    events,
    close: async () => {
      ac.abort();
      await pump.catch(() => undefined);
    },
  };
}

describe('Round 4 Track A (Host Parity): Tool Permissions, Inbound Webhook Test, Cross-Device Drafts & Canvas Sharing', () => {
  it('A1: handles single-tool & connector updates in setBotToolPermissions, guards prototype pollution/levels, and exposes Get/SetRokBotMcpToolPermissions', async () => {
    const { server, adminUser, memberUser, memberToken } = await setupHost();
    const bot = makeAgent(server, { id: 'bot-perms-1', ownerUserId: memberUser.id, name: 'Perms Bot' });
    const adminBot = makeAgent(server, { id: 'bot-perms-adm', ownerUserId: adminUser.id, name: 'Adm Perms' });

    // 1. Single-tool update via mobile-rpc SetRokBotMcpToolPermissions (member allowed)
    const setToolRes = await fetch(`${server.url}/local/mobile-rpc/SetRokBotMcpToolPermissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: bot.id,
        connectorId: 'mcp-github',
        toolName: 'mcp-github:list_prs',
        permission: 'allow',
      }),
    });
    expect(setToolRes.status).toBe(200);
    const setToolJson = (await setToolRes.json()) as {
      ok: boolean;
      permissions: { tools: Record<string, string>; connectors: Record<string, string> };
    };
    expect(setToolJson.permissions.tools['mcp-github__list_prs']).toBe('allow');

    // 2. Connector-only update via PUT /local/agents/:id/tool-permissions
    const setConnRes = await fetch(`${server.url}/local/agents/${bot.id}/tool-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'mcp-fetch',
        permission: 'deny',
      }),
    });
    expect(setConnRes.status).toBe(200);
    expect(((await setConnRes.json()) as { connectors: Record<string, string> }).connectors['mcp-fetch']).toBe('deny');

    // 3. GetRokBotMcpToolPermissions & RPC GetRokBotMcpToolPermissions
    const getMobRes = await fetch(`${server.url}/local/mobile-rpc/GetRokBotMcpToolPermissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: bot.id }),
    });
    expect(getMobRes.status).toBe(200);
    const getMobJson = (await getMobRes.json()) as { permissions: { tools: Record<string, string>; connectors: Record<string, string> } };
    expect(getMobJson.permissions.tools['mcp-github__list_prs']).toBe('allow');
    expect(getMobJson.permissions.connectors['mcp-fetch']).toBe('deny');

    const getRpcRes = await fetch(`${server.url}/api/GetRokBotMcpToolPermissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: bot.id }),
    });
    expect(getRpcRes.status).toBe(200);
    expect(((await getRpcRes.json()) as { permissions: { tools: Record<string, string> } }).permissions.tools['mcp-github__list_prs']).toBe('allow');

    // 4. Delete override via 'inherit' / null / ''
    const clearToolRes = await fetch(`${server.url}/api/SetRokBotMcpToolPermissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: bot.id, toolName: 'mcp-github__list_prs', permission: 'inherit' }),
    });
    expect(clearToolRes.status).toBe(200);
    expect(((await clearToolRes.json()) as { permissions: { tools: Record<string, string> } }).permissions.tools['mcp-github__list_prs']).toBeUndefined();

    // 5. Validation & prototype pollution guard
    const invalidLevelRes = await fetch(`${server.url}/local/agents/${bot.id}/tool-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tools: { bash: 'bogus' } }),
    });
    expect(invalidLevelRes.status).toBe(400);

    const arrayToolsRes = await fetch(`${server.url}/local/agents/${bot.id}/tool-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tools: ['bash'] }),
    });
    expect(arrayToolsRes.status).toBe(400);

    // Raw JSON containing __proto__, constructor, prototype
    const protoRes = await fetch(`${server.url}/local/agents/${bot.id}/tool-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: '{"tools":{"__proto__":"allow","constructor":"allow","prototype":"allow","bash":"ask"}}',
    });
    expect(protoRes.status).toBe(200);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const protoPerms = server.connectors.getBotToolPermissions(bot.id);
    expect(protoPerms.tools.bash).toBe('ask');
    expect(Object.prototype.hasOwnProperty.call(protoPerms.tools, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(protoPerms.tools, 'constructor')).toBe(false);

    // Cross-user access rejected
    const crossRes = await fetch(`${server.url}/local/mobile-rpc/GetRokBotMcpToolPermissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: adminBot.id }),
    });
    expect([403, 404]).toContain(crossRes.status);
  });

  it('A2: validates inbound routine webhook status (disabled/paused/missing 409/404), triggers scheduler, and logs deliveries', async () => {
    const { server, memberUser, memberToken } = await setupHost();
    const bot = makeAgent(server, { id: 'bot-wh-test', ownerUserId: memberUser.id, name: 'Webhook Bot' });

    const auto = server.scheduler.createAutomation(bot.id, {
      name: 'Hook Routine',
      triggerType: 'webhook',
      prompt: 'Process incoming test webhook',
    });
    const cred = server.scheduler.getWebhookCredential(bot.id, auto.id)!;
    expect(cred.webhookId).toBeTruthy();

    // 1. Paused automation -> 409 + delivery logged
    server.scheduler.updateAutomation(bot.id, auto.id, { enabled: false });
    const pausedTest = await fetch(`${server.url}/local/webhooks/${cred.webhookId}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: { probe: 1 } }),
    });
    expect(pausedTest.status).toBe(409);
    const pausedJson = (await pausedTest.json()) as { ok: boolean; error: string; delivery: { statusCode: number } };
    expect(pausedJson.ok).toBe(false);
    expect(pausedJson.error).toBe('routine is paused');
    expect(pausedJson.delivery.statusCode).toBe(409);

    // 2. Disabled webhook -> 409 + delivery logged
    server.scheduler.updateAutomation(bot.id, auto.id, { enabled: true });
    await fetch(`${server.url}/local/webhooks/${cred.webhookId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    const disabledTest = await fetch(`${server.url}/local/webhooks/${cred.webhookId}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(disabledTest.status).toBe(409);
    expect(((await disabledTest.json()) as { error: string }).error).toBe('webhook is disabled');

    // 3. Re-enabled webhook + active routine -> triggers scheduler and logs 200 delivery
    await fetch(`${server.url}/local/webhooks/${cred.webhookId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    const okTest = await fetch(`${server.url}/local/webhooks/${cred.webhookId}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: { hello: 'world' } }),
    });
    expect(okTest.status).toBe(200);
    const okJson = (await okTest.json()) as { ok: boolean; delivery: { statusCode: number; triggered: boolean; latencyMs: number } };
    expect(okJson.ok).toBe(true);
    expect(okJson.delivery.statusCode).toBe(200);
    expect(okJson.delivery.triggered).toBe(true);
    expect(okJson.delivery.latencyMs).toBeGreaterThanOrEqual(1);

    // Verify runs & delivery logs recorded
    const runsRes = await fetch(`${server.url}/local/automations/${auto.id}/runs`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(runsRes.status).toBe(200);
    expect(((await runsRes.json()) as { runs: Array<{ trigger: string }> }).runs[0]?.trigger).toBe('webhook-test');

    const logsRes = await fetch(`${server.url}/local/webhooks/${cred.webhookId}/logs`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(logsRes.status).toBe(200);
    const logsJson = (await logsRes.json()) as { logs: Array<{ statusCode: number }> };
    expect(logsJson.logs.length).toBe(3);

    // 4. Orphaned automation_id -> 404 (not 200)
    server.db.db.prepare('UPDATE webhooks SET automation_id = ? WHERE id = ?').run('auto-deleted', cred.webhookId);
    const missingTest = await fetch(`${server.url}/local/webhooks/${cred.webhookId}/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(missingTest.status).toBe(404);
  });

  it('A3: provides GET/PUT/DELETE /local/agents/:id/draft with replyTo and auto-clears draft on sendPrompt', async () => {
    const { server, adminUser, memberUser, memberToken } = await setupHost();
    const bot = makeAgent(server, { id: 'bot-draft-1', ownerUserId: memberUser.id, name: 'Draft Bot' });
    const adminBot = makeAgent(server, { id: 'bot-draft-adm', ownerUserId: adminUser.id, name: 'Adm Draft' });

    // Initial GET -> empty draft
    const initGet = await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(initGet.status).toBe(200);
    expect(await initGet.json()).toMatchObject({ ok: true, agentId: bot.id, text: '', replyTo: null, updatedAtMs: 0 });

    // PUT draft with replyTo
    const putRes = await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Cross-device draft note', replyTo: 'msg-123' }),
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as { ok: boolean; draft: { text: string; replyTo: string | null } };
    expect(putJson.draft.text).toBe('Cross-device draft note');
    expect(putJson.draft.replyTo).toBe('msg-123');

    // RPC getDraft sees the same draft + replyTo
    const rpcGet = await fetch(`${server.url}/api/getDraft`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: bot.id }),
    });
    expect(rpcGet.status).toBe(200);
    expect(await rpcGet.json()).toMatchObject({ ok: true, text: 'Cross-device draft note', replyTo: 'msg-123' });

    // Oversized draft (>64 KB) rejected with 400
    const bigRes = await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'a'.repeat(65 * 1024) }),
    });
    expect(bigRes.status).toBe(400);

    // sendPrompt RPC with non-empty prompt auto-clears the draft
    const sendRes = await fetch(`${server.url}/api/sendPrompt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: bot.id, clientNonce: uuid(), prompt: 'Send final message' }),
    });
    expect(sendRes.status).toBe(200);
    await server.kernel.drainAgent(bot.id);

    const afterSendGet = await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(afterSendGet.status).toBe(200);
    expect(await afterSendGet.json()).toMatchObject({ text: '', replyTo: null });

    // PUT then DELETE clears draft
    await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Temporary' }),
    });
    const delRes = await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(delRes.status).toBe(200);
    const afterDelGet = await fetch(`${server.url}/local/agents/${bot.id}/draft`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(await afterDelGet.json()).toMatchObject({ text: '', replyTo: null });

    // Cross-user rejected
    const crossGet = await fetch(`${server.url}/local/agents/${adminBot.id}/draft`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect([403, 404]).toContain(crossGet.status);
  });

  it('A4: enforces publicCanvasSharingEnabled in canvas_create/canvas_update, manages public_token/published_at_ms, and emits task-progress canvasUpdated SSE', async () => {
    const { server, adminUser, memberUser, memberToken } = await setupHost();
    const bot = makeAgent(server, { id: 'bot-cnv-1', ownerUserId: memberUser.id, name: 'Canvas Bot' });

    const sse = await openSseCapture(`${server.url}/events?channels=task-progress,box-disk-pressure`, memberToken);

    // 1. Create public canvas via tool when sharing is enabled -> public_token + publicUrl + SSE
    const createRes = await server.kernel.tools.execute(
      bot.id,
      memberUser.id,
      'canvas_create',
      { title: 'Public Chart', html: '<h1>Hi</h1>', visibility: 'public' },
      { conversationAgentId: bot.id },
    );
    const createOut = createRes.output as { id: string; visibility: string; publicUrl?: string };
    expect(createOut.visibility).toBe('public');
    expect(createOut.publicUrl).toMatch(/^\/canvas\/[A-Za-z0-9_-]+$/);

    const row1 = server.db.db.prepare('SELECT visibility, public_token, published_at_ms FROM canvases WHERE id = ?').get(createOut.id) as {
      visibility: string;
      public_token: string | null;
      published_at_ms: number | null;
    };
    expect(row1.visibility).toBe('public');
    expect(row1.public_token).toBeTruthy();
    expect(row1.published_at_ms).toBeTypeOf('number');

    // 2. Update to private via canvas_update -> clears public_token + published_at_ms + SSE
    const privRes = await server.kernel.tools.execute(
      bot.id,
      memberUser.id,
      'canvas_update',
      { canvasId: createOut.id, visibility: 'private', html: '<h1>Now Private</h1>' },
      { conversationAgentId: bot.id },
    );
    expect((privRes.output as { visibility: string }).visibility).toBe('private');
    const row2 = server.db.db.prepare('SELECT visibility, public_token, published_at_ms, version FROM canvases WHERE id = ?').get(createOut.id) as {
      visibility: string;
      public_token: string | null;
      published_at_ms: number | null;
      version: number;
    };
    expect(row2.visibility).toBe('private');
    expect(row2.public_token).toBeNull();
    expect(row2.published_at_ms).toBeNull();
    expect(row2.version).toBe(2);

    // 3. Disable publicCanvasSharingEnabled in Host settings -> public request coerced to private
    server.db.setHostSettings(adminUser.id, 'admin', { publicCanvasSharingEnabled: false });
    const coercedCreate = await server.kernel.tools.execute(
      bot.id,
      memberUser.id,
      'canvas_create',
      { title: 'Blocked Public', html: '<h1>Policy</h1>', visibility: 'public' },
      { conversationAgentId: bot.id },
    );
    const coercedOut = coercedCreate.output as { id: string; visibility: string; publicUrl?: string; visibilityNotice?: string };
    expect(coercedOut.visibility).toBe('private');
    expect(coercedOut.publicUrl).toBeUndefined();
    expect(coercedOut.visibilityNotice).toContain('disabled');
    const row3 = server.db.db.prepare('SELECT visibility, public_token, published_at_ms FROM canvases WHERE id = ?').get(coercedOut.id) as {
      visibility: string;
      public_token: string | null;
      published_at_ms: number | null;
    };
    expect(row3.visibility).toBe('private');
    expect(row3.public_token).toBeNull();
    expect(row3.published_at_ms).toBeNull();

    // 4. Verify task-progress SSE frames emitted & pass HostSseEnvelopeSchema
    for (let i = 0; i < 40 && sse.events.filter((e) => e.channel === 'task-progress').length < 3; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const progressEvents = sse.events.filter((e) => e.channel === 'task-progress');
    expect(progressEvents.length).toBeGreaterThanOrEqual(3);
    for (const ev of progressEvents) {
      expect(HostSseEnvelopeSchema.safeParse(ev).success).toBe(true);
      expect((ev.payload as { canvasUpdated?: { id: string } }).canvasUpdated?.id).toBeTruthy();
    }

    await sse.close();
  });
});
