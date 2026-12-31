import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { queueHiddenTurn } from '../src/kernel/turn-queue.js';
import { PendingWorkLedger } from '../src/kernel/turn-continuity.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { PluginTriggerEngine } from '../src/plugins/triggers.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function setupEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w26-wake-authz-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
  servers.push(server);
  await server.start(false);

  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  const adminToken = server.auth.login(
    { deviceName: 'AdminDesktop', platform: 'desktop', clientDeviceId: 'adm-w26', username: 'admin', password: 'password123' },
    server.url,
  ).token;

  const alice = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'password123',
    role: 'member',
  });
  const aliceToken = server.auth.login(
    { deviceName: 'AlicePhone', platform: 'ios', clientDeviceId: 'ali-w26', username: 'alice', password: 'password123' },
    server.url,
  ).token;

  const bob = server.auth.createUser({
    username: 'bob',
    displayName: 'Bob',
    password: 'password123',
    role: 'member',
  });
  const bobToken = server.auth.login(
    { deviceName: 'BobPhone', platform: 'ios', clientDeviceId: 'bob-w26', username: 'bob', password: 'password123' },
    server.url,
  ).token;

  const mainBot = server.db.getAgentRecord('main')!;
  const now = Date.now();
  server.db.insertAgent({
    ...mainBot,
    id: 'alice-bot',
    ownerUserId: alice.id,
    name: 'AliceBot',
    title: 'Alice Bot',
    description: '',
    isActive: true,
    createdAtMs: now,
    updatedAtMs: now,
  });
  server.db.insertAgent({
    ...mainBot,
    id: 'bob-bot',
    ownerUserId: bob.id,
    name: 'BobBot',
    title: 'Bob Bot',
    description: '',
    isActive: true,
    createdAtMs: now,
    updatedAtMs: now,
  });

  const engine = getPluginEngine(server.db, { bus: server.bus });
  engine.createCustomPlugin({
    manifest: {
      id: 'wake-plg',
      apiVersion: 3,
      name: { zh: 'Wake Plugin', en: 'Wake Plugin' },
      description: { zh: 'Wake Plugin', en: 'Wake Plugin' },
      version: '1.0.0',
      author: 'Test',
      category: 'productivity',
      icon: 'bell',
      permissions: ['bot:wake', 'notifications'],
      events: ['bot.wake', 'ping'],
    },
  });

  return {
    server,
    admin,
    alice,
    bob,
    adminHeaders: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    aliceHeaders: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
    bobHeaders: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
  };
}

