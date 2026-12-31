import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { execWebMediaCommsTool } from '../src/kernel/tools/exec-web-media-comms.js';
import type { ToolRunnerAccess } from '../src/kernel/tools/types.js';

describe('Plugin secret redaction & admin step-up rate-limit hardening', () => {
  const dirs: string[] = [];
  const servers: HostServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.stop().catch(() => {});
    }
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  async function bootMultiTenantHost() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-p1-j-'));
    dirs.push(dataDir);
    const server = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
    });
    await server.start(false);
    servers.push(server);

    const admin = server.auth.setupFirstRun({
      username: 'admin',
      password: 'admin-password-123',
      displayName: 'Admin',
    });
    const member = server.auth.createUser({
      username: 'alice',
      password: 'member-password-123',
      displayName: 'Alice',
      role: 'member',
    });
    const adminToken = server.auth.pair(
      { deviceName: 'Admin Phone', platform: 'ios', clientDeviceId: 'adm-1', username: 'admin', password: 'admin-password-123' },
      server.url,
    ).token;
    const memberToken1 = server.auth.pair(
      { deviceName: 'Alice Device 1', platform: 'web', clientDeviceId: 'ali-1', username: 'alice', password: 'member-password-123' },
      server.url,
    ).token;
    const memberToken2 = server.auth.pair(
      { deviceName: 'Alice Device 2', platform: 'ios', clientDeviceId: 'ali-2', username: 'alice', password: 'member-password-123' },
      server.url,
    ).token;
    return {
      server,
      admin,
      member,
      adminToken,
      memberToken1,
      memberToken2,
    };
  }

  it('redacts admin plugin secrets across /local/plugins/runtime, mobile-rpc endpoints, and ListPlugins tool for members while preserving admin visibility', async () => {
    const { server, admin, member, adminToken, memberToken1 } = await bootMultiTenantHost();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    const secretApiKey = 'sk-super-secret-plugin-key-999';
    const secretWebhook = 'https://hooks.internal.example/secret-token';
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
    const memberHeaders = { Authorization: `Bearer ${memberToken1}`, 'Content-Type': 'application/json' };

    const targetPluginId = 'webhook-automator';
    const instRes = await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ pluginId: targetPluginId }),
    });
    expect(instRes.status).toBe(200);
    engine.togglePlugin(targetPluginId, true);
    engine.updateConfig(targetPluginId, {
      webhookUrl: secretWebhook,
      secretToken: secretApiKey,
    });
    engine.createCustomPlugin({
      manifest: {
        id: 'secret-audit-plugin',
        name: { zh: '密钥审计', en: 'Secret Audit' },
        description: { zh: '密钥脱敏测试', en: 'Secret redaction test' },
        version: '1.0.0',
        category: 'productivity',
        configSchema: [
          { key: 'apiKey', label: { zh: 'API Key', en: 'API Key' }, type: 'string', defaultValue: '' },
          { key: 'webhookUrl', label: { zh: 'Webhook', en: 'Webhook' }, type: 'string', defaultValue: '' },
          { key: 'publicLabel', label: { zh: '标签', en: 'Label' }, type: 'string', defaultValue: '' },
        ],
      },
      config: {
        apiKey: secretApiKey,
        webhookUrl: secretWebhook,
        publicLabel: 'safe-visible-value',
      },
      enabled: true,
    });

    // 1. GET /local/plugins/runtime
    const runtimeMemberRes = await fetch(`${server.url}/local/plugins/runtime`, { headers: memberHeaders });
    expect(runtimeMemberRes.status).toBe(200);
    const runtimeMemberText = await runtimeMemberRes.text();
    expect(runtimeMemberText).not.toContain(secretApiKey);
    expect(runtimeMemberText).not.toContain(secretWebhook);
    expect(runtimeMemberText).toContain('safe-visible-value');

    const runtimeAdminRes = await fetch(`${server.url}/local/plugins/runtime`, { headers: adminHeaders });
    expect(runtimeAdminRes.status).toBe(200);
    const runtimeAdminText = await runtimeAdminRes.text();
    expect(runtimeAdminText).toContain(secretApiKey);

    // 2. POST /local/mobile-rpc/ListMarketplaces
    const mktMemberRes = await fetch(`${server.url}/local/mobile-rpc/ListMarketplaces`, {
      method: 'POST',
      headers: memberHeaders,
      body: '{}',
    });
    expect(mktMemberRes.status).toBe(200);
    const mktMemberText = await mktMemberRes.text();
    expect(mktMemberText).not.toContain(secretApiKey);
    expect(mktMemberText).not.toContain(secretWebhook);

    // 3. POST /local/mobile-rpc/GetEffectiveUserPlugins
    const effMemberRes = await fetch(`${server.url}/local/mobile-rpc/GetEffectiveUserPlugins`, {
      method: 'POST',
      headers: memberHeaders,
      body: '{}',
    });
    expect(effMemberRes.status).toBe(200);
    const effMemberText = await effMemberRes.text();
    expect(effMemberText).not.toContain(secretApiKey);
    expect(effMemberText).not.toContain(secretWebhook);
    expect(effMemberText).toContain('safe-visible-value');

    const effAdminRes = await fetch(`${server.url}/local/mobile-rpc/GetEffectiveUserPlugins`, {
      method: 'POST',
      headers: adminHeaders,
      body: '{}',
    });
    expect(effAdminRes.status).toBe(200);
    expect(await effAdminRes.text()).toContain(secretApiKey);

    // 4. ListPlugins agent tool
    const fakeRunner = {
      db: server.db,
      getHooks: () => ({}),
    } as unknown as ToolRunnerAccess;

    const memberToolRes = await execWebMediaCommsTool(
      fakeRunner,
      'main',
      member.id,
      'conv-1',
      'ListPlugins',
      { includeMarketplace: true },
    );
    expect(memberToolRes).not.toBeNull();
    const memberToolJson = JSON.stringify(memberToolRes!.output);
    expect(memberToolJson).not.toContain(secretApiKey);
    expect(memberToolJson).not.toContain(secretWebhook);
    expect(memberToolJson).toContain('safe-visible-value');

    const adminToolRes = await execWebMediaCommsTool(
      fakeRunner,
      'main',
      admin.id,
      'conv-1',
      'ListPlugins',
      { includeMarketplace: true },
    );
    expect(adminToolRes).not.toBeNull();
    expect(JSON.stringify(adminToolRes!.output)).toContain(secretApiKey);
  });

  it('prevents bypassing x-rokbot-admin-password rate limit by rotating X-Forwarded-For or device tokens', async () => {
    const { server, memberToken1, memberToken2 } = await bootMultiTenantHost();

    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${server.url}/local/model`, {
        headers: {
          Authorization: `Bearer ${i % 2 === 0 ? memberToken1 : memberToken2}`,
          'x-forwarded-for': `203.0.113.${10 + i}`,
          'x-rokbot-admin-password': `wrong-guess-${i}`,
        },
      });
      expect(r.status).toBe(403);
    }

    // 6th attempt with a fresh spoofed X-Forwarded-For AND the real admin password must still be locked out
    const lockedWithSpoofedXff = await fetch(`${server.url}/local/model`, {
      headers: {
        Authorization: `Bearer ${memberToken1}`,
        'x-forwarded-for': '198.51.100.99',
        'x-rokbot-admin-password': 'admin-password-123',
      },
    });
    expect(lockedWithSpoofedXff.status).toBe(403);

    // Same user rotating to their second device token + fresh X-Forwarded-For must also be locked out
    const lockedWithSecondDevice = await fetch(`${server.url}/local/model`, {
      headers: {
        Authorization: `Bearer ${memberToken2}`,
        'x-forwarded-for': '192.0.2.77',
        'x-rokbot-admin-password': 'admin-password-123',
      },
    });
    expect(lockedWithSecondDevice.status).toBe(403);
  });
});
