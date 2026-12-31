import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { TailcatManager } from '../src/main/tailcat.js';

const tempDirs: string[] = [];

async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeStore(): Promise<CredentialStore> {
  const dir = await makeTmp('rokbot-tc-store-');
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

const VALID_LINK_A = 'tailcat://connect/tcABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789?port=8000';
const VALID_LINK_B = 'tailcat://connect/tcZYXWVUTSRQPONMLKJIHGFEDCBA9876543210?port=8000';

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('TailcatManager peer readiness & unhealthy notifications', () => {
  it('stays in starting (getLocalBaseUrl === null) while helper reports connecting/unknown and promotes on /health OK', async () => {
    const dir = await makeTmp('rokbot-tc-connect-');
    const fakeBin = path.join(dir, 'fake-tailcat');
    await fs.writeFile(
      fakeBin,
      [
        '#!/bin/sh',
        'read line',
        'printf \'{"ready":true,"identity":{"k":"v"},"status":{"listening":true,"state":"connecting","path":"unknown","localURL":"http://127.0.0.1:45678"}}\\n\'',
        'sleep 3',
      ].join('\n'),
      { mode: 0o755 },
    );

    let resolveHealth!: (res: Response) => void;
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe('http://127.0.0.1:45678/health');
      return await new Promise<Response>((resolve) => {
        resolveHealth = resolve;
      });
    }) as unknown as typeof fetch;

    const onReady = vi.fn();
    const mgr = new TailcatManager({
      binaryPath: fakeBin,
      stateDir: dir,
      fetchImpl: fetchMock,
      onReady,
    });

    const syncPromise = mgr.syncAccount({ tailcatLink: VALID_LINK_A, preferTailcat: true }, { waitForReadyMs: 3_000 });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1), { timeout: 3_000 });

    // While peer is still connecting, Tailcat must NOT hijack requests or display path="unknown".
    expect(mgr.getStatus().state).toBe('starting');
    expect(mgr.getStatus().path).toBeNull();
    expect(mgr.getLocalBaseUrl()).toBeNull();
    expect(onReady).not.toHaveBeenCalled();

    // Once /health answers with HTTP 200, promote immediately to running.
    resolveHealth(new Response('{"ok":true}', { status: 200 }));
    const st = await syncPromise;
    expect(st.state).toBe('running');
    expect(mgr.getLocalBaseUrl()).toBe('http://127.0.0.1:45678');
    expect(onReady).toHaveBeenCalledWith('http://127.0.0.1:45678');

    await mgr.stop();
  });

  it('promotes on status.state=ready, normalizes unknown path, notifies unhealthy on failure, and demotes on reportTransportFailure', async () => {
    const dir = await makeTmp('rokbot-tc-demote-');
    const fakeBin = path.join(dir, 'fake-tailcat');
    await fs.writeFile(
      fakeBin,
      [
        '#!/bin/sh',
        'read line',
        'printf \'{"ready":true,"status":{"listening":true,"state":"connecting","path":"unknown","localURL":"http://127.0.0.1:45679"}}\\n\'',
        'sleep 0.1',
        'printf \'{"status":{"listening":true,"state":"ready","path":"direct","localURL":"http://127.0.0.1:45679"}}\\n\'',
        'sleep 3',
      ].join('\n'),
      { mode: 0o755 },
    );

    const unhealthy = vi.fn();
    const mgr = new TailcatManager({
      binaryPath: fakeBin,
      stateDir: dir,
      fetchImpl: vi.fn(async () => new Response('fail', { status: 503 })) as unknown as typeof fetch,
      onTunnelUnhealthy: unhealthy,
    });

    const st = await mgr.syncAccount({ tailcatLink: VALID_LINK_A, preferTailcat: true }, { waitForReadyMs: 1_500 });
    expect(st.state).toBe('running');
    expect(st.path).toBe('direct');
    expect(mgr.getLocalBaseUrl()).toBe('http://127.0.0.1:45679');

    // Transport failure immediately demotes running tunnel so traffic routes Direct.
    unhealthy.mockClear();
    mgr.reportTransportFailure('Tailcat request timed out after 2500ms');
    expect(mgr.getStatus().state).toBe('error');
    expect(mgr.getStatus().path).toBeNull();
    expect(mgr.getLocalBaseUrl()).toBeNull();
    expect(unhealthy).toHaveBeenCalledTimes(1);
    expect(unhealthy).toHaveBeenCalledWith('Tailcat request timed out after 2500ms');

    await mgr.stop();
  });

  it('transitions to error and fires onTunnelUnhealthy when helper reports connecting error', async () => {
    const dir = await makeTmp('rokbot-tc-err-');
    const fakeBin = path.join(dir, 'fake-tailcat');
    await fs.writeFile(
      fakeBin,
      [
        '#!/bin/sh',
        'read line',
        'printf \'{"ready":true,"status":{"listening":true,"state":"connecting","path":"unknown","localURL":"http://127.0.0.1:45680"}}\\n\'',
        'sleep 0.05',
        'printf \'{"status":{"listening":true,"state":"connecting","path":"unknown","error":"relay EOF","localURL":"http://127.0.0.1:45680"}}\\n\'',
        'sleep 3',
      ].join('\n'),
      { mode: 0o755 },
    );

    const unhealthy = vi.fn();
    const mgr = new TailcatManager({
      binaryPath: fakeBin,
      stateDir: dir,
      fetchImpl: vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch,
      onTunnelUnhealthy: unhealthy,
    });

    const st = await mgr.syncAccount({ tailcatLink: VALID_LINK_A, preferTailcat: true }, { waitForReadyMs: 1_500 });
    expect(st.state).toBe('error');
    expect(st.error).toBe('relay EOF');
    expect(mgr.getLocalBaseUrl()).toBeNull();
    expect(unhealthy).toHaveBeenCalledWith('relay EOF');

    await mgr.stop();
  });
});

