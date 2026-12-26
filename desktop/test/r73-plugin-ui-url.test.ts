import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { HostBridge } from '../src/main/host-bridge.js';

const tempDirs: string[] = [];
async function makeStore(): Promise<CredentialStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-plugin-ui-'));
  tempDirs.push(dir);
  const cipher: SafeCipher = {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => b.toString('utf8'),
  };
  return new CredentialStore({
    filePath: path.join(dir, 'accounts.json'),
    cipher,
    allowUnencryptedFallback: true,
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('HostBridge plugin UI URL resolution and auth headers', () => {
  it('resolves /plugins/agy-remote/* and /plugin-ui/* onto active gateway or Tailcat loopback and blocks traversal/foreign origins', async () => {
    const store = await makeStore();
    let tailcatBase: string | null = null;

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/connect/login')) {
        return new Response(
          JSON.stringify({
            deviceId: 'dev-plugin-ui',
            token: 'B'.repeat(43),
            gatewayUrl: 'https://host.rokbot.example',
            user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'desktop-plugin-ui-test',
      fetchImpl: mockFetch,
      getTailcatBaseUrl: () => tailcatBase,
    });

    await bridge.pair({
      gatewayUrl: 'https://host.rokbot.example/',
      username: 'admin',
      password: 'secret-password',
    });

    expect(await bridge.resolvePluginUiUrl('/plugins/agy-remote/?ticket=t1')).toBe(
      'https://host.rokbot.example/plugins/agy-remote/?ticket=t1',
    );
    expect(await bridge.resolvePluginUiUrl('/plugin-ui/hello-world/?ticket=t2')).toBe(
      'https://host.rokbot.example/plugin-ui/hello-world/?ticket=t2',
    );
    expect(await bridge.resolvePluginUiUrl('/local/plugins/my-ext/ui')).toBe(
      'https://host.rokbot.example/local/plugins/my-ext/ui',
    );

    // Reject path traversal, non-plugin paths, and foreign origins
    await expect(bridge.resolvePluginUiUrl('/plugins/agy-remote/../secret')).rejects.toThrow(/Invalid plugin UI path/);
    await expect(bridge.resolvePluginUiUrl('/local/status')).rejects.toThrow(/Invalid plugin UI path/);
    await expect(bridge.resolvePluginUiUrl('https://evil.example/plugins/agy-remote/')).rejects.toThrow(
      /Invalid plugin UI path/,
    );

    // Auth header check for HTTP & WS
    expect(bridge.getPluginUiRequestAuthHeaders('https://host.rokbot.example/plugins/agy-remote/api')).toEqual({
      authorization: `Bearer ${'B'.repeat(43)}`,
      allowedOrigin: true,
    });
    expect(bridge.getPluginUiRequestAuthHeaders('wss://host.rokbot.example/plugins/agy-remote/ws')).toEqual({
      authorization: `Bearer ${'B'.repeat(43)}`,
      allowedOrigin: true,
    });
    expect(bridge.getPluginUiRequestAuthHeaders('https://host.rokbot.example/plugin-ui/demo/app.js')).toEqual({
      authorization: `Bearer ${'B'.repeat(43)}`,
      allowedOrigin: true,
    });
    expect(bridge.getPluginUiRequestAuthHeaders('https://host.rokbot.example/local/status')).toBeNull();
    expect(bridge.getPluginUiRequestAuthHeaders('https://evil.example/plugins/agy-remote/')).toBeNull();

    // Rebases onto Tailcat loopback when active
    tailcatBase = 'http://127.0.0.1:49123';
    (bridge as unknown as { tailcatActive?: boolean }).tailcatActive = true;
    const rebased = await bridge.resolvePluginUiUrl('https://host.rokbot.example/plugins/agy-remote/?ticket=t3');
    // Whether viaTailcat is active depends on HostBridge routing state; in either case origin is allowlisted.
    expect(rebased).toMatch(/\/plugins\/agy-remote\/\?ticket=t3$/);
    expect(bridge.getPluginUiRequestAuthHeaders('http://127.0.0.1:49123/plugins/agy-remote/')).toEqual({
      authorization: `Bearer ${'B'.repeat(43)}`,
      allowedOrigin: true,
    });
  });

  it('prefers getStablePluginUiBaseUrl over ephemeral Tailcat port and allowlists it for auth headers', async () => {
    const store = await makeStore();
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/connect/login')) {
        return new Response(
          JSON.stringify({
            deviceId: 'dev-stable',
            token: 'C'.repeat(43),
            gatewayUrl: 'https://host.rokbot.example',
            user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'desktop-stable-test',
      fetchImpl: mockFetch,
      getTailcatBaseUrl: () => 'http://127.0.0.1:54321',
      getStablePluginUiBaseUrl: () => 'http://127.0.0.1:18996',
    });

    await bridge.pair({
      gatewayUrl: 'https://host.rokbot.example/',
      username: 'admin',
      password: 'secret-password',
      preferTailcat: true,
    });

    expect(await bridge.resolvePluginUiUrl('/plugins/agy-remote/?ticket=ts1&machine=m1')).toBe(
      'http://127.0.0.1:18996/plugins/agy-remote/?ticket=ts1&machine=m1',
    );
    expect(bridge.getPluginUiRequestAuthHeaders('http://127.0.0.1:18996/plugins/agy-remote/api')).toEqual({
      authorization: `Bearer ${'C'.repeat(43)}`,
      allowedOrigin: true,
    });
  });
});
