import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { BoxManager } from '../box/client.js';
import type { HostDatabase } from '../storage/db.js';
import { parseCookies, resolveAllowedCorsOrigin } from '../util/http.js';
import { proxyVncAsset, sendVncDisabledPage } from './vnc/http.js';
import { proxyVncWebSocket } from './vnc/websocket.js';

export { encodeX11UnicodeKeysym, requiresClipboardFallback } from './vnc/input.js';
export { injectVncEmbedBridge } from './vnc/bridge.js';

const VNC_SAFE_CHARS_RE = /^[a-zA-Z0-9_.@/-]+$/;
const VNC_STATIC_EXT_RE =
  '(?:html|js|mjs|css|json|svg|png|gif|jpg|jpeg|webp|ico|woff|woff2|ttf|otf|mp3|ogg|oga|wav|map)';
const VNC_ASSET_RE = new RegExp(
  `^(?:[a-zA-Z0-9_.-]+\\.(?:html|json)|(?:app|core|vendor|include|utils)\\/.+\\.${VNC_STATIC_EXT_RE})$`,
);

/**
 * noVNC 1.3 builds its websocket URL as `ws://host/` + `path`, so a `path` that already
 * carries a leading slash yields `//vnc/<slot>/websockify?...`. Browsers resolve that
 * against the page origin and send it as a protocol-relative URL (`GET //vnc/...`), which
 * Node's `new URL()` would otherwise parse as hostname=`vnc`. Fold only the known upgrade
 * path back to a single slash; never rewrite arbitrary protocol-relative URLs.
 */
export function normalizeVncUpgradeUrl(rawUrl: string | undefined | null): string {
  return rawUrl ? rawUrl.replace(/^\/\/(?=vnc\/(?:desktop|fork)\/websockify(?:\?|$))/, '/') : '/';
}

export function parseVncPath(rawPathname: string): { slot: 'desktop' | 'fork'; asset: string; isWs: boolean } | null {
  // Normalize legacy double-slash //vnc/...
  const pathname = rawPathname.replace(/^\/+/, '/');
  const m = /^\/vnc\/(desktop|fork)\/(.+)$/.exec(pathname);
  if (!m) return null;
  const slot = m[1] as 'desktop' | 'fork';
  const asset = m[2]!;
  if (asset.includes('..') || asset.includes('\\') || !VNC_SAFE_CHARS_RE.test(asset)) return null;
  const segments = asset.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null;
  if (asset === 'websockify') return { slot, asset, isWs: true };
  if (!VNC_ASSET_RE.test(asset)) return null;
  return { slot, asset, isWs: false };
}

export class VncProxy {
  constructor(
    private readonly boxManager: BoxManager,
    private readonly db?: HostDatabase,
  ) {}

  private isTicketAdmin(userId?: string): boolean {
    if (!userId) return false;
    const db = this.db ?? (this.boxManager as unknown as { db?: HostDatabase }).db;
    if (!db || typeof db.getUserById !== 'function') return false;
    return db.getUserById(userId)?.role === 'admin';
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const parsed = parseVncPath(url.pathname);
    if (!parsed || parsed.isWs) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid vnc path' }));
      return true;
    }

    const cookies = parseCookies(req.headers.cookie);
    // Extract query ticket (direct `?ticket=` or nested inside `?path=vnc/...?ticket=...`)
    // BEFORE falling back to cookies so a stale cookie never overrides a fresh URL ticket.
    let queryTicket = url.searchParams.get('ticket') ?? undefined;
    const nestedPath = url.searchParams.get('path');
    if (!queryTicket && nestedPath) {
      const qIdx = nestedPath.indexOf('?');
      if (qIdx >= 0) {
        const sp = new URLSearchParams(nestedPath.slice(qIdx + 1));
        queryTicket = sp.get('ticket') ?? undefined;
      }
    }
    const effectiveTicket = queryTicket ?? cookies[`rokbot_vnc_${parsed.slot}`];

    const valid = this.boxManager.validateVncTicket(effectiveTicket);
    if (!valid && this.boxManager.isBoxDisabled()) {
      sendVncDisabledPage(res, 'host');
      return true;
    }
    if (!valid || valid.slot !== parsed.slot) {
      res.writeHead(effectiveTicket ? 403 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: effectiveTicket ? 'invalid or expired vnc ticket' : 'missing vnc ticket' }));
      return true;
    }

    const vncTarget = this.boxManager.getVncTargetForTicket(valid);
    if (vncTarget.isHost && !this.isTicketAdmin(valid.userId)) {
      res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'admin permission required for host VNC' }));
      return true;
    }
    if (vncTarget.isDisabled) {
      sendVncDisabledPage(res, 'bot');
      return true;
    }

    return proxyVncAsset(req, res, url, this.boxManager, parsed, effectiveTicket, vncTarget);
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
    const parsed = parseVncPath(url.pathname);
    if (!parsed || !parsed.isWs) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const queryTicket = url.searchParams.get('ticket');
    const ticket = queryTicket ?? cookies[`rokbot_vnc_${parsed.slot}`];
    const valid = this.boxManager.validateVncTicket(ticket);
    if (!valid && this.boxManager.isBoxDisabled()) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!valid || valid.slot !== parsed.slot) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const extraCors = (() => {
      try {
        const db = (this.boxManager as unknown as { db?: { getJsonScope?: <T>(k: string, d: T) => T } }).db;
        const g = db?.getJsonScope?.<Record<string, unknown>>('global', {}) ?? {};
        return Array.isArray(g.corsAllowedOrigins) ? g.corsAllowedOrigins.map(String) : [];
      } catch {
        return [];
      }
    })();
    const harmonyOrigin =
      originHeader === 'null' &&
      Boolean(queryTicket) &&
      this.boxManager.isHarmonyVncDevice(valid.deviceId, valid.userId);
    if (originHeader && !harmonyOrigin && !resolveAllowedCorsOrigin(req, extraCors)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const vncTarget = this.boxManager.getVncTargetForTicket(valid);
    if (vncTarget.isHost && !this.isTicketAdmin(valid.userId)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    proxyVncWebSocket(req, socket, head, this.boxManager, valid, vncTarget);
  }
}
