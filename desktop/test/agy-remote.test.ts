import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopAgyRemoteService } from '../src/main/agy-remote.js';

const tempDirs: string[] = [];
const services: DesktopAgyRemoteService[] = [];
const servers: Array<http.Server> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (services.length) await services.pop()!.stop();
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe('DesktopAgyRemoteService', () => {
  it('auto-discovers Antigravity hub, serves embedded proxy, starts mock tailcat serve, and gracefully handles legacy Host 404', async () => {
    const daemonDir = await makeTempDir('desk-agy-daemon-');
    const stateDir = await makeTempDir('desk-agy-state-');

    const mockHub = http.createServer((req, res) => {
      if (req.url === '/check') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ csrf: req.headers['x-codeium-csrf-token'] ?? null }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><script>{"csrfToken":"OLD"}</script></html>');
    });
    await new Promise<void>((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
    servers.push(mockHub);
    const hubPort = (mockHub.address() as { port: number }).port;

    await fs.writeFile(
      path.join(daemonDir, 'hub_test.json'),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: 'desk-csrf-42' }),
    );

    const fakeTailcat = path.join(stateDir, 'fake-tailcat.mjs');
    const mockLink = `tailcat://connect/tc${'b'.repeat(40)}?port=8000`;
    await fs.writeFile(
      fakeTailcat,
      `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', (line) => {
  const cfg = JSON.parse(line);
  if (cfg.mode === 'serve') {
    if (typeof cfg.target !== 'string' || !/^[^/:]+:\\d+$/.test(cfg.target)) {
      process.stdout.write(JSON.stringify({ error: 'invalid tunnel target' }) + '\\n');
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ ready: true, identity: { k: 'v' }, status: { link: '${mockLink}', state: 'ready' } }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    // Legacy host returning 404 on tunnel upgrade
    const legacyHost = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => legacyHost.listen(0, '127.0.0.1', resolve));
    servers.push(legacyHost);
    const legacyPort = (legacyHost.address() as { port: number }).port;

    const svc = new DesktopAgyRemoteService({
      stateDir,
      machineId: 'test-mbp',
      daemonDir,
      verifyDesktopProcess: false,
      tailcatBinaryPath: fakeTailcat,
      getAccount: async () => ({ id: 'acct-legacy', gatewayUrl: `http://127.0.0.1:${legacyPort}`, token: 'tok' }),
    });
    services.push(svc);
    await svc.start();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const cur = svc.getStatus();
      if (cur.tailcatLink === mockLink && cur.tunnelUnsupported) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const st = svc.getStatus();
    expect(st.running).toBe(true);
    expect(st.hubOnline).toBe(true);
    expect(st.hubPort).toBe(hubPort);
    expect(st.tailcatLink).toBe(mockLink);
    expect(st.tunnelUnsupported).toBe(true);

    const checkRes = await fetch(`${st.proxyUrl}/check`);
    const checkJson = (await checkRes.json()) as { csrf: string };
    expect(checkJson.csrf).toBe('desk-csrf-42');

    const html = await (await fetch(`${st.proxyUrl}/`)).text();
    expect(html).toContain('"csrfToken":"desk-csrf-42"');

    await svc.stop();
    expect(svc.getStatus().running).toBe(false);
  });
});
