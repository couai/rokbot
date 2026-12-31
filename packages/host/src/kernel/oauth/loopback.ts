import http, { type IncomingHttpHeaders } from 'node:http';
import type { OAuthAccountSummary } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { SESSION_TTL_MS, type CompleteModelOAuthInput, type ModelOAuthManagerOptions } from './session-context.js';
import { escapeHtml, sanitizeOAuthErrorMessage } from './validation.js';

const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const APP_SHELL_ORIGIN_RE = /^(?:capacitor:\/\/localhost|ionic:\/\/localhost|rokbot-app:\/\/app)(?::\d+)?$/i;

export function parseNormalizedOAuthOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*' || trimmed === 'null') return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const proto = parsed.protocol.toLowerCase();
  if (proto === 'http:' || proto === 'https:') {
    if (!parsed.hostname) return null;
    return parsed.origin.toLowerCase();
  }
  if (proto === 'capacitor:' || proto === 'ionic:' || proto === 'rokbot-app:') {
    if (!parsed.host) return null;
    return `${proto}//${parsed.host.toLowerCase()}`;
  }
  return null;
}

export function collectConfiguredTrustedUiOrigins(db?: HostDatabase): Set<string> {
  const out = new Set<string>();
  try {
    const globalSettings = db?.getJsonScope<Record<string, unknown>>('global', {}) ?? {};
    const webOrigin = parseNormalizedOAuthOrigin(globalSettings.webOrigin);
    if (webOrigin) out.add(webOrigin);
    if (Array.isArray(globalSettings.corsAllowedOrigins)) {
      for (const item of globalSettings.corsAllowedOrigins) {
        const norm = parseNormalizedOAuthOrigin(item);
        if (norm) out.add(norm);
      }
    }
  } catch {
    // ignore settings read errors
  }
  const envCors = (process.env.ROKBOT_CORS_ORIGINS ?? '').split(',');
  for (const item of envCors) {
    const norm = parseNormalizedOAuthOrigin(item);
    if (norm) out.add(norm);
  }
  const publicUrl = parseNormalizedOAuthOrigin(process.env.ROKBOT_PUBLIC_URL);
  if (publicUrl) out.add(publicUrl);
  return out;
}

function addLoopbackSibling(origins: Set<string>, origin: string): void {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    const host = u.hostname.toLowerCase();
    const portSuffix = u.port ? `:${u.port}` : '';
    if (host === '127.0.0.1') {
      origins.add(`${u.protocol}//localhost${portSuffix}`);
    } else if (host === 'localhost') {
      origins.add(`${u.protocol}//127.0.0.1${portSuffix}`);
    }
  } catch {
    // ignore
  }
}

export function resolveAllowedOAuthOpenerOrigins(opts: {
  db?: HostDatabase;
  requestOrigin?: string | null;
  publicOrigin?: string | null;
  reqHeaders?: IncomingHttpHeaders;
  queryOrigin?: string | null;
  stateRedirectUri?: string | null;
}): string[] {
  const hostOrigins = new Set<string>();
  for (const candidate of [opts.requestOrigin, opts.publicOrigin]) {
    const norm = parseNormalizedOAuthOrigin(candidate);
    if (norm) {
      hostOrigins.add(norm);
      addLoopbackSibling(hostOrigins, norm);
    }
  }

  const configured = collectConfiguredTrustedUiOrigins(opts.db);
  const allowed = new Set<string>([...hostOrigins, ...configured]);

  const headerOrigin = typeof opts.reqHeaders?.origin === 'string' ? opts.reqHeaders.origin : undefined;
  const headerReferer = typeof opts.reqHeaders?.referer === 'string' ? opts.reqHeaders.referer : undefined;
  const candidates = [opts.queryOrigin, headerOrigin, headerReferer, opts.stateRedirectUri];

  for (const rawCandidate of candidates) {
    const norm = parseNormalizedOAuthOrigin(rawCandidate);
    if (!norm) continue;
    if (
      hostOrigins.has(norm) ||
      configured.has(norm) ||
      LOOPBACK_ORIGIN_RE.test(norm) ||
      APP_SHELL_ORIGIN_RE.test(norm)
    ) {
      allowed.add(norm);
      addLoopbackSibling(allowed, norm);
    }
  }

  return [...allowed];
}

