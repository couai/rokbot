import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { injectVncEmbedBridge } from '../src/server/vnc.js';

function createBridgeVm(opts: {
  iframeOrigin?: string;
  referrer?: string;
  ancestorOrigins?: string[];
  parentSameOrigin?: boolean;
  initiallyConnected?: boolean;
  trustedOrigins?: string[];
}) {
  const html = injectVncEmbedBridge('<html><head></head><body><div id="noVNC_container"></div></body></html>');
  const scriptMatch = /<script id="rokbot-vnc-embed-bridge">([\s\S]*?)<\/script>/.exec(html);
  if (!scriptMatch) throw new Error('missing rokbot-vnc-embed-bridge script');

  const classSet = new Set<string>(opts.initiallyConnected ? ['noVNC_connected'] : []);
  const posted: Array<{ msg: Record<string, unknown>; targetOrigin: string }> = [];
  const msgListeners: Array<(e: Record<string, unknown>) => void> = [];
  const classObservers: Array<() => void> = [];

  const voEl = { id: 'noVNC_setting_view_only', checked: true, dispatchEvent: () => true };
  const canvasEl = { width: 1280, height: 800, style: {}, focus: () => {}, dispatchEvent: () => true };

  const iframeOrigin = opts.iframeOrigin ?? 'https://host.example.com';
  const parentObj: Record<string, unknown> = {
    postMessage: (msg: Record<string, unknown>, targetOrigin: string) => {
      posted.push({ msg, targetOrigin });
    },
  };
  if (opts.parentSameOrigin) {
    parentObj.location = { origin: iframeOrigin };
  } else {
    Object.defineProperty(parentObj, 'location', {
      get() {
        throw new Error('Blocked a frame with origin from accessing a cross-origin frame.');
      },
    });
  }

  const windowObj: Record<string, unknown> = {
    parent: parentObj,
    ...(opts.trustedOrigins ? { __rokbotVncTrustedOrigins: opts.trustedOrigins } : {}),
    location: {
      origin: iframeOrigin,
      search: '?resize=scale&autoconnect=true&view_only=true',
      ancestorOrigins: opts.ancestorOrigins ?? [],
    },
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
        classList: { contains: (c: string) => classSet.has(c) },
        setAttribute: () => {},
        getAttribute: () => null,
      },
      body: {},
      getElementById: (id: string) => (id === 'noVNC_setting_view_only' ? voEl : null),
      querySelector: (sel: string) => (sel.includes('canvas') ? canvasEl : null),
      addEventListener: () => {},
    },
    URL,
    URLSearchParams,
    Event: class MockEvent {
      constructor(public type: string) {}
    },
    MutationObserver: class MockMutationObserver {
      constructor(private readonly cb: () => void) {
        classObservers.push(cb);
      }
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
    setConnected: (val: boolean) => {
      if (val) classSet.add('noVNC_connected');
      else classSet.delete('noVNC_connected');
      for (const cb of classObservers) cb();
    },
    exec: windowObj.__rokbotVncExec as (cmd: Record<string, unknown>) => Record<string, unknown>,
  };
}

describe('VNC embed bridge parent-origin resolution & state sync', () => {
  it('marks bridge as parent-origin-aware and parses cleanly', () => {
    const vmEnv = createBridgeVm({ ancestorOrigins: ['rokbot-app://app'] });
    expect(vmEnv.windowObj.__rokbotVncBridgeParentOriginAware).toBe(true);
  });

  it('posts state to rokbot-app://app when ancestorOrigins is set and referrer is empty (Referrer-Policy: no-referrer)', () => {
    const vmEnv = createBridgeVm({
      iframeOrigin: 'https://host.example.com',
      referrer: '',
      ancestorOrigins: ['rokbot-app://app'],
      parentSameOrigin: false,
      initiallyConnected: false,
    });

    vmEnv.setConnected(true);
    expect(vmEnv.posted.length).toBeGreaterThan(0);
    const last = vmEnv.posted[vmEnv.posted.length - 1]!;
    expect(last.targetOrigin).toBe('rokbot-app://app');
    expect(last.msg.connected).toBe(true);
    expect(last.msg.phase).toBe('connected');
  });

  it('accepts parent commands from rokbot-app://app and rejects untrusted origins or non-parent sources', () => {
    const vmEnv = createBridgeVm({
      iframeOrigin: 'https://host.example.com',
      referrer: '',
      ancestorOrigins: ['rokbot-app://app'],
      parentSameOrigin: false,
      initiallyConnected: true,
    });

    // Reject wrong origin
    vmEnv.dispatchMessage({
      origin: 'https://evil.example.com',
      source: vmEnv.parentObj,
      data: { rokbotVncCmd: 'setViewOnly', value: false },
    });
    expect(vmEnv.voEl.checked).toBe(true);

    // Reject non-parent source even with matching origin
    vmEnv.dispatchMessage({
      origin: 'rokbot-app://app',
      source: {},
      data: { rokbotVncCmd: 'setViewOnly', value: false },
    });
    expect(vmEnv.voEl.checked).toBe(true);

    // Accept valid Electron parent command
    vmEnv.dispatchMessage({
      origin: 'rokbot-app://app',
      source: vmEnv.parentObj,
      data: { rokbotVncCmd: 'setViewOnly', value: false },
    });
    expect(vmEnv.voEl.checked).toBe(false);

    // getFullState triggers state emit back to rokbot-app://app
    const beforeCount = vmEnv.posted.length;
    vmEnv.dispatchMessage({
      origin: 'rokbot-app://app',
      source: vmEnv.parentObj,
      data: { rokbotVncCmd: 'getFullState' },
    });
    expect(vmEnv.posted.length).toBeGreaterThan(beforeCount);
    expect(vmEnv.posted[vmEnv.posted.length - 1]!.targetOrigin).toBe('rokbot-app://app');
  });

  it('learns configured trusted cross-origin parent origin when ancestorOrigins and referrer are empty while rejecting unconfigured sites', () => {
    const blockedVm = createBridgeVm({
      iframeOrigin: 'https://host.example.com',
      referrer: '',
      ancestorOrigins: [],
      parentSameOrigin: false,
      initiallyConnected: true,
    });
    const beforeBlocked = blockedVm.posted.length;
    blockedVm.dispatchMessage({
      origin: 'https://web.example.org',
      source: blockedVm.parentObj,
      data: { rokbotVncCmd: 'probeFirstPaint' },
    });
    expect(blockedVm.posted.length).toBe(beforeBlocked);

    const vmEnv = createBridgeVm({
      iframeOrigin: 'https://host.example.com',
      referrer: '',
      ancestorOrigins: [],
      parentSameOrigin: false,
      initiallyConnected: true,
      trustedOrigins: ['https://web.example.org'],
    });

    vmEnv.dispatchMessage({
      origin: 'https://web.example.org',
      source: vmEnv.parentObj,
      data: { rokbotVncCmd: 'probeFirstPaint' },
    });

    const last = vmEnv.posted[vmEnv.posted.length - 1]!;
    expect(last.targetOrigin).toBe('https://web.example.org');
    expect(last.msg.connected).toBe(true);
    expect(last.msg.phase).toBe('connected');
  });

  it('normalizes buildState() phase to connected when noVNC_connected class is already present', () => {
    const vmEnv = createBridgeVm({
      iframeOrigin: 'http://127.0.0.1:18080',
      ancestorOrigins: ['rokbot-app://app'],
      initiallyConnected: true,
    });
    const st = vmEnv.exec({ rokbotVncCmd: 'getState' });
    expect(st.connected).toBe(true);
    expect(st.phase).toBe('connected');
  });
});
