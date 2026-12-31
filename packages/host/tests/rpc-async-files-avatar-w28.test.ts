import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer } from '../src/server/app.js';
import { AttachmentService } from '../src/server/attachments.js';
import { getAgentAvatar } from '../src/server/rpc/agents.js';
import {
  readAttachmentChunk,
  readAttachmentImage,
  readAttachmentText,
  uploadAttachment,
  uploadAttachmentChunk,
} from '../src/server/rpc/files.js';
import { HostDatabase } from '../src/storage/db.js';
import { HttpError } from '../src/util/http.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('Wave 28D: Async RPC files/avatar handlers & safe path/metadata caching', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function spySyncFs() {
    return {
      statSync: vi.spyOn(fs, 'statSync'),
      lstatSync: vi.spyOn(fs, 'lstatSync'),
      existsSync: vi.spyOn(fs, 'existsSync'),
      realpathSync: vi.spyOn(fs, 'realpathSync'),
      openSync: vi.spyOn(fs, 'openSync'),
      readSync: vi.spyOn(fs, 'readSync'),
      readFileSync: vi.spyOn(fs, 'readFileSync'),
      writeFileSync: vi.spyOn(fs, 'writeFileSync'),
      writeSync: vi.spyOn(fs, 'writeSync'),
      mkdirSync: vi.spyOn(fs, 'mkdirSync'),
    };
  }

  function assertNoSyncFsCalls(spies: ReturnType<typeof spySyncFs>) {
    const realExistsCalls = spies.existsSync.mock.calls.filter(([p]) => !String(p).startsWith('node:'));
    expect(realExistsCalls).toEqual([]);
    expect(spies.statSync).not.toHaveBeenCalled();
    expect(spies.lstatSync).not.toHaveBeenCalled();
    expect(spies.realpathSync).not.toHaveBeenCalled();
    expect(spies.openSync).not.toHaveBeenCalled();
    expect(spies.readSync).not.toHaveBeenCalled();
    expect(spies.readFileSync).not.toHaveBeenCalled();
    expect(spies.writeFileSync).not.toHaveBeenCalled();
    expect(spies.writeSync).not.toHaveBeenCalled();
    expect(spies.mkdirSync).not.toHaveBeenCalled();
  }

  async function createServerHarness() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w28d-'));
    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: false });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'desk-w28d', password: 'password123' },
      server.url,
    );
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const auth = { user: admin, device: paired.device } as never;
    return { dir, server, token: paired.token, auth, admin };
  }

  it('executes uploadAttachmentChunk, uploadAttachment, readAttachmentChunk, readAttachmentImage, readAttachmentText, and getAgentAvatar with zero fs.*Sync calls and exact parity', async () => {
    const { dir, server, auth, token } = await createServerHarness();

    const deps = {
      db: server.db,
      auth: server.auth,
      attachments: server.attachments,
    } as never;

    // Seed agent avatar on disk before spying
    const avatarDir = path.join(server.db.agentsDir, 'main');
    fs.mkdirSync(avatarDir, { recursive: true });
    const avatarPath = path.join(avatarDir, 'avatar.png');
    fs.writeFileSync(avatarPath, PNG_1X1);
    server.db.updateAgentFields('main', { avatarPath, avatarVersion: 2 });

    const textPayload = Buffer.from('Hello async RPC world! 你好世界 '.repeat(25), 'utf8');
    const chunkMid = Math.floor(textPayload.length / 2);

    const spies = spySyncFs();

    // 1. uploadAttachmentChunk (async)
    const c1 = (await uploadAttachmentChunk({
      deps,
      method: 'uploadAttachmentChunk',
      args: {
        agentId: 'main',
        uploadId: 'up-w28d-1',
        filename: 'chunked.txt',
        offset: 0,
        totalSize: textPayload.length,
        bytesBase64: textPayload.subarray(0, chunkMid).toString('base64'),
      },
      auth,
    } as never)) as { committedPath?: string };
    expect(c1.committedPath).toBeUndefined();

    const c2 = (await uploadAttachmentChunk({
      deps,
      method: 'uploadAttachmentChunk',
      args: {
        agentId: 'main',
        uploadId: 'up-w28d-1',
        filename: 'chunked.txt',
        offset: chunkMid,
        totalSize: textPayload.length,
        bytesBase64: textPayload.subarray(chunkMid).toString('base64'),
      },
      auth,
    } as never)) as { committedPath?: string };
    expect(c2.committedPath).toBeTruthy();

    // 2. uploadAttachment (async)
    const upImg = (await uploadAttachment({
      deps,
      method: 'uploadAttachment',
      args: {
        agentId: 'main',
        filename: 'pixel.png',
        bytesBase64: PNG_1X1.toString('base64'),
      },
      auth,
    } as never)) as { path: string };
    expect(upImg.path).toBeTruthy();

    // 3. readAttachmentChunk (async, range parity with sync readChunk)
    const chunkRes = (await readAttachmentChunk({
      deps,
      method: 'readAttachmentChunk',
      args: { agentId: 'main', path: c2.committedPath!, offset: 6, length: 24 },
      auth,
    } as never)) as { bytesBase64: string; totalSize: number; mime: string; resolvedName: string };
    expect(chunkRes.totalSize).toBe(textPayload.length);
    expect(Buffer.from(chunkRes.bytesBase64, 'base64')).toEqual(textPayload.subarray(6, 30));
    expect(chunkRes.mime).toBe('text/plain');
    expect(chunkRes.resolvedName).toBe(path.basename(c2.committedPath!));

    // 4. readAttachmentText (async)
    const textRes = (await readAttachmentText({
      deps,
      method: 'readAttachmentText',
      args: { agentId: 'main', path: c2.committedPath!, maxBytes: 40 },
      auth,
    } as never)) as { kind: string; text: string; truncated: boolean; bytes: number };
    expect(textRes.kind).toBe('text');
    expect(textRes.truncated).toBe(true);
    expect(textRes.bytes).toBe(textPayload.length);

    // 5. readAttachmentImage (async, both explicit agentId and inferred agentId)
    const imgResExplicit = (await readAttachmentImage({
      deps,
      method: 'readAttachmentImage',
      args: { agentId: 'main', path: upImg.path },
      auth,
    } as never)) as { dataUrl: string; width?: number; height?: number; scale: number };
    expect(imgResExplicit).toEqual({
      dataUrl: `data:image/png;base64,${PNG_1X1.toString('base64')}`,
      width: 1,
      height: 1,
      scale: 1,
    });

    const relFromAgents = path.relative(server.db.agentsDir, upImg.path);
    const imgResInferred = (await readAttachmentImage({
      deps,
      method: 'readAttachmentImage',
      args: { path: relFromAgents },
      auth,
    } as never)) as { dataUrl: string; width?: number; height?: number; scale: number };
    expect(imgResInferred).toEqual(imgResExplicit);

    // 6. getAgentAvatar (async, present + missing file fallback)
    const avatarRes = (await getAgentAvatar({
      deps,
      method: 'getAgentAvatar',
      args: { id: 'main' },
      auth,
    } as never)) as { dataUrl: string | null };
    expect(avatarRes.dataUrl).toBe(`data:image/png;base64,${PNG_1X1.toString('base64')}`);

    // HTTP RPC dispatch also handles async getAgentAvatar & readAttachmentChunk cleanly
    const httpAvatarRes = await fetch(`${server.url}/api/getAgentAvatar`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'main' }),
    });
    expect(httpAvatarRes.status).toBe(200);
    expect(await httpAvatarRes.json()).toEqual(avatarRes);

    assertNoSyncFsCalls(spies);

    // Verify exact parity with uncached sync methods on a fresh AttachmentService
    const freshDb = new HostDatabase(dir);
    cleanups.push(() => freshDb.close());
    const freshSvc = new AttachmentService(freshDb);

    expect(chunkRes).toEqual(freshSvc.readChunk('main', c2.committedPath!, 6, 24));
    expect(textRes).toEqual(freshSvc.readText('main', c2.committedPath!, 40));
    expect(imgResExplicit).toEqual(freshSvc.readImageDataUrl(upImg.path, false, 'main'));

    // Verify DB row sha256 for uploadAttachment
    const expectedImgSha = createHash('sha256').update(PNG_1X1).digest('hex');
    const row = server.db.db
      .prepare('SELECT sha256, size_bytes FROM attachments WHERE file_path = ?')
      .get(upImg.path) as { sha256: string; size_bytes: number };
    expect(row.sha256).toBe(expectedImgSha);
    expect(row.size_bytes).toBe(PNG_1X1.length);

    // Missing avatar file returns { dataUrl: null } without throwing or calling sync FS
    await fs.promises.rm(avatarPath, { force: true });
    for (const spy of Object.values(spies)) spy.mockClear();
    const missingAvatar = await getAgentAvatar({
      deps,
      method: 'getAgentAvatar',
      args: { id: 'main' },
      auth,
    } as never);
    expect(missingAvatar).toEqual({ dataUrl: null });
    assertNoSyncFsCalls(spies);
  });

  it('readImageDataUrlAsync avoids redundant fs.promises.realpath on cache hits while rejecting replaced symlinks', async () => {
    const { dir, server } = await createServerHarness();
    const svc = server.attachments;
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    const imgPath = path.join(attDir, 'cached.png');
    fs.writeFileSync(imgPath, PNG_1X1);

    const outsideSecret = path.join(dir, 'outside-secret.png');
    fs.writeFileSync(outsideSecret, PNG_1X1);

    const realpathSpy = vi.spyOn(fs.promises, 'realpath');
    const openSpy = vi.spyOn(fs.promises, 'open');

    // Step 1: cold read populates safePathCache + imageDataCache
    const first = await svc.readImageDataUrlAsync(imgPath, true, 'main');
    expect(first.dataUrl).toBe(`data:image/png;base64,${PNG_1X1.toString('base64')}`);
    expect(realpathSpy).toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Step 2: warm read avoids fs.promises.realpath and fs.promises.open completely
    realpathSpy.mockClear();
    openSpy.mockClear();
    const second = await svc.readImageDataUrlAsync(imgPath, true, 'main');
    expect(second).toEqual(first);
    expect(realpathSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();

    // Also test direct readCachedImageDataIfFresh API
    const st = await fs.promises.lstat(imgPath);
    expect(svc.readCachedImageDataIfFresh(imgPath, st.size, st.mtimeMs, st.ctimeMs, st.ino)).toEqual(first);
    expect(svc.readCachedImageDataIfFresh(imgPath, st.size + 1, st.mtimeMs, st.ctimeMs, st.ino)).toBeNull();

    // Step 3: replace cached file with a symlink pointing outside -> must invalidate cache and reject with 403
    fs.unlinkSync(imgPath);
    fs.symlinkSync(outsideSecret, imgPath);

    realpathSpy.mockClear();
    await expect(svc.readImageDataUrlAsync(imgPath, true, 'main')).rejects.toSatisfy(
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );
    expect(realpathSpy).not.toHaveBeenCalled();
  });

  it('resolveAttachmentFileAsync caches metadata across hits without redundant realpath/SQLite while staying fresh on edits & deletions', async () => {
    const { server } = await createServerHarness();
    const svc = server.attachments;
    const up = await svc.uploadSingleAsync('main', 'u1', 'report.txt', Buffer.from('v1').toString('base64'));

    const realpathSpy = vi.spyOn(fs.promises, 'realpath');
    const prepareSpy = vi.spyOn(server.db.db, 'prepare');

    const first = await svc.resolveAttachmentFileAsync('main', up.path);
    expect(first.name).toBe('report.txt');
    expect(first.size).toBe(2);

    // Repeat call hits safePathCache + attachmentFileCache: 0 realpath calls, 0 SQLite prepare calls
    realpathSpy.mockClear();
    prepareSpy.mockClear();
    const second = await svc.resolveAttachmentFileAsync('main', up.path);
    expect(second).toEqual(first);
    expect(realpathSpy).not.toHaveBeenCalled();
    expect(prepareSpy).not.toHaveBeenCalled();

    // Modifying the file invalidates cached stat immediately
    await fs.promises.writeFile(up.path, 'version-two-updated');
    const updated = await svc.resolveAttachmentFileAsync('main', up.path);
    expect(updated.size).toBe(Buffer.byteLength('version-two-updated'));

    // Deleting the file throws 404 immediately
    await fs.promises.rm(up.path, { force: true });
    await expect(svc.resolveAttachmentFileAsync('main', up.path)).rejects.toMatchObject({ status: 404 });
  });
});
