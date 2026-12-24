import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseNpmPackageSpec } from '../src/kernel/magpie-plugin-host.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { ADMIN_UI_PAGES_CAPABILITIES_JS } from '../src/server/admin-ui-pages-capabilities.js';
import { createHostServer } from '../src/server/app.js';

function createTarGzFromFiles(files: Record<string, string>, opts: { rawNames?: boolean } = {}): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rok-mp-tar-'));
  const outTar = path.join(dir, 'pkg.tgz');
  try {
    const root = opts.rawNames ? dir : path.join(dir, 'package');
    fs.mkdirSync(root, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(root, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    }
    execFileSync('tar', ['-czf', outTar, '-C', dir, ...(opts.rawNames ? Object.keys(files) : ['package'])]);
    return fs.readFileSync(outTar);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function startMockNpmServer(pkgName: string, version: string, tarball: Buffer): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const srv = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    if (reqUrl.endsWith('/plugin.tgz')) {
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      res.end(tarball);
      return;
    }
    if (reqUrl.includes('/latest') || reqUrl.includes(`/${version}`)) {
      const addr = srv.address() as { port: number };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          name: pkgName,
          version,
          dist: { tarball: `http://127.0.0.1:${addr.port}/plugin.tgz` },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

describe('r84: routing UI beautification, formal SVG chevrons & native Magpie plugins', () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop()!;
      await fn();
    }
  });

  it('ships beautified routing UI, formal centered SVG chevrons, and valid inline JS', () => {
    // New CSS & JS markers
    expect(ADMIN_HTML).toContain('resolveProfileBrandKey');
    expect(ADMIN_HTML).toContain('rok-select-compact');
    expect(ADMIN_HTML).toContain('route-chain-card');
    expect(ADMIN_HTML).toContain('route-row-spacer');
    expect(ADMIN_HTML).toContain('scenario-icon-box');
    expect(ADMIN_HTML).toContain('ui-chev-svg');
    expect(ADMIN_HTML).toContain('CHEV_DOWN_SVG');
    expect(ADMIN_HTML).toContain('openMagpiePluginAuthModal');
    expect(ADMIN_HTML).toContain('installMagpiePkgBtn');
    expect(ADMIN_HTML).toContain('opencode');
    expect(ADMIN_HTML).toContain('zcode');
    expect(ADMIN_HTML).toContain('qoder');

    // No raw Unicode expand/collapse/refresh arrow glyphs remain in capabilities UI
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).not.toContain('&#8963;');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).not.toContain('&#8964;');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).not.toContain('&#8635;');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).not.toContain('&#9662;');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).not.toContain('收起策略 ⌃');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).not.toContain('高级 ⌄');

    // Verify all inline scripts parse cleanly
    const scriptMatches = Array.from(ADMIN_HTML.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi));
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const m of scriptMatches) {
      expect(() => new Function(m[1] || '')).not.toThrow();
    }
  });

  it('validates npm package specs and rejects path-traversal tarballs', async () => {
    expect(parseNpmPackageSpec('@magpie-community/opencode-grok-auth')).toEqual({
      pkgName: '@magpie-community/opencode-grok-auth',
      versionTag: 'latest',
    });
    expect(parseNpmPackageSpec('@magpie-community/opencode-kiro-auth@1.2.3')).toEqual({
      pkgName: '@magpie-community/opencode-kiro-auth',
      versionTag: '1.2.3',
    });
    expect(() => parseNpmPackageSpec('../escape')).toThrow();
    expect(() => parseNpmPackageSpec('foo;id')).toThrow();
    expect(() => parseNpmPackageSpec('file:///etc/passwd')).toThrow();

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rok-mp-sec-'));
    const srv = createHostServer({ dataDir, host: '127.0.0.1', port: 0, forceDemoLlm: true });
    cleanupFns.push(async () => {
      await srv.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // Craft tarball containing an unsafe traversal entry via python3 tarfile
    const badTar = execFileSync('python3', [
      '-c',
      `
import io, sys, tarfile
buf = io.BytesIO()
with tarfile.open(fileobj=buf, mode="w:gz") as tf:
    data = b"pwned"
    ti = tarfile.TarInfo("package/../../pwned.txt")
    ti.size = len(data)
    tf.addfile(ti, io.BytesIO(data))
sys.stdout.buffer.write(buf.getvalue())
`,
    ]);
    await expect(
      srv.magpiePlugins.installFromTarballBuffer('@magpie-community/evil-test', '1.0.0', badTar),
    ).rejects.toThrow(/traversal|unsafe/i);
  });

  it('installs, authenticates, syncs models, routes chat, reads usage, toggles, and uninstalls a real OpenCode 1.x / Magpie plugin', async () => {
    const pkgName = '@magpie-community/opencode-fixture-auth';
    const fixturePluginCode = `
export async function FixturePlugin() {
  return {
    async config(cfg) {
      cfg.provider['fixture-ai'] = {
        name: 'Fixture AI',
        npm: '@ai-sdk/openai-compatible',
        api: 'https://fixture.local/v1',
        models: {
          'fixture-static-1': { name: 'Fixture Static 1', limit: { context: 64000, output: 8192 } }
        }
      };
    },
    provider: {
      async models() {
        return {
          'fixture-pro-2': {
            name: 'Fixture Pro 2',
            limit: { context: 200000, output: 16384 },
            variants: { low: {}, high: {} }
          }
        };
      }
    },
    auth: {
      provider: 'fixture-ai',
      icon: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#6366F1"/></svg>',
      methods: [
        {
          type: 'oauth',
          label: 'Fixture OAuth Code',
          async authorize() {
            return {
              url: 'https://auth.fixture.local/login',
              instructions: 'Paste the code from Fixture',
              method: 'code',
              async callback(code) {
                if (code !== 'good-code') return { type: 'failed', error: 'bad code' };
                return {
                  type: 'success',
                  access: 'fx-access-token-123',
                  refresh: 'fx-refresh-token-456',
                  expires: Date.now() + 3600_000,
                  accountId: 'alice@fixture.local',
                  plan: 'Pro'
                };
              }
            };
          }
        },
        {
          type: 'api',
          label: 'API Key'
        }
      ],
      async loader(getAuth) {
        const a = await getAuth();
        return {
          baseURL: 'https://fixture.local/v1',
          apiKey: a?.access || a?.key || 'none',
          headers: { 'x-fixture-plugin': '1' },
          async fetch(url, init) {
            const authHdr = (init?.headers && new Headers(init.headers).get('authorization')) || '';
            const sse =
              'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Hello from Fixture (' + (authHdr ? 'auth' : 'noauth') + ')' } }] }) + '\\n\\n' +
              'data: [DONE]\\n\\n';
            return new Response(sse, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' }
            });
          }
        };
      },
      async usage() {
        return {
          plan: 'Pro Max',
          user: 'alice@fixture.local',
          windows: [
            {
              name: '7 days',
              used: 42,
              span: 7 * 24 * 3600,
              resetsAt: new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString(),
              amount: 42,
              limit: 100,
              unit: 'requests'
            }
          ]
        };
      }
    }
  };
}
`;
    const tarball = createTarGzFromFiles({
      'package.json': JSON.stringify({
        name: pkgName,
        version: '0.1.0',
        main: './opencode.mjs',
        type: 'module',
      }),
      'opencode.mjs': 'export { FixturePlugin } from "./index.mjs";\n',
      'index.mjs': fixturePluginCode,
    });
    const registry = await startMockNpmServer(pkgName, '0.1.0', tarball);
    cleanupFns.push(() => registry.close());

    const prevReg = process.env.ROKBOT_NPM_REGISTRY;
    process.env.ROKBOT_NPM_REGISTRY = registry.url;
    cleanupFns.push(() => {
      if (prevReg === undefined) delete process.env.ROKBOT_NPM_REGISTRY;
      else process.env.ROKBOT_NPM_REGISTRY = prevReg;
    });

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rok-mp-e2e-'));
    const host = createHostServer({ dataDir, host: '127.0.0.1', port: 0, forceDemoLlm: false });
    await host.start(false);
    cleanupFns.push(async () => {
      await host.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const base = host.url;

    // Create admin session cookie
    const adminSess = await fetch(`${base}/admin/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!', displayName: 'Admin' }),
    });
    expect(adminSess.ok).toBe(true);
    const setCookie = adminSess.headers.get('set-cookie') || '';
    const cookieHdr = setCookie.split(';')[0] || '';
    const hdrs = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookieHdr };

    // 1. Install via HTTP API
    const instRes = await fetch(`${base}/admin/api/model/magpie-plugins/install`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ package: pkgName }),
    });
    expect(instRes.status).toBe(200);
    const instJson = (await instRes.json()) as {
      ok: boolean;
      plugin: { packageName: string; providers: Array<{ providerId: string }> };
    };
    expect(instJson.ok).toBe(true);
    expect(instJson.plugin.providers[0]?.providerId).toBe('fixture-ai');

    // 2. Verify exposed in providers/catalog subscriptions[]
    const catRes = await fetch(`${base}/admin/api/model/providers/catalog`, { headers: hdrs });
    const catJson = (await catRes.json()) as {
      subscriptions: Array<{ oauthProviderId: string; isMagpiePlugin?: boolean }>;
      magpieInstalledPlugins: Array<{ packageName: string }>;
      magpieMarketplace: Array<{ package: string }>;
    };
    expect(catJson.subscriptions.some((s) => s.oauthProviderId === 'magpie:fixture-ai' && s.isMagpiePlugin)).toBe(true);
    expect(catJson.magpieInstalledPlugins.length).toBe(1);
    expect(catJson.magpieMarketplace.length).toBeGreaterThanOrEqual(12);

    // 3. Methods + OAuth code start + complete
    const methRes = await fetch(`${base}/admin/api/model/magpie-plugins/providers/fixture-ai/methods`, { headers: hdrs });
    const methJson = (await methRes.json()) as { methods: Array<{ type: string; label: string }> };
    expect(methJson.methods.length).toBe(2);

    const startRes = await fetch(`${base}/admin/api/model/magpie-plugins/providers/fixture-ai/auth/start`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ methodIndex: 0 }),
    });
    const startJson = (await startRes.json()) as { sessionId: string; mode: string; status: string };
    expect(startJson.mode).toBe('code');
    expect(startJson.status).toBe('pending');

    const compRes = await fetch(
      `${base}/admin/api/model/magpie-plugins/auth/sessions/${encodeURIComponent(startJson.sessionId)}/complete`,
      {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ code: 'good-code' }),
      },
    );
    expect(compRes.status).toBe(200);
    const compJson = (await compRes.json()) as {
      ok: boolean;
      status: string;
      providerId: string;
      account: { id: string; oauthProviderId: string };
    };
    expect(compJson.status).toBe('completed');
    expect(compJson.account.oauthProviderId).toBe('magpie:fixture-ai');

    // 4. Sync models via provider.models hook
    const syncOut = await host.router.syncCatalog({
      providerId: compJson.providerId,
      autoImportChatProfiles: true,
    });
    expect(syncOut.ok).toBe(true);
    expect(syncOut.modelIds).toContain('fixture-pro-2');

    // 5. Chat test flows through auth.loader.fetch
    const { config } = host.db.getModelConfigRow();
    const liveProf = config.profiles.find((p) => p.providerId === compJson.providerId && p.model === 'fixture-pro-2');
    expect(liveProf).toBeTruthy();
    const testOut = await host.router.testProfile({ profileId: liveProf!.id });
    expect(testOut.ok).toBe(true);
    expect(testOut.reply).toContain('Hello from Fixture');

    // 6. Usage quota flows through auth.usage hook
    const card = await host.oauthQuota.fetchAndRecordQuota(compJson.account.id, { force: true });
    expect(card.planType).toBe('Pro Max');
    expect(card.providerName).toBe('Fixture AI');
    expect(card.windows[0]?.usedPercent).toBe(42);
    expect(card.windows[0]?.display).toBe('42 / 100 requests');

    // 7. Toggle off & uninstall cleanly
    const togRes = await fetch(`${base}/admin/api/model/magpie-plugins/toggle`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ package: pkgName, enabled: false }),
    });
    expect(togRes.status).toBe(200);
    expect(host.magpiePlugins.listInstalledSubscriptionProviders().length).toBe(0);

    const delRes = await fetch(`${base}/admin/api/model/magpie-plugins/uninstall`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ package: pkgName }),
    });
    expect(delRes.status).toBe(200);
    expect(host.magpiePlugins.listInstalled().length).toBe(0);
  });
});
