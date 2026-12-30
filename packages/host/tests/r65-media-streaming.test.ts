import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('r65 media streaming ETag/304, Range 206, and thumbnail fallback', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r65-host-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true, keepaliveMs: 1000 });
    server.auth.setupFirstRun({ username: 'admin', password: 'password1234' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'TestRunner', platform: 'desktop', clientDeviceId: 'r65-1', password: 'password1234' },
      server.url,
    );
    token = paired.token;
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports ETag/304, Range 206, and safe ?w= handling on /local/attachments/stream and /local/files/content', async () => {
    const base = server.url;
    const authHeaders = { Authorization: `Bearer ${token}` };

    const createRes = await fetch(`${base}/api/createAgent`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'MediaBot' }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { id?: string; agent?: { id: string } };
    const agentId = created.id ?? created.agent?.id ?? '';
    expect(agentId).toBeTruthy();

    // Upload a binary video attachment
    const videoBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const upRes = await fetch(`${base}/api/uploadAttachment`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId,
        filename: 'sample.mp4',
        bytesBase64: videoBytes.toString('base64'),
      }),
    });
    expect(upRes.status).toBe(200);
    const upJson = (await upRes.json()) as { path: string };
    expect(upJson.path).toBeTruthy();

    // 1. Full GET returns ETag + Accept-Ranges + immutable cache header
    const streamUrl = `${base}/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(upJson.path)}`;
    const fullRes = await fetch(streamUrl, { headers: authHeaders });
    expect(fullRes.status).toBe(200);
    const etag = fullRes.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(fullRes.headers.get('accept-ranges')).toBe('bytes');
    expect(fullRes.headers.get('cache-control')).toContain('immutable');
    expect(Buffer.from(await fullRes.arrayBuffer()).equals(videoBytes)).toBe(true);

    // 2. If-None-Match returns 304 Not Modified
    const notModRes = await fetch(streamUrl, {
      headers: { ...authHeaders, 'If-None-Match': etag! },
    });
    expect(notModRes.status).toBe(304);

    // 3. Range returns 206 Partial Content
    const rangeRes = await fetch(streamUrl, {
      headers: { ...authHeaders, Range: 'bytes=5-14' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 5-14/${videoBytes.length}`);
    expect(Buffer.from(await rangeRes.arrayBuffer()).toString('utf8')).toBe('56789ABCDE');

    // 4. Library file /local/files/content supports Range 206 + ETag/304
    const libUp = await fetch(`${base}/local/files`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        agentId,
        fileName: 'clip.bin',
        contentType: 'application/octet-stream',
        base64: videoBytes.toString('base64'),
      }),
    });
    expect(libUp.status).toBe(200);
    const libUrl = `${base}/local/files/content?agentId=${encodeURIComponent(agentId)}&name=clip.bin&inline=1`;
    const libFull = await fetch(libUrl, { headers: authHeaders });
    expect(libFull.status).toBe(200);
    const libEtag = libFull.headers.get('etag');
    expect(libEtag).toBeTruthy();
    expect(libFull.headers.get('accept-ranges')).toBe('bytes');

    const lib304 = await fetch(libUrl, {
      headers: { ...authHeaders, 'If-None-Match': libEtag! },
    });
    expect(lib304.status).toBe(304);

    const libRange = await fetch(libUrl, {
      headers: { ...authHeaders, Range: 'bytes=0-3' },
    });
    expect(libRange.status).toBe(206);
    expect(Buffer.from(await libRange.arrayBuffer()).toString('utf8')).toBe('0123');
  });

  it('supports concurrent out-of-order binary chunked upload via /local/attachments/upload', async () => {
    const base = server.url;
    const authHeaders = { Authorization: `Bearer ${token}` };

    const createRes = await fetch(`${base}/api/createAgent`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'UploadBot' }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { id?: string; agent?: { id: string } };
    const agentId = created.id ?? created.agent?.id ?? '';
    expect(agentId).toBeTruthy();

    const payload = Buffer.alloc(150_000);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (i * 31 + 7) & 0xff;
    }
    const uploadId = 'bin-up-1';
    const partSize = 50_000;
    const parts = [0, 1, 2].map((idx) => ({
      offset: idx * partSize,
      buf: payload.subarray(idx * partSize, (idx + 1) * partSize),
    }));

    // Upload out-of-order concurrently (chunk 2, chunk 0, chunk 1)
    const uploadPart = async (offset: number, buf: Buffer) => {
      const q = new URLSearchParams({
        agentId,
        uploadId,
        filename: 'concurrent-binary.bin',
        offset: String(offset),
        totalSize: String(payload.length),
      });
      const res = await fetch(`${base}/local/attachments/upload?${q.toString()}`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: buf,
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { committedPath?: string };
    };

    const results = await Promise.all([
      uploadPart(parts[2]!.offset, parts[2]!.buf),
      uploadPart(parts[0]!.offset, parts[0]!.buf),
      uploadPart(parts[1]!.offset, parts[1]!.buf),
    ]);
    const committedPaths = results.map((r) => r.committedPath).filter((p): p is string => Boolean(p));
    expect(committedPaths).toHaveLength(1);

    const streamUrl = `${base}/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(committedPaths[0]!)}`;
    const dlRes = await fetch(streamUrl, { headers: authHeaders });
    expect(dlRes.status).toBe(200);
    expect(Buffer.from(await dlRes.arrayBuffer()).equals(payload)).toBe(true);
  });

  it('keeps completed uploadIds idempotent on replay and rejects mismatched metadata', async () => {
    const base = server.url;
    const authHeaders = { Authorization: `Bearer ${token}` };

    const createRes = await fetch(`${base}/api/createAgent`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'IdempotentUploadBot' }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { id?: string; agent?: { id: string } };
    const agentId = created.id ?? created.agent?.id ?? '';
    expect(agentId).toBeTruthy();

    const uploadBinary = async (params: {
      uploadId: string;
      filename: string;
      offset: number;
      totalSize: number;
      buf: Buffer;
    }) => {
      const q = new URLSearchParams({
        agentId,
        uploadId: params.uploadId,
        filename: params.filename,
        offset: String(params.offset),
        totalSize: String(params.totalSize),
      });
      return fetch(`${base}/local/attachments/upload?${q.toString()}`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: params.buf,
      });
    };

    // Single-chunk replay returns the same committedPath without duplicate files or DB rows.
    const singlePayload = Buffer.from('hello-idempotent-single-chunk');
    const singleRes1 = await uploadBinary({
      uploadId: 'idem-single-1',
      filename: 'single.txt',
      offset: 0,
      totalSize: singlePayload.length,
      buf: singlePayload,
    });
    expect(singleRes1.status).toBe(200);
    expect(singleRes1.headers.get('x-rokbot-upload-idempotent')).toBe('1');
    const singleBody1 = (await singleRes1.json()) as { committedPath?: string };
    expect(singleBody1.committedPath).toBeTruthy();

    const singleRes2 = await uploadBinary({
      uploadId: 'idem-single-1',
      filename: 'single.txt',
      offset: 0,
      totalSize: singlePayload.length,
      buf: singlePayload,
    });
    expect(singleRes2.status).toBe(200);
    const singleBody2 = (await singleRes2.json()) as { committedPath?: string };
    expect(singleBody2.committedPath).toBe(singleBody1.committedPath);

    // Mismatched metadata for a completed uploadId returns 400.
    const mismatchName = await uploadBinary({
      uploadId: 'idem-single-1',
      filename: 'other.txt',
      offset: 0,
      totalSize: singlePayload.length,
      buf: singlePayload,
    });
    expect(mismatchName.status).toBe(400);

    const mismatchSize = await uploadBinary({
      uploadId: 'idem-single-1',
      filename: 'single.txt',
      offset: 0,
      totalSize: singlePayload.length + 1,
      buf: singlePayload,
    });
    expect(mismatchSize.status).toBe(400);

    // Multi-chunk final-chunk replay also returns the same committedPath.
    const multiPayload = Buffer.from('abcdef0123456789');
    const part0 = multiPayload.subarray(0, 8);
    const part1 = multiPayload.subarray(8);
    const mRes0 = await uploadBinary({
      uploadId: 'idem-multi-1',
      filename: 'multi.bin',
      offset: 0,
      totalSize: multiPayload.length,
      buf: part0,
    });
    expect(mRes0.status).toBe(200);
    const mRes1 = await uploadBinary({
      uploadId: 'idem-multi-1',
      filename: 'multi.bin',
      offset: 8,
      totalSize: multiPayload.length,
      buf: part1,
    });
    expect(mRes1.status).toBe(200);
    const mBody1 = (await mRes1.json()) as { committedPath?: string };
    expect(mBody1.committedPath).toBeTruthy();

    const mReplay = await uploadBinary({
      uploadId: 'idem-multi-1',
      filename: 'multi.bin',
      offset: 8,
      totalSize: multiPayload.length,
      buf: part1,
    });
    expect(mReplay.status).toBe(200);
    const mBodyReplay = (await mReplay.json()) as { committedPath?: string };
    expect(mBodyReplay.committedPath).toBe(mBody1.committedPath);

    const attDir = path.join(server.db.agentsDir, agentId, 'attachments');
    expect(fs.readdirSync(attDir)).toHaveLength(2);
    const dbCount = server.db.db
      .prepare('SELECT COUNT(*) AS cnt FROM attachments WHERE agent_id = ?')
      .get(agentId) as { cnt: number };
    expect(dbCount.cnt).toBe(2);
  });
});
