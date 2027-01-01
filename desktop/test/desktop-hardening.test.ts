import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { handleCanvasProtocolRequest, parseCanvasUrl } from '../src/main/canvas-protocol.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { parseDeepLink } from '../src/main/deep-link.js';
import { DesktopRuntimeSettingsStore } from '../src/main/desktop-settings.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { executeLocalCommand, SensitivePathError } from '../src/main/local-exec.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';
import { NotificationDecider, playSoundNative, type SpawnLike } from '../src/main/notifications.js';
import { resolveUnpackedSoundAssetPath } from '../src/main/sound-assets.js';
import { serializeRpcFailure, unwrapIpcEnvelope } from '../src/shared/ipc-envelope.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeCredStore(): Promise<CredentialStore> {
  const dir = await makeTempDir('rokbot-hardening-creds-');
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

describe('Desktop Hardening & Parity Fixes', () => {
  it('preserves HTTP status and response body across IPC RPC envelope serialization', () => {
    const err = Object.assign(new Error('HTTP 403: Step-up required'), {
      status: 403,
      body: { code: 'STEP_UP_REQUIRED', retryable: false },
    });
    const serialized = serializeRpcFailure(err);
    expect(serialized).toEqual({
      ok: false,
      error: {
        status: 403,
        message: 'HTTP 403: Step-up required',
        body: { code: 'STEP_UP_REQUIRED', retryable: false },
      },
    });

    let caught: (Error & { status?: number; body?: unknown }) | null = null;
    try {
      unwrapIpcEnvelope(serialized);
    } catch (e) {
      caught = e as Error & { status?: number; body?: unknown };
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.status).toBe(403);
    expect(caught?.message).toBe('HTTP 403: Step-up required');
    expect(caught?.body).toEqual({ code: 'STEP_UP_REQUIRED', retryable: false });

    expect(unwrapIpcEnvelope({ ok: true, value: { id: 'ok' } })).toEqual({ id: 'ok' });
    expect(unwrapIpcEnvelope({ plain: 42 })).toEqual({ plain: 42 });
  });

  it('rejects protocol-relative // paths in HostBridge request() and resolveAssetRequest()', async () => {
    const store = await makeCredStore();
    const fetchCalls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchCalls.push(url);
      if (url.endsWith('/connect/login')) {
        return new Response(
          JSON.stringify({
            deviceId: 'dev-1',
            token: 'tok-secret-123456',
            gatewayUrl: 'http://127.0.0.1:18990',
            user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200 });
    };

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'desktop-dev-1',
      fetchImpl: mockFetch,
    });
    const acc = await bridge.pair({ gatewayUrl: 'http://127.0.0.1:18990', username: 'admin', password: 'pw' });

    await expect(bridge.request({ method: 'GET', path: '//evil.example/steal' })).rejects.toThrow();
    await expect(bridge.request({ method: 'GET', path: '/\\evil.example/steal' })).rejects.toThrow();
    expect(await bridge.resolveAssetRequest(`rokbot-host://${acc.id}//evil.example/steal`)).toBeNull();
    expect(await bridge.resolveAssetRequest(`rokbot-host://${acc.id}/\\evil.example/steal`)).toBeNull();
    expect(fetchCalls.filter((u) => u.includes('evil.example'))).toEqual([]);
  });

  it('recovers stopped SSE stream cleanly via ensureStream() and updates x-rokbot-foreground dynamically', async () => {
    const store = await makeCredStore();
    const streamHeaders: string[] = [];
    let attempt = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/connect/login')) {
        return new Response(
          JSON.stringify({
            deviceId: 'dev-1',
            token: 'tok-123',
            gatewayUrl: 'http://127.0.0.1:18990',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/notifications/events')) {
        attempt += 1;
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        streamHeaders.push(hdrs['x-rokbot-foreground'] ?? 'missing');
        if (attempt === 1) {
          return new Response('Unauthorized', { status: 401 });
        }
        return new Response('id: 1\ndata: {"type":"ping"}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (url.endsWith('/connect/status')) {
        return attempt === 1
          ? new Response('Unauthorized', { status: 401 })
          : new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'desktop-dev-1',
      fetchImpl: mockFetch,
      sleepFn: async () => new Promise(() => {}),
    });
    await bridge.pair({ gatewayUrl: 'http://127.0.0.1:18990', password: 'pw' });
    bridge.setForeground(true);
    bridge.ensureStream('notifications');
    await new Promise((r) => setTimeout(r, 25));
    expect(streamHeaders[0]).toBe('1');

    // After 401 stops the stream, ensureStream('notifications') restarts it with updated foreground header
    bridge.setForeground(false);
    bridge.ensureStream('notifications');
    await new Promise((r) => setTimeout(r, 25));
    expect(streamHeaders[streamHeaders.length - 1]).toBe('0');
    bridge.stopAllStreams();
  });

  it('rewrites ASAR paths for sound assets and falls back when native player exits non-zero', async () => {
    const asarDir = path.join('/Applications/RokBot.app/Contents/Resources', 'app.asar', 'assets', 'sounds');
    const resolved = resolveUnpackedSoundAssetPath(asarDir, 'ping-1-open-blip');
    expect(resolved).toContain(`app.asar.unpacked${path.sep}assets${path.sep}sounds${path.sep}ping-1-open-blip.wav`);

    const dir = await makeTempDir('rokbot-sound-fail-');
    await fs.writeFile(path.join(dir, 'ping-2-tick.wav'), Buffer.from('RIFF'));

    const failingSpawn: SpawnLike = (() => {
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = () => {};
      queueMicrotask(() => {
        child.emit('spawn');
        child.emit('exit', 1);
      });
      return child as unknown as ReturnType<SpawnLike>;
    }) as unknown as SpawnLike;

    const ok = await playSoundNative(dir, 'ping-2-tick', 'darwin', failingSpawn);
    expect(ok).toBe(false);
  });

  it('blocks sensitive paths across relative, $HOME, and shell operator forms in local-exec', async () => {
    const dir = await makeTempDir('rokbot-local-exec-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(dir, 'perms'),
      defaultPermission: 'always',
    });

    await expect(
      executeLocalCommand({ command: 'cat', args: ['./.ssh/id_rsa'], cwd: os.homedir() }, { permissionStore: permStore }),
    ).rejects.toBeInstanceOf(SensitivePathError);

    await expect(
      executeLocalCommand({ command: 'sh', args: ['-c', 'cat $HOME/.aws/credentials'], cwd: dir }, { permissionStore: permStore }),
    ).rejects.toBeInstanceOf(SensitivePathError);

    await expect(
      executeLocalCommand({ command: 'sh', args: ['-c', 'echo ok;head -n 1 ~/.gnupg/secring.gpg'], cwd: dir }, { permissionStore: permStore }),
    ).rejects.toBeInstanceOf(SensitivePathError);
  });

  it('handles uppercase agent/canvas IDs and malformed percent encoding safely', async () => {
    const upperAgent = parseDeepLink('rokbot-local://agent/Agent_Alpha.1');
    expect(upperAgent).toEqual({ kind: 'agent', agentId: 'Agent_Alpha.1' });

    expect(parseDeepLink('rokbot-local://agent/%E0%A4%A')).toBeNull();
    expect(parseDeepLink('rokbot-local://connect?url=%E0%A4%A')).toBeNull();

    const parsedCanvas = parseCanvasUrl('rokbot-canvas://app/My_Canvas.v2/frame');
    expect(parsedCanvas).toEqual({ agentId: 'app', canvasId: 'My_Canvas.v2', assetPath: 'frame' });

    const store = await makeCredStore();
    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'dev-1',
    });
    const badCanvasId = await handleCanvasProtocolRequest('rokbot-canvas://app/%E0%A4%A', { hostBridge: bridge });
    expect(badCanvasId.status).toBe(403);
    const badPctAsset = await handleCanvasProtocolRequest('rokbot-canvas://app/My_Canvas/%E0%A4%A', { hostBridge: bridge });
    expect(badPctAsset.status).toBe(404);
  });

  it('supports host activity/viewed fields, messageId dedupe, and themeSource persistence', async () => {
    const decider = new NotificationDecider({
      prefs: { enabled: true, playSound: true, sound: 'ping-1-open-blip', frequency: 'every-reply' },
    });
    decider.setWindowFocused(false);

    const first = decider.decide({
      kind: 'notification',
      agentId: 'Bot_1',
      messageId: 'msg-dedupe-1',
      title: 'Bot 1',
      body: 'Hello',
    });
    const dup = decider.decide({
      kind: 'notification',
      agentId: 'Bot_1',
      messageId: 'msg-dedupe-1',
      title: 'Bot 1',
      body: 'Hello',
    });
    expect(first).not.toBeNull();
    expect(dup).toBeNull();

    const syncDone = decider.evaluateHostEvent('events', {
      channel: 'agents',
      payload: {
        agents: [
          { id: 'Bot_1', name: 'Bot 1', isRunning: true, lastActivityAt: 1000, lastViewedAt: 500 },
        ],
      },
    });
    expect(syncDone).toEqual([]);

    const completed = decider.evaluateHostEvent('events', {
      channel: 'agents',
      payload: {
        agents: [
          { id: 'Bot_1', name: 'Bot 1', isRunning: false, lastActivityAt: 2000, lastViewedAt: 500 },
        ],
      },
    });
    expect(completed.length).toBe(1);
    expect(completed[0]?.kind).toBe('agent-done');

    const settingsDir = await makeTempDir('rokbot-rt-settings-');
    const settingsPath = path.join(settingsDir, 'desktop-settings.json');
    const rt = new DesktopRuntimeSettingsStore(settingsPath);
    await rt.setThemeSource('dark');
    const reloaded = new DesktopRuntimeSettingsStore(settingsPath);
    expect(reloaded.getThemeSource()).toBe('dark');
  });

  it('serves /frame canvases with ?theme=dark hint and strict CSP', async () => {
    const parsedFrame = parseCanvasUrl('rokbot-canvas://app/My_Canvas.v2/frame?theme=dark');
    expect(parsedFrame).toEqual({
      agentId: 'app',
      canvasId: 'My_Canvas.v2',
      assetPath: 'frame',
      theme: 'dark',
    });

    const store = await makeCredStore();
    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'dev-1',
    });
    const reqPaths: string[] = [];
    (bridge as unknown as { request: (opts: { path: string }) => Promise<{ status: number; body: unknown }> }).request =
      async (opts) => {
        reqPaths.push(opts.path);
        if (opts.path.startsWith('/local/canvases/')) {
          return {
            status: 200,
            body: { canvas: { id: 'My_Canvas.v2', html: '<html><body><h1>Hello</h1></body></html>' } },
          };
        }
        return { status: 404, body: null };
      };

    const res = await handleCanvasProtocolRequest('rokbot-canvas://app/My_Canvas.v2/frame?theme=dark', {
      hostBridge: bridge,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toContain("connect-src 'none'");
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const html = await res.text();
    expect(html).toContain('data-theme="dark"');
    expect(html).toContain('color-scheme:dark');
    expect(reqPaths).toContain('/local/canvases/My_Canvas.v2');
  });

  it('parses rokbot:// oauth/callback and template/import deep links safely', () => {
    expect(
      parseDeepLink('rokbot://oauth/callback?state=st-1&code=cd-2&connectorId=notion&status=success'),
    ).toEqual({
      kind: 'oauth-callback',
      state: 'st-1',
      code: 'cd-2',
      connectorId: 'notion',
      status: 'success',
    });
    expect(parseDeepLink('rokbot-local://template/import?id=tpl-9&token=tok-xyz')).toEqual({
      kind: 'template-import',
      id: 'tpl-9',
      token: 'tok-xyz',
    });
    expect(parseDeepLink('rokbot://template/import?url=javascript:alert(1)')).toBeNull();
  });
});
