import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import type { InviteTokenRecord } from '../src/server/invite-page.js';

describe('Host Invite Page & Public Invite API', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminCookie: string;

  const adminReq = async (
    method: string,
    p: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ) => {
    const headers: Record<string, string> = {
      Cookie: adminCookie,
      ...extraHeaders,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET' && !headers['x-rokbot-csrf']) headers['x-rokbot-csrf'] = '1';
    return fetch(`${server.url}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
  };

  const createInvite = async (
    payload: Record<string, unknown> = {},
    extraHeaders: Record<string, string> = {},
  ): Promise<{ invite: InviteTokenRecord; inviteUrl: string }> => {
    const res = await adminReq('POST', '/admin/api/invites', payload, extraHeaders);
    expect(res.status).toBe(201);
    return (await res.json()) as { invite: InviteTokenRecord; inviteUrl: string };
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-invite-page-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    await server.start(false);
    adminCookie = `rokbot_admin=${server.auth.createAdminSession('admin', 'password123').sessionId}`;
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves a styled HTML registration page for GET /invite/:token (and trailing slash) and escapes XSS in label', async () => {
    const xssLabel = '<b><script>alert(1)</script></b>';
    const { invite } = await createInvite({ label: xssLabel, role: 'member', maxUses: 3 });

    for (const reqOpts of [
      { path: `/invite/${invite.token}`, headers: { Accept: 'text/html,application/xhtml+xml' } },
      { path: `/invite/${invite.token}/`, headers: {} },
    ]) {
      const res = await fetch(`${server.url}${reqOpts.path}`, { headers: reqOpts.headers });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      const html = await res.text();
      expect(html).toContain('id="inviteForm"');
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('&lt;b&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;/b&gt;');
      expect(html).toContain('\\u003cscript\\u003ealert(1)\\u003c/script\\u003e');
    }
  });

  it('responds to HEAD /invite/:token with 200 text/html and an empty body', async () => {
    const { invite } = await createInvite({ label: 'Head Check' });
    const res = await fetch(`${server.url}/invite/${invite.token}`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toBe('');
  });

  it('preserves JSON responses for Accept: application/json and ?format=json on /invite/:token', async () => {
    const { invite } = await createInvite({ label: 'JSON Invite', role: 'admin', maxUses: 5 });

    for (const reqOpts of [
      { path: `/invite/${invite.token}`, headers: { Accept: 'application/json' } },
      { path: `/invite/${invite.token}?format=json`, headers: { Accept: 'text/html' } },
    ]) {
      const res = await fetch(`${server.url}${reqOpts.path}`, { headers: reqOpts.headers });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/json');
      const data = (await res.json()) as Record<string, unknown>;
      expect(data.ok).toBe(true);
      expect(data.label).toBe('JSON Invite');
      expect(data.role).toBe('admin');
      expect(data.authMode).toBe('account-password');
      expect(data.maxUses).toBe(5);
      expect(data.uses).toBe(0);
      expect(data.remainingUses).toBe(5);
      expect(typeof data.expiresAtMs).toBe('number');
    }
  });

  it('serves /api/public/invites/:token JSON with 200 for valid, 404 for unknown, and 410 for revoked/expired/exhausted', async () => {
    const valid = await createInvite({ label: 'Valid', maxUses: 2 });
    const revoked = await createInvite({ label: 'Revoked' });
    const expired = await createInvite({ label: 'Expired' });
    const exhausted = await createInvite({ label: 'Exhausted', maxUses: 1 });

    // Revoke via admin API
    const delRes = await adminReq('DELETE', `/admin/api/invites/${encodeURIComponent(revoked.invite.id)}`);
    expect(delRes.status).toBe(200);

    // Mutate expired & exhausted directly in DB
    const stored = server.db.getJsonScope<InviteTokenRecord[]>('invite_tokens', []);
    server.db.setJsonScope(
      'invite_tokens',
      stored.map((i) => {
        if (i.id === expired.invite.id) return { ...i, expiresAtMs: Date.now() - 10_000 };
        if (i.id === exhausted.invite.id) return { ...i, uses: 1 };
        return i;
      }),
    );

    const validRes = await fetch(`${server.url}/api/public/invites/${valid.invite.token}`);
    expect(validRes.status).toBe(200);
    expect(((await validRes.json()) as { remainingUses: number }).remainingUses).toBe(2);

    const notFoundRes = await fetch(`${server.url}/api/public/invites/does-not-exist`);
    expect(notFoundRes.status).toBe(404);
    expect(((await notFoundRes.json()) as { reason: string }).reason).toBe('not_found');

    const revRes = await fetch(`${server.url}/api/public/invites/${revoked.invite.token}`);
    expect(revRes.status).toBe(410);
    expect(((await revRes.json()) as { reason: string }).reason).toBe('revoked');

    const expRes = await fetch(`${server.url}/api/public/invites/${expired.invite.token}`);
    expect(expRes.status).toBe(410);
    expect(((await expRes.json()) as { reason: string }).reason).toBe('expired');

    const exhRes = await fetch(`${server.url}/api/public/invites/${exhausted.invite.token}`);
    expect(exhRes.status).toBe(410);
    expect(((await exhRes.json()) as { reason: string }).reason).toBe('exhausted');
  });

  it('renders styled HTML error pages (not raw JSON) for invalid/revoked/expired/exhausted invites in browsers', async () => {
    const revoked = await createInvite({ label: 'Revoked HTML' });
    const expired = await createInvite({ label: 'Expired HTML' });
    const exhausted = await createInvite({ label: 'Exhausted HTML', maxUses: 1 });

    await adminReq('DELETE', `/admin/api/invites/${encodeURIComponent(revoked.invite.id)}`);
    const stored = server.db.getJsonScope<InviteTokenRecord[]>('invite_tokens', []);
    server.db.setJsonScope(
      'invite_tokens',
      stored.map((i) => {
        if (i.id === expired.invite.id) return { ...i, expiresAtMs: Date.now() - 10_000 };
        if (i.id === exhausted.invite.id) return { ...i, uses: 1 };
        return i;
      }),
    );

    const cases = [
      { token: 'missing-token', status: 404, reason: 'not_found' },
      { token: revoked.invite.token, status: 410, reason: 'revoked' },
      { token: expired.invite.token, status: 410, reason: 'expired' },
      { token: exhausted.invite.token, status: 410, reason: 'exhausted' },
    ];

    for (const c of cases) {
      const res = await fetch(`${server.url}/invite/${c.token}`, {
        headers: { Accept: 'text/html' },
      });
      expect(res.status).toBe(c.status);
      expect(res.headers.get('content-type')).toContain('text/html');
      const html = await res.text();
      expect(html).not.toContain('id="inviteForm"');
      expect(html).toContain('href="/web/login"');
      expect(html).toContain(`"reason":"${c.reason}"`);
    }
  });

  it('accepts invite via POST /api/public/invites/:token/accept with autoLogin cookie and prevents reuse', async () => {
    const { invite } = await createInvite({ label: 'Team Onboarding', role: 'member', maxUses: 1 });

    const acceptRes = await fetch(`${server.url}/api/public/invites/${invite.token}/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice_invite',
        displayName: 'Alice',
        password: 'alice-password-123',
        autoLogin: true,
        deviceName: 'Alice Browser',
      }),
    });
    expect(acceptRes.status).toBe(201);
    const setCookie = acceptRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('rokbot_web=');

    const acceptJson = (await acceptRes.json()) as {
      ok: boolean;
      autoLoggedIn: boolean;
      user: { username: string; displayName: string; role: string };
      webLoginUrl: string;
      webAppUrl: string;
    };
    expect(acceptJson.ok).toBe(true);
    expect(acceptJson.autoLoggedIn).toBe(true);
    expect(acceptJson.user.username).toBe('alice_invite');
    expect(acceptJson.user.role).toBe('member');
    expect(acceptJson.webLoginUrl).toContain('/web/login');
    expect(acceptJson.webAppUrl).toContain('/web/');

    // Issued cookie authenticates /web/api/session as the new user
    const cookiePair = setCookie.split(';')[0]!;
    const sessRes = await fetch(`${server.url}/web/api/session`, {
      headers: { Cookie: cookiePair },
    });
    expect(sessRes.status).toBe(200);
    const sessJson = (await sessRes.json()) as { authenticated: boolean; user: { username: string } };
    expect(sessJson.authenticated).toBe(true);
    expect(sessJson.user.username).toBe('alice_invite');

    // Reusing exhausted invite returns 410
    const reuseRes = await fetch(`${server.url}/api/public/invites/${invite.token}/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'bob_second',
        password: 'bob-password-123',
      }),
    });
    expect(reuseRes.status).toBe(410);
  });

  it('keeps POST /invite/:token backward-compatible without autoLogin and does not consume uses on failed signup', async () => {
    const { invite } = await createInvite({ label: 'Direct Post', role: 'member', maxUses: 1 });

    // Weak password fails with 400 and does NOT consume invite
    const shortPwRes = await fetch(`${server.url}/invite/${invite.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'short_pw_user', password: '123' }),
    });
    expect(shortPwRes.status).toBe(400);

    // Duplicate username fails with 409 and does NOT consume invite
    const dupRes = await fetch(`${server.url}/invite/${invite.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'valid-password-123' }),
    });
    expect(dupRes.status).toBe(409);

    // Verify still 0 uses
    const checkRes = await fetch(`${server.url}/api/public/invites/${invite.token}`);
    expect(checkRes.status).toBe(200);
    expect(((await checkRes.json()) as { uses: number }).uses).toBe(0);

    // Valid direct POST succeeds without setting cookie
    const okRes = await fetch(`${server.url}/invite/${invite.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'direct_user',
        displayName: 'Direct User',
        password: 'valid-password-123',
      }),
    });
    expect(okRes.status).toBe(201);
    expect(okRes.headers.get('set-cookie')).toBeNull();
    const okJson = (await okRes.json()) as { ok: boolean; user: { username: string }; autoLoggedIn?: boolean };
    expect(okJson.ok).toBe(true);
    expect(okJson.user.username).toBe('direct_user');
    expect(okJson.autoLoggedIn).toBeUndefined();
  });

  it('produces a clean https inviteUrl behind comma-separated x-forwarded-proto headers', async () => {
    const targetUrl = new URL(`${server.url}/admin/api/invites`);
    const payload = JSON.stringify({ label: 'Proxy Test' });
    const resData = await new Promise<{ status: number; body: { invite: InviteTokenRecord; inviteUrl: string } }>(
      (resolve, reject) => {
        const r = http.request(
          {
            hostname: targetUrl.hostname,
            port: Number(targetUrl.port),
            path: targetUrl.pathname,
            method: 'POST',
            headers: {
              Host: 'rokbot.example.com',
              'x-forwarded-proto': 'https, http',
              Cookie: adminCookie,
              'x-rokbot-csrf': '1',
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                  invite: InviteTokenRecord;
                  inviteUrl: string;
                },
              });
            });
          },
        );
        r.on('error', reject);
        r.write(payload);
        r.end();
      },
    );
    expect(resData.status).toBe(201);
    expect(resData.body.inviteUrl).toBe(`https://rokbot.example.com/invite/${resData.body.invite.token}`);
    expect(resData.body.inviteUrl).not.toContain('https, http');
    expect(resData.body.inviteUrl).not.toContain('//invite');
  });
});
