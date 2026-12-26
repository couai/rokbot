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

  it('reports granular reason codes for missing binary, missing external dir, missing status.json, and relay errors', async () => {
    // 1. Embedded enabled without binary -> missing_binary
    const { server: s1, cookie: c1 } = await startTempHost({ tailcatBinaryPath: '/nonexistent/rokbot-tailcat' });
    const put1 = await fetch(`${s1.url}/admin/api/network`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: c1, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(put1.status).toBe(200);
    const j1 = (await put1.json()) as { state: string; reason: string; binaryAvailable: boolean };
    expect(j1.state).toBe('unavailable');
    expect(j1.reason).toBe('missing_binary');
    expect(j1.binaryAvailable).toBe(false);

    // 2. External dir missing -> external_dir_missing
    const missingDir = path.join(os.tmpdir(), `rokbot-tc-missing-${Date.now()}`);
    const { server: s2, cookie: c2 } = await startTempHost({ tailcatExternalDir: missingDir });
    const net2 = (await (await fetch(`${s2.url}/admin/api/network`, { headers: { Cookie: c2 } })).json()) as {
      state: string;
      reason: string;
    };
    expect(net2.state).toBe('unavailable');
    expect(net2.reason).toBe('external_dir_missing');

    // 3. External dir exists but empty -> external_status_missing
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-empty-'));
    cleanupDirs.push(emptyDir);
    const { server: s3, cookie: c3 } = await startTempHost({ tailcatExternalDir: emptyDir });
    await s3.tailcat.saveConfig({ enabled: true });
    const net3 = (await (await fetch(`${s3.url}/admin/api/network`, { headers: { Cookie: c3 } })).json()) as {
      state: string;
      reason: string;
    };
    expect(net3.state).toBe('unavailable');
    expect(net3.reason).toBe('external_status_missing');

    // 4. External fresh status.json with relay error -> relay_unavailable
    fs.writeFileSync(
      path.join(emptyDir, 'status.json'),
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        state: 'error',
        listening: false,
        error: 'Tailcat relay unavailable',
      }),
    );
    await s3.tailcat.start('127.0.0.1:18990');
    const net4 = (await (await fetch(`${s3.url}/admin/api/network`, { headers: { Cookie: c3 } })).json()) as {
      state: string;
      reason: string;
      error: string;
    };
    expect(net4.state).toBe('error');
    expect(net4.reason).toBe('relay_unavailable');
    expect(net4.error).toContain('Tailcat relay unavailable');

    // 5. Embedded mock helper emits relay error and exits -> stays error / relay_unavailable
    const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-mock-'));
    cleanupDirs.push(mockDir);
    const mockBin = path.join(mockDir, 'rokbot-tailcat');
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
process.stdin.once('data', () => {
  process.stdout.write(JSON.stringify({ error: 'Tailcat relay unavailable' }) + '\\n');
  setTimeout(() => process.exit(1), 50);
});
`,
      { mode: 0o755 },
    );
    fs.chmodSync(mockBin, 0o755);
    const { server: s5, cookie: c5 } = await startTempHost({ tailcatBinaryPath: mockBin });
    await fetch(`${s5.url}/admin/api/network`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: c5, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ enabled: true }),
    });
    let net5 = { state: '', reason: '', error: '' };
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      net5 = (await (await fetch(`${s5.url}/admin/api/network`, { headers: { Cookie: c5 } })).json()) as typeof net5;
      if (net5.state === 'error') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(net5.state).toBe('error');
    expect(net5.reason).toBe('relay_unavailable');
    expect(net5.error).toContain('Tailcat relay unavailable');
  });

  it('validates ADMIN_HTML scripts parse cleanly and include Tailcat network card hooks', () => {
    const scripts = Array.from(ADMIN_HTML.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)).map((m) => m[1] || '');
    expect(scripts.length).toBeGreaterThan(0);
    for (const src of scripts) {
      expect(() => new Function(src)).not.toThrow();
    }
    expect(ADMIN_HTML).toContain('tailcatNetworkCard');
    expect(ADMIN_HTML).toContain('tailcatEnabledToggle');
    expect(ADMIN_HTML).toContain('tailcatRelayInput');
    expect(ADMIN_HTML).toContain('tailcatDerpInput');
    expect(ADMIN_HTML).toContain('tailcatClearRelayBtn');
    expect(ADMIN_HTML).toContain('tailcatSaveBtn');
    expect(ADMIN_HTML).toContain('tailcatRotateBtn');
    expect(ADMIN_HTML).toContain('tailcatTestBtn');
    expect(ADMIN_HTML).toContain('缺少 helper 二进制');
    expect(ADMIN_HTML).toContain('外部状态目录不可用');
    expect(ADMIN_HTML).toContain('中继连接失败');
  });

  it('supports editing and clearing relay on writable external Tailcat state directory', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-writable-'));
    cleanupDirs.push(rootDir);
    const stateDir = path.join(rootDir, 'state');
    const pubDir = path.join(rootDir, 'public');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(pubDir, { recursive: true });
    const stateFile = path.join(stateDir, 'tailcat.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        enabled: true,
        relay: 'derp.old.example:18080',
        derpMapURL: '',
        identity: {
          Private: 'mock-priv',
          Public: {
            ServerPublic: 'mock-pub',
            Region: [{ RegionID: 999, RegionCode: 'custom' }],
            RegionID: 999,
          },
        },
      }),
    );
    fs.writeFileSync(path.join(stateDir, 'link'), `${MOCK_LINK}\n`);
    fs.writeFileSync(path.join(pubDir, 'link'), `${MOCK_LINK}\n`);
    fs.writeFileSync(
      path.join(pubDir, 'status.json'),
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        state: 'ready',
        listening: true,
        path: 'direct',
      }),
    );

    const updates: Array<{ enabled: boolean; relay: string; derpMapURL: string; rotate: boolean; stateFile: string }> = [];
    const { server, cookie } = await startTempHost({ tailcatExternalDir: pubDir });
    const origSvc = server.tailcat;
    // Inject test callback via opts without invoking launchctl/systemctl
    (origSvc as unknown as { opts: { onExternalConfigUpdated?: (info: unknown) => void } }).opts.onExternalConfigUpdated = (info) => {
      updates.push(info as typeof updates[number]);
    };

    const getRes = await fetch(`${server.url}/admin/api/network`, { headers: { Cookie: cookie } });
    expect(getRes.status).toBe(200);
    const cfg = (await getRes.json()) as {
      external: boolean;
      relayEditable: boolean;
      relay: string;
      derpMapURL: string;
    };
    expect(cfg.external).toBe(true);
    expect(cfg.relayEditable).toBe(true);
    expect(cfg.relay).toBe('derp.old.example:18080');

    // Clear relay -> strips identity.Public.Region/RegionID, deletes link files, invokes callback
    const clearRes = await fetch(`${server.url}/admin/api/network`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ enabled: true, relay: '', derpMapURL: '' }),
    });
    expect(clearRes.status).toBe(200);
    const clearedCfg = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
      relay: string;
      derpMapURL: string;
      identity: { Public: Record<string, unknown> };
    };
    expect(clearedCfg.relay).toBe('');
    expect(clearedCfg.derpMapURL).toBe('');
    expect(clearedCfg.identity.Public.Region).toBeUndefined();
    expect(clearedCfg.identity.Public.RegionID).toBeUndefined();
    expect(fs.existsSync(path.join(stateDir, 'link'))).toBe(false);
    expect(fs.existsSync(path.join(pubDir, 'link'))).toBe(false);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ enabled: true, relay: '', derpMapURL: '', rotate: false, stateFile });

    // Set a new relay
    const setRes = await fetch(`${server.url}/admin/api/network`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ enabled: true, relay: 'derp.new.example:443', derpMapURL: '' }),
    });
    expect(setRes.status).toBe(200);
    const nextCfg = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { relay: string };
    expect(nextCfg.relay).toBe('derp.new.example:443');
    expect(updates).toHaveLength(2);
  });
});
