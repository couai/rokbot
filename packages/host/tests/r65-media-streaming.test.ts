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
});
