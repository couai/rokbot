import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Admin UI "Restart Host" button (plugins page) + /admin/api/host/restart', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminCookie: string;
  const onRestart = vi.fn();

  const req = async (method: string, p: string, body?: unknown, cookie: string | null = adminCookie) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (cookie) headers.Cookie = cookie;
    if (p.startsWith('/admin/api/') && method !== 'GET') headers['x-rokbot-csrf'] = '1';
    return fetch(`${server.url}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
  };

  beforeEach(async () => {
    onRestart.mockReset();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-host-restart-'));
    server = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      onHostRestartRequest: onRestart,
    });
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    await server.start(false);
    adminCookie = `rokbot_admin=${server.auth.createAdminSession('admin', 'password123').sessionId}`;
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('renders the Restart Host button on the plugins page', () => {
    expect(ADMIN_HTML).toContain('id="hostRestartBtn"');
    expect(ADMIN_HTML).toContain('runHostRestartFromPlugins');
    expect(ADMIN_HTML).toContain('/host/restart');
  });

  it('POST /admin/api/host/restart calls the restart hook and returns ok', async () => {
    const res = await req('POST', '/admin/api/host/restart', {});
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; restarting: boolean };
    expect(json.ok).toBe(true);
    expect(json.restarting).toBe(true);
    // The restart is deferred until after the response has been written.
    await vi.waitFor(() => expect(onRestart).toHaveBeenCalledTimes(1));
  });

  it('records the audit event before the restart hook fires', async () => {
    const seen: string[] = [];
    onRestart.mockImplementation(() => {
      const row = server.db.db
        .prepare("SELECT COUNT(*) AS c FROM security_audit_logs WHERE event_type = 'host_restart_requested'")
        .get() as { c: number };
      seen.push(`audit=${row.c}`);
    });
    const res = await req('POST', '/admin/api/host/restart', {});
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(seen.length).toBe(1));
    expect(seen[0]).toBe('audit=1');
  });

  it('requires an admin session and CSRF header', async () => {
    const unauth = await fetch(`${server.url}/admin/api/host/restart`, { method: 'POST' });
    expect(unauth.status).toBe(401);

    const noCsrf = await fetch(`${server.url}/admin/api/host/restart`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(noCsrf.status).toBe(403);

    expect(onRestart).not.toHaveBeenCalled();
  });

  it('returns 503 when the runtime cannot restart (no hook wired)', async () => {
    await server.stop();
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-host-restart-nohook-'));
    const other = createHostServer({ dataDir: otherDir, port: 0, forceDemoLlm: true });
    other.auth.setupFirstRun({ username: 'admin2', displayName: 'Admin', password: 'password123' });
    await other.start(false);
    try {
      const cookie = `rokbot_admin=${other.auth.createAdminSession('admin2', 'password123').sessionId}`;
      const res = await fetch(`${other.url}/admin/api/host/restart`, {
        method: 'POST',
        headers: { Cookie: cookie, 'x-rokbot-csrf': '1' },
      });
      expect(res.status).toBe(503);
    } finally {
      await other.stop();
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });
});
