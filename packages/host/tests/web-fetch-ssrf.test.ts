import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWebFetch } from '../src/server/external-services.js';

const url = 'https://github.com/rokbot';
const resolver: { lookup(host: string, opts: dns.LookupAllOptions): Promise<dns.LookupAddress[]> } = dns.promises;

function mockGet(location?: string) {
  return vi.spyOn(https, 'get').mockImplementation((_url, _opts, receive) => {
    const res = Object.assign(Readable.from([gzipSync('<head><title>Test</title></head><p>Hello</p>')]), {
      statusCode: location ? 302 : 200,
      headers: { location, 'content-type': 'text/html', 'content-encoding': 'gzip' },
    });
    receive!(res as http.IncomingMessage);
    return new EventEmitter() as http.ClientRequest;
  });
}

describe('WebFetch DNS and redirects', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected unpinned fetch'));
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(['198.18.0.42', '198.19.255.254'])('pins %s only for hostname DNS answers', async (address) => {
    const answer = { address, family: 4 };
    const lookup = vi.spyOn(resolver, 'lookup').mockResolvedValue([answer]);
    const get = mockGet();
    expect(await runWebFetch('.', url)).toMatchObject({ ok: true, content: 'Hello', title: 'Test' });
    const [target, options] = get.mock.calls[0]!;
    expect(target).toBe(url);
    const callback = vi.fn();
    options.lookup!('github.com', { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(null, [answer]);
    options.lookup!('github.com', {}, callback);
    expect(callback).toHaveBeenCalledWith(null, address, 4);
    expect(await runWebFetch('.', `https://${address}/`)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Blocked/),
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith('github.com', { all: true });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each(['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fe80::1'])(
    'rejects a mixed Fake-IP and private DNS answer containing %s',
    async (address) => {
      vi.spyOn(resolver, 'lookup').mockResolvedValue([
        { address: '198.18.0.42', family: 4 },
        { address, family: address.includes(':') ? 6 : 4 },
      ]);
      const get = mockGet();
      expect(await runWebFetch('.', url)).toMatchObject({ ok: false, error: expect.stringMatching(/Blocked resolved/) });
      expect(get).not.toHaveBeenCalled();
    },
  );

  it.each(['/redirect', 'https://198.18.1.1/', 'https://metadata.google.internal./', 'https://x.localhost./'])(
    'revalidates each redirect, including same-host DNS rebinding to a private address (%s)',
    async (location) => {
      const lookup = vi.spyOn(resolver, 'lookup')
        .mockResolvedValueOnce([{ address: '198.18.0.42', family: 4 }])
        .mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
      const get = mockGet(location);
      expect(await runWebFetch('.', url)).toMatchObject({ ok: false, error: expect.stringMatching(/Blocked/) });
      expect(lookup).toHaveBeenCalledTimes(location === '/redirect' ? 2 : 1);
      expect(get).toHaveBeenCalledTimes(1);
    },
  );
});
