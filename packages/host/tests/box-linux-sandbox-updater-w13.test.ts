import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxdClient, BoxManager } from '../src/box/client.js';
import { VncSessions } from '../src/box/client/vnc.js';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { createLinuxDriver } from '../src/box/os-drivers/linux.js';
import type { PlatformContext } from '../src/box/os-drivers/platform.js';
import { classifyShellCommandSafety } from '../src/box/os-sandbox.js';
import { BoxUpdaterService, fetchUpstreamImageDigest } from '../src/box/updater.js';
import { MAX_DOCKER_RESPONSE_BYTES, requestDockerSocket } from '../src/box/updater/docker.js';
import { EventBus } from '../src/events/bus.js';
import type { HostUpdatesService } from '../src/server/updates.js';
import { HostDatabase } from '../src/storage/db.js';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const LOOPBACK_DNS = async () => [{ address: '127.0.0.1', family: 4 }];
const METADATA_DNS = async () => [{ address: '169.254.169.254', family: 4 }];

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('W13 linux spawn error safety, os-sandbox hardening, updater bounds/SSRF, and box/vnc caches', () => {
  it('handles child spawn errors cleanly in Linux launchApp and openUrl without crashing Host', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w13-linux-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const ctx: PlatformContext = {
      env: { ...process.env, PATH: tmpDir },
      runner: async () => ({ stdout: '', stderr: '' }),
      commandExists: (cmd) => cmd === 'chromium',
      isMocked: true,
      readFileAsync: async (p) => await fs.promises.readFile(p),
      getCapabilities: () => ({
        available: true,
        backend: 'x11',
        display: ':0',
        inputEngine: 'x11-xdotool',
        hasXdgOpen: true,
      }),
    };
    const driver = createLinuxDriver(ctx, {});

    await expect(
      driver.launchApp('/nonexistent/rokbot-missing-app-bin', ['--flag'], {}),
    ).rejects.toThrow(/ENOENT/);

    await expect(driver.openUrl('https://example.com', ctx.getCapabilities(true))).rejects.toThrow(/ENOENT/);

    const fallbackCtx: PlatformContext = {
      ...ctx,
      getCapabilities: () => ({
        available: true,
        backend: 'x11',
        display: ':0',
        inputEngine: 'x11-xdotool',
        hasXdgOpen: false,
      }),
    };
    const fallbackDriver = createLinuxDriver(fallbackCtx, {});
    await expect(
      fallbackDriver.openUrl('https://example.com', fallbackCtx.getCapabilities(true)),
    ).rejects.toThrow(/ENOENT/);

    // Verify HostLocalBoxClient converts driver launchApp failure into structured BoxdError(503, 'unavailable')
    const wsDir = path.join(tmpDir, 'ws');
    const homeDir = path.join(tmpDir, 'home');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const localClient = new HostLocalBoxClient({
      agentId: 'main',
      workspaceRoot: wsDir,
      agentHomeDir: homeDir,
      allowedRoots: [wsDir, homeDir],
      fullFs: false,
      guiEnabled: true,
      vncAvailable: false,
      blockedPaths: [],
      hostDataDir: tmpDir,
      osDriver: {
        platform: 'linux',
        hasTryCuaDriver: false,
        getCapabilities: () => fallbackCtx.getCapabilities(true),
        getDisplays: async () => [],
        getPermissions: async () => ({
          accessibility: 'granted',
          screenRecording: 'granted',
          platform: 'linux',
          canPrompt: false,
        }),
        screenshot: async () => {
          throw new Error('unused');
        },
        listWindows: async () => [],
        getActiveWindow: async () => null,
        focusWindow: async () => false,
        launchApp: (opts) => driver.launchApp(opts.path || opts.appName || '', opts.args ?? [], opts),
        getUiTree: async () => ({ appName: '', windowTitle: '', nodes: [] }),
        cropAndScaleImage: async () => {
          throw new Error('unused');
        },
        executeInput: async () => ({}),
        openUrl: (url) => driver.openUrl(url, ctx.getCapabilities(true)),
        clipboardGet: async () => ({ text: '' }),
        clipboardSet: async () => ({ ok: true }),
      },
    });
    await expect(
      localClient.windowAction('/v1/app/launch', { path: '/nonexistent/rokbot-missing-app-bin' }),
    ).rejects.toMatchObject({ status: 503, code: 'unavailable' });
  });

  it('blocks env command bypasses and find -fprint0/-fls in classifyShellCommandSafety', () => {
    expect(classifyShellCommandSafety('env python3 -c "print(1)"').readOnly).toBe(false);
    expect(classifyShellCommandSafety('env curl https://example.com').readOnly).toBe(false);
    expect(classifyShellCommandSafety('env').readOnly).toBe(false);
    expect(classifyShellCommandSafety('/usr/bin/env bash -c "id"').readOnly).toBe(false);
    expect(classifyShellCommandSafety('printenv PATH').readOnly).toBe(true);

    expect(classifyShellCommandSafety('find . -fprint0 /tmp/out').readOnly).toBe(false);
    expect(classifyShellCommandSafety('find . -fls /tmp/out').readOnly).toBe(false);
    expect(classifyShellCommandSafety('find . -name "*.ts" -type f').readOnly).toBe(true);
  });

  it('validates WWW-Authenticate realm SSRF/https, strips authHeader on cross-domain realms, and unrefs timers', async () => {
    const fetchCalls: Array<{ url: string; auth: string | null }> = [];
    const makeChallengeFetch = (realm: string, tokenDigest = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'): typeof fetch =>
      async (input, init) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get('authorization');
        fetchCalls.push({ url, auth });
        if (url.includes('/v2/')) {
          if (auth === 'Bearer tok-ok') {
            return new Response('', { status: 200, headers: { 'docker-content-digest': tokenDigest } });
          }
          return new Response('', {
            status: 401,
            headers: {
              'www-authenticate': `Bearer realm="${realm}",service="ghcr.io",scope="repository:rokbot/box:pull"`,
            },
          });
        }
        return new Response(JSON.stringify({ token: 'tok-ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

    // 1. Private/metadata/loopback realms blocked before any token fetch
    for (const badRealm of [
      'http://127.0.0.1:8080/token',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/token',
      'https://metadata.google.internal/token',
      'http://ghcr.io/token', // http: rejected when registryBaseOverride is not local
    ]) {
      fetchCalls.length = 0;
      await expect(
        fetchUpstreamImageDigest('ghcr.io/rokbot/box:latest', makeChallengeFetch(badRealm), {
          authHeader: 'Basic secret-cred',
          lookupFn: PUBLIC_DNS,
        }),
      ).rejects.toThrow();
      expect(fetchCalls).toHaveLength(1);
    }

    // 2. DNS rebinding to loopback/metadata blocked
    fetchCalls.length = 0;
    await expect(
      fetchUpstreamImageDigest('ghcr.io/rokbot/box:latest', makeChallengeFetch('https://rebind.example/token'), {
        authHeader: 'Basic secret-cred',
        lookupFn: LOOPBACK_DNS,
      }),
    ).rejects.toThrow(/SSRF/i);
    expect(fetchCalls).toHaveLength(1);

    fetchCalls.length = 0;
    await expect(
      fetchUpstreamImageDigest('ghcr.io/rokbot/box:latest', makeChallengeFetch('https://rebind.example/token'), {
        authHeader: 'Basic secret-cred',
        lookupFn: METADATA_DNS,
      }),
    ).rejects.toThrow(/SSRF/i);
    expect(fetchCalls).toHaveLength(1);

    // 3. Cross-domain public https realm strips opts.authHeader
    fetchCalls.length = 0;
    await fetchUpstreamImageDigest('ghcr.io/rokbot/box:latest', makeChallengeFetch('https://other-auth.example/token'), {
      authHeader: 'Basic secret-cred',
      lookupFn: PUBLIC_DNS,
    });
    expect(fetchCalls[0]?.auth).toBe('Basic secret-cred');
    expect(fetchCalls[1]?.url).toContain('https://other-auth.example/token');
    expect(fetchCalls[1]?.auth).toBeNull();

    // 4. Matching domain/origin preserves opts.authHeader (same host & Docker Hub auth.docker.io)
    fetchCalls.length = 0;
    await fetchUpstreamImageDigest('ghcr.io/rokbot/box:latest', makeChallengeFetch('https://ghcr.io/token'), {
      authHeader: 'Basic secret-cred',
      lookupFn: PUBLIC_DNS,
    });
    expect(fetchCalls[1]?.auth).toBe('Basic secret-cred');

    fetchCalls.length = 0;
    await fetchUpstreamImageDigest('library/alpine:latest', makeChallengeFetch('https://auth.docker.io/token'), {
      authHeader: 'Basic docker-cred',
      lookupFn: PUBLIC_DNS,
    });
    expect(fetchCalls[1]?.auth).toBe('Basic docker-cred');

    // 5. Local registryBaseOverride allows local http://127.0.0.1 realm (same origin keeps authHeader, different port strips it), still blocks metadata
    fetchCalls.length = 0;
    await fetchUpstreamImageDigest(
      'rokbot/box:local',
      makeChallengeFetch('http://127.0.0.1:5000/token'),
      { registryBaseOverride: 'http://127.0.0.1:5000', authHeader: 'Basic local-cred' },
    );
    expect(fetchCalls[1]?.auth).toBe('Basic local-cred');

    fetchCalls.length = 0;
    await fetchUpstreamImageDigest(
      'rokbot/box:local',
      makeChallengeFetch('http://127.0.0.1:5001/token'),
      { registryBaseOverride: 'http://127.0.0.1:5000', authHeader: 'Basic local-cred' },
    );
    expect(fetchCalls[1]?.auth).toBeNull();

    await expect(
      fetchUpstreamImageDigest(
        'rokbot/box:local',
        makeChallengeFetch('http://169.254.169.254/token'),
        { registryBaseOverride: 'http://127.0.0.1:5000', authHeader: 'Basic local-cred' },
      ),
    ).rejects.toThrow(/SSRF/i);

    // 6. Verify timeout timers call .unref() in registry.ts and service.ts
    const unrefSpy = vi.fn();
    const origSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number) => {
      const handle = origSetTimeout(fn, ms);
      const origUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefSpy();
        return origUnref ? origUnref() : handle;
      };
      return handle;
    }) as typeof setTimeout);

    await fetchUpstreamImageDigest('ghcr.io/rokbot/box:latest', makeChallengeFetch('https://ghcr.io/token'), {
      lookupFn: PUBLIC_DNS,
    });
    expect(unrefSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w13-svc-'));
    const db = new HostDatabase(dbDir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dbDir, { recursive: true, force: true });
    });
    const bus = new EventBus(db);
    const boxManager = {
      getConfig: () => ({ mode: 'remote', remoteExecUrl: 'http://127.0.0.1:1337', remoteToken: 't' }),
      getDefaultEndpoint: () => ({ execBaseUrl: 'http://127.0.0.1:1337', token: 't' }),
    } as unknown as BoxManager;
    const updates = { getCachedManifest: () => null } as unknown as HostUpdatesService;
    const svc = new BoxUpdaterService(db, bus, boxManager, updates, {
      dockerSocketPath: path.join(dbDir, 'missing.sock'),
      fetchImpl: async () => new Response(JSON.stringify({ ready: true }), { status: 200 }),
    });
    const prevCount = unrefSpy.mock.calls.length;
    await svc.checkForUpdates({ refresh: true });
    expect(unrefSpy.mock.calls.length).toBeGreaterThan(prevCount);
  });

  it('bounds requestDockerSocket response chunks and stream-caps NDJSON pull lines in pullImage', async () => {
    expect(MAX_DOCKER_RESPONSE_BYTES).toBe(16 * 1024 * 1024);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w13-docker-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const sockPath = path.join(tmpDir, 'docker.sock');

    let pullMode: 'ok_large' | 'error_tail' | 'unbounded_line' = 'ok_large';
    const srv = http.createServer((req, res) => {
      if (req.url === '/oversize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('x'.repeat(2048));
        res.end('y'.repeat(2048));
        return;
      }
      if (req.url?.startsWith('/images/create')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (pullMode === 'unbounded_line') {
          res.end('a'.repeat(5000));
          return;
        }
        // Emit far more bytes than maxResponseBytes (e.g. > 64 KiB of NDJSON lines)
        for (let i = 0; i < 1000; i++) {
          res.write(`${JSON.stringify({ status: 'Downloading', id: `layer-${i}`, progress: 'x'.repeat(80) })}\n`);
        }
        if (pullMode === 'error_tail') {
          res.write(`${JSON.stringify({ errorDetail: { message: 'manifest unknown' }, error: 'manifest unknown' })}\n`);
        } else {
          res.write(`${JSON.stringify({ status: 'Status: Downloaded newer image' })}\n`);
        }
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(sockPath, r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

    // 1. Non-stream response exceeding maxResponseBytes rejects cleanly
    await expect(
      requestDockerSocket(sockPath, 'GET', '/oversize', { maxResponseBytes: 1024 }),
    ).rejects.toThrow(/exceeded 1024 bytes/i);

    // 2. rawStream handles > maxResponseBytes NDJSON stream cleanly and caps retained text
    pullMode = 'ok_large';
    const okPull = await requestDockerSocket(sockPath, 'POST', '/images/create?fromImage=alpine&tag=latest', {
      rawStream: true,
      maxResponseBytes: 4096,
    });
    expect(okPull.status).toBe(200);
    expect(Buffer.byteLength(okPull.text, 'utf8')).toBeLessThanOrEqual(4096);
    expect(okPull.text).toContain('Downloaded newer image');

    // 3. rawStream preserves NDJSON errorDetail even after large progress output
    pullMode = 'error_tail';
    const errPull = await requestDockerSocket(sockPath, 'POST', '/images/create?fromImage=alpine&tag=latest', {
      rawStream: true,
      maxResponseBytes: 4096,
    });
    expect(errPull.text).toContain('manifest unknown');

    // 4. Single giant NDJSON line without newlines is rejected cleanly
    pullMode = 'unbounded_line';
    await expect(
      requestDockerSocket(sockPath, 'POST', '/images/create?fromImage=alpine&tag=latest', {
        rawStream: true,
        maxResponseBytes: 4096,
      }),
    ).rejects.toThrow(/stream line exceeded/i);
  });

  it('reuses active VNC tickets (>15m remaining) and enforces 1024-entry LRU eviction', () => {
    const start = 1_700_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const vnc = new VncSessions();

    const t1 = vnc.issueVncTicket('main', 'desktop', '1', { userId: 'u1', deviceId: 'd1', boxId: 'b1' });
    // Still >15m remaining -> reuses exact ticket without extending expiry
    clock.mockReturnValue(start + 10 * 60_000);
    expect(vnc.issueVncTicket('main', 'desktop', '1', { userId: 'u1', deviceId: 'd1', boxId: 'b1' })).toBe(t1);
    // Different binding does not reuse t1
    const tDiff = vnc.issueVncTicket('main', 'desktop', '1', { userId: 'u2', deviceId: 'd1', boxId: 'b1' });
    expect(tDiff).not.toBe(t1);

    // At exactly 15m remaining (not > 15m), issues a fresh ticket
    clock.mockReturnValue(start + 15 * 60_000);
    const t2 = vnc.issueVncTicket('main', 'desktop', '1', { userId: 'u1', deviceId: 'd1', boxId: 'b1' });
    expect(t2).not.toBe(t1);

    // Original ticket t1 still expires at start + 30m (not extended on reuse)
    clock.mockReturnValue(start + 30 * 60_000);
    expect(vnc.validateVncTicket(t1)).toBeNull();
    expect(vnc.validateVncTicket(t2)).not.toBeNull();

    // LRU cap at 1024: validate t2 so it becomes most-recently-used, then insert 1024 distinct tickets
    clock.mockReturnValue(start + 30 * 60_000 + 1000);
    const vncCap = new VncSessions();
    const first = vncCap.issueVncTicket('agent-first', 'desktop', '1');
    const kept = vncCap.issueVncTicket('agent-kept', 'desktop', '1');
    for (let i = 0; i < 1022; i++) {
      vncCap.issueVncTicket(`agent-${i}`, 'desktop', '1');
    }
    // Touch `kept` via validateVncTicket so `first` is oldest
    expect(vncCap.validateVncTicket(kept)).not.toBeNull();
    // Adding 2 more tickets evicts `first` and `agent-0`, while keeping `kept`
    vncCap.issueVncTicket('agent-overflow-1', 'desktop', '1');
    vncCap.issueVncTicket('agent-overflow-2', 'desktop', '1');
    expect(vncCap.validateVncTicket(first)).toBeNull();
    expect(vncCap.validateVncTicket(kept)).not.toBeNull();
  });

  it('prevents fork_id collisions across two boxd instances on the same host with different ports', async () => {
    const startBoxdWithFork = async (label: string, token: string) => {
      let forkPort = 0;
      const forkSrv = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ protocol: 'rokbot-box/v1', ready: true, label: `${label}-fork` }));
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((r) => forkSrv.listen(0, '127.0.0.1', r));
      forkPort = (forkSrv.address() as { port: number }).port;

      const primarySrv = http.createServer((req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (u.pathname === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ protocol: 'rokbot-box/v1', ready: true, label }));
          return;
        }
        if (u.pathname === '/v1/forks' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ forks: [] }));
          return;
        }
        if (u.pathname === '/v1/forks' && req.method === 'POST') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 1,
              name: 'bot-a',
              port: forkPort,
              display: ':11',
              vncToken: '11',
              cwd: '/home/box/forks/1',
              gui: true,
              createdAtMs: Date.now(),
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((r) => primarySrv.listen(0, '127.0.0.1', r));
      const port = (primarySrv.address() as { port: number }).port;
      cleanups.push(async () => {
        await new Promise<void>((r) => forkSrv.close(() => r()));
        await new Promise<void>((r) => primarySrv.close(() => r()));
      });
      return {
        url: `http://127.0.0.1:${port}`,
        forkUrl: `http://127.0.0.1:${forkPort}`,
        token,
      };
    };

    const boxA = await startBoxdWithFork('box-a', 'shared-tok');
    const boxB = await startBoxdWithFork('box-b', 'shared-tok');

    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w13-fork-'));
    const db = new HostDatabase(dbDir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dbDir, { recursive: true, force: true });
    });

    const now = Date.now();
    db.insertUser({
      id: 'user-admin',
      username: 'admin',
      displayName: 'Admin',
      role: 'admin',
      passwordHash: 'x',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
    db.insertAgent({
      id: 'bot-a',
      ownerUserId: 'user-admin',
      name: 'BotA',
      title: 'BotA',
      description: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 0,
      avatarShape: 'circle',
      avatarColor: '#141414',
      avatarStyle: 'orb',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    });

    const boxes = new BoxManager(db, { boxMode: 'remote' });
    boxes.addRegisteredBox({
      id: 'box-a',
      name: 'SharedName',
      kind: 'remote',
      endpoint: { execUrl: boxA.url, token: boxA.token, privateNetwork: true },
      isDefault: true,
    });
    boxes.addRegisteredBox({
      id: 'box-b',
      name: 'SharedName',
      kind: 'remote',
      endpoint: { execUrl: boxB.url, token: boxB.token, privateNetwork: true },
      isDefault: false,
    });

    // Bind bot-a to box-a and ensure its fork
    boxes.setBotBinding('bot-a', 'box-a');
    await boxes.ensureBox('bot-a');
    const clientA = boxes.getClientForAgent('bot-a') as BoxdClient;
    expect(clientA).toBeInstanceOf(BoxdClient);
    expect(clientA.endpoint.execBaseUrl).toBe(boxA.forkUrl);

    // Simulate bot-a now resolving to box-b (same hostname 127.0.0.1, different port) WITHOUT clearing the boxes row
    const regState = db.getJsonScope<{ botBindings: Record<string, string> }>('box_registry', { botBindings: {} });
    db.setJsonScope('box_registry', { ...regState, botBindings: { ...regState.botBindings, 'bot-a': 'box-b' } });

    const clientB = boxes.getClientForAgent('bot-a') as BoxdClient;
    expect(clientB).toBeInstanceOf(BoxdClient);
    expect(clientB.endpoint.execBaseUrl).toBe(boxB.url);

    // Also across a fresh BoxManager restart reading persisted DB state
    const boxesRestarted = new BoxManager(db, { boxMode: 'remote' });
    const clientBRestarted = boxesRestarted.getClientForAgent('bot-a') as BoxdClient;
    expect(clientBRestarted).toBeInstanceOf(BoxdClient);
    expect(clientBRestarted.endpoint.execBaseUrl).toBe(boxB.url);

    // Direct synthetic row on same host with different primary port must not collide either
    db.db
      .prepare('UPDATE boxes SET exec_url = ?, fork_port = NULL, fork_id = 1 WHERE agent_id = ?')
      .run(boxA.url, 'bot-a');
    const clientBDirect = boxesRestarted.getClientForAgent('bot-a') as BoxdClient;
    expect(clientBDirect.endpoint.execBaseUrl).toBe(boxB.url);
  });
});
