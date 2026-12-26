import dns from 'node:dns/promises';
import net from 'node:net';

function parseIpv6Groups(ip: string): number[] | null {
  let addr = ip.trim().toLowerCase();
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);
  if (!addr) return null;

  let ipv4Tail: [number, number] | null = null;
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4Part = addr.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split('.').map(Number);
    ipv4Tail = [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!];
    addr = addr.slice(0, lastColon);
    if (addr.endsWith(':')) addr += '0';
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  const left = parsePart(halves[0]!);
  if (!left) return null;
  const right = halves.length === 2 ? parsePart(halves[1]!) : [];
  if (!right) return null;

  const targetLen = ipv4Tail ? 6 : 8;
  let groups: number[];
  if (halves.length === 2) {
    const missing = targetLen - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== targetLen) return null;
    groups = left;
  }

  return ipv4Tail ? [...groups, ipv4Tail[0], ipv4Tail[1]] : groups;
}

/**
 * Shared SSRF guard for outbound HTTP/MCP/OAuth/Webhook/Push/Browser requests.
 */
export function isPrivateOrBlockedIpv4(ip: string, allowLocalhost: boolean, allowPrivate = false): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 169 && b === 254) return true; // link-local & cloud metadata (always blocked)
  if (a === 127) return !allowLocalhost; // loopback strictly gated by allowLocalhost
  if (a === 0) return true; // "this" network
  if (a === 10) return !allowPrivate; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return !allowPrivate; // RFC1918
  if (a === 192 && b === 168) return !allowPrivate; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return !allowPrivate; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function isPrivateOrBlockedIp(ip: string, allowLocalhost: boolean, allowPrivate = false): boolean {
  const cleaned = ip.trim().toLowerCase();
  if (net.isIPv4(cleaned)) {
    return isPrivateOrBlockedIpv4(cleaned, allowLocalhost, allowPrivate);
  }
  if (net.isIPv6(cleaned)) {
    const groups = parseIpv6Groups(cleaned);
    if (!groups || groups.length !== 8) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    // IPv4-mapped IPv6 (::ffff:0:0/96), including WHATWG URL hex form (::ffff:a9fe:a9fe)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      const dotted = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
      return isPrivateOrBlockedIpv4(dotted, allowLocalhost, allowPrivate);
    }
    // Unspecified ::
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) {
      return true;
    }
    // Loopback ::1 (strictly gated by allowLocalhost)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
      return !allowLocalhost;
    }
    // Multicast ff00::/8
    if ((g0 & 0xff00) === 0xff00) return true;
    // Link-local fe80::/10 (fe80: through febf:)
    if ((g0 & 0xffc0) === 0xfe80) return true;
    // Unique local fc00::/7 (fc00:: - fdff::)
    if ((g0 & 0xfe00) === 0xfc00) return !allowPrivate;
    return false;
  }
  return true;
}

/**
 * Synchronous URL safety check (protocol + literal IP + special hostnames).
 */
export function assertSafeEndpointUrlSync(rawUrl: string, allowLocalhost = false, allowPrivate = false): URL {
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
    if (isPrivateOrBlockedIp(hostname, allowLocalhost, allowPrivate)) {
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
  // Reserved for trusted admin-global MCP endpoints; all other callers stay strict.
  allowPrivateNetworks = false,
): Promise<URL> {
  const parsed = assertSafeEndpointUrlSync(rawUrl, allowLocalhost, allowPrivateNetworks);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();

  if (hostname === 'localhost' || hostname.endsWith('.localhost') || net.isIP(hostname)) {
    return parsed;
  }

  const resolved = lookupFn ? await lookupFn(hostname) : await dns.lookup(hostname, { all: true });
  if (resolved.length === 0) {
    throw new Error(`Unable to resolve host: ${hostname}`);
  }
  for (const entry of resolved) {
    if (isPrivateOrBlockedIp(entry.address, allowLocalhost, allowPrivateNetworks)) {
      throw new Error(`SSRF blocked resolved IP ${entry.address} for host ${hostname}`);
    }
  }
  return parsed;
}
