import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { HOST_DIST_ACTIVE_DIRNAME, HostUpdatesService } from '../src/server/updates.js';
import { HostDatabase } from '../src/storage/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const START_CONTAINER_SCRIPT = path.resolve(__dirname, '..', 'start-container.mjs');

const tmpDirs: string[] = [];
const dbs: HostDatabase[] = [];
const cleanupServers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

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

function runStartContainer(appDir: string, dataDir: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [START_CONTAINER_SCRIPT],
      {
        env: {
          PATH: process.env.PATH ?? '',
          ROKBOT_APP_DIR: appDir,
          ROKBOT_DATA_DIR: dataDir,
          ROKBOT_WEB_DIST: path.join(appDir, 'web-dist'),
        },
        timeout: 15_000,
      },
      (err, stdout, stderr) => {
        const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

function setupFakeAppAndActive(opts: {
  imageVer?: string;
  activeVer?: string;
  depName?: string;
  provideDepInApp?: boolean;
}) {
  const root = makeTempDir('rokbot-sc-');
  const appDir = path.join(root, 'app');
  const dataDir = path.join(root, 'data');
  const activeDir = path.join(dataDir, HOST_DIST_ACTIVE_DIRNAME);
  const depName = opts.depName ?? 'fake-native-dep';

  fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'web-dist'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'web-dist', 'index.html'), '<html></html>', 'utf8');
  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify({ name: '@rokbot/host', version: opts.imageVer ?? '0.1.22', dependencies: { [depName]: '^1.0.0' } }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(appDir, 'dist', 'cli.standalone.mjs'),
    `console.log('BOOT_IMAGE_v${opts.imageVer ?? '0.1.22'}');\n`,
    'utf8',
  );

  if (opts.provideDepInApp !== false) {
    const depDir = path.join(appDir, 'node_modules', depName);
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(
      path.join(depDir, 'package.json'),
      JSON.stringify({ name: depName, version: '1.0.0', type: 'module', main: 'index.js' }),
      'utf8',
    );
    fs.writeFileSync(path.join(depDir, 'index.js'), `export const depValue = 'from-app-node-modules';\n`, 'utf8');
  }

  fs.mkdirSync(path.join(activeDir, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(activeDir, 'package.json'),
    JSON.stringify({ name: '@rokbot/host', version: opts.activeVer ?? '0.1.24', dependencies: { [depName]: '^1.0.0' } }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(activeDir, '.rokbot-host-active.json'),
    JSON.stringify({ version: opts.activeVer ?? '0.1.24', appliedAtMs: Date.now() }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(activeDir, 'dist', 'cli.standalone.mjs'),
    `import { depValue } from '${depName}';\nconsole.log('BOOT_ACTIVE_v${opts.activeVer ?? '0.1.24'}:' + depValue);\n`,
    'utf8',
  );

  return { root, appDir, dataDir, activeDir, depName };
}

afterEach(async () => {
  await Promise.allSettled(cleanupServers.splice(0).map((close) => close()));
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('start-container.mjs ESM node_modules linking and fallback (#374)', () => {
  it('symlinks app node_modules into host-dist-active so ESM imports succeed without NODE_PATH', async () => {
    const { appDir, dataDir, activeDir } = setupFakeAppAndActive({});
    const res = await runStartContainer(appDir, dataDir);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('BOOT_ACTIVE_v0.1.24:from-app-node-modules');
    expect(fs.lstatSync(path.join(activeDir, 'node_modules')).isSymbolicLink()).toBe(true);
  });

  it('repairs a dangling node_modules symlink in host-dist-active', async () => {
    const { appDir, dataDir, activeDir } = setupFakeAppAndActive({});
    fs.symlinkSync('/nonexistent/old/node_modules', path.join(activeDir, 'node_modules'), 'dir');
    const res = await runStartContainer(appDir, dataDir);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('BOOT_ACTIVE_v0.1.24:from-app-node-modules');
    expect(fs.readlinkSync(path.join(activeDir, 'node_modules'))).toBe(path.join(appDir, 'node_modules'));
  });

  it('preserves a real host-dist-active/node_modules directory', async () => {
    const { appDir, dataDir, activeDir, depName } = setupFakeAppAndActive({});
    const realDepDir = path.join(activeDir, 'node_modules', depName);
    fs.mkdirSync(realDepDir, { recursive: true });
    fs.writeFileSync(
      path.join(realDepDir, 'package.json'),
      JSON.stringify({ name: depName, version: '1.0.0', type: 'module', main: 'index.js' }),
      'utf8',
    );
    fs.writeFileSync(path.join(realDepDir, 'index.js'), `export const depValue = 'from-active-real-dir';\n`, 'utf8');

    const res = await runStartContainer(appDir, dataDir);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('BOOT_ACTIVE_v0.1.24:from-active-real-dir');
    expect(fs.lstatSync(path.join(activeDir, 'node_modules')).isSymbolicLink()).toBe(false);
  });

  it('falls back to baked image entry when active bundle is missing ESM runtime dependencies', async () => {
    const { appDir, dataDir } = setupFakeAppAndActive({ provideDepInApp: false });
    const res = await runStartContainer(appDir, dataDir);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('BOOT_IMAGE_v0.1.22');
    expect(res.stderr).toContain('missing ESM runtime dependencies');
    expect(res.stderr).toContain('fake-native-dep');
  });

  it('links installDir/node_modules into host-dist-active after applyHostUpdate', async () => {
    const root = makeTempDir('rokbot-upd-link-');
    const dataDir = path.join(root, 'data');
    const installDir = path.join(root, 'app');
    fs.mkdirSync(path.join(installDir, 'node_modules', 'better-sqlite3'), { recursive: true });
    fs.writeFileSync(
      path.join(installDir, 'package.json'),
      JSON.stringify({ name: '@rokbot/host', version: '0.1.22', dependencies: { 'better-sqlite3': '^11.0.0' } }),
      'utf8',
    );

    const tarBuf = createTarGz([
      {
        name: 'package.json',
        content: JSON.stringify({ name: '@rokbot/host', version: '0.1.24', dependencies: { 'better-sqlite3': '^11.0.0' } }),
      },
      { name: 'dist/cli.standalone.mjs', content: 'console.log("ok");\n' },
      { name: 'dist/doc-extract-worker.mjs', content: '// worker\n' },
    ]);
    const sha256 = createHash('sha256').update(tarBuf).digest('hex');

    const bundleSrv = http.createServer((req, res) => {
      if (req.url === '/rokbot-host-v0.1.24.tar.gz') {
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
    const downloadUrl = `http://127.0.0.1:${bundleAddr.port}/rokbot-host-v0.1.24.tar.gz`;

    const mockFetch = async (input: string) => {
      if (input.endsWith('/host.json')) {
        return new Response(
          JSON.stringify({
            platform: 'host',
            version: '0.1.24',
            downloadUrl,
            sha256,
            size: tarBuf.length,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const db = new HostDatabase(dataDir);
    dbs.push(db);
    const updates = new HostUpdatesService(db, new EventBus(db), {
      dataDir,
      fetchImpl: mockFetch,
      allowPrivateUpstream: true,
    });
    const res = await updates.applyHostUpdate({ refresh: true, installDir, skipNpmInstall: true });
    expect(res.ok).toBe(true);
    const linked = path.join(dataDir, HOST_DIST_ACTIVE_DIRNAME, 'node_modules');
    expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(linked)).toBe(path.join(installDir, 'node_modules'));
  });
});