export function buildOAuthPostMessageScript(opts: {
  payloadJs: string;
  allowedOrigins: readonly string[];
  deepLinkJs?: string;
  autoDeepLink?: boolean;
}): string {
  const safeAllowedJs = JSON.stringify([...opts.allowedOrigins])
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
  const dlLine = opts.deepLinkJs
    ? `
      var dl = ${opts.deepLinkJs};
      if (!hasOpener && ${opts.autoDeepLink ? 'true' : 'false'} && dl) {
        try {
          setTimeout(function () { window.location.href = dl; }, 120);
        } catch (e) {}
      }`
    : '';
  return `(function () {
      var hasOpener = false;
      var targets = [];
      var addTarget = function (origin) {
        if (typeof origin === 'string' && origin && origin !== 'null' && origin !== '*' && targets.indexOf(origin) === -1) {
          targets.push(origin);
        }
      };
      try {
        if (window.location && window.location.origin) {
          addTarget(window.location.origin);
        }
      } catch (e) {}
      try {
        if (window.opener && window.opener.location && window.opener.location.origin) {
          addTarget(window.opener.location.origin);
        }
      } catch (e) {}
      var allowed = ${safeAllowedJs};
      for (var i = 0; i < allowed.length; i++) {
        addTarget(allowed[i]);
      }
      try {
        if (window.opener && typeof window.opener.postMessage === 'function') {
          hasOpener = true;
          for (var j = 0; j < targets.length; j++) {
            try {
              window.opener.postMessage(${opts.payloadJs}, targets[j]);
            } catch (e2) {}
          }
        }
      } catch (e) {}${dlLine}
    })();`;
}

export class OAuthLoopbackListeners {
  private readonly loopbackListeners = new Map<
    number,
    { server: http.Server; timer: ReturnType<typeof setTimeout>; expectedPath: string }
  >();
  private readonly onCompleted?: () => void;
  private readonly enableLoopbackListeners: boolean;

  constructor(
    private readonly db: HostDatabase,
    private readonly completeCallbackOrManual: (
      input: CompleteModelOAuthInput,
    ) => Promise<{ account: OAuthAccountSummary; providerId: string }>,
    opts: ModelOAuthManagerOptions,
  ) {
    this.enableLoopbackListeners = opts.enableLoopbackListeners ?? true;
    this.onCompleted = opts.onCompleted;
  }

  close(): void {
    for (const [, entry] of this.loopbackListeners.entries()) {
      clearTimeout(entry.timer);
      try {
        entry.server.close();
      } catch {
        // ignore close errors
      }
    }
    this.loopbackListeners.clear();
  }

