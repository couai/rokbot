import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

async function startHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-library-links-w28-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  const paired = server.auth.pair(
    { deviceName: 'W28Test', platform: 'desktop', clientDeviceId: 'w28-dev-1', password: 'password123' },
    server.url,
  );
  const client = new HostHttpClient({ baseUrl: server.url, token: paired.token });
  cleanups.push({ server, dir });
  return { dir, server, token: paired.token, client };
}

describe('POST /local/library/links URL scheme hardening', () => {
  it('rejects unsafe URL schemes with 400 and does not persist them', async () => {
    const { server, token, client } = await startHost();

    const unsafeUrls = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'vbscript:msgbox(1)',
    ];

    for (const unsafeUrl of unsafeUrls) {
      const res = await fetch(`${server.url}/local/library/links`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ agentId: 'main', url: unsafeUrl, title: 'Unsafe' }),
      });
      expect(res.status, `expected 400 for ${unsafeUrl}`).toBe(400);
      const payload = (await res.json()) as { error?: string; message?: string };
      const msg = payload.error ?? payload.message ?? JSON.stringify(payload);
      expect(msg).toContain('url must use http:// or https://');
    }

    const listed = await client.listLibraryLinks({ agentId: 'main' });
    expect(listed.links).toEqual([]);

    const unified = await client.listUnifiedLibrary({ agentId: 'main', kind: 'link' });
    expect(unified.items).toEqual([]);
  });

  it('allows valid https:// and http:// URLs and preserves hostname extraction', async () => {
    const { server, token, client } = await startHost();

    const validUrls = [
      { url: 'https://example.com/docs', title: 'HTTPS Docs', hostname: 'example.com' },
      { url: 'http://example.com/legacy', title: 'HTTP Legacy', hostname: 'example.com' },
    ];

    for (const item of validUrls) {
      const res = await fetch(`${server.url}/local/library/links`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ agentId: 'main', url: item.url, title: item.title }),
      });
      expect(res.status).toBe(201);
      const created = (await res.json()) as {
        ok: boolean;
        link: { url: string; title: string; hostname: string };
      };
      expect(created.ok).toBe(true);
      expect(created.link.url).toBe(item.url);
      expect(created.link.title).toBe(item.title);
      expect(created.link.hostname).toBe(item.hostname);
    }

    const listed = await client.listLibraryLinks({ agentId: 'main' });
    expect(listed.links).toHaveLength(2);
    expect(listed.links.map((l) => l.url).sort()).toEqual([
      'http://example.com/legacy',
      'https://example.com/docs',
    ]);
  });
});
