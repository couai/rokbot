import { describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => {
  const ipcHandlers = new Map<string, (...args: unknown[]) => void>();
  const events: string[] = [];
  let createdWin: {
    webContents: { send: ReturnType<typeof vi.fn>; executeJavaScript: ReturnType<typeof vi.fn> };
    isDestroyed: () => boolean;
    isVisible: () => boolean;
    showInactive: ReturnType<typeof vi.fn>;
    hide: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    setBounds: ReturnType<typeof vi.fn>;
    setResizable: ReturnType<typeof vi.fn>;
    setAlwaysOnTop: ReturnType<typeof vi.fn>;
    setVisibleOnAllWorkspaces: ReturnType<typeof vi.fn>;
    loadFile: ReturnType<typeof vi.fn>;
    loadURL: ReturnType<typeof vi.fn>;
    getBounds: ReturnType<typeof vi.fn>;
    visible: boolean;
  } | null = null;
  let lastOpts: Electron.BrowserWindowConstructorOptions | null = null;
  return {
    ipcHandlers,
    events,
    getCreatedWin: () => createdWin,
    setCreatedWin: (w: typeof createdWin) => {
      createdWin = w;
    },
    getLastOpts: () => lastOpts,
    setLastOpts: (o: Electron.BrowserWindowConstructorOptions) => {
      lastOpts = o;
    },
  };
});

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class MockBrowserWindow extends EventEmitter {
    webContents: InstanceType<typeof EventEmitter> & {
      send: ReturnType<typeof vi.fn>;
      executeJavaScript: ReturnType<typeof vi.fn>;
    };
    visible = false;
    destroyed = false;
    showInactive = vi.fn(() => {
      this.visible = true;
      mockState.events.push('toast:showInactive');
    });
    hide = vi.fn(() => {
      this.visible = false;
      mockState.events.push('toast:hide');
    });
    destroy = vi.fn(() => {
      this.destroyed = true;
    });
    setBounds = vi.fn();
    setResizable = vi.fn();
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    loadFile = vi.fn(async () => undefined);
    loadURL = vi.fn(async () => undefined);
    getBounds = vi.fn(() => ({ x: 1000, y: 600, width: 368, height: 140 }));

    constructor(opts: Electron.BrowserWindowConstructorOptions) {
      super();
      mockState.setLastOpts(opts);
      const wc = new EventEmitter() as InstanceType<typeof EventEmitter> & {
        send: ReturnType<typeof vi.fn>;
        executeJavaScript: ReturnType<typeof vi.fn>;
      };
      wc.send = vi.fn();
      wc.executeJavaScript = vi.fn(async () => undefined);
      this.webContents = wc;
      mockState.setCreatedWin(this as unknown as ReturnType<typeof mockState.getCreatedWin>);
    }

    isDestroyed() {
      return this.destroyed;
    }

    isVisible() {
      return this.visible;
    }
  }

  return {
    app: {
      getPath: () => '',
    },
    BrowserWindow: MockBrowserWindow,
    ipcMain: {
      on: (channel: string, listener: (...args: unknown[]) => void) => {
        mockState.ipcHandlers.set(channel, listener);
      },
      removeListener: (channel: string) => {
        mockState.ipcHandlers.delete(channel);
      },
    },
    nativeTheme: {
      shouldUseDarkColors: false,
    },
    screen: {
      getPrimaryDisplay: () => ({
        workArea: { x: 0, y: 0, width: 1440, height: 900 },
      }),
      getCursorScreenPoint: () => ({ x: 1100, y: 650 }),
    },
  };
});

import { parseDeepLink } from '../src/main/deep-link.js';
import {
  extractAgentIdFromNotificationPayload,
  extractDeepLinkFromNotificationPayload,
  NotificationDecider,
} from '../src/main/notifications.js';
import {
  buildToastBrowserWindowOptions,
  pickToastIdFromScreenPoint,
  ToastWindowManager,
} from '../src/main/toast-window.js';

