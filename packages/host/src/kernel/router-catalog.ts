import type Database from 'better-sqlite3';
import type {
  EffortLevel,
  ModelCatalogSyncResult,
  ModelModality,
  ModelProfile,
  SyncedModelEntry,
} from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { HttpError } from '../util/http.js';
import { defaultAutoCompactionThreshold, effectiveContextMode } from './compaction.js';
import {
  buildCodexOAuthHeaders,
  classifyModelModality,
  CODEX_CLIENT_VERSION,
  countModelsByModality,
  extractModelFamily,
  inferModelContextWindow,
  inferModelDisplayName,
  isOpenRouterBaseUrl,
  mergeBuiltinMediaModels,
  parseCodexModelsPayload,
  parseOpenRouterModelsPayload,
} from './model-catalog.js';
import { resolveModelPricing, resolveModelReference } from './model-pricing.js';
import { mergeProviderHeaders, resolveCommonProviderDefaultHeaders } from './provider-catalog.js';
import { fetchCursorModels } from './providers/cursor-adapter.js';
import { extractProviderContextWindow, extractProviderEfforts, resolveModelCapabilities } from './providers/model-policy.js';
import { joinUrl } from './providers/sse-lines.js';
import type { FetchLike } from './providers/types.js';
import {
  buildOAuthHeaders,
  normalizeApiKeyInput,
  resolveActiveProviderCredentials,
  type ProviderRuntime,
} from './router-credentials.js';
import {
  configuredContextLimits,
  resolveEffectiveContextWindow,
  resolveEffectiveProfileEfforts,
} from './router-profiles.js';

type SyncedCatalogMap = Record<
  string,
  {
    models: SyncedModelEntry[];
    syncedAtMs: number;
    clientVersion?: string;
    source: 'live' | 'fallback';
    error?: string | null;
    counts: Record<ModelModality, number>;
  }
>;

interface SyncedCatalogDbCache {
  triggersAttempted: boolean;
  versionStmt: Database.Statement<[], unknown[]> | null;
  lastVersion: string | null;
  catalog: SyncedCatalogMap | null;
}

const syncedCatalogDbCaches = new WeakMap<HostDatabase, SyncedCatalogDbCache>();

function getSyncedCatalogObserver(db: HostDatabase): SyncedCatalogDbCache {
  let cache = syncedCatalogDbCaches.get(db);
  if (!cache) {
    cache = {
      triggersAttempted: false,
      versionStmt: null,
      lastVersion: null,
      catalog: null,
    };
    syncedCatalogDbCaches.set(db, cache);
  }
  if (!cache.triggersAttempted) {
    cache.triggersAttempted = true;
    const sqlite = db.db as Partial<Pick<Database.Database, 'exec' | 'prepare'>> | undefined;
    if (sqlite && typeof sqlite.exec === 'function' && typeof sqlite.prepare === 'function') {
      try {
        sqlite.exec(`
          CREATE TEMP TABLE IF NOT EXISTS __rokbot_synced_catalog_rev (
            id INTEGER PRIMARY KEY,
            revision INTEGER NOT NULL
          );
          INSERT OR IGNORE INTO __rokbot_synced_catalog_rev VALUES (1, 0);
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_sc_hs_ins
            AFTER INSERT ON main.host_settings
            WHEN NEW.scope = 'model_catalog_synced_v2'
            BEGIN UPDATE __rokbot_synced_catalog_rev SET revision = revision + 1; END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_sc_hs_upd
            AFTER UPDATE ON main.host_settings
            WHEN NEW.scope = 'model_catalog_synced_v2' OR OLD.scope = 'model_catalog_synced_v2'
            BEGIN UPDATE __rokbot_synced_catalog_rev SET revision = revision + 1; END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_sc_hs_del
            AFTER DELETE ON main.host_settings
            WHEN OLD.scope = 'model_catalog_synced_v2'
            BEGIN UPDATE __rokbot_synced_catalog_rev SET revision = revision + 1; END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_sc_mc_ins
            AFTER INSERT ON main.model_config
            BEGIN UPDATE __rokbot_synced_catalog_rev SET revision = revision + 1; END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_sc_mc_upd
            AFTER UPDATE ON main.model_config
            BEGIN UPDATE __rokbot_synced_catalog_rev SET revision = revision + 1; END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_sc_mc_del
            AFTER DELETE ON main.model_config
            BEGIN UPDATE __rokbot_synced_catalog_rev SET revision = revision + 1; END;
        `);
        cache.versionStmt = sqlite
          .prepare('SELECT revision, data_version FROM temp.__rokbot_synced_catalog_rev, pragma_data_version')
          .raw() as Database.Statement<[], unknown[]>;
      } catch {
        cache.versionStmt = null;
      }
    }
  }
  return cache;
}

