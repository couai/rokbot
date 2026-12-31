import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const sha256Prefix = (content: string): string => createHash('sha256').update(content).digest('hex').slice(0, 16);
const EXPECTED_ETAG = `"admin-${sha256Prefix(ADMIN_HTML)}"`;

describe('RD-120 /admin/ ETag + 304 + no-cache', () => {
  let tmpDir: string;
  let server: HostServer;

  const get = (p: string, headers: Record<string, string> = {}) =>
    fetch(`${server.url}${p}`, { method: 'GET', headers, redirect: 'manual' });
  const head = (p: string, headers: Record<string, string> = {}) =>
    fetch(`${server.url}${p}`, { method: 'HEAD', headers, redirect: 'manual' });

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-rd120-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    await server.start(false);
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. legacy guard: GET /admin/ without If-None-Match -> 200, full ADMIN_HTML, quoted ETag, Cache-Control: no-cache', async () => {
    const res = await get('/admin/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('etag')).toMatch(/^"admin-[a-f0-9]{16}"$/);
    expect(await res.text()).toBe(ADMIN_HTML);
  });

  it('2. legacy guard: HEAD /admin/ without If-None-Match -> 200, no body, ETag present', async () => {
    const res = await head('/admin/');
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe(EXPECTED_ETAG);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toBe('');
  });

  it('3. GET /admin/ with matching If-None-Match -> 304, empty body, ETag + no-cache', async () => {
    const res = await get('/admin/', { 'If-None-Match': EXPECTED_ETAG });
    expect(res.status).toBe(304);
    expect(res.headers.get('etag')).toBe(EXPECTED_ETAG);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toBe('');
  });

  it('4. GET /admin/ with If-None-Match "*", weak W/ form, or list containing a match -> 304', async () => {
    for (const inm of ['*', `W/${EXPECTED_ETAG}`, `"admin-deadbeef", ${EXPECTED_ETAG}`]) {
      const res = await get('/admin/', { 'If-None-Match': inm });
      expect(res.status, inm).toBe(304);
      expect(res.headers.get('etag'), inm).toBe(EXPECTED_ETAG);
      expect(await res.text(), inm).toBe('');
    }
  });

  it('5. GET /admin/ with non-matching If-None-Match -> 200 with full body', async () => {
    const res = await get('/admin/', { 'If-None-Match': '"admin-deadbeef"' });
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe(EXPECTED_ETAG);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toBe(ADMIN_HTML);
  });

  it('6. HEAD /admin/ with matching If-None-Match -> 304 empty body', async () => {
    const res = await head('/admin/', { 'If-None-Match': EXPECTED_ETAG });
    expect(res.status).toBe(304);
    expect(res.headers.get('etag')).toBe(EXPECTED_ETAG);
    expect(await res.text()).toBe('');
  });

  it('7. ETag is derived from ADMIN_HTML via sha256 (16 hex chars) and tracks content changes', async () => {
    const res = await get('/admin/');
    expect(res.headers.get('etag')).toBe(EXPECTED_ETAG);

    const hash = sha256Prefix(ADMIN_HTML);
    expect(hash).toMatch(/^[a-f0-9]{16}$/);
    const mutatedHash = sha256Prefix(`${ADMIN_HTML}\n`);
    expect(mutatedHash).toMatch(/^[a-f0-9]{16}$/);
    expect(mutatedHash).not.toBe(hash);
  });

  it('8. GET /admin still 302 -> /admin/ with Cache-Control: no-store', async () => {
    const res = await get('/admin?view=models');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/admin/?view=models');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