describe('W26A Plugin Event & bot.wake Authorization Hardening', () => {
  it('rejects non-admin POST /local/plugins/:id/events with nested data.agentId targeting another user bot', async () => {
    const { server, aliceHeaders } = await setupEnv();
    const runHiddenSpy = vi.spyOn(server.kernel, 'runHiddenTurn');

    // Top-level agentId omitted, nested data.agentId targets admin's 'main'
    const resMain = await fetch(`${server.url}/local/plugins/wake-plg/events`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        event: 'bot.wake',
        data: { agentId: 'main', prompt: 'hijack main bot' },
      }),
    });
    expect([403, 404]).toContain(resMain.status);
    expect(runHiddenSpy).not.toHaveBeenCalled();

    // Top-level agentId omitted, nested data.agentId targets bob's 'bob-bot' (with whitespace)
    const resBob = await fetch(`${server.url}/local/plugins/wake-plg/events`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        event: 'bot.wake',
        data: { agentId: '  bob-bot  ', prompt: 'hijack bob bot' },
      }),
    });
    expect([403, 404]).toContain(resBob.status);
    expect(runHiddenSpy).not.toHaveBeenCalled();

    // Conflicting top-level agentId (own) and data.agentId (other user's) is also rejected
    const resConflict = await fetch(`${server.url}/local/plugins/wake-plg/events`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        event: 'bot.wake',
        agentId: 'alice-bot',
        data: { agentId: 'bob-bot', prompt: 'conflicting agentId' },
      }),
    });
    expect([403, 404]).toContain(resConflict.status);
    expect(runHiddenSpy).not.toHaveBeenCalled();

    // Legitimate owner calling with data.agentId for her own bot succeeds
    const resOwn = await fetch(`${server.url}/local/plugins/wake-plg/events`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        event: 'bot.wake',
        data: { agentId: 'alice-bot', prompt: 'wake my own bot' },
      }),
    });
    expect(resOwn.status).toBe(200);
    const ownJson = (await resOwn.json()) as { ok: boolean };
    expect(ownJson.ok).toBe(true);
    expect(runHiddenSpy).toHaveBeenCalledTimes(1);
    expect(runHiddenSpy).toHaveBeenCalledWith(
      'alice-bot',
      expect.any(String),
      'wake my own bot',
      expect.objectContaining({ proactiveTurn: true }),
    );
    await server.kernel.drainAgent('alice-bot');
  });

  it('blocks inbound plugin webhooks with unset agent_id from pivoting via parsed.agentId while allowing owner bots', async () => {
    const { server, alice } = await setupEnv();
    const runHiddenSpy = vi.spyOn(server.kernel, 'runHiddenTurn');

    const insertPluginHook = (ownerUserId: string | null) => {
      const id = uuid();
      const secret = `sec-${uuid()}`;
      server.db.db
        .prepare(
          `INSERT INTO webhooks (id, agent_id, owner_user_id, name, direction, target_url, events_json, plugin_id, plugin_event, secret, enabled, created_at_ms)
           VALUES (?, NULL, ?, 'Unbound Plugin Hook', 'inbound', '', '["*"]', 'wake-plg', 'bot.wake', ?, 1, ?)`,
        )
        .run(id, ownerUserId, secret, Date.now());
      return { id, secret };
    };

    const aliceHook = insertPluginHook(alice.id);

    // 1. Cross-user parsed.agentId supplied on Alice's unbound webhook -> 403, bob-bot NOT woken
    const badPayload = JSON.stringify({ agentId: 'bob-bot', prompt: 'cross-tenant wake' });
    const badSig = 'sha256=' + crypto.createHmac('sha256', aliceHook.secret).update(badPayload).digest('hex');
    const badRes = await fetch(`${server.url}/webhooks/trigger/${aliceHook.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-signature-256': badSig },
      body: badPayload,
    });
    expect(badRes.status).toBe(403);
    expect(runHiddenSpy).not.toHaveBeenCalled();

    // 2. Unowned webhook (owner_user_id NULL, agent_id NULL) supplying main -> 403, main NOT woken
    const unownedHook = insertPluginHook(null);
    const unownedPayload = JSON.stringify({ agentId: 'main', prompt: 'hijack main' });
    const unownedRes = await fetch(`${server.url}/webhooks/trigger/${unownedHook.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${unownedHook.secret}` },
      body: unownedPayload,
    });
    expect(unownedRes.status).toBe(403);
    expect(runHiddenSpy).not.toHaveBeenCalled();

    // 3. Owner-scoped parsed.agentId supplied on Alice's unbound webhook -> 200, alice-bot woken
    const okPayload = JSON.stringify({ agentId: 'alice-bot', prompt: 'legitimate owner webhook wake' });
    const okSig = 'sha256=' + crypto.createHmac('sha256', aliceHook.secret).update(okPayload).digest('hex');
    const okRes = await fetch(`${server.url}/webhooks/trigger/${aliceHook.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-signature-256': okSig },
      body: okPayload,
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { ok: boolean; triggered: boolean };
    expect(okJson.ok).toBe(true);
    expect(okJson.triggered).toBe(true);
    expect(runHiddenSpy).toHaveBeenCalledTimes(1);
    expect(runHiddenSpy).toHaveBeenCalledWith(
      'alice-bot',
      alice.id,
      'legitimate owner webhook wake',
      expect.objectContaining({ proactiveTurn: true }),
    );
    await server.kernel.drainAgent('alice-bot');
  });

  it('namespaces defaultAgentByPlugin by (ownerUserId, pluginId) and preserves owner-matching legacy fallback', async () => {
    const { server, alice, bob } = await setupEnv();
    const woken: Array<{ agentId: string; ownerUserId: string; prompt: string }> = [];

    const triggers = new PluginTriggerEngine(server.db, {
      bus: server.bus,
      wakeBot: async (agentId, ownerUserId, prompt) => {
        woken.push({ agentId, ownerUserId, prompt });
        return { ok: true };
      },
    });
    triggers.registerPluginMeta('wake-plg', {
      id: 'wake-plg',
      builtin: true,
      permissions: { botWake: true, notifications: true },
    });

    // Bob sets his default bot for wake-plg
    triggers.setDefaultAgentForPlugin(bob.id, 'wake-plg', 'bob-bot');
    // Alice cannot set Bob's bot as her default
    expect(() => triggers.setDefaultAgentForPlugin(alice.id, 'wake-plg', 'bob-bot')).toThrow(/Access denied/);

    // Alice firing bot.wake without agentId does NOT inherit Bob's default bot
    const aliceNoDefault = await triggers.handleEvent({
      pluginId: 'wake-plg',
      event: 'bot.wake',
      ownerUserId: alice.id,
      data: { prompt: 'hello without default' },
    });
    expect(aliceNoDefault.ok).toBe(false);
    expect(aliceNoDefault.reason).toBe('invalid_wake_payload');
    expect(woken).toHaveLength(0);

    // Alice sets her own default bot; both Alice and Bob resolve strictly to their own defaults
    triggers.setDefaultAgentForPlugin(alice.id, 'wake-plg', 'alice-bot');
    const aliceRes = await triggers.handleEvent({
      pluginId: 'wake-plg',
      event: 'bot.wake',
      ownerUserId: alice.id,
      data: { prompt: 'wake alice default' },
    });
    expect(aliceRes.ok).toBe(true);

    const bobRes = await triggers.handleEvent({
      pluginId: 'wake-plg',
      event: 'bot.wake',
      ownerUserId: bob.id,
      data: { prompt: 'wake bob default' },
    });
    expect(bobRes.ok).toBe(true);

    expect(woken).toEqual([
      { agentId: 'alice-bot', ownerUserId: alice.id, prompt: 'wake alice default' },
      { agentId: 'bob-bot', ownerUserId: bob.id, prompt: 'wake bob default' },
    ]);

    // Legacy flat defaultAgentByPlugin[pluginId] only works for matching owner, never cross-user
    woken.length = 0;
    server.db.setJsonScope('plugin_triggers', {
      version: 1,
      triggers: [],
      history: [],
      defaultAgentByPlugin: { 'wake-plg': 'bob-bot' },
    });

    const aliceLegacy = await triggers.handleEvent({
      pluginId: 'wake-plg',
      event: 'bot.wake',
      ownerUserId: alice.id,
      data: { prompt: 'legacy cross-user check' },
    });
    expect(aliceLegacy.ok).toBe(false);
    expect(woken).toHaveLength(0);

    const bobLegacy = await triggers.handleEvent({
      pluginId: 'wake-plg',
      event: 'bot.wake',
      ownerUserId: bob.id,
      data: { prompt: 'legacy owner check' },
    });
    expect(bobLegacy.ok).toBe(true);
    expect(woken).toEqual([{ agentId: 'bob-bot', ownerUserId: bob.id, prompt: 'legacy owner check' }]);
  });

  it('enforces defense-in-depth in wakeBot and queueHiddenTurn while allowing legitimate owner/admin wakes', async () => {
    const { server, admin, alice, bob } = await setupEnv();

    // 1. Direct runHiddenTurn rejects cross-user proactiveTurn and non-owner userId
    await expect(
      server.kernel.runHiddenTurn('main', alice.id, 'unauthorized proactive wake', {
        role: 'parent',
        proactiveTurn: true,
      }),
    ).rejects.toThrow(/access denied/i);

    await expect(
      server.kernel.runHiddenTurn('bob-bot', alice.id, 'unauthorized hidden wake', {
        role: 'parent',
      }),
    ).rejects.toThrow(/access denied/i);

    await expect(
      server.kernel.runHiddenTurn('main', 'nonexistent-user', 'unknown user proactive wake', {
        role: 'parent',
        proactiveTurn: true,
      }),
    ).rejects.toThrow(/access denied/i);

    // 2. Direct queueHiddenTurn unit check refuses unauthorized caller before executeTurn
    const executeTurn = vi.fn(async () => {});
    const ledger = new PendingWorkLedger(server.db);
    expect(() =>
      queueHiddenTurn(
        {
          db: server.db,
          bus: server.bus,
          pendingWorkLedger: ledger,
          executeTurn,
          onboardingInFlight: new Set<string>(),
        },
        'bob-bot',
        alice.id,
        'should fail',
        { role: 'parent', proactiveTurn: true },
      ),
    ).toThrow(/access denied/i);
    expect(executeTurn).not.toHaveBeenCalled();

    // 3. Server wakeBot callback refuses unauthorized wake via PluginTriggerEngine
    const unauthorizedTriggerWake = await server.pluginTriggers.handleEvent({
      pluginId: 'wake-plg',
      event: 'bot.wake',
      ownerUserId: bob.id,
      data: { agentId: 'alice-bot', prompt: 'blocked cross-user wake' },
    });
    expect(unauthorizedTriggerWake).toEqual({ ok: false, reason: 'access_denied' });

    // 4. Legitimate owner & admin wakes succeed
    await expect(
      server.kernel.runHiddenTurn('main', admin.id, 'legitimate admin wake', {
        role: 'parent',
        proactiveTurn: true,
      }),
    ).resolves.toBeUndefined();
    await server.kernel.drainAgent('main');

    await expect(
      server.kernel.runHiddenTurn('alice-bot', alice.id, 'legitimate owner wake', {
        role: 'parent',
        proactiveTurn: true,
      }),
    ).resolves.toBeUndefined();
    await server.kernel.drainAgent('alice-bot');

    queueHiddenTurn(
      {
        db: server.db,
        bus: server.bus,
        pendingWorkLedger: ledger,
        executeTurn,
        onboardingInFlight: new Set<string>(),
      },
      'bob-bot',
      bob.id,
      'allowed owner turn',
      { role: 'parent', proactiveTurn: true },
    );
    expect(executeTurn).toHaveBeenCalledTimes(1);
    ledger.shuttingDown = true;
  });
});
