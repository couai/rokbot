import fs from 'node:fs/promises';
import path from 'node:path';
import { isValidToolFunctionName, sanitizeConnectorToolName } from '../connectors/tool-names.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { EventBus } from '../events/bus.js';
import type { McpStore } from '../mcp/store.js';
import type { ToolExecutionResult } from '../kernel/tools/result.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, forbidden, notFound } from '../util/http.js';
import { BUILTIN_PLUGIN_MAP } from './catalog.js';
import { pluginInstallDir, removePluginFromDiskSync, type RemotePluginBundle } from './hot-plug.js';
import { type CodingWorkbenchRuntimeContext } from './coding-workbench-remote.js';
import { AGY_REMOTE_PLUGIN_ID, invalidateAgyUpstreamCache, type AgyRuntimeContext } from './agy-remote.js';
import { normalizeAgyUpstreamInput, type AgyImageMediaInput } from './agy-remote-client.js';
import { executeAction } from './engine/actions.js';
import { executeAgyExtendedTool, type AgyTaskEvent } from './engine/agy-tools.js';
import {
  installPlugin,
  installRemoteOrBundlePlugin,
  writeManifestPlugin,
  type ManifestInstallOptions,
} from './engine/installation.js';
import { listMarketplace, listMarketplaceWithRemote } from './engine/marketplace.js';
import { defaultConfigFromSchema, mapPluginRow, validateConfigValues } from './engine/records.js';
import { buildRuntime, collectPluginDeepLinks } from './engine/runtime.js';
import { createPlatformTriggersTool, dispatchTool, PLATFORM_TRIGGERS_PLUGIN_RECORD } from './engine/tool-dispatch.js';
import { findSyncedWorkspaceAttachment, readSafeAgentLocalFile, resolveAndLoadAgyImages } from './engine/tool-images.js';
import { issueUiTicket, renderPluginUiHtml, verifyUiTicketDetails } from './engine/ui-tickets.js';
import { fireWebhook, type WebhookResult } from './engine/webhook.js';
import { executeCodingWorkbenchTool } from './engine/workbench-tools.js';
import { deletePluginSchedulesForPlugin } from '../kernel/scheduler/automations.js';
import { PluginStateStore } from './state-store.js';
import {
  createCooperativeToolSignal,
  raceWithAbort,
  resolveToolTimeoutMs,
} from '../kernel/engine/tool-timeout-policy.js';
import { recordDiagnosticSourceOutcome } from '../kernel/diagnostics/health-errors.js';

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
import type { PluginTriggerEngine } from './triggers.js';
import {
  validatePluginManifest,
  type I18nText,
  type InstalledPluginRecord,
  type UiTicketEntry,
  type MarketplacePluginItem,
  type PluginActionResult,
  type PluginManifest,
  type PluginMemoryProviderDef,
  type PluginRuntimeDeepLink,
  type PluginRuntimePayload,
  type PluginSlotDef,
  type PluginToolDef,
} from './types.js';

