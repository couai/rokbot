import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import type { FetchLike } from '../../kernel/providers/types.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { readBoundedResponseText } from '../../util/ssrf.js';
import { isBlockedIpv4, isBlockedIpv6, isBlockedWebDnsAddress } from '../link-preview.js';
import { readWebServicesConfig, resolveWebProvider } from './config.js';
import { createSafeExternalFetch, readBoundedExternalJson } from './http.js';

const MAX_WEB_FETCH_DECOMPRESSED_BYTES = 1024 * 1024;
const MAX_PINNED_WEB_DECOMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_WEB_FETCH_PROVIDER_JSON_BYTES = 4 * 1024 * 1024;

function limitStreamBytes(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  maxBytes: number,
  onLimit?: () => void,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  let total = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        if (!chunk || chunk.byteLength === 0) return;
        if (total + chunk.byteLength > maxBytes) {
          const remaining = maxBytes - total;
          if (remaining > 0) {
            controller.enqueue(chunk.subarray(0, remaining) as Uint8Array<ArrayBuffer>);
          }
          total = maxBytes;
          onLimit?.();
          controller.terminate();
          return;
        }
        total += chunk.byteLength;
        controller.enqueue(chunk);
      },
    }),
  );
}

// A second DNS lookup in fetch() would allow rebinding after validation. Keep the
// original URL for Host and TLS, and use only this hop's checked answers on retries.
function pinnedWebGet(addresses: dns.LookupAddress[]): FetchLike {
  return async (url, init) => {
    const transport = url.startsWith('https:') ? https : http;
    const requestHeaders: http.OutgoingHttpHeaders = { 'Accept-Encoding': 'gzip, deflate' };
    new Headers(init.headers).forEach((value, key) => {
      requestHeaders[key] = value;
    });
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      transport.get(
        url,
        {
          agent: false,
          signal: init.signal ?? undefined,
          headers: requestHeaders,
          lookup: (_host, options, cb) => {
            if (options.all) cb(null, addresses);
            else cb(null, addresses[0]!.address, addresses[0]!.family);
          },
        },
        resolve,
      ).on('error', reject);
    });
    res.on('error', () => {});
    const status = res.statusCode ?? 502;
    const headers = new Headers();
    if (res.headers.location) headers.set('location', res.headers.location);
    if (res.headers['content-type']) headers.set('content-type', res.headers['content-type']);
    if (status >= 300 || status === 204 || status === 205) {
      res.destroy();
      return new Response(null, { status, headers });
    }
    const encoding = res.headers['content-encoding']?.toLowerCase();
    const rawStream = Readable.toWeb(res) as ReadableStream<Uint8Array<ArrayBuffer>>;
    const decodedStream =
      encoding === 'gzip' || encoding === 'deflate'
        ? (rawStream.pipeThrough(new DecompressionStream(encoding)) as ReadableStream<Uint8Array<ArrayBuffer>>)
        : rawStream;
    const boundedStream = limitStreamBytes(decodedStream, MAX_PINNED_WEB_DECOMPRESSED_BYTES, () => {
      res.destroy();
    });
    return new Response(boundedStream, { status, headers });
  };
}

async function assertSafePublicUrl(rawUrl: string, fetchImpl?: FetchLike): Promise<{ url: URL; get: FetchLike }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http and https URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (
    !host ||
    host.endsWith('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata' ||
    host.startsWith('metadata.')
  ) {
    throw new Error(`Blocked private or local hostname: ${host}`);
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4 && isBlockedIpv4(host)) {
    throw new Error(`Blocked private IPv4 address: ${host}`);
  }
  if (ipVer === 6 && isBlockedIpv6(host)) {
    throw new Error(`Blocked private IPv6 address: ${host}`);
  }
  // A custom transport owns resolution (e.g. offline fixtures). Always pin native requests.
  if (ipVer === 0 && (!fetchImpl || fetchImpl === globalThis.fetch)) {
    const addrs = await dns.promises.lookup(parsed.hostname, { all: true });
    if (!addrs.length) throw new Error(`Unable to resolve host: ${host}`);
    const blocked = addrs.find(isBlockedWebDnsAddress);
    if (blocked) throw new Error(`Blocked resolved private IPv${blocked.family} address for ${host}`);
    return { url: parsed, get: pinnedWebGet(addrs) };
  }
  return { url: parsed, get: fetchImpl ?? globalThis.fetch };
}

