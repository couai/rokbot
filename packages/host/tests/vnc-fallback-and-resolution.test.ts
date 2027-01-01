import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxManager } from '../src/box/client.js';
import { resolveVncOriginForEndpoint } from '../src/box/client/vnc.js';
import { deriveEndpointsFromBox, type RegisteredBoxRecord } from '../src/box/registry.js';
import { proxyVncAsset } from '../src/server/vnc/http.js';
import { HostDatabase } from '../src/storage/db.js';

function createMockRes() {
  let statusCode = 200;
  let headers: Record<string, string> = {};
  let bodyBuf = Buffer.alloc(0);
  const removed = new Set<string>();
  const closeListeners: Array<() => void> = [];

  const res = {
    writableEnded: false,
    headersSent: false,
    removeHeader(name: string) {
      removed.add(name.toLowerCase());
    },
    writeHead(status: number, hdrs: Record<string, string> = {}) {
      statusCode = status;
      headers = { ...hdrs };
      this.headersSent = true;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk) {
        bodyBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      }
      this.writableEnded = true;
      return this;
    },
    on(evt: string, fn: () => void) {
      if (evt === 'close') closeListeners.push(fn);
      return this;
    },
    off(evt: string, fn: () => void) {
      if (evt === 'close') {
        const idx = closeListeners.indexOf(fn);
        if (idx >= 0) closeListeners.splice(idx, 1);
      }
      return this;
    },
  } as unknown as http.ServerResponse;

  return {
    res,
    status: () => statusCode,
    headers: () => headers,
    header: (k: string) => {
      const lk = k.toLowerCase();
      for (const [hk, hv] of Object.entries(headers)) {
        if (hk.toLowerCase() === lk) return hv;
      }
      return undefined;
    },
    body: () => bodyBuf.toString('utf8'),
    removed,
  };
}

function makeReq(accept = 'text/html,application/xhtml+xml'): http.IncomingMessage {
  return {
    headers: { host: 'host.rokbot.example', accept },
    socket: {},
  } as unknown as http.IncomingMessage;
}

