import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  AttachmentService,
  MAX_ATTACHMENT_DEFAULT_BYTES,
  MAX_ATTACHMENT_IMAGE_BYTES,
  computeFileSha256,
} from '../src/server/attachments.js';
import { HostDatabase } from '../src/storage/db.js';
import { HttpError } from '../src/util/http.js';
import { sha256Hex } from '../src/util/ids.js';

describe('Wave 26B: Async attachment & library upload I/O + streaming SHA-256', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function seedUser(db: HostDatabase, userId: string) {
    if (db.getUserById(userId)) return;
    const now = Date.now();
    db.insertUser({
      id: userId,
      username: `user-${userId}`,
      displayName: `User ${userId}`,
      role: 'admin',
      passwordHash: 'hash',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
  }

  function seedAgent(db: HostDatabase, ownerUserId: string, agentId: string) {
    if (db.getAgentRecord(agentId)) return;
    const now = Date.now();
    db.insertAgent({
      id: agentId,
      ownerUserId,
      name: agentId,
      title: agentId,
      description: '',
      instructions: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'blue',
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
  }

  function createService() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-att-w26-'));
    const db = new HostDatabase(dir);
    seedUser(db, 'u1');
    seedUser(db, 'u2');
    seedAgent(db, 'u1', 'main');
    const svc = new AttachmentService(db);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return {
      dir,
      db,
      svc,
      stagingRoot: path.join(path.dirname(db.agentsDir), '.uploads'),
    };
  }

  it('computes streaming SHA-256 without sync FS reads, yields to event-loop ticks, and rejects symlinks', async () => {
    const { dir } = createService();
    const bigFile = path.join(dir, 'big-payload.bin');
    const emptyFile = path.join(dir, 'empty.bin');
    const payload = Buffer.alloc(12 * 1024 * 1024, 0xab);
    // Vary a few bytes so digest is non-trivial
    payload.write('rokbot-w26-async-sha', 0);
    payload.write('tail-marker', payload.length - 16);
    fs.writeFileSync(bigFile, payload);
    fs.writeFileSync(emptyFile, Buffer.alloc(0));

    const expectedBig = createHash('sha256').update(payload).digest('hex');
    const expectedEmpty = createHash('sha256').update(Buffer.alloc(0)).digest('hex');

    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const readSyncSpy = vi.spyOn(fs, 'readSync');
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');

    let timerTicks = 0;
    const timer = setInterval(() => {
      timerTicks += 1;
    }, 1);

    try {
      const [actualBig, actualEmpty] = await Promise.all([
        computeFileSha256(bigFile),
        computeFileSha256(emptyFile),
      ]);
      expect(actualBig).toBe(expectedBig);
      expect(actualEmpty).toBe(expectedEmpty);
      expect(timerTicks).toBeGreaterThan(0);
      expect(openSyncSpy).not.toHaveBeenCalled();
      expect(readSyncSpy).not.toHaveBeenCalled();
      expect(readFileSyncSpy).not.toHaveBeenCalled();
    } finally {
      clearInterval(timer);
    }

    // O_NOFOLLOW rejects symlinks before reading
    const linkPath = path.join(dir, 'link-payload.bin');
    fs.symlinkSync(bigFile, linkPath);
    await expect(computeFileSha256(linkPath)).rejects.toThrow();
  });

  it('performs uploadChunkBufferAsync and commitStagedFileAsync with fs.promises, verifies SHA-256, and preserves metaPath cleanup', async () => {
    const { db, svc, stagingRoot } = createService();

    const payload = Buffer.concat([
      Buffer.from('chunk-alpha-001|'),
      Buffer.alloc(512 * 1024, 0x5a),
      Buffer.from('|chunk-omega-002'),
    ]);
    const expectedSha = createHash('sha256').update(payload).digest('hex');

    const mkdirSyncSpy = vi.spyOn(fs, 'mkdirSync');
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const writeSyncSpy = vi.spyOn(fs, 'writeSync');
    const writeFileSyncSpy = vi.spyOn(fs, 'writeFileSync');
    const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');
    const truncateSyncSpy = vi.spyOn(fs, 'truncateSync');
    const renameSyncSpy = vi.spyOn(fs, 'renameSync');
    const copyFileSyncSpy = vi.spyOn(fs, 'copyFileSync');

    const uid = 'async-chunk-1';
    const stem = sha256Hex(Buffer.from(`u1:main:${uid}`, 'utf8'));
    const metaPath = path.join(stagingRoot, `${stem}.meta.json`);
    const partPath = path.join(stagingRoot, `${stem}.part`);

    const mid = 16 + 256 * 1024;
    const r1 = await svc.uploadChunkBufferAsync({
      agentId: 'main',
      userId: 'u1',
      uploadId: uid,
      filename: 'async-blob.bin',
      offset: mid,
      totalSize: payload.length,
      chunk: payload.subarray(mid),
    });
    expect(r1.committedPath).toBeUndefined();
    expect(fs.existsSync(metaPath)).toBe(true);
    expect(fs.existsSync(partPath)).toBe(true);

    // metaPath must still exist when commitStagedFileAsync enters, then be removed after commit succeeds
    const origCommitAsync = svc.commitStagedFileAsync.bind(svc);
    let metaExistedInsideCommit = false;
    const commitSpy = vi.spyOn(svc, 'commitStagedFileAsync').mockImplementation(async (...args) => {
      metaExistedInsideCommit = fs.existsSync(metaPath);
      return origCommitAsync(...args);
    });

    const r2 = await svc.uploadChunkBufferAsync({
      agentId: 'main',
      userId: 'u1',
      uploadId: uid,
      filename: 'async-blob.bin',
      offset: 0,
      totalSize: payload.length,
      chunk: payload.subarray(0, mid),
    });
    expect(r2.committedPath).toBeTruthy();
    expect(metaExistedInsideCommit).toBe(true);
    expect(fs.existsSync(metaPath)).toBe(false);
    expect(fs.existsSync(partPath)).toBe(false);
    commitSpy.mockRestore();

    // No synchronous FS APIs invoked by async upload/commit path
    expect(mkdirSyncSpy).not.toHaveBeenCalled();
    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(writeSyncSpy).not.toHaveBeenCalled();
    expect(writeFileSyncSpy).not.toHaveBeenCalled();
    expect(lstatSyncSpy).not.toHaveBeenCalled();
    expect(truncateSyncSpy).not.toHaveBeenCalled();
    expect(renameSyncSpy).not.toHaveBeenCalled();
    expect(copyFileSyncSpy).not.toHaveBeenCalled();

    expect(fs.readFileSync(r2.committedPath!)).toEqual(payload);
    const row = db.db
      .prepare('SELECT sha256, size_bytes, user_id, file_name FROM attachments WHERE file_path = ?')
      .get(r2.committedPath!) as { sha256: string; size_bytes: number; user_id: string; file_name: string };
    expect(row.sha256).toBe(expectedSha);
    expect(row.size_bytes).toBe(payload.length);
    expect(row.user_id).toBe('u1');
    expect(row.file_name).toBe('async-blob.bin');

    // Commit failure cleans up both metaPath and partPath
    const failUid = 'async-fail-1';
    const failStem = sha256Hex(Buffer.from(`u1:main:${failUid}`, 'utf8'));
    const failMeta = path.join(stagingRoot, `${failStem}.meta.json`);
    const failPart = path.join(stagingRoot, `${failStem}.part`);
    await svc.uploadChunkBufferAsync({
      agentId: 'main',
      userId: 'u1',
      uploadId: failUid,
      filename: 'fail.txt',
      offset: 0,
      totalSize: 10,
      chunk: Buffer.from('01234'),
    });
    vi.spyOn(svc, 'commitStagedFileAsync').mockRejectedValueOnce(new Error('boom-async'));
    await expect(
      svc.uploadChunkBufferAsync({
        agentId: 'main',
        userId: 'u1',
        uploadId: failUid,
        filename: 'fail.txt',
        offset: 5,
        totalSize: 10,
        chunk: Buffer.from('56789'),
      }),
    ).rejects.toThrow('boom-async');
    expect(fs.existsSync(failMeta)).toBe(false);
    expect(fs.existsSync(failPart)).toBe(false);
  });

  it('serializes concurrent chunks for the same uploadId and isolates distinct userIds', async () => {
    const { svc } = createService();
    const aData = Buffer.from('user1-A|user1-B|user1-C');
    const bData = Buffer.from('user2-X|user2-Y|user2-Z-longer');

    const [a1, a2, a3, b1, b2, b3] = await Promise.all([
      svc.uploadChunkBufferAsync({
        agentId: 'main',
        userId: 'u1',
        uploadId: 'shared-concurrent-id',
        filename: 'concurrent.txt',
        offset: 0,
        totalSize: aData.length,
        chunk: aData.subarray(0, 8),
      }),
      svc.uploadChunkBufferAsync({
        agentId: 'main',
        userId: 'u1',
        uploadId: 'shared-concurrent-id',
        filename: 'concurrent.txt',
        offset: 8,
        totalSize: aData.length,
        chunk: aData.subarray(8, 16),
      }),
      svc.uploadChunkBufferAsync({
        agentId: 'main',
        userId: 'u1',
        uploadId: 'shared-concurrent-id',
        filename: 'concurrent.txt',
        offset: 16,
        totalSize: aData.length,
        chunk: aData.subarray(16),
      }),
      svc.uploadChunkBufferAsync({
        agentId: 'main',
        userId: 'u2',
        uploadId: 'shared-concurrent-id',
        filename: 'concurrent.txt',
        offset: 0,
        totalSize: bData.length,
        chunk: bData.subarray(0, 8),
      }),
      svc.uploadChunkBufferAsync({
        agentId: 'main',
        userId: 'u2',
        uploadId: 'shared-concurrent-id',
        filename: 'concurrent.txt',
        offset: 8,
        totalSize: bData.length,
        chunk: bData.subarray(8, 16),
      }),
      svc.uploadChunkBufferAsync({
        agentId: 'main',
        userId: 'u2',
        uploadId: 'shared-concurrent-id',
        filename: 'concurrent.txt',
        offset: 16,
        totalSize: bData.length,
        chunk: bData.subarray(16),
      }),
    ]);

    const aCommitted = [a1, a2, a3].find((r) => r.committedPath)?.committedPath;
    const bCommitted = [b1, b2, b3].find((r) => r.committedPath)?.committedPath;
    expect(aCommitted).toBeTruthy();
    expect(bCommitted).toBeTruthy();
    expect(aCommitted).not.toBe(bCommitted);
    expect(fs.readFileSync(aCommitted!)).toEqual(aData);
    expect(fs.readFileSync(bCommitted!)).toEqual(bData);
  });

  it('enforces MAX_ATTACHMENT_* bounds and symlink/O_NOFOLLOW rejection in async upload & commit paths', async () => {
    const { dir, svc, stagingRoot } = createService();

    // 1. MAX_ATTACHMENT_* cap enforced before truncation
    const hugePart = path.join(dir, 'huge-async.part');
    fs.writeFileSync(hugePart, 'seed');
    fs.truncateSync(hugePart, MAX_ATTACHMENT_IMAGE_BYTES + 1);
    const truncatePromiseSpy = vi.spyOn(fs.promises, 'truncate');

    await expect(
      svc.commitStagedFileAsync('main', 'u1', 'pic.png', hugePart, MAX_ATTACHMENT_IMAGE_BYTES + 1),
    ).rejects.toMatchObject({ status: 413 });
    await expect(svc.commitStagedFileAsync('main', 'u1', 'pic.png', hugePart, 4)).rejects.toMatchObject({
      status: 413,
    });
    expect(truncatePromiseSpy).not.toHaveBeenCalled();

    await expect(
      svc.uploadChunkBufferAsync({
        agentId: 'main',
        userId: 'u1',
        uploadId: 'over-cap',
        filename: 'doc.pdf',
        offset: 0,
        totalSize: MAX_ATTACHMENT_DEFAULT_BYTES + 1,
        chunk: Buffer.from('x'),
      }),
    ).rejects.toBeInstanceOf(HttpError);

    // 2. Symlink staged part rejected in commitStagedFileAsync and uploadChunkBufferAsync
    const secretTarget = path.join(dir, 'host-secret.txt');
    fs.writeFileSync(secretTarget, 'secret-data');
    const symlinkPart = path.join(dir, 'evil-link.part');
    fs.symlinkSync(secretTarget, symlinkPart);

    await expect(
      svc.commitStagedFileAsync('main', 'u1', 'leak.txt', symlinkPart, 'secret-data'.length),
    ).rejects.toMatchObject({ status: 400 });

    fs.mkdirSync(stagingRoot, { recursive: true });
    const uidSym = 'symlink-stage';
    const stemSym = sha256Hex(Buffer.from(`u1:main:${uidSym}`, 'utf8'));
    fs.symlinkSync(secretTarget, path.join(stagingRoot, `${stemSym}.part`));
    await expect(
      svc.uploadChunkBufferAsync({
        agentId: 'main',
        userId: 'u1',
        uploadId: uidSym,
        filename: 'leak.txt',
        offset: 0,
        totalSize: 5,
        chunk: Buffer.from('abcde'),
      }),
    ).rejects.toMatchObject({ status: 400 });

    // Symlink metaPath rejected via O_NOFOLLOW
    const uidMetaSym = 'symlink-meta';
    const stemMetaSym = sha256Hex(Buffer.from(`u1:main:${uidMetaSym}`, 'utf8'));
    fs.symlinkSync(secretTarget, path.join(stagingRoot, `${stemMetaSym}.meta.json`));
    await expect(
      svc.uploadChunkBufferAsync({
        agentId: 'main',
        userId: 'u1',
        uploadId: uidMetaSym,
        filename: 'leak.txt',
        offset: 0,
        totalSize: 5,
        chunk: Buffer.from('abcde'),
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('saves library files asynchronously via saveLibraryFileAsync and HTTP POST /local/files without sync FS calls', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-lib-w26-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const { token } = server.auth.login(
      { username: 'admin', password: 'password123', deviceName: 'w26-test' },
      server.url,
    );

    const fileContent = Buffer.from('Async library payload line 1\nLine 2\n', 'utf8');
    const expectedEtag = sha256Hex(fileContent).slice(0, 16);

    const mkdirSyncSpy = vi.spyOn(fs, 'mkdirSync');
    const writeFileSyncSpy = vi.spyOn(fs, 'writeFileSync');

    const postRes = await fetch(`${server.url}/local/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: 'main',
        fileName: 'notes-w26.txt',
        base64: fileContent.toString('base64'),
        contentType: 'text/plain',
      }),
    });
    expect(postRes.status).toBe(200);
    const postJson = (await postRes.json()) as {
      ok: boolean;
      file: { name: string; sizeBytes: number; contentType: string; etag: string };
    };
    expect(postJson.ok).toBe(true);
    expect(postJson.file.name).toBe('notes-w26.txt');
    expect(postJson.file.sizeBytes).toBe(fileContent.length);
    expect(postJson.file.etag).toBe(expectedEtag);
    expect(mkdirSyncSpy).not.toHaveBeenCalled();
    expect(writeFileSyncSpy).not.toHaveBeenCalled();

    const savedOnDisk = path.join(server.db.agentsDir, 'main', 'library', 'notes-w26.txt');
    expect(fs.readFileSync(savedOnDisk)).toEqual(fileContent);

    // HTTP POST /local/attachments/upload also uses async path & verifies SHA-256
    const attPayload = Buffer.from('http-async-chunk-1|http-async-chunk-2');
    const attSha = createHash('sha256').update(attPayload).digest('hex');
    const postHttpChunk = (offset: number, buf: Buffer) => {
      const q = new URLSearchParams({
        agentId: 'main',
        uploadId: 'http-async-u1',
        filename: 'http-async.txt',
        offset: String(offset),
        totalSize: String(attPayload.length),
      });
      return fetch(`${server.url}/local/attachments/upload?${q.toString()}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: buf,
      });
    };
    const c1 = await postHttpChunk(0, attPayload.subarray(0, 18));
    expect(c1.status).toBe(200);
    expect(await c1.json()).toEqual({});
    const c2 = await postHttpChunk(18, attPayload.subarray(18));
    expect(c2.status).toBe(200);
    const c2Json = (await c2.json()) as { committedPath: string };
    expect(c2Json.committedPath).toBeTruthy();
    expect(fs.readFileSync(c2Json.committedPath)).toEqual(attPayload);
    const attRow = server.db.db
      .prepare('SELECT sha256 FROM attachments WHERE file_path = ?')
      .get(c2Json.committedPath) as { sha256: string };
    expect(attRow.sha256).toBe(attSha);
    expect(mkdirSyncSpy).not.toHaveBeenCalled();
    expect(writeFileSyncSpy).not.toHaveBeenCalled();

    // Symlink at library destination is rejected via O_NOFOLLOW
    const evilTarget = path.join(tmpDir, 'outside.txt');
    fs.writeFileSync(evilTarget, 'untouched');
    fs.symlinkSync(evilTarget, path.join(server.db.agentsDir, 'main', 'library', 'symlinked.txt'));
    await expect(
      server.attachments.saveLibraryFileAsync('main', 'symlinked.txt', Buffer.from('overwrite').toString('base64')),
    ).rejects.toMatchObject({ status: 400 });
    expect(fs.readFileSync(evilTarget, 'utf8')).toBe('untouched');
  });
});
