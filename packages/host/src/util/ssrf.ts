import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';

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
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 169 && b === 254) return true; // link-local & cloud metadata (always blocked)
  if (a === 127) return !allowLocalhost; // loopback strictly gated by allowLocalhost
  if (a === 0) return true; // "this" network
  if (a === 10) return !allowPrivate; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return !allowPrivate; // RFC1918
  if (a === 192 && b === 0 && c === 0) return !allowPrivate; // RFC6890 IETF protocol assignments
  if (a === 192 && b === 168) return !allowPrivate; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return !allowPrivate; // RFC2544 benchmarking
  if (a === 100 && b >= 64 && b <= 127) return !allowPrivate; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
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
      return isPrivateOrBlockedIpv4(groupsToIpv4(g6, g7), allowLocalhost, allowPrivate);
    }
    // IPv4-compatible / loopback / unspecified (::/96)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      if (g6 === 0 && g7 === 0) return true; // ::
      if (g6 === 0 && g7 === 1) return !allowLocalhost; // ::1
      return isPrivateOrBlockedIpv4(groupsToIpv4(g6, g7), allowLocalhost, allowPrivate);
    }
    // NAT64 well-known prefix 64:ff9b::/96 & local-use 64:ff9b:1::/48
    if (g0 === 0x0064 && g1 === 0xff9b) {
      if (g2 === 1) return !allowPrivate;
      if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
        return isPrivateOrBlockedIpv4(groupsToIpv4(g6, g7), allowLocalhost, allowPrivate);
      }
    }
    // 6to4 (2002::/16) embeds IPv4 in g1..g2
    if (g0 === 0x2002) {
      return isPrivateOrBlockedIpv4(groupsToIpv4(g1, g2), allowLocalhost, allowPrivate);
    }
    // Teredo (2001:0000::/32) tunneling prefix
    if (g0 === 0x2001 && g1 === 0x0000) {
      return !allowPrivate;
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

function normalizeUrlHostname(parsed: URL): string {
  return parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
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
  const hostname = normalizeUrlHostname(parsed);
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

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

function isFakeIpDnsEntry(entry: { address: string; family?: number }): boolean {
  const cleaned = entry.address.trim();
  if (!net.isIPv4(cleaned)) return false;
  const parts = cleaned.split('.').map(Number);
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

function toLookupAddress(entry: { address: string; family?: number }): LookupAddress {
  const family = entry.family === 4 || entry.family === 6 ? entry.family : net.isIPv6(entry.address) ? 6 : 4;
  return { address: entry.address, family };
}

/**
 * Full async SSRF check returning the validated URL and pinned DNS addresses.
 */
export async function assertSafeFetchAddresses(
  rawUrl: string,
  allowLocalhost = false,
  lookupFn?: DnsLookupFn,
  allowPrivateNetworks = false,
): Promise<{ url: URL; addresses: LookupAddress[] }> {
  const parsed = assertSafeEndpointUrlSync(rawUrl, allowLocalhost, allowPrivateNetworks);
  const hostname = normalizeUrlHostname(parsed);

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return { url: parsed, addresses: [] };
  }
  if (net.isIP(hostname)) {
    return {
      url: parsed,
      addresses: [{ address: hostname, family: net.isIPv6(hostname) ? 6 : 4 }],
    };
  }

  const resolved = lookupFn ? await lookupFn(hostname) : await dns.lookup(hostname, { all: true });
  if (resolved.length === 0) {
    throw new Error(`Unable to resolve host: ${hostname}`);
  }
  // Allow TUN Fake-IP (198.18.0.0/15) only when ALL OS DNS answers for a domain name
  // belong to the Fake-IP range (never for literal IP URLs or mixed DNS answers).
  const allFakeIpDns = resolved.every(isFakeIpDnsEntry);
  const addresses: LookupAddress[] = [];
  for (const entry of resolved) {
    if (!allFakeIpDns && isPrivateOrBlockedIp(entry.address, allowLocalhost, allowPrivateNetworks)) {
      throw new Error(`SSRF blocked resolved IP ${entry.address} for host ${hostname}`);
    }
    addresses.push(toLookupAddress(entry));
  }
  return { url: parsed, addresses };
}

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
  const { url } = await assertSafeFetchAddresses(rawUrl, allowLocalhost, lookupFn, allowPrivateNetworks);
  return url;
}

/**
 * HTTP(S) fetch wrapper pinning resolved DNS records to prevent DNS-rebinding TOCTOU
 * and unconditionally rejecting 3xx redirects.
 */
export function createPinnedFetch(
  addresses: LookupAddress[],
  opts?: { defaultMethod?: string },
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (input, init = {}) => {
    if (init.signal?.aborted) {
      throw init.signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
    }
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'https:' ? https : http;
    const requestHeaders: http.OutgoingHttpHeaders = {};
    new Headers(init.headers).forEach((value, key) => {
      requestHeaders[key] = value;
    });
    let bodyBuf: Buffer | undefined;
    if (init.body !== undefined && init.body !== null) {
      bodyBuf = typeof init.body === 'string'
        ? Buffer.from(init.body, 'utf8')
        : ArrayBuffer.isView(init.body)
          ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
          : init.body instanceof ArrayBuffer
            ? Buffer.from(init.body)
            : Buffer.from(String(init.body), 'utf8');
      if (requestHeaders['content-length'] === undefined) {
        requestHeaders['content-length'] = String(bodyBuf.byteLength);
      }
    }

    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = transport.request(
        parsed,
        {
          method: init.method ?? opts?.defaultMethod ?? 'GET',
          agent: false,
          signal: init.signal ?? undefined,
          headers: requestHeaders,
          ...(addresses.length > 0
            ? {
                lookup: (_host, options, cb) => {
                  if (options.all) cb(null, addresses);
                  else cb(null, addresses[0]!.address, addresses[0]!.family);
                },
              }
            : {}),
        },
        resolve,
      );
      req.on('error', reject);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });

    const status = res.statusCode ?? 502;
    const headers = new Headers();
    for (const [key, val] of Object.entries(res.headers)) {
      if (Array.isArray(val)) {
        for (const item of val) headers.append(key, item);
      } else if (typeof val === 'string') {
        headers.set(key, val);
      }
    }

    if (status >= 300 && status < 400) {
      res.destroy();
      throw Object.assign(new Error(`unexpected redirect (HTTP ${status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }

    if (status === 204 || status === 205 || status === 304) {
      res.destroy();
      return new Response(null, { status, headers });
    }

    const body = Readable.toWeb(res) as ReadableStream<Uint8Array<ArrayBuffer>>;
    return new Response(body, { status, headers });
  };
}

/**
 * Stream-read a Response body up to `maxBytes` without buffering unbounded payloads into heap.
 */
export async function readBoundedResponseBuffer(
  res: Response,
  maxBytes: number,
  opts?: { throwOnExceed?: boolean; label?: string },
): Promise<{ buffer: Buffer; truncated: boolean }> {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      if (opts?.throwOnExceed) {
        throw new Error(`${opts.label ?? 'Response'} exceeds maximum size (${maxBytes} bytes)`);
      }
      return { buffer: buf.subarray(0, maxBytes), truncated: true };
    }
    return { buffer: buf, truncated: false };
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        if (opts?.throwOnExceed) {
          await reader.cancel().catch(() => {});
          throw new Error(`${opts.label ?? 'Response'} exceeds maximum size (${maxBytes} bytes)`);
        }
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(Buffer.from(value.subarray(0, remaining)));
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      const chunk = Buffer.from(value);
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { buffer: Buffer.concat(chunks), truncated };
}

export async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  opts?: { throwOnExceed?: boolean; label?: string },
): Promise<{ text: string; truncated: boolean }> {
  const { buffer, truncated } = await readBoundedResponseBuffer(res, maxBytes, opts);
  return { text: buffer.toString('utf8'), truncated };
}
