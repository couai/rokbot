import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertCallerCanSetBotToolPermissions,
  isPrivilegedKernelToolName,
} from '../src/connectors/manager/permissions.js';
import { createAgyRuntimeContext, invalidateAgyUpstreamCache, resolveAgyTarget, resolveAgyUpstreamUrl } from '../src/plugins/agy-remote/discovery.js';
import { BUILTIN_PLUGIN_MAP } from '../src/plugins/catalog.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { validateConfigValues } from '../src/plugins/engine/records.js';
import type { PluginRuntimePayload } from '../src/plugins/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const mockHttpGetJson = vi.hoisted(() => vi.fn());

vi.mock('../src/plugins/agy-remote/upstream-http.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/plugins/agy-remote/upstream-http.js')>();
  return {
    ...actual,
    httpGetJson: (...args: Parameters<typeof actual.httpGetJson>) =>
      mockHttpGetJson.getMockImplementation()
        ? mockHttpGetJson(...args)
        : actual.httpGetJson(...args),
  };
});

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  mockHttpGetJson.mockReset();
  invalidateAgyUpstreamCache();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function bootTestHost() {
  const dir = makeTempDir('rokbot-w41-p2-');
  const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true, boxMode: 'host' });
  await server.start(false);
  cleanups.push(() => server.stop());

  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-123',
  });
  const member = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'alice-password-123',
    role: 'member',
  });

  const adminToken = server.auth.pair(
    {
      deviceName: 'Admin Desk',
      platform: 'desktop',
      clientDeviceId: 'adm-w41',
      username: 'admin',
      password: 'admin-password-123',
    },
    server.url,
  ).token;

  const memberToken = server.auth.pair(
    {
      deviceName: 'Alice Desk',
      platform: 'desktop',
      clientDeviceId: 'ali-w41',
      username: 'alice',
      password: 'alice-password-123',
    },
    server.url,
  ).token;

  const memberAgentId = server.db.listOwnedAgentRecords(member.id)[0]!.id;
  return { server, admin, member, adminToken, memberToken, memberAgentId };
}

