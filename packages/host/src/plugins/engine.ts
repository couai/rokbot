import { createHmac } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeFetchUrl } from '../connectors/local-mcp.js';
import type { EventBus } from '../events/bus.js';
import type { McpStore } from '../mcp/store.js';
import type { ToolExecutionResult } from '../kernel/tools.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, forbidden, notFound } from '../util/http.js';
import { fetchWithTransientRetry } from '../util/fetch-retry.js';
import { newToken, uuid } from '../util/ids.js';
import {
  BUILTIN_PLUGIN_CATALOG,
  BUILTIN_PLUGIN_MAP,
} from './catalog.js';
import {
  compareSemver,
  fetchAndVerifyRemoteBundle,
  fetchRemoteRegistryItems,
  installBundleToDisk,
  pluginInstallDir,
  removePluginFromDisk,
  type RemotePluginBundle,
  type RemoteRegistryEntry,
} from './hot-plug.js';
import {
  CODING_WORKBENCH_MOUNT_PREFIX,
  CODING_WORKBENCH_PLUGIN_ID,
  fetchWorkbenchHealth,
  listWorkbenchProxyMachines,
  proxyWorkbenchJson,
  resolveWorkbenchTarget,
  type CodingWorkbenchRuntimeContext,
} from './coding-workbench-remote.js';
import {
  AGY_REMOTE_MOUNT_PREFIX,
  AGY_REMOTE_PLUGIN_ID,
  discoverAgyLanPorts,
  fetchAgyHealth,
  invalidateAgyUpstreamCache,
  resolveAgyTarget,
  testAgyPush,
  toggleAgyCaffeinate,
  type AgyRuntimeContext,
} from './agy-remote.js';
import {
  AGY_MAX_IMAGES_PER_MESSAGE,
  AGY_MAX_IMAGE_BYTES,
  AGY_MAX_TOTAL_IMAGE_BYTES,
  cancelAgyTask,
  createAgyTask,
  detectAgyImageMime,
  getAgyConversationDetail,
  listAgyConversations,
  listAgyProjects,
  normalizeAgyUpstreamInput,
  respondAgyInteraction,
  sendAgyMessage,
  updateAgyConversation,
  type AgyImageMediaInput,
} from './agy-remote-client.js';

export interface PluginToolExecutionContext {
  conversationAgentId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  readBoxFile?: (
    boxPath: string,
    maxBytes: number,
  ) => Promise<
    | { ok: true; bytes: Buffer; fileName: string }
    | { ok: false; error: string; code?: string }
  >;
}
import {
  createCooperativeToolSignal,
  raceWithAbort,
  resolveToolTimeoutMs,
} from '../kernel/engine/tool-timeout-policy.js';
import type { PluginTriggerEngine } from './triggers.js';
import {
  PLUGIN_CATEGORIES,
  PLUGIN_SLOTS,
  normalizePluginDeepLinkPrefix,
  sanitizePanelHtml,
  validatePluginManifest,
  type I18nText,
  type InstalledPluginRecord,
  type MarketplacePluginItem,
  type PluginActionResult,
  type PluginManifest,
  type PluginMemoryProviderDef,
  type PluginRuntimeDeepLink,
  type PluginRuntimePayload,
  type PluginRuntimeSlotItem,
  type PluginSlotDef,
  type PluginSlotName,
  type PluginToolDef,
  type PluginWidgetPayload,
} from './types.js';

const UI_TICKET_TTL_MS = 5 * 60_000;

interface UiTicketEntry {
  pluginId: string;
  userId: string;
  expiresAtMs: number;
}

const REMOVED_LEGACY_PLUGIN_IDS = [
  'ui-aurora-theme',
  'prompt-studio',
  'workspace-metrics',
  'quick-translate',
  'hello-world',
  'workspace-notes',
] as const;

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[<>&"']/g, (ch) =>
    ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : ch === '"' ? '&quot;' : '&#39;',
  );
}

function defaultConfigFromSchema(manifest: PluginManifest): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of manifest.configSchema ?? []) {
    if (field.defaultValue !== undefined) {
      out[field.key] = field.defaultValue;
    }
  }
  return out;
}

const SECRET_CONFIG_KEY_RE = /(secret|token|apikey|api_key|password|authorization|cookie|webhookurl|upstreamurl|privatekey)/i;

