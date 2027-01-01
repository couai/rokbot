import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  collectFrameOrigins,
  exportSharedBrowserState,
  hostMatchesAllowed,
  importSharedBrowserState,
  isPrivateOrLoopbackHost,
  validateSharedBrowserPayload,
} from '../box/docker/stealth/shared-browser-state.mjs';

function createMockCdpHarness({
  cookies = [],
  pages = [],
  failSetStorageKey = null,
} = {}) {
  const calls = [];
  const state = {
    cookies: cookies.map((c) => ({ ...c })),
    pages: pages.map((p) => ({
      id: p.id,
      type: 'page',
      url: p.url,
      webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/${p.id}`,
      frameTree: p.frameTree,
    })),
    storageByOrigin: new Map(),
    nextTargetSeq: 1,
    closedTargets: [],
  };

  for (const p of pages) {
    if (p.storage) {
      for (const [origin, map] of Object.entries(p.storage)) {
        state.storageByOrigin.set(origin, new Map(Object.entries(map)));
      }
    }
  }

  const makePageClient = (page) => ({
    close() {},
    async call(method, params = {}) {
      calls.push({ target: page.id, method, params });
      if (method === 'Page.enable' || method === 'DOMStorage.enable') {
        return {};
      }
      if (method === 'Page.getResourceTree') {
        return {
          frameTree: page.frameTree || {
            frame: { url: page.url, securityOrigin: new URL(page.url).origin },
            childFrames: [],
          },
        };
      }
      if (method === 'Page.navigate') {
        const u = new URL(params.url);
        page.url = params.url;
        page.frameTree = {
          frame: { url: params.url, securityOrigin: u.origin },
          childFrames: [],
        };
        return { frameId: 'f1' };
      }
      if (method === 'DOMStorage.getDOMStorageItems') {
        const origin = params.storageId?.securityOrigin;
        const map = state.storageByOrigin.get(origin) || new Map();
        return { entries: [...map.entries()] };
      }
      if (method === 'DOMStorage.setDOMStorageItem') {
        const origin = params.storageId?.securityOrigin;
        if (failSetStorageKey && params.key === failSetStorageKey) {
          throw new Error(`Injected DOMStorage failure for ${params.key}`);
        }
        if (!state.storageByOrigin.has(origin)) {
          state.storageByOrigin.set(origin, new Map());
        }
        state.storageByOrigin.get(origin).set(params.key, params.value);
        return {};
      }
      if (method === 'DOMStorage.removeDOMStorageItem') {
        const origin = params.storageId?.securityOrigin;
        state.storageByOrigin.get(origin)?.delete(params.key);
        return {};
      }
      throw new Error(`Unexpected page CDP method: ${method}`);
    },
  });

  const browserClient = {
    close() {},
    async call(method, params = {}) {
      calls.push({ target: 'browser', method, params });
      if (method === 'Storage.getCookies') {
        return { cookies: state.cookies.map((c) => ({ ...c })) };
      }
      if (method === 'Storage.setCookies') {
        for (const inc of params.cookies || []) {
          const idx = state.cookies.findIndex(
            (c) => c.name === inc.name && c.domain === inc.domain && c.path === inc.path,
          );
          if (idx >= 0) state.cookies[idx] = { ...inc };
          else state.cookies.push({ ...inc });
        }
        return {};
      }
      if (method === 'Network.deleteCookies') {
        for (const rem of params.cookies || []) {
          state.cookies = state.cookies.filter(
            (c) => !(c.name === rem.name && c.domain === rem.domain && c.path === rem.path),
          );
        }
        return {};
      }
      if (method === 'Target.createTarget') {
        const id = `temp-${state.nextTargetSeq++}`;
        const page = {
          id,
          type: 'page',
          url: params.url || 'about:blank',
          webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/${id}`,
          frameTree: { frame: { url: params.url || 'about:blank', securityOrigin: 'null' }, childFrames: [] },
        };
        state.pages.push(page);
        return { targetId: id };
      }
      if (method === 'Target.closeTarget') {
        state.closedTargets.push(params.targetId);
        state.pages = state.pages.filter((p) => p.id !== params.targetId);
        return { success: true };
      }
      throw new Error(`Unexpected browser CDP method: ${method}`);
    },
  };

  const httpJson = async (_port, reqPath) => {
    if (reqPath === '/json/version') {
      return { webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/mock' };
    }
    if (reqPath === '/json/list') {
      return state.pages.map((p) => ({
        id: p.id,
        type: p.type,
        url: p.url,
        webSocketDebuggerUrl: p.webSocketDebuggerUrl,
      }));
    }
    throw new Error(`Unexpected CDP HTTP path: ${reqPath}`);
  };

  const connectWs = async (wsUrl) => {
    if (wsUrl.includes('/devtools/browser/')) return browserClient;
    const id = wsUrl.split('/').pop();
    const page = state.pages.find((p) => p.id === id);
    if (!page) throw new Error(`Unknown page WS: ${wsUrl}`);
    return makePageClient(page);
  };

  return { state, calls, httpJson, connectWs };
}

test('collectFrameOrigins extracts allowed nested frame origins and filters disallowed ones', () => {
  const origins = collectFrameOrigins(
    {
      frame: { url: 'https://app.github.com/settings', securityOrigin: 'https://app.github.com' },
      childFrames: [
        { frame: { url: 'https://gist.github.com/embed', securityOrigin: 'https://gist.github.com' } },
        { frame: { url: 'https://tracker.evil.com/px', securityOrigin: 'https://tracker.evil.com' } },
        { frame: { url: 'http://127.0.0.1:8080/local', securityOrigin: 'http://127.0.0.1:8080' } },
        { frame: { url: 'about:blank', securityOrigin: 'null' } },
      ],
    },
    ['github.com'],
  );
  assert.deepEqual(origins, ['https://app.github.com', 'https://gist.github.com']);
});

test('exportSharedBrowserState reads real cookies and DOMStorage localStorage per allowed origin', async () => {
  const mock = createMockCdpHarness({
    cookies: [
      { name: 'sess', value: 's1', domain: '.github.com', path: '/', secure: true, httpOnly: true },
      { name: 'evil', value: 'e1', domain: '.evil.com', path: '/', secure: true, httpOnly: true },
    ],
    pages: [
      {
        id: 'p1',
        url: 'https://github.com/dashboard',
        frameTree: {
          frame: { url: 'https://github.com/dashboard', securityOrigin: 'https://github.com' },
          childFrames: [
            { frame: { url: 'https://gist.github.com/a', securityOrigin: 'https://gist.github.com' } },
            { frame: { url: 'https://ads.evil.com/', securityOrigin: 'https://ads.evil.com' } },
          ],
        },
        storage: {
          'https://github.com': { theme: 'dark', sidebar: 'collapsed' },
          'https://gist.github.com': {},
          'https://ads.evil.com': { track: 'yes' },
        },
      },
    ],
  });

  const exported = await exportSharedBrowserState({
    port: 9222,
    allowedHosts: ['github.com'],
    browserWs: 'ws://127.0.0.1:9222/devtools/browser/mock',
    httpJson: mock.httpJson,
    connectWs: mock.connectWs,
  });

  assert.equal(exported.ok, true);
  assert.deepEqual(exported.allowedHosts, ['github.com']);
  assert.equal(exported.cookies.length, 1);
  assert.equal(exported.cookies[0].name, 'sess');
  assert.deepEqual(exported.storage, [
    { origin: 'https://github.com', localStorage: { theme: 'dark', sidebar: 'collapsed' } },
  ]);
  assert.ok(mock.calls.some((c) => c.method === 'Page.getResourceTree'));
  assert.ok(mock.calls.some((c) => c.method === 'DOMStorage.getDOMStorageItems'));
});

test('importSharedBrowserState writes DOMStorage items to open and temp tabs and reports actual importedOrigins', async () => {
  const pauseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-sb-pause-'));
  try {
    const mock = createMockCdpHarness({
      pages: [
        {
          id: 'open-tab',
          url: 'https://github.com/',
          storage: { 'https://github.com': { existing: '1' } },
        },
      ],
    });

    const result = await importSharedBrowserState({
      port: 9222,
      pauseDir,
      browserWs: 'ws://127.0.0.1:9222/devtools/browser/mock',
      httpJson: mock.httpJson,
      connectWs: mock.connectWs,
      payload: {
        allowedHosts: ['github.com', 'example.org'],
        cookies: [{ name: 'sid', value: 'v2', domain: '.github.com', path: '/', secure: true, httpOnly: true }],
        storage: [
          { origin: 'https://github.com', localStorage: { theme: 'light' } },
          { origin: 'https://example.org', localStorage: { token: 'abc' } },
          { origin: 'https://empty.example.org', localStorage: {} },
        ],
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.importedCookies, 1);
    assert.equal(result.importedOrigins, 2);
    assert.equal(mock.state.storageByOrigin.get('https://github.com')?.get('theme'), 'light');
    assert.equal(mock.state.storageByOrigin.get('https://example.org')?.get('token'), 'abc');
    assert.deepEqual(mock.state.closedTargets, ['temp-1']);
    assert.equal(fs.readdirSync(pauseDir).length, 0);
  } finally {
    fs.rmSync(pauseDir, { recursive: true, force: true });
  }
});

test('importSharedBrowserState rolls back cookies and DOMStorage when DOMStorage.setDOMStorageItem fails', async () => {
  const pauseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-sb-rb-'));
  try {
    const mock = createMockCdpHarness({
      cookies: [{ name: 'sid', value: 'old-cookie', domain: '.github.com', path: '/', secure: true, httpOnly: true }],
      pages: [
        {
          id: 'open-tab',
          url: 'https://github.com/',
          storage: { 'https://github.com': { theme: 'old-theme' } },
        },
      ],
      failSetStorageKey: 'explode',
    });

    await assert.rejects(
      () =>
        importSharedBrowserState({
          port: 9222,
          pauseDir,
          browserWs: 'ws://127.0.0.1:9222/devtools/browser/mock',
          httpJson: mock.httpJson,
          connectWs: mock.connectWs,
          payload: {
            allowedHosts: ['github.com'],
            cookies: [
              { name: 'sid', value: 'new-cookie', domain: '.github.com', path: '/', secure: true, httpOnly: true },
              { name: 'added', value: 'extra', domain: '.github.com', path: '/', secure: true, httpOnly: true },
            ],
            storage: [
              {
                origin: 'https://github.com',
                localStorage: { theme: 'new-theme', freshKey: '123', explode: 'boom' },
              },
            ],
          },
        }),
      /Injected DOMStorage failure/,
    );

    // Cookies rolled back (old-cookie restored, newly added cookie removed).
    assert.deepEqual(mock.state.cookies, [
      { name: 'sid', value: 'old-cookie', domain: '.github.com', path: '/', secure: true, httpOnly: true },
    ]);
    // DOMStorage rolled back (old-theme restored, freshKey removed).
    assert.equal(mock.state.storageByOrigin.get('https://github.com')?.get('theme'), 'old-theme');
    assert.equal(mock.state.storageByOrigin.get('https://github.com')?.has('freshKey'), false);
    assert.equal(fs.readdirSync(pauseDir).length, 0);
  } finally {
    fs.rmSync(pauseDir, { recursive: true, force: true });
  }
});

test('isPrivateOrLoopbackHost blocks private/link-local/CGNAT/loopback IPv4, IPv6, obfuscations, and IPv4-mapped IPv6', () => {
  const blocked = [
    'localhost',
    'sub.localhost',
    '127.0.0.1',
    '127.0.0.2',
    '127.255.255.254',
    '0.0.0.0',
    '0.10.20.30',
    '169.254.169.254',
    '169.254.0.1',
    '100.64.0.1',
    '100.127.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    // Decimal / octal / hex / shorthand IPv4 obfuscations
    '2130706433',
    '0x7f000001',
    '0177.0.0.1',
    '0x7f.0.0.1',
    '127.1',
    '0',
    '2852039166', // 169.254.169.254 in decimal
    '0xa9fea9fe', // 169.254.169.254 in hex
    // IPv6 loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10)
    '::1',
    '[::1]',
    '::',
    '[::]',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    '[fe80::1%eth0]',
    'febf:ffff::1',
    // IPv4-mapped IPv6 (dotted and hex canonical forms)
    '::ffff:127.0.0.1',
    '[::ffff:127.0.0.1]',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '[::ffff:a9fe:a9fe]',
    '::ffff:10.0.0.1',
    '::ffff:100.64.0.1',
    '::ffff:0.0.0.0',
    '0:0:0:0:0:ffff:a9fe:a9fe',
  ];
  for (const host of blocked) {
    assert.equal(isPrivateOrLoopbackHost(host), true, `Expected blocked private/loopback host: ${host}`);
    assert.equal(hostMatchesAllowed(host, [host, 'github.com']), false, `Expected hostMatchesAllowed to reject: ${host}`);
  }

  const allowed = [
    'github.com',
    '8.8.8.8',
    '1.1.1.1',
    '100.63.255.255',
    '100.128.0.1',
    '169.253.255.255',
    '172.15.255.255',
    '172.32.0.1',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
    '[::ffff:0808:0808]',
    'fec0::1',
  ];
  for (const host of allowed) {
    assert.equal(isPrivateOrLoopbackHost(host), false, `Expected public host not to be blocked: ${host}`);
  }

  // Verify collectFrameOrigins and validateSharedBrowserPayload reject metadata/loopback IPv4-mapped IPv6 frames
  const frameOrigins = collectFrameOrigins(
    {
      frame: { url: 'https://github.com/', securityOrigin: 'https://github.com' },
      childFrames: [
        { frame: { url: 'http://169.254.169.254/latest/meta-data/' } },
        { frame: { url: 'http://[::ffff:169.254.169.254]/latest/meta-data/' } },
        { frame: { url: 'http://[fe80::1]/' } },
      ],
    },
    ['github.com', '169.254.169.254'],
  );
  assert.deepEqual(frameOrigins, ['https://github.com']);

  const badStorage = validateSharedBrowserPayload({
    allowedHosts: ['github.com'],
    cookies: [],
    storage: [{ origin: 'http://[::ffff:127.0.0.1]:8080', localStorage: { k: 'v' } }],
  });
  assert.equal(badStorage.ok, false);
});
