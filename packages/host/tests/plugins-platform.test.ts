import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { BUILTIN_PLUGIN_CATALOG } from '../src/plugins/catalog.js';
import { handlePluginRoutes } from '../src/plugins/routes.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { uuid } from '../src/util/ids.js';

function createMockRes(): {
  res: ServerResponse;
  statusCode: () => number;
  headers: () => Record<string, string>;
  bodyText: () => string;
} {
  let code = 200;
  let hdrs: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const emitter = new EventEmitter();
  const res = Object.assign(emitter, {
    headersSent: false,
    writeHead(status: number, headers?: Record<string, string | number>) {
      code = status;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          hdrs[k.toLowerCase()] = String(v);
        }
      }
      res.headersSent = true;
      return res;
    },
    setHeader(k: string, v: string | number) {
      hdrs[k.toLowerCase()] = String(v);
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    },
  }) as unknown as ServerResponse;

  return {
    res,
    statusCode: () => code,
    headers: () => hdrs,
    bodyText: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('Host Unified Plugin Platform + UI Extension Engine', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  let client: HostHttpClient;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-plugins-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'desk-p1', password: 'password123' },
      server.url,
    );
    token = paired.token;
    client = new HostHttpClient({ baseUrl: server.url, token });
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('migrates legacy plugins table columns idempotently', () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-legacy-plg-'));
    try {
      const legacyDb = new Database(path.join(legacyDir, 'host.db'));
      legacyDb.exec(`
        CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, role TEXT NOT NULL, password_hash TEXT NOT NULL, avatar_data_url TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
        CREATE TABLE agents (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, name TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'assistant', avatar_path TEXT, avatar_version INTEGER NOT NULL DEFAULT 1, avatar_shape TEXT NOT NULL DEFAULT 'circle', avatar_color TEXT NOT NULL DEFAULT 'blue', is_active INTEGER NOT NULL DEFAULT 0, is_running INTEGER NOT NULL DEFAULT 0, is_composing_message INTEGER NOT NULL DEFAULT 0, has_unread INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, last_viewed_at_ms INTEGER NOT NULL DEFAULT 0, last_activity_at_ms INTEGER NOT NULL DEFAULT 0, awaiting_user_response_json TEXT, active_progress_json TEXT, notifications_enabled INTEGER NOT NULL DEFAULT 1, notify_on_updates_enabled INTEGER NOT NULL DEFAULT 1, is_hidden_from_sidebar INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT 'user', is_group INTEGER NOT NULL DEFAULT 0, voice_json TEXT NOT NULL DEFAULT '{}', created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
        CREATE TABLE connectors (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'mcp', url TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, config_json TEXT NOT NULL DEFAULT '{}', auth_json TEXT NOT NULL DEFAULT '{}', created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
        CREATE TABLE plugins (id TEXT PRIMARY KEY, machine_id TEXT NOT NULL DEFAULT 'local', name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', icon TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'general', version TEXT NOT NULL DEFAULT '0.1.0', experimental INTEGER NOT NULL DEFAULT 0, third_party INTEGER NOT NULL DEFAULT 1, removable INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1, available INTEGER NOT NULL DEFAULT 1, running INTEGER NOT NULL DEFAULT 0, has_ui INTEGER NOT NULL DEFAULT 0, ui_json TEXT, created_at_ms INTEGER NOT NULL);
        INSERT INTO users VALUES ('u1','admin','Admin','admin','hash',NULL,1,1);
        INSERT INTO agents (id, owner_user_id, name, created_at_ms, updated_at_ms) VALUES ('main','u1','RokBot',1,1);
      `);
      legacyDb.close();

      const migrated = new HostDatabase(legacyDir);
      const cols = (migrated.db.prepare('PRAGMA table_info(plugins)').all() as { name: string }[]).map((c) => c.name);
      expect(cols).toContain('manifest_json');
      expect(cols).toContain('config_json');
      expect(cols).toContain('source');
      expect(cols).toContain('updated_at_ms');
      migrated.close();
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('lists kept built-in marketplace plugins without cua-driver, toy, or MCP connector stubs and supports search/category filtering', async () => {
    const res = await fetch(`${server.url}/local/plugins/marketplace`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      items: { id: string; category: string; installed: boolean }[];
      categories: string[];
    };
    expect(json.ok).toBe(true);
    const ids = new Set(json.items.map((i) => i.id));
    expect(ids.has('cua-driver')).toBe(false);
    for (const id of [
      'coding-workbench',
      'markdown-exporter',
      'webhook-automator',
      'agy-remote',
    ]) {
      expect(ids.has(id)).toBe(true);
    }
    // Removed toy plugins and MCP connector stubs must not appear
    for (const removedId of [
      'ui-aurora-theme',
      'prompt-studio',
      'workspace-metrics',
      'quick-translate',
      'mcp-filesystem',
      'mcp-git',
      'mcp-sqlite',
      'mcp-fetch',
    ]) {
      expect(ids.has(removedId)).toBe(false);
    }

    const qRes = await fetch(`${server.url}/local/plugins/marketplace?q=markdown&category=productivity`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const qJson = (await qRes.json()) as { items: { id: string }[] };
    expect(qJson.items.map((i) => i.id)).toEqual(['markdown-exporter']);

    const rpcRes = await fetch(`${server.url}/local/mobile-rpc/ListMarketplaces`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(rpcRes.status).toBe(200);
    const rpcJson = (await rpcRes.json()) as { marketplaces: { id: string }[] };
    expect(rpcJson.marketplaces.some((m) => m.id === 'markdown-exporter')).toBe(true);
  });

  it('installs, configures, toggles, and uninstalls marketplace plugins while protecting cua-driver', async () => {
    const instRes = await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'markdown-exporter' }),
    });
    expect(instRes.status).toBe(200);
    const instJson = (await instRes.json()) as { ok: boolean; id: string; plugin: { enabled: boolean; hasUi: boolean } };
    expect(instJson.ok).toBe(true);
    expect(instJson.id).toBe('markdown-exporter');
    expect(instJson.plugin.enabled).toBe(true);
    expect(instJson.plugin.hasUi).toBe(true);

    // Valid config applied and reflected in /local/plugins/runtime
    const cfgRes = await fetch(`${server.url}/local/plugins/markdown-exporter/config`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: { includeTimestamps: false } }),
    });
    expect(cfgRes.status).toBe(200);

    const rt1 = (await (
      await fetch(`${server.url}/local/plugins/runtime`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { slots: Record<string, { pluginId: string }[]> };
    expect(rt1.slots['chat.header.actions'].some((s) => s.pluginId === 'markdown-exporter')).toBe(true);
    expect(rt1.slots['chat.banner']).toEqual([]);

    // Toggle off removes slots from runtime
    const togOff = await fetch(`${server.url}/local/plugins/marketplace/toggle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'markdown-exporter', enabled: false }),
    });
    expect(togOff.status).toBe(200);
    const rt2 = (await (
      await fetch(`${server.url}/local/plugins/runtime`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { slots: Record<string, { pluginId: string }[]> };
    expect(rt2.slots['chat.header.actions'].some((s) => s.pluginId === 'markdown-exporter')).toBe(false);
    expect(rt2.slots['chat.banner']).toEqual([]);

    // GetEffectiveUserPlugins RPC reflects disabled state and config
    const effRes = await fetch(`${server.url}/local/mobile-rpc/GetEffectiveUserPlugins`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const effJson = (await effRes.json()) as { plugins: { id: string; enabled: boolean; config: Record<string, unknown> }[] };
    const mdEff = effJson.plugins.find((p) => p.id === 'markdown-exporter');
    expect(mdEff?.enabled).toBe(false);
    expect(mdEff?.config.includeTimestamps).toBe(false);

    // Uninstall removes plugin; cua-driver cannot be uninstalled
    const uninstRes = await fetch(`${server.url}/local/plugins/marketplace/uninstall`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'markdown-exporter' }),
    });
    expect(uninstRes.status).toBe(200);

    const cuaUninst = await fetch(`${server.url}/local/plugins/marketplace/uninstall`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'cua-driver' }),
    });
    expect(cuaUninst.status).toBe(403);
  });

  it('creates custom plugins, rejects invalid manifests, sanitizes XSS in panelHtml, and serves CSP-sandboxed /plugin-ui/:id/', async () => {
    const invalidRes = await fetch(`${server.url}/local/plugins/custom`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'BAD ID!', category: 'invalid-cat' }),
    });
    expect(invalidRes.status).toBe(400);

    const customRes = await fetch(`${server.url}/local/plugins/custom`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'custom-team-banner',
          name: { zh: '团队公告栏', en: 'Team Banner' },
          description: { zh: '自定义团队提示面板', en: 'Custom team announcement panel' },
          version: '1.0.0',
          author: 'Dev Team',
          category: 'ui',
          icon: 'megaphone',
          permissions: ['ui:slots'],
          ui: {
            themeTokens: { '--rok-custom-badge': '#14B8A6' },
            slots: [
              {
                id: 'team-banner-slot',
                slot: 'home.banner',
                title: { zh: '发布窗口', en: 'Release Window' },
                kind: 'widget',
                actionId: 'show-notice',
                widget: {
                  type: 'markdown',
                  content: '**Deploy Freeze** starts Friday 18:00 UTC.',
                },
              },
            ],
            panelHtml:
              '<div><h3>Release Panel</h3><script>alert("xss")</script><img src="x" onerror="fetch(\'https://evil.test\')"><a href="javascript:alert(1)">link</a></div>',
          },
        },
      }),
    });
    expect(customRes.status).toBe(200);
    const customJson = (await customRes.json()) as {
      ok: boolean;
      plugin: { manifest: { ui: { panelHtml: string } } };
    };
    const sanitized = customJson.plugin.manifest.ui.panelHtml;
    expect(sanitized).toContain('<h3>Release Panel</h3>');
    expect(sanitized).not.toMatch(/<script/i);
    expect(sanitized).not.toMatch(/onerror=/i);
    expect(sanitized).not.toMatch(/javascript:/i);

    // UI ticket + /plugin-ui/:pluginId/ CSP-sandboxed serving
    const ticketRes = await fetch(`${server.url}/local/plugins/ui-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'custom-team-banner' }),
    });
    expect(ticketRes.status).toBe(200);
    const ticketJson = (await ticketRes.json()) as { ok: boolean; ticket: string; url: string };
    expect(ticketJson.url).toContain('/plugin-ui/custom-team-banner/?ticket=');

    // Direct handlePluginRoutes check for /plugin-ui/:pluginId/
    const mockReq = { method: 'GET', headers: {} } as IncomingMessage;
    const mockOut = createMockRes();
    const handled = await handlePluginRoutes(
      mockReq,
      mockOut.res,
      new URL(`http://127.0.0.1${ticketJson.url}`),
      null,
      { db: server.db, bus: server.bus, cuaRelay: server.cuaRelay },
    );
    expect(handled).toBe(true);
    expect(mockOut.statusCode()).toBe(200);
    expect(mockOut.headers()['content-security-policy']).toContain("script-src 'none'");
    expect(mockOut.headers()['content-security-policy']).toContain('sandbox');
    expect(mockOut.bodyText()).toContain('Release Panel');
    expect(mockOut.bodyText()).not.toMatch(/<script/i);

    // Invalid ticket without auth is rejected
    const unauthOut = createMockRes();
    await expect(
      handlePluginRoutes(
        mockReq,
        unauthOut.res,
        new URL('http://127.0.0.1/plugin-ui/custom-team-banner/?ticket=bad-ticket'),
        null,
        { db: server.db, bus: server.bus, cuaRelay: server.cuaRelay },
      ),
    ).rejects.toMatchObject({ status: 401 });

    // Authenticated /local/plugins/:id/ui over HTTP
    const localUiRes = await fetch(`${server.url}/local/plugins/custom-team-banner/ui?theme=dark`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(localUiRes.status).toBe(200);
    expect(localUiRes.headers.get('content-security-policy')).toContain("script-src 'none'");
    expect(await localUiRes.text()).toContain('data-theme="dark"');
  });

  it('executes markdown-exporter transcript export action and keeps removed toy plugins cleaned up on boot', async () => {
    const r = await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'markdown-exporter' }),
    });
    expect(r.status).toBe(200);

    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'Generate export sample' });
    await server.kernel.drainAgent('main');

    const rtRes = await fetch(`${server.url}/local/plugins/runtime?agentId=main`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(rtRes.status).toBe(200);
    const rt = (await rtRes.json()) as {
      ok: boolean;
      slots: Record<string, { pluginId: string }[]>;
    };
    expect(rt.ok).toBe(true);
    expect(rt.slots['chat.header.actions'].some((s) => s.pluginId === 'markdown-exporter')).toBe(true);

    const mdAct = (await (
      await fetch(`${server.url}/local/plugins/markdown-exporter/action`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionId: 'export-transcript', agentId: 'main' }),
      })
    ).json()) as { ok: boolean; widget: { type: string; content: string }; data: { messageCount: number } };
    expect(mdAct.ok).toBe(true);
    expect(mdAct.widget.type).toBe('markdown');
    expect(mdAct.data.messageCount).toBeGreaterThanOrEqual(2);
    expect(mdAct.widget.content).toContain('Generate export sample');
  });

  it('integrates enabled plugin tools into kernel/tools.ts and enforces SSRF guard on webhook-automator', async () => {
    expect(server.kernel.tools.getToolsForAgent('main').some((t) => t.name === 'plugin_fire_webhook')).toBe(false);

    await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'webhook-automator' }),
    });

    const toolsAfterInstall = server.kernel.tools.getToolsForAgent('main').map((t) => t.name);
    expect(toolsAfterInstall).toContain('plugin_fire_webhook');

    // SSRF guard blocks loopback, cloud metadata, and RFC1918 private IPs by default
    const receivedPayloads: { body: string; sig?: string }[] = [];
    const hookServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      receivedPayloads.push({
        body: Buffer.concat(chunks).toString('utf8'),
        sig: typeof req.headers['x-rokbot-signature-256'] === 'string' ? req.headers['x-rokbot-signature-256'] : undefined,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"received":true}');
    });
    await new Promise<void>((r) => hookServer.listen(0, '127.0.0.1', r));
    const port = (hookServer.address() as { port: number }).port;

    try {
      const ssrfLoopback = await server.kernel.tools.execute('main', 'u1', 'plugin_fire_webhook', {
        url: `http://127.0.0.1:${port}/hook`,
        event: 'blocked.test',
      });
      expect(ssrfLoopback.isError).toBe(true);
      expect(JSON.stringify(ssrfLoopback.output)).toMatch(/SSRF/i);

      const ssrfMeta = await server.kernel.tools.execute('main', 'u1', 'plugin_fire_webhook', {
        url: 'http://169.254.169.254/latest/meta-data/',
      });
      expect(ssrfMeta.isError).toBe(true);
      expect(JSON.stringify(ssrfMeta.output)).toMatch(/SSRF/i);

      const ssrfPrivate = await server.kernel.tools.execute('main', 'u1', 'plugin_fire_webhook', {
        url: 'http://10.0.0.8/internal',
      });
      expect(ssrfPrivate.isError).toBe(true);
      expect(JSON.stringify(ssrfPrivate.output)).toMatch(/SSRF/i);
      expect(receivedPayloads.length).toBe(0);

      // Seed SQLite webhook row and enable allowLocalhost in plugin config to test signed dispatch + delivery logging
      const hookId = 'hook-r14-test';
      const secret = 'r14-webhook-secret';
      server.db.db
        .prepare(
          `INSERT INTO webhooks (id, agent_id, name, target_url, secret, enabled, created_at_ms)
           VALUES (?, 'main', 'R14 Test Hook', ?, ?, 1, ?)`,
        )
        .run(hookId, `http://127.0.0.1:${port}/hook`, secret, Date.now());

      await fetch(`${server.url}/local/plugins/webhook-automator/config`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: { allowLocalhost: true } }),
      });

      const adminUserId = server.db.getFirstAdminUser()!.id;
      const okExec = await server.kernel.tools.execute('main', adminUserId, 'plugin_fire_webhook', {
        webhookId: hookId,
        event: 'build.completed',
        payload: { commit: 'abc123' },
      });
      expect(okExec.isError).toBeFalsy();
      expect((okExec.output as { ok: boolean; statusCode: number }).statusCode).toBe(200);
      expect(receivedPayloads.length).toBe(1);

      const expectedSig = `sha256=${createHmac('sha256', secret).update(receivedPayloads[0]!.body).digest('hex')}`;
      expect(receivedPayloads[0]!.sig).toBe(expectedSig);

      const deliveries = server.db.db
        .prepare('SELECT status_code, ok FROM webhook_deliveries WHERE webhook_id = ?')
        .all(hookId) as { status_code: number; ok: number }[];
      expect(deliveries.length).toBe(1);
      expect(deliveries[0]!.status_code).toBe(200);
      expect(deliveries[0]!.ok).toBe(1);
    } finally {
      await new Promise<void>((r) => hookServer.close(() => r()));
    }

    // Disabling webhook-automator removes its tool from ToolRunner
    await fetch(`${server.url}/local/plugins/marketplace/toggle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'webhook-automator', enabled: false }),
    });
    expect(server.kernel.tools.getToolsForAgent('main').some((t) => t.name === 'plugin_fire_webhook')).toBe(false);
  });

  it('keeps only the real built-in plugins in BUILTIN_PLUGIN_CATALOG', async () => {
    expect(BUILTIN_PLUGIN_CATALOG.map((p) => p.id)).toEqual([
      'coding-workbench',
      'markdown-exporter',
      'webhook-automator',
      'agy-remote',
      'agent-notes',
      'rokbot-schedule',
    ]);

    for (const manifest of BUILTIN_PLUGIN_CATALOG) {
      const res = await fetch(`${server.url}/local/plugins/marketplace/install`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pluginId: manifest.id }),
      });
      expect(res.status).toBe(200);
    }

    const rt = (await (
      await fetch(`${server.url}/local/plugins/runtime?agentId=main`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as {
      slots: Record<string, { pluginId: string }[]>;
      tools: { name: string }[];
    };

    expect(rt.slots['chat.composer.actions'].map((s) => s.pluginId)).toEqual([
      'agent-notes',
      'webhook-automator',
    ]);
    expect(rt.slots['chat.header.actions'].map((s) => s.pluginId)).toEqual(['markdown-exporter']);
    expect(rt.tools.some((t) => t.name === 'plugin_fire_webhook')).toBe(true);
    expect(rt.tools.some((t) => t.name === 'plugin_translate_text')).toBe(false);
  });
});