export function redactPluginConfig(config: Record<string, unknown> | undefined | null): Record<string, unknown> {
  if (!config || typeof config !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    if (SECRET_CONFIG_KEY_RE.test(k)) {
      if (typeof v === 'string' && v.length > 0) {
        out[k] = '[REDACTED]';
      } else if (v !== undefined && v !== null) {
        out[k] = '[REDACTED]';
      }
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = redactPluginConfig(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function sanitizePluginEventPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const rec = payload as Record<string, unknown>;
  if ('config' in rec && rec.config && typeof rec.config === 'object' && !Array.isArray(rec.config)) {
    return { ...rec, config: redactPluginConfig(rec.config as Record<string, unknown>) };
  }
  return rec;
}

export class PluginEngine {
  private readonly tickets = new Map<string, UiTicketEntry>();
  private bus?: EventBus;
  private agyRuntime?: AgyRuntimeContext;
  private workbenchRuntime?: CodingWorkbenchRuntimeContext;
  private triggers?: PluginTriggerEngine;
  private mcpStore?: McpStore;
  private fetchImpl: FetchLike;
  private onConnectorsChanged?: () => void;

  constructor(
    private readonly db: HostDatabase,
    opts: { bus?: EventBus; fetchImpl?: FetchLike } = {},
  ) {
    this.bus = opts.bus;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.ensureDefaultSeededPlugins();
  }

  attachConnectorsReloader(cb: () => void): void {
    this.onConnectorsChanged = cb;
  }

  private notifyConnectorsChanged(): void {
    try {
      this.onConnectorsChanged?.();
    } catch {
      // non-fatal
    }
  }

  private ensureDefaultSeededPlugins(): void {
    try {
      const placeholders = REMOVED_LEGACY_PLUGIN_IDS.map(() => '?').join(',');
      this.db.db.prepare(`DELETE FROM plugins WHERE id IN (${placeholders})`).run(...REMOVED_LEGACY_PLUGIN_IDS);
    } catch {
      // ignore on read-only or uninitialized DB
    }
  }

  attachBus(bus: EventBus): void {
    this.bus = bus;
  }

  attachAgyRuntime(runtime: AgyRuntimeContext): void {
    this.agyRuntime = runtime;
  }

  attachWorkbenchRuntime(runtime: CodingWorkbenchRuntimeContext): void {
    this.workbenchRuntime = runtime;
  }

  getWorkbenchRuntime(): CodingWorkbenchRuntimeContext | undefined {
    return this.workbenchRuntime;
  }

  attachTriggerEngine(triggers: PluginTriggerEngine): void {
    this.triggers = triggers;
  }

  attachMcpStore(store: McpStore): void {
    this.mcpStore = store;
  }

  getMcpStore(): McpStore | undefined {
    return this.mcpStore;
  }

  getTriggerEngine(): PluginTriggerEngine | undefined {
    return this.triggers;
  }

  getAgyRuntime(): AgyRuntimeContext | undefined {
    return this.agyRuntime;
  }

  setFetchImpl(fetchImpl: FetchLike): void {
    this.fetchImpl = fetchImpl;
  }

  private emitPluginEvent(payload: unknown): void {
    this.bus?.publishPluginEvent(sanitizePluginEventPayload(payload));
  }

  private mapPluginRow(row: Record<string, unknown>): InstalledPluginRecord {
    const id = String(row.id);
    const catalogManifest = BUILTIN_PLUGIN_MAP.get(id) ?? null;
    const rawManifest = safeJsonParse<Record<string, unknown>>(row.manifest_json, {});

    const sourceRaw = String(row.source ?? '');
    const source: InstalledPluginRecord['source'] =
      id === 'cua-driver'
        ? 'builtin'
        : sourceRaw === 'custom'
          ? 'custom'
          : sourceRaw === 'builtin'
            ? 'builtin'
            : 'marketplace';

    const rawVersion =
      rawManifest && typeof rawManifest.version === 'string' ? rawManifest.version.trim() : '';
    const useOfficialCatalogManifest =
      source !== 'custom' &&
      !row.third_party &&
      Boolean(catalogManifest) &&
      (!rawVersion || compareSemver(rawVersion, catalogManifest!.version) <= 0);
    const manifest: PluginManifest | null = useOfficialCatalogManifest
      ? catalogManifest
      : rawManifest && typeof rawManifest.id === 'string'
        ? (rawManifest as unknown as PluginManifest)
        : catalogManifest;

    const rawConfig = safeJsonParse<Record<string, unknown>>(row.config_json, {});
    const config = manifest ? { ...defaultConfigFromSchema(manifest), ...rawConfig } : rawConfig;

    const fallbackName = String(row.name ?? id);
    const fallbackDesc = String(row.description ?? '');
    const nameI18n: I18nText = manifest?.name ?? { zh: fallbackName, en: fallbackName };
    const descriptionI18n: I18nText = manifest?.description ?? { zh: fallbackDesc, en: fallbackDesc };

    const capabilities = safeJsonParse<string[]>(row.capabilities_json, []);
    const permissions = manifest?.permissions ?? capabilities;
    const hasUi =
      Boolean(row.has_ui) ||
      Boolean(manifest?.ui?.panelHtml || manifest?.ui?.slots?.length || (manifest?.ui?.themeTokens && Object.keys(manifest.ui.themeTokens).length > 0));

    return {
      id,
      name: id === 'cua-driver' ? fallbackName : nameI18n.en,
      nameI18n,
      description: id === 'cua-driver' ? fallbackDesc : descriptionI18n.en,
      descriptionI18n,
      icon: String(row.icon ?? manifest?.icon ?? 'puzzle'),
      category: String(row.category ?? manifest?.category ?? 'general'),
      version: String(row.version ?? manifest?.version ?? '1.0.0'),
      author: manifest?.author ?? (id === 'cua-driver' ? 'RokBot Official' : 'Community'),
      experimental: Boolean(row.experimental),
      thirdParty: Boolean(row.third_party),
      removable: row.removable !== undefined ? Boolean(row.removable) : id !== 'cua-driver',
      enabled: Boolean(row.enabled),
      available: row.available !== undefined ? Boolean(row.available) : true,
      running: Boolean(row.running ?? row.enabled),
      hasUi,
      source,
      overridingBuiltin: Boolean(manifest && BUILTIN_PLUGIN_MAP.has(id) && source !== 'builtin' && row.third_party),
      ...(manifest?.events ? { events: manifest.events } : {}),
      ...(manifest?.promptInstructions ? { promptInstructions: manifest.promptInstructions } : {}),
      capabilities,
      permissions,
      config,
      manifest,
      updatedAtMs: Number(row.updated_at_ms ?? row.created_at_ms ?? 0),
      createdAtMs: Number(row.created_at_ms ?? 0),
    };
  }

  listInstalled(): InstalledPluginRecord[] {
    const rows = this.db.db
      .prepare("SELECT * FROM plugins WHERE id != 'cua-driver' ORDER BY name ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapPluginRow(r));
  }

  getInstalled(pluginId: string): InstalledPluginRecord | null {
    const row = this.db.db.prepare('SELECT * FROM plugins WHERE id = ?').get(pluginId) as Record<string, unknown> | undefined;
    return row ? this.mapPluginRow(row) : null;
  }

  listMarketplace(query = '', category = 'all'): {
    items: MarketplacePluginItem[];
    registries: unknown[];
    categories: string[];
  } {
    const q = query.trim().toLowerCase();
    const cat = category.trim().toLowerCase();
    const installedMap = new Map(this.listInstalled().map((p) => [p.id, p]));

    const catalogItems: MarketplacePluginItem[] = BUILTIN_PLUGIN_CATALOG.map((manifest) => {
      const installed = installedMap.get(manifest.id);
      return {
        id: manifest.id,
        name: manifest.name,
        description: manifest.description,
        version: manifest.version,
        author: manifest.author,
        icon: manifest.icon,
        category: manifest.category,
        builtin: false,
        installed: Boolean(installed),
        enabled: installed?.enabled ?? false,
        experimental: false,
        permissions: manifest.permissions,
        config: installed?.config ?? defaultConfigFromSchema(manifest),
        configSchema: manifest.configSchema ?? [],
        hasUi: Boolean(
          manifest.ui?.panelHtml ||
            manifest.ui?.slots?.length ||
            (manifest.ui?.themeTokens && Object.keys(manifest.ui.themeTokens).length > 0),
        ),
        tools: manifest.tools ?? [],
        slashCommands: manifest.slashCommands ?? [],
        slots: manifest.ui?.slots ?? [],
        themeTokens: manifest.ui?.themeTokens ?? {},
      };
    });

    const items = catalogItems.filter((item) => {
      if (cat && cat !== 'all' && item.category.toLowerCase() !== cat) return false;
      if (q) {
        const hay = `${item.id} ${item.name.en} ${item.name.zh} ${item.description.en} ${item.description.zh} ${item.category}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const registries = this.db.getJsonScope<unknown[]>('plugin_registries', []);
    return {
      items,
      registries,
      categories: ['all', ...PLUGIN_CATEGORIES],
    };
  }

  async listMarketplaceWithRemote(
    query = '',
    category = 'all',
    opts: { allowLocalHttp?: boolean } = {},
  ): Promise<{
    items: MarketplacePluginItem[];
    registries: unknown[];
    categories: string[];
    errors: Array<{ url: string; error: string }>;
  }> {
    const base = this.listMarketplace(query, category);
    const registries = this.db.getJsonScope<RemoteRegistryEntry[]>('plugin_registries', []);
    if (!Array.isArray(registries) || registries.length === 0) {
      return { ...base, errors: [] };
    }
    const q = query.trim().toLowerCase();
    const cat = category.trim().toLowerCase();
    const installedMap = new Map(this.listInstalled().map((p) => [p.id, p]));
    const { items: remoteItems, errors } = await fetchRemoteRegistryItems(registries, {
      fetchImpl: this.fetchImpl,
      allowLocalHttp: opts.allowLocalHttp,
    });

    const byId = new Map<string, MarketplacePluginItem>(
      base.items.map((i) => {
        const inst = installedMap.get(i.id);
        return [
          i.id,
          {
            ...i,
            installedVersion: inst?.version ?? null,
            updateAvailable: Boolean(inst && compareSemver(i.version, inst.version) > 0),
            overridingBuiltin: Boolean(inst?.overridingBuiltin),
            canOverrideBuiltin: false,
          },
        ];
      }),
    );
    for (const remote of remoteItems) {
      const existing = byId.get(remote.id);
      if (existing) {
        const remoteHasBundle = Boolean(remote.bundle || remote.bundleUrl);
        const remoteNewer = compareSemver(remote.version, existing.version) > 0;
        if (remoteHasBundle || remoteNewer) {
          const inst = installedMap.get(remote.id);
          byId.set(remote.id, {
            ...existing,
            version: remoteNewer ? remote.version : existing.version,
            installedVersion: inst?.version ?? existing.installedVersion ?? null,
            updateAvailable: Boolean(inst && compareSemver(remoteNewer ? remote.version : existing.version, inst.version) > 0),
            overridingBuiltin: Boolean(inst?.overridingBuiltin),
            canOverrideBuiltin: remoteHasBundle,
            ...(remote.registryUrl ? { registryUrl: remote.registryUrl } : {}),
            ...(remote.bundleUrl ? { bundleUrl: remote.bundleUrl } : {}),
            ...(remote.sha256 ? { sha256: remote.sha256 } : {}),
          } as MarketplacePluginItem);
        }
        continue;
      }
      if (cat && cat !== 'all' && remote.category.toLowerCase() !== cat) continue;
      if (q) {
        const hay = `${remote.id} ${remote.name.en} ${remote.name.zh} ${remote.description.en} ${remote.description.zh} ${remote.category}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const installed = installedMap.get(remote.id);
      const copy: MarketplacePluginItem & { source?: string; registryUrl?: string; bundleUrl?: string; sha256?: string } = {
        ...remote,
        installed: Boolean(installed),
        installedVersion: installed?.version ?? null,
        updateAvailable: Boolean(installed && compareSemver(remote.version, installed.version) > 0),
        enabled: installed?.enabled ?? false,
        builtin: false,
      };
      delete (copy as { bundle?: unknown }).bundle;
      byId.set(remote.id, copy);
    }

    return {
      items: Array.from(byId.values()),
      registries,
      categories: base.categories,
      errors,
    };
  }

  async installRemoteOrBundlePlugin(
    input: {
      pluginId?: string;
      manifest?: unknown;
      config?: Record<string, unknown>;
      machineId?: string;
      bundle?: RemotePluginBundle;
      registryUrl?: string;
      allowBuiltinOverride?: boolean;
    },
    opts: { allowLocalHttp?: boolean } = {},
  ): Promise<InstalledPluginRecord> {
    const allowOverride = input.allowBuiltinOverride !== false;
    if (input.bundle && input.bundle.manifest && Array.isArray(input.bundle.files)) {
      const normalized = validatePluginManifest({
        ...input.bundle.manifest,
        category: input.bundle.manifest.category ?? 'productivity',
      }, { allowBuiltinId: allowOverride });
      if (!allowOverride && (normalized.id === 'cua-driver' || BUILTIN_PLUGIN_MAP.has(normalized.id))) {
        throw forbidden(`Built-in plugin "${normalized.id}" override is disabled`);
      }
      await installBundleToDisk({
        dataDir: this.db.dataDir,
        pluginId: normalized.id,
        manifest: input.bundle.manifest,
        files: input.bundle.files,
        registryUrl: input.registryUrl ?? null,
      });
      const rec = this.upsertManifestPlugin(normalized, {
        source: 'custom',
        config: input.config,
        machineId: input.machineId,
      });
      if (normalized.id === AGY_REMOTE_PLUGIN_ID) invalidateAgyUpstreamCache();
      return rec;
    }

    const pluginId = String(input.pluginId ?? '').trim().toLowerCase();
    if (!pluginId || input.manifest !== undefined) {
      return this.installPlugin(input);
    }
    if (pluginId === 'cua-driver' && !allowOverride) {
      return this.installPlugin(input);
    }

    const registries = this.db.getJsonScope<RemoteRegistryEntry[]>('plugin_registries', []);
    const { items: remoteItems } = await fetchRemoteRegistryItems(registries, {
      fetchImpl: this.fetchImpl,
      allowLocalHttp: opts.allowLocalHttp,
    });
    const match = remoteItems.find((i) => i.id === pluginId);
    if (!match) {
      if (BUILTIN_PLUGIN_MAP.has(pluginId) || pluginId === 'cua-driver') {
        return this.installPlugin(input);
      }
      throw notFound(`unknown marketplace plugin: ${pluginId}`);
    }
    if (!allowOverride && BUILTIN_PLUGIN_MAP.has(pluginId)) {
      return this.installPlugin(input);
    }
    const bundle =
      match.bundle?.manifest && Array.isArray(match.bundle.files)
        ? match.bundle
        : match.bundleUrl
          ? await fetchAndVerifyRemoteBundle({
              bundleUrl: match.bundleUrl,
              expectedSha256: match.sha256,
              fetchImpl: this.fetchImpl,
              allowLocalHttp: opts.allowLocalHttp,
            })
          : null;
    if (!bundle) {
      throw badRequest(`Plugin "${pluginId}" does not contain an installable bundle`);
    }
    const normalized = validatePluginManifest({
      ...bundle.manifest,
      category: bundle.manifest.category ?? match.category ?? 'productivity',
    });
    await installBundleToDisk({
      dataDir: this.db.dataDir,
      pluginId: normalized.id,
      manifest: bundle.manifest,
      files: bundle.files,
      registryUrl: match.registryUrl,
    });
    return this.upsertManifestPlugin(normalized, {
      source: 'custom',
      config: input.config,
      machineId: input.machineId,
    });
  }

  private upsertManifestPlugin(
    manifest: PluginManifest,
    opts: {
      source: 'marketplace' | 'custom';
      config?: Record<string, unknown>;
      enabled?: boolean;
      machineId?: string;
    },
  ): InstalledPluginRecord {
    const existing = this.getInstalled(manifest.id);
    const now = Date.now();
    const baseConfig = defaultConfigFromSchema(manifest);
    const mergedConfig = this.validateConfigValues(manifest, {
      ...baseConfig,
      ...(existing?.config ?? {}),
      ...(opts.config ?? {}),
    });

    const hasUi = Boolean(
      manifest.ui?.panelHtml ||
        manifest.ui?.slots?.length ||
        (manifest.ui?.themeTokens && Object.keys(manifest.ui.themeTokens).length > 0),
    );
    const enabled = opts.enabled !== false ? 1 : 0;
    const thirdParty = opts.source === 'custom' ? 1 : 0;

    this.db.db
      .prepare(
        `INSERT INTO plugins (
           id, machine_id, name, description, icon, category, version,
           experimental, third_party, removable, enabled, available, running,
           has_ui, ui_json, capabilities_json, manifest_json, config_json, source,
           updated_at_ms, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 1, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           machine_id = excluded.machine_id,
           name = excluded.name,
           description = excluded.description,
           icon = excluded.icon,
           category = excluded.category,
           version = excluded.version,
           third_party = excluded.third_party,
           enabled = excluded.enabled,
           running = excluded.running,
           has_ui = excluded.has_ui,
           ui_json = excluded.ui_json,
           capabilities_json = excluded.capabilities_json,
           manifest_json = excluded.manifest_json,
           config_json = excluded.config_json,
           source = excluded.source,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        manifest.id,
        opts.machineId ?? 'local',
        manifest.name.en,
        manifest.description.en,
        manifest.icon,
        manifest.category,
        manifest.version,
        thirdParty,
        enabled,
        enabled,
        hasUi ? 1 : 0,
        manifest.ui ? JSON.stringify(manifest.ui) : null,
        JSON.stringify(manifest.permissions),
        JSON.stringify(manifest),
        JSON.stringify(mergedConfig),
        opts.source,
        now,
        existing?.createdAtMs ?? now,
      );

    const record = this.getInstalled(manifest.id)!;
    this.emitPluginEvent({
      type: opts.source === 'custom' ? 'custom_upserted' : 'installed',
      ok: true,
      pluginId: manifest.id,
      installed: manifest.id,
      enabled: record.enabled,
    });
    if (manifest.connectors?.length || existing?.manifest?.connectors?.length) {
      this.notifyConnectorsChanged();
    }
    return record;
  }

  installPlugin(input: {
    pluginId?: string;
    manifest?: unknown;
    config?: Record<string, unknown>;
    machineId?: string;
  }): InstalledPluginRecord {
    if (input.manifest !== undefined) {
      const manifest = validatePluginManifest(input.manifest);
      return this.upsertManifestPlugin(manifest, {
        source: 'marketplace',
        config: input.config,
        machineId: input.machineId,
      });
    }

    const pluginId = String(input.pluginId ?? '').trim();
    if (!pluginId) throw badRequest('pluginId or manifest is required');

    if (pluginId === 'cua-driver') {
      // Backward compatibility for legacy clients: computer control is now built-in.
      this.db.setJsonScope('computer_control', { enabled: true });
      try {
        this.db.db
          .prepare('UPDATE plugins SET enabled = 1, running = 1, updated_at_ms = ? WHERE id = ?')
          .run(Date.now(), 'cua-driver');
      } catch {
        // ignore if legacy row absent
      }
      const existing = this.getInstalled('cua-driver');
      this.emitPluginEvent({ type: 'installed', ok: true, pluginId, installed: pluginId });
      if (existing) return existing;
      return {
        id: 'cua-driver',
        name: 'Computer Control (Native)',
        nameI18n: { zh: '内置电脑控制', en: 'Computer Control (Native)' },
        description: 'Built-in native desktop computer control',
        descriptionI18n: { zh: '内置原生桌面操控能力', en: 'Built-in native desktop computer control' },
        icon: 'monitor',
        category: 'automation',
        version: '2.0.0',
        author: 'RokBot Official',
        experimental: false,
        thirdParty: false,
        removable: false,
        enabled: true,
        available: true,
        running: true,
        hasUi: false,
        source: 'builtin',
        overridingBuiltin: false,
        capabilities: ['cua', 'cua-v2', 'screen', 'input', 'accessibility'],
        permissions: ['cua', 'screen', 'input', 'accessibility'],
        config: {},
        manifest: null,
        updatedAtMs: Date.now(),
        createdAtMs: Date.now(),
      };
    }

    const catalogManifest = BUILTIN_PLUGIN_MAP.get(pluginId);
    if (!catalogManifest) {
      throw notFound(`unknown marketplace plugin: ${pluginId}`);
    }

    return this.upsertManifestPlugin(catalogManifest, {
      source: 'marketplace',
      config: input.config,
      machineId: input.machineId,
    });
  }

  createCustomPlugin(input: { manifest: unknown; config?: Record<string, unknown>; enabled?: boolean }): InstalledPluginRecord {
    const manifest = validatePluginManifest(input.manifest);
    return this.upsertManifestPlugin(manifest, {
      source: 'custom',
      config: input.config,
      enabled: input.enabled,
    });
  }

  private validateConfigValues(manifest: PluginManifest | null, candidate: Record<string, unknown>): Record<string, unknown> {
    const schemaMap = new Map((manifest?.configSchema ?? []).map((f) => [f.key, f]));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(candidate)) {
      const field = schemaMap.get(k);
      if (!field) {
        out[k] = v;
        continue;
      }
      if (field.type === 'boolean') {
        if (typeof v === 'boolean') out[k] = v;
        else if (v === 'true' || v === 1) out[k] = true;
        else if (v === 'false' || v === 0) out[k] = false;
        else throw badRequest(`config.${k} must be a boolean`);
      } else if (field.type === 'select') {
        const s = String(v ?? '');
        if (field.options && field.options.length > 0 && !field.options.includes(s)) {
          throw badRequest(`config.${k} must be one of: ${field.options.join(', ')}`);
        }
        out[k] = s;
      } else if (field.type === 'number') {
        const num = Number(v);
        if (!Number.isFinite(num)) throw badRequest(`config.${k} must be a number`);
        out[k] = num;
      } else {
        if (typeof v !== 'string' && typeof v !== 'number') {
          throw badRequest(`config.${k} must be a string`);
        }
        out[k] = String(v);
      }
    }
    return out;
  }

  updateConfig(pluginId: string, patch: Record<string, unknown>): InstalledPluginRecord {
    const existing = this.getInstalled(pluginId);
    if (!existing) throw notFound(`plugin not found: ${pluginId}`);
    let normalizedPatch = patch;
    if (pluginId === AGY_REMOTE_PLUGIN_ID && typeof patch.upstreamUrl === 'string') {
      const parsed = normalizeAgyUpstreamInput(patch.upstreamUrl);
      if (parsed) {
        normalizedPatch = {
          ...patch,
          upstreamUrl: parsed.origin,
          ...(patch.defaultProjectId === undefined && parsed.projectId ? { defaultProjectId: parsed.projectId } : {}),
        };
      }
    }
    const nextConfig = this.validateConfigValues(existing.manifest, {
      ...existing.config,
      ...normalizedPatch,
    });
    const now = Date.now();
    this.db.db
      .prepare('UPDATE plugins SET config_json = ?, updated_at_ms = ? WHERE id = ?')
      .run(JSON.stringify(nextConfig), now, pluginId);
    const updated = this.getInstalled(pluginId)!;
    if (pluginId === AGY_REMOTE_PLUGIN_ID) {
      invalidateAgyUpstreamCache();
    }
    this.emitPluginEvent({ type: 'configured', ok: true, pluginId, config: updated.config });
    return updated;
  }

  async reloadPlugin(pluginId?: string): Promise<{ ok: true; pluginId: string | null; plugins: InstalledPluginRecord[] }> {
    const targets = pluginId ? [this.getInstalled(pluginId)].filter((p): p is InstalledPluginRecord => Boolean(p)) : this.listInstalled();
    if (pluginId && targets.length === 0) throw notFound(`plugin not found: ${pluginId}`);
    const now = Date.now();
    for (const p of targets) {
      let nextManifest = p.manifest;
      try {
        const dir = pluginInstallDir(this.db.dataDir, p.id);
        const raw = await fs.readFile(path.join(dir, 'rokbot-plugin.json'), 'utf8');
        nextManifest = validatePluginManifest(JSON.parse(raw), { allowBuiltinId: true });
      } catch {
        // no disk override
      }
      if (nextManifest) {
        this.db.db
          .prepare('UPDATE plugins SET version = ?, manifest_json = ?, updated_at_ms = ? WHERE id = ?')
          .run(nextManifest.version, JSON.stringify(nextManifest), now, p.id);
      } else {
        this.db.db.prepare('UPDATE plugins SET updated_at_ms = ? WHERE id = ?').run(now, p.id);
      }
      if (p.id === AGY_REMOTE_PLUGIN_ID) invalidateAgyUpstreamCache();
    }
    this.emitPluginEvent({ type: 'reloaded', ok: true, pluginId: pluginId ?? null });
    this.notifyConnectorsChanged();
    return { ok: true, pluginId: pluginId ?? null, plugins: this.listInstalled() };
  }

  getEnabledPromptInstructions(lang: 'zh' | 'en' = 'zh'): Array<{ pluginId: string; name: string; instructions: string }> {
    const out: Array<{ pluginId: string; name: string; instructions: string }> = [];
    for (const p of this.listInstalled()) {
      if (!p.enabled) continue;
      const raw = p.promptInstructions ?? p.manifest?.promptInstructions;
      if (!raw) continue;
      const instructions = typeof raw === 'string' ? raw.trim() : (lang === 'zh' ? raw.zh || raw.en : raw.en || raw.zh).trim();
      if (!instructions) continue;
      out.push({ pluginId: p.id, name: p.nameI18n[lang] || p.name, instructions });
    }
    return out;
  }

  listEnabledMemoryProviderPlugins(): Array<{ plugin: InstalledPluginRecord; def: PluginMemoryProviderDef }> {
    const out: Array<{ plugin: InstalledPluginRecord; def: PluginMemoryProviderDef }> = [];
    for (const p of this.listInstalled()) {
      if (!p.enabled) continue;
      const def = p.manifest?.memoryProvider;
      if (!def || !def.endpoints?.recall?.path) continue;
      out.push({ plugin: p, def });
    }
    return out;
  }

  getMemoryProviderPlugin(pluginId: string): { plugin: InstalledPluginRecord; def: PluginMemoryProviderDef } | null {
    if (!pluginId) return null;
    const p = this.getInstalled(pluginId);
    if (!p || !p.enabled) return null;
    const def = p.manifest?.memoryProvider;
    if (!def || !def.endpoints?.recall?.path) return null;
    return { plugin: p, def };
  }

  togglePlugin(pluginId: string, enabled: boolean): InstalledPluginRecord {
    const existing = this.getInstalled(pluginId);
    if (!existing) throw notFound(`plugin not found: ${pluginId}`);
    const flag = enabled ? 1 : 0;
    this.db.db
      .prepare('UPDATE plugins SET enabled = ?, running = ?, updated_at_ms = ? WHERE id = ?')
      .run(flag, flag, Date.now(), pluginId);
    const updated = this.getInstalled(pluginId)!;
    this.emitPluginEvent({ type: 'toggled', ok: true, pluginId, toggled: pluginId, enabled: Boolean(enabled) });
    if (existing.manifest?.connectors?.length) this.notifyConnectorsChanged();
    return updated;
  }

  uninstallPlugin(pluginId: string): { revertedToBuiltin?: boolean } {
    if (pluginId === 'cua-driver') {
      throw forbidden(`builtin computer control ("${pluginId}") cannot be uninstalled; disable it in Settings -> Computers instead`);
    }
    const existing = this.getInstalled(pluginId);
    if (!existing) return {};
    if (existing.overridingBuiltin && BUILTIN_PLUGIN_MAP.has(pluginId)) {
      const builtin = BUILTIN_PLUGIN_MAP.get(pluginId)!;
      void removePluginFromDisk(this.db.dataDir, pluginId);
      this.upsertManifestPlugin(builtin, {
        source: 'marketplace',
        config: existing.config,
        enabled: existing.enabled,
      });
      if (pluginId === AGY_REMOTE_PLUGIN_ID) invalidateAgyUpstreamCache();
      this.emitPluginEvent({ type: 'reverted', ok: true, pluginId });
      return { revertedToBuiltin: true };
    }
    if (!existing.removable) {
      throw forbidden(`builtin plugin "${pluginId}" cannot be uninstalled; disable it instead`);
    }
    this.db.db.prepare('DELETE FROM plugins WHERE id = ?').run(pluginId);
    void removePluginFromDisk(this.db.dataDir, pluginId);
    this.emitPluginEvent({ type: 'uninstalled', ok: true, pluginId, uninstalled: pluginId });
    if (existing.manifest?.connectors?.length) this.notifyConnectorsChanged();
    return {};
  }

  private hydrateSlotDefs(plugin: InstalledPluginRecord, _agentId: string): PluginSlotDef[] {
    const slots = plugin.manifest?.ui?.slots ?? [];
    if (plugin.id === AGY_REMOTE_PLUGIN_ID) {
      const showHome = plugin.config.showHomeShortcut !== false;
      return showHome ? slots : slots.filter((s) => s.slot !== 'home.banner');
    }
    return slots;
  }

  private collectPluginDeepLinks(plugin: InstalledPluginRecord): PluginRuntimeDeepLink[] {
    const out: PluginRuntimeDeepLink[] = [];
    const seen = new Set<string>();
    const tabs = plugin.manifest?.ui?.workbenchTabs ?? [];
    const firstIframeTab = tabs.find((t) => t.renderMode === 'iframe' || t.entryUrl);

    const addRule = (
      rawPrefix: string | undefined,
      opts: {
        openMode?: 'workbench' | 'panel';
        workbenchTabId?: string;
        title?: I18nText;
        icon?: string;
      } = {},
    ) => {
      if (!rawPrefix) return;
      const prefix = normalizePluginDeepLinkPrefix(rawPrefix, plugin.id);
      if (!prefix || seen.has(prefix)) return;
      seen.add(prefix);
      const matchedTab = opts.workbenchTabId
        ? tabs.find((t) => t.id === opts.workbenchTabId)
        : tabs.find((t) => {
            const tabPrefix = t.entryUrl ? normalizePluginDeepLinkPrefix(t.entryUrl, plugin.id) : null;
            return tabPrefix === prefix;
          });
      const resolvedTabId = opts.workbenchTabId ?? matchedTab?.id;
      const openMode: 'workbench' | 'panel' =
        opts.openMode ?? (resolvedTabId ? 'workbench' : 'panel');
      out.push({
        pluginId: plugin.id,
        pluginName: plugin.nameI18n,
        pathPrefix: prefix,
        openMode,
        ...(resolvedTabId ? { workbenchTabId: resolvedTabId } : {}),
        title: opts.title ?? matchedTab?.title ?? plugin.nameI18n,
        icon: opts.icon ?? matchedTab?.icon ?? plugin.icon,
      });
    };

    const declared = plugin.manifest?.deepLinks ?? plugin.manifest?.ui?.deepLinks;
    if (declared && declared.length > 0) {
      for (const def of declared) {
        addRule(def.pathPrefix, {
          openMode: def.openMode,
          workbenchTabId: def.workbenchTabId,
          title: def.title,
          icon: def.icon,
        });
      }
      return out;
    }

    // Backwards-compatible auto-derivation for manifests without an explicit `deepLinks` field
    for (const tab of tabs) {
      if (tab.entryUrl) {
        addRule(tab.entryUrl, {
          openMode: 'workbench',
          workbenchTabId: tab.id,
          title: tab.title,
          icon: tab.icon,
        });
      }
    }
    if (plugin.manifest?.proxy?.mount) {
      addRule(plugin.manifest.proxy.mount, {
        openMode: firstIframeTab ? 'workbench' : 'panel',
        workbenchTabId: firstIframeTab?.id,
        title: firstIframeTab?.title ?? plugin.nameI18n,
        icon: firstIframeTab?.icon ?? plugin.icon,
      });
    }
    if (plugin.hasUi) {
      addRule(`/plugin-ui/${plugin.id}`, {
        openMode: 'panel',
        title: plugin.nameI18n,
        icon: plugin.icon,
      });
    }
    return out;
  }

  buildRuntime(agentId = 'main'): PluginRuntimePayload {
    const installed = this.listInstalled();
    const enabledPlugins = installed.filter((p) => p.enabled);

    const themeTokens: Record<string, string> = {};
    const slots: Record<PluginSlotName, PluginRuntimeSlotItem[]> = {
      'home.banner': [],
      'chat.banner': [],
      'chat.header.actions': [],
      'chat.composer.actions': [],
      'chat.message.actions': [],
      'botDetail.sections': [],
      'settings.panel': [],
      'message.card': [],
      'workspace.workbench': [],
      'computer.node.card': [],
    };
    const workbenchTabs: PluginRuntimePayload['workbenchTabs'] = [];
    const deepLinks: PluginRuntimeDeepLink[] = [];
    const slashCommands: PluginRuntimePayload['slashCommands'] = [];
    const tools: PluginRuntimePayload['tools'] = [];

    for (const plugin of enabledPlugins) {
      if (plugin.manifest?.ui?.themeTokens) {
        Object.assign(themeTokens, plugin.manifest.ui.themeTokens);
      }

      for (const tab of plugin.manifest?.ui?.workbenchTabs ?? []) {
        workbenchTabs.push({
          ...tab,
          ...(tab.entryUrl ? { uiPath: tab.entryUrl } : {}),
          pluginId: plugin.id,
          pluginName: plugin.nameI18n,
        });
      }

      for (const dl of this.collectPluginDeepLinks(plugin)) {
        deepLinks.push(dl);
      }

      const hydratedSlots = this.hydrateSlotDefs(plugin, agentId);
      for (const s of hydratedSlots) {
        slots[s.slot].push({
          pluginId: plugin.id,
          pluginName: plugin.nameI18n,
          slotDefId: s.id,
          slot: s.slot,
          title: s.title,
          kind: s.kind,
          ...(s.icon ? { icon: s.icon } : {}),
          ...(s.badgeText ? { badgeText: s.badgeText } : {}),
          ...(s.widget ? { widget: s.widget } : {}),
          ...(s.actionId ? { actionId: s.actionId } : {}),
        });
      }

      for (const cmd of plugin.manifest?.slashCommands ?? []) {
        slashCommands.push({
          ...cmd,
          pluginId: plugin.id,
          pluginName: plugin.nameI18n,
        });
      }

      for (const tool of plugin.manifest?.tools ?? []) {
        tools.push({
          ...tool,
          pluginId: plugin.id,
        });
      }
    }

    workbenchTabs.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

    const mountedPlugins = enabledPlugins.map((p) => ({
      id: p.id,
      mountPrefix: p.id === 'coding-workbench' || p.id === 'agy-remote' ? `/plugins/${p.id}` : `/plugin-ui/${encodeURIComponent(p.id)}`,
      hasUi: Boolean(p.hasUi),
      capabilities: {
        workbenchTabs: (p.manifest?.ui?.workbenchTabs?.length ?? 0) > 0,
        deepLinks: this.collectPluginDeepLinks(p).length > 0,
        tools: (p.manifest?.tools?.length ?? 0) > 0,
        slashCommands: (p.manifest?.slashCommands?.length ?? 0) > 0,
      },
    }));

    return {
      ok: true,
      themeTokens,
      slots,
      workbenchTabs,
      deepLinks,
      slashCommands,
      tools,
      plugins: enabledPlugins,
      mountedPlugins,
    } as PluginRuntimePayload;
  }

  getEffectiveUserPlugins(): Array<{
    id: string;
    name: string;
    nameI18n: I18nText;
    description: string;
    version: string;
    category: string;
    enabled: boolean;
    hasUi: boolean;
    source: string;
    config: Record<string, unknown>;
    themeTokens: Record<string, string>;
    slots: PluginSlotDef[];
    slashCommands: NonNullable<PluginManifest['slashCommands']>;
    tools: PluginToolDef[];
  }> {
    return this.listInstalled().map((p) => {
      const hydratedSlots = p.enabled ? this.hydrateSlotDefs(p, 'main') : p.manifest?.ui?.slots ?? [];
      const themeTokens = p.manifest?.ui?.themeTokens ?? {};
      return {
        id: p.id,
        name: p.name,
        nameI18n: p.nameI18n,
        description: p.description,
        version: p.version,
        category: p.category,
        enabled: p.enabled,
        hasUi: p.hasUi,
        source: p.source,
        config: p.config,
        themeTokens,
        slots: hydratedSlots,
        slashCommands: p.manifest?.slashCommands ?? [],
        tools: p.manifest?.tools ?? [],
      };
    });
  }

  private readonly platformTriggersTool: PluginToolDef = {
    name: 'plugin_platform_triggers',
    description: 'Manage cross-plugin event-to-Bot triggers (list, create, update, delete, test, history, list_bots). Plugins emitting events can automatically wake any RokBot Bot or send notifications.',
    parameters: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'update', 'delete', 'test', 'history', 'list_bots'] },
        id: { type: 'string' },
        triggerId: { type: 'string' },
        pluginId: { type: 'string', description: 'Plugin ID or "*" for any plugin' },
        events: { type: 'array', items: { type: 'string' } },
        event: { type: 'string' },
        name: { type: 'string' },
        agentId: { type: 'string' },
        agentName: { type: 'string' },
        triggerAction: { type: 'string', enum: ['wake', 'notify', 'both'] },
        promptTemplate: { type: 'string' },
        titleTemplate: { type: 'string' },
        projectId: { type: 'string' },
        conversationId: { type: 'string' },
        dataFilter: { type: 'object' },
        oneShot: { type: 'boolean' },
        enabled: { type: 'boolean' },
        cooldownMs: { type: 'number' },
        limit: { type: 'number' },
      },
    },
  };

  listEnabledTools(): Array<{ pluginId: string; tool: PluginToolDef }> {
    const out: Array<{ pluginId: string; tool: PluginToolDef }> = [];
    const enabled = this.listInstalled().filter((p) => p.enabled);
    for (const plugin of enabled) {
      if (!plugin.manifest?.tools?.length) continue;
      for (const tool of plugin.manifest.tools) {
        out.push({ pluginId: plugin.id, tool });
      }
    }
    if (this.triggers?.hasEventfulPlugins(enabled)) {
      out.push({ pluginId: 'plugin-platform', tool: this.platformTriggersTool });
    }
    return out;
  }

  findEnabledTool(toolName: string): { plugin: InstalledPluginRecord; tool: PluginToolDef } | null {
    const enabled = this.listInstalled().filter((p) => p.enabled);
    for (const plugin of enabled) {
      if (!plugin.manifest?.tools?.length) continue;
      const found = plugin.manifest.tools.find((t) => t.name === toolName);
      if (found) return { plugin, tool: found };
    }
    if (toolName === 'plugin_platform_triggers' && this.triggers?.hasEventfulPlugins(enabled)) {
      const dummy: InstalledPluginRecord = enabled[0]!;
      return { plugin: dummy, tool: this.platformTriggersTool };
    }
    return null;
  }

  async executeTool(
    agentId: string,
    _userId: string,
    toolName: string,
    args: Record<string, unknown>,
    execCtx?: PluginToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const timeoutMs = resolveToolTimeoutMs(toolName, execCtx?.timeoutMs);
    const coop = createCooperativeToolSignal(
      execCtx?.signal,
      timeoutMs,
      `Plugin tool "${toolName}" timed out`,
    );
    try {
      return await raceWithAbort(
        this.executeToolInner(agentId, _userId, toolName, args, {
          ...execCtx,
          signal: coop.signal,
          timeoutMs,
        }),
        coop.signal,
        `Plugin tool "${toolName}"`,
      );
    } catch (err) {
      if (execCtx?.signal?.aborted) {
        throw err;
      }
      const timedOut = coop.timedOut() || (err instanceof Error && err.name === 'TimeoutError');
      return {
        output: {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          ...(timedOut ? { timedOut: true } : {}),
        },
        isError: true,
      };
    } finally {
      coop.dispose();
    }
  }

  private async executeToolInner(
    agentId: string,
    _userId: string,
    toolName: string,
    args: Record<string, unknown>,
    execCtx?: PluginToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    if (toolName === 'plugin_platform_triggers' && this.triggers) {
      return this.triggers.executePlatformTool(agentId, _userId, args);
    }
    const match = this.findEnabledTool(toolName);
    if (!match) {
      return { output: { error: `Plugin tool "${toolName}" is not installed or enabled` }, isError: true };
    }

    if (toolName === 'plugin_fire_webhook') {
      const dispatched = await this.fireWebhook(match.plugin, agentId, args, _userId);
      return {
        output: dispatched,
        isError: !dispatched.ok,
      };
    }

    if (toolName === 'plugin_agy_remote_status') {
      const callerRole = this.db.getUserById(_userId)?.role ?? 'member';
      const [health, portsRes] = await Promise.all([
        fetchAgyHealth(match.plugin.config, this.agyRuntime, _userId, undefined, callerRole),
        discoverAgyLanPorts(match.plugin.config, this.agyRuntime, _userId, undefined, callerRole),
      ]);
      return {
        output: {
          ...health,
          mountUrl: `${AGY_REMOTE_MOUNT_PREFIX}/`,
          ports: portsRes.ports.map((p) => ({
            ...p,
            proxiedUrl: `${AGY_REMOTE_MOUNT_PREFIX}${p.url}`,
          })),
        },
        isError: !health.online,
      };
    }

    if (toolName === 'plugin_agy_remote_caffeinate') {
      const desired = typeof args.enabled === 'boolean' ? args.enabled : undefined;
      const res = await toggleAgyCaffeinate(match.plugin.config, desired, this.agyRuntime, _userId);
      return {
        output: res,
        isError: !res.ok,
      };
    }

    if (toolName === 'plugin_agy_remote_list_machines') {
      const health = await fetchAgyHealth(match.plugin.config, this.agyRuntime, _userId);
      return {
        output: { ok: health.online, machines: health.machines ?? [] },
      };
    }

    if (toolName === 'plugin_agy_remote_list_ports') {
      const machineId = typeof args.machineId === 'string' && args.machineId.trim() ? args.machineId.trim() : null;
      const portsRes = await discoverAgyLanPorts(match.plugin.config, this.agyRuntime, _userId, machineId);
      return {
        output: {
          ok: portsRes.ok,
          ports: portsRes.ports.map((p) => ({
            ...p,
            proxiedUrl: `${AGY_REMOTE_MOUNT_PREFIX}${p.url}`,
          })),
        },
        isError: !portsRes.ok,
      };
    }

    if (toolName === 'plugin_agy_remote_handoff') {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      const machineId = typeof args.machineId === 'string' && args.machineId.trim() ? args.machineId.trim() : undefined;
      const conversationId = typeof args.conversationId === 'string' && args.conversationId.trim() ? args.conversationId.trim() : undefined;
      const qs = new URLSearchParams();
      if (conversationId) qs.set('c', conversationId);
      if (machineId) qs.set('machine', machineId);
      const deepLink = `rokbot://plugins/agy-remote${qs.toString() ? `?${qs.toString()}` : ''}`;
      const health = await fetchAgyHealth(match.plugin.config, this.agyRuntime, _userId);
      return {
        output: {
          ok: true,
          deepLink,
          prompt,
          machineId,
          conversationId,
          machines: health.machines ?? [],
        },
      };
    }

    if (toolName.startsWith('plugin_agy_remote_')) {
      return this.executeAgyExtendedTool(match.plugin, agentId, _userId, toolName, args, execCtx);
    }

    if (toolName.startsWith('plugin_coding_workbench_')) {
      return this.executeCodingWorkbenchTool(match.plugin, agentId, _userId, toolName, args, execCtx);
    }

    return {
      output: {
        ok: true,
        pluginId: match.plugin.id,
        toolName,
        agentId,
        args,
      },
    };
  }

  private readSafeAgentLocalFile(absCandidate: string, ownerAgentId: string, displayLabel: string): {
    bytes: Buffer;
    fileName: string;
  } {
    const agentRoot = path.resolve(this.db.agentsDir, ownerAgentId);
    const realRoot = fsSync.existsSync(agentRoot) ? fsSync.realpathSync(agentRoot) : agentRoot;
    if (!fsSync.existsSync(absCandidate)) {
      throw new Error(`Image file not found: "${displayLabel}"`);
    }
    const lst = fsSync.lstatSync(absCandidate);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Symlinks and non-regular files are forbidden for image "${displayLabel}"`);
    }
    const realCandidate = fsSync.realpathSync(absCandidate);
    if (!realCandidate.startsWith(realRoot + path.sep)) {
      throw new Error(`Image path escapes current agent storage: "${displayLabel}"`);
    }
    const stat = fsSync.statSync(realCandidate);
    if (stat.size <= 0) {
      throw new Error(`Image file is empty: "${displayLabel}"`);
    }
    if (stat.size > AGY_MAX_IMAGE_BYTES) {
      throw new Error(
        `Image file "${displayLabel}" exceeds ${Math.round(AGY_MAX_IMAGE_BYTES / (1024 * 1024))} MiB limit (${(stat.size / (1024 * 1024)).toFixed(2)} MiB)`,
      );
    }
    return {
      bytes: fsSync.readFileSync(realCandidate),
      fileName: path.basename(realCandidate),
    };
  }

  private findSyncedWorkspaceAttachment(
    fileName: string,
    scopedAgentIds: string[],
  ): { absPath: string; ownerAgentId: string; displayName: string } | null {
    const cleanBase = path.posix.basename(fileName);
    if (!cleanBase || cleanBase === '.' || cleanBase === '..') return null;

    for (const ownerId of scopedAgentIds) {
      const rows = this.db.db
        .prepare(
          'SELECT file_name, file_path FROM attachments WHERE agent_id = ? ORDER BY created_at_ms DESC LIMIT 200',
        )
        .all(ownerId) as Array<{ file_name?: string; file_path?: string }>;
      for (const row of rows) {
        const storedPath = typeof row.file_path === 'string' ? row.file_path : '';
        if (!storedPath || !fsSync.existsSync(storedPath)) continue;
        const storedBase = path.basename(storedPath);
        const origName = typeof row.file_name === 'string' ? row.file_name : storedBase;
        const safeBoxBase = path.basename(origName).replace(/[^A-Za-z0-9._-]/g, '_') || 'attachment.bin';
        if (storedBase === cleanBase || origName === cleanBase || safeBoxBase === cleanBase) {
          return { absPath: storedPath, ownerAgentId: ownerId, displayName: origName };
        }
      }

      const attDir = path.join(this.db.agentsDir, ownerId, 'attachments');
      if (!fsSync.existsSync(attDir)) continue;
      let entries: Array<{ name: string; full: string; mtimeMs: number }> = [];
      try {
        entries = fsSync
          .readdirSync(attDir)
          .map((name) => {
            const full = path.join(attDir, name);
            try {
              const st = fsSync.lstatSync(full);
              if (st.isFile() && !st.isSymbolicLink()) return { name, full, mtimeMs: st.mtimeMs };
            } catch {
              // ignore unreadable entries
            }
            return null;
          })
          .filter((x): x is { name: string; full: string; mtimeMs: number } => Boolean(x))
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        const safeEntry = entry.name.replace(/[^A-Za-z0-9._-]/g, '_');
        if (
          entry.name === cleanBase ||
          safeEntry === cleanBase ||
          entry.name.endsWith(`-${cleanBase}`) ||
          safeEntry.endsWith(`-${cleanBase}`)
        ) {
          return { absPath: entry.full, ownerAgentId: ownerId, displayName: cleanBase };
        }
      }
    }
    return null;
  }

  private async resolveAndLoadAgyImages(
    rawImages: unknown,
    agentId: string,
    execCtx?: PluginToolExecutionContext,
  ): Promise<AgyImageMediaInput[]> {
    if (rawImages === undefined || rawImages === null) return [];
    if (!Array.isArray(rawImages)) {
      throw new Error('images must be an array of file path strings');
    }
    if (rawImages.length === 0) return [];
    if (rawImages.length > AGY_MAX_IMAGES_PER_MESSAGE) {
      throw new Error(
        `Too many images (${rawImages.length} > max ${AGY_MAX_IMAGES_PER_MESSAGE} per message)`,
      );
    }

    const convId = execCtx?.conversationAgentId?.trim() || agentId;
    const scopedAgentIds = convId !== agentId ? [convId, agentId] : [convId];
    const agentsDirResolved = path.resolve(this.db.agentsDir);
    const agentsDirReal = fsSync.existsSync(agentsDirResolved) ? fsSync.realpathSync(agentsDirResolved) : agentsDirResolved;

    const loaded: AgyImageMediaInput[] = [];
    let totalBytes = 0;

    for (let i = 0; i < rawImages.length; i++) {
      const entry = rawImages[i];
      if (typeof entry !== 'string' || !entry.trim()) {
        throw new Error(`images[${i}] must be a non-empty file path string`);
      }
      let rawPath = entry.trim();
      if (rawPath.startsWith('file://')) {
        try {
          rawPath = decodeURIComponent(new URL(rawPath).pathname);
        } catch {
          rawPath = rawPath.slice('file://'.length);
        }
      }
      if (rawPath.includes('\0')) {
        throw new Error(`images[${i}] contains invalid NUL byte`);
      }
      const normSlash = rawPath.replace(/\\/g, '/');
      if (normSlash.split('/').includes('..')) {
        throw new Error(`Path traversal ("..") is forbidden in images[${i}]: "${rawPath}"`);
      }

      let bytes: Buffer | null = null;
      let fileName = path.posix.basename(normSlash) || `image-${i + 1}`;

      // 1. Box read-only mount alias: /data/agents/<agentId>/...
      const dataMountMatch = /^\/data\/agents\/([^/]+)\/(.+)$/.exec(normSlash);
      if (dataMountMatch?.[1] && dataMountMatch[2]) {
        const targetAgent = dataMountMatch[1];
        if (!scopedAgentIds.includes(targetAgent)) {
          throw new Error(`Access denied to other agent storage in images[${i}]: "${rawPath}"`);
        }
        const hostCand = path.resolve(this.db.agentsDir, targetAgent, dataMountMatch[2]);
        const read = this.readSafeAgentLocalFile(hostCand, targetAgent, rawPath);
        bytes = read.bytes;
        fileName = read.fileName;
      }

      // 2. Box synced attachment alias: /workspace/attachments/<name>
      if (!bytes) {
        const wsAttMatch = /^\/workspace\/attachments\/([^/]+)$/.exec(normSlash);
        if (wsAttMatch?.[1]) {
          const synced = this.findSyncedWorkspaceAttachment(wsAttMatch[1], scopedAgentIds);
          if (synced) {
            const read = this.readSafeAgentLocalFile(synced.absPath, synced.ownerAgentId, rawPath);
            bytes = read.bytes;
            fileName = synced.displayName || read.fileName;
          }
        }
      }

      // 3. Relative path inside current agent storage (e.g. attachments/foo.png or foo.png)
      if (!bytes && !path.isAbsolute(rawPath)) {
        for (const ownerId of scopedAgentIds) {
          const directCand = path.resolve(this.db.agentsDir, ownerId, rawPath);
          const attCand = path.resolve(this.db.agentsDir, ownerId, 'attachments', rawPath);
          const hit = fsSync.existsSync(directCand) ? directCand : (fsSync.existsSync(attCand) ? attCand : null);
          if (hit) {
            const read = this.readSafeAgentLocalFile(hit, ownerId, rawPath);
            bytes = read.bytes;
            fileName = read.fileName;
            break;
          }
        }
      }

      // 4. Absolute path inside RokBot agentsDir (strictly current conversation/speaker only)
      if (!bytes && path.isAbsolute(rawPath)) {
        const resolvedAbs = path.resolve(rawPath);
        const insideAgentsDir =
          resolvedAbs.startsWith(agentsDirResolved + path.sep) ||
          resolvedAbs.startsWith(agentsDirReal + path.sep);
        if (insideAgentsDir) {
          let matchedOwner: string | null = null;
          for (const ownerId of scopedAgentIds) {
            const rootLogical = path.resolve(this.db.agentsDir, ownerId);
            const rootReal = fsSync.existsSync(rootLogical) ? fsSync.realpathSync(rootLogical) : rootLogical;
            if (
              resolvedAbs.startsWith(rootLogical + path.sep) ||
              resolvedAbs.startsWith(rootReal + path.sep)
            ) {
              matchedOwner = ownerId;
              break;
            }
          }
          if (!matchedOwner) {
            throw new Error(`Access denied to other agent storage in images[${i}]: "${rawPath}"`);
          }
          const read = this.readSafeAgentLocalFile(resolvedAbs, matchedOwner, rawPath);
          bytes = read.bytes;
          fileName = read.fileName;
        }
      }

      // 5. Fallback to active Box filesystem (supports /workspace/..., /home/box/..., or host-local allowed roots)
      if (!bytes && execCtx?.readBoxFile) {
        const boxRes = await execCtx.readBoxFile(rawPath, AGY_MAX_IMAGE_BYTES);
        if (boxRes.ok) {
          bytes = boxRes.bytes;
          fileName = boxRes.fileName || fileName;
        } else {
          throw new Error(`Failed to read image "${rawPath}": ${boxRes.error}`);
        }
      }

      if (!bytes) {
        throw new Error(
          `Image file not found or outside allowed agent storage: "${rawPath}" (use a path from ListAttachments, /workspace/attachments/..., or a Box workspace path)`,
        );
      }

      if (bytes.length === 0) {
        throw new Error(`Image file is empty: "${rawPath}"`);
      }
      if (bytes.length > AGY_MAX_IMAGE_BYTES) {
        throw new Error(
          `Image file "${rawPath}" exceeds ${Math.round(AGY_MAX_IMAGE_BYTES / (1024 * 1024))} MiB per-image limit (${(bytes.length / (1024 * 1024)).toFixed(2)} MiB)`,
        );
      }
      totalBytes += bytes.length;
      if (totalBytes > AGY_MAX_TOTAL_IMAGE_BYTES) {
        throw new Error(
          `Total image size exceeds ${Math.round(AGY_MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))} MiB limit (${(totalBytes / (1024 * 1024)).toFixed(2)} MiB)`,
        );
      }

      const detected = detectAgyImageMime(bytes, fileName);
      if (!detected.ok) {
        throw new Error(detected.error);
      }

      loaded.push({
        mimeType: detected.mimeType,
        dataBase64: bytes.toString('base64'),
        fileName,
        sizeBytes: bytes.length,
      });
    }

    return loaded;
  }

  private async executeAgyExtendedTool(
    plugin: InstalledPluginRecord,
    agentId: string,
    userId: string,
    toolName: string,
    args: Record<string, unknown>,
    execCtx?: PluginToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    try {
      const cfg = plugin.config;
      const defaultProjectId = typeof cfg.defaultProjectId === 'string' && cfg.defaultProjectId.trim()
        ? cfg.defaultProjectId.trim()
        : undefined;

      if (toolName === 'plugin_agy_remote_watch') {
        if (!this.triggers) return { output: { ok: false, error: 'Trigger engine unavailable' }, isError: true };
        const trigger = this.triggers.createTrigger(
          {
            name: typeof args.name === 'string' ? args.name : undefined,
            pluginId: AGY_REMOTE_PLUGIN_ID,
            conversationId: typeof args.conversationId === 'string' ? args.conversationId : undefined,
            projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
            projectName: typeof args.projectName === 'string' ? args.projectName : undefined,
            titleContains: typeof args.titleContains === 'string' ? args.titleContains : undefined,
            agentId: typeof args.agentId === 'string' ? args.agentId : undefined,
            agentName: typeof args.agentName === 'string' ? args.agentName : undefined,
            events: Array.isArray(args.events) ? (args.events as string[]) : ['task_done'],
            oneShot: typeof args.oneShot === 'boolean' ? args.oneShot : Boolean(args.conversationId),
            action: typeof args.mode === 'string' ? args.mode : 'wake',
            minElapsedSec: typeof args.minElapsedSec === 'number' ? args.minElapsedSec : undefined,
            promptTemplate: typeof args.promptTemplate === 'string' ? args.promptTemplate : undefined,
          },
          { userId, createdByAgentId: agentId },
        );
        return { output: { ok: true, trigger } };
      }

      if (toolName === 'plugin_agy_remote_triggers') {
        if (!this.triggers) return { output: { ok: false, error: 'Trigger engine unavailable' }, isError: true };
        const act = String(args.action ?? '').trim();
        if (act === 'list') return { output: { ok: true, triggers: this.triggers.listTriggers({ pluginId: AGY_REMOTE_PLUGIN_ID, userId }) } };
        if (act === 'delete') return { output: this.triggers.deleteTrigger(String(args.triggerId ?? ''), { userId }) };
        if (act === 'toggle') {
          const trigger = this.triggers.updateTrigger(String(args.triggerId ?? ''), { enabled: args.enabled === true }, { userId });
          return { output: { ok: true, trigger } };
        }
        if (act === 'test') return { output: await this.triggers.testTrigger(String(args.triggerId ?? ''), { userId }) };
        if (act === 'history') return { output: { ok: true, history: this.triggers.getHistory({ pluginId: AGY_REMOTE_PLUGIN_ID, userId, limit: Number(args.limit ?? 20) }) } };
        if (act === 'list_bots') return { output: { ok: true, bots: this.triggers.listAvailableBots(userId) } };
        return { output: { ok: false, error: `Unknown triggers action: ${act}` }, isError: true };
      }

      if (toolName === 'plugin_agy_remote_plugin_control') {
        const callerUser = this.db.getUserById(userId);
        const isAdmin = callerUser?.role === 'admin';
        const act = String(args.action ?? '').trim();
        if (act === 'caffeinate') {
          if (!isAdmin) {
            return { output: { ok: false, error: 'admin permission required for host caffeinate control' }, isError: true };
          }
          const desired = typeof args.enabled === 'boolean' ? args.enabled : undefined;
          const res = await toggleAgyCaffeinate(cfg, desired, this.agyRuntime, userId, undefined, isAdmin ? 'admin' : 'member');
          return { output: res, isError: !res.ok };
        }
        if (act === 'get_config') {
          return { output: { ok: true, enabled: plugin.enabled, config: isAdmin ? cfg : redactPluginConfig(cfg) } };
        }
        if (act === 'update_config') {
          if (!isAdmin) {
            return { output: { ok: false, error: 'admin permission required to update global agy-remote config' }, isError: true };
          }
          const patch: Record<string, unknown> = {};
          for (const k of ['upstreamUrl', 'defaultProjectId', 'defaultLang', 'forwardNotificationsToRokBot', 'defaultTriggerAgentId', 'triggerMinElapsedSec', 'pollWaitingTasks']) {
            if (args[k] !== undefined) patch[k] = args[k];
          }
          const updated = this.updateConfig(AGY_REMOTE_PLUGIN_ID, patch);
          return { output: { ok: true, config: updated.config } };
        }
        if (act === 'test_push') {
          const res = await testAgyPush(cfg, this.agyRuntime, userId, undefined, isAdmin ? 'admin' : 'member');
          return { output: res, isError: !res.ok };
        }
        return { output: { ok: false, error: `Unknown plugin control action: ${act}` }, isError: true };
      }

      const callerRole = this.db.getUserById(userId)?.role ?? 'member';
      const target = await resolveAgyTarget(cfg, this.agyRuntime, userId, undefined, {
        preferDirectHttp: true,
        userRole: callerRole,
      });
      if (!target || target.kind !== 'http') {
        return { output: { ok: false, error: 'agy-remote HTTP upstream unreachable' }, isError: true };
      }
      const baseUrl = target.url;

      if (toolName === 'plugin_agy_remote_projects') {
        const projects = await listAgyProjects(baseUrl, { mountPrefix: AGY_REMOTE_MOUNT_PREFIX });
        return { output: { ok: true, defaultProjectId: defaultProjectId ?? null, projects } };
      }
      if (toolName === 'plugin_agy_remote_conversations') {
        const conversations = await listAgyConversations(baseUrl, {
          projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
          projectName: typeof args.projectName === 'string' ? args.projectName : undefined,
          status: typeof args.status === 'string' ? args.status : 'all',
          query: typeof args.query === 'string' ? args.query : '',
          includeArchived: Boolean(args.includeArchived),
          limit: typeof args.limit === 'number' ? args.limit : 20,
          mountPrefix: AGY_REMOTE_MOUNT_PREFIX,
        });
        return { output: { ok: true, count: conversations.length, conversations } };
      }
      if (toolName === 'plugin_agy_remote_read_conversation') {
        const conversation = await getAgyConversationDetail(baseUrl, String(args.conversationId ?? ''), {
          maxMessages: typeof args.maxMessages === 'number' ? args.maxMessages : undefined,
          includeTools: typeof args.includeTools === 'boolean' ? args.includeTools : true,
          maxCharsPerMessage: typeof args.maxCharsPerMessage === 'number' ? args.maxCharsPerMessage : undefined,
          mountPrefix: AGY_REMOTE_MOUNT_PREFIX,
        });
        return { output: { ok: true, conversation } };
      }
      if (toolName === 'plugin_agy_remote_start_task') {
        const loadedImages = await this.resolveAndLoadAgyImages(args.images, agentId, execCtx);
        const created = await createAgyTask(baseUrl, {
          prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
          images: loadedImages.length > 0 ? loadedImages : undefined,
          projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
          projectName: typeof args.projectName === 'string' ? args.projectName : undefined,
          defaultProjectId,
          title: typeof args.title === 'string' ? args.title : undefined,
          model: typeof args.model === 'string' ? args.model : undefined,
          tags: Array.isArray(args.tags) ? (args.tags as string[]) : undefined,
          mountPrefix: AGY_REMOTE_MOUNT_PREFIX,
        });
        let trigger = null;
        if (args.notifyOnDone && this.triggers) {
          trigger = this.triggers.createTrigger(
            {
              name: `完成提醒 · ${created.title.slice(0, 40)}`,
              pluginId: AGY_REMOTE_PLUGIN_ID,
              conversationId: created.id,
              projectId: created.projectId || undefined,
              projectName: created.projectName || undefined,
              agentId: typeof args.notifyAgentId === 'string' ? args.notifyAgentId : undefined,
              agentName: typeof args.notifyAgentName === 'string' ? args.notifyAgentName : undefined,
              events: Array.isArray(args.notifyEvents) ? (args.notifyEvents as string[]) : ['task_done'],
              oneShot: true,
              action: 'wake',
              minElapsedSec: 0,
              promptTemplate: typeof args.notifyPrompt === 'string' ? args.notifyPrompt : undefined,
            },
            { userId, createdByAgentId: agentId },
          );
        }
        return { output: { ...created, trigger } };
      }
      if (toolName === 'plugin_agy_remote_send_message') {
        const loadedImages = await this.resolveAndLoadAgyImages(args.images, agentId, execCtx);
        const sent = await sendAgyMessage(baseUrl, {
          conversationId: String(args.conversationId ?? ''),
          prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
          images: loadedImages.length > 0 ? loadedImages : undefined,
          mountPrefix: AGY_REMOTE_MOUNT_PREFIX,
        });
        let trigger = null;
        if (args.notifyOnDone && this.triggers) {
          trigger = this.triggers.createTrigger(
            {
              name: `跟进提醒 · ${sent.conversationId.slice(0, 8)}`,
              pluginId: AGY_REMOTE_PLUGIN_ID,
              conversationId: sent.conversationId,
              agentId: typeof args.notifyAgentId === 'string' ? args.notifyAgentId : undefined,
              agentName: typeof args.notifyAgentName === 'string' ? args.notifyAgentName : undefined,
              events: Array.isArray(args.notifyEvents) ? (args.notifyEvents as string[]) : ['task_done'],
              oneShot: true,
              action: 'wake',
              minElapsedSec: 0,
              promptTemplate: typeof args.notifyPrompt === 'string' ? args.notifyPrompt : undefined,
            },
            { userId, createdByAgentId: agentId },
          );
        }
        return { output: { ...sent, trigger } };
      }
      if (toolName === 'plugin_agy_remote_cancel_task') {
        return {
          output: await cancelAgyTask(baseUrl, {
            conversationId: String(args.conversationId ?? ''),
            killBackgroundTasks: typeof args.killBackgroundTasks === 'boolean' ? args.killBackgroundTasks : true,
            force: Boolean(args.force),
          }),
        };
      }
      if (toolName === 'plugin_agy_remote_respond_interaction') {
        return {
          output: await respondAgyInteraction(baseUrl, {
            conversationId: String(args.conversationId ?? ''),
            trajectoryId: typeof args.trajectoryId === 'string' ? args.trajectoryId : undefined,
            stepIndex: typeof args.stepIndex === 'number' ? args.stepIndex : undefined,
            kind: args.kind === 'ask_question' ? 'ask_question' : 'permission',
            allow: typeof args.allow === 'boolean' ? args.allow : true,
            scope: typeof args.scope === 'string' ? args.scope : undefined,
            denyReason: typeof args.denyReason === 'string' ? args.denyReason : undefined,
            responses: Array.isArray(args.responses) ? args.responses : undefined,
            cancelled: Boolean(args.cancelled),
          }),
        };
      }
      if (toolName === 'plugin_agy_remote_update_conversation') {
        return {
          output: await updateAgyConversation(baseUrl, {
            conversationId: String(args.conversationId ?? ''),
            title: typeof args.title === 'string' ? args.title : undefined,
            pinned: typeof args.pinned === 'boolean' ? args.pinned : undefined,
            starred: typeof args.starred === 'boolean' ? args.starred : undefined,
            archived: typeof args.archived === 'boolean' ? args.archived : undefined,
            tags: Array.isArray(args.tags) ? (args.tags as string[]) : undefined,
          }),
        };
      }
      return { output: { ok: false, error: `Unknown agy-remote tool: ${toolName}` }, isError: true };
    } catch (err) {
      return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
    }
  }

  private async executeCodingWorkbenchTool(
    plugin: InstalledPluginRecord,
    agentId: string,
    userId: string,
    toolName: string,
    args: Record<string, unknown>,
    execCtx?: PluginToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    try {
      const cfg = plugin.config;
      const callerRole = this.db.getUserById(userId)?.role ?? 'member';
      const machineId = typeof args.machineId === 'string' && args.machineId.trim() ? args.machineId.trim() : null;

      if (toolName === 'plugin_coding_workbench_watch') {
        if (!this.triggers) return { output: { ok: false, error: 'Trigger engine unavailable' }, isError: true };
        const threadId = typeof args.threadId === 'string' ? args.threadId : undefined;
        const trigger = this.triggers.createTrigger(
          {
            name: typeof args.name === 'string' ? args.name : undefined,
            pluginId: CODING_WORKBENCH_PLUGIN_ID,
            conversationId: threadId,
            projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
            titleContains: typeof args.titleContains === 'string' ? args.titleContains : undefined,
            agentId: typeof args.agentId === 'string' ? args.agentId : undefined,
            agentName: typeof args.agentName === 'string' ? args.agentName : undefined,
            events: Array.isArray(args.events) ? (args.events as string[]) : ['task_done'],
            oneShot: typeof args.oneShot === 'boolean' ? args.oneShot : Boolean(threadId),
            action: typeof args.mode === 'string' ? args.mode : 'wake',
            minElapsedSec: typeof args.minElapsedSec === 'number' ? args.minElapsedSec : undefined,
            promptTemplate: typeof args.promptTemplate === 'string' ? args.promptTemplate : undefined,
          },
          { userId, createdByAgentId: agentId },
        );
        return { output: { ok: true, trigger } };
      }

      if (toolName === 'plugin_coding_workbench_triggers') {
        if (!this.triggers) return { output: { ok: false, error: 'Trigger engine unavailable' }, isError: true };
        const action = String(args.action ?? 'list').toLowerCase();
        if (action === 'list') {
          return {
            output: {
              ok: true,
              triggers: this.triggers.listTriggers({
                pluginId: CODING_WORKBENCH_PLUGIN_ID,
                userId,
                role: callerRole,
              }),
            },
          };
        }
        if (action === 'list_bots') {
          return { output: { ok: true, bots: this.triggers.listAvailableBots(userId, callerRole) } };
        }
        if (action === 'history') {
          return {
            output: {
              ok: true,
              history: this.triggers.getHistory({
                pluginId: CODING_WORKBENCH_PLUGIN_ID,
                userId,
                role: callerRole,
                limit: typeof args.limit === 'number' ? args.limit : 20,
              }),
            },
          };
        }
        const triggerId = String(args.triggerId ?? '').trim();
        if (!triggerId) return { output: { ok: false, error: 'triggerId is required' }, isError: true };
        if (action === 'delete') {
          return { output: this.triggers.deleteTrigger(triggerId, { userId, role: callerRole }) };
        }
        if (action === 'toggle') {
          return {
            output: {
              ok: true,
              trigger: this.triggers.updateTrigger(triggerId, { enabled: Boolean(args.enabled) }, { userId, role: callerRole }),
            },
          };
        }
        if (action === 'test') {
          return { output: await this.triggers.testTrigger(triggerId, { userId, role: callerRole }) };
        }
        return { output: { ok: false, error: `Unknown triggers action: ${action}` }, isError: true };
      }

      if (toolName === 'plugin_coding_workbench_list_machines') {
        return {
          output: { ok: true, machines: await listWorkbenchProxyMachines(this.workbenchRuntime, userId, callerRole) },
        };
      }

      if (toolName === 'plugin_coding_workbench_status') {
        const health = await fetchWorkbenchHealth(cfg, this.workbenchRuntime, userId, machineId, callerRole);
        return {
          output: { ...health, mountUrl: `${CODING_WORKBENCH_MOUNT_PREFIX}/` },
          isError: !health.online,
        };
      }

      const target = await resolveWorkbenchTarget(cfg, this.workbenchRuntime, userId, machineId, {
        allowMachineFallback: !machineId,
        userRole: callerRole,
      });
      if (!target) {
        return { output: { ok: false, error: 'No online Coding Workbench desktop machine found' }, isError: true };
      }

      if (toolName === 'plugin_coding_workbench_projects') {
        const res = await proxyWorkbenchJson<{ projects?: unknown[] }>(target, this.workbenchRuntime, 'GET', '/api/projects');
        return { output: { ok: res.status < 400, projects: res.data?.projects ?? [] }, isError: res.status >= 400 };
      }

      if (toolName === 'plugin_coding_workbench_threads') {
        const qs = new URLSearchParams();
        if (typeof args.projectId === 'string' && args.projectId.trim()) qs.set('projectId', args.projectId.trim());
        if (typeof args.status === 'string' && args.status.trim()) qs.set('status', args.status.trim());
        const res = await proxyWorkbenchJson<{ threads?: Array<{ id?: string }> }>(
          target,
          this.workbenchRuntime,
          'GET',
          `/api/threads${qs.toString() ? `?${qs.toString()}` : ''}`,
        );
        const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(100, args.limit)) : 30;
        const threads = (res.data?.threads ?? []).slice(0, limit).map((t) => ({
          ...t,
          url: t.id ? `${CODING_WORKBENCH_MOUNT_PREFIX}/c/${encodeURIComponent(t.id)}` : `${CODING_WORKBENCH_MOUNT_PREFIX}/`,
        }));
        return { output: { ok: res.status < 400, count: threads.length, threads }, isError: res.status >= 400 };
      }

      if (toolName === 'plugin_coding_workbench_read_thread') {
        const threadId = String(args.threadId ?? '').trim();
        const res = await proxyWorkbenchJson<{ thread?: { id?: string; items?: unknown[] } }>(
          target,
          this.workbenchRuntime,
          'GET',
          `/api/threads/${encodeURIComponent(threadId)}`,
        );
        if (res.status >= 400 || !res.data?.thread) {
          return { output: { ok: false, error: (res.data as { error?: string })?.error || 'Thread not found' }, isError: true };
        }
        const maxItems = typeof args.maxItems === 'number' ? Math.max(1, Math.min(80, args.maxItems)) : 30;
        const t = res.data.thread;
        return {
          output: {
            ok: true,
            url: `${CODING_WORKBENCH_MOUNT_PREFIX}/c/${encodeURIComponent(threadId)}`,
            thread: { ...t, items: Array.isArray(t.items) ? t.items.slice(-maxItems) : [] },
          },
        };
      }

      if (toolName === 'plugin_coding_workbench_start_task') {
        const loadedImages = await this.resolveAndLoadAgyImages(args.images, agentId, execCtx);
        const createRes = await proxyWorkbenchJson<{ thread?: { id?: string; title?: string; projectId?: string }; error?: string }>(
          target,
          this.workbenchRuntime,
          'POST',
          '/api/threads',
          {
            projectId: String(args.projectId ?? ''),
            title: typeof args.title === 'string' ? args.title : undefined,
            engine: args.engine === 'claude' ? 'claude' : (cfg.defaultEngine === 'claude' ? 'claude' : 'codex'),
            model: typeof args.model === 'string' ? args.model : undefined,
            effort: typeof args.effort === 'string' ? args.effort : undefined,
            permissionMode: typeof args.permissionMode === 'string' ? args.permissionMode : (typeof cfg.defaultPermissionMode === 'string' ? cfg.defaultPermissionMode : 'acceptEdits'),
            useWorktree: Boolean(args.useWorktree),
            baseBranch: typeof args.baseBranch === 'string' ? args.baseBranch : undefined,
            branch: typeof args.branch === 'string' ? args.branch : undefined,
          },
        );
        const createdThread = createRes.data?.thread;
        if (createRes.status >= 400 || !createdThread?.id) {
          return { output: { ok: false, error: createRes.data?.error || 'Failed to create thread' }, isError: true };
        }
        const threadId = createdThread.id;
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        if (prompt || loadedImages.length > 0) {
          const turnRes = await proxyWorkbenchJson<{ ok?: boolean; error?: string }>(
            target,
            this.workbenchRuntime,
            'POST',
            `/api/threads/${encodeURIComponent(threadId)}/turns`,
            {
              prompt,
              images: loadedImages.map((im) => ({ name: im.fileName, mimeType: im.mimeType, dataBase64: im.dataBase64 })),
            },
          );
          if (turnRes.status >= 400) {
            return { output: { ok: false, threadId, error: turnRes.data?.error || 'Failed to start turn' }, isError: true };
          }
        }
        let trigger = null;
        if (args.notifyOnDone && this.triggers) {
          trigger = this.triggers.createTrigger(
            {
              name: `编码完成 · ${(createdThread.title || threadId).slice(0, 40)}`,
              pluginId: CODING_WORKBENCH_PLUGIN_ID,
              conversationId: threadId,
              projectId: createdThread.projectId,
              agentId: typeof args.notifyAgentId === 'string' ? args.notifyAgentId : undefined,
              agentName: typeof args.notifyAgentName === 'string' ? args.notifyAgentName : undefined,
              events: Array.isArray(args.notifyEvents) ? (args.notifyEvents as string[]) : ['task_done'],
              oneShot: true,
              action: 'wake',
              minElapsedSec: 0,
              promptTemplate: typeof args.notifyPrompt === 'string' ? args.notifyPrompt : undefined,
            },
            { userId, createdByAgentId: agentId },
          );
        }
        return {
          output: {
            ok: true,
            threadId,
            thread: createdThread,
            url: `${CODING_WORKBENCH_MOUNT_PREFIX}/c/${encodeURIComponent(threadId)}`,
            trigger,
          },
        };
      }

      if (toolName === 'plugin_coding_workbench_send_message') {
        const threadId = String(args.threadId ?? '').trim();
        const loadedImages = await this.resolveAndLoadAgyImages(args.images, agentId, execCtx);
        const turnRes = await proxyWorkbenchJson<{ ok?: boolean; error?: string }>(
          target,
          this.workbenchRuntime,
          'POST',
          `/api/threads/${encodeURIComponent(threadId)}/turns`,
          {
            prompt: String(args.prompt ?? ''),
            images: loadedImages.map((im) => ({ name: im.fileName, mimeType: im.mimeType, dataBase64: im.dataBase64 })),
            engine: typeof args.engine === 'string' ? args.engine : undefined,
            model: typeof args.model === 'string' ? args.model : undefined,
            effort: typeof args.effort === 'string' ? args.effort : undefined,
            permissionMode: typeof args.permissionMode === 'string' ? args.permissionMode : undefined,
          },
        );
        if (turnRes.status >= 400) {
          return { output: { ok: false, error: turnRes.data?.error || 'Failed to send turn' }, isError: true };
        }
        let trigger = null;
        if (args.notifyOnDone && this.triggers) {
          trigger = this.triggers.createTrigger(
            {
              name: `编码跟进 · ${threadId.slice(0, 8)}`,
              pluginId: CODING_WORKBENCH_PLUGIN_ID,
              conversationId: threadId,
              agentId: typeof args.notifyAgentId === 'string' ? args.notifyAgentId : undefined,
              agentName: typeof args.notifyAgentName === 'string' ? args.notifyAgentName : undefined,
              events: Array.isArray(args.notifyEvents) ? (args.notifyEvents as string[]) : ['task_done'],
              oneShot: true,
              action: 'wake',
              minElapsedSec: 0,
              promptTemplate: typeof args.notifyPrompt === 'string' ? args.notifyPrompt : undefined,
            },
            { userId, createdByAgentId: agentId },
          );
        }
        return {
          output: {
            ok: true,
            threadId,
            url: `${CODING_WORKBENCH_MOUNT_PREFIX}/c/${encodeURIComponent(threadId)}`,
            trigger,
          },
        };
      }

      if (toolName === 'plugin_coding_workbench_cancel_task') {
        const threadId = String(args.threadId ?? '').trim();
        const res = await proxyWorkbenchJson(target, this.workbenchRuntime, 'POST', `/api/threads/${encodeURIComponent(threadId)}/interrupt`, {});
        return { output: { ok: res.status < 400, ...res.data }, isError: res.status >= 400 };
      }

      if (toolName === 'plugin_coding_workbench_respond_approval') {
        const approvalId = String(args.approvalId ?? '').trim();
        const res = await proxyWorkbenchJson(target, this.workbenchRuntime, 'POST', `/api/approvals/${encodeURIComponent(approvalId)}`, {
          decision: String(args.decision ?? 'decline'),
          answers: args.answers && typeof args.answers === 'object' ? args.answers : undefined,
        });
        return { output: { ok: res.status < 400, ...res.data }, isError: res.status >= 400 };
      }

      if (toolName === 'plugin_coding_workbench_get_diff') {
        const threadId = String(args.threadId ?? '').trim();
        const res = await proxyWorkbenchJson(target, this.workbenchRuntime, 'GET', `/api/threads/${encodeURIComponent(threadId)}/diff`);
        return { output: { ok: res.status < 400, ...res.data }, isError: res.status >= 400 };
      }

      return { output: { ok: false, error: `Unknown coding-workbench tool: ${toolName}` }, isError: true };
    } catch (err) {
      return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
    }
  }

  private async fireWebhook(
    plugin: InstalledPluginRecord,
    agentId: string,
    args: Record<string, unknown>,
    actorUserId?: string,
  ): Promise<{
    ok: boolean;
    statusCode?: number;
    webhookId?: string;
    targetUrl?: string;
    event: string;
    responsePreview?: string;
    error?: string;
  }> {
    const webhookId = typeof args.webhookId === 'string' ? args.webhookId.trim() : '';
    const requestedUrl = typeof args.url === 'string' ? args.url.trim() : '';
    let targetUrl = '';
    let secret = '';
    const eventName = typeof args.event === 'string' && args.event.trim() ? args.event.trim() : 'plugin.webhook';
    const payloadObj =
      args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
        ? (args.payload as Record<string, unknown>)
        : {};
    const callerUser = actorUserId ? this.db.getUserById(actorUserId) : null;
    const isAdmin = callerUser?.role === 'admin';

    let dbHook: Record<string, unknown> | undefined;
    if (webhookId) {
      dbHook = this.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
        | Record<string, unknown>
        | undefined;
      if (!dbHook) {
        return { ok: false, webhookId, event: eventName, error: `Webhook not found: ${webhookId}` };
      }
      const hookAgentId = dbHook.agent_id ? String(dbHook.agent_id) : null;
      const hookOwnerId = dbHook.owner_user_id ? String(dbHook.owner_user_id) : null;
      if (actorUserId) {
        if (hookAgentId) {
          const hookAgent = this.db.getAgentRecord(hookAgentId);
          if (!hookAgent || hookAgent.ownerUserId !== actorUserId) {
            return { ok: false, webhookId, event: eventName, error: 'Access denied to target webhook' };
          }
        } else if (hookOwnerId ? hookOwnerId !== actorUserId : !isAdmin) {
          return { ok: false, webhookId, event: eventName, error: 'Access denied to target webhook' };
        }
      }
      if (!dbHook.enabled) {
        return { ok: false, webhookId, event: eventName, error: `Webhook is disabled: ${webhookId}` };
      }
      // Never allow caller-supplied URL override when referencing a DB webhook (prevents secret signing oracle)
      if (requestedUrl && requestedUrl !== String(dbHook.target_url ?? '').trim()) {
        return { ok: false, webhookId, event: eventName, error: 'Cannot override target URL for a registered webhookId' };
      }
      if (typeof dbHook.target_url === 'string') {
        targetUrl = dbHook.target_url.trim();
      }
      if (typeof dbHook.secret === 'string') {
        secret = dbHook.secret;
      }
    } else {
      targetUrl = requestedUrl;
      if (!targetUrl && isAdmin && typeof plugin.config.webhookUrl === 'string') {
        targetUrl = plugin.config.webhookUrl.trim();
      }
      if (isAdmin && typeof plugin.config.secretToken === 'string') {
        secret = plugin.config.secretToken;
      }
    }

    if (!targetUrl) {
      return { ok: false, event: eventName, error: 'No target webhook URL configured or provided' };
    }

    const allowLocalhost = Boolean(isAdmin && plugin.config.allowLocalhost);
    try {
      const parsed = await assertSafeFetchUrl(targetUrl, allowLocalhost);
      const bodyStr = JSON.stringify({
        event: eventName,
        agentId,
        pluginId: plugin.id,
        timestamp: new Date().toISOString(),
        payload: payloadObj,
      });
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': 'RokBot-Plugin-Webhook/1.0',
        'x-rokbot-event': eventName,
      };
      if (secret) {
        const sig = createHmac('sha256', secret).update(bodyStr).digest('hex');
        headers['x-rokbot-signature-256'] = `sha256=${sig}`;
      }

      const started = Date.now();
      const resp = await fetchWithTransientRetry(
        this.fetchImpl,
        parsed.toString(),
        {
          method: 'POST',
          headers,
          body: bodyStr,
          signal: AbortSignal.timeout(15_000),
        },
        { delaysMs: [350] },
      );
      const text = await resp.text();
      const latencyMs = Date.now() - started;

      if (dbHook) {
        const now = Date.now();
        this.db.db
          .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = ? WHERE id = ?')
          .run(now, resp.status, webhookId);
        this.db.db
          .prepare(
            `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, latency_ms, error, payload_json, received_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            uuid(),
            webhookId,
            dbHook.automation_id ? String(dbHook.automation_id) : null,
            resp.status,
            resp.ok ? 1 : 0,
            latencyMs,
            resp.ok ? null : `HTTP ${resp.status}`,
            bodyStr.slice(0, 4096),
            now,
          );
      }

      return {
        ok: resp.ok,
        statusCode: resp.status,
        ...(webhookId ? { webhookId } : {}),
        targetUrl: parsed.toString(),
        event: eventName,
        responsePreview: text.slice(0, 500),
        ...(!resp.ok ? { error: `Webhook returned HTTP ${resp.status}` } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        ...(webhookId ? { webhookId } : {}),
        targetUrl,
        event: eventName,
        error: msg,
      };
    }
  }

  async executeAction(
    pluginId: string,
    input: {
      actionId?: string;
      slotId?: string;
      agentId?: string;
      userId?: string;
      payload?: Record<string, unknown>;
    },
  ): Promise<PluginActionResult> {
    const plugin = this.getInstalled(pluginId);
    if (!plugin) throw notFound(`plugin not found: ${pluginId}`);
    if (!plugin.enabled) throw forbidden(`plugin "${pluginId}" is disabled`);

    const agentId = input.agentId?.trim() || 'main';
    const userId = input.userId?.trim() || undefined;
    const payload = input.payload ?? {};
    const machineId = typeof payload.machineId === 'string' && payload.machineId.trim() ? payload.machineId.trim() : null;
    const actionId = input.actionId?.trim() || '';

    if (pluginId === CODING_WORKBENCH_PLUGIN_ID) {
      const callerRole = userId ? (this.db.getUserById(userId)?.role ?? 'member') : 'member';
      if (actionId === 'inspect-status') {
        const health = await fetchWorkbenchHealth(plugin.config, this.workbenchRuntime, userId, machineId, callerRole);
        return {
          ok: health.online,
          toast: health.online
            ? { zh: `编码工作台在线（运行中 ${health.runningCount} / 待审批 ${health.waitingCount}）`, en: `Workbench online (${health.runningCount} running / ${health.waitingCount} waiting)` }
            : { zh: '未检测到在线的编码工作台桌面端', en: 'Coding Workbench desktop is offline' },
          data: health,
        };
      }
      if (actionId === 'test-push') {
        const now = Date.now();
        const targetUsers = userId
          ? [{ id: userId }]
          : (this.db.db.prepare("SELECT id FROM users WHERE role = 'admin'").all() as Array<{ id: string }>);
        for (const u of targetUsers) {
          this.bus?.publishNotification(u.id, {
            id: `wb-test-${uuid()}`,
            type: 'plugin',
            agentId: CODING_WORKBENCH_PLUGIN_ID,
            title: '编码工作台 · 测试通知',
            body: '通知链路正常，点击可直接打开工作台。',
            deepLink: `rokbot://plugins/${CODING_WORKBENCH_PLUGIN_ID}`,
            createdAt: new Date(now).toISOString(),
            read: false,
          });
        }
        return {
          ok: true,
          toast: { zh: '已发送编码工作台测试通知', en: 'Sent test notification for Coding Workbench' },
        };
      }
      const rawPrompt = typeof payload.text === 'string' ? payload.text : typeof payload.prompt === 'string' ? payload.prompt : undefined;
      const entryId = typeof payload.entryId === 'string' && payload.entryId.trim() ? payload.entryId.trim() : null;
      let prompt = rawPrompt;
      let handoffId: string | undefined;
      if (actionId === 'handoff-message' && this.mcpStore && agentId && userId) {
        try {
          const callerRole = this.db.getUserById(userId)?.role ?? 'member';
          const ho = this.mcpStore.buildHandoffFromAgent({
            userId,
            userRole: callerRole,
            agentId,
            entryId,
            text: rawPrompt ?? null,
            targetTool: CODING_WORKBENCH_PLUGIN_ID,
          });
          handoffId = ho.id;
          prompt = ho.mcpPrompt;
        } catch {
          // fall back to raw prompt text
        }
      }
      const ticketRes = this.issueUiTicket(pluginId, userId ?? 'action');
      const qs = new URLSearchParams();
      if (machineId) qs.set('machine', machineId);
      if (handoffId) qs.set('handoffId', handoffId);
      if (prompt && prompt.length <= 1800) qs.set('prompt', prompt);
      const url = `${ticketRes.url}${qs.toString() ? `&${qs.toString()}` : ''}`;
      return {
        ok: true,
        toast: {
          zh: actionId === 'handoff-message' ? (handoffId ? `已带入编码工作台 (${handoffId})` : '已带入编码工作台') : '已在工作区打开编码工作台',
          en: actionId === 'handoff-message' ? (handoffId ? `Sent to Coding Workbench (${handoffId})` : 'Sent to Coding Workbench') : 'Opened Coding Workbench in workspace',
        },
        openPanelUrl: url,
        openWorkbenchTab: {
          tabId: CODING_WORKBENCH_PLUGIN_ID,
          pluginId: CODING_WORKBENCH_PLUGIN_ID,
          ...(machineId ? { machineId } : {}),
          ...(prompt ? { prompt } : {}),
          ...(handoffId ? { handoffId } : {}),
        },
        data: { url, ticket: ticketRes.ticket, ...(handoffId ? { handoffId } : {}) },
      };
    }

    if (pluginId === AGY_REMOTE_PLUGIN_ID) {
      if (actionId === 'open-remote' || !actionId) {
        const ticketRes = this.issueUiTicket(pluginId, userId ?? 'action');
        const conversationId =
          typeof payload.conversationId === 'string' && payload.conversationId.trim()
            ? payload.conversationId.trim()
            : undefined;
        const url = machineId ? `${ticketRes.url}&machine=${encodeURIComponent(machineId)}` : ticketRes.url;
        return {
          ok: true,
          toast: {
            zh: '正在通过 RokBot 通道打开反重力远程…',
            en: 'Opening Antigravity Remote via RokBot tunnel…',
          },
          openPanelUrl: url,
          openWorkbenchTab: {
            tabId: AGY_REMOTE_PLUGIN_ID,
            pluginId: AGY_REMOTE_PLUGIN_ID,
            ...(machineId ? { machineId } : {}),
            ...(conversationId ? { conversationId } : {}),
          },
          data: { url, ticket: ticketRes.ticket },
        };
      }
      if (actionId === 'handoff-message') {
        const rawPrompt = typeof payload.text === 'string' ? payload.text : typeof payload.prompt === 'string' ? payload.prompt : undefined;
        const entryId = typeof payload.entryId === 'string' && payload.entryId.trim() ? payload.entryId.trim() : null;
        let prompt = rawPrompt;
        let handoffId: string | undefined;
        if (this.mcpStore && agentId && userId) {
          try {
            const callerRole = this.db.getUserById(userId)?.role ?? 'member';
            const ho = this.mcpStore.buildHandoffFromAgent({
              userId,
              userRole: callerRole,
              agentId,
              entryId,
              text: rawPrompt ?? null,
              targetTool: AGY_REMOTE_PLUGIN_ID,
            });
            handoffId = ho.id;
            prompt = ho.mcpPrompt;
          } catch {
            // fall back to raw prompt text
          }
        }
        return {
          ok: true,
          toast: {
            zh: handoffId ? `已携带上下文切换到 Antigravity (${handoffId})` : '已切换到 Antigravity 远程',
            en: handoffId ? `Switched to Antigravity with context (${handoffId})` : 'Switched to Antigravity Remote',
          },
          openWorkbenchTab: {
            tabId: AGY_REMOTE_PLUGIN_ID,
            pluginId: AGY_REMOTE_PLUGIN_ID,
            ...(machineId ? { machineId } : {}),
            ...(prompt ? { prompt } : {}),
            ...(handoffId ? { handoffId } : {}),
          },
          ...(handoffId ? { data: { handoffId } } : {}),
        };
      }
      if (actionId === 'toggle-caffeinate' || actionId === 'caffeinate') {
        const callerRole = userId ? (this.db.getUserById(userId)?.role ?? 'member') : 'member';
        const desired = typeof payload.enabled === 'boolean' ? payload.enabled : undefined;
        const caff = await toggleAgyCaffeinate(plugin.config, desired, this.agyRuntime, userId, machineId, callerRole);
        return {
          ok: caff.ok,
          toast: caff.ok
            ? {
                zh: caff.enabled ? 'Mac 防休眠已开启' : 'Mac 防休眠已关闭',
                en: caff.enabled ? 'Mac caffeinate enabled' : 'Mac caffeinate disabled',
              }
            : {
                zh: `操作失败：${caff.error ?? '未连接'}`,
                en: `Failed: ${caff.error ?? 'offline'}`,
              },
          data: caff,
        };
      }
      if (actionId === 'lan.ports' || actionId === 'lan-ports') {
        const callerRole = userId ? (this.db.getUserById(userId)?.role ?? 'member') : 'member';
        const portsRes = await discoverAgyLanPorts(plugin.config, this.agyRuntime, userId, machineId, callerRole);
        return {
          ok: portsRes.ok,
          data: { ports: portsRes.ports },
        };
      }
      if (actionId === 'test-push') {
        const callerRole = userId ? (this.db.getUserById(userId)?.role ?? 'member') : 'member';
        const pushRes = await testAgyPush(plugin.config, this.agyRuntime, userId, machineId, callerRole);
        return {
          ok: pushRes.ok,
          toast: pushRes.ok
            ? { zh: '已发送 agy-remote 测试通知', en: 'Sent agy-remote test notification' }
            : { zh: `发送失败：${pushRes.error ?? '未连接'}`, en: `Failed: ${pushRes.error ?? 'offline'}` },
          data: pushRes,
        };
      }
      const callerRole = userId ? (this.db.getUserById(userId)?.role ?? 'member') : 'member';
      const [health, portsRes] = await Promise.all([
        fetchAgyHealth(plugin.config, this.agyRuntime, userId, machineId, callerRole),
        discoverAgyLanPorts(plugin.config, this.agyRuntime, userId, machineId, callerRole),
      ]);
      const transportLabel =
        health.transport === 'tailcat'
          ? 'Tailcat P2P 直连'
          : health.transport === 'tunnel'
            ? 'RokBot 反向通道'
            : health.transport === 'local-hub'
              ? 'Host 本机自动发现'
              : health.transport === 'legacy-proxy'
                ? '外部代理'
                : '未连接';
      const portLines = portsRes.ports.slice(0, 12).map((p) => {
        const label = p.label || p.command || `:${p.port}`;
        return `- **${label}** (\`:${p.port}\`) — \`${AGY_REMOTE_MOUNT_PREFIX}${p.url}\``;
      });
      const machineLines = (health.machines ?? []).map((m) =>
        `- **${m.label}** (\`${m.machineId}\`, ${m.transport}) — Hub ${m.hubOnline ? `在线 :${m.hubPort ?? '-'}` : '离线'}${m.tailcatLink ? ' · Tailcat 已就绪' : ''}`,
      );
      return {
        ok: health.online,
        toast: health.online
          ? {
              zh: health.hubOnline ? `反重力远程在线 (${transportLabel})` : '托管端在线，等待 Antigravity 启动',
              en: health.hubOnline ? `Antigravity Remote online (${health.transport})` : 'Host ready, waiting for Antigravity',
            }
          : {
              zh: '未检测到在线的反重力托管端或本机 Hub',
              en: 'No Antigravity Remote host or local hub detected',
            },
        widget: {
          type: 'markdown',
          title: { zh: '反重力远程状态与本地端口', en: 'Antigravity Remote Status & Ports' },
          content: [
            `- **连接状态**: ${health.online ? '在线' : '离线'} · **转发模式**: ${transportLabel}`,
            `- **桌面端 Hub**: ${health.hubOnline ? `在线 (PID ${health.hubPid ?? '-'}, 端口 :${health.hubPort ?? '-'})` : '未运行'}`,
            `- **运行中任务**: ${health.runningCount}`,
            `- **Mac 防休眠**: ${health.caffeinate.enabled ? '已开启' : '未开启'}`,
            ...(health.tailcatLink ? [`- **Tailcat 链接**: \`${health.tailcatLink}\``] : []),
            ...(health.error ? [`- **提示**: ${health.error}`] : []),
            ...(machineLines.length > 0 ? ['', '### 已发现的设备', ...machineLines] : []),
            '',
            '### 可通过 RokBot 转发的本地端口',
            ...(portLines.length > 0 ? portLines : ['- 暂无发现的本地开发服务端口']),
          ].join('\n'),
        },
        data: { health, ports: portsRes.ports },
      };
    }

    if (pluginId === 'markdown-exporter') {
      const exportAgentId = input.agentId?.trim() || '';
      if (!exportAgentId) {
        throw badRequest('agentId is required for markdown-exporter');
      }
      const agent = this.db.getAgentRecord(exportAgentId);
      if (!agent) {
        throw notFound(`agent not found: ${exportAgentId}`);
      }
      if (userId && agent.ownerUserId !== userId) {
        throw forbidden('access denied to target agent');
      }
      const botName = agent.name;
      const includeTimestamps = plugin.config.includeTimestamps !== false;
      const includeToolCalls = plugin.config.includeToolCalls !== false;
      const rows = this.db.db
        .prepare('SELECT kind, timestamp_ms, payload_json FROM transcript_entries WHERE agent_id = ? ORDER BY seq ASC')
        .all(exportAgentId) as { kind: string; timestamp_ms: number; payload_json: string }[];

      const lines: string[] = [
        `# ${botName} Conversation Export`,
        '',
        `- Agent ID: \`${exportAgentId}\``,
        `- Entries: ${rows.length}`,
        `- Exported: ${new Date().toISOString()}`,
        '',
      ];

      let exportedCount = 0;
      for (const r of rows) {
        const entry = safeJsonParse<Record<string, unknown>>(r.payload_json, {});
        const kind = r.kind || String(entry.kind ?? '');
        if (!includeToolCalls && (kind === 'tool-call' || kind === 'tool-use' || kind === 'tool-result')) {
          continue;
        }
        const tsPrefix = includeTimestamps ? `[${new Date(r.timestamp_ms).toISOString()}] ` : '';
        const text =
          typeof entry.text === 'string'
            ? entry.text
            : typeof entry.content === 'string'
              ? entry.content
              : typeof entry.toolName === 'string'
                ? `Tool \`${entry.toolName}\``
                : JSON.stringify(entry);
        const roleLabel =
          kind === 'user-message' || kind === 'user'
            ? 'User'
            : kind === 'assistant-message' || kind === 'assistant'
              ? botName
              : kind || 'Event';
        lines.push(`### ${tsPrefix}${roleLabel}`, '', text, '');
        exportedCount += 1;
      }
      if (exportedCount === 0) {
        lines.push('_No messages recorded yet._');
      }

      const markdown = lines.join('\n');
      const fileName = `${agentId.replace(/[^a-zA-Z0-9_-]/g, '_')}-transcript.md`;
      return {
        ok: true,
        toast: { zh: 'Markdown 对话导出已生成', en: 'Markdown transcript export ready' },
        widget: {
          type: 'markdown',
          title: { zh: `${botName} 导出预览`, en: `${botName} Export` },
          content: markdown,
        },
        data: { agentId, fileName, messageCount: exportedCount, markdown },
      };
    }

    if (pluginId === 'webhook-automator') {
      if (actionId === 'fire-webhook' || payload.url || payload.webhookId) {
        const result = await this.fireWebhook(plugin, agentId, payload, userId);
        return {
          ok: result.ok,
          toast: result.ok
            ? { zh: 'Webhook 已触发', en: 'Webhook dispatched' }
            : { zh: `Webhook 触发失败: ${result.error ?? 'error'}`, en: `Webhook failed: ${result.error ?? 'error'}` },
          widget: {
            type: 'kv_list',
            title: { zh: 'Webhook 执行结果', en: 'Webhook Dispatch' },
            items: [
              { key: { zh: '状态', en: 'Status' }, value: result.ok ? `OK (${result.statusCode ?? 200})` : `Error: ${result.error}` },
              { key: { zh: '目标地址', en: 'Target' }, value: result.targetUrl ?? '(none)' },
              { key: { zh: '事件', en: 'Event' }, value: result.event },
            ],
          },
          data: result,
        };
      }
      const caller = input.userId ? this.db.getUserById(input.userId) : undefined;
      const isAdmin = caller?.role === 'admin' || !input.userId;
      const hooks = isAdmin
        ? (this.db.db
            .prepare('SELECT id, name, target_url FROM webhooks WHERE enabled = 1 ORDER BY created_at_ms DESC')
            .all() as { id: string; name: string; target_url: string }[])
        : (this.db.db
            .prepare(
              `SELECT w.id, w.name, w.target_url
               FROM webhooks w
               JOIN agents a ON a.id = w.agent_id
               WHERE w.enabled = 1 AND a.owner_user_id = ?
               ORDER BY w.created_at_ms DESC`,
            )
            .all(input.userId!) as { id: string; name: string; target_url: string }[]);
      return {
        ok: true,
        widget: {
          type: 'form',
          title: { zh: '触发 Webhook', en: 'Trigger Webhook' },
          actionId: 'fire-webhook',
          submitLabel: { zh: '发送事件', en: 'Dispatch' },
          fields: [
            ...(hooks.length > 0
              ? [
                  {
                    key: 'webhookId',
                    label: { zh: '已保存 Webhook', en: 'Saved Webhook' },
                    type: 'select' as const,
                    options: hooks.map((h) => h.id),
                    defaultValue: hooks[0]!.id,
                  },
                ]
              : []),
            {
              key: 'url',
              label: { zh: '目标 URL', en: 'Target URL' },
              type: 'string' as const,
              defaultValue: plugin.config.webhookUrl ?? '',
              placeholder: 'https://example.com/webhook',
            },
            {
              key: 'event',
              label: { zh: '事件名称', en: 'Event Name' },
              type: 'string' as const,
              defaultValue: 'chat.manual_trigger',
            },
          ],
        },
      };
    }

    // Custom / generic plugin action fallback
    const slotMatch = (plugin.manifest?.ui?.slots ?? []).find(
      (s) => (input.slotId && s.id === input.slotId) || (actionId && s.actionId === actionId),
    );
    const hasPanel = Boolean(plugin.manifest?.ui?.panelHtml);
    return {
      ok: true,
      toast: {
        zh: `${plugin.nameI18n.zh} 动作已执行`,
        en: `${plugin.nameI18n.en} action executed`,
      },
      ...(slotMatch?.widget ? { widget: slotMatch.widget } : {}),
      ...(hasPanel ? { openPanelUrl: `/plugin-ui/${encodeURIComponent(pluginId)}/` } : {}),
      data: {
        pluginId,
        actionId: actionId || slotMatch?.actionId || 'default',
        agentId,
        payload,
      },
    };
  }

  issueUiTicket(pluginId: string, userId: string): { ticket: string; url: string; expiresAt: number } {
    const cleanId = pluginId.trim();
    if (!cleanId) throw badRequest('pluginId required');
    const plugin = this.getInstalled(cleanId);
    if (!plugin) throw notFound(`plugin not found: ${cleanId}`);

    const now = Date.now();
    for (const [k, v] of this.tickets.entries()) {
      if (v.expiresAtMs <= now) this.tickets.delete(k);
    }

    const ticket = newToken();
    const expiresAt = now + UI_TICKET_TTL_MS;
    this.tickets.set(ticket, { pluginId: cleanId, userId, expiresAtMs: expiresAt });
    const url =
      cleanId === AGY_REMOTE_PLUGIN_ID
        ? `${AGY_REMOTE_MOUNT_PREFIX}/?ticket=${ticket}`
        : cleanId === CODING_WORKBENCH_PLUGIN_ID
          ? `${CODING_WORKBENCH_MOUNT_PREFIX}/?ticket=${ticket}`
          : `/plugin-ui/${encodeURIComponent(cleanId)}/?ticket=${ticket}`;
    return {
      ticket,
      url,
      expiresAt,
    };
  }

  verifyUiTicket(pluginId: string, ticket: string | null | undefined): boolean {
    return Boolean(this.verifyUiTicketDetails(pluginId, ticket));
  }

  verifyUiTicketDetails(pluginId: string, ticket: string | null | undefined): UiTicketEntry | null {
    if (!ticket) return null;
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    if (entry.expiresAtMs <= Date.now()) {
      this.tickets.delete(ticket);
      return null;
    }
    if (entry.pluginId !== pluginId) return null;
    return entry;
  }

  renderPluginUiHtml(pluginId: string, theme: 'light' | 'dark' = 'light'): { html: string; csp: string } {
    const plugin = this.getInstalled(pluginId);
    if (!plugin) throw notFound(`plugin not found: ${pluginId}`);
    if (!plugin.enabled) throw forbidden(`plugin "${pluginId}" is disabled`);

    const bg = theme === 'dark' ? '#141414' : '#FCFCFC';
    const fg = theme === 'dark' ? '#F5F5F7' : '#141414';
    const safeTitle = escapeHtml(plugin.nameI18n.en);
    const rawPanel = plugin.manifest?.ui?.panelHtml;
    const bodyHtml = rawPanel
      ? sanitizePanelHtml(rawPanel)
      : `<main style="padding:20px"><h2>${safeTitle}</h2><p>${escapeHtml(plugin.descriptionI18n.en)}</p></main>`;

    const hasDocShell = /<!doctype|<html\b/i.test(bodyHtml);
    const html = hasDocShell
      ? bodyHtml.replace(/<html\b([^>]*)>/i, `<html$1 data-theme="${theme}">`)
      : `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>html,body{margin:0;padding:0;background:${bg};color:${fg};font-family:system-ui,-apple-system,sans-serif;}</style>
</head>
<body>${bodyHtml}</body>
</html>`;

    const csp =
      `sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; ` +
      `img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; ` +
      `base-uri 'none'; frame-ancestors 'self'`;
    return { html, csp };
  }
}

const enginesByDb = new WeakMap<HostDatabase, PluginEngine>();

export function getPluginEngine(
  db: HostDatabase,
  opts: { bus?: EventBus; fetchImpl?: FetchLike } = {},
): PluginEngine {
  let engine = enginesByDb.get(db);
  if (!engine) {
    engine = new PluginEngine(db, opts);
    enginesByDb.set(db, engine);
  } else {
    if (opts.bus) engine.attachBus(opts.bus);
    if (opts.fetchImpl) engine.setFetchImpl(opts.fetchImpl);
  }
  return engine;
}
