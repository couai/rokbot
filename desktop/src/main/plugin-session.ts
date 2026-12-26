import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface StoredCookieEntry {
  origin: string;
  path: string;
  name: string;
  value: string;
  expiresAtMs: number | null;
}

export function normalizeCookieOrigin(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    const proto = u.protocol === 'wss:' ? 'https:' : u.protocol === 'ws:' ? 'http:' : u.protocol;
    return `${proto}//${u.host}`;
  } catch {
    return null;
  }
}

export function isTrustworthyCookieOrigin(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'https:' || u.protocol === 'wss:') return true;
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export function rewritePluginSetCookieHeader(rawCookie: string, targetUrl: string): string {
  const stripped = rawCookie.replace(/;\s*SameSite=[^;]*/gi, '');
  if (isTrustworthyCookieOrigin(targetUrl)) {
    const withSameSite = `${stripped}; SameSite=None`;
    return /;\s*Secure\b/i.test(withSameSite) ? withSameSite : `${withSameSite}; Secure`;
  }
  return stripped.replace(/;\s*Secure\b/gi, '');
}

export function sanitizeDownloadFilename(rawName: string | null | undefined): string {
  const base = String(rawName ?? '')
    .replace(/[\0-\x1f\x7f]/g, '')
    .replace(/[/\\]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (!base || base === '.' || base === '..') return 'download';
  return base.slice(0, 200);
}

function parseSetCookie(
  rawHeader: string,
  targetUrl: string,
): { entry: StoredCookieEntry; deleteIt: boolean } | null {
  let u: URL;
  try {
    u = new URL(targetUrl);
  } catch {
    return null;
  }
  const parts = rawHeader.split(';');
  const first = parts.shift()?.trim();
  if (!first) return null;
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name) return null;

  let cookiePath: string | null = null;
  let expiresAtMs: number | null = null;
  let hasMaxAge = false;
  let deleteIt = false;

  for (const rawAttr of parts) {
    const attr = rawAttr.trim();
    if (!attr) continue;
    const aEq = attr.indexOf('=');
    const key = (aEq >= 0 ? attr.slice(0, aEq) : attr).trim().toLowerCase();
    const val = aEq >= 0 ? attr.slice(aEq + 1).trim() : '';

    if (key === 'domain' && val) {
      const cleanDom = val.replace(/^\./, '').toLowerCase();
      const host = u.hostname.toLowerCase();
      if (host !== cleanDom && !host.endsWith(`.${cleanDom}`)) {
        return null;
      }
    } else if (key === 'path' && val.startsWith('/')) {
      cookiePath = val;
    } else if (key === 'max-age') {
      const sec = Number(val);
      if (Number.isFinite(sec)) {
        hasMaxAge = true;
        if (sec <= 0) {
          deleteIt = true;
          expiresAtMs = 0;
        } else {
          expiresAtMs = Date.now() + sec * 1000;
        }
      }
    } else if (key === 'expires' && !hasMaxAge) {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed)) {
        if (parsed <= Date.now()) {
          deleteIt = true;
          expiresAtMs = 0;
        } else {
          expiresAtMs = parsed;
        }
      }
    }
  }

  if (!cookiePath) {
    const p = u.pathname || '/';
    const lastSlash = p.lastIndexOf('/');
    cookiePath = lastSlash > 0 ? p.slice(0, lastSlash) : '/';
  }

  return {
    entry: {
      origin: normalizeCookieOrigin(targetUrl) ?? u.origin,
      path: cookiePath,
      name,
      value,
      expiresAtMs,
    },
    deleteIt,
  };
}

function pathMatches(reqPath: string, cookiePath: string): boolean {
  if (cookiePath === '/') return true;
  if (reqPath === cookiePath) return true;
  if (!reqPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith('/')) return true;
  return reqPath.charAt(cookiePath.length) === '/';
}

function parseCookieHeaderNames(header: string | undefined): Set<string> {
  const names = new Set<string>();
  if (!header) return names;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      if (k) names.add(k);
    }
  }
  return names;
}

/**
 * In-memory + optionally disk-persisted cookie jar backing cross-site plugin iframes
 * (e.g. plain HTTP LAN origins where Chromium rejects SameSite=None; Secure cookies).
 */
