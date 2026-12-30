import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BUILTIN_PLUGIN_STATIC_ASSETS } from './catalog.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { I18nText, MarketplacePluginItem, PluginCategory } from './types.js';
import { PLUGIN_CATEGORIES } from './types.js';

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const MAX_BUNDLE_FILES = 40;
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;
const REGISTRY_CACHE_TTL_MS = 60_000;
const REGISTRY_TIMEOUT_MS = 8_000;

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const parse = (raw: string) => {
    const clean = String(raw ?? '').trim().replace(/^v/i, '');
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?/.exec(clean);
    if (!m) return null;
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const maxLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const la = pa.pre[i];
    const lb = pb.pre[i];
    if (la === undefined) return -1;
    if (lb === undefined) return 1;
    const na = /^\d+$/.test(la);
    const nb = /^\d+$/.test(lb);
    if (na && nb) {
      const va = Number(la);
      const vb = Number(lb);
      if (va !== vb) return va > vb ? 1 : -1;
    } else if (la !== lb) {
      return la > lb ? 1 : -1;
    }
  }
  return 0;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export interface BundleFileInput {
  path: string;
  encoding?: 'utf8' | 'base64';
  content: string;
}

export interface RemoteRegistryEntry {
  url: string;
  name?: string;
}

export interface RemotePluginBundle {
  manifest: Record<string, unknown>;
  files: BundleFileInput[];
}

export interface RemoteMarketplaceItem extends MarketplacePluginItem {
  source: 'third-party';
  registryUrl: string;
  bundleUrl?: string;
  sha256?: string;
  bundle?: RemotePluginBundle;
}

const registryCache = new Map<string, { fetchedAt: number; items: RemoteMarketplaceItem[] }>();

export function clearRegistryCache(): void {
  registryCache.clear();
}

function isPrivateHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (!host) return true;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (/^(fe80|fc[0-9a-f]{2}|fd[0-9a-f]{2}):/i.test(host)) return true;
  return false;
}

export function validateRegistryUrl(rawUrl: string, allowLocalHttp = false): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('Registry URL is required');
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) {
    throw new Error('Registry URL must not contain credentials');
  }
  const proto = parsed.protocol.toLowerCase();
  if (allowLocalHttp && proto === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return parsed.toString();
  }
  if (proto !== 'https:') {
    throw new Error('Registry URL must use HTTPS');
  }
  if (!allowLocalHttp && isPrivateHost(parsed.hostname)) {
    throw new Error('Private or loopback registry hosts are not allowed');
  }
  return parsed.toString();
}

