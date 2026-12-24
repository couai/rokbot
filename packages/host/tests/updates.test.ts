import http from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { HostServer } from '../src/server/app.js';
import { DEFAULT_UPDATES_UPSTREAM_URL } from '../src/server/updates.js';

interface TestEnv {
  dir: string;
  server: HostServer;
  upstream: http.Server;
  upstreamUrl: string;
  adminToken: string;
  memberToken: string;
  androidVersion: { name: string; code: number };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function setupEnv(allowPrivate = true): Promise<TestEnv> {
  const androidVersion = { name: '0.1.34', code: 34 };
  const binaryPayload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-ROKBOT-APK-BYTES');

  const upstream = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/android.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          schema: 'rokbot-android-native-update/v1',
          packageName: 'dev.rokbot.app',
          versionName: androidVersion.name,
          versionCode: androidVersion.code,
          sha256: 'a'.repeat(64),
          apkSha256: 'a'.repeat(64),
          size: binaryPayload.length,
          apkSize: binaryPayload.length,
          url: `${upstreamBase}/app.apk`,
          apkUrl: `${upstreamBase}/app.apk`,
          releaseNotes: `Release ${androidVersion.name}`,
          publishedAt: new Date().toISOString(),
          deltas: [
            {
              format: 'RBDELTA1',
              fromVersionName: '0.1.33',
              fromVersionCode: 33,
              fromApkSha256: 'b'.repeat(64),
              sha256: 'c'.repeat(64),
              size: 16,
              url: `${upstreamBase}/delta.rbdelta`,
            },
          ],
        }),
      );
      return;
    }
    if (url.pathname === '/ios.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          schema: 'rokbot-ios-native-update/v1',
          bundleId: 'dev.rokbot.app',
          versionName: '0.1.34',
          version: '0.1.34',
          versionCode: 34,
          teamId: '33R6USA42W',
          sha256: 'd'.repeat(64),
          size: 8000000,
          url: `${upstreamBase}/app.ipa`,
          downloadUrl: `${upstreamBase}/app.ipa`,
          releaseNotes: 'iOS 0.1.34',
          publishedAt: new Date().toISOString(),
          deltas: [],
        }),
      );
      return;
    }
    if (url.pathname === '/mac.json' || url.pathname === '/web.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          version: '0.2.0',
          notes: 'Desktop/Web update',
          url: `${upstreamBase}/`,
          downloadUrl: `${upstreamBase}/`,
          pubDate: new Date().toISOString(),
        }),
      );
      return;
    }
    if (url.pathname === '/app.apk') {
      const range = req.headers.range;
      if (range && /^bytes=(\d+)-(\d+)$/.test(range)) {
        const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
        const start = Number(s);
        const end = Math.min(binaryPayload.length - 1, Number(e));
        const slice = binaryPayload.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${end}/${binaryPayload.length}`,
          'Accept-Ranges': 'bytes',
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Length': String(binaryPayload.length),
        'Accept-Ranges': 'bytes',
      });
      res.end(binaryPayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const addr = upstream.address() as { port: number };
  const upstreamBase = `http://127.0.0.1:${addr.port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-updates-test-'));
  const server = new HostServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: true,
    allowPrivateUpdateUpstream: allowPrivate,
  });
  await server.start(false);

  cleanups.push(async () => {
    await server.stop();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const admin = server.auth.createUser({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
    role: 'admin',
  });
  const member = server.auth.createUser({
    username: 'member',
    displayName: 'Member',
    password: 'password123',
    role: 'member',
  });

  const adminLogin = server.auth.login(
    { deviceName: 'AdminDev', platform: 'desktop', username: admin.username, password: 'password123' },
    server.url,
    '127.0.0.1',
  );
  const memberLogin = server.auth.login(
    { deviceName: 'MemberDev', platform: 'desktop', username: member.username, password: 'password123' },
    server.url,
    '127.0.0.1',
  );

  return {
    dir,
    server,
    upstream,
    upstreamUrl: upstreamBase,
    adminToken: adminLogin.token,
    memberToken: memberLogin.token,
    androidVersion,
  };
}

function buildTarGz(entries: Array<{ name: string; content: Buffer | string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content;
    const hdr = Buffer.alloc(512, 0);
    Buffer.from(entry.name, 'utf8').copy(hdr, 0, 0, 100);
    Buffer.from('0000644\0', 'ascii').copy(hdr, 100);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 108);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 116);
    Buffer.from(data.length.toString(8).padStart(11, '0') + '\0', 'ascii').copy(hdr, 124);
    Buffer.from('00000000000\0', 'ascii').copy(hdr, 136);
    hdr.fill(0x20, 148, 156);
    hdr[156] = '0'.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(hdr, 257);
    Buffer.from('00', 'ascii').copy(hdr, 263);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(hdr, 148);
    blocks.push(hdr);
    if (data.length > 0) {
      const padLen = (512 - (data.length % 512)) % 512;
      blocks.push(data, Buffer.alloc(padLen, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

describe('HostUpdatesService', () => {
  it('defaults to CF domain, hot-reconfigures without restart, enforces admin role, and persists across restart', async () => {
    const env = await setupEnv(true);

    const cfgRes = await fetch(`${env.server.url}/local/updates/config`, {
      headers: { Authorization: `Bearer ${env.adminToken}` },
    });
    expect(cfgRes.status).toBe(200);
    const cfgJson = (await cfgRes.json()) as {
      ok: boolean;
      canEdit: boolean;
      config: { upstreamBaseUrl: string; enabled: boolean; track: string };
    };
    expect(cfgJson.ok).toBe(true);
    expect(cfgJson.canEdit).toBe(true);
    expect(cfgJson.config.upstreamBaseUrl).toBe(DEFAULT_UPDATES_UPSTREAM_URL);

    // Non-admin member cannot mutate config, sync, or notify
    const deniedCfg = await fetch(`${env.server.url}/local/updates/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${env.memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamBaseUrl: env.upstreamUrl }),
    });
    expect(deniedCfg.status).toBe(403);

    const deniedSync = await fetch(`${env.server.url}/local/updates/sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.memberToken}` },
    });
    expect(deniedSync.status).toBe(403);

    const deniedNotify = await fetch(`${env.server.url}/local/updates/notify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.memberToken}` },
    });
    expect(deniedNotify.status).toBe(403);

    // Admin updates config live
    const putRes = await fetch(`${env.server.url}/local/updates/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${env.adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upstreamBaseUrl: env.upstreamUrl,
        track: 'beta',
        autoCheckIntervalMinutes: 15,
        autoPushEnabled: true,
      }),
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as { config: { upstreamBaseUrl: string; track: string; autoCheckIntervalMinutes: number } };
    expect(putJson.config.upstreamBaseUrl).toBe(env.upstreamUrl);
    expect(putJson.config.track).toBe('beta');
    expect(putJson.config.autoCheckIntervalMinutes).toBe(15);

    // Persists across restart
    const restarted = new HostServer({
      dataDir: env.dir,
      port: 0,
      host: '127.0.0.1',
      forceDemoLlm: true,
      allowPrivateUpdateUpstream: true,
    });
    expect(restarted.updates.getConfig().upstreamBaseUrl).toBe(env.upstreamUrl);
    expect(restarted.updates.getConfig().track).toBe('beta');
    restarted.db.close();
  });

  it('fetches upstream manifest with deltas, respects enabled=false, and proxies Range downloads', async () => {
    const env = await setupEnv(true);
    await fetch(`${env.server.url}/local/updates/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${env.adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamBaseUrl: env.upstreamUrl }),
    });

    const mRes = await fetch(`${env.server.url}/local/updates/android.json`, {
      headers: { Authorization: `Bearer ${env.adminToken}` },
    });
    expect(mRes.status).toBe(200);
    const mJson = (await mRes.json()) as {
      schema: string;
      versionName: string;
      versionCode: number;
      deltas: Array<{ format: string }>;
    };
    expect(mJson.schema).toBe('rokbot-android-native-update/v1');
    expect(mJson.versionName).toBe('0.1.34');
    expect(mJson.versionCode).toBe(34);
    expect(mJson.deltas[0]?.format).toBe('RBDELTA1');

    // iOS manifest proxy
    const iosRes = await fetch(`${env.server.url}/local/updates/ios.json`, {
      headers: { Authorization: `Bearer ${env.adminToken}` },
    });
    expect(iosRes.status).toBe(200);
    const iosJson = (await iosRes.json()) as { schema: string; versionName: string; versionCode: number };
    expect(iosJson.schema).toBe('rokbot-ios-native-update/v1');
    expect(iosJson.versionName).toBe('0.1.34');
    expect(iosJson.versionCode).toBe(34);

    // Range proxy download
    const proxyRes = await fetch(
      `${env.server.url}/local/updates/fetch?url=${encodeURIComponent(`${env.upstreamUrl}/app.apk`)}`,
      { headers: { Authorization: `Bearer ${env.adminToken}`, Range: 'bytes=0-9' } },
    );
    expect(proxyRes.status).toBe(206);
    expect(proxyRes.headers.get('content-range')).toMatch(/^bytes 0-9\//);
    expect(await proxyRes.text()).toBe('0123456789');

    // Disable updates -> returns disabled manifest without calling upstream
    await fetch(`${env.server.url}/local/updates/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${env.adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    const disabledRes = await fetch(`${env.server.url}/local/updates/android.json`, {
      headers: { Authorization: `Bearer ${env.adminToken}` },
    });
    expect(disabledRes.status).toBe(200);
    const disabledJson = (await disabledRes.json()) as { ok: boolean; disabled: boolean };
    expect(disabledJson.ok).toBe(false);
    expect(disabledJson.disabled).toBe(true);
  });

  it('blocks SSRF loopback/private URLs when allowPrivateUpstream is false', async () => {
    const env = await setupEnv(false);
    const cfgRes = await fetch(`${env.server.url}/local/updates/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${env.adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamBaseUrl: 'http://127.0.0.1:9999' }),
    });
    expect(cfgRes.status).toBe(403);

    const proxyRes = await fetch(
      `${env.server.url}/local/updates/fetch?url=${encodeURIComponent('http://127.0.0.1:18990/health')}`,
      { headers: { Authorization: `Bearer ${env.adminToken}` } },
    );
    expect(proxyRes.status).toBe(403);
  });

  it('sync with notify=true broadcasts SSE app-update, notification SSE, and DB notification row', async () => {
    const env = await setupEnv(true);
    await fetch(`${env.server.url}/local/updates/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${env.adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamBaseUrl: env.upstreamUrl }),
    });

    const eventsCtrl = new AbortController();
    const notifCtrl = new AbortController();
    const eventsLines: string[] = [];
    const notifLines: string[] = [];

    const readStream = async (url: string, signal: AbortSignal, sink: string[]) => {
      try {
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${env.adminToken}` },
          signal,
        });
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sink.push(decoder.decode(value, { stream: true }));
        }
      } catch {
        // aborted
      }
    };

    const p1 = readStream(`${env.server.url}/events?channels=app-update`, eventsCtrl.signal, eventsLines);
    const p2 = readStream(`${env.server.url}/notifications/events`, notifCtrl.signal, notifLines);
    await new Promise((r) => setTimeout(r, 80));

    const syncRes = await fetch(`${env.server.url}/local/updates/sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ notify: true, platforms: ['android'] }),
    });
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as {
      ok: boolean;
      notified: boolean;
      results: Array<{ platform: string; versionName: string; isNewVersion: boolean; notified: boolean }>;
    };
    expect(syncJson.notified).toBe(true);
    expect(syncJson.results[0]?.versionName).toBe('0.1.34');

    await new Promise((r) => setTimeout(r, 120));
    eventsCtrl.abort();
    notifCtrl.abort();
    await Promise.all([p1, p2]);

    const joinedEvents = eventsLines.join('');
    const joinedNotifs = notifLines.join('');
    expect(joinedEvents).toContain('"channel":"app-update"');
    expect(joinedEvents).toContain('"versionName":"0.1.34"');
    expect(joinedNotifs).toContain('"type":"update"');
    expect(joinedNotifs).toContain('"deepLink":"rokbot://settings/updates"');

    const rows = env.server.db.db
      .prepare("SELECT type, title, deep_link FROM notifications WHERE type = 'update'")
      .all() as Array<{ type: string; title: string; deep_link: string }>;
    expect(rows.length).toBeGreaterThanOrEqual(2); // admin + member
    expect(rows[0]?.deep_link).toBe('rokbot://settings/updates');

    // Sync again with same version -> does NOT re-notify
    const syncAgain = await fetch(`${env.server.url}/local/updates/sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ notify: true, platforms: ['android'] }),
    });
    const syncAgainJson = (await syncAgain.json()) as { notified: boolean };
    expect(syncAgainJson.notified).toBe(false);
  });

  it('applies Web UI .tar.gz hot update for admin, enforces member 403, verifies sha256, and blocks traversal', async () => {
    const env = await setupEnv(true);
    let activeArchive = buildTarGz([
      { name: 'dist/index.html', content: '<!doctype html><html><body>ROKBOT-WEB-V0.9.9</body></html>' },
      { name: 'dist/assets/app-abc12345.js', content: 'console.log("updated");' },
    ]);
    let activeSha = createHash('sha256').update(activeArchive).digest('hex');
    let activeVersion = '0.9.9';

    const webUpstream = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/web.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            version: activeVersion,
            versionName: activeVersion,
            sha256: activeSha,
            url: `${webUpstreamUrl}/web.tar.gz`,
            downloadUrl: `${webUpstreamUrl}/web.tar.gz`,
          }),
        );
        return;
      }
      if (url.pathname === '/web.tar.gz') {
        res.writeHead(200, {
          'Content-Type': 'application/gzip',
          'Content-Length': String(activeArchive.length),
        });
        res.end(activeArchive);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => webUpstream.listen(0, '127.0.0.1', () => resolve()));
    const webAddr = webUpstream.address() as { port: number };
    const webUpstreamUrl = `http://127.0.0.1:${webAddr.port}`;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => webUpstream.close(() => resolve()));
    });

    await fetch(`${env.server.url}/local/updates/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${env.adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamBaseUrl: webUpstreamUrl }),
    });

    // Member is rejected with 403
    const denied = await fetch(`${env.server.url}/local/updates/apply-web`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.memberToken}` },
    });
    expect(denied.status).toBe(403);

    // SHA-256 mismatch is rejected with 400
    activeSha = 'f'.repeat(64);
    const badShaRes = await fetch(`${env.server.url}/local/updates/apply-web`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.adminToken}` },
    });
    expect(badShaRes.status).toBe(400);

    // Path traversal archive is rejected with 400
    activeArchive = buildTarGz([
      { name: '../evil.txt', content: 'nope' },
      { name: 'index.html', content: 'bad' },
    ]);
    activeSha = createHash('sha256').update(activeArchive).digest('hex');
    const traversalRes = await fetch(`${env.server.url}/local/updates/apply-web`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.adminToken}` },
    });
    expect(traversalRes.status).toBe(400);

    // Valid bundle applies cleanly and is served immediately from /web/
    activeArchive = buildTarGz([
      { name: 'dist/index.html', content: '<!doctype html><html><body>ROKBOT-WEB-V0.9.9</body></html>' },
      { name: 'dist/assets/app-abc12345.js', content: 'console.log("updated");' },
    ]);
    activeSha = createHash('sha256').update(activeArchive).digest('hex');
    const okRes = await fetch(`${env.server.url}/local/updates/apply-web`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.adminToken}` },
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { ok: boolean; version: string };
    expect(okJson.ok).toBe(true);
    expect(okJson.version).toBe('0.9.9');

    const served = await fetch(`${env.server.url}/web/`);
    expect(served.status).toBe(200);
    expect(served.headers.get('cache-control')).toBe('no-cache, must-revalidate');
    expect(await served.text()).toContain('ROKBOT-WEB-V0.9.9');

    const asset = await fetch(`${env.server.url}/web/assets/app-abc12345.js`);
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain('console.log("updated")');
  });
});
