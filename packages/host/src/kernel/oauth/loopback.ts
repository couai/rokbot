import http from 'node:http';
import type { OAuthAccountSummary } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { SESSION_TTL_MS, type CompleteModelOAuthInput, type ModelOAuthManagerOptions } from './session-context.js';
import { escapeHtml, sanitizeOAuthErrorMessage } from './validation.js';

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
        const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
        const reqPath = reqUrl.pathname.replace(/\/+$/, '') || '/';
        if (reqPath !== normalizedPath && reqPath !== '/oauth/callback' && reqPath !== '/callback' && reqPath !== '/auth/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
          return;
        }
        const state = reqUrl.searchParams.get('state') ?? '';
        const code = reqUrl.searchParams.get('code') ?? '';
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
<script>(function(){try{if(window.opener&&typeof window.opener.postMessage==='function'){window.opener.postMessage(${payload},'*');}}catch(e){}})();</script>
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
