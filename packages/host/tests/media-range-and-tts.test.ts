import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { mimeForFilename } from '../src/server/attachments.js';

describe('Media HTTP Range 206, Attachment Stream & TTS Route', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  let client: HostHttpClient;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-media-range-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: false });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'desk-media', password: 'password123' },
      server.url,
    );
    token = paired.token;
    client = new HostHttpClient({ baseUrl: server.url, token });
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('maps media, audio, image, document, and archive extensions to accurate MIME types', () => {
    expect(mimeForFilename('photo.png')).toBe('image/png');
    expect(mimeForFilename('photo.jpg')).toBe('image/jpeg');
    expect(mimeForFilename('photo.webp')).toBe('image/webp');
    expect(mimeForFilename('anim.gif')).toBe('image/gif');
    expect(mimeForFilename('clip.mp4')).toBe('video/mp4');
    expect(mimeForFilename('clip.webm')).toBe('video/webm');
    expect(mimeForFilename('clip.mov')).toBe('video/quicktime');
    expect(mimeForFilename('voice.mp3')).toBe('audio/mpeg');
    expect(mimeForFilename('voice.m4a')).toBe('audio/mp4');
    expect(mimeForFilename('voice.wav')).toBe('audio/wav');
    expect(mimeForFilename('voice.ogg')).toBe('audio/ogg');
    expect(mimeForFilename('voice.aac')).toBe('audio/aac');
    expect(mimeForFilename('doc.pdf')).toBe('application/pdf');
    expect(mimeForFilename('note.txt')).toBe('text/plain');
    expect(mimeForFilename('readme.md')).toBe('text/markdown');
    expect(mimeForFilename('archive.zip')).toBe('application/zip');
  });

  it('supports RFC 7233 HTTP Range (206 / 416) and HEAD on /local/files/content', async () => {
    const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', 'utf8');
    await fetch(`${server.url}/local/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: 'main',
        fileName: 'sample.txt',
        base64: payload.toString('base64'),
        contentType: 'text/plain',
      }),
    });

    const headRes = await fetch(`${server.url}/local/files/content?agentId=main&name=sample.txt`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('accept-ranges')).toBe('bytes');
    expect(headRes.headers.get('content-length')).toBe(String(payload.length));

    const rangeRes = await fetch(`${server.url}/local/files/content?agentId=main&name=sample.txt`, {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=10-19' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('accept-ranges')).toBe('bytes');
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 10-19/${payload.length}`);
    expect(rangeRes.headers.get('content-length')).toBe('10');
    expect(await rangeRes.text()).toBe('ABCDEFGHIJ');

    const openEnded = await fetch(`${server.url}/local/files/content?agentId=main&name=sample.txt`, {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=52-' },
    });
    expect(openEnded.status).toBe(206);
    expect(openEnded.headers.get('content-range')).toBe(`bytes 52-${payload.length - 1}/${payload.length}`);
    expect(await openEnded.text()).toBe('qrstuvwxyz');

    const suffix = await fetch(`${server.url}/local/files/content?agentId=main&name=sample.txt`, {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=-6' },
    });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get('content-range')).toBe(`bytes ${payload.length - 6}-${payload.length - 1}/${payload.length}`);
    expect(await suffix.text()).toBe('uvwxyz');

    const invalid = await fetch(`${server.url}/local/files/content?agentId=main&name=sample.txt`, {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=99999-' },
    });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get('content-range')).toBe(`bytes */${payload.length}`);
  });

  it('streams chat attachments with HTTP Range 206, MIME detection, auth & traversal guards', async () => {
    const videoBytes = Buffer.alloc(4096);
    for (let i = 0; i < videoBytes.length; i += 1) {
      videoBytes[i] = i % 251;
    }
    const uploaded = await client.uploadAttachment({
      agentId: 'main',
      filename: 'demo-clip.mp4',
      bytesBase64: videoBytes.toString('base64'),
    });
    const streamUrl = `${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent(uploaded.path)}`;

    // Unauthenticated rejected
    const unauth = await fetch(streamUrl);
    expect(unauth.status).toBe(401);

    // Full stream
    const full = await fetch(streamUrl, { headers: { Authorization: `Bearer ${token}` } });
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('content-type')).toBe('video/mp4');
    expect(full.headers.get('content-disposition')).toContain('inline');
    expect(Buffer.from(await full.arrayBuffer())).toEqual(videoBytes);

    // Partial 206 seek slice
    const partial = await fetch(streamUrl, {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=1024-2047' },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 1024-2047/4096');
    expect(partial.headers.get('content-length')).toBe('1024');
    expect(Buffer.from(await partial.arrayBuffer())).toEqual(videoBytes.subarray(1024, 2048));

    // Download disposition flag
    const dl = await fetch(`${streamUrl}&download=1`, { headers: { Authorization: `Bearer ${token}` } });
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition')).toContain('attachment');

    // Traversal rejected
    const trav = await fetch(
      `${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent('/etc/../etc/passwd')}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(trav.status).toBe(403);
  });

  it('serves synthesized audio on POST /local/audio/speech (binary and JSON)', async () => {
    const binRes = await fetch(`${server.url}/local/audio/speech`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello RokBot media pipeline', voiceId: 'nova', speed: 1.1 }),
    });
    expect(binRes.status).toBe(200);
    const ct = binRes.headers.get('content-type') ?? '';
    expect(ct.startsWith('audio/')).toBe(true);
    const bytes = Buffer.from(await binRes.arrayBuffer());
    expect(bytes.length).toBeGreaterThan(44);

    const jsonRes = await fetch(`${server.url}/local/audio/speech`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ text: 'JSON TTS test', agentId: 'main' }),
    });
    expect(jsonRes.status).toBe(200);
    const parsed = (await jsonRes.json()) as { audio: string; mimeType: string };
    expect(parsed.mimeType.startsWith('audio/')).toBe(true);
    expect(Buffer.from(parsed.audio, 'base64').length).toBeGreaterThan(44);
  });
});
