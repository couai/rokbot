import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import type { IncomingMessage, ServerResponse } from 'node:http';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  normalizeLocaleCode,
  resolveLocalizedReleaseNotes,
  sanitizeReleaseNotesByLocale,
  type LocalizedReleaseNotesSource,
} from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { PushDispatcher } from '../notifications/push.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, forbidden, HttpError } from '../util/http.js';
import { fetchWithTransientRetry } from '../util/fetch-retry.js';
import { uuid } from '../util/ids.js';
import { isBlockedIp, type DnsLookupFn } from './link-preview.js';

export const DEFAULT_UPDATES_UPSTREAM_URL = 'https://updates.rokbot.cosfoc.com';
export const DEFAULT_UPDATES_CHECK_INTERVAL_MIN = 30;
const MANIFEST_CACHE_TTL_MS = 60_000;
const MANIFEST_FETCH_TIMEOUT_MS = 15_000;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_PROXY_BYTES = 512 * 1024 * 1024;
const MAX_WEB_UPDATE_BYTES = 128 * 1024 * 1024;
const MAX_WEB_EXTRACTED_BYTES = 256 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const INITIAL_POLL_DELAY_MS = 5_000;
const WEB_DIST_ACTIVE_DIRNAME = 'web-dist-active';
const WEB_DIST_VERSION_FILE = '.rokbot-web-version.json';
export const HOST_DIST_ACTIVE_DIRNAME = 'host-dist-active';
export const HOST_DIST_META_FILE = '.rokbot-host-active.json';

function parseOctal(buf: Buffer): number {
  const str = buf.toString('ascii').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  return Number.parseInt(str, 8) || 0;
}

function parsePaxPath(buf: Buffer): string | null {
  const text = buf.toString('utf8');
  let pos = 0;
  while (pos < text.length) {
    const sp = text.indexOf(' ', pos);
    if (sp < 0) break;
    const len = Number.parseInt(text.slice(pos, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = text.slice(sp + 1, pos + len).replace(/\n$/, '');
    if (rec.startsWith('path=')) {
      return rec.slice(5);
    }
    pos += len;
  }
  return null;
}

function validateSafeTarRelPath(rawName: string): string {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized === '.') return '';
  if (normalized.includes('\0')) throw badRequest('web update archive contains null byte in path');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw badRequest(`web update archive contains absolute path: ${rawName}`);
  }
  const parts = normalized.split('/').filter((p) => p.length > 0);
  for (const part of parts) {
    if (part === '..' || part === '.') {
      throw badRequest(`web update archive contains invalid path segment: ${rawName}`);
    }
  }
  return parts.join('/');
}

function extractSafeTarGz(tarGzBuf: Buffer, destDir: string): void {
  let tar: Buffer;
  try {
    tar = zlib.gunzipSync(tarGzBuf, { maxOutputLength: MAX_WEB_EXTRACTED_BYTES });
  } catch (err) {
    throw badRequest(`invalid web update gzip archive: ${err instanceof Error ? err.message : String(err)}`);
  }

  fs.mkdirSync(destDir, { recursive: true });
  const resolvedDest = path.resolve(destDir);
  let offset = 0;
  let totalExtracted = 0;
  let gnuLongName: string | null = null;
  let paxPath: string | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const size = parseOctal(header.subarray(124, 136));
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]!);
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const dataEnd = offset + size;
    const paddedEnd = offset + Math.ceil(size / 512) * 512;
    if (size < 0 || dataEnd > tar.length || paddedEnd > tar.length) {
      throw badRequest('truncated web update tar archive');
    }
    const body = tar.subarray(offset, dataEnd);
    offset = paddedEnd;

    if (typeFlag === 'L') {
      gnuLongName = body.toString('utf8').replace(/\0.*$/, '');
      continue;
    }
    if (typeFlag === 'x') {
      paxPath = parsePaxPath(body);
      continue;
    }
    if (typeFlag === 'g' || typeFlag === 'X') {
      continue;
    }

    const fullRaw = paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    paxPath = null;
    gnuLongName = null;

    if (typeFlag === '1' || typeFlag === '2' || typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      throw badRequest(`web update archive contains disallowed entry type: ${typeFlag}`);
    }

    const rel = validateSafeTarRelPath(fullRaw);
    if (!rel) continue;
    const targetPath = path.resolve(resolvedDest, rel);
    if (targetPath !== resolvedDest && !targetPath.startsWith(resolvedDest + path.sep)) {
      throw badRequest(`web update archive path escapes destination: ${fullRaw}`);
    }

    if (typeFlag === '5') {
      fs.mkdirSync(targetPath, { recursive: true });
      continue;
    }
    if (typeFlag !== '0') continue;

    totalExtracted += body.length;
    if (totalExtracted > MAX_WEB_EXTRACTED_BYTES) {
      throw new HttpError(413, 'extracted web update exceeds size limit');
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, body);
  }
}

