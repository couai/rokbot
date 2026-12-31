import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: Array<{ server: HostServer; dir: string }> = [];

async function startAdminServer(): Promise<{ server: HostServer; cookie: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-admin-r7-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  await server.start(false);
  servers.push({ server, dir });

  const setupRes = await fetch(`${server.url}/admin/api/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', displayName: 'Host Admin', password: 'admin-password-1' }),
  });
  expect(setupRes.status).toBe(201);
  const setCookie = setupRes.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0]!;
  return { server, cookie };
}

afterEach(async () => {
  while (servers.length > 0) {
    const item = servers.pop()!;
    await item.server.stop();
    fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

describe('Round 7 Host Admin Console & API Parity', () => {
  it('returns { publicUrl, webLoginUrl, webClientAvailable } in /admin/api/session', async () => {
    const { server, cookie } = await startAdminServer();

    const unauth = await (await fetch(`${server.url}/admin/api/session`)).json() as Record<string, unknown>;
    expect(unauth.authenticated).toBe(false);
    expect(typeof unauth.publicUrl).toBe('string');
    expect(String(unauth.webLoginUrl)).toContain('/web/login');
    expect(typeof unauth.webClientAvailable).toBe('boolean');

    const auth = await (
      await fetch(`${server.url}/admin/api/session`, { headers: { Cookie: cookie } })
    ).json() as Record<string, unknown>;
    expect(auth.authenticated).toBe(true);
    expect(auth.publicUrl).toBe(server.url);
    expect(auth.webLoginUrl).toBe(`${server.url}/web/login`);
    expect(typeof auth.webClientAvailable).toBe('boolean');
  });

  it('honors includeCredentials on backup export and restores modelRouting, agents, autoApproveRules, webhooks & botToolPermissions on import', async () => {
    const { server, cookie } = await startAdminServer();
    const hdr = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookie };

    // Configure model routing with a real provider apiKey, create a custom rule, webhook, and bot permissions
    const modelRes = await fetch(`${server.url}/admin/api/model`, { headers: { Cookie: cookie } });
    const modelJson = (await modelRes.json()) as { config: Record<string, unknown> };
    const cfg = JSON.parse(JSON.stringify(modelJson.config)) as {
      version: number;
      providers: Array<Record<string, unknown>>;
      profiles: Array<Record<string, unknown>>;
      defaultRoute: Record<string, unknown>;
    };
    cfg.providers.push({
      id: 'prov-openai-r7',
      name: 'OpenAI R7',
      apiFormat: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-r7-super-secret-key',
    });
    cfg.profiles.push({
      id: 'prof-gpt4o-r7',
      name: 'GPT-4o R7',
      providerId: 'prov-openai-r7',
      model: 'gpt-4o',
      efforts: ['low', 'medium', 'high'],
    });
    expect((await fetch(`${server.url}/admin/api/model`, { method: 'PUT', headers: hdr, body: JSON.stringify(cfg) })).status).toBe(200);

    expect(
      (
        await fetch(`${server.url}/admin/api/auto-approve/rules`, {
          method: 'POST',
          headers: hdr,
          body: JSON.stringify({ name: 'Allow Git Read', action: 'allow', instruction: 'Allow git status' }),
        })
      ).status,
    ).toBe(201);

    const whCreate = await (
      await fetch(`${server.url}/admin/api/webhooks`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({
          name: 'CI Hook',
          targetUrl: 'https://example.com/hook',
          inboundTokenHeader: 'X-Codeup-Token',
        }),
      })
    ).json() as { id: string; secret: string };
    expect(whCreate.secret).toBeTruthy();

    expect(
      (
        await fetch(`${server.url}/admin/api/agents/main/tool-permissions`, {
          method: 'PUT',
          headers: hdr,
          body: JSON.stringify({ defaultLevel: 'ask', tools: { cua_screenshot: 'allow', cua_click: 'deny' } }),
        })
      ).status,
    ).toBe(200);

    // Export WITHOUT credentials (default)
    const redacted = await (
      await fetch(`${server.url}/admin/api/backup/export?includeCredentials=0`, { headers: { Cookie: cookie } })
    ).json() as {
      includesCredentials: boolean;
      sections: {
        modelRouting: { providers: Array<Record<string, unknown>> };
        webhooks: Array<Record<string, unknown>>;
        autoApproveRules: Array<Record<string, unknown>>;
        agents: Array<Record<string, unknown>>;
      };
    };
    expect(redacted.includesCredentials).toBe(false);
    const redactedProv = redacted.sections.modelRouting.providers.find((p) => p.id === 'prov-openai-r7');
    expect(redactedProv?.apiKey).toBeUndefined();
    expect(redacted.sections.webhooks[0]?.secret).toBeUndefined();
    expect(redacted.sections.autoApproveRules.length).toBeGreaterThanOrEqual(1);

    // Export WITH credentials explicitly enabled
    const withCreds = await (
      await fetch(`${server.url}/admin/api/backup/export?includeCredentials=1`, { headers: { Cookie: cookie } })
    ).json() as {
      includesCredentials: boolean;
      sections: {
        modelRouting: { providers: Array<Record<string, unknown>> };
        webhooks: Array<Record<string, unknown>>;
      };
    };
    expect(withCreds.includesCredentials).toBe(true);
    const fullProv = withCreds.sections.modelRouting.providers.find((p) => p.id === 'prov-openai-r7');
    expect(fullProv?.apiKey).toBe('sk-r7-super-secret-key');
    expect(withCreds.sections.webhooks[0]?.secret).toBe(whCreate.secret);

    // Import into a brand-new Host server and verify full restoration!
    const { server: server2, cookie: cookie2 } = await startAdminServer();
    const hdr2 = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookie2 };

    // Add a synthetic second bot to backup payload to verify agent creation on restore
    const payload = JSON.parse(JSON.stringify(withCreds)) as Record<string, unknown>;
    ((payload.sections as Record<string, unknown>).agents as Array<Record<string, unknown>>).push({
      id: 'bot-restored-r7',
      name: 'Restored Analyst',
      title: 'QA Bot',
      description: 'Restored from JSON backup',
      avatarShape: 'hex',
      avatarColor: 'purple',
      avatarStyle: 'chassis',
      isGroup: false,
    });

    const impRes = await (
      await fetch(`${server2.url}/admin/api/backup/import`, {
        method: 'POST',
        headers: hdr2,
        body: JSON.stringify(payload),
      })
    ).json() as { ok: boolean; restored: Record<string, number> };

    expect(impRes.ok).toBe(true);
    expect(impRes.restored.settings).toBe(1);
    expect(impRes.restored.modelRouting).toBe(1);
    expect(impRes.restored.agents).toBeGreaterThanOrEqual(2);
    expect(impRes.restored.autoApproveRules).toBeGreaterThanOrEqual(1);
    expect(impRes.restored.webhooks).toBeGreaterThanOrEqual(1);
    expect(impRes.restored.botToolPermissions).toBeGreaterThanOrEqual(1);

    const agents2 = await (await fetch(`${server2.url}/admin/api/agents`, { headers: { Cookie: cookie2 } })).json() as {
      agents: Array<{ id: string; name: string }>;
    };
    expect(agents2.agents.some((a) => a.id === 'bot-restored-r7' && a.name === 'Restored Analyst')).toBe(true);

    const wh2 = await (await fetch(`${server2.url}/admin/api/webhooks`, { headers: { Cookie: cookie2 } })).json() as {
      webhooks: Array<{ name: string }>;
    };
    expect(wh2.webhooks).toContainEqual(expect.objectContaining({
      name: 'CI Hook',
      inboundTokenHeader: 'x-codeup-token',
    }));

    const perms2 = await (
      await fetch(`${server2.url}/admin/api/agents/main/tool-permissions`, { headers: { Cookie: cookie2 } })
    ).json() as { tools: Record<string, string> };
    expect(perms2.tools.cua_screenshot).toBe('allow');
    expect(perms2.tools.cua_click).toBe('deny');
  });

  it('supports Admin User Password Reset, Device owner username + CUA nodes management, and Webhook toggle/delete', async () => {
    const { server, cookie } = await startAdminServer();
    const hdr = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookie };

    // Create member user
    const createU = await (
      await fetch(`${server.url}/admin/api/users`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ username: 'bob', displayName: 'Bob Member', password: 'old-password', role: 'member' }),
      })
    ).json() as { user: { id: string } };
    const bobId = createU.user.id;

    // Pair a device as Bob
    const pairRes = await (
      await fetch(`${server.url}/connect/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'bob',
          password: 'old-password',
          deviceName: 'Bob MacBook',
          platform: 'desktop',
          clientKind: 'mac',
        }),
      })
    ).json() as { deviceId: string; token: string };
    expect(pairRes.deviceId).toBeTruthy();

    // Devices list includes owner username & displayName
    const devRes = await (await fetch(`${server.url}/admin/api/devices`, { headers: { Cookie: cookie } })).json() as {
      devices: Array<{ id: string; username: string; ownerUsername: string; ownerDisplayName: string }>;
    };
    const bobDev = devRes.devices.find((d) => d.id === pairRes.deviceId);
    expect(bobDev?.username).toBe('bob');
    expect(bobDev?.ownerUsername).toBe('bob');
    expect(bobDev?.ownerDisplayName).toBe('Bob Member');

    // Reset Bob's password + revoke active devices
    const resetRes = await (
      await fetch(`${server.url}/admin/api/users/${encodeURIComponent(bobId)}/password`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ password: 'new-password-2', revokeDevices: true }),
      })
    ).json() as { ok: boolean; revokedDevices: number };
    expect(resetRes.ok).toBe(true);
    expect(resetRes.revokedDevices).toBe(1);

    // Old password rejected, new password accepted
    const oldLogin = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'old-password', deviceName: 'Retry', platform: 'desktop' }),
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'new-password-2', deviceName: 'Retry OK', platform: 'desktop' }),
    });
    expect(newLogin.status).toBe(201);

    // Register a Desktop CUA computer and test Admin PATCH + DELETE
    server.cuaRelay.registerComputer({ id: 'mac-node-1', label: 'Studio Mac', platform: 'darwin', cuaEnabled: true });
    const patchComp = await (
      await fetch(`${server.url}/admin/api/computers/mac-node-1`, {
        method: 'PATCH',
        headers: hdr,
        body: JSON.stringify({ label: 'Renamed Studio Mac', cuaEnabled: false }),
      })
    ).json() as { ok: boolean; computer: { label: string; cuaEnabled: boolean } };
    expect(patchComp.ok).toBe(true);
    expect(patchComp.computer.label).toBe('Renamed Studio Mac');
    expect(patchComp.computer.cuaEnabled).toBe(false);

    const delComp = await fetch(`${server.url}/admin/api/computers/mac-node-1`, { method: 'DELETE', headers: hdr });
    expect(delComp.status).toBe(200);

    // Webhook toggle (PATCH) + Delete (DELETE)
    const wh = await (
      await fetch(`${server.url}/admin/api/webhooks`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ name: 'Toggle Hook', targetUrl: 'https://example.com/wh' }),
      })
    ).json() as { id: string };
    const whPatch = await fetch(`${server.url}/admin/api/webhooks/${encodeURIComponent(wh.id)}`, {
      method: 'PATCH',
      headers: hdr,
      body: JSON.stringify({ enabled: false, inboundSignatureHeader: 'X-Hub-Signature-256' }),
    });
    expect(whPatch.status).toBe(200);
    expect(await whPatch.json()).toMatchObject({ inboundSignatureHeader: 'x-hub-signature-256' });
    const whDel = await fetch(`${server.url}/admin/api/webhooks/${encodeURIComponent(wh.id)}`, {
      method: 'DELETE',
      headers: hdr,
    });
    expect(whDel.status).toBe(200);
  });

  it('renders Bots & Permissions page, Tenant Settings card, Password Reset, CUA Nodes, and Webhook toggle/delete with valid inline JS', () => {
    const scripts: string[] = [];
    const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(ADMIN_HTML)) !== null) {
      scripts.push(m[1] ?? '');
    }
    for (const [idx, code] of scripts.entries()) {
      expect(() => new vm.Script(code, { filename: `admin-r7-inline-${idx}.js` })).not.toThrow();
    }

    expect(ADMIN_HTML).toContain('data-page="bots"');
    expect(ADMIN_HTML).toContain('/tool-permissions');
    expect(ADMIN_HTML).toContain('tenantSettingsCard');
    expect(ADMIN_HTML).toContain('/tenant-settings');
    expect(ADMIN_HTML).toContain('data-reset-pw');
    expect(ADMIN_HTML).toContain('/password');
    expect(ADMIN_HTML).toContain('Desktop CUA Nodes');
    expect(ADMIN_HTML).toContain('data-toggle-comp-cua');
    expect(ADMIN_HTML).toContain('data-toggle-wh');
    expect(ADMIN_HTML).toContain('data-del-wh');
  });
});
