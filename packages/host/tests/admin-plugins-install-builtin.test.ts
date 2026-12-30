import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPluginEngine } from '../src/plugins/engine.js';
import { mapPluginRow } from '../src/plugins/engine/records.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function startTestHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue-605-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'admin-password-1' });
  await server.start(false);

  const adminLogin = server.auth.login(
    { deviceName: 'AdminDesktop', platform: 'desktop', clientDeviceId: 'adm-605', username: 'admin', password: 'admin-password-1' },
    server.url,
  );
  const adminSessionRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'admin-password-1' }),
  });
  const adminCookie = (adminSessionRes.headers.get('set-cookie') ?? '').split(';')[0]!;

  cleanups.push({ server, dir });
  return { server, adminToken: adminLogin.token, adminCookie };
}

describe('Issue #605: /admin/api/plugins/install builtin plugins & shell manifest self-heal', () => {
  it('installs builtin plugins via PluginEngine with third_party=0, has_ui=1, and full official manifest', async () => {
    const { server, adminToken, adminCookie } = await startTestHost();

    for (const pluginId of ['agy-remote', 'coding-workbench', 'markdown-exporter']) {
      const res = await fetch(`${server.url}/admin/api/plugins/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
        body: JSON.stringify({ pluginId, id: pluginId }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; id: string; manifest: { id: string; version: string } };
      expect(body.ok).toBe(true);
      expect(body.id).toBe(pluginId);
      expect(body.manifest.id).toBe(pluginId);

      const row = server.db.db.prepare('SELECT * FROM plugins WHERE id = ?').get(pluginId) as Record<string, unknown>;
      expect(row.third_party).toBe(0);
      expect(row.source).toBe('marketplace');
      expect(row.has_ui).toBe(1);
      const parsedManifest = JSON.parse(String(row.manifest_json)) as Record<string, unknown>;
      expect(parsedManifest.id).toBe(pluginId);
      expect(parsedManifest.name).toBeTruthy();
      expect(parsedManifest.version).toBeTruthy();
      expect(parsedManifest.ui).toBeTruthy();
    }

    const runtimeRes = await fetch(`${server.url}/local/plugins/runtime`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(runtimeRes.status).toBe(200);
    const runtime = (await runtimeRes.json()) as {
      workbenchTabs: Array<{ pluginId: string }>;
      deepLinks: Array<{ pluginId: string }>;
      slots: Record<string, Array<{ pluginId: string }>>;
    };
    expect(runtime.workbenchTabs.some((t) => t.pluginId === 'agy-remote')).toBe(true);
    expect(runtime.workbenchTabs.some((t) => t.pluginId === 'coding-workbench')).toBe(true);
    expect(runtime.deepLinks.some((d) => d.pluginId === 'agy-remote')).toBe(true);
    expect(runtime.deepLinks.some((d) => d.pluginId === 'coding-workbench')).toBe(true);
    expect((runtime.slots['chat.header.actions'] ?? []).some((s) => s.pluginId === 'markdown-exporter')).toBe(true);

    const enabledTools = getPluginEngine(server.db, { bus: server.bus }).listEnabledTools();
    expect(enabledTools.some((t) => t.tool.name.startsWith('plugin_agy_remote_'))).toBe(true);
    expect(enabledTools.some((t) => t.tool.name.startsWith('plugin_coding_workbench_'))).toBe(true);
  });

  it('self-heals pre-existing broken shell manifest rows for builtin plugins', async () => {
    const { server } = await startTestHost();
    const now = Date.now();
    server.db.db
      .prepare(
        `INSERT INTO plugins (
           id, machine_id, name, description, icon, category, version,
           experimental, third_party, removable, enabled, available, running,
           has_ui, ui_json, capabilities_json, manifest_json, config_json, source,
           created_at_ms, updated_at_ms
         ) VALUES (?, 'local', ?, ?, 'monitor', 'development', '1.0.0', 0, 1, 1, 1, 1, 1, 0, NULL, '[]', ?, '{}', 'marketplace', ?, ?)`,
      )
      .run('agy-remote', 'agy-remote', '', JSON.stringify({ pluginId: 'agy-remote', id: 'agy-remote' }), now, now);

    const engine = getPluginEngine(server.db, { bus: server.bus });
    const installed = engine.getInstalled('agy-remote');
    expect(installed).not.toBeNull();
    expect(installed!.thirdParty).toBe(false);
    expect(installed!.overridingBuiltin).toBe(false);
    expect(installed!.hasUi).toBe(true);
    expect(installed!.manifest?.ui?.workbenchTabs?.length).toBeGreaterThan(0);
    expect(installed!.manifest?.tools?.some((t) => t.name.startsWith('plugin_agy_remote_'))).toBe(true);

    const rawRow = server.db.db.prepare('SELECT * FROM plugins WHERE id = ?').get('agy-remote') as Record<string, unknown>;
    const mapped = mapPluginRow(rawRow);
    expect(mapped.thirdParty).toBe(false);
    expect(mapped.overridingBuiltin).toBe(false);
    expect(mapped.hasUi).toBe(true);
    expect(mapped.manifest?.name.en).toBeTruthy();
  });

  it('preserves genuine custom overrides with complete manifests', async () => {
    const { server, adminCookie } = await startTestHost();
    const res = await fetch(`${server.url}/admin/api/plugins/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
      body: JSON.stringify({
        manifest: {
          id: 'agy-remote',
          name: { zh: '自定义远程', en: 'Custom Remote' },
          description: { zh: '自定义覆盖', en: 'Custom override' },
          version: '9.9.9',
          category: 'development',
          tools: [{ name: 'plugin_custom_override_tool', description: 'custom tool', parameters: { type: 'object' } }],
        },
      }),
    });
    expect(res.status).toBe(200);

    const installed = getPluginEngine(server.db, { bus: server.bus }).getInstalled('agy-remote');
    expect(installed).not.toBeNull();
    expect(installed!.source).toBe('custom');
    expect(installed!.thirdParty).toBe(true);
    expect(installed!.overridingBuiltin).toBe(true);
    expect(installed!.version).toBe('9.9.9');
    expect(installed!.manifest?.tools?.map((t) => t.name)).toContain('plugin_custom_override_tool');
  });
});
