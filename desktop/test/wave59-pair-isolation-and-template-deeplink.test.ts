import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredentialStore } from '../src/main/credential-store.js';
import { parseDeepLink } from '../src/main/deep-link.js';
import { HostBridge } from '../src/main/host-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeStore(dir: string): Promise<CredentialStore> {
  return new CredentialStore({
    filePath: path.join(dir, 'credentials.json'),
    cipher: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8'),
    },
    allowUnencryptedFallback: true,
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Wave 59-DP P1: Cross-account isolation on pair() and VNC ticket cache', () => {
  it('clears vncTicketCache inside HostBridge.pair() and scopes cache keys by accountId', async () => {
    const dir = await makeTempDir('rokbot-w59-vnc-iso-');
    const store = await makeStore(dir);

    const accountA = await store.upsertAccount({
      gatewayUrl: 'https://shared.rokbot.test',
      deviceId: 'dev-a',
      clientDeviceId: 'cli-a',
      token: 'token-account-a',
      label: 'Alice',
      user: { id: 'u-a', username: 'alice', displayName: 'Alice', role: 'member' },
      makeActive: true,
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/connect/login')) {
        return new Response(
          JSON.stringify({
            deviceId: 'dev-b',
            token: 'token-account-b',
            user: { id: 'u-b', username: 'bob', displayName: 'Bob', role: 'member' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-main',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // Resolve and cache a VNC ticket for Account A on (shared origin, slot desktop)
    const resolvedA = await bridge.resolveVncUrl('/vnc/desktop/vnc.html?ticket=ticket-a');
    expect(new URL(resolvedA).searchParams.get('ticket')).toBe('ticket-a');
    expect(bridge.getVncRequestAuthHeaders('https://shared.rokbot.test/vnc/desktop/app.js')).toEqual({
      cookie: 'rokbot_vnc_desktop=ticket-a',
      hasTicket: true,
    });

    // Cache key must be scoped by accountA.id
    const cache = (bridge as unknown as { vncTicketCache: Map<string, string> }).vncTicketCache;
    expect(cache.has(`${accountA.id}|https://shared.rokbot.test|desktop`)).toBe(true);
    expect(cache.has('https://shared.rokbot.test|desktop')).toBe(false);

    // Pair Account B onto the SAME origin
    const accountB = await bridge.pair({
      gatewayUrl: 'https://shared.rokbot.test',
      username: 'bob',
      password: 'pw',
      keepPrevious: true,
    });
    expect(accountB.id).not.toBe(accountA.id);

    // pair() must have cleared vncTicketCache
    expect(cache.size).toBe(0);
    expect(bridge.getVncRequestAuthHeaders('https://shared.rokbot.test/vnc/desktop/app.js')).toEqual({
      authorization: 'Bearer token-account-b',
      hasTicket: false,
    });

    // Even if Account A and Account B both hold cached tickets for the same origin+slot,
    // switching accounts never leaks one account's VNC ticket to the other.
    await bridge.resolveVncUrl('/vnc/desktop/vnc.html?ticket=ticket-b');
    expect(bridge.getVncRequestAuthHeaders('https://shared.rokbot.test/vnc/desktop/app.js')).toEqual({
      cookie: 'rokbot_vnc_desktop=ticket-b',
      hasTicket: true,
    });

    await store.switchActive(accountA.id);
    expect(bridge.getVncRequestAuthHeaders('https://shared.rokbot.test/vnc/desktop/app.js')).toEqual({
      authorization: 'Bearer token-account-a',
      hasTicket: false,
    });

    await bridge.resolveVncUrl('/vnc/desktop/vnc.html?ticket=ticket-a-2');
    expect(bridge.getVncRequestAuthHeaders('https://shared.rokbot.test/vnc/desktop/app.js')).toEqual({
      cookie: 'rokbot_vnc_desktop=ticket-a-2',
      hasTicket: true,
    });

    await store.switchActive(accountB.id);
    expect(bridge.getVncRequestAuthHeaders('https://shared.rokbot.test/vnc/desktop/app.js')).toEqual({
      cookie: 'rokbot_vnc_desktop=ticket-b',
      hasTicket: true,
    });
  });

  it('wires shared resetCrossAccountSessionState helper across ACCOUNTS_PAIR, ACCOUNTS_SWITCH, and ACCOUNTS_REMOVE', async () => {
    const indexSrc = await fs.readFile(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');

    const helperIdx = indexSrc.indexOf('const resetCrossAccountSessionState = async () =>');
    const pairIdx = indexSrc.indexOf('IPC.ACCOUNTS_PAIR,');
    const switchIdx = indexSrc.indexOf('IPC.ACCOUNTS_SWITCH,');
    const removeIdx = indexSrc.indexOf('IPC.ACCOUNTS_REMOVE,');
    const hostReqIdx = indexSrc.indexOf('IPC.HOST_REQUEST,');

    expect(helperIdx).toBeGreaterThan(-1);
    expect(pairIdx).toBeGreaterThan(helperIdx);
    expect(switchIdx).toBeGreaterThan(pairIdx);
    expect(removeIdx).toBeGreaterThan(switchIdx);
    expect(hostReqIdx).toBeGreaterThan(removeIdx);

    const helperBlock = indexSrc.slice(helperIdx, pairIdx);
    expect(helperBlock).toContain('attachmentStaging.resetForAccountSwitch()');
    expect(helperBlock).toContain('hostBridge.clearVncTicketCache()');
    expect(helperBlock).toContain('await clearStableProxyCookies()');

    const pairBlock = indexSrc.slice(pairIdx, switchIdx);
    const switchBlock = indexSrc.slice(switchIdx, removeIdx);
    const removeBlock = indexSrc.slice(removeIdx, hostReqIdx);

    const pairCallIdx = pairBlock.indexOf('await resetCrossAccountSessionState()');
    const hostPairIdx = pairBlock.indexOf('await hostBridge.pair(req)');
    expect(hostPairIdx).toBeGreaterThan(-1);
    expect(pairCallIdx).toBeGreaterThan(hostPairIdx);
    expect(switchBlock).toContain('await resetCrossAccountSessionState()');
    expect(removeBlock).toContain('await resetCrossAccountSessionState()');
  });
});

describe('Wave 59-DP P2: rokbot://template/import?data= desktop deep link', () => {
  it('parses template/import with data payload and optional id/token/url', () => {
    const payload = JSON.stringify({ id: 'tpl-1', name: 'Coder Bot', systemPrompt: 'Write clean code.' });
    const uri = `rokbot://template/import?data=${encodeURIComponent(payload)}`;
    expect(parseDeepLink(uri)).toEqual({
      kind: 'template-import',
      data: payload,
    });

    expect(
      parseDeepLink(
        `rokbot-local://template/import?id=tpl_2&token=tok-1&url=${encodeURIComponent('https://rokbot.example/tpl.json')}&data=${encodeURIComponent('{"name":"A"}')}`,
      ),
    ).toEqual({
      kind: 'template-import',
      id: 'tpl_2',
      token: 'tok-1',
      url: 'https://rokbot.example/tpl.json',
      data: '{"name":"A"}',
    });

    expect(parseDeepLink('rokbot://template-import?data=%7B%22name%22%3A%22Alt%22%7D')).toEqual({
      kind: 'template-import',
      data: '{"name":"Alt"}',
    });
  });

  it('supports bounded template data payloads >2048 chars while preserving length caps elsewhere', () => {
    const largePayload = JSON.stringify({ name: 'Large', systemPrompt: 'x'.repeat(3500) });
    const largeUri = `rokbot://template/import?data=${encodeURIComponent(largePayload)}`;
    expect(largeUri.length).toBeGreaterThan(2048);
    expect(largeUri.length).toBeLessThanOrEqual(16_384);
    expect(parseDeepLink(largeUri)).toEqual({
      kind: 'template-import',
      data: largePayload,
    });

    // Reject data > 12288 chars or total URI > 16384 chars
    const tooLargeData = `rokbot://template/import?data=${'a'.repeat(12_289)}`;
    expect(parseDeepLink(tooLargeData)).toBeNull();
    const tooLargeUri = `rokbot://template/import?data=${'a'.repeat(16_385)}`;
    expect(parseDeepLink(tooLargeUri)).toBeNull();

    // Non-template-import routes and template/import without data still enforce 2048-char limit
    expect(parseDeepLink(`rokbot://search?q=${'a'.repeat(2049)}`)).toBeNull();
    expect(parseDeepLink(`rokbot://template/import?token=${'a'.repeat(2049)}`)).toBeNull();
  });

  it('rejects malformed, empty, traversal, control-char, and unsafe url template/import deep links', () => {
    expect(parseDeepLink('rokbot://template/import')).toBeNull();
    expect(parseDeepLink('rokbot://template/import?data=%20%20')).toBeNull();
    expect(parseDeepLink('rokbot://template/import?data=foo%00bar')).toBeNull();
    expect(parseDeepLink('rokbot://template/import?id=bad$id&data=%7B%7D')).toBeNull();
    expect(parseDeepLink('rokbot://template/import/..')).toBeNull();
    expect(parseDeepLink('rokbot://template/import?url=javascript:alert(1)&data=%7B%7D')).toBeNull();
  });
});