function findExtractedWebRoot(stagingDir: string): string | null {
  if (fs.existsSync(path.join(stagingDir, 'index.html'))) {
    return stagingDir;
  }
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'));
  if (dirs.length === 1) {
    const candidate = path.join(stagingDir, dirs[0]!.name);
    if (fs.existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  for (const d of dirs) {
    const candidate = path.join(stagingDir, d.name);
    if (fs.existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return null;
}

export interface ApplyWebUpdateResult {
  ok: true;
  version: string;
  previousVersion: string | null;
  appliedAt: string;
  downloadUrl: string;
  sha256?: string;
}

export interface ApplyHostUpdateResult {
  ok: true;
  version: string;
  previousVersion: string | null;
  appliedAt: string;
  downloadUrl: string;
  installDir: string;
  activeHostDir: string;
  activeScriptPath: string;
  webUpdated: boolean;
  restarting: boolean;
  seamless: true;
  sha256?: string;
}

export type UpdateTrack = 'stable' | 'beta';
export type UpdatePlatformKey = 'android' | 'ios' | 'mac' | 'win' | 'linux' | 'web' | 'host' | 'box';

export interface HostUpdatesPlatformUrls {
  android?: string;
  ios?: string;
  macos?: string;
  windows?: string;
  linux?: string;
  web?: string;
  host?: string;
  box?: string;
}

export interface HostUpdatesConfig {
  enabled: boolean;
  upstreamBaseUrl: string;
  track: UpdateTrack;
  autoCheckEnabled: boolean;
  autoCheckIntervalMinutes: number;
  autoPushEnabled: boolean;
  allowProxyDownload: boolean;
  platformUrls: HostUpdatesPlatformUrls;
  updatedAt: string;
}

export interface PlatformManifestCacheEntry {
  manifest: Record<string, unknown>;
  upstreamUrl: string;
  fetchedAt: string;
  fetchedAtMs: number;
  etag?: string;
  lastError?: string;
  versionName?: string;
  versionCode?: number;
  downloadUrl?: string;
  releaseNotes?: string;
  releaseNotesZh?: string;
  releaseNotesEn?: string;
  releaseNotesByLocale?: Record<string, string>;
  deltaCount?: number;
  size?: number;
  publishedAt?: string;
}

interface PersistedUpdatesState {
  cache: Partial<Record<UpdatePlatformKey, PlatformManifestCacheEntry>>;
  lastPushedVersionByPlatform: Partial<Record<UpdatePlatformKey, string>>;
  lastSyncedAt?: string;
  lastHostUpdate?: { version: string; previousVersion: string | null; appliedAt: string };
}

export interface PlatformManifestStatus {
  platform: UpdatePlatformKey;
  upstreamUrl: string;
  fetchedAt: string | null;
  lastError: string | null;
  versionName: string | null;
  versionCode: number | null;
  downloadUrl: string | null;
  releaseNotes: string | null;
  releaseNotesZh: string | null;
  releaseNotesEn: string | null;
  releaseNotesByLocale: Record<string, string> | null;
  deltaCount: number;
  size: number | null;
  publishedAt: string | null;
  lastPushedVersion: string | null;
}

export interface HostUpdatesStatus {
  enabled: boolean;
  upstreamBaseUrl: string;
  track: UpdateTrack;
  lastSyncedAt: string | null;
  platforms: Record<UpdatePlatformKey, PlatformManifestStatus>;
}

export interface SyncPlatformResult {
  platform: UpdatePlatformKey;
  ok: boolean;
  upstreamUrl: string;
  versionName: string | null;
  versionCode: number | null;
  isNewVersion: boolean;
  notified: boolean;
  stale?: boolean;
  error?: string;
}

export const DEFAULT_UPDATES_CONFIG: HostUpdatesConfig = {
  enabled: true,
  upstreamBaseUrl: process.env.ROKBOT_UPDATES_URL?.trim().replace(/\/+$/, '') || DEFAULT_UPDATES_UPSTREAM_URL,
  track: 'stable',
  autoCheckEnabled: true,
  autoCheckIntervalMinutes: DEFAULT_UPDATES_CHECK_INTERVAL_MIN,
  autoPushEnabled: true,
  allowProxyDownload: true,
  platformUrls: {},
  updatedAt: new Date(0).toISOString(),
};

const ALL_PLATFORMS: UpdatePlatformKey[] = ['android', 'ios', 'mac', 'win', 'linux', 'web', 'host', 'box'];
const DEFAULT_SYNC_PLATFORMS: UpdatePlatformKey[] = ['android', 'ios', 'mac', 'win', 'web', 'host', 'box'];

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

function clampIntervalMinutes(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(5, Math.min(1440, Math.round(n)));
}

function compareSemver(a: string, b: string): number {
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

function isPrivateHostnameLiteral(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (net.isIP(h) !== 0) {
    return isBlockedIp(h);
  }
  return false;
}

function defaultDnsLookup(hostname: string): Promise<Array<{ address: string; family: number }>> {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function extractManifestSummary(manifest: Record<string, unknown>) {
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

function updatePlatformLabel(platform: UpdatePlatformKey): string {
  switch (platform) {
    case 'android':
      return 'Android';
    case 'ios':
      return 'iOS';
    case 'mac':
      return 'macOS';
    case 'win':
      return 'Windows';
    case 'linux':
      return 'Linux';
    case 'web':
      return 'Web';
    case 'host':
      return 'Host';
    case 'box':
      return 'Box';
  }
}

export function formatLocalizedUpdateNotification(params: {
  platform: UpdatePlatformKey;
  versionName: string;
  deltaCount: number;
  summary: LocalizedReleaseNotesSource;
  locale?: string | null;
}): { title: string; body: string; releaseNotes: string } {
  const code = normalizeLocaleCode(params.locale);
  const label = updatePlatformLabel(params.platform);
  const ver = params.versionName;
  const hasMobileDelta =
    (params.platform === 'android' || params.platform === 'ios') && params.deltaCount > 0;

  let title: string;
  let fallbackBody: string;
  switch (code) {
    case 'zh-CN':
      title = `发现 RokBot ${label} 新版本 v${ver}`;
      fallbackBody = hasMobileDelta
        ? '支持 RBDELTA1 增量更新，点击查看并下载安装。'
        : '点击查看更新详情并升级。';
      break;
    case 'zh-TW':
      title = `發現 RokBot ${label} 新版本 v${ver}`;
      fallbackBody = hasMobileDelta
        ? '支援 RBDELTA1 增量更新，點擊查看並下載安裝。'
        : '點擊查看更新詳情並升級。';
      break;
    case 'ja':
      title = `RokBot ${label} v${ver} が利用可能です`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1 差分アップデートに対応。タップして詳細を確認しインストールしてください。'
        : 'タップして更新内容を確認しアップグレードしてください。';
      break;
    case 'ko':
      title = `RokBot ${label} v${ver} 업데이트 가능`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1 증분 업데이트를 지원합니다. 탭하여 확인하고 설치하세요.'
        : '탭하여 업데이트 내용을 확인하고 업그레이드하세요.';
      break;
    case 'fr':
      title = `RokBot ${label} v${ver} disponible`;
      fallbackBody = hasMobileDelta
        ? 'Mise à jour différentielle RBDELTA1 disponible. Appuyez pour installer.'
        : 'Appuyez pour voir les notes de version et mettre à jour.';
      break;
    case 'de':
      title = `RokBot ${label} v${ver} verfügbar`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1-Delta-Update verfügbar. Tippen zum Anzeigen und Installieren.'
        : 'Tippen, um die Versionshinweise anzuzeigen und zu aktualisieren.';
      break;
    case 'es':
      title = `RokBot ${label} v${ver} disponible`;
      fallbackBody = hasMobileDelta
        ? 'Actualización incremental RBDELTA1 disponible. Toca para instalar.'
        : 'Toca para ver las novedades y actualizar.';
      break;
    case 'pt':
    case 'pt-PT':
      title = `RokBot ${label} v${ver} disponível`;
      fallbackBody = hasMobileDelta
        ? 'Atualização incremental RBDELTA1 disponível. Toque para instalar.'
        : 'Toque para ver as novidades e atualizar.';
      break;
    case 'ru':
      title = `Доступна версия RokBot ${label} v${ver}`;
      fallbackBody = hasMobileDelta
        ? 'Доступно инкрементальное обновление RBDELTA1. Нажмите для установки.'
        : 'Нажмите, чтобы посмотреть изменения и обновиться.';
      break;
    case 'it':
      title = `RokBot ${label} v${ver} disponibile`;
      fallbackBody = hasMobileDelta
        ? 'Aggiornamento incrementale RBDELTA1 disponibile. Tocca per installare.'
        : 'Tocca per vedere le novità e aggiornare.';
      break;
    case 'vi':
      title = `Có bản cập nhật RokBot ${label} v${ver}`;
      fallbackBody = hasMobileDelta
        ? 'Hỗ trợ cập nhật gia tăng RBDELTA1. Nhấn để xem và cài đặt.'
        : 'Nhấn để xem chi tiết cập nhật và nâng cấp.';
      break;
    case 'th':
      title = `มี RokBot ${label} v${ver} ให้ใช้งานแล้ว`;
      fallbackBody = hasMobileDelta
        ? 'รองรับการอัปเดตแบบ RBDELTA1 แตะเพื่อดูและติดตั้ง'
        : 'แตะเพื่อดูรายละเอียดและอัปเดต';
      break;
    case 'id':
      title = `RokBot ${label} v${ver} tersedia`;
      fallbackBody = hasMobileDelta
        ? 'Pembaruan delta RBDELTA1 tersedia. Ketuk untuk memasang.'
        : 'Ketuk untuk melihat catatan rilis dan memperbarui.';
      break;
    case 'tr':
      title = `RokBot ${label} v${ver} hazır`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1 artımlı güncellemesi mevcut. Yüklemek için dokunun.'
        : 'Sürüm notlarını görmek ve güncellemek için dokunun.';
      break;
    case 'ar':
      title = `يتوفر RokBot ${label} v${ver}`;
      fallbackBody = hasMobileDelta
        ? 'يتوفر تحديث RBDELTA1 التفاضلي. اضغط للعرض والتثبيت.'
        : 'اضغط لعرض ملاحظات الإصدار والتحديث.';
      break;
    case 'hi':
      title = `RokBot ${label} v${ver} उपलब्ध है`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1 डेल्टा अपडेट उपलब्ध है। देखने और इंस्टॉल करने के लिए टैप करें।'
        : 'अपडेट विवरण देखने और अपग्रेड करने के लिए टैप करें।';
      break;
    case 'nl':
      title = `RokBot ${label} v${ver} beschikbaar`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1-delta-update beschikbaar. Tik om te installeren.'
        : 'Tik om de releaseopmerkingen te bekijken en bij te werken.';
      break;
    case 'pl':
      title = `Dostępna wersja RokBot ${label} v${ver}`;
      fallbackBody = hasMobileDelta
        ? 'Dostępna aktualizacja przyrostowa RBDELTA1. Dotknij, aby zainstalować.'
        : 'Dotknij, aby zobaczyć zmiany i zaktualizować.';
      break;
    case 'uk':
      title = `Доступна версія RokBot ${label} v${ver}`;
      fallbackBody = hasMobileDelta
        ? 'Доступне інкрементальне оновлення RBDELTA1. Натисніть для встановлення.'
        : 'Натисніть, щоб переглянути зміни та оновитися.';
      break;
    default:
      title = `RokBot ${label} v${ver} Available`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1 delta update available. Tap to view and install.'
        : 'Tap to view release notes and update.';
      break;
  }

  const releaseNotes = resolveLocalizedReleaseNotes(params.summary, code);
  const body = (releaseNotes ? releaseNotes.slice(0, 160) : '') || fallbackBody;
  return { title, body, releaseNotes };
}

function versionKeyFor(platform: UpdatePlatformKey, entry: { versionName?: string; versionCode?: number }): string | null {
  if ((platform === 'android' || platform === 'ios') && typeof entry.versionCode === 'number' && entry.versionCode > 0) {
    return `${entry.versionName ?? ''}:${entry.versionCode}`;
  }
  if (entry.versionName) return entry.versionName;
  return null;
}

function isNewerThanPushed(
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

export class HostUpdatesService {
  private readonly allowPrivateUpstream: boolean;
  private readonly dataDir?: string;
  private readonly fetchImpl: FetchLike;
  private readonly lookupFn: DnsLookupFn;
  private readonly memCache = new Map<UpdatePlatformKey, PlatformManifestCacheEntry>();
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private syncInFlight: Promise<SyncPlatformResult[]> | null = null;
  private webApplyInFlight: Promise<ApplyWebUpdateResult> | null = null;
  private hostApplyInFlight: Promise<ApplyHostUpdateResult> | null = null;

  constructor(
    private readonly db: HostDatabase,
    private readonly bus: EventBus,
    private readonly opts: {
      dataDir?: string;
      push?: PushDispatcher;
      fetchImpl?: FetchLike;
      lookupFn?: DnsLookupFn;
      allowPrivateUpstream?: boolean;
      onHostUpdatedRestart?: (info: {
        version: string;
        previousVersion: string | null;
        installDir: string;
        activeScriptPath?: string;
      }) => void;
    } = {},
  ) {
    this.dataDir = opts.dataDir;
    this.allowPrivateUpstream =
      opts.allowPrivateUpstream ?? process.env.ROKBOT_ALLOW_LOCAL_UPDATES === '1';
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as FetchLike);
    this.lookupFn = opts.lookupFn ?? defaultDnsLookup;
    const persisted = this.loadState();
    for (const [k, v] of Object.entries(persisted.cache)) {
      const p = normalizeUpdatePlatform(k);
      if (p && v) this.memCache.set(p, v);
    }
  }

  private loadState(): PersistedUpdatesState {
    const raw = this.db.getJsonScope<Partial<PersistedUpdatesState>>('host_updates_state', {});
    return {
      cache: raw && typeof raw.cache === 'object' && raw.cache ? raw.cache : {},
      lastPushedVersionByPlatform:
        raw && typeof raw.lastPushedVersionByPlatform === 'object' && raw.lastPushedVersionByPlatform
          ? raw.lastPushedVersionByPlatform
          : {},
      lastSyncedAt: typeof raw?.lastSyncedAt === 'string' ? raw.lastSyncedAt : undefined,
    };
  }

  private saveState(state: PersistedUpdatesState): void {
    this.db.setJsonScope('host_updates_state', state);
  }

  getConfig(): HostUpdatesConfig {
    const raw = this.db.getJsonScope<Partial<HostUpdatesConfig>>('host_updates_config', {});
    const defaultBase =
      process.env.ROKBOT_UPDATES_URL?.trim().replace(/\/+$/, '') || DEFAULT_UPDATES_UPSTREAM_URL;
    const upstreamBaseUrl =
      typeof raw.upstreamBaseUrl === 'string' && raw.upstreamBaseUrl.trim()
        ? raw.upstreamBaseUrl.trim().replace(/\/+$/, '')
        : defaultBase;
    const rawUrls =
      raw.platformUrls && typeof raw.platformUrls === 'object' ? raw.platformUrls : {};
    const platformUrls: HostUpdatesPlatformUrls = {};
    for (const k of ['android', 'ios', 'macos', 'windows', 'linux', 'web', 'host', 'box'] as const) {
      const v = rawUrls[k];
      if (typeof v === 'string' && v.trim()) platformUrls[k] = v.trim();
    }
    return {
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
      upstreamBaseUrl,
      track: raw.track === 'beta' ? 'beta' : 'stable',
      autoCheckEnabled: typeof raw.autoCheckEnabled === 'boolean' ? raw.autoCheckEnabled : true,
      autoCheckIntervalMinutes: clampIntervalMinutes(
        raw.autoCheckIntervalMinutes,
        DEFAULT_UPDATES_CHECK_INTERVAL_MIN,
      ),
      autoPushEnabled: typeof raw.autoPushEnabled === 'boolean' ? raw.autoPushEnabled : true,
      allowProxyDownload:
        typeof raw.allowProxyDownload === 'boolean' ? raw.allowProxyDownload : true,
      platformUrls,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : DEFAULT_UPDATES_CONFIG.updatedAt,
    };
  }

  private assertValidUrl(rawUrl: string, fieldName: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw badRequest(`${fieldName} must be a valid http/https URL`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw badRequest(`${fieldName} must use http or https protocol`);
    }
    if (!this.allowPrivateUpstream && isPrivateHostnameLiteral(parsed.hostname)) {
      throw forbidden(`${fieldName} cannot point to a private or loopback host`);
    }
    return parsed;
  }

  updateConfig(patch: Record<string, unknown>): HostUpdatesConfig {
    const current = this.getConfig();
    let upstreamBaseUrl = current.upstreamBaseUrl;
    if (patch.upstreamBaseUrl !== undefined) {
      const raw = String(patch.upstreamBaseUrl ?? '').trim().replace(/\/+$/, '');
      if (!raw) throw badRequest('upstreamBaseUrl cannot be empty');
      this.assertValidUrl(raw, 'upstreamBaseUrl');
      upstreamBaseUrl = raw;
    }

    const platformUrls: HostUpdatesPlatformUrls = { ...current.platformUrls };
    if (patch.platformUrls && typeof patch.platformUrls === 'object' && !Array.isArray(patch.platformUrls)) {
      const incoming = patch.platformUrls as Record<string, unknown>;
      for (const k of ['android', 'ios', 'macos', 'windows', 'linux', 'web', 'host', 'box'] as const) {
        if (!(k in incoming)) continue;
        const val = typeof incoming[k] === 'string' ? (incoming[k] as string).trim() : '';
        if (!val) {
          delete platformUrls[k];
        } else {
          this.assertValidUrl(val, `platformUrls.${k}`);
          platformUrls[k] = val;
        }
      }
    }

    const next: HostUpdatesConfig = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
      upstreamBaseUrl,
      track: patch.track === 'beta' || patch.track === 'stable' ? patch.track : current.track,
      autoCheckEnabled:
        typeof patch.autoCheckEnabled === 'boolean'
          ? patch.autoCheckEnabled
          : current.autoCheckEnabled,
      autoCheckIntervalMinutes:
        patch.autoCheckIntervalMinutes !== undefined
          ? clampIntervalMinutes(patch.autoCheckIntervalMinutes, current.autoCheckIntervalMinutes)
          : current.autoCheckIntervalMinutes,
      autoPushEnabled:
        typeof patch.autoPushEnabled === 'boolean' ? patch.autoPushEnabled : current.autoPushEnabled,
      allowProxyDownload:
        typeof patch.allowProxyDownload === 'boolean'
          ? patch.allowProxyDownload
          : current.allowProxyDownload,
      platformUrls,
      updatedAt: new Date().toISOString(),
    };

    const upstreamChanged =
      next.upstreamBaseUrl !== current.upstreamBaseUrl ||
      JSON.stringify(next.platformUrls) !== JSON.stringify(current.platformUrls) ||
      next.track !== current.track;

    this.db.setJsonScope('host_updates_config', next);
    if (upstreamChanged) {
      this.memCache.clear();
    }
    this.restartPoller();
    this.bus.publish('host-settings', { fields: ['updates'] });
    return next;
  }

  resolveUpstreamUrl(platform: UpdatePlatformKey, trackOverride?: string): string {
    const cfg = this.getConfig();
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

  getStatus(): HostUpdatesStatus {
    const cfg = this.getConfig();
    const state = this.loadState();
    const platforms = {} as Record<UpdatePlatformKey, PlatformManifestStatus>;
    for (const p of ALL_PLATFORMS) {
      const cached = this.memCache.get(p) ?? state.cache[p];
      platforms[p] = {
        platform: p,
        upstreamUrl: this.resolveUpstreamUrl(p),
        fetchedAt: cached?.fetchedAt ?? null,
        lastError: cached?.lastError ?? null,
        versionName: cached?.versionName ?? null,
        versionCode: cached?.versionCode ?? null,
        downloadUrl: cached?.downloadUrl ?? null,
        releaseNotes: cached?.releaseNotes ?? null,
        releaseNotesZh: cached?.releaseNotesZh ?? null,
        releaseNotesEn: cached?.releaseNotesEn ?? null,
        releaseNotesByLocale: cached?.releaseNotesByLocale ?? null,
        deltaCount: cached?.deltaCount ?? 0,
        size: cached?.size ?? null,
        publishedAt: cached?.publishedAt ?? null,
        lastPushedVersion: state.lastPushedVersionByPlatform[p] ?? null,
      };
    }
    return {
      enabled: cfg.enabled,
      upstreamBaseUrl: cfg.upstreamBaseUrl,
      track: cfg.track,
      lastSyncedAt: state.lastSyncedAt ?? null,
      platforms,
    };
  }

  start(): void {
    this.restartPoller(true);
  }

  stop(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private restartPoller(includeInitialDelay = false): void {
    this.stop();
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.autoCheckEnabled) return;
    if (includeInitialDelay) {
      this.initialTimer = setTimeout(() => {
        this.initialTimer = null;
        void this.syncNow({ notify: cfg.autoPushEnabled, respectAutoPushOnly: true }).catch(() => undefined);
      }, INITIAL_POLL_DELAY_MS);
      this.initialTimer.unref?.();
    }
    const intervalMs = cfg.autoCheckIntervalMinutes * 60_000;
    this.pollTimer = setInterval(() => {
      const liveCfg = this.getConfig();
      if (!liveCfg.enabled || !liveCfg.autoCheckEnabled) return;
      void this.syncNow({ notify: liveCfg.autoPushEnabled, respectAutoPushOnly: true }).catch(() => undefined);
    }, intervalMs);
    this.pollTimer.unref?.();
  }

  private async ensureSafeTargetUrl(rawUrl: string, allowConfiguredOrigin = false): Promise<URL> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw badRequest('invalid target url');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw badRequest('only http and https URLs are allowed');
    }
    if (this.allowPrivateUpstream) return parsed;

    const cfg = this.getConfig();
    if (allowConfiguredOrigin) {
      const allowedOrigins = new Set<string>();
      for (const u of [cfg.upstreamBaseUrl, ...Object.values(cfg.platformUrls)]) {
        if (!u) continue;
        try {
          allowedOrigins.add(new URL(u).origin);
        } catch {
          // ignore
        }
      }
      if (allowedOrigins.has(parsed.origin) && !isPrivateHostnameLiteral(parsed.hostname)) {
        return parsed;
      }
    }

    if (isPrivateHostnameLiteral(parsed.hostname)) {
      throw forbidden('blocked private or loopback update URL');
    }
    if (net.isIP(parsed.hostname) === 0) {
      const addrs = await this.lookupFn(parsed.hostname);
      if (!addrs.length || addrs.some((a) => isBlockedIp(a.address))) {
        throw forbidden('blocked update URL resolving to private IP');
      }
    }
    return parsed;
  }

  async getManifest(
    rawPlatform: string,
    opts: { refresh?: boolean; track?: string } = {},
  ): Promise<{ disabled: boolean; stale?: boolean; manifest: Record<string, unknown> }> {
    const platform = normalizeUpdatePlatform(rawPlatform);
    if (!platform) {
      throw new HttpError(404, `unknown update platform: ${rawPlatform}`);
    }
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      return {
        disabled: true,
        manifest: {
          ok: false,
          disabled: true,
          platform,
          ...(platform === 'android' ? { schema: 'rokbot-android-native-update/v1' } : {}),
          reason: 'Updates disabled on Host',
        },
      };
    }

    const upstreamUrl = this.resolveUpstreamUrl(platform, opts.track);
    const cached = this.memCache.get(platform);
    const now = Date.now();
    if (
      !opts.refresh &&
      cached &&
      cached.upstreamUrl === upstreamUrl &&
      now - cached.fetchedAtMs < MANIFEST_CACHE_TTL_MS
    ) {
      return { disabled: false, manifest: cached.manifest };
    }

    try {
      await this.ensureSafeTargetUrl(upstreamUrl, true);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), MANIFEST_FETCH_TIMEOUT_MS);
      let resp: Response;
      try {
        resp = await fetchWithTransientRetry(
          this.fetchImpl,
          upstreamUrl,
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: ctrl.signal,
          },
          { delaysMs: [350, 1000], signal: ctrl.signal, retryOn5xx: true },
        );
      } finally {
        clearTimeout(timer);
      }

      if (!resp.ok) {
        if (platform === 'box' && resp.status === 404) {
          // Upstream box.json is optional when Box image updates come from OCI registry digests.
          const emptyEntry: PlatformManifestCacheEntry = {
            manifest: {},
            upstreamUrl,
            fetchedAt: new Date().toISOString(),
            fetchedAtMs: Date.now(),
          };
          this.memCache.set(platform, emptyEntry);
          const state = this.loadState();
          state.cache[platform] = emptyEntry;
          this.saveState(state);
          return { disabled: false, manifest: {} };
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
      const entry: PlatformManifestCacheEntry = {
        manifest,
        upstreamUrl,
        fetchedAt: new Date().toISOString(),
        fetchedAtMs: Date.now(),
        etag: resp.headers.get('etag') ?? undefined,
        ...summary,
      };
      this.memCache.set(platform, entry);
      const state = this.loadState();
      state.cache[platform] = entry;
      this.saveState(state);
      return { disabled: false, manifest };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (cached) {
        const updated: PlatformManifestCacheEntry = { ...cached, lastError: msg };
        this.memCache.set(platform, updated);
        const state = this.loadState();
        state.cache[platform] = updated;
        this.saveState(state);
        return { disabled: false, stale: true, manifest: cached.manifest };
      }
      const state = this.loadState();
      state.cache[platform] = {
        manifest: {},
        upstreamUrl,
        fetchedAt: state.cache[platform]?.fetchedAt ?? new Date(0).toISOString(),
        fetchedAtMs: 0,
        lastError: msg,
      };
      this.saveState(state);
      throw new HttpError(502, `failed to fetch ${platform} update manifest: ${msg}`);
    }
  }

  async syncNow(opts: {
    notify?: boolean;
    respectAutoPushOnly?: boolean;
    platforms?: string[];
  } = {}): Promise<{ results: SyncPlatformResult[]; notified: boolean; status: HostUpdatesStatus }> {
    const requested: UpdatePlatformKey[] =
      opts.platforms && opts.platforms.length > 0
        ? Array.from(
            new Set(
              opts.platforms
                .map((p) => normalizeUpdatePlatform(p))
                .filter((p): p is UpdatePlatformKey => p !== null),
            ),
          )
        : DEFAULT_SYNC_PLATFORMS;

    if (this.syncInFlight) {
      const prev = await this.syncInFlight;
      return { results: prev, notified: prev.some((r) => r.notified), status: this.getStatus() };
    }

    const work = (async (): Promise<SyncPlatformResult[]> => {
      const cfg = this.getConfig();
      const results: SyncPlatformResult[] = [];
      for (const platform of requested) {
        const upstreamUrl = this.resolveUpstreamUrl(platform);
        try {
          const fetched = await this.getManifest(platform, { refresh: true });
          if (fetched.disabled) {
            results.push({
              platform,
              ok: false,
              upstreamUrl,
              versionName: null,
              versionCode: null,
              isNewVersion: false,
              notified: false,
              error: 'updates disabled',
            });
            continue;
          }
          const summary = extractManifestSummary(fetched.manifest);
          const state = this.loadState();
          const lastPushed = state.lastPushedVersionByPlatform[platform];
          const isNew = isNewerThanPushed(platform, summary, lastPushed);
          const shouldPush =
            !fetched.stale &&
            Boolean(summary.versionName) &&
            (opts.respectAutoPushOnly
              ? cfg.autoPushEnabled && isNew
              : Boolean(opts.notify) && isNew);

          let notified = false;
          if (shouldPush) {
            await this.broadcastUpdateNotification(platform, fetched.manifest, { force: true });
            notified = true;
          }
          results.push({
            platform,
            ok: true,
            upstreamUrl,
            versionName: summary.versionName ?? null,
            versionCode: summary.versionCode ?? null,
            isNewVersion: isNew,
            notified,
            ...(fetched.stale ? { stale: true } : {}),
          });
        } catch (err) {
          results.push({
            platform,
            ok: false,
            upstreamUrl,
            versionName: null,
            versionCode: null,
            isNewVersion: false,
            notified: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const state = this.loadState();
      state.lastSyncedAt = new Date().toISOString();
      this.saveState(state);
      return results;
    })();

    this.syncInFlight = work;
    try {
      const results = await work;
      return { results, notified: results.some((r) => r.notified), status: this.getStatus() };
    } finally {
      this.syncInFlight = null;
    }
  }

  async broadcastUpdateNotification(
    rawPlatform: string,
    manifestOverride?: Record<string, unknown>,
    opts: { force?: boolean; fallbackLocale?: string } = {},
  ): Promise<{ deliveredUsers: number; platforms: UpdatePlatformKey[] }> {
    const targets: UpdatePlatformKey[] =
      rawPlatform.trim().toLowerCase() === 'all'
        ? DEFAULT_SYNC_PLATFORMS
        : (() => {
            const p = normalizeUpdatePlatform(rawPlatform);
            if (!p) throw badRequest(`unknown platform: ${rawPlatform}`);
            return [p];
          })();

    const cfg = this.getConfig();
    const users = this.db.listUsers();
    let deliveredUsers = 0;
    const pushedPlatforms: UpdatePlatformKey[] = [];

    for (const platform of targets) {
      let manifest = manifestOverride;
      if (!manifest) {
        const cached = this.memCache.get(platform);
        if (cached?.manifest && Object.keys(cached.manifest).length > 0) {
          manifest = cached.manifest;
        } else {
          const fetched = await this.getManifest(platform, { refresh: true });
          if (fetched.disabled) continue;
          manifest = fetched.manifest;
        }
      }
      const summary = extractManifestSummary(manifest);
      const versionName = summary.versionName;
      if (!versionName) continue;

      const state = this.loadState();
      if (!opts.force && !isNewerThanPushed(platform, summary, state.lastPushedVersionByPlatform[platform])) {
        continue;
      }

      const checkedAt = new Date().toISOString();
      const eventPayload = {
        platform,
        versionName,
        versionCode: summary.versionCode ?? null,
        downloadUrl: summary.downloadUrl ?? `${cfg.upstreamBaseUrl}/`,
        releaseNotes: summary.releaseNotes ?? '',
        ...(summary.releaseNotesZh ? { releaseNotesZh: summary.releaseNotesZh } : {}),
        ...(summary.releaseNotesEn ? { releaseNotesEn: summary.releaseNotesEn } : {}),
        ...(summary.releaseNotesByLocale ? { releaseNotesByLocale: summary.releaseNotesByLocale } : {}),
        deltaCount: summary.deltaCount ?? 0,
        size: summary.size ?? null,
        publishedAt: summary.publishedAt ?? checkedAt,
        upstreamBaseUrl: cfg.upstreamBaseUrl,
        checkedAt,
      };
      this.bus.publish('app-update', eventPayload);

      const deepLink = 'rokbot://settings/updates';

      for (const user of users) {
        const userLocale = this.db.resolveUserPreferredLocale(user.id, {
          fallbackLocale: opts.fallbackLocale,
        });
        const userLocalized = formatLocalizedUpdateNotification({
          platform,
          versionName,
          deltaCount: summary.deltaCount ?? 0,
          summary,
          locale: userLocale,
        });
        const notificationId = uuid();
        const createdAt = new Date().toISOString();
        this.db.db
          .prepare(
            'INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            notificationId,
            user.id,
            'system',
            'update',
            userLocalized.title,
            userLocalized.body,
            deepLink,
            createdAt,
            Date.now(),
          );
        this.bus.publishNotification(user.id, {
          id: notificationId,
          type: 'update',
          agentId: 'system',
          title: userLocalized.title,
          body: userLocalized.body,
          createdAt,
          deepLink,
          targetPlatform: platform,
          versionName,
          versionCode: summary.versionCode ?? undefined,
          downloadUrl: eventPayload.downloadUrl,
          deltaCount: summary.deltaCount ?? 0,
          releaseNotes: userLocalized.releaseNotes || eventPayload.releaseNotes,
          ...(summary.releaseNotesZh ? { releaseNotesZh: summary.releaseNotesZh } : {}),
          ...(summary.releaseNotesEn ? { releaseNotesEn: summary.releaseNotesEn } : {}),
          ...(summary.releaseNotesByLocale ? { releaseNotesByLocale: summary.releaseNotesByLocale } : {}),
        });
        if (this.opts.push) {
          void this.opts.push
            .dispatchToUserDevices(user.id, (device) => {
              const devLocale = this.db.resolveUserPreferredLocale(user.id, {
                deviceId: device.id,
                fallbackLocale: opts.fallbackLocale,
              });
              const localized = formatLocalizedUpdateNotification({
                platform,
                versionName,
                deltaCount: summary.deltaCount ?? 0,
                summary,
                locale: devLocale,
              });
              return {
                title: localized.title,
                body: localized.body,
                deepLink,
                agentId: 'system',
                notificationId,
                type: 'update',
                priority: 'normal',
              };
            })
            .catch(() => undefined);
        }
        deliveredUsers++;
      }

      const vKey = versionKeyFor(platform, summary);
      if (vKey) {
        state.lastPushedVersionByPlatform[platform] = vKey;
        this.saveState(state);
      }
      pushedPlatforms.push(platform);
    }

    return { deliveredUsers, platforms: pushedPlatforms };
  }

  private async openUpstreamStream(
    targetUrl: URL,
    method: 'GET' | 'HEAD',
    headers: Record<string, string>,
    redirectsLeft: number,
  ): Promise<http.IncomingMessage> {
    const client = targetUrl.protocol === 'https:' ? https : http;
    return await new Promise<http.IncomingMessage>((resolve, reject) => {
      const outReq = client.request(
        targetUrl,
        { method, headers, timeout: 30_000 },
        (upRes) => {
          const status = upRes.statusCode ?? 0;
          const loc = upRes.headers.location;
          if ([301, 302, 303, 307, 308].includes(status) && loc && redirectsLeft > 0) {
            upRes.resume();
            let nextUrl: URL;
            try {
              nextUrl = new URL(loc, targetUrl);
            } catch {
              reject(badRequest('invalid redirect location'));
              return;
            }
            this.ensureSafeTargetUrl(nextUrl.toString(), true)
              .then((safeNext) => this.openUpstreamStream(safeNext, method, headers, redirectsLeft - 1))
              .then(resolve, reject);
            return;
          }
          resolve(upRes);
        },
      );
      outReq.on('timeout', () => outReq.destroy(new Error('upstream proxy timeout')));
      outReq.on('error', reject);
      outReq.end();
    });
  }

  async proxyDownload(req: IncomingMessage, res: ServerResponse, rawUrl: string): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.allowProxyDownload) {
      throw forbidden('update download proxy is disabled by Host configuration');
    }
    if (!rawUrl.trim()) {
      throw badRequest('missing url parameter');
    }
    const safeUrl = await this.ensureSafeTargetUrl(rawUrl.trim(), true);
    if (!this.allowPrivateUpstream) {
      const allowedOrigins = new Set<string>([
        'https://github.com',
        'https://objects.githubusercontent.com',
        'https://release-assets.githubusercontent.com',
      ]);
      for (const u of [cfg.upstreamBaseUrl, ...Object.values(cfg.platformUrls)]) {
        if (!u) continue;
        try {
          allowedOrigins.add(new URL(u).origin);
        } catch {
          // ignore
        }
      }
      const normalizedRaw = safeUrl.toString();
      let inCachedManifest = false;
      for (const entry of this.memCache.values()) {
        const serialized = JSON.stringify(entry.manifest);
        if (serialized.includes(normalizedRaw) || serialized.includes(rawUrl.trim())) {
          inCachedManifest = true;
          break;
        }
      }
      if (!allowedOrigins.has(safeUrl.origin) && !inCachedManifest) {
        throw forbidden('update download URL origin is not allowed');
      }
    }
    const method = (req.method ?? 'GET').toUpperCase() === 'HEAD' ? 'HEAD' : 'GET';
    const upstreamHeaders: Record<string, string> = {};
    if (typeof req.headers.range === 'string' && req.headers.range.trim()) {
      upstreamHeaders.Range = req.headers.range.trim();
    }
    if (typeof req.headers['if-range'] === 'string' && req.headers['if-range'].trim()) {
      upstreamHeaders['If-Range'] = req.headers['if-range'].trim();
    }

    const upRes = await this.openUpstreamStream(safeUrl, method, upstreamHeaders, MAX_REDIRECTS);
    const status = upRes.statusCode ?? 502;
    const contentLength = Number(upRes.headers['content-length'] ?? '0');
    if (contentLength > MAX_PROXY_BYTES) {
      upRes.resume();
      throw new HttpError(413, 'proxied update file exceeds 512MB limit');
    }

    const outHeaders: Record<string, string> = {
      'Cache-Control': 'no-store',
    };
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
      const val = upRes.headers[h];
      if (typeof val === 'string' && val) outHeaders[h] = val;
    }
    res.writeHead(status, outHeaders);
    if (method === 'HEAD') {
      upRes.resume();
      res.end();
      return;
    }

    let transferred = 0;
    upRes.on('data', (chunk: Buffer) => {
      transferred += chunk.length;
      if (transferred > MAX_PROXY_BYTES) {
        upRes.destroy(new Error('proxied update file exceeded 512MB limit'));
      }
    });
    upRes.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.on('close', () => {
      if (!upRes.destroyed) upRes.destroy();
    });
    upRes.pipe(res);
  }

  getActiveWebVersion(): string | null {
    const activeDir = this.getActiveWebDistDir();
    if (!activeDir) return null;
    const metaPath = path.join(activeDir, WEB_DIST_VERSION_FILE);
    if (!fs.existsSync(metaPath)) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { version?: string };
      return typeof meta.version === 'string' && meta.version.trim() ? meta.version.trim() : null;
    } catch {
      return null;
    }
  }

  private findExtractedHostRoot(stagingDir: string): string | null {
    if (fs.existsSync(path.join(stagingDir, 'dist', 'cli.standalone.mjs'))) {
      return stagingDir;
    }
    const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
    for (const d of entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'))) {
      const candidate = path.join(stagingDir, d.name);
      if (fs.existsSync(path.join(candidate, 'dist', 'cli.standalone.mjs'))) {
        return candidate;
      }
    }
    return null;
  }

  private readDepsJson(pkgPath: string): string {
    try {
      if (!fs.existsSync(pkgPath)) return '';
      const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { dependencies?: Record<string, unknown> };
      return JSON.stringify(raw.dependencies ?? {});
    } catch {
      return '';
    }
  }

  private swapFileAtomically(src: string, dst: string): void {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.rokbot-tmp-${uuid().slice(0, 6)}`;
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dst);
  }

  async applyHostUpdate(opts: {
    refresh?: boolean;
    track?: string;
    installDir?: string;
    skipNpmInstall?: boolean;
  } = {}): Promise<ApplyHostUpdateResult> {
    if (!this.dataDir) {
      throw new HttpError(503, 'Host data directory not configured for Host self-update');
    }
    if (this.hostApplyInFlight) {
      return await this.hostApplyInFlight;
    }
    const task = this.applyHostUpdateInternal(opts);
    this.hostApplyInFlight = task;
    try {
      return await task;
    } finally {
      this.hostApplyInFlight = null;
    }
  }

  private writeHostBundleToDir(hostRoot: string, targetDir: string): void {
    fs.mkdirSync(targetDir, { recursive: true });
    this.swapFileAtomically(
      path.join(hostRoot, 'dist', 'cli.standalone.mjs'),
      path.join(targetDir, 'dist', 'cli.standalone.mjs'),
    );

    const newPkgSrc = path.join(hostRoot, 'package.json');
    if (fs.existsSync(newPkgSrc)) {
      this.swapFileAtomically(newPkgSrc, path.join(targetDir, 'package.json'));
    }
    const startShSrc = path.join(hostRoot, 'start.sh');
    if (fs.existsSync(startShSrc)) {
      const startDst = path.join(targetDir, 'start.sh');
      this.swapFileAtomically(startShSrc, startDst);
      try {
        fs.chmodSync(startDst, 0o755);
      } catch {
        // ignore
      }
    }
    const localesSrc = path.join(hostRoot, 'locales');
    if (fs.existsSync(localesSrc)) {
      const localesDst = path.join(targetDir, 'locales');
      const localesTmp = `${localesDst}.rokbot-tmp-${uuid().slice(0, 6)}`;
      const localesPrev = `${localesDst}.rokbot-prev-${Date.now()}`;
      fs.cpSync(localesSrc, localesTmp, { recursive: true });
      if (fs.existsSync(localesDst)) {
        fs.renameSync(localesDst, localesPrev);
      }
      fs.renameSync(localesTmp, localesDst);
      fs.rmSync(localesPrev, { recursive: true, force: true });
    }
  }

  getCachedManifest(platform: UpdatePlatformKey): Record<string, unknown> | null {
    const entry = this.memCache.get(platform) ?? this.loadState().cache[platform];
    if (!entry || !entry.manifest || Object.keys(entry.manifest).length === 0) return null;
    return entry.manifest;
  }

  private async applyHostUpdateInternal(opts: {
    refresh?: boolean;
    track?: string;
    installDir?: string;
    skipNpmInstall?: boolean;
  }): Promise<ApplyHostUpdateResult> {
    const dataDir = this.dataDir!;
    const fetched = await this.getManifest('host', {
      refresh: opts.refresh ?? true,
      track: opts.track,
    });
    if (fetched.disabled) {
      throw badRequest('Host updates service is disabled');
    }
    const manifest = fetched.manifest;
    const summary = extractManifestSummary(manifest);
    const version = summary.versionName?.trim();
    const downloadUrl = summary.downloadUrl?.trim();
    if (!version) {
      throw new HttpError(502, 'host update manifest is missing version');
    }
    if (!downloadUrl) {
      throw new HttpError(502, 'host update manifest is missing download URL');
    }

    const expectedShaRaw =
      typeof manifest.sha256 === 'string'
        ? manifest.sha256.trim().toLowerCase()
        : manifest.latest &&
            typeof manifest.latest === 'object' &&
            typeof (manifest.latest as Record<string, unknown>).sha256 === 'string'
          ? String((manifest.latest as Record<string, unknown>).sha256).trim().toLowerCase()
          : '';
    const hasExpectedSha = /^[a-f0-9]{64}$/.test(expectedShaRaw);

    const archiveBuf = await this.downloadUpstreamBuffer(downloadUrl, MAX_WEB_UPDATE_BYTES);
    const actualSha = createHash('sha256').update(archiveBuf).digest('hex');
    if (hasExpectedSha && actualSha !== expectedShaRaw) {
      throw badRequest('host update sha256 checksum mismatch');
    }

    const stagingDir = path.join(dataDir, `host-update-staging-${uuid().slice(0, 8)}`);
    const activeHostDir = path.resolve(path.join(dataDir, HOST_DIST_ACTIVE_DIRNAME));
    const defaultInstallDir =
      opts.installDir?.trim() ||
      process.env.ROKBOT_HOST_INSTALL_DIR?.trim() ||
      (process.argv[1] && process.argv[1].endsWith('cli.standalone.mjs')
        ? path.resolve(path.dirname(process.argv[1]), '..')
        : activeHostDir);
    const installDir = path.resolve(defaultInstallDir);

    let previousVersion: string | null = null;
    const oldPkgPath = path.join(installDir, 'package.json');
    const oldDepsSig = this.readDepsJson(oldPkgPath);
    if (fs.existsSync(oldPkgPath)) {
      try {
        const oldPkg = JSON.parse(fs.readFileSync(oldPkgPath, 'utf8')) as { version?: string };
        if (typeof oldPkg.version === 'string' && oldPkg.version.trim()) {
          previousVersion = oldPkg.version.trim();
        }
      } catch {
        // ignore
      }
    }

    let webUpdated = false;
    try {
      fs.mkdirSync(stagingDir, { recursive: true });
      extractSafeTarGz(archiveBuf, stagingDir);
      const hostRoot = this.findExtractedHostRoot(stagingDir);
      if (!hostRoot) {
        throw badRequest('host update archive does not contain dist/cli.standalone.mjs');
      }

      const appliedAt = new Date().toISOString();
      const appliedAtMs = Date.now();

      // Always persist the updated bundle in <dataDir>/host-dist-active so Docker restarts
      // and future container launches seamlessly boot the newest version without losing state.
      this.writeHostBundleToDir(hostRoot, activeHostDir);
      fs.writeFileSync(
        path.join(activeHostDir, HOST_DIST_META_FILE),
        JSON.stringify(
          { version, previousVersion, appliedAt, appliedAtMs, sha256: actualSha, downloadUrl },
          null,
          2,
        ),
        'utf8',
      );

      // Also mirror atomically into installDir when distinct and writable (bare-metal / explicit opts).
      if (installDir !== activeHostDir) {
        try {
          this.writeHostBundleToDir(hostRoot, installDir);
        } catch (err) {
          if (opts.installDir) {
            throw err;
          }
          // Non-fatal in immutable/read-only container layers since host-dist-active is written.
        }
      }

      // If bundled with web-dist, atomically update active Web UI dir in lockstep.
      const bundledWeb = path.join(hostRoot, 'web-dist');
      if (fs.existsSync(path.join(bundledWeb, 'index.html'))) {
        const activeWebDir = path.join(dataDir, WEB_DIST_ACTIVE_DIRNAME);
        const webTmp = path.join(dataDir, `web-dist-host-tmp-${uuid().slice(0, 6)}`);
        const webPrev = path.join(dataDir, `web-dist-host-prev-${Date.now()}`);
        fs.cpSync(bundledWeb, webTmp, { recursive: true });
        fs.writeFileSync(
          path.join(webTmp, WEB_DIST_VERSION_FILE),
          JSON.stringify({ version, appliedAt, sha256: actualSha, downloadUrl }, null, 2),
          'utf8',
        );
        if (fs.existsSync(activeWebDir)) {
          fs.renameSync(activeWebDir, webPrev);
        }
        fs.renameSync(webTmp, activeWebDir);
        fs.rmSync(webPrev, { recursive: true, force: true });
        webUpdated = true;
      }

      const ensureNodeModulesSymlink = (sourceDir: string, targetDir: string): void => {
        if (sourceDir === targetDir) return;
        const srcModules = path.join(sourceDir, 'node_modules');
        const dstModules = path.join(targetDir, 'node_modules');
        if (fs.existsSync(dstModules)) return;
        try {
          fs.lstatSync(dstModules);
          fs.unlinkSync(dstModules);
        } catch {
          // does not exist
        }
        if (!fs.existsSync(srcModules)) return;
        try {
          fs.symlinkSync(srcModules, dstModules, 'dir');
        } catch {
          // Best-effort (e.g., restricted filesystem or Windows privilege rules).
        }
      };

      const runNpmInstall = (cwd: string): Promise<boolean> =>
        new Promise<boolean>((resolve) => {
          execFile(
            'npm',
            ['install', '--omit=dev', '--no-audit', '--no-fund'],
            { cwd, timeout: 120_000 },
            (err) => resolve(!err),
          );
        });

      const newDepsSig = this.readDepsJson(path.join(activeHostDir, 'package.json'));
      if (
        newDepsSig &&
        newDepsSig !== oldDepsSig &&
        !opts.skipNpmInstall &&
        process.env.VITEST !== 'true'
      ) {
        let installed = false;
        if (installDir !== activeHostDir) {
          installed = await runNpmInstall(installDir);
        }
        if (!installed) {
          const activeModules = path.join(activeHostDir, 'node_modules');
          try {
            if (fs.lstatSync(activeModules).isSymbolicLink()) {
              fs.unlinkSync(activeModules);
            }
          } catch {
            // does not exist
          }
          await runNpmInstall(activeHostDir);
        }
      }
      // ESM resolution ignores NODE_PATH, so always link installDir/node_modules into host-dist-active.
      ensureNodeModulesSymlink(installDir, activeHostDir);

      const state = this.loadState();
      state.lastHostUpdate = { version, previousVersion, appliedAt };
      this.saveState(state);

      const activeScriptPath = path.join(activeHostDir, 'dist', 'cli.standalone.mjs');
      const restarting = Boolean(this.opts.onHostUpdatedRestart);
      this.bus.publish('host-updating', {
        version,
        previousVersion,
        phase: restarting ? 'restarting' : 'applied',
        seamless: true,
        webUpdated,
        appliedAt,
      });

      if (this.opts.onHostUpdatedRestart) {
        const restartFn = this.opts.onHostUpdatedRestart;
        const timer = setTimeout(() => {
          restartFn({ version, previousVersion, installDir, activeScriptPath });
        }, 350);
        timer.unref?.();
      }

      return {
        ok: true,
        version,
        previousVersion,
        appliedAt,
        downloadUrl,
        installDir,
        activeHostDir,
        activeScriptPath,
        webUpdated,
        restarting,
        seamless: true,
        sha256: actualSha,
      };
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  getAdminOverview(params: {
    hostVersion: string;
    bundledWebVersion?: string | null;
    computers: Array<{
      id: string;
      label: string;
      hostname?: string;
      platform: string;
      arch?: string;
      online: boolean;
      connected: boolean;
      appVersion: string | null;
      updateChannel: string | null;
      updateState: string;
      updateProgress: number;
      latestVersion: string | null;
      updateError: string | null;
      updateUpdatedAtMs: number | null;
      lastSeenAtMs?: number;
    }>;
  }) {
    const cfg = this.getConfig();
    const status = this.getStatus();
    const cleanHostVer = params.hostVersion.replace(/-native$/i, '').trim();
    const hostLatest = status.platforms.host?.versionName ?? null;
    const webCurrent = this.getActiveWebVersion() ?? params.bundledWebVersion ?? cleanHostVer;
    const webLatest = status.platforms.web?.versionName ?? null;

    const computers = params.computers.map((c) => {
      const platKey = normalizeUpdatePlatform(c.platform);
      const manifestLatest = platKey ? (status.platforms[platKey]?.versionName ?? null) : null;
      const latestVersion = manifestLatest ?? c.latestVersion ?? null;
      const updateAvailable = Boolean(
        c.appVersion && latestVersion && compareSemver(latestVersion, c.appVersion) > 0,
      );
      return {
        ...c,
        normalizedPlatform: platKey ?? c.platform,
        latestVersion,
        updateAvailable,
      };
    });

    const hostManifest = this.getCachedManifest('host');
    const hostSha =
      hostManifest && typeof hostManifest.sha256 === 'string'
        ? hostManifest.sha256
        : hostManifest?.latest &&
            typeof hostManifest.latest === 'object' &&
            typeof (hostManifest.latest as Record<string, unknown>).sha256 === 'string'
          ? String((hostManifest.latest as Record<string, unknown>).sha256)
          : null;

    return {
      host: {
        currentVersion: cleanHostVer,
        fullVersion: params.hostVersion,
        latestVersion: hostLatest,
        updateAvailable: Boolean(hostLatest && compareSemver(hostLatest, cleanHostVer) > 0),
        releaseNotes: status.platforms.host?.releaseNotes ?? null,
        releaseNotesZh: status.platforms.host?.releaseNotesZh ?? null,
        releaseNotesEn: status.platforms.host?.releaseNotesEn ?? null,
        releaseNotesByLocale: status.platforms.host?.releaseNotesByLocale ?? null,
        downloadUrl: status.platforms.host?.downloadUrl ?? null,
        publishedAt: status.platforms.host?.publishedAt ?? null,
        size: status.platforms.host?.size ?? null,
        sha256: hostSha,
      },
      web: {
        currentVersion: webCurrent,
        latestVersion: webLatest,
        updateAvailable: Boolean(webCurrent && webLatest && compareSemver(webLatest, webCurrent) > 0),
        releaseNotes: status.platforms.web?.releaseNotes ?? null,
        releaseNotesZh: status.platforms.web?.releaseNotesZh ?? null,
        releaseNotesEn: status.platforms.web?.releaseNotesEn ?? null,
        releaseNotesByLocale: status.platforms.web?.releaseNotesByLocale ?? null,
        downloadUrl: status.platforms.web?.downloadUrl ?? null,
        publishedAt: status.platforms.web?.publishedAt ?? null,
        size: status.platforms.web?.size ?? null,
      },
      computers,
      config: cfg,
      status,
    };
  }

  getActiveWebDistDir(): string | null {
    if (!this.dataDir) return null;
    const activeDir = path.join(this.dataDir, WEB_DIST_ACTIVE_DIRNAME);
    if (fs.existsSync(path.join(activeDir, 'index.html'))) {
      return activeDir;
    }
    return null;
  }

  async applyWebUpdate(opts: { refresh?: boolean; track?: string } = {}): Promise<ApplyWebUpdateResult> {
    if (!this.dataDir) {
      throw new HttpError(503, 'Host data directory not configured for Web UI updates');
    }
    if (this.webApplyInFlight) {
      return await this.webApplyInFlight;
    }
    const task = this.applyWebUpdateInternal(opts);
    this.webApplyInFlight = task;
    try {
      return await task;
    } finally {
      this.webApplyInFlight = null;
    }
  }

  private async downloadUpstreamBuffer(rawUrl: string, maxBytes: number): Promise<Buffer> {
    const safeUrl = await this.ensureSafeTargetUrl(rawUrl, true);
    const upRes = await this.openUpstreamStream(safeUrl, 'GET', {}, MAX_REDIRECTS);
    const status = upRes.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      upRes.resume();
      throw new HttpError(502, `failed to download web update bundle (HTTP ${status})`);
    }
    const contentLength = Number(upRes.headers['content-length'] ?? '0');
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      upRes.resume();
      throw new HttpError(413, 'web update bundle exceeds 128MB limit');
    }
    return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      upRes.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          upRes.destroy(new HttpError(413, 'web update bundle exceeds 128MB limit'));
          return;
        }
        chunks.push(chunk);
      });
      upRes.on('end', () => resolve(Buffer.concat(chunks)));
      upRes.on('error', reject);
    });
  }

  private async applyWebUpdateInternal(opts: { refresh?: boolean; track?: string }): Promise<ApplyWebUpdateResult> {
    const dataDir = this.dataDir!;
    const fetched = await this.getManifest('web', {
      refresh: opts.refresh ?? true,
      track: opts.track,
    });
    if (fetched.disabled) {
      throw badRequest('Host updates service is disabled');
    }
    const manifest = fetched.manifest;
    const summary = extractManifestSummary(manifest);
    const version = summary.versionName?.trim();
    const downloadUrl = summary.downloadUrl?.trim();
    if (!version) {
      throw new HttpError(502, 'web update manifest is missing version');
    }
    if (!downloadUrl) {
      throw new HttpError(502, 'web update manifest is missing download URL');
    }

    const expectedShaRaw =
      typeof manifest.sha256 === 'string'
        ? manifest.sha256.trim().toLowerCase()
        : manifest.latest &&
            typeof manifest.latest === 'object' &&
            typeof (manifest.latest as Record<string, unknown>).sha256 === 'string'
          ? String((manifest.latest as Record<string, unknown>).sha256).trim().toLowerCase()
          : '';
    const hasExpectedSha = /^[a-f0-9]{64}$/.test(expectedShaRaw);

    const archiveBuf = await this.downloadUpstreamBuffer(downloadUrl, MAX_WEB_UPDATE_BYTES);
    const actualSha = createHash('sha256').update(archiveBuf).digest('hex');
    if (hasExpectedSha && actualSha !== expectedShaRaw) {
      throw badRequest('web update sha256 checksum mismatch');
    }

    const stagingDir = path.join(dataDir, `web-dist-staging-${uuid().slice(0, 8)}`);
    const activeDir = path.join(dataDir, WEB_DIST_ACTIVE_DIRNAME);
    const prevDir = path.join(dataDir, `web-dist-prev-${Date.now()}`);
    let previousVersion: string | null = null;
    const prevMetaPath = path.join(activeDir, WEB_DIST_VERSION_FILE);
    if (fs.existsSync(prevMetaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(prevMetaPath, 'utf8')) as { version?: string };
        if (typeof meta.version === 'string' && meta.version.trim()) {
          previousVersion = meta.version.trim();
        }
      } catch {
        // ignore corrupt metadata file
      }
    }

    let movedOld = false;
    try {
      fs.mkdirSync(stagingDir, { recursive: true });
      extractSafeTarGz(archiveBuf, stagingDir);
      const webRoot = findExtractedWebRoot(stagingDir);
      if (!webRoot) {
        throw badRequest('web update archive does not contain index.html');
      }
      const appliedAt = new Date().toISOString();
      fs.writeFileSync(
        path.join(webRoot, WEB_DIST_VERSION_FILE),
        JSON.stringify({ version, appliedAt, sha256: actualSha, downloadUrl }, null, 2),
        'utf8',
      );
      if (fs.existsSync(activeDir)) {
        fs.renameSync(activeDir, prevDir);
        movedOld = true;
      }
      fs.renameSync(webRoot, activeDir);
      return {
        ok: true,
        version,
        previousVersion,
        appliedAt,
        downloadUrl,
        sha256: actualSha,
      };
    } catch (err) {
      if (movedOld && !fs.existsSync(activeDir) && fs.existsSync(prevDir)) {
        try {
          fs.renameSync(prevDir, activeDir);
        } catch {
          // best effort rollback
        }
      }
      throw err;
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.rmSync(prevDir, { recursive: true, force: true });
    }
  }
}
