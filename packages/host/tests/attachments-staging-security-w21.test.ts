import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  AttachmentService,
  MAX_ATTACHMENT_AUDIO_BYTES,
  MAX_ATTACHMENT_DEFAULT_BYTES,
  MAX_ATTACHMENT_IMAGE_BYTES,
  MAX_ATTACHMENT_VIDEO_BYTES,
  maxSizeForFilename,
} from '../src/server/attachments.js';
import { HostDatabase } from '../src/storage/db.js';
import { HttpError } from '../src/util/http.js';
import { sha256Hex } from '../src/util/ids.js';

describe('Wave 21C: Attachment staging bounds, multi-user isolation, and orphan .part cleanup', () => {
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-att-w21-'));
    const db = new HostDatabase(dir);
    seedUser(db, 'u1');
    seedUser(db, 'user-a');
    seedUser(db, 'user-b');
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

  it('enforces bounded per-category size caps in maxSizeForFilename() instead of MAX_SAFE_INTEGER', () => {
    expect(maxSizeForFilename('clip.mp4')).toBe(MAX_ATTACHMENT_VIDEO_BYTES);
    expect(maxSizeForFilename('CLIP.MOV')).toBe(MAX_ATTACHMENT_VIDEO_BYTES);
    expect(maxSizeForFilename('voice.mp3')).toBe(MAX_ATTACHMENT_AUDIO_BYTES);
    expect(maxSizeForFilename('photo.png')).toBe(MAX_ATTACHMENT_IMAGE_BYTES);
    expect(maxSizeForFilename('report.pdf')).toBe(MAX_ATTACHMENT_DEFAULT_BYTES);
    expect(maxSizeForFilename('archive.bin')).toBe(MAX_ATTACHMENT_DEFAULT_BYTES);

    for (const sample of ['clip.mp4', 'voice.mp3', 'photo.png', 'report.pdf']) {
      expect(maxSizeForFilename(sample)).toBeLessThan(Number.MAX_SAFE_INTEGER);
      expect(maxSizeForFilename(sample)).toBeGreaterThanOrEqual(256 * 1024 * 1024);
    }

    // Legitimate >25 MiB chat upload still stages cleanly
    const { svc } = createService();
    const res = svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'u1',
      uploadId: 'legit-30m',
      filename: 'dataset.bin',
      offset: 0,
      totalSize: 30 * 1024 * 1024,
      chunk: Buffer.from('head-chunk'),
    });
    expect(res.committedPath).toBeUndefined();
  });

  it('rejects oversized totalSize early with 413 in uploadChunkBuffer() and /local/attachments/upload without staging files', async () => {
    const { svc, stagingRoot } = createService();

    // Direct uploadChunkBuffer rejections (including Number.MAX_SAFE_INTEGER and category + 1)
    const oversizedCases: Array<[string, number]> = [
      ['huge.bin', Number.MAX_SAFE_INTEGER],
      ['doc.pdf', MAX_ATTACHMENT_DEFAULT_BYTES + 1],
      ['pic.png', MAX_ATTACHMENT_IMAGE_BYTES + 1],
      ['track.mp3', MAX_ATTACHMENT_AUDIO_BYTES + 1],
      ['movie.mp4', MAX_ATTACHMENT_VIDEO_BYTES + 1],
    ];
    for (const [filename, totalSize] of oversizedCases) {
      let caught: unknown;
      try {
        svc.uploadChunkBuffer({
          agentId: 'main',
          userId: 'u1',
          uploadId: `over-${filename}`,
          filename,
          offset: totalSize - 1,
          totalSize,
          chunk: Buffer.from('x'),
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpError);
      expect((caught as HttpError).status).toBe(413);
    }
    expect(fs.existsSync(stagingRoot)).toBe(false);

    // HTTP /local/attachments/upload early 413 + 400 validation before buffering/staging
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-att-http-w21-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const { token } = server.auth.login(
      { username: 'admin', password: 'password123', deviceName: 'w21-test' },
      server.url,
    );

    const httpStagingRoot = path.join(path.dirname(server.db.agentsDir), '.uploads');

    const qOver = new URLSearchParams({
      agentId: 'main',
      uploadId: 'http-over-1',
      filename: 'sparse.bin',
      offset: String(Number.MAX_SAFE_INTEGER - 4),
      totalSize: String(Number.MAX_SAFE_INTEGER),
    });
    const overRes = await fetch(`${server.url}/local/attachments/upload?${qOver.toString()}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('abcd'),
    });
    expect(overRes.status).toBe(413);

    const qImgOver = new URLSearchParams({
      agentId: 'main',
      uploadId: 'http-img-over',
      filename: 'huge.png',
      offset: '0',
      totalSize: String(MAX_ATTACHMENT_IMAGE_BYTES + 1),
    });
    const imgOverRes = await fetch(`${server.url}/local/attachments/upload?${qImgOver.toString()}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('abcd'),
    });
    expect(imgOverRes.status).toBe(413);

    const qBadOffset = new URLSearchParams({
      agentId: 'main',
      uploadId: 'http-bad-offset',
      filename: 'ok.txt',
      offset: '20',
      totalSize: '10',
    });
    const badOffsetRes = await fetch(`${server.url}/local/attachments/upload?${qBadOffset.toString()}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('a'),
    });
    expect(badOffsetRes.status).toBe(400);

    // Also verify RPC /api/uploadAttachmentChunk rejects oversized totalSize with 413
    const rpcOverRes = await fetch(`${server.url}/api/uploadAttachmentChunk`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: 'main',
        uploadId: 'rpc-over-1',
        filename: 'huge.pdf',
        offset: 0,
        totalSize: MAX_ATTACHMENT_DEFAULT_BYTES + 1,
        bytesBase64: Buffer.from('abcd').toString('base64'),
      }),
    });
    expect(rpcOverRes.status).toBe(413);

    expect(fs.existsSync(httpStagingRoot)).toBe(false);
  });

  it('validates staged byte count against cap in commitStagedFile() before truncateSync/sha256 and bounds cumulative chunk writes', () => {
    const { dir, svc } = createService();

    // 1. commitStagedFile rejects oversized totalSize and oversized staged file BEFORE fs.truncateSync
    const fakePart = path.join(dir, 'fake-oversized.part');
    fs.writeFileSync(fakePart, 'seed');
    fs.truncateSync(fakePart, MAX_ATTACHMENT_IMAGE_BYTES + 1); // sparse file

    const truncateSpy = vi.spyOn(fs, 'truncateSync');
    let errOverCap: unknown;
    try {
      svc.commitStagedFile('main', 'u1', 'pic.png', fakePart, MAX_ATTACHMENT_IMAGE_BYTES + 1);
    } catch (err) {
      errOverCap = err;
    }
    expect(errOverCap).toBeInstanceOf(HttpError);
    expect((errOverCap as HttpError).status).toBe(413);
    expect(truncateSpy).not.toHaveBeenCalled();

    let errStatOverCap: unknown;
    try {
      // Even if declared totalSize is small, staged file larger than cap is rejected with 413 before truncateSync
      svc.commitStagedFile('main', 'u1', 'pic.png', fakePart, 4);
    } catch (err) {
      errStatOverCap = err;
    }
    expect(errStatOverCap).toBeInstanceOf(HttpError);
    expect((errStatOverCap as HttpError).status).toBe(413);
    expect(truncateSpy).not.toHaveBeenCalled();

    // Mismatched incomplete staged file is rejected with 400 before truncateSync
    const shortPart = path.join(dir, 'short.part');
    fs.writeFileSync(shortPart, 'abc');
    let errMismatch: unknown;
    try {
      svc.commitStagedFile('main', 'u1', 'note.txt', shortPart, 100);
    } catch (err) {
      errMismatch = err;
    }
    expect(errMismatch).toBeInstanceOf(HttpError);
    expect((errMismatch as HttpError).status).toBe(400);
    expect(truncateSpy).not.toHaveBeenCalled();

    truncateSpy.mockRestore();

    // 2. Cumulative chunk writes cannot exceed declared totalSize, while exact idempotent retries still succeed
    const payload = Buffer.from('0123456789'.repeat(10)); // 100 bytes
    const first = svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'u1',
      uploadId: 'cum-1',
      filename: 'cum.txt',
      offset: 0,
      totalSize: payload.length,
      chunk: payload.subarray(0, 60),
    });
    expect(first.committedPath).toBeUndefined();

    // Exact replay of already-staged [0, 60) is idempotent (no disk write amplification)
    const replay = svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'u1',
      uploadId: 'cum-1',
      filename: 'cum.txt',
      offset: 0,
      totalSize: payload.length,
      chunk: payload.subarray(0, 60),
    });
    expect(replay.committedPath).toBeUndefined();

    // Overlapping idempotent retry [40, 100) only adds 40 new union bytes (60 + 40 = 100 <= 100) and completes cleanly
    const overlapDone = svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'u1',
      uploadId: 'cum-1',
      filename: 'cum.txt',
      offset: 40,
      totalSize: payload.length,
      chunk: payload.subarray(40, 100),
    });
    expect(overlapDone.committedPath).toBeTruthy();
    expect(fs.readFileSync(overlapDone.committedPath!)).toEqual(payload);

    // Repeating [60, 100) after completion returns the same idempotent committedPath
    const done = svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'u1',
      uploadId: 'cum-1',
      filename: 'cum.txt',
      offset: 60,
      totalSize: payload.length,
      chunk: payload.subarray(60, 100),
    });
    expect(done.committedPath).toBe(overlapDone.committedPath);

    // Out-of-bounds chunk exceeding totalSize is still rejected with 400
    expect(() =>
      svc.uploadChunkBuffer({
        agentId: 'main',
        userId: 'u1',
        uploadId: 'cum-overflow',
        filename: 'cum.txt',
        offset: 50,
        totalSize: payload.length,
        chunk: payload.subarray(40, 100),
      }),
    ).toThrow(HttpError);
  });

  it('isolates staging files per userId so concurrent uploads with the same agentId and uploadId never collide', async () => {
    const { svc, stagingRoot } = createService();

    const sharedUploadId = 'same-upload-id-42';
    const userAData = Buffer.from('AAAA-user-A-secret-payload-1111', 'utf8');
    const userBData = Buffer.from('BBBB-user-B-different-content-222222', 'utf8');

    const aMid = 12;
    const bMid = 15;

    // Interleave chunk 0 from user-a and user-b with identical agentId + uploadId + filename
    const a1 = svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'user-a',
      uploadId: sharedUploadId,
      filename: 'shared.txt',
      offset: 0,
      totalSize: userAData.length,
      chunk: userAData.subarray(0, aMid),
    });
    const b1 = svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'user-b',
      uploadId: sharedUploadId,
      filename: 'shared.txt',
      offset: 0,
      totalSize: userBData.length,
      chunk: userBData.subarray(0, bMid),
    });
    expect(a1.committedPath).toBeUndefined();
    expect(b1.committedPath).toBeUndefined();

    const stemA = sha256Hex(Buffer.from(`user-a:main:${sharedUploadId}`, 'utf8'));
    const stemB = sha256Hex(Buffer.from(`user-b:main:${sharedUploadId}`, 'utf8'));
    expect(stemA).not.toBe(stemB);
    expect(fs.existsSync(path.join(stagingRoot, `${stemA}.meta.json`))).toBe(true);
    expect(fs.existsSync(path.join(stagingRoot, `${stemB}.meta.json`))).toBe(true);

    // Complete both uploads independently
    const a2 = svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'user-a',
      uploadId: sharedUploadId,
      filename: 'shared.txt',
      offset: aMid,
      totalSize: userAData.length,
      chunk: userAData.subarray(aMid),
    });
    const b2 = svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'user-b',
      uploadId: sharedUploadId,
      filename: 'shared.txt',
      offset: bMid,
      totalSize: userBData.length,
      chunk: userBData.subarray(bMid),
    });

    expect(a2.committedPath).toBeTruthy();
    expect(b2.committedPath).toBeTruthy();
    expect(a2.committedPath).not.toBe(b2.committedPath);
    expect(fs.readFileSync(a2.committedPath!, 'utf8')).toBe(userAData.toString('utf8'));
    expect(fs.readFileSync(b2.committedPath!, 'utf8')).toBe(userBData.toString('utf8'));

    // Also verify end-to-end HTTP isolation across two distinct authenticated users sharing an agentId & uploadId
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-att-multiuser-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    server.auth.setupFirstRun({ username: 'admin1', password: 'password123' });
    await server.start(false);
    const admin2 = server.auth.createUser({ username: 'admin2', password: 'password123', role: 'admin' });
    expect(admin2.id).toBeTruthy();
    const mainAgent = server.db.getAgentRecord('main')!;
    vi.spyOn(server.db, 'canUserAccessAgent').mockImplementation((_userId, _role, aid) =>
      aid === 'main' ? mainAgent : null,
    );
    const { token: token1 } = server.auth.login(
      { username: 'admin1', password: 'password123', deviceName: 'dev1' },
      server.url,
    );
    const { token: token2 } = server.auth.login(
      { username: 'admin2', password: 'password123', deviceName: 'dev2' },
      server.url,
    );

    const postChunk = (tok: string, offset: number, totalSize: number, buf: Buffer) => {
      const q = new URLSearchParams({
        agentId: 'main',
        uploadId: 'http-shared-uid',
        filename: 'report.txt',
        offset: String(offset),
        totalSize: String(totalSize),
      });
      return fetch(`${server.url}/local/attachments/upload?${q.toString()}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/octet-stream' },
        body: buf,
      });
    };

    const p1 = Buffer.from('admin1-first|admin1-second');
    const p2 = Buffer.from('admin2-payload-is-longer-here!');
    expect((await postChunk(token1, 0, p1.length, p1.subarray(0, 12))).status).toBe(200);
    expect((await postChunk(token2, 0, p2.length, p2.subarray(0, 14))).status).toBe(200);

    const r1 = await postChunk(token1, 12, p1.length, p1.subarray(12));
    const r2 = await postChunk(token2, 14, p2.length, p2.subarray(14));
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const j1 = (await r1.json()) as { committedPath: string };
    const j2 = (await r2.json()) as { committedPath: string };
    expect(fs.readFileSync(j1.committedPath, 'utf8')).toBe(p1.toString('utf8'));
    expect(fs.readFileSync(j2.committedPath, 'utf8')).toBe(p2.toString('utf8'));
  });

  it('unlinks metaPath only after commitStagedFile() succeeds, cleans up .part on failure, and reaps orphan aged .part files in gcStaleUploads()', () => {
    const { db, svc, stagingRoot } = createService();

    // 1. Multi-chunk success: metaPath must still exist when commitStagedFile() enters, then be removed after
    const payload = Buffer.from('chunk-zero|chunk-one');
    const uidOk = 'meta-order-ok';
    const stemOk = sha256Hex(Buffer.from(`u1:main:${uidOk}`, 'utf8'));
    const metaOk = path.join(stagingRoot, `${stemOk}.meta.json`);
    const partOk = path.join(stagingRoot, `${stemOk}.part`);

    svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'u1',
      uploadId: uidOk,
      filename: 'ok.txt',
      offset: 0,
      totalSize: payload.length,
      chunk: payload.subarray(0, 10),
    });
    expect(fs.existsSync(metaOk)).toBe(true);
    expect(fs.existsSync(partOk)).toBe(true);

    const origCommit = svc.commitStagedFile.bind(svc);
    let metaExistedInsideCommit = false;
    const commitSpy = vi.spyOn(svc, 'commitStagedFile').mockImplementation((...args) => {
      metaExistedInsideCommit = fs.existsSync(metaOk);
      return origCommit(...args);
    });

    const okDone = svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'u1',
      uploadId: uidOk,
      filename: 'ok.txt',
      offset: 10,
      totalSize: payload.length,
      chunk: payload.subarray(10),
    });
    expect(okDone.committedPath).toBeTruthy();
    expect(metaExistedInsideCommit).toBe(true);
    expect(fs.existsSync(metaOk)).toBe(false);
    expect(fs.existsSync(partOk)).toBe(false);
    commitSpy.mockRestore();

    // 2. Commit failure: partPath and metaPath are both cleaned up so no orphan .part leaks
    const uidFail = 'meta-order-fail';
    const stemFail = sha256Hex(Buffer.from(`u1:main:${uidFail}`, 'utf8'));
    const metaFail = path.join(stagingRoot, `${stemFail}.meta.json`);
    const partFail = path.join(stagingRoot, `${stemFail}.part`);

    svc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'u1',
      uploadId: uidFail,
      filename: 'fail.txt',
      offset: 0,
      totalSize: payload.length,
      chunk: payload.subarray(0, 10),
    });
    expect(fs.existsSync(metaFail)).toBe(true);
    expect(fs.existsSync(partFail)).toBe(true);

    vi.spyOn(svc, 'commitStagedFile').mockImplementationOnce(() => {
      throw new Error('simulated commit failure');
    });
    expect(() =>
      svc.uploadChunkBuffer({
        agentId: 'main',
        userId: 'u1',
        uploadId: uidFail,
        filename: 'fail.txt',
        offset: 10,
        totalSize: payload.length,
        chunk: payload.subarray(10),
      }),
    ).toThrow('simulated commit failure');
    expect(fs.existsSync(metaFail)).toBe(false);
    expect(fs.existsSync(partFail)).toBe(false);

    // 3. gcStaleUploads() reaps aged orphan *.part files without matching .meta.json while keeping fresh ones
    const freshSvc = new AttachmentService(db);
    fs.mkdirSync(stagingRoot, { recursive: true });
    const agedOrphanPart = path.join(stagingRoot, 'aged-orphan.part');
    const freshOrphanPart = path.join(stagingRoot, 'fresh-orphan.part');
    const stalePairMeta = path.join(stagingRoot, 'stale-pair.meta.json');
    const stalePairPart = path.join(stagingRoot, 'stale-pair.part');
    const freshPairMeta = path.join(stagingRoot, 'fresh-pair.meta.json');
    const freshPairPart = path.join(stagingRoot, 'fresh-pair.part');

    fs.writeFileSync(agedOrphanPart, 'orphan-old');
    fs.writeFileSync(freshOrphanPart, 'orphan-fresh');
    fs.writeFileSync(stalePairMeta, '{}');
    fs.writeFileSync(stalePairPart, 'pair-old');
    fs.writeFileSync(freshPairMeta, '{}');
    fs.writeFileSync(freshPairPart, 'pair-fresh');

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(agedOrphanPart, twoHoursAgo, twoHoursAgo);
    fs.utimesSync(stalePairMeta, twoHoursAgo, twoHoursAgo);
    fs.utimesSync(stalePairPart, twoHoursAgo, twoHoursAgo);

    // First uploadChunkBuffer on freshSvc triggers gcStaleUploads() immediately
    const gcTrigger = freshSvc.uploadChunkBuffer({
      agentId: 'main',
      userId: 'u1',
      uploadId: 'gc-trigger',
      filename: 'gc.txt',
      offset: 0,
      totalSize: 2,
      chunk: Buffer.from('ok'),
    });
    expect(gcTrigger.committedPath).toBeTruthy();

    expect(fs.existsSync(agedOrphanPart)).toBe(false);
    expect(fs.existsSync(stalePairMeta)).toBe(false);
    expect(fs.existsSync(stalePairPart)).toBe(false);
    expect(fs.existsSync(freshOrphanPart)).toBe(true);
    expect(fs.existsSync(freshPairMeta)).toBe(true);
    expect(fs.existsSync(freshPairPart)).toBe(true);
  });
});
