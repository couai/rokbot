import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_COOKIE_NAME } from '../src/auth/service.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { pullFromLegacyHost } from '../src/server/legacy-migrate.js';
import { sha256Hex } from '../src/util/ids.js';

function createTarBuffer(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content;
    const hdr = Buffer.alloc(512, 0);
    Buffer.from(entry.name, 'utf8').copy(hdr, 0, 0, 100);
    Buffer.from('0000644\0', 'ascii').copy(hdr, 100);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 108);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 116);
    Buffer.from(data.length.toString(8).padStart(11, '0') + '\0', 'ascii').copy(hdr, 124);
    Buffer.from(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 'ascii').copy(hdr, 136);
    Buffer.from('        ', 'ascii').copy(hdr, 148);
    hdr[156] = '0'.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(hdr, 257);
    Buffer.from('00', 'ascii').copy(hdr, 263);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(hdr, 148);
    blocks.push(hdr);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

describe('Admin Routes & Migration Security/Perf Hardening (W7)', () => {
  const servers: HostServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env.ROKBOT_MIGRATE_SAFE_DIRS;
    delete process.env.ROKBOT_MIGRATE_ALLOW_ANY_LOCAL_PATH;
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function startAdminHost(): Promise<{
    server: HostServer;
    baseUrl: string;
    cookie: string;
    headers: Record<string, string>;
    adminId: string;
  }> {
    const dataDir = mkTemp('rokbot-w7-host-');
    const server = createHostServer({ port: 0, host: '127.0.0.1', dataDir, forceDemoLlm: true });
    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'AdminPassword!1' });
    await server.start(false);
    servers.push(server);

    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Origin: server.url },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword!1' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    return {
      server,
      baseUrl: server.url,
      cookie,
      headers: { Cookie: cookie, Origin: server.url, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      adminId: admin.id,
    };
  }

  describe('1. Legacy remote migration SSRF, redirects, multipart streaming & localPath confinement', () => {
    it('blocks metadata, private IPs, DNS rebinding, and 3xx redirects in pullFromLegacyHost', async () => {
      const fetchSpy = vi.fn(async () => new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/' } }));

      for (const badUrl of [
        'http://169.254.169.254',
        'http://[::ffff:169.254.169.254]',
        'http://metadata.google.internal',
        'http://100.100.100.200',
        'http://10.0.0.5:7891',
        'http://192.168.1.10:7891',
      ]) {
        await expect(
          pullFromLegacyHost({ baseUrl: badUrl, password: 'pw', fetchImpl: fetchSpy as unknown as typeof fetch }),
        ).rejects.toMatchObject({ status: 403 });
      }
      await expect(
        pullFromLegacyHost({
          baseUrl: 'http://127.0.0.1:7891',
          password: 'pw',
          allowLocalhost: false,
          fetchImpl: fetchSpy as unknown as typeof fetch,
        }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        pullFromLegacyHost({
          baseUrl: 'https://rebind.example.com',
          password: 'pw',
          lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
          fetchImpl: fetchSpy as unknown as typeof fetch,
        }),
      ).rejects.toMatchObject({ status: 403 });
      expect(fetchSpy).not.toHaveBeenCalled();

      // 3xx redirect must be rejected even if fetchImpl returns a 302
      await expect(
        pullFromLegacyHost({
          baseUrl: 'https://safe-host.example.com',
          password: 'pw',
          lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
          fetchImpl: fetchSpy as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/redirect/i);
      expect(fetchSpy).toHaveBeenCalled();
      expect((fetchSpy.mock.calls[0] as unknown[] | undefined)?.[1]).toMatchObject({ redirect: 'error' });
    });

    it('streams multipart/form-data archive uploads cleanly across small chunks without full-RAM buffering', async () => {
      const { baseUrl, cookie } = await startAdminHost();
      const tgz = gzipSync(
        createTarBuffer([
          {
            name: './settings.json',
            content: JSON.stringify({ userTimeZone: 'Asia/Shanghai' }),
          },
        ]),
      );
      const boundary = '----RokBotBoundary777';
      const preamble = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="streamed.tgz"\r\nContent-Type: application/gzip\r\n\r\n`,
        'utf8',
      );
      const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      const fullMultipart = Buffer.concat([preamble, tgz, epilogue]);

      // Send over raw http.request in tiny 19-byte chunks so boundary/header splitting is exercised
      const target = new URL(`${baseUrl}/admin/api/migrate/legacy/archive/preview`);
      const resp = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: target.hostname,
            port: Number(target.port),
            path: target.pathname,
            method: 'POST',
            headers: {
              Cookie: cookie,
              Origin: baseUrl,
              'x-rokbot-csrf': '1',
              'Content-Type': `multipart/form-data; boundary="${boundary}"`,
              'Content-Length': fullMultipart.length,
            },
          },
          (res) => {
            const out: Buffer[] = [];
            res.on('data', (c: Buffer) => out.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(out).toString('utf8') }));
          },
        );
        req.on('error', reject);
        for (let off = 0; off < fullMultipart.length; off += 19) {
          req.write(fullMultipart.subarray(off, Math.min(fullMultipart.length, off + 19)));
        }
        req.end();
      });

      expect(resp.status).toBe(200);
      const json = JSON.parse(resp.body) as { ok: boolean; preview: { previewId: string } };
      expect(json.ok).toBe(true);
      expect(json.preview.previewId).toBeTruthy();

      // Missing file field returns 400
      const emptyMultipart = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="other"\r\n\r\nval\r\n--${boundary}--\r\n`);
      const badRes = await fetch(`${baseUrl}/admin/api/migrate/legacy/archive/preview`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: baseUrl,
          'x-rokbot-csrf': '1',
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body: emptyMultipart,
      });
      expect(badRes.status).toBe(400);
    });

    it('restricts localPath archive preview to safe backup/temp directories and blocks traversal/symlinks', async () => {
      const { baseUrl, headers } = await startAdminHost();

      const travRes = await fetch(`${baseUrl}/admin/api/migrate/legacy/archive/preview`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ localPath: `${os.tmpdir()}/../../etc/passwd` }),
      });
      expect(travRes.status).toBe(400);

      const outsideRes = await fetch(`${baseUrl}/admin/api/migrate/legacy/archive/preview`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ localPath: '/etc/passwd' }),
      });
      expect(outsideRes.status).toBe(403);

      // Symlink inside tmpdir pointing outside safe roots must be rejected
      const linkDir = mkTemp('rokbot-w7-sym-');
      const outsideTarget = path.resolve(process.cwd(), 'package.json');
      const symlinkPath = path.join(linkDir, 'escape-link.json');
      fs.symlinkSync(outsideTarget, symlinkPath);
      const symRes = await fetch(`${baseUrl}/admin/api/migrate/legacy/archive/preview`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ localPath: symlinkPath }),
      });
      expect(symRes.status).toBe(403);
    });
  });

  describe('2. Backup & CSV Export Hardening', () => {
    it('neutralizes CSV formula injection in /admin/api/usage/export.csv', async () => {
      const { server, baseUrl, cookie, adminId } = await startAdminHost();
      server.db.recordUsage({
        userId: adminId,
        agentId: '=CMD("calc")',
        providerId: '+1+1',
        profileId: '-2+3',
        model: '@SUM(1,2)',
        status: '\t=HYPERLINK("http://evil")',
        input: 42,
        output: 10,
      });
      server.db.recordUsage({
        userId: adminId,
        agentId: '  =1+1',
        providerId: '\r=2+2',
        profileId: 'safe-prof',
        model: 'safe-model',
        status: 'ok',
        input: 1,
        output: 2,
      });

      const res = await fetch(`${baseUrl}/admin/api/usage/export.csv?range=30d`, { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      const csv = await res.text();
      expect(csv).toContain(`"'=CMD(""calc"")"`);
      expect(csv).toContain(`"'+1+1"`);
      expect(csv).toContain(`"'-2+3"`);
      expect(csv).toContain(`"'@SUM(1,2)"`);
      expect(csv).toContain(`"'\t=HYPERLINK(""http://evil"")"`);
      expect(csv).toContain(`"'  =1+1"`);
      expect(csv).toContain(`"'\r=2+2"`);
      expect(csv).toContain(`"42"`);
    });

    it('rejects SSRF webhook targetUrls and unsafe connector configs on /backup/restore and /backup/import', async () => {
      const { server, baseUrl, headers } = await startAdminHost();

      for (const endpoint of ['/admin/api/backup/restore', '/admin/api/backup/import']) {
        const badWebhookPayload = {
          sections: {
            agents: [{ id: 'should-not-insert', name: 'Ghost' }],
            webhooks: [{ id: 'wh-evil', name: 'Evil', targetUrl: 'http://169.254.169.254/latest/meta-data/' }],
          },
        };
        const whRes = await fetch(`${baseUrl}${endpoint}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(badWebhookPayload),
        });
        expect(whRes.status).toBe(400);
        expect(server.db.getAgentRecord('should-not-insert')).toBeNull();

        for (const badConn of [
          { id: 'c1', name: 'FileUrl', kind: 'mcp-http', url: 'file:///etc/passwd' },
          { id: 'c2', name: 'MetaUrl', kind: 'mcp-http', url: 'http://metadata.google.internal/v1' },
          { id: 'c3', name: 'ShellCmd', kind: 'stdio', config: { command: '/bin/sh', args: ['-c', 'id'] } },
          { id: 'c4', name: 'MetaCharCmd', kind: 'stdio', config: { command: 'npx;whoami' } },
          {
            id: 'c5',
            name: 'EnvInj',
            kind: 'stdio',
            config: { command: 'npx', env: { NODE_OPTIONS: '--require /tmp/evil.js' } },
          },
        ]) {
          const connRes = await fetch(`${baseUrl}${endpoint}`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ sections: { connectors: [badConn] } }),
          });
          expect(connRes.status).toBe(400);
        }
      }

      // Valid safe builtin stdio + https connector + https webhook succeed
      const goodSections = {
        connectors: [
          { id: 'mcp-git', catalogId: 'mcp-git', name: 'Git', kind: 'mcp-stdio', enabled: true, config: { command: 'builtin:mcp-git', args: [] } },
          { id: 'safe-http', name: 'Safe MCP', kind: 'mcp-http', url: 'https://mcp.example.com/sse', enabled: true },
        ],
        webhooks: [{ id: 'wh-safe', name: 'Safe Hook', targetUrl: 'https://hooks.example.com/cb', enabled: true }],
      };
      const checksumSha256 = createHash('sha256').update(JSON.stringify(goodSections)).digest('hex');
      const okRes = await fetch(`${baseUrl}/admin/api/backup/restore`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sections: goodSections, checksumSha256 }),
      });
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as { ok: boolean; restored: { connectors: number; webhooks: number } };
      expect(okJson.ok).toBe(true);
      expect(okJson.restored.connectors).toBe(2);
      expect(okJson.restored.webhooks).toBe(1);
    });
  });

  describe('3. Webhooks URL Validation & Invite Token Pruning', () => {
    it('validates targetUrl on POST /webhooks and PATCH /webhooks/:id matching admin localhost policy', async () => {
      const { baseUrl, headers } = await startAdminHost();

      for (const badUrl of [
        'http://169.254.169.254/latest',
        'http://metadata.google.internal/computeMetadata',
        'http://10.0.0.1:8080/hook',
        'file:///etc/passwd',
        'not-a-valid-url',
      ]) {
        const res = await fetch(`${baseUrl}/admin/api/webhooks`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'Bad', targetUrl: badUrl }),
        });
        expect(res.status).toBe(400);
      }

      // Admin localhost and public https are allowed
      const localRes = await fetch(`${baseUrl}/admin/api/webhooks`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'LocalAdmin', targetUrl: 'http://127.0.0.1:9999/hook' }),
      });
      expect(localRes.status).toBe(201);
      const { id } = (await localRes.json()) as { id: string };

      const badPatch = await fetch(`${baseUrl}/admin/api/webhooks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ targetUrl: 'http://192.168.1.50/hook' }),
      });
      expect(badPatch.status).toBe(400);

      const goodPatch = await fetch(`${baseUrl}/admin/api/webhooks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ targetUrl: 'https://hooks.example.com/updated' }),
      });
      expect(goodPatch.status).toBe(200);
    });

    it('prunes expired and revoked invite_tokens on read and write', async () => {
      const { server, baseUrl, headers, cookie } = await startAdminHost();
      const now = Date.now();
      server.db.setJsonScope('invite_tokens', [
        { id: 'inv-expired', token: 'tok-exp', label: 'Expired', role: 'member', maxUses: 1, uses: 0, createdAtMs: now - 50_000, expiresAtMs: now - 1_000, revokedAtMs: null },
        { id: 'inv-revoked', token: 'tok-rev', label: 'Revoked', role: 'member', maxUses: 1, uses: 0, createdAtMs: now - 50_000, expiresAtMs: now + 60_000, revokedAtMs: now - 500 },
        { id: 'inv-active', token: 'tok-act', label: 'Active', role: 'member', maxUses: 1, uses: 0, createdAtMs: now - 10_000, expiresAtMs: now + 3600_000, revokedAtMs: null },
      ]);

      // GET /invites prunes expired + revoked and persists
      const listRes = await fetch(`${baseUrl}/admin/api/invites`, { headers: { Cookie: cookie } });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { invites: Array<{ id: string }> };
      expect(listJson.invites.map((i) => i.id)).toEqual(['inv-active']);
      const storedAfterGet = server.db.getJsonScope<Array<{ id: string }>>('invite_tokens', []);
      expect(storedAfterGet.map((i) => i.id)).toEqual(['inv-active']);

      // Seed another expired one, then POST /invites -> pruned before write
      server.db.setJsonScope('invite_tokens', [
        ...storedAfterGet,
        { id: 'inv-expired-2', token: 'tok-exp-2', label: 'Expired2', role: 'member', maxUses: 1, uses: 0, createdAtMs: now - 50_000, expiresAtMs: now - 1_000, revokedAtMs: null },
      ]);
      const createRes = await fetch(`${baseUrl}/admin/api/invites`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ label: 'Fresh' }),
      });
      expect(createRes.status).toBe(201);
      const storedAfterPost = server.db.getJsonScope<Array<{ id: string }>>('invite_tokens', []);
      expect(storedAfterPost.some((i) => i.id === 'inv-expired-2')).toBe(false);
      expect(storedAfterPost.some((i) => i.id === 'inv-active')).toBe(true);
    });
  });

  describe('4. Users PATCH password audit/revocation & DELETE async fs cleanup', () => {
    it('records security audit and revokes sessions/devices on PATCH /users/:id password update', async () => {
      const { server, baseUrl, headers, cookie, adminId } = await startAdminHost();
      const createRes = await fetch(`${baseUrl}/admin/api/users`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ username: 'alice', displayName: 'Alice', password: 'alice-password-1', role: 'admin' }),
      });
      expect(createRes.status).toBe(201);
      const aliceId = ((await createRes.json()) as { user: { id: string } }).user.id;

      // Create an admin session and a device for Alice
      const aliceSess = server.auth.createAdminSession('alice', 'alice-password-1');
      const aliceDev = server.auth.login(
        { username: 'alice', password: 'alice-password-1', deviceName: 'Alice Laptop', platform: 'desktop' },
        baseUrl,
      );

      const patchRes = await fetch(`${baseUrl}/admin/api/users/${encodeURIComponent(aliceId)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ password: 'alice-password-2' }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as { ok: boolean; revokedSessions: number; revokedDevices: number };
      expect(patchJson.ok).toBe(true);
      expect(patchJson.revokedSessions).toBe(1);
      expect(patchJson.revokedDevices).toBe(1);

      // Verify Alice's admin session & device are invalidated
      const sessRow = server.db.db.prepare('SELECT id FROM admin_sessions WHERE id = ?').get(sha256Hex(aliceSess.sessionId));
      expect(sessRow).toBeUndefined();
      expect(server.db.getDeviceById(aliceDev.deviceId)?.revokedAtMs).toBeTruthy();

      // Verify security audit recorded
      const audits = server.db.listSecurityAuditLogs(20);
      expect(
        audits.some((a) => a.eventType === 'admin_user_password_reset' && a.targetId === aliceId && a.actorUserId === adminId),
      ).toBe(true);

      // Updating own password preserves caller's current admin session cookie
      const selfCookieSid = cookie.split('=')[1]!;
      const selfPatch = await fetch(`${baseUrl}/admin/api/users/${encodeURIComponent(adminId)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ password: 'AdminPassword!2' }),
      });
      expect(selfPatch.status).toBe(200);
      const stillAlive = server.db.db.prepare('SELECT id FROM admin_sessions WHERE id = ?').get(sha256Hex(selfCookieSid));
      expect(stillAlive).toBeDefined();
      void ADMIN_COOKIE_NAME;
    });

    it('uses async fs.promises.rm (not fs.rmSync) when deleting a user', async () => {
      const { server, baseUrl, headers } = await startAdminHost();
      const createRes = await fetch(`${baseUrl}/admin/api/users`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ username: 'charlie', password: 'charlie-password-1', role: 'member' }),
      });
      const charlieId = ((await createRes.json()) as { user: { id: string } }).user.id;
      const owned = server.db.listOwnedAgentRecords(charlieId)[0]!;
      const agentDir = path.join(server.db.agentsDir, owned.id);
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, 'note.txt'), 'temp');
      const memPath = server.db.getUserMemoryPath(charlieId);
      fs.mkdirSync(path.dirname(memPath), { recursive: true });
      fs.writeFileSync(memPath, 'charlie memory');

      const rmSyncSpy = vi.spyOn(fs, 'rmSync');
      const rmPromiseSpy = vi.spyOn(fs.promises, 'rm');

      const delRes = await fetch(`${baseUrl}/admin/api/users/${encodeURIComponent(charlieId)}`, {
        method: 'DELETE',
        headers,
      });
      expect(delRes.status).toBe(200);
      expect(rmSyncSpy).not.toHaveBeenCalled();
      expect(rmPromiseSpy).toHaveBeenCalled();
      expect(fs.existsSync(agentDir)).toBe(false);
      expect(fs.existsSync(memPath)).toBe(false);
    });
  });

  describe('5. Skills GET N+1 Elimination', () => {
    it('loads pendingReviewCount for GET /admin/api/skills with a single aggregated skill_reviews query', async () => {
      const { server, baseUrl, cookie, adminId } = await startAdminHost();
      const now = Date.now();
      for (const [id, name] of [
        ['sk-a', 'Alpha'],
        ['sk-b', 'Beta'],
        ['sk-c', 'Gamma'],
      ] as const) {
        server.db.db
          .prepare(
            'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
          )
          .run(id, 'main', name, 'desc', 'content', adminId, now, now);
      }
      server.db.db
        .prepare(
          "INSERT INTO skill_reviews (id, agent_id, skill_id, skill_name, proposed_content, status, created_at_ms) VALUES ('rev-1', 'main', 'sk-a', 'Alpha', 'x', 'pending', ?)",
        )
        .run(now);
      server.db.db
        .prepare(
          "INSERT INTO skill_reviews (id, agent_id, skill_id, skill_name, proposed_content, status, created_at_ms) VALUES ('rev-2', 'main', 'sk-a', 'Alpha', 'y', 'pending', ?)",
        )
        .run(now);
      server.db.db
        .prepare(
          "INSERT INTO skill_reviews (id, agent_id, skill_id, skill_name, proposed_content, status, created_at_ms) VALUES ('rev-3', 'main', 'sk-b', 'Beta', 'z', 'approved', ?)",
        )
        .run(now);

      const prepareSpy = vi.spyOn(server.db.db, 'prepare');
      const res = await fetch(`${baseUrl}/admin/api/skills`, { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        skills: Array<{ id: string; pendingReviewCount: number }>;
      };
      const byId = new Map(json.skills.map((s) => [s.id, s.pendingReviewCount]));
      expect(byId.get('sk-a')).toBe(2);
      expect(byId.get('sk-b')).toBe(0);
      expect(byId.get('sk-c')).toBe(0);

      const reviewQueries = prepareSpy.mock.calls
        .map(([sql]) => String(sql))
        .filter((sql) => sql.includes('skill_reviews'));
      expect(reviewQueries).toHaveLength(1);
    });
  });
});
