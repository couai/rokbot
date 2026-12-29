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