export class PluginSessionCookieJar {
  private readonly filePath?: string;
  private readonly entries = new Map<string, StoredCookieEntry>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: { filePath?: string } = {}) {
    this.filePath = opts.filePath;
  }

  private keyFor(origin: string, cookiePath: string, name: string): string {
    return `${origin}|${cookiePath}|${name}`;
  }

  private pruneExpired(now = Date.now()): boolean {
    let changed = false;
    for (const [k, entry] of this.entries.entries()) {
      if (entry.expiresAtMs !== null && entry.expiresAtMs <= now) {
        this.entries.delete(k);
        changed = true;
      }
    }
    return changed;
  }

  private loadFromRaw(raw: string): void {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const c = item as Partial<StoredCookieEntry>;
        if (
          typeof c.origin === 'string' &&
          typeof c.path === 'string' &&
          typeof c.name === 'string' &&
          typeof c.value === 'string' &&
          (c.expiresAtMs === null || typeof c.expiresAtMs === 'number')
        ) {
          if (c.expiresAtMs !== null && c.expiresAtMs <= now) continue;
          this.entries.set(this.keyFor(c.origin, c.path, c.name), {
            origin: c.origin,
            path: c.path,
            name: c.name,
            value: c.value,
            expiresAtMs: c.expiresAtMs,
          });
        }
      }
    } catch {
      // ignore malformed cookie file
    }
  }

  loadSync(): void {
    if (!this.filePath) return;
    try {
      this.loadFromRaw(fsSync.readFileSync(this.filePath, 'utf8'));
    } catch {
      // ignore missing file
    }
  }

  async load(): Promise<void> {
    if (!this.filePath) return;
    try {
      this.loadFromRaw(await fs.readFile(this.filePath, 'utf8'));
    } catch {
      // ignore missing file
    }
  }

  private schedulePersist(): void {
    if (!this.filePath) return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persistNow();
    }, 150);
    this.persistTimer.unref?.();
  }

  async persistNow(): Promise<void> {
    if (!this.filePath) return;
    this.pruneExpired();
    const persistent = [...this.entries.values()].filter((e) => e.expiresAtMs !== null);
    try {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
      await fs.writeFile(tmp, JSON.stringify(persistent), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, this.filePath);
    } catch {
      // ignore disk write failures
    }
  }

  captureSetCookieHeaders(targetUrl: string, setCookieHeaders: readonly string[]): void {
    let dirtyPersistent = false;
    for (const raw of setCookieHeaders) {
      const parsed = parseSetCookie(raw, targetUrl);
      if (!parsed) continue;
      const key = this.keyFor(parsed.entry.origin, parsed.entry.path, parsed.entry.name);
      if (parsed.deleteIt) {
        const prev = this.entries.get(key);
        this.entries.delete(key);
        if (prev?.expiresAtMs !== null && prev !== undefined) dirtyPersistent = true;
      } else {
        const prev = this.entries.get(key);
        this.entries.set(key, parsed.entry);
        if (parsed.entry.expiresAtMs !== null || prev?.expiresAtMs !== null) {
          dirtyPersistent = true;
        }
      }
    }
    if (dirtyPersistent) this.schedulePersist();
  }

  buildMergedCookieHeader(targetUrl: string, existingCookieHeader?: string): string | null {
    let u: URL;
    try {
      u = new URL(targetUrl);
    } catch {
      return null;
    }
    const now = Date.now();
    this.pruneExpired(now);
    const existingNames = parseCookieHeaderNames(existingCookieHeader);
    const toAppend: string[] = [];

    const reqOrigin = normalizeCookieOrigin(targetUrl) ?? u.origin;
    const matching = [...this.entries.values()]
      .filter((e) => e.origin === reqOrigin && pathMatches(u.pathname || '/', e.path))
      .sort((a, b) => b.path.length - a.path.length);

    const addedNames = new Set<string>();
    for (const entry of matching) {
      if (existingNames.has(entry.name) || addedNames.has(entry.name)) continue;
      addedNames.add(entry.name);
      toAppend.push(`${entry.name}=${entry.value}`);
    }
    if (toAppend.length === 0) return null;
    const base = existingCookieHeader?.trim();
    return base ? `${base}; ${toAppend.join('; ')}` : toAppend.join('; ');
  }

  clearOrigin(origin: string): void {
    const normalized = normalizeCookieOrigin(origin) ?? origin;
    let changed = false;
    for (const [k, e] of this.entries.entries()) {
      if (e.origin === normalized) {
        this.entries.delete(k);
        changed = true;
      }
    }
    if (changed) this.schedulePersist();
  }

  clearAll(): void {
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.schedulePersist();
  }
}
