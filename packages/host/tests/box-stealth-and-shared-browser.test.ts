import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import type { BoxClientLike } from '../src/box/client.js';
import { createHostServer } from '../src/server/app.js';
import {
  syncSharedBrowserInContainerBox,
  syncSharedBrowserOnHost,
} from '../src/server/shared-browser-sync.js';
import {
  buildCanvasVariationScript,
  buildTimezoneLocaleCoherence,
  canvasSeedFromDeviceSeed,
  isSessionSyncPaused,
} from '../../../box/docker/stealth/stealth-core.mjs';
import {
  acquireSessionSyncPause,
  buildRollbackPlan,
  hostMatchesAllowed,
  normalizeAllowedHosts,
  releaseSessionSyncPause,
  validateSharedBrowserPayload,
} from '../../../box/docker/stealth/shared-browser-state.mjs';

describe('Batch 2: box stealth upgrades', () => {
  it('derives deterministic non-zero canvas seeds and generates valid variation script', () => {
    const s1 = canvasSeedFromDeviceSeed('0123456789abcdef0123456789abcdef');
    const s2 = canvasSeedFromDeviceSeed('0123456789abcdef0123456789abcdef');
    const s3 = canvasSeedFromDeviceSeed('fedcba9876543210fedcba9876543210');
    expect(s1).toBe(s2);
    expect(s1).toBeGreaterThan(0);
    expect(s1).not.toBe(s3);
    const script = buildCanvasVariationScript('0123456789abcdef0123456789abcdef');
    expect(script).toContain('perturbImageData');
    expect(script).toContain(String(s1));
  });

  it('computes coherent timezone / locale / Accept-Language bundles', () => {
    const cn = buildTimezoneLocaleCoherence({ timezone: 'Asia/Shanghai' });
    expect(cn.timezone).toBe('Asia/Shanghai');
    expect(cn.locale.toLowerCase()).toContain('zh');
    expect(cn.languages[0]).toBe(cn.locale);
    expect(cn.acceptLanguage).toContain(cn.locale);

    const custom = buildTimezoneLocaleCoherence({
      timezone: 'America/New_York',
      preferredLocale: 'en-GB',
    });
    expect(custom.locale).toBe('en-GB');
    expect(custom.acceptLanguage.startsWith('en-GB')).toBe(true);
  });

  it('enforces pause lock TTL and refuses symlinks in isSessionSyncPaused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-pause-'));
    try {
      expect(isSessionSyncPaused(dir)).toBe(false);
      const hold = acquireSessionSyncPause(dir, 'test-holder', 60_000);
      expect(fs.existsSync(hold.filePath)).toBe(true);
      expect(isSessionSyncPaused(dir, Date.now(), 60_000)).toBe(true);
      // Expired TTL returns false
      expect(isSessionSyncPaused(dir, Date.now() + 120_000, 60_000)).toBe(false);
      expect(releaseSessionSyncPause(dir, hold.holderId)).toBe(true);
      expect(isSessionSyncPaused(dir)).toBe(false);

      // Symlink must be ignored
      const target = path.join(os.tmpdir(), `rokbot-sym-target-${Date.now()}`);
      fs.writeFileSync(target, 'x');
      const linkPath = path.join(dir, 'evil.hold');
      fs.symlinkSync(target, linkPath);
      expect(isSessionSyncPaused(dir, Date.now(), 60_000)).toBe(false);
      fs.unlinkSync(linkPath);
      fs.unlinkSync(target);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Batch 2: shared browser state sync', () => {
  it('normalizes allowedHosts and matches www./subdomains while blocking private hosts', () => {
    const hosts = normalizeAllowedHosts(['https://www.GitHub.com:443', 'example.org', '']);
    expect(hosts).toEqual(['www.github.com', 'example.org']);
    expect(hostMatchesAllowed('github.com', hosts)).toBe(true);
    expect(hostMatchesAllowed('api.github.com', hosts)).toBe(true);
    expect(hostMatchesAllowed('sub.example.org', hosts)).toBe(true);
    expect(hostMatchesAllowed('evil.com', hosts)).toBe(false);
    expect(hostMatchesAllowed('127.0.0.1', ['127.0.0.1'])).toBe(false);
    expect(hostMatchesAllowed('192.168.1.5', ['192.168.1.5'])).toBe(false);
    expect(hostMatchesAllowed('localhost', ['localhost'])).toBe(false);
  });

  it('validates cookie/storage bounds and rejects out-of-scope domains', () => {
    const ok = validateSharedBrowserPayload({
      allowedHosts: ['github.com'],
      cookies: [{ name: 'sid', value: 'abc', domain: '.github.com', path: '/', secure: true, httpOnly: true }],
      storage: [{ origin: 'https://github.com', localStorage: { theme: 'dark' } }],
    });
    expect(ok.ok).toBe(true);
    expect(ok.cookies).toHaveLength(1);
    expect(ok.storage).toHaveLength(1);

    const badDomain = validateSharedBrowserPayload({
      allowedHosts: ['github.com'],
      cookies: [{ name: 'sid', value: 'abc', domain: 'evil.com', path: '/' }],
    });
    expect(badDomain.ok).toBe(false);

    const tooMany = validateSharedBrowserPayload({
      allowedHosts: ['github.com'],
      cookies: Array.from({ length: 501 }, (_, i) => ({
        name: `c${i}`,
        value: 'v',
        domain: 'github.com',
        path: '/',
      })),
    });
    expect(tooMany.ok).toBe(false);

    const badStorageScheme = validateSharedBrowserPayload({
      allowedHosts: ['github.com'],
      cookies: [],
      storage: [{ origin: 'javascript:alert(1)', localStorage: { a: '1' } }],
    });
    expect(badStorageScheme.ok).toBe(false);
  });

  it('builds rollback plans distinguishing restored vs newly inserted cookies', () => {
    const plan = buildRollbackPlan(
      [{ name: 'old', value: '1', domain: 'github.com', path: '/' }],
      [
        { name: 'old', value: '2', domain: 'github.com', path: '/' },
        { name: 'fresh', value: '3', domain: 'github.com', path: '/' },
      ],
    );
    expect(plan.restore).toEqual([{ name: 'old', value: '1', domain: 'github.com', path: '/' }]);
    expect(plan.remove).toEqual([{ name: 'fresh', domain: 'github.com', path: '/' }]);
  });

  it('supports Host-mode /local/agents/:id/box/shared-browser import & export without ENOENT and persists state with 0o600', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-sb-host-'));
    const server = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostWorkspaceDir: path.join(tmpDir, 'ws'),
    });
    await server.start(false);
    try {
      server.auth.setupFirstRun({
        username: 'admin',
        displayName: 'Admin',
        password: 'admin-password-123',
      });
      const token = server.auth.pair(
        {
          deviceName: 'Mac Desk',
          platform: 'desktop',
          clientDeviceId: 'mac-sb-1',
          username: 'admin',
          password: 'admin-password-123',
        },
        server.url,
      ).token;

      const importRes = await fetch(`${server.url}/local/agents/main/box/shared-browser/import`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          allowedHosts: ['google.com'],
          cookies: [
            { name: 'SID', value: 'secret-1', domain: '.google.com', path: '/', secure: true, httpOnly: true, sameSite: 'None' },
            { name: 'PREF', value: 'lang=zh', domain: '.google.com', path: '/', secure: false, httpOnly: false, sameSite: 'None' },
          ],
          storage: [{ origin: 'https://www.google.com', localStorage: { theme: 'dark' } }],
        }),
      });
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as { ok: boolean; mode: string; importedCookies: number; importedOrigins: number };
      expect(importJson.ok).toBe(true);
      expect(importJson.importedCookies).toBe(2);
      expect(importJson.importedOrigins).toBe(1);
      expect(['host-store', 'host-cdp']).toContain(importJson.mode);

      // Verify state.json mode is 0o600
      const sbRoot = path.join(tmpDir, 'shared-browser');
      const subDirs = fs.readdirSync(sbRoot);
      expect(subDirs.length).toBe(1);
      const statePath = path.join(sbRoot, subDirs[0]!, 'state.json');
      const mode = fs.statSync(statePath).mode & 0o777;
      expect(mode).toBe(0o600);

      const exportRes = await fetch(`${server.url}/local/agents/main/box/shared-browser/export`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowedHosts: ['google.com'] }),
      });
      expect(exportRes.status).toBe(200);
      const exportJson = (await exportRes.json()) as {
        ok: boolean;
        cookies: Array<{ name: string; sameSite: string }>;
        storage: Array<{ origin: string }>;
      };
      expect(exportJson.ok).toBe(true);
      expect(exportJson.cookies).toHaveLength(2);
      const pref = exportJson.cookies.find((c) => c.name === 'PREF');
      expect(pref?.sameSite).toBe('Lax'); // insecure SameSite=None downgraded to Lax
      expect(exportJson.storage).toHaveLength(1);
    } finally {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('syncs with a live loopback CDP WebSocket in Host mode and rolls back cookies on write error', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-sb-cdp-'));
    const storedCookies: Array<Record<string, unknown>> = [
      { name: 'SID', value: 'old', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
    ];
    let failNextSet = false;
    const seenMethods: string[] = [];

    const httpSrv = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        const addr = httpSrv.address() as { port: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/browser/test` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server: httpSrv, path: '/devtools/browser/test' });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: { cookies?: Array<Record<string, unknown>> } };
        seenMethods.push(msg.method);
        if (msg.method === 'Storage.getCookies') {
          ws.send(JSON.stringify({ id: msg.id, result: { cookies: storedCookies } }));
        } else if (msg.method === 'Storage.setCookies') {
          if (failNextSet) {
            failNextSet = false;
            ws.send(JSON.stringify({ id: msg.id, error: { message: 'boom' } }));
            return;
          }
          for (const c of msg.params?.cookies ?? []) {
            const idx = storedCookies.findIndex((x) => x.name === c.name && x.domain === c.domain && x.path === c.path);
            if (idx >= 0) storedCookies[idx] = c;
            else storedCookies.push(c);
          }
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });
    await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', () => r()));
    const cdpPort = (httpSrv.address() as { port: number }).port;

    try {
      const imp = await syncSharedBrowserOnHost({
        action: 'import',
        hostDataDir: tmpDir,
        agentId: 'main',
        ownerUserId: 'u1',
        allowedHosts: ['example.com'],
        cookies: [{ name: 'SID', value: 'new', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }],
        storage: [],
        guiAvailable: false,
        allowAutoLaunch: false,
        cdpPortOverride: cdpPort,
      });
      expect(imp.mode).toBe('host-cdp');
      expect(imp.cdpSynced).toBe(true);
      expect(storedCookies[0]?.value).toBe('new');

      const exp = await syncSharedBrowserOnHost({
        action: 'export',
        hostDataDir: tmpDir,
        agentId: 'main',
        ownerUserId: 'u1',
        allowedHosts: ['example.com'],
        guiAvailable: false,
        allowAutoLaunch: false,
        cdpPortOverride: cdpPort,
      });
      expect(exp.mode).toBe('host-cdp');
      expect(exp.cookies?.[0]?.value).toBe('new');

      failNextSet = true;
      const rolledBack = await syncSharedBrowserOnHost({
        action: 'import',
        hostDataDir: tmpDir,
        agentId: 'main',
        ownerUserId: 'u1',
        allowedHosts: ['example.com'],
        cookies: [{ name: 'SID', value: 'bad', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }],
        storage: [],
        guiAvailable: false,
        allowAutoLaunch: false,
        cdpPortOverride: cdpPort,
      });
      expect(rolledBack.cdpSynced).toBe(false);
      expect(seenMethods.filter((m) => m === 'Storage.setCookies').length).toBeGreaterThanOrEqual(3);
      expect(storedCookies[0]?.value).toBe('new');
    } finally {
      wss.close();
      await new Promise<void>((r) => httpSrv.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back to inline python3 via stdin when container Box lacks /usr/local/bin/rokbot-shared-browser', async () => {
    const execCalls: Array<{ cmd: string | string[]; stdin?: string }> = [];
    const mockBox = {
      exec: vi.fn(async (req: { cmd: string | string[]; stdin?: string }) => {
        execCalls.push({ cmd: req.cmd, stdin: req.stdin });
        if (Array.isArray(req.cmd) && req.cmd[0] === '/usr/local/bin/rokbot-shared-browser') {
          return {
            id: 'e1',
            stdout: '',
            stderr: 'spawn /usr/local/bin/rokbot-shared-browser ENOENT',
            stdoutBase64: false,
            stderrBase64: false,
            exitCode: 127,
            signal: null,
            timedOut: false,
            cancelled: false,
            truncated: false,
            durationMs: 1,
          };
        }
        return {
          id: 'e2',
          stdout: JSON.stringify({ ok: true, importedCookies: 1, importedOrigins: 0, allowedHosts: ['github.com'] }),
          stderr: '',
          stdoutBase64: false,
          stderrBase64: false,
          exitCode: 0,
          signal: null,
          timedOut: false,
          cancelled: false,
          truncated: false,
          durationMs: 5,
        };
      }),
    } as unknown as BoxClientLike;

    const res = await syncSharedBrowserInContainerBox(mockBox, 'import', {
      allowedHosts: ['github.com'],
      cookies: [{ name: 'secret_tok', value: 'SUPER_SECRET', domain: '.github.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }],
      storage: [],
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('container-python');
    expect(res.importedCookies).toBe(1);
    expect(execCalls).toHaveLength(2);
    expect(Array.isArray(execCalls[1]!.cmd) && execCalls[1]!.cmd[0]).toBe('python3');
    // Secret cookies must only go via stdin, never argv
    expect(JSON.stringify(execCalls[1]!.cmd)).not.toContain('SUPER_SECRET');
    expect(execCalls[1]!.stdin).toContain('SUPER_SECRET');
  });
});