  async ensure(port: number, expectedPath: string): Promise<boolean> {
    if (!this.enableLoopbackListeners || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return false;
    }
    const existing = this.loopbackListeners.get(port);
    if (existing) {
      clearTimeout(existing.timer);
      existing.expectedPath = expectedPath;
      existing.timer = setTimeout(() => {
        this.closeLoopbackPort(port);
      }, SESSION_TTL_MS);
      existing.timer.unref?.();
      return true;
    }

    const normalizedPath = expectedPath.replace(/\/+$/, '') || '/';
    return await new Promise<boolean>((resolve) => {
      const server = http.createServer(async (req, res) => {
        let reqUrl: URL;
        try {
          const reqHost =
            typeof req.headers.host === 'string' && req.headers.host.trim()
              ? req.headers.host.trim()
              : `127.0.0.1:${port}`;
          reqUrl = new URL(req.url ?? '/', `http://${reqHost}`);
        } catch {
          res.writeHead(400, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end('Bad request');
          return;
        }
        const reqPath = reqUrl.pathname.replace(/\/+$/, '') || '/';
        if (reqPath !== normalizedPath && reqPath !== '/oauth/callback' && reqPath !== '/callback' && reqPath !== '/auth/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
          return;
        }
        const state = reqUrl.searchParams.get('state') ?? '';
        const code = reqUrl.searchParams.get('code') ?? '';
        let stateRedirectUri: string | null = null;
        if (state) {
          try {
            const row = this.db.db
              .prepare('SELECT redirect_uri FROM model_oauth_sessions WHERE state = ?')
              .get(state) as { redirect_uri: string | null } | undefined;
            stateRedirectUri = row?.redirect_uri ?? null;
          } catch {
            // ignore DB lookup error
          }
        }
        const allowedOpenerOrigins = resolveAllowedOAuthOpenerOrigins({
          db: this.db,
          requestOrigin: reqUrl.origin,
          reqHeaders: req.headers,
          queryOrigin: reqUrl.searchParams.get('origin') ?? reqUrl.searchParams.get('openerOrigin'),
          stateRedirectUri,
        });
        const renderHtml = (statusCode: number, ok: boolean, title: string, detail: string) => {
          const safeTitle = escapeHtml(title);
          const safeDetail = escapeHtml(detail);
          const payload = JSON.stringify({
            type: 'rokbot-model-oauth-callback',
            ok,
            ...(ok ? {} : { error: detail }),
          })
            .replace(/</g, '\\u003c')
            .replace(/>/g, '\\u003e')
            .replace(/&/g, '\\u0026');
          const scriptBody = buildOAuthPostMessageScript({
            payloadJs: payload,
            allowedOrigins: allowedOpenerOrigins,
          });
          res.writeHead(statusCode, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>${safeTitle}</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#FCFCFC;color:#141414;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}
.card{max-width:420px;width:100%;background:#FFF;border:1px solid #E5E5EA;border-radius:18px;padding:28px 24px;text-align:center;box-shadow:0 14px 40px rgba(0,0,0,0.08)}
.badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;margin-bottom:12px;background:${ok ? 'rgba(22,163,74,0.12)' : 'rgba(220,38,38,0.12)'};color:${ok ? '#16A34A' : '#DC2626'}}
h1{font-size:18px;margin:0 0 8px}p{font-size:13px;color:#6E6E73;margin:0 0 18px;word-break:break-word}
button{border:0;background:#141414;color:#FFF;padding:9px 18px;border-radius:999px;font-size:13px;font-weight:600;cursor:pointer}
</style></head>
<body><div class="card"><div class="badge">${ok ? 'Connected' : 'Authorization Failed'}</div><h1>${safeTitle}</h1><p>${safeDetail}</p><button type="button" onclick="window.close()">Close Window</button></div>
<script>${scriptBody}</script>
</body></html>`);
        };

        try {
          const result = await this.completeCallbackOrManual({
            callbackUrl: reqUrl.toString(),
            state,
            code,
          });
          try {
            this.onCompleted?.();
          } catch {
            // ignore hot-reload callback errors
          }
          renderHtml(
            200,
            true,
            'Model OAuth Connected',
            `Account "${result.account.accountLabel}" is now linked to provider ${result.providerId}. You can close this window.`,
          );
          const closeLater = setTimeout(() => {
            if (!this.hasPendingSessionsOnPort(port)) {
              this.closeLoopbackPort(port);
            }
          }, 1200);
          closeLater.unref?.();
        } catch (err) {
          const msg = sanitizeOAuthErrorMessage(err);
          const st = typeof (err as { status?: number })?.status === 'number' ? (err as { status: number }).status : 400;
          renderHtml(st, false, 'Model OAuth Error', msg);
        }
      });

      const onError = () => {
        try {
          server.close();
        } catch {
          // ignore
        }
        resolve(false);
      };
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onError);
        server.on('error', () => {
          this.closeLoopbackPort(port);
        });
        server.unref?.();
        const timer = setTimeout(() => {
          this.closeLoopbackPort(port);
        }, SESSION_TTL_MS);
        timer.unref?.();
        this.loopbackListeners.set(port, { server, timer, expectedPath: normalizedPath });
        resolve(true);
      });
    });
  }

  private hasPendingSessionsOnPort(port: number): boolean {
    try {
      const rows = this.db.db
        .prepare("SELECT redirect_uri FROM model_oauth_sessions WHERE status = 'pending' AND expires_at_ms > ?")
        .all(Date.now()) as Array<{ redirect_uri: string | null }>;
      return rows.some((r) => {
        if (!r.redirect_uri) return false;
        try {
          const u = new URL(r.redirect_uri);
          return Number(u.port) === port;
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  }

  private closeLoopbackPort(port: number): void {
    const entry = this.loopbackListeners.get(port);
    if (!entry) return;
    this.loopbackListeners.delete(port);
    clearTimeout(entry.timer);
    try {
      entry.server.close();
    } catch {
      // ignore
    }
  }
}
