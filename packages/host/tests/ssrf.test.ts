import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  assertSafeFetchUrl,
  createPinnedFetch,
  isPrivateOrBlockedIp,
  readBoundedResponseBuffer,
  readBoundedResponseText,
} from '../src/util/ssrf.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('SSRF private-network policy', () => {
  it('keeps private networks blocked by default and allows them only when explicitly enabled', () => {
    for (const ip of ['10.0.0.1', '172.16.0.1', '192.168.1.170', '100.64.0.1', 'fc00::1', 'fd12:3456::1', '::ffff:192.168.1.170']) {
      expect(isPrivateOrBlockedIp(ip, false)).toBe(true);
      expect(isPrivateOrBlockedIp(ip, false, true)).toBe(false);
    }
  });

  it('always blocks cloud metadata and link-local destinations (including IPv4-mapped IPv6 URLs)', () => {
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://169.254.10.20/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:a9fe:a9fe]/',
      'http://[0:0:0:0:0:ffff:169.254.169.254]/',
      'http://[fe80::1]/',
      'http://[fe81::1]/',
      'http://[febf::1]/',
      'http://metadata.google.internal/',
      'http://metadata.internal/',
    ]) {
      expect(() => assertSafeEndpointUrlSync(url, true, true)).toThrow(/SSRF blocked/);
    }
  });

  it('enforces private-network policy on URL-parsed IPv4-mapped IPv6 addresses', () => {
    for (const url of [
      'http://[::ffff:192.168.1.170]/',
      'http://[0:0:0:0:0:ffff:c0a8:1aa]/',
    ]) {
      expect(() => assertSafeEndpointUrlSync(url, false, false)).toThrow(/SSRF blocked/);
      expect(assertSafeEndpointUrlSync(url, false, true)).toBeInstanceOf(URL);
    }
  });

  it('keeps loopback addresses gated strictly by allowLocalhost even when allowPrivate is true', () => {
    for (const url of ['http://127.0.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/']) {
      expect(() => assertSafeEndpointUrlSync(url, false, true)).toThrow(/SSRF blocked/);
      expect(assertSafeEndpointUrlSync(url, true, false)).toBeInstanceOf(URL);
    }
  });

  it('checks every DNS result under the selected policy', async () => {
    const lookup = async () => [
      { address: '198.51.100.10' },
      { address: '192.168.1.170' },
    ];
    await expect(assertSafeFetchUrl('https://mcp.example.test/mcp', false, lookup)).rejects.toThrow(/192\.168\.1\.170/);
    await expect(assertSafeFetchUrl('https://mcp.example.test/mcp', false, lookup, true)).resolves.toBeInstanceOf(URL);
  });

  it('does not let private-network allowance accept invalid, wildcard, or multicast addresses', () => {
    for (const url of ['http://0.0.0.0/', 'http://224.0.0.1/', 'http://[::]/', 'http://[ff02::1]/']) {
      expect(() => assertSafeEndpointUrlSync(url, true, true)).toThrow(/SSRF blocked/);
    }
  });

  it('blocks IPv4-compatible, NAT64, 6to4, and Teredo IPv6 bypass ranges appropriately', () => {
    // IPv4-compatible (::/96)
    for (const ip of ['::169.254.169.254', '::0:169.254.169.254', '::a9fe:a9fe', '::127.0.0.1', '::7f00:1', '::0:10.0.0.1', '::10.0.0.1', '::192.168.1.1']) {
      expect(isPrivateOrBlockedIp(ip, false, false)).toBe(true);
    }
    expect(isPrivateOrBlockedIp('::0:169.254.169.254', true, true)).toBe(true);
    expect(isPrivateOrBlockedIp('::a9fe:a9fe', true, true)).toBe(true);
    expect(isPrivateOrBlockedIp('::7f00:1', true, false)).toBe(false);
    expect(isPrivateOrBlockedIp('::0:127.0.0.1', true, false)).toBe(false);
    expect(isPrivateOrBlockedIp('::0:10.0.0.1', false, true)).toBe(false);

    // NAT64 well-known 64:ff9b::/96 & local-use 64:ff9b:1::/48
    for (const url of [
      'http://[64:ff9b::169.254.169.254]/',
      'http://[64:ff9b::a9fe:a9fe]/',
    ]) {
      expect(() => assertSafeEndpointUrlSync(url, true, true)).toThrow(/SSRF blocked/);
    }
    for (const url of [
      'http://[64:ff9b::10.0.0.1]/',
      'http://[64:ff9b::192.168.1.1]/',
      'http://[64:ff9b:1::1]/',
    ]) {
      expect(() => assertSafeEndpointUrlSync(url, false, false)).toThrow(/SSRF blocked/);
      expect(assertSafeEndpointUrlSync(url, false, true)).toBeInstanceOf(URL);
    }
    expect(() => assertSafeEndpointUrlSync('http://[64:ff9b::127.0.0.1]/', false, true)).toThrow(/SSRF blocked/);
    expect(assertSafeEndpointUrlSync('http://[64:ff9b::127.0.0.1]/', true, false)).toBeInstanceOf(URL);

    // 6to4 (2002::/16)
    expect(() => assertSafeEndpointUrlSync('http://[2002:a9fe:a9fe::1]/', true, true)).toThrow(/SSRF blocked/);
    expect(() => assertSafeEndpointUrlSync('http://[2002:0a00:0001::1]/', false, false)).toThrow(/SSRF blocked/);
    expect(assertSafeEndpointUrlSync('http://[2002:0a00:0001::1]/', false, true)).toBeInstanceOf(URL);
    expect(() => assertSafeEndpointUrlSync('http://[2002:7f00:0001::1]/', false, true)).toThrow(/SSRF blocked/);
    expect(assertSafeEndpointUrlSync('http://[2002:7f00:0001::1]/', true, false)).toBeInstanceOf(URL);

    // Teredo (2001:0000::/32)
    expect(() => assertSafeEndpointUrlSync('http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/', false, false)).toThrow(
      /SSRF blocked/,
    );
    expect(assertSafeEndpointUrlSync('http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/', false, true)).toBeInstanceOf(
      URL,
    );
  });

  it('normalizes trailing dots on metadata, .internal, and localhost hostnames', () => {
    for (const url of [
      'http://metadata.google.internal./computeMetadata/v1/',
      'http://metadata.internal./',
      'http://metadata./',
      'http://service.internal../',
    ]) {
      expect(() => assertSafeEndpointUrlSync(url, true, true)).toThrow(/SSRF blocked/);
    }
    expect(() => assertSafeEndpointUrlSync('http://localhost./', false, true)).toThrow(/SSRF blocked/);
    expect(() => assertSafeEndpointUrlSync('http://sub.localhost./', false, true)).toThrow(/SSRF blocked/);
    expect(assertSafeEndpointUrlSync('http://localhost./', true, false)).toBeInstanceOf(URL);
  });

  it('assertSafeFetchAddresses returns pinned LookupAddress entries and rejects empty or unsafe DNS answers', async () => {
    const okRes = await assertSafeFetchAddresses('https://api.example.test/v1', false, async () => [
      { address: '93.184.216.34' },
      { address: '2606:2800:220:1:248:1893:25c8:1946' },
    ]);
    expect(okRes.url.hostname).toBe('api.example.test');
    expect(okRes.addresses).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);

    const localRes = await assertSafeFetchAddresses('http://localhost.:11434/v1', true);
    expect(localRes.addresses).toEqual([]);

    await expect(assertSafeFetchAddresses('https://empty.example.test/', false, async () => [])).rejects.toThrow(
      /Unable to resolve host/,
    );
    await expect(
      assertSafeFetchAddresses('https://nat64.example.test/', false, async () => [{ address: '64:ff9b::169.254.169.254' }]),
    ).rejects.toThrow(/SSRF blocked/);

    // TUN Fake-IP (198.18.0.0/15): allowed & pinned only when all DNS answers for a domain are Fake-IPs
    const fakeIpRes = await assertSafeFetchAddresses('https://api.fish.audio/v1/tts', false, async () => [
      { address: '198.18.0.105', family: 4 },
    ]);
    expect(fakeIpRes.addresses).toEqual([{ address: '198.18.0.105', family: 4 }]);
    await expect(
      assertSafeFetchAddresses('https://198.18.0.105/v1/tts', false),
    ).rejects.toThrow(/SSRF blocked/);
    await expect(
      assertSafeFetchAddresses('https://mixed.example.test/', false, async () => [
        { address: '198.18.0.105', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    ).rejects.toThrow(/SSRF blocked/);
  });

  it('createPinnedFetch pins resolved IP, forwards method/headers/body, and rejects 3xx redirects', async () => {
    const seen: Array<{ url: string; method?: string; host?: string; body: string }> = [];
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const reqUrl = req.url ?? '/';
      if (reqUrl === '/redir') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest' });
        res.end();
        return;
      }
      seen.push({
        url: reqUrl,
        method: req.method,
        host: req.headers.host,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));

    const pinnedFetch = createPinnedFetch([{ address: '127.0.0.1', family: 4 }], { defaultMethod: 'POST' });
    const resp = await pinnedFetch(`http://pinned.example.test:${port}/hook`, {
      headers: { 'Content-Type': 'application/json' },
      body: '{"hello":"world"}',
    });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true });
    expect(seen).toEqual([
      {
        url: '/hook',
        method: 'POST',
        host: `pinned.example.test:${port}`,
        body: '{"hello":"world"}',
      },
    ]);

    await expect(pinnedFetch(`http://pinned.example.test:${port}/redir`, { method: 'GET' })).rejects.toThrow(
      /unexpected redirect/,
    );
  });

  it('readBoundedResponseBuffer and readBoundedResponseText enforce maxBytes with truncate and throw modes', async () => {
    const mkStreamResp = (chunks: string[]) =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const ch of chunks) controller.enqueue(new TextEncoder().encode(ch));
            controller.close();
          },
        }),
        { status: 200 },
      );

    const under = await readBoundedResponseText(mkStreamResp(['hello ', 'world']), 32, { throwOnExceed: true });
    expect(under).toEqual({ text: 'hello world', truncated: false });

    const trunc = await readBoundedResponseBuffer(mkStreamResp(['abcdef', 'ghijkl']), 8, { throwOnExceed: false });
    expect(trunc.truncated).toBe(true);
    expect(trunc.buffer.toString('utf8')).toBe('abcdefgh');

    await expect(
      readBoundedResponseText(mkStreamResp(['12345', '67890']), 8, { throwOnExceed: true, label: 'Payload' }),
    ).rejects.toThrow(/Payload exceeds maximum size \(8 bytes\)/);
  });
});
