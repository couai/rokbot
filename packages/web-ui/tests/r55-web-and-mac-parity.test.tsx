import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserTransport } from '@/transport/browser-transport';
import { parseTolerantNotificationItem } from '@/transport/tolerant-notification';
import { isAgentActivelyViewed, useRosterStore } from '@/stores/roster-store';

describe('r55 web and macOS parity fixes', () => {
  beforeEach(() => {
    localStorage.clear();
    useRosterStore.setState({ selectedAgentId: 'a1', manualUnreadAgentIds: {} });
  });

  it('isAgentActivelyViewed returns false when window is unfocused', () => {
    const spy = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    expect(isAgentActivelyViewed('a1')).toBe(false);
    spy.mockReturnValue(true);
    expect(isAgentActivelyViewed('a1')).toBe(true);
    spy.mockRestore();
  });

  it('parseTolerantNotificationItem accepts legacy null fields and numeric timestamps', () => {
    const parsed = parseTolerantNotificationItem(
      {
        id: 'n1',
        title: 'ikun',
        message: 'hi there',
        agentId: null,
        deepLink: null,
        createdAtMs: 1_700_000_000,
      },
      'notification',
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe('notification');
    expect(parsed?.body).toBe('hi there');
    expect(parsed?.agentId).toBeUndefined();
    expect(parsed?.deepLink).toBeUndefined();
    expect(parsed?.createdAt).toContain('2023-11-14');
  });

  it('BrowserTransport.request strips x-rokbot-body-encoding, decodes base64 body, and preserves content-type', async () => {
    let seenHeaders: Record<string, string> | undefined;
    let seenBody: BodyInit | undefined;
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenHeaders = init?.headers as Record<string, string>;
      seenBody = init?.body ?? undefined;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const bt = new BrowserTransport(mockFetch as unknown as typeof fetch);
    await bt.request({
      method: 'POST',
      path: '/local/migrate/import',
      headers: {
        'content-type': 'application/zip',
        'x-rokbot-body-encoding': 'base64',
      },
      body: btoa('PK\x03\x04'),
    });

    expect(Object.keys(seenHeaders ?? {}).some((k) => k.toLowerCase() === 'x-rokbot-body-encoding')).toBe(false);
    expect(seenHeaders?.['content-type']).toBe('application/zip');
    expect(seenHeaders?.['Content-Type']).toBeUndefined();
    expect(seenBody).toBeInstanceOf(Uint8Array);
  });

  it('BrowserTransport.resolveVncUrl rebases legacy absolute /vnc/ URLs onto active gateway', async () => {
    const bt = new BrowserTransport(vi.fn() as unknown as typeof fetch);
    (bt as unknown as { activeAccount: { gatewayUrl: string } }).activeAccount = {
      gatewayUrl: 'https://rok.example.com',
    };
    const resolved = await bt.resolveVncUrl('http://127.0.0.1:18990/vnc/box1/vnc.html?foo=1');
    expect(resolved).toBe('https://rok.example.com/vnc/box1/vnc.html?foo=1');
  });
});
