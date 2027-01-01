import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyPasswordAsync } from '../src/auth/passwords.js';
import { AcpAgentConnection } from '../src/kernel/acp/client.js';
import { assertAcpPathAllowed } from '../src/kernel/acp/sandbox.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { LinkPreviewService } from '../src/server/link-preview.js';
import { resetForeverBox } from '../src/server/rpc/box.js';
import { setAgentAvatarBytes } from '../src/server/rpc/agents.js';
import { applyWebBundle } from '../src/server/updates/apply-web.js';
import { LiveAudioBuffer, pipeLiveAudioBufferToResponse } from '../src/server/voice/live-audio-stream.js';
import { encodePcm16ToWav } from '../src/server/voice-synthesis.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function buildTarGz(files: Array<{ name: string; content: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const file of files) {
    const content = Buffer.from(file.content, 'utf8');
    const header = Buffer.alloc(512, 0);
    Buffer.from(file.name, 'utf8').copy(header, 0, 0, 100);
    Buffer.from('0000644\0', 'ascii').copy(header, 100);
    Buffer.from('0000000\0', 'ascii').copy(header, 108);
    Buffer.from('0000000\0', 'ascii').copy(header, 116);
    Buffer.from(`${content.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124);
    Buffer.from(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 136);
    Buffer.from('        ', 'ascii').copy(header, 148);
    header[156] = '0'.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(header, 257);
    Buffer.from('00', 'ascii').copy(header, 263);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);
    blocks.push(header);
    if (content.length > 0) {
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
      content.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

async function startMockBoxdServer(opts: { label?: string; osName?: string } = {}) {
  const healthCalls: string[] = [];
  const srv = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith('/v1/health') || url.startsWith('/health')) {
      healthCalls.push(url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          ready: true,
          os: opts.osName ?? 'linux',
          arch: 'arm64',
          services: { window: { available: true } },
        }),
      );
      return;
    }
    if (url.startsWith('/v1/forks')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ forks: [] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    healthCalls,
    close: () => new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve()))),
  };
}

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(err instanceof Error ? err.message : String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe('Wave 47 P1 Fixes: ACP sibling exclusion, VNC ticket binding, member box isolation, async scrypt & zero sync fs/zlib hot paths', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootServer(envOverrides: Record<string, string | undefined> = {}) {
    const prevEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(envOverrides)) {
      prevEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w47-'));
    const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123',
    });
    await server.start(false);
    const adminSession = server.auth.login(
      { username: 'admin', password: 'admin-password-123', deviceName: 'AdminDesk', platform: 'desktop' },
      server.url,
    );
    const adminLoginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
    });
    const adminCookie = adminLoginRes.headers.get('set-cookie')!.split(';')[0]!;

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    return { dir, server, admin, adminToken: adminSession.token, adminDeviceId: adminSession.deviceId, adminCookie };
  }

  it('1. AcpAgentConnection excludes sibling agent directories while allowing currentAgentId', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w47-acp-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const agentsDir = path.join(dataDir, 'agents');
    const botAWorkspace = path.join(agentsDir, 'bot-a', 'workspace');
    const botBDir = path.join(agentsDir, 'bot-b');
    const botBFile = path.join(botBDir, 'secret.txt');
    fs.mkdirSync(botAWorkspace, { recursive: true });
    fs.mkdirSync(botBDir, { recursive: true });
    fs.writeFileSync(path.join(botAWorkspace, 'own.txt'), 'ok');
    fs.writeFileSync(botBFile, 'secret');

    const conn = new AcpAgentConnection({
      executable: process.execPath,
      cwd: botAWorkspace,
      allowedCwds: [agentsDir],
      hostDataDir: dataDir,
      agentsDir,
      currentAgentId: 'bot-a',
    });

    const blocked = (conn as unknown as { _blockedPaths: string[]; _allowedRoots: string[] })._blockedPaths;
    const allowed = (conn as unknown as { _allowedRoots: string[] })._allowedRoots;
    expect(blocked.some((p) => p.endsWith(`${path.sep}bot-b`))).toBe(true);
    expect(blocked.some((p) => p.endsWith(`${path.sep}bot-a`))).toBe(false);
    expect(() => assertAcpPathAllowed(path.join(botAWorkspace, 'own.txt'), allowed, blocked)).not.toThrow();
    expect(() => assertAcpPathAllowed(botBFile, allowed, blocked)).toThrow(/protected Host/i);
  });

  it('2. resetForeverBox binds VNC ticket to caller userId and deviceId so revocation invalidates it', async () => {
    const boxd = await startMockBoxdServer();
    cleanups.push(boxd.close);

    const { server, admin, adminDeviceId } = await bootServer({
      ROKBOT_BOX_MODE: 'local',
      ROKBOT_BOX_EXEC_URL: boxd.baseUrl,
      ROKBOT_BOX_WINDOW_URL: boxd.baseUrl,
      ROKBOT_BOX_VNC_URL: 'http://127.0.0.1:16081',
      ROKBOT_BOX_TOKEN: 'box-tok',
    });

    const res = (await resetForeverBox({
      deps: { auth: server.auth, boxManager: server.boxManager } as never,
      method: 'resetForeverBox',
      args: { agentId: 'main' },
      auth: { user: admin, device: { id: adminDeviceId } as never, via: 'bearer', hasAdminStepUp: false },
      req: {} as never,
      slim: false,
    })) as { ok: boolean; status: { vncUrl: string } };

    expect(res.ok).toBe(true);
    const decodedVncUrl = decodeURIComponent(res.status.vncUrl);
    const ticketMatch = /[?&]ticket=([^&]+)/.exec(decodedVncUrl);
    expect(ticketMatch).not.toBeNull();
    const ticket = ticketMatch![1]!;

    const validated = server.boxManager.validateVncTicket(ticket);
    expect(validated).not.toBeNull();
    expect(validated!.userId).toBe(admin.id);
    expect(validated!.deviceId).toBe(adminDeviceId);

    // Revoking device or user revokes the ticket immediately
    server.boxManager.revokeTicketsForDevice(adminDeviceId);
    expect(server.boxManager.validateVncTicket(ticket)).toBeNull();
  });

  it('3. GET /local/computers isolates member boxes and resolveBoxForAgent prioritizes bot owner box', async () => {
    const globalBoxd = await startMockBoxdServer({ osName: 'linux' });
    const memberBoxd = await startMockBoxdServer({ osName: 'darwin' });
    cleanups.push(globalBoxd.close, memberBoxd.close);

    const { server, admin } = await bootServer({
      ROKBOT_BOX_MODE: 'local',
      ROKBOT_BOX_EXEC_URL: globalBoxd.baseUrl,
      ROKBOT_BOX_WINDOW_URL: globalBoxd.baseUrl,
      ROKBOT_BOX_VNC_URL: 'http://127.0.0.1:16081',
      ROKBOT_BOX_TOKEN: 'global-tok',
    });

    const member = server.auth.createUser({
      username: 'alice',
      displayName: 'Alice',
      password: 'alice-password-123',
      role: 'member',
    });
    const memberLogin = server.auth.login(
      { username: 'alice', password: 'alice-password-123', deviceName: 'AliceDesk', platform: 'desktop' },
      server.url,
    );
    const memberBot = server.db.listAgentRecordsForUser(member.id, 'member')[0]!;

    // (a) Per-user isolation with unassigned member -> never probes global default or main agent
    server.boxManager.updateTenantBoxPolicy({ mode: 'per-user' });
    const defaultEpSpy = vi.spyOn(server.boxManager, 'getDefaultEndpoint');
    const getClientAgentSpy = vi.spyOn(server.boxManager, 'getClientForAgent');

    const unassignedRes = await fetch(`${server.url}/local/computers`, {
      headers: { Authorization: `Bearer ${memberLogin.token}` },
    });
    expect(unassignedRes.status).toBe(200);
    const unassignedJson = (await unassignedRes.json()) as { computers: Array<{ id: string }> };
    expect(unassignedJson.computers).toEqual([]);
    expect(defaultEpSpy).not.toHaveBeenCalled();
    expect(getClientAgentSpy).not.toHaveBeenCalled();

    // (b) Assign member a dedicated box -> GET /local/computers probes ONLY member's resolved box
    server.boxManager.updateUserBoxConfig(member.id, {
      enabled: true,
      dedicatedHost: memberBoxd.baseUrl,
    });
    const globalCountBefore = globalBoxd.healthCalls.length;
    const assignedRes = await fetch(`${server.url}/local/computers`, {
      headers: { Authorization: `Bearer ${memberLogin.token}` },
    });
    expect(assignedRes.status).toBe(200);
    const assignedJson = (await assignedRes.json()) as {
      computers: Array<{ id: string; connected: boolean; cuaReady: boolean; platform: string }>;
    };
    const memberPrimary = assignedJson.computers.find((c) => c.id === 'boxd-primary');
    expect(memberPrimary).toBeTruthy();
    expect(memberPrimary!.connected).toBe(true);
    expect(memberPrimary!.cuaReady).toBe(true);
    expect(memberPrimary!.platform).toBe('darwin/arm64');
    expect(globalBoxd.healthCalls.length).toBe(globalCountBefore);
    expect(memberBoxd.healthCalls.length).toBeGreaterThanOrEqual(1);
    expect(defaultEpSpy).not.toHaveBeenCalled();
    expect(getClientAgentSpy).not.toHaveBeenCalled();

    // (c) resolveBoxForAgent with admin userId inspecting member's bot resolves the bot owner's box
    const resolvedForMemberBot = server.boxManager.resolveBoxForAgent(memberBot.id, admin.id);
    expect(resolvedForMemberBot.kind).toBe('box');
    if (resolvedForMemberBot.kind === 'box') {
      expect(resolvedForMemberBot.endpoint.execBaseUrl).toBe(memberBoxd.baseUrl);
    }
  });

  it('4. Admin users/profile routes use async password hashing & verification without sync auth methods', async () => {
    const { server, admin, adminCookie } = await bootServer();

    const createSyncSpy = vi.spyOn(server.auth, 'createUser');
    const createAsyncSpy = vi.spyOn(server.auth, 'createUserAsync');
    const profileSyncSpy = vi.spyOn(server.auth, 'updateAdminProfile');
    const profileAsyncSpy = vi.spyOn(server.auth, 'updateAdminProfileAsync');

    // POST /admin/api/users
    const createRes = await fetch(`${server.url}/admin/api/users`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'x-rokbot-csrf': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        username: 'bob_w47',
        displayName: 'Bob W47',
        password: 'bob-initial-password',
        role: 'member',
      }),
    });
    expect(createRes.status).toBe(201);
    const { user: createdUser } = (await createRes.json()) as { user: { id: string } };
    expect(createAsyncSpy).toHaveBeenCalledTimes(1);
    expect(createSyncSpy).not.toHaveBeenCalled();
    const storedBob1 = server.db.getUserById(createdUser.id)!;
    expect(await verifyPasswordAsync('bob-initial-password', storedBob1.passwordHash)).toBe(true);

    // POST /admin/api/users/:id/password
    const resetRes = await fetch(`${server.url}/admin/api/users/${encodeURIComponent(createdUser.id)}/password`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'x-rokbot-csrf': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password: 'bob-reset-password-2' }),
    });
    expect(resetRes.status).toBe(200);
    const storedBob2 = server.db.getUserById(createdUser.id)!;
    expect(await verifyPasswordAsync('bob-reset-password-2', storedBob2.passwordHash)).toBe(true);
    expect(await verifyPasswordAsync('bob-initial-password', storedBob2.passwordHash)).toBe(false);

    // PATCH /admin/api/users/:id with password
    const patchRes = await fetch(`${server.url}/admin/api/users/${encodeURIComponent(createdUser.id)}`, {
      method: 'PATCH',
      headers: {
        Cookie: adminCookie,
        'x-rokbot-csrf': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password: 'bob-patch-password-3' }),
    });
    expect(patchRes.status).toBe(200);
    const storedBob3 = server.db.getUserById(createdUser.id)!;
    expect(await verifyPasswordAsync('bob-patch-password-3', storedBob3.passwordHash)).toBe(true);

    // PATCH /admin/api/profile
    const profRes = await fetch(`${server.url}/admin/api/profile`, {
      method: 'PATCH',
      headers: {
        Cookie: adminCookie,
        'x-rokbot-csrf': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        displayName: 'Admin Updated',
        currentPassword: 'admin-password-123',
        newPassword: 'admin-new-password-999',
      }),
    });
    expect(profRes.status).toBe(200);
    expect(profileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(profileSyncSpy).not.toHaveBeenCalled();
    const updatedAdmin = server.db.getUserById(admin.id)!;
    expect(updatedAdmin.displayName).toBe('Admin Updated');
    expect(await verifyPasswordAsync('admin-new-password-999', updatedAdmin.passwordHash)).toBe(true);
  });

  it('5a. updates.getActiveWebDistDir caches verified bundle dir and invalidates on applyWebBundle', async () => {
    const { dir, server } = await bootServer();
    const activeDir = path.join(dir, 'web-dist-active');
    fs.mkdirSync(activeDir, { recursive: true });
    fs.writeFileSync(path.join(activeDir, 'index.html'), '<html>V1-WEB</html>');
    server.updates.invalidateActiveWebDistCache();

    const existsSpy = vi.spyOn(fs, 'existsSync');
    expect(server.updates.getActiveWebDistDir()).toBe(activeDir);
    const callsAfterPrime = existsSpy.mock.calls.filter(([p]) => String(p).includes('web-dist-active')).length;
    expect(callsAfterPrime).toBe(1);

    // Repeated /web/ requests hit cache with zero extra existsSync calls
    const res1 = await fetch(`${server.url}/web/`);
    expect(res1.status).toBe(200);
    expect(await res1.text()).toContain('V1-WEB');
    const res2 = await fetch(`${server.url}/web/`);
    expect(res2.status).toBe(200);
    expect(existsSpy.mock.calls.filter(([p]) => String(p).includes('web-dist-active')).length).toBe(1);

    // applyWebBundle invalidates cache automatically
    const archive = buildTarGz([{ name: 'dist/index.html', content: '<html>V2-WEB</html>' }]);
    const sha = (await import('node:crypto')).createHash('sha256').update(archive).digest('hex');
    applyWebBundle(dir, {
      version: '0.2.99',
      downloadUrl: 'https://example.test/web.tar.gz',
      archiveBuf: archive,
      actualSha: sha,
    });

    existsSpy.mockClear();
    const res3 = await fetch(`${server.url}/web/`);
    expect(res3.status).toBe(200);
    expect(await res3.text()).toContain('V2-WEB');
    // Only one re-verification on /web/ after invalidation, then cached again
    expect(existsSpy.mock.calls.filter(([p]) => String(p).includes('web-dist-active')).length).toBe(1);
    const res4 = await fetch(`${server.url}/web/`);
    expect(res4.status).toBe(200);
    expect(existsSpy.mock.calls.filter(([p]) => String(p).includes('web-dist-active')).length).toBe(1);
  });

  it('5b. setAgentAvatarBytes uses async fs.promises for writing and clearing avatar bytes', async () => {
    const { server, admin } = await bootServer();
    const deps = { db: server.db, auth: server.auth, bus: server.bus } as never;
    const auth = { user: admin, device: null, via: 'bearer', hasAdminStepUp: false } as never;

    const existsSpy = vi.spyOn(fs, 'existsSync');
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync');
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync');
    const writeSpy = vi.spyOn(fs, 'writeFileSync');

    const setRes = (await setAgentAvatarBytes({
      deps,
      method: 'setAgentAvatarBytes',
      args: { id: 'main', pngBase64: PNG_1X1.toString('base64') },
      auth,
      req: {} as never,
      slim: false,
    })) as { avatarUrl?: string | null; avatarDataUrl?: string | null };
    expect(setRes.avatarUrl).toContain('/avatars/main');
    expect(setRes.avatarDataUrl).toContain('data:image/png;base64,');

    const clearRes = (await setAgentAvatarBytes({
      deps,
      method: 'setAgentAvatarBytes',
      args: { id: 'main', pngBase64: '' },
      auth,
      req: {} as never,
      slim: false,
    })) as { avatarUrl?: string | null; avatarDataUrl?: string | null };
    expect(clearRes.avatarUrl).toBeNull();
    expect(clearRes.avatarDataUrl).toBeNull();

    expect(existsSpy).not.toHaveBeenCalled();
    expect(unlinkSpy).not.toHaveBeenCalled();
    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('5c. LinkPreviewService.unfurl decompresses asynchronously and reads disk cache asynchronously', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w47-lp-'));
    cleanups.push(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

    const html = '<html><head><title>Async Link Preview</title><meta property="og:description" content="No sync zlib"></head><body>hi</body></html>';
    const gzipped = zlib.gzipSync(Buffer.from(html, 'utf8'));

    const targetSrv = await startHttpServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Encoding': 'gzip',
      });
      res.end(gzipped);
    });
    cleanups.push(targetSrv.close);

    // Allow loopback in unit test by stubbing lookupFn to public IP? Wait: validatePreviewUrl blocks private IPs.
    // Instead, test decompressBody + readCache + unfurl via private IP check bypass? No, check LinkPreviewService directly with real methods!
    const svc = new LinkPreviewService(cacheDir, {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    // Stub fetchSafeResource to return gzipped payload while still exercising async decompressBody + writeCache + readCache
    vi.spyOn(
      svc as unknown as { fetchSafeResource: (...args: unknown[]) => Promise<unknown> },
      'fetchSafeResource',
    ).mockResolvedValue({
      finalUrl: new URL('https://example.com/article'),
      statusCode: 200,
      contentType: 'text/html; charset=utf-8',
      contentEncoding: 'gzip',
      body: gzipped,
    });

    const gunzipSyncSpy = vi.spyOn(zlib, 'gunzipSync');
    const inflateSyncSpy = vi.spyOn(zlib, 'inflateSync');
    const brotliSyncSpy = vi.spyOn(zlib, 'brotliDecompressSync');
    const existsSyncSpy = vi.spyOn(fs, 'existsSync');
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const unlinkSyncSpy = vi.spyOn(fs, 'unlinkSync');
    const utimesSyncSpy = vi.spyOn(fs, 'utimesSync');

    const first = await svc.unfurl({ url: 'https://example.com/article', userId: 'u1' });
    expect(first.cached).toBe(false);
    expect(first.preview?.title).toBe('Async Link Preview');
    expect(first.preview?.description).toBe('No sync zlib');

    const second = await svc.unfurl({ url: 'https://example.com/article', userId: 'u1' });
    expect(second.cached).toBe(true);
    expect(second.preview?.title).toBe('Async Link Preview');

    expect(gunzipSyncSpy).not.toHaveBeenCalled();
    expect(inflateSyncSpy).not.toHaveBeenCalled();
    expect(brotliSyncSpy).not.toHaveBeenCalled();
    expect(existsSyncSpy).not.toHaveBeenCalled();
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(unlinkSyncSpy).not.toHaveBeenCalled();
    expect(utimesSyncSpy).not.toHaveBeenCalled();
  });

  it('5d. AttachmentService.prewarmHeicFile uses resolveSafeAgentPathAsync instead of sync resolveSafeAgentPath', async () => {
    const { server } = await bootServer();
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    cleanups.push(() => {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    });

    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const heicPath = path.join(attDir, 'photo.heic');
    fs.writeFileSync(heicPath, Buffer.from('not-a-real-heic'));

    const syncSpy = vi.spyOn(server.attachments, 'resolveSafeAgentPath');
    const asyncSpy = vi.spyOn(server.attachments, 'resolveSafeAgentPathAsync');

    await server.attachments.prewarmHeicFile(heicPath, 'main');
    expect(asyncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('5e. HTTP voice replay routes & live audio stream perform zero sync fs calls', async () => {
    const { server, adminToken } = await bootServer();

    // Seed cached WAV turn on disk
    const wav = encodePcm16ToWav(Buffer.alloc(4800, 0x01), 24_000, 1);
    const cacheText = 'Wave 47 async voice cache sample';
    server.voice.cacheTurnWav('main', 'assistant', cacheText, wav);
    // Wait for async write to flush to disk and clear pendingWrites
    const replayInst = (server.voice as unknown as { replay: { pendingWrites: Map<string, unknown> } }).replay;
    await vi.waitFor(() => {
      expect(replayInst.pendingWrites.size).toBe(0);
    });

    const existsSyncSpy = vi.spyOn(fs, 'existsSync');
    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const readSyncSpy = vi.spyOn(fs, 'readSync');
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');

    // 1. POST /local/voice/replay hits async cache read
    const replayRes = await fetch(`${server.url}/local/voice/replay`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', speaker: 'assistant', text: cacheText }),
    });
    expect(replayRes.status).toBe(200);
    const replayJson = (await replayRes.json()) as { source: string; mimeType: string };
    expect(replayJson.source).toBe('cache');
    expect(replayJson.mimeType).toBe('audio/wav');

    // 2. POST /local/voice/replay/stream hits async header probe
    const streamRes = await fetch(`${server.url}/local/voice/replay/stream`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', speaker: 'assistant', text: cacheText }),
    });
    expect(streamRes.status).toBe(200);
    const streamJson = (await streamRes.json()) as { source: string; streamUrl: string };
    expect(streamJson.source).toBe('cache');

    // 3. pipeLiveAudioBufferToResponse with finalized disk file uses async fs.promises.stat
    const finalFile = path.join(server.db.dataDir, 'final-live.wav');
    fs.writeFileSync(finalFile, wav);
    const liveBuf = new LiveAudioBuffer();
    liveBuf.setContentType('audio/wav');
    liveBuf.finish({ absPath: finalFile, fileName: 'final-live.wav' });

    const liveSrv = await startHttpServer(async (req, res) => {
      await pipeLiveAudioBufferToResponse(req, res, liveBuf);
    });
    cleanups.push(liveSrv.close);

    existsSyncSpy.mockClear();
    statSyncSpy.mockClear();
    openSyncSpy.mockClear();
    readSyncSpy.mockClear();
    readFileSyncSpy.mockClear();

    const liveHttpRes = await fetch(`${liveSrv.url}/live.wav`);
    expect(liveHttpRes.status).toBe(200);
    expect(Buffer.from(await liveHttpRes.arrayBuffer()).length).toBe(wav.length);

    expect(existsSyncSpy.mock.calls.filter(([p]) => !String(p).startsWith('node:'))).toEqual([]);
    expect(statSyncSpy).not.toHaveBeenCalled();
    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();
    expect(readFileSyncSpy).not.toHaveBeenCalled();
  });

  it('5f. readCachedAvatarState uses TTL cache and /local/memory + /local/agents/:id/memory routes use async memory helpers', async () => {
    const { server, admin, adminToken } = await bootServer();

    // Seed disk-only agent and user memory files (no SQLite rows yet)
    const agentMemPath = server.db.getAgentMemoryPath('main');
    fs.mkdirSync(path.dirname(agentMemPath), { recursive: true });
    fs.writeFileSync(agentMemPath, 'Disk agent memory content', 'utf8');

    const userMemPath = server.db.getUserMemoryPath(admin.id);
    fs.mkdirSync(path.dirname(userMemPath), { recursive: true });
    fs.writeFileSync(userMemPath, 'Disk user memory content', 'utf8');

    // Seed agent avatar and prime avatar cache
    const avatarDir = path.join(server.db.agentsDir, 'main');
    fs.mkdirSync(avatarDir, { recursive: true });
    const avatarPath = path.join(avatarDir, 'avatar.png');
    fs.writeFileSync(avatarPath, PNG_1X1);
    server.db.updateAgentFields('main', { avatarPath, avatarVersion: 10 });
    const rec = server.db.getAgentRecord('main')!;
    const firstSummary = server.db.toAgentSummary(rec, false);
    expect(firstSummary.avatarUrl).toContain('/avatars/main');
    expect(firstSummary.avatarDataUrl).toContain('data:image/png;base64,');

    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const existsSyncSpy = vi.spyOn(fs, 'existsSync');
    const mkdirSyncSpy = vi.spyOn(fs, 'mkdirSync');
    const writeFileSyncSpy = vi.spyOn(fs, 'writeFileSync');

    // Repeated toAgentSummary calls reuse cached bytes without calling readFileSync
    const cachedSlim = server.db.toAgentSummary(rec, true);
    const cachedFull = server.db.toAgentSummary(rec, false);
    expect(cachedSlim.avatarUrl).toContain('/avatars/main');
    expect(cachedSlim.avatarDataUrl).toBeNull();
    expect(cachedFull.avatarUrl).toContain('/avatars/main');
    expect(cachedFull.avatarDataUrl).toBe(firstSummary.avatarDataUrl);

    // Async GET/PUT on /local/agents/main/memory & /local/memory avoid sync fs calls
    const getAgentMemRes = await fetch(`${server.url}/local/agents/main/memory`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(getAgentMemRes.status).toBe(200);
    expect(((await getAgentMemRes.json()) as { content: string }).content).toBe('Disk agent memory content');

    const getUserMemRes = await fetch(`${server.url}/local/memory`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(getUserMemRes.status).toBe(200);
    expect(((await getUserMemRes.json()) as { content: string }).content).toBe('Disk user memory content');

    const putAgentMemRes = await fetch(`${server.url}/local/agents/main/memory`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Updated agent memory async' }),
    });
    expect(putAgentMemRes.status).toBe(200);

    const putUserMemRes = await fetch(`${server.url}/local/memory`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Updated user memory async' }),
    });
    expect(putUserMemRes.status).toBe(200);

    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(statSyncSpy).not.toHaveBeenCalledWith(agentMemPath);
    expect(statSyncSpy).not.toHaveBeenCalledWith(userMemPath);
    expect(existsSyncSpy.mock.calls.filter(([p]) => !String(p).startsWith('node:'))).toEqual([]);
    expect(mkdirSyncSpy).not.toHaveBeenCalled();
    expect(writeFileSyncSpy).not.toHaveBeenCalled();

    // Verify sync callers still work identically
    expect(server.db.getAgentMemory('main').content).toBe('Updated agent memory async');
    expect(server.db.getUserMemory(admin.id).content).toBe('Updated user memory async');
  });
});
