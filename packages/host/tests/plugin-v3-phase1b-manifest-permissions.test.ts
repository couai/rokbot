import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPluginEngine } from '../src/plugins/engine.js';
import { normalizePluginPermissions, validatePluginManifest } from '../src/plugins/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function bootTestHost() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-plg-p1b-'));
  const woken: Array<{ agentId: string; ownerUserId: string; prompt: string }> = [];
  const server: HostServer = createHostServer({
    dataDir: tmpDir,
    port: 0,
    host: '127.0.0.1',
    boxMode: 'none',
    forceDemoLlm: false,
  });
  const adminUser = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-123',
  });
  server.pluginTriggers.setWakeBot(async (agentId, ownerUserId, prompt) => {
    woken.push({ agentId, ownerUserId, prompt });
    return { ok: true };
  });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { server, adminUser, woken };
}

describe('Plugin Platform v3 Phase 1B: unified manifest, permissions, and trigger enforcement', () => {
  it('validates apiVersion 3, preserves readOnlyHint across SQLite round-trip, normalizes permissions, and maps settingsSchema', async () => {
    const { server } = await bootTestHost();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    // apiVersion 4 rejected
    expect(() =>
      validatePluginManifest({
        id: 'bad-api-ver',
        apiVersion: 4,
        name: 'Bad Ver',
      }),
    ).toThrow(/apiVersion/);

    // Array vs Desktop object permission normalization parity
    const arrNorm = normalizePluginPermissions(['bot:wake', 'notifications', 'filesystem:workspace'], { strict: true });
    const objNorm = normalizePluginPermissions(
      {
        botWake: true,
        notifications: true,
        network: ['https://api.example.com'],
        filesystem: 'workspace',
        shell: false,
      },
      { strict: true },
    );
    expect(arrNorm.botWake).toBe(true);
    expect(arrNorm.notifications).toBe(true);
    expect(arrNorm.filesystem).toBe('workspace');
    expect(arrNorm.shell).toBe(false);
    expect(objNorm.botWake).toBe(true);
    expect(objNorm.notifications).toBe(true);
    expect(objNorm.filesystem).toBe('workspace');
    expect(objNorm.shell).toBe(false);
    expect(objNorm.network).toEqual(['https://api.example.com']);
    expect(objNorm.scopes).toEqual(expect.arrayContaining(['bot:wake', 'notifications', 'network:outbound', 'filesystem:workspace']));

    // Persist apiVersion 3 + Desktop object permissions + readOnlyHint + JSON Schema settingsSchema
    engine.createCustomPlugin({
      manifest: {
        id: 'desktop-compat-plg',
        apiVersion: 3,
        name: { zh: '桌面兼容插件', en: 'Desktop Compat' },
        version: '1.0.0',
        category: 'productivity',
        permissions: {
          botWake: true,
          notifications: true,
          network: ['https://api.example.com'],
          filesystem: 'workspace',
          shell: false,
        },
        settingsSchema: {
          type: 'object',
          properties: {
            endpoint: { type: 'string', format: 'uri', title: 'Endpoint', default: 'https://api.example.com' },
            retries: { type: 'integer', default: 3 },
            mode: { type: 'string', enum: ['fast', 'safe'], default: 'fast' },
            enabledFlag: { type: 'boolean', default: true },
          },
        },
        tools: [
          {
            name: 'plugin_desktop_lookup',
            description: 'Read-only lookup',
            readOnlyHint: true,
            handler: { op: 'state.get', key: 'lookup' },
            inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
          },
        ],
      },
    });

    const installed = engine.getInstalled('desktop-compat-plg');
    expect(installed).not.toBeNull();
    expect(installed!.manifest?.apiVersion).toBe(3);
    expect(installed!.permissions).toEqual(
      expect.arrayContaining(['bot:wake', 'notifications', 'network:outbound', 'filesystem:workspace']),
    );
    expect(installed!.manifest?.tools?.[0]?.readOnlyHint).toBe(true);
    expect(installed!.config).toEqual({
      endpoint: 'https://api.example.com',
      retries: 3,
      mode: 'fast',
      enabledFlag: true,
    });
    expect(engine.findEnabledTool('plugin_desktop_lookup')?.tool.readOnlyHint).toBe(true);

    // Array-format settingsSchema fallback when configSchema omitted
    const arrSchemaManifest = validatePluginManifest({
      id: 'array-settings-plg',
      apiVersion: 3,
      name: 'Array Settings',
      settingsSchema: [{ key: 'tokenPrefix', type: 'string', defaultValue: 'rk_' }],
    });
    expect(arrSchemaManifest.configSchema).toEqual([
      {
        key: 'tokenPrefix',
        label: { zh: 'tokenPrefix', en: 'tokenPrefix' },
        type: 'string',
        defaultValue: 'rk_',
      },
    ]);
  });

  it('enforces bot:wake, notifications, and enabled state on PluginTriggerEngine without manual registerPluginMeta', async () => {
    const { server, adminUser, woken } = await bootTestHost();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    // Third-party plugin with Host array permissions
    engine.createCustomPlugin({
      manifest: {
        id: 'arr-perm-ext',
        apiVersion: 3,
        name: 'Array Perm Ext',
        permissions: ['bot:wake', 'notifications'],
        events: ['done'],
      },
    });

    // Third-party plugin with Desktop object permissions
    engine.createCustomPlugin({
      manifest: {
        id: 'obj-perm-ext',
        apiVersion: 3,
        name: 'Object Perm Ext',
        permissions: { botWake: true, notifications: true, network: [], filesystem: 'none', shell: false },
        events: ['done'],
      },
    });

    // Third-party plugin WITHOUT bot:wake or notifications
    engine.createCustomPlugin({
      manifest: {
        id: 'no-perm-ext',
        apiVersion: 3,
        name: 'No Perm Ext',
        permissions: ['tools:register'],
        events: ['done'],
      },
    });

    // Create triggers for all three
    for (const pluginId of ['arr-perm-ext', 'obj-perm-ext', 'no-perm-ext']) {
      server.pluginTriggers.createTrigger(
        {
          name: `${pluginId} both`,
          pluginId,
          events: ['done'],
          action: 'both',
          agentId: 'main',
          cooldownMs: 0,
        },
        { userId: adminUser.id, role: 'admin' },
      );
    }

    // Both permitted formats succeed for direct bot.wake, notify, and trigger execution
    for (const pluginId of ['arr-perm-ext', 'obj-perm-ext']) {
      const wakeRes = await server.pluginTriggers.handleEvent({
        pluginId,
        event: 'bot.wake',
        ownerUserId: adminUser.id,
        data: { agentId: 'main', prompt: `wake from ${pluginId}` },
      });
      expect(wakeRes.ok).toBe(true);

      const notifyRes = await server.pluginTriggers.handleEvent({
        pluginId,
        event: 'notify',
        ownerUserId: adminUser.id,
        data: { title: 'Hi', body: `notify from ${pluginId}` },
      });
      expect(notifyRes.ok).toBe(true);

      const evtRes = await server.pluginTriggers.handleEvent({
        pluginId,
        event: 'done',
        ownerUserId: adminUser.id,
        data: { message: 'finished' },
      });
      expect(evtRes.fired).toHaveLength(1);
      expect(evtRes.fired?.[0]?.ok).toBe(true);
      expect(evtRes.fired?.[0]?.results.wake).toEqual({ ok: true });
      expect(evtRes.fired?.[0]?.results.notify).toEqual({ ok: true });
    }

    // Unpermitted third-party plugin fails closed across bot.wake, notify, and trigger actions
    const deniedWake = await server.pluginTriggers.handleEvent({
      pluginId: 'no-perm-ext',
      event: 'bot.wake',
      ownerUserId: adminUser.id,
      data: { agentId: 'main', prompt: 'blocked' },
    });
    expect(deniedWake).toEqual({ ok: false, reason: 'permission_denied' });

    const deniedNotify = await server.pluginTriggers.handleEvent({
      pluginId: 'no-perm-ext',
      event: 'notify',
      ownerUserId: adminUser.id,
      data: { title: 'Blocked', body: 'blocked' },
    });
    expect(deniedNotify).toEqual({ ok: false, reason: 'permission_denied' });

    const deniedTrigger = await server.pluginTriggers.handleEvent({
      pluginId: 'no-perm-ext',
      event: 'done',
      ownerUserId: adminUser.id,
      data: { message: 'blocked' },
    });
    expect(deniedTrigger.fired).toHaveLength(1);
    expect(deniedTrigger.fired?.[0]?.ok).toBe(false);
    expect(deniedTrigger.fired?.[0]?.results).toEqual({
      wake: { ok: false, reason: 'permission_denied' },
      notify: { ok: false, reason: 'permission_denied' },
    });

    // Disabling a previously permitted third-party plugin revokes wake/notify immediately
    engine.togglePlugin('arr-perm-ext', false);
    const disabledWake = await server.pluginTriggers.handleEvent({
      pluginId: 'arr-perm-ext',
      event: 'bot.wake',
      ownerUserId: adminUser.id,
      data: { agentId: 'main', prompt: 'should fail' },
    });
    expect(disabledWake).toEqual({ ok: false, reason: 'permission_denied' });

    const disabledNotify = await server.pluginTriggers.handleEvent({
      pluginId: 'arr-perm-ext',
      event: 'notify',
      ownerUserId: adminUser.id,
      data: { title: 'Nope', body: 'nope' },
    });
    expect(disabledNotify).toEqual({ ok: false, reason: 'permission_denied' });

    const disabledTrigger = await server.pluginTriggers.handleEvent({
      pluginId: 'arr-perm-ext',
      event: 'done',
      ownerUserId: adminUser.id,
      data: { message: 'should fail' },
    });
    expect(disabledTrigger.fired?.[0]?.ok).toBe(false);
    expect(disabledTrigger.fired?.[0]?.results).toEqual({
      wake: { ok: false, reason: 'permission_denied' },
      notify: { ok: false, reason: 'permission_denied' },
    });

    // Built-in plugin remains permitted when installed and enabled
    engine.installPlugin({ pluginId: 'agy-remote' });
    const builtinWake = await server.pluginTriggers.handleEvent({
      pluginId: 'agy-remote',
      event: 'bot.wake',
      ownerUserId: adminUser.id,
      data: { agentId: 'main', prompt: 'builtin ok' },
    });
    expect(builtinWake.ok).toBe(true);
    expect(woken.some((w) => w.prompt === 'builtin ok')).toBe(true);
  });
});