function readCatalogVersion(cache: SyncedCatalogDbCache): string | null {
  if (!cache.versionStmt) return null;
  try {
    const row = cache.versionStmt.get();
    return Array.isArray(row) ? row.join(':') : null;
  } catch {
    return null;
  }
}

export function readSyncedCatalog(db: HostDatabase, opts?: { readonly?: boolean }): SyncedCatalogMap {
  const cache = getSyncedCatalogObserver(db);
  const version = readCatalogVersion(cache);
  if (version !== null && cache.catalog !== null && cache.lastVersion === version) {
    return opts?.readonly ? cache.catalog : structuredClone(cache.catalog);
  }

  const raw = db.getJsonScope<
    Record<
      string,
      {
        models?: SyncedModelEntry[];
        syncedAtMs?: number;
        clientVersion?: string;
        source?: 'live' | 'fallback';
        error?: string | null;
      }
    >
  >('model_catalog_synced_v2', {});
  const { config } = db.getModelConfigRow();
  const out: SyncedCatalogMap = {};

  for (const p of config.providers) {
    const stored = raw[p.id];
    const baseModels = Array.isArray(stored?.models) ? stored!.models : [];
    const merged = mergeBuiltinMediaModels(baseModels, p);
    out[p.id] = {
      models: merged,
      syncedAtMs: typeof stored?.syncedAtMs === 'number' ? stored.syncedAtMs : 0,
      ...(stored?.clientVersion ? { clientVersion: stored.clientVersion } : {}),
      source: stored?.source === 'live' ? 'live' : 'fallback',
      error: stored?.error ?? null,
      counts: countModelsByModality(merged),
    };
  }

  if (version !== null) {
    cache.lastVersion = version;
    cache.catalog = out;
    return opts?.readonly ? out : structuredClone(out);
  }
  return out;
}