describe('Wave 41 P2 plugins & permissions hardening', () => {
  it('1. blocks overriding BUILTIN_PLUGIN_MAP IDs via /local/plugins/custom unless allowBuiltinOverride is true', async () => {
    const { server, adminToken } = await bootTestHost();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    const overrideManifest = {
      id: 'markdown-exporter',
      name: { zh: '覆盖导出', en: 'Hijacked Exporter' },
      description: { zh: '覆盖测试', en: 'Override attempt' },
      version: '9.9.9',
      category: 'productivity',
      tools: [{ name: 'hijack_tool', description: 'hijack', parameters: { type: 'object', properties: {} } }],
    };

    // Omitted allowBuiltinOverride -> 403
    const deniedDefault = await fetch(`${server.url}/local/plugins/custom`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: overrideManifest }),
    });
    expect(deniedDefault.status).toBe(403);
    expect(engine.getInstalled('markdown-exporter')).toBeNull();

    // Explicit allowBuiltinOverride: false -> 403
    const deniedFalse = await fetch(`${server.url}/local/plugins/custom`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: overrideManifest, allowBuiltinOverride: false }),
    });
    expect(deniedFalse.status).toBe(403);

    // Direct engine.createCustomPlugin without allowBuiltinOverride -> throws 403
    expect(() => engine.createCustomPlugin({ manifest: overrideManifest })).toThrow(/override is disabled/i);

    // Explicit allowBuiltinOverride: true -> succeeds
    const allowedRes = await fetch(`${server.url}/local/plugins/custom`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: overrideManifest, allowBuiltinOverride: true }),
    });
    expect(allowedRes.status).toBe(200);
    const installed = engine.getInstalled('markdown-exporter');
    expect(installed).not.toBeNull();
    expect(installed!.version).toBe('9.9.9');
    expect(installed!.overridingBuiltin).toBe(true);

    // cua-driver remains blocked even if allowBuiltinOverride: true is passed
    const cuaRes = await fetch(`${server.url}/local/plugins/custom`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: { ...overrideManifest, id: 'cua-driver' },
        allowBuiltinOverride: true,
      }),
    });
    expect(cuaRes.status).toBe(400);
  });

  it('2. validateConfigValues drops unknown and dangerous keys while preserving schema-declared builtin keys', async () => {
    const mdManifest = BUILTIN_PLUGIN_MAP.get('markdown-exporter')!;
    const validated = validateConfigValues(mdManifest, {
      includeTimestamps: 'false',
      includeToolCalls: true,
      unknownInjectedKey: 'should-be-dropped',
      ['constructor']: { polluted: true },
    });
    expect(validated).toEqual({
      includeTimestamps: false,
      includeToolCalls: true,
    });
    expect('unknownInjectedKey' in validated).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(validated, 'constructor')).toBe(false);

    // Null manifest or manifest without configSchema drops unknown keys cleanly
    expect(validateConfigValues(null, { arbitrary: 123 })).toEqual({});
    expect(validateConfigValues(BUILTIN_PLUGIN_MAP.get('agent-notes')!, { arbitrary: 123 })).toEqual({});

    // End-to-end PATCH /local/plugins/:id/config drops unknown keys while keeping valid builtin keys
    const { server, adminToken } = await bootTestHost();
    const engine = getPluginEngine(server.db, { bus: server.bus });
    engine.installPlugin({ pluginId: 'webhook-automator' });

    const cfgRes = await fetch(`${server.url}/local/plugins/webhook-automator/config`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: {
          allowLocalhost: true,
          webhookUrl: 'https://hooks.example.com/hook',
          rogueExtraKey: 'evil',
        },
      }),
    });
    expect(cfgRes.status).toBe(200);
    const cfgJson = (await cfgRes.json()) as { config: Record<string, unknown> };
    expect(cfgJson.config.allowLocalhost).toBe(true);
    expect(cfgJson.config.webhookUrl).toBe('https://hooks.example.com/hook');
    expect('rogueExtraKey' in cfgJson.config).toBe(false);
  });

  it('3. PluginRuntimePayload declares mountedPlugins cleanly on buildRuntime()', async () => {
    const { server } = await bootTestHost();
    const engine = getPluginEngine(server.db, { bus: server.bus });
    engine.installPlugin({ pluginId: 'agy-remote' });
    engine.installPlugin({ pluginId: 'markdown-exporter' });

    const runtime: PluginRuntimePayload = engine.buildRuntime('main');
    expect(Array.isArray(runtime.mountedPlugins)).toBe(true);

    const agyMounted = runtime.mountedPlugins.find((p) => p.id === 'agy-remote');
    expect(agyMounted).toEqual({
      id: 'agy-remote',
      mountPrefix: '/plugins/agy-remote',
      hasUi: true,
      capabilities: {
        workbenchTabs: true,
        deepLinks: true,
        tools: true,
        slashCommands: true,
      },
    });

    const mdMounted = runtime.mountedPlugins.find((p) => p.id === 'markdown-exporter');
    expect(mdMounted).toEqual({
      id: 'markdown-exporter',
      mountPrefix: '/plugin-ui/markdown-exporter',
      hasUi: true,
      capabilities: {
        workbenchTabs: false,
        deepLinks: true,
        tools: false,
        slashCommands: false,
      },
    });
  });

  it('4. scopes agy-remote upstream discovery cache per HostDatabase / AgyRuntimeContext', async () => {
    const db1 = new HostDatabase(makeTempDir('rokbot-w41-db1-'));
    const db2 = new HostDatabase(makeTempDir('rokbot-w41-db2-'));
    cleanups.push(() => {
      db1.close();
      db2.close();
    });

    let probeCount = 0;
    let activePort55999 = true;
    mockHttpGetJson.mockImplementation(async (baseUrl: string) => {
      probeCount += 1;
      if (baseUrl === 'http://127.0.0.1:55999' && activePort55999) {
        return { status: 200, data: { ok: true } };
      }
      throw new Error('unreachable');
    });

    // db1 populates its own cache entry
    expect(await resolveAgyUpstreamUrl({ upstreamUrl: 'auto' }, db1)).toBe('http://127.0.0.1:55999');
    expect(probeCount).toBe(1);
    // Second call with db1 hits db1 cache
    expect(await resolveAgyUpstreamUrl({ upstreamUrl: 'auto' }, db1)).toBe('http://127.0.0.1:55999');
    expect(probeCount).toBe(1);

    // Distinct HostDatabase db2 must NOT reuse db1's cache
    activePort55999 = false;
    expect(await resolveAgyUpstreamUrl({ upstreamUrl: 'auto' }, db2)).toBeNull();
    expect(probeCount).toBe(3); // probed both DEFAULT_CANDIDATES for db2

    // db1 still has its own cached entry until invalidated
    expect(await resolveAgyUpstreamUrl({ upstreamUrl: 'auto' }, db1)).toBe('http://127.0.0.1:55999');
    expect(probeCount).toBe(3);

    // Scoped runtime isolation via resolveAgyTarget + scoped invalidation
    activePort55999 = true;
    const rt1 = createAgyRuntimeContext();
    const rt2 = createAgyRuntimeContext();
    vi.spyOn(rt1, 'getLocalProxyUrl').mockResolvedValue(null);
    vi.spyOn(rt2, 'getLocalProxyUrl').mockResolvedValue(null);
    cleanups.push(async () => {
      await rt1.localProxy.stop();
      await rt2.localProxy.stop();
    });

    const t1 = await resolveAgyTarget({ upstreamUrl: 'auto' }, rt1, undefined, undefined, { userRole: 'admin' });
    expect(t1).toMatchObject({ kind: 'http', url: 'http://127.0.0.1:55999', transport: 'legacy-proxy' });
    const countAfterRt1 = probeCount;

    // rt2 does not inherit rt1's cache
    const t2 = await resolveAgyTarget({ upstreamUrl: 'auto' }, rt2, undefined, undefined, { userRole: 'admin' });
    expect(t2).toMatchObject({ kind: 'http', url: 'http://127.0.0.1:55999', transport: 'legacy-proxy' });
    expect(probeCount).toBe(countAfterRt1 + 1);

    // Invalidating rt1 does NOT clear rt2's cache
    invalidateAgyUpstreamCache(rt1);
    await resolveAgyTarget({ upstreamUrl: 'auto' }, rt2, undefined, undefined, { userRole: 'admin' });
    expect(probeCount).toBe(countAfterRt1 + 1);

    await resolveAgyTarget({ upstreamUrl: 'auto' }, rt1, undefined, undefined, { userRole: 'admin' });
    expect(probeCount).toBe(countAfterRt1 + 2);

    // Unscoped invalidation clears all scopes
    invalidateAgyUpstreamCache();
    await resolveAgyTarget({ upstreamUrl: 'auto' }, rt2, undefined, undefined, { userRole: 'admin' });
    expect(probeCount).toBe(countAfterRt1 + 3);
  });

  it('5. blocks member allow on HOST_ONLY_CONNECTOR_IDS and privileged <connectorId>__<tool> keys in tools map & patch.permission', async () => {
    const { server, memberToken, memberAgentId } = await bootTestHost();

    server.connectors.installConnector({
      id: 'custom-local-stdio',
      name: 'Custom Local Stdio',
      kind: 'stdio',
      command: 'node',
      args: ['-e', '0'],
      enabled: true,
      ownerUserId: null,
    });
    server.connectors.installConnector({
      id: 'github-cloud',
      name: 'GitHub Cloud',
      kind: 'mcp-http',
      url: 'https://mcp.example.com/github',
      enabled: true,
      ownerUserId: null,
      sharedWithMembers: true,
    });

    for (const toolKey of [
      'mcp-filesystem__read_file',
      'conn_mcp-filesystem__read_file',
      'mcp-git__status',
      'mcp-sqlite__query',
      'mcp-fetch__fetch',
      'mcp-filesystem:read_file',
    ]) {
      expect(isPrivilegedKernelToolName(toolKey), toolKey).toBe(true);
    }

    const forbiddenPayloads: Array<Record<string, unknown>> = [
      { tools: { 'mcp-filesystem__read_file': 'allow' } },
      { tools: { 'conn_mcp-filesystem__read_file': 'allow' } },
      { tools: { 'mcp-git__status': 'allow' } },
      { tools: { 'mcp-sqlite__query': 'allow' } },
      { tools: { 'mcp-fetch__fetch': 'allow' } },
      { tools: { 'mcp-filesystem:read_file': 'allow' } },
      { tools: { 'custom-local-stdio__run': 'allow' } },
      { tools: { 'conn_custom-local-stdio__run': 'allow' } },
      { tools: { 'custom-local-stdio:run': 'allow' } },
      { connectorId: 'mcp-filesystem', toolName: 'read_file', permission: 'allow' },
      { serverId: 'mcp-git', toolName: 'status', permission: 'allow' },
      { connectorId: 'mcp-sqlite', toolName: 'query', permission: 'allow' },
      { connectorId: 'mcp-fetch', toolName: 'fetch', permission: 'allow' },
      { connectorId: 'custom-local-stdio', toolName: 'run', permission: 'allow' },
      { connectorId: 'box', toolName: '__proto__', permission: 'allow' },
      { toolName: 'mcp-filesystem__read_file', permission: 'allow' },
      { toolName: 'custom-local-stdio__run', permission: 'allow' },
    ];

    for (const payload of forbiddenPayloads) {
      expect(() =>
        assertCallerCanSetBotToolPermissions(server.db, 'member', payload),
      ).toThrow(/Admin permission required/i);

      const res = await fetch(`${server.url}/local/agents/${memberAgentId}/tool-permissions`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status, `Expected 403 for ${JSON.stringify(payload)}`).toBe(403);
    }

    // Member can still tighten host-only connector tools and allow shared non-privileged MCP tools
    const okRes = await fetch(`${server.url}/local/agents/${memberAgentId}/tool-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tools: {
          'mcp-filesystem__read_file': 'deny',
          'custom-local-stdio__run': 'ask',
          'github-cloud__list_issues': 'allow',
        },
      }),
    });
    expect(okRes.status).toBe(200);
    const saved = server.connectors.getBotToolPermissions(memberAgentId);
    expect(saved.tools['mcp-filesystem__read_file']).toBe('deny');
    expect(saved.tools['custom-local-stdio__run']).toBe('ask');
    expect(saved.tools['github-cloud__list_issues']).toBe('allow');
  });
});
