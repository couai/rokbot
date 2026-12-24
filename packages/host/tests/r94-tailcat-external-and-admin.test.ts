import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostServer } from '../src/server/app.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { normalizeTailcatLink } from '../src/server/tailcat.js';

const MOCK_LINK = `tailcat://connect/tc${'a'.repeat(42)}?port=8000`;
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r94-'));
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
  const loginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'test-password-123!' }),
  });
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0]!;
  return { server, dataDir, cookie };
}

describe('r94: external Tailcat watcher, admin network API, and UI card', () => {
  it('validates and normalizes Tailcat links strictly', () => {
    expect(normalizeTailcatLink(`tc${'b'.repeat(40)}`)).toBe(`tailcat://connect/tc${'b'.repeat(40)}?port=8000`);
    expect(normalizeTailcatLink(MOCK_LINK)).toBe(MOCK_LINK);
    expect(() => normalizeTailcatLink('tailcat://user:pass@connect/tc' + 'b'.repeat(40) + '?port=8000')).toThrow();
    expect(() => normalizeTailcatLink('http://example.com')).toThrow();
  });

  it('watches external Tailcat directory without spawning a helper and rejects rotate/relay overrides', async () => {
    const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-ext-'));
    cleanupDirs.push(extDir);
    fs.writeFileSync(
      path.join(extDir, 'status.json'),
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        state: 'ready',
        listening: true,
        path: 'direct',
        publicKey: 'nodekey:test-public',
        endpoints: ['192.168.1.10:41641', '203.0.113.5:51234'],
        netcheck: 'UDP=true MappingVariesByDestIP=false',
        target: '127.0.0.1:18990',
        virtualPort: 8000,
      }),
    );
    fs.writeFileSync(path.join(extDir, 'link'), `${MOCK_LINK}\n`);

    const { server, cookie } = await startTempHost({ tailcatExternalDir: extDir });

    const netRes = await fetch(`${server.url}/admin/api/network`, { headers: { Cookie: cookie } });
    expect(netRes.status).toBe(200);
    const net = (await netRes.json()) as {
      ok: boolean;
      external: boolean;
      state: string;
      hasLink: boolean;
      publicKey: string;
      endpoints: string[];
    };
    expect(net.ok).toBe(true);
    expect(net.external).toBe(true);
    expect(net.state).toBe('ready');
    expect(net.hasLink).toBe(true);
    expect(net.publicKey).toBe('nodekey:test-public');
    expect(net.endpoints).toContain('203.0.113.5:51234');

    const linkRes = await fetch(`${server.url}/admin/api/network/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' },
      body: '{}',
    });
    expect(linkRes.status).toBe(200);
    const linkJson = (await linkRes.json()) as { ok: boolean; link: string };
    expect(linkJson.link).toBe(MOCK_LINK);

    // Reject rotate & relay edits in external mode
    const rotRes = await fetch(`${server.url}/admin/api/network`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ enabled: true, rotate: true }),
    });
    expect(rotRes.status).toBe(409);

    const relRes = await fetch(`${server.url}/admin/api/network`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ enabled: true, relay: 'derp.example.com:443' }),
    });
    expect(relRes.status).toBe(409);

    // Stale status transitions to reconnecting and hides link
    fs.writeFileSync(
      path.join(extDir, 'status.json'),
      JSON.stringify({
        updatedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        state: 'ready',
        listening: true,
      }),
    );
    await server.tailcat.start(`127.0.0.1:18990`);
    const staleLinkRes = await fetch(`${server.url}/admin/api/network/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' },
      body: '{}',
    });
    expect(staleLinkRes.status).toBe(409);
  });

  it('validates ADMIN_HTML scripts parse cleanly and include Tailcat network card hooks', () => {
    const scripts = Array.from(ADMIN_HTML.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)).map((m) => m[1] || '');
    expect(scripts.length).toBeGreaterThan(0);
    for (const src of scripts) {
      expect(() => new Function(src)).not.toThrow();
    }
    expect(ADMIN_HTML).toContain('tailcatNetworkCard');
    expect(ADMIN_HTML).toContain('tailcatEnabledToggle');
    expect(ADMIN_HTML).toContain('tailcatRotateBtn');
    expect(ADMIN_HTML).toContain('tailcatTestBtn');
  });
});