describe('VNC fallback error handling, timeout, and desktop slot origin derivation', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('derives desktop VNC origins cleanly for reverse-proxy paths, desktop ports, and Docker 13370 ports without corrupting ports', () => {
    // 1. Reverse-proxied /vnc/fork paths map to /vnc/desktop while preserving port
    expect(
      resolveVncOriginForEndpoint(
        { execBaseUrl: 'https://proxy.example.com', windowBaseUrl: 'https://proxy.example.com', vncBaseUrl: 'https://proxy.example.com/vnc/fork', token: '' },
        'desktop',
      ),
    ).toBe('https://proxy.example.com/vnc/desktop');
    expect(
      resolveVncOriginForEndpoint(
        { execBaseUrl: 'https://proxy.example.com:8443', windowBaseUrl: 'https://proxy.example.com:8443', vncBaseUrl: 'https://proxy.example.com:8443/vnc/fork/', token: '' },
        'desktop',
      ),
    ).toBe('https://proxy.example.com:8443/vnc/desktop');

    // 2. Desktop ports 6080 / 16080 and proxy ports 8443 / 8080 must NOT be decremented by 1
    expect(
      resolveVncOriginForEndpoint(
        { execBaseUrl: 'http://box:1337', windowBaseUrl: 'http://box:1339', vncBaseUrl: 'http://box:6080', token: '' },
        'desktop',
      ),
    ).toBe('http://box:6080');
    expect(
      resolveVncOriginForEndpoint(
        { execBaseUrl: 'http://127.0.0.1:13370', windowBaseUrl: 'http://127.0.0.1:13390', vncBaseUrl: 'http://127.0.0.1:16080', token: '' },
        'desktop',
      ),
    ).toBe('http://127.0.0.1:16080');
    expect(
      resolveVncOriginForEndpoint(
        { execBaseUrl: 'https://proxy.example.com:8443', windowBaseUrl: 'https://proxy.example.com:8443', vncBaseUrl: 'https://proxy.example.com:8443', token: '' },
        'desktop',
      ),
    ).toBe('https://proxy.example.com:8443');

    // 3. Paired fork VNC ports still map to desktop ports (6081->6080, 16081->16080, 26081->26080)
    expect(
      resolveVncOriginForEndpoint(
        { execBaseUrl: 'http://box:1337', windowBaseUrl: 'http://box:1339', vncBaseUrl: 'http://box:6081', token: '' },
        'desktop',
      ),
    ).toBe('http://box:6080');
    expect(
      resolveVncOriginForEndpoint(
        { execBaseUrl: 'http://127.0.0.1:13370', windowBaseUrl: 'http://127.0.0.1:13390', vncBaseUrl: 'http://127.0.0.1:16081', token: '' },
        'desktop',
      ),
    ).toBe('http://127.0.0.1:16080');
    expect(
      resolveVncOriginForEndpoint(
        { execBaseUrl: 'http://127.0.0.1:13370', windowBaseUrl: 'http://127.0.0.1:13390', vncBaseUrl: 'http://127.0.0.1:26081', token: '' },
        'desktop',
      ),
    ).toBe('http://127.0.0.1:26080');

    // 4. deriveEndpointsFromBox maps Docker host port 13370 -> 13390 / 16081 / 16080 instead of misclassifying as single-port gateway
    const dockerEntry: RegisteredBoxRecord = {
      id: 'local',
      name: 'Local Docker Box',
      kind: 'local',
      builtin: true,
      enabled: true,
      isDefault: true,
      hasDesktop: true,
      status: 'unknown',
      endpoint: { url: 'http://127.0.0.1:13370', privateNetwork: true },
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const derived = deriveEndpointsFromBox(dockerEntry);
    expect(derived?.execBaseUrl).toBe('http://127.0.0.1:13370');
    expect(derived?.windowBaseUrl).toBe('http://127.0.0.1:13390');
    expect(derived?.vncBaseUrl).toBe('http://127.0.0.1:16081');
    expect(derived?.desktopVncBaseUrl).toBe('http://127.0.0.1:16080');

    // 5. BoxManager.getDefaultEndpoint derives 16080/16081 for ROKBOT_BOX_EXEC_URL=http://127.0.0.1:13370
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-vnc-ep-'));
    const db = new HostDatabase(tmpDir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const bm = new BoxManager(db, { boxMode: 'local', defaultExecUrl: 'http://127.0.0.1:13370' });
    expect(bm.getRemoteVncOrigin('desktop')).toBe('http://127.0.0.1:16080');
    expect(bm.getRemoteVncOrigin('fork')).toBe('http://127.0.0.1:16081');
  });

  it('returns 503 with vnc_not_configured, bilingual user-friendly HTML, retry UI, JSON error support, and logs when origin is null', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stubBoxManager = { getFetchImpl: () => globalThis.fetch };

    const htmlMock = createMockRes();
    await proxyVncAsset(
      makeReq('text/html'),
      htmlMock.res,
      new URL('https://host.rokbot.example/vnc/desktop/vnc.html?ticket=t1'),
      stubBoxManager,
      { slot: 'desktop', asset: 'vnc.html' },
      't1',
      { origin: null, isHost: false, isDisabled: false, boxId: 'box-1' },
    );

    expect(htmlMock.status()).toBe(503);
    expect(htmlMock.header('x-rokbot-vnc-error')).toBe('vnc_not_configured');
    const html = htmlMock.body();
    expect(html).toContain('未配置电脑桌面画面');
    expect(html).toContain('Desktop Not Configured');
    expect(html).toContain('立即重试 / Retry');
    expect(html).toContain('vnc_not_configured');
    expect(html).not.toContain('VNC proxy slot');
    expect(html).not.toContain('Start <code>boxd</code> with noVNC');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('vnc_not_configured'));

    // JSON client (Accept: application/json or ?format=json) receives machine-readable JSON
    const jsonMock = createMockRes();
    await proxyVncAsset(
      makeReq('application/json'),
      jsonMock.res,
      new URL('https://host.rokbot.example/vnc/desktop/vnc.html?ticket=t1'),
      stubBoxManager,
      { slot: 'desktop', asset: 'vnc.html' },
      't1',
      { origin: null, isHost: false, isDisabled: false, boxId: 'box-1' },
    );
    expect(jsonMock.status()).toBe(503);
    expect(jsonMock.header('x-rokbot-vnc-error')).toBe('vnc_not_configured');
    const payload = JSON.parse(jsonMock.body()) as Record<string, unknown>;
    expect(payload.code).toBe('vnc_not_configured');
    expect(payload.retryable).toBe(true);
    expect(payload.slot).toBe('desktop');

    // Non-HTML asset returns machine-readable JSON with 503
    const jsMock = createMockRes();
    await proxyVncAsset(
      makeReq('*/*'),
      jsMock.res,
      new URL('https://host.rokbot.example/vnc/desktop/app/ui.js?ticket=t1'),
      stubBoxManager,
      { slot: 'desktop', asset: 'app/ui.js' },
      't1',
      { origin: null, isHost: false, isDisabled: false, boxId: 'box-1' },
    );
    expect(jsMock.status()).toBe(503);
    expect((JSON.parse(jsMock.body()) as Record<string, unknown>).code).toBe('vnc_not_configured');
  });

  it('returns 502 vnc_upstream_unreachable with redacted details, logs, and bridge error events when upstream refuses connection', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const secretToken = 'super-secret-box-token-999';
    const secretCookie = '__Host-instabox_port_auth=ibp_secret_cookie_12345';

    // Probe an unused loopback port so connection fails deterministically
    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const closedPort = (probe.address() as { port: number }).port;
    await new Promise<void>((r) => probe.close(() => r()));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-vnc-err-'));
    const db = new HostDatabase(tmpDir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const bm = new BoxManager(db, {
      boxMode: 'local',
      defaultExecUrl: 'http://127.0.0.1:13370',
      defaultDesktopVncUrl: `http://127.0.0.1:${closedPort}`,
      defaultBoxToken: secretToken,
    });

    const mockRes = createMockRes();
    await proxyVncAsset(
      makeReq('text/html'),
      mockRes.res,
      new URL('https://host.rokbot.example/vnc/desktop/vnc.html?ticket=t1'),
      bm,
      { slot: 'desktop', asset: 'vnc.html' },
      't1',
      {
        origin: `http://127.0.0.1:${closedPort}`,
        token: secretToken,
        edgeCookie: secretCookie,
        isHost: false,
        isDisabled: false,
        boxId: 'local',
        privateNetwork: true,
      } as never,
    );

    expect(mockRes.status()).toBe(502);
    expect(mockRes.header('x-rokbot-vnc-error')).toBe('vnc_upstream_unreachable');
    const html = mockRes.body();
    expect(html).toContain('电脑画面暂时连不上');
    expect(html).toContain('Desktop Unavailable');
    expect(html).toContain('立即重试 / Retry');
    expect(html).not.toContain(secretToken);
    expect(html).not.toContain('ibp_secret_cookie_12345');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('vnc_upstream_unreachable'));

    // Verify injected embed bridge immediately emits phase='error' + errorCode to Web/Android/iOS
    const metaMatch = /<meta\s+name="rokbot-vnc-error"\s+content="([^"]+)"/i.exec(html);
    expect(metaMatch).toBeTruthy();
    const metaJson = metaMatch![1]!
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');

    const scriptMatch = /<script id="rokbot-vnc-embed-bridge">([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch).toBeTruthy();

    const postedParent: Array<Record<string, unknown>> = [];
    const androidStates: string[] = [];
    const iosMessages: Array<Record<string, unknown>> = [];
    let reloaded = false;

    const windowObj: Record<string, unknown> = {
      location: {
        origin: 'https://host.rokbot.example',
        search: '?autoconnect=true&resize=scale',
        reload: () => {
          reloaded = true;
        },
      },
      parent: {
        postMessage: (msg: Record<string, unknown>) => postedParent.push(msg),
      },
      RokBotVncBridge: {
        onState: (json: string) => androidStates.push(json),
      },
      webkit: {
        messageHandlers: {
          rokbotVnc: {
            postMessage: (msg: Record<string, unknown>) => iosMessages.push(msg),
          },
        },
      },
      addEventListener: () => {},
      dispatchEvent: () => true,
    };
    windowObj.window = windowObj;

    const sandbox = {
      window: windowObj,
      document: {
        readyState: 'complete',
        documentElement: {
          classList: { contains: () => false },
          setAttribute: () => {},
          getAttribute: () => null,
        },
        body: {},
        getElementById: () => null,
        querySelector: (sel: string) => {
          if (sel.includes('rokbot-vnc-error')) {
            return { getAttribute: () => metaJson };
          }
          return null;
        },
        addEventListener: () => {},
      },
      URLSearchParams,
      URL,
      MutationObserver: class {
        observe() {}
      },
      ResizeObserver: class {
        observe() {}
      },
      setTimeout,
      requestAnimationFrame: undefined,
    };

    vm.runInNewContext(scriptMatch![1]!, sandbox);

    expect(postedParent.some((m) => m.phase === 'error' && m.errorCode === 'vnc_upstream_unreachable')).toBe(true);
    expect(androidStates.some((raw) => JSON.parse(raw).errorCode === 'vnc_upstream_unreachable')).toBe(true);
    expect(iosMessages.some((m) => m.phase === 'error' && m.errorCode === 'vnc_upstream_unreachable')).toBe(true);

    const exec = windowObj.__rokbotVncExec as (cmd: Record<string, unknown>) => Record<string, unknown>;
    const reconnectRes = exec({ rokbotVncCmd: 'reconnect' });
    expect(reconnectRes.reloaded).toBe(true);
    expect(reloaded).toBe(true);
  });

  it('aborts hanging upstream VNC fetches on timeout and returns 504 vnc_upstream_timeout', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(sig.reason);
          return;
        }
        sig?.addEventListener('abort', () => {
          reject(sig.reason);
        });
      });

    const stubBoxManager = { getFetchImpl: () => hangingFetch };
    const mockRes = createMockRes();
    const started = Date.now();
    await proxyVncAsset(
      makeReq('text/html'),
      mockRes.res,
      new URL('https://host.rokbot.example/vnc/desktop/vnc.html?ticket=t1'),
      stubBoxManager,
      { slot: 'desktop', asset: 'vnc.html' },
      't1',
      { origin: 'http://127.0.0.1:6080/vnc/desktop', isHost: false, isDisabled: false, boxId: 'box-slow' },
      { timeoutMs: 40 },
    );
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1000);
    expect(mockRes.status()).toBe(504);
    expect(mockRes.header('x-rokbot-vnc-error')).toBe('vnc_upstream_timeout');
    expect(mockRes.body()).toContain('连接电脑桌面服务超时');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('vnc_upstream_timeout'));
  });

  it('turns upstream 502/404 HTML responses into user-friendly vnc_upstream_http_error fallback instead of raw upstream errors', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const badFetch: typeof fetch = async () =>
      new Response('<html><body>502 Bad Gateway nginx</body></html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      });

    const stubBoxManager = { getFetchImpl: () => badFetch };
    const mockRes = createMockRes();
    await proxyVncAsset(
      makeReq('text/html'),
      mockRes.res,
      new URL('https://host.rokbot.example/vnc/desktop/vnc.html?ticket=t1'),
      stubBoxManager,
      { slot: 'desktop', asset: 'vnc.html' },
      't1',
      { origin: 'http://127.0.0.1:6080/vnc/desktop', isHost: false, isDisabled: false, boxId: 'box-502' },
    );

    expect(mockRes.status()).toBe(502);
    expect(mockRes.header('x-rokbot-vnc-error')).toBe('vnc_upstream_http_error');
    const html = mockRes.body();
    expect(html).toContain('电脑桌面服务返回异常');
    expect(html).not.toContain('502 Bad Gateway nginx');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('vnc_upstream_http_error'));
  });
});
