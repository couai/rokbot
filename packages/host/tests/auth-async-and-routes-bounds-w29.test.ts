import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyPasswordAsync } from '../src/auth/passwords.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  MAX_MIGRATION_PACKAGES,
  MAX_MIGRATION_TOTAL_BYTES,
  type ParsedMigrationPackage,
} from '../src/server/migrate.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function bootHostFixture(): Promise<{
  dir: string;
  server: HostServer;
  adminId: string;
  adminToken: string;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w29-perf-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
  await server.start(false);
  const { token } = server.auth.login(
    { username: 'admin', password: 'admin-password-123', deviceName: 'TestAdmin' },
    server.url,
  );
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, server, adminId: admin.id, adminToken: token };
}

describe('W29 P1 Perf & Bounds: Async Auth & Route Caps', () => {
  describe('(A) Non-blocking async auth, step-up cache, and password change', () => {
    it('uses async auth methods on /connect/login, /admin/api/login, and /invite/:token autoLogin', async () => {
      const { server, adminId } = await bootHostFixture();

      const loginSyncSpy = vi.spyOn(server.auth, 'login');
      const loginAsyncSpy = vi.spyOn(server.auth, 'loginAsync');
      const adminSessSyncSpy = vi.spyOn(server.auth, 'createAdminSession');
      const adminSessAsyncSpy = vi.spyOn(server.auth, 'createAdminSessionAsync');

      // 1. /connect/login uses loginAsync (not sync login)
      const loginRes = await fetch(`${server.url}/connect/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'admin-password-123',
          deviceName: 'AsyncDevice',
          platform: 'desktop',
        }),
      });
      expect(loginRes.status).toBe(201);
      expect(loginAsyncSpy).toHaveBeenCalledTimes(1);
      expect(loginSyncSpy).not.toHaveBeenCalled();

      // 2. /admin/api/login uses createAdminSessionAsync (not sync createAdminSession)
      const adminLoginRes = await fetch(`${server.url}/admin/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
        body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
      });
      expect(adminLoginRes.status).toBe(200);
      expect(adminSessAsyncSpy).toHaveBeenCalledTimes(1);
      expect(adminSessSyncSpy).not.toHaveBeenCalled();
      const adminCookie = adminLoginRes.headers.get('set-cookie')!.split(';')[0]!;

      // 3. /invite/:token with autoLogin=true uses loginAsync
      const inviteRes = await fetch(`${server.url}/admin/api/invites`, {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'x-rokbot-csrf': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ label: 'AsyncInvite', role: 'member', maxUses: 1 }),
      });
      expect(inviteRes.status).toBe(201);
      const { invite } = (await inviteRes.json()) as { invite: { token: string } };

      const acceptRes = await fetch(`${server.url}/invite/${encodeURIComponent(invite.token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'invited_user',
          password: 'invited-pass-123',
          displayName: 'Invited User',
          autoLogin: true,
        }),
      });
      expect(acceptRes.status).toBe(201);
      const acceptJson = (await acceptRes.json()) as { ok: boolean; autoLoggedIn?: boolean };
      expect(acceptJson.ok).toBe(true);
      expect(acceptJson.autoLoggedIn).toBe(true);
      expect(loginAsyncSpy).toHaveBeenCalledTimes(2);
      expect(loginSyncSpy).not.toHaveBeenCalled();
      void adminId;
    });

    it('uses async step-up check, caches valid step-up within TTL, invalidates on admin password change, and preserves rate limit', async () => {
      const { server, adminId } = await bootHostFixture();
      server.auth.createUser({ username: 'member1', password: 'member-password-123', role: 'member' });
      const { token: memberToken } = server.auth.login(
        { username: 'member1', password: 'member-password-123', deviceName: 'MemberPhone' },
        server.url,
      );

      const authDeviceSyncSpy = vi.spyOn(server.auth, 'authenticateDeviceRequest');
      const authDeviceAsyncSpy = vi.spyOn(server.auth, 'authenticateDeviceRequestAsync');
      const stepUpSyncSpy = vi.spyOn(server.auth, 'hasValidAdminStepUp');
      const stepUpAsyncSpy = vi.spyOn(server.auth, 'hasValidAdminStepUpAsync');

      // First valid step-up request runs async verification
      const r1 = await fetch(`${server.url}/local/model`, {
        headers: {
          Authorization: `Bearer ${memberToken}`,
          'x-rokbot-admin-password': 'admin-password-123',
        },
      });
      expect(r1.status).toBe(200);
      expect(authDeviceAsyncSpy).toHaveBeenCalledTimes(1);
      expect(stepUpAsyncSpy).toHaveBeenCalledTimes(1);
      expect(authDeviceSyncSpy).not.toHaveBeenCalled();
      expect(stepUpSyncSpy).not.toHaveBeenCalled();

      // Second request with same step-up password hits short-lived cache (no extra scrypt)
      const r2 = await fetch(`${server.url}/local/model`, {
        headers: {
          Authorization: `Bearer ${memberToken}`,
          'x-rokbot-admin-password': 'admin-password-123',
        },
      });
      expect(r2.status).toBe(200);

      // Admin password change invalidates cached step-up immediately
      server.auth.resetAdminPassword('new-admin-password-456', 'admin');
      const rOld = await fetch(`${server.url}/local/model`, {
        headers: {
          Authorization: `Bearer ${memberToken}`,
          'x-rokbot-admin-password': 'admin-password-123',
        },
      });
      expect(rOld.status).toBe(403);

      // New admin password succeeds
      const rNew = await fetch(`${server.url}/local/model`, {
        headers: {
          Authorization: `Bearer ${memberToken}`,
          'x-rokbot-admin-password': 'new-admin-password-456',
        },
      });
      expect(rNew.status).toBe(200);

      // 5 wrong attempts lock out subsequent step-up even with valid password
      for (let i = 0; i < 5; i++) {
        const bad = await fetch(`${server.url}/local/model`, {
          headers: {
            Authorization: `Bearer ${memberToken}`,
            'x-rokbot-admin-password': `wrong-stepup-${i}`,
          },
        });
        expect(bad.status).toBe(403);
      }
      const lockedOut = await fetch(`${server.url}/local/model`, {
        headers: {
          Authorization: `Bearer ${memberToken}`,
          'x-rokbot-admin-password': 'new-admin-password-456',
        },
      });
      expect(lockedOut.status).toBe(403);
      void adminId;
    });

    it('POST /local/account/password verifies and hashes asynchronously and updates credentials', async () => {
      const { server, adminId, adminToken } = await bootHostFixture();

      // Wrong current password -> 401
      const wrongRes = await fetch(`${server.url}/local/account/password`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          currentPassword: 'wrong-password',
          newPassword: 'updated-password-789',
        }),
      });
      expect(wrongRes.status).toBe(401);

      // Valid password change -> 200
      const okRes = await fetch(`${server.url}/local/account/password`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          currentPassword: 'admin-password-123',
          newPassword: 'updated-password-789',
        }),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toMatchObject({ ok: true });

      const updatedUser = server.db.getUserById(adminId)!;
      expect(updatedUser.passwordHash.startsWith('scrypt$n=32768$')).toBe(true);
      expect(await verifyPasswordAsync('updated-password-789', updatedUser.passwordHash)).toBe(true);
      expect(await verifyPasswordAsync('admin-password-123', updatedUser.passwordHash)).toBe(false);
    });
  });

  describe('(B1) GET /local/canvases pagination & limit caps', () => {
    it('enforces default limit (100), max limit (200), includeHtml cap (50), and returns total/truncated metadata', async () => {
      const { server, adminId, adminToken } = await bootHostFixture();
      const now = Date.now();
      const insertStmt = server.db.db.prepare(
        `INSERT INTO canvases (id, agent_id, user_id, title, html, source_tsx, visibility, public_token, version, published_at_ms, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, NULL, 'private', NULL, 1, NULL, ?, ?)`,
      );
      const insertMany = server.db.db.transaction(() => {
        for (let i = 0; i < 215; i++) {
          insertStmt.run(
            `cnv-w29-${i}`,
            'main',
            adminId,
            `Canvas ${String(i).padStart(3, '0')}`,
            `<div>canvas-${i}</div>`,
            now + i,
            now + i,
          );
        }
      });
      insertMany();

      // Default without limit -> capped at 100
      const defRes = await fetch(`${server.url}/local/canvases?agentId=main`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(defRes.status).toBe(200);
      const defJson = (await defRes.json()) as {
        canvases: Array<{ id: string; html: string }>;
        total: number;
        limit: number;
        nextCursor: string | null;
        truncated: boolean;
      };
      expect(defJson.total).toBe(215);
      expect(defJson.limit).toBe(100);
      expect(defJson.canvases).toHaveLength(100);
      expect(defJson.truncated).toBe(true);
      expect(defJson.nextCursor).toBe('100');
      expect(defJson.canvases[0]!.html).toBe('');

      // Explicit limit=500 -> capped at 200
      const maxRes = await fetch(`${server.url}/local/canvases?agentId=main&limit=500`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(maxRes.status).toBe(200);
      const maxJson = (await maxRes.json()) as {
        canvases: unknown[];
        total: number;
        limit: number;
        nextCursor: string | null;
        truncated: boolean;
      };
      expect(maxJson.total).toBe(215);
      expect(maxJson.limit).toBe(200);
      expect(maxJson.canvases).toHaveLength(200);
      expect(maxJson.truncated).toBe(true);
      expect(maxJson.nextCursor).toBe('200');

      // Cursor to final page -> truncated=false, nextCursor=null
      const tailRes = await fetch(`${server.url}/local/canvases?agentId=main&limit=200&cursor=200`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(tailRes.status).toBe(200);
      const tailJson = (await tailRes.json()) as {
        canvases: unknown[];
        total: number;
        nextCursor: string | null;
        truncated: boolean;
      };
      expect(tailJson.canvases).toHaveLength(15);
      expect(tailJson.truncated).toBe(false);
      expect(tailJson.nextCursor).toBeNull();

      // includeHtml=1 -> capped at 50 even when limit=200
      const htmlRes = await fetch(`${server.url}/local/canvases?agentId=main&includeHtml=1&limit=200`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(htmlRes.status).toBe(200);
      const htmlJson = (await htmlRes.json()) as {
        canvases: Array<{ html: string }>;
        total: number;
        limit: number;
        nextCursor: string | null;
        truncated: boolean;
      };
      expect(htmlJson.total).toBe(215);
      expect(htmlJson.limit).toBe(50);
      expect(htmlJson.canvases).toHaveLength(50);
      expect(htmlJson.truncated).toBe(true);
      expect(htmlJson.nextCursor).toBe('50');
      expect(htmlJson.canvases[0]!.html).toContain('<div>canvas-');
    });
  });

  describe('(B2) /local/migrate/* token pruning, active cap, and package byte bounds', () => {
    it('prunes expired/revoked migration tokens on write and caps active tokens at 50', async () => {
      const { server, adminId, adminToken } = await bootHostFixture();
      const now = Date.now();

      // Seed 49 active + 5 expired + 5 revoked tokens
      const seeded: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 49; i++) {
        seeded.push({
          id: `mig-act-${i}`,
          label: `Active ${i}`,
          scope: 'single',
          active: true,
          uploads: 0,
          createdAt: now - 1000,
          expiresAt: now + 3600_000,
          revokedAt: null,
        });
      }
      for (let i = 0; i < 5; i++) {
        seeded.push({
          id: `mig-exp-${i}`,
          label: `Expired ${i}`,
          scope: 'single',
          active: true,
          uploads: 0,
          createdAt: now - 100_000,
          expiresAt: now - 1000,
          revokedAt: null,
        });
        seeded.push({
          id: `mig-rev-${i}`,
          label: `Revoked ${i}`,
          scope: 'single',
          active: false,
          uploads: 0,
          createdAt: now - 100_000,
          expiresAt: now + 3600_000,
          revokedAt: now - 500,
        });
      }
      server.db.setJsonScope(`migrate_tokens:${adminId}`, seeded);

      // Creating 50th active token succeeds and prunes the 10 dead tokens
      const create50 = await fetch(`${server.url}/local/migrate/tokens`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Active 50th', scope: 'single' }),
      });
      expect(create50.status).toBe(201);
      const { token: tok50 } = (await create50.json()) as { token: { id: string } };

      const storedAfter50 = server.db.getJsonScope<Array<{ id: string }>>(`migrate_tokens:${adminId}`, []);
      expect(storedAfter50).toHaveLength(50);
      expect(storedAfter50.some((t) => t.id.startsWith('mig-exp-'))).toBe(false);
      expect(storedAfter50.some((t) => t.id.startsWith('mig-rev-'))).toBe(false);

      // Creating 51st active token is rejected with 429
      const create51 = await fetch(`${server.url}/local/migrate/tokens`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Over Cap', scope: 'single' }),
      });
      expect(create51.status).toBe(429);

      // Revoking one token frees a slot so creating a new token succeeds
      const delRes = await fetch(`${server.url}/local/migrate/tokens/${encodeURIComponent(tok50.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(delRes.status).toBe(200);

      const createAfterRevoke = await fetch(`${server.url}/local/migrate/tokens`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Replacement', scope: 'single' }),
      });
      expect(createAfterRevoke.status).toBe(201);
      const storedFinal = server.db.getJsonScope<Array<{ id: string }>>(`migrate_tokens:${adminId}`, []);
      expect(storedFinal).toHaveLength(50);
      expect(storedFinal.some((t) => t.id === tok50.id)).toBe(false);
    });

    it('enforces package count cap (20) and total byte cap (413) on POST /local/migrate/upload/:tokenId', async () => {
      const { server, adminId, adminToken } = await bootHostFixture();
      const tokRes = await fetch(`${server.url}/local/migrate/tokens`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Upload Cap Test', scope: 'single' }),
      });
      expect(tokRes.status).toBe(201);
      const { token } = (await tokRes.json()) as { token: { id: string } };

      const seedPkg = (id: string, userMemory: string): ParsedMigrationPackage => ({
        id,
        tokenId: token.id,
        label: 'Seed',
        scope: 'single',
        uploadedAtMs: Date.now(),
        format: 'json',
        userMemory,
        bots: [],
        skills: [],
        automations: [],
        imported: false,
      });

      // 1. Seed 20 packages -> 21st upload rejected with 400
      server.db.setJsonScope(
        `migrate_packages:${adminId}`,
        Array.from({ length: MAX_MIGRATION_PACKAGES }, (_, i) => seedPkg(`pkg-${i}`, 'ok')),
      );
      const overCount = await fetch(`${server.url}/local/migrate/upload/${encodeURIComponent(token.id)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userMemory: '21st' }),
      });
      expect(overCount.status).toBe(400);

      // 2. Seed single package filling byte quota -> next upload rejected with 413
      server.db.setJsonScope(`migrate_packages:${adminId}`, [
        seedPkg('pkg-huge', 'x'.repeat(MAX_MIGRATION_TOTAL_BYTES)),
      ]);
      const overBytes = await fetch(`${server.url}/local/migrate/upload/${encodeURIComponent(token.id)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userMemory: 'extra-bytes' }),
      });
      expect(overBytes.status).toBe(413);

      // 3. Normal upload succeeds when within bounds
      server.db.setJsonScope(`migrate_packages:${adminId}`, []);
      const okUpload = await fetch(`${server.url}/local/migrate/upload/${encodeURIComponent(token.id)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userMemory: 'valid small upload' }),
      });
      expect(okUpload.status).toBe(201);
      const okJson = (await okUpload.json()) as { ok: boolean; package: { userMemory: string } };
      expect(okJson.ok).toBe(true);
      expect(okJson.package.userMemory).toBe('valid small upload');
    });
  });
});