describe('R60 desktop toast click-to-navigate', () => {
  it('builds focusable transparent toast options with acceptFirstMouse enabled', () => {
    const opts = buildToastBrowserWindowOptions({
      preloadPath: '/tmp/toast-preload.cjs',
      platform: 'win32',
    });
    expect(opts.focusable).toBe(true);
    expect(opts.skipTaskbar).toBe(true);
    expect(opts.transparent).toBe(true);
    expect(opts.frame).toBe(false);
    expect(opts.show).toBe(false);
    expect(opts.acceptFirstMouse).toBe(true);
    expect(opts.webPreferences?.sandbox).toBe(true);
    expect(opts.webPreferences?.contextIsolation).toBe(true);
    expect(opts.webPreferences?.nodeIntegration).toBe(false);
    expect(opts.webPreferences?.preload).toBe('/tmp/toast-preload.cjs');
  });

  it('maps screen cursor points to stacked toast IDs and excludes gaps and close buttons', () => {
    const bounds = { x: 1000, y: 600, width: 368, height: 260 };
    const one = [{ id: 'a' }];
    // Inside card body
    expect(pickToastIdFromScreenPoint(one, bounds, { x: 1100, y: 700 })).toBe('a');
    // Outside window bounds
    expect(pickToastIdFromScreenPoint(one, bounds, { x: 900, y: 700 })).toBeNull();
    // Top-right close button zone (innerRight = 368 - 12 = 356, close width = 34 -> relX >= 322, localY <= 34)
    expect(pickToastIdFromScreenPoint(one, bounds, { x: 1340, y: 625 })).toBeNull();

    const two = [{ id: 'top' }, { id: 'bottom' }];
    // usableH = 260 - 12 - 6 = 242; gap = 10 -> cardH = 116; top: y=[12..128], gap=(128..138), bottom: y=[138..254]
    expect(pickToastIdFromScreenPoint(two, bounds, { x: 1100, y: 650 })).toBe('top');
    expect(pickToastIdFromScreenPoint(two, bounds, { x: 1100, y: 733 })).toBeNull();
    expect(pickToastIdFromScreenPoint(two, bounds, { x: 1100, y: 780 })).toBe('bottom');
    // Close button on bottom card
    expect(pickToastIdFromScreenPoint(two, bounds, { x: 1345, y: 750 })).toBeNull();

    const three = [{ id: 't1' }, { id: 't2' }, { id: 't3' }];
    // usableH = 242; gaps = 20 -> cardH = 74; t1=[12..86], t2=[96..170], t3=[180..254]
    expect(pickToastIdFromScreenPoint(three, bounds, { x: 1100, y: 640 })).toBe('t1');
    expect(pickToastIdFromScreenPoint(three, bounds, { x: 1100, y: 730 })).toBe('t2');
    expect(pickToastIdFromScreenPoint(three, bounds, { x: 1100, y: 810 })).toBe('t3');
  });

  it('invokes toast onClick STRICTLY before hiding the toast window', () => {
    mockState.events.length = 0;
    const manager = new ToastWindowManager({ appIconPath: '' });
    try {
      const id = manager.show({
        id: 'toast-order-1',
        title: '通用 bot',
        body: '新消息',
        agentId: 'bot-gen',
        onClick: () => {
          mockState.events.push('onClick:focusMain');
        },
      });
      const win = mockState.getCreatedWin();
      expect(win).not.toBeNull();
      const handler = mockState.ipcHandlers.get('rokbot:toast-action');
      expect(handler).toBeDefined();
      mockState.events.length = 0;

      handler!(
        { sender: win!.webContents },
        { type: 'click', id },
      );

      expect(mockState.events).toEqual(['onClick:focusMain', 'toast:hide']);
    } finally {
      manager.destroy();
    }
  });

  it('matches suffixed bot names, ignores system agentId, and preserves deepLink', () => {
    expect(extractAgentIdFromNotificationPayload({ agentId: 'system' })).toBeUndefined();
    expect(extractAgentIdFromNotificationPayload({ deepLink: 'rokbot-local://agent/system' })).toBeUndefined();
    expect(extractDeepLinkFromNotificationPayload({ notification: { deep_link: 'rokbot://plugins/agy-remote' } })).toBe(
      'rokbot://plugins/agy-remote',
    );

    const decider = new NotificationDecider({ prefs: { enabled: true, playSound: false } });
    decider.setWindowFocused(false);
    decider.registerAgentNames([
      { id: 'bot-gen', name: '通用 bot' },
      { id: 'bot-short', name: '通用' },
    ]);

    expect(decider.resolveAgentIdByName('通用 bot · 需要处理')).toBe('bot-gen');
    expect(decider.resolveAgentIdByName('通用 bot needs your input')).toBe('bot-gen');
    expect(decider.resolveAgentIdByName('通用 bot：任务完成')).toBe('bot-gen');

    const updateDecision = decider.evaluateHostEvent('notifications', {
      event: 'notification',
      payload: {
        id: 'upd-1',
        agentId: 'system',
        title: '有新版本可用',
        body: 'v0.1.10',
        deepLink: 'rokbot-local://updates/android',
      },
    });
    expect(updateDecision).toHaveLength(1);
    expect(updateDecision[0]?.agentId).toBeUndefined();
    expect(updateDecision[0]?.deepLink).toBe('rokbot-local://updates/android');

    const pluginDecision = decider.evaluateHostEvent('notifications', {
      event: 'notification',
      payload: {
        id: 'plg-1',
        agentId: 'system',
        title: 'AGY Remote',
        body: 'Ready',
        deepLink: 'rokbot://plugins/agy-remote',
      },
    });
    expect(pluginDecision).toHaveLength(1);
    expect(pluginDecision[0]?.agentId).toBeUndefined();
    expect(pluginDecision[0]?.deepLink).toBe('rokbot://plugins/agy-remote');
  });

  it('parses updates and plugins deep links into settings anchors', () => {
    expect(parseDeepLink('rokbot-local://updates/android')).toEqual({
      kind: 'settings',
      anchor: 'updates',
      query: {},
    });
    expect(parseDeepLink('rokbot://plugins/agy-remote?tab=config')).toEqual({
      kind: 'plugin',
      pluginId: 'agy-remote',
      tabId: 'config',
      query: { tab: 'config' },
    });
  });
});