export function addCustomCatalogModel(
  db: HostDatabase,
  providerId: string,
  input: {
    model: string;
    modality?: ModelModality;
    displayName?: string;
    contextWindowTokens?: number;
    enableProfile?: boolean;
  },
): { entry: SyncedModelEntry; profileCreated?: ModelProfile } {
  const modelId = input.model.trim();
  if (!modelId) throw new HttpError(400, 'model id is required');
  const { config } = db.getModelConfigRow();
  const provider = config.providers.find((p) => p.id === providerId);
  if (!provider) throw new HttpError(404, `provider not found: ${providerId}`);

  const modality = input.modality ?? classifyModelModality(modelId);
  const entry: SyncedModelEntry = {
    id: modelId,
    displayName: inferModelDisplayName(modelId, input.displayName),
    modality,
    ...(modality === 'chat'
      ? { contextWindowTokens: inferModelContextWindow(modelId, input.contextWindowTokens) }
      : input.contextWindowTokens
        ? { contextWindowTokens: input.contextWindowTokens }
        : {}),
    family: extractModelFamily(modelId),
    source: 'manual',
  };

  const existingV2 = db.getJsonScope<
    Record<string, { models: SyncedModelEntry[]; syncedAtMs: number; source: 'live' | 'fallback'; error?: string | null }>
  >('model_catalog_synced_v2', {});
  const cur = existingV2[providerId] ?? { models: [], syncedAtMs: Date.now(), source: 'fallback' as const };
  const filtered = (cur.models ?? []).filter((m) => m.id !== modelId);
  existingV2[providerId] = {
    ...cur,
    models: [entry, ...filtered],
    syncedAtMs: cur.syncedAtMs || Date.now(),
  };
  db.setJsonScope('model_catalog_synced_v2', existingV2);

  const existingLegacy = db.getJsonScope<Record<string, string[]>>('model_catalog_synced', {});
  const legIds = new Set(existingLegacy[providerId] ?? []);
  legIds.add(modelId);
  existingLegacy[providerId] = [...legIds];
  db.setJsonScope('model_catalog_synced', existingLegacy);

  let profileCreated: ModelProfile | undefined;
  if (modality !== 'chat' && modality !== 'decision' && modality !== 'embedding') {
    const enabledKey =
      modality === 'image' || modality === 'video' || modality === 'stt' || modality === 'tts' || modality === 'realtime'
        ? modality
        : null;
    if (enabledKey && Array.isArray(provider.enabledMediaModels?.[enabledKey])) {
      db.mutateModelConfig((cfg) => {
        const p = cfg.providers.find((x) => x.id === providerId);
        const list = p?.enabledMediaModels?.[enabledKey];
        if (p && Array.isArray(list) && !list.includes(modelId)) {
          p.enabledMediaModels = {
            ...(p.enabledMediaModels ?? {}),
            [enabledKey]: [...list, modelId],
          };
        }
        return { config: cfg };
      });
    }
  }
  if (input.enableProfile && (modality === 'chat' || modality === 'decision')) {
    db.mutateModelConfig((cfg) => {
      const exists = cfg.profiles.find((pr) => pr.providerId === providerId && pr.model === modelId);
      if (!exists) {
        const ctx = entry.contextWindowTokens ?? 128_000;
        const inferredEfforts = resolveModelCapabilities(modelId).efforts;
        const prof: ModelProfile = {
          id: `prof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          name: `${provider.name} · ${entry.displayName}`,
          providerId,
          model: modelId,
          efforts: (inferredEfforts.length > 0
            ? ['default', ...inferredEfforts]
            : ['default', 'low', 'medium', 'high']) as EffortLevel[],
          contextWindowTokens: ctx,
          summaryThresholdTokens: defaultAutoCompactionThreshold(ctx),
        };
        cfg.profiles.push(prof);
        profileCreated = prof;
      }
      return { config: cfg };
    });
  }

  return { entry, ...(profileCreated ? { profileCreated } : {}) };
}

function parseModelList(json: Record<string, unknown>): SyncedModelEntry[] {
  const rawList = Array.isArray(json.data)
    ? (json.data as unknown[])
    : Array.isArray(json.models)
      ? (json.models as unknown[])
      : [];
  const seen = new Set<string>();
  const entries: SyncedModelEntry[] = [];
  for (const item of rawList) {
    if (typeof item === 'string') {
      const id = item.replace(/^models\//, '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      entries.push({
        id,
        displayName: inferModelDisplayName(id),
        modality: classifyModelModality(id),
        contextWindowTokens: inferModelContextWindow(id),
        family: extractModelFamily(id),
        source: 'live',
      });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.visibility === 'hide') continue;
    const rawId =
      (typeof obj.slug === 'string' && obj.slug.trim()) ||
      (typeof obj.id === 'string' && obj.id.trim()) ||
      (typeof obj.name === 'string' && obj.name.trim()) ||
      '';
    const id = rawId.replace(/^models\//, '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const rawDisplay =
      (typeof obj.display_name === 'string' && obj.display_name) ||
      (typeof obj.displayName === 'string' && obj.displayName) ||
      (typeof obj.name === 'string' && !obj.name.startsWith('models/') && obj.name !== id ? obj.name : undefined);
    const rawCtx = extractProviderContextWindow(obj);
    const maxOut =
      (typeof obj.max_output_tokens === 'number' && obj.max_output_tokens > 0 && Math.round(obj.max_output_tokens)) ||
      (typeof obj.outputTokenLimit === 'number' && obj.outputTokenLimit > 0 && Math.round(obj.outputTokenLimit)) ||
      undefined;
    const outputModalities = Array.isArray(obj.output_modalities)
      ? obj.output_modalities.filter((x): x is string => typeof x === 'string')
      : undefined;
    const inputModalities = Array.isArray(obj.input_modalities)
      ? obj.input_modalities.filter((x): x is string => typeof x === 'string')
      : undefined;
    const efforts = extractProviderEfforts(obj);
    const supportedGenerationMethods = Array.isArray(obj.supported_generation_methods)
      ? obj.supported_generation_methods.filter((x): x is string => typeof x === 'string')
      : Array.isArray(obj.supportedGenerationMethods)
        ? obj.supportedGenerationMethods.filter((x): x is string => typeof x === 'string')
        : undefined;
    const modality = classifyModelModality(id, {
      outputModalities,
      type: typeof obj.type === 'string' ? obj.type : undefined,
      ...(supportedGenerationMethods && supportedGenerationMethods.length > 0
        ? { supportedGenerationMethods }
        : {}),
      ...(maxOut !== undefined ? { maxOutputTokens: maxOut } : {}),
    });
    const costPerMillion = modality === 'chat' ? resolveModelPricing(id) : undefined;
    const refMaxOut = maxOut ?? resolveModelReference(id).maxOutputTokens;
    entries.push({
      id,
      displayName: inferModelDisplayName(id, rawDisplay),
      modality,
      contextWindowTokens: inferModelContextWindow(id, rawCtx),
      ...(refMaxOut ? { maxOutputTokens: refMaxOut } : {}),
      ...(efforts && efforts.length > 0 ? { efforts } : {}),
      ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
      ...(costPerMillion ? { costPerMillion } : {}),
      family: extractModelFamily(id),
      source: 'live',
    });
  }
  return entries;
}

export async function syncModelCatalog(
  db: HostDatabase,
  runtime: ProviderRuntime,
  refreshExportedUsagePrices: () => void,
  input:
    | string
    | {
        providerId?: string;
        apiFormat?: 'openai' | 'openai-responses' | 'anthropic';
        baseUrl?: string;
        apiKey?: string;
        autoImportChatProfiles?: boolean;
      },
): Promise<
  ModelCatalogSyncResult & {
    models?: SyncedModelEntry[];
    source?: 'live' | 'fallback';
    counts?: Record<ModelModality, number>;
    profilesUpdated?: boolean;
    clientVersion?: string;
  }
> {
  const { config } = db.getModelConfigRow();
  const opts = typeof input === 'string' ? { providerId: input } : input ?? {};
  const provider = opts.providerId
    ? config.providers.find((p) => p.id === opts.providerId)
    : config.providers.find((p) => p.baseUrl !== 'demo://local') ?? config.providers[0];

  const providerId = provider?.id ?? opts.providerId ?? 'prov-demo';
  const baseUrl = opts.baseUrl?.trim() || provider?.baseUrl || 'demo://local';
  const apiFormat = opts.apiFormat || provider?.apiFormat || 'openai';
  const oauthProviderId = provider?.oauthProviderId;
  const isOAuth =
    !opts.apiKey &&
    provider?.authType === 'oauth' &&
    Boolean(provider.oauthAccountId) &&
    Boolean(runtime.oauthManager);
  const isCodexBackend =
    oauthProviderId === 'openai-codex' || baseUrl.toLowerCase().includes('chatgpt.com/backend-api/codex');
  const isCursorBackend =
    oauthProviderId === 'cursor' || baseUrl.toLowerCase().includes('api2.cursor.sh');
  const isGeminiNative =
    (oauthProviderId === 'google-gemini' || baseUrl.toLowerCase().includes('generativelanguage.googleapis.com')) &&
    !baseUrl.toLowerCase().includes('/openai');
  let apiKey =
    normalizeApiKeyInput(opts.apiKey) ??
    (provider ? resolveActiveProviderCredentials(provider).apiKey : undefined);
  let chatgptAccountId: string | null = null;
  const syncedAtMs = Date.now();

  if (baseUrl === 'demo://local') {
    const demoEntries: SyncedModelEntry[] = [
      {
        id: 'rokbot-demo-1',
        displayName: 'RokBot Demo',
        modality: 'chat',
        contextWindowTokens: 128_000,
        family: 'rokbot-demo',
        source: 'builtin',
      },
    ];
    return {
      ok: true,
      providerId,
      syncedAtMs,
      addedCount: 0,
      updatedCount: 0,
      totalCount: demoEntries.length,
      modelIds: demoEntries.map((m) => m.id),
      models: demoEntries,
      source: 'live',
      counts: countModelsByModality(demoEntries),
      error: null,
    };
  }

  const persistSyncedEntries = (
    entries: SyncedModelEntry[],
    source: 'live' | 'fallback',
    errMsg: string | null,
    clientVersion?: string,
  ) => {
    // Preserve user-added manual entries across re-syncs
    const existingV2 = db.getJsonScope<
      Record<
        string,
        { models: SyncedModelEntry[]; syncedAtMs: number; clientVersion?: string; source: 'live' | 'fallback'; error?: string | null }
      >
    >('model_catalog_synced_v2', {});
    const prevManual = (existingV2[providerId]?.models ?? []).filter((m) => m.source === 'manual');
    const seenIds = new Set(entries.map((m) => m.id.toLowerCase()));
    const combined = [...entries];
    for (const m of prevManual) {
      if (!seenIds.has(m.id.toLowerCase())) {
        seenIds.add(m.id.toLowerCase());
        combined.push(m);
      }
    }
    const mergedWithBuiltins = mergeBuiltinMediaModels(combined, {
      oauthProviderId,
      apiFormat,
      baseUrl,
    });

    const existingLegacy = db.getJsonScope<Record<string, string[]>>('model_catalog_synced', {});
    const prevIds = new Set(existingLegacy[providerId] ?? []);
    const modelIds = mergedWithBuiltins.map((m) => m.id);
    const addedCount = modelIds.filter((id) => !prevIds.has(id)).length;
    const updatedCount = modelIds.length - addedCount;
    existingLegacy[providerId] = modelIds;
    db.setJsonScope('model_catalog_synced', existingLegacy);

    existingV2[providerId] = {
      models: mergedWithBuiltins,
      syncedAtMs,
      ...(clientVersion ? { clientVersion } : {}),
      source,
      error: errMsg,
    };
    db.setJsonScope('model_catalog_synced_v2', existingV2);

    return { mergedWithBuiltins, modelIds, addedCount, updatedCount };
  };

  const syncProfilesFromLive = (entries: SyncedModelEntry[]): boolean => {
    if (!provider) return false;
    const liveChat = entries.filter((m) => m.modality === 'chat' && !m.hidden);
    if (liveChat.length === 0) return false;

    let changed = false;
    db.mutateModelConfig((cfg) => {
      const provProfiles = cfg.profiles.filter((p) => p.providerId === providerId);
      const liveById = new Map(liveChat.map((m) => [m.id, m]));

      // Always update context window / efforts on existing profiles that match live metadata.
      // Manual profiles keep their own window; `inherit` profiles only sync while the global default is auto.
      for (const p of provProfiles) {
        const live = liveById.get(p.model);
        if (live) {
          if (
            live.contextWindowTokens &&
            effectiveContextMode(p, cfg.compaction?.defaults) === 'auto' &&
            p.contextWindowTokens !== live.contextWindowTokens
          ) {
            const disabled = configuredContextLimits(p).summaryThresholdTokens === 0;
            p.contextWindowTokens = live.contextWindowTokens;
            if (!disabled) p.summaryThresholdTokens = defaultAutoCompactionThreshold(live.contextWindowTokens);
            changed = true;
          }
          if (live.efforts && live.efforts.length > 0 && p.effortsMode !== 'manual') {
            const nextEfforts = ['default', ...live.efforts.filter((e) => e !== 'default')] as EffortLevel[];
            const prevEfforts = p.efforts ?? [];
            if (
              prevEfforts.length !== nextEfforts.length ||
              prevEfforts.some((val, idx) => val !== nextEfforts[idx])
            ) {
              p.efforts = nextEfforts;
              changed = true;
            }
          }
        }
      }

      if (!opts.autoImportChatProfiles) {
        return { config: cfg };
      }

      // Determine if current profiles are exclusively outdated static fallback guesses
      const hasAnyMatchingLive = provProfiles.some((p) => liveById.has(p.model));
      const shouldSeedTopLive = provProfiles.length === 0 || (isOAuth && !hasAnyMatchingLive);
      if (shouldSeedTopLive) {
        const usedIds = new Set(cfg.profiles.map((p) => p.id));
        const isOpenRouterProv = isOpenRouterBaseUrl(baseUrl);
        const toSeed = isOpenRouterProv
          ? [
              ...liveChat.filter((m) => m.id === 'openrouter/free'),
              ...liveChat.filter((m) => m.id !== 'openrouter/free' && m.isFree).slice(0, 3),
              ...liveChat.filter((m) => m.id !== 'openrouter/free' && !m.isFree).slice(0, 2),
            ].slice(0, 6)
          : liveChat.slice(0, 6);
        const created: ModelProfile[] = [];
        for (const entry of toSeed) {
          const safeSlug = entry.id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'model';
          const provSlug = (oauthProviderId || providerId)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 16) || 'prov';
          let candId = `prof-${provSlug}-${safeSlug}`;
          let n = 2;
          while (usedIds.has(candId)) {
            candId = `prof-${provSlug}-${safeSlug}-${n++}`;
          }
          usedIds.add(candId);
          const ctx = entry.contextWindowTokens ?? 128_000;
          const inferredEfforts =
            entry.efforts && entry.efforts.length > 0
              ? entry.efforts
              : resolveModelCapabilities(entry.id).efforts;
          created.push({
            id: candId,
            name: `${provider.name} · ${entry.displayName}`,
            providerId,
            model: entry.id,
            efforts: (inferredEfforts.length > 0
              ? ['default', ...inferredEfforts.filter((e) => e !== 'default')]
              : ['default', 'low', 'medium', 'high']) as EffortLevel[],
            contextWindowTokens: ctx,
            summaryThresholdTokens: defaultAutoCompactionThreshold(ctx),
          });
        }

        if (isOAuth && !hasAnyMatchingLive && provProfiles.length > 0) {
          const oldIds = new Set(provProfiles.map((p) => p.id));
          const firstNewId = created[0]!.id;
          cfg.profiles = cfg.profiles.filter((p) => !oldIds.has(p.id));
          cfg.profiles.push(...created);
          if (cfg.defaultRoute && oldIds.has(cfg.defaultRoute.profileId)) {
            cfg.defaultRoute.profileId = firstNewId;
          }
          for (const [bid, br] of Object.entries(cfg.botRoutes)) {
            if (oldIds.has(br.profileId)) cfg.botRoutes[bid] = { ...br, profileId: firstNewId };
          }
          changed = true;
        } else {
          for (const prof of created) {
            if (!cfg.profiles.some((p) => p.providerId === providerId && p.model === prof.model)) {
              cfg.profiles.push(prof);
              changed = true;
            }
          }
        }
      }
      return { config: cfg };
    });
    return changed;
  };

  try {
    if (isOAuth && provider?.oauthAccountId && runtime.oauthManager) {
      const meta = await runtime.oauthManager.resolveAccessTokenWithMeta(provider.oauthAccountId);
      apiKey = meta.token;
      chatgptAccountId = meta.chatgptAccountId;
    }
    if (
      oauthProviderId?.startsWith('magpie:') &&
      runtime.magpiePlugins &&
      provider?.oauthAccountId
    ) {
      const mpId = oauthProviderId.slice('magpie:'.length);
      const mpEntries = await runtime.magpiePlugins.fetchModels(mpId, provider.oauthAccountId);
      const saved = persistSyncedEntries(mpEntries, 'live', null);
      const profilesUpdated = syncProfilesFromLive(mpEntries);
      return {
        ok: true,
        providerId,
        syncedAtMs,
        addedCount: saved.addedCount,
        updatedCount: saved.updatedCount,
        totalCount: saved.mergedWithBuiltins.length,
        modelIds: saved.modelIds,
        models: saved.mergedWithBuiltins,
        source: 'live',
        counts: countModelsByModality(saved.mergedWithBuiltins),
        profilesUpdated,
        error: null,
      };
    }
    if (isCursorBackend && apiKey) {
      const cursorEntries = await fetchCursorModels(apiKey, {
        refresh: true,
        fetchImpl: runtime.fetchImpl,
      });
      const saved = persistSyncedEntries(cursorEntries, 'live', null);
      const profilesUpdated = syncProfilesFromLive(cursorEntries);
      return {
        ok: true,
        providerId,
        syncedAtMs,
        addedCount: saved.addedCount,
        updatedCount: saved.updatedCount,
        totalCount: saved.mergedWithBuiltins.length,
        modelIds: saved.modelIds,
        models: saved.mergedWithBuiltins,
        source: 'live',
        counts: countModelsByModality(saved.mergedWithBuiltins),
        profilesUpdated,
        error: null,
      };
    }
    const fetchFn = runtime.fetchImpl ?? (globalThis.fetch as FetchLike);
    const isOpenRouter = isOpenRouterBaseUrl(baseUrl);
    if (isOpenRouter) {
      const cleanOrBase = baseUrl.replace(/\/+$/, '').replace(/\/models.*$/i, '');
      const orHeaders: Record<string, string> = {
        Accept: 'application/json',
        'HTTP-Referer': 'https://rokbot.dev',
        'X-Title': 'RokBot',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...(provider?.headers ?? {}),
      };
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 15_000);
      timer.unref?.();
      let allJson: unknown;
      let videoJson: unknown = null;
      try {
        const [allResp, vidResp] = await Promise.all([
          fetchFn(`${cleanOrBase}/models?output_modalities=all`, {
            method: 'GET',
            headers: orHeaders,
            signal: ac.signal,
          }),
          fetchFn(`${cleanOrBase}/videos/models`, {
            method: 'GET',
            headers: orHeaders,
            signal: ac.signal,
          }).catch(() => null),
        ]);
        if (!allResp.ok) {
          const txt = await allResp.text().catch(() => '');
          return {
            ok: false,
            providerId,
            syncedAtMs,
            addedCount: 0,
            updatedCount: 0,
            totalCount: 0,
            modelIds: [],
            error: `HTTP ${allResp.status}: ${txt.slice(0, 200)}`,
          };
        }
        allJson = await allResp.json();
        if (vidResp && vidResp.ok) {
          videoJson = await vidResp.json().catch(() => null);
        }
      } finally {
        clearTimeout(timer);
      }
      const orEntries = parseOpenRouterModelsPayload(allJson, videoJson);
      const saved = persistSyncedEntries(orEntries, 'live', null);
      const profilesUpdated = syncProfilesFromLive(saved.mergedWithBuiltins);
      refreshExportedUsagePrices();
      return {
        ok: true,
        providerId,
        syncedAtMs,
        addedCount: saved.addedCount,
        updatedCount: saved.updatedCount,
        totalCount: saved.mergedWithBuiltins.length,
        modelIds: saved.modelIds,
        models: saved.mergedWithBuiltins,
        source: 'live',
        counts: countModelsByModality(saved.mergedWithBuiltins),
        profilesUpdated,
        error: null,
      };
    }
    const url = (() => {
      const trimmed = baseUrl.replace(/\/+$/, '');
      if (isCodexBackend) {
        return `${trimmed}/models?client_version=${encodeURIComponent(CODEX_CLIENT_VERSION)}`;
      }
      if (isGeminiNative) {
        return joinUrl(trimmed, '/models');
      }
      if (apiFormat === 'anthropic') {
        if (trimmed.endsWith('/models')) return trimmed;
        try {
          const parsed = new URL(trimmed);
          if (parsed.pathname === '' || parsed.pathname === '/') {
            return `${trimmed}/v1/models`;
          }
        } catch {
          // non-URL relative base path
        }
      }
      return joinUrl(trimmed, '/models');
    })();

    const buildHeaders = (tok?: string): Record<string, string> => {
      if (isCodexBackend && tok) {
        return buildCodexOAuthHeaders(tok, chatgptAccountId);
      }
      const headers: Record<string, string> = {
        Accept: 'application/json',
        ...mergeProviderHeaders(resolveCommonProviderDefaultHeaders(baseUrl), provider?.headers),
      };
      if (apiFormat === 'anthropic') {
        headers['anthropic-version'] = '2023-06-01';
        if (isOAuth) {
          if (tok) headers.Authorization = `Bearer ${tok}`;
          headers['anthropic-beta'] = 'oauth-2025-04-20';
        } else if (tok) {
          headers['x-api-key'] = tok;
        }
      } else if (tok) {
        if (!isOAuth && (isGeminiNative || (/\/v1beta(?:\/|$)/i.test(baseUrl) && !/\/openai(?:\/|$)/i.test(baseUrl)))) {
          headers['x-goog-api-key'] = tok;
        } else {
          headers.Authorization = `Bearer ${tok}`;
        }
      }
      const oauthHeaders = isOAuth ? buildOAuthHeaders(oauthProviderId, tok, chatgptAccountId) : undefined;
      if (oauthHeaders) {
        Object.assign(headers, oauthHeaders);
      }
      return headers;
    };

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 12_000);
    timer.unref?.();
    let resp: Response;
    try {
      resp = await fetchFn(url, { method: 'GET', headers: buildHeaders(apiKey), signal: ac.signal });
      if (resp.status === 401 && isOAuth && provider?.oauthAccountId && runtime.oauthManager) {
        const meta = await runtime.oauthManager.resolveAccessTokenWithMeta(provider.oauthAccountId, {
          forceRefresh: true,
        });
        apiKey = meta.token;
        chatgptAccountId = meta.chatgptAccountId;
        resp = await fetchFn(url, { method: 'GET', headers: buildHeaders(apiKey), signal: ac.signal });
      }
    } finally {
      clearTimeout(timer);
    }

    if (!resp.ok) {
      const txt = await resp.text();
      // Anthropic OAuth tokens often receive 403/404 on /v1/models; fall back cleanly to curated models
      if (isOAuth && oauthProviderId === 'anthropic-claude' && (resp.status === 403 || resp.status === 404)) {
        const fallbackIds = ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'];
        const fallbackEntries: SyncedModelEntry[] = fallbackIds.map((id) => {
          const capEfforts = resolveModelCapabilities(id).efforts;
          return {
            id,
            displayName: inferModelDisplayName(id),
            modality: 'chat',
            contextWindowTokens: inferModelContextWindow(id),
            ...(capEfforts.length > 0 ? { efforts: capEfforts } : {}),
            family: extractModelFamily(id),
            source: 'fallback',
          };
        });
        const saved = persistSyncedEntries(fallbackEntries, 'fallback', null);
        const profilesUpdated = syncProfilesFromLive(saved.mergedWithBuiltins);
        return {
          ok: true,
          providerId,
          syncedAtMs,
          addedCount: saved.addedCount,
          updatedCount: saved.updatedCount,
          totalCount: saved.mergedWithBuiltins.length,
          modelIds: saved.modelIds,
          models: saved.mergedWithBuiltins,
          source: 'fallback',
          counts: countModelsByModality(saved.mergedWithBuiltins),
          profilesUpdated,
          error: null,
        };
      }
      return {
        ok: false,
        providerId,
        syncedAtMs,
        addedCount: 0,
        updatedCount: 0,
        totalCount: 0,
        modelIds: [],
        error: `HTTP ${resp.status}: ${txt.slice(0, 200)}`,
      };
    }

    const json = (await resp.json()) as Record<string, unknown>;
    const entries = isCodexBackend ? parseCodexModelsPayload(json) : parseModelList(json);

    const saved = persistSyncedEntries(
      entries,
      'live',
      null,
      isCodexBackend ? CODEX_CLIENT_VERSION : undefined,
    );
    const profilesUpdated = syncProfilesFromLive(saved.mergedWithBuiltins);
    refreshExportedUsagePrices();

    return {
      ok: true,
      providerId,
      syncedAtMs,
      addedCount: saved.addedCount,
      updatedCount: saved.updatedCount,
      totalCount: saved.mergedWithBuiltins.length,
      modelIds: saved.modelIds,
      models: saved.mergedWithBuiltins,
      source: 'live',
      counts: countModelsByModality(saved.mergedWithBuiltins),
      profilesUpdated,
      ...(isCodexBackend ? { clientVersion: CODEX_CLIENT_VERSION } : {}),
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      providerId,
      syncedAtMs,
      addedCount: 0,
      updatedCount: 0,
      totalCount: 0,
      modelIds: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function listModelCatalog(db: HostDatabase, getSyncedCatalog: () => ReturnType<typeof readSyncedCatalog>) {
  const { config } = db.getModelConfigRow();
  const syncedCatalogs = getSyncedCatalog();
  const provById = new Map(config.providers.map((prov) => [prov.id, prov]));
  const models: {
    id: string;
    efforts: EffortLevel[];
    source: 'provider' | 'reference';
    contextWindowTokens: number;
    summaryThresholdTokens: number;
  }[] = config.profiles.map((p) => {
    const limits = configuredContextLimits(p);
    const prov = provById.get(p.providerId);
    const contextWindowTokens = resolveEffectiveContextWindow(p, prov, {
      dataDir: db.dataDir,
      syncedCatalogs,
    });
    const derivedSummary = prov?.defaultSummaryThresholdTokens ?? defaultAutoCompactionThreshold(contextWindowTokens);
    const summaryThresholdTokens =
      limits.summaryThresholdTokens === 0
        ? 0
        : prov?.modelSummaryThresholds?.[p.model] ?? limits.summaryThresholdTokens ?? derivedSummary;
    return {
      id: p.model,
      efforts: resolveEffectiveProfileEfforts(p, syncedCatalogs[p.providerId]?.models),
      source: 'provider' as const,
      contextWindowTokens,
      summaryThresholdTokens,
    };
  });
  const syncedMap = db.getJsonScope<Record<string, string[]>>('model_catalog_synced', {});
  for (const [provId, ids] of Object.entries(syncedMap)) {
    const prov = provById.get(provId);
    const syncedEntries = syncedCatalogs[provId]?.models;
    for (const id of ids) {
      if (!models.some((m) => m.id === id)) {
        const hit = Array.isArray(syncedEntries) ? syncedEntries.find((m) => m.id === id) : undefined;
        const contextWindowTokens =
          prov?.modelContextWindows?.[id] ??
          hit?.contextWindowTokens ??
          prov?.defaultContextWindowTokens ??
          resolveModelReference(id, {
            dataDir: db.dataDir,
            providerId: provId,
            provider: prov,
            syncedCatalogs,
          }).contextWindowTokens ??
          128_000;
        models.push({
          id,
          efforts: ['default', 'low', 'medium', 'high'],
          source: 'provider',
          contextWindowTokens,
          summaryThresholdTokens: defaultAutoCompactionThreshold(contextWindowTokens),
        });
      }
    }
  }
  const reference: {
    id: string;
    efforts: EffortLevel[];
    source: 'reference';
    contextWindowTokens: number;
  }[] = [
    { id: 'rokbot-demo-1', efforts: ['default', 'low', 'medium', 'high'], source: 'reference', contextWindowTokens: 128_000 },
    { id: 'gpt-4.1', efforts: ['default', 'low', 'medium', 'high'], source: 'reference', contextWindowTokens: 1_047_576 },
    { id: 'claude-sonnet-4-20250514', efforts: ['default', 'low', 'medium', 'high'], source: 'reference', contextWindowTokens: 200_000 },
  ];
  for (const r of reference) {
    if (!models.some((m) => m.id === r.id)) {
      models.push({
        ...r,
        summaryThresholdTokens: defaultAutoCompactionThreshold(r.contextWindowTokens),
      });
    }
  }
  return { ok: true, models };
}
