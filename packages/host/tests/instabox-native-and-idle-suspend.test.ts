import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isInstaboxBoxTarget } from '../src/box/client.js';
import {
  INSTABOX_DEFAULT_BOX_IMAGE,
  INSTABOX_PREFERRED_SNAPSHOTS,
  renderNativeInstaboxBootstrapScript,
  validateInstaboxBoxImage,
} from '../src/box/instabox.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Instabox native image migration & PR #324 idle auto-suspend', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startCountingMockBox(label: string) {
    let healthHits = 0;
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/health')) {
        healthHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            protocol: 'rokbot-box/v1',
            ok: true,
            ready: true,
            label,
            services: { window: { available: true } },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return {
      url,
      getHealthHits: () => healthHits,
      resetHits: () => {
        healthHits = 0;
      },
    };
  }

  it('uses native ghcr.io/hongfaqiu/rokbot-box:latest and drops legacy box-7891cb0 snapshot', () => {
    expect(INSTABOX_DEFAULT_BOX_IMAGE).toBe('ghcr.io/hongfaqiu/rokbot-box:latest');
    expect(INSTABOX_PREFERRED_SNAPSHOTS).not.toContain('box-7891cb0');
    expect(validateInstaboxBoxImage('ghcr.io/hongfaqiu/rokbot-box:v0.2.0')).toBe(
      'ghcr.io/hongfaqiu/rokbot-box:v0.2.0',
    );
    expect(() => validateInstaboxBoxImage('bad; rm -rf /')).toThrow(/Invalid Box OCI image/);
  });

  it('renders native Docker rokbot-box bootstrap script avoiding 1337/1339 collisions', () => {
    const script = renderNativeInstaboxBootstrapScript({
      gatewayPort: 18443,
      desktopPort: 6080,
      boxImage: 'ghcr.io/hongfaqiu/rokbot-box:latest',
    });
    expect(script).toContain("ROKBOT_BOX_IMAGE='ghcr.io/hongfaqiu/rokbot-box:latest'");
    expect(script).toContain('127.0.0.1:${BOX_EXEC_PORT}:1337');
    expect(script).toContain('127.0.0.1:${BOX_WINDOW_PORT}:1339');
    expect(script).toContain('127.0.0.1:${BOX_DESKTOP_VNC_PORT}:6080');
    expect(script).toContain('127.0.0.1:${BOX_FORK_VNC_PORT}:6081');
    expect(script).toContain('rokbot-box/v1');
    expect(script).toContain('/v1/mouse/');
    expect(script).toContain('/v1/keyboard/');
    expect(script).toContain('/v1/screenshot');
    expect(script).toContain('/vnc/fork/');
    expect(script).toContain('13370, 13390, 16080, 16081');
  });

  it('identifies Instabox targets by provider kind or .instabox.tech suffix only', () => {
    expect(isInstaboxBoxTarget('instabox', { execBaseUrl: 'https://custom-gw.example.com' })).toBe(true);
    expect(isInstaboxBoxTarget('remote', { execBaseUrl: 'https://18443-demo.instabox.tech' })).toBe(true);
    expect(isInstaboxBoxTarget('remote', { execBaseUrl: 'https://18443-demo.notinstabox.tech' })).toBe(false);
    expect(isInstaboxBoxTarget('local', { execBaseUrl: 'http://box-native:1337' })).toBe(false);
  });

  it('skips passive getStatus health pings for Instabox while preserving on-demand probes', async () => {
    const mockIb = await startCountingMockBox('IB');
    const mockLocal = await startCountingMockBox('LOCAL');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-ib-idle-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'local',
      boxExecUrl: mockLocal.url,
      boxWindowUrl: mockLocal.url,
      boxToken: 'tok-local',
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'password-1234' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    server.boxManager.addRegisteredBox({
      id: 'ib-1',
      name: 'Instabox 1',
      kind: 'instabox',
      endpoint: { url: mockIb.url, token: 'tok-ib', privateNetwork: true },
    });
    server.boxManager.setBotBinding('main', 'ib-1');

    // Passive getStatus on Instabox MUST NOT touch the network
    const ibStatus = await server.boxManager.getStatus('main');
    expect(ibStatus.boxKind).toBe('instabox');
    expect(ibStatus.idleProbeSkipped).toBe(true);
    expect(mockIb.getHealthHits()).toBe(0);

    // Explicit on-demand paths MUST still probe Instabox
    const tested = await server.boxManager.testRegisteredBox('ib-1');
    expect(tested.ok).toBe(true);
    expect(mockIb.getHealthHits()).toBe(1);

    const doc = await server.boxManager.doctor('main');
    expect(doc.ok).toBe(true);
    expect(mockIb.getHealthHits()).toBe(2);

    await server.boxManager.ensureBox('main');
    expect(mockIb.getHealthHits()).toBeGreaterThanOrEqual(3);

    // Normal local box still probes health on getStatus
    server.boxManager.setBotBinding('main', 'local');
    await server.boxManager.getStatus('main');
    expect(mockLocal.getHealthHits()).toBeGreaterThanOrEqual(1);
  });
});
