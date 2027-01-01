import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { EventBus } from '../events/bus.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { PushDispatcher } from '../notifications/push.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, HttpError } from '../util/http.js';
import { uuid } from '../util/ids.js';
import type { DnsLookupFn } from './link-preview.js';
import { applyHostBundle } from './updates/apply-host.js';
import { applyWebBundle, getWebDistActivationEpoch, readWebVersion, WEB_DIST_ACTIVE_DIRNAME } from './updates/apply-web.js';
import { UpdateTransport } from './updates/download.js';
import {
  compareSemver,
  extractManifestSummary,
  getManifestSha256,
  isNewerThanPushed,
  normalizeUpdatePlatform,
  resolveUpstreamUrl,
  versionKeyFor,
} from './updates/manifest.js';
import { formatLocalizedUpdateNotification } from './updates/notifications.js';
import type {
  ApplyHostUpdateResult,
  ApplyWebUpdateResult,
  HostUpdatesConfig,
  HostUpdatesPlatformUrls,
  HostUpdatesStatus,
  PlatformManifestCacheEntry,
  PlatformManifestStatus,
  SyncPlatformResult,
  UpdatePlatformKey,
} from './updates/types.js';

export { HOST_DIST_ACTIVE_DIRNAME, HOST_DIST_META_FILE } from './updates/apply-host.js';
export { normalizeUpdatePlatform, formatLocalizedUpdateNotification };
export type {
  ApplyHostUpdateResult,
  ApplyWebUpdateResult,
  HostUpdatesConfig,
  HostUpdatesPlatformUrls,
  HostUpdatesStatus,
  PlatformManifestCacheEntry,
  PlatformManifestStatus,
  SyncPlatformResult,
  UpdatePlatformKey,
  UpdateTrack,
} from './updates/types.js';

export const DEFAULT_UPDATES_UPSTREAM_URL = 'https://updates.rokbot.cosfoc.com';
export const DEFAULT_UPDATES_CHECK_INTERVAL_MIN = 30;
const MANIFEST_CACHE_TTL_MS = 60_000;
const INITIAL_POLL_DELAY_MS = 5_000;

