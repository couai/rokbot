import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostServer } from '../src/server/app.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { ADMIN_UI_CORE_JS } from '../src/server/admin-ui-core.js';
import { HOST_BOOT_ID, HOST_VERSION } from '../src/server/rpc.js';
import { BoxUpdaterService, fetchUpstreamImageDigest, parseImageRef } from '../src/box/updater.js';
import { HOST_DIST_ACTIVE_DIRNAME, HOST_DIST_META_FILE } from '../src/server/updates.js';

function createTarGz(files: Array<{ name: string; content: string | Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  for (const f of files) {
    const body = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, 'utf8');
    const hdr = Buffer.alloc(512, 0);
    hdr.write(f.name, 0, 'utf8');
    hdr.write('0000644\0', 100, 'ascii');
    hdr.write('0000000\0', 108, 'ascii');
    hdr.write('0000000\0', 116, 'ascii');
    hdr.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    hdr.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
    hdr.fill(0x20, 148, 156);
    hdr.write('0', 156, 'ascii');
    hdr.write('ustar\0', 257, 'ascii');
    hdr.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    chunks.push(hdr, body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

const cleanupDirs: string[] = [];
const cleanupServers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupServers.length > 0) {
    await cleanupServers.pop()?.().catch(() => {});
  }
  while (cleanupDirs.length > 0) {
    const d = cleanupDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

async function startTempHost(opts: ConstructorParameters<typeof HostServer>[0] extends infer O ? Partial<O> : never = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r93-'));
  cleanupDirs.push(dir);
  const server = new HostServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: true,
    allowPrivateUpdateUpstream: true,
    ...opts,
  });
  await server.start();
  cleanupServers.push(() => server.stop());
  server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'test-password-123!' });
  const loginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'test-password-123!' }),
  });
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0]!;
  return { server, dir, cookie };
}

