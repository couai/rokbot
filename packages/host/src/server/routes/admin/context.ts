import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext } from '../../../auth/service.js';
import type { AdminDeps } from '../../route-deps.js';
import { BUILTIN_PLUGIN_CATALOG } from '../../../plugins/catalog.js';
import { RateLimiter } from '../../../util/rate-limit.js';

export const adminRateLimiter = new RateLimiter();

export interface AdminRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  sub: string;
  auth: AuthContext;
  deps: AdminDeps;
  isLocalRequest: boolean;
}

export const ADMIN_BUILTIN_PLUGIN_CATALOG = BUILTIN_PLUGIN_CATALOG.map((p) => ({
  id: p.id,
  name: p.name,
  description: p.description,
  version: p.version,
  author: p.author,
  icon: p.icon,
  category: p.category,
  slots: (p.ui?.slots ?? []).map((s) => s.slot),
  apiVersion: p.apiVersion ?? 1,
  permissions: p.permissions ?? [],
  tools: (p.tools ?? []).map((tool) => ({ name: tool.name, readOnlyHint: tool.readOnlyHint })),
}));

export function sanitizePluginHtml(raw: string): string {
  return raw
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

export function getPluginTableColumns(deps: AdminDeps): Set<string> {
  const cols = deps.db.db.prepare('PRAGMA table_info(plugins)').all() as { name: string }[];
  return new Set(cols.map((c) => c.name));
}

export function isMcpConnectorId(deps: AdminDeps, id: string): boolean {
  if (id === 'cua-driver') return false;
  if (id.startsWith('mcp-')) return true;
  return deps.connectors.listCatalog().some((c) => c.id === id);
}

export function isLoopbackIp(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return cleaned === '127.0.0.1' || cleaned === '::1' || cleaned === '::ffff:127.0.0.1';
}

export function isLoopbackAdminRequest(req: IncomingMessage): boolean {
  const remote = req.socket?.remoteAddress ?? '';
  if (!remote || !isLoopbackIp(remote)) return false;

  const xff = req.headers['x-forwarded-for'];
  const xffRaw = Array.isArray(xff) ? xff.join(',') : xff;
  if (typeof xffRaw === 'string' && xffRaw.trim().length > 0) {
    const parts = xffRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.some((p) => !isLoopbackIp(p))) return false;
  }

  const xri = req.headers['x-real-ip'];
  const xriRaw = Array.isArray(xri) ? xri[0] : xri;
  if (typeof xriRaw === 'string' && xriRaw.trim().length > 0 && !isLoopbackIp(xriRaw)) {
    return false;
  }

  return true;
}