export function sanitizeRelativePluginPath(rawPath: string): string {
  if (typeof rawPath !== 'string') throw new Error('Invalid plugin file path');
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\') || trimmed.startsWith('/')) {
    throw new Error(`Invalid relative plugin path: ${rawPath}`);
  }
  const parts = trimmed.split('/');
  if (parts.some((p) => p === '..' || p === '')) {
    throw new Error(`Path traversal rejected: ${rawPath}`);
  }
  const normalized = path.posix.normalize(trimmed).replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Path traversal rejected: ${rawPath}`);
  }
  return normalized;
}

export function sanitizeBundleFiles(files: unknown): Array<{ path: string; buf: Buffer }> {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Plugin bundle must contain at least one file');
  }
  if (files.length > MAX_BUNDLE_FILES) {
    throw new Error(`Plugin bundle exceeds ${MAX_BUNDLE_FILES} files`);
  }
  let totalBytes = 0;
  const seen = new Set<string>();
  const out: Array<{ path: string; buf: Buffer }> = [];

  for (const rawFile of files) {
    if (!rawFile || typeof rawFile !== 'object') {
      throw new Error('Invalid bundle file entry');
    }
    const f = rawFile as BundleFileInput;
    const rel = sanitizeRelativePluginPath(f.path);
    if (seen.has(rel)) {
      throw new Error(`Duplicate file path in plugin bundle: ${rel}`);
    }
    seen.add(rel);
    const buf =
      f.encoding === 'base64'
        ? Buffer.from(String(f.content ?? ''), 'base64')
        : Buffer.from(String(f.content ?? ''), 'utf8');
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_BUNDLE_BYTES) {
      throw new Error(`Plugin bundle exceeds ${MAX_BUNDLE_BYTES} bytes`);
    }
    out.push({ path: rel, buf });
  }
  return out;
}

function toI18n(val: unknown, fallback: string): I18nText {
  if (typeof val === 'string' && val.trim()) {
    return { zh: val.trim(), en: val.trim() };
  }
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    const zh = typeof obj.zh === 'string' && obj.zh.trim() ? obj.zh.trim() : '';
    const en = typeof obj.en === 'string' && obj.en.trim() ? obj.en.trim() : '';
    if (zh || en) return { zh: zh || en, en: en || zh };
  }
  return { zh: fallback, en: fallback };
}

function toCategory(val: unknown): PluginCategory {
  const s = typeof val === 'string' ? val.trim().toLowerCase() : '';
  return (PLUGIN_CATEGORIES as readonly string[]).includes(s) ? (s as PluginCategory) : 'productivity';
}

export async function fetchRemoteRegistryItems(
  registries: RemoteRegistryEntry[],
  opts: { fetchImpl?: FetchLike; allowLocalHttp?: boolean } = {},
): Promise<{ items: RemoteMarketplaceItem[]; errors: Array<{ url: string; error: string }> }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const allowLocalHttp = opts.allowLocalHttp === true;
  const items: RemoteMarketplaceItem[] = [];
  const errors: Array<{ url: string; error: string }> = [];

  for (const reg of registries) {
    if (!reg?.url) continue;
    let validUrl: string;
    try {
      validUrl = validateRegistryUrl(reg.url, allowLocalHttp);
    } catch (err) {
      errors.push({ url: reg.url, error: err instanceof Error ? err.message : String(err) });
      continue;
    }

    const cached = registryCache.get(validUrl);
    if (cached && Date.now() - cached.fetchedAt < REGISTRY_CACHE_TTL_MS) {
      items.push(...cached.items);
      continue;
    }

    try {
      const res = await fetchImpl(validUrl, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { plugins?: unknown[] };
      const rawList = Array.isArray(body?.plugins) ? body.plugins : [];
      const parsed: RemoteMarketplaceItem[] = [];
      for (const raw of rawList) {
        if (!raw || typeof raw !== 'object') continue;
        const entry = raw as Record<string, unknown>;
        const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
        if (!PLUGIN_ID_RE.test(id)) continue;
        parsed.push({
          id,
          name: toI18n(entry.name, id),
          description: toI18n(entry.description, ''),
          version: typeof entry.version === 'string' && entry.version.trim() ? entry.version.trim() : '1.0.0',
          author: typeof entry.author === 'string' && entry.author.trim() ? entry.author.trim() : 'Community',
          icon: typeof entry.icon === 'string' && entry.icon.trim() ? entry.icon.trim() : 'puzzle',
          category: toCategory(entry.category),
          builtin: false,
          installed: false,
          enabled: false,
          experimental: entry.experimental === true,
          permissions: Array.isArray(entry.permissions) ? entry.permissions.map(String) : [],
          config: {},
          configSchema: [],
          hasUi: Boolean(entry.hasUi || entry.ui),
          tools: [],
          slashCommands: [],
          slots: [],
          themeTokens: {},
          source: 'third-party',
          registryUrl: validUrl,
          ...(typeof entry.bundleUrl === 'string' ? { bundleUrl: entry.bundleUrl } : {}),
          ...(typeof entry.sha256 === 'string' ? { sha256: entry.sha256 } : {}),
          ...(entry.bundle && typeof entry.bundle === 'object'
            ? { bundle: entry.bundle as RemotePluginBundle }
            : {}),
        });
      }
      registryCache.set(validUrl, { fetchedAt: Date.now(), items: parsed });
      items.push(...parsed);
    } catch (err) {
      errors.push({ url: validUrl, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { items, errors };
}

export async function fetchAndVerifyRemoteBundle(opts: {
  bundleUrl: string;
  expectedSha256?: string;
  fetchImpl?: FetchLike;
  allowLocalHttp?: boolean;
}): Promise<RemotePluginBundle> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const validUrl = validateRegistryUrl(opts.bundleUrl, opts.allowLocalHttp === true);
  const res = await fetchImpl(validUrl, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Failed to fetch plugin bundle (HTTP ${res.status})`);
  const rawText = await res.text();
  if (rawText.length > MAX_BUNDLE_BYTES * 2) {
    throw new Error('Plugin bundle response exceeds maximum allowed size');
  }
  if (opts.expectedSha256) {
    const digest = createHash('sha256').update(rawText).digest('hex').toLowerCase();
    if (digest !== opts.expectedSha256.trim().toLowerCase()) {
      throw new Error('Plugin bundle SHA-256 mismatch');
    }
  }
  const parsed = JSON.parse(rawText) as Partial<RemotePluginBundle>;
  if (!parsed?.manifest || typeof parsed.manifest !== 'object' || !Array.isArray(parsed.files)) {
    throw new Error('Invalid plugin bundle payload');
  }
  return { manifest: parsed.manifest, files: parsed.files };
}

