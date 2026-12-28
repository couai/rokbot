import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GOLDEN_TRANSCRIPT_ENTRIES } from '@rokbot/protocol/fixtures';
import {
  computeHostId,
  HostLocalCache,
  loadBrowserAccounts,
  saveBrowserAccounts,
  saveLastAccountId,
} from '@/storage/local-cache';
import {
  BrowserTransport,
  isPrivateOrLoopbackUrl,
  resolveCanonicalBrowserGatewayUrl,
} from '@/transport/browser-transport';
import { DESKTOP_BRIDGE_VERSION, type RokBotDesktopBridge } from '@/transport/desktop-bridge';
import { DesktopTransport } from '@/transport/desktop-transport';

describe('local-cache & transport', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('computes deterministic 16-char hostId and manages snapshot/drafts/sections', () => {
    const id1 = computeHostId('http://127.0.0.1:18081/', 'dev-1');
    const id2 = computeHostId('http://127.0.0.1:18081', 'dev-1');
    expect(id1).toHaveLength(16);
    expect(id1).toBe(id2);

    const cache = new HostLocalCache(id1);
    cache.writeHomeSnapshot({
      agents: [
        {
          id: 'bot-1',
          name: 'Helper',
          title: '',
          description: '',
          role: 'assistant',
          avatarDataUrl: 'data:image/png;base64,INLINE',
          createdAtMs: 1000,
          updatedAtMs: 1000,
          isActive: true,
          isRunning: false,
          isComposingMessage: false,
          lastEntry: null,
          lastMessageId: null,
          lastMessagePreview: null,
          lastMessagePreviewSource: null,
          lastMessageAuthorId: null,
          newestEntryId: null,
          hasUnread: false,
          unreadCount: 0,
          lastViewedAt: 0,
          lastActivityAt: 0,
          awaitingUserResponse: null,
          notificationsEnabled: false,
          notifyOnUpdatesEnabled: true,
          isHiddenFromSidebar: false,
          origin: 'user',
          isGroup: false,
          memberIds: [],
        },
        {
          id: 'bot-large-avatar',
          name: 'Bot Large',
          title: '',
          description: '',
          role: 'assistant',
          avatarDataUrl: `data:image/png;base64,${'A'.repeat(12_500)}`,
          createdAtMs: 1000,
          updatedAtMs: 1000,
          isActive: false,
          isRunning: false,
          isComposingMessage: false,
          lastEntry: null,
          lastMessageId: null,
          lastMessagePreview: null,
          lastMessagePreviewSource: null,
          lastMessageAuthorId: null,
          newestEntryId: null,
          hasUnread: false,
          unreadCount: 0,
          lastViewedAt: 0,
          lastActivityAt: 0,
          awaitingUserResponse: null,
          notificationsEnabled: false,
          notifyOnUpdatesEnabled: true,
          isHiddenFromSidebar: false,
          origin: 'user',
          isGroup: false,
          memberIds: [],
        },
      ],
      hostSettings: { pinnedAgentIds: ['bot-1'] },
    });

    const snap = cache.readHomeSnapshot();
    expect(snap).not.toBeNull();
    expect(snap!.isStale7d).toBe(false);
    // Small inline avatarDataUrl (< 12 KB) preserved for instant cold-start; oversized stripped
    expect(snap!.snapshot.agents[0]?.avatarDataUrl).toBe('data:image/png;base64,INLINE');
    expect(snap!.snapshot.agents[1]?.avatarDataUrl).toBeNull();

    // Draft & section persistence
    cache.writeDraft('bot-1', { text: 'hello draft', attachments: [], updatedAt: Date.now() });
    expect(cache.readDraft('bot-1')?.text).toBe('hello draft');
    expect(cache.listDraftPreviews()['bot-1']).toBe('hello draft');

    cache.writeSections({ pending: false, running: false, unread: true, read: true, custom: {} });
    expect(cache.readSections().unread).toBe(true);
    expect(cache.readSections().read).toBe(true);

    // LRU tail eviction (>30 chats)
    for (let i = 0; i < 32; i += 1) {
      cache.writeTranscriptTail(`agent-${i}`, [...GOLDEN_TRANSCRIPT_ENTRIES]);
    }
    expect(cache.readTranscriptTail('agent-0')).toBeNull();
    expect(cache.readTranscriptTail('agent-31')).not.toBeNull();
  });

  it('logs in with username/password and sends x-rokbot-web + credentials in BrowserTransport', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          deviceId: 'dev-123',
          token: 'A'.repeat(43),
          gatewayUrl: 'http://127.0.0.1:18081',
          notificationUrl: 'http://127.0.0.1:18081/notifications/events',
          user: { id: 'u1', username: 'alice', displayName: 'Alice', role: 'member' },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      ),
    );

    const transport = new BrowserTransport(fetchMock as unknown as typeof fetch);
    const account = await transport.pair({
      gatewayUrl: 'http://127.0.0.1:18081',
      username: 'alice',
      password: 'secret-password',
    });

    expect(account.deviceId).toBe('dev-123');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:18081/connect/login');
    expect((init as RequestInit).credentials).toBe('include');
    expect(((init as RequestInit).headers as Record<string, string>)['x-rokbot-web']).toBe('1');
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.username).toBe('alice');
    expect(body.password).toBe('secret-password');
    expect(body.platform).toBe('web');
  });

  it('proxies RPC and assetUrl through DesktopTransport when window.rokbot is present', async () => {
    const rpcMock = vi.fn().mockResolvedValue([{ id: 'bot-1' }]);
    const bridge: RokBotDesktopBridge = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      app: {
        info: vi.fn(),
        checkForUpdates: vi.fn(),
        openExternal: vi.fn(),
      },
      accounts: {
        list: vi.fn().mockResolvedValue([]),
        active: vi.fn().mockResolvedValue(null),
        pair: vi.fn(),
        switchTo: vi.fn(),
        remove: vi.fn(),
        onChanged: vi.fn(() => () => {}),
      },
      host: {
        request: vi.fn().mockResolvedValue({
          status: 200,
          headers: { 'x-rokbot-route': 'relay' },
          body: { ok: true },
          bodyEncoding: 'json',
        }),
        rpc: rpcMock,
        events: vi.fn(() => () => {}),
        onConnection: vi.fn(() => () => {}),
        assetUrl: (p) => `rokbot-host://acc1${p}`,
      },
      notify: { show: vi.fn(), playSound: vi.fn(), setBadge: vi.fn() },
      window: { minimize: vi.fn(), toggleMaximize: vi.fn(), close: vi.fn(), onFocus: vi.fn(() => () => {}) },
      navigation: { onDeepLink: vi.fn(() => () => {}), onMenuCommand: vi.fn(() => () => {}) },
      files: { save: vi.fn().mockResolvedValue('/tmp/out.zip') },
      exec: { run: vi.fn() },
      plugins: { list: vi.fn(), callTool: vi.fn(), runAction: vi.fn() },
      codex: { status: vi.fn() },
      canvas: { urlFor: (a, c) => `rokbot-canvas://${a}/${c}` },
    };

    const transport = new DesktopTransport(bridge);
    const list = await transport.rpc('listAgents', {});
    expect(list).toEqual([{ id: 'bot-1' }]);
    expect(rpcMock).toHaveBeenCalledWith('listAgents', {});
    expect(transport.assetUrl('/avatars/bot-1')).toBe('rokbot-host://acc1/avatars/bot-1');
    const res = await transport.request({ method: 'GET', path: '/health' });
    expect(res.data).toEqual({ ok: true });
    expect(transport.routeType).toBe('relay');
  });

  it('classifies loopback, RFC1918, CGNAT, link-local, IPv6 private/mapped, and single-label URLs', () => {
    expect(isPrivateOrLoopbackUrl('http://127.0.0.1:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://localhost:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://[::1]:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://192.168.1.50:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://10.0.0.5:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://172.16.0.1:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://172.31.255.254:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://100.64.0.1:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://169.254.1.1:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://[::ffff:192.168.1.50]:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://[fd12:3456::1]:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://[fe80::1]:18990')).toBe(true);
    expect(isPrivateOrLoopbackUrl('http://rokbot:18990')).toBe(true);

    expect(isPrivateOrLoopbackUrl('https://rokbot.example.com')).toBe(false);
    expect(isPrivateOrLoopbackUrl('http://203.0.113.10:28990')).toBe(false);
    expect(isPrivateOrLoopbackUrl('http://172.32.0.1:18990')).toBe(false);
    expect(isPrivateOrLoopbackUrl('not-a-url')).toBe(false);
  });

  it('preserves reachable gatewayUrl behind FRP, reverse proxies, and HTTPS termination', () => {
    expect(
      resolveCanonicalBrowserGatewayUrl(
        'https://rokbot.example.com/',
        'http://192.168.1.50:18990/',
        'https://rokbot.example.com',
      ),
    ).toBe('https://rokbot.example.com');

    expect(
      resolveCanonicalBrowserGatewayUrl(
        'http://192.168.1.10:8080',
        'http://172.17.0.2:18990',
        'http://192.168.1.10:8080',
      ),
    ).toBe('http://192.168.1.10:8080');

    expect(
      resolveCanonicalBrowserGatewayUrl(
        'http://203.0.113.10:28990',
        'http://192.168.1.50:18990',
        'https://panel.example.com',
      ),
    ).toBe('http://203.0.113.10:28990');

    expect(
      resolveCanonicalBrowserGatewayUrl(
        'https://rokbot.example.com',
        'http://rokbot.example.com:18990',
        'https://panel.example.com',
      ),
    ).toBe('https://rokbot.example.com');
  });

  it('keeps public FRP gatewayUrl after pair() so /events and /notifications/events never hit LAN IP', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('/connect/login')) {
        return new Response(
          JSON.stringify({
            deviceId: 'dev-frp',
            token: 'B'.repeat(43),
            gatewayUrl: 'http://192.168.1.50:18990',
            notificationUrl: 'http://192.168.1.50:18990/notifications/events',
            user: { id: 'u1', username: 'joe', displayName: 'Joe', role: 'admin' },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.close();
              } catch {
                // ignore already closed
              }
            });
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    });

    const transport = new BrowserTransport(fetchMock as unknown as typeof fetch, {
      getPageOrigin: () => 'https://rokbot.example.com',
    });
    const account = await transport.pair({
      gatewayUrl: 'https://rokbot.example.com',
      username: 'joe',
      password: 'secret-password',
    });
    expect(account.gatewayUrl).toBe('https://rokbot.example.com');

    const unsub = transport.subscribeEvents({ onEvent: () => {} });
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(requestedUrls.some((u) => u.startsWith('https://rokbot.example.com/events'))).toBe(true);
      expect(
        requestedUrls.some((u) => u.startsWith('https://rokbot.example.com/notifications/events')),
      ).toBe(true);
      expect(requestedUrls.some((u) => u.includes('192.168.1.50'))).toBe(false);
    } finally {
      unsub();
    }
  });

  it('self-heals a cached LAN-IP gatewayUrl in init() when current public origin authenticates the session', async () => {
    saveBrowserAccounts([
      {
        id: 'h-stale',
        gatewayUrl: 'http://192.168.1.50:18990',
        deviceId: 'dev-nas',
        token: 'T'.repeat(43),
        label: 'NAS',
        user: { id: 'u1', username: 'joe', displayName: 'Joe', role: 'admin' },
        pairedAt: Date.now(),
      },
    ]);
    saveLastAccountId('h-stale');

    const fetchOk = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'https://rokbot.example.com/web/api/session') {
        return new Response(
          JSON.stringify({
            authenticated: true,
            deviceId: 'dev-nas',
            user: { id: 'u1', username: 'joe', displayName: 'Joe', role: 'admin' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('unexpected', { status: 500 });
    });

    const transport = new BrowserTransport(fetchOk as unknown as typeof fetch, {
      getPageOrigin: () => 'https://rokbot.example.com',
    });
    const healed = await transport.init();
    expect(healed?.gatewayUrl).toBe('https://rokbot.example.com');
    expect(loadBrowserAccounts()[0]?.gatewayUrl).toBe('https://rokbot.example.com');
    expect(fetchOk.mock.calls.some(([u]) => String(u).includes('192.168.1.50'))).toBe(false);

    // If the public origin returns 404, leave the existing cached account untouched.
    saveBrowserAccounts([
      {
        id: 'h-stale-2',
        gatewayUrl: 'http://192.168.1.50:18990',
        deviceId: 'dev-nas-2',
        token: 'T'.repeat(43),
        label: 'NAS 2',
        user: { id: 'u2', username: 'bob', displayName: 'Bob', role: 'member' },
        pairedAt: Date.now(),
      },
    ]);
    saveLastAccountId('h-stale-2');

    const fetch404 = vi.fn(async () => new Response('not found', { status: 404 }));
    const transport2 = new BrowserTransport(fetch404 as unknown as typeof fetch, {
      getPageOrigin: () => 'https://rokbot.example.com',
    });
    const untouched = await transport2.init();
    expect(untouched?.gatewayUrl).toBe('http://192.168.1.50:18990');
    expect(loadBrowserAccounts()[0]?.gatewayUrl).toBe('http://192.168.1.50:18990');
  });
});