describe('HostBridge Tailcat link refresh & fast direct failover', () => {
  it('discoverTailcatLink({ force: true }) updates stale cached link and clears when disabled on Host', async () => {
    const store = await makeStore();
    const account = await store.upsertAccount({
      gatewayUrl: 'https://prokbot.cosfoc.com',
      deviceId: 'dev-1',
      clientDeviceId: 'cli-1',
      token: 'T'.repeat(43),
      label: 'Admin',
      tailcatLink: VALID_LINK_A,
      preferTailcat: true,
    });

    let mode: 'new-link' | 'disabled' = 'new-link';
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe('https://prokbot.cosfoc.com/connect/status');
      if (mode === 'new-link') {
        return new Response(
          JSON.stringify({ tailcat: { enabled: true, link: VALID_LINK_B } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ tailcat: { enabled: false, link: null } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: fetchMock,
    });

    // Without force, returns cached link without network call.
    expect(await bridge.discoverTailcatLink()).toBe(VALID_LINK_A);
    expect(fetchMock).not.toHaveBeenCalled();

    // With force, updates stale link in CredentialStore.
    expect(await bridge.discoverTailcatLink({ force: true })).toBe(VALID_LINK_B);
    expect((await store.getActiveAccount())?.tailcatLink).toBe(VALID_LINK_B);
    expect((await store.getActiveAccount())?.id).toBe(account.id);

    // When Host reports tailcat.enabled === false, clears cached link.
    mode = 'disabled';
    expect(await bridge.discoverTailcatLink({ force: true })).toBeNull();
    expect((await store.getActiveAccount())?.tailcatLink).toBeUndefined();
  });

  it('fails over GET requests and diagnostics SSE probe from hung Tailcat to direct within sub-timeout', async () => {
    const store = await makeStore();
    await store.upsertAccount({
      gatewayUrl: 'https://prokbot.cosfoc.com',
      deviceId: 'dev-1',
      clientDeviceId: 'cli-1',
      token: 'T'.repeat(43),
      label: 'Admin',
      tailcatLink: VALID_LINK_A,
      preferTailcat: true,
    });

    let tcActive = true;
    const onFailure = vi.fn(() => {
      tcActive = false;
    });
    const seenUrls: string[] = [];

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      seenUrls.push(s);
      // Simulate unconnected Tailcat hanging until aborted
      if (s.startsWith('http://127.0.0.1:49999')) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (s.endsWith('/local/speedtest/ping')) {
        return new Response(JSON.stringify({ ok: true, at: Date.now() }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (s.endsWith('/events')) {
        return new Response(':ping\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (s.endsWith('/local/voice/status')) {
        return new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (s.includes('/local/speedtest/download')) {
        return new Response('ok', {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream', 'x-rokbot-speedtest-bytes': '1024' },
        });
      }
      if (s.endsWith('/local/speedtest/upload')) {
        return new Response(JSON.stringify({ bytes: 1024, ms: 5 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: fetchMock,
      getTailcatBaseUrl: () => (tcActive ? 'http://127.0.0.1:49999' : null),
      getTailcatStatus: () => ({
        enabled: true,
        state: tcActive ? 'running' : 'error',
        path: null,
      }),
      onTailcatTransportFailure: onFailure,
    });

    const diag = await bridge.runNetworkDiagnostics();
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(diag.ok).toBe(true);
    expect(diag.categories.api.ok).toBe(true);
    expect(diag.categories.sse.ok).toBe(true);
    expect(diag.categories.voiceWs.ok).toBe(true);
    expect(diag.categories.latency.ok).toBe(true);
    expect(diag.categories.latency.route).toBe('direct');
    expect(seenUrls[0]).toBe('http://127.0.0.1:49999/local/speedtest/ping');
    expect(seenUrls[1]).toBe('https://prokbot.cosfoc.com/local/speedtest/ping');
  });

  it('reports route as direct when tailcatLink exists but tunnel is not running', async () => {
    const store = await makeStore();
    await store.upsertAccount({
      gatewayUrl: 'https://prokbot.cosfoc.com',
      deviceId: 'dev-1',
      clientDeviceId: 'cli-1',
      token: 'T'.repeat(43),
      label: 'Admin',
      tailcatLink: VALID_LINK_A,
      preferTailcat: true,
    });

    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.endsWith('/events')) {
        return new Response(':ping\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({ ok: true, available: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: fetchMock,
      getTailcatBaseUrl: () => null,
      getTailcatStatus: () => ({ enabled: true, state: 'starting', path: 'unknown' }),
    });

    const diag = await bridge.runNetworkDiagnostics();
    expect(diag.ok).toBe(true);
    expect(diag.categories.latency.route).toBe('direct');
    expect(diag.categories.latency.detail).not.toContain('/unknown');
  });
});
