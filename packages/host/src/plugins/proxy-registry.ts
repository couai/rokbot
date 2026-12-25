import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface PluginProxyHandler<Ctx = unknown> {
  handleHttp?: (req: IncomingMessage, res: ServerResponse, url: URL, ctx: Ctx) => Promise<boolean> | boolean;
  handleUpgrade?: (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
    ctx: Ctx,
  ) => Promise<boolean> | boolean;
  meta?: Record<string, unknown> | null;
}

function extractPluginId(pathname: string): string | null {
  const m = /^\/plugins\/([a-z0-9][a-z0-9_-]{0,63})(?:\/.*)?$/i.exec(pathname);
  return m ? m[1]!.toLowerCase() : null;
}

/**
 * Generic registry for Host-side HTTP/WebSocket plugin reverse proxies mounted under `/plugins/<id>/*`.
 */
export class PluginProxyRegistry<Ctx = unknown> {
  private readonly handlers = new Map<string, PluginProxyHandler<Ctx>>();

  register(pluginId: string, handler: PluginProxyHandler<Ctx>): () => void {
    const clean = pluginId.trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(clean)) {
      throw new Error(`Invalid plugin proxy id: ${pluginId}`);
    }
    this.handlers.set(clean, handler);
    return () => this.unregister(clean);
  }

  unregister(pluginId: string): boolean {
    return this.handlers.delete(pluginId.trim().toLowerCase());
  }

  list(): Array<{
    pluginId: string;
    mount: string;
    hasHttp: boolean;
    hasUpgrade: boolean;
    meta: Record<string, unknown> | null;
  }> {
    return [...this.handlers.entries()].map(([pluginId, h]) => ({
      pluginId,
      mount: `/plugins/${pluginId}`,
      hasHttp: typeof h.handleHttp === 'function',
      hasUpgrade: typeof h.handleUpgrade === 'function',
      meta: h.meta ?? null,
    }));
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse, url: URL, ctx: Ctx): Promise<boolean> {
    const pluginId = extractPluginId(url.pathname);
    if (!pluginId) return false;
    const entry = this.handlers.get(pluginId);
    if (!entry?.handleHttp) return false;
    return await entry.handleHttp(req, res, url, ctx);
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL, ctx: Ctx): Promise<boolean> {
    const pluginId = extractPluginId(url.pathname);
    if (!pluginId) return false;
    const entry = this.handlers.get(pluginId);
    if (!entry?.handleUpgrade) return false;
    return await entry.handleUpgrade(req, socket, head, url, ctx);
  }
}
