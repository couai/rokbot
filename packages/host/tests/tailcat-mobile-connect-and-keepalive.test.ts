import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostServer } from '../src/server/app.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';

const MOCK_LINK = `tailcat://connect/tc${'c'.repeat(42)}?port=8000`;
const cleanupDirs: string[] = [];
const cleanupServers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupServers.length > 0) {
    await cleanupServers.pop()?.().catch(() => {});
  }
  while (cleanupDirs.length > 0) {
    fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

async function startTempHost(opts: Partial<ConstructorParameters<typeof HostServer>[0]> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-mob-'));
  cleanupDirs.push(dataDir);
  const server = new HostServer({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: true,
    ...opts,
  });
  await server.start();
  cleanupServers.push(() => server.stop());
  server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'test-password-123!' });
  return { server, dataDir };
}

function getKeepAliveHeader(urlStr: string): Promise<{ status: number; keepAlive: string | undefined }> {
  const u = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'GET',
        headers: { Connection: 'keep-alive' },
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            keepAlive: typeof res.headers['keep-alive'] === 'string' ? res.headers['keep-alive'] : undefined,
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('tailcat mobile connect contract & HTTP keep-alive hardening', () => {
  it('sets keepAliveTimeout=65s and headersTimeout=70s on the HTTP server', async () => {
    const { server } = await startTempHost();
    const rawServer = (server as unknown as { httpServer: http.Server }).httpServer;
    expect(rawServer.keepAliveTimeout).toBe(65_000);
    expect(rawServer.headersTimeout).toBe(70_000);

    const resp = await getKeepAliveHeader(`${server.url}/healthz`);
    expect(resp.status).toBe(200);
    expect(resp.keepAlive).toContain('timeout=65');
  });

  it('returns tailcatLink and tailcat summary from /connect/login and /connect/pair', async () => {
    const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-ext-'));
    cleanupDirs.push(extDir);
    fs.writeFileSync(
      path.join(extDir, 'status.json'),
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        state: 'ready',
        listening: true,
        path: 'direct',
        publicKey: 'nodekey:test-mobile',
        target: '127.0.0.1:18990',
        virtualPort: 8000,
      }),
    );
    fs.writeFileSync(path.join(extDir, 'link'), `${MOCK_LINK}\n`);

    const { server } = await startTempHost({ tailcatExternalDir: extDir });

    for (const endpoint of ['/connect/login', '/connect/pair']) {
      const res = await fetch(`${server.url}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceName: 'Test Phone',
          platform: 'desktop',
          clientKind: 'android',
          username: 'admin',
          password: 'test-password-123!',
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        tailcatLink?: string;
        tailcat?: { enabled: boolean; link?: string; state?: string; external?: boolean };
      };
      expect(body.tailcatLink).toBe(MOCK_LINK);
      expect(body.tailcat?.enabled).toBe(true);
      expect(body.tailcat?.link).toBe(MOCK_LINK);
      expect(body.tailcat?.external).toBe(true);
    }
  });

  it('omits tailcatLink when Tailcat is disabled while still returning tailcat summary', async () => {
    const { server } = await startTempHost();
    const res = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceName: 'Test Phone',
        platform: 'desktop',
        clientKind: 'ios',
        username: 'admin',
        password: 'test-password-123!',
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      tailcatLink?: string;
      tailcat?: { enabled: boolean; link?: string };
    };
    expect(body.tailcatLink).toBeUndefined();
    expect(body.tailcat?.enabled).toBe(false);
  });

  it('includes &tailcat= in Admin UI QR deep link generation', () => {
    expect(ADMIN_HTML).toContain("&tailcat=");
    expect(ADMIN_HTML).toContain("state.tailcatLink");
  });
});