interface PersistedUpdatesState {
  cache: Partial<Record<UpdatePlatformKey, PlatformManifestCacheEntry>>;
  lastPushedVersionByPlatform: Partial<Record<UpdatePlatformKey, string>>;
  lastSyncedAt?: string;
  lastHostUpdate?: { version: string; previousVersion: string | null; appliedAt: string };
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

function clampIntervalMinutes(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(5, Math.min(1440, Math.round(n)));
}

export class HostUpdatesService {
  private readonly transport: UpdateTransport;
  private readonly dataDir?: string;
  private readonly memCache = new Map<UpdatePlatformKey, PlatformManifestCacheEntry>();
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private syncInFlight: Promise<SyncPlatformResult[]> | null = null;
  private webApplyInFlight: Promise<ApplyWebUpdateResult> | null = null;
  private hostApplyInFlight: Promise<ApplyHostUpdateResult> | null = null;
  private stateMutex: Promise<void> = Promise.resolve();
  private cachedActiveWebDistDir: string | null | undefined = undefined;
  private cachedWebActivationEpoch = -1;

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
    this.transport = new UpdateTransport(() => this.getConfig(), opts);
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
      ...(raw?.lastHostUpdate ? { lastHostUpdate: raw.lastHostUpdate } : {}),
    };
  }

  private saveState(state: PersistedUpdatesState): void {
    this.db.setJsonScope('host_updates_state', state);
  }

  private mutateState<T>(fn: (state: PersistedUpdatesState) => T | Promise<T>): Promise<T> {
    const run = this.stateMutex.then(async () => {
      const state = this.loadState();
      const result = await fn(state);
      this.saveState(state);
      return result;
    });
    this.stateMutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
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

  updateConfig(patch: Record<string, unknown>): HostUpdatesConfig {
    const current = this.getConfig();
    let upstreamBaseUrl = current.upstreamBaseUrl;
    if (patch.upstreamBaseUrl !== undefined) {
      const raw = String(patch.upstreamBaseUrl ?? '').trim().replace(/\/+$/, '');
      if (!raw) throw badRequest('upstreamBaseUrl cannot be empty');
      this.transport.assertValidUrl(raw, 'upstreamBaseUrl');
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
          this.transport.assertValidUrl(val, `platformUrls.${k}`);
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
    return resolveUpstreamUrl(this.getConfig(), platform, trackOverride);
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
      const fetched = await this.transport.fetchManifest(platform, upstreamUrl);
      // Cache an absent optional Box manifest for the same TTL as a successful response.
      const entry = fetched ?? {
        manifest: {},
        upstreamUrl,
        fetchedAt: new Date().toISOString(),
        fetchedAtMs: Date.now(),
      };
      this.memCache.set(platform, entry);
      await this.mutateState((state) => {
        state.cache[platform] = entry;
      });
      return { disabled: false, manifest: fetched?.manifest ?? {} };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (cached) {
        const updated: PlatformManifestCacheEntry = { ...cached, lastError: msg };
        this.memCache.set(platform, updated);
        await this.mutateState((state) => {
          state.cache[platform] = updated;
        });
        return { disabled: false, stale: true, manifest: cached.manifest };
      }
      await this.mutateState((state) => {
        state.cache[platform] = {
          manifest: {},
          upstreamUrl,
          fetchedAt: state.cache[platform]?.fetchedAt ?? new Date(0).toISOString(),
          fetchedAtMs: 0,
          lastError: msg,
        };
      });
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
      await this.mutateState((state) => {
        state.lastSyncedAt = new Date().toISOString();
      });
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
      const pendingRows = users.map((user) => {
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
        const createdAtMs = Date.now();
        const createdAt = new Date(createdAtMs).toISOString();
        return { user, userLocalized, notificationId, createdAt, createdAtMs };
      });

      const insertNotificationStmt = this.db.db.prepare(
        'INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      this.db.db.transaction(() => {
        for (const item of pendingRows) {
          insertNotificationStmt.run(
            item.notificationId,
            item.user.id,
            'system',
            'update',
            item.userLocalized.title,
            item.userLocalized.body,
            deepLink,
            item.createdAt,
            item.createdAtMs,
          );
        }
      })();

      for (const { user, userLocalized, notificationId, createdAt } of pendingRows) {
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
        await this.mutateState((state) => {
          state.lastPushedVersionByPlatform[platform] = vKey;
        });
      }
      pushedPlatforms.push(platform);
    }

    return { deliveredUsers, platforms: pushedPlatforms };
  }

  async proxyDownload(req: IncomingMessage, res: ServerResponse, rawUrl: string): Promise<void> {
    return this.transport.proxyDownload(req, res, rawUrl, this.memCache);
  }

  getActiveWebVersion(): string | null {
    const activeDir = this.getActiveWebDistDir();
    return activeDir ? readWebVersion(activeDir) : null;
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
    const task = this.applyHostUpdateInternal(this.dataDir, opts);
    this.hostApplyInFlight = task;
    try {
      return await task;
    } finally {
      this.hostApplyInFlight = null;
    }
  }

  getCachedManifest(platform: UpdatePlatformKey): Record<string, unknown> | null {
    const entry = this.memCache.get(platform) ?? this.loadState().cache[platform];
    if (!entry || !entry.manifest || Object.keys(entry.manifest).length === 0) return null;
    return entry.manifest;
  }

  private async applyHostUpdateInternal(dataDir: string, opts: {
    refresh?: boolean;
    track?: string;
    installDir?: string;
    skipNpmInstall?: boolean;
  }): Promise<ApplyHostUpdateResult> {
    const fetched = await this.getManifest('host', {
      refresh: opts.refresh ?? true,
      track: opts.track,
    });
    const bundle = await this.transport.downloadVerifiedBundle('host', fetched);
    try {
      const result = await applyHostBundle(dataDir, bundle, opts, {
        bus: this.bus,
        recordUpdate: (update) => {
          void this.mutateState((state) => {
            state.lastHostUpdate = update;
          });
        },
        onHostUpdatedRestart: this.opts.onHostUpdatedRestart,
      });
      await this.stateMutex;
      return result;
    } finally {
      this.invalidateActiveWebDistCache();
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

    const hostSha = getManifestSha256(this.getCachedManifest('host'));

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

  invalidateActiveWebDistCache(): void {
    this.cachedActiveWebDistDir = undefined;
    this.cachedWebActivationEpoch = -1;
  }

  getActiveWebDistDir(): string | null {
    if (!this.dataDir) return null;
    const epoch = getWebDistActivationEpoch();
    if (this.cachedActiveWebDistDir !== undefined && this.cachedWebActivationEpoch === epoch) {
      return this.cachedActiveWebDistDir;
    }
    const activeDir = path.join(this.dataDir, WEB_DIST_ACTIVE_DIRNAME);
    this.cachedActiveWebDistDir = fs.existsSync(path.join(activeDir, 'index.html')) ? activeDir : null;
    this.cachedWebActivationEpoch = epoch;
    return this.cachedActiveWebDistDir;
  }

  async applyWebUpdate(opts: { refresh?: boolean; track?: string } = {}): Promise<ApplyWebUpdateResult> {
    if (!this.dataDir) {
      throw new HttpError(503, 'Host data directory not configured for Web UI updates');
    }
    if (this.webApplyInFlight) {
      return await this.webApplyInFlight;
    }
    const task = this.applyWebUpdateInternal(this.dataDir, opts);
    this.webApplyInFlight = task;
    try {
      return await task;
    } finally {
      this.webApplyInFlight = null;
    }
  }

  private async applyWebUpdateInternal(
    dataDir: string,
    opts: { refresh?: boolean; track?: string },
  ): Promise<ApplyWebUpdateResult> {
    const fetched = await this.getManifest('web', {
      refresh: opts.refresh ?? true,
      track: opts.track,
    });
    const bundle = await this.transport.downloadVerifiedBundle('web', fetched);
    try {
      return applyWebBundle(dataDir, bundle);
    } finally {
      this.invalidateActiveWebDistCache();
    }
  }
}
