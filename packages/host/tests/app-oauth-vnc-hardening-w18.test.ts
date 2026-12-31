import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OAuthLoopbackListeners } from '../src/kernel/oauth/loopback.js';
import {
  ACP_TOKEN_CACHE_MAX_ENTRIES,
  ACP_TOKEN_REFRESH_MARGIN_MS,
  createHostServer,
  ScopedAcpTokenCache,
  type HostServer,
} from '../src/server/app.js';
import { injectVncEmbedBridge } from '../src/server/vnc.js';
import { proxyVncAsset } from '../src/server/vnc/http.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.ROKBOT_CORS_ORIGINS;
  delete process.env.ROKBOT_PUBLIC_URL;
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function bootServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w18-hardening-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, server, admin };
}

function createVncMockRes() {
  let code = 200;
  let headers: Record<string, string> = {};
  const removed = new Set<string>();
  const chunks: Buffer[] = [];
  const res = {
    removeHeader(name: string) {
      removed.add(name.toLowerCase());
    },
    writeHead(status: number, hdrs?: Record<string, string>) {
      code = status;
      headers = hdrs ?? {};
      return this;
    },
    end(data?: Buffer | string) {
      if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
      return this;
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    statusCode: () => code,
    headers: () => headers,
    removedHeaders: () => removed,
    body: () => Buffer.concat(chunks).toString('utf8'),
  };
}

function runOAuthHtmlScripts(
  html: string,
  opts: {
    locationOrigin: string;
    openerOrigin?: string;
    crossOriginOpener?: boolean;
  },
) {
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const posted: Array<{ msg: unknown; targetOrigin: string }> = [];
  const openerObj: Record<string, unknown> = {
    postMessage(msg: unknown, targetOrigin: string) {
      posted.push({ msg, targetOrigin });
    },
  };
  if (opts.crossOriginOpener) {
    Object.defineProperty(openerObj, 'location', {
      get() {
        throw new Error('Blocked a frame with origin from accessing a cross-origin frame.');
      },
    });
  } else if (opts.openerOrigin !== undefined) {
    openerObj.location = { origin: opts.openerOrigin };
  }

  const windowObj: Record<string, unknown> = {
    opener: openerObj,
    location: { origin: opts.locationOrigin, href: `${opts.locationOrigin}/oauth/callback` },
  };
  windowObj.window = windowObj;

  const sandbox = {
    window: windowObj,
    setTimeout: () => 0,
  };
  for (const m of scriptMatches) {
    vm.runInNewContext(m[1]!, sandbox);
  }
  return { posted };
}

function createVncMessagingVm(opts: {
  html?: string;
  iframeOrigin: string;
  ancestorOrigins?: string[];
  referrer?: string;
  parentSameOrigin?: boolean;
  injectedGlobalOrigins?: string[];
}) {
  const html =
    opts.html ??
    injectVncEmbedBridge('<html><head></head><body><div id="noVNC_container"></div></body></html>');
  const scriptMatch = /<script id="rokbot-vnc-embed-bridge">([\s\S]*?)<\/script>/.exec(html);
  if (!scriptMatch) throw new Error('missing rokbot-vnc-embed-bridge script');

  const metaMatch = /<meta\s+name=["']rokbot-vnc-trusted-origins["']\s+content=["']([^"']*)["']/i.exec(html);
  const metaContent = metaMatch
    ? metaMatch[1]!
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
    : null;

  const posted: Array<{ msg: Record<string, unknown>; targetOrigin: string }> = [];
  const msgListeners: Array<(e: Record<string, unknown>) => void> = [];
  const voEl = { id: 'noVNC_setting_view_only', checked: true, dispatchEvent: () => true };
  const canvasEl = { width: 1280, height: 800, style: {}, focus: () => {}, dispatchEvent: () => true };

  const parentObj: Record<string, unknown> = {
    postMessage: (msg: Record<string, unknown>, targetOrigin: string) => {
      posted.push({ msg, targetOrigin });
    },
  };
  if (opts.parentSameOrigin) {
    parentObj.location = { origin: opts.iframeOrigin };
  } else {
    Object.defineProperty(parentObj, 'location', {
      get() {
        throw new Error('Cross-origin parent blocked');
      },
    });
  }

  const windowObj: Record<string, unknown> = {
    parent: parentObj,
    location: {
      origin: opts.iframeOrigin,
      search: '?resize=scale&autoconnect=true&view_only=true',
      ancestorOrigins: opts.ancestorOrigins ?? [],
    },
    ...(opts.injectedGlobalOrigins ? { __rokbotVncTrustedOrigins: opts.injectedGlobalOrigins } : {}),
    addEventListener: (type: string, fn: (e: Record<string, unknown>) => void) => {
      if (type === 'message') msgListeners.push(fn);
    },
    dispatchEvent: () => true,
  };
  windowObj.window = windowObj;

  const sandbox = {
    window: windowObj,
    document: {
      readyState: 'complete',
      referrer: opts.referrer ?? '',
      documentElement: {
        classList: { contains: (c: string) => c === 'noVNC_connected' },
        setAttribute: () => {},
        getAttribute: () => null,
      },
      body: {},
      getElementById: (id: string) => (id === 'noVNC_setting_view_only' ? voEl : null),
      querySelector: (sel: string) => {
        if (sel.includes('rokbot-vnc-trusted-origins') && metaContent !== null) {
          return { getAttribute: () => metaContent };
        }
        return sel.includes('canvas') ? canvasEl : null;
      },
      addEventListener: () => {},
    },
    URL,
    URLSearchParams,
    Event: class MockEvent {
      constructor(public type: string) {}
    },
    MutationObserver: class MockMutationObserver {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class MockResizeObserver {
      observe() {}
      disconnect() {}
    },
    setTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: undefined,
  };

  vm.runInNewContext(scriptMatch[1]!, sandbox);

  return {
    windowObj,
    parentObj,
    voEl,
    posted,
    dispatchMessage: (e: Record<string, unknown>) => {
      for (const fn of msgListeners) fn(e);
    },
  };
}

describe('W18 Hardening: ACP scoped token cache, OAuth postMessage origins, VNC CSP & messaging', () => {
  it('ScopedAcpTokenCache enforces LRU cap (256 default), proactive 1h expiry rotation, and DB revocation', async () => {
    const { server, admin } = await bootServer();
    expect(ACP_TOKEN_CACHE_MAX_ENTRIES).toBe(256);
    expect(ACP_TOKEN_REFRESH_MARGIN_MS).toBe(60 * 60 * 1000);

    // 1. Bounded LRU eviction (small cap=3 verifies true LRU order)
    const smallCache = new ScopedAcpTokenCache(server.db, server.mcp.store, 3, ACP_TOKEN_REFRESH_MARGIN_MS);
    const tA = smallCache.getOrCreate(admin.id, 'bot-a');
    const tB = smallCache.getOrCreate(admin.id, 'bot-b');
    const tC = smallCache.getOrCreate(admin.id, 'bot-c');
    expect(smallCache.size).toBe(3);

    // Touch bot-a so bot-b becomes the LRU entry
    expect(smallCache.getOrCreate(admin.id, 'bot-a')).toBe(tA);
    const tD = smallCache.getOrCreate(admin.id, 'bot-d');
    expect(tD).not.toBe(tA);
    expect(smallCache.size).toBe(3);
    // bot-a and bot-c remain cached; bot-b was evicted and mints a fresh token
    expect(smallCache.getOrCreate(admin.id, 'bot-a')).toBe(tA);
    expect(smallCache.getOrCreate(admin.id, 'bot-c')).toBe(tC);
    expect(smallCache.getOrCreate(admin.id, 'bot-b')).not.toBe(tB);

    // 2. HostServer acpRunner mcpConfigProvider: reuse, revocation rotation, and proactive 1h expiry rotation
    const provider = (
      server.kernel.acpRunner as unknown as {
        mcpConfigProvider: (userId: string, agentId: string) => Promise<{ url: string; token: string; name: string } | null>;
      }
    ).mcpConfigProvider;
    const baseTime = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseTime);

    const cfg1 = await provider(admin.id, 'main');
    expect(cfg1?.token).toBeTruthy();
    const cfg1Again = await provider(admin.id, 'main');
    expect(cfg1Again?.token).toBe(cfg1?.token);

    // Revoke token in store -> next call immediately mints a new token
    const tokenRecord = server.mcp.store
      .listTokens(admin.id)
      .find((r) => r.name === 'ACP Kernel (main)' && r.revokedAtMs === null);
    expect(tokenRecord).toBeTruthy();
    expect(server.mcp.store.revokeToken(admin.id, tokenRecord!.id)).toBe(true);

    const cfgAfterRevoke = await provider(admin.id, 'main');
    expect(cfgAfterRevoke?.token).toBeTruthy();
    expect(cfgAfterRevoke?.token).not.toBe(cfg1?.token);
    expect(server.mcp.store.authenticateBearer(cfg1!.token)).toBeNull();
    expect(server.mcp.store.authenticateBearer(cfgAfterRevoke!.token)).not.toBeNull();

    // Advance clock to 23h + 1ms (within 1h of 1-day expiry) -> proactively rotates token
    nowSpy.mockReturnValue(baseTime + 23 * 60 * 60 * 1000 + 1);
    const cfgRotated = await provider(admin.id, 'main');
    expect(cfgRotated?.token).toBeTruthy();
    expect(cfgRotated?.token).not.toBe(cfgAfterRevoke?.token);

    // Default cache cap holds at most 256 entries across >260 distinct (userId, agentId) keys
    const defaultCache = new ScopedAcpTokenCache(server.db, server.mcp.store);
    for (let i = 0; i < 262; i++) {
      defaultCache.getOrCreate(admin.id, `bot-${i}`);
    }
    expect(defaultCache.size).toBe(256);
  });

  it('OAuth /oauth/callback never uses wildcard * and restricts postMessage to validated target origins', async () => {
    const { server, admin } = await bootServer();
    server.db.setJsonScope('global', {
      webOrigin: 'https://web.rokbot.example',
      corsAllowedOrigins: ['https://console.rokbot.example'],
    });

    const startState = async () => {
      const started = await server.modelOAuth.startSession({
        oauthProviderId: 'custom-oauth',
        adminUserId: admin.id,
        origin: server.url,
        apiFormat: 'openai',
        baseUrl: 'http://127.0.0.1:9999/v1',
        authUrl: 'http://127.0.0.1:9999/authorize',
        tokenUrl: 'http://127.0.0.1:9999/token',
        clientId: 'cid-test',
        redirectUri: `${server.url}/oauth/callback`,
      });
      return String(started.state);
    };

    // Trusted ?origin=http://localhost:5173 is allowed; untrusted ?origin=https://evil.example.com is dropped
    const st1 = await startState();
    const res1 = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(st1)}&error=access_denied&origin=${encodeURIComponent('http://localhost:5173')}`,
    );
    expect(res1.status).toBe(400);
    const html1 = await res1.text();
    expect(html1).not.toMatch(/postMessage\s*\([^)]*,\s*['"]\*['"]\s*\)/);

    const st2 = await startState();
    const res2 = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(st2)}&error=access_denied&origin=${encodeURIComponent('https://evil.example.com')}`,
      { headers: { Referer: 'https://attacker.example.org/phish' } },
    );
    expect(res2.status).toBe(400);
    const html2 = await res2.text();
    expect(html2).not.toMatch(/postMessage\s*\([^)]*,\s*['"]\*['"]\s*\)/);
    expect(html2).not.toContain('https://evil.example.com');
    expect(html2).not.toContain('https://attacker.example.org');
    const { posted: posted2 } = runOAuthHtmlScripts(html2, {
      locationOrigin: server.url,
      crossOriginOpener: true,
    });
    expect(posted2.map((p) => p.targetOrigin)).not.toContain('*');
    expect(posted2.map((p) => p.targetOrigin)).not.toContain('https://evil.example.com');
    expect(posted2.map((p) => p.targetOrigin)).not.toContain('https://attacker.example.org');

    const { posted: posted1 } = runOAuthHtmlScripts(html1, {
      locationOrigin: server.url,
      crossOriginOpener: true,
    });
    const targets1 = posted1.map((p) => p.targetOrigin);
    expect(targets1).not.toContain('*');
    expect(targets1).toContain(server.url);
    expect(targets1).toContain('http://localhost:5173');
    expect(targets1).toContain('https://web.rokbot.example');
    expect(targets1).toContain('https://console.rokbot.example');

    // Capacitor origin hint is accepted; untrusted origin is never posted to
    const st3 = await startState();
    const res3 = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(st3)}&error=denied&origin=${encodeURIComponent('capacitor://localhost')}`,
    );
    const html3 = await res3.text();
    const { posted: posted3 } = runOAuthHtmlScripts(html3, {
      locationOrigin: server.url,
      crossOriginOpener: true,
    });
    expect(posted3.map((p) => p.targetOrigin)).toContain('capacitor://localhost');
    expect(posted3.map((p) => p.targetOrigin)).not.toContain('*');
  });

  it('OAuthLoopbackListeners never broadcasts with wildcard * and validates opener origins', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w18-loopback-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    db.setJsonScope('global', { webOrigin: 'https://studio.rokbot.example' });

    const listeners = new OAuthLoopbackListeners(
      db,
      async () => ({
        account: {
          id: 'acct-1',
          oauthProviderId: 'openai-codex',
          providerId: 'prov-1',
          accountLabel: 'dev@rokbot.example',
          status: 'connected',
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
        providerId: 'prov-1',
      }),
      { enableLoopbackListeners: true },
    );
    cleanups.push(() => listeners.close());

    // Bind an ephemeral loopback port via a quick probe, then close probe and hand port to OAuthLoopbackListeners
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const ok = await listeners.ensure(port, '/auth/callback');
    expect(ok).toBe(true);

    const res = await fetch(
      `http://127.0.0.1:${port}/auth/callback?state=st-loop&code=code-loop&origin=${encodeURIComponent('https://evil.example.net')}`,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toMatch(/postMessage\s*\([^)]*,\s*['"]\*['"]\s*\)/);
    expect(html).not.toContain('https://evil.example.net');

    const { posted } = runOAuthHtmlScripts(html, {
      locationOrigin: `http://127.0.0.1:${port}`,
      crossOriginOpener: true,
    });
    const targets = posted.map((p) => p.targetOrigin);
    expect(targets).not.toContain('*');
    expect(targets).toContain(`http://127.0.0.1:${port}`);
    expect(targets).toContain(`http://localhost:${port}`);
    expect(targets).toContain('https://studio.rokbot.example');
  });

  it('proxyVncAsset emits CSP frame-ancestors restricting HTML framing and injects configured trusted origins', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w18-vnc-http-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    db.setJsonScope('global', {
      webOrigin: 'https://panel.rokbot.example',
      corsAllowedOrigins: ['https://app.rokbot.example', '*'],
    });

    const boxManagerStub = {
      db,
      getFetchImpl: () =>
        (async () =>
          new Response('<html><head></head><body><div>remote noVNC</div></body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })) as unknown as typeof fetch,
    };

    const req = {
      headers: { host: 'host.rokbot.example', 'x-forwarded-proto': 'https' },
      socket: {},
    } as unknown as http.IncomingMessage;

    const remoteMock = createVncMockRes();
    await proxyVncAsset(
      req,
      remoteMock.res,
      new URL('https://host.rokbot.example/vnc/desktop/vnc.html?ticket=t1'),
      boxManagerStub as never,
      { slot: 'desktop', asset: 'vnc.html' },
      't1',
      { origin: 'http://127.0.0.1:6080', isHost: false, isDisabled: false, boxId: 'box-1' },
    );
    expect(remoteMock.statusCode()).toBe(200);
    expect(remoteMock.removedHeaders().has('x-frame-options')).toBe(true);
    const csp = remoteMock.headers()['Content-Security-Policy'];
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain('https://host.rokbot.example');
    expect(csp).toContain('https://panel.rokbot.example');
    expect(csp).toContain('https://app.rokbot.example');
    expect(csp).toContain('http://localhost:*');
    expect(csp).toContain('http://127.0.0.1:*');
    expect(csp).toContain('capacitor://localhost');
    expect(csp).toContain('ionic://localhost');
    expect(csp).toContain('rokbot-app://app');
    // No broad '*' token or 'https://*'
    const directives = csp!.replace(/^frame-ancestors\s+/, '').split(/\s+/);
    expect(directives).not.toContain('*');
    expect(directives).not.toContain('https://*');
    expect(directives).not.toContain('http://*');

    // Injected meta enables configured cross-origin parent in vnc/messaging.ts
    const vmEnv = createVncMessagingVm({
      html: remoteMock.body(),
      iframeOrigin: 'https://host.rokbot.example',
      parentSameOrigin: false,
    });
    vmEnv.dispatchMessage({
      origin: 'https://panel.rokbot.example',
      source: vmEnv.parentObj,
      data: { rokbotVncCmd: 'setViewOnly', value: false },
    });
    expect(vmEnv.voEl.checked).toBe(false);
    expect(vmEnv.posted.at(-1)?.targetOrigin).toBe('https://panel.rokbot.example');
  });

  it('VNC messaging.ts rejects arbitrary https://, opaque null, and spoofed loopback origins and never posts to *', () => {
    const vmEnv = createVncMessagingVm({
      iframeOrigin: 'https://host.example.com',
      ancestorOrigins: [],
      referrer: '',
      parentSameOrigin: false,
    });

    const untrustedOrigins = [
      'https://evil.example.com',
      'http://evil.example.com',
      'https://web.example.org',
      'http://localhost.evil.com',
      'http://127.0.0.1.evil.com',
      'capacitor://localhost.evil.com',
      'null',
      '',
    ];
    for (const badOrigin of untrustedOrigins) {
      vmEnv.dispatchMessage({
        origin: badOrigin,
        source: vmEnv.parentObj,
        data: { rokbotVncCmd: 'setViewOnly', value: false },
      });
      expect(vmEnv.voEl.checked).toBe(true);
    }

    // Also reject untrusted ancestorOrigins / referrer and never return '*'
    const evilAncVm = createVncMessagingVm({
      iframeOrigin: 'null',
      ancestorOrigins: ['https://evil.example.com'],
      referrer: 'https://evil.example.com/',
      parentSameOrigin: false,
    });
    evilAncVm.dispatchMessage({
      origin: 'https://evil.example.com',
      source: evilAncVm.parentObj,
      data: { rokbotVncCmd: 'setViewOnly', value: false },
    });
    expect(evilAncVm.voEl.checked).toBe(true);
    expect(evilAncVm.posted.some((p) => p.targetOrigin === '*')).toBe(false);

    // Legitimate loopback, Capacitor, and rokbot-app origins ARE accepted
    for (const goodOrigin of [
      'http://localhost:5173',
      'http://127.0.0.1:4100',
      'http://[::1]:5173',
      'capacitor://localhost',
      'ionic://localhost',
      'rokbot-app://app',
    ]) {
      const okVm = createVncMessagingVm({
        iframeOrigin: 'https://host.example.com',
        ancestorOrigins: [goodOrigin],
        parentSameOrigin: false,
      });
      okVm.dispatchMessage({
        origin: goodOrigin,
        source: okVm.parentObj,
        data: { rokbotVncCmd: 'setViewOnly', value: false },
      });
      expect(okVm.voEl.checked).toBe(false);
      expect(okVm.posted.at(-1)?.targetOrigin).toBe(goodOrigin);
      expect(okVm.posted.some((p) => p.targetOrigin === '*')).toBe(false);
    }
  });
});