function htmlToCleanText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? titleMatch[1]!.replace(/\s+/g, ' ').trim() : '';
  const stripped = html
    .replace(/<head\b[\s\S]*?<\/head>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text: stripped };
}

export async function runWebFetch(
  dataDir: string,
  rawUrl: string,
  maxChars = 20_000,
  fetchImpl?: FetchLike,
): Promise<{ ok: boolean; url: string; title?: string; content: string; truncated?: boolean; error?: string }> {
  let target: { url: URL; get: FetchLike };
  try {
    target = await assertSafePublicUrl(rawUrl, fetchImpl);
  } catch (err) {
    return { ok: false, url: rawUrl, content: '', error: err instanceof Error ? err.message : String(err) };
  }

  const targetUrl = target.url;
  const cfg = readWebServicesConfig(dataDir);
  const provider = resolveWebProvider(cfg, 'fetch');
  const signal = AbortSignal.timeout(30_000);

  if (provider && (provider.adapter === 'deepseek-tools' || provider.adapter === 'http-json')) {
    try {
      const base = provider.baseUrl.replace(/\/+$/, '');
      const endpointPath = provider.adapter === 'deepseek-tools' ? '/v1/tools/fetch' : '/fetch';
      const safeProviderFetch = createSafeExternalFetch({ fetchImpl, allowLocalhost: true });
      const resp = await fetchWithTransientRetry(
        safeProviderFetch,
        `${base}${endpointPath}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(provider.apiKey?.trim() ? { Authorization: `Bearer ${provider.apiKey.trim()}` } : {}),
          },
          body: JSON.stringify({ url: targetUrl.toString() }),
          signal,
        },
        { delaysMs: [350], signal },
      );
      if (resp.ok) {
        const json = await readBoundedExternalJson<{ content?: string; title?: string }>(
          resp,
          MAX_WEB_FETCH_PROVIDER_JSON_BYTES,
          'WebFetch provider response',
        );
        if (typeof json.content === 'string') {
          const truncated = json.content.length > maxChars;
          return {
            ok: true,
            url: targetUrl.toString(),
            title: typeof json.title === 'string' ? json.title : undefined,
            content: json.content.slice(0, maxChars),
            truncated,
          };
        }
      } else {
        await resp.body?.cancel?.().catch(() => {});
      }
    } catch {
      // fall back to direct fetch
    }
  }

  try {
    let current = target;
    let resp: Response | null = null;
    for (let hops = 0; hops < 4; hops++) {
      resp = await fetchWithTransientRetry(
        current.get,
        current.url.toString(),
        {
          method: 'GET',
          headers: {
            'User-Agent': 'RokBot-Host/1.0',
            Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8',
          },
          redirect: 'manual',
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        await resp.body?.cancel?.().catch(() => {});
        if (!loc) break;
        current = await assertSafePublicUrl(new URL(loc, current.url).toString(), fetchImpl);
        continue;
      }
      break;
    }
    if (!resp || !resp.ok) {
      await resp?.body?.cancel?.().catch(() => {});
      return { ok: false, url: current.url.toString(), content: '', error: `HTTP ${resp?.status ?? 0}` };
    }
    const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
    const { text: raw, truncated: bodyTruncated } = await readBoundedResponseText(
      resp,
      MAX_WEB_FETCH_DECOMPRESSED_BYTES,
      { throwOnExceed: false, label: 'WebFetch response' },
    );
    const { title, text } = ct.includes('html') ? htmlToCleanText(raw) : { title: '', text: raw.trim() };
    const truncated = bodyTruncated || text.length > maxChars;
    return {
      ok: true,
      url: current.url.toString(),
      ...(title ? { title } : {}),
      content: text.slice(0, maxChars),
      truncated,
    };
  } catch (err) {
    return { ok: false, url: targetUrl.toString(), content: '', error: err instanceof Error ? err.message : String(err) };
  }
}
