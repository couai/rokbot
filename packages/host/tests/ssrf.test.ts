import { describe, expect, it } from 'vitest';
import { assertSafeEndpointUrlSync, assertSafeFetchUrl, isPrivateOrBlockedIp } from '../src/util/ssrf.js';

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
});