const REMOVED_LEGACY_PLUGIN_IDS = [
  'ui-aurora-theme',
  'prompt-studio',
  'workspace-metrics',
  'quick-translate',
  'hello-world',
  'workspace-notes',
] as const;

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
  readonly stateStore: PluginStateStore;
  private bus?: EventBus;
  private agyRuntime?: AgyRuntimeContext;
  private workbenchRuntime?: CodingWorkbenchRuntimeContext;
  private triggers?: PluginTriggerEngine;
  private mcpStore?: McpStore;
  private connectorsManager?: ConnectorsManager;
  private agyTaskListener?: (ev: AgyTaskEvent) => void;
  private fetchImpl: FetchLike;
  private onConnectorsChanged?: () => void;
  private installedSnapshot: {
    epochKey: string;
    installed: InstalledPluginRecord[];
    enabled: InstalledPluginRecord[];
    byId: Map<string, InstalledPluginRecord>;
    enabledToolMap: Map<string, { plugin: InstalledPluginRecord; tool: PluginToolDef }>;
    enabledToolList: Array<{ pluginId: string; tool: PluginToolDef }>;
  } | null = null;
  private tempEpochInitialized = false;
  private tempEpochDisabled = false;
  private stmtReadEpoch: ReturnType<HostDatabase['db']['prepare']> | null = null;

  constructor(
    private readonly db: HostDatabase,
    opts: { bus?: EventBus; fetchImpl?: FetchLike } = {},
  ) {
    this.bus = opts.bus;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.stateStore = new PluginStateStore(db);
    this.ensureDefaultSeededPlugins();
    this.ensureTempEpochTracking();
  }

  private invalidateInstalledCache(): void {
    this.installedSnapshot = null;
  }

  private ensureTempEpochTracking(): void {
    if (this.tempEpochInitialized || this.tempEpochDisabled) return;
    try {
      this.db.db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS _rokbot_plugins_cache_epoch (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          epoch INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO temp._rokbot_plugins_cache_epoch (id, epoch) VALUES (1, 0);
        CREATE TEMP TRIGGER IF NOT EXISTS _rokbot_plugins_cache_ins
          AFTER INSERT ON plugins
          BEGIN
            UPDATE temp._rokbot_plugins_cache_epoch SET epoch = epoch + 1 WHERE id = 1;
          END;
        CREATE TEMP TRIGGER IF NOT EXISTS _rokbot_plugins_cache_upd
          AFTER UPDATE ON plugins
          BEGIN
            UPDATE temp._rokbot_plugins_cache_epoch SET epoch = epoch + 1 WHERE id = 1;
          END;
        CREATE TEMP TRIGGER IF NOT EXISTS _rokbot_plugins_cache_del
          AFTER DELETE ON plugins
          BEGIN
            UPDATE temp._rokbot_plugins_cache_epoch SET epoch = epoch + 1 WHERE id = 1;
          END;
      `);
      this.stmtReadEpoch = this.db.db.prepare('SELECT epoch FROM temp._rokbot_plugins_cache_epoch WHERE id = ?');
      this.tempEpochInitialized = true;
    } catch {
      this.tempEpochDisabled = true;
      this.stmtReadEpoch = null;
    }
  }

  private readCacheEpochKey(): string | null {
    this.ensureTempEpochTracking();
    if (this.tempEpochDisabled || !this.stmtReadEpoch) return null;
    try {
      const dv = this.db.db.pragma('data_version', { simple: true }) as number;
      const row = this.stmtReadEpoch.get(1) as { epoch: number } | undefined;
      return `${dv}:${row?.epoch ?? 0}`;
    } catch {
      return null;
    }
  }

  private getInstalledSnapshot() {
    const epochKey = this.readCacheEpochKey();
    if (epochKey !== null && this.installedSnapshot && this.installedSnapshot.epochKey === epochKey) {
      return this.installedSnapshot;
    }
    const rows = this.db.db
      .prepare("SELECT * FROM plugins WHERE id != 'cua-driver' ORDER BY name ASC")
      .all() as Record<string, unknown>[];
    const installed = rows.map((r) => this.mapPluginRow(r));
    const enabled = installed.filter((p) => p.enabled);
    const byId = new Map<string, InstalledPluginRecord>();
    const enabledToolMap = new Map<string, { plugin: InstalledPluginRecord; tool: PluginToolDef }>();
    const enabledToolList: Array<{ pluginId: string; tool: PluginToolDef }> = [];
    for (const plugin of installed) {
      byId.set(plugin.id, plugin);
    }
    for (const plugin of enabled) {
      if (!plugin.manifest?.tools?.length) continue;
      for (const tool of plugin.manifest.tools) {
        enabledToolList.push({ pluginId: plugin.id, tool });
        if (!enabledToolMap.has(tool.name)) {
          enabledToolMap.set(tool.name, { plugin, tool });
        }
        if (!isValidToolFunctionName(tool.name)) {
          const sanitized = sanitizeConnectorToolName(tool.name);
          if (!enabledToolMap.has(sanitized)) {
            enabledToolMap.set(sanitized, { plugin, tool });
          }
        }
      }
    }
    const snapshot = {
      epochKey: epochKey ?? '',
      installed,
      enabled,
      byId,
      enabledToolMap,
      enabledToolList,
    };
    if (epochKey !== null) {
      this.installedSnapshot = snapshot;
    }
    return snapshot;
  }

  attachConnectorsManager(connectors: ConnectorsManager): void {
    this.connectorsManager = connectors;
  }

  getConnectorsManager(): ConnectorsManager | undefined {
    return this.connectorsManager;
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
      this.invalidateInstalledCache();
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

  attachAgyTaskListener(cb: (ev: AgyTaskEvent) => void): void {
    this.agyTaskListener = cb;
  }

  attachWorkbenchRuntime(runtime: CodingWorkbenchRuntimeContext): void {
    this.workbenchRuntime = runtime;
  }

  getWorkbenchRuntime(): CodingWorkbenchRuntimeContext | undefined {
    return this.workbenchRuntime;
  }

  attachTriggerEngine(triggers: PluginTriggerEngine): void {
    this.triggers = triggers;
    triggers.setPluginLookup((pluginId) => {
      const rec = this.getInstalled(pluginId);
      if (!rec) return null;
      return {
        id: rec.id,
        enabled: rec.enabled,
        thirdParty: rec.thirdParty,
        source: rec.source,
        permissions: rec.manifest?.permissions ?? rec.permissions,
        events: rec.events ?? rec.manifest?.events,
      };
    });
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
    return mapPluginRow(row);
  }

  listInstalled(): InstalledPluginRecord[] {
    return [...this.getInstalledSnapshot().installed];
  }

  getInstalled(pluginId: string): InstalledPluginRecord | null {
    if (pluginId !== 'cua-driver') {
      return this.getInstalledSnapshot().byId.get(pluginId) ?? null;
    }
    const row = this.db.db.prepare('SELECT * FROM plugins WHERE id = ?').get(pluginId) as Record<string, unknown> | undefined;
    return row ? this.mapPluginRow(row) : null;
  }

  listMarketplace(query = '', category = 'all'): {
    items: MarketplacePluginItem[];
    registries: unknown[];
    categories: string[];
  } {
    return listMarketplace(this.db, () => this.listInstalled(), query, category);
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
    return listMarketplaceWithRemote(this.db, this.fetchImpl, () => this.listInstalled(), base, query, category, opts);
  }

  installRemoteOrBundlePlugin(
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
    return installRemoteOrBundlePlugin({
      db: this.db,
      getFetchImpl: () => this.fetchImpl,
      installPlugin: (request) => this.installPlugin(request),
      upsertManifestPlugin: (manifest, options) => this.upsertManifestPlugin(manifest, options),
    }, input, opts);
  }

  private upsertManifestPlugin(manifest: PluginManifest, opts: ManifestInstallOptions): InstalledPluginRecord {
    const existing = this.getInstalled(manifest.id);
    const now = Date.now();
    const baseConfig = defaultConfigFromSchema(manifest);
    const mergedConfig = this.validateConfigValues(manifest, {
      ...baseConfig,
      ...(existing?.config ?? {}),
      ...(opts.config ?? {}),
    });
    writeManifestPlugin(this.db, manifest, opts, mergedConfig, now, existing?.createdAtMs ?? now);
    this.invalidateInstalledCache();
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
    return installPlugin({
      db: this.db,
      getInstalled: (id) => this.getInstalled(id),
      emitPluginEvent: (event) => this.emitPluginEvent(event),
      upsertManifestPlugin: (manifest, options) => this.upsertManifestPlugin(manifest, options),
    }, input);
  }

  createCustomPlugin(input: {
    manifest: unknown;
    config?: Record<string, unknown>;
    enabled?: boolean;
    allowBuiltinId?: boolean;
    allowBuiltinOverride?: boolean;
  }): InstalledPluginRecord {
    const manifest = validatePluginManifest(input.manifest, { allowBuiltinId: input.allowBuiltinId });
    const allowOverride = Boolean(input.allowBuiltinOverride || input.allowBuiltinId);
    if (!allowOverride && BUILTIN_PLUGIN_MAP.has(manifest.id)) {
      throw forbidden(`Built-in plugin "${manifest.id}" override is disabled`);
    }
    return this.upsertManifestPlugin(manifest, {
      source: 'custom',
      config: input.config,
      enabled: input.enabled,
    });
  }

  private validateConfigValues(manifest: PluginManifest | null, candidate: Record<string, unknown>): Record<string, unknown> {
    return validateConfigValues(manifest, candidate);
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
    this.invalidateInstalledCache();
    const updated = this.getInstalled(pluginId)!;
    if (pluginId === AGY_REMOTE_PLUGIN_ID) {
      invalidateAgyUpstreamCache(this.agyRuntime);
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
      if (p.id === AGY_REMOTE_PLUGIN_ID) invalidateAgyUpstreamCache(this.agyRuntime);
    }
    this.invalidateInstalledCache();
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
    this.invalidateInstalledCache();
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
      removePluginFromDiskSync(this.db.dataDir, pluginId);
      this.upsertManifestPlugin(builtin, {
        source: 'marketplace',
        config: existing.config,
        enabled: existing.enabled,
      });
      if (pluginId === AGY_REMOTE_PLUGIN_ID) invalidateAgyUpstreamCache(this.agyRuntime);
      this.emitPluginEvent({ type: 'reverted', ok: true, pluginId });
      return { revertedToBuiltin: true };
    }
    if (!existing.removable) {
      throw forbidden(`builtin plugin "${pluginId}" cannot be uninstalled; disable it instead`);
    }
    this.stateStore.clearPlugin(pluginId);
    deletePluginSchedulesForPlugin(this.db, pluginId);
    this.db.db.prepare('DELETE FROM plugins WHERE id = ?').run(pluginId);
    this.invalidateInstalledCache();
    removePluginFromDiskSync(this.db.dataDir, pluginId);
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
    return collectPluginDeepLinks(plugin);
  }

  buildRuntime(agentId = 'main'): PluginRuntimePayload {
    const installed = this.listInstalled();
    const enabledPlugins = installed.filter((p) => p.enabled);
    return buildRuntime(
      enabledPlugins,
      (plugin) => this.hydrateSlotDefs(plugin, agentId),
      (plugin) => this.collectPluginDeepLinks(plugin),
    );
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

  private readonly platformTriggersTool = createPlatformTriggersTool();

  listEnabledTools(): Array<{ pluginId: string; tool: PluginToolDef }> {
    const snap = this.getInstalledSnapshot();
    if (this.triggers?.hasEventfulPlugins(snap.enabled)) {
      return [...snap.enabledToolList, { pluginId: 'plugin-platform', tool: this.platformTriggersTool }];
    }
    return [...snap.enabledToolList];
  }

  findEnabledTool(toolName: string): { plugin: InstalledPluginRecord; tool: PluginToolDef } | null {
    const snap = this.getInstalledSnapshot();
    const found = snap.enabledToolMap.get(toolName);
    if (found) return found;
    if (toolName === 'plugin_platform_triggers' && this.triggers?.hasEventfulPlugins(snap.enabled)) {
      return { plugin: PLATFORM_TRIGGERS_PLUGIN_RECORD, tool: this.platformTriggersTool };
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
    const startMs = Date.now();
    const match = this.findEnabledTool(toolName);
    const pluginId = match?.plugin.id ?? 'unknown-plugin';
    const timeoutMs = resolveToolTimeoutMs(toolName, execCtx?.timeoutMs);
    const coop = createCooperativeToolSignal(
      execCtx?.signal,
      timeoutMs,
      `Plugin tool "${toolName}" timed out`,
    );
    try {
      const result = await raceWithAbort(
        this.executeToolInner(agentId, _userId, toolName, args, {
          ...execCtx,
          signal: coop.signal,
          timeoutMs,
        }),
        coop.signal,
        `Plugin tool "${toolName}"`,
      );
      recordDiagnosticSourceOutcome(this.db, {
        source: 'plugin',
        sourceId: pluginId,
        ok: result.isError !== true,
        latencyMs: Date.now() - startMs,
        agentId,
        userId: _userId,
        error: result.isError ? JSON.stringify(result.output ?? 'plugin tool error').slice(0, 240) : undefined,
      });
      return result;
    } catch (err) {
      if (execCtx?.signal?.aborted) {
        throw err;
      }
      const timedOut = coop.timedOut() || (err instanceof Error && err.name === 'TimeoutError');
      recordDiagnosticSourceOutcome(this.db, {
        source: 'plugin',
        sourceId: pluginId,
        ok: false,
        latencyMs: Date.now() - startMs,
        agentId,
        userId: _userId,
        error: err,
      });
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

  private executeToolInner(
    agentId: string,
    userId: string,
    toolName: string,
    args: Record<string, unknown>,
    execCtx?: PluginToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    return dispatchTool({
      db: this.db,
      stateStore: this.stateStore,
      triggers: this.triggers,
      agyRuntime: this.agyRuntime,
      connectors: this.connectorsManager,
      fetchImpl: this.fetchImpl,
      findEnabledTool: (name) => this.findEnabledTool(name),
      fireWebhook: this.fireWebhook.bind(this),
      executeAgyExtendedTool: (plugin) => this.executeAgyExtendedTool(plugin, agentId, userId, toolName, args, execCtx),
      executeCodingWorkbenchTool: (plugin) => this.executeCodingWorkbenchTool(plugin, agentId, userId, toolName, args, execCtx),
    }, agentId, userId, toolName, args, execCtx?.signal);
  }

  private readSafeAgentLocalFile(
    absCandidate: string,
    ownerAgentId: string,
    displayLabel: string,
  ) {
    return readSafeAgentLocalFile(this.db.agentsDir, absCandidate, ownerAgentId, displayLabel);
  }

  private findSyncedWorkspaceAttachment(
    fileName: string,
    scopedAgentIds: string[],
  ) {
    return findSyncedWorkspaceAttachment(this.db, fileName, scopedAgentIds);
  }

  private resolveAndLoadAgyImages(
    rawImages: unknown,
    agentId: string,
    execCtx?: PluginToolExecutionContext,
  ): Promise<AgyImageMediaInput[]> {
    return resolveAndLoadAgyImages({
      agentsDir: this.db.agentsDir,
      readSafeAgentLocalFile: this.readSafeAgentLocalFile.bind(this),
      findSyncedWorkspaceAttachment: this.findSyncedWorkspaceAttachment.bind(this),
      readBoxFile: execCtx?.readBoxFile?.bind(execCtx),
    }, rawImages, agentId, execCtx?.conversationAgentId);
  }

  private executeAgyExtendedTool(
    plugin: InstalledPluginRecord,
    agentId: string,
    userId: string,
    toolName: string,
    args: Record<string, unknown>,
    execCtx?: PluginToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    return executeAgyExtendedTool({
      db: this.db,
      getTriggers: () => this.triggers,
      getRuntime: () => this.agyRuntime,
      loadImages: (images) => this.resolveAndLoadAgyImages(images, agentId, execCtx),
      updateConfig: (id, patch) => this.updateConfig(id, patch),
      redactPluginConfig,
      onAgyTaskEvent: this.agyTaskListener,
    }, plugin, agentId, userId, toolName, args);
  }

  private executeCodingWorkbenchTool(
    plugin: InstalledPluginRecord,
    agentId: string,
    userId: string,
    toolName: string,
    args: Record<string, unknown>,
    execCtx?: PluginToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    return executeCodingWorkbenchTool({
      db: this.db,
      getTriggers: () => this.triggers,
      getRuntime: () => this.workbenchRuntime,
      loadImages: (images) => this.resolveAndLoadAgyImages(images, agentId, execCtx),
    }, plugin, agentId, userId, toolName, args);
  }

  private fireWebhook(
    plugin: InstalledPluginRecord,
    agentId: string,
    args: Record<string, unknown>,
    actorUserId?: string,
  ): Promise<WebhookResult> {
    return fireWebhook(this.db, () => this.fetchImpl, plugin, agentId, args, actorUserId);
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
    return executeAction({
      db: this.db,
      stateStore: this.stateStore,
      triggers: this.triggers,
      bus: this.bus,
      agyRuntime: this.agyRuntime,
      workbenchRuntime: this.workbenchRuntime,
      mcpStore: this.mcpStore,
      connectors: this.connectorsManager,
      fetchImpl: this.fetchImpl,
      issueUiTicket: (id, userId) => this.issueUiTicket(id, userId),
      fireWebhook: this.fireWebhook.bind(this),
    }, plugin, pluginId, input);
  }

  issueUiTicket(pluginId: string, userId: string): { ticket: string; url: string; expiresAt: number } {
    const cleanId = pluginId.trim();
    if (!cleanId) throw badRequest('pluginId required');
    const plugin = this.getInstalled(cleanId);
    if (!plugin) throw notFound(`plugin not found: ${cleanId}`);
    return issueUiTicket(this.tickets, cleanId, userId);
  }

  verifyUiTicket(pluginId: string, ticket: string | null | undefined): boolean {
    return Boolean(this.verifyUiTicketDetails(pluginId, ticket));
  }

  verifyUiTicketDetails(pluginId: string, ticket: string | null | undefined): UiTicketEntry | null {
    return verifyUiTicketDetails(this.tickets, pluginId, ticket);
  }

  renderPluginUiHtml(pluginId: string, theme: 'light' | 'dark' = 'light'): { html: string; csp: string } {
    const plugin = this.getInstalled(pluginId);
    if (!plugin) throw notFound(`plugin not found: ${pluginId}`);
    if (!plugin.enabled) throw forbidden(`plugin "${pluginId}" is disabled`);
    return renderPluginUiHtml(plugin, theme);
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
