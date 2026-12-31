import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PluginSessionCookieJar,
  rewritePluginSetCookieHeader,
  sanitizeDownloadFilename,
} from '../src/main/plugin-session.js';
import { StableLoopbackProxy } from '../src/main/stable-loopback-proxy.js';

const tempDirs: string[] = [];
const proxies: StableLoopbackProxy[] = [];
const servers: http.Server[] = [];
const upgradeSockets = new Set<import('node:stream').Duplex>();

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const sock of upgradeSockets) {
    sock.destroy();
  }
  upgradeSockets.clear();
  while (proxies.length) await proxies.pop()!.stop();
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => {
      s.closeAllConnections?.();
      s.close(() => resolve());
    });
  }
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe('StableLoopbackProxy', () => {
  it('forwards HTTP/streaming/WS on a stable port across upstream port changes and blocks disallowed paths', async () => {
    const makeUpstream = async (label: string) => {
      const srv = http.createServer((req, res) => {
        if (req.url?.startsWith('/plugins/agy-remote/stream')) {
          res.writeHead(200, { 'content-type': 'application/connect+json' });
          res.write(`start:${label}:`);
          setTimeout(() => {
            res.end(`end:${label}`);
          }, 40);
          return;
        }
        if (req.url?.startsWith('/plugins/agy-remote/cookie')) {
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': 'sid=abc; Path=/plugins/agy-remote; Domain=upstream.example; HttpOnly',
          });
          res.end(JSON.stringify({ label }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`ok:${label}:${req.url}`);
      });
      const cryptoMod = await import('node:crypto');
      srv.on('upgrade', (req, sock) => {
        upgradeSockets.add(sock);
        sock.on('close', () => upgradeSockets.delete(sock));
        sock.on('end', () => sock.end());
        const key = String(req.headers['sec-websocket-key'] ?? '');
        const accept = cryptoMod
          .createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');
        sock.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        sock.on('error', () => undefined);
      });
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      servers.push(srv);
      const port = (srv.address() as { port: number }).port;
      return `http://127.0.0.1:${port}`;
    };

    let currentUpstream = await makeUpstream('v1');
    const proxy = new StableLoopbackProxy({
      preferredPort: 0,
      resolveUpstream: async () => currentUpstream,
    });
    proxies.push(proxy);
    const stableUrl = await proxy.start();
    const initialPort = proxy.port;
    expect(initialPort).toBeGreaterThan(0);

    // Disallowed path -> 403
    const authHeaders = { 'x-rokbot-local-token': proxy.authToken };
    const blocked = await fetch(`${stableUrl}/admin/secret`, { headers: authHeaders });
    expect(blocked.status).toBe(403);

    // Allowed HTTP path -> v1
    const r1 = await fetch(`${stableUrl}/plugins/agy-remote/hello`, { headers: authHeaders });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toBe('ok:v1:/plugins/agy-remote/hello');

    // Strips foreign Domain from Set-Cookie
    const rc = await fetch(`${stableUrl}/plugins/agy-remote/cookie`, { headers: authHeaders });
    expect(rc.headers.get('set-cookie')).not.toMatch(/Domain=upstream\.example/i);

    // Streaming response sets x-accel-buffering: no
    const rs = await fetch(`${stableUrl}/plugins/agy-remote/stream`, { headers: authHeaders });
    expect(rs.status).toBe(200);
    expect(rs.headers.get('x-accel-buffering')).toBe('no');
    expect(await rs.text()).toBe('start:v1:end:v1');

    // Switch upstream port (simulating Tailcat restart): proxy port stays identical!
    currentUpstream = await makeUpstream('v2');
    expect(proxy.port).toBe(initialPort);
    const r2 = await fetch(`${stableUrl}/plugins/agy-remote/hello`, { headers: authHeaders });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toBe('ok:v2:/plugins/agy-remote/hello');

    // WebSocket upgrade succeeds over stable port
    const upgradeStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: proxy.port,
        path: '/plugins/agy-remote/ws',
        method: 'GET',
        headers: {
          ...authHeaders,
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('upgrade', (_res, sock) => {
        sock.destroy();
        resolve(101);
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(upgradeStatus).toBe(101);
  });
});

describe('PluginSessionCookieJar & helpers', () => {
  it('rewrites all cookies to SameSite=None; Secure on HTTPS/loopback and strips Secure on plain LAN HTTP', () => {
    expect(rewritePluginSetCookieHeader('app_sid=123; Path=/; SameSite=Lax', 'https://host.example/plugins/agy-remote/')).toBe(
      'app_sid=123; Path=/; SameSite=None; Secure',
    );
    expect(rewritePluginSetCookieHeader('custom_auth=xyz; Path=/', 'http://127.0.0.1:18996/plugins/agy-remote/')).toBe(
      'custom_auth=xyz; Path=/; SameSite=None; Secure',
    );
    expect(rewritePluginSetCookieHeader('lan_sid=9; Path=/; SameSite=Strict; Secure', 'http://192.168.1.20:18990/plugins/agy-remote/')).toBe(
      'lan_sid=9; Path=/',
    );
  });

  it('captures, persists, replays without clobbering newer cookies, deletes via Max-Age=0, and isolates by origin', async () => {
    const dir = await makeTempDir('rokbot-cookie-jar-');
    const filePath = path.join(dir, 'cookies.json');
    const jar = new PluginSessionCookieJar({ filePath });

    jar.captureSetCookieHeaders('http://192.168.1.10:18990/plugins/agy-remote/', [
      'persist_tok=p1; Path=/plugins/agy-remote; Max-Age=3600',
      'sess_tok=s1; Path=/',
      'expired_tok=e1; Path=/; Max-Age=-1',
    ]);
    await jar.persistNow();

    // Newer cookie in request header wins over jar value
    const merged = jar.buildMergedCookieHeader(
      'http://192.168.1.10:18990/plugins/agy-remote/api',
      'persist_tok=fresh',
    );
    expect(merged).toContain('persist_tok=fresh');
    expect(merged).not.toContain('persist_tok=p1');
    expect(merged).toContain('sess_tok=s1');
    expect(merged).not.toContain('expired_tok');

    // WebSocket upgrade to same host/port replays HTTP cookies
    const wsMerged = jar.buildMergedCookieHeader('ws://192.168.1.10:18990/plugins/agy-remote/ws');
    expect(wsMerged).toContain('persist_tok=p1');
    expect(wsMerged).toContain('sess_tok=s1');

    // Origin isolation
    expect(jar.buildMergedCookieHeader('http://192.168.1.99:18990/plugins/agy-remote/api')).toBeNull();

    // Persistent cookie survives reload from disk; session cookie does not
    const reloaded = new PluginSessionCookieJar({ filePath });
    await reloaded.load();
    const afterReload = reloaded.buildMergedCookieHeader('http://192.168.1.10:18990/plugins/agy-remote/api');
    expect(afterReload).toBe('persist_tok=p1');

    // Max-Age=0 deletes cookie
    reloaded.captureSetCookieHeaders('http://192.168.1.10:18990/plugins/agy-remote/', [
      'persist_tok=; Path=/plugins/agy-remote; Max-Age=0',
    ]);
    expect(reloaded.buildMergedCookieHeader('http://192.168.1.10:18990/plugins/agy-remote/api')).toBeNull();
  });

  it('sanitizeDownloadFilename strips separators, control chars, and handles empty names', () => {
    expect(sanitizeDownloadFilename('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(sanitizeDownloadFilename('report\x00final.pdf')).toBe('reportfinal.pdf');
    expect(sanitizeDownloadFilename('')).toBe('download');
    expect(sanitizeDownloadFilename('...')).toBe('download');
  });
});
