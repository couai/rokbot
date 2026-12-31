import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InstaboxClient, onboardInstabox, validateInstaboxBaseUrl } from '../src/box/instabox.js';
import { ModelOAuthManager } from '../src/kernel/oauth-providers.js';
import { exchangeCopilotRuntimeToken } from '../src/kernel/oauth/tokens.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { encryptVaultSecret } from '../src/util/vault-crypto.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createTempDb(): HostDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w32-ssrf-'));
  const db = new HostDatabase(dir);
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

async function bootAdminHost(fetchImpl?: typeof fetch) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w32-host-'));
  const server: HostServer = createHostServer({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: false,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  server.auth.setupFirstRun({ username: 'admin', password: 'StrongPassword123!' });
  await server.start(false);

  const loginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!' }),
  });
  const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  const headers = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookie };

  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  return { server, headers };
}

async function startRedirectCaptureServer() {
  const secretHits: string[] = [];
  const redirectHits: string[] = [];
  const srv = http.createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    if (reqUrl === '/secret') {
      secretHits.push(reqUrl);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ leaked: true }));
      return;
    }
    if (reqUrl === '/v1/machines' || reqUrl === '/health') {
      redirectHits.push(reqUrl);
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  return { port, secretHits, redirectHits };
}

describe('Wave 32 P1 Host Admin SSRF hardening: Model OAuth & Instabox', () => {
  describe('Model OAuth outbound fetches', () => {
    it('blocks 127.0.0.1, 169.254.169.254, private IPs, DNS rebinding, and 302 redirects on device start', async () => {
      const db = createTempDb();
      const seenCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];
      const mockFetch: FetchLike = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        seenCalls.push({ url, redirect: init?.redirect });
        if (url.includes('redirect.example.test')) {
          return new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/latest' } });
        }
        return new Response(
          JSON.stringify({ device_code: 'd1', user_code: 'U1', verification_uri: 'https://example.test/verify' }),
          { status: 200 },
        );
      };

      const mgr = new ModelOAuthManager(db, mockFetch, { enableLoopbackListeners: false });
      cleanups.push(() => mgr.close());

      for (const badAuthUrl of [
        'http://127.0.0.1:8080/device/code',
        'https://127.0.0.1:8080/device/code',
        'https://localhost:8080/device/code',
        'https://169.254.169.254/device/code',
        'https://10.0.0.5/device/code',
      ]) {
        await expect(
          mgr.startSession({
            oauthProviderId: 'custom-oauth',
            flowType: 'device',
            adminUserId: 'admin',
            origin: 'https://host.example.test',
            baseUrl: 'https://api.example.test/v1',
            authUrl: badAuthUrl,
            tokenUrl: 'https://auth.example.test/token',
            clientId: 'cid-1',
          }),
        ).rejects.toThrow();
      }
      expect(seenCalls).toHaveLength(0);

      // DNS rebinding to 127.0.0.1 on device start
      const lookupSpy = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
      await expect(
        mgr.startSession({
          oauthProviderId: 'custom-oauth',
          flowType: 'device',
          adminUserId: 'admin',
          origin: 'https://host.example.test',
          baseUrl: 'https://api.example.test/v1',
          authUrl: 'https://rebind.example.test/device/code',
          tokenUrl: 'https://auth.example.test/token',
          clientId: 'cid-1',
        }),
      ).rejects.toThrow(/SSRF blocked/);
      expect(seenCalls).toHaveLength(0);
      lookupSpy.mockRestore();

      // 302 redirect on device start is blocked with redirect: 'error'
      await expect(
        mgr.startSession({
          oauthProviderId: 'custom-oauth',
          flowType: 'device',
          adminUserId: 'admin',
          origin: 'https://host.example.test',
          baseUrl: 'https://api.example.test/v1',
          authUrl: 'https://redirect.example.test/device/code',
          tokenUrl: 'https://auth.example.test/token',
          clientId: 'cid-1',
        }),
      ).rejects.toThrow(/unexpected redirect/i);
      expect(seenCalls).toEqual([{ url: 'https://redirect.example.test/device/code', redirect: 'error' }]);
    });

    it('blocks 127.0.0.1, 169.254.169.254, DNS rebinding, and 302 redirects on OAuth token exchange', async () => {
      const db = createTempDb();
      const seenCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];
      const mockFetch: FetchLike = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        seenCalls.push({ url, redirect: init?.redirect });
        if (url.includes('redirect.example.test')) {
          return new Response('', { status: 302, headers: { Location: 'http://127.0.0.1:9999/steal' } });
        }
        return new Response(JSON.stringify({ access_token: 'tok-1' }), { status: 200 });
      };
      const mgr = new ModelOAuthManager(db, mockFetch, { enableLoopbackListeners: false });
      cleanups.push(() => mgr.close());

      for (const badTokenUrl of [
        'http://127.0.0.1:9000/token',
        'https://127.0.0.1:9000/token',
      ]) {
        const started = await mgr.startSession({
          oauthProviderId: 'custom-oauth',
          flowType: 'pkce',
          adminUserId: 'admin',
          origin: 'https://host.example.test',
          baseUrl: 'https://api.example.test/v1',
          authUrl: 'https://auth.example.test/authorize',
          tokenUrl: badTokenUrl,
          clientId: 'cid-1',
        });
        await expect(
          mgr.completeCallbackOrManual({ sessionId: String(started.sessionId), state: String(started.state), code: 'c1' }),
        ).rejects.toThrow();
      }

      // Also verify startSession rejects metadata/private tokenUrls, and seeded sessions are blocked at exchange time
      for (const badPrivateUrl of ['https://169.254.169.254/token', 'https://10.0.0.5/token']) {
        await expect(
          mgr.startSession({
            oauthProviderId: 'custom-oauth',
            flowType: 'pkce',
            adminUserId: 'admin',
            origin: 'https://host.example.test',
            baseUrl: 'https://api.example.test/v1',
            authUrl: 'https://auth.example.test/authorize',
            tokenUrl: badPrivateUrl,
            clientId: 'cid-1',
          }),
        ).rejects.toThrow();

        const seededId = `sess_${Math.random().toString(36).slice(2, 10)}`;
        const seededState = `st_${Math.random().toString(36).slice(2, 10)}`;
        const now = Date.now();
        db.db
          .prepare(
            `INSERT INTO model_oauth_sessions (
              session_id, state, admin_user_id, oauth_provider_id, flow_type, provider_id, provider_name,
              api_format, base_url, auth_url, token_url, client_id, scopes_json, redirect_uri, code_verifier,
              auto_create_profiles, status, created_at_ms, expires_at_ms, updated_at_ms
            ) VALUES (?, ?, 'admin', 'custom-oauth', 'pkce', 'prov-bad', 'Bad', 'openai',
              'https://api.example.test/v1', 'https://auth.example.test/authorize', ?, 'cid-1', '[]',
              'https://host.example.test/oauth/callback', 'verifier-1', 0, 'pending', ?, ?, ?)`,
          )
          .run(seededId, seededState, badPrivateUrl, now, now + 60_000, now);
        await expect(
          mgr.completeCallbackOrManual({ sessionId: seededId, state: seededState, code: 'c1' }),
        ).rejects.toThrow(/SSRF blocked/);
      }
      expect(seenCalls).toHaveLength(0);

      // DNS rebinding to 127.0.0.1 using real default transport (no custom fetchImpl)
      const realMgr = new ModelOAuthManager(db, undefined, { enableLoopbackListeners: false });
      cleanups.push(() => realMgr.close());
      const rebindSession = await realMgr.startSession({
        oauthProviderId: 'custom-oauth',
        flowType: 'pkce',
        adminUserId: 'admin',
        origin: 'https://host.example.test',
        baseUrl: 'https://api.example.test/v1',
        authUrl: 'https://auth.example.test/authorize',
        tokenUrl: 'https://rebind.example.test/token',
        clientId: 'cid-1',
      });
      const lookupSpy = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
      await expect(
        realMgr.completeCallbackOrManual({
          sessionId: String(rebindSession.sessionId),
          state: String(rebindSession.state),
          code: 'c1',
        }),
      ).rejects.toThrow(/SSRF blocked/);
      lookupSpy.mockRestore();

      // 302 redirect during token exchange is rejected and passes redirect: 'error'
      const redirSession = await mgr.startSession({
        oauthProviderId: 'custom-oauth',
        flowType: 'pkce',
        adminUserId: 'admin',
        origin: 'https://host.example.test',
        baseUrl: 'https://api.example.test/v1',
        authUrl: 'https://auth.example.test/authorize',
        tokenUrl: 'https://redirect.example.test/token',
        clientId: 'cid-1',
      });
      await expect(
        mgr.completeCallbackOrManual({
          sessionId: String(redirSession.sessionId),
          state: String(redirSession.state),
          code: 'c1',
        }),
      ).rejects.toThrow(/unexpected redirect/i);
      expect(seenCalls).toEqual([{ url: 'https://redirect.example.test/token', redirect: 'error' }]);
    });

    it('blocks 127.0.0.1, 169.254.169.254, DNS rebinding, and 302 redirects on OAuth token refresh and Copilot exchange', async () => {
      const db = createTempDb();
      const seenCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];
      const mockFetch: FetchLike = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        seenCalls.push({ url, redirect: init?.redirect });
        if (url.includes('redirect.example.test')) {
          return new Response('', { status: 302, headers: { Location: 'https://169.254.169.254/steal' } });
        }
        return new Response(JSON.stringify({ access_token: 'new-tok', expires_in: 3600 }), { status: 200 });
      };
      const mgr = new ModelOAuthManager(db, mockFetch, { enableLoopbackListeners: false });
      cleanups.push(() => mgr.close());

      const seedAccount = (id: string, tokenUrl: string) => {
        const now = Date.now();
        const enc = (v: string) => JSON.stringify(encryptVaultSecret(db.dataDir, v));
        db.db
          .prepare(
            `INSERT INTO model_oauth_accounts (
              id, oauth_provider_id, provider_id, account_label, auth_mode,
              access_token_enc, refresh_token_enc, client_id, token_url,
              scopes_json, expires_at_ms, status, is_active, created_at_ms, updated_at_ms
            ) VALUES (?, 'custom-oauth', ?, 'u@example.test', 'pkce', ?, ?, 'cid-1', ?, '[]', ?, 'connected', 1, ?, ?)`,
          )
          .run(id, `prov-${id}`, enc('old-a'), enc('ref-tok'), tokenUrl, now - 10_000, now, now);
      };

      seedAccount('acct-loopback', 'http://127.0.0.1:8080/oauth/token');
      seedAccount('acct-loopback-https', 'https://127.0.0.1:8080/oauth/token');
      seedAccount('acct-metadata', 'https://169.254.169.254/oauth/token');
      seedAccount('acct-rebind', 'https://rebind.example.test/oauth/token');
      seedAccount('acct-redir', 'https://redirect.example.test/oauth/token');

      await expect(mgr.resolveAccessToken('acct-loopback')).rejects.toThrow(/https/i);
      await expect(mgr.resolveAccessToken('acct-loopback-https')).rejects.toThrow(/SSRF blocked/);
      await expect(mgr.resolveAccessToken('acct-metadata')).rejects.toThrow(/SSRF blocked/);
      expect(seenCalls).toHaveLength(0);

      const lookupSpy = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
      await expect(mgr.resolveAccessToken('acct-rebind')).rejects.toThrow(/SSRF blocked/);
      expect(seenCalls).toHaveLength(0);
      lookupSpy.mockRestore();

      await expect(mgr.resolveAccessToken('acct-redir')).rejects.toThrow(/unexpected redirect/i);
      expect(seenCalls).toEqual([{ url: 'https://redirect.example.test/oauth/token', redirect: 'error' }]);

      // Copilot runtime token exchange hardening
      await expect(
        exchangeCopilotRuntimeToken(mockFetch, 'https://127.0.0.1/copilot_internal/v2/token', 'gho_secret'),
      ).rejects.toThrow(/SSRF blocked/);
      await expect(
        exchangeCopilotRuntimeToken(mockFetch, 'https://169.254.169.254/copilot_internal/v2/token', 'gho_secret'),
      ).rejects.toThrow(/SSRF blocked/);
      await expect(
        exchangeCopilotRuntimeToken(mockFetch, 'https://redirect.example.test/copilot_internal/v2/token', 'gho_secret'),
      ).rejects.toThrow(/unexpected redirect/i);
    });
  });

  describe('Instabox Admin SSRF hardening', () => {
    it('rejects http://127.0.0.1 without allowInsecureForTest and rejects metadata/private IPs even with allowInsecureForTest', async () => {
      expect(() => validateInstaboxBaseUrl('http://127.0.0.1:18080', false)).toThrow(/https/i);
      expect(() => validateInstaboxBaseUrl('http://localhost:18080', false)).toThrow(/https/i);
      expect(() => validateInstaboxBaseUrl('https://127.0.0.1:18080', false)).toThrow(/SSRF blocked/i);
      expect(() => validateInstaboxBaseUrl('https://169.254.169.254', true)).toThrow(/SSRF blocked/i);
      expect(() => validateInstaboxBaseUrl('https://10.0.0.5', true)).toThrow(/SSRF blocked/i);
      expect(() => validateInstaboxBaseUrl('https://[::ffff:169.254.169.254]', true)).toThrow(/SSRF blocked/i);
      expect(() => validateInstaboxBaseUrl('https://metadata.google.internal', true)).toThrow(/SSRF blocked/i);

      const { server, headers } = await bootAdminHost();
      for (const payload of [
        { apiKey: 'ibk_test_key_1234567890abcdef', baseUrl: 'http://127.0.0.1:18080' },
        { apiKey: 'ibk_test_key_1234567890abcdef', baseUrl: 'https://169.254.169.254', allowInsecureForTest: true },
        { apiKey: 'ibk_test_key_1234567890abcdef', baseUrl: 'https://10.0.0.5', allowInsecureForTest: true },
      ]) {
        const machinesRes = await fetch(`${server.url}/admin/api/boxes/instabox/machines`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });
        expect(machinesRes.status).toBe(400);

        const onboardRes = await fetch(`${server.url}/admin/api/boxes/instabox`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });
        expect(onboardRes.status).toBe(400);
      }
    });

    it('rejects DNS rebinding and 302 redirects on InstaboxClient', async () => {
      const srv = await startRedirectCaptureServer();

      // 1. DNS rebinding to 127.0.0.1 / 169.254.169.254 / 10.0.0.5 blocked before network call
      const rebindClient = new InstaboxClient({
        apiKey: 'ibk_test_key_1234567890abcdef',
        baseUrl: 'https://rebind.example.test',
        allowInsecureForTest: true,
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
        retries: 0,
      });
      await expect(rebindClient.listMachines()).rejects.toThrow(/SSRF blocked/);

      const metaRebindClient = new InstaboxClient({
        apiKey: 'ibk_test_key_1234567890abcdef',
        baseUrl: 'https://rebind.example.test',
        lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
        retries: 0,
      });
      await expect(metaRebindClient.listMachines()).rejects.toThrow(/SSRF blocked/);

      // 2. Real pinned transport blocks 302 redirects without following to /secret
      const realRedirClient = new InstaboxClient({
        apiKey: 'ibk_test_key_1234567890abcdef',
        baseUrl: `http://127.0.0.1:${srv.port}`,
        allowInsecureForTest: true,
        retries: 0,
      });
      await expect(realRedirClient.listMachines()).rejects.toThrow(/unexpected redirect/i);
      expect(srv.redirectHits).toEqual(['/v1/machines']);
      expect(srv.secretHits).toHaveLength(0);
    });

    it('blocks SSRF targets, DNS rebinding, and 302 redirects on onboardInstabox health check', async () => {
      const srv = await startRedirectCaptureServer();

      const makeControlPlaneFetch = (publishedUrl: string): typeof fetch => {
        return async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const method = (init?.method ?? 'GET').toUpperCase();
          if (url.endsWith('/v1/machines/m_test1') && method === 'GET') {
            return new Response(JSON.stringify({ id: 'm_test1', name: 'ib', state: 'running', runtime: { ready: true } }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (url.endsWith('/v1/machines/m_test1/exec') && method === 'POST') {
            return new Response(JSON.stringify({ exitCode: 0, stdout: 'ok', stderr: '' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (url.endsWith('/v1/machines/m_test1/ports') && method === 'GET') {
            return new Response(JSON.stringify({ ports: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (url.endsWith('/v1/machines/m_test1/ports') && method === 'POST') {
            return new Response(
              JSON.stringify({
                id: 'p_1',
                port: 18443,
                url: publishedUrl,
                access: 'private',
                token: 'ibp_edge_token_123456',
              }),
              { status: 201, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url === `${publishedUrl}/health`) {
            expect(init?.redirect).toBe('error');
            return new Response('', { status: 302, headers: { Location: 'https://169.254.169.254/secret' } });
          }
          return new Response('{}', { status: 404 });
        };
      };

      // 1. Metadata / private / non-opted-in loopback returned in published.url blocked before /health request
      for (const badPublishedUrl of [
        `http://127.0.0.1:${srv.port}`,
        'https://169.254.169.254',
        'https://10.0.0.5',
      ]) {
        let sawHealth = false;
        const baseFetch = makeControlPlaneFetch(badPublishedUrl);
        await expect(
          onboardInstabox(
            {
              apiKey: 'ibk_test_key_1234567890abcdef',
              machineId: 'm_test1',
              healthAttempts: 2,
              healthRetryDelayMs: 5,
            },
            {
              fetchImpl: async (input, init) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                if (url.endsWith('/health')) sawHealth = true;
                return baseFetch(input, init);
              },
              sleep: async () => {},
            },
          ),
        ).rejects.toThrow();
        expect(sawHealth).toBe(false);
      }

      // 2. DNS rebinding on published.url blocked
      await expect(
        onboardInstabox(
          {
            apiKey: 'ibk_test_key_1234567890abcdef',
            machineId: 'm_test1',
            healthAttempts: 1,
          },
          {
            fetchImpl: makeControlPlaneFetch('https://rebind-gw.example.test'),
            lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
            sleep: async () => {},
          },
        ),
      ).rejects.toThrow(/SSRF blocked/);

      // 3. 302 redirect on published.url/health (mock fetchImpl) is blocked with redirect: 'error'
      await expect(
        onboardInstabox(
          {
            apiKey: 'ibk_test_key_1234567890abcdef',
            machineId: 'm_test1',
            healthAttempts: 2,
            healthRetryDelayMs: 5,
          },
          {
            fetchImpl: makeControlPlaneFetch('https://gw.example.test'),
            sleep: async () => {},
          },
        ),
      ).rejects.toThrow(/unexpected redirect/i);

      // 4. Real local HTTP server returning 302 on /health via real transport (pinned fetch)
      const controlSrv = http.createServer((req, res) => {
        const u = req.url ?? '/';
        if (u.endsWith('/v1/machines/m_test1') && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'm_test1', name: 'ib', state: 'running', runtime: { ready: true } }));
          return;
        }
        if (u.endsWith('/v1/machines/m_test1/exec') && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ exitCode: 0, stdout: 'ok', stderr: '' }));
          return;
        }
        if (u.endsWith('/v1/machines/m_test1/ports') && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ports: [] }));
          return;
        }
        if (u.endsWith('/v1/machines/m_test1/ports') && req.method === 'POST') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'p_1',
              port: 18443,
              url: `http://127.0.0.1:${srv.port}`,
              access: 'private',
              token: 'ibp_edge_token_123456',
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => controlSrv.listen(0, '127.0.0.1', resolve));
      const controlPort = (controlSrv.address() as { port: number }).port;
      cleanups.push(() => new Promise<void>((resolve) => controlSrv.close(() => resolve())));

      await expect(
        onboardInstabox(
          {
            apiKey: 'ibk_test_key_1234567890abcdef',
            baseUrl: `http://127.0.0.1:${controlPort}`,
            allowInsecureForTest: true,
            machineId: 'm_test1',
            healthAttempts: 1,
          },
          { sleep: async () => {} },
        ),
      ).rejects.toThrow(/unexpected redirect/i);
      expect(srv.redirectHits).toContain('/health');
      expect(srv.secretHits).toHaveLength(0);
    });
  });
});
