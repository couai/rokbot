import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { OAuthPkceManager } from '../src/connectors/oauth.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function bootServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-audit-p3-'));
  const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const member = server.auth.createUser({ username: 'bob', password: 'password123', role: 'member' });
  await server.start(false);
  const adminToken = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Adm' }).token;
  const memberToken = server.auth.login({ username: 'bob', password: 'password123', deviceName: 'Bob' }).token;
  const adminLoginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'password123' }),
  });
  const adminCookie = (adminLoginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { tmpDir, server, admin, member, adminToken, memberToken, adminCookie };
}

function sendRawHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(rawRequest);
    });
    let data = '';
    sock.setTimeout(3000);
    sock.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n\r\n')) {
        sock.end();
      }
    });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });
}

describe('Phase 3 audit regressions: server hardening, auth/IDOR, OAuth, and Admin UI parity', () => {
  it('returns 400 on malformed Host header for HTTP and WS upgrade without crashing', async () => {
    const { server } = await bootServer();
    const port = Number(new URL(server.url).port);

    const httpResp = await sendRawHttp(port, 'GET /health HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n');
    expect(httpResp.startsWith('HTTP/1.1 400')).toBe(true);

    const wsResp = await sendRawHttp(
      port,
      'GET /local/voice/realtime HTTP/1.1\r\nHost: bad host\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
    expect(wsResp.startsWith('HTTP/1.1 400')).toBe(true);

    const health = await fetch(`${server.url}/health`);
    expect(health.status).toBe(200);
  });

  it('validates /local/attachments/stream?ticket= even when Cookie header is present and rejects bad tickets', async () => {
    const { server } = await bootServer();
    const attachDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attachDir, { recursive: true });
    const filePath = path.join(attachDir, 'note.txt');
    fs.writeFileSync(filePath, 'hello-ticket-media');

    const secret = 'test-audio-secret-123';
    server.db.setJsonScope('audio_ticket_secret', { key: secret });
    const expStr = String(Date.now() + 60_000);
    const sig = createHmac('sha256', secret).update(`main|${filePath}|${expStr}`).digest('hex');

    const okRes = await fetch(
      `${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent(filePath)}&exp=${expStr}&ticket=${sig}`,
      { headers: { Cookie: 'unrelated=cookie' } },
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe('hello-ticket-media');

    const badRes = await fetch(
      `${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent(filePath)}&exp=${expStr}&ticket=deadbeef`,
      { headers: { Cookie: 'unrelated=cookie' } },
    );
    expect(badRes.status).toBe(403);
  });

  it('serves ticketed /plugin-ui/:id/?ticket=... without Authorization header and blocks non-admin plugin mutations', async () => {
    const { server, adminToken, memberToken } = await bootServer();

    const installMember = await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'markdown-exporter' }),
    });
    expect(installMember.status).toBe(403);

    const customMember = await fetch(`${server.url}/local/plugins/custom`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: { id: 'evil', name: 'Evil', version: '1.0.0' } }),
    });
    expect(customMember.status).toBe(403);

    const installAdmin = await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'markdown-exporter' }),
    });
    expect(installAdmin.status).toBe(200);

    const cfgMember = await fetch(`${server.url}/local/plugins/markdown-exporter/config`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: { x: 1 } }),
    });
    expect(cfgMember.status).toBe(403);

    const ticketRes = await fetch(`${server.url}/local/plugins/ui-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'markdown-exporter' }),
    });
    expect(ticketRes.status).toBe(200);
    const ticketData = (await ticketRes.json()) as { url: string };
    const uiRes = await fetch(`${server.url}${ticketData.url}`);
    expect(uiRes.status).toBe(200);
    expect(await uiRes.text()).toContain('Markdown Exporter');
  });

  it('prevents cross-user computer hijacking/access and aggregates /connectors/accounts', async () => {
    const { server, adminToken, memberToken } = await bootServer();

    const regAdmin = await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'adm-mac', label: 'Admin Mac', platform: 'darwin' }),
    });
    expect(regAdmin.status).toBe(201);

    // Member cannot overwrite Admin's computer ID
    const hijack = await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'adm-mac', label: 'Evil Mac', platform: 'linux' }),
    });
    expect(hijack.status).toBe(403);

    // Member cannot pull pending commands from Admin's computer
    const peek = await fetch(`${server.url}/local/computers/adm-mac/cua/pending`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(peek.status).toBe(403);

    // Aggregate connector accounts route must precede /:id
    server.connectors.installConnector({
      id: 'oauth-test',
      name: 'OAuth Test',
      kind: 'oauth',
      account: { label: 'Primary', accessToken: 'tok-1', demo: false },
    });
    const acctsRes = await fetch(`${server.url}/local/connectors/accounts`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(acctsRes.status).toBe(200);
    const acctsJson = (await acctsRes.json()) as { accounts: Array<{ connectorId: string }> };
    expect(acctsJson.accounts.some((a) => a.connectorId === 'oauth-test')).toBe(true);
  });

  it('updates OAuth credentials in place on refreshAccountToken without duplicating accounts', async () => {
    const { server, admin } = await bootServer();
    const tokenSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'refreshed-tok', refresh_token: 'ref-2', expires_in: 7200 }));
    });
    await new Promise<void>((r) => tokenSrv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => tokenSrv.close(() => r())));
    const tokPort = (tokenSrv.address() as { port: number }).port;

    server.connectors.installConnector({ id: 'gh-oauth', name: 'GH OAuth', kind: 'oauth' });
    const created = server.connectors.addAccount('gh-oauth', {
      label: 'Work Account',
      accessToken: 'initial-tok',
      refreshToken: 'ref-1',
      extraCredentials: { tokenUrl: `http://127.0.0.1:${tokPort}/token`, clientId: 'cid-1' },
    });

    const mgr = new OAuthPkceManager(server.db, server.connectors);
    expect(() =>
      mgr.startAuthorization({
        userId: admin.id,
        connectorId: 'gh-oauth',
        authorizeUrl: 'javascript:alert(1)',
        clientId: 'cid-1',
        redirectUri: 'http://127.0.0.1/cb',
      }),
    ).toThrow(/http/i);

    await mgr.refreshAccountToken({ userId: admin.id, connectorId: 'gh-oauth', accountId: created.id });
    const list = server.connectors.listAccounts('gh-oauth');
    expect(list).toHaveLength(1);
    const creds = server.connectors.getAccountCredentials(created.id);
    expect(creds.accessToken).toBe('refreshed-tok');
    expect(creds.refreshToken).toBe('ref-2');
  });

  it('supports /admin/api/agents/:id/vnc-ticket and /admin/api/proactive/settings flat+nested schemas', async () => {
    const { server, adminCookie } = await bootServer();

    const vncRes = await fetch(`${server.url}/admin/api/agents/main/vnc-ticket`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ slot: 'desktop' }),
    });
    expect(vncRes.status).toBe(200);
    const vncJson = (await vncRes.json()) as { ticket: string; vncUrl: string };
    expect(vncJson.ticket.length).toBeGreaterThan(8);
    expect(vncJson.vncUrl).toContain('/vnc/desktop/vnc.html');

    const proRes = await fetch(`${server.url}/admin/api/proactive/settings`, {
      method: 'PUT',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        enabled: true,
        quietHours: { enabled: true, start: '22:30', end: '07:30' },
        minIntervalMinutes: 90,
        maxDailyPerBot: 3,
      }),
    });
    expect(proRes.status).toBe(200);
    const proJson = (await proRes.json()) as {
      settings: { enabled: boolean; quietHours: { start: string; end: string }; minIntervalMinutes: number; maxDailyPerBot: number };
    };
    expect(proJson.settings.enabled).toBe(true);
    expect(proJson.settings.quietHours.start).toBe('22:30');
    expect(proJson.settings.minIntervalMinutes).toBe(90);
    expect(proJson.settings.maxDailyPerBot).toBe(3);

    const flatRes = await fetch(`${server.url}/admin/api/proactive/settings`, {
      method: 'PUT',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ quietHoursStart: '23:15', cooldownMinutes: 120, maxPerDay: 2 }),
    });
    expect(flatRes.status).toBe(200);
    const flatJson = (await flatRes.json()) as {
      settings: { quietHours: { start: string }; minIntervalMinutes: number; maxDailyPerBot: number };
    };
    expect(flatJson.settings.quietHours.start).toBe('23:15');
    expect(flatJson.settings.minIntervalMinutes).toBe(120);
    expect(flatJson.settings.maxDailyPerBot).toBe(2);
  });
});
