import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * Shared SSRF guard for outbound HTTP/MCP/OAuth/Webhook/Push/Browser requests.
 */
export function isPrivateOrBlockedIpv4(ip: string, allowLocalhost: boolean): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 169 && b === 254) return true; // link-local & cloud metadata (always blocked)
  if (a === 127) return !allowLocalhost; // loopback
  if (a === 0) return true; // "this" network
  if (a === 10) return true; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function isPrivateOrBlockedIp(ip: string, allowLocalhost: boolean): boolean {
  const cleaned = ip.trim().toLowerCase();
  if (net.isIPv4(cleaned)) {
    return isPrivateOrBlockedIpv4(cleaned, allowLocalhost);
  }
  if (net.isIPv6(cleaned)) {
    if (cleaned.startsWith('::ffff:')) {
      const v4 = cleaned.slice('::ffff:'.length);
      if (net.isIPv4(v4)) return isPrivateOrBlockedIpv4(v4, allowLocalhost);
    }
    if (cleaned === '::1' || cleaned === '0:0:0:0:0:0:0:1') {
      return !allowLocalhost;
    }
    if (
      cleaned === '::' ||
      cleaned.startsWith('fe80:') ||
      cleaned.startsWith('fe9') ||
      cleaned.startsWith('fea') ||
      cleaned.startsWith('feb') ||
      cleaned.startsWith('fc') ||
      cleaned.startsWith('fd')
    ) {
      return true;
    }
    return false;
  }
  return true;
}

/**
 * Synchronous URL safety check (protocol + literal IP + special hostnames).
 */
export function assertSafeEndpointUrlSync(rawUrl: string, allowLocalhost = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol} (http/https required)`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) throw new Error('Missing URL hostname');

  if (
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata' ||
    hostname.endsWith('.internal')
  ) {
    throw new Error(`SSRF blocked host: ${hostname}`);
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    if (!allowLocalhost) throw new Error(`SSRF blocked localhost: ${hostname}`);
    return parsed;
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrBlockedIp(hostname, allowLocalhost)) {
      throw new Error(`SSRF blocked IP address: ${hostname}`);
    }
    return parsed;
  }

  return parsed;
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

/**
 * Full async SSRF check including DNS resolution of all A/AAAA records.
 */
export async function assertSafeFetchUrl(
  rawUrl: string,
  allowLocalhost = false,
  lookupFn?: DnsLookupFn,
): Promise<URL> {
  const parsed = assertSafeEndpointUrlSync(rawUrl, allowLocalhost);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();

  if (hostname === 'localhost' || hostname.endsWith('.localhost') || net.isIP(hostname)) {
    return parsed;
  }

  const resolved = lookupFn ? await lookupFn(hostname) : await dns.lookup(hostname, { all: true });
  if (resolved.length === 0) {
    throw new Error(`Unable to resolve host: ${hostname}`);
  }
  for (const entry of resolved) {
    if (isPrivateOrBlockedIp(entry.address, allowLocalhost)) {
      throw new Error(`SSRF blocked resolved IP ${entry.address} for host ${hostname}`);
    }
  }
  return parsed;
}
