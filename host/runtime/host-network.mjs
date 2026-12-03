import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import { syncBuiltinESMExports } from 'node:module';

/** Host background services may reach only local endpoints and the configured model. */
export function installHostNetworkBoundary(modelBaseUrls, { additionalHosts = [], executionCookie = null, executionCookies = [] } = {}) {
  const values = Array.isArray(modelBaseUrls) ? modelBaseUrls : [modelBaseUrls];
  const modelHosts = values.filter(Boolean).map(value => new URL(value).hostname);
  const allowedHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', ...modelHosts, ...additionalHosts]);
  const cookiesByOrigin = new Map();
  const setExecutionCookie = (origin, cookie) => {
    if (!origin || !cookie) return;
    try { cookiesByOrigin.set(new URL(origin).origin, String(cookie)); } catch {}
  };
  if (executionCookie?.origin && executionCookie?.cookie) {
    setExecutionCookie(executionCookie.origin, executionCookie.cookie);
  }
  for (const item of executionCookies ?? []) {
    if (item?.origin && item?.cookie) setExecutionCookie(item.origin, item.cookie);
  }
  const resolveOrigin = (input, defaultProtocol) => {
    try {
      if (typeof input === 'string' || input instanceof URL) return new URL(input).origin;
      if (input instanceof Request) return new URL(input.url).origin;
      if (input && typeof input === 'object') {
        const protocol = input.protocol ?? defaultProtocol ?? 'http:';
        const hostname = input.hostname ?? input.host?.split(':')[0];
        if (!hostname) return null;
        const port = input.port ?? (input.host?.includes(':') ? input.host.split(':')[1] : '');
        return new URL(`${protocol}//${hostname}${port ? `:${port}` : ''}`).origin;
      }
    } catch {}
    return null;
  };
  const cookieFor = (input, defaultProtocol) => {
    if (cookiesByOrigin.size === 0) return null;
    const origin = resolveOrigin(input, defaultProtocol);
    return origin ? (cookiesByOrigin.get(origin) ?? null) : null;
  };
  const hasCookieHeader = headers => Object.keys(headers ?? {}).some(key => key.toLowerCase() === 'cookie');
  const assertAllowed = input => {
    const url = typeof input === 'string' || input instanceof URL ? new URL(input)
      : input instanceof Request ? new URL(input.url) : null;
    const hostname = url?.hostname ?? input?.hostname ?? input?.host?.split(':')[0];
    if (hostname && allowedHosts.has(hostname)) return;
    const error = new Error(`Host network capability unavailable: ${hostname ?? 'unknown host'}`);
    error.code = 'LOCAL_CAPABILITY_UNAVAILABLE';
    throw error;
  };
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    assertAllowed(input);
    const cookieValue = cookieFor(input);
    if (cookieValue) {
      const headers = new Headers(options?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (!headers.has('cookie')) headers.set('cookie', cookieValue);
      return fetch(input, { ...options, headers });
    }
    return fetch(input, options);
  };
  for (const [transport, defaultProtocol] of [[http, 'http:'], [https, 'https:']]) {
    const request = transport.request;
    transport.request = function (input, ...args) {
      assertAllowed(input);
      const cookieValue = cookieFor(input, defaultProtocol);
      if (cookieValue) {
        if (typeof input === 'string' || input instanceof URL) {
          if (args[0] && typeof args[0] === 'object') {
            if (!hasCookieHeader(args[0].headers)) {
              args = [{ ...args[0], headers: { ...args[0].headers, cookie: cookieValue } }, ...args.slice(1)];
            }
          } else {
            args = [{ headers: { cookie: cookieValue } }, ...args];
          }
        } else if (input && typeof input === 'object' && !hasCookieHeader(input.headers)) {
          input = { ...input, headers: { ...input.headers, cookie: cookieValue } };
        }
      }
      return request.call(this, input, ...args);
    };
    transport.get = function (input, ...args) {
      const request = transport.request(input, ...args);
      request.end();
      return request;
    };
  }
  const connect = http2.connect;
  http2.connect = function (authority, ...args) {
    assertAllowed(authority);
    return connect.call(this, authority, ...args);
  };
  syncBuiltinESMExports();
  return {
    addAllowedHost(hostname) { if (hostname) allowedHosts.add(String(hostname)); },
    setExecutionCookie,
    removeExecutionCookie(origin) {
      try { cookiesByOrigin.delete(new URL(origin).origin); } catch {}
    },
  };
}