export function pluginInstallDir(dataDir: string, pluginId: string): string {
  const cleanId = pluginId.trim().toLowerCase();
  if (!PLUGIN_ID_RE.test(cleanId)) {
    throw new Error(`Invalid plugin id: ${pluginId}`);
  }
  return path.join(dataDir, 'plugins', cleanId);
}

export async function installBundleToDisk(opts: {
  dataDir: string;
  pluginId: string;
  manifest: Record<string, unknown>;
  files: unknown;
  registryUrl?: string | null;
}): Promise<{ dir: string; fileCount: number }> {
  const sanitized = sanitizeBundleFiles(opts.files);
  const root = path.join(opts.dataDir, 'plugins');
  const targetDir = pluginInstallDir(opts.dataDir, opts.pluginId);
  const stageDir = path.join(root, `.staging-${opts.pluginId}-${Date.now()}`);

  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(stageDir, { recursive: true });
  try {
    for (const file of sanitized) {
      const dest = path.join(stageDir, file.path);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, file.buf);
    }
    await fs.writeFile(path.join(stageDir, 'rokbot-plugin.json'), JSON.stringify(opts.manifest, null, 2));
    await fs.writeFile(
      path.join(stageDir, '.install-meta.json'),
      JSON.stringify(
        {
          id: opts.pluginId,
          source: 'third-party',
          registryUrl: opts.registryUrl ?? null,
          installedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
    await fs.rm(targetDir, { recursive: true, force: true });
    await fs.rename(stageDir, targetDir);
    return { dir: targetDir, fileCount: sanitized.length };
  } catch (err) {
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export async function removePluginFromDisk(dataDir: string, pluginId: string): Promise<void> {
  if (!PLUGIN_ID_RE.test(pluginId.trim().toLowerCase())) return;
  const targetDir = pluginInstallDir(dataDir, pluginId);
  await fs.rm(targetDir, { recursive: true, force: true }).catch(() => {});
}

export async function readInstalledPluginStaticAsset(opts: {
  dataDir: string;
  pluginId: string;
  requestedPath: string;
}): Promise<{ data: Buffer; contentType: string } | null> {
  const cleanPluginId = opts.pluginId.trim().toLowerCase();
  if (!PLUGIN_ID_RE.test(cleanPluginId)) return null;
  const dir = pluginInstallDir(opts.dataDir, cleanPluginId);
  const cleanReq = opts.requestedPath.split('?')[0] || '/';
  const fallbackBuiltin = (entryName = 'index.html'): { data: Buffer; contentType: string } | null => {
    const assets = BUILTIN_PLUGIN_STATIC_ASSETS[cleanPluginId];
    if (!assets) return null;
    const rawRel = cleanReq === '/' || cleanReq === '' ? entryName : cleanReq.replace(/^\/+/, '');
    try {
      const safeRel = sanitizeRelativePluginPath(rawRel);
      const hit = assets[safeRel];
      if (!hit) return null;
      return { data: Buffer.from(hit.content, 'utf8'), contentType: hit.contentType };
    } catch {
      return null;
    }
  };
  let manifestUiEntry = 'ui/index.html';
  try {
    const raw = JSON.parse(await fs.readFile(path.join(dir, 'rokbot-plugin.json'), 'utf8')) as {
      ui?: { entry?: string };
    };
    if (typeof raw?.ui?.entry === 'string' && raw.ui.entry.trim()) {
      manifestUiEntry = sanitizeRelativePluginPath(raw.ui.entry);
    }
  } catch {
    return fallbackBuiltin();
  }

  const uiDirRel = path.posix.dirname(manifestUiEntry);
  const uiBase = uiDirRel === '.' ? dir : path.resolve(dir, uiDirRel);
  const rawAsset =
    cleanReq === '/' || cleanReq === ''
      ? path.posix.basename(manifestUiEntry)
      : cleanReq.replace(/^\/+/, '');
  try {
    const relAsset = sanitizeRelativePluginPath(rawAsset);
    const realUiBase = await fs.realpath(uiBase);
    const candidate = path.resolve(realUiBase, relAsset);
    const realCandidate = await fs.realpath(candidate);
    const relCheck = path.relative(realUiBase, realCandidate);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error('Asset escapes plugin ui directory');
    }
    const st = await fs.stat(realCandidate);
    if (!st.isFile() || st.size > MAX_BUNDLE_BYTES) return null;
    const ext = path.extname(realCandidate).toLowerCase();
    return {
      data: await fs.readFile(realCandidate),
      contentType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
    };
  } catch {
    return fallbackBuiltin(path.posix.basename(manifestUiEntry));
  }
}
