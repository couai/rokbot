import { sanitizeReleaseNotesByLocale } from '@rokbot/protocol';
import type {
  HostUpdatesConfig,
  HostUpdatesPlatformUrls,
  PlatformManifestCacheEntry,
  UpdatePlatformKey,
} from './types.js';

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

export function normalizeUpdatePlatform(raw: string): UpdatePlatformKey | null {
  const s = raw.trim().toLowerCase().replace(/\.json$/i, '');
  if (s === 'android') return 'android';
  if (s === 'ios' || s === 'iphoneos' || s === 'ipad') return 'ios';
  if (s === 'mac' || s === 'macos' || s === 'darwin' || s === 'osx') return 'mac';
  if (s === 'win' || s === 'windows' || s === 'win32') return 'win';
  if (s === 'linux') return 'linux';
  if (s === 'web') return 'web';
  if (s === 'host' || s === 'server' || s === 'host-native') return 'host';
  if (s === 'box' || s === 'box-native' || s === 'sandbox') return 'box';
  return null;
}

function platformUrlOverrideKey(platform: UpdatePlatformKey): keyof HostUpdatesPlatformUrls {
  if (platform === 'mac') return 'macos';
  if (platform === 'win') return 'windows';
  return platform;
}

export function resolveUpstreamUrl(
  cfg: HostUpdatesConfig,
  platform: UpdatePlatformKey,
  trackOverride?: string,
): string {
  const overrideKey = platformUrlOverrideKey(platform);
  const explicit = cfg.platformUrls[overrideKey];
  const base = explicit || `${cfg.upstreamBaseUrl.replace(/\/+$/, '')}/${platform}.json`;
  const track = trackOverride === 'beta' || trackOverride === 'stable' ? trackOverride : cfg.track;
  try {
    const u = new URL(base);
    if (track === 'beta' && !u.searchParams.has('track')) {
      u.searchParams.set('track', 'beta');
    }
    return u.toString();
  } catch {
    return base;
  }
}

export function compareSemver(a: string, b: string): number {
  const clean = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      ?.split('.')
      .map((n) => Number.parseInt(n, 10) || 0) ?? [0, 0, 0];
  const pa = clean(a);
  const pb = clean(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

export function extractManifestSummary(manifest: Record<string, unknown>) {
  const latest =
    manifest.latest && typeof manifest.latest === 'object' && !Array.isArray(manifest.latest)
      ? (manifest.latest as Record<string, unknown>)
      : null;
  const meta = latest ?? manifest;
  const pickStr = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = meta[k] ?? manifest[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return undefined;
  };
  const pickNum = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = meta[k] ?? manifest[k];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
      if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
    }
    return undefined;
  };
  const deltas = Array.isArray(meta.deltas)
    ? meta.deltas
    : Array.isArray(manifest.deltas)
      ? manifest.deltas
      : [];
  const releaseNotesByLocale = sanitizeReleaseNotesByLocale(
    meta.releaseNotesByLocale ?? manifest.releaseNotesByLocale,
  );
  return {
    versionName: pickStr('versionName', 'version'),
    versionCode: pickNum('versionCode'),
    downloadUrl: pickStr('apkUrl', 'fullUrl', 'downloadUrl', 'url', 'latestUrl'),
    releaseNotes: pickStr('releaseNotes', 'notes'),
    releaseNotesZh: pickStr('releaseNotesZh'),
    releaseNotesEn: pickStr('releaseNotesEn'),
    releaseNotesByLocale,
    deltaCount: deltas.length,
    size: pickNum('apkSize', 'size'),
    publishedAt: pickStr('publishedAt', 'pubDate'),
  };
}

export function getManifestSha256(manifest: Record<string, unknown> | null): string | null {
  if (typeof manifest?.sha256 === 'string') return manifest.sha256;
  const latest = manifest?.latest;
  if (!latest || typeof latest !== 'object') return null;
  const sha256 = (latest as Record<string, unknown>).sha256;
  return typeof sha256 === 'string' ? sha256 : null;
}

export async function readManifestEntry(
  platform: UpdatePlatformKey,
  upstreamUrl: string,
  resp: Response,
): Promise<PlatformManifestCacheEntry | null> {
  if (!resp.ok) {
    if (platform === 'box' && resp.status === 404) {
      // Upstream box.json is optional when Box image updates come from OCI registry digests.
      return null;
    }
    throw new Error(`HTTP ${resp.status} from ${upstreamUrl}`);
  }
  const text = await resp.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) {
    throw new Error('upstream manifest exceeded 2MB limit');
  }
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('upstream manifest must be a JSON object');
  }
  const manifest = parsed as Record<string, unknown>;
  const summary = extractManifestSummary(manifest);
  return {
    manifest,
    upstreamUrl,
    fetchedAt: new Date().toISOString(),
    fetchedAtMs: Date.now(),
    etag: resp.headers.get('etag') ?? undefined,
    ...summary,
  };
}

export function versionKeyFor(platform: UpdatePlatformKey, entry: { versionName?: string; versionCode?: number }): string | null {
  if ((platform === 'android' || platform === 'ios') && typeof entry.versionCode === 'number' && entry.versionCode > 0) {
    return `${entry.versionName ?? ''}:${entry.versionCode}`;
  }
  if (entry.versionName) return entry.versionName;
  return null;
}

export function isNewerThanPushed(
  platform: UpdatePlatformKey,
  entry: { versionName?: string; versionCode?: number },
  lastPushed: string | undefined,
): boolean {
  const nextKey = versionKeyFor(platform, entry);
  if (!nextKey) return false;
  if (!lastPushed) return true;
  if (nextKey === lastPushed) return false;
  if (platform === 'android' || platform === 'ios') {
    const prevCode = Number(lastPushed.split(':').pop() ?? '0') || 0;
    const nextCode = entry.versionCode ?? 0;
    if (nextCode > 0 && prevCode > 0) return nextCode > prevCode;
  }
  if (entry.versionName) {
    const prevVer = lastPushed.split(':')[0] ?? lastPushed;
    return compareSemver(entry.versionName, prevVer) > 0;
  }
  return nextKey !== lastPushed;
}
