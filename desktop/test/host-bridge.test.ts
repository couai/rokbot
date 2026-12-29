import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import {
  HostBridge,
  isPrivateOrLoopbackOrigin,
  resolveCanonicalDesktopGatewayUrl,
} from '../src/main/host-bridge.js';
import { IPC } from '../src/shared/ipc-channels.js';

const tempDirs: string[] = [];
async function makeStore(): Promise<CredentialStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-hostbridge-'));
  tempDirs.push(dir);
  const cipher: SafeCipher = {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => b.toString('utf8'),
  };
  return new CredentialStore({ filePath: path.join(dir, 'accounts.json'), cipher, allowUnencryptedFallback: true });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('HostBridge', () => {
  it('logs in with username/password via POST /connect/login, injects Bearer token on rpc/request, and resolves rokbot-host:// assets', async () => {
    const store = await makeStore();
    const calls: Array<{ url: string; init?: RequestInit }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, init });

      if (url.endsWith('/connect/login')) {
        return new Response(
          JSON.stringify({
            deviceId: 'dev-uuid-1',
            token: 'A'.repeat(43),
            gatewayUrl: 'http://127.0.0.1:18990',
            user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/api/listAgents')) {
        return new Response(JSON.stringify([{ id: 'main', name: 'Main' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ error: 'unexpected' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'desktop-test-id',
      fetchImpl: mockFetch,
    });

    const account = await bridge.pair({
      gatewayUrl: 'http://127.0.0.1:18990/',
      username: 'admin',
      password: 'admin-password',
    });

    expect(account.gatewayUrl).toBe('http://127.0.0.1:18990');
    const loginBody = JSON.parse(String(calls[0]!.init?.body));
    expect(loginBody.username).toBe('admin');
    expect(loginBody.password).toBe('admin-password');
    expect(loginBody.platform).toBe('desktop');
    expect(loginBody.clientKind).toBe('mac');

    const agents = await bridge.rpc<Array<{ id: string }>>('listAgents');
    expect(agents).toEqual([{ id: 'main', name: 'Main' }]);

    const rpcHeaders = calls[1]!.init?.headers as Record<string, string>;
    expect(rpcHeaders.Authorization).toBe(`Bearer ${'A'.repeat(43)}`);
    expect(rpcHeaders['x-sand-slim-avatars']).toBe('1');

    const resolved = await bridge.resolveAssetRequest(`rokbot-host://${account.id}/avatars/main?v=2`);
    expect(resolved).toEqual({
      targetUrl: 'http://127.0.0.1:18990/avatars/main?v=2',
      token: 'A'.repeat(43),
    });
  });

  it('streams SSE events and sends Last-Event-ID on reconnect', async () => {
    const store = await makeStore();
    await store.upsertAccount({
      gatewayUrl: 'http://127.0.0.1:18990',
      deviceId: 'dev-1',
      clientDeviceId: 'cli-1',
      token: 'B'.repeat(43),
      label: 'Local',
    });

    let attempt = 0;
    const seenLastIds: Array<string | undefined> = [];
    const received: unknown[] = [];

    const mockFetch: typeof fetch = async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenLastIds.push(headers['Last-Event-ID']);
      attempt += 1;
      const encoder = new TextEncoder();

      if (attempt === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('retry: 10\nid: evt-1\ndata: {"channel":"agents","payload":{"ok":1}}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('id: evt-2\ndata: {"channel":"transcript","payload":{"ok":2}}\n\n'));
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };

    const bridge = new HostBridge({
      store,
      platform: 'linux',
      clientDeviceId: 'cli-1',
      fetchImpl: mockFetch,
      sleepFn: async () => {},
      onEvent: (_stream, ev) => {
        received.push(ev);
        if (received.length >= 2) {
          bridge.stopAllStreams();
        }
      },
    });

    bridge.ensureStream('events', ['agents', 'transcript']);
    await new Promise((r) => setTimeout(r, 80));

    expect(received).toHaveLength(2);
    expect(seenLastIds[0]).toBeUndefined();
    expect(seenLastIds[1]).toBe('evt-1');
  });

  it('throws a real Error instance with status and body on failed RPC calls', async () => {
    const store = await makeStore();
    await store.upsertAccount({
      gatewayUrl: 'http://127.0.0.1:18990',
      deviceId: 'dev-1',
      clientDeviceId: 'cli-1',
      token: 'B'.repeat(43),
      label: 'Local',
    });

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: 'Forbidden tool call' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    let caught: unknown;
    try {
      await bridge.rpc('sendPrompt', {});
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('Forbidden tool call');
    expect((caught as { status: number }).status).toBe(403);
    expect((caught as { body: { error: string } }).body).toEqual({ error: 'Forbidden tool call' });
  });

  it('resolves /vnc/... paths against active gatewayUrl without exposing Bearer token and rejects traversal/non-VNC paths', async () => {
    expect(IPC.HOST_RESOLVE_VNC_URL).toBe('host:resolveVncUrl');
    const store = await makeStore();
    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-1',
    });

    await expect(bridge.resolveVncUrl('/vnc/desktop/vnc.html?ticket=t-1')).rejects.toThrow(/Not paired/);

    await store.upsertAccount({
      gatewayUrl: 'https://host.example.com:8443',
      deviceId: 'dev-1',
      clientDeviceId: 'cli-1',
      token: 'SECRET_BEARER_TOKEN_SHOULD_NEVER_APPEAR',
      label: 'Cloud Host',
    });

    const vncPath = '/vnc/desktop/vnc.html?path=vnc%2Fdesktop%2Fwebsockify%3Fticket%3Dt-123&autoconnect=1&resize=remote';
    const resolved = await bridge.resolveVncUrl(vncPath);
    expect(resolved).toBe(
      'https://host.example.com:8443/vnc/desktop/vnc.html?path=vnc%2Fdesktop%2Fwebsockify%3Fticket%3Dt-123&autoconnect=1&resize=remote',
    );
    expect(resolved).not.toContain('SECRET_BEARER_TOKEN');

    const forkResolved = await bridge.resolveVncUrl('/vnc/fork/vnc.html?ticket=fork-99');
    expect(forkResolved).toBe('https://host.example.com:8443/vnc/fork/vnc.html?ticket=fork-99');

    // When Tailcat local proxy is active, resolveVncUrl routes through the Tailcat base URL
    const tailcatBridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      getTailcatBaseUrl: () => 'http://127.0.0.1:45678',
    });
    const tailcatVnc = await tailcatBridge.resolveVncUrl('/vnc/fork/vnc.html?ticket=fork-tc&token=11');
    expect(tailcatVnc).toBe('http://127.0.0.1:45678/vnc/fork/vnc.html?ticket=fork-tc&token=11&encrypt=0');

    await expect(bridge.resolveVncUrl('/api/listAgents')).rejects.toThrow(/Invalid VNC path/);
    await expect(bridge.resolveVncUrl('/vnc/desktop/../../etc/passwd')).rejects.toThrow(/Invalid VNC path/);
    await expect(bridge.resolveVncUrl('/vnc/desktop/%2e%2e/secret')).rejects.toThrow(/Invalid VNC path/);
    await expect(bridge.resolveVncUrl('/vnc/desktop\\..\\secret')).rejects.toThrow(/Invalid VNC path/);
    await expect(bridge.resolveVncUrl('//evil.com/vnc/desktop/vnc.html')).rejects.toThrow(/Invalid VNC path/);
    await expect(bridge.resolveVncUrl('https://evil.com/vnc/desktop/vnc.html')).rejects.toThrow(/Invalid VNC path/);
  });

  it('classifies private/loopback/internal origins and preserves reachable gatewayUrl behind FRP/reverse proxies', () => {
    expect(isPrivateOrLoopbackOrigin('http://192.168.1.5:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://10.0.0.1:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://172.17.0.2:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://100.64.0.1:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://169.254.1.1:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://127.0.0.1:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://[::1]:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://[::ffff:192.168.1.5]:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://[::ffff:c0a8:0105]:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://[fd00::1]:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://[fe80::1]:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://rokbot:18990')).toBe(true);
    expect(isPrivateOrLoopbackOrigin('http://nas.local:18990')).toBe(true);

    expect(isPrivateOrLoopbackOrigin('https://frp.example.com')).toBe(false);
    expect(isPrivateOrLoopbackOrigin('http://172.32.0.1:18990')).toBe(false);
    expect(isPrivateOrLoopbackOrigin('http://8.8.8.8:18990')).toBe(false);
    expect(isPrivateOrLoopbackOrigin('http://[2001:4860:4860::8888]:18990')).toBe(false);

    expect(resolveCanonicalDesktopGatewayUrl('http://frp.example.com:18990/', 'http://192.168.1.5:18990')).toBe(
      'http://frp.example.com:18990',
    );
    expect(resolveCanonicalDesktopGatewayUrl('https://frp.example.com/', 'http://192.168.1.5:18990')).toBe(
      'https://frp.example.com',
    );
    expect(resolveCanonicalDesktopGatewayUrl('https://frp.example.com', 'http://172.17.0.2:18990')).toBe(
      'https://frp.example.com',
    );
    expect(resolveCanonicalDesktopGatewayUrl('https://frp.example.com', 'http://rokbot:18990')).toBe(
      'https://frp.example.com',
    );
    expect(resolveCanonicalDesktopGatewayUrl('http://192.168.1.10:18990', 'http://172.17.0.2:18990')).toBe(
      'http://192.168.1.10:18990',
    );
    expect(resolveCanonicalDesktopGatewayUrl('http://192.168.1.10:18990', 'http://127.0.0.1:18990')).toBe(
      'http://192.168.1.10:18990',
    );
    expect(resolveCanonicalDesktopGatewayUrl('https://frp.example.com', 'http://frp.example.com')).toBe(
      'https://frp.example.com',
    );
    expect(resolveCanonicalDesktopGatewayUrl('http://frp.example.com:18990', 'https://frp.example.com/')).toBe(
      'https://frp.example.com',
    );
    // Tailcat entry without explicit publicServer preserves existing non-loopback acceptance
    expect(
      resolveCanonicalDesktopGatewayUrl('http://127.0.0.1:45678', 'http://192.168.1.5:18990', {
        isTailcatEntry: true,
        hasExplicitPublicServer: false,
      }),
    ).toBe('http://192.168.1.5:18990');
    expect(
      resolveCanonicalDesktopGatewayUrl('http://127.0.0.1:45678', 'http://127.0.0.1:18990', {
        isTailcatEntry: true,
        hasExplicitPublicServer: false,
      }),
    ).toBe('http://127.0.0.1:45678');
  });

  it('preserves FRP public gatewayUrl in bridge.pair() when /connect/login reports a private LAN IP', async () => {
    const store = await makeStore();
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/connect/login')) {
        return new Response(
          JSON.stringify({
            deviceId: 'dev-frp-1',
            token: 'C'.repeat(43),
            gatewayUrl: 'http://192.168.1.50:18990',
            user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    };

    const bridge = new HostBridge({
      store,
      platform: 'linux',
      clientDeviceId: 'desktop-frp-id',
      fetchImpl: mockFetch,
    });

    const account = await bridge.pair({
      gatewayUrl: 'https://frp.example.com/',
      username: 'admin',
      password: 'admin-password',
    });

    expect(account.gatewayUrl).toBe('https://frp.example.com');
  });
});