describe('r93: per-bot multi-fallbacks, host self-update, and box image updater', () => {
  it('resolves real HOST_VERSION from package.json and exposes HOST_BOOT_ID', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8'),
    ) as { version: string };
    expect(HOST_VERSION.replace(/-native$/i, '')).toBe(pkg.version);
    expect(HOST_BOOT_ID.length).toBeGreaterThan(8);
  });

  it('validates ADMIN_HTML scripts have zero syntax errors and include update/fallback UI hooks', () => {
    const scripts = Array.from(ADMIN_HTML.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)).map((m) => m[1] || '');
    expect(scripts.length).toBeGreaterThan(0);
    for (const src of scripts) {
      expect(() => new Function(src)).not.toThrow();
    }
    expect(ADMIN_HTML).toContain('topLeftUpdateWrap');
    expect(ADMIN_HTML).toContain('openSystemUpdateModal');
    expect(ADMIN_HTML).toContain('runHostSeamlessUpdate');
    expect(ADMIN_HTML).toContain('data-add-bot-fb');
    expect(ADMIN_HTML).toContain('data-bot-fb-picker');
    expect(ADMIN_HTML).toContain('execOpenBoxUpdateBtn');
  });

  it('wires the system update modal actions when the dialog mounts', async () => {
    const buttons = new Map<string, { onclick?: () => void | Promise<void> }>();
    const close = vi.fn();
    const update = vi.fn();
    const refresh = vi.fn();
    const context = vm.createContext({
      window: {},
      document: { getElementById: (id: string) => buttons.get(id) },
    });
    vm.runInContext(ADMIN_UI_CORE_JS, context);
    context.state.updatesOverview = { host: { updateAvailable: true, latestVersion: '0.1.16' } };
    context.openModal = (_title: string, html: string, onMount: (close: () => void) => void) => {
      buttons.clear();
      for (const [, id] of html.matchAll(/<button [^>]*id="([^"]+)"/g)) buttons.set(id!, {});
      onMount(close);
    };
    context.runHostSeamlessUpdate = update;
    context.loadSystemUpdatesOverview = refresh;

    await context.openSystemUpdateModal(false);
    buttons.get('updModalApplyHostBtn')?.onclick?.();
    expect(update).toHaveBeenCalledWith('0.1.16');
    await buttons.get('updModalRefreshAllBtn')?.onclick?.();
    expect(refresh).toHaveBeenCalledWith(true);
    buttons.get('updModalCloseBtn')?.onclick?.();
    expect(close).toHaveBeenCalledOnce();
  });

  it('supports up to 12 ordered fallbacks per Bot and rejects 13', async () => {
    const { server, cookie } = await startTempHost();
    const { config } = server.db.getModelConfigRow();
    const provId = config.providers[0]!.id;
    const profiles = Array.from({ length: 14 }, (_, i) => ({
      id: `prof-fb-${i}`,
      name: `Model ${i}`,
      providerId: provId,
      model: `demo-model-${i}`,
    }));
    const putCfg = {
      ...config,
      profiles: [...config.profiles, ...profiles],
      defaultRoute: { profileId: profiles[0]!.id, effort: 'default', fallbacks: [] },
    };
    const saveRes = await fetch(`${server.url}/admin/api/model`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify(putCfg),
    });
    expect(saveRes.status).toBe(200);

    const devLoginRes = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'test-password-123!',
        deviceName: 'r93-cli',
        platform: 'mac',
        clientKind: 'cli',
      }),
    });
    expect(devLoginRes.ok).toBe(true);
    const devLoginJson = (await devLoginRes.json()) as { token?: string; accessToken?: string };
    const userSess = { token: devLoginJson.token || devLoginJson.accessToken || '' };
    expect(userSess.token.length).toBeGreaterThan(5);
    const listRes = await fetch(`${server.url}/admin/api/agents`, {
      headers: { Cookie: cookie },
    });
    expect(listRes.ok).toBe(true);
    const listJson = (await listRes.json()) as { agents?: Array<{ id: string; isGroup?: boolean }> };
    const agentId = listJson.agents?.find((a) => !a.isGroup)?.id || '';
    expect(agentId.length).toBeGreaterThan(0);
    const tenFallbacks = profiles.slice(1, 11).map((p, idx) => ({
      profileId: p.id,
      effort: idx % 2 === 0 ? 'low' : 'high',
      order: idx,
    }));
    const okRes = await fetch(`${server.url}/local/agents/${agentId}/model`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userSess.token}`,
      },
      body: JSON.stringify({ profileId: profiles[0]!.id, effort: 'medium', fallbacks: tenFallbacks }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { route: { fallbacks: unknown[] } };
    expect(okBody.route.fallbacks).toHaveLength(10);

    const cands = server.router.resolveCandidates(agentId);
    expect(cands.map((c) => c.profileId).slice(0, 11)).toEqual(profiles.slice(0, 11).map((p) => p.id));

    const tooMany = profiles.slice(1, 14).map((p, idx) => ({
      profileId: p.id,
      effort: 'default',
      order: idx,
    }));
    const badRes = await fetch(`${server.url}/local/agents/${agentId}/model`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userSess.token}`,
      },
      body: JSON.stringify({ profileId: profiles[0]!.id, fallbacks: tooMany }),
    });
    expect(badRes.status).toBe(400);
  });

  it('serves /admin/api/updates/overview and applies Host self-update to persistent host-dist-active with restart hook', async () => {
    const tarBuf = createTarGz([
      { name: 'package.json', content: JSON.stringify({ name: '@rokbot/host', version: '9.9.9' }) },
      { name: 'dist/cli.standalone.mjs', content: 'console.log("updated-v9.9.9");\n' },
      { name: 'dist/doc-extract-worker.mjs', content: '// worker\n' },
      { name: 'web-dist/index.html', content: '<html><body>web-v9.9.9</body></html>' },
    ]);
    const sha256 = createHash('sha256').update(tarBuf).digest('hex');

    const bundleSrv = http.createServer((req, res) => {
      if (req.url === '/rokbot-host-v9.9.9.tar.gz') {
        res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': tarBuf.length });
        res.end(tarBuf);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => bundleSrv.listen(0, '127.0.0.1', resolve));
    cleanupServers.push(() => new Promise<void>((resolve) => bundleSrv.close(() => resolve())));
    const bundleAddr = bundleSrv.address() as { port: number };
    const downloadUrl = `http://127.0.0.1:${bundleAddr.port}/rokbot-host-v9.9.9.tar.gz`;

    let restartInfo: { version: string; activeScriptPath?: string } | null = null;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/host.json')) {
        return new Response(
          JSON.stringify({
            platform: 'host',
            version: '9.9.9',
            downloadUrl,
            sha256,
            size: tarBuf.length,
            releaseNotes: '### 新特性\n- 支持多备用模型\n- 支持无感自动重启',
            publishedAt: '2026-12-25T00:00:00Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const { server, dir, cookie } = await startTempHost({
      fetchImpl: mockFetch,
      onHostUpdatedRestart: (info) => {
        restartInfo = info;
      },
    });

    const healthRes = await fetch(`${server.url}/health`);
    const health = (await healthRes.json()) as { bootId: string; version: string };
    expect(health.bootId).toBe(HOST_BOOT_ID);

    const ovRes = await fetch(`${server.url}/admin/api/updates/overview?refresh=1`, {
      headers: { Cookie: cookie },
    });
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as {
      ok: boolean;
      bootId: string;
      host: { updateAvailable: boolean; latestVersion: string; releaseNotes: string };
    };
    expect(ov.ok).toBe(true);
    expect(ov.bootId).toBe(HOST_BOOT_ID);
    expect(ov.host.updateAvailable).toBe(true);
    expect(ov.host.latestVersion).toBe('9.9.9');
    expect(ov.host.releaseNotes).toContain('支持无感自动重启');

    const applyRes = await fetch(`${server.url}/admin/api/updates/apply-host`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ refresh: true, skipNpmInstall: true }),
    });
    expect(applyRes.status).toBe(200);
    const applyJson = (await applyRes.json()) as {
      ok: boolean;
      version: string;
      webUpdated: boolean;
      restarting: boolean;
      activeScriptPath: string;
    };
    expect(applyJson.ok).toBe(true);
    expect(applyJson.version).toBe('9.9.9');
    expect(applyJson.webUpdated).toBe(true);
    expect(applyJson.restarting).toBe(true);

    const activeDir = path.join(dir, HOST_DIST_ACTIVE_DIRNAME);
    expect(fs.existsSync(path.join(activeDir, 'dist', 'cli.standalone.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(activeDir, HOST_DIST_META_FILE))).toBe(true);
    const meta = JSON.parse(fs.readFileSync(path.join(activeDir, HOST_DIST_META_FILE), 'utf8')) as {
      version: string;
      sha256: string;
    };
    expect(meta.version).toBe('9.9.9');
    expect(meta.sha256).toBe(sha256);

    await new Promise((r) => setTimeout(r, 450));
    expect(restartInfo?.version).toBe('9.9.9');
    expect(restartInfo?.activeScriptPath).toBe(applyJson.activeScriptPath);
  });

  it('detects upstream OCI image digest changes via Registry v2 Bearer auth', async () => {
    expect(parseImageRef('ghcr.io/rokbot/rokbot-box:latest')).toMatchObject({
      registryHost: 'ghcr.io',
      repository: 'rokbot/rokbot-box',
      tag: 'latest',
      isLocalOnly: false,
    });
    expect(parseImageRef('rokbot/box:local').isLocalOnly).toBe(true);

    const newDigest = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    let tokenRequested = false;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/v2/rokbot/rokbot-box/manifests/latest')) {
        const auth = new Headers(init?.headers).get('authorization');
        if (!auth) {
          return new Response('', {
            status: 401,
            headers: {
              'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:rokbot/rokbot-box:pull"',
            },
          });
        }
        return new Response('', {
          status: 200,
          headers: {
            'docker-content-digest': newDigest,
            'content-type': 'application/vnd.oci.image.index.v1+json',
          },
        });
      }
      if (url.startsWith('https://ghcr.io/token')) {
        tokenRequested = true;
        return new Response(JSON.stringify({ token: 'anon-tok-123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const res = await fetchUpstreamImageDigest('ghcr.io/rokbot/rokbot-box:latest', mockFetch);
    expect(tokenRequested).toBe(true);
    expect(res.digest).toBe(newDigest);
  });

  it('updates Box container via Docker Engine Unix socket and rolls back on health failure', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-box-sock-'));
    cleanupDirs.push(tmpDir);
    const sockPath = path.join(tmpDir, 'docker.sock');

    const oldDigest = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
    const newDigest = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
    let containerName = 'rokbot-box-native';
    let containerImage = 'ghcr.io/rokbot/rokbot-box:latest';
    let containerImageId = 'sha256:oldimg';
    let backupDeleted = false;
    let rolledBackStart = false;
    let createdBody: Record<string, unknown> | null = null;
    const ops: string[] = [];

    const dockerSrv = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://localhost');
      const m = req.method || 'GET';
      ops.push(`${m} ${u.pathname}`);
      let body = '';
      req.on('data', (c) => { body += c.toString('utf8'); });
      req.on('end', () => {
        if (u.pathname === '/_ping') {
          res.writeHead(200);
          res.end('OK');
          return;
        }
        if (u.pathname === '/containers/json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([{ Id: 'ctr-old', Names: [`/${containerName}`], Image: containerImage, ImageID: containerImageId }]));
          return;
        }
        if (u.pathname === '/containers/ctr-old/json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            Id: 'ctr-old',
            Name: `/${containerName}`,
            Image: containerImageId,
            Config: { Image: containerImage, Env: ['BOXD_TOKEN=secret-abc'] },
            HostConfig: { Binds: ['rokbot_workspace:/workspace'], ShmSize: 1073741824 },
            NetworkSettings: { Networks: { rokbot_net: { Aliases: ['box'] } } },
          }));
          return;
        }
        if (u.pathname === '/containers/ctr-new/json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Id: 'ctr-new', Name: `/${containerName}`, Image: 'sha256:newimg' }));
          return;
        }
        if (u.pathname.startsWith('/images/')) {
          if (m === 'POST' && u.pathname === '/images/create') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'Downloaded newer image' }) + '\n');
            return;
          }
          const isNew = u.pathname.includes('newimg');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            Id: isNew ? 'sha256:newimg' : containerImageId,
            RepoDigests: [`ghcr.io/rokbot/rokbot-box@${isNew ? newDigest : oldDigest}`],
          }));
          return;
        }
        if (u.pathname === '/containers/ctr-old/stop') {
          res.writeHead(204); res.end(); return;
        }
        if (u.pathname === '/containers/ctr-old/rename') {
          containerName = u.searchParams.get('name') || containerName;
          res.writeHead(204); res.end(); return;
        }
        if (u.pathname === '/containers/create') {
          createdBody = JSON.parse(body);
          containerName = u.searchParams.get('name') || containerName;
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Id: 'ctr-new' }));
          return;
        }
        if (u.pathname === '/containers/ctr-new/start') {
          res.writeHead(204); res.end(); return;
        }
        if (u.pathname === '/containers/ctr-old/start') {
          rolledBackStart = true;
          res.writeHead(204); res.end(); return;
        }
        if (u.pathname === '/containers/ctr-old' && m === 'DELETE') {
          backupDeleted = true;
          res.writeHead(204); res.end(); return;
        }
        if (u.pathname === '/containers/ctr-new' && m === 'DELETE') {
          res.writeHead(204); res.end(); return;
        }
        res.writeHead(404); res.end();
      });
    });
    await new Promise<void>((resolve) => dockerSrv.listen(sockPath, resolve));
    cleanupServers.push(() => new Promise<void>((resolve) => dockerSrv.close(() => resolve())));

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/v2/rokbot/rokbot-box/manifests/latest')) {
        return new Response('', { status: 200, headers: { 'docker-content-digest': newDigest } });
      }
      return new Response('not found', { status: 404 });
    };

    const { server } = await startTempHost({ fetchImpl: mockFetch, dockerSocketPath: sockPath });

    // 1. Success path
    const updaterOk = new BoxUpdaterService(server.db, server.bus, server.boxManager, server.updates, {
      fetchImpl: mockFetch,
      dockerSocketPath: sockPath,
      healthTimeoutMs: 2_000,
      healthCheckFn: async () => ({ ok: true, version: '0.1.0' }),
    });
    const st = await updaterOk.checkForUpdates({ refresh: true });
    expect(st.updateAvailable).toBe(true);
    expect(st.updateReason).toBe('upstream_image_digest_changed');
    expect(st.canAutoApply).toBe(true);

    const updRes = await updaterOk.applyBoxUpdate();
    expect(updRes.ok).toBe(true);
    expect(updRes.pulled).toBe(true);
    expect(updRes.newDigest).toBe(newDigest);
    expect(backupDeleted).toBe(true);
    expect((createdBody as { HostConfig?: { Binds?: string[] } } | null)?.HostConfig?.Binds).toEqual(['rokbot_workspace:/workspace']);
    expect((createdBody as { NetworkingConfig?: { EndpointsConfig?: Record<string, unknown> } } | null)?.NetworkingConfig?.EndpointsConfig?.rokbot_net).toBeTruthy();

    // 2. Rollback path when new container fails health check
    containerName = 'rokbot-box-native';
    rolledBackStart = false;
    const updaterFail = new BoxUpdaterService(server.db, server.bus, server.boxManager, server.updates, {
      fetchImpl: mockFetch,
      dockerSocketPath: sockPath,
      healthTimeoutMs: 600,
      healthCheckFn: async () => ({ ok: false }),
    });
    await expect(updaterFail.applyBoxUpdate()).rejects.toThrow(/自动回滚/);
    expect(rolledBackStart).toBe(true);
    expect(containerName).toBe('rokbot-box-native');
    expect(ops.some((o) => o === 'DELETE /containers/ctr-new')).toBe(true);
  });

  it('avoids false-positive Box digest update when Docker socket is unavailable and local digest is unknown', async () => {
    const remoteDigest = 'sha256:b3add2502466ed688795bfcb0b5309d4e1038c501f5b133f73c236a318f6ccdb';
    const otherDigest = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const missingSocket = path.join(os.tmpdir(), `rokbot-missing-sock-${Date.now()}`);

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/box.json')) {
        return new Response(
          JSON.stringify({
            platform: 'box',
            version: '0.1.15',
            image: 'ghcr.io/hongfaqiu/rokbot-box:latest',
            imageDigest: 'sha256:db7e8361fe4014fff6acef979eb6a8177f57bb429af3306dada494277c1f8dfd',
            releaseNotes: 'v0.1.15 notes',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v2/hongfaqiu/rokbot-box/manifests/latest')) {
        return new Response('', {
          status: 200,
          headers: { 'docker-content-digest': remoteDigest },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const { server } = await startTempHost({ fetchImpl: mockFetch, dockerSocketPath: missingSocket });
    await server.updates.syncNow({ platforms: ['box'] });

    // 1. No Docker socket, running Box 0.1.18 without imageDigest, cloud manifest at 0.1.15 -> NOT updateAvailable
    const updater = new BoxUpdaterService(server.db, server.bus, server.boxManager, server.updates, {
      fetchImpl: mockFetch,
      dockerSocketPath: missingSocket,
      healthCheckFn: async () => ({ ok: true, version: '0.1.0', imageVersion: '0.1.18' }),
    });
    updater.updateConfig({
      upstreamImage: 'ghcr.io/hongfaqiu/rokbot-box:latest',
      containerName: 'rokbot-v01-box',
    });

    const st = await updater.checkForUpdates({ refresh: true });
    expect(st.dockerSocketAvailable).toBe(false);
    expect(st.containerFound).toBe(false);
    expect(st.canAutoApply).toBe(false);
    expect(st.boxReachable).toBe(true);
    expect(st.containerName).toBe('rokbot-v01-box');
    expect(st.currentImageVersion).toBe('0.1.18');
    expect(st.currentDigest).toBeNull();
    expect(st.remoteDigest).toBe(remoteDigest);
    expect(st.digestCheckUnavailable).toBe(true);
    expect(st.updateAvailable).toBe(false);
    expect(st.updateReason).toBeNull();
    expect(st.manualCommand).toContain('rokbot-v01-box');

    // 2. Older Box version (0.1.14 < 0.1.15 manifest) still surfaces cloud_manifest_update
    const updaterOlder = new BoxUpdaterService(server.db, server.bus, server.boxManager, server.updates, {
      fetchImpl: mockFetch,
      dockerSocketPath: missingSocket,
      healthCheckFn: async () => ({ ok: true, version: '0.1.0', imageVersion: '0.1.14' }),
    });
    const stOlder = await updaterOlder.checkForUpdates({ refresh: true });
    expect(stOlder.updateAvailable).toBe(true);
    expect(stOlder.updateReason).toBe('cloud_manifest_update');

    // 3. When boxd /health reports imageDigest, exact digest comparison works without Docker socket
    const updaterSameDigest = new BoxUpdaterService(server.db, server.bus, server.boxManager, server.updates, {
      fetchImpl: mockFetch,
      dockerSocketPath: missingSocket,
      healthCheckFn: async () => ({ ok: true, version: '0.1.0', imageVersion: '0.1.18', imageDigest: remoteDigest }),
    });
    const stSame = await updaterSameDigest.checkForUpdates({ refresh: true });
    expect(stSame.digestCheckUnavailable).toBe(false);
    expect(stSame.updateAvailable).toBe(false);

    const updaterDiffDigest = new BoxUpdaterService(server.db, server.bus, server.boxManager, server.updates, {
      fetchImpl: mockFetch,
      dockerSocketPath: missingSocket,
      healthCheckFn: async () => ({ ok: true, version: '0.1.0', imageVersion: '0.1.18', imageDigest: otherDigest }),
    });
    const stDiff = await updaterDiffDigest.checkForUpdates({ refresh: true });
    expect(stDiff.digestCheckUnavailable).toBe(false);
    expect(stDiff.updateAvailable).toBe(true);
    expect(stDiff.updateReason).toBe('upstream_image_digest_changed');

    // 4. Unreachable Box with no known version/digest does not falsely trigger cloud_manifest_update
    const updaterOffline = new BoxUpdaterService(server.db, server.bus, server.boxManager, server.updates, {
      fetchImpl: mockFetch,
      dockerSocketPath: missingSocket,
      healthCheckFn: async () => ({ ok: false }),
    });
    const stOffline = await updaterOffline.checkForUpdates({ refresh: true });
    expect(stOffline.boxReachable).toBe(false);
    expect(stOffline.updateAvailable).toBe(false);
    expect(stOffline.updateReason).toBeNull();
  });

  it('renders unverified local digest and configured container info cleanly in the update modal', async () => {
    let renderedHtml = '';
    const context = vm.createContext({
      window: {},
      document: { getElementById: () => null },
    });
    vm.runInContext(ADMIN_UI_CORE_JS, context);
    context.openModal = (_title: string, html: string) => {
      renderedHtml = html;
    };

    context.state.updatesOverview = {
      host: { updateAvailable: false, currentVersion: '0.1.24', latestVersion: '0.1.24' },
      box: {
        configuredImage: 'ghcr.io/hongfaqiu/rokbot-box:latest',
        containerName: 'rokbot-v01-box',
        containerFound: false,
        boxReachable: true,
        dockerSocketAvailable: false,
        currentDigest: null,
        digestCheckUnavailable: true,
        currentImageVersion: '0.1.18',
        remoteDigest: 'sha256:b3add2502466ed688795bfcb0b5309d4e1038c501f5b133f73c236a318f6ccdb',
        updateAvailable: false,
        updateReason: null,
        canAutoApply: false,
        unavailableReason: '未检测到 Docker Socket',
        manualCommand: 'docker pull ghcr.io/hongfaqiu/rokbot-box:latest # rokbot-v01-box',
      },
    };

    expect(context.getUpdateBadgeInfo()).toBeNull();
    await context.openSystemUpdateModal(false);
    expect(renderedHtml).toContain('本地 Digest 未校验');
    expect(renderedHtml).toContain('rokbot-v01-box');
    expect(renderedHtml).toContain('v0.1.18');
    expect(renderedHtml).toContain('上游 sha256:b3add2502466');
    expect(renderedHtml).not.toContain('未找到容器');
    expect(renderedHtml).not.toContain('上游镜像 Digest 已变更');

    // When containerName is unset and no Docker socket, online Box shows "Box 在线" instead of "未找到容器"
    context.state.updatesOverview.box.containerName = null;
    await context.openSystemUpdateModal(false);
    expect(renderedHtml).toContain('Box 在线');
    expect(renderedHtml).not.toContain('未找到容器');

    // When Docker socket IS available and containerName is null, shows "未找到容器"
    context.state.updatesOverview.box.dockerSocketAvailable = true;
    await context.openSystemUpdateModal(false);
    expect(renderedHtml).toContain('未找到容器');
  });

  it('does not loop cloud_manifest_update when running Box digest already matches upstream GHCR digest', async () => {
    const sharedDigest = 'sha256:daf2a7ffb3011111111111111111111111111111111111111111111111111111';
    const missingSocket = path.join(os.tmpdir(), `rokbot-missing-sock-match-${Date.now()}`);

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/box.json')) {
        return new Response(
          JSON.stringify({
            platform: 'box',
            version: '0.2.0',
            image: 'ghcr.io/hongfaqiu/rokbot-box:latest',
            releaseNotes: 'v0.2.0 notes',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v2/hongfaqiu/rokbot-box/manifests/latest')) {
        return new Response('', {
          status: 200,
          headers: { 'docker-content-digest': sharedDigest },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const { server } = await startTempHost({ fetchImpl: mockFetch, dockerSocketPath: missingSocket });
    await server.updates.syncNow({ platforms: ['box'] });

    // Running image already matches upstream digest, even though baked imageVersion (0.1.18) lags box.json (0.2.0).
    const updater = new BoxUpdaterService(server.db, server.bus, server.boxManager, server.updates, {
      fetchImpl: mockFetch,
      dockerSocketPath: missingSocket,
      healthCheckFn: async () => ({
        ok: true,
        version: '0.1.0',
        imageVersion: '0.1.18',
        imageDigest: sharedDigest,
      }),
    });
    updater.updateConfig({
      upstreamImage: 'ghcr.io/hongfaqiu/rokbot-box:latest',
      containerName: 'rokbot-v01-box',
    });

    const st = await updater.checkForUpdates({ refresh: true });
    expect(st.currentDigest).toBe(sharedDigest);
    expect(st.remoteDigest).toBe(sharedDigest);
    expect(st.updateAvailable).toBe(false);
    expect(st.updateReason).toBeNull();
  });

  it('shows clear Box digest status and keeps an explicit result modal after Box update succeeds or fails', async () => {
    const modals: Array<{ title: string; html: string }> = [];
    const toasts: Array<{ msg: string; kind: string }> = [];
    const context = vm.createContext({
      window: {},
      document: { getElementById: () => null },
    });
    vm.runInContext(ADMIN_UI_CORE_JS, context);
    context.openModal = (title: string, html: string) => {
      modals.push({ title, html });
    };
    context.toast = (msg: string, kind: string) => {
      toasts.push({ msg, kind });
    };
    context.loadSystemUpdatesOverview = async () => context.state.updatesOverview;

    // 1. Matching digests show "镜像 Digest 一致" instead of "A -> A", and differing digests show target version + Local -> Upstream.
    context.state.updatesOverview = {
      host: { updateAvailable: false, currentVersion: '0.2.0', latestVersion: '0.2.0' },
      box: {
        configuredImage: 'ghcr.io/hongfaqiu/rokbot-box:latest',
        containerName: 'rokbot-v01-box',
        containerFound: true,
        boxReachable: true,
        dockerSocketAvailable: true,
        currentDigest: 'sha256:daf2a7ffb3011111111111111111111111111111111111111111111111111111',
        remoteDigest: 'sha256:daf2a7ffb3011111111111111111111111111111111111111111111111111111',
        digestCheckUnavailable: false,
        currentImageVersion: '0.1.18',
        latestVersion: '0.2.0',
        updateAvailable: false,
        updateReason: null,
        canAutoApply: true,
      },
    };
    await context.openSystemUpdateModal(false);
    const matchedHtml = modals.at(-1)!.html;
    expect(matchedHtml).toContain('镜像 Digest 一致：sha256:daf2a7ffb301');
    expect(matchedHtml).not.toContain('sha256:daf2a7ffb301… → sha256:daf2a7ffb301…');

    context.state.updatesOverview.box.remoteDigest = 'sha256:9999999999991111111111111111111111111111111111111111111111111111';
    context.state.updatesOverview.box.updateAvailable = true;
    context.state.updatesOverview.box.updateReason = 'upstream_image_digest_changed';
    await context.openSystemUpdateModal(false);
    const diffHtml = modals.at(-1)!.html;
    expect(diffHtml).toContain('v0.1.18 → v0.2.0');
    expect(diffHtml).toContain('本地 sha256:daf2a7ffb301… → 上游 sha256:999999999999…');

    // 2. Success keeps an explicit result modal with Done / Back buttons instead of silently dismissing.
    context.api = async () => ({
      ok: true,
      containerName: 'rokbot-v01-box',
      targetImage: 'ghcr.io/hongfaqiu/rokbot-box:latest',
      previousImageId: 'sha256:old',
      newImageId: 'sha256:new',
      newDigest: 'sha256:9999999999991111111111111111111111111111111111111111111111111111',
      pulled: true,
      rolledBack: false,
    });
    await context.runBoxImageUpdate('ghcr.io/hongfaqiu/rokbot-box:latest');
    const okModal = modals.at(-1)!;
    expect(okModal.title).toBe('Box 更新完成');
    expect(okModal.html).toContain('Box 云电脑镜像更新成功');
    expect(okModal.html).toContain('boxUpdResultDoneBtn');
    expect(toasts.at(-1)?.kind).toBe('success');

    // 3. Failure keeps an explicit error modal with the rollback/failure message.
    context.api = async () => {
      throw new Error('Box 镜像更新失败（已自动回滚至旧版 Box 容器）: health timeout');
    };
    await context.runBoxImageUpdate('ghcr.io/hongfaqiu/rokbot-box:latest');
    const errModal = modals.at(-1)!;
    expect(errModal.title).toBe('Box 更新失败');
    expect(errModal.html).toContain('已自动回滚至旧版 Box 容器');
    expect(errModal.html).toContain('boxUpdResultDoneBtn');
    expect(toasts.at(-1)?.kind).toBe('danger');
  });
});
